/** Local integration driver. Loaded only by the explicit test profile, never by the installed plugin. */
import {createServer} from 'node:http'
import {randomUUID} from 'node:crypto'
import {resolve} from 'node:path'
export const name='layout-integration-driver'
export const inject=['agents','llm','layoutObservers','sessions','commands','tools']
export function apply(ctx,config) {
  const runs=new Map(),requests=[]
  ctx.on('llm/stream',async function*(options,next){
    const count=blocks=>blocks.reduce((n,b)=>n+(b.type==='image'?1:b.type==='tool-result'?count(b.content):0),0)
    requests.push({sessionId:options.sessionId,provider:options.provider,model:options.model,images:options.messages.reduce((n,m)=>n+count(m.content),0),toolCount:options.tools?.length??0})
    yield*next()
  })
  const server=createServer((req,res)=>{void(async()=>{
    const reply=(code,data)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(data))}
    if(req.headers.origin && new URL(req.headers.origin).host!==req.headers.host)return reply(403,{error:'cross-origin test-driver requests are rejected'})
    if(req.url==='/models'){const providers=ctx.llm.listProviders(),data=[];for(const p of providers){const name=p.id??p.provider??p.name;try{data.push({provider:name,models:await ctx.llm.listModels(name)})}catch(e){data.push({provider:name,error:e.message})}}return reply(200,data)}
    if(req.url?.startsWith('/run/')){
      const run=runs.get(req.url.slice(5));if(!run)return reply(404,{error:'unknown run'})
      const agent=run.handle?.agent
      const events=agent?.session.snapshotEvents()??[]
      return reply(200,{id:run.id,sessionId:agent?.id,state:run.state,error:run.error,capabilities:run.capabilities,requests:requests.filter(r=>r.sessionId===agent?.id || run.children?.includes(r.sessionId)),tools:events.filter(e=>e.type==='tool/call').map(e=>e.data.name??e.data),results:events.filter(e=>e.type==='tool/result').map(e=>e.data),messages:events.filter(e=>e.type==='assistant/message').map(e=>e.data.message.content.filter(b=>b.type==='text').map(b=>b.text).join('')),ending:events.filter(e=>e.type==='turn/end').at(-1)?.data,observers:await ctx.layoutObservers.client.status()})
    }
    if(req.url==='/start' && req.method==='POST'){
      const chunks=[];for await(const chunk of req)chunks.push(chunk)
      const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(input.provider==='deepseek-official')return reply(400,{error:'Official DeepSeek API is disabled for this test'})
      const run={id:randomUUID(),state:'starting',children:[]};runs.set(run.id,run)
      void(async()=>{try{
        run.handle=await ctx.agents.create({sessionId:randomUUID(),meta:{cwd:resolve(config.layoutRoot)},agentOptions:{provider:input.provider,model:input.model,maxTokens:4096}})
        const agent=run.handle.agent;run.state='running'
        const capabilities=()=>({commands:ctx.commands.list(agent).map(c=>c.name),tools:ctx.tools.definitions(agent).map(t=>t.name)})
        run.capabilities={before:capabilities()}
        const command=await ctx.commands.execute(agent,'/layout '+input.task,[],new AbortController().signal)
        if(command?.result.kind!=='success')throw new Error(command?.result.text??'layout command unavailable')
        run.capabilities.after=capabilities()
        await agent.whenIdle()
        // Native continuable children can wake the parent with their completion notice.
        for(let i=0;i<120;i++){
          const state=await ctx.layoutObservers.client.status(),children=state.observers.filter(o=>o.hostSessionId!==agent.id && state.observers.some(p=>p.hostSessionId===agent.id && p.investigationId===o.investigationId))
          run.children=children.map(o=>o.hostSessionId)
          if(children.every(o=>!['preparing','running'].includes(o.state)) && agent.status==='idle')break
          await new Promise(r=>setTimeout(r,500));await agent.whenIdle()
        }
        if(input.continueTask){
          if(!ctx.tools.definitions(agent).some(tool=>['edit','write','write_file','apply_patch'].includes(tool.name)))throw new Error('测试 profile 未提供原生文件编辑工具，请启用 DSH_TEST_HOST_TOOLS 后重新生成测试配置')
          agent.followup({id:randomUUID(),role:'user',source:{kind:'layout-integration-test'},content:[{type:'text',text:input.continueTask}]});await agent.whenIdle();run.capabilities.continued=capabilities()
        }
        await ctx.sessions.flush(agent.session)
        const ending=agent.session.snapshotEvents().filter(e=>e.type==='turn/end').at(-1)?.data?.reason
        run.state=ending?.kind==='error'?'failed':'completed';if(ending?.kind==='error')run.error=ending.error?.message
      }catch(error){run.state='failed';run.error=error.message}})()
      return reply(202,{runId:run.id})
    }
    reply(404,{error:'not found'})
  })().catch(error=>{res.writeHead(500,{'Content-Type':'application/json'});res.end(JSON.stringify({error:error.message}))})})
  server.listen(config.port??3091,'127.0.0.1')
  ctx.on('dispose',()=>new Promise(resolve=>server.close(resolve)))
}
