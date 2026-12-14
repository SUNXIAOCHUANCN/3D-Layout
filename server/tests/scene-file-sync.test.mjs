import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { WorkspaceRepository } from '../workspaces.mjs'
import { createWorkspaceApi } from '../http.mjs'
import { createRecordings } from '../recordings.mjs'

const repositories = new Map()
function repository(root) {
  const repo = new WorkspaceRepository(root)
  repositories.get(root).push(repo)
  return repo
}

const original = { id: 'chair', ref: 'models/chair', transform: { position: [0,0,0], rotation: [0,0,0] } }
const document = () => ({ meta: { id: 'room', name: '房间', version: 1, unit: 'm', up: '+Y' }, assets: [structuredClone(original)], environment: {}, cameras: [] })
const SCENE_FILE = 'scene' + '.json'
const FILE_URL = '/scenes/room/' + SCENE_FILE
const CREATE_SCENE_API = '/api/' + 'scene'
const sceneFile = root => join(root, 'scenes', 'room', SCENE_FILE)
const readScene = root => JSON.parse(readFileSync(sceneFile(root), 'utf8'))
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'layout-scene-file-'))
  mkdirSync(join(root, 'scenes', 'room'), { recursive: true })
  writeFileSync(sceneFile(root), JSON.stringify(document()))
  repositories.set(root, [])
  t.after(() => {
    for (const repo of repositories.get(root)) { try { repo.close() } catch { /* closed in test */ } }
    rmSync(root, { recursive: true, force: true })
    repositories.delete(root)
  })
  return root
}
function move(state) {
  const next = structuredClone(state)
  const before = next.document.assets[0]
  const after = { ...before, transform: { ...before.transform, position: [3,0,0] } }
  next.document.assets[0] = after
  next.txCounter++
  next.journal.push({ txId: next.txCounter, label: '移动椅子', source: 'human', entries: [{ cmd: 'set_transform', assetId: 'chair', before, after, source: 'human', txId: next.txCounter, label: '移动', time: Date.now() }] })
  return next
}

test('场景内容以场景文件为准：首次读取不写入数据库副本，提交写入文件', t => {
  const root = fixture(t)
  const repo = repository(root)
  const initial = repo.get('room')
  assert.equal(initial.revision, 0)
  assert.equal(initial.external, false)
  assert.deepEqual(initial.workspace.document, document())
  const state = move(initial.workspace)
  const saved = repo.commit('room', { requestId: 'move-1', baseRevision: 0, workspace: state })
  assert.equal(saved.revision, 1)
  assert.deepEqual(readScene(root).assets[0].transform.position, [3,0,0])
  assert.deepEqual(repo.get('room').workspace, state)
  // No full-scene copy is kept in the database for this scene.
  assert.equal(repo.db.prepare('SELECT count(*) AS n FROM scenes WHERE id=?').get('room').n, 0)
  assert.equal(readdirSync(join(root, 'scenes', 'room')).filter(name => name.includes('.tmp')).length, 0)
})

test('外部改写文件后 GET 返回新内容并提升修订；旧版本提交被拒绝且不覆盖外部文件', t => {
  const root = fixture(t)
  const repo = repository(root)
  const initial = repo.get('room')
  const local = move(initial.workspace)
  const external = document()
  external.meta.name = '外部改名'
  external.assets[0].transform.position = [9,1,2]
  writeFileSync(sceneFile(root), JSON.stringify(external, null, 2) + '\n')
  const state = repo.state('room')
  assert.equal(state.status, 'ok')
  assert.equal(state.external, true)
  const fetched = repo.get('room')
  assert.equal(fetched.external, true)
  assert.equal(fetched.revision, initial.revision + 1)
  assert.equal(fetched.workspace.document.meta.name, '外部改名')
  assert.deepEqual(fetched.workspace.journal, [])
  assert.throws(() => repo.commit('room', { requestId: 'stale', baseRevision: 0, workspace: local }), error => error.status === 409)
  assert.equal(readScene(root).meta.name, '外部改名')
  assert.deepEqual(readScene(root).assets[0].transform.position, [9,1,2])
  const latest = repo.get('room')
  const edited = structuredClone(latest.workspace)
  edited.document.assets[0].transform.position = [5,5,5]
  const racing = document()
  racing.meta.name = '第二轮外部修改'
  writeFileSync(sceneFile(root), JSON.stringify(racing))
  assert.throws(() => repo.commit('room', { requestId: 'race', baseRevision: latest.revision, workspace: edited }), error => error.status === 409)
  assert.equal(readScene(root).meta.name, '第二轮外部修改')
})

