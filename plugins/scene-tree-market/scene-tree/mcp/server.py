#!/usr/bin/env python3
"""scene-tree MCP 服务器（STDIO）。

给模型一套按层级检索 3D-Layout 场景树的只读工具：列出场景、概况、列骨架、节点详情、展开、
反查、搜索、聚合、批量读取、结果集，外加一个受限的自定义 Python 查询。协议是换行分隔的
JSON-RPC，只用标准库，插件不依赖任何第三方包。

所有工具的返回都走统一协议 scene-tree/2.0（见 protocol.py）：ok 为 false 时 isError 也是 true。

环境变量：
  SCENE_TREE_ROOT           场景根目录，下面每个子目录是一个场景
  SCENE_TREE_DEFAULT_SCENE  不传 scene 时默认用哪个场景；留空时只有一个场景就自动选它

单独运行（排查用）：
  python server.py --help
"""

import json
import os
import sys
import traceback

import camera
import editing
import protocol
import scene_tree
import search
import selection
from tree_model import ToolError

VERSION = "0.3.0"
PROTOCOL_VERSION = "2025-06-18"

READ_ONLY = {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False}
# query 会执行模型写的代码。它在受限子进程里跑、设计上是只读的，但那是策略加固
# 而不是沙箱，所以不向宿主声明 readOnlyHint。
CODE_TOOL = {"destructiveHint": False, "openWorldHint": False}

SCENE_ARG = {
    "type": "string",
    "description": "场景 id，即场景根目录下的子目录名。没有默认场景，每次都要传；不确定有哪些就用 list_scenes 看",
}
REVISION_ARG = {
    "type": "string",
    "description": "可选。上次响应里的 revision。对不上时返回 SCENE_CHANGED，用来保证翻页期间场景没变",
}
LIMIT_ARG = {"type": "integer", "description": "最多返回多少条，默认 50，最大 500"}
OFFSET_ARG = {"type": "integer", "description": "跳过前面多少条，用 nextOffset 接着读，默认 0"}
FIELDS_ARG = {
    "type": "array",
    "items": {"type": "string"},
    "description": "可选。每条结果多带这几个字段；长值只给规模。默认不带 transform",
}
FILTER_ARG = {
    "type": "object",
    "description": (
        "结构化过滤：{字段: {操作符: 值}}，也接受 {字段: 值}（等同于 eq）。操作符：eq、ne、contains、in、"
        "exists、gt、gte、lt、lte。条件之间是与的关系；没有这个字段的记录只有 exists 能命中。"
        "物件和节点的字段都能用（点号取嵌套的，如 transform.position），另有按位置得出的 parent、area、"
        "block、group、path"
    ),
}
SEARCH_FILTERS = {
    "scope": {"type": "string", "description": "可选。只在这个节点的子树里找，给 id 或唯一名称"},
    "text": {"type": "string", "description": "可选。按 id 或名称找，不分大小写"},
    "kinds": {
        "type": "array",
        "items": {"type": "string", "enum": ["scene", "area", "block", "group", "object"]},
        "description": "可选。只找这几种：scene、area、block、group、object。不填就是全部",
    },
    "ref": {"type": "string", "description": "可选。只要用这个模型引用的物件"},
    "klass": {"type": "string", "description": "可选。只要这个类别的物件；场景没有 klass 时返回 KLASS_MISSING"},
    "match": {
        "type": "string",
        "enum": ["exact", "contains", "regex"],
        "description": "text 怎么比：完全相等、包含（默认）、正则",
    },
    "filter": FILTER_ARG,
}
SELECTION_ARG = {"type": "string", "description": "可选。改用 select 存下来的结果集，这时不能再带筛选条件"}

