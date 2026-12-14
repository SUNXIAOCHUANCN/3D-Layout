import type { SceneDocument } from './types'
import type { HistoryEntry, EditSource } from './edit'

export interface HistoryUnit {
  txId: number
  label: string
  source: EditSource
  entries: HistoryEntry[]
}

export interface Workspace {
  document: SceneDocument
  journal: HistoryUnit[]
  redoStack: HistoryUnit[]
  txCounter: number
}

export interface WorkspaceResponse {
  revision: number
  fileHash: string
  /** true 表示这次读取发现文件被外部修改，返回的是刚载入的文件内容 */
  external: boolean
  workspace: Workspace
  projectionError: string | null
}

/** GET /api/workspaces/:id/state：轻量变化探测，不返回文档本体 */
export interface WorkspaceState {
  revision: number
  fileHash: string | null
  status: 'ok' | 'missing' | 'invalid'
  external?: boolean
  error?: string
}

/** POST 失败的 JSON 结构；external 变更与版本冲突都带当前 revision/fileHash 供恢复 */
export interface WorkspaceError {
  error: string
  code?: string
  revision?: number
  fileHash?: string
}