test('非法或半写文件保留已加载状态，修复后自动恢复', t => {
  const root = fixture(t)
  const repo = repository(root)
  const initial = repo.get('room')
  const loaded = move(initial.workspace)
  repo.commit('room', { requestId: 'base', baseRevision: 0, workspace: loaded })
  const good = readScene(root)
  writeFileSync(sceneFile(root), '{"meta":{"id":"room","name":"半')
  const broken = repo.state('room')
  assert.equal(broken.status, 'invalid')
  assert.match(broken.error, /无效|JSON/)
  assert.throws(() => repo.get('room'), error => error.status === 409 && error.code === 'SCENE_FILE_INVALID')
  assert.equal(repo.metaRow('room').revision, 1)
  assert.equal(readFileSync(sceneFile(root), 'utf8'), '{"meta":{"id":"room","name":"半')
  writeFileSync(sceneFile(root), JSON.stringify({ ...good, assets: [{ id: 'x', ref: 'm', transform: { position: [0,0,0], rotation: [0,0,0], scale: [0,1,1] } }] }))
  assert.equal(repo.state('room').status, 'invalid')
  good.meta.name = '修复后'
  writeFileSync(sceneFile(root), JSON.stringify(good, null, 2) + '\n')
  const repaired = repo.state('room')
  assert.equal(repaired.status, 'ok')
  assert.equal(repaired.external, true)
  const restored = repo.get('room')
  assert.equal(restored.workspace.document.meta.name, '修复后')
  const next = structuredClone(restored.workspace)
  next.document.meta.name = '修复后编辑'
  assert.equal(repo.commit('room', { requestId: 'after-repair', baseRevision: restored.revision, workspace: next }).revision, restored.revision + 1)
})

test('文件缺失不会被旧数据库静默恢复，列表也不显示仅存在于数据库的场景', t => {
  const root = fixture(t)
  const repo = repository(root)
  const initial = repo.get('room')
  repo.commit('room', { requestId: 'base', baseRevision: 0, workspace: move(initial.workspace) })
  rmSync(sceneFile(root))
  assert.equal(repo.state('room').status, 'missing')
  assert.throws(() => repo.get('room'), error => error.status === 404 && error.code === 'SCENE_FILE_MISSING')
  assert.deepEqual(repo.list(), [])
  assert.equal(repo.metaRow('room').revision, 1, '元数据仍保留，便于诊断，但不恢复内容')
})

