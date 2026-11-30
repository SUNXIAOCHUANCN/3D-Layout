import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import { PerspectiveCamera, Vector3 } from 'three'
import { useVisualObserver, followedObserver } from '../modules/visual-observer/store'

/** Render-only view projection. It never writes back to the observer's camera state. */
export function ObserverCameraRig() {
  const camera=useThree(s=>s.camera),controls=useThree(s=>s.controls) as unknown as {enabled:boolean;target:Vector3;update:()=>void}|null
  const follow=useVisualObserver(s=>s.follow),snapshot=useVisualObserver(s=>s.snapshot)
  const saved=useRef<{position:Vector3;target:Vector3;fov:number;near:number;far:number}|null>(null)
  const following=!!snapshot.observers.find(o=>o.state!=='removed' && (follow==='lead'?o.role==='lead':o.observerId===follow))
  useEffect(()=>{
    if(!(camera instanceof PerspectiveCamera)||!controls)return
    if(following){saved.current??={position:camera.position.clone(),target:controls.target.clone(),fov:camera.fov,near:camera.near,far:camera.far};controls.enabled=false}
    else if(saved.current){const s=saved.current;camera.position.copy(s.position);controls.target.copy(s.target);camera.fov=s.fov;camera.near=s.near;camera.far=s.far;camera.updateProjectionMatrix();controls.enabled=true;controls.update();saved.current=null}
    return ()=>{controls.enabled=true}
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
  const snapshot=useVisualObserver(s=>s.snapshot),follow=useVisualObserver(s=>s.follow)
  const radius=(snapshot.renderer.scene?.home.workDistance??10)*0.006
  return <group userData={{editorHelper:true}}>{snapshot.observers.filter(o=>o.state!=='removed' && follow!==o.observerId && !(follow==='lead' && o.role==='lead')).map(o=><group key={o.observerId} position={o.camera.position}>
    <mesh><octahedronGeometry args={[radius,0]}/><meshBasicMaterial color={o.role==='lead'?'#e1744e':'#8bafbc'} wireframe/></mesh>
  </group>)}</group>
}
