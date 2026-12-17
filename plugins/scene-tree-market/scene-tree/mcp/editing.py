"""Preview and apply a deterministic layout operation through the editor."""
import math

import checking
import geometry
from camera import TARGET_ARGS, control, target
from protocol import Result, check_args, load_scene, opt_bool, opt_choice, opt_str
from tree_model import ToolError, resolve

LINE_ARGS = TARGET_ARGS + ("mode", "axis", "spacing", "metric", "crossEdge", "check")
RING_ARGS = TARGET_ARGS + ("mode", "radius", "center", "startAngle", "sweep", "check")
TRANSFORM_ARGS = ("scene", "expectedRevision", "node", "leaf", "selection", "mode", "updates",
                  "position", "rotation", "scale", "check")
CENTERS_ARGS = TARGET_ARGS
ALIGN_ARGS = TARGET_ARGS + ("axis", "edge", "reference", "referenceEdge", "offset", "check")
PLACE_ARGS = TARGET_ARGS + ("position", "reference", "direction", "gap", "align", "anchor", "rotY", "y", "check")
MAX_TRANSFORM = 256
AXES = ("x", "y", "z")
EDGES = ("min", "center", "max")
DIRECTIONS = ("+x", "-x", "+z", "-z")
ALIGN_MODES = ("center", "start", "end")
ANCHORS = ("center", "min-x", "max-x", "min-z", "max-z")
CHECK_LIMIT = 5


def _vector(value, label, positive=False):
    if not isinstance(value, list) or len(value) != 3:
        raise ToolError("INVALID_ARGUMENT", "%s 必须是三个数字 [x, y, z]" % label, argument=label)
    if not all(type(n) in (int, float) and math.isfinite(n) for n in value):
        raise ToolError("INVALID_ARGUMENT", "%s 必须是三个有限数字" % label, argument=label)
    if positive and any(n <= 0 for n in value):
        raise ToolError("INVALID_ARGUMENT", "%s 的三个分量必须大于 0" % label, argument=label)
    return [float(n) for n in value]


def _round(value, digits=6):
    return round(float(value), digits)


def _round_vec(values, digits=6):
    return [_round(v, digits) for v in values]


def _preview_updates(entries):
    """把预览响应里的 updates（{id, transform}）或补丁式 updates 统一成补丁列表。"""
    patches = []
    if not isinstance(entries, list):
        return patches
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str):
            continue
        transform = entry.get("transform") if isinstance(entry.get("transform"), dict) else entry
        patch = {"id": entry["id"]}
        for key in ("position", "rotation", "scale"):
            if transform.get(key) is not None:
                patch[key] = transform[key]
        if len(patch) > 1:
            patches.append(patch)
    return patches


def _attach_check(store, scene, data, updates):
    """给 preview 结果附上 layout_check 摘要（任意更新为空时也会给出 passed=true 摘要）。"""
    checked = checking.preview_check(store, scene, updates, limit=CHECK_LIMIT)
    result = dict(data) if isinstance(data, dict) else {"raw": data}
    result["check"] = checked
    return result


def _lookup_leaves(scene):
    return checking.leaf_lookup(scene)


def _selector_leaves(store, scene, key, label):
    """解析参考选择器：selectionId、节点 id/名称，或物件 id/名称。"""
    if not isinstance(key, str) or not key.strip():
        raise ToolError("INVALID_ARGUMENT", "%s 不能为空" % label, argument=label)
    key = key.strip()
    lookup = _lookup_leaves(scene)
    if key.startswith("sel-"):
        try:
            selection = store.selections.get(store, key)
        except ToolError as error:
            raise ToolError(error.code, error.message, argument=label)
        if selection.scene.id != scene.id:
            raise ToolError("INVALID_ARGUMENT", "结果集属于另一个场景", argument=label)
        return [leaf for record in selection.records for leaf in
                ([record.leaf] if record.leaf is not None else record.node.all_leaves())]
    try:
        node = resolve(scene, key)
        return node.all_leaves()
    except ToolError as error:
        if error.code == "NODE_AMBIGUOUS":
            raise
    if key in lookup:
        return [lookup[key]]
    named = [leaf for leaf in lookup.values() if leaf.get("name") == key]
    if len(named) == 1:
        return named
    if len(named) > 1:
        raise ToolError("NODE_AMBIGUOUS", "有 %d 个物件叫「%s」，请改用 id" % (len(named), key), argument=label,
                        candidates=[{"id": leaf.get("id"), "name": leaf.get("name"), "ref": leaf.get("ref")}
                                    for leaf in named[:30]])
    raise ToolError("NODE_NOT_FOUND", "找不到参考物：%s" % key, argument=label, reference=key)


