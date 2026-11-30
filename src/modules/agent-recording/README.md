# Agent 操作录制插件

编辑前声明目标、编辑次数和保存目录，编辑后发送结束信号。平台自动保存工具请求、结果、失败、截图和场景变化，不需要模型总结。

本模块随应用挂载，无需开启 AI 面板；开发服务和构建后的本地服务均支持。独立于侧栏原有的视口录制插件，不会启动或停止人工录制。

## 给 DeepSeek Harness 使用

先启动 3D-Layout，浏览器打开要编辑的场景，等模型加载完毕。保持这个页面打开。在项目根目录使用 Python 标准库客户端：

```powershell
python src/scripts/agent-recording.py start --json '{"goal":"调整桌椅布局，留出通道","editIndex":1,"outputDir":"G:/GraduateDesign/Dataset","sceneId":"scene-01"}'
```

返回 `recordingId` 和实际 `directory`。相对 outputDir 相对于 3D-Layout 根目录；绝对路径按本地服务器的文件系统解释。每次录制创建独立子目录，不覆盖旧记录。sceneId 建议必填，避免多个页面时选错场景。

操作通过统一工具入口调用（替换下面的编号和对象 ID）：

```powershell
python src/scripts/agent-recording.py tool --json '{"recordingId":"返回的编号","name":"scene.get_state","args":{}}'
python src/scripts/agent-recording.py tool --json '{"recordingId":"返回的编号","name":"asset.adjust_transform","args":{"assetId":"chair","translate":[1,0,0]}}'
python src/scripts/agent-recording.py tool --json '{"recordingId":"返回的编号","name":"viewport.screenshot","args":{"maxWidth":1024}}'
python src/scripts/agent-recording.py stop --json '{"recordingId":"返回的编号"}'
```

复杂参数可以保存为 UTF-8 JSON 文件，改用 `--file request.json`。端口不同时传 `--url http://127.0.0.1:5174`。

插件使用 LLM Agent 实验模块的工具注册表（`../llm-agent/tools.ts`）。每个外部写工具独立开启事务，成功后自动提交并进入撤销历史，失败则回滚。此入口用于已授权的 Agent 自动编辑，不经过 AI 面板的提案接受按钮。已有 AI 面板执行的两个 Agent 工具注册表也会自动记录调用。

查询命令：

```powershell
python src/scripts/agent-recording.py status
python src/scripts/agent-recording.py command --json '{"commandId":"客户端先前打印的命令编号"}'
```

客户端先打印 commandId，再等待完成。等待超时后应查询同一个 commandId，**不要重复提交写操作**。浏览器回执重试不会重新执行工具。服务重启不重放命令。

## HTTP 接口

路径前缀 `/api/agent-recording`。POST 使用 `Content-Type: application/json` 和 `X-Layout-Client: 1`；沿用平台同来源检查，仅供本地工具使用。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/start` | `{goal, editIndex, outputDir, sceneId?}` |
| POST | `/tool` | `{recordingId, name, args}` |
| POST | `/stop` | `{recordingId}` |
| GET | `/commands/:id` | 命令状态与最终 result/error |
| GET | `/status` | 当前录制状态和文件目录 |

三个控制 POST 返回 HTTP 202 和 commandId；表示已受理，尚未执行。只有命令状态 completed 才表示完成。tool 命令完成后仍须检查 `result.ok`，false 表示工具执行失败。`poll`、`reply`、`event`、`heartbeat` 是浏览器内部桥接接口，调用方无需使用。

## 保存内容

```text
edit-<次数>-<UUID>/
  session.json          目标、编辑次数、场景、起止时间、状态
  initial-scene.json    开始时的完整文档和视图绑定
  events.jsonl          按序追加的原始事件
  image-*.png/jpg/webp  工具返回的原始图像字节
  final-scene.json      正常结束时的完整文档和视图绑定
```

事件包含时间、顺序、调用编号、工具名、完整参数、返回结果、失败和调用前后场景文档。图片 data URL 在日志中替换为同目录文件引用，图像内容不重新编码。场景正式提交与撤销/重做另外记录为 `scene.edit`；外部工具事务结束后还有 `tool.settled` 状态，包含失败回滚后的结果。截图仅在实际调用截图工具时采集，不强制每一步自动截图。

开启期间其他人工正式编辑也会记录，事件保留平台原有 source。记录工具查询和截图，不筛除失败调用。当前不采集 Harness 内部终端、文件操作或私有对话；绕过统一工具入口的草稿变化不保证逐步记录。

事件实时发送并落盘，回执丢失时按 eventId 去重。页面关闭/刷新断连超过 30 秒，或切换场景时，录制标记 interrupted；服务退出/重启也会标记未结束记录 interrupted，保留已有文件，不伪造 final-scene。开始新尝试时重新发送 start。录制失败后后续受记录的工具调用会报错，避免静默漏记。

## 验证

在项目根目录执行，使用临时场景和临时文件，不调用模型服务：

```powershell
node --test server/tests/agent-recording.test.mjs
node server/tests/agent-recording-browser.mjs
```

浏览器验证需要本机 Edge，或通过 `LAYOUT_BROWSER` 指定 Chromium 可执行文件。
