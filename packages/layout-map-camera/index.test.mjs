import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAP_ASPECT, fallbackBounds, fitMapCamera, fitViewHeight, mapCamera, normalizeBounds,
  panMap, uvToWorldXZ, viewHeightLimits, worldToUv, zoomMap, flyViewTo, focusMap,
} from './index.mjs'

const bounds = { min: [-100, 0, -40], max: [100, 20, 40] }

test('包围盒归一化：中心/尺寸/半径', () => {
  const b = normalizeBounds(bounds)
  assert.deepEqual(b.center, [0, 10, 0])
  assert.deepEqual(b.size, [200, 20, 80])
  assert.equal(b.radius, Math.hypot(200, 20, 80) / 2)
})

test('非法包围盒直接拒绝，不做静默兜底', () => {
  assert.throws(() => normalizeBounds({ min: [0, 0, 0], max: [-1, 1, 1] }), /max/)
  assert.throws(() => normalizeBounds({ min: [0, 0], max: [1, 1] }), /三维/)
  assert.throws(() => normalizeBounds(null), /包围盒/)
})

test('取景高度取宽高中更受限的一边', () => {
  // 长边 200、短边 80；方形画幅下 200 才是约束
  const square = fitViewHeight(bounds)
  // 16:9 画幅横向更宽，同样的 X 跨度只需要更小的取景高度
  const wide = fitViewHeight(bounds, 16 / 9)
  assert.ok(square > 200 && square < 240)
  assert.ok(wide < square, '宽画幅所需取景高度应更小')
  // 极窄画幅（1:4）反而被竖向 80 撑开
  assert.ok(fitViewHeight(bounds, 0.25) > 80)
})

test('整场景能装进画面：四个角都在 uv 内', () => {
  const cam = fitMapCamera(bounds)
  const b = normalizeBounds(bounds)
  for (const x of [b.min[0], b.max[0]]) {
    for (const z of [b.min[2], b.max[2]]) {
      const [u, v] = worldToUv(cam, [x, 0, z])
      assert.ok(u >= 0 && u <= 1, `u=${u} 越界`)
      assert.ok(v >= 0 && v <= 1, `v=${v} 越界`)
    }
  }
})

test('正交相机朝向：右=+X、上=-Z，near/far 覆盖整个场景深度', () => {
  const cam = fitMapCamera(bounds)
  assert.equal(cam.projection, 'orthographic')
  assert.deepEqual(cam.up, [0, 0, -1])
  assert.equal(cam.position[0], cam.target[0])
  assert.equal(cam.position[2], cam.target[2])
  assert.ok(cam.position[1] > 20, '相机必须抬到场景最高点之上')
  const b = normalizeBounds(bounds)
  const depth = cam.position[1] - b.min[1]
  assert.ok(cam.near < depth, 'near 必须在场景之内')
  assert.ok(cam.far > depth, 'far 必须越过场景最低点，否则远裁剪面会切掉画面')
})

test('uv→世界 与 世界→uv 往返一致', () => {
  const cam = fitMapCamera(bounds)
  for (const uv of [[0, 0], [1, 1], [0.5, 0.5], [0.13, 0.87]]) {
    const [x, z] = uvToWorldXZ(cam, uv)
    const back = worldToUv(cam, [x, 0, z])
    assert.ok(Math.abs(back[0] - uv[0]) < 1e-12)
    assert.ok(Math.abs(back[1] - uv[1]) < 1e-12)
  }
})

test('uv 方向：左上角是 minX/minZ', () => {
  const cam = fitMapCamera(bounds)
  const [x0, z0] = uvToWorldXZ(cam, [0, 0])
  const [x1, z1] = uvToWorldXZ(cam, [1, 1])
  assert.ok(x0 < x1, 'u 增大 → 世界 X 增大')
  // up=(0,0,-1) ⇒ 画面向上是 -Z，所以 v=0（顶部）对应更小的 Z
  assert.ok(z0 < z1, 'v 增大 → 世界 Z 增大（画面向上是 -Z）')
})

test('锚点缩放：锚点下的世界位置不动', () => {
  const cam = fitMapCamera(bounds)
  const anchorUv = [0.28, 0.71]
  const before = uvToWorldXZ(cam, anchorUv)
  const { camera: after, applied } = zoomMap(cam, { anchorUv, factor: 0.25, bounds })
  const still = uvToWorldXZ(after, anchorUv)
  assert.ok(Math.abs(still[0] - before[0]) < 1e-9, `X 漂移 ${still[0] - before[0]}`)
  assert.ok(Math.abs(still[1] - before[1]) < 1e-9, `Z 漂移 ${still[1] - before[1]}`)
  assert.equal(applied.factor, 0.25)
  assert.ok(Math.abs(after.viewHeight - cam.viewHeight * 0.25) < 1e-9)
})

test('空白处也能缩放：不依赖拾取命中', () => {
  const cam = fitMapCamera(bounds)
  // 扩大取景（factor>1）也必须在无命中情况下成立
  const { camera: out, applied } = zoomMap(cam, { anchorUv: [0.5, 0.5], factor: 4, bounds })
  assert.ok(out.viewHeight > cam.viewHeight)
  assert.equal(applied.factor, 4)
})

