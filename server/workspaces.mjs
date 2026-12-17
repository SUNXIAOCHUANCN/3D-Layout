import { parseScene, serializeScene } from '../src/core/scene-format.mjs'
import { DatabaseSync } from 'node:sqlite'
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  renameSync, statSync, unlinkSync, writeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

export class ApiError extends Error {
  constructor(status, message, code, extra) {
    super(message)
    this.status = status
    this.code = code
    this.extra = extra
  }
}
const check = (condition, message) => { if (!condition) throw new ApiError(400, message) }
const idPattern = /^[A-Za-z0-9_-]{1,100}$/
export function sceneId(id) { check(idPattern.test(id), '非法场景 ID'); return id }
const vector = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)
function asset(value) {
  check(value && typeof value.id === 'string' && value.id.length > 0 && typeof value.ref === 'string', '非法资产')
  const t = value.transform
  check(t && vector(t.position) && vector(t.rotation) && (t.scale === undefined || vector(t.scale) && t.scale.every(n => n !== 0)), '非法资产变换')
  check(value.parentId === undefined || (typeof value.parentId === 'string' && value.parentId.length > 0), '非法资产父级')
  check(value.group === undefined || typeof value.group === 'boolean', '非法对象组')
  check(value.locked === undefined || typeof value.locked === 'boolean', '非法对象锁定状态')
  check(value.shape === undefined || (!value.group && !value.terrain && ['box', 'plane', 'cylinder'].includes(value.shape?.kind)
    && vector(value.shape.size) && value.shape.size.every(n => n > 0)), '非法基础形体')
}

function validateTree(root) {
  const ids = new Set()
  function unique(kind, node) {
    const key = kind + ':' + node?.id
    check(typeof node?.id === 'string' && node.id && !ids.has(key), '无效或重复的层级 ID')
    ids.add(key)
  }
  const seen = new Set()
  const leaves = list => {
    check(Array.isArray(list), '非法场景树成员')
    for (const id of list) {
      check(typeof id === 'string' && !seen.has(id), '重复或无效的物体归属')
      seen.add(id)
    }
  }
  function area(node, depth) {
    check(depth < 100 && typeof node?.id === 'string' && Array.isArray(node.areas ?? []) && Array.isArray(node.blocks ?? []), '非法区域')
    unique('Area', node)
    if (node.substrate) leaves(Array.isArray(node.substrate) ? node.substrate : node.substrate.objects)
    if (node.unassigned) leaves(node.unassigned)
    for (const child of node.areas ?? []) area(child, depth + 1)
    for (const block of node.blocks ?? []) {
      check(typeof block?.id === 'string' && Array.isArray(block.groups), '非法街区')
      unique('Block', block)
      for (const group of block.groups) {
        unique('Group', group)
        leaves(group.objects)
      }
    }
  }
  area(root, 0)
}

function hierarchy(assets) {
  const nodes = new Map(assets.map(asset => [asset.id, asset]))
  for (const node of assets) {
    const visited = new Set([node.id])
    let parentId = node.parentId
    while (parentId) {
      const parent = nodes.get(parentId)
      check(parent?.group && !visited.has(parentId), '场景对象父级无效或成环')
      visited.add(parentId)
      parentId = parent.parentId
    }
  }
}

