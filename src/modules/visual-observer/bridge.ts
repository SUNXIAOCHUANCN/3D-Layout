import { engine } from '../../core/engine'
import { useSceneStore } from '../../core/store'
import { homeCamera } from '../../../packages/visual-camera/index.mjs'
import type { RenderCommand, SceneInfo } from '../../../packages/visual-observer-contracts/index.mjs'
import { useVisualObserver } from './store'

export function startVisualObserverBridge() {
  const owner=crypto.randomUUID(),controller=new AbortController()
  let stopped=false,token='',lastRegister=0,sceneId:string|null=null,epoch='',revision=0,lastSignature='',timer:ReturnType<typeof setTimeout>
  const sceneInfo=():SceneInfo|null=>{
    const state=useSceneStore.getState()
    if(!state.document || state.loading || !engine.readViewport())return null
    if(state.sceneId!==sceneId){sceneId=state.sceneId;epoch=crypto.randomUUID();revision=0;lastSignature=''}
    const signature=JSON.stringify({document:state.document,view:state.view})
    if(signature!==lastSignature){revision++;lastSignature=signature}
    const bounds=engine.observationBounds()
    if(!bounds || bounds.count<state.document.assets.length)return null
    return {sceneId:sceneId!,sceneEpoch:epoch,sceneRevision:revision,home:homeCamera(bounds)}
  }
  async function post<T>(route:string,input:unknown):Promise<T> {
    const response=await fetch('/api/visual-observer/'+route,{method:'POST',headers:{'Content-Type':'application/json','X-Layout-Client':'1'},body:JSON.stringify(input),signal:controller.signal})
    const data=await response.json()
    if(!response.ok)throw new Error(data.error?.message??'观察服务连接失败')
    return data
  }
  async function execute(command:RenderCommand) {
    let data:unknown,error:{code:string;message:string}|undefined
    const current=sceneInfo()
    try {
      if(!current || current.sceneEpoch!==command.scene.sceneEpoch || current.sceneRevision!==command.scene.sceneRevision)throw new Error('SCENE_CHANGED')
      if(command.kind==='pick')data=engine.pickFromCamera(command.camera,command.width,command.height,...command.point!)
      else data={image:engine.captureFromCamera(command.camera,command.width,command.height,{format:'jpeg',quality:0.85}),width:command.width,height:command.height}
      const after=sceneInfo()
      if(after?.sceneEpoch!==current.sceneEpoch || after?.sceneRevision!==current.sceneRevision)throw new Error('SCENE_CHANGED')
    }catch(e){error={code:e instanceof Error && e.message==='SCENE_CHANGED'?'SCENE_CHANGED':'RENDER_FAILED',message:String(e)}}
    const reply={token,commandId:command.commandId,sceneEpoch:current?.sceneEpoch,sceneRevision:current?.sceneRevision,data,error}
    try {await post('renderer/reply',reply)}catch{/* Late replies are rejected after cancellation/lease changes. */}
  }
  async function poll() {
    try {
      const scene=sceneInfo()
      if(scene){
        if(Date.now()-lastRegister>1500){const reply=await post<{token:string}>('renderer/register',{owner,scene});token=reply.token;lastRegister=Date.now()}
        const result=await post<{commands:RenderCommand[]}>('renderer/poll',{token})
        for(const command of result.commands)await execute(command)
        useVisualObserver.setState({error:null})
      }
    }catch(error){if(!stopped)useVisualObserver.setState({error:error instanceof Error?error.message:String(error)});lastRegister=0}
    if(!stopped)timer=setTimeout(()=>void poll(),150)
  }
  const events=new EventSource('/api/visual-observer/events')
  events.onmessage=event=>{const message=JSON.parse(event.data);if(message.state)useVisualObserver.getState().setSnapshot(message.state)}
  events.onerror=()=>{if(!stopped)useVisualObserver.setState({error:'观察服务连接中断，正在重连',follow:null})}
  void poll()
  return ()=>{stopped=true;clearTimeout(timer);controller.abort();events.close()}
}
