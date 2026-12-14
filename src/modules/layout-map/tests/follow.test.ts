import { describe, expect, it } from 'vitest'
import type { PilotCameraState } from '../contracts'
import { projectPilot, shouldTakeOver, type ProjectableCamera } from '../follow'

/**
 * 钉死历史 bug：没有「镜头跟随模型」开关时，rig 一帧都不能写相机，
 * 否则用户拖完的位置当帧被覆盖（表现为镜头锁死）。
 */

const pilot: PilotCameraState = {
  projection: 'perspective',
  position: [30, 20, 10],
  target: [0, 0, 0],
  up: [0, 1, 0],
  near: 0.1,
  far: 5000,
  fovDeg: 35,
  workDistance: 37,
  aspect: 1.33,
}

/** 假相机：记录每次写入，用来断言「到底动没动」。 */
function fakeCamera(initial = { position: [1, 2, 3], fov: 50, far: 300 }) {
  const writes: string[] = []
  const position = {
    _v: [...initial.position],
    fromArray(v: readonly number[]) {
      writes.push('position')
      position._v = [...v]
      return position
    },
    toArray() { return position._v },
    set(x: number, y: number, z: number) {
      writes.push('position')
      position._v = [x, y, z]
      return position
    },
  }
  const camera: ProjectableCamera & { writes: string[] } = {
    position,
    up: { fromArray: () => { writes.push('up'); return camera.up } },
    fov: initial.fov,
    far: initial.far,
    lookAt: () => { writes.push('lookAt') },
    updateProjectionMatrix: () => { writes.push('updateProjectionMatrix') },
    writes,
  }
  return camera
}

describe('跟随投影闸门', () => {
  it('开关关闭：不接管', () => {
    expect(shouldTakeOver({ followAgent: false, session: { pilotCamera: pilot } })).toBe(false)
  })

  it('开关打开但没有可跟会话：不接管', () => {
    expect(shouldTakeOver({ followAgent: true, session: undefined })).toBe(false)
  })

  it('开关打开且有会话：接管', () => {
    expect(shouldTakeOver({ followAgent: true, session: { pilotCamera: pilot } })).toBe(true)
  })

  it('开关关闭时相机一次都不被写（核心回归）', () => {
    const camera = fakeCamera()
    const applied = projectPilot(camera, { followAgent: false, session: { pilotCamera: pilot } })
    expect(applied).toBe(false)
    expect(camera.writes).toEqual([])
    expect(camera.position.toArray()).toEqual([1, 2, 3])
    expect(camera.fov).toBe(50)
  })

  it('开关打开但会话消失时也不写相机', () => {
    const camera = fakeCamera()
    const applied = projectPilot(camera, { followAgent: true, session: undefined })
    expect(applied).toBe(false)
    expect(camera.writes).toEqual([])
  })

  it('真实投影：位置/朝向/fov/远裁剪面全部对齐模型镜头', () => {
    const camera = fakeCamera()
    const applied = projectPilot(camera, { followAgent: true, session: { pilotCamera: pilot } })
    expect(applied).toBe(true)
    expect(camera.position.toArray()).toEqual(pilot.position)
    expect(camera.fov).toBe(pilot.fovDeg)
    // 远裁剪面只放宽不收窄：避免把用户本地设置改小
    expect(camera.far).toBe(5000)
    expect(camera.writes).toContain('lookAt')
  })

  it('远裁剪面已足够时不去改小它', () => {
    const camera = fakeCamera({ position: [1, 2, 3], fov: 35, far: 9000 })
    projectPilot(camera, { followAgent: true, session: { pilotCamera: pilot } })
    expect(camera.far).toBe(9000)
  })
})
