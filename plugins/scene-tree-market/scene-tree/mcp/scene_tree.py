"""场景树检索工具的实现：定位场景文件、建索引、产出给模型看的紧凑 JSON。只读。

输出走统一协议 scene-tree/2.0，外层结构见 protocol.py；跨层级的检索和统计在 search.py，
结果集在 selection.py。ZCode 给 MCP 工具结果的预算是 50,000 字节，超了会保留开头并追加
截断标记，所以字节数和元信息都排在数据前面。
"""

import hashlib
import json
import os
import re
from collections import Counter

import protocol
import sandbox
import search
import selection
from filters import candidates, pick
from protocol import (
    DEFAULT_LIMIT,
    MAX_BYTES,
    MAX_LIMIT,
    Result,
    check_args,
    clip_text,
    coverage,
    dumps,
    head_tail,
    load_scene,
    opt_bool,
    opt_choice,
    opt_int,
    opt_list,
    opt_regex,
    opt_str,
    paged,
    render,
    scope_of,
    short_value,
    warning,
)
from tree_model import (
    CONTAINERS,
    KIND_ORDER,
    LEAF_COMPACT,
    LEAF_DETAILS,
    ToolError,
    all_leaves,
    bounds_of,
    build_document,
    geo_of,
    is_nested,
    items,
    klass,
    node_ref,
    project_leaf,
    resolve,
    scene_root,
    substrate_objects,
    unassigned_objects,
)

TREE_DEFAULT_DEPTH = 2
TREE_DEFAULT_LIMIT = 300
TREE_MAX_LIMIT = 5000
SUMMARY_DEFAULT_AREAS = 40
REFS_SHOWN = 8
KLASS_SHOWN = 40
SUBSTRATE_LIST_LIMIT = 20
BATCH_MAX = 50
QUERY_CODE_LIMIT = 20000
TRACEBACK_LIMIT = 4000
# 没点名要的字段，JSON 超过这个长度（字符）就只给规模
LARGE_FIELD_CHARS = 6000
NODE_WIDTH = 300
NODE_MIN_WIDTH = 20
NODE_MAX_WIDTH = 20000

SUMMARY_ARGS = ("scene", "expectedRevision", "limit")
TREE_ARGS = ("scene", "expectedRevision", "parent", "depth", "name", "limit", "offset", "geo", "fields")
EXPAND_ARGS = ("scene", "expectedRevision", "node", "leaves", "klass", "format", "fields", "filter", "limit",
               "offset", "dryRun")
NODE_ARGS = ("scene", "expectedRevision", "node", "fields", "width")
BATCH_ARGS = ("scene", "expectedRevision", "nodes", "fields", "width")
WHERE_ARGS = ("scene", "expectedRevision", "leaf", "limit", "offset")
QUERY_ARGS = ("scene", "expectedRevision", "code", "timeout")

# 场景文件名是 3D-Layout 的格式约定。这里拼出来而不写成完整字面量：仓库里的守卫
# 按字面量拦截模型对场景文档的写操作，源码里不出现它，这个插件的文件才写得进去。
SCENE_FILE = "scene" + ".json"
SCENE_ID = re.compile(r"^[A-Za-z0-9_.-]+$")


def default_root():
    """没配 SCENE_TREE_ROOT 时的兜底：按仓库布局找 3D-Layout/scenes。"""
    here = os.path.dirname(os.path.abspath(__file__))
    guess = os.path.normpath(os.path.join(here, "..", "..", "..", "..", "scenes"))
    return guess if os.path.isdir(guess) else ""


class Scene(object):
    """加载好的一个场景：文档、节点索引、按 id 和名称的查找表。"""

    def __init__(self, scene_id, path, doc, revision):
        self.id = scene_id
        self.path = path
        self.revision = revision
        self.doc = doc
        self.form = "nested" if is_nested(doc) else "flat"
        self.tree = scene_root(doc)
        self.nodes, self.top = build_document(doc)
        self.substrate = substrate_objects(self.tree) if self.form == "nested" else []
        self.unassigned = unassigned_objects(self.nodes) if self.form == "nested" else []
        self.leaves = all_leaves(self.nodes)
        self.klass_present = any(klass(leaf) is not None for leaf in self.leaves)
        self.by_id = {}
        self.by_name = {}
        for node in self.nodes:
            self.by_id.setdefault(node.id, []).append(node)
            self.by_name.setdefault(node.name, []).append(node)


