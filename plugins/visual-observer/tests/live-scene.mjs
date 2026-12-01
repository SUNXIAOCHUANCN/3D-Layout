import {spawn} from 'node:child_process'
import {mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'
const layoutRoot=fileURLToPath(new URL('../../../',import.meta.url))
const root=resolve(layoutRoot,'.data','visual-observer-demo'),artifacts=resolve(layoutRoot,'artifacts','visual-observer')
mkdirSync(join(root,'scenes','observation-room'),{recursive:true});mkdirSync(join(root,'assets'),{recursive:true});mkdirSync(artifacts,{recursive:true})
const models={floor:{w:20,h:0.2,d:16,color:'#c6bdab'},red:{w:3,h:3,d:2,color:'#d66853'},blue:{w:2,h:2,d:3,color:'#6a9bb3'},yellow:{w:2,h:1,d:2,color:'#cfb46c'}}
writeFileSync(join(root,'assets','model-catalog.json'),JSON.stringify({models:Object.fromEntries(Object.entries(models).map(([name,size])=>['models/'+name,{id:name,name,dimensions:size,color:size.color,source:{type:'primitive',shape:'box'}}]))}))
writeFileSync(join(root,'scenes','observation-room','scene.json'),JSON.stringify({meta:{id:'observation-room',name:'视觉观察验证场景',version:1,unit:'m',up:'+Y'},environment:{background:'#242b30',sunIntensity:2},cameras:[],assets:Object.keys(models).map((name,i)=>({id:name,ref:'models/'+name,transform:{position:([[0,-0.2,0],[-3,0,0],[3,0,0],[0,0,-4]])[i],rotation:[0,0,0]}}))}))
process.env.LAYOUT_ROOT=root
const {createServer}=await import('../../../src/node_modules/vite/dist/node/index.js')
const vite=await createServer({root:resolve(layoutRoot,'src'),configFile:resolve(layoutRoot,'src','vite.config.ts'),server:{host:'127.0.0.1',port:5183,strictPort:true,open:false}})
await vite.listen()
const browserPath=process.env.LAYOUT_BROWSER??'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
assert.ok(existsSync(browserPath),'缺少测试浏览器')
const browser=spawn(browserPath,['--headless=new','--no-first-run','--no-default-browser-check','--disable-extensions','--disable-sync','--disable-background-networking','--disable-gpu-sandbox','--use-angle=swiftshader','--enable-unsafe-swiftshader','--remote-debugging-port=9343',`--user-data-dir=${join(root,'browser-profile')}`,'--window-size=1440,1000','http://127.0.0.1:5183/?scene=observation-room&editor=0'],{windowsHide:true,stdio:'ignore'})
let ws,ready=false
try {
const until=async(fn,timeout=45000)=>{const end=Date.now()+timeout;while(Date.now()<end){try{const value=await fn();if(value)return value}catch{}await new Promise(r=>setTimeout(r,100))}throw new Error('等待场景超时')}
const target=await until(async()=>{const targets=await fetch('http://127.0.0.1:9343/json').then(r=>r.json());return targets.find(t=>t.url.includes(':5183'))})
ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r,{once:true}))
let sequence=0;const pending=new Map();ws.addEventListener('message',e=>{const message=JSON.parse(e.data);const call=pending.get(message.id);if(call){pending.delete(message.id);message.error?call.reject(Error(message.error.message)):call.resolve(message.result)}})
const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(new Error('浏览器命令超时：'+method))},15000);pending.set(id,{resolve:value=>{clearTimeout(timer);resolve(value)},reject:error=>{clearTimeout(timer);reject(error)}});ws.send(JSON.stringify({id,method,params}))})
const evaluate=async(expression)=>{const value=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(value.exceptionDetails)throw new Error(value.exceptionDetails.exception?.description);return value.result.value}
const browserErrors=[]
ws.addEventListener('message',event=>{const value=JSON.parse(event.data);if(value.method==='Runtime.exceptionThrown')browserErrors.push(value.params.exceptionDetails.exception?.description??value.params.exceptionDetails.text)})
await send('Runtime.enable')
await until(async()=>{const s=await fetch('http://127.0.0.1:5183/api/visual-observer/status').then(r=>r.json());return s.renderer.online})
await evaluate(`(async()=>{window.observerStore=(await import('/modules/visual-observer/store.ts')).useVisualObserver;window.layoutEngine=window.__engine})()`)
const pose=()=>evaluate('window.layoutEngine.readViewport()')
let cameraBefore=await pose()
assert.equal(await evaluate('window.observerStore.getState().follow'),null,'startup must allow free browsing even with restored observers')
const token=readFileSync(join(root,'.data','visual-observer','control-token'),'utf8').trim()
const call=async(sessionId,operation,args={},requestId=crypto.randomUUID())=>{
  const response=await fetch('http://127.0.0.1:5183/api/visual-observer/control',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},body:JSON.stringify({sessionId,operation,args,requestId})})
  const result=await response.json();if(!response.ok)throw new Error(JSON.stringify(result));return result.data
}
const leadSession='browser-probe-'+crypto.randomUUID(),initial=await call(leadSession,'scene.attach',{label:'浏览器管理测试'})
await until(()=>evaluate(`window.observerStore.getState().snapshot.observers.some(o=>o.observerId===${JSON.stringify(initial.observerId)})`))
assert.equal(await evaluate('window.observerStore.getState().follow'),null,'attaching an agent must not take over the viewport')
assert.deepEqual((await pose()).position,cameraBefore.position)
const wheel=async()=>{
  await evaluate(`document.querySelector('canvas').dispatchEvent(new WheelEvent('wheel',{deltaY:-100,bubbles:true,cancelable:true}))`)
}
await wheel()
await until(async()=>JSON.stringify((await pose()).position)!==JSON.stringify(cameraBefore.position))
cameraBefore=await pose()
writeFileSync(join(artifacts,'birdseye.jpg'),Buffer.from(initial.image.split(',')[1],'base64'))
const prepared=await call(leadSession,'observer.prepare',{frameId:initial.frameId,point:[0.5,0.5],task:'浏览器测试观察',label:'测试局部观察者',childSessionId:'browser-child-'+crypto.randomUUID()})
await call(leadSession,'observer.activate',{observerId:prepared.observer.observerId})
const moved=await call(prepared.observer.hostSessionId,'camera.control',{action:'turn_right',amount:15})
assert.notEqual(moved.image,prepared.frame.image)
const current=await fetch('http://127.0.0.1:5183/api/visual-observer/status').then(r=>r.json())
assert.deepEqual(current.observers.find(o=>o.hostSessionId===leadSession).camera,initial.camera)
const row=id=>`document.querySelector('[data-observer-id="${id}"]')`
const group=`${row(initial.observerId)}.closest('.observer-group')`
const click=async(scope,label)=>evaluate(`(()=>{const button=[...(${scope}).querySelectorAll('button')].find(b=>b.textContent===${JSON.stringify(label)});if(!button || button.disabled)throw new Error('按钮不可用：'+${JSON.stringify(label)});button.click()})()`)
await until(()=>evaluate(`Boolean(${row(prepared.observer.observerId)})`))
assert.ok(await evaluate(`${row(prepared.observer.observerId)}.getBoundingClientRect().height>70`),'large observer lists must scroll without compressing rows')
await click(row(initial.observerId),'跟随')
await until(async()=>evaluate('Boolean(document.querySelector(".observation-badge"))'))
const frame=await send('Page.captureScreenshot',{format:'png'});writeFileSync(join(artifacts,'browser-follow.png'),Buffer.from(frame.data,'base64'))
const rect=await evaluate('document.querySelector("canvas").getBoundingClientRect().toJSON()');assert.ok(Math.abs(rect.width/rect.height-4/3)<0.02,'跟随视口必须与模型图保持相同比例')
await click('document.querySelector(".visual-observer-panel")','自由浏览')
await until(()=>evaluate('!document.querySelector(".observation-badge")'))
const restored=await pose()
cameraBefore.position.forEach((value,i)=>assert.ok(Math.abs(value-restored.position[i])<1e-5,'free browsing restores the original camera'))
await wheel()
await until(async()=>JSON.stringify((await pose()).position)!==JSON.stringify(restored.position))
await click(row(prepared.observer.observerId),'隐藏标记')
assert.ok(await evaluate(`window.observerStore.getState().hiddenIds.includes(${JSON.stringify(prepared.observer.observerId)})`))
assert.equal((await fetch('http://127.0.0.1:5183/api/visual-observer/status').then(r=>r.json())).observers.find(o=>o.observerId===prepared.observer.observerId).state,'running','hiding must not pause native work')
await click(group,'隐藏本组')
assert.ok(await evaluate(`window.observerStore.getState().hiddenIds.includes(${JSON.stringify(initial.observerId)})`))
await click(group,'显示本组')
await evaluate(`(()=>{const input=document.querySelector('[aria-label="搜索观察者"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'浏览器测试观察');input.dispatchEvent(new Event('input',{bubbles:true}))})()`)
await until(()=>evaluate(`!${row(initial.observerId)} && Boolean(${row(prepared.observer.observerId)})`))
await evaluate(`(()=>{const input=document.querySelector('[aria-label="搜索观察者"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'');input.dispatchEvent(new Event('input',{bubbles:true}))})()`)
await until(()=>evaluate(`Boolean(${row(initial.observerId)})`))
await evaluate(`${group}.querySelector('.observer-group-toggle').click()`)
await until(()=>evaluate(`!${row(initial.observerId)}`))
await evaluate(`document.querySelector('[aria-label="调查 ${leadSession.slice(-8)}"] .observer-group-toggle').click()`)
await until(()=>evaluate(`Boolean(${row(initial.observerId)})`))
await click(row(prepared.observer.observerId),'暂停')
await until(()=>evaluate(`${row(prepared.observer.observerId)}.textContent.includes('已暂停')`))
await click(row(prepared.observer.observerId),'隐藏标记')
await click(row(initial.observerId),'跟随')
await evaluate('window.beforeObserverReload=true')
await send('Page.reload',{ignoreCache:true})
await until(()=>evaluate('!window.beforeObserverReload && document.readyState==="complete" && Boolean(document.querySelector(".visual-observer-panel"))'))
await until(()=>evaluate('window.__engine?.observationBounds()?.count===4'))
await until(()=>evaluate(`Boolean(${row(initial.observerId)})`))
assert.equal(await evaluate('Boolean(document.querySelector(".observation-badge"))'),false,'refresh must restore free browsing')
assert.ok(await evaluate(`${row(prepared.observer.observerId)}.textContent.includes('标记隐藏')`),'hidden markers persist on refresh')
await click(group,'移除本组')
await click('document.querySelector(".observer-confirm")','确认移除')
await until(()=>evaluate(`!${row(initial.observerId)} && !${row(prepared.observer.observerId)}`))
await evaluate(`document.querySelector('.observer-options input').click()`)
await until(()=>evaluate(`Boolean(${row(initial.observerId)}) && ${row(prepared.observer.observerId)}.textContent.includes('已移除')`))
const managed=await send('Page.captureScreenshot',{format:'png'});writeFileSync(join(artifacts,'browser-management.png'),Buffer.from(managed.data,'base64'))
// The browser client marker and same-origin checks also protect the new management endpoint.
const denied=await fetch('http://127.0.0.1:5183/api/visual-observer/manage',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({observerId:initial.observerId,action:'remove'})})
assert.equal(denied.status,403)
const crossOrigin=await fetch('http://127.0.0.1:5183/api/visual-observer/manage',{method:'POST',headers:{'Content-Type':'application/json','X-Layout-Client':'1',Origin:'http://untrusted.invalid'},body:JSON.stringify({observerId:initial.observerId,action:'remove'})})
assert.equal(crossOrigin.status,403)
writeFileSync(join(artifacts,'live.json'),JSON.stringify({layoutRoot,sceneRoot:root,sceneUrl:'http://127.0.0.1:5183',browserUrl:'http://127.0.0.1:5183/?scene=observation-room&editor=0',devtools:'http://127.0.0.1:9343',browserChecks:'passed'},null,2))
console.log('LIVE_SCENE_READY '+JSON.stringify({sceneRoot:root,sceneUrl:'http://127.0.0.1:5183',checks:'default free browsing, camera restoration, explicit follow aspect, group management, search, marker visibility persistence, pause/remove, management authorization'}))
assert.deepEqual(browserErrors,[],'browser must not report uncaught runtime errors')
const close=async()=>{ws.close();browser.kill();await vite.close();process.exit(0)}
process.on('SIGINT',()=>void close());process.on('SIGTERM',()=>void close())
ready=true
} finally {
  if(!ready || process.argv.includes('--once')){
    if(ws?.readyState===WebSocket.OPEN)ws.send(JSON.stringify({id:999999,method:'Browser.close'}))
    await new Promise(resolve=>{const timer=setTimeout(resolve,2000);browser.once('exit',()=>{clearTimeout(timer);resolve()})})
    ws?.close();browser.kill();await vite.close()
  }
}
