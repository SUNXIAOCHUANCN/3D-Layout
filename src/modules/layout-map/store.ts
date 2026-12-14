import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { MapFrame, MapPublicState, MapSessionState } from './contracts'

interface State {
  snapshot: MapPublicState
  /** 当前显示的画面（地图或观察镜头），由 SSE 事件或主动取图更新 */
  frame: MapFrame | null
  /**
   * 用户是否打开了「镜头跟随模型」。
   *
   * 这是**唯一**决定主视口相机归谁管的信号：false 时地图 rig 一帧都不碰相机，
   * 用户自由拖动；true 时 rig 每帧把模型观察镜头投影到主相机。
   */
  followAgent: boolean
  /** 实际跟随的会话。由 followAgent + 快照解析得出，不单独手填。 */
  follow: string | null
  /** 从渲染层算出来的场景包围盒（rig 写入，bridge 读） */
  bounds: { min: [number, number, number]; max: [number, number, number] } | null
  error: string | null
  setSnapshot: (snapshot: MapPublicState) => void
  setFrame: (frame: MapFrame | null) => void
  setFollowAgent: (on: boolean) => void
  setBounds: (bounds: State['bounds']) => void
  setError: (error: string | null) => void
}

const empty: MapPublicState = { protocolVersion: 1, renderer: { online: false }, sessions: [] }

export function selectFollowed({ snapshot, follow }: Pick<State, 'snapshot' | 'follow'>): MapSessionState | undefined {
  if (!snapshot.renderer.online || !follow) return undefined
  return snapshot.sessions.find(s => s.sessionId === follow && s.sceneId === snapshot.renderer.scene?.sceneId)
}

/** 面板自己开的会话用这个固定 id；其它 id 都视为 Agent 会话。 */
export const CONSOLE_SESSION = 'console-local'

/** 当前场景里可跟随的 Agent 会话（面板会话不算；渲染页面离线时没有可跟的东西）。 */
export function selectAgentSession({ snapshot }: Pick<State, 'snapshot'>): MapSessionState | undefined {
  if (!snapshot.renderer.online) return undefined
  const sceneId = snapshot.renderer.scene?.sceneId
  return snapshot.sessions.find(s => s.sessionId !== CONSOLE_SESSION && (!sceneId || s.sceneId === sceneId))
}

/**
 * 面板要显示/操作的那台会话。
 *
 * 优先级：跟随的 Agent 会话 > 任意 Agent 会话 > 跟随的面板会话 > 面板会话 > 第一个。
 *
 * 注意这只是**面板显示**的选择，不代表相机归谁管；相机只认 followAgent。
 */
export function selectPrimary({ snapshot, follow }: Pick<State, 'snapshot' | 'follow'>): MapSessionState | undefined {
  if (!snapshot.renderer.online) return undefined
  const sceneId = snapshot.renderer.scene?.sceneId
  const sameScene = snapshot.sessions.filter(s => !sceneId || s.sceneId === sceneId)
  const followed = selectFollowed({ snapshot, follow })
  // 跟随的如果是 Agent 会话，直接用它
  if (followed && followed.sessionId !== CONSOLE_SESSION) return followed
  const agentSession = selectAgentSession({ snapshot })
  if (agentSession) return agentSession
  return followed ?? sameScene.find(s => s.sessionId === CONSOLE_SESSION) ?? snapshot.sessions[0]
}

/** 是否存在可跟随的 Agent 会话（面板用它决定「跟随」开关是否可用）。 */
export function agentSessionOf({ snapshot }: Pick<State, 'snapshot'>): MapSessionState | undefined {
  return selectAgentSession({ snapshot })
}

/**
 * followAgent 打开时应该跟谁。
 *
 * 会话是有生命周期的：模型重新 `layout_map_open`、场景切换后 ids 都可能不一样，
 * 所以每次快照都重解析一次，而不是记住一个可能失效的 id。
 */
function resolveFollow(snapshot: MapPublicState, followAgent: boolean, current: string | null): string | null {
  if (!followAgent) return null
  const live = selectFollowed({ snapshot, follow: current })
  if (live) return live.sessionId
  return selectAgentSession({ snapshot })?.sessionId ?? null
}

export const useLayoutMap = create<State>()(persist((set) => ({
  snapshot: empty,
  frame: null,
  followAgent: false,
  follow: null,
  bounds: null,
  error: null,
  setSnapshot: snapshot => set(state => {
    const follow = resolveFollow(snapshot, state.followAgent, state.follow)
    return { snapshot, follow, followAgent: follow ? state.followAgent : false }
  }),
  setFrame: frame => set({ frame }),
  setFollowAgent: on => set(state => {
    const follow = resolveFollow(state.snapshot, on, state.follow)
    // 想跟随但当前没有可跟的会话：开关不落地，避免出现「开着却什么都不跟」的假状态
    return { followAgent: on && follow !== null, follow }
  }),
  setBounds: bounds => set({ bounds }),
  setError: error => set({ error }),
}), {
  name: 'layout-map-display',
  version: 2,
  /**
   * 相机归属**不持久化**。
   *
   * 历史 bug 的教训：v1 把跟随时选中的 sessionId 存进了 localStorage，于是刷新页面
   * 相机会立刻再次被模型镜头接管，用户以为「关不掉」。相机归谁管是**当次会话的
   * 显式意图**，不该跨刷新继承；每次打开页面都从自由视角开始。
   */
  partialize: () => ({}),
  // 旧版本留下的 follow/followAgent 字段一律丢弃
  migrate: () => ({}),
}))

/** 当前真正在跟随的会话；只有用户打开了跟随开关才可能返回。 */
export function followedSession() {
  const state = useLayoutMap.getState()
  return state.followAgent ? selectFollowed(state) : undefined
}
