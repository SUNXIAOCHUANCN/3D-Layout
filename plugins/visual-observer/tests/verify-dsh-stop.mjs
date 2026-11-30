import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'

const url=process.env.DSH_TEST_DRIVER??'http://127.0.0.1:3091'
const provider=process.env.DSH_TEST_PROVIDER??'zai-coding-cn',model=process.env.DSH_TEST_MODEL??'glm-4.6v'
assert.notEqual(provider,'deepseek-official')
const task=`这是运行中指导与提前停止的集成检查，请按顺序执行，不编辑场景：
1. 在初始画面可见物体上只部署一个视觉观察者。其任务是：先根据初始图调用 layout_observer_checkpoint，写可见发现、evidence 和 unresolved（侧面关系仍需核查）；这是未完成的阶段任务，不提交最终 report；随后继续观察等待主 Agent 指令。
2. 部署工具返回后立刻用 layout_observer_send 给这个运行中的观察者发送“先保存文字阶段记录，明确未完成，再继续观察侧面；不要提交最终报告”。不能因为它在运行就放弃发送。
3. 用 layout_observer_status 查看子代理 checkpoints；没有模型文字阶段记录时可用 layout_observer_wait 等待后再查。看到 source=model 的阶段记录后立即调用 layout_observer_pause。
4. 核对暂停结果 partialResult.completed=false 并总结其中的文字发现和未完成事项。不要调用 evidence_get，不恢复或移除子代理，不再部署其他子代理。`
const start=process.env.DSH_TEST_RUN?{runId:process.env.DSH_TEST_RUN}:await fetch(url+'/start',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({provider,model,task})}).then(r=>r.json())
assert.ok(start.runId,JSON.stringify(start));console.log('DSH_STOP_RUN '+start.runId)
const deadline=Date.now()+5*60*1000
let result,previous=''
while(Date.now()<deadline) {
  result=await fetch(url+'/run/'+start.runId).then(r=>r.json())
  if(result.state==='failed')throw new Error(result.error)
  const progress=JSON.stringify({state:result.state,tools:result.tools?.length??0})
  if(progress!==previous){console.log(progress);previous=progress}
  if(result.state==='completed')break
  await new Promise(resolve=>setTimeout(resolve,1500))
}
assert.equal(result.state,'completed')
const lead=result.observers.observers.find(o=>o.hostSessionId===result.sessionId)
const children=result.observers.observers.filter(o=>o.parentId===lead.observerId)
assert.equal(children.length,1)
const child=children[0]
assert.equal(child.state,'paused')
assert.equal(child.partialResult.completed,false)
assert.equal(child.partialResult.source,'checkpoint')
assert.ok(child.partialResult.summary && child.partialResult.unresolved.length && child.partialResult.evidence.length)
assert.ok(child.steering?.length,'running steering was not accepted')
assert.ok(result.tools.includes('layout_observer_send') && result.tools.includes('layout_observer_pause'))
assert.ok(child.checkpoints.some(record=>record.source==='model'),'native child did not persist a text checkpoint')
const pauseResult=result.results.find(r=>r.message?.content.some(block=>block.type==='text' && (()=>{try{const value=JSON.parse(block.text);return value.state==='paused' && value.observerId===child.observerId && value.partialResult?.completed===false}catch{return false}})()))
assert.ok(pauseResult,'native tool result did not deliver the partial text result')
assert.ok(pauseResult.message.content.every(block=>block.type==='text'),'pause must deliver only text content blocks')
assert.ok(!result.tools.includes('layout_evidence_get'),'stop must not fetch images')
assert.doesNotMatch(JSON.stringify(child.partialResult),/data:image|"image"|"attachment"/)
assert.ok(result.requests.every(r=>r.provider===provider && r.images<=4))
writeFileSync(fileURLToPath(new URL('../../../artifacts/visual-observer/dsh-stop-verified.json',import.meta.url)),JSON.stringify(result,null,2))
console.log('DSH_STOP_INTEGRATION_PASSED '+JSON.stringify({runId:start.runId,requests:result.requests.length,partialResult:child.partialResult}))
