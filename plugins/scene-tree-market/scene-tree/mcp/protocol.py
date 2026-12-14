"""统一输出协议 scene-tree/2.0：响应外层、分页、完整性、警告和参数校验。只依赖标准库。

每个工具成功和失败都返回同一个外层结构，模型靠它回答：调用成没成功、读的是哪个场景的
哪个版本、拿到了多少、全不全、不全的话怎么接着读。不适用的字段统一是 null，不会时有时无。

bytes 仍然写在最前面：ZCode 截断结果时只保留开头。
"""

import json
import re

from tree_model import ToolError

PROTOCOL = "scene-tree/2.0"
# ZCode 给模型的结果预算是 50,000 字节，超了只保留开头并追加截断标记。这是硬上限，不是
# 可配置的输出预算：列表类工具要得太多时自动少给几行，一行都放不下才报错。
MAX_BYTES = 48000
DEFAULT_LIMIT = 50
MAX_LIMIT = 500
# coverage.reasons 的全集，顺序固定。完整性说的是调用方要的数据给全了没有：
# 主动选了简略档（比如 leaves=name）不算不全，系统因为上限替它省了才算。
REASONS = (
    "limit", "byte_budget", "field_clipped", "large_field", "top_k", "capture_cut", "stdout_clipped", "partial_failure",
)
# 插件自己出了问题，模型改参数也没用
FATAL_CODES = ("INTERNAL", "SANDBOX_START_FAILED", "SANDBOX_FAILED")


def dumps(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def render(obj):
    """紧凑 JSON，自身字节数写在最前面。截断保留的是开头，所以它一定在。
    obj 自带占位的 bytes 键（响应外层都是这样）就替换它，没有就插到最前面。"""
    body = dumps(obj)
    if body.startswith('{"bytes":'):
        head, rest = '{"bytes":%d', body[body.index(","):]
    else:
        head, rest = '{"bytes":%d,', body[1:]
    size = 0
    for _ in range(4):
        text = head % size + rest
        actual = len(text.encode("utf-8"))
        if actual == size:
            break
        size = actual
    return text


def clip_text(text, limit):
    """按 UTF-8 字节截断，不切断多字节字符。"""
    data = text.encode("utf-8")
    if len(data) <= limit:
        return text
    return data[:limit].decode("utf-8", "ignore")


def head_tail(text, limit):
    """超限时保留首尾：开头是表头和前几行，末尾通常是汇总。返回 (文本, 是否截断)。"""
    data = text.encode("utf-8")
    if len(data) <= limit:
        return text, False
    head = limit * 3 // 5
    tail = max(limit - head - 64, 0)
    marker = "\n…[中间省略 %d 字节]…\n" % (len(data) - head - tail)
    return clip_text(text, head) + marker + data[len(data) - tail:].decode("utf-8", "ignore"), True


def short_value(value, width=80):
    """按字段取值时用：短值原样给，长值给出规模或截断后的开头。"""
    text = dumps(value)
    if len(text) <= width:
        return value
    if isinstance(value, list):
        return "<%d 项>" % len(value)
    if isinstance(value, dict):
        return "<%d 个字段>" % len(value)
    return clip_text(text, width) + "…"


class Result(object):
    """工具要返回的东西。data 是业务数据；scene 是这次读的场景，响应外层的 scene、
    revision 和默认的 scope 从它取（list_scenes 不读场景，所以是 None）。"""

    def __init__(self, data, scene=None, scope=None, coverage=None, pagination=None, warnings=None):
        self.data = data
        self.scene = scene
        self.scope = scope
        self.coverage = coverage
        self.pagination = pagination
        self.warnings = warnings


def scope_of(node):
    return {"kind": node.kind, "id": node.id, "name": node.name}


def coverage(*reasons):
    """完整性。complete 为 false 时 reasons 按固定顺序列出原因。"""
    shown = [reason for reason in REASONS if reason in reasons]
    return {"complete": not shown, "reasons": shown}


def pagination(total, offset, limit, returned):
    """returned 可能因为硬上限少于 limit，所以下一页从 offset + returned 接着读。"""
    next_offset = offset + returned
    has_more = next_offset < total
    return {"total": total, "returned": returned, "offset": offset, "limit": limit,
            "hasMore": has_more, "nextOffset": next_offset if has_more else None}


def warning(code, message, target=None):
    entry = {"code": code, "message": message}
    if target is not None:
        entry["target"] = target
    return entry


def success_body(tool, result):
    """成功的响应外层。元信息排在数据前面，被截断时留下的也是它们。"""
    scene = result.scene
    return {
        "bytes": 0,
        "protocol": PROTOCOL,
        "ok": True,
        "tool": tool,
        "scene": scene.id if scene is not None else None,
        "revision": scene.revision if scene is not None else None,
        "scope": result.scope if result.scope is not None else (scope_of(scene.top) if scene is not None else None),
        "coverage": result.coverage if result.coverage is not None else coverage(),
        "pagination": result.pagination,
        "budget": {"maxBytes": MAX_BYTES},
        "data": result.data,
        "warnings": result.warnings if result.warnings is not None else [],
        "error": None,
    }


def error_body(tool, error, details, scene=None):
    return {
        "bytes": 0,
        "protocol": PROTOCOL,
        "ok": False,
        "tool": tool,
        "scene": scene.id if scene is not None else None,
        "revision": scene.revision if scene is not None else None,
        "scope": None,
        "coverage": error.coverage,
        "pagination": None,
        "budget": {"maxBytes": MAX_BYTES},
        "data": error.data,
        "warnings": [],
        "error": {
            "code": error.code,
            "message": error.message,
            "recoverable": error.code not in FATAL_CODES,
            "details": details or None,
        },
    }


def measure(tool, result):
    return len(render(success_body(tool, result)).encode("utf-8"))


def fit(tool, rows, build):
    """把行数减到整体落进硬上限。build(n) 用前 n 行组一个 Result，分页和完整性由它自己补。
    返回 (Result, 是否因为上限少给了行)。"""
    count = len(rows)
    if measure(tool, build(0)) > MAX_BYTES:
        raise ToolError("BUDGET_EXCEEDED", "光是元信息就超过 %d 字节的输出上限" % MAX_BYTES)
    if not count or measure(tool, build(count)) <= MAX_BYTES:
        return build(count), False
    # 二分：build(low) 放得下，build(high) 放不下
    low, high = 0, count
    while high - low > 1:
        middle = (low + high) // 2
        if measure(tool, build(middle)) <= MAX_BYTES:
            low = middle
        else:
            high = middle
    if low == 0:
        raise ToolError("BUDGET_EXCEEDED", "单条记录就超过 %d 字节的输出上限，请减少字段或降低详细度" % MAX_BYTES)
    return build(low), True


def paged(tool, rows, total, offset, limit, build, reasons=()):
    """列表类工具的出口：分页、完整性、硬上限一起处理。rows 是按 offset 切出来的这一页；
    build(留下的行, 分页信息, 完整性) 组一个 Result。"""
    extra = list(reasons)

    def make(kept):
        page = pagination(total, offset, limit, kept)
        why = extra + (["limit"] if page["hasMore"] else []) + (["byte_budget"] if kept < len(rows) else [])
        return build(rows[:kept], page, coverage(*why))

    return fit(tool, rows, make)[0]


def finish(tool, result):
    """工具出口：套外层、序列化、查硬上限。列表类工具在 paged() 里已经裁过，这里挡其余工具。"""
    text = render(success_body(tool, result))
    if len(text.encode("utf-8")) > MAX_BYTES:
        raise ToolError("BUDGET_EXCEEDED", "结果超过 %d 字节的输出上限，请缩小范围：少要几个节点或字段" % MAX_BYTES)
    return text


# ---- 参数校验 ----

def check_args(args, allowed):
    """校验参数名，返回保证是字典的参数对象（调用方可能不带 arguments）。"""
    if args is None:
        return {}
    if not isinstance(args, dict):
        raise ToolError("INVALID_ARGUMENT", "参数必须是一个对象")
    extra = sorted(set(args) - set(allowed))
    if extra:
        raise ToolError("INVALID_ARGUMENT", "不允许的参数：%s" % ", ".join(extra), arguments=extra)
    return args


def opt_str(args, name, default=None):
    value = args.get(name)
    if value is None:
        return default
    if not isinstance(value, str):
        raise ToolError("INVALID_ARGUMENT", "%s 必须是字符串" % name, argument=name)
    value = value.strip()
    return value or default


def opt_int(args, name, default, low, high):
    value = args.get(name)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int):
        raise ToolError("INVALID_ARGUMENT", "%s 必须是整数" % name, argument=name)
    if value < low or value > high:
        raise ToolError("INVALID_ARGUMENT", "%s 必须在 %d 到 %d 之间" % (name, low, high), argument=name)
    return value


