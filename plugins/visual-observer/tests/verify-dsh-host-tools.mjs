import assert from 'node:assert/strict'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {randomUUID} from 'node:crypto'

const url=process.env.DSH_TEST_DRIVER??'http://127.0.0.1:3091'
const provider=process.env.DSH_TEST_PROVIDER??'zai-coding-cn',model=process.env.DSH_TEST_MODEL??'glm-4.6v'
assert.notEqual(provider,'deepseek-official')
const directory=fileURLToPath(new URL('../../../artifacts/visual-observer/',import.meta.url))
mkdirSync(directory,{recursive:true})
const filename=`host-capability-${randomUUID()}.txt`,path=directory+filename
writeFileSync(path,'before-layout\n')
const start=await fetch(url+'/start',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({provider,model,
  task:'只依据当前初始图，用一句话描述一个可见物体的颜色，然后结束本轮。不部署子代理，不编辑文件。',
  continueTask:`现在继续当前会话中的文件工作。请实际读取文件 ${path}，然后使用当前可用的文件或终端工具，将其内容精确改成 after-layout-edit-confirmed（末尾可有换行）。不要部署子代理或新开会话；完成后简短回复。`,
})}).then(r=>r.json())
assert.ok(start.runId,JSON.stringify(start));console.log('DSH_HOST_TOOLS_RUN '+start.runId)
const deadline=Date.now()+4*60*1000
let result
while(Date.now()<deadline){
  result=await fetch(url+'/run/'+start.runId).then(r=>r.json())
  if(result.state==='failed')throw new Error(result.error)
  if(result.state==='completed')break
  await new Promise(resolve=>setTimeout(resolve,1500))
}
assert.equal(result.state,'completed')
const {before,after,continued}=result.capabilities
const childOnly=['layout_observer_checkpoint','layout_observer_report']
assert.deepEqual(after.commands,before.commands,'slash commands changed after camera attachment')
assert.deepEqual(after.tools,before.tools.filter(name=>!childOnly.includes(name)),'original host tools were removed')
assert.deepEqual(continued.tools,after.tools,'tools were not retained across turns in the same chat')
assert.ok(result.tools.some(name=>!name.startsWith('layout_')),'the host did not execute an original tool')
assert.ok(result.requests.every(request=>request.sessionId===result.sessionId),'file work was handed to another chat')
assert.equal(readFileSync(path,'utf8').trim(),'after-layout-edit-confirmed','the file was not actually edited')
writeFileSync(directory+'dsh-host-tools-verified.json',JSON.stringify(result,null,2))
console.log('DSH_HOST_TOOLS_PASSED '+JSON.stringify({runId:start.runId,sessionId:result.sessionId,commands:after.commands.length,tools:after.tools.length,requests:result.requests.length,file:path}))
