# scene-tree：3D-Layout 场景树检索

给 ZCode 用的 MCP 工具组，支持按层级检索 3D-Layout 的场景树、观察节点和编辑排列。
结构查询直接读取磁盘上的场景文件。视觉工具连接本机 3D-Layout，由已打开目标场景的浏览器执行离屏渲染。

## 等距排列

1. 打开目标场景并等待保存。调用 `arrange`，传入 `scene`、`node` 或 `selection`、`axis`（`x` 或 `z`）和 `spacing`（中心距，单位米）。
2. 检查候选坐标及 `unchecked` 字段。每次可排列 2 至 64 个普通物件，沿指定轴居中，保留各物件高度、朝向、缩放与语义归属。
3. 调用 `transaction`，传入 `scene`、`planId` 和 `action: "commit"`。场景保存后可观察结果。若该操作仍是最后一笔编辑，可用同一计划 ID 和 `action: "undo"` 撤销。

场景变化后需重新预览。编辑凭据默认读取 `.data/layout-map/edit-token`，也可通过 `LAYOUT_EDIT_TOKEN` 提供。

## 为什么要有它

场景文件 2 MB 多、单行七十多万 token，模型整文件读不了。真正有用的树骨架只有几 KB 到几十 KB，
体积都在地形数组和物件变换里。这组工具让模型按需逐级取。

## 工具

| 工具 | 回答什么 |
|---|---|
| `list_scenes` | 有哪些场景可读 |
| `summary` | 场景多大、分几层、物件构成、节点带哪些标注字段 |
| `tree` | 某节点下有哪些区域、街区、编组，不含叶子 |
| `node` | 一个节点自身的标注 |
| `expand` | 某节点下的物件，分页 |
| `where` | 一个物件属于哪条路径 |
| `search` | 知道要找什么、不知道它在哪一层 |
| `aggregate` | 数量、去重计数、求和、最值、均值，可按字段或按位置分组 |
| `batch` | 一次读多个节点的字段 |
| `select` | 把一次筛选的结果存下来，之后用 `selection` 引用 |
| `query` | 前面的工具答不了的问题：写 Python |

常用的走法：

- 从 `list_scenes` 或 `summary` 开始。`tree` 的 `depth` 从根给 2 是到街区层；给某个 `parent` 加 `depth=1` 就是只列下一级。
- `expand` 默认 `format=flat`：每行一件物件，带它所在的编组和路径；`format=tree` 用当前页的物件重建一棵最小祖先树。
  `leaves` 选每件给多少：`full` 全字段，约 200 字节一件；`compact` 是 id、名称、klass、位置，约 100 字节；
  `name` 是 id、名称，约 56 字节。
- `search` 和 `aggregate` 共用一套筛选：`text`（id 或名称）、`kinds`、`ref`、`klass`、`scope`，以及结构化的 `filter`。

`filter` 的写法是 `{字段: {操作符: 值}}`，`{字段: 值}` 等同于 `eq`。操作符有 `eq`、`ne`、`contains`、`in`、
`exists`、`gt`、`gte`、`lt`、`lte`，条件之间是与的关系。字段可以用点号取嵌套的（`transform.position`），
另有几个按所在位置得出的：`parent`、`area`、`block`、`group`、`path`，条件里直接写上级节点的 id。
没有这个字段的记录只有 `exists` 能命中。

## 节点视觉观察

打开 3D-Layout 并切换到目标场景，等待场景保存完成。结构查询仍可离线使用。视觉调用由本机服务验证场景文件和渲染页面的版本。默认连接 `http://127.0.0.1:5173`，自定义端口时设置 `LAYOUT_URL`。插件从场景目录上一层的 `.data/layout-map/control-token` 读取本机凭据，也可指定 `LAYOUT_ROOT` 或 `LAYOUT_MAP_TOKEN`。

| 工具 | 用法 |
|---|---|
| `camera_list` | 用 `node`、`leaf` 或 `selection` 查询默认视图和目标数量 |
| `camera_view` / `camera_focus` | 自动取景并返回图片。可选 `preset: top / perspective` 和 `highlight: false` |
| `camera_adjust` | 传上一帧的 `cameraId`，通过 `orbit`、`elevationDelta` 和 `zoom` 调整 |
| `camera_reset` | 传 `cameraId`，恢复目标的默认取景 |

例如用 `camera_view(scene="thecity-detail", node="<Group ID>")` 查看编组。若有遮挡，用 `camera_adjust(cameraId="…", orbit=45, elevationDelta=15)` 换角度。每次调整返回新的 `cameraId`。镜头保存在 MCP 进程内。视图调用返回原有文本协议和独立 JPEG 图片块，支持图片的 MCP 宿主可直接交给模型。场景保存版本变化后，重新定位节点即可观察新版本。

## 技能 scene-tree-disclosure

