"""场景树模型：把场景文档解释成一棵可以逐级检索的树。只依赖标准库，不读文件。

两种磁盘形态：
  嵌套形  顶层有 root，叶子物件直接挂在各编组的 objects 里
  扁平形  顶层有 assets，分组是带 group 标记的资产，靠 parentId 串起来

层级由容器字段决定，不依赖节点上的 type 字段：
  scene --areas--> area --blocks--> block --groups--> group --objects--> object

query 工具的子进程会原样加载这个模块，所以它不 import os，也不做任何文件操作。
"""

from collections import Counter

CHILD_FIELDS = (("areas", "area"), ("blocks", "block"), ("groups", "group"))
CONTAINERS = ("areas", "blocks", "groups", "objects")
KIND_ORDER = ("scene", "area", "block", "group")
SCENE = "scene"
OBJECT = "object"

# 覆盖一个节点所需的取景高度 = 最大跨度 × 这个系数（与 layout-map 的 MARGIN 一致）
VIEW_MARGIN = 1.08

# 叶子三档：全字段 / id+名称+类别+位置 / id+名称
LEAF_FULL = "full"
LEAF_COMPACT = "compact"
LEAF_NAME = "name"
LEAF_DETAILS = (LEAF_FULL, LEAF_COMPACT, LEAF_NAME)


class ToolError(Exception):
    """给模型看的工具错误：code 稳定，message 说明原因，其余字段是细节。
    data 是失败之前已经拿到的部分结果，进响应的 data，细节进 error.details；
    coverage 说明这部分结果全不全，没有就是 None。"""

    def __init__(self, code, message, data=None, coverage=None, **details):
        Exception.__init__(self, message)
        self.code = code
        self.message = message
        self.data = data
        self.coverage = coverage
        self.details = details


class Node(object):
    """树上的一个节点。骨架节点有 children，编组另有 leaves。"""

    __slots__ = ("kind", "id", "name", "raw", "depth", "parent", "children", "leaves", "total")

    def __init__(self, kind, raw, depth, parent):
        self.kind = kind
        self.id = str(raw.get("id") or "")
        self.name = raw.get("name") or self.id
        self.raw = raw
        self.depth = depth
        self.parent = parent
        self.children = []
        self.leaves = []
        self.total = 0

    def path(self):
        """从根到本节点的名称路径，用 ' / ' 连接。"""
        names, node = [], self
        while node is not None:
            names.append(node.name)
            node = node.parent
        return " / ".join(reversed(names))

    def path_ids(self):
        """从根到本节点的 id 列表，含自己。"""
        ids, node = [], self
        while node is not None:
            ids.append(node.id)
            node = node.parent
        return list(reversed(ids))

    def chain(self):
        """从根到本节点的节点列表，不含自己。"""
        out, node = [], self.parent
        while node is not None:
            out.append(node)
            node = node.parent
        out.reverse()
        return out

    def all_leaves(self):
        """子树里的全部叶子（不含地形基底和未归属）。"""
        out = list(self.leaves)
        for child in self.children:
            out.extend(child.all_leaves())
        return out

    def subtree_kinds(self):
        """子树里各层节点的数量，不含自己。"""
        count = Counter()
        stack = list(self.children)
        while stack:
            node = stack.pop()
            count[node.kind] += 1
            stack.extend(node.children)
        return count

    def __repr__(self):
        return "<%s %s [%s] 叶子 %d>" % (self.kind, self.name, self.id, self.total)


def items(value):
    """列表里的字典项；不是列表就当空。"""
    if not isinstance(value, list):
        return []
    return [entry for entry in value if isinstance(entry, dict)]


def node_ref(node):
    return {"kind": node.kind, "id": node.id, "name": node.name}


def resolve(scene, key):
    """按 id 或唯一的名称找节点。重名时报错并列出候选，不替模型挑。"""
    key = key.strip() if isinstance(key, str) else ""
    if not key:
        raise ToolError("NODE_REQUIRED", "请用 node 或 parent 参数给一个节点 id 或名称")
    hits = scene.by_id.get(key) or []
    if len(hits) == 1:
        return hits[0]
    if len(hits) > 1:
        raise _ambiguous(key, hits)
    named = scene.by_name.get(key) or []
    if len(named) == 1:
        return named[0]
    if len(named) > 1:
        raise _ambiguous(key, named)
    raise ToolError("NODE_NOT_FOUND", "找不到节点：%s" % key, node=key)


def _ambiguous(key, candidates):
    return ToolError(
        "NODE_AMBIGUOUS",
        "有 %d 个节点叫「%s」，请改用 id" % (len(candidates), key),
        node=key,
        candidates=[dict(node_ref(node), path=node.path()) for node in candidates[:30]],
    )


def scene_root(doc):
    """嵌套形取 root；扁平形把文档本身当根。"""
    root = doc.get("root")
    return root if isinstance(root, dict) else doc


def is_nested(doc):
    """扁平形以 assets 列表为准，和运行时 parseScene 的判定一致。"""
    return not isinstance(doc.get("assets"), list)