def _object_items(store, scene, leaves, cell, rot_y=None, warnings=None):
    """把叶子列表转成 (leaf, transform, LeafGeometry)，跳过地形；模型缺失时抛 MODEL_NOT_FOUND。"""
    items = []
    for leaf in leaves:
        if not isinstance(leaf, dict) or isinstance(leaf.get("terrain"), dict):
            continue
        transform = geometry.transform_of(leaf)
        if rot_y is not None:
            transform["rotation"] = [0.0, float(rot_y), 0.0]
        effective = checking._effective_leaf(leaf, transform)
        geom = geometry.resolve_world_geometry(store, effective, cell=cell, strict=True, warnings=warnings)[0]
        items.append((leaf, transform, geom))
    return items


def _union_aabb(items):
    low = [float("inf")] * 3
    high = [float("-inf")] * 3
    for _leaf, _transform, geom in items:
        aabb = geom.world_aabb
        for axis in range(3):
            low[axis] = min(low[axis], aabb[0][axis])
            high[axis] = max(high[axis], aabb[1][axis])
    if not items:
        return None
    return (tuple(low), tuple(high))


def _edge_value(aabb, axis_index, edge):
    low, high = aabb
    if edge == "min":
        return low[axis_index]
    if edge == "max":
        return high[axis_index]
    return (low[axis_index] + high[axis_index]) / 2.0


def _target_objects(store, args):
    scene, scope, ids, _ = target(store, args)
    lookup = _lookup_leaves(scene)
    leaves = [lookup[leaf_id] for leaf_id in ids if leaf_id in lookup and
              not isinstance(lookup[leaf_id].get("terrain"), dict)]
    if not leaves:
        raise ToolError("EMPTY_TARGET", "目标里没有普通物件")
    return scene, scope, leaves, ids


