# 3D-Layout 持久化后端

场景内容以 `scenes/<id>/scene.json` 为权威来源；SQLite 只保存编辑历史、请求幂等记录和文件哈希等辅助元数据。刷新页面、切换场景或重新打开都读取文件最新内容；人工编辑、AI 编辑与直接改文件共用同一份场景数据。

默认 AI 编辑任务现由后端调度并保存记录。刷新后自动重新连接，恢复对话、工具进度及待确认草稿；浏览器工具断线时等待重连。设计、边界及接口见 [AI 任务持久化与重连](../develop-guide/AI任务持久化与重连.md)。CoAgent 运行时仍独立于该任务服务。

## 环境

- Node.js **22.18 或更新版本**（当前验证 22.23.4），使用内置 `node:sqlite`，无需安装数据库服务。
- npm 或 pnpm。以下命令从 `3D-Layout/src` 执行。
- 本版本面向本地单用户，可打开多个标签页；版本冲突会拒绝覆盖。

Node 22 可能输出 SQLite 实验性 API 提示，不影响运行。

## 开发启动

```powershell
npm.cmd install
npm.cmd run gen-manifest
npm.cmd run dev
```

打开终端显示的地址。Vite 自动挂载同一套持久化 API，不需要再启动后端进程。导入导出插件仍是独立服务，按原入口启动。

## 构建后启动

```powershell
npm.cmd run build
npm.cmd run server
```

默认地址 `http://127.0.0.1:5173`。独立服务同时提供构建页面、`assets/`、`scenes/` 和工作区 API。不要让开发服务与独立服务同时维护同一个工作目录。

配置项：

| 环境变量 | 默认值 | 用途 |
|---|---|---|
| `PORT` | `5173` | 独立服务端口 |
| `LAYOUT_ROOT` | `3D-Layout/` | 数据根目录，包含 `assets/`、`scenes/`、`.data/`；独立模式还需 `src/dist/` |
| `LAYOUT_BROWSER` | Windows Edge 默认安装路径 | 浏览器测试的 Chrome/Edge 可执行文件 |

独立服务绑定回环地址，未实现账号和远程访问鉴权，不应直接作为公网服务部署。人工 Agent 与 CoAgent 的调用日志接口也使用共享后端，在开发模式与独立服务中均可用。

## 使用

1. 场景内容始终从 `scenes/<id>/scene.json` 读取；数据库只记录编辑历史与文件哈希。
2. 人工拖动松开、属性修改或 AI 事务提交后自动保存。拖动过程只在内存预览。
3. 顶栏显示“保存中”“已保存”“离线待保存”“版本冲突”或“保存失败”。
4. 刷新或重新打开后读取文件最新内容并恢复编辑历史。未提交内容先写 IndexedDB，网络恢复后可重试。
5. 页面保持打开时，其他程序直接改文件会被自动检测并载入。轮询只做 `stat` 并复用按文件版本缓存的哈希与校验结论，只有文件签名或哈希变化时才拉取完整文档；重复轮询大场景不会反复全量解析。
6. 遇到冲突，先“导出本地副本”，再按需“重新加载”；放弃本地修改前有确认。

浏览器本地队列按标签页身份隔离。不要在待保存时清理站点数据或关闭标签页；关闭后新建标签页不保证自动找回原标签页队列。写入 IndexedDB 失败时保留内存副本并提示错误，应先导出。刷新前浏览器可能提示尚有未保存内容。

“已保存”表示后端已确认写入场景文件。外部改动会在约 2.5 秒内被发现并载入（页面隐藏时约 10 秒），同时重置撤销/重做历史。文件暂时非法或缺失时保留当前画面并显示可恢复错误，修复后自动重新载入；不会用数据库旧副本覆盖或恢复。本标签页有未提交修改时，外部改动只提示冲突，不自动替换画面，也不会写回覆盖外部文件。

`/state` 不写数据库：它报告“现在 GET 会得到哪个修订与哈希”。同一文件版本的校验结论按 `stat` 签名缓存，所以连续轮询对有效外改持续返回 `ok`、对非法文件持续返回 `invalid`，不会把缓存命中当作非法文件。真正提升修订发生在随后一次 GET。外部程序可以在任意时刻改文件，后端用提交前 `stat` 复核和哈希比对收窄冲突窗口，但与任意并发写入之间不可能做到完全事务化。

## API

