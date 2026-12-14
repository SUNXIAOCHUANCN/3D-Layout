import { useEffect, useMemo, useState } from 'react'
import { edit } from '../../core/edit'
import { useSceneStore } from '../../core/store'
import { changeTree, indexTree, type Level, type Action } from './model'

export function useTreeController(enabled: boolean) {
  const doc = useSceneStore((s) => (enabled ? s.document : null))
  const index = useMemo(() => (doc ? indexTree(doc) : null), [doc])
  const [selected, select] = useState<string[]>([])
  const [hover, onHover] = useState<string | null>(null)
  const [level, onLevel] = useState<Level>('Object')
  const [top, setTop] = useState(false)
  const [box, setBox] = useState(false)
  const [error, fail] = useState('')
  const [focus, onFocus] = useState<{ key: string } | null>(null)
  useEffect(() => {
    select([])
    onHover(null)
    fail('')
    onFocus(null)
    setTop(false)
    setBox(false)
    if (enabled) useSceneStore.getState().select(null)
  }, [doc?.meta.id, enabled])
  const valid = useMemo(() => selected.filter((k) => index?.byKey.has(k)), [selected, index])
  function apply(action: Action, label: string) {
    if (!doc || doc !== useSceneStore.getState().document) return
    try {
      const result = changeTree(doc, valid, action)
      if (!edit.setSemanticTree(result.root, label)) throw Error('未发生变更或编辑器正忙')
      select([result.key])
      fail('')
      onHover(null)
    } catch (e) {
      fail((e as Error).message)
    }
  }
  if (!index) return null
  const panel = {
    rows: index.rows,
    selected: valid,
    hover,
    level,
    top,
    box,
    error,
    onLevel,
    onTop: () => setTop((v) => !v),
    onBox: () => setBox((v) => !v),
    onSelect: (key: string, add: boolean) => {
      select((prev) => (!add ? [key] : prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]))
      fail('')
    },
    onHover,
    onFocus: (key: string) => onFocus({ key }),
    onCreate: (kind: 'Area' | 'Block' | 'Group', name: string) =>
      apply({ op: 'create', kind, name }, '创建 ' + name),
    onRename: (name: string) => apply({ op: 'rename', name }, '重命名为 ' + name),
    onMove: (parent: string) => apply({ op: 'move', parent }, '调整场景树归属'),
    onDissolve: () => {
      if (
        valid.some((k) => index.byKey.get(k)?.kind === 'Block') &&
        !window.confirm('解散 Block 同时会解除内部编组，物体全部移入未归属。继续吗？')
      )
        return
      apply({ op: 'dissolve' }, '解散场景树节点')
    },
    onUndo: () => {
      edit.undo()
      fail('')
    },
    onRedo: () => {
      edit.redo()
      fail('')
    },
    onClear: () => {
      select([])
      fail('')
    },
  }
  function target(id: string) {
    const path = index!.owners.get(id) ?? []
    return path.find((k) => index!.byKey.get(k)?.kind === level && k !== index!.rows[0].key) ?? path[0]
  }
  const path: string[] = []
  for (let k = hover ?? valid[0]; k; k = index.byKey.get(k)?.parent ?? '')
    path.unshift(index.byKey.get(k)?.name ?? '')
  return { index, panel, focus, select, target, path }
}
export type Controller = NonNullable<ReturnType<typeof useTreeController>>