def build(tree):
    """嵌套形的树：返回 (先序节点列表, 根节点)。不改传入的文档。"""
    nodes = []
    root = tree if tree.get("id") else dict(tree, id="root")

    def visit(raw, kind, depth, parent):
        node = Node(kind, raw, depth, parent)
        nodes.append(node)
        for field, child_kind in CHILD_FIELDS:
            for child in items(raw.get(field)):
                node.children.append(visit(child, child_kind, depth + 1, node))
        node.leaves = items(raw.get("objects"))
        return node

    top = visit(root, SCENE, 0, None)
    for node in reversed(nodes):
        node.total = len(node.leaves) + sum(child.total for child in node.children)
    return nodes, top


def build_legacy(doc):
    """扁平形：分组本身就是带 group 标记的资产，层级靠 parentId 串起来。

    深度 1 记作 area，深度 2 记作 block，更深的记作 group。parentId 成环时挂回根上。
    """
    assets = [asset for asset in (doc.get("assets") or []) if isinstance(asset, dict)]
    by_id = dict((asset["id"], asset) for asset in assets if asset.get("id") is not None)
    group_ids = set(asset["id"] for asset in assets if asset.get("group") and asset.get("id") is not None)
    meta = doc.get("meta") if isinstance(doc.get("meta"), dict) else {}
    top = Node(SCENE, {"id": "root", "name": meta.get("name") or "root"}, 0, None)
    nodes = [top]
    made = {}

    def ensure(group, seen):
        key = group["id"]
        if key in made:
            return made[key]
        parent_id = group.get("parentId")
        parent = top
        if parent_id in group_ids and parent_id not in seen:
            parent = ensure(by_id[parent_id], seen | set([key]))
        depth = parent.depth + 1
        kind = "area" if depth == 1 else "block" if depth == 2 else "group"
        node = Node(kind, group, depth, parent)
        parent.children.append(node)
        nodes.append(node)
        made[key] = node
        return node

    for asset in assets:
        if asset.get("id") in group_ids:
            ensure(asset, set())
    for asset in assets:
        if asset.get("id") in group_ids:
            continue
        parent = made.get(asset.get("parentId"))
        (parent.leaves if parent else top.leaves).append(asset)
    for node in reversed(nodes):
        node.total = len(node.leaves) + sum(child.total for child in node.children)
    return nodes, top


def build_document(doc):
    """两种形态都认：返回 (先序节点列表, 根节点)。"""
    if is_nested(doc):
        return build(scene_root(doc))
    return build_legacy(doc)


def substrate_objects(tree):
    """地形基底里的物件。substrate 可能是列表，也可能是带 objects 的对象。"""
    value = tree.get("substrate")
    if isinstance(value, list):
        return items(value)
    if isinstance(value, dict):
        return items(value.get("objects"))
    return []


def unassigned_objects(nodes):
    """未归属物件：每个节点上都可能挂一份。"""
    out = []
    for node in nodes:
        out.extend(items(node.raw.get("unassigned")))
    return out


def position(leaf):
    """叶子的世界坐标 [x, y, z]；没有可用位置时返回 None。"""
    transform = leaf.get("transform") if isinstance(leaf, dict) else None
    value = transform.get("position") if isinstance(transform, dict) else None
    if not isinstance(value, list) or len(value) != 3:
        return None
    try:
        return [float(number) for number in value]
    except (TypeError, ValueError):
        return None


def klass(leaf):
    """叶子的类别；这个字段只存在于数据里，很多场景没有。"""
    value = leaf.get("klass") if isinstance(leaf, dict) else None
    return None if value is None else str(value)


def bounds_of(leaves):
    """按物件位置算的包围盒 (lo, hi)，不含模型自身尺寸；没有位置时返回 None。"""
    points = [point for point in (position(leaf) for leaf in leaves) if point]
    if not points:
        return None
    low = [min(point[axis] for point in points) for axis in range(3)]
    high = [max(point[axis] for point in points) for axis in range(3)]
    return low, high


def geo_of(leaves):
    """中心 (x, z) 和覆盖这批物件所需的取景高度，可直接喂给 layout_map_focus。"""
    bounds = bounds_of(leaves)
    if not bounds:
        return None
    low, high = bounds
    span_x = high[0] - low[0]
    span_z = high[2] - low[2]
    return {
        "center": [round((low[0] + high[0]) / 2.0, 1), round((low[2] + high[2]) / 2.0, 1)],
        "viewHeight": round(max(max(span_x, span_z) * VIEW_MARGIN, 1.0), 1),
    }


def project_leaf(leaf, detail):
    """叶子三档。name 和 compact 档在叶子没有名称时用 id 顶上。"""
    if detail == LEAF_FULL:
        return leaf
    row = {"id": leaf.get("id")}
    row["name"] = leaf.get("name") or leaf.get("id")
    if detail == LEAF_COMPACT:
        category = klass(leaf)
        if category is not None:
            row["klass"] = category
        point = position(leaf)
        if point:
            row["position"] = [round(number, 2) for number in point]
    return row


def all_leaves(nodes):
    """整棵树（不含地形基底和未归属）的全部叶子。"""
    out = []
    for node in nodes:
        out.extend(node.leaves)
    return out


def count_by(values, limit):
    """计数并按出现次数降序排，最多取 limit 项，返回 [[值, 次数], ...]。"""
    return [[value, count] for value, count in Counter(values).most_common(limit)]
