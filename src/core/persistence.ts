import { create } from 'zustand'
import { bus } from './events'
import { validateSurface } from '../modules/terrain/surface'
import type { Workspace, WorkspaceError, WorkspaceResponse, WorkspaceState } from './workspaceTypes'

type SaveStatus = 'loading' | 'saved' | 'saving' | 'offline' | 'conflict' | 'error'
interface PersistenceState {
  status: SaveStatus
  message: string
  /** 外部文件更新后载入的修订；用于顶栏提示“文件已外部更新” */
  externalRevision: number | null
}
export const usePersistence = create<PersistenceState>(() => ({ status: 'loading', message: '', externalRevision: null }))
const status = (value: SaveStatus, message = '') => usePersistence.setState({ status: value, message })
const notice = (message: string, revision: number) => usePersistence.setState({ status: 'saved', message, externalRevision: revision })

interface Pending {
  requestId: string
  clientId: string
  sceneId: string
  baseRevision: number
  workspace: Workspace
  label: string
}

let database: Promise<IDBDatabase> | undefined
function db(): Promise<IDBDatabase> {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('3d-layout-workspaces', 2)
    request.onupgradeneeded = () => {
      const database = request.result
      const store = database.objectStoreNames.contains('pending')
        ? request.transaction!.objectStore('pending')
        : database.createObjectStore('pending', { keyPath: 'requestId' })
      store.createIndex('client-scene', ['clientId', 'sceneId'])
    }
    request.onblocked = () => status('error', '本地保存队列升级受阻，请关闭其他旧版本页面后刷新')
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close()
      resolve(request.result)
    }
    request.onerror = () => reject(request.error)
  })
}

async function pending<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await db()
  return new Promise((resolve, reject) => {
    const tx = database.transaction('pending', mode)
    const request = operation(tx.objectStore('pending'))
    tx.oncomplete = () => resolve(request.result)
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('本地队列写入失败'))
  })
}

function clientId(): string {
  let id = sessionStorage.getItem('layout-client-id')
  if (!id) { id = crypto.randomUUID(); sessionStorage.setItem('layout-client-id', id) }
  return id
}

let activeScene = ''
let revision = 0
/** 当前画面所基于的场景文件哈希；用于区分“外部修改”与“自己的写入” */
let activeHash = ''
/** 进行中的编辑事务数量（拖拽/Agent 批处理）；期间绝不替换画面 */
let editInteraction = 0
const staged: Pending[] = []
// Keep durable jobs in memory; reading full workspaces out of IndexedDB on every
// send repeatedly clones all history on the UI thread.
const ready: Pending[] = []
let localWrites: Promise<void> = Promise.resolve()
let sending: Promise<void> | null = null

function persistStaged(): Promise<void> {
  localWrites = localWrites.catch(() => {}).then(async () => {
    while (staged.length) {
      const item = staged[0]
      await pending('readwrite', store => store.put(item))
      ready.push(item)
      staged.shift()
    }
  })
  return localWrites
}

async function jobs(scene = activeScene): Promise<Pending[]> {
  const all = await pending<Pending[]>('readonly', store => store.index('client-scene').getAll([clientId(), scene]))
  return all.sort((a, b) => a.baseRevision - b.baseRevision)
}

export function savedSceneHash(scene: string): string | null {
  return scene === activeScene && !hasLocalChanges() ? activeHash || null : null
}

export function hasLocalChanges(): boolean {
  return staged.length > 0 || ready.length > 0 || sending !== null || editInteraction > 0
}

/** edit.begin/commit/rollback 报告交互事务范围：外部文件不得在拖拽中途替换画面。 */
export function setEditInteraction(active: boolean): void {
  editInteraction = Math.max(0, editInteraction + (active ? 1 : -1))
}

async function readWorkspace(id: string): Promise<WorkspaceResponse> {
  const response = await fetch(`/api/workspaces/${encodeURIComponent(id)}`, { cache: 'no-store' }).catch(error => {
    status('offline', '工作区读取失败，请确认后端已启动后重新加载')
    throw error
  })
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: `HTTP ${response.status}` })) as WorkspaceError
    const message = body.error || `工作区读取失败（HTTP ${response.status}）`
    status('error', message)
    throw new Error(message)
  }
  return await response.json() as WorkspaceResponse
}

function validateDocumentSurfaces(workspace: Workspace): void {
  // 场景由文件加载后，原先挂在 loader.loadSceneDocument 里的地表校验移到这里。
  for (const asset of workspace.document.assets) {
    if (asset.terrain?.surface !== undefined) validateSurface(asset.terrain.surface)
  }
}

