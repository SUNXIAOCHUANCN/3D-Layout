import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createObservationApi} from '../../../../server/visual-observer/service.mjs'
import {homeCamera} from '../../../../packages/visual-camera/index.mjs'
const {apply}=await import(new URL('./index.mjs?revision=runtime-test',import.meta.url))

async function fixture(t,exploration={}) {
  const root=mkdtempSync(join(tmpdir(),'layout-native-coordination-'))
  const api=createObservationApi(root,{timeout:1000}),service=api.service
  const server=createServer((req,res)=>{if(!api.handle(req,res)){res.writeHead(404);res.end()}})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const {token}=service.register('renderer',{sceneId:'s',sceneEpoch:'e',sceneRevision:1,home:homeCamera()})
  const rendering=setInterval(()=>{for(const command of service.poll(token))service.reply(token,{commandId:command.commandId,sceneEpoch:'e',sceneRevision:1,data:command.kind==='pick'?{point:[0,0,0]}:{image:'data:image/jpeg;base64,AA==',width:command.width,height:command.height}})},5)
  const listeners=new Map(),tools=new Map(['read_file','write_file','exec_command'].map(name=>[name,{name}])),agents=new Map(),interrupts=[],prompts=[],delivered=[],disposals=[],commands=new Map([['help',{}],['model',{}]])
  const agent=id=>{
    const restrictions=new Set()
    return {id,restrictions,visibleTools:()=>[...tools.keys()].filter(name=>[...restrictions].every(filter=>(!filter.allow || filter.allow.includes(name)) && !filter.deny?.includes(name))),ctx:{tools:{restrict:filter=>{restrictions.add(filter);return ()=>restrictions.delete(filter)}},systemPrompt:{section:value=>{prompts.push(value.text);return ()=>{}}}},session:{snapshotEvents:()=>[]},followup:message=>delivered.push({id,message}),inject:message=>delivered.push({id,message,wakeup:false}),whenIdle:async()=>{}}
  }
  let plugin
  const ctx={
    on:(event,callback)=>listeners.set(event,callback),
    provide:(_name,value)=>{plugin=value},
    attachments:{saveImage:async()=>({attachmentId:crypto.randomUUID()})},
    tools:{register:tool=>tools.set(tool.name,tool)},
    commands:{register:command=>commands.set(command.name,command)},
    agents:{get:id=>agents.get(id)},
    subagents:{
      startActivation:async({childId})=>{const child=agent(childId);agents.set(childId,child);await listeners.get('agent/created')({agent:child});listeners.get('agent/status')({agent:child,status:'running'});return {dispose:async()=>{disposals.push(childId)}}},
      sendMessage:async(sender,id,content)=>{delivered.push({id,message:{content},sender:sender.id,wakeup:true})},
      interrupt:(id,reason)=>interrupts.push({id,reason}),
    },
  }
  apply(ctx,{layoutRoot:root,sceneUrl:`http://127.0.0.1:${server.address().port}`,exploration})
  t.after(async()=>{await listeners.get('dispose')();clearInterval(rendering);api.close();await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true})})
  const lead=agent('lead');agents.set(lead.id,lead)
  return {plugin,lead,service,tools,agents,listeners,commands,interrupts,prompts,delivered,disposals}
}

