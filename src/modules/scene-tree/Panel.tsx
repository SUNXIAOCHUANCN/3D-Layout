import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import './panel.css'

/**
 * 场景树面板：只做展示和人工编辑的交互，不碰场景文档。
 *
 * - 树是 rows 的直接呈现：展开状态、搜索、光标都留在面板里，rows 变了只跟着变
 * - 选中 / 悬停 / 定位全部回调出去，视口里的着色与镜头由外部决定
 * - 能不能新建、重命名、移动、解散，先在这里按层级规则判断并说明原因，
 *   真正的校验与报错仍以外部为准（error 会显示在底部）
 * - 操作菜单挂在 body 上（侧栏会裁切绝对定位的浮层），选中哪些节点在打开那一刻定格
 */

export type Kind = 'Area' | 'Block' | 'Group' | 'Object' | 'Bucket'
export type Row = {
  key: string
  name: string
  kind: Kind
  parent: string | null
  count: number
  color?: string
  locked?: boolean
}
export type Props = {
  rows: Row[]
  selected: string[]
  hover: string | null
  level: 'Original' | 'Area' | 'Block' | 'Group' | 'Object' | 'Unassigned'
  top: boolean
  box: boolean
  error: string
  onLevel: (level: Props['level']) => void
  onTop: () => void
  onBox: () => void
  onSelect: (key: string, add: boolean) => void
  onHover: (key: string | null) => void
  onFocus: (key: string) => void
  onCreate: (kind: 'Area' | 'Block' | 'Group', name: string) => void
  onRename: (name: string) => void
  onMove: (parent: string) => void
  onDissolve: () => void
  onUndo: () => void
  onRedo: () => void
  onClear: () => void
}

type Branch = 'Area' | 'Block' | 'Group'
type Level = Props['level']
type Stage = 'menu' | 'create' | 'rename' | 'move'
/** 浮层停在哪一步；from = 是否从菜单点进来，决定「返回」回哪 */
type Surface = {
  x: number
  y: number
  keys: string[]
  stage: Stage
  scope: 'all' | 'create'
  making?: Branch
  from: boolean
}

const KIND: Record<Kind, string> = { Area: '区域', Block: '街区', Group: '编组', Object: '物体', Bucket: '收纳' }
const LEVELS: { value: Level; label: string }[] = [
  { value: 'Original', label: '原始' },
  { value: 'Area', label: '区域' },
  { value: 'Block', label: '街区' },
  { value: 'Group', label: '编组' },
  { value: 'Object', label: '物体' },
  { value: 'Unassigned', label: '未归属' },
]
/** 新建项按常用程度排：先编组，再往上 */
const CREATE: { kind: Branch; takes: Kind[]; need: string; note: string }[] = [
  {
    kind: 'Group',
    takes: ['Object'],
    need: '新建编组需要只选中物体',
    note: '所选物体归入新编组，建在公共上级街区下；没有街区时自动建立',
  },
  {
    kind: 'Block',
    takes: ['Group'],
    need: '新建街区需要只选中编组',
    note: '所选编组归入新街区，建在公共上级区域下',
  },
  {
    kind: 'Area',
    takes: ['Area', 'Block'],
    need: '新建区域需要只选中区域或街区',
    note: '所选区域、街区归入新区域',
  },
]
/** 各级成员能放进哪种父级；未归属收纳（key = unassigned）也能放物体 */
const ACCEPT: Record<Kind, (parent: Row) => boolean> = {
  Area: (p) => p.kind === 'Area',
  Block: (p) => p.kind === 'Area',
  Group: (p) => p.kind === 'Block',
  Object: (p) => p.kind === 'Group' || p.key === 'unassigned',
  Bucket: () => false,
}
const isBranch = (row: Row) => row.kind === 'Area' || row.kind === 'Block' || row.kind === 'Group'
/** 再深的层级共用同一档缩进，免得把名字挤没 */
const MAX_DEPTH = 14

const CARET = 'M4.5 6.5 8 10l3.5-3.5'
const AIM = 'M8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5'
const LOCK = 'M5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5'
const LOCK_BODY = 'M4 7h8v6H4z'
const SEARCH = 'M11 11l3.5 3.5M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 1 0 0-9'
const SPREAD = 'M3.5 5 8 7.5 12.5 5M3.5 9.5 8 12l4.5-2.5'
const FOLD = 'M3.5 10 8 7.5 12.5 10M3.5 5.5 8 3l4.5 2.5'
const UNDO = 'M3.5 6.5h7a3 3 0 0 1 0 6H6M6 3.5l-3 3 3 3'
const REDO = 'M12.5 6.5h-7a3 3 0 0 0 0 6H10M10 3.5l3 3-3 3'
const PLUS = 'M8 3.5v9M3.5 8h9'
const PEN = 'M3 13l1-4 6.5-6.5 3 3L7 12l-4 1zM9.5 3.5l3 3'
const SHIFT = 'M2 8h9M8.5 4.5 12 8l-3.5 3.5M14 3v10'
const DROP = 'M3.5 3.5h9v9h-9zM6 6l4 4M10 6l-4 4'
const X = 'M4.5 4.5l7 7M11.5 4.5l-7 7'

