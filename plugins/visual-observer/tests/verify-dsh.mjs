import assert from 'node:assert/strict'
import {mkdirSync,writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
const url=process.env.DSH_TEST_DRIVER??'http://127.0.0.1:3091',provider=process.env.DSH_TEST_PROVIDER??'zai-coding-cn',model=process.env.DSH_TEST_MODEL??'glm-4.6v'
assert.notEqual(provider,'deepseek-official','禁止在本测试中使用 DeepSeek 官方付费路由')
const longNavigation=process.env.DSH_TEST_LONG_NAV==='1'
const task='请完成真实多视角调查：根据初始鸟瞰图自主选择两个区域，各部署一名视觉观察者。每名观察者任务明确要求至少移动一次镜头、保存证据、调用 layout_observer_report 报告后结束本轮。'+(longNavigation?'其中一名子代理的任务另外明确要求：为验证长导航图像上下文投影，连续交替执行六次 amount=1 的 turn_left / turn_right，小角度观察完成后保存证据并报告，不再继续探索。':'')+'等待两名观察者报告，再向其中一名原观察者追加一次侧面确认任务，要求重新观察并再次报告。最后总结结果，不编辑场景。'
const start=await fetch(url+'/start',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({provider,model,task})}).then(r=>r.json())
assert.ok(start.runId,JSON.stringify(start));console.log('DSH_RUN '+start.runId)
const deadline=Date.now()+10*60*1000;let result,previous=''
while(Date.now()<deadline){
  result=await fetch(url+'/run/'+start.runId).then(r=>r.json())
  if(result.error || result.state==='failed')throw new Error(JSON.stringify({state:result.state,error:result.error,ending:result.ending}))
  const progress=JSON.stringify({state:result.state,tools:result.tools?.length??0})
  if(progress!==previous){console.log(progress);previous=progress}
  if(result.state==='completed')break
  await new Promise(r=>setTimeout(r,1500))
}
assert.equal(result.state,'completed','原生 DSH 调查没有在测试时限内完成')
const lead=result.observers.observers.find(o=>o.hostSessionId===result.sessionId)
const observers=result.observers.observers.filter(o=>o.parentId===lead.observerId && o.state!=='removed')
assert.equal(observers.length,2,'预期两个独立观察者，续聊不得重新部署第三个会话')
assert.ok(observers.every(o=>o.report?.evidence?.length && o.cameraRevision>=2),'每个观察者应移动镜头并报告')
assert.ok(result.tools.includes('layout_observer_send'),'没有发生原观察者追加任务')
assert.ok(result.requests.every(r=>r.provider===provider && r.images>0 && r.images<=4),'图片必须实际进入各模型请求且遵守预算')
assert.ok(observers.some(o=>o.cameraRevision>=4),'追加任务未保持相机连续状态')
if(longNavigation)assert.ok(observers.some(o=>o.cameraRevision>=7),'长导航没有实际执行，无法验证旧图投影')
const directory=fileURLToPath(new URL('../../../artifacts/visual-observer/',import.meta.url));mkdirSync(directory,{recursive:true})
writeFileSync(directory+'/dsh-verified.json',JSON.stringify(result,null,2))
console.log('DSH_INTEGRATION_PASSED '+JSON.stringify({runId:start.runId,requests:result.requests.length,observers:observers.map(o=>({observerId:o.observerId,sessionId:o.hostSessionId,cameraId:o.cameraId,cameraRevision:o.cameraRevision}))}))
