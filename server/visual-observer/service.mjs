import { randomUUID, randomBytes, createHash } from 'node:crypto'
import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { assert, ObservationError, PROTOCOL_VERSION, validatePoint, validateAction } from '../../packages/visual-observer-contracts/index.mjs'
import { moveCamera, deployedCamera } from '../../packages/visual-camera/index.mjs'
import { explorationPolicy, beginProgress, exhausted, checkpoint, stoppedResult, publicObserver } from './progress.mjs'

const clean = value => structuredClone(value)
const id = prefix => `${prefix}-${randomUUID()}`
function replaceFile(from,to) {
  for(let attempt=0;;attempt++)try{renameSync(from,to);return}catch(error){
    if(process.platform!=='win32' || !['EPERM','EACCES','EBUSY'].includes(error.code) || attempt>=5)throw error
    // Windows file scanning can briefly lock a target between write and rename.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10*2**attempt)
  }
}
const send = (res, status, data) => { res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data)) }
async function readBody(req) {
  let bytes=0;const chunks=[]
  for await(const chunk of req) { bytes+=chunk.length;assert(bytes<16*1024*1024,'TOO_LARGE','请求过大',413);chunks.push(chunk) }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}') } catch { throw new ObservationError('INVALID_ARGUMENT','JSON 格式错误') }
}
export class ObservationService {
  constructor(root, {timeout=25000, leaseMs=8000}={}) {
    this.directory=join(root,'.data','visual-observer');mkdirSync(join(this.directory,'frames'),{recursive:true});mkdirSync(join(this.directory,'receipts'),{recursive:true})
    this.tokenPath=join(this.directory,'control-token')
    if(!existsSync(this.tokenPath))writeFileSync(this.tokenPath,randomBytes(32).toString('hex'),{mode:0o600})
    this.controlToken=readFileSync(this.tokenPath,'utf8').trim()
    this.observers=new Map();this.requests=new Map();this.frames=new Map();this.commands=new Map();this.queues=new Map();this.listeners=new Set();this.timeout=timeout;this.leaseMs=leaseMs
    const statePath=join(this.directory,'state.json')
    if(existsSync(statePath))for(const observer of JSON.parse(readFileSync(statePath,'utf8')).observers??[])this.observers.set(observer.observerId,{...observer,state:['removed','ended','waiting_parent'].includes(observer.state)?observer.state:observer.state==='preparing'?'removed':'recovering',generation:(observer.generation??0)+1})
    this.leaseTimer=setInterval(()=>{
      this.sweepExploration()
      if(this.renderer && !this.online() && !this.renderer.expired){
        this.renderer.expired=true
        for(const observer of this.observers.values())if(!['removed','ended'].includes(observer.state))this.stop(observer,'renderer_offline')
        for(const command of [...this.commands.values()])command.reject(new ObservationError('RENDERER_OFFLINE','渲染页面已断线',503))
        this.persist();this.publish('renderer.offline')
      }
    },1000);this.leaseTimer.unref()
  }
  persist() { const file=join(this.directory,'state.json');writeFileSync(file+'.tmp',JSON.stringify({protocolVersion:PROTOCOL_VERSION,observers:[...this.observers.values()]}));replaceFile(file+'.tmp',file) }
  online() { return !!this.renderer && Date.now()-this.renderer.lastSeen<this.leaseMs }
  snapshot() {return clean({protocolVersion:PROTOCOL_VERSION,renderer:{online:this.online(),...(this.renderer?{scene:this.renderer.scene}:{})},observers:[...this.observers.values()].map(publicObserver)})}
  stop(observer,reason,state='paused') {
    if(observer.state==='ended')return publicObserver(observer)
    if(reason==='cancelled' && observer.state==='paused' && observer.partialResult)reason=observer.partialResult.reason
    observer.generation++;observer.state=state
    if(observer.role==='observer')observer.partialResult=stoppedResult(observer,reason)
    return publicObserver(observer)
  }
  manage({observerId,action}) {
    assert(['pause','end','remove'].includes(action),'INVALID_ARGUMENT','未知管理操作')
    const target=this.observers.get(observerId)
    assert(target,'NOT_FOUND','观察者不存在',404)
    assert(action!=='end' || target.role==='observer','INVALID_ARGUMENT','只能结束子观察者')
    // A lead represents the whole investigation; child operations affect only that child.
    const targets=target.role==='lead'?[...this.observers.values()].filter(o=>o.investigationId===target.investigationId):[target]
    for(const observer of targets)if(observer.state!=='removed' && (action==='remove' || (action==='end'?observer.state!=='ended':!['paused','ended'].includes(observer.state)))) {
      if(action==='remove' && observer.state==='ended')observer.state='removed'
      else this.stop(observer,action==='remove'?'removed':action==='end'?'ended':'user_paused',action==='remove'?'removed':action==='end'?'ended':'paused')
    }
    this.persist();this.publish('observers.managed',{observerId,action})
    return this.snapshot()
  }
  sweepExploration(now=Date.now()) {
    let changed=false
    for(const observer of this.observers.values())if(exhausted(observer,now)){this.stop(observer,'exploration_stopped');changed=true}
    if(changed){this.persist();this.publish('exploration.stopped')}
  }
  publish(type='state.updated',detail={}) {const data=`data: ${JSON.stringify({type,...detail,state:this.snapshot()})}\n\n`;for(const res of this.listeners){if(res.writableEnded || res.destroyed)this.listeners.delete(res);else res.write(data)}}
  register(owner, scene) {
    assert(typeof owner==='string' && owner.length<150,'INVALID_ARGUMENT','无效渲染页面身份')
    assert(scene?.sceneId && scene.sceneEpoch && Number.isSafeInteger(scene.sceneRevision) && scene.home?.position?.length===3,'INVALID_ARGUMENT','场景未就绪')
    assert(!this.online() || this.renderer.owner===owner,'RENDERER_BUSY','另一个页面正在执行渲染',409)
    const changed=!this.renderer || this.renderer.owner!==owner || this.renderer.scene.sceneEpoch!==scene.sceneEpoch || this.renderer.scene.sceneRevision!==scene.sceneRevision
    const previous=this.renderer
    this.renderer={owner,token:previous?.owner===owner?previous.token:randomBytes(24).toString('hex'),lastSeen:Date.now(),expired:false,scene:clean(scene)}
    if(changed && previous) {
      for(const observer of this.observers.values())if(!['removed','ended'].includes(observer.state))this.stop(observer,'scene_changed')
      for(const command of this.commands.values())command.reject(new ObservationError('SCENE_CHANGED','渲染页面或场景内容已改变，请刷新观察',409))
      this.commands.clear();this.persist()
    }
    this.publish();return {token:this.renderer.token,state:this.snapshot()}
  }
  rendererAuth(token) {assert(this.online() && token===this.renderer.token,'RENDERER_OFFLINE','渲染租约失效',409);this.renderer.lastSeen=Date.now()}
  enqueue(camera, kind='capture', point, quality='navigation') {
    assert(this.online(),'RENDERER_OFFLINE','请先打开 3D-Layout 观察页面',503)
    const command={commandId:id('cmd'),kind,scene:clean(this.renderer.scene),camera:clean(camera),width:quality==='evidence'?1280:800,height:quality==='evidence'?960:600,...(point?{point}:{})}
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.commands.delete(command.commandId);reject(new ObservationError('RENDER_TIMEOUT','渲染超时；镜头未提交',504))},this.timeout)
      const finish=fn=>value=>{clearTimeout(timer);this.commands.delete(command.commandId);fn(value)}
      this.commands.set(command.commandId,{command,resolve:finish(resolve),reject:finish(reject)});this.publish('render.queued')
    })
  }
  poll(token) {this.rendererAuth(token);return [...this.commands.values()].filter(c=>!c.delivered).map(c=>{c.delivered=true;return c.command})}
  reply(token,input) {
    this.rendererAuth(token);const pending=this.commands.get(input.commandId);assert(pending,'STALE_COMMAND','命令已经结束或取消',409)
    const scene=this.renderer.scene
    if(input.sceneEpoch!==scene.sceneEpoch || input.sceneRevision!==scene.sceneRevision) {pending.reject(new ObservationError('SCENE_CHANGED','捕获场景版本不一致',409));return}
    if(input.error)pending.reject(new ObservationError(input.error.code??'RENDER_FAILED',input.error.message??'渲染失败',409))
    else pending.resolve(input.data)
  }
  bound(sessionId) {const observer=[...this.observers.values()].find(o=>o.hostSessionId===sessionId && o.state!=='removed');assert(observer,'UNBOUND_OBSERVER','当前会话没有绑定镜头',403);return observer}
  lead(sessionId) {const observer=this.bound(sessionId);assert(observer.role==='lead','FORBIDDEN_CAMERA','只有主 Agent 可以部署和调度观察者',403);return observer}
  child(lead,args) {const child=this.observers.get(args.observerId);assert(child && child.parentId===lead.observerId && child.state!=='removed','FORBIDDEN_CAMERA','观察者不属于当前主会话',403);return child}
  serial(observer,work) {const prior=this.queues.get(observer.observerId)??Promise.resolve();const result=prior.catch(()=>{}).then(work);this.queues.set(observer.observerId,result);void result.finally(()=>{if(this.queues.get(observer.observerId)===result)this.queues.delete(observer.observerId)}).catch(()=>{});return result}
  frame(frameId) {assert(/^frame-[\w-]+$/.test(frameId),'STALE_FRAME','未知图像',409);if(!this.frames.has(frameId)){const file=join(this.directory,'frames',frameId+'.json');assert(existsSync(file),'STALE_FRAME','图像不存在',409);this.frames.set(frameId,JSON.parse(readFileSync(file,'utf8')))}return this.frames.get(frameId)}
  currentFrame(observer,frameId) {
    const frame=this.frame(frameId),scene=this.renderer?.scene
    assert(frame.observerId===observer.observerId,'FORBIDDEN_CAMERA','图像不属于调用者镜头',403)
    assert(this.online() && frame.sceneEpoch===scene.sceneEpoch && frame.sceneRevision===scene.sceneRevision && frame.cameraRevision===observer.cameraRevision,'STALE_FRAME','图像已过期，请先重新观察',409)
    return frame
  }
  async capture(observer,camera,applied,quality,expected=observer.generation) {
    assert(observer.generation===expected && observer.state!=='removed','CANCELLED','观察任务已取消',409)
    assert(this.online(),'RENDERER_OFFLINE','渲染页面尚未连接',503)
    assert(observer.sceneId===this.renderer?.scene.sceneId,'SCENE_CHANGED','观察者属于另一个场景，请切回原场景或创建新调查',409)
    const scene=clean(this.renderer?.scene),data=await this.enqueue(camera,'capture',undefined,quality)
    assert(observer.generation===expected && !['removed','failed'].includes(observer.state),'CANCELLED','观察任务已取消',409)
    assert(scene?.sceneEpoch===this.renderer?.scene.sceneEpoch && scene?.sceneRevision===this.renderer?.scene.sceneRevision,'SCENE_CHANGED','场景已变化',409)
    assert(typeof data?.image==='string' && /^data:image\/(jpeg|png);base64,/.test(data.image),'RENDER_FAILED','渲染没有返回图片')
    assert(data.width===(quality==='evidence'?1280:800) && data.height===(quality==='evidence'?960:600),'RENDER_FAILED','捕获尺寸不一致')
    observer.camera=clean(camera);observer.cameraRevision++;observer.frameId=id('frame')
    const frame={frameId:observer.frameId,observerId:observer.observerId,cameraId:observer.cameraId,cameraRevision:observer.cameraRevision,taskId:observer.taskId,...scene,camera:clean(camera),image:data.image,width:data.width,height:data.height,createdAt:new Date().toISOString(),...(applied?{applied}:{})}
    if(observer.role==='observer') {
      observer.progress??={taskId:observer.taskId,startedAt:Date.now(),cameraActions:0,frames:0}
      observer.progress.frames++
      if(applied)observer.progress.cameraActions++
      const every=observer.explorationPolicy?.checkpointEveryActions??12
      if(applied && observer.progress.cameraActions%every===0) {
        checkpoint(observer,{source:'runtime',summary:'已保存探索进度，等待子代理补充文字发现；采集帧不等于已确认结论。',evidence:[frame.frameId]})
        frame.checkpointDue=true
      }
    }
    // Only scene identity belongs in the immutable frame, not a second home camera.
    delete frame.home
    writeFileSync(join(this.directory,'frames',frame.frameId+'.json'),JSON.stringify(frame));this.frames.set(frame.frameId,frame)
    while(this.frames.size>16)this.frames.delete(this.frames.keys().next().value)
    this.persist();this.publish('frame.ready',{observerId:observer.observerId,frameId:frame.frameId});return clean(frame)
  }
  newObserver(sessionId,role,parent,label,camera) {
    assert(![...this.observers.values()].some(o=>o.hostSessionId===sessionId && o.state!=='removed'),'ALREADY_BOUND','会话已经绑定镜头',409)
    const observer={observerId:id('observer'),cameraId:id('camera'),hostSessionId:sessionId,sceneId:this.renderer.scene.sceneId,investigationId:parent?.investigationId??id('investigation'),parentId:parent?.observerId??null,role,label:label??(role==='lead'?'主 Agent':'视觉观察者'),state:'preparing',camera:clean(camera),home:clean(camera),cameraRevision:0,generation:0,taskId:id('task')}
    this.observers.set(observer.observerId,observer);this.persist();this.publish();return observer
  }
  async control(sessionId,operation,args={},requestId) {
    assert(typeof sessionId==='string' && sessionId.length>0 && sessionId.length<200,'INVALID_ARGUMENT','缺少受信任会话身份')
    assert(typeof requestId==='string' && requestId.length>0 && requestId.length<300,'INVALID_ARGUMENT','缺少幂等标识')
    const key=sessionId+':'+requestId,signature=JSON.stringify({operation,args})
    if(this.requests.has(key)){const saved=this.requests.get(key);assert(saved.signature===signature,'REQUEST_CONFLICT','相同请求编号的参数不同',409);return saved.result}
    const durable=!['observer.status','evidence.get'].includes(operation)
    const receiptPath=join(this.directory,'receipts',createHash('sha256').update(key).digest('hex')+'.json')
    if(durable && existsSync(receiptPath)) {
      const receipt=JSON.parse(readFileSync(receiptPath,'utf8'))
      assert(receipt.signature===signature,'REQUEST_CONFLICT','相同请求编号的参数不同',409)
      if(receipt.state==='completed')return clean(receipt.result)
      if(receipt.state==='failed')throw new ObservationError(receipt.error.code,receipt.error.message,receipt.error.status)
      throw new ObservationError('OUTCOME_UNKNOWN','上次请求在服务重启前未确认完成，请查询观察者状态；不会自动重复执行',409)
    }
    const saveReceipt=value=>{if(!this.closed){writeFileSync(receiptPath+'.tmp',JSON.stringify({signature,...value}));replaceFile(receiptPath+'.tmp',receiptPath)}}
    if(durable)saveReceipt({state:'pending'})
    const result=Promise.resolve().then(()=>this.execute(sessionId,operation,args)).then(value=>{if(durable)saveReceipt({state:'completed',result:value});return value},error=>{if(durable)saveReceipt({state:'failed',error:{code:error.code??'INTERNAL_ERROR',message:error.message,status:error.status??500}});throw error})
    this.requests.set(key,{signature,result})
    while(this.requests.size>500)this.requests.delete(this.requests.keys().next().value)
    return result
  }
  async execute(sessionId,operation,args) {
    if(operation==='scene.attach') {
      assert(this.online(),'RENDERER_OFFLINE','请先打开 3D-Layout 观察页面',503)
      let observer=[...this.observers.values()].find(o=>o.hostSessionId===sessionId && o.state!=='removed')
      if(!observer)observer=this.newObserver(sessionId,'lead',null,args.label,this.renderer.scene.home)
      assert(observer.role==='lead','FORBIDDEN_CAMERA','子观察者不能重新接入主镜头',403)
      observer.state='running';const generation=observer.generation;return this.serial(observer,()=>this.capture(observer,observer.camera,undefined,undefined,generation))
    }
    const observer=this.bound(sessionId)
    assert(observer.state!=='ended','OBSERVER_ENDED','观察者已正式结束，请重新部署',409)
    if(operation==='scene.idle'){if(observer.state==='running')observer.state='ready';this.persist();this.publish();return {state:observer.state}}
    if(operation==='camera.cancel'){const result=this.stop(observer,'cancelled');this.persist();this.publish();return {state:'paused',partialResult:result.partialResult}}
    if(operation==='observer.status'){const snapshot=this.snapshot();snapshot.observers=snapshot.observers.filter(o=>o.investigationId===observer.investigationId);return snapshot}
    if(['camera.observe','camera.control'].includes(operation) && observer.role==='observer') {
      this.sweepExploration()
      assert(observer.state!=='waiting_parent','WAITING_PARENT','正在等待主 Agent 回应',409)
      if(observer.state==='paused' && observer.partialResult)return {stopped:true,...observer.partialResult}
    }
    if(operation==='camera.observe'){const generation=observer.generation;return this.serial(observer,async()=>{assert(observer.generation===generation,'CANCELLED','观察已取消',409);observer.state='running';return this.capture(observer,observer.camera,undefined,args.quality,generation)})}
    if(operation==='camera.home'){assert(observer.role==='lead','FORBIDDEN_CAMERA','只有主镜头可恢复鸟瞰');const generation=observer.generation;return this.serial(observer,()=>this.capture(observer,observer.home,{action:'home'},undefined,generation))}
    if(operation==='camera.control') {
      validateAction(args)
      assert(['running','ready'].includes(observer.state),'OBSERVER_PAUSED','请重新观察后继续控制',409)
      const generation=observer.generation
      return this.serial(observer,async()=>{
        assert(observer.generation===generation,'CANCELLED','观察已取消',409)
        this.sweepExploration()
        if(observer.state==='paused' && observer.partialResult)return {stopped:true,...observer.partialResult}
        let hit,aspect=4/3
        if(args.action==='zoom_to'){const frame=this.currentFrame(observer,args.frameId);aspect=frame.width/frame.height;hit=await this.enqueue(frame.camera,'pick',args.point)}
        const moved=moveCamera(observer.camera,args,aspect,hit)
        return this.capture(observer,moved.camera,moved.applied,undefined,generation)
      })
    }
    if(operation==='observer.prepare') {
      this.lead(sessionId);validatePoint(args)
      assert(typeof args.task==='string' && args.task.trim() && args.task.length<12000,'INVALID_ARGUMENT','缺少观察任务')
      assert([...this.observers.values()].filter(o=>o.parentId===observer.observerId && !['removed','ended'].includes(o.state)).length<8,'CAPACITY_REACHED','最多保留八个视觉观察者',409)
      const policy=explorationPolicy(args.exploration)
      const generation=observer.generation
      return this.serial(observer,async()=>{
        assert(observer.state!=='removed' && observer.generation===generation,'CANCELLED','主观察任务已停止',409)
        const frame=this.currentFrame(observer,args.frameId),hit=await this.enqueue(frame.camera,'pick',args.point)
        assert(hit?.point,'NO_HIT','部署点未命中可见表面')
        assert(observer.generation===generation,'CANCELLED','主观察任务已取消',409)
        const child=this.newObserver(args.childSessionId,'observer',observer,args.label,deployedCamera(observer.camera,hit.point))
        child.task=args.task;child.explorationPolicy=policy;beginProgress(child)
        try{return {observer:publicObserver(child),frame:await this.capture(child,child.camera)}}catch(error){child.state='removed';child.generation++;this.persist();throw error}
      })
    }
    if(operation.startsWith('observer.')) {
      this.lead(sessionId);const child=this.child(observer,args)
      assert(child.state!=='ended' || ['observer.end','observer.remove','observer.settled'].includes(operation),'OBSERVER_ENDED','观察者已正式结束，请重新部署',409)
      if(operation==='observer.activate'){child.state='running';if(child.progress)child.progress.startedAt=Date.now()}
      else if(operation==='observer.task'){
        assert(typeof args.task==='string' && args.task.trim(),'INVALID_ARGUMENT','缺少追加任务')
        if(['running','waiting_parent'].includes(child.state)) {
          child.state='running';delete child.waitingMessageId
          ;(child.steering??=[]).push({taskId:child.taskId,text:args.task,createdAt:new Date().toISOString()})
          this.persist();this.publish();return {...publicObserver(child),steered:true}
        }
        assert(['ready','paused','failed','recovering'].includes(child.state),'OBSERVER_BUSY','观察者尚在运行',409)
        ;(child.taskHistory??=[]).push({taskId:child.taskId,task:child.task,report:child.report,partialResult:child.partialResult,checkpoints:child.checkpoints??[]})
        child.taskId=id('task');child.report=undefined;child.state='running';child.task=args.task;child.steering=[];beginProgress(child)
      }
      else if(operation==='observer.pause')this.stop(child,args.reason??'paused')
      else if(operation==='observer.end')this.stop(child,'ended','ended')
      else if(operation==='observer.remove'){if(child.state==='ended')child.state='removed';else this.stop(child,'removed','removed')}
      else if(operation==='observer.settled'){
        if(child.taskId===args.taskId && !['paused','removed','ended','waiting_parent'].includes(child.state)){
          child.state=args.failed?'failed':'ready'
          if(!child.report){
            if(typeof args.summary==='string' && args.summary.trim())checkpoint(child,{summary:'子代理最后文字（尚未形成最终报告）：'+args.summary.slice(0,12000),unresolved:['原任务尚未提交最终报告，需要核查完成情况。'],source:'model'})
            child.partialResult=stoppedResult(child,args.failed?'failed':'ended_without_report')
          }
        }
      }
      else throw new ObservationError('UNKNOWN_OPERATION','未知观察者操作')
      this.persist();this.publish();return publicObserver(child)
    }
    if(operation==='message.failed') {
      assert(observer.role==='observer','FORBIDDEN_CAMERA','只有子观察者可更新消息',403)
      const record=observer.messages?.find(m=>m.messageId===args.messageId)
      assert(record,'NOT_FOUND','消息不存在',404);record.deliveryError=String(args.error)
      if(observer.state==='waiting_parent' && observer.waitingMessageId===record.messageId){observer.state='running';delete observer.waitingMessageId}
      this.persist();this.publish();return clean(record)
    }
    if(operation==='message.send') {
      assert(observer.role==='observer','FORBIDDEN_CAMERA','只有子观察者可向主 Agent 发消息',403)
      assert(['running','ready'].includes(observer.state),'OBSERVER_PAUSED','观察者当前不能发送消息',409)
      assert(typeof args.replay==='boolean','INVALID_ARGUMENT','replay 必须是布尔值')
      assert(typeof (args.text??'')==='string' && Array.isArray(args.frameIds??[]),'INVALID_ARGUMENT','消息需要文字或图片编号')
      assert(args.text?.trim() || args.frameIds?.length,'INVALID_ARGUMENT','消息不能为空')
      for(const frameId of args.frameIds??[])assert(this.frame(frameId).observerId===observer.observerId,'FORBIDDEN_CAMERA','只能发送自己观察过的图片',403)
      const record={messageId:id('message'),observerId:observer.observerId,taskId:observer.taskId,text:args.text??'',frameIds:args.frameIds??[],replay:args.replay,createdAt:new Date().toISOString()}
      ;(observer.messages??=[]).push(record)
      if(args.replay){observer.generation++;observer.state='waiting_parent';observer.waitingMessageId=record.messageId}
      this.persist();this.publish('message.ready',{observerId:observer.observerId,messageId:record.messageId});return clean(record)
    }
    if(operation==='evidence.save') {
      const frame=this.frame(args.frameId);assert(frame.observerId===observer.observerId,'FORBIDDEN_CAMERA','只能归档自己的帧',403)
      frame.evidence={note:String(args.note??''),certainty:args.certainty??'uncertain',savedAt:new Date().toISOString()};writeFileSync(join(this.directory,'frames',frame.frameId+'.json'),JSON.stringify(frame));return {frameId:frame.frameId,...frame.evidence}
    }
    if(operation==='evidence.get') {const frame=this.frame(args.frameId),owner=this.observers.get(frame.observerId);assert(owner?.investigationId===observer.investigationId,'FORBIDDEN_CAMERA','证据不属于当前调查',403);return clean(frame)}
    if(operation==='progress.checkpoint') {
      assert(observer.role==='observer','INVALID_ARGUMENT','只有子观察者提交阶段记录')
      assert(typeof args.summary==='string' && args.summary.trim() && args.summary.length<=12000,'INVALID_ARGUMENT','缺少阶段发现')
      assert(Array.isArray(args.unresolved??[]) && (args.unresolved??[]).every(s=>typeof s==='string'),'INVALID_ARGUMENT','未解决问题必须是文字列表')
      assert(Array.isArray(args.evidence??[]),'INVALID_ARGUMENT','证据必须是编号列表')
      for(const frameId of args.evidence??[])assert(this.frame(frameId).observerId===observer.observerId && this.frame(frameId).taskId===observer.taskId,'FORBIDDEN_CAMERA','阶段记录只能引用当前任务自己的图像',403)
      const record=checkpoint(observer,{summary:args.summary,unresolved:args.unresolved??[],evidence:args.evidence??[]})
      if(observer.partialResult)observer.partialResult=stoppedResult(observer,observer.partialResult.reason)
      this.persist();this.publish('checkpoint.ready',{observerId:observer.observerId});return clean(record)
    }
    if(operation==='report.submit') {
      assert(observer.role==='observer','INVALID_ARGUMENT','主 Agent 不提交子观察报告')
      assert(['running','ready'].includes(observer.state),'OBSERVER_PAUSED','任务已停止，请通过文字阶段记录交付未完成信息',409)
      assert(Array.isArray(args.evidence) && args.evidence.length>0,'INVALID_ARGUMENT','报告必须引用证据')
      for(const frameId of args.evidence)assert(this.frame(frameId).observerId===observer.observerId,'FORBIDDEN_CAMERA','报告引用了其他观察者的导航图',403)
      observer.report={...clean(args),taskId:observer.taskId,observerId:observer.observerId};delete observer.partialResult;this.persist();this.publish('report.ready',{observerId:observer.observerId});return clean(observer.report)
    }
    throw new ObservationError('UNKNOWN_OPERATION','未知观察操作')
  }
  close(){this.closed=true;clearInterval(this.leaseTimer);for(const observer of this.observers.values())observer.generation++;for(const command of [...this.commands.values()])command.reject(new ObservationError('SERVICE_CLOSED','观察服务关闭',503));this.commands.clear();for(const res of this.listeners)res.end();this.listeners.clear()}
}
export function createObservationApi(root,options) {
  const service=new ObservationService(root,options)
  return {service,close:()=>service.close(),handle(req,res){
    const url=new URL(req.url,'http://localhost');if(!url.pathname.startsWith('/api/visual-observer/'))return false
    const route=url.pathname.slice('/api/visual-observer/'.length)
    if(req.headers.origin && new URL(req.headers.origin).host!==req.headers.host){send(res,403,{error:{code:'FORBIDDEN',message:'拒绝跨来源访问'}});return true}
    if(req.method==='GET' && route==='events') {res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});service.listeners.add(res);res.write(`data: ${JSON.stringify({type:'snapshot',state:service.snapshot()})}\n\n`);const cleanup=()=>{clearInterval(timer);service.listeners.delete(res)};const timer=setInterval(()=>{if(res.writableEnded || res.destroyed)cleanup();else res.write(': heartbeat\n\n')},3000);res.on('close',cleanup);res.on('error',cleanup);return true}
    if(req.method==='GET' && route==='status'){send(res,200,service.snapshot());return true}
    void(async()=>{
      assert(req.method==='POST','METHOD_NOT_ALLOWED','只允许 POST',405)
      const input=await readBody(req)
      if(route==='control'){
        assert(req.headers.authorization===`Bearer ${service.controlToken}`,'UNAUTHORIZED','控制凭据无效',403)
        const data=await service.control(input.sessionId,input.operation,input.args,input.requestId);send(res,200,{ok:true,data});return
      }
      assert(req.headers['x-layout-client']==='1','UNAUTHORIZED','缺少场景客户端标记',403)
      if(route==='manage')send(res,200,{ok:true,state:service.manage(input)})
      else if(route==='renderer/register')send(res,200,service.register(input.owner,input.scene))
      else if(route==='renderer/poll')send(res,200,{commands:service.poll(input.token)})
      else if(route==='renderer/reply'){service.reply(input.token,input);send(res,200,{ok:true})}
      else throw new ObservationError('NOT_FOUND','观察接口不存在',404)
    })().catch(error=>{if(!res.writableEnded)send(res,error.status??500,{ok:false,error:{code:error.code??'INTERNAL_ERROR',message:error.message}})})
    return true
  }}
}
