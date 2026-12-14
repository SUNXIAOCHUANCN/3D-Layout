import type { PilotCameraState } from './contracts'

/**
 * 跟随投影的纯逻辑：把模型观察镜头写进主相机的等价操作。
 *
 * 抽出来是为了能直接测——「没有跟随开关时一帧都不能碰相机」这个闸门
 * 是历史 bug 的根因，必须在测试里钉死，而不是靠人眼看代码。
 */

/** 相机需要的最小接口（three.PerspectiveCamera 与测试假对象都能满足）。 */
export interface ProjectableCamera {
  position: { fromArray(v: readonly number[]): unknown; toArray(): number[]; set(x: number, y: number, z: number): unknown }
  up: { fromArray(v: readonly number[]): unknown }
  fov: number
  far: number
  lookAt(x: number, y: number, z: number): unknown
  updateProjectionMatrix(): void
}

export interface FollowInput {
  /** 用户是否打开了「镜头跟随模型」 */
  followAgent: boolean
  /** 当前解析出的可跟随会话；null 表示无可跟 */
  session: { pilotCamera: PilotCameraState } | undefined
}

/** 是否应当接管主相机。三项都为真是唯一入口。 */
export function shouldTakeOver({ followAgent, session }: FollowInput): boolean {
  return Boolean(followAgent && session)
}

/**
 * 执行投影。返回是否真的写了相机——调用方（和测试）据此断定闸门是否生效。
 */
export function projectPilot(camera: ProjectableCamera, { followAgent, session }: FollowInput): boolean {
  if (!shouldTakeOver({ followAgent, session })) return false
  const pilot = session!.pilotCamera
  camera.position.fromArray(pilot.position)
  camera.up.fromArray(pilot.up)
  camera.lookAt(pilot.target[0], pilot.target[1], pilot.target[2])
  if (Math.abs(camera.fov - pilot.fovDeg) > 1e-6) {
    camera.fov = pilot.fovDeg
    camera.updateProjectionMatrix()
  }
  // 远裁剪面必须跟着模型相机走：公里级场景写死 300 会整屏黑
  if (camera.far < pilot.far) {
    camera.far = pilot.far
    camera.updateProjectionMatrix()
  }
  return true
}
