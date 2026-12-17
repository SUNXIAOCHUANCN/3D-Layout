/**
 * layout-map 服务：正交俯视地图 + 透视观察镜头的独立会话服务。
 *
 * 与 server/visual-observer 的关系：**并列、互不依赖**。
 * 那套服务是「主 Agent 部署视觉子观察者」；这套是「一个会话一台地图相机 + 一台观察镜头」。
 * 复用浏览器侧同一种协议形态（register → poll → reply 的离屏渲染通道），
 * 但端点是 /api/layout-map/*，状态与凭据目录是 .data/layout-map/，互不干扰。
 *
 * 会话模型：
 *   session = { sessionId, mapCamera（正交）, pilotCamera（透视）, view: 'map'|'pilot' }
 *   每个 session 完全独立：两个窗口各自开地图、各自飞行，互不踩。
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  fitMapCamera, fitViewHeight, flyViewTo, focusMap, mapCamera, normalizeBounds,
  panMap, uvToWorldXZ, viewHeightLimits, zoomMap,
} from '../../packages/layout-map-camera/index.mjs'

export const MAP_SIZE = 1024
export const PILOT_SIZE = { width: 800, height: 600 }
export const MAP_ASPECT = MAP_SIZE / MAP_SIZE

const clean = value => structuredClone(value)
const id = prefix => `${prefix}-${randomUUID()}`

export class MapError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status }
}
function assert(condition, code, message, status) { if (!condition) throw new MapError(code, message, status) }

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > 16 * 1024 * 1024) { reject(new MapError('TOO_LARGE', '请求过大', 413)); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) }
      catch { reject(new MapError('INVALID_ARGUMENT', 'JSON 格式错误')) }
    })
    req.on('error', reject)
  })
}

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

const isVec2 = v => Array.isArray(v) && v.length === 2 && v.every(n => typeof n === 'number' && Number.isFinite(n))
const isVec3 = v => Array.isArray(v) && v.length === 3 && v.every(n => typeof n === 'number' && Number.isFinite(n))

/** 观察镜头的动作集合：只保留地图场景用得上的（不含 zoom_to，飞过去用 map.fly_to）。 */
const PILOT_ACTIONS = ['pan_left', 'pan_right', 'pan_up', 'pan_down', 'turn_left', 'turn_right', 'turn_up', 'turn_down', 'zoom_in', 'zoom_out']

function validatePilotAction(input) {
  assert(input && PILOT_ACTIONS.includes(input.action), 'INVALID_ARGUMENT', `未知镜头动作；可用：${PILOT_ACTIONS.join(', ')}`)
  if (input.amount !== undefined) {
    assert(typeof input.amount === 'number' && Number.isFinite(input.amount) && input.amount > 0, 'INVALID_ARGUMENT', 'amount 必须为有限正数')
    if (input.action === 'zoom_in') assert(input.amount < 1, 'INVALID_ARGUMENT', 'zoom_in 的 amount 必须小于 1')
  }
  return input
}

/** 透视观察镜头的位移数学（与 packages/visual-camera 同口径，但不共享代码）。 */
function movePilot(original, input, aspect = PILOT_SIZE.width / PILOT_SIZE.height) {
  validatePilotAction(input)
  const cam = structuredClone(original)
  const sub = (a, b) => a.map((n, i) => n - b[i])
  const add = (a, b) => a.map((n, i) => n + b[i])
  const mul = (a, n) => a.map(v => v * n)
  const len = a => Math.hypot(...a)
  const unit = a => mul(a, 1 / Math.max(len(a), 1e-9))
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
  const f = unit(sub(cam.target, cam.position))
  const right = unit(cross(f, [0, 1, 0]))
  const up = unit(cross(right, f))
  const { action } = input
  const amount = input.amount ?? (action.startsWith('pan') ? 0.2 : action.startsWith('turn') ? 15 : 0.25)
  let actual = amount
  let reason
  if (action.startsWith('pan')) {
    const height = 2 * cam.workDistance * Math.tan((cam.fovDeg * Math.PI) / 360)
    const horizontal = action.endsWith('left') || action.endsWith('right')
    const sign = action.endsWith('left') || action.endsWith('down') ? -1 : 1
    const delta = mul(horizontal ? right : up, amount * height * (horizontal ? aspect : 1) * sign)
    cam.position = add(cam.position, delta)
    cam.target = add(cam.target, delta)
  } else if (action.startsWith('turn')) {
    let yaw = Math.atan2(f[0], -f[2])
    let pitch = Math.asin(Math.max(-1, Math.min(1, f[1])))
    const radians = (amount * Math.PI) / 180
    if (action.endsWith('left')) yaw -= radians
    if (action.endsWith('right')) yaw += radians
    if (action.endsWith('up') || action.endsWith('down')) {
      const proposed = pitch + (action.endsWith('up') ? radians : -radians)
      const limit = (89 * Math.PI) / 180
      const next = Math.max(-limit, Math.min(limit, proposed))
      actual = (Math.abs(next - pitch) * 180) / Math.PI
      if (next !== proposed) reason = '俯仰限制为正负 89 度'
      pitch = next
    }
    const direction = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)]
    cam.target = add(cam.position, mul(direction, cam.workDistance))
  } else {
    const safety = Math.max(cam.near * 4, 0.1)
    const distance = cam.workDistance
    if (action === 'zoom_in') {
      actual = Math.min(amount, Math.max(0, 1 - safety / distance))
      if (actual !== amount) reason = '最小安全距离'
    }
    const delta = mul(f, distance * actual * (action === 'zoom_in' ? 1 : -1))
    cam.position = add(cam.position, delta)
    cam.workDistance = Math.max(safety, distance * (action === 'zoom_in' ? 1 - actual : 1 + actual))
    cam.target = add(cam.position, mul(f, cam.workDistance))
  }
  assert([...cam.position, ...cam.target, cam.workDistance].every(Number.isFinite), 'INVALID_ARGUMENT', '镜头幅度超出可表示范围')
  return { camera: cam, applied: { action, amount: actual, usedDefault: input.amount === undefined, ...(reason ? { reason } : {}) } }
}

