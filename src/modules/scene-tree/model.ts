import type { SceneDocument, SemanticNode as Node } from '../../core/types'

type Branch = 'Group' | 'Block' | 'Area'
type Kind = Branch | 'Bucket' | 'Object'
export type Level = Branch | 'Original' | 'Object' | 'Unassigned'
export type Row = {
  key: string
  name: string
  kind: Kind
  parent: string | null
  count: number
  color?: string
  locked?: boolean
}
export type Action =
  | { op: 'create'; kind: Branch; name: string }
  | { op: 'move'; parent: string }
  | { op: 'rename'; name: string }
  | { op: 'dissolve' }
const fields = { Area: 'areas', Block: 'blocks', Group: 'groups' } as const
function color(key: string) {
  let h = 0
  for (const c of key) h = (Math.imul(h, 31) + c.charCodeAt(0)) | 0
  return 'hsl(' + (Math.abs(Math.imul(h, 137)) % 360) + ', 64%, 58%)'
}

// Only the small ID tree is copied; meshes, terrain and asset transforms stay in the document.
export function indexTree(doc: SceneDocument) {
  const root: Node = structuredClone(
    doc.semanticTree ?? { id: 'root', type: 'Area', name: doc.meta.name, areas: [] },
  )
  const rows: Row[] = [],
    byKey = new Map<string, Row>(),
    nodes = new Map<string, Node>()
  const members = new Map<string, string[]>(),
    owners = new Map<string, string[]>()
  const assets = new Map(doc.assets.map((a) => [a.id, a]))
  function add(key: string, kind: Kind, name: string, parent: string | null, locked = false) {
    if (byKey.has(key)) throw Error('重复节点 ' + key)
    const row = { key, name, kind, parent, locked, color: color(key), count: 0 }
    rows.push(row)
    byKey.set(key, row)
    members.set(key, [])
    return row
  }
  function leaves(ids: string[], parent: string, locked = false) {
    const kept: string[] = []
    for (const id of ids) {
      const a = assets.get(id)
      if (!a) continue
      const key = 'Object:' + id
      const row = add(key, 'Object', a.name || id, parent, locked)
      const path: string[] = []
      for (
        let current: Row | undefined = row;
        current;
        current = current.parent ? byKey.get(current.parent) : undefined
      ) {
        path.push(current.key)
        members.get(current.key)!.push(id)
        current.count++
      }
      owners.set(id, path)
      kept.push(id)
    }
    return kept
  }
  function visit(n: Node, kind: Branch, parent: string | null) {
    const key = kind + ':' + n.id
    add(key, kind, n.name || n.id, parent, !parent)
    nodes.set(key, n)
    if (kind === 'Group') n.objects = leaves(n.objects ?? [], key)
    for (const child of n.areas ?? []) visit(child, 'Area', key)
    for (const child of n.blocks ?? []) visit(child, 'Block', key)
    for (const child of n.groups ?? []) visit(child, 'Group', key)
    if (n.substrate) {
      const bucket = 'base:' + key
      add(bucket, 'Bucket', '地形基底', key, true)
      if (Array.isArray(n.substrate)) n.substrate = leaves(n.substrate, bucket, true)
      else n.substrate.objects = leaves(n.substrate.objects, bucket, true)
    }
    if (n !== root && n.unassigned) {
      const bucket = 'pending:' + key
      add(bucket, 'Bucket', '未归属', key, true)
      n.unassigned = leaves(n.unassigned, bucket)
    }
  }
  if (!doc.semanticTree) {
    const terrain = doc.assets.filter((a) => a.terrain).map((a) => a.id)
    if (terrain.length) root.substrate = terrain
  }
  visit(root, 'Area', null)
  add('unassigned', 'Bucket', '未归属', rows[0].key)
  const pending = [...new Set([...(root.unassigned ?? []), ...assets.keys()])].filter(
    (id) => assets.has(id) && !owners.has(id),
  )
  root.unassigned = leaves(pending, 'unassigned')
  return { root, rows, byKey, nodes, members, owners }
}
export type Index = ReturnType<typeof indexTree>

