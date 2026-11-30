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
const browser=spawn(browserPath,['--headless=new','--no-first-run','--no-default-browser-check','--disable-gpu-sandbox','--use-angle=swiftshader','--enable-unsafe-swiftshader','--remote-debugging-port=9343',`--user-data-dir=${join(root,'browser-profile')}`,'--window-size=1440,1000','http://127.0.0.1:5183/?scene=observation-room&editor=0'],{windowsHide:true,stdio:'ignore'})
const until=async(fn,timeout=45000)=>{const end=Date.now()+timeout;while(Date.now()<end){try{const value=await fn();if(value)return value}catch{}await new Promise(r=>setTimeout(r,100))}throw new Error('等待场景超时')}
const target=await until(async()=>{const targets=await fetch('http://127.0.0.1:9343/json').then(r=>r.json());return targets.find(t=>t.url.includes(':5183'))})
const ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise(r=>ws.addEventListener('open',r,{once:true}))
let sequence=0;const pending=new Map();ws.addEventListener('message',e=>{const message=JSON.parse(e.data);const call=pending.get(message.id);if(call){pending.delete(message.id);message.error?call.reject(Error(message.error.message)):call.resolve(message.result)}})
const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++sequence;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}))})
const evaluate=async(expression)=>{const value=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(value.exceptionDetails)throw new Error(value.exceptionDetails.exception?.description);return value.result.value}
await until(async()=>{const s=await fetch('http://127.0.0.1:5183/api/visual-observer/status').then(r=>r.json());return s.renderer.online})
const token=readFileSync(join(root,'.data','visual-observer','control-token'),'utf8').trim()
const call=async(sessionId,operation,args={},requestId=crypto.randomUUID())=>{
  const response=await fetch('http://127.0.0.1:5183/api/visual-observer/control',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},body:JSON.stringify({sessionId,operation,args,requestId})})
  const result=await response.json();if(!response.ok)throw new Error(JSON.stringify(result));return result.data
}
const leadSession='browser-probe-'+crypto.randomUUID(),initial=await call(leadSession,'scene.attach')
writeFileSync(join(artifacts,'birdseye.jpg'),Buffer.from(initial.image.split(',')[1],'base64'))
const prepared=await call(leadSession,'observer.prepare',{frameId:initial.frameId,point:[0.5,0.5],task:'浏览器测试观察',childSessionId:'browser-child-'+crypto.randomUUID()})
await call(leadSession,'observer.activate',{observerId:prepared.observer.observerId})
const moved=await call(prepared.observer.hostSessionId,'camera.control',{action:'turn_right',amount:15})
assert.notEqual(moved.image,prepared.frame.image)
const current=await fetch('http://127.0.0.1:5183/api/visual-observer/status').then(r=>r.json())
assert.deepEqual(current.observers.find(o=>o.hostSessionId===leadSession).camera,initial.camera)
await until(async()=>evaluate('Boolean(document.querySelector(".observation-badge"))'))
const frame=await send('Page.captureScreenshot',{format:'png'});writeFileSync(join(artifacts,'browser-follow.png'),Buffer.from(frame.data,'base64'))
const rect=await evaluate('document.querySelector("canvas").getBoundingClientRect().toJSON()');assert.ok(Math.abs(rect.width/rect.height-4/3)<0.02,'跟随视口必须与模型图保持相同比例')
await call(leadSession,'observer.remove',{observerId:prepared.observer.observerId})
writeFileSync(join(artifacts,'live.json'),JSON.stringify({layoutRoot,sceneRoot:root,sceneUrl:'http://127.0.0.1:5183',browserUrl:'http://127.0.0.1:5183/?scene=observation-room&editor=0',devtools:'http://127.0.0.1:9343',browserChecks:'passed'},null,2))
console.log('LIVE_SCENE_READY '+JSON.stringify({sceneRoot:root,sceneUrl:'http://127.0.0.1:5183',checks:'camera isolation, real rendering, follow aspect'}))
const close=async()=>{ws.close();browser.kill();await vite.close();process.exit(0)}
process.on('SIGINT',()=>void close());process.on('SIGTERM',()=>void close())