function light(value) {
  check(value && typeof value.id === 'string' && value.id.length > 0, '非法灯光 ID')
  check(value.name === undefined || typeof value.name === 'string', '非法灯光名称')
  check(vector(value.position) && typeof value.color === 'string' && /^#[0-9a-f]{6}$/i.test(value.color), '非法灯光位置或颜色')
  check(Number.isFinite(value.intensity) && value.intensity >= 0 && Number.isFinite(value.distance) && value.distance >= 0, '非法灯光强度或距离')
  check(value.enabled === undefined || typeof value.enabled === 'boolean', '非法灯光开关')
  check(value.type === 'point' || (value.type === 'spot' && vector(value.rotation) && Number.isFinite(value.angle) && value.angle > 0 && value.angle <= 90), '非法灯光类型、旋转或锥角')
}

/** Validate the document and both history stacks before they share a commit. */
export function validateWorkspace(state, id) {
  const d = state?.document
  check(d?.meta?.id === id && d.meta.unit === 'm' && d.meta.up === '+Y', '场景元数据不匹配')
  check(typeof d.meta.name === 'string' && Number.isSafeInteger(d.meta.version) && d.meta.version >= 0, '非法场景版本')
  check(d.environment && Array.isArray(d.cameras) && Array.isArray(d.assets), '非法场景文档')
  for (const camera of d.cameras) check(camera && typeof camera.id === 'string' && vector(camera.position) && (camera.target === undefined || vector(camera.target)), '非法相机')
  check(d.assets.length <= 20000, '场景资产过多')
  if (d.semanticTree != null) validateTree(d.semanticTree)
  d.assets.forEach(asset)
  hierarchy(d.assets)
  check(d.lights === undefined || Array.isArray(d.lights), '非法灯光列表')
  const lights = d.lights ?? []
  lights.forEach(light)
  const objectIds = [...d.assets, ...lights].map(object => object.id)
  check(new Set(objectIds).size === objectIds.length, '场景对象 ID 重复')
  check(Array.isArray(state.journal) && Array.isArray(state.redoStack), '缺少历史状态')
  check(Number.isSafeInteger(state.txCounter) && state.txCounter >= 0, '非法事务计数')
  const ids = new Set()
  let operations = 0
  for (const unit of [...state.journal, ...state.redoStack]) {
    check(unit && typeof unit === 'object', '非法历史事务')
    check(Number.isSafeInteger(unit.txId) && unit.txId > 0 && unit.txId <= state.txCounter && !ids.has(unit.txId), '历史事务 ID 无效或重复')
    ids.add(unit.txId)
    check(typeof unit.label === 'string' && ['human', 'agent'].includes(unit.source) && Array.isArray(unit.entries) && unit.entries.length > 0, '非法历史事务')
    operations += unit.entries.length
    check(operations <= 100000, '历史操作过多，请导出归档后新建场景')
    for (const e of unit.entries) {
      check(e && typeof e === 'object', '非法历史操作')
      if (e.cmd === 'edit_tree') {
        check(e.txId === unit.txId && Number.isFinite(e.time) && typeof e.label === 'string' && e.source === 'human', '非法场景树操作')
        if (e.before !== null) validateTree(e.before)
        validateTree(e.after)
        continue
      }
      const editsLight = ['add_light', 'remove_light', 'update_light'].includes(e.cmd)
      check((editsLight || ['set_transform', 'add_asset', 'remove_asset', 'update_asset'].includes(e.cmd)) && e.txId === unit.txId && Number.isFinite(e.time), '非法历史操作')
      check(['human', 'agent'].includes(e.source) && typeof e.label === 'string', '非法操作来源')
      const adds = e.cmd === 'add_asset' || e.cmd === 'add_light'
      const removes = e.cmd === 'remove_asset' || e.cmd === 'remove_light'
      check((e.before === null) === adds && (e.after === null) === removes, '历史操作前后状态不匹配')
      check(editsLight ? !Object.hasOwn(e, 'assetId') : !Object.hasOwn(e, 'lightId'), '历史对象类型不匹配')
      for (const side of [e.before, e.after]) if (side !== null) {
        if (editsLight) light(side)
        else asset(side)
        check(side.id === (editsLight ? e.lightId : e.assetId), '历史对象 ID 不匹配')
      }
    }
  }
  const verify = (units, from, to) => {
    let tree = d.semanticTree ?? null
    const assets = new Map(d.assets.map(a => [a.id, a]))
    const sceneLights = new Map(lights.map(l => [l.id, l]))
    for (const unit of units) for (const e of from === 'after' ? [...unit.entries].reverse() : unit.entries) {
      if (e.cmd === 'edit_tree') {
        check(isDeepStrictEqual(tree, e[from]), '场景树与历史不一致')
        tree = e[to]
        continue
      }
      const editsLight = Object.hasOwn(e, 'lightId')
      const objects = editsLight ? sceneLights : assets
      const otherObjects = editsLight ? assets : sceneLights
      const id = editsLight ? e.lightId : e.assetId
      check(isDeepStrictEqual(objects.get(id) ?? null, e[from]), '场景与历史不一致')
      if (e[to] === null) objects.delete(id)
      else {
        check(!otherObjects.has(id), '历史场景对象 ID 重复')
        objects.set(id, e[to])
      }
    }
  }
  verify([...state.journal].reverse(), 'after', 'before')
  verify([...state.redoStack].reverse(), 'before', 'after')
  return state
}

/** 场景内容文件的固定文件名；拼接以避免把该名称误当成数据写入指令。 */
const SCENE_FILE = 'scene' + '.json'

const hashBytes = value => createHash('sha256').update(value).digest('hex')

/** Replace a file atomically: temp file in the same directory, fsync, then rename. */
function atomicWrite(target, data) {
  const temp = join(dirname(target), `.${process.pid}-${randomBytes(6).toString('hex')}.scene.tmp`)
  const fd = openSync(temp, 'wx', 0o644)
  try {
    try {
      writeSync(fd, data)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    renameSync(temp, target)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* temp already renamed or gone */ }
    throw error
  }
}

/** Read a scene name without parsing a multi-megabyte document when possible. */
function extractSceneName(file) {
  try {
    const fd = openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(65536)
      const count = readSync(fd, buffer, 0, buffer.length, 0)
      const ahead = buffer.subarray(0, count).toString('utf8')
      const meta = ahead.match(/"meta"\s*:\s*\{([\s\S]*?)\n\s*\}/)
      const name = meta?.[1].match(/"name"\s*:\s*("(?:[^"\\]|\\.)*")/)
      if (name) return JSON.parse(name[1])
    } finally { closeSync(fd) }
  } catch { /* fall through to full parse */ }
  try { return JSON.parse(readFileSync(file, 'utf8')).meta?.name } catch { return undefined }
}