所有路径相对于页面来源。工作区写请求要求 `Content-Type: application/json` 和 `X-Layout-Client: 1`；浏览器跨来源写入会被拒绝。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/health` | 健康检查与数据库结构版本 |
| GET | `/api/scenes` | 场景列表，自动发现新导入的场景目录 |
| GET | `/api/workspaces/:id` | 返回 `{ revision, fileHash, external, workspace, projectionError }` |
| GET | `/api/workspaces/:id/state` | 轻量变化探测 `{ revision, fileHash, status, error? }`；不返回文档 |
| POST | `/api/workspaces/:id` | 原子提交文档和编辑历史；先开数据库事务，再原子替换场景文件 |
| GET | `/api/workspaces/:id/history?before=100&limit=50` | 旧版快照记录（新版不再累积）；limit 为 1–100 |
| POST | `/api/workspaces/:id/restore` | 从旧版快照恢复（仅旧数据库已有快照时可用） |
| POST | `/api/log` | 保存 Agent Markdown 日志 `{ filename, content }` |
| GET | `/api/log/list` | 列出 Agent 日志 |
| POST | `/api/coagent-log` | 保存 CoAgent Markdown 日志 `{ filename, content }` |

提交体：

```json
{
  "requestId": "client-generated-uuid",
  "baseRevision": 0,
  "label": "移动椅子",
  "workspace": {
    "document": {},
    "journal": [],
    "redoStack": [],
    "txCounter": 0
  }
}
```

`document` 应传完整 `SceneDocument`，上例的 `{}` 仅表示字段位置，不能直接提交。正常使用时由前端生成整个请求。

响应示例：`{ "revision": 1, "fileHash": "…", "projectionError": null }`。相同 `requestId` 和相同请求内容重试只返回原提交结果；`baseRevision` 过期返回 409（`SCENE_REVISION_MISMATCH`），文件在读取后被外部修改返回 409（`SCENE_EXTERNAL_CHANGE`，响应带最新 `revision`/`fileHash`）。参数/历史不一致返回 400，跨来源写入返回 403，场景文件不存在返回 404（`SCENE_FILE_MISSING`），非法场景文件返回 409（`SCENE_FILE_INVALID`），请求超过 32 MiB 返回 413。

恢复请求：

```json
{ "requestId": "another-uuid", "baseRevision": 8, "revision": 3 }
```

恢复后产生新版本，新工作区撤销/重做栈为空。新版不再保存每条完整快照（避免大场景撑大数据库），只有旧数据库已有快照的版本可恢复，否则返回 404 `SNAPSHOT_NOT_FOUND`。

## 数据与备份

```text
.data/layout.sqlite           数据库
.data/layout.sqlite-wal       SQLite 运行文件，不要手动删除
.data/layout.sqlite-shm       SQLite 运行文件，不要手动删除
.data/backups/                默认数据库备份目录
assets/                      GLB、贴图和模型元数据
scenes/<id>/scene.json        场景内容（权威来源，原子替换）
scenes/<id>/threejs/view.json 渲染配置
```

数据库使用 `PRAGMA user_version` 管理结构迁移，当前为版本 2；高于服务支持版本的数据库会拒绝打开。升级时若旧数据库文档与场景文件一致，会沿用旧编辑历史；不一致时以文件为准，旧工作区备份到 `.data/migration-backups/`，且版本号提升使旧标签页的提交失效。本版不自动删除模型资源。

运行在线数据库备份：

```powershell
npm.cmd run backup
# 指定备份目录
npm.cmd run backup -- "D:\layout-backups"
```

备份使用 SQLite Backup API，不能只复制运行中的主数据库文件来代替。数据库备份只包含编辑历史与请求幂等元数据，**不包含场景内容**；场景恢复以 `scenes/` 为准，数据库备份不包含 GLB、贴图、渲染配置和浏览器待提交队列。

完整备份建议：等待“已保存”，停止所有写入进程，备份数据库及 `assets/`、`scenes/`。恢复时关闭 Vite、独立服务和导入插件，另存现有 `.data/` 后，用备份替换 `.data/layout.sqlite`，移走旧数据库配套的 `-wal`、`-shm` 文件，再恢复同批资源和场景目录，最后启动并检查场景、历史及模型加载。

## 测试

```powershell
npm.cmd run test:backend
npm.cmd run test:backend-browser
node ../server/tests/scene-file-browser.mjs   # 文件权威与实时同步浏览器验收
npm.cmd run test:coagent
npm.cmd run build
```

后端和浏览器测试使用临时数据库、场景和浏览器配置，不修改真实场景。Windows 浏览器测试退出后如果配置目录仍被浏览器子进程占用，会报告临时路径，稍后可清理。

更详细的数据流和约束见 [技术设计](../develop-guide/后端持久化技术设计.md)。