test('迁移：数据库旧副本与文件一致时沿用历史；不一致时以文件为准并备份数据库版本', t => {
  const root = fixture(t)
  const dbFile = join(root, '.data', 'layout.sqlite')
  mkdirSync(join(root, '.data'), { recursive: true })
  const legacyState = { document: document(), journal: [], redoStack: [], txCounter: 0 }
  legacyState.journal.push({ txId: 1, label: '旧历史', source: 'human', entries: [{ cmd: 'set_transform', assetId: 'chair', before: structuredClone(original), after: { ...structuredClone(original), transform: { position: [1,0,0], rotation: [0,0,0] } }, source: 'human', txId: 1, label: '旧历史', time: Date.now() }] })
  legacyState.document.assets[0] = legacyState.journal[0].entries[0].after
  legacyState.txCounter = 1
  {
    const legacy = new DatabaseSync(dbFile)
    legacy.exec('PRAGMA user_version=1; CREATE TABLE scenes(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, workspace TEXT NOT NULL, projected INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);')
    legacy.prepare('INSERT INTO scenes VALUES(?,?,?,?,?)').run('room', 7, JSON.stringify(legacyState), 1, new Date().toISOString())
    legacy.close()
  }
  let repo = repository(root)
  const migrated = repo.get('room')
  assert.equal(migrated.workspace.document.meta.name, '房间')
  assert.deepEqual(migrated.workspace.journal, [])
  assert.equal(migrated.revision, 8, '修订提升，旧标签页的 baseRevision 必然过期')
  assert.ok(readdirSync(join(root, '.data', 'migration-backups')).some(name => name.endsWith('.workspace.json')))
  repo.close()

  const sameRoot = mkdtempSync(join(tmpdir(), 'layout-migrate-'))
  mkdirSync(join(sameRoot, 'scenes', 'room'), { recursive: true })
  writeFileSync(sceneFile(sameRoot), JSON.stringify(legacyState.document))
  mkdirSync(join(sameRoot, '.data'))
  {
    const legacy = new DatabaseSync(join(sameRoot, '.data', 'layout.sqlite'))
    legacy.exec('PRAGMA user_version=1; CREATE TABLE scenes(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, workspace TEXT NOT NULL, projected INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);')
    legacy.prepare('INSERT INTO scenes VALUES(?,?,?,?,?)').run('room', 7, JSON.stringify(legacyState), 1, new Date().toISOString())
    legacy.close()
  }
  repositories.set(sameRoot, [])
  t.after(() => { for (const repo of repositories.get(sameRoot)) repo.close();rmSync(sameRoot, { recursive: true, force: true });repositories.delete(sameRoot) })
  repo = repository(sameRoot)
  const adopted = repo.get('room')
  assert.equal(adopted.revision, 7)
  assert.equal(adopted.workspace.journal.length, 1)
  assert.equal(adopted.workspace.txCounter, 1)
})

test('版本冲突、requestId 复用与旧修订都被拒绝；幂等重试只返回原结果', t => {
  const repo = repository(fixture(t))
  const request = { requestId: 'one', baseRevision: 0, workspace: move(repo.get('room').workspace) }
  assert.equal(repo.commit('room', request).revision, 1)
  assert.equal(repo.commit('room', request).revision, 1)
  assert.throws(() => repo.commit('room', { ...request, requestId: 'two' }), error => error.status === 409 && error.code === 'SCENE_REVISION_MISMATCH')
  assert.throws(() => repo.commit('room', { ...request, baseRevision: 1 }), error => error.status === 409 && error.code === 'REQUEST_ID_REUSED')
  assert.throws(() => repo.get('../room'), /非法场景/)
})

test('非法变换与历史不一致不产生部分提交，文件保持原样', t => {
  const repo = repository(fixture(t));t.after(() => repo.close())
  const root = repo.root
  const state = move(repo.get('room').workspace)
  const before = readFileSync(sceneFile(root), 'utf8')
  const bad = structuredClone(state);bad.journal[0].entries[0].after = { ...bad.journal[0].entries[0].after, transform: { position: [99,0,0], rotation: [0,0,0] } }
  assert.throws(() => repo.commit('room', { requestId: 'bad', baseRevision: 0, workspace: bad }), /不一致/)
  const invalid = structuredClone(state);invalid.document.assets[0].transform.scale = [0,1,1]
  assert.throws(() => repo.commit('room', { requestId: 'bad2', baseRevision: 0, workspace: invalid }), /变换/)
  assert.equal(readFileSync(sceneFile(root), 'utf8'), before)
  assert.equal(repo.get('room').revision, 0)
})

test('数据库写入失败时文件回滚到提交前内容', t => {
  const repo = repository(fixture(t))
  const state = move(repo.get('room').workspace)
  const before = readFileSync(sceneFile(repo.root), 'utf8')
  repo.db.exec("CREATE TRIGGER reject_requests BEFORE INSERT ON scene_requests BEGIN SELECT RAISE(ABORT,'test rollback'); END;")
  assert.throws(() => repo.commit('room', { requestId: 'failure', baseRevision: 0, workspace: state }), /test rollback/)
  assert.equal(readFileSync(sceneFile(repo.root), 'utf8'), before)
  assert.equal(repo.get('room').revision, 0)
})