TOOLS = (
    {
        "name": "list_scenes",
        "description": (
            "列出可用的场景：id 和文件字节数。不知道有哪些场景、或别的工具报 SCENE_NOT_FOUND 时先调它。"
            "name 按子串筛 id 和名称，不分大小写。显示名称只有已经读过的场景才有（读名称要解析整个文件）。"
        ),
        "properties": {
            "name": {"type": "string", "description": "可选。只留 id 或名称里包含这段文字的场景"},
            "limit": LIMIT_ARG,
            "offset": OFFSET_ARG,
        },
        "annotations": READ_ONLY,
        "handler": scene_tree.tool_list_scenes,
    },
    {
        "name": "summary",
        "description": (
            "场景概况：磁盘形态、各层节点数、物件数、类别和模型引用的分布、节点带哪些标注字段、"
            "整体范围、每个区域的件数和中心。第一次接触一个场景先调它，约 4 KB。"
            "清单类的内容是 Top K，没给全的在对应的 omitted 里写了省略多少。"
        ),
        "properties": {
            "scene": SCENE_ARG,
            "expectedRevision": REVISION_ARG,
            "limit": {"type": "integer", "description": "各区域表最多列多少行，默认 40"},
        },
        "annotations": READ_ONLY,
        "handler": scene_tree.tool_summary,
    },
    {
        "name": "tree",
        "description": (
            "列骨架，不含叶子：从 parent（默认根）往下 depth 层，一行一个节点，先序排列，"
            "depth 是相对起始节点的层数。默认 depth=2，即到街区层；depth=1 就是只列下一级，depth=0 是节点自己。"
            "每行带各层子节点数和叶子总数；geo=true 时带 center 和 viewHeight，可以直接喂给 "
            "layout_map_focus。name 给正则时只留命中项和它们的祖先，data 里分别给了匹配数和祖先数。"
            "每行约 60 到 120 字节，默认每页 300 行，用 pagination.nextOffset 接着取。"
        ),
        "properties": {
            "scene": SCENE_ARG,
            "expectedRevision": REVISION_ARG,
            "parent": {"type": "string", "description": "起始节点的 id 或唯一名称。不填时从根开始"},
            "depth": {"type": "integer", "description": "相对起始节点往下展开几层，默认 2"},
            "name": {"type": "string", "description": "可选，正则。按节点 id 或名称筛选，不分大小写"},
            "limit": {"type": "integer", "description": "最多返回多少行，默认 300"},
            "offset": OFFSET_ARG,
            "geo": {"type": "boolean", "description": "每行是否带 center 和 viewHeight，默认 true"},
            "fields": {
                "type": "array",
                "items": {"type": "string"},
                "description": "可选。把节点的这些字段带到行里，如 review、note、objectCount；长值只给规模",
            },
        },
        "annotations": READ_ONLY,
        "handler": scene_tree.tool_tree,
    },
    {
        "name": "node",
        "description": (
            "一个节点自身的字段。详细版的标注都在这里，比如 extent、objectCount、roadNetwork、"
            "review、note、observed、basis、source。容器字段（areas、blocks、groups、objects）只给数量；"
            "没点名要的字段太大会只给规模（omitted），想看完整内容就用 fields 只点名这一个字段。"
            "node 给 id 或唯一的名称。"
        ),
        "properties": {
            "scene": SCENE_ARG,
            "expectedRevision": REVISION_ARG,
            "node": {"type": "string", "description": "节点的 id 或唯一名称"},
            "fields": {
                "type": "array",
                "items": {"type": "string"},
                "description": "可选。只要这几个字段；只点名一个时这个字段给到最宽",
            },
            "width": {"type": "integer", "description": "单个字段最多显示多少字，默认 300，最大 20000"},
        },
        "required": ["node"],
        "annotations": READ_ONLY,
        "handler": scene_tree.tool_node,
    },
    {
        "name": "expand",
        "description": (
            "展开一个节点下的物件。默认 format=flat：扁平列表，每行是一件物件，带它所在的编组（group）"
            "和路径（path），用 limit/offset 按物件顺序分页。format=tree 时用当前页的物件重建一棵最小祖先树，"
            "祖先会跨页重复，物件不会。leaves 选每件给多少：full 是全字段，约 200 字节一件；compact 是 id、"
            "名称、klass、位置，约 100 字节一件；name 是 id、名称，约 56 字节一件。filter 按字段筛物件，"
            "klass 是按类别筛的简写。默认每页 50 件，最多 500 件；超过 48,000 字节时自动少给几行，"
            "coverage.reasons 里会有 byte_budget。dryRun=true 只报数量和预估大小，不出清单。"
            "表头里 leafTotal 是这个节点下的全部物件，leafShown 是筛完之后符合条件的总数。"
        ),
        "properties": {
            "scene": SCENE_ARG,
            "expectedRevision": REVISION_ARG,
            "node": {"type": "string", "description": "要展开的节点，给 id 或唯一名称"},
            "leaves": {
                "type": "string",
                "enum": ["full", "compact", "name"],
                "description": "叶子给多少信息，默认 compact",
            },
            "klass": {"type": "string", "description": "可选。只看这个类别的物件"},
            "format": {"type": "string", "enum": ["flat", "tree"], "description": "默认 flat"},
            "fields": FIELDS_ARG,
            "filter": FILTER_ARG,
            "limit": LIMIT_ARG,
            "offset": OFFSET_ARG,
            "dryRun": {"type": "boolean", "description": "只报数量和预估大小，不出清单，默认 false"},
        },
        "required": ["node"],
        "annotations": READ_ONLY,
        "handler": scene_tree.tool_expand,
    },
    {
        "name": "where",
        "description": (
            "反查一个物件属于哪条路径。给物件 id 或名称（id 优先），返回它在哪个区域、街区、编组下，"
            "也可能在地形基底或未归属里，并给出它的名称、类别、位置和模型引用。同名物件全部返回，"
            "用 limit/offset 翻页。layout_map_find_assets 给了物件 id 之后，用它找归属。"
        ),
        "properties": {
            "scene": SCENE_ARG,
            "expectedRevision": REVISION_ARG,
            "leaf": {"type": "string", "description": "物件的 id 或名称"},
            "limit": LIMIT_ARG,
            "offset": OFFSET_ARG,
        },
        "required": ["leaf"],
        "annotations": READ_ONLY,
        "handler": scene_tree.tool_where,
    },
    {
        "name": "search",
        "description": (
            "跨层级搜索节点和物件：知道目标的一部分信息、不知道它在树里哪个位置时用。"
            "text 按 id 或名称找（match 选 exact、contains、regex，不分大小写）；kinds 限定 scene、area、"
            "block、group、object；ref 按模型引用、klass 按类别；filter 做结构化过滤，字段之间是与的关系。"
            "filter 里还能用按位置得出的字段：parent、area、block、group、path。scope 限定在某个节点的子树内。"
            "返回扁平列表，每条带 kind、id、name、path；fields 可以多带几个字段，默认不带 transform。"
            "没有命中时返回空列表，不算错误。dryRun=true 只报数量和预估大小。"
            "selection 引用 select 存下的结果集，这时不能再带筛选条件。"
        ),
        "properties": {
            "scene": SCENE_ARG,
            "expectedRevision": REVISION_ARG,
            "scope": SEARCH_FILTERS["scope"],
            "text": SEARCH_FILTERS["text"],
            "kinds": SEARCH_FILTERS["kinds"],
            "ref": SEARCH_FILTERS["ref"],
            "klass": SEARCH_FILTERS["klass"],
            "match": SEARCH_FILTERS["match"],
            "filter": FILTER_ARG,
            "fields": FIELDS_ARG,
            "limit": LIMIT_ARG,
            "offset": OFFSET_ARG,
            "dryRun": {"type": "boolean", "description": "只报数量和预估大小，不出清单，默认 false"},
            "selection": SELECTION_ARG,
        },
        "annotations": READ_ONLY,
        "handler": search.tool_search,
    },
    {
        "name": "aggregate",
        "description": (
            "聚合统计，在本地算完只把结果给模型：哪种模型用得最多、哪个街区物件最多、有多少种模型引用。"
            "metric 必填：count、distinct、sum、min、max、avg、missing；除了 count 都要用 field 指定字段。"
            "groupBy 按字段或按位置分组（kind、klass、ref、parent、area、block、group、review 等）。"
            "filter 的写法和 search 一样，scope、kind 限定范围。数值统计会跳过缺失和非数值的值，"
            "并在 data 的 missing、nonNumeric 里报数。分页作用于分组，排序在统计之后做。"
            "selection 引用 select 存下的结果集。"
        ),
        "properties": {
            "scene": SCENE_ARG,
            "expectedRevision": REVISION_ARG,
            "scope": SEARCH_FILTERS["scope"],
            "kind": {
                "type": "string",
                "enum": ["scene", "area", "block", "group", "object"],
                "description": "可选。只统计这一种；不填就是全部",
            },
            "groupBy": {
                "type": "string",
                "description": "可选。按这个字段分组；area、block、group、parent 是按所在位置分的",
            },
            "metric": {
                "type": "string",
                "enum": ["count", "distinct", "sum", "min", "max", "avg", "missing"],
                "description": "统计什么",
            },
            "field": {"type": "string", "description": "统计哪个字段；count 不需要"},
            "filter": FILTER_ARG,
            "order": {"type": "string", "enum": ["asc", "desc"], "description": "分组按统计值排序，默认 desc"},
            "limit": LIMIT_ARG,
            "offset": OFFSET_ARG,
            "selection": SELECTION_ARG,
        },
        "required": ["metric"],
        "annotations": READ_ONLY,
        "handler": search.tool_aggregate,
    },
    {
        "name": "batch",
        "description": (
            "一次读取多个节点的字段，减少来回调用。nodes 最多 50 个，给 id 或唯一名称，输出顺序和输入一致。"
            "fields 不给就是全部字段；某个节点找不到时它那一项带 error，不影响其他项。"
        ),
        "properties": {
            "scene": SCENE_ARG,
            "expectedRevision": REVISION_ARG,
            "nodes": {
                "type": "array",
                "items": {"type": "string"},
                "description": "节点的 id 或唯一名称，最多 50 个",
            },
            "fields": FIELDS_ARG,
            "width": {"type": "integer", "description": "单个字段最多显示多少字，默认 300"},
        },
        "required": ["nodes"],
        "annotations": READ_ONLY,
        "handler": scene_tree.tool_batch,
    },
    {
        "name": "select",
        "description": (
            "把一次筛选的结果存在服务器里，换回一个 selectionId，之后 search 和 aggregate 用 selection "
            "参数引用，不用来回传一大串 id。筛选参数和 search 相同（scope、text、kinds、ref、klass、match、"
            "filter）。结果集存在服务器进程的内存里，最多 32 个、30 分钟过期，场景文件一变就失效"
            "（SELECTION_EXPIRED）。"
        ),
        "properties": {
            "scene": SCENE_ARG,
            "expectedRevision": REVISION_ARG,
            "scope": SEARCH_FILTERS["scope"],
            "text": SEARCH_FILTERS["text"],
            "kinds": SEARCH_FILTERS["kinds"],
            "ref": SEARCH_FILTERS["ref"],
            "klass": SEARCH_FILTERS["klass"],
            "match": SEARCH_FILTERS["match"],
            "filter": FILTER_ARG,
        },
        "annotations": READ_ONLY,
        "handler": selection.tool_select,
    },
    {
        "name": "query",
        "description": (
            "自定义 Python 查询。前面的工具答不了的问题再用它：聚合、空间筛选、跨层统计、一致性检查。\n"
            "代码在受限子进程里跑：不能读写文件、不能联网、不能起进程、不能 import；"
            "超时默认 10 秒；输出保留在约 46 KB 内，超出时留首尾。出错时 ok 为 false，traceback 在 "
            "error.details 里，已经 print 出来的内容在 data.stdout。\n"
            "可用变量：\n"
            "- doc：已解析的场景文档（内存副本）\n"
            "- nodes：全部节点的先序列表；top：根节点。节点属性 kind、id、name、depth、parent、children、"
            "leaves、total；方法 path() 返回路径字符串，all_leaves() 返回子树全部叶子\n"
            "- 模块：json、re、math、collections、itertools\n"
            "- 函数：position(叶子) 得 [x, y, z]；bounds_of(叶子列表) 得 (lo, hi)；"
            "klass(叶子) 得类别或 None；geo_of(叶子列表) 得 center 和 viewHeight\n"
            "- print 输出结果\n"
            "例：按区域统计类别\n"
            "for n in top.children:\n"
            "    c = collections.Counter(klass(o) for o in n.all_leaves())\n"
            "    print(n.name, n.total, dict(c.most_common(3)))"
        ),
        "properties": {
            "scene": SCENE_ARG,
            "expectedRevision": REVISION_ARG,
            "code": {"type": "string", "description": "Python 源码，在受限子进程里执行"},
            "timeout": {"type": "integer", "description": "超时秒数，默认 10，最大 30"},
        },
        "required": ["code"],
        "annotations": CODE_TOOL,
        "handler": scene_tree.tool_query,
    },
)

