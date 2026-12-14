"""把骨架节点和物件看成同一种记录：按条件筛选、按需取字段。search、aggregate、select、expand 共用。"""

import json
import re

from protocol import opt_choice, opt_list, opt_str, short_value
from tree_model import ToolError, klass, position, resolve

RECORD_KINDS = ("scene", "area", "block", "group", "object")
OPERATORS = ("eq", "ne", "contains", "in", "exists", "gt", "gte", "lt", "lte")
MATCH_MODES = ("exact", "contains", "regex")
# 按所在位置得出的字段，场景里不用重复存
PLACE_FIELDS = ("parent", "area", "block", "group")


class Record(object):
    """一条记录：骨架节点自己，或者挂在某个节点下的一件物件。"""

    __slots__ = ("node", "leaf")

    def __init__(self, node, leaf=None):
        self.node = node
        self.leaf = leaf

    @property
    def kind(self):
        return "object" if self.leaf is not None else self.node.kind

    @property
    def id(self):
        if self.leaf is not None:
            return str(self.leaf.get("id") or "")
        return self.node.id

    @property
    def name(self):
        if self.leaf is not None:
            return self.leaf.get("name") or self.id
        return self.node.name

    def path(self):
        """名称路径。物件给的是它所在节点的路径。"""
        return self.node.path()

    def place(self, field):
        """parent 是直接上级；area、block、group 是最近的那一层祖先（节点自己算在内）。"""
        if field == "parent":
            target = self.node if self.leaf is not None else self.node.parent
        else:
            target = self.node
            while target is not None and target.kind != field:
                target = target.parent
        if target is None:
            return None
        return {"kind": target.kind, "id": target.id, "name": target.name}


def iter_records(start, kinds):
    """start 子树里的记录，先序：节点排在它下面的物件前面。kinds 是 Record.kind 的集合。"""
    stack = [start]
    while stack:
        node = stack.pop()
        if node.kind in kinds:
            yield Record(node)
        if "object" in kinds:
            for leaf in node.leaves:
                yield Record(node, leaf)
        stack.extend(reversed(node.children))


def _dig(raw, field):
    current = raw
    for part in field.split("."):
        if isinstance(current, dict) and part in current:
            current = current[part]
        elif isinstance(current, list) and part.isdigit() and int(part) < len(current):
            current = current[int(part)]
        else:
            return False, None
    return True, current


def field_value(record, field):
    """取一个字段的值，返回 (有没有这个字段, 值)。没有和值是空的分开算。
    自己的字段可以用点号取嵌套的（transform.position）；另有几个按位置得出的字段。"""
    if field == "kind":
        return True, record.kind
    if field == "id":
        return True, record.id
    if field == "name":
        return True, record.name
    if field == "path":
        return True, record.path()
    if field in PLACE_FIELDS:
        place = record.place(field)
        return (True, place) if place is not None else (False, None)
    if record.leaf is None:
        return _dig(record.node.raw, field)
    if field == "position":
        point = position(record.leaf)
        return (True, point) if point else (False, None)
    return _dig(record.leaf, field)


def pick(record, fields):
    """按 fields 取字段，长值只给规模；这条记录没有的字段不出现。"""
    out = {}
    for field in fields:
        found, value = field_value(record, field)
        if found:
            out[field] = short_value(value)
    return out


def same(value, expected):
    # Python 里 True == 1，JSON 里布尔和数字是两回事
    if isinstance(value, bool) != isinstance(expected, bool):
        return False
    return value == expected


def _compare(value, op, expected):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    if isinstance(expected, bool) or not isinstance(expected, (int, float)):
        return False
    if op == "gt":
        return value > expected
    if op == "gte":
        return value >= expected
    if op == "lt":
        return value < expected
    return value <= expected


