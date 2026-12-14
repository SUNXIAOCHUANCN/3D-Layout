# DSH 视觉观察者接入

本模块将 DSH 的真实主会话和子会话与 3D-Layout 的专属镜头绑定。主、子 Agent 的模型调用和聊天记录由 DSH 管理；场景服务负责相机、截图、拾取和证据。DSH 插件直接调用共享场景客户端，MCP 服务用于通用场景工具接入。

## 主子 Agent 通信与结束

- 主 Agent 使用 `layout_observer_pause({observerId})` 暂停，保留会话和镜头，可通过 `layout_observer_send` 继续。
- `layout_observer_end({observerId})` 立即停止并正式结束观察者，直接向调用方返回已有报告或阶段发现，不另开模型调用。`completed=false` 表示尚未完成；历史、报告和证据保留，结束后不能追加任务，需重新部署。面板也提供“结束”按钮，结束后的镜头不再显示。
- 子 Agent 使用 `layout_observer_message({text?, frameIds?, replay})` 主动发送自由文字、图片或两者。图片编号来自自己已观察过的帧，实际图片附件会送入主 Agent 上下文，而不是只发送路径。`replay` 沿用此参数拼写，不区分消息类型或限制主题。
- `replay=true` 会唤醒主 Agent，并让子 Agent 等待；主 Agent 通过原有 `layout_observer_send` 回应，继续原任务和上下文。`replay=false` 注入主 Agent 下一步骤的消息队列，不单独唤醒空闲主 Agent，子 Agent 继续工作。
- 避免滥用主要依靠提示词：普通过程记 checkpoint，有新信息或需要协调时才发消息，不重复催问、不发送纯确认；未引入额外开关、消息分类或复杂限流。图片继续使用已有视觉上下文预算。

## 使用本机 DSH

已验证桌面版内置 DSH **0.2.2-rc.5**。使用桌面版自带启动器，避免与 npm 缓存中的旧 CLI 混用。无需 DeepSeek Harness for Codex 插件，也不要求 DeepSeek 官方 API。

先在 `G:\GraduateDesign\Softwares\3D-Layout\src` 运行：

```powershell
npm.cmd run build
npm.cmd run server
```