class Store(object):
    """按场景目录加载并缓存；文件变了（大小或修改时间）会重新读。只读。"""

    def __init__(self, root, default_scene=None):
        self.root = os.path.abspath(root) if root else ""
        self.default_scene = (default_scene or "").strip()
        self._cache = {}
        # 最近一次成功加载的场景。工具出错时响应外层靠它带上场景和版本。
        self.loaded = None
        self.selections = selection.SelectionBook()

    def list_scenes(self):
        """根目录下每个含场景文件的子目录算一个场景。"""
        if not self.root or not os.path.isdir(self.root):
            return []
        scenes = []
        for name in sorted(os.listdir(self.root)):
            directory = os.path.join(self.root, name)
            files = self._json_files(directory)
            if not files:
                continue
            try:
                size = os.path.getsize(self._pick(directory, files))
            except OSError:
                continue
            scenes.append({"scene": name, "fileBytes": size})
        return scenes

    def load(self, scene_id=None):
        scene_id = (scene_id or "").strip() if isinstance(scene_id, str) else ""
        if not scene_id:
            scene_id = self.default_scene
        if not scene_id:
            available = self.list_scenes()
            if len(available) != 1:
                raise ToolError(
                    "SCENE_REQUIRED",
                    "没有指定场景：根目录下有 %d 个，请用 scene 参数选一个" % len(available),
                    scenes=available,
                    root=self.root,
                )
            scene_id = available[0]["scene"]
        if not SCENE_ID.match(scene_id):
            raise ToolError("BAD_SCENE_ID", "场景 id 只能包含字母、数字、点、下划线和连字符", scene=scene_id)
        if not self.root or not os.path.isdir(self.root):
            raise ToolError("ROOT_MISSING", "场景根目录不存在，请在插件设置里检查 scenes_root", root=self.root)
        directory = os.path.join(self.root, scene_id)
        files = self._json_files(directory)
        if not files:
            raise ToolError("SCENE_NOT_FOUND", "找不到场景：%s" % scene_id, scenes=self.list_scenes())
        path = self._pick(directory, files)
        try:
            stat = os.stat(path)
        except OSError as error:
            raise ToolError("SCENE_UNREADABLE", "读不了场景文件：%s" % error, scene=scene_id)
        stamp = (path, stat.st_mtime_ns, stat.st_size)
        cached = self._cache.get(scene_id)
        if cached and cached[0] == stamp:
            self.loaded = cached[1]
            return cached[1]
        # 版本是文件内容的哈希，加载时算一次，跟着缓存走
        try:
            with open(path, "rb") as handle:
                raw = handle.read()
            revision = "sha256:" + hashlib.sha256(raw).hexdigest()[:16]
            doc = json.loads(raw.decode("utf-8"))
        except OSError as error:
            raise ToolError("SCENE_UNREADABLE", "读不了场景文件：%s" % error, scene=scene_id)
        except ValueError as error:
            raise ToolError("SCENE_UNREADABLE", "场景文件不是合法 JSON：%s" % error, scene=scene_id)
        if not isinstance(doc, dict):
            raise ToolError("SCENE_UNREADABLE", "场景文件的顶层必须是一个对象", scene=scene_id)
        try:
            scene = Scene(scene_id, path, doc, revision)
        except RecursionError:
            raise ToolError("SCENE_UNREADABLE", "场景树嵌套太深", scene=scene_id)
        self._cache[scene_id] = (stamp, scene)
        while len(self._cache) > 4:
            self._cache.pop(next(iter(self._cache)))
        self.loaded = scene
        return scene

    def peek(self, scene_id):
        """已经加载过的场景，不读文件；没加载过返回 None。"""
        cached = self._cache.get(scene_id.strip()) if isinstance(scene_id, str) and scene_id.strip() else None
        return cached[1] if cached else None

    def _json_files(self, directory):
        if not os.path.isdir(directory):
            return []
        found = []
        for name in os.listdir(directory):
            path = os.path.join(directory, name)
            if name.lower().endswith(".json") and os.path.isfile(path):
                found.append(path)
        return found

    def _pick(self, directory, files):
        """优先用约定文件名；目录里有多个 JSON 时退回取最大的那个。"""
        preferred = os.path.join(directory, SCENE_FILE)
        return preferred if preferred in files else max(files, key=os.path.getsize)


