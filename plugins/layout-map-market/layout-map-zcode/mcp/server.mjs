#!/usr/bin/env node
/**
 * layout-map MCP 服务器（STDIO）。
 *
 * 给 ZCode 的模型一套「看地图 → 定位 → 飞过去 → 细看」的工具。
 * 所有工具都返回图片内容块，模型必须真的看到画面才能继续判断。
 *
 * 环境变量：
 *   LAYOUT_ROOT        3D-Layout 仓库根（读 .data/layout-map/control-token）
 *   LAYOUT_SCENE_URL   场景服务地址，默认 http://localhost:5173
 *                      （dev 模式 vite 只绑 ::1，standalone 绑 127.0.0.1；localhost 两者都能连）
 *   LAYOUT_MAP_SESSION 会话标识。ZCode 不给 MCP 传会话 ID 时由插件配置固定；
 *                      同一个值 = 共用一台地图相机。
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { MapClient } from '../client/index.mjs'

const session = process.env.LAYOUT_MAP_SESSION || 'zcode'
const client = new MapClient({
  url: process.env.LAYOUT_SCENE_URL || 'http://localhost:5173',
  layoutRoot: process.env.LAYOUT_ROOT,
  token: process.env.LAYOUT_MAP_TOKEN,
})

/**
 * 工具表。operation 对应服务端 execute 的分支；
 * 每个工具都声明 inputSchema，宿主据此校验参数，服务端再校验一次。
 */
const tools = [
  {
    name: 'layout_map_open',
    operation: 'map.open',
    description: '打开场景地图：返回整场景正交俯视图（正方形）。已有地图时重复打开不会重置取景。',
    properties: { label: { type: 'string', description: '这次调查的标签，仅用于面板显示' } },
  },
  {
    name: 'layout_map_zoom',
    operation: 'map.zoom',
    description: '以画面上某点为锚放大或缩小地图。锚点下的世界位置保持不动。factor<1 放大，>1 缩小。想按世界坐标定位请改用 layout_map_focus。',
    properties: {
      factor: { type: 'number', description: '缩放倍率。0.5 放大一倍，2 缩小一半' },
      anchorUv: {
        type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2,
        description: '锚点画面坐标 [u,v]，[0,0] 左上、[1,1] 右下。省略则为画面中心',
      },
    },
  },
  {
    name: 'layout_map_focus',
    operation: 'map.focus',
    description:
      '【首选】用世界坐标定位地图取景：center=[x,z] 是场景真实米数坐标（资产 position / map.point / map.regions 返回的就是它），' +
      'viewHeight 是要看多大范围（米）。两者都可省略（省略=保持当前值），但不能都不给。' +
      '与 zoom 的 anchorUv 不同，世界坐标跨帧稳定，不会因为换了一帧就失效。',
    properties: {
      center: {
        type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2,
        description: '取景中心的世界 XZ 坐标 [x,z]（米），如 [-745, 90]',
      },
      viewHeight: { type: 'number', description: '取景高度（米）。画面这条边覆盖的实地长度，如 250 表示看 250 米宽的范围' },
    },
  },
  {
    name: 'layout_map_regions',
    operation: 'map.regions',
    description:
      '【首选】列出场景里的分区（顶层分组）：名称、世界包围盒、中心 XZ、覆盖所需的 viewHeight、资产件数。' +
      '先调它拿到名字和坐标，再用 layout_map_focus 一把框到位，不用看图猜。',
    properties: {
      namePattern: { type: 'string', description: '可选：按分区名筛选的正则，如 "住宅" 或 "^04"' },
    },
  },
  {
    name: 'layout_map_find_assets',
    operation: 'map.find_assets',
    description:
      '【首选】按名字/引用查资产，返回每个资产的世界坐标与包围盒。适合「找出所有路面件并算连通性」这类几何问题：' +
      '拿到坐标后不必再看图，直接在世界坐标里算。被 limit 截断时 truncated=true，total 是真实总数。',
    properties: {
      namePattern: { type: 'string', description: '按资产名或 ref 匹配的正则，如 "road"、"house"；省略则匹配全部' },
      regionId: { type: 'string', description: '可选：只在某个分区内查（用 layout_map_regions 的 id）' },
      limit: { type: 'number', description: '最多返回多少条，默认 200' },
    },
  },
  {
    name: 'layout_map_pan',
    operation: 'map.pan',
    description: '平移地图取景。du/dv 以屏幕比例为单位的拖动量，正值把画面内容推向左上。',
    properties: {
      du: { type: 'number', description: '水平拖动比例，1 = 整整一屏宽' },
      dv: { type: 'number', description: '垂直拖动比例，1 = 整整一屏高' },
    },
  },
  {
    name: 'layout_map_fit',
    operation: 'map.fit',
    description: '把地图恢复成整场景俯视（含 8% 留白）。',
    properties: {},
  },
  {
    name: 'layout_map_point',
    operation: 'map.point',
    description: '查询地图上某点对应的世界坐标与资产。空地上也会返回地面落点（hit=false）。',
    properties: {
      uv: {
        type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2,
        description: '画面坐标 [u,v]，[0,0] 左上、[1,1] 右下',
      },
    },
  },
  {
    name: 'layout_map_fly_to',
    operation: 'map.fly_to',
    description: '把观察镜头飞到地图上的指定位置并返回镜头画面。这是「地图定位 → 看细节」的主路径。',
    properties: {
      uv: {
        type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2,
        description: '画面坐标 [u,v]。与 world 二选一',
      },
      world: {
        type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3,
        description: '世界坐标 [x,y,z]。与 uv 二选一',
      },
      distance: { type: 'number', description: '镜头与目标的距离（米）。省略则按场景尺度自适应' },
    },
  },
  {
    name: 'layout_camera_control',
    operation: 'camera.control',
    description: '微调观察镜头并返回新画面：pan_* 平移、turn_* 转向、zoom_in/zoom_out 前后移动。',
    properties: {
      action: {
        type: 'string',
        enum: ['pan_left', 'pan_right', 'pan_up', 'pan_down', 'turn_left', 'turn_right', 'turn_up', 'turn_down', 'zoom_in', 'zoom_out'],
        description: '镜头动作',
      },
      amount: {
        type: 'number',
        description: '幅度。pan 默认 0.2（占画面比例）、turn 默认 15（度）、zoom 默认 0.25（比例）',
      },
    },
  },
  {
    name: 'layout_camera_home',
    operation: 'camera.home',
    description: '把观察镜头送回场景中心上方俯瞰。',
    properties: {},
  },
  {
    name: 'layout_camera_observe',
    operation: 'camera.observe',
    description: '重新取一张当前视角的画面（地图或观察镜头，取决于上次操作）。',
    properties: {},
  },
]

