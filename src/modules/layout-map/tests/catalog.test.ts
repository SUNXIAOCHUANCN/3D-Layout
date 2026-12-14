import { Mesh, Object3D, BoxGeometry } from 'three'
import { describe, expect, it } from 'vitest'
import type { SceneDocument } from '../../../core/types'
import { buildCatalog, catalogSignature } from '../catalog'

/**
 * 场景索引的采集口径。
 *
 * 关键约束：
 * - 资产 position 就是世界坐标（父组只是逻辑容器），不能累加组位移；
 * - 分组本身不是「可见资产」，不能算进件数；
 * - 只有顶层分组才算分区，子组不单独成区。
 */

function doc(assets: SceneDocument['assets']): SceneDocument {
  return {
    meta: { id: 'test', name: '测试场景', version: 1, unit: 'm', up: '+Y' },
    environment: {},
    assets,
    cameras: [],
  }
}

function asset(id: string, position: [number, number, number], extra: Partial<SceneDocument['assets'][number]> = {}) {
  return {
    id,
    ref: `models/${id}`,
    name: id,
    transform: { position, rotation: [0, 0, 0] as [number, number, number] },
    ...extra,
  } as SceneDocument['assets'][number]
}

/**
 * 造一个按 assetId 查渲染对象的 lookup：每个资产一个 10×10 的盒子，
 * 中心在它的 position 上。缺失的 id 返回 null（模拟对象未挂载）。
 */
function lookupOf(entries: Array<[string, [number, number, number]]>): (id: string) => Object3D | null {
  const objects = new Map<string, Object3D>()
  for (const [id, position] of entries) {
    const mesh = new Mesh(new BoxGeometry(10, 1, 10))
    mesh.position.set(position[0], position[1], position[2])
    mesh.updateMatrixWorld(true)
    objects.set(id, mesh)
  }
  return id => objects.get(id) ?? null
}