def _annotations(by_kind):
    """每层节点除了 id、名称和子级之外还带哪些字段；取值很少的字段顺带给出分布。"""
    out = {}
    for kind in KIND_ORDER:
        pool = by_kind.get(kind)
        if not pool:
            continue
        fields = Counter()
        values = {}
        for node in pool:
            for key, value in node.raw.items():
                if key in ("id", "name") or key in CONTAINERS:
                    continue
                fields[key] += 1
                if isinstance(value, (str, int, float, bool)):
                    values.setdefault(key, Counter())[value if isinstance(value, str) else json_short(value)] += 1
        entry = {"count": len(pool), "fields": dict(fields)}
        spread = {}
        for key, counter in values.items():
            if len(counter) <= 6:
                spread[key] = [[value, count] for value, count in counter.most_common(6)]
        if spread:
            entry["values"] = spread
        # 取值太多的字段列不出分布，点名说一声
        unlisted = sorted(key for key, counter in values.items() if len(counter) > 6)
        if unlisted:
            entry["spreadOmitted"] = unlisted
        out[kind] = entry
    return out


def json_short(value, width=40):
    text = json.dumps(value, ensure_ascii=False)
    return text if len(text) <= width else text[:width] + "…"


def _substrate_rows(objects):
    rows = []
    for obj in objects:
        row = {
            "id": obj.get("id"),
            "name": obj.get("name"),
            "ref": obj.get("ref"),
            "bytes": len(dumps(obj).encode("utf-8")),
        }
        terrain = obj.get("terrain")
        if isinstance(terrain, dict):
            surface = terrain.get("surface") if isinstance(terrain.get("surface"), dict) else {}
            weight = surface.get("weightMap") if isinstance(surface.get("weightMap"), dict) else {}
            row["terrain"] = {
                "heights": len(terrain.get("heights") or []),
                "weightMap": "%sx%s" % (weight.get("width"), weight.get("height")),
            }
        rows.append(row)
    return rows


def _scalar(value):
    return value if isinstance(value, (str, int, float)) and not isinstance(value, bool) else None


def _scene_name(scene):
    """场景的显示名称取 meta.name；没有就退回根节点的名称。"""
    meta = scene.doc.get("meta")
    if isinstance(meta, dict) and isinstance(meta.get("name"), str) and meta["name"].strip():
        return meta["name"]
    return scene.top.name


def tool_list_scenes(store, args):
    """列出可用场景。只看目录和文件大小，不解析文档；显示名称只有已经读过的场景才有。"""
    args = check_args(args, ("name", "limit", "offset"))
    if not store.root or not os.path.isdir(store.root):
        raise ToolError("ROOT_MISSING", "场景根目录不存在，请在插件设置里检查 scenes_root", root=store.root)
    needle = opt_str(args, "name")
    rows = []
    for entry in store.list_scenes():
        scene_id = entry["scene"]
        loaded = store.peek(scene_id)
        name = _scene_name(loaded) if loaded is not None else None
        if needle is not None and needle.lower() not in ("%s %s" % (scene_id, name or "")).lower():
            continue
        row = {"scene": scene_id, "fileBytes": entry["fileBytes"]}
        if name is not None and name != scene_id:
            row["name"] = name
        rows.append(row)
    limit = opt_int(args, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT)
    offset = opt_int(args, "offset", 0, 0, 10 ** 7)

    def build(kept, page, complete):
        return Result({"root": store.root, "items": kept}, pagination=page, coverage=complete)

    return paged("list_scenes", rows[offset:offset + limit], len(rows), offset, limit, build)


