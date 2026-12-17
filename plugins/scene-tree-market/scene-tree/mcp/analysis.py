"""几何分析工具：geometry、overlaps、nearest、layout_check。

全部只读：只读场景文件和模型库，layout_check 只在内存副本上应用 updates，不写盘。
世界几何来自 geometry.py，检查逻辑在 checking.py。
"""

import json
import math

import checking
import geometry
from camera import target as camera_target
from filters import candidates
from protocol import (
    DEFAULT_LIMIT,
    MAX_LIMIT,
    Result,
    check_args,
    coverage,
    load_scene,
    opt_bool,
    opt_choice,
    opt_int,
    opt_str,
    paged,
    scope_of,
    warning,
)
from tree_model import ToolError

GEOMETRY_ARGS = ("scene", "expectedRevision", "ref", "node", "leaf", "selection", "detail", "cell", "limit", "offset")
OVERLAP_ARGS = ("scene", "expectedRevision", "node", "leaf", "selection", "scope", "shape", "cell", "tol",
                "limit", "offset")
NEAREST_ARGS = ("scene", "expectedRevision", "node", "leaf", "selection", "k", "metric", "shape", "cell",
                "maxDistance", "filter", "limit", "offset")
LAYOUT_CHECK_ARGS = ("scene", "expectedRevision", "updates", "node", "leaf", "selection", "position", "rotation",
                     "scale", "checks", "shape", "cell", "tol", "within", "groundTol", "limit", "offset")
GEOMETRY_DETAILS = ("summary", "aabb", "obb", "footprint")
OVERLAP_SHAPES = ("footprint", "obb", "aabb")
OVERLAP_SCOPES = ("all", "within", "cross")
NEAREST_METRICS = ("gap", "center")
NEAREST_DEFAULT_K = 3
NEAREST_MAX_K = 50
NEAREST_DEFAULT_LIMIT = 20
NEAREST_MAX_DISTANCE = 100000.0
HULL_POINTS_LIMIT = 64
FOOTPRINT_ROWS_BYTES = 20000


def _object_leaf(leaf):
    return isinstance(leaf, dict) and not isinstance(leaf.get("terrain"), dict)


def _summary(leaf):
    return {"id": leaf.get("id"), "name": leaf.get("name") or leaf.get("id"), "ref": leaf.get("ref")}


# ---- 参数解析 ----

def _cell_arg(args):
    value = args.get("cell")
    if value is None:
        return geometry.default_cell()
    if isinstance(value, bool) or type(value) not in (int, float) or not math.isfinite(value):
        raise ToolError("INVALID_ARGUMENT", "cell 必须是有限数字（米）", argument="cell")
    if value < 0.05 or value > 100:
        raise ToolError("INVALID_ARGUMENT", "cell 必须在 0.05 到 100 之间（米）", argument="cell")
    return float(value)


def _tol_arg(args, default=0.05):
    value = args.get("tol")
    if value is None:
        return default
    if isinstance(value, bool) or type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ToolError("INVALID_ARGUMENT", "tol 必须是非负有限数字（米）", argument="tol")
    return float(value)


def _target_leaves(store, args):
    """解析 node/leaf/selection，返回 (scene, scope, 叶子列表, ids)。"""
    scene, scope, ids, _default = camera_target(store, args)
    wanted = set(ids)
    lookup = checking.leaf_lookup(scene)
    leaves = [lookup[leaf_id] for leaf_id in sorted(wanted) if leaf_id in lookup]
    if not leaves:
        raise ToolError("EMPTY_TARGET", "目标里没有可用物件")
    return scene, scope, leaves, [leaf.get("id") for leaf in leaves]


def _select_target(args):
    return sum(args.get(key) is not None for key in ("node", "leaf", "selection")) == 1


# ---- geometry 工具 ----

