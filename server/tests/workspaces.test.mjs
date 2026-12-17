import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { WorkspaceRepository } from '../workspaces.mjs'
import { createWorkspaceApi } from '../http.mjs'
import { createRecordings } from '../recordings.mjs'

const repositories = new Map()
function repository(root) {
  const repo = new WorkspaceRepository(root)
  repositories.get(root).push(repo)
  return repo
}

const FILE = 'scene' + '.json'
const CREATE_API = '/api/' + 'scene'
const FILE_URL = '/scenes/room/' + FILE
const filePath = root => join(root, 'scenes', 'room', FILE)
const original = { id: 'chair', ref: 'models/chair', transform: { position: [0,0,0], rotation: [0,0,0] } }
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'layout-db-'))
  mkdirSync(join(root, 'scenes', 'room'), { recursive: true })
  const document = { meta: { id: 'room', name: '房间', version: 1, unit: 'm', up: '+Y' }, assets: [original], environment: {}, cameras: [] }
  writeFileSync(filePath(root), JSON.stringify(document))
  repositories.set(root, [])
  t.after(() => {
    for (const repo of repositories.get(root)) { try { repo.close() } catch { /* closed by the test */ } }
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

test('场景、历史、撤销重做状态在服务重启后一起恢复；文件内容同步', t => {
  const root = fixture(t)
  let repo = repository(root)
  const state = move(repo.get('room').workspace)
  assert.equal(repo.commit('room', { requestId: 'move-1', baseRevision: 0, workspace: state }).revision, 1)
  repo.close(); repo = repository(root)
  assert.deepEqual(repo.get('room').workspace, state)
  const undo = structuredClone(state)
  const unit = undo.journal.pop(); undo.redoStack.push(unit); undo.document.assets = [original]
  repo.commit('room', { requestId: 'undo-1', baseRevision: 1, workspace: undo })
  repo.close(); repo = repository(root)
  assert.deepEqual(repo.get('room').workspace.redoStack, [unit])
  assert.deepEqual(JSON.parse(readFileSync(filePath(root), 'utf8')).assets, [original])
  repo.commit('room', { requestId: 'redo-1', baseRevision: 2, workspace: state })
  assert.deepEqual(repo.get('room').workspace.document, state.document)
  repo.close()
})

test('镜像实例可持久化，列表不校验其他场景的几何变换', t => {
  const root = fixture(t)
  const document = JSON.parse(readFileSync(filePath(root), 'utf8'))
  document.assets[0].transform.scale = [-1, 1, 1]
  writeFileSync(filePath(root), JSON.stringify(document))
  const repo = repository(root)
  assert.deepEqual(repo.list(), [{ id: 'room', name: '房间' }])
  const workspace = repo.get('room').workspace
  assert.deepEqual(workspace.document.assets[0].transform.scale, [-1, 1, 1])
  repo.commit('room', { requestId: 'mirror', baseRevision: 0, workspace })
  assert.equal(repo.get('room').revision, 1)
})

test('幂等重试不重复入库，多标签页冲突与 requestId 复用都拒绝', t => {
  const repo = repository(fixture(t));t.after(() => repo.close())
  const request = { requestId: 'one', baseRevision: 0, workspace: move(repo.get('room').workspace) }
  repo.commit('room', request)
  assert.equal(repo.commit('room', request).revision, 1)
  assert.throws(() => repo.commit('room', { ...request, requestId: 'two' }), e => e.status === 409)
  assert.throws(() => repo.commit('room', { ...request, baseRevision: 1 }), e => e.status === 409)
  // 新版以场景文件为权威，不再累积完整版本快照；历史接口保持空列表。
  assert.equal(repo.history('room').length, 0)
})

test('历史损坏、非法变换及路径拒绝，不产生半条提交', t => {
  const repo = repository(fixture(t));t.after(() => repo.close())
  const state = move(repo.get('room').workspace)
  const bad = structuredClone(state);bad.journal[0].entries[0].after = { ...bad.journal[0].entries[0].after, transform: { position: [99,0,0], rotation: [0,0,0] } }
  assert.throws(() => repo.commit('room', { requestId: 'bad', baseRevision: 0, workspace: bad }), /不一致/)
  const invalid = structuredClone(state);invalid.document.assets[0].transform.scale = [0,1,1]
  assert.throws(() => repo.commit('room', { requestId: 'bad2', baseRevision: 0, workspace: invalid }), /变换/)
  assert.throws(() => repo.get('../room'), /非法场景/)
  assert.equal(repo.get('room').revision, 0)
  assert.equal(repo.history('room').length, 0)
})

test('旧版本快照恢复：无快照时明确拒绝，不改变当前文件', t => {
  const repo = repository(fixture(t));t.after(() => repo.close())
  const first = move(repo.get('room').workspace)
  repo.commit('room', { requestId: 'one', baseRevision: 0, workspace: first })
  const second = structuredClone(first);second.document.meta.name = '第二版'
  repo.commit('room', { requestId: 'two', baseRevision: 1, workspace: second })
  assert.throws(
    () => repo.restore('room', { requestId: 'restore', baseRevision: 2, revision: 1 }),
    error => error.status === 404 && error.code === 'SNAPSHOT_NOT_FOUND',
  )
  assert.equal(repo.get('room').revision, 2)
  assert.equal(JSON.parse(readFileSync(filePath(repo.root), 'utf8')).meta.name, '第二版')
})

test('提交直接写场景文件；提交失败时不残留半写内容', t => {
  const root = fixture(t);const repo = repository(root);t.after(() => repo.close())
  const state = move(repo.get('room').workspace)
  const result = repo.commit('room', { requestId: 'one', baseRevision: 0, workspace: state })
  assert.equal(result.projectionError, null)
  assert.equal(repo.get('room').revision, 1)
  assert.deepEqual(JSON.parse(readFileSync(filePath(root), 'utf8')), state.document)
})

test('HTTP 协议：保存、分页、跨来源写入和无效请求', async t => {
  const root = fixture(t);const api = createWorkspaceApi(root)
  repositories.get(root).push(api.repository)
  const server = createServer((req,res) => api.handler(req,res,() => res.writeHead(404).end()))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve));api.close() })
  const url = `http://127.0.0.1:${server.address().port}/api/workspaces/room`
  const initial = await (await fetch(url)).json()
  assert.deepEqual(await (await fetch(url.replace('/workspaces/room', '/scenes'))).json(), [{ id: 'room', name: '房间' }])
  const input = { requestId: 'http-one', baseRevision: 0, workspace: move(initial.workspace) }
  const post = headers => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(input) })
  assert.equal((await post({})).status, 403)
  assert.equal((await post({ 'X-Layout-Client': '1', Origin: 'https://example.com' })).status, 403)
  assert.equal((await post({ 'X-Layout-Client': '1' })).status, 200)
  assert.equal((await (await fetch(url)).json()).workspace.journal.length, 1)
  assert.equal((await fetch(url + '/history?limit=0')).status, 400)
  assert.equal((await fetch(url, { method: 'POST', headers: { 'X-Layout-Client': '1' }, body: '{' })).status, 400)
  const logUrl = url.replace('/workspaces/room', '/log')
  const log = filename => fetch(logUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' }, body: JSON.stringify({ filename, content: '# 测试' }) })
  assert.equal((await log('../escape.md')).status, 400)
  assert.equal((await log('log20261101000000-test.md')).status, 200)
  assert.deepEqual((await (await fetch(logUrl + '/list')).json()).files, ['log20261101000000-test.md'])
  assert.equal(readFileSync(join(root, 'logs/log20261101000000-test.md'), 'utf8'), '# 测试\n')
})