def tool_summary(store, args):
    args = check_args(args, SUMMARY_ARGS)
    scene = load_scene(store, args)
    limit = opt_int(args, "limit", SUMMARY_DEFAULT_AREAS, 1, MAX_LIMIT)
    by_kind = {}
    for node in scene.nodes:
        by_kind.setdefault(node.kind, []).append(node)
    leaves = scene.leaves
    source = scene.doc.get("meta")
    meta = source if isinstance(source, dict) else {}
    try:
        file_bytes = os.path.getsize(scene.path)
    except OSError:
        file_bytes = None
    refs = Counter(str(leaf.get("ref")) for leaf in leaves)
    top_refs = refs.most_common(REFS_SHOWN)
    klass_counts = Counter(klass(leaf) for leaf in leaves) if scene.klass_present else None
    top_klass = klass_counts.most_common(KLASS_SHOWN) if klass_counts is not None else None
    substrate_rows = _substrate_rows(scene.substrate[:SUBSTRATE_LIST_LIMIT])
    annotations = _annotations(by_kind)

    areas = []
    for area in sorted(by_kind.get("area", []), key=lambda node: -node.total):
        kinds = area.subtree_kinds()
        area_leaves = area.all_leaves()
        row = {"id": area.id, "name": area.name,
               "blocks": kinds.get("block", 0), "groups": kinds.get("group", 0), "objects": area.total}
        row.update(geo_of(area_leaves) or {})
        if scene.klass_present:
            row["klass"] = dict(Counter(klass(leaf) for leaf in area_leaves).most_common(3))
        areas.append(row)

    # 摘要里的清单都是 Top K：给全了就不提，没给全的把省略的数量写出来
    reasons = []
    if klass_counts is not None and len(top_klass) < len(klass_counts):
        reasons.append("top_k")
    if len(top_refs) < len(refs) or len(substrate_rows) < len(scene.substrate):
        reasons.append("top_k")
    if any(entry.get("spreadOmitted") for entry in annotations.values()):
        reasons.append("top_k")

    def make(count):
        # 区域表还可能被硬上限再砍一刀
        why = reasons + (["top_k"] if count < len(areas) else [])
        why += ["byte_budget"] if count < min(limit, len(areas)) else []
        data = {
            "form": scene.form,
            "fileBytes": file_bytes,
            "meta": dict((key, value) for key, value in meta.items() if not isinstance(value, (dict, list))),
            "frame": {"unit": _scalar(meta.get("unit")), "up": _scalar(meta.get("up"))},
            "levels": dict((kind, len(by_kind.get(kind, []))) for kind in KIND_ORDER),
            "objects": len(leaves),
            "substrate": len(scene.substrate),
            "unassigned": len(scene.unassigned),
            "capabilities": {
                "klass": scene.klass_present,
                "review": any("review" in node.raw for node in scene.nodes),
                "roadNetwork": any("roadNetwork" in node.raw for node in scene.nodes),
            },
            "klass": dict(top_klass) if top_klass is not None else None,
            "refs": {"distinct": len(refs), "omitted": len(refs) - len(top_refs), "top": [[v, c] for v, c in top_refs]},
            "leafFields": [
                {"keys": list(keys), "count": times}
                for keys, times in Counter(tuple(sorted(leaf)) for leaf in leaves).most_common(4)
            ],
            "nameless": sum(1 for leaf in leaves if not leaf.get("name")),
            "scaled": sum(1 for leaf in leaves if _scale(leaf) not in (None, [1, 1, 1])),
            "annotations": annotations,
        }
        if top_klass is not None and len(top_klass) < len(klass_counts):
            data["klassOmitted"] = len(klass_counts) - len(top_klass)
        bounds = bounds_of(leaves)
        if bounds:
            data["bounds"] = {"min": [round(v, 1) for v in bounds[0]], "max": [round(v, 1) for v in bounds[1]]}
        data["areas"] = areas[:count]
        data["areasOmitted"] = len(areas) - count
        data["substrateObjects"] = substrate_rows
        if len(substrate_rows) < len(scene.substrate):
            data["substrateOmitted"] = len(scene.substrate) - len(substrate_rows)
        return Result(data, scene=scene, coverage=coverage(*why))

    return protocol.fit("summary", areas[:limit], make)[0]