INSTRUCTIONS = (
    "这些工具用于按层级检索 3D-Layout 的场景树（区域、街区、编组、物件），全部只读，响应协议是 scene-tree/2.0。"
    "每次调用都返回同一个外层结构：先看 ok 和 error；revision 是场景版本，翻页时用 expectedRevision 带上；"
    "pagination.hasMore 为 true 时用 nextOffset 接着读；coverage.complete 为 false 时 reasons 说明缺了什么。"
    "常用顺序：list_scenes 列场景，summary 看概况，tree 列骨架，expand 分页看物件，node 或 batch 看节点标注。"
    "知道要找什么但不知道在哪一层时用 search；要数量和排名时用 aggregate；where 反查物件归属；"
    "结果集很大又要反复用时先 select。query 是兜底：前面的工具答不了的聚合、空间筛选、跨层统计再写 Python。"
    "单个结果超过 50,000 字节会被 ZCode 截断，所以每个工具都有 48,000 字节的硬上限，超了会自动少给几行。"
    "渐进式读取的做法（先判断要的是一个事实、一个样本还是完整结果，再选最短的工具路径）见 scene-tree-disclosure 技能。"
)


CAMERA_TARGET = {"scene": SCENE_ARG, "expectedRevision": REVISION_ARG,
                 "node": {"type": "string"}, "leaf": {"type": "string"}, "selection": SELECTION_ARG}
