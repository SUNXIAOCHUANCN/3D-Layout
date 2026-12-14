import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
// The installer revisions the entry URL on reload; carry it into local modules too.
// Otherwise Node can reuse a previous budget/prompt implementation from its ESM cache.
const localModule=path=>import(new URL(path+new URL(import.meta.url).search,import.meta.url))
const [{SceneClient},{applyVisualBudget,freeze,images},{executeLayoutCommand},{CHILD_INSTRUCTIONS,checkpointNotice}]=await Promise.all([
  localModule('../scene-client/index.mjs'),localModule('./budget.mjs'),localModule('./command.mjs'),localModule('./prompt.mjs'),
])

export const name='layout-visual-observer'
export const inject=['agents','subagents','tools','attachments','systemPrompt','llm','commands','workingDirectory']
const COMMON=['layout_camera_observe','layout_camera_control','layout_evidence_save','layout_evidence_get']
const CHILD_ONLY=['layout_observer_checkpoint','layout_observer_report','layout_observer_message']
const CHILD=[...COMMON,...CHILD_ONLY]
const instructions='进行场景观察时，使用与你绑定的专属镜头。根据实际画面自主选择观察动作；每次镜头动作直接返回新图。相机原地转向，不环绕。使用 frameId 和左上角原点的归一化点坐标。图像过期时先重新观察。证据必须来自实际看过的图，区分确认与猜测。不要凭文字位置假装看见图像。'
const params=properties=>({type:'object',properties,additionalProperties:false})
const str={type:'string'}, point={type:'array',items:{type:'number'},minItems:2,maxItems:2}
const message=content=>freeze({id:randomUUID(),role:'user',source:{kind:'layout-observation',form:'notice',summary:'场景视觉观察'},content})
function check(value,text){if(!value)throw new Error(text)}
const sleep=ms=>new Promise(r=>setTimeout(r,ms))