def arrange(store, args):
    mode = opt_choice(args, "mode", ("line", "ring"), "line")
    if mode == "ring":
        args = check_args(args, RING_ARGS)
        radius = args.get("radius")
        if type(radius) not in (int, float) or not math.isfinite(radius) or not 0 < radius <= 10000:
            raise ToolError("INVALID_ARGUMENT", "环形排列需要 0 到 10000 之间的 radius（米）", argument="radius")
        center = args.get("center")
        if center is not None:
            if (not isinstance(center, list) or len(center) != 2 or
                    not all(type(n) in (int, float) and math.isfinite(n) for n in center)):
                raise ToolError("INVALID_ARGUMENT", "center 必须是两个有限数字 [x, z]", argument="center")
            center = [float(center[0]), float(center[1])]
        start = args.get("startAngle")
        if start is not None and (type(start) not in (int, float) or not math.isfinite(start)):
            raise ToolError("INVALID_ARGUMENT", "startAngle 必须是有限数字（度）", argument="startAngle")
        sweep = args.get("sweep")
        if sweep is not None and (type(sweep) not in (int, float) or not math.isfinite(sweep) or sweep == 0 or abs(sweep) > 360):
            raise ToolError("INVALID_ARGUMENT", "sweep 必须在 -360 到 360 之间且不为 0", argument="sweep")
        check = opt_bool(args, "check", False)
        scene, scope, ids, _ = target(store, args)
        if not 2 <= len(ids) <= 64:
            raise ToolError("INVALID_ARGUMENT", "请选择 2 至 64 个物件", count=len(ids))
        payload = {"action": "preview", "mode": "ring", "ids": ids, "radius": float(radius)}
        if center is not None:
            payload["center"] = center
        if start is not None:
            payload["startAngle"] = float(start)
        if sweep is not None:
            payload["sweep"] = float(sweep)
        data = control(store, scene, "node.edit", payload, write=True)
        if check:
            data = _attach_check(store, scene, data, _preview_updates(data.get("updates") if isinstance(data, dict) else None))
        return Result(data, scene, scope)

    args = check_args(args, LINE_ARGS)
    axis = opt_choice(args, "axis", ("x", "z"), None)
    metric = opt_choice(args, "metric", ("center", "gap"), "center")
    cross_edge = opt_choice(args, "crossEdge", ("min", "center", "max"), "center")
    spacing = args.get("spacing")
    if axis is None or type(spacing) not in (int, float) or not math.isfinite(spacing) or spacing < 0 or spacing > 10000 \
            or (metric == "center" and spacing <= 0):
        raise ToolError("INVALID_ARGUMENT", "指定 x 或 z 轴及有效间距（米）：metric=center 时是中心距且大于 0，"
                        "metric=gap 时是边到边净距且不小于 0")
    check = opt_bool(args, "check", False)
    if metric == "center" and cross_edge == "center":
        # 保持原有行为：把线形排列交给服务端；只有需要 gap 或 crossEdge 时才在插件里算位置
        scene, scope, ids, _ = target(store, args)
        if not 2 <= len(ids) <= 64:
            raise ToolError("INVALID_ARGUMENT", "请选择 2 至 64 个物件", count=len(ids))
        data = control(store, scene, "node.edit",
                       dict(action="preview", mode="line", ids=ids, axis=axis, spacing=spacing), write=True)
        if check:
            data = _attach_check(store, scene, data, _preview_updates(data.get("updates") if isinstance(data, dict) else None))
        return Result(data, scene, scope)

    scene, scope, leaves, ids = _target_objects(store, args)
    if not 2 <= len(leaves) <= 64:
        raise ToolError("INVALID_ARGUMENT", "请选择 2 至 64 个物件", count=len(leaves))
    warnings = []
    cell = geometry.default_cell()
    items = _object_items(store, scene, leaves, cell, warnings=warnings)
    if len(items) < 2:
        raise ToolError("EMPTY_TARGET", "目标里没有足够的普通物件")
    axis_index = 0 if axis == "x" else 2
    cross_index = 2 if axis == "x" else 0
    union = _union_aabb(items)
    union_center_axis = (union[0][axis_index] + union[1][axis_index]) / 2.0
    updates = []
    if metric == "gap":
        ordered = sorted(items, key=lambda item: (item[2].world_aabb[1][axis_index], item[0].get("id") or ""))
        widths = [item[2].world_aabb[1][axis_index] - item[2].world_aabb[0][axis_index] for item in ordered]
        total = sum(widths) + float(spacing) * (len(ordered) - 1)
        cursor = union_center_axis - total / 2.0
        new_positions = {}
        for item, width in zip(ordered, widths):
            leaf, transform, geom = item
            aabb = geom.world_aabb
            delta_axis = cursor - aabb[0][axis_index]
            position = list(transform["position"])
            position[axis_index] += delta_axis
            new_positions[leaf.get("id")] = position
            cursor += width + float(spacing)
    else:
        ordered = sorted(items, key=lambda item: (item[1]["position"][axis_index], item[0].get("id") or ""))
        count = len(ordered)
        center = sum(item[1]["position"][axis_index] for item in ordered) / float(count)
        new_positions = {}
        for index, item in enumerate(ordered):
            leaf, transform, _geom = item
            position = list(transform["position"])
            position[axis_index] = center + (index - (count - 1) / 2.0) * float(spacing)
            new_positions[leaf.get("id")] = position
    # 垂直轴对齐：把每件的世界 AABB 的边/中心对到整组并集包围盒对应的边/中心
    for item in items:
        leaf, transform, geom = item
        aabb = geom.world_aabb
        if cross_edge == "center":
            desired = (union[0][cross_index] + union[1][cross_index]) / 2.0
        elif cross_edge == "min":
            desired = union[0][cross_index]
        else:
            desired = union[1][cross_index]
        current = _edge_value(aabb, cross_index, cross_edge)
        new_positions[leaf.get("id")][cross_index] += desired - current
    for item in items:
        leaf, transform, _geom = item
        updates.append({"id": leaf.get("id"), "position": _round_vec(new_positions[leaf.get("id")])})
    updates.sort(key=lambda entry: entry["id"] or "")
    data = control(store, scene, "node.edit",
                   dict(action="preview", mode="transform", updates=updates), write=True)
    if check:
        data = _attach_check(store, scene, data, updates)
    return Result(data, scene, scope, warnings=checking._dedup_warnings(warnings))