CAMERA_VIEW = dict(CAMERA_TARGET, preset={"type": "string", "enum": list(camera.PRESETS)}, highlight={"type": "boolean"})
CAMERA_STATE = {"cameraId": {"type": "string"}, "expectedRevision": REVISION_ARG}
TOOLS += tuple({"name": name, "description": description, "properties": properties, "handler": handler,
                "annotations": READ_ONLY, "required": required}
               for name, description, properties, handler, required in (
    ("camera_list", "列出节点、物件或选择集可用的自动相机", CAMERA_TARGET, camera.list_cameras, []),
    ("camera_view", "自动取景并返回 JPEG 图片。指定 node、leaf 或 selection", CAMERA_VIEW, camera.view, []),
    ("camera_focus", "将相机聚焦到新的节点、物件或选择集并观察", CAMERA_VIEW, camera.view, []),
    ("camera_adjust", "围绕当前目标旋转、调整俯角和缩放，直接返回新图", dict(
        CAMERA_STATE, orbit={"type": "number"}, elevationDelta={"type": "number"}, zoom={"type": "number"},
        preset=CAMERA_VIEW["preset"], highlight=CAMERA_VIEW["highlight"]), camera.adjust, ["cameraId"]),
    ("camera_reset", "恢复目标的默认观察角度并返回新图", CAMERA_STATE, camera.reset, ["cameraId"]),
))


