import { parseScene } from './scene-format.mjs'
import { validateSurface } from '../modules/terrain/surface'
import type { ModelManifest, ModelMeta, SceneIndexEntry, ViewBinding } from './types'

const fetchJson = async <T>(url: string): Promise<T> => {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
  return res.json() as Promise<T>
}

export async function loadManifest(): Promise<ModelManifest> {
  const [manifest, imported] = await Promise.all([
    fetchJson<ModelManifest>('/assets/model-catalog.json'),
    fetchJson<Record<string, ModelMeta>>('/api/build-models').catch(() => ({})),
  ])
  return { ...manifest, models: { ...manifest.models, ...imported } }
}

/**
 * 场景列表优先问工作区后端（可发现新导入的场景目录）；
 * 纯静态托管没有该接口时回落到构建期生成的 scenes/index.json。
 */
export const loadSceneIndex = async (): Promise<SceneIndexEntry[]> => {
  try {
    return await fetchJson<SceneIndexEntry[]>('/api/scenes')
  } catch {
    return fetchJson<SceneIndexEntry[]>('/scenes/index.json')
  }
}

export const loadSceneDocument = async (sceneId: string) => {
  const doc = parseScene(await fetchJson(`/scenes/${sceneId}/scene.json`), sceneId)
  for (const asset of doc.assets) if (asset.terrain?.surface !== undefined) validateSurface(asset.terrain.surface)
  return doc
}

/** threejs/view.json 是可选的渲染绑定，缺失时返回空对象 */
export const loadViewBinding = async (sceneId: string): Promise<ViewBinding> => {
  try {
    return await fetchJson<ViewBinding>(`/scenes/${sceneId}/threejs/view.json`)
  } catch {
    return {}
  }
}