const server = new Server(
  { name: '3d-layout-map', version: '0.1.0' },
  {
    capabilities: { tools: {} },
    instructions:
      '这些工具用于观察 3D-Layout 场景。**优先走世界坐标这条路**：' +
      'layout_map_regions 拿到分区名与坐标 → layout_map_focus 按世界坐标一把框到位 → ' +
      'layout_map_find_assets 拿到具体资产坐标（可直接算几何关系，不必看图）。' +
      'uv（画面坐标）是帧局部的，只在必须指着画面某个像素时用；能说世界坐标就别用 uv。' +
      '用 layout_map_fly_to / layout_camera_control 看三维细节。每次返回画面时请以实际图片为准。' +
      '本插件只能看，不能改动场景资产；需要修改请让用户明确另行授权。',
  },
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map(({ name, description, properties }) => ({
    name,
    description,
    inputSchema: { type: 'object', properties, additionalProperties: false },
  })),
}))

server.setRequestHandler(CallToolRequestSchema, async request => {
  const tool = tools.find(t => t.name === request.params.name)
  if (!tool) {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'UNKNOWN_TOOL', message: `未知工具：${request.params.name}` }) }] }
  }
  const args = request.params.arguments ?? {}
  for (const key of Object.keys(args)) {
    if (!(key in tool.properties)) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'INVALID_ARGUMENT', message: `不允许的参数：${key}` }) }] }
    }
  }
  try {
    const result = await client.call(session, tool.operation, args)
    const { image, ...metadata } = result
    const content = [{ type: 'text', text: JSON.stringify(metadata) }]
    if (image) {
      const match = image.match(/^data:(image\/\w+);base64,(.+)$/s)
      if (!match) throw new Error('服务端返回了无效图片')
      content.push({ type: 'image', mimeType: match[1], data: match[2] })
    }
    return { content }
  } catch (error) {
    const hint = error.code === 'RENDERER_OFFLINE' ? '（请确认 3D-Layout 页面已打开并加载场景）' : ''
    return {
      isError: true,
      content: [{
        type: 'text',
        text: JSON.stringify({ code: error.code ?? 'INVALID_ARGUMENT', message: String(error.message ?? error) + hint }),
      }],
    }
  }
})

await server.connect(new StdioServerTransport())
