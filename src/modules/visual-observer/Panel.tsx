import { useState } from 'react'
import type { Observer, PublicState } from '../../../packages/visual-observer-contracts/index.mjs'
import { useVisualObserver, selectFollowedObserver } from './store'
import './panel.css'

const labels:Record<string,string>={preparing:'部署中',running:'观察中',ready:'待命',paused:'已暂停',failed:'失败',recovering:'待恢复',removed:'已移除',ended:'已结束',waiting_parent:'等待主 Agent'}
export function VisualObserverPanel() {
  const {snapshot,follow,hiddenIds,error,setFollow,setHidden}=useVisualObserver()
  const [query,setQuery]=useState(''),[status,setStatus]=useState('all'),[history,setHistory]=useState(false),[allScenes,setAllScenes]=useState(false)
  const [collapsed,setCollapsed]=useState<Record<string,boolean>>({}),[busy,setBusy]=useState(false),[actionError,setActionError]=useState<string|null>(null)
  const [confirm,setConfirm]=useState<Observer|null>(null)
  const currentScene=snapshot.renderer.scene?.sceneId
  const scoped=snapshot.observers.filter(o=>(allScenes || o.sceneId===currentScene) && (history || o.state!=='removed'))
  const groups=new Map<string,Observer[]>()
  for(const observer of scoped){const group=groups.get(observer.investigationId)??[];group.push(observer);groups.set(observer.investigationId,group)}
  const matches=(o:Observer)=>(status==='all' || (status==='running'?['running','preparing'].includes(o.state):o.state===status)) && `${o.label} ${o.hostSessionId} ${o.task??''} ${o.sceneId}`.toLowerCase().includes(query.trim().toLowerCase())
  const visibleGroups=[...groups].reverse().filter(([,items])=>items.some(matches))
  const active=scoped.filter(o=>!['removed','ended'].includes(o.state))
  async function manage(observer:Observer,action:'pause'|'end'|'remove') {
    setBusy(true);setActionError(null)
    try {
      const response=await fetch('/api/visual-observer/manage',{method:'POST',headers:{'Content-Type':'application/json','X-Layout-Client':'1'},body:JSON.stringify({observerId:observer.observerId,action})})
      const result=await response.json() as {state:PublicState;error?:{message:string}}
      if(!response.ok)throw new Error(result.error?.message??'管理操作失败')
      // State arrives through SSE, which also preserves ordering with newer camera updates.
      setConfirm(null)
    }catch(e){setActionError(e instanceof Error?e.message:String(e))}finally{setBusy(false)}
  }
  return <section className="visual-observer-panel" aria-label="观察者管理">
    <div className="observer-connection"><span className={snapshot.renderer.online?'observer-online':''}/>{snapshot.renderer.online?'场景已连接':'等待场景渲染'}<small>{active.length} 个镜头 · {active.filter(o=>hiddenIds.includes(o.observerId)).length} 个隐藏</small></div>
    <div className="observer-browse"><button className="btn" aria-pressed={follow===null} onClick={()=>setFollow(null)}>自由浏览</button><span>{follow?'正在跟随镜头':'由你控制视角'}</span></div>
    <p className="observer-help">按调查管理独立镜头。隐藏只关闭场景标记；结束会立即停止观察，保留报告和证据。</p>
    <div className="observer-filters">
      <input type="search" aria-label="搜索观察者" placeholder="搜索名称、会话或任务" value={query} onChange={e=>setQuery(e.target.value)}/>
      <select aria-label="观察者状态" value={status} onChange={e=>{setStatus(e.target.value);if(e.target.value==='removed')setHistory(true)}}><option value="all">全部状态</option><option value="running">观察中 / 部署中</option><option value="ready">待命</option><option value="paused">已暂停</option><option value="waiting_parent">等待主 Agent</option><option value="ended">已结束</option><option value="recovering">待恢复</option><option value="failed">失败</option><option value="removed">已移除</option></select>
    </div>
    <div className="observer-options"><label><input type="checkbox" checked={history} onChange={e=>setHistory(e.target.checked)}/>显示已移除</label><label><input type="checkbox" checked={allScenes} onChange={e=>setAllScenes(e.target.checked)}/>所有场景</label></div>
    {confirm && <div className="observer-confirm" role="alert"><p>移除“{confirm.label}”{confirm.role==='lead'?'及本次调查的全部子观察者':''}？已有报告和证据将保留。</p><div className="observer-actions"><button className="btn observer-danger" disabled={busy} onClick={()=>void manage(confirm,'remove')}>确认移除</button><button className="btn" disabled={busy} onClick={()=>setConfirm(null)}>取消</button></div></div>}
    <div className="observer-groups">{visibleGroups.map(([id,items])=>{
      const lead=items.find(o=>o.role==='lead'),live=items.filter(o=>!['removed','ended'].includes(o.state)),hidden=live.length>0 && live.every(o=>hiddenIds.includes(o.observerId)),folded=collapsed[id]??id!==visibleGroups[0]?.[0]
      const rows=items.filter(matches).sort((a,b)=>Number(b.role==='lead')-Number(a.role==='lead'))
      return <section className="observer-group" key={id} aria-label={`调查 ${lead?.hostSessionId.slice(-8)??id.slice(-8)}`}>
        <div className="observer-group-heading"><button className="observer-group-toggle" aria-expanded={!folded} onClick={()=>setCollapsed({...collapsed,[id]:!folded})}><span aria-hidden="true">{folded?'▸':'▾'}</span><span><strong>{lead?.label??'场景调查'}</strong><small>{lead?.sceneId??items[0].sceneId} · 会话 {lead?.hostSessionId.slice(-8)??id.slice(-8)} · {live.length} 个镜头</small></span></button></div>
        {!!live.length && <div className="observer-group-actions observer-actions"><button className="btn" onClick={()=>setHidden(live.map(o=>o.observerId),!hidden)}>{hidden?'显示本组':'隐藏本组'}</button>{lead && <><button className="btn" disabled={busy || live.every(o=>o.state==='paused')} onClick={()=>void manage(lead,'pause')}>暂停本组</button><button className="btn observer-danger" disabled={busy} onClick={()=>setConfirm(lead)}>移除本组</button></>}</div>}
        {!folded && <div className="observer-list">{rows.map(o=><article key={o.observerId} className={`observer-row${follow===o.observerId?' is-following':''}${hiddenIds.includes(o.observerId)?' is-hidden':''}`} data-observer-id={o.observerId}>
          <div className="observer-row-heading"><span className="observer-role">{o.role==='lead'?'主':'观'}</span><span className="observer-name"><strong>{o.label}</strong><small>{labels[o.state]??o.state} · 镜头 {o.cameraRevision}{hiddenIds.includes(o.observerId)?' · 标记隐藏':''}</small></span></div>
          {o.task && <p className="observer-task">{o.task}</p>}
          {!['removed','ended'].includes(o.state) && <div className="observer-actions"><button className="btn" aria-pressed={follow===o.observerId} disabled={!snapshot.renderer.online || o.sceneId!==currentScene} onClick={()=>setFollow(follow===o.observerId?null:o.observerId)}>{follow===o.observerId?'退出跟随':'跟随'}</button><button className="btn" aria-pressed={hiddenIds.includes(o.observerId)} onClick={()=>setHidden([o.observerId],!hiddenIds.includes(o.observerId))}>{hiddenIds.includes(o.observerId)?'显示标记':'隐藏标记'}</button>{o.role==='observer' && <><button className="btn" disabled={busy || o.state==='paused'} onClick={()=>void manage(o,'pause')}>暂停</button><button className="btn observer-danger" disabled={busy} onClick={()=>void manage(o,'end')}>结束</button><button className="btn observer-danger" disabled={busy} onClick={()=>setConfirm(o)}>移除</button></>}</div>}
        </article>)}</div>}
      </section>
    })}</div>
    {!visibleGroups.length && <div className="observer-empty">{scoped.length?'没有符合条件的观察者':allScenes?'暂无观察记录。在 DSH 中使用 /layout 开始调查。':'当前场景暂无观察者，可显示所有场景查看历史调查。'}</div>}
    {(actionError || error) && <p role="status" className="observer-error">{actionError??error}</p>}
    {busy && <p className="observer-help" role="status">正在更新观察任务…</p>}
  </section>
}
export function ObservationBadge() {
  const observer=useVisualObserver(selectFollowedObserver)
  if(!observer)return null
  return <div className="observation-badge"><strong>{observer.label}</strong><span>{labels[observer.state]??observer.state}</span><small>最近观察 · {observer.frameId?.slice(-8)??'等待图片'}</small></div>
}