export function apply(ctx,config={}) {
  const client=new SceneClient({url:config.sceneUrl,layoutRoot:config.layoutRoot})
  const bindings=new Map(),pendingChildren=new Map(),pins=new Map(),configured=new WeakSet(),setups=new Map(),frameAttachments=new Map()
  let restoreReady=Promise.resolve()
  let disposed=false
  async function call(agent,operation,args={},exec) {
    let cancellation
    const onAbort=()=>{if(operation.startsWith('camera.') || operation==='scene.attach')cancellation=client.call(agent.id,'camera.cancel',{}, {requestId:randomUUID()}).catch(()=>{})}
    exec?.signal.addEventListener('abort',onAbort,{once:true})
    try{return await client.call(agent.id,operation,args,{requestId:exec?`${exec.callId}:${operation}`:randomUUID(),signal:exec?.signal})}
    finally{exec?.signal.removeEventListener('abort',onAbort);if(cancellation)await cancellation}
  }
  async function contentFor(frame) {
    const {image,...metadata}=frame
    const matched=image?.match(/^data:(image\/\w+);base64,(.+)$/s);check(matched,'场景没有返回可用图片')
    const attachment=await ctx.attachments.saveImage({data:Buffer.from(matched[2],'base64'),mediaType:matched[1],name:frame.frameId+'.jpg'})
    frameAttachments.set(frame.frameId,attachment.attachmentId)
    return [{type:'text',text:JSON.stringify(metadata)},{type:'image',attachment},...checkpointNotice(frame)]
  }
  function setup(agentCtx,role) {
    if(configured.has(agentCtx))return ()=>{}
    configured.add(agentCtx)
    // Add scene capabilities to the main DSH agent; never whitelist away its host tools.
    const undos=[agentCtx.tools.restrict(role==='lead'?{deny:CHILD_ONLY}:{allow:CHILD}),agentCtx.systemPrompt.section({name:'layout-observer',order:70,text:(role==='lead'?'你仍是当前 DSH 主 Agent。场景观察是附加能力，保留本会话原有的编程、文件编辑、终端和命令能力，具体以当前可用工具及宿主权限为准；不需要为继续文件工作新开会话。以下规则仅针对场景观察。':'')+instructions+(role==='lead'?' 你绑定主镜头，初始位于鸟瞰位置。可在当前图上部署独立视觉 Subagent，综合它们的证据，自主决定是否追加任务。子观察者提前停止时返回文字阶段结果；completed=false 表示任务未完成，不能当成最终报告。子代理自然语言回复不代表报告提交成功，应检查状态中的 report；缺少报告时可发送“按已有证据提交报告，不再探索”。只有需要核查具体证据时才主动读取图片。暂停用 layout_observer_pause，确定不再需要观察者时用 layout_observer_end 立即结束并取回已有结果；等待进度用 wait/status，不为查询进度而暂停。收到子观察者 replay=true 的消息时，通过 layout_observer_send 回应；replay=false 无需回应，避免纯确认和往返闲聊。':CHILD_INSTRUCTIONS)})]
    const release=()=>{if(!setups.has(agentCtx))return;setups.delete(agentCtx);configured.delete(agentCtx);for(const undo of undos.reverse())undo()}
    setups.set(agentCtx,release)
    return release
  }
  // 0.2.2 publishes agent/created before it admits the child's initial prompt.
  // The reserved child id is already bound in the scene service at this point.
  ctx.on('agent/created',async({agent})=>{await restoreReady;const binding=bindings.get(agent.id);if(binding)setup(agent.ctx,binding.role)})
  ctx.on('agent/disposed',({agent})=>{setups.get(agent.ctx)?.();for(const binding of bindings.values())if(binding.parent?.id===agent.id)binding.parent=undefined})

  ctx.on('agent/pre-step',async(payload,next)=>{
    const {agent,signal}=payload
    await restoreReady
    let binding=bindings.get(agent.id)
    const selection=payload.modelSelection
    if(binding && selection){const model=await ctx.llm.resolveModelInfo(selection.provider,selection.model);check(model.inputModalities?.includes('image'),'当前模型路由不支持图片输入，请切换视觉模型后重试')}
    if(!binding && config.autoAttach && agent.session.header.origin!=='subagent' && resolve(await ctx.workingDirectory.ensure(agent,signal)).toLowerCase()===resolve(config.workspaceRoot??config.layoutRoot).toLowerCase()) {
      const frame=await call(agent,'scene.attach',{}, {callId:'attach:'+agent.id,signal})
      binding={observerId:frame.observerId,role:'lead',sessionId:agent.id};bindings.set(agent.id,binding);setup(agent.ctx,'lead')
      const initial=message(await contentFor(frame))
      const decision=await next()
      if(decision.kind==='enter')return {...decision,messages:applyVisualBudget(agent.session,[...decision.messages,initial],{pinned:pins.get(agent.id)})}
      return decision
    }
    if(!binding)return next()
    if(binding.role==='observer'){
      const snapshot=await client.status(),observer=snapshot.observers.find(o=>o.observerId===binding.observerId)
      if(observer && ['waiting_parent','ended','removed','paused'].includes(observer.state))return {kind:'reject'}
    }
    const pending=pendingChildren.get(agent.id)
    if(pending)await pending.ready
    signal.throwIfAborted()
    const decision=await next()
    if(decision.kind!=='enter')return decision
    return {...decision,messages:applyVisualBudget(agent.session,decision.messages,{pinned:pins.get(agent.id)})}
  })

  ctx.on('agent/status',({agent,status})=>{
    const binding=bindings.get(agent.id)
    if(!binding)return
    if(binding.role==='lead'){if(status==='idle')void call(agent,'scene.idle').catch(()=>{});return}
    if(status==='running')binding.started=true
    binding.parent??=ctx.agents.get(binding.parentSessionId)
    if(status==='idle' && binding.started && binding.parent){
      binding.started=false
      const events=agent.session.snapshotEvents(),summary=events.filter(e=>e.type==='assistant/message').at(-1)?.data?.message?.content.filter(b=>b.type==='text').map(b=>b.text).join('\n')
      void call(binding.parent,'observer.settled',{observerId:binding.observerId,taskId:binding.taskId,failed:events.at(-1)?.data?.reason?.kind==='error',summary}).catch(()=>{})
    }
  })
  // A public test/launcher seam; the model never receives these identity-bearing handles.
  const api={client,bindings,async attach(agent,task){
    await restoreReady
    if(config.restore)await api.restore()
    check(!bindings.has(agent.id) || bindings.get(agent.id).role==='lead','视觉 Subagent 不能切换成主观察者')
    const frame=await call(agent,'scene.attach');bindings.set(agent.id,{observerId:frame.observerId,role:'lead',sessionId:agent.id});setup(agent.ctx,'lead')
    agent.followup(message([{type:'text',text:task},...await contentFor(frame)]));return frame
  },async restore(){
    const snapshot=await client.status()
    for(const o of snapshot.observers)if(!['removed','ended'].includes(o.state)){
      bindings.set(o.hostSessionId,{...bindings.get(o.hostSessionId),observerId:o.observerId,role:o.role,sessionId:o.hostSessionId,taskId:o.taskId,parentSessionId:snapshot.observers.find(p=>p.observerId===o.parentId)?.hostSessionId})
      const agent=ctx.agents.get(o.hostSessionId)
      if(agent)setup(agent.ctx,o.role)
    }
  }}
  ctx.provide('layoutObservers',api)
  if(config.restore)restoreReady=api.restore().catch(()=>{})
  ctx.commands.register({name:'layout',description:'从鸟瞰镜头启动或继续 3D-Layout 视觉调查',input:{hint:'观察任务，例如：检查通道并按需部署视觉观察者'},handler:input=>executeLayoutCommand(input,{
    attach:api.attach,ensureDirectory:(agent,signal)=>ctx.workingDirectory.ensure(agent,signal),
    restrictWorkspace:config.restrictWorkspace===true,workspaceRoot:config.workspaceRoot??config.layoutRoot,
    sceneUrl:config.sceneUrl??'http://127.0.0.1:5173',
  })})

  const register=(toolName,description,schema,execute)=>ctx.tools.register({name:toolName,description,parameters:schema,output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>value.content??[{type:'text',text:JSON.stringify(value)}]},async execute(args,exec){
    check(exec.agent && bindings.has(exec.agent.id),'当前 DSH 会话未绑定视觉镜头')
    exec.signal.throwIfAborted()
    const result=await execute(args,exec)
    return result
  }})
  const frameTool=(toolName,operation,description,schema)=>register(toolName,description,schema,async(args,exec)=>{
    const result=await call(exec.agent,operation,args,exec)
    return {content:result.stopped?[{type:'text',text:JSON.stringify(result)}]:await contentFor(result)}
  })
  frameTool('layout_camera_observe','camera.observe','获取自己镜头的新图。图像过期、场景刷新或需要清晰证据时使用。',params({quality:{type:'string',enum:['navigation','evidence']}}))
  frameTool('layout_camera_control','camera.control','移动自己的专属镜头并直接返回新图。amount 可省略，转向单位度，平移单位画面比例，前进单位工作距离比例。zoom_to 必须提供 frameId 和 point。',params({action:{type:'string',enum:['pan_left','pan_right','pan_up','pan_down','turn_left','turn_right','turn_up','turn_down','zoom_in','zoom_out','zoom_to']},amount:{type:'number'},frameId:str,point}))
  frameTool('layout_camera_home','camera.home','主镜头返回调查开始时的鸟瞰位置，并获取新图。',params({}))
  frameTool('layout_evidence_get','evidence.get','读取同一调查的指定证据图；不会改变自己的镜头。',params({frameId:str}))
  register('layout_evidence_save','归档自己实际观察过的图像并附说明。',params({frameId:str,note:str,certainty:{type:'string',enum:['confirmed','uncertain']}}),async(args,exec)=>{
    const result=await call(exec.agent,'evidence.save',args,exec),attachmentId=frameAttachments.get(args.frameId)
    if(attachmentId)pins.set(exec.agent.id,[...(pins.get(exec.agent.id)??[]),attachmentId].slice(-2))
    return bindings.get(exec.agent.id)?.role==='observer'?{...result,next:'证据已归档。若已能回答任务，请实际调用 layout_observer_report 并在成功后结束；若仍有缺口，请记录阶段发现和未解决问题，只围绕缺口继续观察。'}:result
  })
  register('layout_observer_deploy','在当前图像的选定位置部署一个视觉 Subagent，绑定独立镜头并下发任务。后台执行，报告通过 DSH 返回。',params({frameId:str,point,task:str,label:str}),async(args,exec)=>{
    check(bindings.get(exec.agent.id)?.role==='lead','只有主 Agent 可以部署观察者')
    const childId=randomUUID(),prepared=await call(exec.agent,'observer.prepare',{...args,childSessionId:childId,exploration:config.exploration??{}},exec)
    let release,rejectReady
    const ready=new Promise((resolve,reject)=>{release=resolve;rejectReady=reject});void ready.catch(()=>{})
    const binding={observerId:prepared.observer.observerId,role:'observer',sessionId:childId,parent:exec.agent,parentSessionId:exec.agent.id,taskId:prepared.observer.taskId}
    bindings.set(childId,binding);pendingChildren.set(childId,{ready})
    try{
      const content=[{type:'text',text:args.task},...await contentFor(prepared.frame)]
      binding.activation=await ctx.subagents.startActivation({provider:'spawn',label:args.label??'视觉观察者',childId,parent:exec.agent,prompt:content,maxDepth:1,delivery:'parent',signal:exec.signal})
      await call(exec.agent,'observer.activate',{observerId:binding.observerId},exec);release();pendingChildren.delete(childId)
      return {observerId:binding.observerId,taskId:binding.taskId,state:'running'}
    }catch(error){rejectReady(error);pendingChildren.delete(childId);await binding.activation?.dispose().catch(()=>{});await call(exec.agent,'observer.remove',{observerId:binding.observerId}).catch(()=>{});bindings.delete(childId);throw error}
  })
  register('layout_observer_send','向已有视觉 Subagent 发送指令，运行中也可插话，将在后续步骤处理。保留原会话、镜头及视觉认识。',params({observerId:str,task:str}),async(args,exec)=>{
    const binding=[...bindings.values()].find(b=>b.observerId===args.observerId);check(binding,'未知视觉观察者')
    const child=await call(exec.agent,'observer.task',args,exec)
    binding.taskId=child.taskId;binding.parent=exec.agent
    binding.stopDelivered=false
    const content=[{type:'text',text:args.task}]
    if(!child.steered)content.push(...await contentFor(await client.call(binding.sessionId,'camera.observe')))
    await ctx.subagents.sendMessage(exec.agent,binding.sessionId,content,{signal:exec.signal})
    return {observerId:binding.observerId,taskId:binding.taskId,state:'running',steered:!!child.steered}
  })
  register('layout_observer_status','查看所属视觉观察者、镜头和任务状态。',params({}),async(_args,exec)=>call(exec.agent,'observer.status',{},exec))
  register('layout_observer_wait','有界等待视觉观察报告；完成通知也会由 DSH 自动返回。',params({observerId:str,timeoutMs:{type:'number'}}),async(args,exec)=>{
    const deadline=Date.now()+Math.min(Math.max(args.timeoutMs??10000,0),20000)
    let snapshot
    do{exec.signal.throwIfAborted();snapshot=await call(exec.agent,'observer.status');const found=snapshot.observers.find(o=>o.observerId===args.observerId);if(found && !['running','preparing'].includes(found.state))return {observer:found};await sleep(150)}while(Date.now()<deadline)
    return {state:'waiting',observer:snapshot.observers.find(o=>o.observerId===args.observerId)??null}
  })
  for(const operation of ['pause','end','remove'])register('layout_observer_'+operation,operation==='pause'?'停止当前探索，保留原会话与镜头，返回文字阶段结果和未完成事项，不附图片。':operation==='end'?'立即正式结束观察者，返回已有报告或文字阶段结果。不能恢复，后续需重新部署。':'移除完整观察者并归档证据，返回文字阶段结果，不附图片。',params({observerId:str}),async(args,exec)=>{
    const binding=[...bindings.values()].find(b=>b.observerId===args.observerId),result=await call(exec.agent,'observer.'+operation,args,exec)
    if(binding && !(operation==='end' && binding.endDisposed)){binding.stopDelivered=true;ctx.subagents.interrupt(binding.sessionId,{kind:'ancestor',agent:exec.agent});await ctx.agents.get(binding.sessionId)?.whenIdle();if(operation!=='pause'){await binding.activation?.dispose();if(operation==='end')binding.endDisposed=true;else bindings.delete(binding.sessionId)}}
    return {observerId:result.observerId,taskId:result.taskId,state:result.state,partialResult:result.partialResult}
  })
  register('layout_observer_message','主动向主 Agent 发送文字和/或图片。frameIds 指定自己已观察过的图；replay=true 时等待主 Agent 回应，false 时继续工作。仅在有新信息或需要协调时发送，避免重复消息和纯确认。', {...params({text:str,frameIds:{type:'array',items:str},replay:{type:'boolean'}}),required:['replay']},async(args,exec)=>{
    const binding=bindings.get(exec.agent.id)
    check(binding?.role==='observer','只有子观察者可向主 Agent 发消息')
    const parent=binding.parent??ctx.agents.get(binding.parentSessionId)
    check(parent,'主 Agent 尚未恢复，请稍后重试')
    const content=[{type:'text',text:`视觉观察者 ${binding.observerId} 发来消息（replay=${args.replay}）：${args.text??''}`}]
    for(const frameId of args.frameIds??[]){
      const frame=await call(exec.agent,'evidence.get',{frameId},exec)
      check(frame.observerId===binding.observerId,'只能发送自己观察过的图片')
      content.push(...await contentFor(frame))
    }
    const record=await call(exec.agent,'message.send',args,exec)
    try {
      if(args.replay)await ctx.subagents.sendMessage(exec.agent,parent.id,content,{signal:exec.signal})
      else parent.inject(message(content))
    }catch(error){
      await call(exec.agent,'message.failed',{messageId:record.messageId,error:error.message}).catch(()=>{})
      throw error
    }
    return {messageId:record.messageId,state:args.replay?'waiting_parent':'sent',next:args.replay?'等待主 Agent 回应，停止本轮执行；不要继续探索或重复催问。':'消息已交付，继续当前任务；无需发送纯确认消息。'}
  })
  register('layout_observer_checkpoint','保存简短文字阶段记录：已发现什么、尚未解决什么及当前任务的证据编号。不会结束探索。',params({summary:str,unresolved:{type:'array',items:str},evidence:{type:'array',items:str}}),async(args,exec)=>call(exec.agent,'progress.checkpoint',args,exec))
  register('layout_observer_report','提交实际观察结果和证据，然后结束本轮回复。区分已确认现象与猜测。',params({location:str,phenomenon:str,certainty:{type:'string',enum:['confirmed','uncertain']},evidence:{type:'array',items:str},followup:str}),async(args,exec)=>call(exec.agent,'report.submit',args,exec))
  // Stop native inference as well as scene navigation when the service stops a task.
  // Deliver a text-only notice even if interruption prevents a final model response.
  let polling=false
  const stopWatcher=setInterval(()=>{void(async()=>{
    if(polling || disposed || !bindings.size)return
    polling=true
    try {
      const snapshot=await client.status()
      for(const binding of bindings.values()) {
        const observer=snapshot.observers.find(o=>o.observerId===binding.observerId)
        if(!observer || !['paused','removed','ended'].includes(observer.state))continue
        if(binding.role==='lead' || (binding.endDisposed && observer.state==='ended'))continue
        const removed=['removed','ended'].includes(observer.state)
        if(!removed && (!binding.started || binding.stopDelivered || !observer.partialResult))continue
        const parent=binding.parent??ctx.agents.get(binding.parentSessionId)
        if(!parent && !removed)continue
        const deliver=!binding.stopDelivered
        ctx.subagents.interrupt(binding.sessionId,parent?{kind:'ancestor',agent:parent}:{kind:'user'})
        await ctx.agents.get(binding.sessionId)?.whenIdle()
        binding.stopDelivered=true
        if(deliver && parent && observer.partialResult)parent.followup(message([{type:'text',text:'视觉观察者已停止：'+JSON.stringify(observer.partialResult)}]))
        if(removed){
          const childCtx=ctx.agents.get(binding.sessionId)?.ctx
          await binding.activation?.dispose()
          setups.get(childCtx)?.();bindings.delete(binding.sessionId);pins.delete(binding.sessionId)
        }
      }
      // Release a removed lead only after its children have been interrupted.
      for(const binding of bindings.values())if(binding.role==='lead' && snapshot.observers.some(o=>o.observerId===binding.observerId && o.state==='removed')){
        setups.get(ctx.agents.get(binding.sessionId)?.ctx)?.();bindings.delete(binding.sessionId);pins.delete(binding.sessionId)
      }
    }catch(error){ctx.logger?.('layout-observer').debug?.('停止状态同步失败：'+error.message)}finally{polling=false}
  })()},1000)
  stopWatcher.unref?.()
  // Diagnostic counts are safe metadata, not raw prompts or credentials.
  ctx.on('llm/stream',async function*(options,next){
    if(options.sessionId && bindings.has(options.sessionId)) {
      const count=options.messages.reduce((sum,m)=>sum+images(m.content).length,0)
      ctx.logger?.('layout-observer').debug?.(`request images=${count}`)
    }
    yield* next()
  })
  ctx.on('dispose',async()=>{
    disposed=true
    clearInterval(stopWatcher)
    for(const binding of bindings.values())if(binding.role==='observer' && !binding.endDisposed){
      const parent=binding.parent??ctx.agents.get(binding.parentSessionId)
      if(parent){
        await call(parent,'observer.pause',{observerId:binding.observerId}).catch(()=>{})
        try{ctx.subagents.interrupt(binding.sessionId,{kind:'ancestor',agent:parent});await ctx.agents.get(binding.sessionId)?.whenIdle();await binding.activation?.dispose()}catch{}
      }
    }
    for(const release of [...setups.values()])release()
    if(disposed)bindings.clear()
  })
}
