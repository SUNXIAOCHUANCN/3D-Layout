/**
 * 正交俯视地图相机（layout-map 模块专用）。
 *
 * 与 packages/visual-camera 的区别：那套是透视观察镜头（有 workDistance/fovDeg），
 * 这套是完全俯视的正交相机，用 viewHeight 表达取景范围，靠 center(XZ) 定位。
 *
 * 坐标约定（与 core/engine.ts 的 makeCaptureCamera 对齐）：
 *   position=(cx, yTop, cz)，target=(cx, 0, cz)，up=(0,0,-1)
 *   → 屏幕右 = 世界 +X，屏幕上 = 世界 -Z
 *   → u∈[0,1] 从左到右，v∈[0,1] 从上到下
 *
 * 全部纯函数：输入相机状态，返回新状态，不改入参。
 */

export const MAP_UP = Object.freeze([0, 0, -1])
/** 地图成图是正方形；若改用非方形出图，把 aspect 传进来即可。 */
export const MAP_ASPECT = 1
export const MIN_VIEW_HEIGHT = 0.25
const MARGIN = 1.08

const num = (v, name) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${name} 必须是有限数字`)
  return v
}
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

/** 从浏览器回报的场景包围盒归一化成可用的边界对象。 */
export function normalizeBounds(input) {
  if (!input || !Array.isArray(input.min) || !Array.isArray(input.max)) throw new Error('缺少场景包围盒')
  const min = input.min.map((v, i) => num(v, `bounds.min[${i}]`))
  const max = input.max.map((v, i) => num(v, `bounds.max[${i}]`))
  if (min.length !== 3 || max.length !== 3) throw new Error('包围盒必须是三维')
  if (max[0] < min[0] || max[1] < min[1] || max[2] < min[2]) throw new Error('包围盒 max 必须不小于 min')
  const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2]
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]]
  const radius = Math.max(Math.hypot(...size) / 2, 1)
  return { min, max, center, size, radius }
}

/** 让整个场景刚好落进画面的取景高度。宽高都要照顾，取更受限的那一边。 */
export function fitViewHeight(bounds, aspect = MAP_ASPECT) {
  const { size } = normalizeBounds(bounds)
  return Math.max(Math.max(size[2], size[0] / aspect) * MARGIN, MIN_VIEW_HEIGHT)
}

/**
 * 由 center/viewHeight 生成可直接交给 engine.captureFromCamera 的相机状态。
 * near/far 按实际深度算——不能吃默认值：公里级场景会被写死的远裁剪面切掉（历史上踩过）。
 */
export function mapCamera({ center, viewHeight, bounds, aspect = MAP_ASPECT }) {
  const b = normalizeBounds(bounds)
  const [cx, cz] = [num(center[0], 'center[0]'), num(center[1], 'center[1]')]
  const vh = Math.max(num(viewHeight, 'viewHeight'), MIN_VIEW_HEIGHT)
  const yTop = b.max[1] + Math.max(vh * 0.6, b.radius * 0.3) + 1
  const near = Math.max(0.01, (yTop - b.max[1]) * 0.5)
  const far = (yTop - b.min[1]) + b.radius * 2
  return {
    projection: 'orthographic',
    position: [cx, yTop, cz],
    target: [cx, 0, cz],
    up: [...MAP_UP],
    near,
    far,
    viewHeight: vh,
    // 相机自身定位信息（不参与渲染，供面板与往返换算使用）
    center: [cx, cz],
    aspect,
  }
}

/** 初始地图：整场景居中、刚好装满。 */
export function fitMapCamera(bounds, aspect = MAP_ASPECT) {
  const b = normalizeBounds(bounds)
  return mapCamera({ center: [b.center[0], b.center[2]], viewHeight: fitViewHeight(b, aspect), bounds: b, aspect })
}

/** 取景高度的合法区间：太靠近会抖，太远没有意义。 */
export function viewHeightLimits(bounds) {
  const b = normalizeBounds(bounds)
  return { min: MIN_VIEW_HEIGHT, max: Math.max(b.radius * 8, MIN_VIEW_HEIGHT * 4) }
}

/** 画面归一化坐标 → 世界 XZ。越界也照算（地图上点在画面外时要能表达）。 */
export function uvToWorldXZ(camera, uv) {
  const [u, v] = [num(uv[0], 'uv[0]'), num(uv[1], 'uv[1]')]
  const cx = camera.center[0]
  const cz = camera.center[1]
  const aspect = camera.aspect ?? MAP_ASPECT
  return [cx + (u - 0.5) * camera.viewHeight * aspect, cz - (0.5 - v) * camera.viewHeight]
}

/** 世界坐标（任意一点，取 XZ）→ 画面归一化坐标，供面板画标记。 */
export function worldToUv(camera, point) {
  const cx = camera.center[0]
  const cz = camera.center[1]
  const aspect = camera.aspect ?? MAP_ASPECT
  const u = 0.5 + (num(point[0], 'point[0]') - cx) / (camera.viewHeight * aspect)
  // 与 uvToWorldXZ 互逆：z = cz - (0.5 - v) * viewHeight ⇒ v = 0.5 + (z - cz) / viewHeight
  const v = 0.5 + (num(point[2], 'point[2]') - cz) / camera.viewHeight
  return [u, v]
}

/**
 * 以画面上的某一点为锚放大/缩小：锚点下面的世界位置保持不动。
 * 不需要拾取——空白处缩放同样成立，这是它比透视 zoom_to 好用的地方。
 */
export function zoomMap(camera, { anchorUv = [0.5, 0.5], factor, bounds, aspect }) {
  const a = Math.max(num(factor, 'factor'), 1e-6)
  const limits = viewHeightLimits(bounds)
  const nextHeight = clamp(camera.viewHeight * a, limits.min, limits.max)
  const applied = nextHeight / camera.viewHeight
  const [ax, az] = uvToWorldXZ(camera, anchorUv)
  const asp = aspect ?? camera.aspect ?? MAP_ASPECT
  return {
    camera: mapCamera({
      center: [ax - (anchorUv[0] - 0.5) * nextHeight * asp, az + (0.5 - anchorUv[1]) * nextHeight],
      viewHeight: nextHeight,
      bounds,
      aspect: asp,
    }),
    applied: {
      factor: applied,
      viewHeight: nextHeight,
      ...(applied !== a ? { reason: '取景范围已到上下限' } : {}),
    },
  }
}

/**
 * 用**世界坐标**直接定位取景：中心给世界 XZ，viewHeight 给取景范围（两者都可省略）。
 *
 * 这是给 agent 的主入口。zoomMap 的 anchorUv 是帧局部的：它只对产生它的那张图成立，
 * 而移动镜头本身就会换帧，于是「看 A → 目测 uv → 按 uv 缩放」这条路每一步都得重新反解。
 * 世界坐标是场景的绝对坐标（资产 transform / map.point 返回的就是它），跨帧稳定。
 *
 * center 省略 = 保持当前中心；viewHeight 省略 = 保持当前取景高度。
 */
export function focusMap(camera, { center, viewHeight, bounds, aspect }) {
  const limits = viewHeightLimits(bounds)
  const asp = aspect ?? camera.aspect ?? MAP_ASPECT
  const wanted = viewHeight === undefined ? camera.viewHeight : num(viewHeight, 'viewHeight')
  const vh = clamp(wanted, limits.min, limits.max)
  const cx = center === undefined ? camera.center[0] : num(center[0], 'center[0]')
  const cz = center === undefined ? camera.center[1] : num(center[1], 'center[1]')
  return {
    camera: mapCamera({ center: [cx, cz], viewHeight: vh, bounds, aspect: asp }),
    applied: {
      center: [cx, cz],
      viewHeight: vh,
      ...(vh !== wanted ? { reason: '取景范围已到上下限' } : {}),
    },
  }
}

/**
 * 平移取景中心。du/dv 是画面比例（1 = 整整一屏），正值把镜头中心推向画面右侧/下方，
 * 也就是画面内容往左上走——和“抓地图拖动”的方向一致。
 */
export function panMap(camera, { du = 0, dv = 0, bounds, aspect }) {
  const asp = aspect ?? camera.aspect ?? MAP_ASPECT
  const dx = num(du, 'du') * camera.viewHeight * asp
  const dz = -num(dv, 'dv') * camera.viewHeight
  return mapCamera({
    center: [camera.center[0] + dx, camera.center[1] + dz],
    viewHeight: camera.viewHeight,
    bounds,
    aspect: asp,
  })
}

/** 地图上点一下之后，把透视观察镜头放到该点上方斜看下去。 */
export function flyViewTo(point, { distance, bounds, aspect = 4 / 3 } = {}) {
  const b = normalizeBounds(bounds)
  const p = [num(point[0], 'point[0]'), num(point[1], 'point[1]'), num(point[2], 'point[2]')]
  const d = Math.max(num(distance ?? b.radius * 0.18, 'distance'), 0.5)
  // 斜上方 45° 附近：既能看清平面上是什么，也不会正俯视丢掉的立体感
  const dir = [0.55, 1, 0.55]
  const length = Math.hypot(...dir)
  const offset = dir.map(v => (v / length) * d)
  return {
    projection: 'perspective',
    position: [p[0] + offset[0], p[1] + offset[1], p[2] + offset[2]],
    target: [...p],
    up: [0, 1, 0],
    near: Math.max(0.01, d / 2000),
    far: Math.max(d * 40, b.radius * 12, 500),
    fovDeg: 50,
    workDistance: d,
    aspect,
  }
}

/** 场景给不了包围盒时的兜底地图相机（不应发生，但别让面板白屏）。 */
export function fallbackBounds() {
  return normalizeBounds({ min: [-10, 0, -10], max: [10, 5, 10] })
}
