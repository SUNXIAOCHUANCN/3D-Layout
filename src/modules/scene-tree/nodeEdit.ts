import { edit } from '../../core/edit'
import { usePersistence } from '../../core/persistence'
import { useSceneStore } from '../../core/store'
import type { SceneDocument, Transform, Vec3 } from '../../core/types'

export type NodeEdit =
  | { action: 'preview'; ids: string[]; axis: 'x' | 'z'; spacing: number }
  | { action: 'commit' | 'undo'; planId: string }

type Update = { id: string; transform: Transform }
type Plan = { document: SceneDocument; updates: Update[]; applied?: SceneDocument; txId?: number }

export function arrangeLine(document: SceneDocument, ids: string[], axis: 'x' | 'z', spacing: number) {
  const assets = new Map(document.assets.map(asset => [asset.id, asset]))
  const parents = new Set(document.assets.map(asset => asset.parentId))
  const index = axis === 'x' ? 0 : 2
  const cross = axis === 'x' ? 2 : 0
  const selected = ids.map(id => {
    const asset = assets.get(id)
    if (!asset) throw new Error('物件不存在')
    if (asset.locked || asset.group || asset.terrain || asset.parentId || parents.has(id))
      throw new Error('仅支持未锁定且无物理父子关系的普通物件')
    return asset
  }).sort((a, b) => a.transform.position[index] - b.transform.position[index] || a.id.localeCompare(b.id))
  const mean = (dimension: number) => selected.reduce((sum, a) => sum + a.transform.position[dimension] / selected.length, 0)
  const center = mean(index)
  const lateral = mean(cross)
  return selected.map((asset, i) => {
    const position: Vec3 = [...asset.transform.position]
    position[index] = center + (i - (selected.length - 1) / 2) * spacing
    position[cross] = lateral
    return { id: asset.id, transform: { ...asset.transform, position } }
  })
}

export function createNodeEditor() {
  const plans = new Map<string, Plan>()
  return (request: NodeEdit) => {
    const document = useSceneStore.getState().document
    if (!document || usePersistence.getState().status !== 'saved') throw new Error('请等待场景保存')
    if (request.action === 'preview') {
      const updates = arrangeLine(document, request.ids, request.axis, request.spacing)
      const planId = crypto.randomUUID()
      if (plans.size >= 32) plans.delete(plans.keys().next().value!)
      plans.set(planId, { document, updates })
      return { planId, count: updates.length, updates, unchecked: ['碰撞', '区域越界', '地面接触'] }
    }
    const plan = plans.get(request.planId)
    if (!plan) throw new Error('编辑预览不存在或已过期')
    if (request.action === 'undo') {
      if (!plan.applied || document !== plan.applied || edit.historyUnits().at(-1)?.txId !== plan.txId)
        throw new Error('此编辑已经不是当前场景的最后一笔操作')
      if (!edit.undo()) throw new Error('当前无法撤销')
      plans.delete(request.planId)
      return { status: 'undone' }
    }
    if (plan.applied || document !== plan.document) throw new Error('场景已变化，请重新预览')
    const label = 'AI 等距排列'
    if (!edit.transformAssets(plan.updates, label, { source: 'agent' })) throw new Error('没有变更或编辑器正忙')
    plan.applied = useSceneStore.getState().document!
    plan.txId = edit.historyUnits().at(-1)?.txId
    return { status: 'applied', count: plan.updates.length, persistence: usePersistence.getState().status }
  }
}