test('state 端点只做轻量探测：未变化时不返回文档，外部变化时提升修订', t => {
  const repo = repository(fixture(t));t.after(() => repo.close())
  const initial = repo.get('room')
  const state = repo.state('room')
  assert.deepEqual(Object.keys(state).sort(), ['external', 'fileHash', 'revision', 'status'])
  assert.equal(state.fileHash, initial.fileHash)
  assert.equal(repo.state('room').fileHash, initial.fileHash)
  const external = document()
  external.meta.name = '轻量探测发现'
  writeFileSync(sceneFile(repo.root), JSON.stringify(external))
  const changed = repo.state('room')
  assert.equal(changed.external, true)
  assert.notEqual(changed.fileHash, initial.fileHash)
  assert.equal(changed.revision, initial.revision + 1)
})

test('连续 state 探测：有效外改始终 ok，非法外改始终 invalid，且不重复解析大场景', t => {
  const repo = repository(fixture(t));t.after(() => repo.close())
  const initial = repo.get('room')
  let reads = 0
  const readBytes = repo.readBytes.bind(repo)
  repo.readBytes = id => { reads++;return readBytes(id) }
  const external = document()
  external.meta.name = '外部有效'
  external.assets[0].transform.position = [6,0,0]
  writeFileSync(sceneFile(repo.root), JSON.stringify(external, null, 2) + '\n')
  const first = repo.state('room')
  assert.equal(first.status, 'ok')
  assert.equal(first.external, true)
  assert.notEqual(first.fileHash, initial.fileHash)
  const readsAfterFirst = reads
  for (let i = 0; i < 3; i++) {
    const again = repo.state('room')
    assert.equal(again.status, 'ok', '重复探测不得把 bytes:null 当成非法文件')
    assert.equal(again.external, true)
    assert.equal(again.fileHash, first.fileHash)
    assert.equal(again.revision, first.revision)
  }
  assert.equal(reads, readsAfterFirst, '签名未变时不应重复读取场景文件')
  assert.equal(repo.metaRow('room').revision, initial.revision, 'state 不落库，等待 GET 单次 reconcile')
  const fetched = repo.get('room')
  assert.equal(fetched.external, true)
  assert.equal(fetched.workspace.document.meta.name, '外部有效')
  assert.deepEqual(repo.state('room'), { revision: fetched.revision, fileHash: fetched.fileHash, status: 'ok', external: false })

  writeFileSync(sceneFile(repo.root), '{"meta":{"id":"room"')
  const broken = repo.state('room')
  assert.equal(broken.status, 'invalid')
  const readsAfterBroken = reads
  for (let i = 0; i < 3; i++) {
    const again = repo.state('room')
    assert.equal(again.status, 'invalid', '非法文件在修复前必须持续 invalid')
    assert.equal(again.error, broken.error)
  }
  assert.equal(reads, readsAfterBroken, '非法文件结论也应按文件版本缓存')
  writeFileSync(sceneFile(repo.root), JSON.stringify(external, null, 2) + '\n')
  assert.equal(repo.state('room').status, 'ok')
})

test('外改后冲突等待：客户端未提交时 state 持续 ok，旧提交 409，重新加载后可保存', t => {
  const repo = repository(fixture(t));t.after(() => repo.close())
  const initial = repo.get('room')
  const local = move(initial.workspace)
  const external = document()
  external.meta.name = '外部等待'
  writeFileSync(sceneFile(repo.root), JSON.stringify(external, null, 2) + '\n')
  const seen = new Set()
  for (let i = 0; i < 4; i++) {
    const state = repo.state('room')
    assert.equal(state.status, 'ok', `第 ${i + 1} 次探测`)
    assert.equal(state.external, true)
    seen.add(state.fileHash)
    // 未显式 GET 前反复尝试保存，都应报外部变更而不是覆盖
    assert.throws(() => repo.commit('room', { requestId: 'pending-' + i, baseRevision: initial.revision, workspace: local }),
      error => error.status === 409 && error.code === 'SCENE_EXTERNAL_CHANGE' && error.extra.fileHash === state.fileHash)
  }
  assert.equal(seen.size, 1)
  assert.equal(readScene(repo.root).meta.name, '外部等待')
  const reloaded = repo.get('room')
  assert.equal(reloaded.revision, initial.revision + 1)
  assert.equal(reloaded.workspace.document.meta.name, '外部等待')
  const next = structuredClone(reloaded.workspace)
  next.document.meta.name = '冲突后保存'
  assert.equal(repo.commit('room', { requestId: 'after-conflict', baseRevision: reloaded.revision, workspace: next }).revision, reloaded.revision + 1)
  assert.equal(readScene(repo.root).meta.name, '冲突后保存')
})

