import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MAP_SIZE, PILOT_SIZE, MapService } from './service.mjs'

/** 极小的 1x1 PNG，够过 data:image 校验。 */
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wEB9dFLYwAAAABJRU5ErkJggg=='

function makeRoot() {
  return mkdtempSync(join(tmpdir(), 'layout-map-test-'))
}

const scene = {
  sceneId: 'thecity',
  sceneEpoch: 'epoch-1',
  sceneRevision: 1,
  bounds: { min: [-100, 0, -50], max: [100, 30, 50] },
}

/**
 * 假渲染页面：注册后主动轮询所有命令并立即回包。
 * 每收到一条命令就处理一条，直到 stop()。
 */
function attachRenderer(service, opts = {}) {
  const { token } = service.register('owner-test', scene)
  let stopped = false
  const seen = []
  const loop = async () => {
    while (!stopped) {
      const commands = service.poll(token)
      for (const command of commands) {
        seen.push(command)
        const sceneNow = service.renderer.scene
        if (command.kind === 'pick') {
          if (opts.pickMiss) {
            service.reply(token, { commandId: command.commandId, sceneEpoch: sceneNow.sceneEpoch, sceneRevision: sceneNow.sceneRevision, data: null })
          } else {
            // 命中：把 uv 映射到世界（模拟引擎行为）
            const [u, v] = command.point
            const cam = command.camera
            const x = cam.center[0] + (u - 0.5) * cam.viewHeight
            const z = cam.center[1] - (0.5 - v) * cam.viewHeight
            service.reply(token, {
              commandId: command.commandId,
              sceneEpoch: sceneNow.sceneEpoch,
              sceneRevision: sceneNow.sceneRevision,
              data: { assetId: 'asset-1', point: [x, 5, z], distance: 10 },
            })
          }
        } else {
          service.reply(token, {
            commandId: command.commandId,
            sceneEpoch: sceneNow.sceneEpoch,
            sceneRevision: sceneNow.sceneRevision,
            data: { image: PIXEL, width: command.width, height: command.height },
          })
        }
      }
      await new Promise(r => setTimeout(r, 5))
    }
  }
  void loop()
  return { token, seen, stop: () => { stopped = true } }
}

