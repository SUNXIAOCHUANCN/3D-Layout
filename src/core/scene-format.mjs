// Nested scenes use world transforms, just like flat scenes. Only the leaf
// references live in the runtime tree, so edits have one authoritative value.
function mapLeaves(area, convert) {
  const result = { ...area }
  if (area.areas) result.areas = area.areas.map(child => mapLeaves(child, convert))
  if (area.blocks) result.blocks = area.blocks.map(block => ({
    ...block,
    groups: block.groups.map(group => ({ ...group, objects: convert(group.objects) })),
  }))
  if (Array.isArray(area.substrate)) result.substrate = convert(area.substrate)
  else if (area.substrate) result.substrate = { ...area.substrate, objects: convert(area.substrate.objects) }
  if (area.unassigned) result.unassigned = convert(area.unassigned)
  return result
}

export function parseScene(input, sceneId) {
  if (Array.isArray(input.assets)) return input
  const { root, assetOrder, meta, environment = {}, cameras = [], lights, ...rest } = input
  const tree = root ?? rest
  if (!Array.isArray(tree.areas) && !Array.isArray(tree.blocks)) throw new Error('缺少场景资产或区域')
  const byId = new Map()
  const semanticTree = mapLeaves(tree, objects => objects.map(obj => {
    if (!obj?.id || byId.has(obj.id)) throw new Error('无效或重复物体 ID: ' + obj?.id)
    byId.set(obj.id, obj)
    return obj.id
  }))
  const assets = []
  for (const id of assetOrder ?? []) {
    if (byId.has(id)) assets.push(byId.get(id))
    byId.delete(id)
  }
  assets.push(...byId.values())
  return {
    ...(root ? rest : {}),
    meta: meta ?? { id: sceneId, name: tree.name || sceneId, version: 1, unit: 'm', up: '+Y' },
    environment, cameras, ...(lights ? { lights } : {}), assets, semanticTree,
  }
}

export function serializeScene(document) {
  if (!document.semanticTree) return document
  const { assets, semanticTree, ...fields } = document
  const remaining = new Map(assets.map(a => [a.id, a]))
  const root = mapLeaves(semanticTree, ids => ids.flatMap(id => {
    const asset = remaining.get(id)
    remaining.delete(id)
    return asset ? [asset] : []
  }))
  if (remaining.size) root.unassigned = [...(root.unassigned ?? []), ...remaining.values()]
  return { ...fields, assetOrder: assets.map(a => a.id), root }
}
