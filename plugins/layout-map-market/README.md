# layout-map ZCode 插件

用俯视地图 + 观察镜头去「看」3D-Layout 场景。只读，不改任何场景数据。

## 目录结构（重要）

ZCode 添加**本地插件市场**时会把整个「市场根目录」复制进自己的缓存。所以市场根必须只含本插件：

```
plugins/layout-map-market/          ← 添加市场时粘贴这个路径
  marketplace.json                  ← name: dev-3d-layout-layout-map
  layout-map-zcode/                 ← 本插件（0 符号链接，全真实文件）
    .zcode-plugin/plugin.json
    mcp/server.mjs                  ← 13 个 MCP 工具
    client/index.mjs                ← 场景服务 HTTP 客户端
    commands/map.md                 ← /map 命令（不强制加载技能）

> 本插件**不注册技能**：`plugin.json` 显式写 `"skills": []`。注意不能只是删掉该字段——
> 宿主在字段缺失时会回退去扫 `<插件根>/skills` 目录，目录存在就照样注册。
> `skills/layout-map/SKILL.md` 仅作为工具用法文档保留，不参与加载。
    hooks/guard.mjs  hooks/hooks.json  hooks/run.sh
    tests/
    node_modules/                   ← @modelcontextprotocol/sdk（必需）
```

**不要把市场根设成 `plugins/`**：那里的 `threejs-interchange` 用 pnpm 装的依赖含 53 个符号链接，
Windows 未开开发者模式时复制会 `EPERM: operation not permitted, symlink`。

## 安装

1. ZCode → 插件市场 → 添加 → 添加插件市场
2. 粘贴：`G:\GraduateDesign\Softwares\3D-Layout\plugins\layout-map-market`
3. 在市场 `dev-3d-layout-layout-map` 里安装 `layout-map`
4. 设置里核对三项：

| 配置 | 说明 |
|---|---|
| `layout_root` | 3D-Layout 仓库根，用于读 `.data/layout-map/control-token` |
| `scene_url` | 必须与浏览器地址完全一致（localhost 与 127.0.0.1 可能是两个实例） |
| `session_id` | 同一值共用一台地图相机；多窗口要互不干扰就配不同值 |

## 前置条件

```powershell
cd G:\GraduateDesign\Softwares\3D-Layout\src
npm.cmd run dev      # 不要用 npm run server（/assets/* 会 404 白屏）
```

浏览器打开 `http://localhost:5173` 并选一个场景。**页面必须保持打开**——真实渲染在浏览器里，
插件只是把相机放过去取图。

## 工具

| 工具 | 作用 |
|---|---|
| `layout_map_open` | 打开地图，返回整场景正交俯视图（1024×1024） |
| `layout_map_zoom` | 锚点缩放（空地上也能缩放，不依赖拾取命中） |
| `layout_map_pan` | 平移取景 |
| `layout_map_fit` | 恢复整场景 |
| `layout_map_point` | 查询某点的世界坐标与资产（空地返回地面落点，hit=false） |
| `layout_map_fly_to` | 观察镜头飞过去并返回画面（主路径，uv 或 world 二选一） |
| `layout_camera_control` | 镜头微调：pan_* / turn_* / zoom_in / zoom_out |
| `layout_camera_home` | 镜头归位到场景中心上方 |
| `layout_camera_observe` | 重新取当前画面 |

每次调用都返回图片内容块。

## 守卫（hooks/guard.mjs）

在 `PreToolUse` 拦：

- 写 `scenes/**/scene.json`、`scenes/**/coagent/**`、`manifest.json`
- 走 `/api/scene` 保存接口
- 自己开浏览器 / 桌面自动化去看本机场景
- `layout_*` 工具直接 `allow`（否则每步弹窗，破坏实时观察）

**这是策略拦截，不是沙箱。** 刻意拼接字符串的 shell 仍可能绕过。要硬隔离需要进程级权限，
不在本插件范围内。

## 自测

```powershell
cd G:\GraduateDesign\Softwares\3D-Layout

# 49 项：相机数学 16 + 服务 18 + HTTP e2e 4 + 插件自检 11
node --test "server/layout-map/*.test.mjs" "packages/layout-map-camera/*.test.mjs" "plugins/layout-map-market/layout-map-zcode/tests/plugin.test.mjs"

# 真实 MCP STDIO 联调（起临时服务 + 真客户端）
node plugins/layout-map-market/layout-map-zcode/tests/live.mjs
```

## 排查

| 现象 | 原因 |
|---|---|
| 添加市场报 `EPERM ... symlink` | 市场根设错了，必须是 `plugins/layout-map-market` |
| `RENDERER_OFFLINE` | 浏览器页面没开或场景未加载完 |
| `UNBOUND_SESSION` | 还没 `layout_map_open` |
| 面板「跟随镜头」按钮灰着 | 只有面板自己的 `console-local` 会话，没有 Agent 会话 |
| 模型飞行但用户视口不动 | 会话选择优先级 bug，检查 `selectPrimary` |
| 页面白屏 | 用了 `npm run server`，改 `npm run dev` |

## 已知边界

1. ZCode 不向 MCP 注入会话 ID，`session_id` 由配置固定。
2. 模型无法自己启动 3D-Layout。
3. 同一 `session_id` 的两个 Agent 会争同一台地图相机。
