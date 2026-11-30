import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer as createMockServer } from 'node:http'

const source = fileURLToPath(new URL('../../src', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'layout-browser-'))
const profile = join(root, 'profile')
const edge = process.env.LAYOUT_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
assert.ok(existsSync(edge), '请设置 LAYOUT_BROWSER 为 Chrome/Edge 可执行文件路径')
mkdirSync(join(root, 'scenes', 'room'), { recursive: true })
const original = { id: 'chair', ref: 'models/chair', transform: { position: [0,0,0], rotation: [0,0,0] } }
writeFileSync(join(root, 'scenes/room/scene.json'), JSON.stringify({ meta: { id: 'room', name: '房间', version: 1, unit: 'm', up: '+Y' }, assets: [original], environment: {}, cameras: [] }))
mkdirSync(join(root, 'scenes', 'garden'))
writeFileSync(join(root, 'scenes/garden/scene.json'), JSON.stringify({ meta: { id: 'garden', name: '花园', version: 1, unit: 'm', up: '+Y' }, assets: [], environment: {}, cameras: [] }))
process.env.LAYOUT_ROOT = root
process.env.LAYOUT_MODEL_TIMEOUT_MS = '5000'
const { createServer } = await import('../../src/node_modules/vite/dist/node/index.js')
const vite = await createServer({ root: source, configFile: resolve(source, 'vite.config.ts'), server: { host: '127.0.0.1', port: 0, open: false } })
let browser, ws
const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(fn, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { const result = await fn(); if (result) return result; await sleep(50) }
  throw new Error('浏览器等待超时')
}
let seq = 0
const calls = new Map()
function send(method, params = {}) {
  const id = ++seq
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { calls.delete(id); reject(new Error(`CDP timeout: ${method}`)) }, 60000)
    calls.set(id, { resolve, reject, timer }); ws.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
  return r.result.value
}

mkdirSync(join(root, 'assets'), { recursive: true })
writeFileSync(join(root, 'assets/model-catalog.json'), JSON.stringify({ models: {
  'models/chair': { id: 'chair', name: 'chair', dimensions: { w: 1, d: 1, h: 1 }, source: { type: 'primitive', shape: 'box' } },
} }))
writeFileSync(join(root, 'scenes/index.json'), JSON.stringify([{ id: 'room', name: 'room' }]))
try {
  await vite.listen()
  const base = `http://127.0.0.1:${vite.httpServer.address().port}`
  browser = spawn(edge, ['--headless=new', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--window-size=1200,900', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { windowsHide: true, stdio: 'ignore' })
  const portFile = join(profile, 'DevToolsActivePort')
  await until(() => existsSync(portFile))
  const port = readFileSync(portFile, 'utf8').split('\n')[0]
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl)
  await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }))
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data), call = calls.get(message.id)
    if (!call) return
    calls.delete(message.id); clearTimeout(call.timer)
    message.error ? call.reject(new Error(message.error.message)) : call.resolve(message.result)
  })
  await send('Page.enable')
  await send('Page.navigate', { url: base + '/?scene=room&editor=1' })
  await until(() => evaluate(`Boolean(window.__engine?.findAssetObject('chair'))`).catch(() => false), 45000)
  async function api(path, input) {
    const response = await fetch(base + '/api/agent-recording/' + path, input === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' }, body: JSON.stringify(input),
    })
    const value = await response.json()
    assert.ok(response.ok, JSON.stringify(value))
    return value
  }
  async function command(action, input) {
    const c = await api(action, input)
    return until(async () => {
      const value = await api('commands/' + c.commandId)
      if (value.status === 'failed') throw Error(value.error)
      return value.status === 'completed' ? value.result : null
    }, 40000)
  }
  const session = await command('start', { goal: 'move chair', editIndex: 1, outputDir: join(root, 'dataset'), sceneId: 'room' })
  const recordingId = session.recordingId
  const call = (name, args) => command('tool', { recordingId, name, args })
  assert.equal((await call('scene.get_state', {})).ok, true)
  assert.equal((await call('asset.adjust_transform', { assetId: 'chair', translate: [2, 0, 0] })).ok, true)
  assert.equal((await call('asset.remove', { assetId: 'missing' })).ok, false)
  assert.equal((await call('not.allowed', {})).ok, false)
  assert.equal((await call('viewport.screenshot', { maxWidth: 256 })).ok, true)
  const completed = await command('stop', { recordingId })
  assert.equal(completed.status, 'completed')
  const events = readFileSync(join(session.directory, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(events.filter(e => e.type === 'tool.started').length, 5)
  assert.equal(events.filter(e => e.type === 'tool.finished').length, 5)
  assert.ok(events.some(e => e.type === 'scene.edit'))
  assert.ok(events.some(e => e.result?.ok === false))
  const screenshot = events.find(e => e.result?.data?.image)?.result.data.image
  assert.ok(screenshot?.file)
  assert.ok(existsSync(join(session.directory, screenshot.file)))
  const final = JSON.parse(readFileSync(join(session.directory, 'final-scene.json'), 'utf8'))
  assert.equal(final.document.assets[0].transform.position[0], 2)
  const saved = await (await fetch(base + '/api/workspaces/room')).json()
  assert.equal(saved.workspace.document.assets[0].transform.position[0], 2)
  console.log('PASS: real browser HTTP start/query/edit/failure/unauthorized/screenshot/stop; scene and PNG persisted')
} finally {
  if (browser && browser.exitCode === null) {
    const exited = new Promise(resolve => browser.once('exit', resolve))
    if (ws?.readyState === WebSocket.OPEN) await send('Browser.close').catch(() => {})
    const closed = await Promise.race([exited.then(() => true), sleep(3000).then(() => false)])
    if (!closed) { browser.kill(); await exited }
  }
  ws?.close()
  await vite.close()
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }
  catch { console.warn(`Temporary browser directory retained: ${root}`) }
}
