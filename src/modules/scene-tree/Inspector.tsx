import { useMemo } from 'react'
import { useSceneStore } from '../../core/store'
import type { Controller } from './controller'

const labels = { Area: '区域', Block: '区块', Group: '分组', Bucket: '集合', Object: '物体' }
export function TreeInspector({ tree }: { tree: Controller }) {
  const { index, panel } = tree
  const key = panel.selected[0] ?? index.rows[0].key
  const row = index.byKey.get(key) ?? index.rows[0]
  const asset = useSceneStore((s) =>
    row.kind === 'Object' ? s.document?.assets.find((a) => a.id === key.slice(7)) : undefined,
  )
  const model = useSceneStore((s) => (asset ? s.manifest?.models[asset.ref] : undefined))
  const node = index.nodes.get(row.key)
  const fields: [string, unknown][] = [
    ['标识', asset?.id ?? node?.id],
    ['类别', model?.category],
    ['模型', asset?.ref],
    ['位置 · m', asset?.transform.position.map((n) => Number(n.toFixed(3))).join('  /  ')],
    ['描述', node?.description ?? model?.description],
    ['依据', node?.basis],
    ['复核', node?.review],
    ['状态', node?.status],
  ]
  const children = useMemo(() => index.rows.filter((child) => child.parent === row.key), [index, row])
  const totals = useMemo(
    () =>
      ['Area', 'Block', 'Group'].map((kind) => ({
        kind,
        count: index.rows.filter((r) => r.kind === kind && r.parent).length,
      })),
    [index],
  )
  return (
    <div
      style={{ padding: '14px 12px', overflow: 'auto', overflowWrap: 'anywhere', fontSize: 12, lineHeight: 1.65 }}
    >
      <div className="panel-label">
        {panel.selected.length > 1 ? '多选 · ' + panel.selected.length + ' 项 · 首项详情' : labels[row.kind]}
      </div>
      <h3 style={{ margin: '4px 0 10px' }}>{row.name}</h3>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <button className="btn" disabled={!row.count} onClick={() => panel.onFocus(row.key)}>
          定位
        </button>
        <span>{row.count} 个物体</span>
      </div>
      {!row.parent && (
        <div style={{ display: 'flex', gap: 12, marginTop: 12 }}>
          {totals.map(({ kind, count }) => (
            <div key={kind}>
              <span style={{ color: 'var(--ink-3)' }}>{kind}</span>
              <br />
              <strong style={{ fontSize: 18 }}>{count}</strong>
            </div>
          ))}
        </div>
      )}
      <dl>
        {fields.map(([label, value]) =>
          typeof value === 'string' && value ? (
            <div key={label} style={{ borderTop: '1px solid var(--rule)', padding: '7px 0' }}>
              <dt style={{ color: 'var(--ink-3)' }}>{label}</dt>
              <dd style={{ margin: 0 }}>{value}</dd>
            </div>
          ) : null,
        )}
      </dl>
      {row.parent && (
        <button className="btn" onClick={() => panel.onSelect(row.parent!, false)}>
          ↑ {index.byKey.get(row.parent)?.name}
        </button>
      )}
      {children.length > 0 && (
        <div className="panel-label" style={{ marginTop: 16 }}>
          下级成员 · {children.length}
        </div>
      )}
      {children.map((child) => (
        <button
          key={child.key}
          className="btn"
          style={{ width: '100%', justifyContent: 'space-between', marginTop: 4 }}
          onClick={(e) => panel.onSelect(child.key, e.ctrlKey || e.shiftKey || e.metaKey)}
          onMouseEnter={() => panel.onHover(child.key)}
          onMouseLeave={() => panel.onHover(null)}
        >
          <span
            style={{
              display: 'inline-block',
              width: 8,
              height: 8,
              flexShrink: 0,
              borderRadius: 2,
              background: child.kind === panel.level ? child.color : 'var(--rule-2)',
            }}
          />
          <span
            style={{
              flex: 1,
              textAlign: 'left',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {child.name}
          </span>
          <span>{child.count}</span>
        </button>
      ))}
    </div>
  )
}