test('map.open 返回整场景地图，尺寸为正方形', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    const frame = await service.control('s1', 'map.open', { label: '测试地图' }, 'r1')
    assert.equal(frame.kind, 'map')
    assert.equal(frame.width, MAP_SIZE)
    assert.equal(frame.height, MAP_SIZE)
    assert.equal(frame.camera.projection, 'orthographic')
    assert.deepEqual(frame.camera.up, [0, 0, -1])
    assert.equal(service.snapshot().sessions.length, 1)
    assert.equal(service.snapshot().sessions[0].label, '测试地图')
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('同一 requestId 重放返回同一结果，参数不同则冲突', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    const a = await service.control('s1', 'map.open', {}, 'same')
    const b = await service.control('s1', 'map.open', {}, 'same')
    assert.equal(a.frameId, b.frameId, '重放不能重新渲染')
    await assert.rejects(
      service.control('s1', 'map.fit', {}, 'same'),
      e => e.code === 'REQUEST_CONFLICT',
    )
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('map.zoom 缩小取景范围，map.fit 恢复整场景', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    const opened = await service.control('s1', 'map.open', {}, 'a')
    const fitHeight = opened.camera.viewHeight
    const zoomed = await service.control('s1', 'map.zoom', { factor: 0.5, anchorUv: [0.5, 0.5] }, 'b')
    assert.ok(zoomed.camera.viewHeight < fitHeight, 'factor<1 应放大（取景高度变小）')
    assert.equal(zoomed.applied.factor, 0.5)
    const refit = await service.control('s1', 'map.fit', {}, 'c')
    assert.ok(Math.abs(refit.camera.viewHeight - fitHeight) < 1e-9, 'fit 应回到整场景')
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('map.pan 平移取景中心但不改取景高度', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    await service.control('s1', 'map.open', {}, 'a')
    const before = service.session('s1').mapCamera
    await service.control('s1', 'map.pan', { du: 0.5, dv: 0 }, 'b')
    const after = service.session('s1').mapCamera
    assert.equal(after.viewHeight, before.viewHeight)
    assert.notEqual(after.center[0], before.center[0])
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('map.point 在空白处也返回世界坐标（不因未命中而失败）', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service, { pickMiss: true })
  try {
    await service.control('s1', 'map.open', {}, 'a')
    const hit = await service.control('s1', 'map.point', { uv: [0.25, 0.75] }, 'b')
    assert.equal(hit.hit, false)
    assert.equal(hit.assetId, null)
    assert.ok(Number.isFinite(hit.x) && Number.isFinite(hit.z))
    assert.equal(hit.y, 0, '未命中应落在地面高度')
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('map.point 命中时返回资产与表面高度', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    await service.control('s1', 'map.open', {}, 'a')
    const hit = await service.control('s1', 'map.point', { uv: [0.5, 0.5] }, 'b')
    assert.equal(hit.hit, true)
    assert.equal(hit.assetId, 'asset-1')
    assert.equal(hit.y, 5)
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('map.fly_to 用 uv 飞行后观察镜头看向该点', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    await service.control('s1', 'map.open', {}, 'a')
    const picked = await service.control('s1', 'map.point', { uv: [0.3, 0.6] }, 'b')
    const frame = await service.control('s1', 'map.fly_to', { uv: [0.3, 0.6], distance: 25 }, 'c')
    assert.equal(frame.kind, 'pilot')
    assert.equal(frame.width, PILOT_SIZE.width)
    assert.equal(frame.camera.projection, 'perspective')
    assert.deepEqual(frame.camera.target, [picked.x, picked.y, picked.z])
    const dist = Math.hypot(
      frame.camera.position[0] - picked.x,
      frame.camera.position[1] - picked.y,
      frame.camera.position[2] - picked.z,
    )
    assert.ok(Math.abs(dist - 25) < 1e-6)
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('map.fly_to 也可直接给世界坐标', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    await service.control('s1', 'map.open', {}, 'a')
    const frame = await service.control('s1', 'map.fly_to', { world: [10, 2, -7] }, 'b')
    assert.deepEqual(frame.camera.target, [10, 2, -7])
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('camera.control 只接受白名单动作，zoom_to 被拒', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    await service.control('s1', 'map.open', {}, 'a')
    const moved = await service.control('s1', 'camera.control', { action: 'turn_left', amount: 10 }, 'b')
    assert.equal(moved.applied.action, 'turn_left')
    await assert.rejects(
      service.control('s1', 'camera.control', { action: 'zoom_to', frameId: 'x', point: [0.5, 0.5] }, 'c'),
      e => e.code === 'INVALID_ARGUMENT',
    )
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('camera.home 把观察镜头送回场景中心上方', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    await service.control('s1', 'map.open', {}, 'a')
    await service.control('s1', 'map.fly_to', { world: [90, 0, 40] }, 'b')
    const home = await service.control('s1', 'camera.home', {}, 'c')
    assert.deepEqual(home.camera.target, [0, 15, 0], '应回到场景包围盒中心')
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('两个会话的相机完全隔离', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    await service.control('alice', 'map.open', {}, 'a')
    await service.control('bob', 'map.open', {}, 'b')
    await service.control('alice', 'map.zoom', { factor: 0.4 }, 'c')
    const alice = service.session('alice').mapCamera
    const bob = service.session('bob').mapCamera
    assert.notEqual(alice.viewHeight, bob.viewHeight, '会话之间不能共享地图相机')
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('未打开地图就操作会被拒绝，并提示先 open', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    await assert.rejects(
      service.control('nobody', 'map.zoom', { factor: 0.5 }, 'a'),
      e => e.code === 'UNBOUND_SESSION' && /map\.open/.test(e.message),
    )
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('渲染页面离线时给出可读错误', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  try {
    await assert.rejects(
      service.control('s1', 'map.open', {}, 'a'),
      e => e.code === 'RENDERER_OFFLINE' && /3D-Layout/.test(e.message),
    )
  } finally { service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('frame.get 只能取自己会话的图', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    const frame = await service.control('alice', 'map.open', {}, 'a')
    const mine = await service.control('alice', 'frame.get', { frameId: frame.frameId }, 'b')
    assert.equal(mine.frameId, frame.frameId)
    await service.control('bob', 'map.open', {}, 'c')
    await assert.rejects(
      service.control('bob', 'frame.get', { frameId: frame.frameId }, 'd'),
      e => e.code === 'FORBIDDEN_FRAME',
    )
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('map.close 移除会话，之后操作要求重新 open', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    await service.control('s1', 'map.open', {}, 'a')
    await service.control('s1', 'map.close', {}, 'b')
    assert.equal(service.snapshot().sessions.length, 0)
    await assert.rejects(service.control('s1', 'map.fit', {}, 'c'), e => e.code === 'UNBOUND_SESSION')
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('场景版本变化后旧地图取景被重置，命令被拒', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    await service.control('s1', 'map.open', {}, 'a')
    await service.control('s1', 'map.zoom', { factor: 0.3 }, 'b')
    const zoomed = service.session('s1').mapCamera.viewHeight
    // 场景内容 revision 变化
    service.register('owner-test', { ...scene, sceneRevision: 2 })
    const reset = service.session('s1').mapCamera.viewHeight
    assert.ok(reset > zoomed, '场景变化后应回到整场景取景')
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('另一页面抢渲染租约会被拒绝', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    assert.throws(() => service.register('other-owner', scene), e => e.code === 'RENDERER_BUSY')
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('缺少包围盒的注册被拒绝', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  try {
    assert.throws(
      () => service.register('o', { sceneId: 's', sceneEpoch: 'e', sceneRevision: 1 }),
      e => e.code === 'INVALID_ARGUMENT',
    )
  } finally { service.close(); rmSync(root, { recursive: true, force: true }) }
})

// ── 世界坐标定位与场景索引 ──────────────────────────────────────

/** 一份带分区结构的索引：两个顶层分区 + 区外散件。 */
const catalog = {
  regions: [
    {
      id: 'g-residential',
      name: '04 西侧低层住宅',
      bounds: { min: [-828, 0, -38], max: [-662, 14, 196] },
      center: [-745, 79],
      viewHeight: 253,
      assetCount: 3,
    },
    {
      id: 'g-commercial',
      name: '05 西侧商业与公共服务',
      bounds: { min: [-662, 0, -182], max: [-286, 40, 298] },
      center: [-474, 58],
      viewHeight: 518,
      assetCount: 2,
    },
  ],
  assets: [
    {
      id: 'road-1', name: 'road-1', ref: 'models/road-1',
      position: [-800, 0, 95], bounds: { min: [-812, 0, 92], max: [-788, 0.2, 98] },
      regionId: 'g-residential',
    },
    {
      id: 'road-2', name: 'road-2', ref: 'models/road-2',
      position: [-775, 0, 95], bounds: { min: [-785, 0, 90], max: [-765, 0.2, 100] },
      regionId: 'g-residential',
    },
    {
      id: 'house-1', name: 'house-1', ref: 'models/house-1',
      position: [-750, 5, 120], bounds: { min: [-755, 0, 115], max: [-745, 11, 125] },
      regionId: 'g-residential',
    },
    {
      id: 'mall-1', name: 'shopping-mall', ref: 'models/mall',
      position: [-400, 0, 100], bounds: { min: [-450, 0, 50], max: [-350, 20, 150] },
      regionId: 'g-commercial',
    },
    {
      id: 'cloud-1', name: 'cloud', ref: 'models/cloud',
      position: [700, 60, 700], bounds: { min: [695, 55, 695], max: [705, 65, 705] },
      regionId: null,
    },
  ],
}

function openWithCatalog(service) {
  service.register('owner-test', scene, catalog)
}

test('map.focus 按世界坐标定位：中心与取景高度都落到相机上', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    openWithCatalog(service)
    await service.control('s1', 'map.open', {}, 'a')
    const focused = await service.control('s1', 'map.focus', { center: [-745, 79], viewHeight: 253 }, 'b')
    assert.deepEqual(focused.camera.center, [-745, 79])
    assert.equal(focused.camera.viewHeight, 253)
    assert.deepEqual(focused.applied.center, [-745, 79])
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('map.focus 只有一个参数时另一个保持原值', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    openWithCatalog(service)
    const opened = await service.control('s1', 'map.open', {}, 'a')
    const onlyCenter = await service.control('s1', 'map.focus', { center: [10, 20] }, 'b')
    assert.deepEqual(onlyCenter.camera.center, [10, 20])
    assert.equal(onlyCenter.camera.viewHeight, opened.camera.viewHeight)
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('map.focus 拒绝空参数与非法坐标', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    openWithCatalog(service)
    await service.control('s1', 'map.open', {}, 'a')
    await assert.rejects(service.control('s1', 'map.focus', {}, 'b'), e => e.code === 'INVALID_ARGUMENT')
    await assert.rejects(service.control('s1', 'map.focus', { center: [1] }, 'c'), e => e.code === 'INVALID_ARGUMENT')
    await assert.rejects(service.control('s1', 'map.focus', { viewHeight: -5 }, 'd'), e => e.code === 'INVALID_ARGUMENT')
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('map.regions 返回分区清单，可按名字筛选', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    openWithCatalog(service)
    await service.control('s1', 'map.open', {}, 'a')
    const all = await service.control('s1', 'map.regions', {}, 'b')
    assert.equal(all.total, 2)
    assert.equal(all.regions[0].name, '04 西侧低层住宅')
    assert.deepEqual(all.regions[0].center, [-745, 79])

    const filtered = await service.control('s1', 'map.regions', { namePattern: '住宅' }, 'c')
    assert.equal(filtered.total, 1)
    assert.equal(filtered.regions[0].id, 'g-residential')
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('map.find_assets 按名字/引用匹配，并可按分区限定', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    openWithCatalog(service)
    await service.control('s1', 'map.open', {}, 'a')

    const roads = await service.control('s1', 'map.find_assets', { namePattern: 'road' }, 'b')
    assert.equal(roads.total, 2)
    assert.deepEqual(roads.assets[0].position, [-800, 0, 95])

    const inRegion = await service.control('s1', 'map.find_assets', { regionId: 'g-commercial' }, 'c')
    assert.equal(inRegion.total, 1)
    assert.equal(inRegion.assets[0].id, 'mall-1')

    // 无 pattern 时匹配全部，包括区外散件
    const everything = await service.control('s1', 'map.find_assets', {}, 'd')
    assert.equal(everything.total, 5)
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('map.find_assets 被 limit 截断时如实报告总数', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    openWithCatalog(service)
    await service.control('s1', 'map.open', {}, 'a')
    const capped = await service.control('s1', 'map.find_assets', { limit: 2 }, 'b')
    assert.equal(capped.total, 5, 'total 是真实总数')
    assert.equal(capped.returned, 2)
    assert.equal(capped.truncated, true)
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('页面未上报索引时，查询给出明确错误而不是空列表', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    await service.control('s1', 'map.open', {}, 'a')
    await assert.rejects(service.control('s1', 'map.regions', {}, 'b'), e => e.code === 'INDEX_UNAVAILABLE')
    await assert.rejects(service.control('s1', 'map.find_assets', {}, 'c'), e => e.code === 'INDEX_UNAVAILABLE')
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('结构损坏的索引被整体丢弃，不影响注册', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  try {
    // 缺 assets 字段：不能悄悄当成「零资产」
    const { token } = service.register('o', scene, { regions: [{ id: 'x' }] })
    assert.ok(token)
    assert.equal(service.renderer.catalog, null)
  } finally { service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('索引里的畸形条目被剔除，好条目保留', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  try {
    service.register('o', scene, {
      regions: [catalog.regions[0], { id: 'bad', name: '坏区' }],
      assets: [catalog.assets[0], { id: 'bad-asset' }],
    })
    assert.equal(service.renderer.catalog.regions.length, 1)
    assert.equal(service.renderer.catalog.assets.length, 1)
  } finally { service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('快照只报索引规模，不把整份清单塞进状态', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    openWithCatalog(service)
    const { renderer: r } = service.snapshot()
    assert.deepEqual(r.catalog, { regions: 2, assets: 5 })
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})

test('索引注册后，场景 revision 变化仍保留索引（只重建取景）', async () => {
  const root = makeRoot()
  const service = new MapService(root, { timeout: 4000 })
  const renderer = attachRenderer(service)
  try {
    openWithCatalog(service)
    await service.control('s1', 'map.open', {}, 'a')
    service.register('owner-test', { ...scene, sceneRevision: 2 }, catalog)
    const regions = await service.control('s1', 'map.regions', {}, 'b')
    assert.equal(regions.total, 2, '换版本后索引照样可查')
  } finally { renderer.stop(); service.close(); rmSync(root, { recursive: true, force: true }) }
})