type TreeIndex = {
  byKey: Map<string, Row>
  depth: Map<string, number>
  kids: Map<string, number>
  pos: Map<string, number>
  /** 下面挂着收纳（基底 / 未归属）的节点 */
  base: Set<string>
  root: string | null
}
type Item = {
  row: Row
  depth: number
  kids: number
  shut: boolean
  paint: string | null
  tier: boolean
  hit: boolean
  tip: string
}
type Verdict = {
  rows: Row[]
  /** 整个所选不能编辑时的原因 */
  problem: string | null
  /** 每个操作不可用的原因；null = 可用 */
  create: Record<Branch, string | null>
  rename: string | null
  dissolve: string | null
  /** 合法的目标父级，已排除当前父级与自身后代 */
  targets: Row[]
  current: Set<string | null>
}

function indexRows(rows: Row[]): TreeIndex {
  const byKey = new Map<string, Row>()
  const depth = new Map<string, number>()
  const kids = new Map<string, number>()
  const pos = new Map<string, number>()
  const base = new Set<string>()
  let root: string | null = null
  rows.forEach((row, i) => {
    byKey.set(row.key, row)
    pos.set(row.key, i)
    // rows 是先序，父级必在前；找不到父级的按顶层处理
    const parent = row.parent && byKey.has(row.parent) ? row.parent : null
    depth.set(row.key, parent ? (depth.get(parent) ?? 0) + 1 : 0)
    if (!parent) root ??= row.key
    else {
      kids.set(parent, (kids.get(parent) ?? 0) + 1)
      if (row.kind === 'Bucket') base.add(parent)
    }
  })
  return { byKey, depth, kids, pos, base, root }
}

/** 祖先的 key，由近到远，不含自己 */
function chain(index: TreeIndex, key: string): string[] {
  const out: string[] = []
  for (let k = index.byKey.get(key)?.parent; k && out.length < 64; k = index.byKey.get(k)?.parent) out.push(k)
  return out
}

function pathOf(index: TreeIndex, key: string): string {
  return [key, ...chain(index, key)]
    .reverse()
    .map((k) => index.byKey.get(k)?.name ?? k)
    .join(' › ')
}

function judge(index: TreeIndex, all: Row[], picked: Row[]): Verdict {
  const keys = new Set(picked.map((r) => r.key))
  const problem = !picked.length
    ? '请先在树中选中成员'
    : picked.some((r) => r.locked || r.kind === 'Bucket')
      ? '所选含只读成员（根区域、基底或收纳），不能编辑'
      : picked.some((r) => chain(index, r.key).some((k) => keys.has(k)))
        ? '不能同时操作祖先和后代，请去掉其中之一'
        : null
  const create = {} as Record<Branch, string | null>
  for (const c of CREATE)
    create[c.kind] = problem ?? (picked.every((r) => c.takes.includes(r.kind)) ? null : c.need)
  const one = picked.length === 1 ? picked[0] : null
  const rename =
    problem ?? (picked.length !== 1 ? '重命名需要只选中一个节点' : !one || !isBranch(one) ? '只能重命名区域、街区或编组' : null)
  const dissolve =
    problem ?? (picked.some((r) => !isBranch(r))
      ? '只能解散区域、街区或编组'
      : picked.some((r) => r.kind === 'Area' && index.base.has(r.key))
        ? '区域下还有基底或未归属成员，请先移走'
        : null)
  const targets: Row[] = []
  const current = new Set<string | null>(picked.map((r) => r.parent))
  if (!problem) {
    const first = picked[0]
    // 已经都在同一个父级下时，这个父级就不必再列出来
    const stuck = current.size === 1 ? first.parent : null
    for (const p of all) {
      if (p.key === stuck || keys.has(p.key) || !ACCEPT[first.kind](p)) continue
      if (!picked.every((r) => ACCEPT[r.kind](p))) continue
      if (chain(index, p.key).some((k) => keys.has(k))) continue
      targets.push(p)
    }
    // 未归属是物体最常去的地方，排在最前
    targets.sort((a, b) => Number(b.key === 'unassigned') - Number(a.key === 'unassigned'))
  }
  return { rows: picked, problem, create, rename, dissolve, targets, current }
}

function advise(v: Verdict): string {
  if (v.problem) return v.problem
  const parts: string[] = []
  for (const c of CREATE) if (!v.create[c.kind]) parts.push('可新建' + KIND[c.kind])
  if (!v.rename) parts.push('可重命名')
  if (v.targets.length)
    parts.push(v.targets.some((t) => t.key === 'unassigned') ? '可移到其他父级或「未归属」' : `可移至 ${v.targets.length} 个合法父级`)
  if (!v.dissolve) parts.push('可解散，成员保留')
  return parts.join('；') || '所选成员没有可用操作'
}

function Icon({ d, fill }: { d: string; fill?: string }) {
  return (
    <svg className="st-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      {fill && <path d={fill} fill="currentColor" />}
    </svg>
  )
}

