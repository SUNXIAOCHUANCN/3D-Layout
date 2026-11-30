import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
const root=fileURLToPath(new URL('../../../',import.meta.url))
const transport=new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('../packages/mcp-server/index.mjs',import.meta.url))],env:{...process.env,LAYOUT_ROOT:root+'/.data/visual-observer-demo',LAYOUT_SCENE_URL:'http://127.0.0.1:5183',LAYOUT_OBSERVER_SESSION:'mcp-smoke-'+crypto.randomUUID()}})
const client=new Client({name:'observation-smoke',version:'0.1.0'})
try{
  await client.connect(transport)
  const list=await client.listTools();assert.equal(list.tools.length,4)
  const result=await client.callTool({name:'layout_scene_attach',arguments:{}})
  assert.ok(!result.isError,JSON.stringify(result));assert.ok(result.content.some(b=>b.type==='image' && b.data.length>1000))
  const attack=await client.callTool({name:'layout_camera_control',arguments:{action:'turn_right',observerId:'somebody-else'}})
  assert.equal(attack.isError,true)
  console.log('MCP_SMOKE_PASSED: image content and identity parameter rejection')
}finally{await client.close()}
