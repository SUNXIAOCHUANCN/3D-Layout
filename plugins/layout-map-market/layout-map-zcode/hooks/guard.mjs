#!/usr/bin/env node
/**
 * PreToolUse 守卫：把模型往「只能经插件观察场景」这条路上收。
 *
 * 读取 ZCode 通过 stdin 送来的 hook 载荷：
 *   { hook_event_name, tool_name, tool_input, session_id, cwd, ... }
 * 往 stdout 打印判定：
 *   { hookSpecificOutput: { hookEventName: 'PreToolUse',
 *                           permissionDecision: 'deny'|'allow',
 *                           permissionDecisionReason: '...' } }
 *
 * 判定顺序（先看该不该放行，再看该不该拦）：
 *   1. layout_* 工具 → allow（避免每一步都弹权限窗，破坏实时观察）
 *   2. 命中「直改场景」的模式 → deny
 *   3. 命中「自己开浏览器看场景」的工具 → deny
 *   4. 其余 → 不输出判定，交回宿主原有权限流程
 *
 * 注意边界：这是策略拦截，不是沙箱。刻意拼接字符串的 shell 仍可能绕过，
 * 它防的是模型随手写文件 / 自己开网页这类行为。
 */

import process from 'node:process'

const LAYOUT_TOOLS = /^mcp__layout[-_]map/.source
/** 直改场景文档或走保存接口的一切路径形态 */
const SCENE_WRITE_PATTERNS = [
  /scenes[\\/][\w.-]+[\\/]scene\.json/i,
  /scene\.json/i,
  /\/api\/scene(?!s(?:\/|\b))/i,
  /api[\\/]scene(?!s(?:\/|\b))/i,
]
/** 场景根目录下的资产清单/分区文件同样属于「改场景」 */
const SCENE_DATA_PATTERNS = [
  /scenes[\\/][\w.-]+[\\/]coagent/i,
  /scenes[\\/][\w.-]+[\\/]manifest\.json/i,
]
const BROWSER_TOOLS = /^(?:mcp__browser[-_]use|mcp__computer[-_]use|mcp__plugin_browser|mcp__plugin_computer)/i
/** 直接操作 3D-Layout 页面的动作（导航/点击/截图）都属于「自己去看」 */
const BROWSER_INPUT_PATTERN = /\b(?:navigate|browser_open|goto|click|screenshot|page\.goto)\b/i

function readStdin() {
  return new Promise(resolve => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { data += chunk })
    process.stdin.on('end', () => resolve(data))
    // 宿主不给 stdin 时别挂死
    setTimeout(() => resolve(data), 2000).unref?.()
  })
}

/** 把 tool_input 里所有字符串拍平成一段可搜索文本 */
function flatten(value, depth = 0, out = []) {
  if (depth > 6 || out.length > 200) return out
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) flatten(item, depth + 1, out)
  else if (value && typeof value === 'object') for (const item of Object.values(value)) flatten(item, depth + 1, out)
  return out
}

function decide(payload) {
  if (!payload || typeof payload !== 'object') return null
  const toolName = String(payload.tool_name ?? payload.toolName ?? '')
  if (!toolName) return null

  // 1. 地图工具无条件放行
  if (new RegExp(LAYOUT_TOOLS).test(toolName)) {
    return { decision: 'allow', reason: '场景地图工具属于本插件，直接放行' }
  }

  // 2. 自己开浏览器/桌面自动化去看或操作场景
  if (BROWSER_TOOLS.test(toolName)) {
    const input = flatten(payload.tool_input ?? payload.toolInput ?? {}).join(' ')
    // 只拦指向本机场景服务的动作；其它网页检查不干预
    if (/127\.0\.0\.1:\d+|localhost:\d+|3d-layout/i.test(input) || BROWSER_INPUT_PATTERN.test(input)) {
      return {
        decision: 'deny',
        reason:
          '观察 3D-Layout 场景必须经由 layout_map_* / layout_camera_* 工具，' +
          '这样用户的实时地图面板才能同步。请改用这些工具。',
      }
    }
  }

  // 3. 直改场景数据
  const text = flatten(payload.tool_input ?? payload.toolInput ?? {}).join('\n')
  const writeLike = /^(?:Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|Shell)$/i.test(toolName) ||
    /(?:write|edit|patch|save)/i.test(toolName)
  if (writeLike) {
    for (const pattern of [...SCENE_WRITE_PATTERNS, ...SCENE_DATA_PATTERNS]) {
      if (pattern.test(text)) {
        return {
          decision: 'deny',
          reason:
            '场景文档（scene.json / scenes/<id>/coagent / manifest.json）不允许模型直接写。' +
            '本插件只提供观察能力；若确需修改，请让用户在设计界面里操作，或显式授权后改用其它流程。',
        }
      }
    }
  }

  // 4. 其余交回宿主原有权限流程
  return null
}

const raw = await readStdin()
let payload = null
try { payload = JSON.parse(raw || '{}') } catch { payload = null }
const verdict = decide(payload)
if (verdict) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: verdict.decision,
      permissionDecisionReason: verdict.reason,
    },
  }))
}
process.exit(0)
