# 按任务选择查询

示例场景为 thecity-detail。不同场景使用实际 ID。连续调用时把首次响应的 revision 填入后续请求的 expectedRevision。下文省略重复的版本参数。

## 用户问“机场有哪些？”

先用 search 搜索区域，避免把机场内的每个编组都算作一个机场。

```json
{"scene":"thecity-detail","text":"机场","kinds":["area"],"fields":["id","name","path"],"limit":20}
```

如果返回北机场枢纽区和南机场片区，回答匹配到两个机场相关区域。若要统计独立机场实体，还需验证区域与实体的对应关系。若用户只问北机场分区，直接用 tree。

```json
{"scene":"thecity-detail","parent":"area-north-airport","depth":1,"geo":false}
```

遇到两个“跑道带”，先根据父级区域消歧。要比较两者时保留两个 ID。

## 用户问“这栋建筑属于哪里？”

调用 where。

```json
{"scene":"thecity-detail","leaf":"airp-build-1-1"}
```

路径足以回答时结束。若还要列出同一街区的建筑，先核对街区 ID，再调用 expand。

```json
{"scene":"thecity-detail","node":"block-na-terminal","format":"flat","leaves":"name","offset":0,"limit":2}
```

假如总数是 5，前两页各返回 2 件、末页返回 1 件，则偏移依次为 0、2、4。预算使第一页只返回 1 件时，以 nextOffset 为准。核对物件 ID 是否重复，树形响应中重复出现的祖先不计入物件数。

## 用户问“布置物件用了多少种模型？”

直接调用 aggregate。

```json
{"scene":"thecity-detail","kind":"object","metric":"distinct","field":"ref"}
```

报告不同 ref 的数量、扫描物件数和缺失值。核对基础对象是否纳入统计。不同引用可能指向相同几何资源，不能据此断定网格去重后的数量。

## 用户问“哪些街区待复核？它们集中在哪些区域？”

一次性分析用 search 或 aggregate。若要反复查看同一批对象，先用 select。

```json
{"scene":"thecity-detail","kinds":["block"],"filter":{"review":{"eq":"待复核"}}}
```

再调用 aggregate，将占位值替换为返回的 selectionId。

```json
{"scene":"thecity-detail","selection":"<selectionId>","groupBy":"area","metric":"count","order":"desc"}
```

明细用 search 携带同一 selection 分页读取。检查缺少区域归属的对象。不要用“存在 review 字段”代替“字段值为待复核”。

## 用户问“有没有重复摆放的物件？”

先明确判定条件。若要查同一模型、完全相同 Transform 的候选，可用 query 的 code 执行下面的只读计算。先确认当前工具暴露 top、json 和 all_leaves。

```python
groups = {}
skipped = 0
for obj in top.all_leaves():
    if not obj.get("ref") or not obj.get("transform"):
        skipped += 1
        continue
    key = (obj["ref"], json.dumps(obj["transform"], sort_keys=True))
    groups.setdefault(key, []).append(obj.get("id"))
hits = [ids for ids in groups.values() if len(ids) > 1]
print(len(hits), skipped, [ids[:5] for ids in hits[:5]])
```

分别报告重复组数、跳过数量和示例。这个检查只比较序列化后的记录，不覆盖数值容差、不同引用的相同模型或部分穿模。

## 用户问“这些建筑之间有没有重叠、最近的是谁？”

先确认这批物件的模型库可用。重叠检查默认 footprint（XZ 栅格），精度可以按需要换 obb/aabb。

```json
{"scene":"thecity-detail","node":"block-na-terminal","scope":"within","shape":"footprint","limit":20}
```

只想知道某个目标与周围设施的关系时用 cross，再对单个目标查最近邻。

```json
{"scene":"thecity-detail","leaf":"airp-build-1-1","scope":"cross","shape":"obb","tol":0.05}
```

```json
{"scene":"thecity-detail","leaf":"airp-build-1-1","k":3,"metric":"gap","shape":"obb"}
```

报告 `checked`、`total`、`mode` 和具体 pair，并说明 `shape`/`cell`/`tol`；有 `GEOMETRY_FALLBACK` warning 时说明哪些模型用了 meta 尺寸盒。

## 用户要求“把这个建筑放到候机楼东侧，留 5 米通道，并贴地”

先用 geometry 看目标与参考的占地，再 place 预览放到东侧（+x），gap=5、y=ground、按需 rotY。

```json
{"scene":"thecity-detail","node":"block-na-terminal","position":[0,0],"anchor":"center","y":"ground"}
```

```json
{"scene":"thecity-detail","node":"block-na-terminal","reference":"airp-build-1-1","direction":"+x","gap":5,"align":"center","y":"ground"}
```

预览后执行布局检查，确认没有重叠或越界；`passed` 为 false 时先调整参数而不是直接提交。

```json
{"scene":"thecity-detail","updates":[{"id":"airp-build-1-1","position":[-10.5,0,20]}],"checks":["overlap","bounds","ground"],"within":"block-na-terminal"}
```

确认后先用 transaction 提交预览的 planId。布局检查通过不等于渲染无误，提交后建议再用 camera_view 观察。