describe('buildCatalog', () => {
  it('按顶层分组归并出分区，并给出可直接喂给 focus 的中心与取景高度', () => {
    const document = doc([
      asset('g-res', [0, 0, 0], { group: true, name: '01 住宅区' }),
      asset('h1', [-40, 0, 0], { parentId: 'g-res' }),
      asset('h2', [40, 0, 0], { parentId: 'g-res' }),
    ])
    const lookup = lookupOf([
      ['h1', [-40, 0, 0]],
      ['h2', [40, 0, 0]],
    ])
    const { regions, assets } = buildCatalog(lookup, document)

    expect(regions).toHaveLength(1)
    const region = regions[0]
    expect(region.name).toBe('01 住宅区')
    expect(region.assetCount).toBe(2)
    // h1/h2 各 10 米宽，中心分别在 ±40 ⇒ X 跨 -45..45
    expect(region.bounds.min[0]).toBeCloseTo(-45)
    expect(region.bounds.max[0]).toBeCloseTo(45)
    expect(region.center[0]).toBeCloseTo(0)
    expect(region.center[1]).toBeCloseTo(0)
    // 90 米宽 × 1.08 留白
    expect(region.viewHeight).toBeCloseTo(90 * 1.08)

    // 分组本身不进资产清单
    expect(assets.map(a => a.id).sort()).toEqual(['h1', 'h2'])
    expect(assets.every(a => a.regionId === 'g-res')).toBe(true)
  })

  it('资产 position 直接用世界坐标，不累加父组位移', () => {
    const document = doc([
      // 组位于很远的地方，但子资产自己写的就是世界坐标
      asset('g', [5000, 0, 5000], { group: true }),
      asset('child', [10, 0, 20], { parentId: 'g' }),
    ])
    const lookup = lookupOf([['child', [10, 0, 20]]])
    const { assets, regions } = buildCatalog(lookup, document)

    const child = assets.find(a => a.id === 'child')!
    expect(child.position).toEqual([10, 0, 20])
    // 分区范围跟着真实子资产走，不能被组的假坐标拉到 5000
    expect(regions[0].bounds.max[0]).toBeLessThan(100)
  })

  it('只有顶层分组算分区，子组不单独成区', () => {
    const document = doc([
      asset('g-top', [0, 0, 0], { group: true, name: '顶层' }),
      asset('g-inner', [0, 0, 0], { group: true, name: '子组', parentId: 'g-top' }),
      asset('leaf', [0, 0, 0], { parentId: 'g-inner' }),
    ])
    const lookup = lookupOf([['leaf', [0, 0, 0]]])
    const { regions } = buildCatalog(lookup, document)

    expect(regions).toHaveLength(1)
    expect(regions[0].id).toBe('g-top')
    // 子组的资产要归到顶层分区名下
    expect(regions[0].assetCount).toBe(1)
  })

  it('不在任何分组下的散件不归属分区，但仍进资产清单', () => {
    const document = doc([asset('loose', [100, 0, 100])])
    const lookup = lookupOf([['loose', [100, 0, 100]]])
    const { assets, regions } = buildCatalog(lookup, document)

    expect(regions).toHaveLength(0)
    expect(assets).toHaveLength(1)
    expect(assets[0].regionId).toBeNull()
  })

  it('渲染对象缺失时退化为位置点，不至于把整个索引搞崩', () => {
    const document = doc([
      asset('g', [0, 0, 0], { group: true }),
      asset('ghost', [300, 0, 300], { parentId: 'g' }),
    ])
    // 场景里没有 ghost 的渲染对象
    const { assets, regions } = buildCatalog(() => null, document)

    expect(assets[0].position).toEqual([300, 0, 300])
    expect(assets[0].bounds.min).toEqual([300, 0, 300])
    expect(regions[0].center[0]).toBeCloseTo(300)
  })

  it('lookup 拿不到对象时用 position 兜底，不会被别处的脏对象拖走', () => {
    const document = doc([
      asset('g', [0, 0, 0], { group: true }),
      asset('ghost', [0, 0, 0], { parentId: 'g' }),
    ])
    // 模拟 engine.findAssetObject 返回 null（对象还在 Suspense 里没挂载）。
    // 编辑器辅助件的过滤由 engine 保证口径一致，这里只验证 catalog 的兜底行为。
    const { regions, assets } = buildCatalog(() => null, document)
    expect(assets[0].bounds.max).toEqual([0, 0, 0])
    expect(regions[0].center).toEqual([0, 0])
  })

  it('分区按面积从大到小排序，主分区先出场', () => {
    const document = doc([
      asset('g-small', [0, 0, 0], { group: true, name: '小区' }),
      asset('s1', [0, 0, 0], { parentId: 'g-small' }),
      asset('g-big', [0, 0, 0], { group: true, name: '大区' }),
      asset('b1', [500, 0, 0], { parentId: 'g-big' }),
      asset('b2', [-500, 0, 500], { parentId: 'g-big' }),
    ])
    const lookup = lookupOf([
      ['s1', [0, 0, 0]],
      ['b1', [500, 0, 0]],
      ['b2', [-500, 0, 500]],
    ])
    const { regions } = buildCatalog(lookup, document)
    expect(regions[0].name).toBe('大区')
  })

  it('没有文档时返回空索引，不抛异常', () => {
    expect(buildCatalog(() => null, null)).toEqual({ regions: [], assets: [] })
  })
})

describe('catalogSignature', () => {
  it('位置变化会改变签名', () => {
    const before = doc([asset('a', [0, 0, 0])])
    const after = doc([asset('a', [1, 0, 0])])
    expect(catalogSignature(before)).not.toBe(catalogSignature(after))
  })

  it('名字变化会改变签名（find_assets 按名字匹配）', () => {
    const before = doc([asset('a', [0, 0, 0], { name: '路' })])
    const after = doc([asset('a', [0, 0, 0], { name: '路A' })])
    expect(catalogSignature(before)).not.toBe(catalogSignature(after))
  })

  it('同样内容签名稳定，不会每个轮询周期都重算', () => {
    const a = doc([asset('x', [1, 2, 3])])
    const b = doc([asset('x', [1, 2, 3])])
    expect(catalogSignature(a)).toBe(catalogSignature(b))
  })

  it('没有文档时给固定值', () => {
    expect(catalogSignature(null)).toBe('none')
  })
})