在浏览器打开 [3D-Layout](http://127.0.0.1:5173)，选择要调查的场景。浏览器承担实时渲染，运行时应保持页面打开。

然后在 `G:\GraduateDesign\Softwares\3D-Layout` 安装连接插件：

```powershell
node plugins/visual-observer/scripts/install-dsh.mjs --profile desktop
```

安装器仅在 DSH profile 的补丁文件里添加独立插件条目，保留其他配置并先备份。插件代码留在项目中，未修改 DSH 核心源码。若该 profile 未自动加载新配置，在保存现有工作后重启它。

在 DSH 中打开本项目、选择支持图像输入的模型，然后输入：

```text
/layout 检查当前场景的布局问题，按需部署独立视觉观察者，汇总证据。
```

`/layout` 在模型首次处理该调查任务前交付主镜头画面。新调查使用鸟瞰位置；在同一主会话继续调查时保留相机。主 Agent 自主决定部署位置和任务，Subagent 按自己的图像导航，完成后返回原主会话。

3D-Layout 启动及刷新时默认自由浏览，连接或恢复 Agent 不会接管用户镜头。只有在“观察者管理”中点击具体镜头的“跟随”才会切换视角；点击“自由浏览”、移除被跟随镜头、切换场景或连接中断时退出跟随。

管理面板按调查分组，默认展开最近一组，支持折叠、名称/会话/任务搜索、状态筛选，以及显示所有场景和已移除记录。“隐藏标记”及“隐藏本组”仅影响当前浏览器中的场景镜头标记，刷新后保留设置，Agent 继续工作。单个子观察者或整组均可暂停、移除；移除需在面板确认，会撤销镜头绑定并通过 DSH 插件停止对应子会话，不会删除 DSH 聊天或已有报告、证据。整组移除后，原主聊天仍可使用 `/layout` 创建新调查。

接入主镜头是为现有 DSH 主 Agent 增加场景能力。主会话继续使用原有文件、终端、编码工具和斜杠命令，不需要新开会话才能编辑文件；实际权限沿用 DSH 原有设置。只有局部视觉 Subagent 使用视觉工具白名单。旧版曾错误地也对主会话设置视觉白名单，遇到原工具消失时更新并重载插件（未自动重载则重启 DSH），然后继续原聊天即可；恢复绑定时会重新安装主会话提示词与工具规则。

显式 `/layout` 命令可以从其他聊天工作目录调用，场景来源由安装配置中的 `layoutRoot` 与 `sceneUrl` 决定；不会改变聊天工作目录。需要额外限制目录时可设置 `restrictWorkspace: true`。

如果出现 `command execute failed`，先检查命令返回的具体错误。渲染页面必须与 `sceneUrl` 指向同一个服务：同时存在 IPv4 和 IPv6 监听进程时，`127.0.0.1:5173` 与 `localhost:5173` 可能是两个不同实例。开发页面使用 localhost 时，可用 `node plugins/visual-observer/scripts/install-dsh.mjs --profile desktop --scene-url http://localhost:5173` 更新连接。新版命令会直接显示场景服务离线、捕获超时等具体原因。

模型在 DSH 原有设置中选择；推荐先使用本机已经配置并具有额度的视觉路由。真实联调使用 `zai-coding-cn / glm-4.6v`，不是 DeepSeek 官方付费接口。图片输入能力不足会明确失败，不会把图片路径当成已经看见图片。

## 目录与状态

场景观察数据保存于项目 `.data/visual-observer/`，包括控制凭据、观察者记录和不可变帧文件。不要公开该目录。DSH 自己保存主、子会话，观察服务不复制模型密钥或聊天数据库。

每个观察者只有一台专属相机。工具从 DSH 的真实执行上下文取得调用者，模型无需填写会话或相机 ID。导航帧只回到所属会话；主 Agent 通过报告及证据工具获取关键画面。图像预算保留最近两张和最多两张已归档关键证据，旧图从模型可见上下文移出，原始事件与图片仍保存。

观察者任务结束后保留稳定身份和相机；DSH 可按持久会话恢复子代理继续任务。暂停推进执行代次以拒绝迟到相机结果；移除撤销活动绑定并保留证据。场景内容变化或切换使旧图坐标失效。

## 探索收束、阶段记录与停止结果

初始鸟瞰朝向不变。局部观察者使用专门的预设提示词：先明确任务问题，再选择能验证问题的动作；画面已有充分信息就提交报告，重复缩放没有新增信息时改用其他验证方式或明确不确定。主鸟瞰图的坐标不应直接用于局部镜头。

子代理通过 `layout_observer_checkpoint` 保存文字发现、未解决事项与当前任务的证据编号。每 12 次镜头动作另存一条运行进度记录并提醒整理文字；运行记录只说明已采集进度，不推断视觉结论。记录持久保存在观察者状态中，继续新任务时旧报告和记录移入 `taskHistory`。

探索预算与图像上下文预算彼此独立。**默认不限制探索动作次数和时长**；提示词、工具参数和返回给模型的状态均不暴露这个默认值或宿主预算配置。可选限制只由宿主插件配置 `exploration`，模型不能自行修改：

```yaml
exploration:
  maxCameraActions: null
  maxDurationMs: null
  checkpointEveryActions: 12
```

两项 `null` 表示不设上限；省略同样不设上限。若实验需要很宽松的保护，可显式设 `maxCameraActions: 300`、`maxDurationMs: 1800000`；它们是可选示例，不是默认值。达到显式限制后暂停相机并由插件中断原生子代理，向主 Agent 交付文字阶段结果。时长从任务激活开始计算，包含模型和工具等待；暂停后继续新任务会重置计数，仍使用原镜头和会话。

`layout_observer_send` 支持运行中插话，保留当前 `taskId`，不额外截图；空闲时追加任务才创建新 `taskId` 并交付当前图。`layout_observer_pause` 和 `layout_observer_remove` 的返回均为文字，其中 `partialResult` 包括 `completed`、发现、未解决事项和证据编号，不附图片。未提交最终报告的任务为 `completed: false`；如果没有模型文字记录，会明确说明没有留下文字发现，不能根据导航帧虚构结论。子代理自然结束或出错退出但没有提交报告时，也会保存它最后的文字，注明尚未形成最终报告；这不会把口头声称完成当成真正完成。主 Agent 需要核查时仍可主动用证据工具取图。

## 检查与联调

```powershell
cd G:\GraduateDesign\Softwares\3D-Layout\plugins\visual-observer
npm.cmd install
npm.cmd test
npm.cmd run test:browser
```

仅执行一次浏览器检查并自动关闭独立测试服务与浏览器，可使用 `node tests/live-scene.mjs --once`。检查覆盖默认自由浏览、显式跟随和视角恢复、分组搜索/折叠、显隐持久化、暂停/移除及管理接口来源校验。

浏览器检查使用项目 `.data/visual-observer-demo/` 中的独立测试场景，并保持测试服务在 5183 端口运行，便于继续接 DSH；不修改用户场景。测试完成后可用 Ctrl+C 停止。图像和检查记录写入 `artifacts/visual-observer/`。

`tests/dsh-driver.mjs` 是仅供显式联调 profile 使用的本机测试驱动，不随桌面插件安装。它通过 DSH 的 Agent、命令和子代理接口运行任务，没有自建模型循环；接口拒绝 `deepseek-official` 路由。`tests/mcp-smoke.mjs` 验证 MCP 图片内容及拒绝伪造身份参数。

在相同本机联调环境下，`node tests/verify-dsh-stop.mjs` 检查运行中发送指令、子代理文字阶段记录、提前暂停及不自动取图的交付路径。

`tests/verify-dsh-host-tools.mjs` 验证同一主会话先观察、再实际编辑独立测试文件，并比较接入前后的原工具和斜杠命令列表。运行此专项检查前，用 `$env:DSH_TEST_HOST_TOOLS='1'` 执行 `node scripts/prepare-test-profile.mjs`，再启动测试 DSH。原始测试驱动创建的会话不经过 Web UI 的 standard preset，该选项仅在测试 profile 挂载 DSH 自带文件工具，不修改桌面 profile、权限或生产插件。

保持浏览器检查进程运行，在另一个终端执行以下步骤以复现真实 DSH 联调。测试会调用指定路由的模型，使用该路由已有额度：

```powershell
cd G:\GraduateDesign\Softwares\3D-Layout\plugins\visual-observer
node scripts/prepare-test-profile.mjs
& 'E:\DeepseekHarness\resources\runtime\cli\bin\dsh.cmd' --profile web --patch 'G:\GraduateDesign\Softwares\3D-Layout\artifacts\visual-observer\dsh-test.patch.json' --port 3090 --no-open
```

再在第三个终端的同一插件目录执行 `npm.cmd run test:dsh`。生成器使用已有的智谱路由和凭据引用，不复制 API 密钥；可通过 `DSH_TEST_PROVIDER`、`DSH_TEST_MODEL` 选择已有的 `zai-coding-cn` 或 `opencode-go` 视觉模型。测试断言两个真实子会话、相机移动、证据报告、同一观察者追加任务，以及每次请求实际携带且不超过四张图片。

DSH 安装位置不同则替换启动器路径。端口 3091 的本机测试驱动仅在此联调 profile 中存在，生产安装不包含该接口。

MCP 进程需要受信任宿主通过 `LAYOUT_ROOT`、`LAYOUT_SCENE_URL`、`LAYOUT_OBSERVER_SESSION` 配置绑定身份。单独的 MCP 服务只提供镜头和证据工具，不能独自创建宿主原生子代理。Codex、ZCode 的完整适配尚未实现。