export class MapService {
  constructor(root, { timeout = 25000, leaseMs = 8000 } = {}) {
    this.root = root
    this.nodeFrames = new Map()
    this.directory = join(root, '.data', 'layout-map')
    mkdirSync(join(this.directory, 'frames'), { recursive: true })
    this.tokenPath = join(this.directory, 'control-token')
    if (!existsSync(this.tokenPath)) writeFileSync(this.tokenPath, randomBytes(32).toString('hex'), { mode: 0o600 })
    this.controlToken = readFileSync(this.tokenPath, 'utf8').trim()
    const editTokenPath = join(this.directory, 'edit-token')
    if (!existsSync(editTokenPath)) writeFileSync(editTokenPath, randomBytes(32).toString('hex'), { mode: 0o600 })
    this.editToken = readFileSync(editTokenPath, 'utf8').trim()
    this.sessions = new Map()
    this.commands = new Map()
    this.frames = new Map()
    this.listeners = new Set()
    this.renderer = null
    this.timeout = timeout
    this.leaseMs = leaseMs
    this.closed = false
    this.leaseTimer = setInterval(() => this.sweepLease(), 1000)
    this.leaseTimer.unref()
  }

  sweepLease() {
    if (this.closed) return
    if (this.renderer && !this.online() && !this.renderer.expired) {
      this.renderer.expired = true
      for (const command of [...this.commands.values()]) {
        command.reject(new MapError('RENDERER_OFFLINE', '渲染页面已断线', 503))
      }
      this.publish('renderer.offline')
    }
    // 帧与内存里的临时命令不该无限增长
    while (this.frames.size > 24) this.frames.delete(this.frames.keys().next().value)
  }

  online() { return !!this.renderer && Date.now() - this.renderer.lastSeen < this.leaseMs }

  /** 对外状态：不含相机内部字段以外的敏感信息，但地图状态要够面板画。 */
  snapshot() {
    return clean({
      protocolVersion: 1,
      renderer: {
        online: this.online(),
        ...(this.renderer ? { scene: this.renderer.scene } : {}),
        // 索引体量大，状态里只报规模；完整清单走 map.regions / map.find_assets
        ...(this.renderer?.catalog
          ? { catalog: { regions: this.renderer.catalog.regions.length, assets: this.renderer.catalog.assets.length } }
          : {}),
      },
      sessions: [...this.sessions.values()].map(s => ({
        sessionId: s.sessionId,
        label: s.label,
        view: s.view,
        sceneId: s.sceneId,
        mapCamera: s.mapCamera,
        pilotCamera: s.pilotCamera,
        mapRevision: s.mapRevision,
        cameraRevision: s.cameraRevision,
        frameId: s.frameId,
        updatedAt: s.updatedAt,
      })),
    })
  }

  publish(type = 'state.updated', detail = {}) {
    const payload = `data: ${JSON.stringify({ type, ...detail, state: this.snapshot() })}\n\n`
    for (const res of this.listeners) {
      if (res.writableEnded || res.destroyed) this.listeners.delete(res)
      else res.write(payload)
    }
  }