def transform(store, args):
    """批量精确变换：updates 每项给 id 和 position/rotation/scale 中至少一项，只覆盖给出的分量。
    不给 updates 时，对 node/leaf/selection 选中的物件应用同一个统一补丁。"""
    args = check_args(args, TRANSFORM_ARGS)
    check = opt_bool(args, "check", False)
    updates = args.get("updates")
    if updates is not None:
        cleaned = checking.clean_updates(updates)
        scene = load_scene(store, args)
        data = control(store, scene, "node.edit", dict(action="preview", mode="transform", updates=cleaned), write=True)
        if check:
            data = _attach_check(store, scene, data, cleaned)
        return Result(data, scene)

    scene, scope, ids, _ = target(store, args)
    if len(ids) > MAX_TRANSFORM:
        raise ToolError("INVALID_ARGUMENT", "一次最多变换 %d 个物件（当前选中 %d）" % (MAX_TRANSFORM, len(ids)), count=len(ids))
    patch = {}
    if args.get("position") is not None:
        patch["position"] = _vector(args["position"], "position")
    if args.get("rotation") is not None:
        patch["rotation"] = _vector(args["rotation"], "rotation")
    if args.get("scale") is not None:
        patch["scale"] = _vector(args["scale"], "scale", positive=True)
    if not patch:
        raise ToolError("INVALID_ARGUMENT", "至少给出 position、rotation、scale 中的一项（或提供 updates）")
    payload_updates = [dict(patch, id=leaf_id) for leaf_id in ids]
    data = control(store, scene, "node.edit", dict(action="preview", mode="transform", updates=payload_updates), write=True)
    if check:
        data = _attach_check(store, scene, data, payload_updates)
    return Result(data, scene, scope)


def align(store, args):
    """把目标集合沿某个轴对齐到参考物（或目标自身并集）的对应边/中心，再叠加 offset。"""
    args = check_args(args, ALIGN_ARGS)
    axis = opt_choice(args, "axis", AXES, "x")
    edge = opt_choice(args, "edge", EDGES, "center")
    reference_edge = opt_choice(args, "referenceEdge", EDGES, edge)
    offset = checking.opt_number(args, "offset", 0.0)
    check = opt_bool(args, "check", False)
    reference = opt_str(args, "reference")
    scene, scope, leaves, _ids = _target_objects(store, args)
    cell = geometry.default_cell()
    warnings = []
    items = _object_items(store, scene, leaves, cell, warnings=warnings)
    if not items:
        raise ToolError("EMPTY_TARGET", "目标里没有普通物件")
    axis_index = AXES.index(axis)
    if reference is not None:
        ref_leaves = _selector_leaves(store, scene, reference, "reference")
        ref_items = _object_items(store, scene, ref_leaves, cell, warnings=warnings)
        if not ref_items:
            raise ToolError("EMPTY_TARGET", "参考物里没有普通物件")
        ref_aabb = _union_aabb(ref_items)
        ref_value = _edge_value(ref_aabb, axis_index, reference_edge)
    else:
        union = _union_aabb(items)
        ref_value = _edge_value(union, axis_index, edge)
    target_value = ref_value + offset
    updates = []
    for leaf, transform, geom in items:
        current = _edge_value(geom.world_aabb, axis_index, edge)
        delta = target_value - current
        position = list(transform["position"])
        position[axis_index] += delta
        updates.append({"id": leaf.get("id"), "position": _round_vec(position)})
    updates.sort(key=lambda entry: entry["id"] or "")
    data = control(store, scene, "node.edit",
                   dict(action="preview", mode="transform", updates=updates), write=True)
    if check:
        data = _attach_check(store, scene, data, updates)
    return Result(data, scene, scope, warnings=checking._dedup_warnings(warnings))