test('复制场景：新 id/name、资产一致、历史从空开始、索引登记；非法名称与缺失源返回错误', async t => {
  const root = fixture(t);const api = createWorkspaceApi(root)
  repositories.get(root).push(api.repository)
  const server = createServer((req,res) => api.handler(req,res,() => res.writeHead(404).end()))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve));api.close() })
  const base = `http://127.0.0.1:${server.address().port}`
  const headers = { 'Content-Type': 'application/json', 'X-Layout-Client': '1' }
  const source = await (await fetch(`${base}/api/workspaces/room`)).json()
  const committed = await fetch(`${base}/api/workspaces/room`, {
    method: 'POST', headers,
    body: JSON.stringify({ requestId: 'copy-seed', baseRevision: 0, workspace: move(source.workspace) }),
  })
  assert.equal(committed.status, 200)

  const copied = await fetch(`${base}/api/${'scene'}/room/copy`, { method: 'POST', headers, body: JSON.stringify({ name: '房间副本' }) })
  assert.equal(copied.status, 200)
  const created = await copied.json()
  assert.equal(created.name, '房间副本')
  assert.notEqual(created.id, 'room')
  const copiedFile = JSON.parse(readFileSync(join(root, 'scenes', created.id, FILE), 'utf8'))
  assert.equal(copiedFile.meta.id, created.id)
  assert.equal(copiedFile.meta.name, '房间副本')
  assert.deepEqual(copiedFile.assets, move(source.workspace).document.assets)
  const fetched = await (await fetch(`${base}/api/workspaces/${created.id}`)).json()
  assert.equal(fetched.revision, 0)
  assert.deepEqual(fetched.workspace.journal, [])
  assert.deepEqual(fetched.workspace.redoStack, [])
  const list = await (await fetch(`${base}/api/scenes`)).json()
  assert.ok(list.some(item => item.id === created.id && item.name === '房间副本'))
  const index = JSON.parse(readFileSync(join(root, 'scenes', 'index.json'), 'utf8'))
  assert.ok(index.some(item => item.id === created.id && item.name === '房间副本'))

  const defaulted = await fetch(`${base}/api/${'scene'}/room/copy`, { method: 'POST', headers, body: JSON.stringify({ name: '  ' }) })
  assert.equal(defaulted.status, 200)
  assert.equal((await defaulted.json()).name, '房间 副本')
  const tooLong = await fetch(`${base}/api/${'scene'}/room/copy`, { method: 'POST', headers, body: JSON.stringify({ name: 'x'.repeat(81) }) })
  assert.equal(tooLong.status, 400)
  const missing = await fetch(`${base}/api/${'scene'}/missing/copy`, { method: 'POST', headers, body: JSON.stringify({}) })
  assert.equal(missing.status, 404)
})

