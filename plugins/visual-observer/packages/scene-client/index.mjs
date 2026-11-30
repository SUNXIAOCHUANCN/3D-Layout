import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export class SceneClient {
  constructor({url='http://127.0.0.1:5173',layoutRoot,token}={}) {
    const endpoint=new URL(url)
    if(!['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname))throw new Error('观察服务首版只连接本机地址')
    this.url=url.replace(/\/$/,'');this.token=token??readFileSync(join(layoutRoot,'.data','visual-observer','control-token'),'utf8').trim()
  }
  async call(sessionId,operation,args={}, {requestId=randomUUID(),signal}={}) {
    const response=await fetch(this.url+'/api/visual-observer/control',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${this.token}`},body:JSON.stringify({sessionId,operation,args,requestId}),signal})
    const result=await response.json()
    if(!response.ok){const error=new Error(result.error?.message??'场景服务请求失败');error.code=result.error?.code;throw error}
    return result.data
  }
  async status(){const r=await fetch(this.url+'/api/visual-observer/status');if(!r.ok)throw new Error('场景服务离线');return r.json()}
}