def _anchor_point(aabb, anchor):
    low, high = aabb
    cx = (low[0] + high[0]) / 2.0
    cz = (low[2] + high[2]) / 2.0
    if anchor == "min-x":
        return low[0], cz
    if anchor == "max-x":
        return high[0], cz
    if anchor == "min-z":
        return cx, low[2]
    if anchor == "max-z":
        return cx, high[2]
    return cx, cz


def place(store, args):
    """按锚点放到指定位置，或放到参考物某一侧的指定间隙；可选 rotY 与 y 地面吸附。"""
    args = check_args(args, PLACE_ARGS)
    position_arg = args.get("position")
    reference = opt_str(args, "reference")
    if (position_arg is None) == (reference is None):
        raise ToolError("INVALID_ARGUMENT", "position 和 reference 必须给且只给一个")
    position = None
    if position_arg is not None:
        if not isinstance(position_arg, list) or len(position_arg) not in (2, 3) or \
                not all(type(n) in (int, float) and math.isfinite(n) for n in position_arg):
            raise ToolError("INVALID_ARGUMENT", "position 必须是 [x, z] 或 [x, y, z] 的有限数字", argument="position")
        position = [float(n) for n in position_arg]
    direction = opt_choice(args, "direction", DIRECTIONS, "+x")
    gap = checking.opt_number(args, "gap", 0.0, 0.0, None)
    align_mode = opt_choice(args, "align", ALIGN_MODES, "center")
    anchor = opt_choice(args, "anchor", ANCHORS, "center")
    rot_y = args.get("rotY")
    if rot_y is not None:
        if isinstance(rot_y, bool) or type(rot_y) not in (int, float) or not math.isfinite(rot_y):
            raise ToolError("INVALID_ARGUMENT", "rotY 必须是有限数字（度）", argument="rotY")
        rot_y = float(rot_y)
    y_arg = args.get("y")
    y_mode, y_value = "keep", None
    if y_arg is not None:
        if isinstance(y_arg, str):
            if y_arg not in ("keep", "ground"):
                raise ToolError("INVALID_ARGUMENT", "y 只能是 keep、ground 或一个有限数字", argument="y")
            y_mode = y_arg
        elif isinstance(y_arg, bool) or type(y_arg) not in (int, float) or not math.isfinite(y_arg):
            raise ToolError("INVALID_ARGUMENT", "y 只能是 keep、ground 或一个有限数字", argument="y")
        else:
            y_mode, y_value = "number", float(y_arg)
    if position is not None and len(position) == 3:
        if y_mode not in ("keep",):
            raise ToolError("INVALID_ARGUMENT", "position 已经给了 y，就不要再给 y 参数", argument="y")
        y_mode, y_value = "number", position[1]
    check = opt_bool(args, "check", False)
    scene, scope, leaves, ids = _target_objects(store, args)
    if len(leaves) > MAX_TRANSFORM:
        raise ToolError("INVALID_ARGUMENT", "一次最多摆放 %d 个物件（当前选中 %d）" % (MAX_TRANSFORM, len(leaves)),
                        count=len(leaves))
    cell = geometry.default_cell()
    warnings = []
    items = _object_items(store, scene, leaves, cell, rot_y=rot_y, warnings=warnings)
    if not items:
        raise ToolError("EMPTY_TARGET", "目标里没有普通物件")
    union = _union_aabb(items)
    if position is not None:
        ax, az = _anchor_point(union, anchor)
        dx = position[0] - ax
        dz = (position[2] if len(position) == 3 else position[1]) - az
    else:
        ref_leaves = _selector_leaves(store, scene, reference, "reference")
        ref_items = _object_items(store, scene, ref_leaves, cell, warnings=warnings)
        if not ref_items:
            raise ToolError("EMPTY_TARGET", "参考物里没有普通物件")
        ref = _union_aabb(ref_items)
        if direction == "+x":
            dx = ref[1][0] + gap - union[0][0]
            dz = _cross_align_delta(union, ref, 2, align_mode)
        elif direction == "-x":
            dx = ref[0][0] - gap - union[1][0]
            dz = _cross_align_delta(union, ref, 2, align_mode)
        elif direction == "+z":
            dz = ref[1][2] + gap - union[0][2]
            dx = _cross_align_delta(union, ref, 0, align_mode)
        else:
            dz = ref[0][2] - gap - union[1][2]
            dx = _cross_align_delta(union, ref, 0, align_mode)
    terrains = None
    updates = []
    for leaf, transform, geom in items:
        position_new = list(transform["position"])
        position_new[0] += dx
        position_new[2] += dz
        if y_mode == "number":
            position_new[1] = y_value
        elif y_mode == "ground":
            if terrains is None:
                terrains = checking.build_terrains(scene, warnings)
            ground_y = None
            if terrains:
                ground_y, _covering = checking.sample_ground(terrains, position_new[0], position_new[2])
            if ground_y is None:
                warnings.append({"code": "NO_TERRAIN", "message": "没有覆盖该点的地形，保留原 y", "target": leaf.get("id")})
            else:
                position_new[1] = ground_y
        patch = {"id": leaf.get("id"), "position": _round_vec(position_new)}
        if rot_y is not None:
            patch["rotation"] = [0.0, _round(rot_y), 0.0]
        updates.append(patch)
    updates.sort(key=lambda entry: entry["id"] or "")
    data = control(store, scene, "node.edit",
                   dict(action="preview", mode="transform", updates=updates), write=True)
    if check:
        data = _attach_check(store, scene, data, updates)
    return Result(data, scene, scope, warnings=checking._dedup_warnings(warnings))