test('BEGIN IMMEDIATE 本身失败时不动场景文件', t => {
  const repo = repository(fixture(t));t.after(() => repo.close())
  const state = move(repo.get('room').workspace)
  const before = readFileSync(sceneFile(repo.root), 'utf8')
  const exec = repo.db.exec.bind(repo.db)
  let failed = false
  repo.db.exec = sql => {
    if (!failed && /BEGIN IMMEDIATE/.test(sql)) { failed = true;throw new Error('database is locked') }
    return exec(sql)
  }
  assert.throws(() => repo.commit('room', { requestId: 'begin-fail', baseRevision: 0, workspace: state }), /database is locked/)
  assert.equal(failed, true)
  assert.equal(readFileSync(sceneFile(repo.root), 'utf8'), before)
  assert.equal(repo.get('room').revision, 0)
  // 锁释放后同一工作区可以正常提交
  assert.equal(repo.commit('room', { requestId: 'after-begin', baseRevision: 0, workspace: state }).revision, 1)
})

test('COMMIT 失败回滚文件；若期间文件已被外部改写则不覆盖外部内容', t => {
  const root = fixture(t)
  const repo = repository(root);t.after(() => repo.close())
  const before = readFileSync(sceneFile(root), 'utf8')
  const state = move(repo.get('room').workspace)
  const exec = repo.db.exec.bind(repo.db)
  let failed = false
  repo.db.exec = sql => {
    if (!failed && /^COMMIT$/.test(sql.trim())) { failed = true;throw new Error('commit failed') }
    return exec(sql)
  }
  assert.throws(() => repo.commit('room', { requestId: 'commit-fail', baseRevision: 0, workspace: state }), /commit failed/)
  assert.equal(readFileSync(sceneFile(root), 'utf8'), before, '数据库失败后文件应恢复提交前内容')
  assert.equal(repo.get('room').revision, 0)
  repo.db.exec = exec

  const second = move(repo.get('room').workspace)
  second.document.meta.name = '待回滚'
  const external = document()
  external.meta.name = '外部抢先'
  let raced = false
  const exec2 = repo.db.exec.bind(repo.db)
  repo.db.exec = sql => {
    if (!raced && /^COMMIT$/.test(sql.trim())) {
      raced = true
      writeFileSync(sceneFile(root), JSON.stringify(external, null, 2) + '\n')
      throw new Error('commit failed after external write')
    }
    return exec2(sql)
  }
  assert.throws(() => repo.commit('room', { requestId: 'race-restore', baseRevision: 0, workspace: second }),
    error => error.code === 'COMMIT_RESTORE_SKIPPED')
  assert.equal(raced, true)
  assert.equal(readScene(root).meta.name, '外部抢先', '回滚不得覆盖期间写入的外部文件')
  assert.equal(repo.state('room').status, 'ok')
})

test('COMMIT 失败期间文件被外部删除时，回滚不会复活或覆盖文件', t => {
  const root = fixture(t)
  const repo = repository(root);t.after(() => repo.close())
  const state = move(repo.get('room').workspace)
  const exec = repo.db.exec.bind(repo.db)
  let removed = false
  repo.db.exec = sql => {
    if (!removed && /^COMMIT$/.test(sql.trim())) {
      removed = true
      rmSync(sceneFile(root))
      throw new Error('commit failed after external delete')
    }
    return exec(sql)
  }
  assert.throws(() => repo.commit('room', { requestId: 'delete-restore', baseRevision: 0, workspace: state }),
    error => error.code === 'COMMIT_RESTORE_SKIPPED')
  assert.equal(removed, true)
  assert.equal(existsSync(sceneFile(root)), false, '不得凭旧内容复活被外部删除的文件')
  assert.equal(repo.state('room').status, 'missing')
})