def tool_geometry(store, args):
    args = check_args(args, GEOMETRY_ARGS)
    detail = opt_choice(args, "detail", GEOMETRY_DETAILS, "summary")
    cell = _cell_arg(args)
    limit = opt_int(args, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT)
    offset = opt_int(args, "offset", 0, 0, 10 ** 7)
    ref = opt_str(args, "ref")
    if ref is not None:
        if _select_target(args):
            raise ToolError("INVALID_ARGUMENT", "ref 和 node/leaf/selection 只能给一种", argument="ref")
        scene = None
        if args.get("scene") is not None or args.get("expectedRevision") is not None:
            scene = load_scene(store, args)
        local = geometry.load_local(store, ref)
        warnings = [dict(local.warning, target=local.ref)] if local.warning else []
        data = {
            "modelId": local.model_id,
            "ref": local.ref,
            "dimensions": local.dimensions,
            "source": local.source,
            "localAabb": geometry.aabb_json(local.aabb),
            "localObb": geometry.obb_json(local.obb),
            "hull": geometry.hull_json(local.hull, limit=HULL_POINTS_LIMIT),
            "hullCount": len(local.hull),
            "triangles": local.triangle_count,
            "vertices": local.vertex_count,
            "detail": detail,
        }
        if detail == "footprint":
            fp = local.footprint(cell)
            data["footprint"] = fp.summary()
            rows_json = fp.rows_json()
            if len(json.dumps(rows_json, separators=(",", ":"))) <= FOOTPRINT_ROWS_BYTES:
                data["footprint"]["rows"] = rows_json
            else:
                data["footprint"]["rowsOmitted"] = True
                reasons = ["byte_budget"]
                warnings.append(warning("FOOTPRINT_ROWS_OMITTED",
                                        "栅格行数据太大（超过 %d 字节），只给了摘要；可加大 cell 再看 rows"
                                        % FOOTPRINT_ROWS_BYTES, local.ref))
                return Result(data, scene=scene, coverage=coverage(*reasons), warnings=warnings)
        elif detail == "aabb":
            data["min"] = geometry.round_vector(local.aabb[0])
            data["max"] = geometry.round_vector(local.aabb[1])
        elif detail == "obb":
            data["yaw"] = round(local.obb["yaw"], 3)
            data["corners"] = geometry.hull_json(
                geometry.obb_corners(local.obb["center"], local.obb["yaw"], local.obb["half"]))
        return Result(data, scene=scene, coverage=coverage(), warnings=warnings)

    if not _select_target(args):
        raise ToolError("INVALID_ARGUMENT", "请给 ref，或 node、leaf、selection 中的一项")
    scene, scope, leaves, ids = _target_leaves(store, args)
    objects = [leaf for leaf in leaves if _object_leaf(leaf)]
    if not objects:
        raise ToolError("EMPTY_TARGET", "目标里没有普通物件（地形不算）")
    warnings = []
    rows = []
    for leaf in objects:
        geom = geometry.resolve_world_geometry(store, leaf, cell=cell, strict=False, warnings=warnings)[0]
        if geom is None:
            continue
        row = dict(_summary(leaf), transform=geom.transform)
        if detail in ("summary", "aabb"):
            row["worldAabb"] = geometry.aabb_json(geom.world_aabb)
        if detail in ("summary", "obb"):
            row["worldObb"] = geometry.obb_json(geom.world_obb)
        if detail == "footprint":
            fp = geom.world_footprint()
            row["worldAabb"] = geometry.aabb_json(geom.world_aabb)
            row["worldObb"] = geometry.obb_json(geom.world_obb)
            row["footprint"] = fp.summary()
            row["hull"] = geometry.hull_json(geom.world_hull, limit=HULL_POINTS_LIMIT)
            row["source"] = geom.local.source
        rows.append(row)
    head = {"mode": "target", "detail": detail, "cell": cell, "count": len(rows), "targetCount": len(ids),
            "hullPoints": HULL_POINTS_LIMIT, "note": "世界几何按模型 GLB/meta 尺寸与叶子 transform 计算；"
            "footprint 为 XZ 栅格（cell 米），只给摘要不吐原始栅格"}

    def build(kept, page, complete):
        return Result(dict(head, items=kept), scene=scene, scope=scope, pagination=page, coverage=complete,
                      warnings=warnings)

    return paged("geometry", rows[offset:offset + limit], len(rows), offset, limit, build)


# ---- overlaps 工具 ----

class _Box(object):
    __slots__ = ("leaf", "geom", "aabb")

    def __init__(self, leaf, geom):
        self.leaf = leaf
        self.geom = geom
        self.aabb = geom.world_aabb


def _cells_for(aabb, cell, limit=1024):
    x0 = int(math.floor(aabb[0][0] / cell))
    x1 = int(math.floor(aabb[1][0] / cell))
    z0 = int(math.floor(aabb[0][2] / cell))
    z1 = int(math.floor(aabb[1][2] / cell))
    if (x1 - x0 + 1) * (z1 - z0 + 1) > limit:
        return None
    return [(ix, iz) for ix in range(x0, x1 + 1) for iz in range(z0, z1 + 1)]


