/**
 * 插件自检：MCP 工具清单 + PreToolUse 守卫判定。
 * 不连场景服务，纯逻辑校验。跑法：
 *   node --test plugins/layout-map-market/layout-map-zcode/tests/plugin.test.mjs
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))

/** 用真实子进程跑守卫，喂 stdin 拿 stdout —— 校验的是最终协议，不是内部函数 */
function runGuard(payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(pluginRoot, 'hooks', 'guard.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('error', reject)
    child.on('close', () => resolve({ out: out.trim(), err }))
    child.stdin.end(JSON.stringify(payload))
  })
}

const verdictOf = raw => (raw ? JSON.parse(raw).hookSpecificOutput : null)

test('清单文件存在且 name 与目录一致', () => {
  const manifest = JSON.parse(readFileSync(join(pluginRoot, '.zcode-plugin', 'plugin.json'), 'utf8'))
  assert.equal(manifest.name, 'layout-map')
  assert.ok(manifest.mcpServers['layout-map'], '必须声明 MCP 服务器')
  for (const key of ['layout_root', 'scene_url', 'session_id']) {
    assert.ok(manifest.userConfig[key], `缺少 userConfig.${key}`)
  }
  assert.ok(existsSync(join(pluginRoot, 'commands', 'map.md')))
  assert.ok(existsSync(join(pluginRoot, 'hooks', 'hooks.json')))
})

test('不注册技能：manifest 显式声明 skills: []，命令不带 skills 前置项', () => {
  const manifest = JSON.parse(readFileSync(join(pluginRoot, '.zcode-plugin', 'plugin.json'), 'utf8'))
  // 必须是显式空数组：字段缺失时宿主会回退去扫 <root>/skills 目录
  assert.deepEqual(manifest.skills, [], 'plugin.json 必须写 "skills": [] 才能断开目录回退')
  const command = readFileSync(join(pluginRoot, 'commands', 'map.md'), 'utf8')
  const front = command.split('---')[1] || ''
  assert.ok(!/^skills:/m.test(front), 'commands/map.md 不应再强制加载技能')
})

test('MCP 服务器与客户端模块可被解析（无语法错误）', async () => {
  // 只校验模块能被解析；不启动 STDIO 循环（会在等 stdin 时挂住）
  await import(new URL('../client/index.mjs', import.meta.url).href)
  // server.mjs 顶部就会 connect 并阻塞，所以用 node --check 做语法校验
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--check', join(pluginRoot, 'mcp', 'server.mjs')], { stdio: 'pipe' })
    let err = ''
    child.stderr.on('data', d => { err += d })
    child.on('error', reject)
    child.on('close', code => (code === 0 ? resolve() : reject(new Error(err))))
  })
  assert.ok(true)
})

/** 从 server.mjs 里静态读出工具表（源码是纯字面量，正则足够，不必启动 STDIO） */
function toolsOfServer() {
  const source = readFileSync(join(pluginRoot, 'mcp', 'server.mjs'), 'utf8')
  return [...source.matchAll(/name: '([\w]+)',\s*\n\s*operation: '([\w.]+)'/g)]
    .map(m => ({ name: m[1], operation: m[2] }))
}

test('工具表暴露世界坐标三件套：focus / regions / find_assets', () => {
  const byName = new Map(toolsOfServer().map(t => [t.name, t.operation]))
  assert.equal(byName.get('layout_map_focus'), 'map.focus')
  assert.equal(byName.get('layout_map_regions'), 'map.regions')
  assert.equal(byName.get('layout_map_find_assets'), 'map.find_assets')
})