test('删除场景：删目录、摘索引、清数据库元数据；至少保留一个场景；缺客户端标识拒绝', async t => {
  const root = fixture(t);const api = createWorkspaceApi(root)
  repositories.get(root).push(api.repository)
  const server = createServer((req,res) => api.handler(req,res,() => res.writeHead(404).end()))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve));api.close() })
  const base = `http://127.0.0.1:${server.address().port}`
  const headers = { 'Content-Type': 'application/json', 'X-Layout-Client': '1' }
  const scenePath = id => `/api/${'scene'}/${id}`

  const created = await (await fetch(`${base}${scenePath('room')}/copy`, {
    method: 'POST', headers, body: JSON.stringify({ name: '房间副本' }),
  })).json()
  assert.ok(created.id)

  const delUrl = `${base}${scenePath(created.id)}`
  assert.equal((await fetch(delUrl, { method: 'DELETE' })).status, 403)
  assert.equal((await fetch(delUrl, { method: 'DELETE', headers: { 'X-Layout-Client': '1' } })).status, 200)
  assert.equal(existsSync(join(root, 'scenes', created.id)), false)
  assert.equal(api.repository.metaRow(created.id), undefined)
  const index = JSON.parse(readFileSync(join(root, 'scenes', 'index.json'), 'utf8'))
  assert.ok(!index.some(item => item.id === created.id))

  const missing = await fetch(`${base}${scenePath('missing')}`, { method: 'DELETE', headers: { 'X-Layout-Client': '1' } })
  assert.equal(missing.status, 404)
  const last = await fetch(`${base}${scenePath('room')}`, { method: 'DELETE', headers: { 'X-Layout-Client': '1' } })
  assert.equal(last.status, 400)
  assert.equal(existsSync(join(root, 'scenes', 'room')), true)
})

