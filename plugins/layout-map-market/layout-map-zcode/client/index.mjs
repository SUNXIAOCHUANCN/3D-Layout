/**
 * layout-map 场景客户端。
 *
 * 只连本机 3D-Layout。凭据默认从 <LAYOUT_ROOT>/.data/layout-map/control-token 读，
 * 也可用 LAYOUT_MAP_TOKEN 或 --token 覆盖。
 *
 * 与 plugins/visual-observer/packages/scene-client 的差别：
 *   那套连 /api/visual-observer/control（子观察者模型）；
 *   这套连 /api/layout-map/control（地图 + 单镜头模型）。两条链路互不影响。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export class MapClient {
  constructor({ url = 'http://localhost:5173', layoutRoot, token } = {}) {
    const endpoint = new URL(url)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) {
      throw new Error('地图插件首版只允许连接本机地址')
    }
    this.url = url.replace(/\/$/, '')
    this.token = token ?? process.env.LAYOUT_MAP_TOKEN ?? this.readToken(layoutRoot)
  }

  readToken(layoutRoot) {
    if (!layoutRoot) throw new Error('需要 LAYOUT_ROOT 或 LAYOUT_MAP_TOKEN 才能连接地图服务')
    return readFileSync(join(layoutRoot, '.data', 'layout-map', 'control-token'), 'utf8').trim()
  }

  async call(sessionId, operation, args = {}, { requestId = randomUUID(), signal } = {}) {
    const response = await fetch(this.url + '/api/layout-map/control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ sessionId, operation, args, requestId }),
      signal,
    })
    let result
    try { result = await response.json() }
    catch { throw new Error(`地图服务返回非 JSON（HTTP ${response.status}）`) }
    if (!response.ok) {
      const error = new Error(result.error?.message ?? '地图服务请求失败')
      error.code = result.error?.code
      error.status = response.status
      throw error
    }
    return result.data
  }

  async status() {
    const response = await fetch(this.url + '/api/layout-map/status')
    if (!response.ok) throw new Error('地图服务离线')
    return response.json()
  }
}
