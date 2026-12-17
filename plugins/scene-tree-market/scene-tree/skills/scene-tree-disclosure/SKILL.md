---
name: scene-tree-disclosure
description: 使用 scene-tree MCP 渐进式读取大型三维场景树。用户要求理解场景分区、定位物件、查询归属、统计模型、检查布局疑点，或需要在编辑前确定对象范围时使用。适用于 3D-Layout 的城市、室内等场景，支持从名称、ID、选中物件或全局问题开始检索。
---

# 渐进式读取场景树

先判断用户需要的是一个事实、一组完整结果、一个样本，还是一项设计判断。让工具扫描必要的数据，只把能改变判断的结果带入上下文。证据足够时立即停止。

## 选择最短读取路径

以当前注册的工具和参数为准。首次接触未知结构时用 `summary` 查看层级、单位、坐标系、对象口径和可用字段。已知目标时直接定位。场景不明确时用 `list_scenes`，优先利用用户给出的路径、ID 或当前选择消歧。

| 用户要解决的问题 | 首次调用 | 何时继续 |
|---|---|---|
| 了解整个场景 | `summary` | 要解释分区时用 `tree(depth=1, geo=false)`，仅展开相关分支 |
| 查找名称、标签或模型引用 | `search` | 查看候选路径，必要时限定 scope 或 kinds |
| 反查已选物件 | `where(leaf=物件ID)` | 需要功能语境时用 `node` 读父节点 |
| 查看一个或多个已知容器 | `node` 或 `batch` | 查看子级用 `tree(parent=ID, depth=1)` |
| 统计数量、分布、排名 | `aggregate` | 只在需要解释异常分组时抽取实例 |
| 列出某分支下的物件 | `expand` | 依据用户是否要求完整清单决定是否翻页 |
| 多次分析同一批匹配对象 | `select` | 将 selectionId 作为 selection 传给 search 或 aggregate |
| 查看模型尺寸、朝向或物件占地范围 | `geometry` | `detail=footprint` 看栅格摘要，`node`/`leaf`/`selection` 看世界包围盒 |
| 查重叠、间距或最近邻 | `overlaps` / `nearest` | 先 `scope=within` 定位内部问题，再 `cross` 查外部；`shape` 按精度选 aabb/obb/footprint |
| 摆放或对齐物件 | `place` / `align` / `arrange` | 预览后先 `layout_check` 复核重叠/越界/接地，再 `transaction` commit |
| 规则无法用结构化接口表达 | `query` | 在受限环境内计算，只打印统计、异常 ID 和少量证据 |

具体调用参数、示例和预期判断见 [查询示例](references/examples.md)。只在需要对应示例时读取。

## 观察节点

需要确认遮挡、朝向或与周围设施的关系时，定位节点后单独调用 `camera_view`，将读取响应里的 `revision` 作为 `expectedRevision`。也可以直接观察 `leaf` 或已有的 `selection`。默认高亮成员、保留周围场景。画面不足时用当前 `cameraId` 调用 `camera_adjust`。收到 `SCENE_CHANGED` 时重新读取并定位。渲染器离线时，仍可继续使用结构查询。

## 逐步增加信息量

1. 确定范围。先确认场景，再用稳定 ID 锁定目标。不要假定层级一定是 Area → Block → Group → Object。名称重复时比较祖先路径；仍有多个合理目标且会改变结果时，列出候选让用户选择。
2. 选取字段。只需身份用 `leaves=name`，需要位置用 `compact`，确实需要旋转、缩放或原始属性才用 `full`。可用 `fields` 时直接指定必需字段。默认跳过地形采样、网格和无关标注。
3. 控制规模。未知的大分支先看节点计数或用 `dryRun=true` 估算。先缩小范围、过滤或聚合，再决定是否展开。列表从 20 条左右开始。单个响应有 48,000 字节的硬上限，放不下时工具会自动少给几行，`coverage.reasons` 里带 `byte_budget`，按 `nextOffset` 接着读。估算结果不能充当实际读取证据。
4. 按任务停止。问数量就返回统计，问举例就明确样本范围，问全部就完成分页或用覆盖全范围的计算。对全局检查优先返回检查数、异常数和代表性 ID。不要逐页读取正常物件来证明没有异常。
5. 长任务只保留场景版本、目标 ID、筛选条件、已覆盖范围、续读位置和关键证据。集合的 sample 只用于举例。集合过期时用原条件重新创建并核对版本。

## 核对 V2 响应

- 先检查 `ok` 和 `error`，再读取 `data`。空结果、工具失败和未检查是三种不同情况。检查 `warnings` 是否影响结论。
- 记录首次成功读取的 `scene` 和 `revision`。同一轮对照、分页或复核携带 `expectedRevision`。出现 `SCENE_CHANGED` 时放弃受影响的旧页和集合，从新版本重算相关结论。
- 查看 `coverage.complete` 和 `reasons`。完整性只针对本次请求范围及投影字段。摘要的 Top K、样本和被裁剪字段不能证明全局不存在某项。
- 列表检查 `pagination.total/returned/hasMore/nextOffset`。需要续读时只替换 offset，保持筛选、排序和版本一致。使用服务端给出的 nextOffset，不能用 limit 推算。偏移不前进时停止重复调用，减少字段或缩小范围。
- 即使 hasMore 为 false，也检查字段裁剪、部分失败和 stdout 截断。对缺失字段定向重读；对截断的 query 改写为聚合或分段计算。分页的 total 可能是分组数或包含祖先的行数，统计物件优先使用 aggregate。
- `NODE_AMBIGUOUS` 用候选路径消歧，`KLASS_MISSING` 改查实际存在的 ref、名称或标签并说明匹配口径，`BUDGET_EXCEEDED` 减少字段或请求更小的子树。不能恢复时说明未覆盖的范围。

## 几何分析与摆放

`geometry`、`overlaps`、`nearest`、`layout_check` 离线可用，读模型库 GLB/meta 尺寸；模型缺失或 GLB 解析失败时看 `warnings`（`GEOMETRY_FALLBACK` 表示回退到 meta 盒子尺寸）。栅格默认 1 米一格，结论要说明口径（`shape`、`cell`、`tol`）和近似误差；重叠/越界结果只是筛点，不宣称无穿模。

摆放流程：`place` / `align` / `arrange` / `transform` 只返回 `planId` 预览；用 `layout_check` 检查候选 `updates`（或带 `check=true` 拿摘要），确认 `passed` 和 `summary` 后再 `transaction` commit。预览可能过期，场景版本变了要重新预览；不把预览当已完成。

## 诊断和编辑前交接

场景树反映磁盘文档。需要判断当前画面时，先核实运行时与文档是否对应。将标注事实、程序计算和设计推测分开；保留待复核、候选路网等来源限定。

原点距离、语义归属和近似范围只能筛出空间疑点。确认碰撞、接地、净距和连通性时调用几何工具（`geometry`/`overlaps`/`nearest`/`layout_check`），并检查跨街区邻居。视觉判断交给可用的观察工具。缺少验证条件时明确哪些结论尚未证实。

本技能只读。编辑前向执行工具提供场景版本、目标 ID 或有效集合、用户约束、需保持不变的对象和待验证事项。不要将查询成功表述成编辑完成。

回答先给结论，再按需要说明范围、计数口径、关键路径或 ID，以及影响判断的限制。无需逐条复述工具调用。