TOOLS += (
    {"name": "arrange", "description": "预览沿 x 或 z 轴居中等距排列。spacing 为中心距（米）。返回 planId 和变换预览。",
     "properties": dict(CAMERA_TARGET, axis={"type": "string", "enum": ["x", "z"]}, spacing={"type": "number"}),
     "handler": editing.arrange, "annotations": READ_ONLY, "required": ["axis", "spacing"]},
    {"name": "transaction", "description": "提交排列预览，或撤销当前场景最后一笔由该计划产生的编辑。",
     "properties": {"scene": SCENE_ARG, "expectedRevision": REVISION_ARG, "planId": {"type": "string"},
                    "action": {"type": "string", "enum": ["commit", "undo"]}},
     "handler": editing.transaction, "annotations": {"readOnlyHint": False, "destructiveHint": True},
     "required": ["scene", "planId", "action"]},
)


def log(message):
    """诊断信息走 stderr（UTF-8）。stdout 只留给协议。"""
    stream = getattr(sys.stderr, "buffer", None)
    if stream is not None:
        stream.write(("[scene-tree] " + message + "\n").encode("utf-8", "replace"))
        stream.flush()


class RpcError(Exception):
    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code
        self.message = message


def tool_list():
    tools = []
    for entry in TOOLS:
        schema = {"type": "object", "properties": entry["properties"], "additionalProperties": False}
        if entry.get("required"):
            schema["required"] = entry["required"]
        tools.append({
            "name": entry["name"],
            "description": entry["description"],
            "inputSchema": schema,
            "annotations": entry["annotations"],
        })
    return tools


