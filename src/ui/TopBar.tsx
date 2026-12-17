import { useEffect, useRef, useState } from 'react'
import { commandBus } from '../core/commands'
import { engine } from '../core/engine'
import { createScene, deleteScene, duplicateScene, renameScene } from '../core/io'
import { useSceneStore } from '../core/store'
import { exportWorkspace } from '../core/edit'
import { flushWorkspace, reloadWorkspaceFromFile, usePersistence } from '../core/persistence'
import type { SceneIndexEntry } from '../core/types'
import { ThemeSwitch } from './ThemeSwitch'
import { BrandMark } from './icons'

type Dialog = { kind: 'create' } | { kind: 'copy' } | { kind: 'delete' } | null

/** 顶栏：品牌 / 场景字段板 / 场景增删 / 仪表读数 / 配色切换 / 截图 */
export function TopBar(props: { scenes: SceneIndexEntry[]; locked?: boolean }) {
  const { scenes, locked } = props
  const sceneId = useSceneStore(s => s.sceneId)
  const sceneName = useSceneStore(s => s.document?.meta.name)
  const count = useSceneStore(s => s.document?.assets.length)
  const selected = useSceneStore(s => s.selectedAssetId)
  const selectedLightId = useSceneStore(s => s.document?.lights?.find(light => light.id === s.selectedLightId)?.id)
  const selectedLightName = useSceneStore(s => s.document?.lights?.find(light => light.id === s.selectedLightId)?.name)
  const sceneError = useSceneStore(s => s.sceneError)
  const loading = useSceneStore(s => s.loading)
  const { status, message, externalRevision } = usePersistence()
  const labels: Record<typeof status, string> = {
    loading: '加载中',
    saving: '保存中',
    saved: '已保存',
    offline: '离线待保存',
    conflict: '版本冲突',
    error: '保存失败',
  }
  const needsAttention = status === 'offline' || status === 'conflict' || status === 'error'
  /** 冲突/失败时优先放弃本标签页队列并载入文件内容；导出按钮始终先给出本地副本。 */
  const reloadFromFile = () => {
    if (!window.confirm('放弃当前标签页尚未提交的修改，并载入 scenes/ 下的最新场景文件？建议先导出本地副本。')) return
    void reloadWorkspaceFromFile().catch(error => {
      setMsg(`载入失败：${error instanceof Error ? error.message : error}`)
      setTimeout(() => setMsg(''), 6000)
    })
  }
  const recovery = () => {
    const workspace = exportWorkspace()
    if (!workspace) return
    const url = URL.createObjectURL(new Blob([JSON.stringify(workspace, null, 2)], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `${sceneId}.workspace.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const [dialog, setDialog] = useState<Dialog>(null)
  const [name, setName] = useState('')
  const [msg, setMsg] = useState('')
  /** 双击场景名进入内联重命名时的草稿；null = 不在编辑 */
  const [renameDraft, setRenameDraft] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const fieldRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: PointerEvent) => {
      if (!fieldRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  const shot = () => {
    const url = engine.captureScreenshot()
    const a = document.createElement('a')
    a.href = url
    a.download = `${sceneId ?? 'scene'}.png`
    a.click()
  }

  const openCreate = () => {
    setName('')
    setMsg('')
    setDialog({ kind: 'create' })
  }

  const openDelete = () => {
    if (!sceneId) return
    if (scenes.length <= 1) {
      setMsg('至少要保留一个场景')
      setTimeout(() => setMsg(''), 4000)
      return
    }
    setMsg('')
    setDialog({ kind: 'delete' })
  }

  const openCopy = () => {
    if (!sceneId) return
    setName(`${sceneName ?? sceneId} 副本`)
    setMsg('')
    setDialog({ kind: 'copy' })
  }

  /** 复制：服务端复制场景 + 登记索引 → 切到新场景 */
  const doCopy = async () => {
    if (!sceneId) return
    const trimmed = name.trim()
    if (!trimmed) return
    try {
      const { id } = await duplicateScene(sceneId, trimmed)
      setDialog(null)
      commandBus.dispatch({ type: 'load_scene', sceneId: id })
    } catch (e) {
      setMsg(`复制失败：${e instanceof Error ? e.message : e}`)
      setTimeout(() => setMsg(''), 6000)
    }
  }

  /** 双击场景名开始内联重命名 */
  const beginRename = () => {
    if (!sceneId || locked || loading) return
    setMenuOpen(false)
    setRenameDraft(sceneName ?? sceneId ?? '')
    setMsg('')
  }

  const commitRename = async () => {
    if (!sceneId || renameDraft === null) return
    const next = renameDraft.trim()
    setRenameDraft(null)
    if (!next || next === sceneName) return
    try {
      await renameScene(sceneId, next)
    } catch (e) {
      setMsg(`重命名失败：${e instanceof Error ? e.message : e}`)
      setTimeout(() => setMsg(''), 6000)
    }
  }

  const cancelRename = () => setRenameDraft(null)

  /** 新建：服务端建目录 + 登记索引 → 切到新场景 */
  const doCreate = async () => {
    const trimmed = name.trim()
    if (!trimmed) return
    try {
      const { id } = await createScene(trimmed)
      setDialog(null)
      commandBus.dispatch({ type: 'load_scene', sceneId: id })
    } catch (e) {
      setMsg(`新建失败：${e instanceof Error ? e.message : e}`)
      setTimeout(() => setMsg(''), 6000)
    }
  }

  /** 删除：服务端删目录 + 摘索引 → 切到剩下的第一个场景 */
  const doDelete = async () => {
    if (!sceneId) return
    try {
      await deleteScene(sceneId)
      setDialog(null)
      const rest = scenes.filter(s => s.id !== sceneId)
      if (rest.length) commandBus.dispatch({ type: 'load_scene', sceneId: rest[0].id })
    } catch (e) {
      setMsg(`删除失败：${e instanceof Error ? e.message : e}`)
      setTimeout(() => setMsg(''), 6000)
    }
  }

  const assetCount = count === undefined ? null : String(count).padStart(2, '0')

  return (
    <header className="topbar">
      <span className="brand">
        <BrandMark />
        <span className="brand-name">3D·LAYOUT</span>
      </span>
      <span className="vrule" />

      <div
        ref={fieldRef}
        className={`field scene-field${locked ? ' is-disabled' : ''}${renameDraft !== null ? ' is-renaming' : ''}`}
      >
        <span className="field-tag">SCENE</span>
        {renameDraft !== null ? (
          <input
            className="scene-rename-input"
            autoFocus
            value={renameDraft}
            maxLength={80}
            title="回车保存，Esc 取消"
            onFocus={e => e.currentTarget.select()}
            onChange={e => setRenameDraft(e.target.value)}
            onBlur={() => void commitRename()}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void commitRename()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                cancelRename()
              }
            }}
          />
        ) : (
          <>
            <button
              type="button"
              className="scene-btn"
              disabled={locked || loading}
              title={locked ? 'CoAgent 运行中：场景切换已锁定' : '点击切换场景；双击重命名'}
              onClick={() => setMenuOpen(v => !v)}
              onDoubleClick={e => {
                e.preventDefault()
                e.stopPropagation()
                beginRename()
              }}
            >
              <span className="scene-btn-label">{sceneName ?? sceneId ?? '未选择'}</span>
            </button>
            {menuOpen && (
              <div className="scene-menu" role="listbox" aria-label="选择场景">
                {scenes.map(item => (
                  <button
                    type="button"
                    key={item.id}
                    role="option"
                    aria-selected={item.id === sceneId}
                    className={`scene-menu-item${item.id === sceneId ? ' is-current' : ''}`}
                    title={item.id}
                    onClick={() => {
                      setMenuOpen(false)
                      if (item.id !== sceneId) commandBus.dispatch({ type: 'load_scene', sceneId: item.id })
                    }}
                  >
                    {item.name}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      <button className="btn" onClick={openCreate} disabled={locked} title="新建空场景">
        <span className="glyph">+</span>新建
      </button>
      <button className="btn" onClick={openCopy} disabled={locked || !sceneId} title="复制当前场景">
        <span className="glyph">⧉</span>复制
      </button>
      <button className="btn" onClick={openDelete} disabled={locked || !sceneId} title="删除当前场景">
        <span className="glyph">−</span>删除
      </button>

      {assetCount !== null && (
        <span className="readout" title="当前场景资产数">
          <b>{assetCount}</b>
          <i>资产</i>
        </span>
      )}
      {(selectedLightId || selected) && (
        <span className="chip" title={`已选中：${selectedLightId ?? selected}`}>
          <span className="pip" />
          {selectedLightName ?? selectedLightId ?? selected}
        </span>
      )}
      {sceneError && <span className="error">{sceneError}</span>}
      {msg && <span className="error">{msg}</span>}

      <span className="spacer" />
      <span
        className={status === 'error' || status === 'conflict' ? 'error' : 'muted'}
        title={message || labels[status]}
        role="status"
      >
        {labels[status]}
        {externalRevision !== null ? '（文件已外部更新）' : ''}
      </span>
      {needsAttention && (
        <>
          <button className="btn" onClick={() => void flushWorkspace().catch(() => {})} title={message}>
            重试保存
          </button>
          <button className="btn" onClick={recovery} title="把当前工作区导出为 JSON 文件">
            导出本地副本
          </button>
          <button
            className="btn"
            title="放弃本标签页未提交的修改，载入 scenes/ 下的最新场景文件"
            onClick={reloadFromFile}
          >
            重新加载
          </button>
        </>
      )}
      <ThemeSwitch />
      <button className="btn" onClick={shot} title="按当前相机导出视口截图（不含 UI）">
        截图
      </button>

      {dialog && (
        <div className="modal-mask" onClick={() => setDialog(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="modal-title">{dialog.kind === 'create' ? '新建场景' : dialog.kind === 'copy' ? '复制场景' : '删除场景'}</div>
            {dialog.kind === 'create' || dialog.kind === 'copy' ? (
              <>
                <div className="modal-text">
                  {dialog.kind === 'create'
                    ? '将创建一个空场景（无资产），场景 id 自动生成，名称用于下拉栏显示。'
                    : `将复制场景「${sceneName ?? sceneId}」的资产与渲染配置；新场景 id 自动生成，不含编辑历史。`}
                </div>
                <input
                  className="llm-input"
                  style={{ width: '100%', boxSizing: 'border-box' }}
                  autoFocus
                  value={name}
                  placeholder="场景名称"
                  onChange={e => setName(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') void (dialog.kind === 'create' ? doCreate() : doCopy())
                  }}
                />
                <div className="modal-actions" style={{ marginTop: 14 }}>
                  <button onClick={() => setDialog(null)}>取消</button>
                  <button className="primary" onClick={() => void (dialog.kind === 'create' ? doCreate() : doCopy())}>
                    {dialog.kind === 'create' ? '创建' : '复制'}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="modal-text">
                  将删除场景「{sceneName ?? sceneId}」（{sceneId}）及其全部文件。
                  未保存的编辑会一并丢失，且不可恢复。
                </div>
                <div className="modal-actions">
                  <button onClick={() => setDialog(null)}>取消</button>
                  <button className="primary" onClick={() => void doDelete()}>
                    删除
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </header>
  )
}
