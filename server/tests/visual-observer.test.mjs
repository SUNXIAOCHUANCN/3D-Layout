import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ObservationService} from '../visual-observer/service.mjs'
import {homeCamera} from '../../packages/visual-camera/index.mjs'
async function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'observer-test-')),service=new ObservationService(root,{timeout:1000})
  const scene={sceneId:'test',sceneEpoch:'epoch',sceneRevision:1,home:homeCamera()}
  const {token}=service.register('browser',scene)
  let revision=0
  let rendering=true
  const timer=setInterval(()=>{if(rendering)for(const command of service.poll(token))service.reply(token,{commandId:command.commandId,sceneEpoch:scene.sceneEpoch,sceneRevision:scene.sceneRevision,data:command.kind==='pick'?{point:[0,0,0]}:{image:'data:image/jpeg;base64,AA==',width:command.width,height:command.height}})},2)
  t.after(()=>{clearInterval(timer);service.close();rmSync(root,{recursive:true,force:true})})
  return {service,scene,setRendering:value=>{rendering=value},call:(session,operation,args={},requestId)=>service.control(session,operation,args,requestId??'r'+(++revision))}
}
test('session/camera isolation, idempotent movements and stale frame rejection',async t=>{
  const {service,call}=await fixture(t),initial=await call('lead','scene.attach')
  const prepared=await call('lead','observer.prepare',{childSessionId:'child',frameId:initial.frameId,point:[0.5,0.5],task:'观察'})
  await call('lead','observer.activate',{observerId:prepared.observer.observerId})
  const before=structuredClone(service.bound('lead').camera),moved=await call('child','camera.control',{action:'turn_right'},'same')
  const repeated=await call('child','camera.control',{action:'turn_right'},'same')
  assert.equal(repeated.frameId,moved.frameId);assert.deepEqual(service.bound('lead').camera,before)
  await assert.rejects(call('lead','camera.control',{action:'zoom_to',frameId:moved.frameId,point:[0.5,0.5]}),e=>e.code==='FORBIDDEN_CAMERA')
  await assert.rejects(call('child','camera.control',{action:'zoom_to',frameId:prepared.frame.frameId,point:[0.5,0.5]}),e=>e.code==='STALE_FRAME')
  await assert.rejects(call('child','observer.prepare',{}),e=>e.code==='FORBIDDEN_CAMERA')
})
test('content changes invalidate old picks and retain observer identity',async t=>{
  const {service,scene,call}=await fixture(t),frame=await call('lead','scene.attach'),before=service.bound('lead').cameraId
  scene.sceneRevision++;service.register('browser',scene)
  await assert.rejects(call('lead','camera.control',{action:'zoom_to',frameId:frame.frameId,point:[0.5,0.5]}),e=>['OBSERVER_PAUSED','STALE_FRAME'].includes(e.code))
  await call('lead','camera.observe');assert.equal(service.bound('lead').cameraId,before)
})
test('a failed capture cannot change committed camera state',async t=>{
  const root=mkdtempSync(join(tmpdir(),'observer-timeout-')),service=new ObservationService(root,{timeout:10})
  t.after(()=>{service.close();rmSync(root,{recursive:true,force:true})})
  service.register('browser',{sceneId:'s',sceneEpoch:'e',sceneRevision:1,home:homeCamera()})
  await assert.rejects(service.control('lead','scene.attach',{},'a'),e=>e.code==='RENDER_TIMEOUT')
  assert.equal(service.bound('lead').cameraRevision,0);assert.equal(service.bound('lead').frameId,undefined)
})
test('cancelling rejects both in-flight and queued camera commits',async t=>{
  const {service,call,setRendering}=await fixture(t);await call('lead','scene.attach')
  const before=structuredClone(service.bound('lead'));setRendering(false)
  const first=call('lead','camera.control',{action:'turn_left'}),second=call('lead','camera.control',{action:'turn_right'})
  const settled=Promise.allSettled([first,second])
  await call('lead','camera.cancel');setRendering(true)
  assert.ok((await settled).every(r=>r.status==='rejected'))
  assert.deepEqual(service.bound('lead').camera,before.camera);assert.equal(service.bound('lead').cameraRevision,before.cameraRevision)
})
test('an observer cannot use its original scene binding in another scene',async t=>{
  const {service,scene,call}=await fixture(t);await call('lead','scene.attach')
  scene.sceneId='another-scene';scene.sceneEpoch='another-epoch';service.register('browser',scene)
  await assert.rejects(call('lead','camera.observe'),e=>e.code==='SCENE_CHANGED')
})
test('model-facing status cannot reveal other investigations',async t=>{
  const {call}=await fixture(t);await call('lead-a','scene.attach');await call('lead-b','scene.attach')
  const result=await call('lead-a','observer.status')
  assert.equal(result.observers.length,1);assert.equal(result.observers[0].hostSessionId,'lead-a')
})
test('completed receipts survive restart without repeating camera movement',async t=>{
  const root=mkdtempSync(join(tmpdir(),'observer-receipt-')),first=new ObservationService(root,{timeout:1000})
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const scene={sceneId:'s',sceneEpoch:'e',sceneRevision:1,home:homeCamera()},{token}=first.register('browser',scene)
  const timer=setInterval(()=>{for(const command of first.poll(token))first.reply(token,{commandId:command.commandId,sceneEpoch:'e',sceneRevision:1,data:{image:'data:image/jpeg;base64,AA==',width:command.width,height:command.height}})},2)
  const original=await first.control('lead','scene.attach',{},'once')
  clearInterval(timer);first.close()
  const second=new ObservationService(root);t.after(()=>second.close())
  const replay=await second.control('lead','scene.attach',{},'once')
  assert.equal(replay.frameId,original.frameId);assert.equal(second.bound('lead').cameraRevision,1)
  assert.equal(second.bound('lead').cameraId,original.cameraId)
})

