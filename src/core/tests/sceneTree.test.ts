import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { parseScene, serializeScene } from '../scene-format.mjs'
import { changeTree, indexTree } from '../../modules/scene-tree/model'
import { edit, exportWorkspace, restoreHistory } from '../edit'
import { useSceneStore } from '../store'
import type { SceneDocument } from '../types'

vi.mock('../persistence', () => ({ queueWorkspace: vi.fn(), openWorkspace: vi.fn(), flushWorkspace: vi.fn(), setEditInteraction: vi.fn(), hasLocalChanges: vi.fn(() => false) }))

for (const variant of ['simple', 'detail'])
  it('edits ' + variant + ' without changing geometry, substrate or network', () => {
    const id = 'thecity-' + variant
    const raw = JSON.parse(readFileSync(new URL('../../../scenes/' + id + '/scene.json', import.meta.url), 'utf8'))
    const doc = parseScene(raw, id)
    const idx = indexTree(doc)
    expect(idx.owners.size).toBe(doc.assets.length)
    const groups = idx.rows.filter((r) => r.kind === 'Group')
    const obj = idx.members.get(groups[0].key)![0]
    const next = changeTree(doc, ['Object:' + obj], { op: 'move', parent: groups[1].key })
    const reload = parseScene(serializeScene({ ...doc, semanticTree: next.root }), id)
    expect(reload.assets).toEqual(doc.assets)
    expect(reload.semanticTree?.roadNetwork).toEqual(doc.semanticTree?.roadNetwork)
    expect(reload.semanticTree?.substrate).toEqual(doc.semanticTree?.substrate)
    expect(indexTree(reload).owners.get(obj)?.[1]).toBe(groups[1].key)
    expect(idx.owners.get(obj)?.[1]).toBe(groups[0].key)
  })
it('builds a nested tree from flat assets, prevents cycles and undoes back to flat', () => {
  const doc: SceneDocument = {
    meta: { id: 'sample', name: 'demo', unit: 'm', up: '+Y', version: 1 },
    assets: ['a', 'b'].map((id) => ({ id, ref: 'box', transform: { position: [0, 0, 0], rotation: [0, 0, 0] } })),
    environment: {},
    cameras: [],
  }
  useSceneStore.setState({ document: doc, loading: false })
  restoreHistory({ document: doc, txCounter: 0, journal: [], redoStack: [] })
  const group = changeTree(doc, ['Object:a', 'Object:b'], { op: 'create', kind: 'Group', name: 'pair' })
  expect(edit.setSemanticTree(group.root, 'pair')).toBe(true)
  expect(edit.undo()).toBe(true)
  expect(exportWorkspace()?.document.semanticTree).toBeUndefined()
  expect(edit.redo()).toBe(true)
  const d = exportWorkspace()!.document
  const block = indexTree(d).byKey.get(group.key)!.parent!
  const a = changeTree(d, [block], { op: 'create', kind: 'Area', name: 'district' })
  const b = changeTree({ ...d, semanticTree: a.root }, [a.key], { op: 'create', kind: 'Area', name: 'city' })
  const nested = { ...d, semanticTree: b.root }
  expect(() => changeTree(nested, [b.key], { op: 'move', parent: a.key })).toThrow()
  const newBlock = changeTree(nested, [group.key], { op: 'create', kind: 'Block', name: 'plaza' })
  const edited = { ...d, semanticTree: newBlock.root }
  const renamed = changeTree(edited, [newBlock.key], { op: 'rename', name: 'north plaza' })
  expect(indexTree({ ...d, semanticTree: renamed.root }).byKey.get(newBlock.key)?.name).toBe('north plaza')
  expect(() => changeTree(edited, ['Object:a'], { op: 'move', parent: newBlock.key })).toThrow()
  const pending = changeTree(edited, ['Object:a'], { op: 'move', parent: 'unassigned' })
  expect(pending.root.unassigned).toEqual(['a'])
  const restore = changeTree({ ...d, semanticTree: pending.root }, ['Object:a'], { op: 'move', parent: group.key })
  expect(indexTree({ ...d, semanticTree: restore.root }).members.get(group.key)).toEqual(['b', 'a'])
  const split = changeTree(nested, [group.key], { op: 'dissolve' })
  expect(split.root.unassigned).toEqual(['a', 'b'])
  expect(parseScene(serializeScene({ ...d, semanticTree: split.root }), 'sample').assets).toEqual(doc.assets)
})