test('HTTP 协议：外改后 GET 返回新内容、旧提交 409 且携带最新哈希、非法文件可恢复', async t => {
  const root = fixture(t);const api = createWorkspaceApi(root)
  repositories.get(root).push(api.repository)
  const server = createServer((req,res) => api.handler(req,res,() => res.writeHead(404).end()))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve));api.close() })
  const url = `http://127.0.0.1:${server.address().port}/api/workspaces/room`
  const initial = await (await fetch(url)).json()
  assert.deepEqual(await (await fetch(url.replace('/workspaces/room', '/scenes'))).json(), [{ id: 'room', name: '房间' }])
  const input = { requestId: 'http-one', baseRevision: 0, workspace: move(initial.workspace) }
  const post = (body = input, headers = { 'X-Layout-Client': '1' }) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  assert.equal((await post(input, {})).status, 403)
  assert.equal((await post(input, { 'X-Layout-Client': '1', Origin: 'https://example.com' })).status, 403)
  assert.equal((await post()).status, 200)
  assert.equal((await (await fetch(url)).json()).workspace.journal.length, 1)
  const external = document()
  external.meta.name = 'HTTP 外部'
  writeFileSync(sceneFile(root), JSON.stringify(external))
  // /state 只探测、不落库：随后旧版本提交直接报外部变更
  const stateResponse = await (await fetch(url + '/state')).json()
  assert.equal(stateResponse.status, 'ok')
  assert.equal(stateResponse.external, true)
  // 连续轮询命中签名缓存，不会因为没有 bytes 而误报非法
  for (let i = 0; i < 2; i++) {
    const repeat = await (await fetch(url + '/state')).json()
    assert.equal(repeat.status, 'ok', `第 ${i + 2} 次轮询`)
    assert.equal(repeat.fileHash, stateResponse.fileHash)
  }
  const staleBody = { requestId: 'http-stale', baseRevision: 0, workspace: move(initial.workspace) }
  const rejected = await post(staleBody)
  assert.equal(rejected.status, 409)
  const rejection = await rejected.json()
  assert.equal(rejection.code, 'SCENE_EXTERNAL_CHANGE')
  assert.equal(rejection.fileHash, stateResponse.fileHash)
  assert.equal(readScene(root).meta.name, 'HTTP 外部')
  assert.equal((await (await fetch(url + '/state')).json()).status, 'ok', '冲突等待期间 state 持续 ok')
  const afterExternal = await (await fetch(url)).json()
  assert.equal(afterExternal.workspace.document.meta.name, 'HTTP 外部')
  assert.equal(afterExternal.external, true)
  // 已同步到外部版本后，用旧 baseRevision 仍会被拒绝（版本冲突）
  const staleAfterSync = await post({ ...staleBody, requestId: 'http-stale-2' })
  assert.equal(staleAfterSync.status, 409)
  assert.equal((await staleAfterSync.json()).code, 'SCENE_REVISION_MISMATCH')
  writeFileSync(sceneFile(root), '{"meta":')
  assert.equal((await (await fetch(url + '/state')).json()).status, 'invalid')
  assert.equal((await fetch(url)).status, 409)
  writeFileSync(sceneFile(root), JSON.stringify(external))
  assert.equal((await (await fetch(url + '/state')).json()).status, 'ok')
  const restored = await (await fetch(url)).json()
  assert.equal(restored.workspace.document.meta.name, 'HTTP 外部')
  assert.equal((await fetch(url + '/history?limit=0')).status, 400)
  assert.equal((await fetch(url, { method: 'POST', headers: { 'X-Layout-Client': '1' }, body: '{' })).status, 400)
  const logUrl = url.replace('/workspaces/room', '/log')
  const log = filename => fetch(logUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' }, body: JSON.stringify({ filename, content: '# 测试' }) })
  assert.equal((await log('../escape.md')).status, 400)
  assert.equal((await log('log20261101000000-test.md')).status, 200)
  assert.deepEqual((await (await fetch(logUrl + '/list')).json()).files, ['log20261101000000-test.md'])
  assert.equal(readFileSync(join(root, 'logs/log20261101000000-test.md'), 'utf8'), '# 测试\n')
})