/** 把命中搜索词的片段标出来 */
function Mark({ text, mark }: { text: string; mark: string }) {
  const out: ReactNode[] = []
  const lower = text.toLowerCase()
  for (let i = 0; ; ) {
    const at = lower.indexOf(mark, i)
    if (at < 0) {
      out.push(text.slice(i))
      break
    }
    if (at > i) out.push(text.slice(i, at))
    out.push(<mark key={at}>{text.slice(at, at + mark.length)}</mark>)
    i = at + mark.length
  }
  return <>{out}</>
}

type RowProps = {
  item: Item
  browsing: boolean
  mark: string
  picked: boolean
  hot: boolean
  at: boolean
  pick: (key: string, add: boolean) => void
  hotKey: (key: string | null) => void
  aim: (key: string) => void
  flip: (key: string) => void
  menu: (e: ReactMouseEvent<HTMLElement>, key: string) => void
  cursor: (key: string) => void
}

const TreeRow = memo(function TreeRow(p: RowProps) {
  const { row, kids } = p.item
  const key = row.key
  return (
    <div
      role="treeitem"
      className={'st-row' + (p.picked ? ' is-picked' : '') + (p.hot ? ' is-hot' : '')}
      data-key={key}
      data-kind={row.kind}
      data-tier={p.item.tier ? '' : undefined}
      aria-level={p.item.depth + 1}
      aria-selected={p.picked}
      aria-expanded={kids && !p.browsing ? !p.item.shut : undefined}
      aria-readonly={row.locked || undefined}
      tabIndex={p.at ? 0 : -1}
      title={p.item.tip}
      style={{ '--d': p.item.depth } as CSSProperties}
      onMouseEnter={() => p.hotKey(key)}
      onClick={(e) => p.pick(key, e.ctrlKey || e.metaKey)}
      onDoubleClick={(e) => {
        if (!(e.target as HTMLElement).closest('button')) p.flip(key)
      }}
      onContextMenu={(e) => p.menu(e, key)}
      onFocus={() => p.cursor(key)}
    >
      {kids && !p.browsing ? (
        <button
          type="button"
          className="st-toggle"
          tabIndex={-1}
          aria-label={p.item.shut ? '展开' : '折叠'}
          aria-expanded={!p.item.shut}
          onClick={(e) => {
            e.stopPropagation()
            p.flip(key)
          }}
        >
          <Icon d={CARET} />
        </button>
      ) : (
        <span className={'st-toggle' + (kids ? ' is-static' : '')}>{kids > 0 && <Icon d={CARET} />}</span>
      )}
      <span
        className="st-swatch"
        data-kind={row.kind}
        data-paint={p.item.paint ? '' : 'none'}
        style={p.item.paint ? ({ '--c': p.item.paint } as CSSProperties) : undefined}
      />
      <span className="st-name">{p.mark ? <Mark text={row.name} mark={p.mark} /> : row.name}</span>
      {row.locked && (
        <span className="st-lock" title="只读">
          <Icon d={LOCK} fill={LOCK_BODY} />
        </span>
      )}
      {row.kind !== 'Object' && <span className="st-count">{row.count}</span>}
      <button
        type="button"
        className="st-aim"
        tabIndex={-1}
        aria-label="定位"
        title="定位：把视口镜头对准此节点"
        onClick={(e) => {
          e.stopPropagation()
          p.aim(key)
        }}
      >
        <Icon d={AIM} />
      </button>
    </div>
  )
})

type FloatingProps = {
  surface: Surface
  verdict: Verdict
  describe: (key: string) => string
  note: (row: Row) => string
  act: (run: () => void) => void
  close: () => void
  setStage: (stage: Stage) => void
  setMaking: (making: Branch) => void
  api: { current: Props }
  restore: { current: boolean }
}

