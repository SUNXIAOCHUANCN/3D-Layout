"""search 和 aggregate：跨层级的检索与统计。统计在本地算完，只把结果给模型。"""

from collections import OrderedDict

import selection
from filters import PLACE_FIELDS, RECORD_KINDS, candidates, field_value, pick
from protocol import (
    DEFAULT_LIMIT,
    MAX_BYTES,
    MAX_LIMIT,
    Result,
    check_args,
    coverage,
    dumps,
    load_scene,
    measure,
    opt_bool,
    opt_choice,
    opt_int,
    opt_list,
    opt_str,
    paged,
    scope_of,
    warning,
)
from tree_model import ToolError

SEARCH_ARGS = ("scene", "expectedRevision", "scope", "text", "kinds", "ref", "klass", "match", "filter", "fields",
               "limit", "offset", "dryRun", "selection")
AGGREGATE_ARGS = ("scene", "expectedRevision", "scope", "kind", "groupBy", "metric", "field", "filter", "order",
                  "limit", "offset", "selection")
CRITERIA = ("kinds", "text", "match", "ref", "klass", "filter")
METRICS = ("count", "distinct", "sum", "min", "max", "avg", "missing")
# dryRun 估字节数时抽样的条数
SAMPLE = 20


def search_row(record, fields):
    row = {"kind": record.kind, "id": record.id, "name": record.name, "path": record.path()}
    row.update(pick(record, fields))
    return row


def dry_run(tool, scene, start, records, header, shape, key):
    """只报规模，不出清单。条数是精确的；字节数按前 SAMPLE 条的平均大小推，是个估算。"""

    def size(count):
        data = dict(header)
        data[key] = shape(records[:count])
        return measure(tool, Result(data, scene=scene, scope=scope_of(start)))

    base = size(0)
    count = min(len(records), SAMPLE)
    per_row = (size(count) - base) / float(count) if count else 0.0
    estimated = int(base + per_row * len(records))
    room = MAX_LIMIT if not per_row else max(1, min(MAX_LIMIT, int((MAX_BYTES - base) / per_row)))
    data = dict(header, rows=len(records), estimatedBytes=estimated, fits=estimated <= MAX_BYTES,
                recommendedLimit=room)
    return Result(data, scene=scene, scope=scope_of(start))


def listing(tool, scene, start, records, header, fields, limit, offset, dry, row_of, key="items", assemble=None):
    """search 和 expand 共用的出口：先按 offset/limit 切页，再投影字段。key 是清单在 data 里的名字；
    assemble 不给就是行数组，给了就用它把这一页组装成别的形状（比如树）。"""
    def shape(kept):
        if assemble is not None:
            return assemble(kept)
        return [row_of(record, fields) for record in kept]

    if dry:
        return dry_run(tool, scene, start, records, header, shape, key)

    def build(kept, page, complete):
        data = dict(header)
        data[key] = shape(kept)
        return Result(data, scene=scene, scope=scope_of(start), pagination=page, coverage=complete)

    return paged(tool, records[offset:offset + limit], len(records), offset, limit, build)


def _source(store, args):
    """记录从哪来：带 selection 就取结果集，否则按参数现筛。返回 (场景, 起始节点, 记录, 筛选条件)。"""
    if args.get("selection") is not None:
        chosen = selection.records_of(store, args)
        return chosen.scene, chosen.start, chosen.records, dict(chosen.criteria, selection=chosen.id)
    scene = load_scene(store, args)
    kind = opt_str(args, "kind")
    if kind is not None and kind not in RECORD_KINDS:
        raise ToolError("INVALID_ARGUMENT", "kind 只能是 %s" % ", ".join(RECORD_KINDS), argument="kind")
    start, records = candidates(scene, args, kinds=[kind] if kind is not None else None)
    criteria = dict((name, args[name]) for name in CRITERIA if args.get(name) is not None)
    if kind is not None:
        criteria["kind"] = kind
    return scene, start, records, criteria


def _listing_args(args):
    return (opt_int(args, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT), opt_int(args, "offset", 0, 0, 10 ** 7),
            opt_bool(args, "dryRun", False))


def tool_search(store, args):
    args = check_args(args, SEARCH_ARGS)
    limit, offset, dry = _listing_args(args)
    fields = opt_list(args, "fields")
    scene, start, records, criteria = _source(store, args)
    return listing("search", scene, start, records, {"criteria": criteria} if criteria else {}, fields, limit,
                   offset, dry, search_row)