def _find_pairs(boxes, shape, cell, tol, scope, target_ids):
    """broad-phase + 精确判定，返回排序去重后的 pair 列表 [(i, j, overlap)]（i<j）。
    小物件按世界 grid 分桶；跨度超过桶数上限的大物件单独和所有物件比，避免桶数爆炸。"""
    buckets = {}
    large = []
    for index, box in enumerate(boxes):
        keys = _cells_for(box.aabb, cell)
        if keys is None:
            large.append(index)
            continue
        for key in keys:
            buckets.setdefault(key, []).append(index)
    target_set = set(target_ids)
    seen = set()
    pairs = []

    def consider(first, second):
        i, j = (first, second) if first < second else (second, first)
        if (i, j) in seen:
            return
        seen.add((i, j))
        a, b = boxes[i], boxes[j]
        a_target = a.leaf.get("id") in target_set
        b_target = b.leaf.get("id") in target_set
        if scope == "within":
            if not (a_target and b_target):
                return
        elif scope == "cross":
            if a_target == b_target:
                return
        elif not (a_target or b_target):
            # all：只报至少一端落在目标集合里的 pair
            return
        # AABB 是任何 shape 的粗筛：XZ 都不相交就直接跳过，省掉 footprint/OBB 的精确计算
        if geometry.aabb_xz_overlap(a.aabb[0], a.aabb[1], b.aabb[0], b.aabb[1], tol) is None:
            return
        overlap = geometry.shape_overlap(a.geom, b.geom, shape, tol)
        if overlap is not None:
            pairs.append((i, j, overlap))

    for bucket in buckets.values():
        if len(bucket) < 2:
            continue
        for a_pos in range(len(bucket)):
            first = bucket[a_pos]
            for b_pos in range(a_pos + 1, len(bucket)):
                consider(first, bucket[b_pos])
    for index in large:
        for other in range(len(boxes)):
            if other != index:
                consider(index, other)
    pairs.sort(key=lambda entry: (boxes[entry[0]].leaf.get("id") or "", boxes[entry[1]].leaf.get("id") or ""))
    return pairs


def tool_overlaps(store, args):
    args = check_args(args, OVERLAP_ARGS)
    if not _select_target(args):
        raise ToolError("INVALID_ARGUMENT", "请用 node、leaf 或 selection 指定目标集合")
    scope = opt_choice(args, "scope", OVERLAP_SCOPES, "all")
    shape = opt_choice(args, "shape", OVERLAP_SHAPES, "footprint")
    cell = _cell_arg(args)
    tol = _tol_arg(args)
    limit = opt_int(args, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT)
    offset = opt_int(args, "offset", 0, 0, 10 ** 7)
    scene, scope_ref, target_leaves, target_ids = _target_leaves(store, args)
    lookup = checking.leaf_lookup(scene)
    target_ids = [leaf_id for leaf_id in target_ids if _object_leaf(lookup.get(leaf_id, {}))]
    if not target_ids:
        raise ToolError("EMPTY_TARGET", "目标里没有普通物件（地形不算）")

    warnings = []
    if scope == "within":
        # within 只看目标集合内部
        pool_leaves = [lookup[leaf_id] for leaf_id in target_ids]
        boxes = []
        for leaf in pool_leaves:
            geom = geometry.resolve_world_geometry(store, leaf, cell=cell, strict=False, warnings=warnings)[0]
            if geom is not None:
                boxes.append(_Box(leaf, geom))
        boxes.sort(key=lambda box: box.leaf.get("id") or "")
        pairs = _find_pairs(boxes, shape, cell, tol, "within", target_ids)
    else:
        # all / cross 都要看全场景普通物件
        boxes = []
        for leaf in scene.leaves:
            if not _object_leaf(leaf):
                continue
            geom = geometry.resolve_world_geometry(store, leaf, cell=cell, strict=False, warnings=warnings)[0]
            if geom is not None:
                boxes.append(_Box(leaf, geom))
        # 目标集合可能包含 substrate/unassigned 里的物件，不在 scene.leaves 里，补进来
        known = set(box.leaf.get("id") for box in boxes)
        for leaf_id in target_ids:
            if leaf_id in known:
                continue
            geom = geometry.resolve_world_geometry(store, lookup[leaf_id], cell=cell, strict=False,
                                                   warnings=warnings)[0]
            if geom is not None:
                boxes.append(_Box(lookup[leaf_id], geom))
        boxes.sort(key=lambda box: box.leaf.get("id") or "")
        pairs = _find_pairs(boxes, shape, cell, tol, scope, target_ids)

    checked = len(boxes)
    rows = []
    for i, j, overlap in pairs:
        a, b = boxes[i].leaf, boxes[j].leaf
        entry = {"a": _summary(a), "b": _summary(b),
                 "overlap": {"area": round(overlap["area"], 3), "dx": round(overlap["dx"], 3),
                             "dz": round(overlap["dz"], 3)}}
        if "cells" in overlap:
            entry["overlap"]["cells"] = overlap["cells"]
        rows.append(entry)
    warnings = checking._dedup_warnings(warnings)
    reasons = ["partial_failure"] if any(entry.get("code") in ("MODEL_NOT_FOUND", "MODEL_GEOMETRY_UNREADABLE")
                                         for entry in warnings) else []
    head = {"mode": {"shape": shape, "cell": cell, "tol": tol, "scope": scope, "targets": len(target_ids)},
            "checked": checked, "total": len(rows),
            "note": "按模型几何计算；footprint 用栅格近似，boundary 贴边不算相交"}
    whole = coverage(*reasons)

    def build(kept, page, complete):
        why = list(complete.get("reasons") or []) + list(reasons)
        return Result(dict(head, pairs=kept), scene=scene, scope=scope_ref, pagination=page,
                      coverage=coverage(*why), warnings=warnings)

    return paged("overlaps", rows[offset:offset + limit], len(rows), offset, limit, build)