test('host-configured limits interrupt native execution and deliver text checkpoints once',async t=>{
  const {plugin,lead,service,tools,interrupts,prompts,delivered}=await fixture(t,{maxCameraActions:1})
  const frame=await plugin.attach(lead,'观察场景')
  const exec={agent:lead,signal:new AbortController().signal,callId:'deploy'}
  const deployed=await tools.get('layout_observer_deploy').execute({frameId:frame.frameId,point:[0.5,0.5],task:'检查通道'},exec)
  const child=service.observers.get(deployed.observerId)
  await plugin.client.call(child.hostSessionId,'progress.checkpoint',{summary:'可见通道边缘，间距尚未验证',unresolved:['核查间距'],evidence:[child.frameId]})
  await plugin.client.call(child.hostSessionId,'camera.control',{action:'turn_left'})
  service.sweepExploration()
  const deadline=Date.now()+4000
  while(!interrupts.length && Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,25))
  assert.equal(interrupts.length,1)
  const stopMessages=delivered.filter(entry=>entry.message.content.some(block=>block.type==='text' && block.text.includes('视觉观察者已停止')))
  assert.equal(stopMessages.length,1)
  assert.ok(stopMessages[0].message.content.every(block=>block.type==='text'))
  assert.match(stopMessages[0].message.content[0].text,/可见通道边缘/)
  assert.match(stopMessages[0].message.content[0].text,/"completed":false/)
  assert.doesNotMatch(prompts.join('\n'),/maxCameraActions|maxDurationMs|无限预算/)
  assert.ok(prompts.some(prompt=>prompt.includes('layout_observer_checkpoint')))
  assert.equal(child.state,'paused')
  await new Promise(resolve=>setTimeout(resolve,1100))
  assert.equal(interrupts.length,1,'stop delivery must not repeat on the next poll')
})

test('binding a main camera preserves existing and subsequently registered host tools and commands',async t=>{
  const {plugin,lead,tools,commands,prompts}=await fixture(t)
  const before=lead.visibleTools(),beforeCommands=[...commands.keys()]
  await plugin.attach(lead,'观察场景后继续编辑文件')
  const after=lead.visibleTools()
  assert.deepEqual(before.filter(name=>!['layout_observer_checkpoint','layout_observer_report','layout_observer_message'].includes(name)),after)
  assert.deepEqual([...commands.keys()],beforeCommands)
  tools.set('host_tool_added_later',{name:'host_tool_added_later'})
  assert.ok(lead.visibleTools().includes('host_tool_added_later'))
  assert.match(prompts.at(-1),/场景观察是附加能力/)
  assert.match(prompts.at(-1),/不需要.*新开会话/)
})

test('child isolation and restored main-camera setup do not remove the parent coding tools',async t=>{
  const {plugin,lead,tools,agents,listeners}=await fixture(t)
  const frame=await plugin.attach(lead,'检查场景')
  const deployed=await tools.get('layout_observer_deploy').execute({frameId:frame.frameId,point:[0.5,0.5],task:'观察局部'},{agent:lead,signal:new AbortController().signal,callId:'deploy'})
  const binding=[...plugin.bindings.values()].find(b=>b.observerId===deployed.observerId),child=agents.get(binding.sessionId)
  assert.ok(child.visibleTools().includes('layout_observer_report'))
  assert.ok(!child.visibleTools().includes('write_file'))
  assert.ok(!child.visibleTools().includes('layout_observer_deploy'))
  assert.ok(lead.visibleTools().includes('write_file'))
  const activation=binding.activation
  await plugin.restore()
  assert.equal(plugin.bindings.get(child.id).activation,activation)
  listeners.get('agent/disposed')({agent:lead})
  assert.equal(lead.restrictions.size,0)
  await plugin.restore()
  assert.equal(lead.restrictions.size,1)
  assert.ok(lead.visibleTools().includes('write_file'))
  assert.ok(!lead.visibleTools().includes('layout_observer_report'))
})

for(const action of ['pause','end','remove'])test(`panel ${action} synchronizes native children without interrupting parent coding`,async t=>{
  const {plugin,lead,service,tools,interrupts,disposals,delivered}=await fixture(t)
  const frame=await plugin.attach(lead,'检查场景')
  const deployed=await tools.get('layout_observer_deploy').execute({frameId:frame.frameId,point:[0.5,0.5],task:'观察局部'},{agent:lead,signal:new AbortController().signal,callId:'deploy'})
  const child=service.observers.get(deployed.observerId)
  await plugin.client.call(child.hostSessionId,'progress.checkpoint',{summary:'通道尚未验证',evidence:[child.frameId]})
  service.manage({observerId:action==='end'?child.observerId:frame.observerId,action})
  const deadline=Date.now()+4000
  while(Date.now()<deadline && (!interrupts.length || (action==='remove' && plugin.bindings.size) || (action==='end' && !disposals.length)))await new Promise(resolve=>setTimeout(resolve,25))
  assert.deepEqual(interrupts.map(x=>x.id),[child.hostSessionId])
  assert.ok(lead.visibleTools().includes('write_file'))
  assert.equal(disposals.length,action!=='pause'?1:0)
  assert.equal(plugin.bindings.size,action==='remove'?0:action==='end'?1:2)
  const notices=delivered.filter(x=>x.message.content.some(b=>b.text?.includes('视觉观察者已停止')))
  assert.equal(notices.length,1)
  assert.match(notices[0].message.content[0].text,/通道尚未验证/)
  if(action==='remove'){
    assert.equal(lead.restrictions.size,0)
    const next=await plugin.attach(lead,'新调查')
    assert.notEqual(next.observerId,frame.observerId)
    assert.equal(plugin.bindings.size,1)
  }
})