class _Stat(object):
    """一组记录对一个字段的累计。count 以外都需要 field；只有数值统计才计较值是不是数字。"""

    def __init__(self, key, label, numeric):
        self.key = key
        self.label = label
        self.numeric = numeric
        self.count = 0
        self.missing = 0  # 没有这个字段，或者值是空的
        self.other = 0  # 有值但不是数字
        self.seen = set()
        self.total = 0
        self.low = None
        self.high = None

    def add(self, record, field):
        self.count += 1
        if field is None:
            return
        found, value = field_value(record, field)
        if not found or value is None:
            self.missing += 1
            return
        try:
            self.seen.add(value)
        except TypeError:
            self.seen.add(dumps(value))
        if not self.numeric:
            return
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            self.total += value
            self.low = value if self.low is None else min(self.low, value)
            self.high = value if self.high is None else max(self.high, value)
        else:
            self.other += 1

    def value(self, metric):
        if metric == "count":
            return self.count
        if metric == "missing":
            return self.missing
        if metric == "distinct":
            return len(self.seen)
        numbers = self.count - self.missing - self.other
        if not numbers:
            return None
        if metric == "sum":
            return round(self.total, 6) if isinstance(self.total, float) else self.total
        if metric == "min":
            return self.low
        if metric == "max":
            return self.high
        return round(self.total / float(numbers), 4)


def _group(record, group_by):
    """这条记录归到哪一组，返回 (键, 显示名称或 None)。没有这个字段的归到键为 null 的一组。"""
    if group_by is None:
        return None, None
    if group_by in PLACE_FIELDS:
        place = record.place(group_by)
        return (None, None) if place is None else (place["id"], place["name"])
    found, value = field_value(record, group_by)
    if not found:
        return None, None
    if isinstance(value, dict):
        return value.get("id", dumps(value)), value.get("name")
    return value, None


def tool_aggregate(store, args):
    args = check_args(args, AGGREGATE_ARGS)
    metric = opt_choice(args, "metric", METRICS, required=True)
    field = opt_str(args, "field")
    group_by = opt_str(args, "groupBy")
    if metric == "count" and field is not None:
        raise ToolError("INVALID_ARGUMENT", "count 不需要 field", argument="field")
    if metric != "count" and field is None:
        raise ToolError("INVALID_ARGUMENT", "%s 需要用 field 指定字段" % metric, argument="field")
    order = opt_choice(args, "order", ("asc", "desc"), "desc")
    limit = opt_int(args, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT)
    offset = opt_int(args, "offset", 0, 0, 10 ** 7)
    scene, start, records, criteria = _source(store, args)

    stat_field = None if metric == "count" else field
    numeric = metric in ("sum", "min", "max", "avg")
    groups = OrderedDict()
    for record in records:
        key, label = _group(record, group_by)
        stat = groups.get(dumps(key))
        if stat is None:
            stat = groups[dumps(key)] = _Stat(key, label, numeric)
        stat.add(record, stat_field)
    stats = list(groups.values())
    missing = sum(stat.missing for stat in stats)
    other = sum(stat.other for stat in stats)

    data = {"metric": metric, "field": field, "scanned": len(records)}
    if group_by is not None:
        data["groupBy"] = group_by
    if criteria:
        data["criteria"] = criteria
    if stat_field is not None:
        data["missing"] = missing
        if numeric:
            data["nonNumeric"] = other
    warnings = []
    # missing 这个指标本身就是在数缺失，不用再提醒
    if stat_field is not None and missing and metric != "missing":
        warnings.append(warning("MISSING_VALUES", "有 %d 条记录没有字段 %s（或值是空的），没算进去" % (missing, field)))
    whole, scope = coverage(), scope_of(start)

    if group_by is None:
        # 不分组就是一组；一条记录都没有时计数是 0，数值统计没有值
        value = stats[0].value(metric) if stats else (0 if metric in ("count", "distinct", "missing") else None)
        return Result(dict(data, value=value), scene=scene, scope=scope, coverage=whole, warnings=warnings)

    items = []
    for stat in stats:
        item = {"key": stat.key}
        if stat.label is not None:
            item["name"] = stat.label
        item["value"] = stat.value(metric)
        items.append(item)
    # 排序在统计之后做；一组里一个可比的值都没有的排在最后
    ranked = sorted((item for item in items if item["value"] is not None),
                    key=lambda item: (-item["value"] if order == "desc" else item["value"], dumps(item["key"])))
    items = ranked + [item for item in items if item["value"] is None]

    def build(kept, page, complete):
        return Result(dict(data, items=kept), scene=scene, scope=scope, pagination=page, coverage=complete,
                         warnings=warnings)

    return paged("aggregate", items[offset:offset + limit], len(items), offset, limit, build)