export async function openWorkspace(id: string): Promise<Workspace> {
  if (activeScene) await flushWorkspace()
  stopWorkspaceSync()
  status('loading')
  let remote: WorkspaceResponse
  try { remote = await readWorkspace(id) } catch (error) {
    // 读取失败时恢复旧场景的轮询，避免切场景失败连带停掉同步。
    if (activeScene) startWorkspaceSync()
    throw error
  }
  const queued = await jobs(id)
  activeScene = id
  activeHash = remote.fileHash
  ready.splice(0, ready.length, ...queued)
  revision = queued.length ? queued[queued.length - 1].baseRevision + 1 : remote.revision
  status(queued.length ? 'saving' : 'saved', remote.projectionError ?? '')
  if (remote.external) notice(`已读取外部更新（修订 ${remote.revision}）`, remote.revision)
  // A retry uses the same requestId, including when the previous response was lost.
  if (queued.length) void flushWorkspace().catch(() => {})
  const workspace = queued.length ? queued[queued.length - 1].workspace : remote.workspace
  validateDocumentSurfaces(workspace)
  startWorkspaceSync()
  return workspace
}

/** Called only at completed edit boundaries, never during a drag/agent transaction. */
export function queueWorkspace(workspace: Workspace, label: string): void {
  if (!activeScene) return
  const item: Pending = {
    requestId: crypto.randomUUID(), clientId: clientId(), sceneId: activeScene,
    // Scene objects and committed units are immutable. Only the stack arrays
    // mutate (push/pop), so snapshot those now; IndexedDB makes the durable copy.
    baseRevision: revision++, workspace: { ...workspace, journal: [...workspace.journal], redoStack: [...workspace.redoStack] }, label,
  }
  usePersistence.setState({ externalRevision: null })
  status('saving')
  staged.push(item)
  void persistStaged().then(() => flushWorkspace()).catch(error => {
    if (usePersistence.getState().status === 'saving') status('error', String(error))
  })
}

