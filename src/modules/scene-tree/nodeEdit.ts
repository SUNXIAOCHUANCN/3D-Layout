import { edit } from '../../core/edit'
import { usePersistence } from '../../core/persistence'
import { useSceneStore } from '../../core/store'
import type { SceneDocument, Transform, Vec3 } from '../../core/types'

/** 单件变换补丁：只给要改的字段，其余保持原值。 */
export interface NodeEditPatch {
  id: string
  position?: Vec3
  rotation?: Vec3
  scale?: Vec3
}

export type NodeEdit =
  | { action: 'preview'; mode?: 'line'; ids: string[]; axis: 'x' | 'z'; spacing: number }
  | {
      action: 'preview'
      mode: 'ring'
      ids: string[]
      radius: number
      center?: [number, number]
      startAngle?: number
      sweep?: number
    }
  | { action: 'preview'; mode: 'transform'; updates: NodeEditPatch[] }
  | { action: 'commit' | 'undo'; planId: string }

type Update = { id: string; transform: Transform }
type Plan = { document: SceneDocument; updates: Update[]; label: string; applied?: SceneDocument; txId?: number }

const isVec3 = (value: unknown): value is Vec3 =>
  Array.isArray(value) && value.length === 3 && value.every(n => typeof n === 'number' && Number.isFinite(n))

/** 只能排普通物件：未锁定、非分组、非地形、无物理父子关系。 */
function selectable(document: SceneDocument, ids: string[]) {
  const assets = new Map(document.assets.map(asset => [asset.id, asset]))
  const parents = new Set(document.assets.map(asset => asset.parentId))
  return ids.map(id => {
    const asset = assets.get(id)
    if (!asset) throw new Error('物件不存在')
    if (asset.locked || asset.group || asset.terrain || asset.parentId || parents.has(id))
      throw new Error('仅支持未锁定且无物理父子关系的普通物件')
    return asset
  })
}

