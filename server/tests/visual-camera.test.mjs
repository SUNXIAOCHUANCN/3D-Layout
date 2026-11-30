import {test} from 'node:test'
import assert from 'node:assert/strict'
import {homeCamera,moveCamera} from '../../packages/visual-camera/index.mjs'
const camera={...homeCamera(),position:[0,0,10],target:[0,0,0],workDistance:10}
test('turning stays in place while forward movement keeps FOV',()=>{
  const turned=moveCamera(camera,{action:'turn_right',amount:90})
  assert.deepEqual(turned.camera.position,camera.position);assert.ok(turned.camera.target[0]>9.99)
  const zoomed=moveCamera(camera,{action:'zoom_in',amount:0.25});assert.equal(zoomed.camera.position[2],7.5);assert.equal(zoomed.camera.fovDeg,camera.fovDeg)
})
test('pan follows screen axes and amount omission alone selects a default',()=>{
  const p=moveCamera(camera,{action:'pan_up'});assert.ok(p.camera.position[1]>0);assert.equal(p.applied.usedDefault,true)
  for(const amount of [0,-1,NaN,Infinity,null])assert.throws(()=>moveCamera(camera,{action:'turn_up',amount}),/amount/)
})
test('point zoom centers the selected surface and refuses an empty ray',()=>{
  const p=moveCamera(camera,{action:'zoom_to',frameId:'f',point:[0.7,0.4],amount:0.25},4/3,{point:[4,0,0]})
  assert.deepEqual(p.camera.target,[4,0,0]);assert.deepEqual(p.camera.position,[1,0,7.5])
  assert.throws(()=>moveCamera(camera,{action:'zoom_to',frameId:'f',point:[0.7,0.4]}),/未命中/)
})