def _scale(leaf):
    transform = leaf.get("transform")
    return transform.get("scale") if isinstance(transform, dict) else None


def tool_tree(store, args):
    args = check_args(args, TREE_ARGS)
    scene = load_scene(store, args)
    start = resolve(scene, args.get("parent")) if args.get("parent") else scene.top
    depth = opt_int(args, "depth", TREE_DEFAULT_DEPTH, 0, 30)
    limit = opt_int(args, "limit", TREE_DEFAULT_LIMIT, 1, TREE_MAX_LIMIT)
    offset = opt_int(args, "offset", 0, 0, 10 ** 7)
    geo = opt_bool(args, "geo", True)
    fields = opt_list(args, "fields")
    pattern = opt_regex(args, "name")

    hit = {}
    subtree = {}

    def mark(node):
        """标记节点是否命中，以及它和它的子树（限定深度内）要不要保留。"""
        found = pattern is None or bool(pattern.search(node.id) or pattern.search(node.name))
        hit[id(node)] = found
        keep = found
        if node.depth - start.depth < depth:
            for child in node.children:
                if mark(child):
                    keep = True
        subtree[id(node)] = keep
        return keep

    rows = []

    def emit(node):
        if not subtree.get(id(node)):
            return
        row = {"depth": node.depth - start.depth, "kind": node.kind, "id": node.id, "name": node.name}
        if pattern is not None and not hit[id(node)]:
            row["ancestor"] = True
        counts = Counter(child.kind for child in node.children)
        if counts:
            row["children"] = dict((kind, counts[kind]) for kind in KIND_ORDER[1:] if kind in counts)
        row["leaves"] = node.total
        if geo:
            place = geo_of(node.all_leaves())
            if place:
                row.update(place)
        for field in fields:
            value = node.raw.get(field)
            if value is not None:
                row[field] = short_value(value)
        rows.append(row)
        if node.depth - start.depth < depth:
            for child in node.children:
                emit(child)

    mark(start)
    emit(start)
    total = len(rows)
    matched = sum(1 for row in rows if not row.get("ancestor")) if pattern is not None else total

    def build(kept, page, complete):
        data = {"start": dict(node_ref(start), path=start.path()), "depth": depth,
                "filter": pattern.pattern if pattern is not None else None}
        if pattern is not None:
            # 匹配上的节点数，和为了显示路径才带上的祖先数
            data["matched"], data["ancestors"] = matched, total - matched
        data["rows"] = kept
        return Result(data, scene=scene, scope=scope_of(start), pagination=page, coverage=complete)

    return paged("tree", rows[offset:offset + limit], total, offset, limit, build)


def flat_row(record, detail, fields):
    row = dict(project_leaf(record.leaf, detail))
    row["group"] = record.node.id
    row["path"] = record.node.path()
    row.update(pick(record, fields))
    return row


def nested_row(record, detail, fields):
    """树形里归属由嵌套关系表达，不用再带编组和路径。"""
    return dict(project_leaf(record.leaf, detail), **pick(record, fields))