def find_tool(name):
    for entry in TOOLS:
        if entry["name"] == name:
            return entry
    return None


def failure(tool, store, error, args):
    """把 ToolError 组成错误响应。这次调用读到了场景的话，场景和版本取自它；没读到就是 null。"""
    details = dict(error.details)
    scene_id = details.pop("scene", None)
    scene = store.loaded
    if scene is None or (scene_id is not None and scene.id != scene_id):
        scene = store.peek(scene_id)
    return protocol.error_body(tool, error, details, scene)


def call_tool(store, params):
    if not isinstance(params, dict):
        raise RpcError(-32602, "tools/call 的参数必须是一个对象")
    name = params.get("name")
    tool = find_tool(name)
    if tool is None:
        body = protocol.error_body(name, ToolError("UNKNOWN_TOOL", "未知工具：%s" % name), {})
        return {"content": [{"type": "text", "text": protocol.render(body)}], "isError": True}
    args = params.get("arguments")
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError:
            args = {}
    store.loaded = None
    image = None
    try:
        result = tool["handler"](store, args)
        text = protocol.finish(tool["name"], result)
        image = getattr(result, "image", None)
        ok = True
    except ToolError as error:
        text = protocol.render(failure(tool["name"], store, error, args))
        ok = False
    except Exception as error:
        traceback.print_exc(file=sys.stderr)
        broken = ToolError("INTERNAL", "%s: %s" % (type(error).__name__, error))
        text = protocol.render(failure(tool["name"], store, broken, args))
        ok = False
    content = [{"type": "text", "text": text}]
    if image is not None:
        content.append(image)
    return {"content": content, "isError": not ok}


def handle(store, message):
    method = message.get("method")
    if method == "initialize":
        params = message.get("params") if isinstance(message.get("params"), dict) else {}
        version = params.get("protocolVersion")
        return {
            "protocolVersion": version if isinstance(version, str) else PROTOCOL_VERSION,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": "scene-tree", "version": VERSION},
            "instructions": INSTRUCTIONS,
        }
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": tool_list()}
    if method == "tools/call":
        return call_tool(store, message.get("params"))
    raise RpcError(-32601, "不支持的方法：%s" % method)


def write(writer, message):
    writer.write((protocol.dumps(message) + "\n").encode("utf-8"))
    writer.flush()


def main():
    if len(sys.argv) > 1 and sys.argv[1] in ("-h", "--help"):
        print(__doc__.strip())
        return
    root = os.environ.get("SCENE_TREE_ROOT") or scene_tree.default_root()
    default_scene = os.environ.get("SCENE_TREE_DEFAULT_SCENE") or ""
    store = scene_tree.Store(root, default_scene)
    log("场景根目录：%s" % (store.root or "未设置"))

    reader, writer = sys.stdin.buffer, sys.stdout.buffer
    while True:
        line = reader.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line.decode("utf-8"))
        except ValueError:
            write(writer, {"jsonrpc": "2.0", "id": None,
                           "error": {"code": -32700, "message": "Parse error", "data": {"position": 0}}})
            continue
        if not isinstance(message, dict) or "id" not in message:
            continue  # 通知不回
        response = {"jsonrpc": "2.0", "id": message["id"]}
        try:
            response["result"] = handle(store, message)
        except RpcError as error:
            response["error"] = {"code": error.code, "message": error.message}
        except Exception as error:
            traceback.print_exc(file=sys.stderr)
            response["error"] = {"code": -32603, "message": "Internal error: %s" % error}
        write(writer, response)


if __name__ == "__main__":
    main()