插件自带一个技能，ZCode 会把它列进可用技能里。它规定怎么渐进式读取：先判断要的是一个事实、一组完整结果、
一个样本还是一项设计判断，再选最短的工具路径，以及怎么核对 V2 响应（版本、完整性、分页）。
带参数的调用示例在 `skills/scene-tree-disclosure/references/examples.md`，用到时再读。

## 输出协议 scene-tree/2.0

所有工具成功和失败都返回同一个外层结构，不适用的字段是 `null`：

| 字段 | 内容 |
|---|---|
| `bytes` | 整段 JSON 的 UTF-8 字节数，排在最前面 |
| `ok`、`error` | 是否成功。失败时 `error` 里有稳定的 `code`、`message`、`recoverable` 和 `details`；MCP 的 `isError` 与 `ok` 相反 |
| `scene`、`revision`、`scope` | 读的是哪个场景的哪个版本；`scope` 是这批数据所属的节点 |
| `coverage` | 请求的数据给全了没有；没给全时 `reasons` 说明原因 |
| `pagination` | `total`、`returned`、`offset`、`limit`、`hasMore`、`nextOffset` |
| `data`、`warnings` | 业务数据；非致命的提醒，比如标注没复核、字段是候选分析的结果 |

- 完整性和分页是两回事：条目给全了但长字段被截断时，`coverage.complete` 是 `false` 而 `hasMore` 是 `false`。
  主动选了简略档（比如 `leaves=name`）不算不全。
- `nextOffset = offset + returned`。返回的条数可能因为硬上限少于 `limit`，所以翻页一律用 `nextOffset`。
- `revision` 是场景文件内容的哈希。翻页时带上 `expectedRevision`，场景在中途变了会返回 `SCENE_CHANGED`。
- 每个工具有 48,000 字节的硬上限：ZCode 给 MCP 结果的预算是 50,000 字节，超了只保留开头。
  列表类工具超了会自动少给几行，`coverage.reasons` 里带 `byte_budget`；一行都放不下才报 `BUDGET_EXCEEDED`。
  这是固定上限，不是可配置的输出预算。
- `expand` 和 `search` 的 `dryRun=true` 只报数量和预估大小：条数是精确的，字节数是估算。

其他约定：

- 节点可以用 id 或名称定位。名称重名时返回 `NODE_AMBIGUOUS` 和候选列表，不替模型挑。
- 叶子没有名称时用 id 顶上。
- `klass` 只存在于部分场景的数据里。场景没有这个字段时，`summary` 里是 `null`，按 `klass` 筛选会返回 `KLASS_MISSING`。
- `node` 里没点名要的字段太大时只给规模（`omitted`），想看内容用 `fields` 只点名这一个字段。
- `select` 的结果集存在服务器进程的内存里，最多 32 个、30 分钟过期，场景文件一变就失效（`SELECTION_EXPIRED`）；
  服务器重启后也没了。
- 地形基底和未归属的物件不进 `search`、`aggregate`、`expand`，用 `where` 查。

## query 的边界

模型写的代码在一个短命子进程里跑：

1. 文档是主进程传进去的内存副本，子进程里没有文件路径，跑完即弃。
2. 代码的 `__builtins__` 里没有 `open`、`exec`、`eval`、`__import__`。
3. 审计钩子拦住 `import`、再 `exec`、读写文件、联网、起子进程、注册表、动态库这类事件。
4. 超时默认 10 秒，输出保留在约 46 KB 内，超出时留首尾。出错时 `ok` 为 `false`，traceback 在
   `error.details` 里，已经 print 出来的内容在 `data.stdout`。

这是策略加固，不是沙箱。Python 没有可靠的进程内沙箱：代码能通过帮助函数的 `__globals__`
摸到真正的 builtins，已经加载过的模块（比如 `os`）也取得到。第 3 条才是真正的执行层，
第 2 条只是减少无意犯错。测试里有两个用例专门记录这条边界。

## 配置

- `scenes_root`：场景根目录，下面每个子目录是一个场景。默认指向本机 3D-Layout 的 scenes。
- `default_scene`：工具不传 `scene` 时用哪个。留空时，只有一个场景就自动选它，否则会列出可选项。

服务器需要 `python`（3.8 以上，开发时用的是 3.9）在 PATH 上，不依赖任何第三方包。
ZCode 进程里找不到 `python` 的话，把 `plugin.json` 里的 `command` 改成 `py`，`args` 最前面加 `"-3"`。

## 测试

在这个目录下运行：

```
PYTHONPATH=mcp python -B -m unittest discover -s tests
```

共 98 个用例，覆盖建树、十一个工具、统一协议、分页和硬上限、沙箱拦截、MCP 的 stdio 协议。

## 已知限制

- 没有可配置的输出预算，只有 48,000 字节的硬上限。
- 读的是磁盘文件，看不到编辑器里没保存的修改。中心点按物件位置算，不含模型自身尺寸。
- 源码里不出现场景文件名的完整字面量，原因见 `mcp/scene_tree.py` 里 `SCENE_FILE` 的注释。