  // ── 渲染页面（浏览器）──────────────────────────────────────────
  register(owner, scene, catalog) {
    assert(typeof owner === 'string' && owner.length > 0 && owner.length < 150, 'INVALID_ARGUMENT', '无效渲染页面身份')
    assert(scene?.sceneId && scene.sceneEpoch && Number.isSafeInteger(scene.sceneRevision), 'INVALID_ARGUMENT', '场景未就绪')
    assert(isVec3(scene?.bounds?.min) && isVec3(scene?.bounds?.max), 'INVALID_ARGUMENT', '缺少场景包围盒')
    assert(!this.online() || this.renderer.owner === owner, 'RENDERER_BUSY', '另一个页面正在执行渲染', 409)
    const previous = this.renderer
    const changed = !previous || previous.owner !== owner || previous.scene.sceneEpoch !== scene.sceneEpoch || previous.scene.sceneRevision !== scene.sceneRevision
    this.renderer = {
      owner,
      token: previous?.owner === owner ? previous.token : randomBytes(24).toString('hex'),
      lastSeen: Date.now(),
      expired: false,
      scene: clean(scene),
      catalog: this.validateCatalog(catalog),
    }
    if (changed && previous) {
      for (const command of this.commands.values()) command.reject(new MapError('SCENE_CHANGED', '渲染页面或场景内容已改变', 409))
      this.commands.clear()
      // 场景换了，所有地图取景都失效，回到整场景视角
      for (const session of this.sessions.values()) {
        if (session.sceneId !== scene.sceneId) continue
        session.mapCamera = fitMapCamera(scene.bounds, MAP_ASPECT)
        session.mapRevision++
      }
    }
    this.publish()
    return { token: this.renderer.token, state: this.snapshot() }
  }

  rendererAuth(token) {
    assert(this.online() && token === this.renderer.token, 'RENDERER_OFFLINE', '渲染租约失效', 409)
    this.renderer.lastSeen = Date.now()
  }

  /**
   * 校验并归一化浏览器上报的场景索引。
   *
   * 索引是「可选的增强」：老版本页面不上报时不能因此拒绝注册，
   * 但也绝不能把半截数据当真——结构不对就整体丢弃，查询时如实报「没有索引」。
   */
  validateCatalog(input) {
    if (!input || !Array.isArray(input.regions) || !Array.isArray(input.assets)) return null
    const boundsOf = value => {
      if (!value || !isVec3(value.min) || !isVec3(value.max)) return null
      return { min: value.min, max: value.max }
    }
    const regions = []
    for (const region of input.regions) {
      const bounds = boundsOf(region?.bounds)
      if (!region?.id || typeof region.name !== 'string' || !bounds) continue
      if (!isVec2(region.center) || typeof region.viewHeight !== 'number') continue
      regions.push({
        id: region.id,
        name: region.name,
        bounds,
        center: region.center,
        viewHeight: region.viewHeight,
        assetCount: Number.isSafeInteger(region.assetCount) ? region.assetCount : 0,
      })
    }
    const assets = []
    for (const asset of input.assets) {
      if (!asset?.id || !isVec3(asset.position) || typeof asset.ref !== 'string') continue
      assets.push({
        id: asset.id,
        name: typeof asset.name === 'string' ? asset.name : asset.ref,
        ref: asset.ref,
        position: asset.position,
        bounds: boundsOf(asset.bounds) ?? { min: asset.position, max: asset.position },
        regionId: typeof asset.regionId === 'string' ? asset.regionId : null,
      })
    }
    return { regions, assets }
  }

  /** 当前会话场景的索引；没有就明确告知，而不是返回空列表装作查到了。 */
  catalog() {
    const catalog = this.renderer?.catalog
    assert(catalog, 'INDEX_UNAVAILABLE', '页面还没有上报场景索引；请刷新 3D-Layout 页面后再试', 503)
    return catalog
  }