test('end interrupts and disposes the child once and returns existing findings to the caller',async t=>{
  const {plugin,lead,service,tools,interrupts,disposals,listeners,agents}=await fixture(t)
  const frame=await plugin.attach(lead,'观察')
  const exec={agent:lead,signal:new AbortController().signal,callId:'deploy'}
  const deployed=await tools.get('layout_observer_deploy').execute({frameId:frame.frameId,point:[0.5,0.5],task:'观察'},exec)
  const child=service.observers.get(deployed.observerId)
  await plugin.client.call(child.hostSessionId,'progress.checkpoint',{summary:'通道尚未核实',evidence:[child.frameId]})
  const result=await tools.get('layout_observer_end').execute({observerId:child.observerId},{...exec,callId:'end'})
  assert.equal(result.state,'ended');assert.match(result.partialResult.summary,/通道尚未核实/)
  await tools.get('layout_observer_end').execute({observerId:child.observerId},{...exec,callId:'end-again'})
  assert.deepEqual(disposals,[child.hostSessionId]);assert.deepEqual(interrupts.map(x=>x.id),[child.hostSessionId])
  const decision=await listeners.get('agent/pre-step')({agent:agents.get(child.hostSessionId),signal:exec.signal},()=>{throw new Error('must not infer')})
  assert.equal(decision.kind,'reject')
  await new Promise(resolve=>setTimeout(resolve,1100))
  assert.equal(disposals.length,1);assert.equal(interrupts.length,1)
})

for(const replay of [false,true])test(`child message delivers real image blocks and replay=${replay} controls waiting`,async t=>{
  const {plugin,lead,service,tools,agents,listeners,delivered}=await fixture(t)
  const frame=await plugin.attach(lead,'观察')
  const exec={agent:lead,signal:new AbortController().signal,callId:'deploy'}
  const deployed=await tools.get('layout_observer_deploy').execute({frameId:frame.frameId,point:[0.5,0.5],task:'观察'},exec)
  const child=service.observers.get(deployed.observerId),agent=agents.get(child.hostSessionId)
  assert.ok(agent.visibleTools().includes('layout_observer_message'))
  assert.ok(!lead.visibleTools().includes('layout_observer_message'))
  const result=await tools.get('layout_observer_message').execute({text:'请看这张图',frameIds:[child.frameId],replay},{...exec,agent,callId:'message'})
  const notice=delivered.at(-1)
  assert.equal(notice.id,lead.id);assert.equal(notice.wakeup,replay)
  assert.ok(notice.message.content.some(block=>block.type==='image' && block.attachment.attachmentId))
  assert.equal(child.state,replay?'waiting_parent':'running')
  if(replay){
    assert.equal(result.state,'waiting_parent')
    const decision=await listeners.get('agent/pre-step')({agent,signal:exec.signal},()=>{throw new Error('must wait')})
    assert.equal(decision.kind,'reject')
    const reply=await tools.get('layout_observer_send').execute({observerId:child.observerId,task:'继续看右侧'},{...exec,callId:'reply'})
    assert.equal(reply.taskId,deployed.taskId);assert.equal(reply.steered,true);assert.equal(child.state,'running')
  }
})