def _cross_align_delta(target_aabb, ref_aabb, axis_index, mode):
    """垂直轴对齐：center/start(最小边)/end(最大边) 对到参考包围盒。"""
    if mode == "center":
        desired = (ref_aabb[0][axis_index] + ref_aabb[1][axis_index]) / 2.0
    elif mode == "start":
        desired = ref_aabb[0][axis_index]
    else:
        desired = ref_aabb[1][axis_index]
    current = _edge_value(target_aabb, axis_index, "min") if mode == "start" else \
        _edge_value(target_aabb, axis_index, "max") if mode == "end" else \
        (target_aabb[0][axis_index] + target_aabb[1][axis_index]) / 2.0
    return desired - current


def centers(store, args):
    """返回所选物件的位置（模型原点，base-center）和整组重心。"""
    args = check_args(args, CENTERS_ARGS)
    scene, scope, ids, _ = target(store, args)
    lookup = {}
    for leaf in scene.leaves + scene.substrate + scene.unassigned:
        if leaf.get("id"):
            lookup[leaf["id"]] = leaf
    rows, points = [], []
    for leaf_id in ids:
        leaf = lookup.get(leaf_id) or {}
        transform = leaf.get("transform") if isinstance(leaf.get("transform"), dict) else {}
        position = transform.get("position")
        if not isinstance(position, list) or len(position) != 3:
            continue
        try:
            point = [round(float(n), 3) for n in position]
        except (TypeError, ValueError):
            continue
        points.append(point)
        rows.append({"id": leaf_id, "name": leaf.get("name") or leaf_id, "ref": leaf.get("ref"),
                     "klass": leaf.get("klass"), "position": point,
                     "rotation": transform.get("rotation"), "scale": transform.get("scale")})
    centroid = None
    if points:
        centroid = [round(sum(point[axis] for point in points) / len(points), 3) for axis in range(3)]
    data = {"count": len(rows), "centroid": centroid,
            "note": "position 是模型原点（base-center，底面中心），不是几何包围盒中心", "items": rows}
    return Result(data, scene, scope)


def transaction(store, args):
    args = check_args(args, ("scene", "expectedRevision", "planId", "action"))
    scene = load_scene(store, args)
    action = opt_choice(args, "action", ("commit", "undo"), None)
    plan_id = opt_str(args, "planId")
    if action is None or not plan_id:
        raise ToolError("INVALID_ARGUMENT", "指定动作及预览 ID")
    data = control(store, scene, "node.edit", dict(action=action, planId=plan_id), write=True)
    return Result(data, scene)
