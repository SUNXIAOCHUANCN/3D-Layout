import { Box3, Vector3, type Object3D } from 'three'
import type { SceneDocument } from '../../core/types'
import type { SceneBounds } from './contracts'

/**
 * 场景索引：把「这里是什么、在哪、叫什么」直接从场景里读出来，而不是让模型看图反解。
 *
 * 动机：地图取景原本只有屏幕空间入口（uv + factor），uv 是**帧局部**的——
 * 镜头一动就作废。模型想知道「住宅区在哪、路网有哪些件」只能反复看图目测像素，
 * 于是同一个问题要几十次调用。世界坐标是场景的绝对坐标，跨帧稳定，
 * 这些数据本来就在 document 里，没有理由不直接给它。
 *
 * 只读：本模块不修改任何东西，只产出快照。
 */

export interface CatalogAsset {
  id: string
  name: string
  ref: string
  /** 世界坐标（资产 transform.position 即世界坐标，父组只是逻辑容器） */
  position: [number, number, number]
  /** 世界 AABB（渲染几何实测，缺失时退化为位置点） */
  bounds: SceneBounds
  /** 所属顶层分区 id；不在任何分区下时为 null */
  regionId: string | null
}

export interface CatalogRegion {
  id: string
  name: string
  /** 世界 AABB；含分组成员的实测包围盒 */
  bounds: SceneBounds
  /** 中心（XZ），可直接喂给 map.focus */
  center: [number, number]
  /** 覆盖该分区所需的取景高度（已含留白） */
  viewHeight: number
  assetCount: number
}

export interface SceneCatalog {
  regions: CatalogRegion[]
  assets: CatalogAsset[]
}

const MARGIN = 1.08

function emptyBox(): Box3 {
  const box = new Box3()
  box.makeEmpty()
  return box
}

function boxToBounds(box: Box3): SceneBounds {
  return { min: box.min.toArray() as SceneBounds['min'], max: box.max.toArray() as SceneBounds['max'] }
}

/** 单个资产在渲染场景里的世界包围盒；拿不到对象时退化为位置点。 */
function assetBox(lookup: (id: string) => Object3D | null, asset: SceneDocument['assets'][number]): Box3 {
  const object = lookup(asset.id)
  const box = emptyBox()
  if (object) {
    box.union(new Box3().setFromObject(object))
    if (!box.isEmpty()) return box
  }
  const [x, y, z] = asset.transform.position
  box.set(new Vector3(x, y, z), new Vector3(x, y, z))
  return box
}

/** 顶层分区：沿 parentId 一路向上取到最上面的分组。 */
function topRegionOf(byId: Map<string, SceneDocument['assets'][number]>, id: string): string | null {
  let current = byId.get(id)
  let topGroup: string | null = null
  const seen = new Set<string>()
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    if (current.group) topGroup = current.id
    current = current.parentId ? byId.get(current.parentId) : undefined
  }
  return topGroup
}

/**
 * 采集场景索引。
 *
 * @param lookup 按 assetId 找渲染对象（传 engine.findAssetObject）。用它而不是直接
 *   遍历 three 场景，是因为索引只需要「这个资产的世界包围盒」，不需要整棵场景树。
 * @param document 场景文档，提供 id/name/ref/分组关系
 */
export function buildCatalog(lookup: (id: string) => Object3D | null, document: SceneDocument | null): SceneCatalog {
  if (!document) return { regions: [], assets: [] }

  const byId = new Map(document.assets.map(asset => [asset.id, asset]))

  const regionBoxes = new Map<string, Box3>()
  const regionCounts = new Map<string, number>()
  const assets: CatalogAsset[] = []

  for (const asset of document.assets) {
    // 分组本身不是可见资产，不进资产清单（否则「有多少件」会虚高）
    if (asset.group) continue
    const box = assetBox(lookup, asset)
    const regionId = topRegionOf(byId, asset.id)
    if (regionId) {
      const accumulated = regionBoxes.get(regionId) ?? emptyBox()
      accumulated.union(box)
      regionBoxes.set(regionId, accumulated)
      regionCounts.set(regionId, (regionCounts.get(regionId) ?? 0) + 1)
    }
    assets.push({
      id: asset.id,
      name: asset.name ?? asset.ref,
      ref: asset.ref,
      position: asset.transform.position,
      bounds: boxToBounds(box),
      regionId,
    })
  }

  const regions: CatalogRegion[] = []
  for (const asset of document.assets) {
    if (!asset.group) continue
    // 只收顶层分组：分区的子组不单独作为分区（避免「北侧航空与货运」和它父区并列）
    if (asset.parentId && byId.get(asset.parentId)?.group) continue
    const box = regionBoxes.get(asset.id)
    if (!box || box.isEmpty()) continue
    const bounds = boxToBounds(box)
    const center: [number, number] = [
      (bounds.min[0] + bounds.max[0]) / 2,
      (bounds.min[2] + bounds.max[2]) / 2,
    ]
    const width = bounds.max[0] - bounds.min[0]
    const depth = bounds.max[2] - bounds.min[2]
    regions.push({
      id: asset.id,
      name: asset.name ?? '未命名分区',
      bounds,
      center,
      viewHeight: Math.max(Math.max(width, depth) * MARGIN, 1),
      assetCount: regionCounts.get(asset.id) ?? 0,
    })
  }

  // 面积大的区在前：模型问「城市哪些区」时先看到主分区
  regions.sort((a, b) => {
    const area = (r: CatalogRegion) =>
      (r.bounds.max[0] - r.bounds.min[0]) * (r.bounds.max[2] - r.bounds.min[2])
    return area(b) - area(a)
  })

  return { regions, assets }
}

/** 索引指纹：只有内容变化才重新上报，避免每个 poll 周期都传几百 KB。 */
export function catalogSignature(document: SceneDocument | null): string {
  if (!document) return 'none'
  // 只关心影响索引的字段：位置、名字、引用、分组关系
  return JSON.stringify(document.assets.map(asset => [
    asset.id,
    asset.ref,
    asset.name ?? '',
    asset.transform.position,
    asset.transform.rotation,
    asset.transform.scale ?? null,
    asset.parentId ?? null,
    Boolean(asset.group),
  ]))
}