def opt_bool(args, name, default):
    value = args.get(name)
    if value is None:
        return default
    if not isinstance(value, bool):
        raise ToolError("INVALID_ARGUMENT", "%s 必须是布尔值" % name, argument=name)
    return value


def opt_list(args, name):
    value = args.get(name)
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(entry, str) for entry in value):
        raise ToolError("INVALID_ARGUMENT", "%s 必须是字符串数组" % name, argument=name)
    return [entry.strip() for entry in value if entry.strip()]


def opt_choice(args, name, choices, default=None, required=False):
    value = opt_str(args, name)
    if value is None:
        if required:
            raise ToolError("INVALID_ARGUMENT", "必须给 %s，可以是：%s" % (name, ", ".join(choices)), argument=name)
        return default
    if value not in choices:
        raise ToolError("INVALID_ARGUMENT", "%s 只能是 %s" % (name, ", ".join(choices)), argument=name)
    return value


def opt_regex(args, name):
    value = opt_str(args, name)
    if value is None:
        return None
    try:
        return re.compile(value, re.IGNORECASE)
    except re.error as error:
        raise ToolError("BAD_REGEX", "%s 不是合法的正则：%s" % (name, error), argument=name)


def load_scene(store, args):
    """读场景并核对版本。所有读具体场景的工具都从这里进。"""
    scene = store.load(args.get("scene"))
    expected = opt_str(args, "expectedRevision")
    if expected is not None and expected != scene.revision:
        raise ToolError("SCENE_CHANGED", "场景在上次读取之后变过了，请重新读取后再继续",
                        expected=expected, actual=scene.revision, scene=scene.id)
    return scene