# ---- nearest 工具 ----

def tool_nearest(store, args):
    args = check_args(args, NEAREST_ARGS)
    if not _select_target(args):
        raise ToolError("INVALID_ARGUMENT", "请用 node、leaf 或 selection 指定目标集合")
    k = opt_int(args, "k", NEAREST_DEFAULT_K, 1, NEAREST_MAX_K)
    metric = opt_choice(args, "metric", NEAREST_METRICS, "gap")
    shape = opt_choice(args, "shape", OVERLAP_SHAPES, "footprint")
    cell = _cell_arg(args)
    limit = opt_int(args, "limit", NEAREST_DEFAULT_LIMIT, 1, MAX_LIMIT)
    offset = opt_int(args, "offset", 0, 0, 10 ** 7)
    max_distance = args.get("maxDistance")
    if max_distance is not None:
        if isinstance(max_distance, bool) or type(max_distance) not in (int, float) or not math.isfinite(max_distance):
            raise ToolError("INVALID_ARGUMENT", "maxDistance 必须是有限数字（米）", argument="maxDistance")
        if max_distance < 0 or max_distance > NEAREST_MAX_DISTANCE:
            raise ToolError("INVALID_ARGUMENT", "maxDistance 必须在 0 到 %d 之间（米）" % int(NEAREST_MAX_DISTANCE),
                            argument="maxDistance")
        max_distance = float(max_distance)
    scene, scope_ref, target_leaves, target_ids = _target_leaves(store, args)
    lookup = checking.leaf_lookup(scene)
    target_ids = [leaf_id for leaf_id in target_ids if _object_leaf(lookup.get(leaf_id, {}))]
    if not target_ids:
        raise ToolError("EMPTY_TARGET", "目标里没有普通物件（地形不算）")

    warnings = []
    target_boxes = []
    for leaf_id in target_ids:
        leaf = lookup[leaf_id]
        geom = geometry.resolve_world_geometry(store, leaf, cell=cell, strict=False, warnings=warnings)[0]
        if geom is not None:
            target_boxes.append(_Box(leaf, geom))

    # 候选：全场景普通物件加上 substrate/unassigned（地形不算）；支持 filter（与 search 相同的结构化筛选）
    candidates_leaves = []
    seen = set()
    if args.get("filter") is not None:
        from filters import Record, candidates, compile_filter
        _start, records = candidates(scene, {"filter": args.get("filter")}, kinds=["object"])
        for record in records:
            leaf = record.leaf
            if _object_leaf(leaf) and isinstance(leaf.get("id"), str) and leaf["id"] not in seen:
                seen.add(leaf["id"])
                candidates_leaves.append(leaf)
        # 地形基底和未归属物件不在 candidates 的物件记录里，用同一份条件单独筛
        test = compile_filter(args.get("filter"))
        for leaf in scene.substrate + scene.unassigned:
            if not _object_leaf(leaf):
                continue
            leaf_id = leaf.get("id")
            if not isinstance(leaf_id, str) or leaf_id in seen:
                continue
            if test(Record(scene.top, leaf)):
                seen.add(leaf_id)
                candidates_leaves.append(leaf)
    else:
        for leaf in scene.leaves + scene.substrate + scene.unassigned:
            if not _object_leaf(leaf):
                continue
            leaf_id = leaf.get("id")
            if not isinstance(leaf_id, str) or leaf_id in seen:
                continue
            seen.add(leaf_id)
            candidates_leaves.append(leaf)
    candidate_boxes = []
    for leaf in candidates_leaves:
        geom = geometry.resolve_world_geometry(store, leaf, cell=cell, strict=False, warnings=warnings)[0]
        if geom is not None:
            candidate_boxes.append(_Box(leaf, geom))
    # 候选数不含目标自身（它们可能在候选池里，但不会作为邻居返回）
    target_set = set(target_ids)
    candidate_count = sum(1 for box in candidate_boxes if box.leaf.get("id") not in target_set)

    rows = []
    for target_box in target_boxes:
        center = target_box.geom.center_xz
        trimmed = []
        if metric == "center":
            scored = []
            for box in candidate_boxes:
                if box.leaf.get("id") == target_box.leaf.get("id"):
                    continue  # 排除自身
                other = box.geom.center_xz
                distance = math.hypot(center[0] - other[0], center[1] - other[1])
                if max_distance is not None and distance > max_distance + 1e-9:
                    continue
                scored.append((distance, box))
            scored.sort(key=lambda entry: (entry[0], entry[1].leaf.get("id") or ""))
            for distance, box in scored[:k]:
                other = box.geom.center_xz
                entry = dict(_summary(box.leaf), distance=round(distance, 3),
                             gap=round(geometry.shape_gap(target_box.geom, box.geom, shape), 3),
                             direction=[round(other[0] - center[0], 3), round(other[1] - center[1], 3)],
                             position=[round(v, 3) for v in box.geom.transform["position"]])
                trimmed.append(entry)
        else:
            # 先用世界 AABB 边距（gap 的下界）排序剪枝，再逐个精确计算轮廓间隙
            scored = []
            for box in candidate_boxes:
                if box.leaf.get("id") == target_box.leaf.get("id"):
                    continue  # 排除自身
                lower = geometry.aabb_lower_gap(target_box.aabb, box.aabb)
                if max_distance is not None and lower > max_distance + 1e-9:
                    continue
                scored.append((lower, box))
            scored.sort(key=lambda entry: (entry[0], entry[1].leaf.get("id") or ""))
            exact = []
            for lower, box in scored:
                if len(exact) >= k and lower > exact[-1][0] + 1e-9:
                    break
                gap = geometry.shape_gap(target_box.geom, box.geom, shape)
                if max_distance is not None and gap > max_distance + 1e-9:
                    continue
                exact.append((gap, box))
                exact.sort(key=lambda entry: (entry[0], entry[1].leaf.get("id") or ""))
                if len(exact) > k:
                    exact.pop()
            for gap, box in exact:
                other = box.geom.center_xz
                distance = math.hypot(center[0] - other[0], center[1] - other[1])
                trimmed.append(dict(_summary(box.leaf), distance=round(distance, 3), gap=round(gap, 3),
                                    direction=[round(other[0] - center[0], 3), round(other[1] - center[1], 3)],
                                    position=[round(v, 3) for v in box.geom.transform["position"]]))
        row = dict(_summary(target_box.leaf), position=[round(v, 3) for v in target_box.geom.transform["position"]],
                   center=[round(v, 3) for v in center], neighbors=trimmed)
        rows.append(row)

    warnings = checking._dedup_warnings(warnings)
    reasons = ["partial_failure"] if any(entry.get("code") in ("MODEL_NOT_FOUND", "MODEL_GEOMETRY_UNREADABLE")
                                         for entry in warnings) else []
    head = {"mode": {"metric": metric, "shape": shape, "cell": cell, "k": k,
                     "maxDistance": max_distance, "candidates": candidate_count},
            "count": len(rows), "note": "每个目标物件最多 k 个最近邻（不含自身）；distance 是 XZ 中心距离，"
            "gap 是轮廓间隙（相交=0）"}
    # 目标物件本身按 id 排序，分页按目标物件数
    rows.sort(key=lambda row: row["id"] or "")

    def build(kept, page, complete):
        why = list(complete.get("reasons") or []) + list(reasons)
        return Result(dict(head, items=kept), scene=scene, scope=scope_ref, pagination=page,
                      coverage=coverage(*why), warnings=warnings)

    return paged("nearest", rows[offset:offset + limit], len(rows), offset, limit, build)