  enqueue(camera, { kind = 'capture', width, height, point, highlightIds, edit } = {}) {
    assert(this.online(), 'RENDERER_OFFLINE', '请先打开 3D-Layout 页面', 503)
    const command = {
      commandId: id('cmd'),
      kind,
      scene: clean(this.renderer.scene),
      camera: clean(camera),
      width,
      height,
      ...(point ? { point } : {}),
      ...(edit ? { edit } : {}),
      ...(highlightIds ? { highlightIds } : {}),
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.commands.delete(command.commandId)
        reject(new MapError('RENDER_TIMEOUT', '渲染超时；镜头未提交', 504))
      }, this.timeout)
      const finish = fn => value => { clearTimeout(timer); this.commands.delete(command.commandId); fn(value) }
      this.commands.set(command.commandId, { command, resolve: finish(resolve), reject: finish(reject) })
      this.publish('render.queued')
    })
  }

  poll(token) {
    this.rendererAuth(token)
    return [...this.commands.values()].filter(c => !c.delivered).map(c => { c.delivered = true; return c.command })
  }

  reply(token, input) {
    this.rendererAuth(token)
    const pending = this.commands.get(input.commandId)
    assert(pending, 'STALE_COMMAND', '命令已经结束或取消', 409)
    const scene = this.renderer.scene
    if (input.sceneEpoch !== scene.sceneEpoch || input.sceneRevision !== scene.sceneRevision) {
      pending.reject(new MapError('SCENE_CHANGED', '渲染场景版本不一致', 409))
      return
    }
    if (input.error) pending.reject(new MapError(input.error.code ?? 'RENDER_FAILED', input.error.message ?? '渲染失败', 409))
    else pending.resolve(input.data)
  }

  // ── 会话 ──────────────────────────────────────────────────────
  session(sessionId) {
    const session = this.sessions.get(sessionId)
    assert(session, 'UNBOUND_SESSION', '当前会话还没有打开地图，请先调用 map.open', 403)
    return session
  }

  openSession(sessionId, label) {
    assert(typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length < 200, 'INVALID_ARGUMENT', '缺少会话身份')
    assert(this.online(), 'RENDERER_OFFLINE', '请先打开 3D-Layout 页面', 503)
    const scene = this.renderer.scene
    const bounds = normalizeBounds(scene.bounds)
    let session = this.sessions.get(sessionId)
    if (!session || session.sceneId !== scene.sceneId) {
      session = {
        sessionId,
        label: label ?? `地图 ${sessionId.slice(-6)}`,
        sceneId: scene.sceneId,
        // 打开即整场景适配
        mapCamera: fitMapCamera(bounds, MAP_ASPECT),
        // 观察镜头初始就悬在场景中心上方斜看，用户能立刻看到东西
        pilotCamera: flyViewTo(bounds.center, { distance: bounds.radius * 0.55, bounds }),
        view: 'map',
        mapRevision: 0,
        cameraRevision: 0,
        frameId: null,
        updatedAt: new Date().toISOString(),
      }
      this.sessions.set(sessionId, session)
    }
    session.label = label ?? session.label
    return session
  }

  async captureMap(session) {
    const scene = this.renderer.scene
    const data = await this.enqueue(session.mapCamera, { width: MAP_SIZE, height: MAP_SIZE })
    assert(typeof data?.image === 'string' && /^data:image\/(jpeg|png);base64,/.test(data.image), 'RENDER_FAILED', '渲染没有返回图片')
    assert(data.width === MAP_SIZE && data.height === MAP_SIZE, 'RENDER_FAILED', '地图尺寸不一致')
    session.mapRevision++
    session.view = 'map'
    return this.recordFrame(session, data, 'map', session.mapCamera)
  }

  async capturePilot(session) {
    const scene = this.renderer.scene
    const { width, height } = PILOT_SIZE
    const data = await this.enqueue(session.pilotCamera, { width, height })
    assert(typeof data?.image === 'string' && /^data:image\/(jpeg|png);base64,/.test(data.image), 'RENDER_FAILED', '渲染没有返回图片')
    assert(data.width === width && data.height === height, 'RENDER_FAILED', '观察镜头尺寸不一致')
    session.cameraRevision++
    session.view = 'pilot'
    return this.recordFrame(session, data, 'pilot', session.pilotCamera)
  }

  recordFrame(session, data, kind, camera) {
    session.frameId = id('frame')
    session.updatedAt = new Date().toISOString()
    const scene = this.renderer.scene
    const frame = {
      frameId: session.frameId,
      sessionId: session.sessionId,
      kind,
      sceneId: scene.sceneId,
      sceneEpoch: scene.sceneEpoch,
      sceneRevision: scene.sceneRevision,
      revision: kind === 'map' ? session.mapRevision : session.cameraRevision,
      camera: clean(camera),
      image: data.image,
      width: data.width,
      height: data.height,
      createdAt: new Date().toISOString(),
    }
    this.frames.set(frame.frameId, frame)
    writeFileSync(join(this.directory, 'frames', `${frame.frameId}.json`), JSON.stringify(frame))
    this.publish('frame.ready', { sessionId: session.sessionId, frameId: frame.frameId })
    return clean(frame)
  }

  /** 在地图当前画面上拾取：返回 uv 对应的世界坐标（含表面高度）。 */
  async pickOnMap(session, uv) {
    assert(isVec2(uv) && uv.every(n => n >= 0 && n <= 1), 'INVALID_ARGUMENT', 'uv 必须是 [0,1] 范围内的两点坐标')
    const data = await this.enqueue(session.mapCamera, { kind: 'pick', width: MAP_SIZE, height: MAP_SIZE, point: uv })
    const scene = this.renderer.scene
    // 空地上（没命中任何资产）也要能用：落到地面高度
    if (!data || !isVec3(data.point)) {
      const [x, z] = uvToWorldXZ(session.mapCamera, uv)
      const groundY = normalizeBounds(scene.bounds).min[1]
      return { x, y: groundY, z, assetId: null, hit: false }
    }
    return { x: data.point[0], y: data.point[1], z: data.point[2], assetId: data.assetId ?? null, point: data.point, hit: true }
  }

  editNode(args) {
    const scene = this.renderer.scene
    assert(typeof args.sceneId === 'string' && /^[\w-]+$/.test(args.sceneId) && scene.sceneId === args.sceneId,
      'WRONG_SCENE', '请打开请求的场景', 409)
    const hash = createHash('sha256').update(readFileSync(join(this.root, 'scenes', args.sceneId, 'scene.json'))).digest('hex')
    assert(hash === scene.fileHash && args.revision === 'sha256:' + hash.slice(0, 16),
      'SCENE_CHANGED', '请等待场景保存并重新读取', 409)
    const { action, mode = 'line', ids, axis, spacing, planId, radius, center, startAngle, sweep, updates } = args
    const vec3 = value => Array.isArray(value) && value.length === 3 && value.every(n => typeof n === 'number' && Number.isFinite(n))
    const idList = list => Array.isArray(list) && list.length >= 2 && list.length <= 64 && new Set(list).size === list.length &&
      list.every(id => typeof id === 'string' && id.length > 0)
    let edit
    if (action === 'preview') {
      assert(['line', 'ring', 'transform'].includes(mode), 'INVALID_ARGUMENT', '未知的排列模式')
      if (mode === 'transform') {
        assert(Array.isArray(updates) && updates.length >= 1 && updates.length <= 256 &&
          new Set(updates.map(update => update?.id)).size === updates.length, 'INVALID_ARGUMENT', '变换参数无效')
        for (const update of updates) {
          assert(update && typeof update.id === 'string' && update.id.length > 0, 'INVALID_ARGUMENT', '缺少物件 ID')
          assert(update.position !== undefined || update.rotation !== undefined || update.scale !== undefined,
            'INVALID_ARGUMENT', '至少给出 position、rotation、scale 中的一项')
          assert(update.position === undefined || vec3(update.position), 'INVALID_ARGUMENT', 'position 必须是三个有限数字')
          assert(update.rotation === undefined || vec3(update.rotation), 'INVALID_ARGUMENT', 'rotation 必须是三个有限数字')
          assert(update.scale === undefined || (vec3(update.scale) && update.scale.every(n => n !== 0)),
            'INVALID_ARGUMENT', 'scale 必须是三个非零有限数字')
        }
        edit = { action, mode, updates }
      } else if (mode === 'ring') {
        assert(idList(ids), 'INVALID_ARGUMENT', '排列参数无效')
        assert(typeof radius === 'number' && Number.isFinite(radius) && radius > 0 && radius <= 10000, 'INVALID_ARGUMENT', 'radius 必须是 0 到 10000 之间的正数')
        assert(center === undefined || (Array.isArray(center) && center.length === 2 && center.every(n => typeof n === 'number' && Number.isFinite(n))), 'INVALID_ARGUMENT', 'center 必须是两个有限数字')
        assert(startAngle === undefined || (typeof startAngle === 'number' && Number.isFinite(startAngle)), 'INVALID_ARGUMENT', 'startAngle 必须是有限数字')
        assert(sweep === undefined || (typeof sweep === 'number' && Number.isFinite(sweep) && sweep !== 0 && Math.abs(sweep) <= 360), 'INVALID_ARGUMENT', 'sweep 必须在 -360 到 360 之间且不为 0')
        edit = { action, mode, ids, radius, ...(center !== undefined ? { center } : {}), ...(startAngle !== undefined ? { startAngle } : {}), ...(sweep !== undefined ? { sweep } : {}) }
      } else {
        assert(idList(ids) && ['x', 'z'].includes(axis) &&
          Number.isFinite(spacing) && spacing > 0 && spacing <= 10000, 'INVALID_ARGUMENT', '排列参数无效')
        edit = { action, mode: 'line', ids, axis, spacing }
      }
    } else {
      assert(['commit', 'undo'].includes(action) && typeof planId === 'string' && /^[a-f0-9-]{36}$/.test(planId),
        'INVALID_ARGUMENT', '编辑动作或预览 ID 无效')
      edit = { action, planId }
    }
    return this.enqueue(null, { kind: 'edit', edit })
  }

  async captureNode(args) {
    const scene = this.renderer.scene
    assert(typeof args.sceneId === 'string' && /^[\w-]+$/.test(args.sceneId) && scene.sceneId === args.sceneId,
      'WRONG_SCENE', '请在 3D-Layout 打开请求的场景', 409)
    const verifyFile = () => {
      const raw = readFileSync(join(this.root, 'scenes', args.sceneId, 'scene.json'))
      const revision = 'sha256:' + createHash('sha256').update(raw).digest('hex').slice(0, 16)
      assert(scene.fileHash && args.revision === "sha256:" + scene.fileHash.slice(0, 16),
        "SCENE_CHANGED", "请等待编辑器保存并载入当前场景版本", 409)
      assert(args.revision === revision, 'SCENE_CHANGED', '场景文件已变化，请重新读取节点', 409)
    }
    verifyFile()
    assert(Array.isArray(args.ids) && args.ids.length && args.ids.every(value => typeof value === 'string'),
      'INVALID_ARGUMENT', '需要非空物件 ID 列表')
    const wanted = new Set(args.ids)
    const members = this.catalog().assets.filter(asset => wanted.has(asset.id))
    assert(members.length === wanted.size, 'SCENE_CHANGED', '实时场景与节点成员不一致，请重新加载场景', 409)
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
    for (const { bounds } of members) for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis], bounds.min[axis])
      max[axis] = Math.max(max[axis], bounds.max[axis])
    }
    const size = max.map((n, i) => n - min[i])
    const target = max.map((n, i) => (n + min[i]) / 2)
    const { preset = 'top', azimuth = 45, elevation = 50, zoom = 1, highlight = true } = args
    assert(['top', 'perspective'].includes(preset) && [azimuth, elevation, zoom].every(Number.isFinite) &&
      elevation >= -80 && elevation <= 89 && zoom >= 0.25 && zoom <= 4 && typeof highlight === 'boolean',
    'INVALID_ARGUMENT', '相机参数无效')
    const radius = Math.max(1, Math.hypot(...size) / 2)
    const distance = radius * 3.6 / zoom
    const angle = azimuth * Math.PI / 180, tilt = elevation * Math.PI / 180
    const offset = preset === 'top'
      ? [0, radius + 10, 0]
      : [Math.sin(angle) * Math.cos(tilt), Math.sin(tilt), Math.cos(angle) * Math.cos(tilt)].map(n => n * distance)
    const camera = {
      projection: preset === 'top' ? 'orthographic' : 'perspective',
      position: target.map((n, i) => n + offset[i]), target,
      up: preset === 'top' ? [0, 0, -1] : [0, 1, 0],
      near: 0.05, far: distance + radius * 30 + 1000,
      ...(preset === 'top' ? { viewHeight: Math.max(2, size[0], size[2]) * 1.25 / zoom } : { fovDeg: 48 }),
    }
    const key = JSON.stringify([scene.sceneEpoch, scene.sceneRevision, args.revision, args.ids, camera, highlight])
    let image = this.nodeFrames.get(key)
    const cached = Boolean(image)
    if (!image) {
      const data = await this.enqueue(camera, { width: 640, height: 640, highlightIds: highlight ? args.ids : [] })
      assert(this.renderer.scene.sceneEpoch === scene.sceneEpoch && this.renderer.scene.sceneRevision === scene.sceneRevision,
        'SCENE_CHANGED', '拍摄期间场景发生变化', 409)
      image = data?.image
      assert(typeof image === 'string' && image.startsWith('data:image/jpeg;base64,') && image.length <= 40000,
        'RENDER_FAILED', '截图缺失或超出图片预算', 502)
      if (this.nodeFrames.size >= 24) this.nodeFrames.delete(this.nodeFrames.keys().next().value)
      this.nodeFrames.set(key, image)
    }
    verifyFile()
    return { camera, image, cached, sceneEpoch: scene.sceneEpoch, sceneRevision: scene.sceneRevision }
  }

  // ── 操作 ──────────────────────────────────────────────────────
  async execute(sessionId, operation, args = {}) {
    assert(this.online(), 'RENDERER_OFFLINE', '请先打开 3D-Layout 页面', 503)
    if (operation === 'node.capture') return this.captureNode(args)
    if (operation === 'node.edit') return this.editNode(args)
    if (operation === 'map.open') {
      const session = this.openSession(sessionId, args.label)
      return this.captureMap(session)
    }
    if (operation === 'map.state') {
      const session = this.openSession(sessionId, args.label)
      return { session: this.snapshot().sessions.find(s => s.sessionId === sessionId) }
    }
    const session = this.session(sessionId)
    const bounds = normalizeBounds(this.renderer.scene.bounds)

    if (operation === 'map.fit') {
      session.mapCamera = fitMapCamera(bounds, MAP_ASPECT)
      session.mapRevision++
      return this.captureMap(session)
    }
    if (operation === 'map.zoom') {
      const factor = args.factor ?? 0.5
      assert(typeof factor === 'number' && Number.isFinite(factor) && factor > 0, 'INVALID_ARGUMENT', 'factor 必须是正数（<1 放大，>1 缩小）')
      const anchorUv = args.anchorUv ?? [0.5, 0.5]
      assert(isVec2(anchorUv), 'INVALID_ARGUMENT', 'anchorUv 必须是两点坐标')
      const { camera, applied } = zoomMap(session.mapCamera, { anchorUv, factor, bounds, aspect: MAP_ASPECT })
      session.mapCamera = camera
      session.mapRevision++
      const frame = await this.captureMap(session)
      return { ...frame, applied }
    }
    if (operation === 'map.focus') {
      // 世界坐标定位：center=[x,z]、viewHeight=米。两者都可省略（省略=保持当前值）。
      const center = args.center
      assert(center === undefined || isVec2(center), 'INVALID_ARGUMENT', 'center 必须是世界 XZ 两点坐标 [x,z]')
      const viewHeight = args.viewHeight
      assert(
        viewHeight === undefined || (typeof viewHeight === 'number' && Number.isFinite(viewHeight) && viewHeight > 0),
        'INVALID_ARGUMENT', 'viewHeight 必须是正数（米）',
      )
      assert(center !== undefined || viewHeight !== undefined, 'INVALID_ARGUMENT', 'center 与 viewHeight 至少要给一个')
      const { camera, applied } = focusMap(session.mapCamera, { center, viewHeight, bounds, aspect: MAP_ASPECT })
      session.mapCamera = camera
      session.mapRevision++
      const frame = await this.captureMap(session)
      return { ...frame, applied }
    }
    if (operation === 'map.regions') {
      const catalog = this.catalog()
      const matched = args.namePattern
        ? catalog.regions.filter(region => new RegExp(args.namePattern, 'i').test(region.name))
        : catalog.regions
      return {
        kind: 'regions',
        total: matched.length,
        regions: matched.map(region => ({
          id: region.id,
          name: region.name,
          center: region.center,
          bounds: region.bounds,
          viewHeight: region.viewHeight,
          assetCount: region.assetCount,
        })),
      }
    }
    if (operation === 'map.find_assets') {
      const catalog = this.catalog()
      const pattern = args.namePattern ?? ''
      assert(typeof pattern === 'string', 'INVALID_ARGUMENT', 'namePattern 必须是字符串')
      const matcher = pattern ? new RegExp(pattern, 'i') : null
      const limit = args.limit ?? 200
      assert(Number.isSafeInteger(limit) && limit > 0, 'INVALID_ARGUMENT', 'limit 必须是正整数')
      const regionId = args.regionId
      assert(regionId === undefined || typeof regionId === 'string', 'INVALID_ARGUMENT', 'regionId 必须是字符串')
      const matched = catalog.assets.filter(asset => {
        if (regionId && asset.regionId !== regionId) return false
        if (!matcher) return true
        return matcher.test(asset.name) || matcher.test(asset.ref)
      })
      const assets = matched.slice(0, limit).map(asset => ({
        id: asset.id,
        name: asset.name,
        ref: asset.ref,
        position: asset.position,
        bounds: asset.bounds,
        regionId: asset.regionId,
      }))
      return {
        kind: 'assets',
        // 总数与返回数分开报：被 limit 截断时模型必须知道
        total: matched.length,
        returned: assets.length,
        truncated: matched.length > assets.length,
        assets,
      }
    }
    if (operation === 'map.pan') {
      const session2 = session
      session2.mapCamera = panMap(session2.mapCamera, { du: args.du ?? 0, dv: args.dv ?? 0, bounds, aspect: MAP_ASPECT })
      session2.mapRevision++
      return this.captureMap(session2)
    }
    if (operation === 'map.point') {
      return this.pickOnMap(session, args.uv)
    }
    if (operation === 'map.fly_to') {
      // 接受 uv（画面坐标）或 world（直接给世界点）
      let target
      if (isVec3(args.world)) {
        target = { x: args.world[0], y: args.world[1], z: args.world[2], hit: true }
      } else if (isVec2(args.uv)) {
        target = await this.pickOnMap(session, args.uv)
      } else {
        throw new MapError('INVALID_ARGUMENT', '需要 uv 或 world')
      }
      const distance = args.distance
      session.pilotCamera = flyViewTo([target.x, target.y, target.z], { distance, bounds })
      session.cameraRevision++
      return this.capturePilot(session)
    }
    if (operation === 'camera.observe') {
      return session.view === 'map' ? this.captureMap(session) : this.capturePilot(session)
    }
    if (operation === 'camera.control') {
      const moved = movePilot(session.pilotCamera, args)
      session.pilotCamera = moved.camera
      session.cameraRevision++
      const frame = await this.capturePilot(session)
      return { ...frame, applied: moved.applied }
    }
    if (operation === 'camera.home') {
      session.pilotCamera = flyViewTo(bounds.center, { distance: bounds.radius * 0.55, bounds })
      session.cameraRevision++
      return this.capturePilot(session)
    }
    if (operation === 'map.close') {
      this.sessions.delete(sessionId)
      this.publish('session.closed', { sessionId })
      return { closed: true, sessionId }
    }
    if (operation === 'frame.get') {
      assert(typeof args.frameId === 'string', 'INVALID_ARGUMENT', '缺少 frameId')
      const frame = this.frames.get(args.frameId)
      assert(frame, 'STALE_FRAME', '图像不存在或已过期', 409)
      assert(frame.sessionId === sessionId, 'FORBIDDEN_FRAME', '只能取自己会话的图像', 403)
      return clean(frame)
    }
    throw new MapError('UNKNOWN_OPERATION', `未知操作：${operation}`)
  }

  async control(sessionId, operation, args = {}, requestId) {
    assert(typeof sessionId === 'string' && sessionId.length > 0, 'INVALID_ARGUMENT', '缺少会话身份')
    assert(typeof requestId === 'string' && requestId.length > 0, 'INVALID_ARGUMENT', '缺少幂等标识')
    // 地图操作高频，回执只放内存；同一 requestId 重放返回同一结果
    const key = `${sessionId}:${requestId}`
    const cached = this.memoryReceipts?.get(key)
    if (cached) {
      assert(cached.signature === JSON.stringify({ operation, args }), 'REQUEST_CONFLICT', '相同请求编号的参数不同', 409)
      return cached.result
    }
    this.memoryReceipts ??= new Map()
    const result = Promise.resolve().then(() => this.execute(sessionId, operation, args))
    this.memoryReceipts.set(key, { signature: JSON.stringify({ operation, args }), result })
    while (this.memoryReceipts.size > 300) this.memoryReceipts.delete(this.memoryReceipts.keys().next().value)
    return result
  }

  close() {
    this.closed = true
    clearInterval(this.leaseTimer)
    for (const command of [...this.commands.values()]) command.reject(new MapError('SERVICE_CLOSED', '地图服务关闭', 503))
    this.commands.clear()
    for (const res of this.listeners) res.end()
    this.listeners.clear()
  }
}