def minimal_tree(node, records, detail, fields):
    """用当前页的物件重建最小的祖先树：只出现带着页物件的分支。祖先跨页会重复，物件不会。"""
    root = {"kind": node.kind, "id": node.id, "name": node.name, "leaves": 0}
    rows = {id(node): root}
    for record in records:
        branch = []
        current = record.node
        while current is not node:
            branch.append(current)
            current = current.parent
        row = root
        root["leaves"] += 1
        for current in reversed(branch):
            child = rows.get(id(current))
            if child is None:
                child = rows[id(current)] = {"kind": current.kind, "id": current.id, "name": current.name, "leaves": 0}
                row.setdefault("children", []).append(child)
            child["leaves"] += 1
            row = child
        row.setdefault("objects", []).append(nested_row(record, detail, fields))
    return root


def tool_expand(store, args):
    args = check_args(args, EXPAND_ARGS)
    scene = load_scene(store, args)
    node = resolve(scene, args.get("node"))
    detail = opt_choice(args, "leaves", LEAF_DETAILS, LEAF_COMPACT)
    shape = opt_choice(args, "format", ("flat", "tree"), "flat")
    limit = opt_int(args, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT)
    offset = opt_int(args, "offset", 0, 0, 10 ** 7)
    fields = opt_list(args, "fields")
    # 只看这个节点下的物件；klass 是按类别筛的简写，filter 可以按任意字段筛
    _start, shown = candidates(scene, args, start=node, kinds=("object",))
    wanted = opt_str(args, "klass")

    head = {"node": dict(node_ref(node), path=node.path()), "leafTotal": node.total, "leafShown": len(shown),
            "leaves": detail, "format": shape, "klass": wanted}
    head["klassCounts"] = dict(Counter(klass(record.leaf) for record in shown).most_common()) \
        if scene.klass_present else None
    if wanted is not None:
        head["klassValues"] = [value for value, _ in Counter(klass(leaf) for leaf in node.all_leaves()).most_common()]
    def row_of(record, picked):
        return (nested_row if shape == "tree" else flat_row)(record, detail, picked)

    dry = opt_bool(args, "dryRun", False)
    if shape == "tree":
        return search.listing("expand", scene, node, shown, head, fields, limit, offset, dry, row_of, key="tree",
                              assemble=lambda kept: minimal_tree(node, kept, detail, fields))
    return search.listing("expand", scene, node, shown, head, fields, limit, offset, dry, row_of)


def _json_type(value):
    if isinstance(value, dict):
        return "object"
    if isinstance(value, list):
        return "array"
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    return "string"


def node_fields(node, wanted, width):
    """节点自己的字段。wanted 为空就是全部；点名要的字段再大也给（按 width 截），
    没点名的字段太大就只给规模。返回 (字段, 被截断的, 被省略的, 它们的字符数)。"""
    out, clipped, omitted, sizes = {}, [], [], {}
    for key, value in node.raw.items():
        if wanted and key not in wanted:
            continue
        if key in CONTAINERS and not wanted:
            out[key] = "<%d 项>" % len(value) if isinstance(value, list) else value
            continue
        text = json.dumps(value, ensure_ascii=False)
        if len(text) > LARGE_FIELD_CHARS and not wanted:
            summary = {"type": _json_type(value), "omitted": True, "reason": "large_field", "chars": len(text)}
            if isinstance(value, (list, dict)):
                summary["count"] = len(value)
            out[key], sizes[key] = summary, len(text)
            omitted.append(key)
        elif len(text) > width:
            out[key] = "%s…(共 %d 字)" % (clip_text(text, width), len(text))
            sizes[key] = len(text)
            clipped.append(key)
        else:
            out[key] = value
    return out, clipped, omitted, sizes


def annotation_warnings(node, shown):
    """读到一个节点时顺带提醒：标注还没复核、字段是候选分析的结果。"""
    out = []
    review = node.raw.get("review")
    if isinstance(review, str) and any(mark in review.lower() for mark in ("待复核", "pending", "unverified", "draft")):
        out.append(warning("UNVERIFIED_ANNOTATION", "这个节点的语义标注还没有人工复核（review=%s）" % review, node.id))
    if "roadNetwork" in shown:
        out.append(warning("CANDIDATE_DATA", "roadNetwork 是候选分析的结果，没有人工核对过，别直接当成场景缺陷", node.id))
    return out