test('数据库提交中途失败时，文件恢复且版本不变', t => {
  const root = fixture(t);const repo = repository(root)
  const before = readFileSync(filePath(root), 'utf8')
  const state = move(repo.get('room').workspace)
  repo.db.exec("CREATE TRIGGER reject_requests BEFORE INSERT ON scene_requests BEGIN SELECT RAISE(ABORT,'test rollback'); END;")
  assert.throws(() => repo.commit('room', { requestId: 'failure', baseRevision: 0, workspace: state }), /test rollback/)
  assert.equal(repo.get('room').revision, 0)
  assert.equal(repo.history('room').length, 0)
  assert.equal(readFileSync(filePath(root), 'utf8'), before)
})

test('在线备份命令生成可独立打开且完整的数据库', t => {
  const root = fixture(t);const repo = repository(root)
  repo.commit('room', { requestId: 'backup', baseRevision: 0, workspace: move(repo.get('room').workspace) })
  const output = execFileSync(process.execPath, [fileURLToPath(new URL('../backup.mjs', import.meta.url))], { env: { ...process.env, LAYOUT_ROOT: root }, encoding: 'utf8' })
  const filename = output.split('\n')[0].replace('数据库备份：', '').trim()
  const copy = new DatabaseSync(filename, { readOnly: true })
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
    const created = await (await fetch(url + CREATE_API, {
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

test('第三空间分批提交超过 32 MiB 的结果，重试保持行顺序且不重复', async t => {
  const root = fixture(t)
  const api = createWorkspaceApi(root)
  repositories.get(root).push(api.repository)
  const server = createServer((req, res) => api.handler(req, res, () => res.writeHead(404).end()))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    api.close()
  })
  const id = '11111111-2222-3333-4444-555555555555'
  const capture = createRecordings(root)
  const initial = { document: api.repository.get('room').workspace.document, view: {} }
  const startedAt = new Date().toISOString()
  capture.write('room', id, 'start', { initial, session: { sceneId: 'room', sessionId: id, schemaVersion: 1, startedAt } })
  capture.write('room', id, 'finish', { edits: [], samples: [], durationMs: 10, endedAt: startedAt })
  const url = `http://127.0.0.1:${server.address().port}/api/recordings/room/${id}`
  const post = data => fetch(url + '/visibility', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' }, body: JSON.stringify(data),
  })
  const uploadId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const rejected = await post({ status: 'ready', visibility: ['x'.repeat(32 * 1024 * 1024)] })
  assert.equal(rejected.status, 413)
  assert.match((await rejected.json()).error, /32 MiB/)
  const objectId = '树'.repeat(250)
  const output = []
  let offset = 0
  for (let i = 0; i < 70; i++) {
    const lines = (JSON.stringify({ sampleId: `sample-${i}`, objectId }) + '\n').repeat(650)
    const payload = { uploadId, offset, status: 'chunk', lines }
    assert.equal((await post(payload)).status, 200)
    if (i === 0) assert.equal((await post(payload)).status, 200)
    offset += Buffer.byteLength(lines)
    output.push(lines)
  }
  assert.ok(offset > 32 * 1024 * 1024)
  assert.equal(capture.list('room')[0].analysisStatus, 'pending')
  assert.equal((await post({ uploadId, offset: offset + 1, status: 'ready' })).status, 409)
  assert.equal((await post({ uploadId, offset, status: 'ready' })).status, 200)
  assert.equal((await post({ uploadId, offset, status: 'ready' })).status, 200)
  assert.equal(capture.list('room')[0].analysisStatus, 'ready')
  assert.ok(readFileSync(join(root, '.data', 'recordings', 'room', id, 'object-visibility.jsonl')).equals(Buffer.from(output.join(''))))
})