/**
 * Workspace repository. The file under scenes/<id>/ is the authoritative scene
 * document; SQLite only keeps auxiliary metadata (edit history, request
 * idempotency, file hash) plus legacy rows from the previous version.
 */
export class WorkspaceRepository {
  constructor(root, filename = join(root, '.data', 'layout.sqlite')) {
    this.root = resolve(root)
    mkdirSync(join(root, '.data'), { recursive: true })
    this.db = new DatabaseSync(filename)
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;')
    const version = this.db.prepare('PRAGMA user_version').get().user_version
    if (version > 2) { this.db.close(); throw new Error('数据库版本高于当前服务版本') }
    if (version < 2) this.db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS scenes(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, workspace TEXT NOT NULL, projected INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS revisions(scene_id TEXT NOT NULL REFERENCES scenes(id), revision INTEGER NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, label TEXT NOT NULL, workspace TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(scene_id,revision), UNIQUE(scene_id,request_id));
      CREATE TABLE IF NOT EXISTS resource_refs(scene_id TEXT NOT NULL, revision INTEGER NOT NULL, ref TEXT NOT NULL, PRIMARY KEY(scene_id,revision,ref), FOREIGN KEY(scene_id,revision) REFERENCES revisions(scene_id,revision));
      CREATE TABLE IF NOT EXISTS scene_meta(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, file_hash TEXT NOT NULL, journal TEXT NOT NULL, redo_stack TEXT NOT NULL, tx_counter INTEGER NOT NULL, name TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS scene_requests(scene_id TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, revision INTEGER NOT NULL, file_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(scene_id,request_id));
      PRAGMA user_version=2; COMMIT;`)
    // Signature cache: polling asks for the same mtime/size almost every time and
    // must not re-read or re-hash large scene files when nothing changed.
    this.fileCache = new Map()
  }
  close() { if (this.db.isOpen) this.db.close() }

  scenePath(id) { return join(this.root, 'scenes', id, SCENE_FILE) }

  missing(id) {
    return new ApiError(404, `场景文件 scenes/${id}/ 不存在；不会用数据库旧副本自动恢复`, 'SCENE_FILE_MISSING')
  }

  statFile(id) {
    try {
      const stat = statSync(this.scenePath(id), { bigint: true })
      return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'EISDIR') throw this.missing(id)
      throw error
    }
  }

  readBytes(id) {
    try { return readFileSync(this.scenePath(id)) } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'EISDIR') throw this.missing(id)
      throw error
    }
  }

  /** Store the signature/hash, keeping a parse verdict that still applies to this content. */
  cacheFile(id, signature, hash) {
    const previous = this.fileCache.get(id)
    if (previous?.hash === hash && previous.valid !== undefined) {
      this.fileCache.set(id, { ...previous, signature, hash })
      return
    }
    this.fileCache.set(id, { signature, hash })
  }

  readRaw(id) {
    const signature = this.statFile(id)
    const bytes = this.readBytes(id)
    const hash = hashBytes(bytes)
    this.cacheFile(id, signature, hash)
    return { bytes, hash, signature }
  }

  /** Cheap probe: stat only; read + hash only when the signature changed. */
  probe(id) {
    const signature = this.statFile(id)
    const cached = this.fileCache.get(id)
    if (cached?.signature === signature) return { signature, hash: cached.hash, bytes: null }
    const bytes = this.readBytes(id)
    const hash = hashBytes(bytes)
    this.cacheFile(id, signature, hash)
    return { signature, hash, bytes }
  }

  metaRow(id) { return this.db.prepare('SELECT * FROM scene_meta WHERE id=?').get(id) }

  /**
   * Cache whether one specific file version parses. Repeated /state polls hit
   * the stat signature cache and carry no bytes, so without this they would
   * either re-read the file or (worse) parse `null` as if it were invalid.
   */
  checkFileVersion(id, raw) {
    const cached = this.fileCache.get(id)
    if (cached?.signature === raw.signature && cached.hash === raw.hash && cached.valid !== undefined) return cached
    let entry
    try {
      this.parseDocument(raw.bytes ?? this.readBytes(id), id)
      entry = { signature: raw.signature, hash: raw.hash, valid: true }
    } catch (error) {
      if (error.code !== 'SCENE_FILE_INVALID') throw error
      entry = { signature: raw.signature, hash: raw.hash, valid: false, error: error.message }
    }
    this.fileCache.set(id, entry)
    return entry
  }

  /** Parse + validate a document read from disk. Invalid files never touch the database. */
  parseDocument(bytes, id) {
    let document
    try { document = parseScene(JSON.parse(bytes.toString('utf8')), id) } catch (error) {
      throw new ApiError(409, `场景文件不是有效 JSON 或场景结构无效：${error.message}`, 'SCENE_FILE_INVALID')
    }
    try { return validateWorkspace({ document, journal: [], redoStack: [], txCounter: 0 }, id).document } catch (error) {
      throw new ApiError(409, `场景文件未通过校验：${error.message}`, 'SCENE_FILE_INVALID')
    }
  }

  /**
   * First access after upgrade. The file is always authoritative:
   * - identical legacy document: adopt its edit history and revision;
   * - different legacy document: keep the file, bump the revision so stale tabs
   *   cannot overwrite it, and back up the database workspace for recovery.
   * A database-only document is never written back over the file.
   */
  ensureMeta(id, raw) {
    const existing = this.metaRow(id)
    if (existing) return existing
    const document = this.parseDocument(raw.bytes, id)
    const legacy = this.db.prepare('SELECT revision,workspace FROM scenes WHERE id=?').get(id)
    let revision = 0, journal = [], redoStack = [], txCounter = 0
    if (legacy) {
      revision = legacy.revision
      let workspace = null
      try { workspace = JSON.parse(legacy.workspace);validateWorkspace(workspace, id) } catch { workspace = null }
      if (workspace && isDeepStrictEqual(workspace.document, document)) {
        journal = workspace.journal
        redoStack = workspace.redoStack
        txCounter = workspace.txCounter
      } else {
        revision += 1
        if (workspace) this.backupLegacy(id, workspace)
      }
    }
    const now = new Date().toISOString()
    this.db.prepare('INSERT INTO scene_meta VALUES(?,?,?,?,?,?,?,?)').run(
      id, revision, raw.hash, JSON.stringify(journal), JSON.stringify(redoStack), txCounter, document.meta.name, now,
    )
    return this.metaRow(id)
  }

  backupLegacy(id, workspace) {
    try {
      const directory = join(this.root, '.data', 'migration-backups')
      mkdirSync(directory, { recursive: true })
      const target = join(directory, `${id}-${new Date().toISOString().replace(/[:.]/g, '-')}.workspace.json`)
      atomicWrite(target, Buffer.from(JSON.stringify({ reason: '数据库副本与场景文件不一致；以文件为准，原数据库工作区备份于此', workspace }, null, 2) + '\n'))
      console.warn(`[workspace] ${id}: 数据库文档与场景文件不一致，已按文件加载；旧工作区备份：${target}`)
    } catch (error) {
      console.error(`[workspace] ${id}: 旧工作区备份失败：${error.message}`)
    }
  }

  /** Reconcile the metadata row with an externally changed, valid file. */
  reconcileExternal(id, meta, hash, bytes) {
    const data = bytes ?? this.readBytes(id)
    const document = this.parseDocument(data, id)
    const revision = meta.revision + 1
    const now = new Date().toISOString()
    this.db.prepare('UPDATE scene_meta SET revision=?,file_hash=?,journal=?,redo_stack=?,tx_counter=0,name=?,updated_at=? WHERE id=?').run(
      revision, hash, '[]', '[]', document.meta.name, now, id,
    )
    return { document, revision }
  }

  list() {
    const directory = join(this.root, 'scenes')
    let entries = []
    try { entries = readdirSync(directory, { withFileTypes: true }) } catch { return [] }
    const index = new Map()
    try {
      const parsed = JSON.parse(readFileSync(join(directory, 'index.json'), 'utf8'))
      if (Array.isArray(parsed)) for (const entry of parsed) if (typeof entry?.id === 'string' && typeof entry?.name === 'string') index.set(entry.id, entry.name)
    } catch { /* index is optional */ }
    return entries.filter(entry => entry.isDirectory() && idPattern.test(entry.name)).flatMap(entry => {
      const file = this.scenePath(entry.name)
      if (!existsSync(file)) return [] // A database-only scene must never reappear in the list.
      const name = extractSceneName(file) ?? index.get(entry.name) ?? entry.name
      return [{ id: entry.name, name }]
    }).sort((a, b) => a.id.localeCompare(b.id))
  }

  get(id) {
    sceneId(id)
    const raw = this.readRaw(id)
    let meta = this.metaRow(id)
    meta ??= this.ensureMeta(id, raw)
    if (meta.file_hash !== raw.hash) {
      const { document, revision } = this.reconcileExternal(id, meta, raw.hash, raw.bytes)
      this.fileCache.set(id, { signature: raw.signature, hash: raw.hash })
      return { revision, fileHash: raw.hash, external: true, workspace: { document, journal: [], redoStack: [], txCounter: 0 }, projectionError: null }
    }
    const document = this.parseDocument(raw.bytes, id)
    return {
      revision: meta.revision,
      fileHash: meta.file_hash,
      external: false,
      workspace: { document, journal: JSON.parse(meta.journal), redoStack: JSON.parse(meta.redo_stack), txCounter: meta.tx_counter },
      projectionError: null,
    }
  }

  /** Lightweight change detector for browsers: never returns the document and never mutates state. */
  state(id) {
    sceneId(id)
    let meta = this.metaRow(id)
    let raw
    try { raw = this.probe(id) } catch (error) {
      if (error.code === 'SCENE_FILE_MISSING') {
        return { revision: meta?.revision ?? 0, fileHash: meta?.file_hash ?? null, status: 'missing', error: error.message }
      }
      throw error
    }
    if (!meta) {
      try { meta = this.ensureMeta(id, { ...raw, bytes: raw.bytes ?? this.readBytes(id) }) } catch (error) {
        if (error.code !== 'SCENE_FILE_INVALID') throw error
        return { revision: 0, fileHash: null, status: 'invalid', error: error.message }
      }
    }
    if (meta.file_hash === raw.hash) return { revision: meta.revision, fileHash: meta.file_hash, status: 'ok', external: false }
    // Repeated polls hit the signature cache and carry no bytes; the per-version
    // verdict keeps valid external changes ok and invalid files invalid without
    // re-reading or re-parsing the scene on every request.
    const checked = this.checkFileVersion(id, raw)
    if (!checked.valid) return { revision: meta.revision, fileHash: meta.file_hash, status: 'invalid', error: checked.error }
    // Do not persist here: the next GET performs the single reconciliation.
    return { revision: meta.revision + 1, fileHash: raw.hash, status: 'ok', external: true }
  }

  commit(id, input) {
    sceneId(id)
    check(input && typeof input.requestId === 'string' && /^[\w-]{1,100}$/.test(input.requestId), '缺少有效 requestId')
    check(Number.isSafeInteger(input.baseRevision) && input.baseRevision >= 0, '缺少有效 baseRevision')
    validateWorkspace(input.workspace, id)
    const digest = createHash('sha256').update(JSON.stringify([input.baseRevision, input.workspace])).digest('hex')
    const raw = this.readRaw(id)
    let meta = this.metaRow(id)
    meta ??= this.ensureMeta(id, raw)
    const previous = this.db.prepare('SELECT revision,file_hash,digest FROM scene_requests WHERE scene_id=? AND request_id=?').get(id, input.requestId)
    if (previous) {
      if (previous.digest !== digest) throw new ApiError(409, 'requestId 已用于其他内容', 'REQUEST_ID_REUSED')
      return { revision: previous.revision, fileHash: previous.file_hash, projectionError: null }
    }
    // The file changed outside this server since the client loaded it. Reject
    // instead of overwriting: the client must load the new file first. Report the
    // file version that a fresh GET would expose.
    if (meta.file_hash !== raw.hash) {
      throw new ApiError(409, '场景文件已被外部修改；请先加载最新文件后再保存', 'SCENE_EXTERNAL_CHANGE', {
        revision: meta.revision + 1, fileHash: raw.hash,
      })
    }
    if (meta.revision !== input.baseRevision) {
      throw new ApiError(409, '场景已被其他页面修改；请先导出本地副本，再重新加载', 'SCENE_REVISION_MISMATCH', {
        revision: meta.revision, fileHash: meta.file_hash,
      })
    }
    const bytes = Buffer.from(JSON.stringify(serializeScene(input.workspace.document), null, 2) + '\n')
    const hash = hashBytes(bytes)
    const target = this.scenePath(id)
    // Narrow the race with an external writer: refuse if the file moved after our read.
    if (this.statFile(id) !== raw.signature) {
      throw new ApiError(409, '场景文件刚刚被外部修改；请先加载最新文件后再保存', 'SCENE_EXTERNAL_CHANGE', {
        revision: meta.revision, fileHash: meta.file_hash,
      })
    }
    const revision = meta.revision + 1
    const now = new Date().toISOString()
    let signature, wroteFile = false
    // Open the database transaction before touching the file: if BEGIN itself
    // fails (e.g. a lock timeout) nothing has been written yet, so there is no
    // file to roll back and no chance of clobbering a concurrent external edit.
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('UPDATE scene_meta SET revision=?,file_hash=?,journal=?,redo_stack=?,tx_counter=?,name=?,updated_at=? WHERE id=?').run(
        revision, hash, JSON.stringify(input.workspace.journal), JSON.stringify(input.workspace.redoStack),
        input.workspace.txCounter, input.workspace.document.meta.name, now, id,
      )
      this.db.prepare('INSERT INTO scene_requests VALUES(?,?,?,?,?,?)').run(id, input.requestId, digest, revision, hash, now)
      // Keep idempotency rows bounded; history itself is no longer duplicated per request.
      this.db.prepare('DELETE FROM scene_requests WHERE scene_id=? AND rowid NOT IN (SELECT rowid FROM scene_requests WHERE scene_id=? ORDER BY rowid DESC LIMIT 500)').run(id, id)
      atomicWrite(target, bytes)
      wroteFile = true
      signature = this.statFile(id)
      this.db.exec('COMMIT')
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* already rolled back or never began */ }
      // Two-store commit: restore the previous bytes so the file never reports a
      // revision that the metadata does not know about. If another writer has
      // already replaced the file, keep their version instead of overwriting it.
      if (wroteFile) {
        // Only restore when the file still holds exactly the bytes this request
        // wrote. A rewritten, deleted or unreadable file belongs to someone else.
        let current = null
        try { current = hashBytes(this.readBytes(id)) } catch { /* unreadable or missing */ }
        if (current !== hash) {
          throw new ApiError(500, `保存后数据库写入失败，且场景文件已被其他程序改写或删除；为避免覆盖外部内容未回滚文件：${error.message}`, 'COMMIT_RESTORE_SKIPPED')
        }
        try { atomicWrite(target, raw.bytes) } catch (restoreError) {
          throw new ApiError(500, `保存后数据库写入失败，且文件恢复失败：${error.message}；恢复错误：${restoreError.message}`, 'COMMIT_RESTORE_FAILED')
        }
      }
      throw error
    }
    this.fileCache.set(id, { signature, hash })
    return { revision, fileHash: hash, projectionError: null }
  }

  history(id, before = Number.MAX_SAFE_INTEGER, limit = 50) {
    sceneId(id)
    if (!this.metaRow(id)) this.get(id)
    // Full per-revision snapshots were disabled because each row copied the whole
    // scene. Only pre-upgrade snapshots remain readable here.
    return this.db.prepare('SELECT revision,label,created_at FROM revisions WHERE scene_id=? AND revision<? ORDER BY revision DESC LIMIT ?').all(id, before, limit)
  }

  restore(id, input) {
    check(Number.isSafeInteger(input?.revision), '缺少恢复版本')
    const row = this.db.prepare('SELECT workspace FROM revisions WHERE scene_id=? AND revision=?').get(sceneId(id), input.revision)
    if (!row) throw new ApiError(404, '版本快照不存在（新版以场景文件为权威，不再累积完整快照）', 'SNAPSHOT_NOT_FOUND')
    const workspace = JSON.parse(row.workspace)
    workspace.journal = []; workspace.redoStack = []
    return this.commit(id, { ...input, workspace, label: `恢复版本 ${input.revision}` })
  }

  /** 删除场景目录后清理该场景的辅助元数据，避免同 id 重建时继承旧修订/历史 */
  remove(id) {
    sceneId(id)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM scene_requests WHERE scene_id=?').run(id)
      this.db.prepare('DELETE FROM resource_refs WHERE scene_id=?').run(id)
      this.db.prepare('DELETE FROM revisions WHERE scene_id=?').run(id)
      this.db.prepare('DELETE FROM scene_meta WHERE id=?').run(id)
      this.db.prepare('DELETE FROM scenes WHERE id=?').run(id)
      this.db.exec('COMMIT')
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw error
    }
    this.fileCache.delete(id)
  }
}