function Floating(p: FloatingProps) {
  const { surface, verdict } = p
  const ref = useRef<HTMLDivElement>(null)
  const owner = useRef<HTMLElement | null>(null)
  const { x, y, stage } = surface

  // 关掉时把焦点还回去（Esc 或点了菜单项）；点外面关的不还，别抢走刚点的地方
  useLayoutEffect(() => {
    owner.current = document.activeElement as HTMLElement | null
    return () => {
      if (p.restore.current && owner.current?.isConnected) owner.current.focus({ preventScroll: true })
    }
  }, [])

  // 每次内容变化后重新贴住锚点，并夹在窗口内
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const left = Math.max(8, Math.min(x, window.innerWidth - el.offsetWidth - 8))
    const top = Math.max(8, Math.min(y, window.innerHeight - el.offsetHeight - 8))
    el.style.left = left + 'px'
    el.style.top = top + 'px'
  })

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const first =
      stage === 'menu' ? el.querySelector<HTMLButtonElement>('.st-item:not(:disabled)') : el.querySelector('input')
    ;(first ?? el).focus({ preventScroll: true })
    if (first instanceof HTMLInputElement) first.select()
  }, [stage, surface.making])

  useEffect(() => {
    const outside = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) p.close()
    }
    const away = () => p.close()
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('scroll', outside, true)
    window.addEventListener('resize', away)
    window.addEventListener('blur', away)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('scroll', outside, true)
      window.removeEventListener('resize', away)
      window.removeEventListener('blur', away)
    }
  }, [p.close])

  const back = surface.from ? () => p.setStage('menu') : () => p.act(() => {})
  const making = surface.making ?? 'Group'
  return createPortal(
    <div
      ref={ref}
      className="st-float"
      role={stage === 'menu' ? 'menu' : 'group'}
      aria-label="场景树操作"
      tabIndex={-1}
      onKeyDown={(e) => {
        // 浮层里敲的键不往外传，免得触发全局快捷键
        e.stopPropagation()
        if (e.key === 'Escape') {
          e.preventDefault()
          back()
        }
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {stage === 'menu' && (
        <MenuList surface={surface} verdict={verdict} act={p.act} setStage={p.setStage} setMaking={p.setMaking} api={p.api} />
      )}
      {stage === 'create' && (
        <NameForm
          key={making}
          title={'新建' + KIND[making]}
          initial={'新' + KIND[making]}
          note={CREATE.find((c) => c.kind === making)?.note ?? ''}
          confirm="创建"
          onOk={(name) => p.act(() => p.api.current.onCreate(making, name))}
          onBack={back}
        />
      )}
      {stage === 'rename' && verdict.rows.length === 1 && (
        <NameForm
          title="重命名"
          initial={verdict.rows[0].name}
          note="只改显示名称，不动成员与层级"
          confirm="保存"
          onOk={(name) => p.act(() => p.api.current.onRename(name))}
          onBack={back}
        />
      )}
      {stage === 'move' && (
        <MovePicker
          targets={verdict.targets}
          current={verdict.current}
          describe={p.describe}
          note={p.note}
          act={p.act}
          api={p.api}
          onBack={back}
        />
      )}
    </div>,
    document.body,
  )
}

type MenuItem = {
  label: string
  icon: string
  /** 不可用的原因；null = 可用 */
  why: string | null
  tip?: string
  count?: string
  danger?: boolean
  run: () => void
}

function MenuList({
  surface,
  verdict,
  act,
  setStage,
  setMaking,
  api,
}: {
  surface: Surface
  verdict: Verdict
  act: (run: () => void) => void
  setStage: (stage: Stage) => void
  setMaking: (making: Branch) => void
  api: { current: Props }
}) {
  const { rows, problem } = verdict
  const one = rows.length === 1 ? rows[0] : null
  const items: (MenuItem | 'sep')[] = []
  if (surface.scope === 'all' && one)
    items.push({ label: '定位', icon: AIM, why: null, run: () => act(() => api.current.onFocus(one.key)) })
  for (const c of CREATE)
    items.push({
      label: '新建' + KIND[c.kind],
      icon: PLUS,
      why: verdict.create[c.kind],
      tip: c.note,
      run: () => setMaking(c.kind),
    })
  if (surface.scope === 'all') {
    items.push(
      'sep',
      { label: '重命名…', icon: PEN, why: verdict.rename, run: () => setStage('rename') },
      {
        label: '移至…',
        icon: SHIFT,
        why: problem ?? (verdict.targets.length ? null : '没有可用的目标父级'),
        count: verdict.targets.length ? String(verdict.targets.length) : undefined,
        run: () => setStage('move'),
      },
      {
        label: '解散',
        icon: DROP,
        why: verdict.dissolve,
        tip: '成员保留：编组、街区里的物体移入「未归属」，区域的下级并入上级',
        danger: true,
        run: () => act(() => api.current.onDissolve()),
      },
    )
  }
  const kinds = new Map<string, number>()
  for (const r of rows) kinds.set(KIND[r.kind], (kinds.get(KIND[r.kind]) ?? 0) + 1)
  return (
    <>
      <div className="st-items">
        {items.map((item, i) =>
          item === 'sep' ? (
            <div key={i} className="st-sep" />
          ) : (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              className={'st-item' + (item.danger ? ' is-danger' : '')}
              disabled={!!item.why}
              title={item.why ?? item.tip}
              onClick={item.run}
            >
              <Icon d={item.icon} />
              <span>{item.label}</span>
              {item.count && <small>{item.count}</small>}
            </button>
          ),
        )}
      </div>
      <div className={'st-note' + (problem ? ' is-bad' : '')}>
        {problem ?? (rows.length === 1 ? rows[0].name : `已选 ${[...kinds].map(([k, n]) => `${k} ${n}`).join('、')}`)}
      </div>
    </>
  )
}

function NameForm({
  title,
  initial,
  note,
  confirm,
  onOk,
  onBack,
}: {
  title: string
  initial: string
  note: string
  confirm: string
  onOk: (name: string) => void
  onBack: () => void
}) {
  const [name, setName] = useState(initial)
  const value = name.trim()
  return (
    <form
      className="st-form"
      onSubmit={(e) => {
        e.preventDefault()
        if (value) onOk(value)
      }}
    >
      <div className="st-form-head">{title}</div>
      <input
        className="input"
        aria-label="名称"
        value={name}
        placeholder="输入名称"
        spellCheck={false}
        maxLength={80}
        onChange={(e) => setName(e.target.value)}
      />
      <div className={'st-note' + (value ? '' : ' is-bad')}>{value ? note : '请输入名称'}</div>
      <div className="st-form-foot">
        <button type="button" className="st-btn" onClick={onBack}>
          返回
        </button>
        <button type="submit" className="st-btn is-primary" disabled={!value}>
          {confirm}
        </button>
      </div>
    </form>
  )
}

function MovePicker({
  targets,
  current,
  describe,
  note,
  act,
  api,
  onBack,
}: {
  targets: Row[]
  current: Set<string | null>
  describe: (key: string) => string
  note: (row: Row) => string
  act: (run: () => void) => void
  api: { current: Props }
  onBack: () => void
}) {
  const [word, setWord] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  const mark = word.trim().toLowerCase()
  const shown = mark ? targets.filter((t) => describe(t.key).toLowerCase().includes(mark)) : targets
  return (
    <form
      className="st-form"
      onSubmit={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
        const list = [...(ref.current?.querySelectorAll<HTMLButtonElement>('.st-pick-item') ?? [])]
        if (!list.length) return
        e.preventDefault()
        const down = e.key === 'ArrowDown'
        const at = list.indexOf(document.activeElement as HTMLButtonElement)
        list[at < 0 ? (down ? 0 : list.length - 1) : (at + (down ? 1 : -1) + list.length) % list.length].focus()
      }}
    >
      <div className="st-form-head">
        移至父级<span className="st-count">{targets.length}</span>
      </div>
      <input
        className="input"
        aria-label="筛选父级"
        placeholder="筛选名称或路径"
        value={word}
        spellCheck={false}
        onChange={(e) => setWord(e.target.value)}
      />
      <div className="st-pick" ref={ref}>
        {shown.length === 0 ? (
          <div className="st-note">没有匹配的父级</div>
        ) : (
          shown.map((t) => (
            <button
              type="button"
              key={t.key}
              className="st-pick-item"
              title={describe(t.key)}
              onClick={() => act(() => api.current.onMove(t.key))}
            >
              <span className="st-swatch" data-kind={t.kind} style={{ '--c': t.color } as CSSProperties} />
              <span className="st-pick-name">{t.name}</span>
              {current.has(t.key) && <small className="is-now">当前</small>}
              <small>{note(t)}</small>
            </button>
          ))
        )}
      </div>
      <div className="st-form-foot">
        <button type="button" className="st-btn" onClick={onBack}>
          返回
        </button>
      </div>
    </form>
  )
}