def _matches(record, field, op, expected):
    found, value = field_value(record, field)
    if op == "exists":
        return found == expected
    if not found:
        return False  # 没有这个字段时只有 exists 能命中，ne 也不算
    if field in PLACE_FIELDS:
        # 按位置得出的字段是 {kind, id, name}。条件里直接写 id，contains 也认名称
        if op == "contains":
            needle = str(expected).lower()
            return needle in value["id"].lower() or needle in str(value["name"]).lower()
        choices = expected if op == "in" else [expected]
        hit = any(same(value["id"], choice) for choice in choices)
        if op == "ne":
            return not hit
        return hit if op in ("eq", "in") else False
    if op == "eq":
        return same(value, expected)
    if op == "ne":
        return not same(value, expected)
    if op == "contains":
        if isinstance(value, str):
            return str(expected).lower() in value.lower()
        if isinstance(value, (list, tuple)):
            return any(same(entry, expected) for entry in value)
        return False
    if op == "in":
        return any(same(value, entry) for entry in expected)
    return _compare(value, op, expected)


def compile_filter(spec):
    """结构化过滤：{字段: {操作符: 值}}，也接受 {字段: 值}（等同于 eq）。条件之间是与的关系。"""
    if isinstance(spec, str):
        # 调用方给不出对象参数时，也接受一段 JSON 文本
        try:
            spec = json.loads(spec)
        except ValueError:
            raise ToolError("INVALID_FILTER", "filter 不是一段合法的 JSON")
    if spec is None:
        return lambda record: True
    if not isinstance(spec, dict):
        raise ToolError("INVALID_FILTER", "filter 必须是一个对象：{字段: {操作符: 值}}")
    tests = []
    for field, condition in spec.items():
        if isinstance(condition, dict) and not condition:
            raise ToolError("INVALID_FILTER", "字段 %s 的条件是空的" % field, field=field)
        operations = condition.items() if isinstance(condition, dict) else (("eq", condition),)
        for op, expected in operations:
            if op not in OPERATORS:
                raise ToolError("INVALID_FILTER", "不支持的操作符 %s，可用：%s" % (op, ", ".join(OPERATORS)),
                                field=field, operator=op)
            if op == "exists" and not isinstance(expected, bool):
                raise ToolError("INVALID_FILTER", "exists 的值必须是布尔值", field=field)
            if op == "in" and not isinstance(expected, list):
                raise ToolError("INVALID_FILTER", "in 的值必须是一个数组", field=field)
            tests.append((field, op, expected))
    return lambda record: all(_matches(record, field, op, expected) for field, op, expected in tests)


def text_test(text, mode):
    """按 id 或名称找，不分大小写。没给 text 就全留。"""
    if text is None:
        return lambda record: True
    if mode == "regex":
        try:
            pattern = re.compile(text, re.IGNORECASE)
        except re.error as error:
            raise ToolError("BAD_REGEX", "text 不是合法的正则：%s" % error, argument="text")
        return lambda record: bool(pattern.search(record.id) or pattern.search(record.name))
    needle = text.lower()
    if mode == "exact":
        return lambda record: record.id.lower() == needle or record.name.lower() == needle
    return lambda record: needle in record.id.lower() or needle in record.name.lower()


def candidates(scene, args, start=None, kinds=None):
    """按 scope、kinds、text、match、ref、klass、filter 筛出记录，先序。返回 (起始节点, 记录)。
    start 和 kinds 传了就不看对应参数：expand 固定从一个节点出发、只看物件。"""
    if start is None:
        start = resolve(scene, args.get("scope")) if args.get("scope") else scene.top
    if kinds is None:
        kinds = opt_list(args, "kinds") or list(RECORD_KINDS)
    else:
        kinds = list(kinds)
    unknown = sorted(set(kinds) - set(RECORD_KINDS))
    if unknown:
        raise ToolError("INVALID_ARGUMENT", "kinds 只能是 %s" % ", ".join(RECORD_KINDS), kinds=unknown)
    ref = opt_str(args, "ref")
    category = opt_str(args, "klass")
    if category is not None and not scene.klass_present:
        raise ToolError("KLASS_MISSING", "这个场景的叶子没有 klass 字段，不能按类别过滤", scene=scene.id)
    by_text = text_test(opt_str(args, "text"), opt_choice(args, "match", MATCH_MODES, "contains"))
    by_filter = compile_filter(args.get("filter"))

    def keep(record):
        if not by_text(record) or not by_filter(record):
            return False
        if ref is not None or category is not None:
            if record.leaf is None:
                return False
            if ref is not None and str(record.leaf.get("ref")) != ref:
                return False
            if category is not None and klass(record.leaf) != category:
                return False
        return True

    return start, [record for record in iter_records(start, set(kinds)) if keep(record)]