# ---- layout_check 工具 ----

def _parse_checks(args):
    value = args.get("checks")
    if value is None:
        return list(checking.CHECKS)
    if not isinstance(value, list) or not value:
        raise ToolError("INVALID_ARGUMENT", "checks 必须是非空字符串数组：%s" % ", ".join(checking.CHECKS),
                        argument="checks")
    out = []
    for entry in value:
        if not isinstance(entry, str) or entry not in checking.CHECKS:
            raise ToolError("INVALID_ARGUMENT", "checks 只能包含：%s" % ", ".join(checking.CHECKS), argument="checks")
        if entry not in out:
            out.append(entry)
    return out


def _parse_within(value):
    if value is None:
        return None
    if isinstance(value, list):
        if len(value) != 4 or not all(checking.is_number(v) for v in value) or \
                value[0] >= value[2] or value[1] >= value[3]:
            raise ToolError("INVALID_ARGUMENT", "within 必须是 [minX, minZ, maxX, maxZ] 且 min 小于 max",
                            argument="within")
        return [float(v) for v in value]
    if isinstance(value, str) and value.strip():
        return value.strip()
    raise ToolError("INVALID_ARGUMENT", "within 必须是 [minX, minZ, maxX, maxZ] 或节点/选择集 id", argument="within")