async function deploy(call,exploration) {
  const initial=await call('lead','scene.attach')
  const prepared=await call('lead','observer.prepare',{childSessionId:'child',frameId:initial.frameId,point:[0.5,0.5],task:'核查可见布局及遮挡',exploration})
  await call('lead','observer.activate',{observerId:prepared.observer.observerId})
  return prepared
}

test('panel group removal fences in-flight and queued work while retaining evidence and other investigations',async t=>{
  const {service,call,setRendering}=await fixture(t),prepared=await deploy(call)
  const other=await call('other','scene.attach'),lead=service.bound('lead'),child=service.bound('child')
  await call('child','progress.checkpoint',{summary:'通道有待核查',evidence:[prepared.frame.frameId]})
  setRendering(false)
  const pending=call('child','camera.control',{action:'turn_left'}),queued=call('child','camera.control',{action:'turn_right'})
  const results=Promise.allSettled([pending,queued])
  await new Promise(resolve=>setTimeout(resolve,10))
  service.manage({observerId:lead.observerId,action:'remove'})
  setRendering(true)
  assert.ok((await results).every(r=>r.status==='rejected'))
  assert.equal(child.state,'removed');assert.equal(lead.state,'removed')
  assert.equal(child.cameraRevision,prepared.frame.cameraRevision)
  assert.match(child.partialResult.summary,/通道有待核查/)
  assert.equal(service.frame(prepared.frame.frameId).observerId,child.observerId)
  assert.equal(service.bound('other').observerId,other.observerId)
  assert.throws(()=>service.bound('child'),e=>e.code==='UNBOUND_OBSERVER')
  const generation=child.generation
  service.manage({observerId:lead.observerId,action:'remove'})
  assert.equal(child.generation,generation,'repeated management must be harmless')
  const next=await call('lead','scene.attach')
  assert.notEqual(next.observerId,lead.observerId)
})

test('panel child pause does not affect parent or sibling and group pause stops all remaining cameras',async t=>{
  const {service,call}=await fixture(t),prepared=await deploy(call),lead=service.bound('lead')
  const frame=await call('lead','camera.observe')
  const sibling=await call('lead','observer.prepare',{childSessionId:'sibling',frameId:frame.frameId,point:[0.5,0.5],task:'另一处'})
  await call('lead','observer.activate',{observerId:sibling.observer.observerId})
  service.manage({observerId:prepared.observer.observerId,action:'pause'})
  assert.equal(service.bound('child').state,'paused')
  assert.equal(service.bound('lead').state,'running');assert.equal(service.bound('sibling').state,'running')
  const stopped=await call('child','camera.observe');assert.equal(stopped.stopped,true)
  service.manage({observerId:lead.observerId,action:'pause'})
  assert.ok([...service.observers.values()].every(o=>o.state==='paused'))
  assert.throws(()=>service.manage({observerId:lead.observerId,action:'hide'}),e=>e.code==='INVALID_ARGUMENT')
  assert.throws(()=>service.manage({observerId:'missing',action:'remove'}),e=>e.code==='NOT_FOUND')
})

test('default exploration remains open with periodic records and no model-facing limits',async t=>{
  const {service,call}=await fixture(t),prepared=await deploy(call)
  const originalDirection=prepared.frame.camera.target.map((v,i)=>(v-prepared.frame.camera.position[i])/prepared.frame.camera.workDistance)
  const mainDirection=service.bound('lead').camera.target.map((v,i)=>(v-service.bound('lead').camera.position[i])/service.bound('lead').camera.workDistance)
  originalDirection.forEach((v,i)=>assert.ok(Math.abs(v-mainDirection[i])<1e-10))
  for(let i=0;i<110;i++)await call('child','camera.control',{action:i%2?'turn_left':'turn_right'})
  // Long wall-clock time also has no default limit.
  service.sweepExploration(Date.now()+365*86400000)
  const child=(await call('lead','observer.status')).observers.find(o=>o.hostSessionId==='child')
  assert.equal(child.state,'running');assert.equal(child.progress.cameraActions,110)
  assert.equal(child.checkpoints.length,9)
  assert.ok(child.checkpoints.every(c=>c.source==='runtime' && c.evidence.length===1))
  assert.doesNotMatch(JSON.stringify([prepared,child]),/explorationPolicy|maxCameraActions|maxDurationMs/)
})

