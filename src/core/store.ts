import { create } from 'zustand'
import { bus } from './events'
import { openWorkspace, flushWorkspace } from './persistence'
import { restoreHistory } from './edit'
import { loadManifest, loadViewBinding } from './loader'
import type { ModelManifest, SceneDocument, ViewBinding } from './types'

/**
 * SceneDocument 的运行时内存映像；已提交状态由后端工作区持久化。
 *
 * 规则：
 * - 对场景数据的修改一律走 core/edit.ts（编辑接口+历史），本 store 不提供任何文档变更 action；
 * - selection / 相机是观察状态，不进历史，用普通 action 即可；
 * - 除渲染同步组件（src/components/*）外，任何代码不得直接操作 three 对象。
 */
interface SceneState {
  sceneId: string | null
  document: SceneDocument | null
  /** threejs/view.json 的渲染绑定 */
  view: ViewBinding
  manifest: ModelManifest | null
  sceneError: string | null
  selectedAssetId: string | null
  selectedAssetIds: string[]
  selectedLightId: string | null
  editorHiddenIds: string[]
  loading: boolean

  /** 启动：拉 manifest 并加载首个场景 */
  boot: (sceneId: string) => Promise<void>
  loadScene: (sceneId: string) => Promise<void>
  select: (assetId: string | null) => void
  selectMany: (ids: readonly string[]) => void
  selectLight: (lightId: string) => void
  toggleEditorHidden: (id: string) => void
}

function readHidden(sceneId: string): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(`layout-hidden:${sceneId}`) ?? '[]')
    return Array.isArray(saved) ? saved.filter(id => typeof id === 'string') : []
  } catch { return [] }
}

export const useSceneStore = create<SceneState>((set, get) => ({
  sceneId: null,
  document: null,
  view: {},
  manifest: null,
  sceneError: null,
  selectedAssetId: null,
  selectedAssetIds: [],
  selectedLightId: null,
  editorHiddenIds: [],
  loading: false,

  boot: async sceneId => {
    if (!get().manifest) {
      try {
        set({ manifest: await loadManifest() })
      } catch (e) {
        set({ sceneError: `模型库 manifest 加载失败：${e instanceof Error ? e.message : e}` })
        return
      }
    }
    await get().loadScene(sceneId)
  },

  loadScene: async sceneId => {
    if (get().loading) return
    bus.emit('scene:will-change', {})
    set({ sceneError: null, loading: true })
    try {
      await flushWorkspace()
      const [workspace, view] = await Promise.all([
        openWorkspace(sceneId),
        loadViewBinding(sceneId),
      ])
      set({ sceneId, document: workspace.document, view, selectedAssetId: null, selectedAssetIds: [], selectedLightId: null, editorHiddenIds: readHidden(sceneId) })
      bus.emit('scene:changed', { sceneId })
      restoreHistory(workspace)
      if (typeof window !== 'undefined') {
        const url = new URL(window.location.href)
        url.searchParams.set('scene', sceneId)
        window.history.replaceState(null, '', url)
      }
    } catch (e) {
      set({ sceneError: `场景 ${sceneId} 加载失败：${e instanceof Error ? e.message : e}` })
    } finally {
      set({ loading: false })
    }
  },

  select: assetId => {
    get().selectMany(assetId ? [assetId] : [])
  },

  selectMany: ids => {
    const state = get()
    const selectedAssetIds = [...new Set(ids)]
    if (!state.selectedLightId && state.selectedAssetIds.length === ids.length
      && state.selectedAssetIds.every((id, index) => id === ids[index])) return
    const assetId = selectedAssetIds.at(-1) ?? null
    set({ selectedAssetId: assetId, selectedAssetIds, selectedLightId: null })
    bus.emit('asset:selected', { assetId })
  },

  selectLight: lightId => {
    const { document, selectedAssetId } = get()
    if (!document?.lights?.some(light => light.id === lightId)) return
    set({ selectedAssetId: null, selectedAssetIds: [], selectedLightId: lightId })
    if (selectedAssetId) bus.emit('asset:selected', { assetId: null })
  },

  toggleEditorHidden: id => {
    const { sceneId, editorHiddenIds } = get()
    if (!sceneId) return
    const next = editorHiddenIds.includes(id) ? editorHiddenIds.filter(item => item !== id) : [...editorHiddenIds, id]
    set({ editorHiddenIds: next })
    try { localStorage.setItem(`layout-hidden:${sceneId}`, JSON.stringify(next)) } catch { /* still applies to this editor view */ }
  },
}))

// 外部修改场景文件后（后端已校验并载入新工作区）：只替换文档与历史，
// 不触发 scene:changed，避免清空对话、观察者等与场景切换绑定的会话状态。
bus.on('scene:file-applied', ({ sceneId, workspace }) => {
  const state = useSceneStore.getState()
  if (state.sceneId !== sceneId || state.loading) return
  const assetIds = new Set(workspace.document.assets.map(asset => asset.id))
  const lightIds = new Set(workspace.document.lights?.map(light => light.id) ?? [])
  const selectedAssetIds = state.selectedAssetIds.filter(id => assetIds.has(id))
  useSceneStore.setState({
    document: workspace.document,
    selectedAssetIds,
    selectedAssetId: selectedAssetIds.at(-1) ?? null,
    selectedLightId: state.selectedLightId && lightIds.has(state.selectedLightId) ? state.selectedLightId : null,
    editorHiddenIds: state.editorHiddenIds.filter(id => assetIds.has(id) || lightIds.has(id)),
  })
  restoreHistory(workspace)
})