def tool_layout_check(store, args):
    args = check_args(args, LAYOUT_CHECK_ARGS)
    checks = _parse_checks(args)
    shape = opt_choice(args, "shape", OVERLAP_SHAPES, "footprint")
    cell = _cell_arg(args)
    tol = _tol_arg(args, 0.05)
    ground_tol = checking.opt_number(args, "groundTol", 0.5, 0.0, None)
    within = _parse_within(args.get("within"))
    limit = opt_int(args, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT)
    offset = opt_int(args, "offset", 0, 0, 10 ** 7)

    updates_arg = args.get("updates")
    if updates_arg is not None:
        if _select_target(args) or args.get("position") is not None or args.get("rotation") is not None or \
                args.get("scale") is not None:
            raise ToolError("INVALID_ARGUMENT", "updates 不能和 node/leaf/selection 或统一补丁一起用")
        updates = checking.clean_updates(updates_arg)
        scene = load_scene(store, args)
        scope_ref = None
    else:
        if not _select_target(args):
            raise ToolError("INVALID_ARGUMENT", "请给 updates，或 node/leaf/selection 加统一补丁")
        patch = {}
        if args.get("position") is not None:
            patch["position"] = checking.vector(args["position"], "position")
        if args.get("rotation") is not None:
            patch["rotation"] = checking.vector(args["rotation"], "rotation")
        if args.get("scale") is not None:
            patch["scale"] = checking.vector(args["scale"], "scale", positive=True)
        if not patch:
            raise ToolError("INVALID_ARGUMENT", "至少给出 position、rotation、scale 中的一项（或提供 updates）")
        scene, scope_ref, leaves, ids = _target_leaves(store, args)
        updates = [dict(patch, id=leaf_id) for leaf_id in ids]
        if len(updates) > checking.MAX_UPDATES:
            raise ToolError("INVALID_ARGUMENT", "一次最多检查 %d 个物件（当前选中 %d）" % (checking.MAX_UPDATES, len(updates)),
                            count=len(updates))

    result = checking.run_checks(store, scene, updates, checks=checks, shape=shape, cell=cell, tol=tol,
                                 ground_tol=ground_tol, within=within)
    issues = result["issues"]
    head = {
        "passed": not issues,
        "checked": result["checked"],
        "summary": result["summary"],
        "mode": result["mode"],
        "total": len(issues),
    }

    def build(kept, page, complete):
        why = list(complete.get("reasons") or []) + list(result["reasons"])
        return Result(dict(head, issues=kept), scene=scene,
                      scope=scope_ref if scope_ref is not None else None,
                      pagination=page, coverage=coverage(*why), warnings=result["warnings"])

    return paged("layout_check", issues[offset:offset + limit], len(issues), offset, limit, build)