test('running steering preserves task and pause returns persisted text findings without images',async t=>{
  const {service,call}=await fixture(t),prepared=await deploy(call),observerId=prepared.observer.observerId
  await call('child','progress.checkpoint',{summary:'看见两处物体，尚不能确认通道间距。',unresolved:['侧面遮挡尚未核实'],evidence:[prepared.frame.frameId]})
  const steered=await call('lead','observer.task',{observerId,task:'停止缩放，按已有证据说明未完成事项'})
  assert.equal(steered.steered,true);assert.equal(steered.taskId,prepared.observer.taskId)
  const paused=await call('lead','observer.pause',{observerId})
  assert.equal(paused.partialResult.completed,false)
  assert.equal(paused.partialResult.summary,'看见两处物体，尚不能确认通道间距。')
  assert.deepEqual(paused.partialResult.unresolved,['侧面遮挡尚未核实'])
  assert.doesNotMatch(JSON.stringify(paused),/data:image|"image"|"attachment"/)
  const blocked=await call('child','camera.observe')
  assert.equal(blocked.stopped,true);assert.equal(service.bound('child').state,'paused')
  assert.equal(service.bound('child').cameraRevision,1)
  const resumed=await call('lead','observer.task',{observerId,task:'继续核查侧面'})
  assert.notEqual(resumed.taskId,paused.taskId)
  assert.equal(resumed.taskHistory[0].partialResult.summary,paused.partialResult.summary)
  assert.equal(resumed.cameraId,paused.cameraId)
  const resumedFrame=await call('child','camera.observe')
  await assert.rejects(call('child','progress.checkpoint',{summary:'错用旧任务证据',evidence:[prepared.frame.frameId]}),e=>e.code==='FORBIDDEN_CAMERA')
  assert.equal(resumedFrame.cameraId,paused.cameraId)
})

test('explicit exploration limits stop navigation and retain text evidence after restart',async t=>{
  const {service,call}=await fixture(t),prepared=await deploy(call,{maxCameraActions:2,maxDurationMs:3600000,checkpointEveryActions:1})
  await call('child','camera.control',{action:'turn_left'})
  await call('child','camera.control',{action:'turn_right'})
  const result=await call('child','camera.control',{action:'zoom_in'})
  assert.equal(result.stopped,true);assert.equal(result.completed,false)
  assert.equal(service.bound('child').cameraRevision,3)
  assert.match(result.summary,/尚未留下文字发现/)
  assert.doesNotMatch(JSON.stringify(result),/data:image|"image"|maxCameraActions/)
  const restored=new ObservationService(service.directory.replace(/[\\/]\.data[\\/]visual-observer$/,''))
  t.after(()=>restored.close())
  assert.equal(restored.snapshot().observers.find(o=>o.observerId===prepared.observer.observerId).partialResult.completed,false)
})

test('time limit fences an in-flight camera commit and submitted reports survive follow-up tasks',async t=>{
  const {service,call,setRendering}=await fixture(t),prepared=await deploy(call,{maxDurationMs:3600000}),observerId=prepared.observer.observerId
  setRendering(false)
  const pending=call('child','camera.control',{action:'turn_left'})
  const settled=Promise.allSettled([pending])
  await new Promise(r=>setTimeout(r,5))
  service.sweepExploration(Date.now()+3600001);setRendering(true)
  assert.equal((await settled)[0].status,'rejected')
  assert.equal(service.bound('child').cameraRevision,1)
  await call('lead','observer.task',{observerId,task:'继续核查'})
  const frame=await call('child','camera.observe')
  await call('child','report.submit',{phenomenon:'确认可见物体',certainty:'confirmed',evidence:[frame.frameId]})
  const paused=await call('lead','observer.pause',{observerId})
  assert.equal(paused.partialResult.completed,true)
  const resumed=await call('lead','observer.task',{observerId,task:'继续核查其他部分'})
  assert.equal(resumed.taskHistory.at(-1).report.phenomenon,'确认可见物体')
  await assert.rejects(call('child','progress.checkpoint',{summary:'其他相机',evidence:[service.bound('lead').frameId]}),e=>e.code==='FORBIDDEN_CAMERA')
})

test('ending without a report preserves native final text as incomplete rather than claiming success',async t=>{
  const {call}=await fixture(t),prepared=await deploy(call)
  const settled=await call('lead','observer.settled',{observerId:prepared.observer.observerId,taskId:prepared.observer.taskId,summary:'可见两处物体；侧面遮挡尚未核查。'})
  assert.equal(settled.partialResult.completed,false)
  assert.match(settled.partialResult.summary,/侧面遮挡尚未核查/)
  assert.equal(settled.report,undefined)
  assert.doesNotMatch(JSON.stringify(settled.partialResult),/data:image|"image"/)
})