/**
 * 挂到宿主 HTTP 链上的入口。路径全部在 /api/layout-map/ 下，
 * 与 /api/visual-observer/ 完全并存。
 */
export function createLayoutMapApi(root, options) {
  const service = new MapService(root, options)
  return {
    service,
    close: () => service.close(),
    handle(req, res) {
      const url = new URL(req.url, 'http://localhost')
      if (!url.pathname.startsWith('/api/layout-map/')) return false
      const route = url.pathname.slice('/api/layout-map/'.length)
      if (req.headers.origin) {
        let originHost
        try { originHost = new URL(req.headers.origin).host } catch { send(res, 403, { error: { code: 'FORBIDDEN', message: '非法来源' } }); return true }
        if (originHost !== req.headers.host) { send(res, 403, { error: { code: 'FORBIDDEN', message: '拒绝跨来源访问' } }); return true }
      }
      if (req.method === 'GET' && route === 'events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
        service.listeners.add(res)
        res.write(`data: ${JSON.stringify({ type: 'snapshot', state: service.snapshot() })}\n\n`)
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) { clearInterval(timer); service.listeners.delete(res) }
          else res.write(': heartbeat\n\n')
        }, 3000)
        res.on('close', () => { clearInterval(timer); service.listeners.delete(res) })
        res.on('error', () => { clearInterval(timer); service.listeners.delete(res) })
        return true
      }
      if (req.method === 'GET' && route === 'status') { send(res, 200, service.snapshot()); return true }
      void (async () => {
        assert(req.method === 'POST', 'METHOD_NOT_ALLOWED', '只允许 POST', 405)
        const input = await readBody(req)
        if (route === 'control') {
          const token = input.operation === 'node.edit' ? service.editToken : service.controlToken
          assert(req.headers.authorization === `Bearer ${token}`, 'UNAUTHORIZED', '控制凭据无效', 403)
          const data = await service.control(input.sessionId, input.operation, input.args, input.requestId)
          send(res, 200, { ok: true, data })
          return
        }
        assert(req.headers['x-layout-client'] === '1', 'UNAUTHORIZED', '缺少场景客户端标记', 403)
        if (route === 'console') {
          // 页面面板专用：同源 + X-Layout-Client 已校验，不需要 control-token。
          // 只开放「地图浏览」这一类操作，Agent 专属动作（frame.get 等）不放行。
          const allowed = ['map.open', 'map.state', 'map.fit', 'map.zoom', 'map.focus', 'map.pan', 'map.point', 'map.regions', 'map.find_assets', 'map.fly_to', 'camera.observe', 'camera.home', 'map.close']
          assert(allowed.includes(input.operation), 'FORBIDDEN', `面板不能执行 ${input.operation}`, 403)
          const sessionId = typeof input.sessionId === 'string' && input.sessionId ? input.sessionId : 'console-local'
          const data = await service.control(sessionId, input.operation, input.args ?? {}, `console-${randomUUID()}`)
          send(res, 200, { ok: true, data })
          return
        }
        if (route === 'renderer/register') send(res, 200, service.register(input.owner, input.scene, input.catalog))
        else if (route === 'renderer/poll') send(res, 200, { commands: service.poll(input.token) })
        else if (route === 'renderer/reply') { service.reply(input.token, input); send(res, 200, { ok: true }) }
        else throw new MapError('NOT_FOUND', '地图接口不存在', 404)
      })().catch(error => {
        if (!res.writableEnded) send(res, error.status ?? 500, { ok: false, error: { code: error.code ?? 'INTERNAL_ERROR', message: error.message } })
      })
      return true
    },
  }
}
