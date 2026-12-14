/**
 * layout-map 端到端检查：真的起一个 HTTP 服务，模拟浏览器渲染页面 +
 * 模型客户端，把 map.open → zoom → point → fly_to 走通。
 *
 * 用 node:test 但不依赖外部框架；跑法：
 *   node --test server/layout-map/e2e.test.mjs
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createLayoutMapApi } from './service.mjs'

const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wEB9dFLYwAAAABJRU5ErkJggg=='
const BOUNDS = { min: [-120, 0, -60], max: [120, 25, 60] }

/** 起服务并用真实 HTTP 调用；返回 { base, api, stop } */
async function boot() {
  const root = mkdtempSync(join(tmpdir(), 'layout-map-e2e-'))
  const api = createLayoutMapApi(root, { timeout: 4000 })
  const server = createServer((req, res) => {
    if (api.handle(req, res)) return
    res.statusCode = 404
    res.end('not found')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  return {
    base,
    api,
    key: api.service.controlToken,
    stop: async () => {
      api.close()
      await new Promise(resolve => server.close(resolve))
      rmSync(root, { recursive: true, force: true })
    },
  }
}

async function control(base, key, sessionId, operation, args = {}) {
  const response = await fetch(base + '/api/layout-map/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ sessionId, operation, args, requestId: `${operation}-${Math.random()}` }),
  })
  const json = await response.json()
  if (!response.ok) throw Object.assign(new Error(json.error?.message ?? '失败'), { code: json.error?.code })
  return json.data
}

/** 模拟浏览器：注册 + 持续轮询并回包，直到 stop */
async function startRenderer(base, opts = {}) {
  const register = await fetch(base + '/api/layout-map/renderer/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
    body: JSON.stringify({
      owner: 'e2e-renderer',
      scene: { sceneId: 'thecity', sceneEpoch: 'e-1', sceneRevision: 1, bounds: BOUNDS },
    }),
  })
  const { token } = await register.json()
  let stopped = false
  const handled = []
  const loop = async () => {
    while (!stopped) {
      const pollRes = await fetch(base + '/api/layout-map/renderer/poll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
        body: JSON.stringify({ token }),
      })
      const { commands } = await pollRes.json()
      for (const command of commands) {
        handled.push(command.kind)
        const scene = { sceneEpoch: 'e-1', sceneRevision: 1 }
        let data
        if (command.kind === 'pick') {
          if (!opts.miss) {
            const [u, v] = command.point
            const cam = command.camera
            data = {
              assetId: 'asset-e2e',
              point: [cam.center[0] + (u - 0.5) * cam.viewHeight, 8, cam.center[1] - (0.5 - v) * cam.viewHeight],
              distance: 12,
            }
          } else data = null
        } else {
          data = { image: PIXEL, width: command.width, height: command.height }
        }
        await fetch(base + '/api/layout-map/renderer/reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
          body: JSON.stringify({ token, commandId: command.commandId, ...scene, data }),
        })
      }
      await new Promise(r => setTimeout(r, 10))
    }
  }
  void loop()
  return { token, handled, stop: () => { stopped = true } }
}

test('HTTP 端到端：map.open → zoom → point → fly_to', async () => {
  const { base, key, stop } = await boot()
  const renderer = await startRenderer(base)
  try {
    const opened = await control(base, key, 'model', 'map.open', { label: 'e2e' })
    assert.equal(opened.kind, 'map')
    assert.equal(opened.width, 1024)

    const zoomed = await control(base, key, 'model', 'map.zoom', { factor: 0.5, anchorUv: [0.4, 0.6] })
    assert.ok(zoomed.camera.viewHeight < opened.camera.viewHeight)

    const point = await control(base, key, 'model', 'map.point', { uv: [0.4, 0.6] })
    assert.equal(point.hit, true)
    assert.equal(point.assetId, 'asset-e2e')

    const flown = await control(base, key, 'model', 'map.fly_to', { uv: [0.4, 0.6], distance: 30 })
    assert.equal(flown.kind, 'pilot')
    assert.deepEqual(flown.camera.target, [point.x, point.y, point.z])

    assert.ok(renderer.handled.includes('pick'), '地图点选必须真的发出 pick 命令')
    assert.ok(renderer.handled.filter(k => k === 'capture').length >= 3)
  } finally { renderer.stop(); await stop() }
})

test('HTTP 面板代理：无需 token，但拒绝 Agent 专属操作', async () => {
  const { base, stop } = await boot()
  const renderer = await startRenderer(base)
  try {
    const res = await fetch(base + '/api/layout-map/console', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
      body: JSON.stringify({ operation: 'map.open', args: { label: '面板' } }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.data.kind, 'map')

    const forbidden = await fetch(base + '/api/layout-map/console', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
      body: JSON.stringify({ operation: 'frame.get', args: { frameId: 'frame-x' } }),
    })
    assert.equal(forbidden.status, 403, '面板不能执行 frame.get')
  } finally { renderer.stop(); await stop() }
})