export function arrangeLine(document: SceneDocument, ids: string[], axis: 'x' | 'z', spacing: number) {
  const index = axis === 'x' ? 0 : 2
  const cross = axis === 'x' ? 2 : 0
  const selected = selectable(document, ids).sort(
    (a, b) => a.transform.position[index] - b.transform.position[index] || a.id.localeCompare(b.id),
  )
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

export function arrangeRing(
  document: SceneDocument,
  ids: string[],
  radius: number,
  center?: [number, number],
  startAngle = 0,
  sweep = 360,
) {
  const selected = selectable(document, ids)
  const cx = center ? center[0] : selected.reduce((sum, a) => sum + a.transform.position[0], 0) / selected.length
  const cz = center ? center[1] : selected.reduce((sum, a) => sum + a.transform.position[2], 0) / selected.length
  // 按当前绕圆心的角度排序，尽量保留原有次序；角度相同再按 id 定序
  const angleOf = (asset: SceneDocument['assets'][number]) =>
    Math.atan2(asset.transform.position[2] - cz, asset.transform.position[0] - cx)
  selected.sort((a, b) => angleOf(a) - angleOf(b) || a.id.localeCompare(b.id))
  const full = Math.abs(sweep) >= 360 - 1e-6
  const n = selected.length
  const step = full ? sweep / n : n > 1 ? sweep / (n - 1) : 0
  const start = (startAngle * Math.PI) / 180
  return selected.map((asset, i) => {
    const angle = start + (i * step * Math.PI) / 180
    const position: Vec3 = [
      cx + radius * Math.cos(angle),
      asset.transform.position[1],
      cz + radius * Math.sin(angle),
    ]
    return { id: asset.id, transform: { ...asset.transform, position } }
  })
}

/** 批量变换预览：每件只覆盖给出的 position/rotation/scale 分量。 */
export function transformPatches(document: SceneDocument, patches: NodeEditPatch[]) {
  const assets = new Map(document.assets.map(asset => [asset.id, asset]))
  return patches.map(patch => {
    const asset = assets.get(patch.id)
    if (!asset) throw new Error('物件不存在')
    const transform: Transform = { ...asset.transform }
    if (patch.position !== undefined) transform.position = [...patch.position]
    if (patch.rotation !== undefined) transform.rotation = [...patch.rotation]
    if (patch.scale !== undefined) transform.scale = [...patch.scale]
    return { id: asset.id, transform }
  })
}

export function createNodeEditor() {
  const plans = new Map<string, Plan>()
  return (request: NodeEdit) => {
    const document = useSceneStore.getState().document
    if (!document || usePersistence.getState().status !== 'saved') throw new Error('请等待场景保存')
    if (request.action === 'preview') {
      let updates: Update[]
      let label: string
      if (request.mode === 'transform') {
        if (!Array.isArray(request.updates) || request.updates.length < 1 || request.updates.length > 256)
          throw new Error('一次可变换 1 至 256 个物件')
        if (new Set(request.updates.map(update => update.id)).size !== request.updates.length)
          throw new Error('物件 ID 重复')
        for (const update of request.updates) {
          if (typeof update.id !== 'string' || !update.id) throw new Error('缺少物件 ID')
          if (update.position === undefined && update.rotation === undefined && update.scale === undefined)
            throw new Error('至少给出 position、rotation、scale 中的一项')
          if (update.position !== undefined && !isVec3(update.position)) throw new Error('position 必须是三个有限数字')
          if (update.rotation !== undefined && !isVec3(update.rotation)) throw new Error('rotation 必须是三个有限数字')
          if (update.scale !== undefined && (!isVec3(update.scale) || update.scale.some(n => n === 0)))
            throw new Error('scale 必须是三个非零有限数字')
        }
        updates = transformPatches(document, request.updates)
        label = 'AI 变换调整'
      } else if (request.mode === 'ring') {
        if (!Array.isArray(request.ids) || request.ids.length < 2 || request.ids.length > 64)
          throw new Error('一次可排列 2 至 64 个物件')
        if (new Set(request.ids).size !== request.ids.length) throw new Error('物件 ID 重复')
        if (!Number.isFinite(request.radius) || request.radius <= 0 || request.radius > 10000)
          throw new Error('radius 必须是 0 到 10000 之间的正数')
        if (request.center !== undefined && (!Array.isArray(request.center) || request.center.length !== 2 ||
            !request.center.every(n => typeof n === 'number' && Number.isFinite(n))))
          throw new Error('center 必须是两个有限数字')
        if (request.startAngle !== undefined && !Number.isFinite(request.startAngle)) throw new Error('startAngle 必须是有限数字')
        if (request.sweep !== undefined && (!Number.isFinite(request.sweep) || request.sweep === 0 || Math.abs(request.sweep) > 360))
          throw new Error('sweep 必须在 -360 到 360 之间且不为 0')
        updates = arrangeRing(document, request.ids, request.radius, request.center, request.startAngle ?? 0, request.sweep ?? 360)
        label = 'AI 环形排列'
      } else {
        updates = arrangeLine(document, request.ids, request.axis, request.spacing)
        label = 'AI 等距排列'
      }
      const planId = crypto.randomUUID()
      if (plans.size >= 32) plans.delete(plans.keys().next().value!)
      plans.set(planId, { document, updates, label })
      const before = request.mode === 'transform'
        ? updates.map(update => ({
            id: update.id,
            transform: document.assets.find(asset => asset.id === update.id)?.transform,
          }))
        : undefined
      return {
        planId,
        count: updates.length,
        updates,
        ...(before ? { before } : {}),
        unchecked: ['碰撞', '区域越界', '地面接触'],
      }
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
    if (!edit.transformAssets(plan.updates, plan.label, { source: 'agent' })) throw new Error('没有变更或编辑器正忙')
    plan.applied = useSceneStore.getState().document!
    plan.txId = edit.historyUnits().at(-1)?.txId
    return { status: 'applied', count: plan.updates.length, persistence: usePersistence.getState().status }
  }
}