export async function flushWorkspace(expectedScene?: string): Promise<void> {
  if (expectedScene && activeScene !== expectedScene) throw new Error('场景尚未连接持久化后端')
  if (!activeScene) return
  await persistStaged()
  if (sending) { await sending; if (staged.length || ready.length) return flushWorkspace(); return }
  sending = (async () => {
    for (;;) {
      await persistStaged()
      const item = ready[0]
      if (!item) {
        const current = usePersistence.getState()
        // Do not erase a conflict/error reported by the file watcher.
        if (current.status !== 'conflict' && current.status !== 'error') {
          status('saved', current.externalRevision !== null ? current.message : '')
        }
        return
      }
      let response: Response
      try {
        response = await fetch(`/api/workspaces/${encodeURIComponent(item.sceneId)}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
          body: JSON.stringify(item),
        })
      } catch { status('offline', '连接失败，待提交记录保留在本机；恢复连接后重试'); throw new Error('后端连接失败') }
      if (!response.ok) {
        const body = await response.json().catch(() => ({ error: `HTTP ${response.status}` })) as WorkspaceError
        // 文件被外部修改：保留本地队列，提示冲突；轮询会在用户显式放弃/导出后再载入新文件。
        status('conflict', body.error)
        if (body.code === 'SCENE_EXTERNAL_CHANGE' && body.fileHash) externalPending = { revision: body.revision ?? revision, fileHash: body.fileHash }
        throw new Error(body.error)
      }
      const result = await response.json() as { revision: number; fileHash: string; projectionError: string | null }
      activeHash = result.fileHash
      await pending('readwrite', store => store.delete(item.requestId))
      ready.shift()
      status('saving', result.projectionError ?? '')
    }
  })()
  try { await sending } finally { sending = null }
}

export async function discardPending(): Promise<void> {
  await localWrites.catch(() => {})
  if (sending) await sending.catch(() => {})
  staged.length = 0
  for (const item of await jobs()) await pending('readwrite', store => store.delete(item.requestId))
  ready.length = 0
}

// ---------- 外部文件同步 ----------
//
// 场景文件是内容的权威来源。浏览器不需要持续传输/解析大场景：
// 定时请求 /state（仅 stat + 哈希）比较哈希，只有变化时才拉取完整工作区替换画面。

interface ExternalPending { revision: number; fileHash: string }
let externalPending: ExternalPending | null = null
let syncTimer: ReturnType<typeof setTimeout> | null = null
let syncToken = 0
let syncFailures = 0
/** 最近一次已提示的问题，避免轮询重复刷同一错误 */
let lastProblem = ''

const POLL_MS = 2500
const POLL_SLOW_MS = 10000
const syncUrl = (scene: string) => `/api/workspaces/${encodeURIComponent(scene)}/state`

function stopWorkspaceSync(): void {
  syncToken++
  if (syncTimer) { clearTimeout(syncTimer); syncTimer = null }
  externalPending = null
  lastProblem = ''
  syncFailures = 0
}

function scheduleSync(delay = POLL_MS): void {
  if (syncTimer) clearTimeout(syncTimer)
  syncTimer = setTimeout(() => { void pollSceneFile() }, delay)
}

async function pollSceneFile(): Promise<void> {
  syncTimer = null
  const scene = activeScene
  if (!scene) return
  const token = syncToken
  const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
  try {
    const response = await fetch(syncUrl(scene), { cache: 'no-store' })
    if (token !== syncToken) return
    if (!response.ok) { syncFailures++; return }
    syncFailures = 0
    const state = await response.json() as WorkspaceState
    if (token !== syncToken) return
    if (state.status === 'invalid') {
      const message = `场景文件当前无法读取：${state.error ?? '格式无效'}。已保留当前画面；修复文件后会自动重新加载。`
      if (lastProblem !== 'invalid') { lastProblem = 'invalid'; status('error', message) }
    } else if (state.status === 'missing') {
      const message = `场景文件不存在（scenes/${scene}/）。已保留当前画面；恢复文件后会自动重新加载。`
      if (lastProblem !== 'missing') { lastProblem = 'missing'; status('error', message) }
    } else {
      const recovered = lastProblem === 'invalid' || lastProblem === 'missing'
      lastProblem = ''
      const changed = Boolean(state.fileHash && state.fileHash !== activeHash)
      if (changed) await applyExternal(scene, token, state)
      // 文件恢复为与画面相同的旧内容时没有外部改动可载入；也要撤掉错误提示。
      if (recovered && !changed) status('saved', '')
    }
  } catch { if (token === syncToken) syncFailures++ }
  finally {
    if (token === syncToken) scheduleSync(syncFailures ? Math.min(POLL_SLOW_MS, 2500 * syncFailures) : hidden ? POLL_SLOW_MS : POLL_MS)
  }
}

async function applyExternal(scene: string, token: number, state: WorkspaceState): Promise<void> {
  if (scene !== activeScene || token !== syncToken) return
  if (hasLocalChanges() || externalPending) {
    const message = '场景文件已被外部更新，但本标签页有未提交修改；为避免丢失未自动载入。请先导出本地副本，再重新加载。'
    if (lastProblem !== (state.fileHash ?? 'external')) {
      lastProblem = state.fileHash ?? 'external'
      status('conflict', message)
    }
    return
  }
  const remote = await readWorkspace(scene).catch(() => null)
  if (!remote || token !== syncToken || scene !== activeScene) return
  // Re-check: a local edit may have landed while the full document was in flight.
  if (hasLocalChanges()) {
    externalPending = { revision: remote.revision, fileHash: remote.fileHash }
    status('conflict', '场景文件已被外部更新，但本标签页有未提交修改；为避免丢失未自动载入。请先导出本地副本，再重新加载。')
    return
  }
  try { validateDocumentSurfaces(remote.workspace) } catch (error) {
    status('error', `外部场景文件内容无效：${error instanceof Error ? error.message : error}。已保留当前画面。`)
    return
  }
  activeHash = remote.fileHash
  revision = remote.revision
  externalPending = null
  lastProblem = ''
  bus.emit('scene:file-applied', {
    sceneId: scene, revision: remote.revision, fileHash: remote.fileHash, workspace: remote.workspace,
  })
  notice(`场景文件已被外部更新，已载入修订 ${remote.revision}；撤销历史已重置。`, remote.revision)
}

/** 手动“载入文件版本”：仅在确知要放弃本地未提交修改时调用。 */
export async function reloadWorkspaceFromFile(): Promise<void> {
  if (!activeScene) return
  if (editInteraction > 0) throw new Error('正在编辑事务中，完成本次操作后再重新加载')
  await discardPending()
  const scene = activeScene
  const remote = await readWorkspace(scene)
  activeHash = remote.fileHash
  revision = remote.revision
  externalPending = null
  lastProblem = ''
  bus.emit('scene:file-applied', { sceneId: scene, revision: remote.revision, fileHash: remote.fileHash, workspace: remote.workspace })
  notice(`已载入场景文件修订 ${remote.revision}。`, remote.revision)
}

function startWorkspaceSync(): void {
  ++syncToken
  scheduleSync(1500)
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { if (activeScene) void flushWorkspace().catch(() => {}) })
  window.addEventListener('pagehide', stopWorkspaceSync)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden' && activeScene) scheduleSync(300)
  })
  window.addEventListener('beforeunload', event => {
    if (hasLocalChanges()) { event.preventDefault(); event.returnValue = '' }
  })
}
