import { beforeEach, describe, expect, it } from 'vitest'
import type { MapPublicState, MapSessionState } from '../contracts'
import { useLayoutMap, followedSession, selectPrimary, selectAgentSession, CONSOLE_SESSION } from '../store'

/**
 * 相机三态的唯一真源是 store.followAgent：
 *   插件关 / 开关关 → follow=null → rig 一帧都不碰相机（自由拖动）
 *   开关开         → follow=会话 → rig 每帧投影模型镜头
 * 这里测的就是「什么时候 follow 会被填上/清掉」，因为 LayoutMapRig 完全跟着它走。
 */

function session(id: string, overrides: Partial<MapSessionState> = {}): MapSessionState {
  return {
    sessionId: id,
    label: id,
    view: 'map',
    sceneId: 'scene-a',
    mapCamera: {
      projection: 'orthographic',
      position: [0, 50, 0], target: [0, 0, 0], up: [0, 0, -1],
      near: 0.1, far: 200, viewHeight: 100, center: [0, 0], aspect: 1,
    },
    pilotCamera: {
      projection: 'perspective',
      position: [10, 10, 10], target: [0, 0, 0], up: [0, 1, 0],
      near: 0.1, far: 300, fovDeg: 50, workDistance: 17, aspect: 1.33,
    },
    mapRevision: 1,
    cameraRevision: 0,
    frameId: null,
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  }
}

function state(sessions: MapSessionState[], online = true, sceneId = 'scene-a'): MapPublicState {
  return {
    protocolVersion: 1,
    renderer: { online, ...(online ? { scene: { sceneId, sceneEpoch: 'e1', sceneRevision: 1, bounds: { min: [-1, 0, -1], max: [1, 1, 1] } } } : {}) },
    sessions,
  }
}

const agent = () => session('agent-1')

describe('layout-map 跟随开关', () => {
  beforeEach(() => {
    useLayoutMap.setState({ followAgent: false, follow: null, snapshot: state([]) })
  })

  it('默认自由：没有会话时开不了跟随', () => {
    useLayoutMap.getState().setSnapshot(state([]))
    useLayoutMap.getState().setFollowAgent(true)
    expect(useLayoutMap.getState().followAgent).toBe(false)
    expect(useLayoutMap.getState().follow).toBeNull()
  })

  it('默认自由：即使有 Agent 会话，也不会自动接管相机', () => {
    useLayoutMap.getState().setSnapshot(state([agent()]))
    // 关键回归：旧实现 selectPrimary 会在这里凭空选一台，导致相机被锁
    expect(useLayoutMap.getState().follow).toBeNull()
    expect(useLayoutMap.getState().followAgent).toBe(false)
    expect(followedSession()).toBeUndefined()
  })

  it('打开开关后跟住 Agent 会话', () => {
    useLayoutMap.getState().setSnapshot(state([agent()]))
    useLayoutMap.getState().setFollowAgent(true)
    expect(useLayoutMap.getState().followAgent).toBe(true)
    expect(useLayoutMap.getState().follow).toBe('agent-1')
    expect(followedSession()?.sessionId).toBe('agent-1')
  })

  it('开关不会误跟面板自己的 console-local 会话', () => {
    useLayoutMap.getState().setSnapshot(state([session(CONSOLE_SESSION)]))
    expect(selectAgentSession({ snapshot: useLayoutMap.getState().snapshot })).toBeUndefined()
    useLayoutMap.getState().setFollowAgent(true)
    expect(useLayoutMap.getState().followAgent).toBe(false)
    expect(useLayoutMap.getState().follow).toBeNull()
  })

  it('关闭开关立刻回到自由视角', () => {
    useLayoutMap.getState().setSnapshot(state([agent()]))
    useLayoutMap.getState().setFollowAgent(true)
    useLayoutMap.getState().setFollowAgent(false)
    expect(useLayoutMap.getState().followAgent).toBe(false)
    expect(useLayoutMap.getState().follow).toBeNull()
    expect(followedSession()).toBeUndefined()
  })

  it('Agent 重开会话（新 id）时跟随自动切到新会话', () => {
    useLayoutMap.getState().setSnapshot(state([agent()]))
    useLayoutMap.getState().setFollowAgent(true)
    useLayoutMap.getState().setSnapshot(state([session('agent-2')]))
    expect(useLayoutMap.getState().followAgent).toBe(true)
    expect(useLayoutMap.getState().follow).toBe('agent-2')
  })

  it('会话消失后跟随开关自动落地为关，不留假状态', () => {
    useLayoutMap.getState().setSnapshot(state([agent()]))
    useLayoutMap.getState().setFollowAgent(true)
    useLayoutMap.getState().setSnapshot(state([]))
    expect(useLayoutMap.getState().follow).toBeNull()
    expect(useLayoutMap.getState().followAgent).toBe(false)
  })

  it('渲染页面离线后不再跟随', () => {
    useLayoutMap.getState().setSnapshot(state([agent()]))
    useLayoutMap.getState().setFollowAgent(true)
    useLayoutMap.getState().setSnapshot(state([agent()], false))
    expect(useLayoutMap.getState().follow).toBeNull()
    expect(useLayoutMap.getState().followAgent).toBe(false)
  })

  it('换场景后旧会话不再可跟，开关自动落地为关', () => {
    useLayoutMap.getState().setSnapshot(state([agent()]))
    useLayoutMap.getState().setFollowAgent(true)
    // 新场景的渲染页面在线，但会话表里还是旧场景的会话 → 无可跟
    useLayoutMap.getState().setSnapshot(state([agent()], true, 'scene-b'))
    expect(useLayoutMap.getState().follow).toBeNull()
    expect(useLayoutMap.getState().followAgent).toBe(false)
  })

  it('换场景且新场景已有 Agent 会话时，跟随自动切过去', () => {
    useLayoutMap.getState().setSnapshot(state([agent()]))
    useLayoutMap.getState().setFollowAgent(true)
    useLayoutMap.getState().setSnapshot(state([session('agent-b', { sceneId: 'scene-b' })], true, 'scene-b'))
    expect(useLayoutMap.getState().followAgent).toBe(true)
    expect(useLayoutMap.getState().follow).toBe('agent-b')
  })

  it('面板显示仍然优先 Agent 会话（与相机归属解耦）', () => {
    useLayoutMap.getState().setSnapshot(state([session(CONSOLE_SESSION), agent()]))
    const shown = selectPrimary({ snapshot: useLayoutMap.getState().snapshot, follow: null })
    expect(shown?.sessionId).toBe('agent-1')
    // 但相机没有被接管
    expect(useLayoutMap.getState().followAgent).toBe(false)
  })
})
