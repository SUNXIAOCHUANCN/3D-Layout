#!/usr/bin/env node
import {Server} from '@modelcontextprotocol/sdk/server/index.js'
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js'
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js'
import {SceneClient} from '../scene-client/index.mjs'
const session=process.env.LAYOUT_OBSERVER_SESSION
if(!session)throw new Error('需要由受信任宿主设置 LAYOUT_OBSERVER_SESSION；MCP 连接不能自动代表 Agent 会话')
const client=new SceneClient({url:process.env.LAYOUT_SCENE_URL,layoutRoot:process.env.LAYOUT_ROOT})
const tools=[
  {name:'layout_scene_attach',operation:'scene.attach',description:'将受信任宿主指定的会话连接到主镜头，并获取鸟瞰图。',properties:{}},
  {name:'layout_camera_observe',operation:'camera.observe',description:'获取当前会话专属镜头的新图。',properties:{quality:{type:'string',enum:['navigation','evidence']}}},
  {name:'layout_camera_control',operation:'camera.control',description:'操作自己镜头并直接获得新图。不能指定其他会话身份或相机 ID。',properties:{action:{type:'string',enum:['pan_left','pan_right','pan_up','pan_down','turn_left','turn_right','turn_up','turn_down','zoom_in','zoom_out','zoom_to']},amount:{type:'number'},frameId:{type:'string'},point:{type:'array',items:{type:'number'},minItems:2,maxItems:2}}},
  {name:'layout_evidence_get',operation:'evidence.get',description:'获取当前调查的证据原图。',properties:{frameId:{type:'string'}}},
]
const server=new Server({name:'3d-layout-observation',version:'0.1.0'},{capabilities:{tools:{}},instructions:'这里只提供场景工具。创建原生视觉 Subagent 需要宿主适配器；不能将创建相机等同于部署子代理。'})
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:tools.map(({name,description,properties})=>({name,description,inputSchema:{type:'object',properties,additionalProperties:false}}))}))
server.setRequestHandler(CallToolRequestSchema,async request=>{
  try{
    const tool=tools.find(t=>t.name===request.params.name);if(!tool)throw new Error('未知观察工具')
    const args=request.params.arguments??{};for(const key of Object.keys(args))if(!(key in tool.properties))throw new Error('不允许的参数：'+key)
    const result=await client.call(session,tool.operation,args),{image,...metadata}=result
    const content=[{type:'text',text:JSON.stringify(metadata)}]
    if(image){const match=image.match(/^data:(image\/\w+);base64,(.+)$/s);if(!match)throw new Error('无效图片');content.push({type:'image',mimeType:match[1],data:match[2]})}
    return {content}
  }catch(error){return {isError:true,content:[{type:'text',text:JSON.stringify({code:error.code??'INVALID_ARGUMENT',message:error.message})}]}}
})
await server.connect(new StdioServerTransport())
