import { useFrame, useThree } from '@react-three/fiber'
import { useEffect } from 'react'
import { PerspectiveCamera, Vector3 } from 'three'
import { useVisualObserver, followedObserver, selectFollowedObserver } from '../modules/visual-observer/store'

/** Render-only view projection. It never writes back to the observer's camera state. */
export function ObserverCameraRig() {
  const camera=useThree(s=>s.camera),controls=useThree(s=>s.controls) as unknown as {enabled:boolean;target:Vector3;update:()=>void}|null
  const following=useVisualObserver(s=>!!selectFollowedObserver(s))
  useEffect(()=>{
    if(!(camera instanceof PerspectiveCamera)||!controls)return
    if(!following)return
    const original={position:camera.position.clone(),target:controls.target.clone(),up:camera.up.clone(),fov:camera.fov,near:camera.near,far:camera.far,enabled:controls.enabled}
    controls.enabled=false
    return ()=>{
      camera.position.copy(original.position);camera.up.copy(original.up);controls.target.copy(original.target)
      camera.fov=original.fov;camera.near=original.near;camera.far=original.far
      camera.lookAt(original.target);camera.updateProjectionMatrix();controls.enabled=original.enabled;controls.update()
    }
  },[following,camera,controls])
  useFrame(()=>{
    const observer=followedObserver()
    if(!observer || !(camera instanceof PerspectiveCamera))return
    const state=observer.camera
    camera.position.fromArray(state.position);camera.up.fromArray(state.up);camera.lookAt(...state.target);camera.fov=state.fovDeg;camera.near=state.near;camera.far=state.far;camera.updateProjectionMatrix()
    if(controls){controls.enabled=false;controls.target.fromArray(state.target)}
  })
  return null
}
export function ObserverCameraMarkers() {
  const {snapshot,hiddenIds}=useVisualObserver(),follow=useVisualObserver(s=>selectFollowedObserver(s)?.observerId)
  const radius=(snapshot.renderer.scene?.home.workDistance??10)*0.006
  return <group userData={{editorHelper:true}}>{snapshot.observers.filter(o=>!['removed','ended'].includes(o.state) && o.sceneId===snapshot.renderer.scene?.sceneId && follow!==o.observerId && !hiddenIds.includes(o.observerId)).map(o=><group key={o.observerId} position={o.camera.position}>
    <mesh><octahedronGeometry args={[radius,0]}/><meshBasicMaterial color={o.role==='lead'?'#e1744e':'#8bafbc'} wireframe/></mesh>
  </group>)}</group>
}
