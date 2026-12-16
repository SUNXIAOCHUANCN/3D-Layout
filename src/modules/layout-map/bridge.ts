import { savedSceneHash } from '../../core/persistence'
import { createNodeEditor } from '../scene-tree/nodeEdit'
import { engine } from '../../core/engine'
import { useSceneStore } from '../../core/store'
import { buildCatalog, catalogSignature } from './catalog'
import type { MapRenderCommand } from './contracts'
import { useLayoutMap } from './store'

/**
 * 地图模块的浏览器桥。
 *
 * 职责：把自己的场景身份 + 包围盒报给服务端，轮流拉取渲染命令（截图 / 拾取），
 * 用 engine.captureFromCamera / pickFromCamera 在离屏目标上执行，再把结果回传。
 *
 * 与 modules/visual-observer/bridge 是同一种协议形态，但**两条完全独立的链路**：
 * 不同的端点、不同的 token、不同的会话表。同一页面可以同时跑两套。
 *
 * 截图和拾取不改主视口。使用独立凭据发出的节点编辑命令由场景树模块执行。
 */
export function startLayoutMapBridge() {
  const runNodeEdit = createNodeEditor()
  const owner = crypto.randomUUID()
  const controller = new AbortController()
  let stopped = false
  let token = ''
  let lastRegister = 0
  let registeredSignature = ""
  let sceneId: string | null = null
  let epoch = ''
  let revision = 0
  let lastSignature = ''
  /** 索引缓存：签名不变就不重算，也就不会在 register 里重复上传 */
  let catalogCache: { signature: string; catalog: ReturnType<typeof buildCatalog> | null } = { signature: '', catalog: null }
  let timer: ReturnType<typeof setTimeout>

  /** 组装当前场景身份；bounds 由 SceneCanvas 内的 rig 计算后放进 store。 */
  function sceneInfo() {
    const state = useSceneStore.getState()
    const bounds = useLayoutMap.getState().bounds
    if (!state.document || !state.sceneId || state.loading || !engine.readViewport() || !bounds) return null
    if (state.sceneId !== sceneId) {
      sceneId = state.sceneId
      epoch = crypto.randomUUID()
      revision = 0
      lastSignature = ''
      catalogCache = { signature: '', catalog: null }
    }
    const fileHash = savedSceneHash(state.sceneId)
    const signature = JSON.stringify({ document: state.document, view: state.view, fileHash })
    if (signature !== lastSignature) { revision++; lastSignature = signature }
    // 索引只在内容变化时重算：遍历场景取 AABB 比读文档贵，不能每个 poll 周期都做
    const catalogSig = catalogSignature(state.document)
    if (catalogSig !== catalogCache.signature) {
      catalogCache = {
        signature: catalogSig,
        catalog: buildCatalog(id => engine.findAssetObject(id), state.document),
      }
    }
    return {
      sceneId: sceneId!,
      sceneEpoch: epoch,
      sceneRevision: revision,
      fileHash,
      bounds,
      ...(catalogCache.catalog ? { catalog: catalogCache.catalog } : {}),
    }
  }

  async function post<T>(route: string, input: unknown): Promise<T> {
    const response = await fetch('/api/layout-map/' + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
      body: JSON.stringify(input),
      signal: controller.signal,
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error?.message ?? '地图服务连接失败')
    return data
  }

  async function execute(command: MapRenderCommand) {
    let data: unknown
    let error: { code: string; message: string } | undefined
    const current = sceneInfo()
    try {
      if (!current || current.sceneEpoch !== command.scene.sceneEpoch || current.sceneRevision !== command.scene.sceneRevision) {
        throw new Error('SCENE_CHANGED')
      }
      // camera 与 engine.CaptureCamera 结构兼容：正交走 viewHeight，透视走 fovDeg
      const spec = command.camera as unknown as Parameters<typeof engine.captureFromCamera>[0]
      if (command.kind === 'edit' && command.edit) {
        data = runNodeEdit(command.edit)
      } else if (command.kind === 'pick') {
        data = engine.pickFromCamera(spec, command.width, command.height, command.point![0], command.point![1])
      } else {
        data = {
          image: engine.captureFromCamera(spec, command.width, command.height, { format: 'jpeg', quality: command.highlightIds ? 0.75 : 0.88, highlightIds: command.highlightIds, maxImageChars: command.highlightIds ? 40000 : undefined }),
          width: command.width,
          height: command.height,
        }
      }
      if (command.kind !== 'edit') {
        const after = sceneInfo()
        if (after?.sceneEpoch !== current.sceneEpoch || after?.sceneRevision !== current.sceneRevision) throw new Error('SCENE_CHANGED')
      }
    } catch (e) {
      error = {
        code: e instanceof Error && e.message === 'SCENE_CHANGED' ? 'SCENE_CHANGED' : command.kind === 'edit' ? 'EDIT_REJECTED' : 'RENDER_FAILED',
        message: String(e),
      }
    }
    const reply = {
      token,
      commandId: command.commandId,
      sceneEpoch: current?.sceneEpoch,
      sceneRevision: current?.sceneRevision,
      data,
      error,
    }
    try { await post('renderer/reply', reply) } catch { /* 取消或租约变化后迟到回包会被服务端拒绝 */ }
  }

  async function poll() {
    try {
      const scene = sceneInfo()
      if (scene) {
        if (registeredSignature !== lastSignature || Date.now() - lastRegister > 1500) {
          // 索引与场景身份分开送：scene 本身要保持精简（它会进快照、每个命令都带一份）
          const { catalog, ...identity } = scene
          const reply = await post<{ token: string }>('renderer/register', { owner, scene: identity, catalog })
          token = reply.token
          lastRegister = Date.now()
          registeredSignature = lastSignature
        }
        const result = await post<{ commands: MapRenderCommand[] }>('renderer/poll', { token })
        for (const command of result.commands) await execute(command)
        useLayoutMap.getState().setError(null)
      }
    } catch (error) {
      if (!stopped) useLayoutMap.getState().setError(error instanceof Error ? error.message : String(error))
      lastRegister = 0
    }
    if (!stopped) timer = setTimeout(() => void poll(), 150)
  }

  const events = new EventSource('/api/layout-map/events')
  events.onmessage = event => {
    const message = JSON.parse(event.data) as { state?: unknown }
    if (message.state) useLayoutMap.getState().setSnapshot(message.state as never)
  }
  events.onerror = () => {
    if (!stopped) useLayoutMap.getState().setError('地图服务连接中断，正在重连')
  }

  void poll()
  return () => {
    stopped = true
    clearTimeout(timer)
    controller.abort()
    events.close()
  }
}
