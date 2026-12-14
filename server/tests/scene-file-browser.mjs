/**
 * Browser proof for file-authoritative scenes.
 *
 * Runs a real Chromium/Edge against the Vite dev server and checks, in the page:
 *  1. editor edits are written through to scenes/<id>/<file>
 *  2. an external file change is picked up while the page stays open
 *  3. an invalid file keeps the current view; repairing it auto-recovers
 *  4. an external change while local edits are pending is not silently applied
 *     or overwritten; explicit reload loads the file version
 *  5. reopen reads the latest file
 *  6. two tabs converge through the file
 *
 * Usage: node server/tests/scene-file-browser.mjs   (LAYOUT_BROWSER可选)
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCENE_FILE = 'scene' + '.json'
const source = fileURLToPath(new URL('../../src', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'layout-file-sync-browser-'))
const profile = join(root, 'profile')
const edge = process.env.LAYOUT_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
assert.ok(existsSync(edge), '请设置 LAYOUT_BROWSER 为 Chrome/Edge 可执行文件路径')

const original = { id: 'chair', ref: 'models/chair', transform: { position: [0, 0, 0], rotation: [0, 0, 0] } }
const sceneDocument = () => ({
  meta: { id: 'room', name: '房间', version: 1, unit: 'm', up: '+Y' },
  assets: [structuredClone(original)], environment: {}, cameras: [],
})
const sceneFile = join(root, 'scenes', 'room', SCENE_FILE)
mkdirSync(join(root, 'scenes', 'room'), { recursive: true })
writeFileSync(sceneFile, JSON.stringify(sceneDocument()))
mkdirSync(join(root, 'assets'), { recursive: true })
writeFileSync(join(root, 'assets', 'model-catalog.json'), JSON.stringify({
  models: { 'models/chair': { id: 'chair', name: '椅子', dimensions: { w: 1, d: 1, h: 1 }, source: { type: 'primitive', shape: 'box' } } },
}))
process.env.LAYOUT_ROOT = root

const { createServer } = await import('../../src/node_modules/vite/dist/node/index.js')
const vite = await createServer({ root: source, configFile: resolve(source, 'vite.config.ts'), server: { host: '127.0.0.1', port: 0, open: false } })

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(fn, timeout = 30000, label = '条件') {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    last = await fn()
    if (last) return last
    await sleep(100)
  }
  throw new Error(`${label}等待超时：${JSON.stringify(last)}`)
}
function positionOnDisk() {
  return JSON.parse(readFileSync(sceneFile, 'utf8')).assets[0].transform.position
}
function writeScene(mutate) {
  const document = sceneDocument()
  mutate(document)
  writeFileSync(sceneFile, JSON.stringify(document, null, 2) + '\n')
}

class Tab {
  constructor(socket) { this.ws = socket;this.seq = 0;this.calls = new Map() }
  static async open(port, url) {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    let target = targets.find(item => item.type === 'page' && item.url === 'about:blank')
    if (!target) target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json()
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true });ws.addEventListener('error', reject, { once: true }) })
    const tab = new Tab(ws)
    ws.addEventListener('message', event => {
      const message = JSON.parse(event.data)
      if (message.method === 'Runtime.exceptionThrown') console.error('PAGE EXCEPTION:', message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text)
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') console.error('PAGE ERROR:', message.params.args.map(a => a.value ?? a.description).join(' '))
      const call = tab.calls.get(message.id)
      if (!call) return
      tab.calls.delete(message.id);clearTimeout(call.timer)
      message.error ? call.reject(new Error(message.error.message)) : call.resolve(message.result)
    })
    await tab.send('Page.enable')
    await tab.send('Runtime.enable')
    await tab.send('Page.bringToFront')
    await tab.send('Page.navigate', { url })
    await tab.until(() => tab.evaluate('document.readyState === "complete"').catch(() => false), 30000, '页面加载')
    await tab.evaluate(`(async()=>{
      window.store=(await import('/core/store.ts')).useSceneStore;
      window.edit=(await import('/core/edit.ts')).edit;
      window.persistence=await import('/core/persistence.ts');
      window.bus=(await import('/core/events.ts')).bus;
      await store.getState().loadScene('room');
      if(store.getState().sceneError) throw Error(store.getState().sceneError);
    })()`)
    return tab
  }
  send(method, params = {}) {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.calls.delete(id);reject(new Error(`CDP timeout: ${method}`)) }, 60000)
      this.calls.set(id, { resolve, reject, timer });this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }
  async until(fn, timeout, label) {
    try { return await until(fn, timeout, label) } catch (error) {
      const diagnostics = await this.evaluate('(async()=>({status:persistence.usePersistence.getState(),position:store.getState().document?.assets?.[0]?.transform?.position,sceneId:store.getState().sceneId,state:await fetch("/api/workspaces/room/state").then(r=>r.json()).catch(e=>String(e))}))()').catch(e => String(e))
      throw new Error(error.message + ' 诊断:' + JSON.stringify(diagnostics))
    }
  }
  close() { this.ws.close() }
}

let browser
try {
  await vite.listen()
  const baseUrl = new URL(`http://127.0.0.1:${vite.httpServer.address().port}/tests/workspace.html`).origin
  browser = spawn(edge, ['--headless=new', '--disable-gpu', '--disable-extensions', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { windowsHide: true, stdio: 'ignore' })
  const portFile = join(profile, 'DevToolsActivePort')
  await until(() => {
    try { return existsSync(portFile) && readFileSync(portFile, 'utf8').trim() } catch { return false }
  }, 30000, 'DevToolsActivePort')
  const port = readFileSync(portFile, 'utf8').split('\n')[0]

  const tab = await Tab.open(port, baseUrl + '/tests/workspace.html')
  const position = () => tab.evaluate('store.getState().document.assets[0].transform.position[0]')
  assert.equal(await position(), 0)

  // 1. editor edit writes the file
  await tab.evaluate(`(async()=>{edit.setTransform('chair',{position:[2,0,0],rotation:[0,0,0]});await persistence.flushWorkspace()})()`)
  await tab.until(async () => { const st = await tab.evaluate('persistence.usePersistence.getState()'); if (st.status === 'error' || st.status === 'conflict') console.error('persistence:', JSON.stringify(st)); return st.status === 'saved' }, 15000, '保存完成')
  assert.deepEqual(positionOnDisk(), [2, 0, 0], '界面编辑应写入场景文件')
  console.log('PASS: editor edit is written to the scene file')

  // own write must not be mistaken for an external change
  await sleep(3500)
  assert.equal(await tab.evaluate('persistence.usePersistence.getState().externalRevision'), null)
  console.log('PASS: own write does not trigger a reload loop')

  // 2. external change while page stays open
  writeScene(document => { document.meta.name = '外部修改';document.assets[0].transform.position = [7, 0, 0] })
  await tab.until(async () => await tab.evaluate('store.getState().document.assets[0].transform.position[0]') === 7, 20000, '外部修改自动载入')
  const externalNotice = await tab.evaluate('persistence.usePersistence.getState()')
  assert.ok(externalNotice.externalRevision !== null, '顶栏应提示外部更新')
  assert.equal(externalNotice.status, 'saved')
  assert.equal(await tab.evaluate('store.getState().document.meta.name'), '外部修改')
  assert.equal(await tab.evaluate('edit.historyUnits().length'), 0, '外部更新后撤销历史重置')
  assert.deepEqual(positionOnDisk(), [7, 0, 0])
  console.log('PASS: external file change is applied while the page stays open')

  // 3. invalid file keeps the current view; repair recovers
  writeFileSync(sceneFile, '{"meta":{"id":"room",')
  await tab.until(async () => await tab.evaluate('persistence.usePersistence.getState().status') === 'error', 20000, '非法文件提示')
  assert.equal(await position(), 7, '非法文件不得清空当前画面')
  assert.match(await tab.evaluate('persistence.usePersistence.getState().message'), /无法读取/)
  writeScene(document => { document.meta.name = '修复后';document.assets[0].transform.position = [8, 0, 0] })
  await tab.until(async () => await tab.evaluate('store.getState().document.assets[0].transform.position[0]') === 8, 20000, '修复后自动恢复')
  assert.equal(await tab.evaluate('store.getState().document.meta.name'), '修复后')
  console.log('PASS: invalid file preserves the current view and recovery reloads it')

  // 4. pending local edits vs external change: neither side is silently lost
  await tab.evaluate(`(async()=>{
    const nativeFetch=window.fetch;
    window.__restoreFetch=()=>{window.fetch=nativeFetch};
    window.fetch=(url,options)=>options?.method==='POST'?Promise.reject(Error('offline')):nativeFetch(url,options);
    edit.setTransform('chair',{position:[3,0,0],rotation:[0,0,0]});
    try{await persistence.flushWorkspace()}catch{}
  })()`)
  await tab.until(async () => await tab.evaluate('persistence.usePersistence.getState().status') === 'offline', 10000, '离线待保存')
  writeScene(document => { document.meta.name = '外部冲突';document.assets[0].transform.position = [9, 0, 0] })
  await tab.until(async () => await tab.evaluate('persistence.usePersistence.getState().status') === 'conflict', 25000, '冲突提示')
  assert.equal(await position(), 3, '有本地未提交修改时不得自动替换画面')
  assert.equal(await tab.evaluate('store.getState().document.meta.name'), '修复后')
  assert.deepEqual(positionOnDisk(), [9, 0, 0], '外部文件不应被本地队列覆盖')
  // 恢复网络后强制提交也必须被后端拒绝
  await tab.evaluate('(async()=>{window.__restoreFetch();await persistence.flushWorkspace().catch(()=>{})})()')
  assert.equal(await tab.evaluate('persistence.usePersistence.getState().status'), 'conflict')
  assert.deepEqual(positionOnDisk(), [9, 0, 0])
  // 显式重新加载 -> 载入文件版本
  await tab.evaluate('persistence.reloadWorkspaceFromFile()')
  assert.equal(await position(), 9)
  assert.equal(await tab.evaluate('store.getState().document.meta.name'), '外部冲突')
  console.log('PASS: external change with pending local edits reports a conflict and loses neither side')

  // 5. reopen reads the latest file
  await tab.evaluate(`(async()=>{edit.setTransform('chair',{position:[4,0,0],rotation:[0,0,0]});await persistence.flushWorkspace()})()`)
  await tab.until(async () => await tab.evaluate('persistence.usePersistence.getState().status') === 'saved', 10000, '再次保存')
  writeScene(document => { document.meta.name = '外部最终';document.assets[0].transform.position = [11, 0, 0] })
  await tab.send('Page.reload', { ignoreCache: true })
  await tab.until(() => tab.evaluate('document.readyState === "complete"').catch(() => false), 30000, '重新加载')
  await tab.evaluate(`(async()=>{window.store=(await import('/core/store.ts')).useSceneStore;window.edit=(await import('/core/edit.ts')).edit;window.persistence=await import('/core/persistence.ts');await store.getState().loadScene('room')})()`)
  assert.equal(await position(), 11, '重新打开应读取最新文件')
  assert.equal(await tab.evaluate('store.getState().document.meta.name'), '外部最终')
  console.log('PASS: reopening reads the latest scene file')

  // 6. two tabs converge through the file
  const other = await Tab.open(port, baseUrl + '/tests/workspace.html')
  try {
    assert.equal(await other.evaluate('store.getState().document.assets[0].transform.position[0]'), 11)
    await tab.evaluate(`(async()=>{edit.setTransform('chair',{position:[12,0,0],rotation:[0,0,0]});await persistence.flushWorkspace()})()`)
    await other.until(async () => await other.evaluate('store.getState().document.assets[0].transform.position[0]') === 12, 25000, '第二标签页同步')
    await other.evaluate(`(async()=>{edit.setTransform('chair',{position:[13,0,0],rotation:[0,0,0]});await persistence.flushWorkspace()})()`)
    await tab.until(async () => await tab.evaluate('store.getState().document.assets[0].transform.position[0]') === 13, 25000, '第一标签页同步')
    assert.deepEqual(positionOnDisk(), [13, 0, 0])
    console.log('PASS: two tabs converge through the scene file')
  } finally { other.close() }

  console.log('ALL SCENE FILE BROWSER CHECKS PASSED')
} finally {
  if (browser && browser.exitCode === null) {
    const exited = new Promise(resolve => browser.once('exit', resolve))
    browser.kill();await exited
  }
  await vite.close()
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }
  catch { console.warn(`临时浏览器目录仍被占用，可稍后清理：${root}`) }
}