test('在线备份仍可用，且数据库不再持有权威场景副本', t => {
  const root = fixture(t)
  const repo = repository(root)
  repo.commit('room', { requestId: 'backup', baseRevision: 0, workspace: move(repo.get('room').workspace) })
  const copy = new DatabaseSync(join(root, '.data', 'layout.sqlite'), { readOnly: true })
  try {
    assert.equal(copy.prepare('PRAGMA quick_check').get().quick_check, 'ok')
    assert.equal(copy.prepare('SELECT revision FROM scene_meta WHERE id=?').get('room').revision, 1)
    assert.equal(copy.prepare('SELECT count(*) AS n FROM scene_requests').get().n, 1)
  } finally { copy.close() }
})

test('独立服务提供构建页面、场景 API 与数据文件', async t => {
  const root = fixture(t)
  mkdirSync(join(root, 'src/dist'), { recursive: true })
  writeFileSync(join(root, 'src/dist/index.html'), '<!doctype html><title>layout smoke</title>')
  const { spawn } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const child = spawn(process.execPath, [fileURLToPath(new URL('../start.mjs', import.meta.url))], {
    env: { ...process.env, LAYOUT_ROOT: root, PORT: '0' }, windowsHide: true, stdio: ['ignore','pipe','pipe'],
  })
  const exited = new Promise(resolve => child.once('exit', resolve))
  try {
    const url = await new Promise((resolve,reject) => {
      const timer = setTimeout(() => reject(new Error('独立服务启动超时')), 10000)
      child.once('error', error => { clearTimeout(timer);reject(error) })
      child.stdout.on('data', data => {
        const match = String(data).match(/http:\/\/127\.0\.0\.1:\d+/)
        if (match) { clearTimeout(timer);resolve(match[0]) }
      })
    })
    assert.match(await (await fetch(url)).text(), /layout smoke/)
    assert.equal((await (await fetch(url + '/api/health')).json()).schemaVersion, 1)
    assert.deepEqual(await (await fetch(url + '/api/scenes')).json(), [{ id: 'room', name: '房间' }])
    assert.equal((await fetch(url + FILE_URL)).status, 200)
    const created = await (await fetch(url + CREATE_SCENE_API, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
      body: JSON.stringify({ name: '空场景' }),
    })).json()
    assert.equal(created.name, '空场景')
    const { workspace } = await (await fetch(url + '/api/workspaces/' + created.id)).json()
    assert.deepEqual(workspace.document.assets, [])
    assert.equal((await fetch(url + '/.data/layout.sqlite')).status, 404)
  } finally { if (child.exitCode === null) child.kill();await exited }
})

test('录制批次可重试，宿主重启后保留已落盘的中断会话', t => {
  const root = fixture(t)
  const id = '11111111-2222-3333-4444-555555555555'
  let recordings = createRecordings(root)
  const initial = { document: repository(root).get('room').workspace.document, view: {} }
  const startedAt = new Date().toISOString()
  recordings.write('room', id, 'start', { initial, session: { sceneId: 'room', sessionId: id, schemaVersion: 1, startedAt } })
  const first = { edits: [{ seq: 2, tMs: 10 }], samples: [{ seq: 1, tMs: 0 }, { seq: 3, tMs: 10 }] }
  recordings.write('room', id, 'batch', first)
  recordings.write('room', id, 'batch', first)
  assert.deepEqual(recordings.get('room', id).samples, first.samples)
  recordings = createRecordings(root)
  const interrupted = recordings.get('room', id)
  assert.equal(interrupted.session.captureStatus, 'interrupted')
  assert.equal(interrupted.session.durationMs, 10)
  assert.deepEqual(interrupted.edits, first.edits)
  assert.deepEqual(interrupted.initial, initial)
  const finish = { edits: first.edits, samples: [...first.samples, { seq: 4, tMs: 20 }], durationMs: 20, endedAt: startedAt }
  recordings.write('room', id, 'finish', finish)
  recordings.write('room', id, 'finish', finish)
  const completed = recordings.get('room', id)
  assert.equal(completed.session.captureStatus, 'saved')
  assert.deepEqual(completed.edits, first.edits)
  assert.deepEqual(completed.samples, finish.samples)
})
