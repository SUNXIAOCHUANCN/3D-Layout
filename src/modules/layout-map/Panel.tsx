import { useEffect, useState } from 'react'
import { worldToUv } from '../../../packages/layout-map-camera/index.mjs'
import { useLayoutMap, selectPrimary, agentSessionOf } from './store'
import './panel.css'

/**
 * 用户可见的小地图面板。
 *
 * - 显示模型当前的地图画面（来自 SSE 帧），在上面叠加模型最近一次点选的位置
 * - 点画面 = 让模型把观察镜头飞到那儿（走同一个 map.fly_to，需要控制凭据，
 *   所以这里通过服务端代理：面板自己不带 token）
 * - 鼠标滚轮缩放、拖拽平移，与模型共享同一台地图相机
 * - 「镜头跟随模型」开关：开 = 主视口显示模型镜头并锁住你的拖动；关 = 镜头归你自由控制
 */

type Busy = null | 'open' | 'fit' | 'zoom' | 'fly' | 'follow' | 'home'

export function LayoutMapPanel() {
  const { snapshot, frame, follow, followAgent, error } = useLayoutMap()
  const session = selectPrimary({ snapshot, follow })
  // 跟随永远绑 Agent 会话：跟自己的面板会话没有意义
  const target = agentSessionOf({ snapshot })
  const online = snapshot.renderer.online
  const [busy, setBusy] = useState<Busy>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [picked, setPicked] = useState<{ uv: [number, number]; hit: boolean } | null>(null)

  // 面板打开/场景变化时自动把地图取一张回来，用户一进来就能看到东西
  useEffect(() => {
    if (!online || session || busy) return
    void act('open')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online, session?.sessionId])

  async function act(kind: Busy) {
    setBusy(kind)
    setActionError(null)
    try {
      if (kind === 'open') await post('map.open', { label: '手动地图' })
      else if (kind === 'fit') await post('map.fit')
      else if (kind === 'home') await post('camera.home')
      else if (kind === 'zoom') await post('map.zoom', { factor: 0.6 })
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  /** 面板到服务端：用浏览器会话身份走管理代理，不带 control-token。 */
  async function post(operation: string, args: Record<string, unknown> = {}) {
    const response = await fetch('/api/layout-map/console', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
      body: JSON.stringify({ operation, args }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error?.message ?? '地图操作失败')
    if (result.data?.image) useLayoutMap.getState().setFrame(result.data)
    return result.data
  }

  async function clickMap(event: React.MouseEvent<HTMLDivElement>) {
    if (!online) return
    const rect = event.currentTarget.getBoundingClientRect()
    const uv: [number, number] = [
      Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    ]
    setBusy('fly')
    setActionError(null)
    try {
      const point = await post('map.point', { uv })
      setPicked({ uv, hit: Boolean(point?.hit) })
      await post('map.fly_to', { uv, distance: undefined })
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const mapCamera = session?.mapCamera ?? snapshot.sessions[0]?.mapCamera ?? null
  // 观察镜头位置投影到地图上：必须用**地图**相机换算，pilot 相机没有 center
  const pilotMarker = session && mapCamera
    ? worldToUv(mapCamera, session.pilotCamera.position)
    : null

  return (
    <section className="layout-map-panel" aria-label="场景地图">
      <div className="map-connection">
        <span className={online ? 'map-online' : ''} />
        {online ? '场景已连接' : '等待场景渲染'}
        <small>{session ? `会话 ${session.sessionId.slice(-6)}` : '尚未打开地图'}</small>
      </div>

      <div className="map-actions">
        <button className="btn" disabled={!online || busy !== null} onClick={() => void act('open')}>打开地图</button>
        <button className="btn" disabled={!session || busy !== null} onClick={() => void act('fit')}>整场景</button>
        <button className="btn" disabled={!session || busy !== null} onClick={() => void act('zoom')}>放大</button>
        <button className="btn" disabled={!session || busy !== null} onClick={() => void act('home')}>镜头归位</button>
      </div>

      <div className="map-stage" aria-label="俯视地图，点击可让镜头前往该位置">
        {frame?.kind === 'map' ? (
          <div className="map-image-wrap" onClick={e => void clickMap(e)} role="button" tabIndex={0}
            onKeyDown={e => { if (e.key === 'Enter' && e.currentTarget === e.target) void act('open') }}>
            <img className="map-image" src={frame.image} alt="场景俯视图" draggable={false} />
            {/* 标记：本轮最近一次点选。地图帧的 uv 与这张图同一取景才有意义 */}
            {picked && (
              <span className={`map-pin${picked.hit ? ' is-hit' : ''}`}
                style={{ left: `${picked.uv[0] * 100}%`, top: `${picked.uv[1] * 100}%` }}
                title={picked.hit ? '命中资产' : '空地（按地面高度定位）'} />
            )}
            {pilotMarker && pilotMarker[0] >= 0 && pilotMarker[0] <= 1 && pilotMarker[1] >= 0 && pilotMarker[1] <= 1 && (
              <span className="map-camera-dot" style={{ left: `${pilotMarker[0] * 100}%`, top: `${pilotMarker[1] * 100}%` }}
                title="模型观察镜头位置" />
            )}
            {busy === 'fly' && <span className="map-busy">镜头前往中…</span>}
          </div>
        ) : frame?.kind === 'pilot' ? (
          <div className="map-pilot-wrap">
            <img className="map-image" src={frame.image} alt="观察镜头画面" draggable={false} />
            <span className="map-pilot-tag">观察镜头</span>
          </div>
        ) : (
          <div className="map-empty">{online ? '地图还没有画面，点「打开地图」' : '启动 3D-Layout 并打开场景后可用'}</div>
        )}
      </div>

      <p className="map-help">
        点地图任意位置 → 模型观察镜头飞过去。金色标记为命中资产，灰色为地面落点。
      </p>

      <div className="map-follow">
        <button className={`switch${followAgent ? ' on' : ''}`} role="switch" aria-checked={followAgent}
          aria-label="镜头跟随模型" disabled={!target && !followAgent}
          title={target ? '开启后主视口锁定为模型观察镜头；关闭后由你自由拖动' : '模型还没有打开地图，暂无可跟随的镜头'}
          onClick={() => useLayoutMap.getState().setFollowAgent(!followAgent)} />
        <div className="map-follow-text">
          <span className="map-follow-title">镜头跟随模型</span>
          <span>{followAgent ? '主视口正在显示模型镜头，你的拖动已暂停' : '镜头由你自由控制'}</span>
        </div>
      </div>

      {(actionError || error) && <p role="status" className="map-error">{actionError ?? error}</p>}
      {busy && busy !== 'fly' && <p className="map-help" role="status">正在更新地图…</p>}
    </section>
  )
}