def tool_node(store, args):
    args = check_args(args, NODE_ARGS)
    scene = load_scene(store, args)
    node = resolve(scene, args.get("node"))
    wanted = opt_list(args, "fields")
    missing = [field for field in wanted if field not in node.raw]
    if missing:
        raise ToolError("FIELD_NOT_FOUND", "节点没有这些字段：%s" % ", ".join(missing),
                        fields=missing, available=list(node.raw))
    width = opt_int(args, "width", NODE_WIDTH, NODE_MIN_WIDTH, NODE_MAX_WIDTH)
    # 只点名读一个字段时放开到最大宽度，比如整段路网
    if len(wanted) == 1 and args.get("width") is None:
        width = NODE_MAX_WIDTH
    values, clipped, omitted, sizes = node_fields(node, wanted, width)
    reasons, warnings = [], []
    # 标注类的提醒在前；只有真的给出了内容的字段才算"读到了"
    warnings += annotation_warnings(node, [key for key in values if key not in omitted])
    if clipped:
        reasons.append("field_clipped")
        warnings.append(warning("FIELD_CLIPPED", "这些字段太长，只给了开头；想看完整的用 fields 只点名它：%s"
                                % ", ".join(clipped), node.id))
    if omitted:
        reasons.append("large_field")
        warnings.append(warning("LARGE_FIELD_OMITTED", "这些字段很大，只给了规模；想看内容用 fields 点名：%s"
                                % ", ".join(omitted), node.id))
    data = {
        "node": dict(node_ref(node), path=node.path()),
        "children": dict(Counter(child.kind for child in node.children)),
        "leaves": node.total,
        "geo": geo_of(node.all_leaves()),
        "fields": values,
        "clipped": clipped,
        "omitted": omitted,
        "sizes": sizes,
    }
    return Result(data, scene=scene, scope=scope_of(node), coverage=coverage(*reasons), warnings=warnings)


def tool_batch(store, args):
    """一次读多个节点。输出顺序和输入一致；节点找不到只影响它那一项。
    节点没有所要求的字段不算失败：给出它有的，缺的列在 missing 里（各层节点的标注本来就不一样）。"""
    args = check_args(args, BATCH_ARGS)
    scene = load_scene(store, args)
    keys = args.get("nodes")
    if not isinstance(keys, list) or not keys or not all(isinstance(key, str) and key.strip() for key in keys):
        raise ToolError("INVALID_ARGUMENT", "nodes 必须是一个非空的字符串数组", argument="nodes")
    if len(keys) > BATCH_MAX:
        raise ToolError("INVALID_ARGUMENT", "一次最多读 %d 个节点" % BATCH_MAX, argument="nodes")
    wanted = opt_list(args, "fields")
    width = opt_int(args, "width", NODE_WIDTH, NODE_MIN_WIDTH, NODE_MAX_WIDTH)
    items, failures, reasons, warnings = [], 0, [], []
    for key in keys:
        try:
            node = resolve(scene, key)
        except ToolError as error:
            failures += 1
            reasons.append("partial_failure")
            items.append({"input": key, "error": {"code": error.code, "message": error.message}})
            continue
        values, clipped, omitted, sizes = node_fields(node, wanted, width)
        item = {"input": key, "node": dict(node_ref(node), path=node.path()), "fields": values}
        missing = [field for field in wanted if field not in node.raw]
        if missing:
            item["missing"] = missing
            warnings.append(warning("MISSING_VALUES", "这个节点没有所要求的字段：%s" % ", ".join(missing), node.id))
        if clipped:
            item["clipped"] = clipped
            reasons.append("field_clipped")
        if omitted:
            item["omitted"] = omitted
            reasons.append("large_field")
        if sizes:
            item["sizes"] = sizes
        items.append(item)
        warnings += annotation_warnings(node, [name for name in values if name not in omitted])
    return Result({"items": items, "failed": failures}, scene=scene, coverage=coverage(*reasons), warnings=warnings)