test('focus 接受 center 与 viewHeight，且属性里没有画面坐标', () => {
  const source = readFileSync(join(pluginRoot, 'mcp', 'server.mjs'), 'utf8')
  const start = source.indexOf("name: 'layout_map_focus'")
  assert.ok(start > 0)
  const rest = source.slice(start)
  const block = rest.slice(0, rest.indexOf("name: 'layout_map_regions'"))
  // 只看 properties：description 里提到 anchorUv 是在解释「为什么别用它」
  const properties = block.slice(block.indexOf('properties: {'))
  assert.match(properties, /center:/, 'focus 必须接受世界坐标 center')
  assert.match(properties, /viewHeight:/, 'focus 必须接受取景高度')
  assert.doesNotMatch(properties, /anchorUv|uv:/, 'focus 的属性里不该有画面坐标')
})

test('新增操作都进了面板白名单（否则面板调用会 403）', t => {
  const servicePath = join(pluginRoot, '..', '..', '..', 'server', 'layout-map', 'service.mjs')
  // 插件被复制进 ZCode 缓存后不在仓库里，这条跨仓库断言就无从校验 —— 跳过而不是失败
  if (!existsSync(servicePath)) {
    t.skip('仓库侧 server/layout-map/service.mjs 不在当前目录树，跳过')
    return
  }
  const source = readFileSync(servicePath, 'utf8')
  const line = source.split('\n').find(l => l.includes('const allowed = ['))
  assert.ok(line, '必须找到面板白名单')
  for (const operation of ['map.focus', 'map.regions', 'map.find_assets']) {
    assert.ok(line.includes(`'${operation}'`), `白名单缺 ${operation}`)
  }
})

test('守卫：地图工具直接放行', async () => {
  const { out } = await runGuard({ hook_event_name: 'PreToolUse', tool_name: 'mcp__layout-map__layout_map_open', tool_input: {} })
  const v = verdictOf(out)
  assert.equal(v.permissionDecision, 'allow')
})

test('守卫：直写 scene.json 被拒', async () => {
  const { out } = await runGuard({
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: 'G:/GraduateDesign/Softwares/3D-Layout/scenes/thecity/scene.json', content: '{}' },
  })
  const v = verdictOf(out)
  assert.equal(v.permissionDecision, 'deny')
  assert.match(v.permissionDecisionReason, /scene\.json/)
})

test('守卫：Edit 场景分区文件被拒', async () => {
  const { out } = await runGuard({
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: 'scenes/thecity/coagent/partition.json' },
  })
  assert.equal(verdictOf(out).permissionDecision, 'deny')
})

test('守卫：Bash 里调保存接口被拒', async () => {
  const { out } = await runGuard({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'curl -X POST http://127.0.0.1:5173/api/scene/thecity -d @scene.json' },
  })
  assert.equal(verdictOf(out).permissionDecision, 'deny')
})

test('守卫：自己开浏览器看本机场景被拒', async () => {
  const { out } = await runGuard({
    hook_event_name: 'PreToolUse',
    tool_name: 'mcp__browser-use__open',
    tool_input: { url: 'http://127.0.0.1:5173' },
  })
  assert.equal(verdictOf(out).permissionDecision, 'deny')
})

test('守卫：无关的读文件与普通网页检查不干预', async () => {
  const read = await runGuard({
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_input: { file_path: 'G:/GraduateDesign/Softwares/3D-Layout/README.md' },
  })
  assert.equal(read.out, '', '无关调用不应输出判定')

  const web = await runGuard({
    hook_event_name: 'PreToolUse',
    tool_name: 'mcp__browser-use__open',
    tool_input: { url: 'https://example.com/docs' },
  })
  assert.equal(web.out, '', '非本机场景服务不干预')
})

test('守卫：非 JSON 输入不崩溃', async () => {
  const child = spawn(process.execPath, [join(pluginRoot, 'hooks', 'guard.mjs')], { stdio: ['pipe', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', d => { out += d })
  const done = new Promise(resolve => child.on('close', code => resolve(code)))
  child.stdin.end('this is not json')
  const code = await done
  assert.equal(code, 0)
  assert.equal(out.trim(), '')
})

test('守卫：缺 tool_name 时不做判定', async () => {
  const { out } = await runGuard({ hook_event_name: 'PreToolUse' })
  assert.equal(out, '')
})