export function changeTree(doc: SceneDocument, keys: string[], action: Action) {
  const { root, byKey, nodes, rows } = indexTree(doc)
  const chosen = [...new Set(keys)].map((k) => byKey.get(k)!)
  const first = chosen[0]
  if (!first || chosen.some((r) => !r || r.locked || r.kind === 'Bucket')) throw Error('请选择可编辑的成员')
  function ancestry(row: Row) {
    const list: string[] = []
    for (let p = row.parent; p; p = byKey.get(p)!.parent) list.push(p)
    return list
  }
  const selected = new Set(keys)
  if (chosen.some((r) => ancestry(r).some((p) => selected.has(p)))) throw Error('不能同时操作祖先和后代')
  const name = 'name' in action ? action.name.trim() : ''
  if ('name' in action && !name) throw Error('请输入名称')
  if (action.op === 'rename') {
    if (chosen.length !== 1 || !nodes.has(first.key)) throw Error('请选择一个分组或区域')
    nodes.get(first.key)!.name = name
    return { root, key: first.key }
  }
  const dirty = new Set<string>()
  function mark(key: string) {
    dirty.add(key)
    ancestry(byKey.get(key)!).forEach((p) => dirty.add(p))
  }
  function detach(row: Row) {
    const p = row.parent!
    mark(p)
    if (row.kind === 'Object') {
      const ids =
        p === 'unassigned'
          ? root.unassigned!
          : p.startsWith('pending:')
            ? nodes.get(p.slice(8))!.unassigned!
            : nodes.get(p)!.objects!
      ids.splice(ids.indexOf(row.key.slice(7)), 1)
    } else {
      const list = nodes.get(p)![fields[row.kind as Branch]]!
      list.splice(list.indexOf(nodes.get(row.key)!), 1)
    }
  }
  let key = first.key
  if (action.op === 'dissolve') {
    for (const row of chosen) {
      const n = nodes.get(row.key)
      if (!n) throw Error('只能解散分组或区域')
      const parent = nodes.get(row.parent!)!
      if (row.kind === 'Area') {
        if (n.substrate || n.roadNetwork || n.unassigned?.length)
          throw Error('请先处理此区域的基底、路网或未归属成员')
        ;(parent.areas ??= []).push(...(n.areas ?? []))
        ;(parent.blocks ??= []).push(...(n.blocks ?? []))
      } else {
        const network = n.roadNetwork as { edges?: unknown[]; nodes?: unknown[] } | undefined
        if (network?.edges?.length || network?.nodes?.length)
          throw Error('此节点含路网，请先处理连接')
        root.unassigned!.push(...indexMembers(n))
      }
      detach(row)
    }
    key = first.parent!
  } else {
    let dest: Node
    if (action.op === 'create') {
      const kind = action.kind
      if (
        chosen.some(
          (r) =>
            !(kind === 'Group'
              ? r.kind === 'Object'
              : kind === 'Block'
                ? r.kind === 'Group'
                : ['Area', 'Block'].includes(r.kind)),
        )
      )
        throw Error('所选成员层级与新节点不兼容')
      const paths = chosen.map(ancestry)
      const common = paths[0].filter((p) => paths.every((path) => path.includes(p)))
      const parentKey =
        common.find((p) => byKey.get(p)!.kind === (kind === 'Group' ? 'Block' : 'Area')) ??
        common.find((p) => byKey.get(p)!.kind === 'Area') ??
        rows[0].key
      mark(parentKey)
      let parent = nodes.get(parentKey)!
      if (kind === 'Group' && byKey.get(parentKey)!.kind !== 'Block') {
        const block = { id: crypto.randomUUID(), type: 'Block', name: name + ' · 所属区', groups: [] }
        ;(parent.blocks ??= []).push(block)
        parent = block
      }
      dest = { id: crypto.randomUUID(), type: kind, name }
      ;(parent[fields[kind]] ??= []).push(dest)
      key = kind + ':' + dest.id
    } else {
      const target = byKey.get(action.parent)
      if (!target || selected.has(target.key) || ancestry(target).some((k) => selected.has(k)))
        throw Error('不能移动到自身或后代')
      if (
        chosen.some((r) =>
          r.kind === 'Object'
            ? target.kind !== 'Group' && target.key !== 'unassigned'
            : r.kind === 'Group'
              ? target.kind !== 'Block'
              : target.kind !== 'Area',
        )
      )
        throw Error('目标层级不兼容')
      mark(target.key)
      dest = target.key === 'unassigned' ? { id: 'pending', objects: root.unassigned } : nodes.get(target.key)!
    }
    for (const row of chosen) {
      detach(row)
      if (row.kind === 'Object') (dest.objects ??= []).push(row.key.slice(7))
      else (dest[fields[row.kind as Branch]] ??= []).push(nodes.get(row.key)!)
    }
  }
  const result = indexTree({ ...doc, semanticTree: root })
  for (const k of dirty) {
    const node = result.nodes.get(k)
    if (!node) continue
    if ('objectCount' in node) node.objectCount = result.byKey.get(k)!.count
    if (node.observed || node.extent || node.roadNetwork) node.review = '成员已变更，空间统计待复核'
  }
  return { root: result.root, key }
}
function indexMembers(n: Node): string[] {
  return n.objects ?? n.groups?.flatMap(indexMembers) ?? []
}