export function SceneTreePanel(props: Props) {
  const { rows, selected, hover, level, top, box, error } = props
  const index = useMemo(() => indexRows(rows), [rows])
  const [query, setQuery] = useState('')
  // 收纳（基底 / 未归属）默认折叠，opened 记住被手动展开过的
  const [fold, setFold] = useState(() => ({ closed: new Set(rows.filter(r => r.parent && isBranch(r)).map(r => r.key)), opened: new Set<string>() }))
  const [cursor, setCursor] = useState<string | null>(null)
  const [surface, setSurface] = useState<Surface | null>(null)

  const picked = useMemo(() => {
    const seen = new Set<string>()
    const list: Row[] = []
    for (const key of selected) {
      const row = index.byKey.get(key)
      if (row && !seen.has(key)) {
        seen.add(key)
        list.push(row)
      }
    }
    // 按树里的顺序排，提示与定位都以第一项为准
    return list.sort((a, b) => (index.pos.get(a.key) ?? 0) - (index.pos.get(b.key) ?? 0))
  }, [selected, index])
  const pickedKeys = useMemo(() => new Set(picked.map((r) => r.key)), [picked])
  const verdict = useMemo(() => judge(index, rows, picked), [index, rows, picked])

  const shut = useCallback(
    (key: string) => {
      const row = index.byKey.get(key)
      return !!row && !!index.kids.get(key) && (fold.closed.has(key) || (row.kind === 'Bucket' && !fold.opened.has(key)))
    },
    [index, fold],
  )

  const view = useMemo(() => {
    const mark = query.trim().toLowerCase()
    // 搜索只留命中项，但把它们的祖先一并留下，层级不断线
    const keep = new Set<string>()
    if (mark) {
      for (const r of rows) {
        if (!r.name.toLowerCase().includes(mark) && !r.key.toLowerCase().includes(mark)) continue
        for (let k: string | null = r.key; k && !keep.has(k); k = index.byKey.get(k)?.parent ?? null) keep.add(k)
      }
    }
    const kept = new Map<string, number>()
    if (mark) for (const r of rows) if (keep.has(r.key) && r.parent) kept.set(r.parent, (kept.get(r.parent) ?? 0) + 1)
    const tier = level === 'Area' || level === 'Block' || level === 'Group'
    const list: Item[] = []
    const keys = new Set<string>()
    const pos = new Map<string, number>()
    const paints = new Map<string, string | null>()
    const paths = new Map<string, string>()
    // 折叠的子树在先序里是连续的一段，记下深度直接跳过
    let cut = -1
    let hits = 0
    for (const r of rows) {
      const d = index.depth.get(r.key) ?? 0
      if (mark ? !keep.has(r.key) : cut >= 0 && d > cut) continue
      if (!mark) cut = -1
      const parent = r.parent && index.byKey.has(r.parent) ? r.parent : null
      // 着色到某一级时，下级在视口里显示的就是那一级祖先的颜色，色块跟着走
      const paint = tier
        ? r.kind === level && parent ? r.color ?? null : (parent && paints.get(parent)) || null
        : level === 'Unassigned' && (r.key === 'unassigned' || r.key.startsWith('pending:')) ? '#ff7744' : null
      paints.set(r.key, paint)
      const closed = !mark && !!index.kids.get(r.key) && (fold.closed.has(r.key) || (r.kind === 'Bucket' && !fold.opened.has(r.key)))
      if (closed) cut = d
      const path = parent ? (paths.get(parent) ?? '') + ' › ' + r.name : r.name
      paths.set(r.key, path)
      const hit = !!mark && (r.name.toLowerCase().includes(mark) || r.key.toLowerCase().includes(mark))
      if (hit) hits++
      pos.set(r.key, list.length)
      keys.add(r.key)
      list.push({
        row: r,
        depth: Math.min(d, MAX_DEPTH),
        kids: mark ? (kept.get(r.key) ?? 0) : (index.kids.get(r.key) ?? 0),
        shut: closed,
        paint,
        tier: tier && r.kind === level,
        hit,
        tip: KIND[r.kind] + ' · ' + path,
      })
    }
    return { list, keys, pos, mark, hits }
  }, [rows, index, fold, query, level])

  const scrollRef = useRef<HTMLDivElement>(null)
  const treeRef = useRef<HTMLDivElement>(null)
  const pathRef = useRef<HTMLDivElement>(null)
  // 回调每次渲染都是新的，行组件要靠稳定的包装函数复用，这里存最新的一份
  const latest = useRef(props)
  const now = useRef({ index, fold })
  useLayoutEffect(() => {
    latest.current = props
    now.current = { index, fold }
  })

  const restore = useRef(false)
  const close = useCallback(() => {
    restore.current = false
    setSurface(null)
  }, [])
  const act = useCallback((run: () => void) => {
    restore.current = true
    setSurface(null)
    run()
  }, [])
  const setStage = useCallback(
    (stage: Stage) => setSurface((s) => (s ? { ...s, stage, from: s.stage === 'menu' } : s)),
    [],
  )
  const setMaking = useCallback(
    (making: Branch) => setSurface((s) => (s ? { ...s, stage: 'create', making, from: s.stage === 'menu' } : s)),
    [],
  )

  const setOpen = useCallback((keys: string[], open: boolean) => {
    setFold((f) => {
      const closed = new Set(f.closed)
      const opened = new Set(f.opened)
      for (const k of keys) {
        if (open) {
          closed.delete(k)
          opened.add(k)
        } else {
          closed.add(k)
          opened.delete(k)
        }
      }
      return { closed, opened }
    })
  }, [])

  const rowEl = useCallback(
    (key: string) => treeRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`) ?? null,
    [],
  )
  const pick = useCallback((key: string, add: boolean) => latest.current.onSelect(key, add), [])
  const hotKey = useCallback((key: string | null) => {
    if (latest.current.hover !== key) latest.current.onHover(key)
  }, [])
  const aim = useCallback((key: string) => latest.current.onFocus(key), [])
  const cursorKey = useCallback((key: string) => setCursor(key), [])
  const flipKey = useCallback(
    (key: string) => {
      const row = now.current.index.byKey.get(key)
      if (row) setOpen([key], now.current.fold.closed.has(key) || (row.kind === 'Bucket' && !now.current.fold.opened.has(key)))
    },
    [setOpen],
  )
  const openMenu = useCallback((e: ReactMouseEvent<HTMLElement>, key: string) => {
    e.preventDefault()
    const { selected, onSelect } = latest.current
    const mine = selected.includes(key)
    if (!mine) onSelect(key, false)
    restore.current = false
    setSurface({
      x: e.clientX,
      y: e.clientY,
      keys: mine ? selected.filter((k) => now.current.index.byKey.has(k)) : [key],
      stage: 'menu',
      scope: 'all',
      from: false,
    })
  }, [])

  const floating = useMemo(() => {
    if (!surface) return null
    const mine = surface.keys.map((k) => index.byKey.get(k)).filter((r): r is Row => !!r)
    mine.sort((a, b) => (index.pos.get(a.key) ?? 0) - (index.pos.get(b.key) ?? 0))
    return {
      verdict: judge(index, rows, mine),
      describe: (key: string) => pathOf(index, key),
      note: (row: Row) => (row.parent && index.byKey.has(row.parent) ? pathOf(index, row.parent) : ''),
    }
  }, [surface, index, rows])

  // 悬停或所选变化时把那一行翻出来：先展开被折叠的祖先，渲染出来后再滚动到位
  const lastHot = useRef<string | null>(null)
  const lastPicked = useRef('')
  const waiting = useRef<string | null>(null)
  useEffect(() => {
    if (surface) return
    const hot = hover && index.byKey.has(hover) ? hover : null
    const mark = picked.map((r) => r.key).join('\n')
    let key: string | null = null
    if (hot) {
      // 在视口里划过时树跟着走；移开后不往回跳
      if (lastHot.current === hot) return
      lastHot.current = hot
      key = hot
    } else {
      lastHot.current = null
      if (lastPicked.current === mark) return
      key = picked[0]?.key ?? null
    }
    lastPicked.current = mark
    if (!key) return
    const hidden = chain(index, key).filter(shut)
    if (hidden.length) {
      waiting.current = key
      setOpen(hidden, true)
      return
    }
    rowEl(key)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [hover, picked, surface, index, shut, setOpen, rowEl])
  useEffect(() => {
    const key = waiting.current
    if (!key) return
    const el = rowEl(key)
    if (el) {
      waiting.current = null
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [fold, view, rowEl])

  const current = (hover && index.byKey.has(hover) ? hover : null) ?? picked[picked.length - 1]?.key ?? index.root
  const crumbs = current ? [current, ...chain(index, current)].reverse() : []
  useEffect(() => {
    const el = pathRef.current
    if (el) el.scrollLeft = el.scrollWidth
  }, [current])

  const boxes = useMemo(() => rows.filter((r) => index.kids.has(r.key)), [rows, index])
  const inner = useMemo(() => boxes.filter((r) => r.key !== index.root), [boxes, index.root])
  const total = index.root ? (index.byKey.get(index.root)?.count ?? 0) : 0
  const at = cursor && view.keys.has(cursor) ? cursor : (view.list[0]?.row.key ?? null)
  const browsing = !!view.mark

  function anchored(e: ReactMouseEvent<HTMLButtonElement>, stage: Stage, scope: 'all' | 'create' = 'all') {
    const rect = e.currentTarget.getBoundingClientRect()
    restore.current = false
    setSurface({ x: rect.left, y: rect.bottom + 4, keys: picked.map((r) => r.key), stage, scope, from: false })
  }

  function onTreeKey(e: ReactKeyboardEvent<HTMLElement>) {
    const key = (e.target as HTMLElement).closest<HTMLElement>('[data-key]')?.dataset.key
    const i = key ? view.pos.get(key) : undefined
    if (!key || i === undefined) return
    const item = view.list[i]
    let to: string | undefined
    switch (e.key) {
      case 'ArrowDown':
        to = view.list[i + 1]?.row.key
        break
      case 'ArrowUp':
        to = view.list[i - 1]?.row.key
        break
      case 'ArrowRight':
        if (item.kids && item.shut) flipKey(key)
        else if (item.kids) to = view.list[i + 1]?.row.key
        break
      case 'ArrowLeft':
        if (item.kids && !item.shut) flipKey(key)
        else to = item.row.parent ?? undefined
        break
      case 'Home':
        to = view.list[0]?.row.key
        break
      case 'End':
        to = view.list.at(-1)?.row.key
        break
      case ' ':
      case 'Enter':
        if (!(e.target as HTMLElement).closest('button')) pick(key, e.ctrlKey || e.metaKey)
        break
      case 'f':
      case 'F':
        aim(key)
        break
      default:
        return
    }
    e.preventDefault()
    if (to) {
      setCursor(to)
      rowEl(to)?.focus()
    }
  }

  const why = (reason: string | null) => reason ?? undefined
  return (
    <section className="scene-tree-panel" aria-label="场景树">
      <div className="st-top">
        <div className="seg" role="group" aria-label="视角">
          <button type="button" className={top ? '' : 'on'} aria-pressed={!top} title="透视视角" onClick={() => top && props.onTop()}>
            透视
          </button>
          <button
            type="button"
            className={top ? 'on' : ''}
            aria-pressed={top}
            title="正交鸟瞰：自上而下看整座城，适合框选"
            onClick={() => !top && props.onTop()}
          >
            鸟瞰
          </button>
        </div>
        <button
          type="button"
          className={'st-btn' + (box ? ' is-on' : '')}
          aria-pressed={box}
          title={box ? '框选已开：在视口里拖拽框住成员' : '开启后在视口里拖拽框选成员'}
          onClick={props.onBox}
        >
          框选
        </button>
        <label className="st-level">
          <span>着色</span>
          <select className="st-select" value={level} onChange={(e) => props.onLevel(e.target.value as Level)}>
            {LEVELS.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="st-search">
        <label className="input st-field">
          <Icon d={SEARCH} />
          <input
            type="text"
            value={query}
            placeholder="搜索节点，保留层级"
            aria-label="搜索场景树"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Escape') {
                e.preventDefault()
                if (query) setQuery('')
                else e.currentTarget.blur()
              } else if (e.key === 'Enter') {
                const first = view.list.find((v) => v.hit)?.row.key
                if (first) {
                  setCursor(first)
                  rowEl(first)?.focus()
                }
              }
            }}
          />
          {query && (
            <button type="button" className="st-iconbtn" aria-label="清除搜索" onClick={() => setQuery('')}>
              <Icon d={X} />
            </button>
          )}
        </label>
        <button
          type="button"
          className="st-iconbtn"
          title="全部展开"
          aria-label="全部展开"
          disabled={!boxes.length}
          onClick={() => setOpen(boxes.map((r) => r.key), true)}
        >
          <Icon d={SPREAD} />
        </button>
        <button
          type="button"
          className="st-iconbtn"
          title="收起到第一层"
          aria-label="收起到第一层"
          disabled={!inner.length}
          onClick={() => setOpen(inner.map((r) => r.key), false)}
        >
          <Icon d={FOLD} />
        </button>
      </div>

      {browsing && (
        <div className="st-status" role="status">
          匹配 <b>{view.hits}</b> 个节点，已保留它们的上级层级
        </div>
      )}

      <div className="st-scroll" ref={scrollRef}>
        {rows.length === 0 ? (
          <div className="st-empty">
            <b>场景树为空</b>
            <span>打开场景后，这里会显示区域、街区与编组的层级</span>
          </div>
        ) : view.list.length === 0 ? (
          <div className="st-empty">
            <b>没有匹配的节点</b>
            <span>换个更短的关键词试试</span>
          </div>
        ) : (
          <div
            ref={treeRef}
            role="tree"
            aria-label="场景树"
            aria-multiselectable="true"
            onKeyDown={onTreeKey}
            onMouseLeave={() => hotKey(null)}
          >
            {view.list.map((item) => (
              <TreeRow
                key={item.row.key}
                item={item}
                browsing={browsing}
                mark={view.mark}
                picked={pickedKeys.has(item.row.key)}
                hot={hover === item.row.key}
                at={at === item.row.key}
                pick={pick}
                hotKey={hotKey}
                aim={aim}
                flip={flipKey}
                menu={openMenu}
                cursor={cursorKey}
              />
            ))}
          </div>
        )}
      </div>

      <div className="st-path" ref={pathRef} title={crumbs.map((k) => index.byKey.get(k)?.name).join(' › ')}>
        <span className="micro st-path-label">路径</span>
        {crumbs.map((k, i) => (
          <Fragment key={k}>
            {i > 0 && <span className="st-crumb">›</span>}
            <button
              type="button"
              className={k === current ? 'is-last' : undefined}
              onClick={(e) => pick(k, e.ctrlKey || e.metaKey)}
            >
              {index.byKey.get(k)?.name}
            </button>
          </Fragment>
        ))}
      </div>

      <div className="st-bar">
        <button type="button" className="st-btn" title="撤销上一次工作区编辑" onClick={props.onUndo}>
          <Icon d={UNDO} />
          撤销
        </button>
        <button type="button" className="st-btn" title="重做被撤销的工作区编辑" onClick={props.onRedo}>
          <Icon d={REDO} />
          重做
        </button>
        <span className="st-sum">
          {picked.length ? (
            <>
              已选 <b>{picked.length}</b> / {total}
            </>
          ) : (
            <>
              共 <b>{total}</b> 个物体
            </>
          )}
        </span>
        {picked.length > 0 && (
          <button
            type="button"
            className="st-btn"
            title="取消全部选中，并清除提示"
            onClick={() => {
              restore.current = false
              props.onClear()
            }}
          >
            清空
          </button>
        )}
      </div>
      {picked.length > 0 && (
        <div className="st-bar">
          <button
            type="button"
            className="st-btn"
            disabled={!Object.values(verdict.create).some((v) => !v)}
            title={why('选择要新建的层级')}
            onClick={(e) => anchored(e, 'menu', 'create')}
          >
            <Icon d={PLUS} />
            新建
          </button>
          <button
            type="button"
            className="st-btn"
            disabled={!!verdict.rename}
            title={why(verdict.rename ?? '修改显示名称')}
            onClick={(e) => anchored(e, 'rename')}
          >
            <Icon d={PEN} />
            重命名
          </button>
          <button
            type="button"
            className="st-btn"
            disabled={!verdict.targets.length}
            title={why(verdict.problem ?? (verdict.targets.length ? '移到另一个合法父级，可移入「未归属」' : '没有可用的目标父级'))}
            onClick={(e) => anchored(e, 'move')}
          >
            <Icon d={SHIFT} />
            移至
          </button>
          <button
            type="button"
            className="st-btn is-danger"
            disabled={!!verdict.dissolve}
            title={why(verdict.dissolve ?? '解散此节点，成员保留')}
            onClick={() => {
              restore.current = false
              props.onDissolve()
            }}
          >
            <Icon d={DROP} />
            解散
          </button>
        </div>
      )}

      <p className="st-hint">
        {picked.length ? (
          <>
            <b>已选 {picked.length} 项</b>：{advise(verdict)}
          </>
        ) : (
          <>
            单击选中，<kbd>Ctrl</kbd> + 单击多选，右键打开操作菜单，双击折叠
          </>
        )}
      </p>
      {error && (
        <p className="st-error" role="alert">
          <span>{error}</span>
          <button type="button" className="st-iconbtn" aria-label="清空选择并关闭提示" title="清空选择并关闭提示" onClick={props.onClear}>
            <Icon d={X} />
          </button>
        </p>
      )}

      {surface && floating && (
        <Floating
          surface={surface}
          verdict={floating.verdict}
          describe={floating.describe}
          note={floating.note}
          act={act}
          close={close}
          setStage={setStage}
          setMaking={setMaking}
          api={latest}
          restore={restore}
        />
      )}
    </section>
  )
}
