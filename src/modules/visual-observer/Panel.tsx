import { useVisualObserver } from './store'
import './panel.css'

const labels:Record<string,string>={preparing:'部署中',running:'观察中',ready:'待命',paused:'已暂停',failed:'失败',recovering:'待恢复',removed:'已移除'}
export function VisualObserverPanel() {
  const {snapshot,follow,error,setFollow}=useVisualObserver()
  const observers=snapshot.observers.filter(o=>o.state!=='removed')
  return <section className="visual-observer-panel" aria-label="视觉观察者">
    <div className="observer-connection"><span className={snapshot.renderer.online?'observer-online':''}/>{snapshot.renderer.online?'场景已连接':'等待场景渲染'}<small>{observers.length} 个镜头</small></div>
    <p className="observer-help">在 DSH 启动场景调查。每个观察者拥有独立会话和专属镜头。</p>
    <button className="btn" aria-pressed={follow===null} onClick={()=>setFollow(null)}>自由浏览</button>
    <div className="observer-list">{observers.map(o=><button key={o.observerId} className="observer-row" aria-pressed={follow===o.observerId || follow==='lead' && o.role==='lead'} onClick={()=>setFollow(o.observerId)}>
      <span className="observer-role">{o.role==='lead'?'主':'观'}</span><span className="observer-name"><strong>{o.label}</strong><small>{labels[o.state]??o.state} · 镜头 {o.cameraRevision}</small></span><span className="observer-arrow">↗</span>
    </button>)}</div>
    {!observers.length && <div className="observer-empty">等待主 Agent 连接鸟瞰镜头</div>}
    {error && <p role="status" className="observer-error">{error}</p>}
  </section>
}
export function ObservationBadge() {
  const {snapshot,follow}=useVisualObserver()
  const observer=[...snapshot.observers].reverse().find(o=>o.state!=='removed' && (follow==='lead'?o.role==='lead':o.observerId===follow))
  if(!observer)return null
  return <div className="observation-badge"><strong>{observer.label}</strong><span>{labels[observer.state]??observer.state}</span><small>最近观察 · {observer.frameId?.slice(-8)??'等待图片'}</small></div>
}