test('缩放被取景上下限截断时如实报告', () => {
  const cam = fitMapCamera(bounds)
  const { applied } = zoomMap(cam, { anchorUv: [0.5, 0.5], factor: 1e-9, bounds })
  assert.ok(applied.reason, '触到下限必须报告原因')
  assert.ok(applied.factor > 0)
})

test('平移按画面比例走，且不改变取景高度', () => {
  const cam = fitMapCamera(bounds)
  const moved = panMap(cam, { du: 1, dv: 1, bounds })
  assert.equal(moved.viewHeight, cam.viewHeight)
  assert.ok(Math.abs(moved.center[0] - cam.center[0] - cam.viewHeight * MAP_ASPECT) < 1e-9)
  assert.ok(Math.abs(moved.center[1] - cam.center[1] + cam.viewHeight) < 1e-9, '向下拖画面 → 中心 Z 减小')
})

test('地图点选飞行：镜头落在目标斜上方并看向目标', () => {
  const cam = flyViewTo([12, 3, -5], { distance: 20, bounds })
  assert.equal(cam.projection, 'perspective')
  assert.deepEqual(cam.target, [12, 3, -5])
  assert.ok(cam.position[1] > 3, '必须高于目标点')
  const dist = Math.hypot(cam.position[0] - 12, cam.position[1] - 3, cam.position[2] + 5)
  assert.ok(Math.abs(dist - 20) < 1e-9)
  assert.equal(cam.fovDeg, 50)
  assert.ok(cam.far > 20 * 10, 'far 要留足余量，避免大场景被切')
})

test('飞行的默认距离随场景尺度缩放', () => {
  const small = flyViewTo([0, 0, 0], { bounds: { min: [-1, 0, -1], max: [1, 2, 1] } })
  const large = flyViewTo([0, 0, 0], { bounds: { min: [-500, 0, -500], max: [500, 100, 500] } })
  assert.ok(large.workDistance > small.workDistance * 10)
})

test('取景上下限：下限恒定，上限随场景放大', () => {
  const a = viewHeightLimits({ min: [-1, 0, -1], max: [1, 1, 1] })
  const b = viewHeightLimits(bounds)
  assert.equal(a.min, b.min)
  assert.ok(b.max > a.max)
})

test('兜底包围盒可用', () => {
  const cam = fitMapCamera(fallbackBounds())
  assert.ok(Number.isFinite(cam.viewHeight) && cam.viewHeight > 0)
  assert.ok(Number.isFinite(cam.far))
})

test('非方形画幅下取景与 uv 换算仍然自洽', () => {
  const aspect = 16 / 9
  const cam = mapCamera({ center: [0, 0], viewHeight: 90, bounds, aspect })
  const [x, z] = uvToWorldXZ(cam, [1, 0.5])
  assert.ok(Math.abs(x - (90 * aspect) / 2) < 1e-9, '右边缘应在 viewHeight/2*aspect 处')
  const back = worldToUv(cam, [x, 0, z])
  assert.ok(Math.abs(back[0] - 1) < 1e-12)
})

test('世界坐标直接定位：画面中心就是给的那个世界点', () => {
  const cam = fitMapCamera(bounds)
  const { camera: focused, applied } = focusMap(cam, { center: [-750, 100], viewHeight: 250, bounds })
  assert.deepEqual(focused.center, [-750, 100])
  assert.equal(focused.viewHeight, 250)
  assert.deepEqual(applied.center, [-750, 100])
  // 反证：画面正中 (0.5,0.5) 解出来必须是那个点，且跨帧稳定
  const [x, z] = uvToWorldXZ(focused, [0.5, 0.5])
  assert.ok(Math.abs(x - -750) < 1e-9, `中心 X 漂移 ${x + 750}`)
  assert.ok(Math.abs(z - 100) < 1e-9, `中心 Z 漂移 ${z - 100}`)
})

test('世界坐标定位可省略参数：各自保持原值', () => {
  const cam = fitMapCamera(bounds)
  const onlyCenter = focusMap(cam, { center: [5, 7], bounds }).camera
  assert.deepEqual(onlyCenter.center, [5, 7])
  assert.equal(onlyCenter.viewHeight, cam.viewHeight, '省略 viewHeight 不该改取景范围')

  const onlyHeight = focusMap(cam, { viewHeight: 120, bounds }).camera
  assert.deepEqual(onlyHeight.center, cam.center, '省略 center 不该改中心')
  assert.equal(onlyHeight.viewHeight, 120)
})

test('世界坐标定位同样受取景上下限约束并如实报告', () => {
  const cam = fitMapCamera(bounds)
  const { applied } = focusMap(cam, { viewHeight: 1e-9, bounds })
  assert.ok(applied.reason, '触到下限必须报告原因')
  assert.ok(applied.viewHeight > 0)
})

test('世界坐标定位与 uv 换算互逆：任意 uv 都能还原回同一世界点', () => {
  const bounds2 = { min: [-900, 0, -400], max: [600, 80, 1300] }
  const { camera: focused } = focusMap(fitMapCamera(bounds2), { center: [-425, 250], viewHeight: 800, bounds: bounds2 })
  for (const uv of [[0, 0], [1, 1], [0.37, 0.44], [0.5, 0.5]]) {
    const [x, z] = uvToWorldXZ(focused, uv)
    const back = worldToUv(focused, [x, 0, z])
    assert.ok(Math.abs(back[0] - uv[0]) < 1e-12)
    assert.ok(Math.abs(back[1] - uv[1]) < 1e-12)
  }
})
