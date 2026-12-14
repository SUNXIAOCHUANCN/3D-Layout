/**
 * 真实联调：起一个带地图 API 的 HTTP 服务，模拟浏览器渲染页面，
 * 然后用 MCP 协议（真的 STDIO）调用插件工具，确认模型拿到的是图片而不是文字路径。
 *
 * 跑法：node plugins/layout-map-market/layout-map-zcode/tests/live.mjs
 * 需要先 npm install（MCP SDK），否则跳过 MCP 部分只跑 HTTP。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLayoutMapApi } from '../../../../server/layout-map/service.mjs'

const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wEB9dFLYwAAAABJRU5ErkJggg=='
const BOUNDS = { min: [-150, 0, -80], max: [150, 30, 80] }
const pluginRoot = fileURLToPath(new URL('..', import.meta.url))

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'layout-map-live-'))
  const api = createLayoutMapApi(root, { timeout: 5000 })
  const server = createServer((req, res) => { if (api.handle(req, res)) return; res.statusCode = 404; res.end() })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  const token = api.service.controlToken
  console.log(`服务已启动 ${base}`)

  // ── 模拟浏览器渲染页面 ──────────────────────────────────────
  const reg = await fetch(base + '/api/layout-map/renderer/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
    body: JSON.stringify({ owner: 'live', scene: { sceneId: 'thecity', sceneEpoch: 'e', sceneRevision: 1, bounds: BOUNDS } }),
  })
  const { token: renderToken } = await reg.json()
  let stop = false
  const kinds = []
  void (async () => {
    while (!stop) {
      const p = await fetch(base + '/api/layout-map/renderer/poll', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
        body: JSON.stringify({ token: renderToken }),
      })
      const { commands } = await p.json()
      for (const c of commands) {
        kinds.push(c.kind)
        const data = c.kind === 'pick'
          ? { assetId: 'bld-7', point: [c.camera.center[0], 6, c.camera.center[1]], distance: 9 }
          : { image: PIXEL, width: c.width, height: c.height }
        await fetch(base + '/api/layout-map/renderer/reply', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Layout-Client': '1' },
          body: JSON.stringify({ token: renderToken, commandId: c.commandId, sceneEpoch: 'e', sceneRevision: 1, data }),
        })
      }
      await new Promise(r => setTimeout(r, 8))
    }
  })()

  // ── 走 MCP STDIO ────────────────────────────────────────────
  let mcp
  try {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
    mcp = new Client({ name: 'live-test', version: '0.0.1' }, { capabilities: {} })
    await mcp.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(pluginRoot, 'mcp', 'server.mjs')],
      env: { ...process.env, LAYOUT_ROOT: root, LAYOUT_SCENE_URL: base, LAYOUT_MAP_SESSION: 'live' },
      stderr: 'pipe',
    }))

    const { tools } = await mcp.listTools()
    console.log(`MCP 工具数：${tools.length}`)
    assert.ok(tools.length >= 9, '工具数不足')
    const names = tools.map(t => t.name)
    for (const need of ['layout_map_open', 'layout_map_zoom', 'layout_map_pan', 'layout_map_point', 'layout_map_fly_to', 'layout_camera_control', 'layout_camera_home']) {
      assert.ok(names.includes(need), `缺少工具 ${need}`)
    }

    const opened = await mcp.callTool({ name: 'layout_map_open', arguments: { label: '联调' } })
    assert.ok(!opened.isError, JSON.stringify(opened.content))
    const imageBlock = opened.content.find(c => c.type === 'image')
    assert.ok(imageBlock, 'map_open 必须返回图片内容块，不能只给路径')
    console.log(`map_open → 图片 ${imageBlock.mimeType} ${imageBlock.data.length} base64 字符`)

    const zoomed = await mcp.callTool({ name: 'layout_map_zoom', arguments: { factor: 0.5, anchorUv: [0.5, 0.5] } })
    assert.ok(!zoomed.isError)

    const point = await mcp.callTool({ name: 'layout_map_point', arguments: { uv: [0.5, 0.5] } })
    const pointData = JSON.parse(point.content[0].text)
    assert.equal(pointData.assetId, 'bld-7')

    const flown = await mcp.callTool({ name: 'layout_map_fly_to', arguments: { uv: [0.5, 0.5], distance: 35 } })
    assert.ok(flown.content.some(c => c.type === 'image'), 'fly_to 必须返回镜头画面')

    const turned = await mcp.callTool({ name: 'layout_camera_control', arguments: { action: 'turn_right', amount: 20 } })
    assert.ok(!turned.isError)

    // 不存在的参数必须被挡
    const bad = await mcp.callTool({ name: 'layout_map_zoom', arguments: { factor: 0.5, nonsense: 1 } })
    assert.equal(bad.isError, true)

    await mcp.close()
    console.log(`渲染命令序列：${kinds.join(' → ')}`)
    assert.ok(kinds.includes('pick'), '地图点选要真的走 pick 命令')
  } catch (e) {
    if (e.code === 'ERR_MODULE_NOT_FOUND') {
      console.log('未安装 @modelcontextprotocol/sdk，跳过 MCP 段（HTTP 段已通过）')
    } else throw e
  }

  stop = true
  api.close()
  await new Promise(r => server.close(r))
  rmSync(root, { recursive: true, force: true })
  console.log('\n联调通过')
}

main().catch(e => { console.error('联调失败：', e); process.exit(1) })