test('HTTP 跨来源请求被拒', async () => {
  const { base, stop } = await boot()
  try {
    const res = await fetch(base + '/api/layout-map/status', { headers: { Origin: 'http://evil.example' } })
    assert.equal(res.status, 403)
  } finally { await stop() }
})

test('status 在不带任何凭据时可读（面板轮询用）', async () => {
  const { base, stop } = await boot()
  try {
    const res = await fetch(base + '/api/layout-map/status')
    assert.equal(res.status, 200)
    const state = await res.json()
    assert.equal(state.renderer.online, false)
    assert.deepEqual(state.sessions, [])
  } finally { await stop() }
})

// ── 世界坐标通道：注册时带索引，之后按坐标定位与查询 ────────────

const E2E_CATALOG = {
  regions: [
    {
      id: 'g-res',
      name: '04 西侧低层住宅',
      bounds: { min: [-828, 0, -38], max: [-662, 14, 196] },
      center: [-745, 79],
      viewHeight: 253,
      assetCount: 2,
    },
  ],
  assets: [
    {
      id: 'road-1', name: 'road-1', ref: 'models/road-1',
      position: [-800, 0, 95], bounds: { min: [-812, 0, 92], max: [-788, 0.2, 98] },
      regionId: 'g-res',
    },
    {
      id: 'house-1', name: 'house-1', ref: 'models/house-1',
      position: [-750, 5, 120], bounds: { min: [-755, 0, 115], max: [-745, 11, 125] },
      regionId: 'g-res',
    },
  ],
}

/** 带索引注册的渲染页面：注册体多一个 catalog，其余回包逻辑与普通渲染页面一致 */
async function startIndexedRenderer(base) {
  const register = await fetch(base + '/api/layout-map/renderer/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
    body: JSON.stringify({
      owner: 'e2e-indexed',
      scene: { sceneId: 'thecity', sceneEpoch: 'e-1', sceneRevision: 1, bounds: BOUNDS },
      catalog: E2E_CATALOG,
    }),
  })
  const { token } = await register.json()
  let stopped = false
  const loop = async () => {
    while (!stopped) {
      const pollRes = await fetch(base + '/api/layout-map/renderer/poll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
        body: JSON.stringify({ token }),
      })
      const { commands } = await pollRes.json()
      for (const command of commands) {
        await fetch(base + '/api/layout-map/renderer/reply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
          body: JSON.stringify({
            token,
            commandId: command.commandId,
            sceneEpoch: 'e-1',
            sceneRevision: 1,
            data: { image: PIXEL, width: command.width, height: command.height },
          }),
        })
      }
      await new Promise(r => setTimeout(r, 10))
    }
  }
  void loop()
  return { token, stop: () => { stopped = true } }
}

test('HTTP 端到端：regions → focus → find_assets 全走世界坐标，不碰 uv', async () => {
  const { base, key, stop } = await boot()
  const renderer = await startIndexedRenderer(base)
  try {
    await control(base, key, 'model', 'map.open', { label: '索引' })

    // 1. 先拿索引
    const regions = await control(base, key, 'model', 'map.regions', {})
    assert.equal(regions.total, 1)
    const region = regions.regions[0]
    assert.equal(region.name, '04 西侧低层住宅')
    assert.deepEqual(region.center, [-745, 79])

    // 2. 用索引给的中心与 viewHeight 一把框到位，全程没有 uv
    const focused = await control(base, key, 'model', 'map.focus', {
      center: region.center,
      viewHeight: region.viewHeight,
    })
    assert.deepEqual(focused.camera.center, [-745, 79])
    assert.equal(focused.camera.viewHeight, 253)
    assert.equal(focused.width, 1024, '应该返回一张新的地图画面')

    // 3. 查路面件坐标，直接可用于几何计算
    const roads = await control(base, key, 'model', 'map.find_assets', { namePattern: 'road' })
    assert.equal(roads.total, 1)
    assert.deepEqual(roads.assets[0].position, [-800, 0, 95])

    // 状态里只报规模，不夹带清单本体
    const status = await (await fetch(base + '/api/layout-map/status')).json()
    assert.deepEqual(status.renderer.catalog, { regions: 1, assets: 2 })
  } finally { renderer.stop(); await stop() }
})

test('面板代理也能用新工具（否则用户在面板里调用会 403）', async () => {
  const { base, stop } = await boot()
  const renderer = await startIndexedRenderer(base)
  try {
    const call = operation => fetch(base + '/api/layout-map/console', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
      body: JSON.stringify({ operation, args: {} }),
    })
    // 面板会话也要先打开地图，否则是 UNBOUND_SESSION 而不是权限问题
    const opened = await call('map.open')
    assert.equal(opened.status, 200)
    for (const operation of ['map.regions', 'map.find_assets']) {
      const res = await call(operation)
      assert.equal(res.status, 200, `${operation} 应被面板放行`)
    }
  } finally { renderer.stop(); await stop() }
})
