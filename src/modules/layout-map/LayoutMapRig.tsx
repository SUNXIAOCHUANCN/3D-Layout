import { useFrame, useThree } from '@react-three/fiber'
import { useEffect } from 'react'
import { Box3, PerspectiveCamera, Vector3, type Object3D, type Scene } from 'three'
import { useSceneStore } from '../../core/store'
import { followedSession, useLayoutMap } from './store'
import { projectPilot } from './follow'

/**
 * Canvas 内的地图模块装配件。两个职责：
 *
 * 1. 算场景 AABB 交给 bridge 上报。必须在 Canvas 内做——只有这里有真实的
 *    matrixWorld；用 engine.observationBounds 会拿到包围球，把短轴撑大。
 * 2. 用户显式打开「镜头跟随模型」时，把该会话的观察镜头姿态投影到主相机的眼上。
 *    只读投影，绝不把用户的操作写回模型相机（与 ObserverCameraRig 同口径）。
 *
 * 这个 rig 必须常驻挂载：跟插件面板一起卸载是不行的，AABB 会冻结、换场景后地图取景失准。
 * 相机是否被接管只由 store.follow 决定，插件开关只负责把 follow 清空。
 */
export function LayoutMapRig() {
  const scene = useThree(s => s.scene)
  const sceneKey = useThree(s => s.scene.id)
  // 文档变化（增删资产、改 transform）会让 AABB 失效，作为重算触发条件
  const document = useSceneStore(s => s.document)

  // 换场景（Canvas 按 sceneId 重建）后没有任何跟随目标，回到自由视角
  useEffect(() => { useLayoutMap.getState().setFollowAgent(false) }, [sceneKey])

  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      if (!alive) return
      const box = assetBounds(scene)
      if (box) {
        useLayoutMap.getState().setBounds(box)
        return
      }
      // 首次渲染时资产可能还在 Suspense 里没进场景；轮询到拿到为止
      timer = setTimeout(tick, 120)
    }
    tick()
    return () => { alive = false; clearTimeout(timer) }
  }, [scene, sceneKey, document])

  return <PilotFollowRig />
}

/** 只统计带 assetId 的对象，跳过编辑器视觉件——与 engine 的拾取口径一致。 */
function assetBounds(scene: Scene): { min: [number, number, number]; max: [number, number, number] } | null {
  const box = new Box3()
  const seen = new Set<string>()
  scene.updateMatrixWorld(true)
  scene.traverse((object: Object3D) => {
    const assetId = object.userData?.assetId
    if (typeof assetId !== 'string' || seen.has(assetId)) return
    if (hasEditorHelper(object)) return
    seen.add(assetId)
    box.union(new Box3().setFromObject(object))
  })
  if (box.isEmpty()) return null
  return { min: box.min.toArray(), max: box.max.toArray() }
}

function hasEditorHelper(object: Object3D | null): boolean {
  let cursor: Object3D | null = object
  while (cursor) {
    if (cursor.userData?.editorHelper === true) return true
    cursor = cursor.parent
  }
  return false
}

/** OrbitControls 的最小接口：只用到开关、target 与 update。 */
type OrbitLike = { enabled: boolean; target: Vector3; update: () => void }

/**
 * 跟随观察镜头：把主相机的 position/up/fov 直接对齐到模型的那台透视相机。
 *
 * **必须由 follow 显式闸门**：没有 follow 时一帧都不能写相机，否则 OrbitControls
 * 拖完的位置会在本帧被覆盖，用户看到的是「镜头锁死」（历史 bug）。
 * 跟随时关掉 OrbitControls，退出时原样还原，用户不会丢视角，也不会因为
 * 内部球坐标与视图不一致而在下一次拖动时跳一下。
 */
function PilotFollowRig() {
  const camera = useThree(s => s.camera)
  const controls = useThree(s => s.controls) as unknown as OrbitLike | null
  const follow = useLayoutMap(s => s.follow)

  useEffect(() => {
    if (!follow || !(camera instanceof PerspectiveCamera)) return
    const original = {
      position: camera.position.clone(),
      up: camera.up.clone(),
      fov: camera.fov,
      target: controls ? controls.target.clone() : null,
      enabled: controls ? controls.enabled : false,
    }
    if (controls) controls.enabled = false
    return () => {
      camera.position.copy(original.position)
      camera.up.copy(original.up)
      camera.fov = original.fov
      if (original.target) camera.lookAt(original.target)
      camera.updateProjectionMatrix()
      if (controls) {
        if (original.target) controls.target.copy(original.target)
        controls.enabled = original.enabled
        controls.update()
      }
    }
  }, [follow, camera, controls])

  useFrame(() => {
    if (!(camera instanceof PerspectiveCamera)) return
    // 跟谁就是谁：这里不能用 selectPrimary —— 它会在没显式跟随时也挑一台会话，
    // 等于把「自由视角」又变回锁定。
    const applied = projectPilot(camera, {
      followAgent: Boolean(follow),
      session: followedSession(),
    })
    if (!applied || !controls) return
    // 其他 rig 的退出清理可能把控制器重新打开；跟随时一律按住，并同步 target
    const live = followedSession()
    if (!live) return
    controls.enabled = false
    controls.target.fromArray(live.pilotCamera.target)
  })

  return null
}