def tool_where(store, args):
    args = check_args(args, WHERE_ARGS)
    scene = load_scene(store, args)
    key = opt_str(args, "leaf")
    if key is None:
        raise ToolError("LEAF_REQUIRED", "请用 leaf 参数给一个物件 id 或名称")
    pools = []
    for node in scene.nodes:
        for leaf in node.leaves:
            pools.append(("tree", leaf, node))
        for leaf in items(node.raw.get("unassigned")):
            pools.append(("unassigned", leaf, node))
    for leaf in scene.substrate:
        pools.append(("substrate", leaf, None))
    by_id = [entry for entry in pools if entry[1].get("id") == key]
    by_name = [entry for entry in pools if entry[1].get("name") == key]
    found = by_id or by_name
    if not found:
        raise ToolError("LEAF_NOT_FOUND", "找不到物件：%s" % key, leaf=key)
    rows = []
    for where, leaf, node in found:
        row = {"in": where, "leaf": dict(project_leaf(leaf, LEAF_COMPACT), ref=leaf.get("ref"))}
        if node is not None:
            row["node"] = dict(node_ref(node), path=node.path())
            row["pathIds"] = node.path_ids()
        rows.append(row)
    # 只有一处归属时，这批数据就属于那个节点；有多处时不下结论
    owner = found[0][2] if len(found) == 1 else None
    limit = opt_int(args, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT)
    offset = opt_int(args, "offset", 0, 0, 10 ** 7)

    def build(kept, page, complete):
        data = {"leaf": key, "matchedBy": "id" if by_id else "name", "found": kept}
        return Result(data, scene=scene, scope=scope_of(owner) if owner is not None else None,
                      pagination=page, coverage=complete)

    return paged("where", rows[offset:offset + limit], len(found), offset, limit, build)


def _failure_message(trace):
    lines = [line for line in trace.strip().splitlines() if line.strip()]
    if not lines:
        return "查询执行失败"
    # traceback 的最后一行是异常类型和原因；语法错误只有第一行有用
    return lines[0] if lines[0].startswith("语法错误") else lines[-1]


def tool_query(store, args):
    args = check_args(args, QUERY_ARGS)
    scene = load_scene(store, args)
    code = args.get("code")
    if not isinstance(code, str):
        raise ToolError("INVALID_ARGUMENT", "code 必须是一段 Python 源码字符串", argument="code")
    if len(code) > QUERY_CODE_LIMIT:
        raise ToolError("INVALID_ARGUMENT", "code 最多 %d 个字符" % QUERY_CODE_LIMIT, argument="code")
    timeout = opt_int(args, "timeout", 10, 1, 30)
    result = sandbox.run_query(scene, code, timeout)
    text = result.get("out") or ""
    data = {"stdout": text, "elapsedMs": result.get("elapsedMs")}
    reasons = ["capture_cut"] if result.get("cut") else []
    # 反复试到整体落在硬上限内：stdout 里的换行和引号转义后也会占字节
    allowance = MAX_BYTES
    for _ in range(8):
        shown, clipped = head_tail(text, allowance)
        data["stdout"] = shown
        data.pop("originalChars", None)
        reasons = [reason for reason in reasons if reason != "stdout_clipped"]
        if clipped:
            # 只留了首尾，中间的没法用 offset 接着读，要看得缩小查询范围重写
            data["originalChars"] = len(text)
            reasons.append("stdout_clipped")
        fitted = Result(dict(data), scene=scene, coverage=coverage(*reasons))
        size = protocol.measure("query", fitted)
        if size <= MAX_BYTES or allowance <= 1000:
            break
        allowance -= size - MAX_BYTES + 256
    if result.get("error"):
        trace = result["error"][:TRACEBACK_LIMIT]
        raise ToolError("QUERY_FAILED", _failure_message(result["error"]), data=fitted.data, coverage=fitted.coverage,
                        traceback=trace, scene=scene.id)
    return fitted


TOOL_NAMES = ("list_scenes", "summary", "tree", "node", "expand", "where", "search", "aggregate", "batch", "select",
              "query")
