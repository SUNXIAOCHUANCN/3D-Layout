# layout-map：ZCode 场景地图模块

给 ZCode 里的模型一套「俯视鸟瞰 → 定点放大 → 点选飞行 → 细看」的观察通道，用户在
3D-Layout 面板里实时跟随。**只读**，不改场景。

## 与 visual-observer 的关系

两套东西并列存在，互不依赖：

| | visual-observer（DSH `/layout`） | layout-map（本模块） |
|---|---|---|
| 形态 | 主 Agent 部署多个视觉子观察者 | 一个会话 = 一台地图相机 + 一台观察镜头 |
| 端点 | `/api/visual-observer/*` | `/api/layout-map/*` |
| 凭据 | `.data/visual-observer/control-token` | `.data/layout-map/control-token` |
| 宿主 | DSH | ZCode 插件 |
| 相机 | 只有透视 | 正交地图 + 透视观察镜头 |

代码零共享。同时开两套不会互相踩。

## 组成

| 位置 | 作用 |
|---|---|
| `packages/layout-map-camera/` | 正交地图相机纯数学：fit / 锚点缩放 / 平移 / uv↔world / 飞行。16 项单测 |
| `server/layout-map/service.mjs` | 会话表、渲染命令队列、出图、面板代理。18 项单测 + 4 项 HTTP e2e |
| `src/modules/layout-map/` | 浏览器桥（轮询渲染）、store、小地图面板、AABB 计算与镜头跟随 rig |
| `plugins/layout-map-market/layout-map-zcode/` | ZCode 插件：MCP 服务器（9 工具）、SKILL、`/map` 命令、PreToolUse 守卫 |

宿主改动只有两处纯增量：
- `src/App.tsx`：+1 import、+1 `useEffect` 启桥、+1 面板项、+1 `<LayoutMapRig />`
- `server/http.mjs`：+1 import、+1 `createLayoutMapApi`、+1 `handle` 分发、close 里 +1

## 坐标约定

正交地图相机固定 `up=(0,0,-1)`，所以：

```
画面右 = 世界 +X      画面上 = 世界 -Z
u∈[0,1] 左→右          v∈[0,1] 上→下
```

`uvToWorldXZ` / `worldToUv` 互为逆运算（有往返断言）。跨图（地图 vs 观察镜头）的 uv
**不能混用**。

## 运行

```powershell
cd G:\GraduateDesign\Softwares\3D-Layout\src
npm.cmd run build
npm.cmd run server
```

浏览器打开 `http://127.0.0.1:5173`，选场景。左侧插件栏里打开「场景地图」即可看到
模型正在看哪儿。

## 安装 ZCode 插件

插件源在 `plugins/layout-map-market/layout-map-zcode/`，本地 marketplace 在
`plugins/layout-map-market/marketplace.json`。

**市场根目录必须是 `plugins/layout-map-market`，不能是 `plugins`**：ZCode 添加本地市场时
会复制整个根目录，而 `plugins/` 下的 `threejs-interchange` 用 pnpm 装的依赖含 53 个符号链接，
Windows 无开发者模式时复制会 `EPERM`。单独开一个只含本插件的目录（0 符号链接）就没这问题。

1. ZCode → 插件市场 → 添加 → 添加插件市场 → 粘贴 `G:\GraduateDesign\Softwares\3D-Layout\plugins\layout-map-market`
2. 在 `dev-3d-layout-layout-map` 市场里安装 `layout-map`
3. 设置里确认三项配置：
   - `layout_root`：3D-Layout 仓库根（读 control-token）
   - `scene_url`：必须和浏览器地址一致
   - `session_id`：同一值共用一条地图会话

4. 在 ZCode 里 `/map 检查场景东南角的建筑群` 或直接说「看看这个场景」。

## 工具面

| 工具 | 作用 |
|---|---|
| `layout_map_open` | 打开地图，返回整场景俯视图 |
| `layout_map_zoom` | 锚点缩放（空地也能缩放，不依赖拾取） |
| `layout_map_pan` | 平移取景 |
| `layout_map_fit` | 回到整场景 |
| `layout_map_point` | 查询某点的世界坐标与资产 |
| `layout_map_fly_to` | 镜头飞过去并返回画面（主路径） |
| `layout_camera_control` | 观察镜头微调：pan/turn/zoom |
| `layout_camera_home` | 镜头归位 |
| `layout_camera_observe` | 重新取一张当前画面 |

每次都返回图片内容块——模型必须看到真实画面。

## 守卫的边界（重要）

`hooks/guard.mjs` 会拦：

- 写 `scenes/**/scene.json`、`scenes/**/coagent/**`、`manifest.json`
- 走 `/api/scene` 保存接口
- 自己开浏览器/桌面自动化去看本机场景

**这是策略拦截，不是沙箱。** 刻意拼接字符串的 shell 仍可能绕过；它防的是模型随手
写文件、自己开网页这类行为。要硬隔离需要进程级权限，不在本模块范围内。

`layout_*` 工具直接 `allow`，否则每步都弹权限窗，实时观察体验会碎。

## 主相机归属（三态）

主视口相机归谁管，**只由 `store.followAgent` 决定**，与面板开没开无关：

| 状态 | 进入方式 | 相机会怎样 |
|---|---|---|
| 自由 | 默认 / 关掉插件 / 关掉开关 / 换场景 | `LayoutMapRig` 一帧都不写相机，OrbitControls 正常工作 |
| 跟随模型 | 面板里打开「镜头跟随模型」 | 每帧把模型观察镜头投影到主相机，OrbitControls 停用 |
| 无可跟 | 开关被点但当前没有 Agent 会话 | 开关不落地（保持关），不会出现「开着却不跟」的假状态 |

几条容易踩的约束：

- **rig 必须常驻挂载**：它同时负责算场景 AABB 上报给地图桥。跟插件面板一起卸载会让
  `bounds` 冻结，换场景后地图取景失准。所以插件开关只清 `followAgent`，不卸载 rig。
- **跟随源必须是 `followedSession()`**，不能用 `selectPrimary()`——后者在没跟随时也会
  挑一台会话用于面板展示，拿它驱动相机就会把「自由视角」变回锁定（历史 bug）。
- 跟随时同时 `controls.enabled = false`；退出时还原 position/up/fov/target 并
  `controls.update()`，否则恢复后第一次拖动会跳一下。
- 视口右上角有跟随提示条——跟随时拖动无效是设计行为，必须给可见信号。

## 测试

```powershell
# 前端纯逻辑（跟随闸门 + 三态状态机）
cd G:\GraduateDesign\Softwares\3D-Layout\src
npm run test:layout-map

# 服务端/相机数学/插件
cd G:\GraduateDesign\Softwares\3D-Layout
node --test "server/layout-map/*.test.mjs" "packages/layout-map-camera/*.test.mjs" "plugins/layout-map-market/layout-map-zcode/tests/plugin.test.mjs"
node plugins/layout-map-market/layout-map-zcode/tests/live.mjs   # 真实 MCP STDIO 联调
```

## 已知限制

1. **会话身份**：ZCode 不向 MCP 注入会话 ID，`LAYOUT_MAP_SESSION` 由插件配置固定。
   同值多窗口共用一台地图相机；要互不干扰就配不同的 `session_id`。
2. **必须先开页面**：模型无法自己启动 3D-Layout。离线时报 `RENDERER_OFFLINE`。
3. **两个 Agent 不能同时开地图到同一 session_id**，会争同一台相机。
