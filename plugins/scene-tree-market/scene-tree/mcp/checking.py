"""布局检查核心：在内存里应用变换补丁，检查重叠、越界、接地；不写盘、不需要渲染器在线。

layout_check 工具和 place / align / arrange 的 check 选项共用这里的实现。
地形高度采样与 3D-Layout 的 terrain.sample 公式一致（heights 按 z 行 x 列，三角剖分插值，
支持绕 Y 轴旋转和正缩放；遇到非零 X/Z 旋转或非正缩放会给出 warning 并跳过该地形）。
"""

import math

import geometry
from camera import target as camera_target
from protocol import check_args, load_scene, opt_choice, opt_int, opt_list, opt_str
from tree_model import ToolError

CHECKS = ("overlap", "bounds", "ground")
SHAPES = ("footprint", "obb", "aabb")
MAX_UPDATES = 256


def is_number(value):
    return type(value) in (int, float) and math.isfinite(value)


def vector(value, label, positive=False):
    if not isinstance(value, list) or len(value) != 3:
        raise ToolError("INVALID_ARGUMENT", "%s 必须是三个数字 [x, y, z]" % label, argument=label)
    if not all(is_number(n) for n in value):
        raise ToolError("INVALID_ARGUMENT", "%s 必须是三个有限数字" % label, argument=label)
    if positive and any(n <= 0 for n in value):
        raise ToolError("INVALID_ARGUMENT", "%s 的三个分量必须大于 0" % label, argument=label)
    return [float(n) for n in value]


def clean_updates(value):
    """校验 updates 数组，返回 [{id, position?, rotation?, scale?}]（浮点化）。"""
    if not isinstance(value, list) or not value:
        raise ToolError("INVALID_ARGUMENT", "updates 必须是至少一项的数组", argument="updates")
    if len(value) > MAX_UPDATES:
        raise ToolError("INVALID_ARGUMENT", "一次最多变换 %d 个物件" % MAX_UPDATES, argument="updates")
    cleaned, seen = [], set()
    for entry in value:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str) or not entry["id"].strip():
            raise ToolError("INVALID_ARGUMENT", "updates 每项都需要非空的 id", argument="updates")
        unknown = sorted(set(entry) - {"id", "position", "rotation", "scale"})
        if unknown:
            raise ToolError("INVALID_ARGUMENT", "updates 里有未知字段：%s" % ", ".join(unknown), argument="updates")
        if entry["id"] in seen:
            raise ToolError("INVALID_ARGUMENT", "updates 里物件 ID 重复：%s" % entry["id"], argument="updates")
        seen.add(entry["id"])
        patch = {"id": entry["id"]}
        if entry.get("position") is not None:
            patch["position"] = vector(entry["position"], "position")
        if entry.get("rotation") is not None:
            patch["rotation"] = vector(entry["rotation"], "rotation")
        if entry.get("scale") is not None:
            patch["scale"] = vector(entry["scale"], "scale", positive=True)
        if len(patch) == 1:
            raise ToolError("INVALID_ARGUMENT", "物件 %s 至少要给出 position、rotation、scale 中的一项" % entry["id"],
                            argument="updates")
        cleaned.append(patch)
    return cleaned


def opt_number(args, name, default, low=None, high=None):
    value = args.get(name)
    if value is None:
        return default
    if isinstance(value, bool) or not is_number(value):
        raise ToolError("INVALID_ARGUMENT", "%s 必须是有限数字" % name, argument=name)
    if (low is not None and value < low) or (high is not None and value > high):
        if low is None:
            message = "%s 必须不大于 %s" % (name, high)
        elif high is None:
            message = "%s 必须不小于 %s" % (name, low)
        else:
            message = "%s 必须在 %s 到 %s 之间" % (name, low, high)
        raise ToolError("INVALID_ARGUMENT", message, argument=name)
    return float(value)


def opt_cell(args, name="cell"):
    value = args.get(name)
    if value is None:
        return geometry.default_cell()
    if isinstance(value, bool) or not is_number(value):
        raise ToolError("INVALID_ARGUMENT", "%s 必须是有限数字（米）" % name, argument=name)
    if value < 0.05 or value > 100:
        raise ToolError("INVALID_ARGUMENT", "%s 必须在 0.05 到 100 之间（米）" % name, argument=name)
    return float(value)


def leaf_lookup(scene):
    out = {}
    for leaf in scene.leaves + scene.substrate + scene.unassigned:
        if isinstance(leaf, dict) and isinstance(leaf.get("id"), str) and leaf["id"] not in out:
            out[leaf["id"]] = leaf
    return out


def _wrapped(value):
    return ((float(value) + 180.0) % 360.0) - 180.0


class TerrainField(object):
    """一个地形物件的高度采样器。"""

    __slots__ = ("id", "width", "depth", "samples_x", "samples_z", "heights", "position", "rotation", "scale")

    def __init__(self, obj):
        terrain = obj["terrain"]
        self.id = obj.get("id") or obj.get("name")
        self.width = float(terrain["width"])
        self.depth = float(terrain["depth"])
        self.samples_x = int(terrain["samplesX"])
        self.samples_z = int(terrain["samplesZ"])
        self.heights = [float(v) for v in terrain["heights"]]
        transform = geometry.transform_of(obj)
        self.position = transform["position"]
        self.rotation = transform["rotation"]
        self.scale = transform["scale"]

    def sample(self, x, z):
        """世界点 (x, z) 的地表高度；不在地形覆盖范围内返回 None。"""
        rx, ry, rz = self.rotation
        sx, sy, sz = self.scale
        px, py, pz = self.position
        dx, dz = x - px, z - pz
        angle = math.radians(ry)
        c, s = math.cos(angle), math.sin(angle)
        u = ((c * dx - s * dz) / sx / self.width + 0.5) * (self.samples_x - 1)
        v = ((s * dx + c * dz) / sz / self.depth + 0.5) * (self.samples_z - 1)
        if u < -1e-9 or v < -1e-9 or u > self.samples_x - 1 + 1e-9 or v > self.samples_z - 1 + 1e-9:
            return None
        u = max(0.0, min(self.samples_x - 1.0, u))
        v = max(0.0, min(self.samples_z - 1.0, v))
        ix = min(int(math.floor(u)), self.samples_x - 2)
        iz = min(int(math.floor(v)), self.samples_z - 2)
        fx, fz = u - ix, v - iz
        def h(i, j):
            return self.heights[j * self.samples_x + i]
        a = h(ix, iz)
        b = h(ix + 1, iz)
        c2 = h(ix, iz + 1)
        d = h(ix + 1, iz + 1)
        if fx + fz <= 1.0:
            local = a + fx * (b - a) + fz * (c2 - a)
        else:
            local = d + (1.0 - fz) * (b - d) + (1.0 - fx) * (c2 - d)
        return py + local * sy


def build_terrains(scene, warnings, target=None):
    """从场景里找所有带 terrain 的物件，返回可用的 TerrainField 列表。
    不支持的变换（非零 X/Z 旋转、非正缩放）或字段不完整的跳过并记 warning。"""
    sources = []
    for leaf in scene.substrate + scene.leaves + scene.unassigned:
        if isinstance(leaf, dict) and isinstance(leaf.get("terrain"), dict):
            if leaf not in sources:
                sources.append(leaf)
    fields = []
    for obj in sources:
        terrain = obj["terrain"]
        label = obj.get("id") or obj.get("name") or "terrain"
        try:
            width = float(terrain.get("width"))
            depth = float(terrain.get("depth"))
            samples_x = int(terrain.get("samplesX"))
            samples_z = int(terrain.get("samplesZ"))
            heights = terrain.get("heights")
            valid = (math.isfinite(width) and width > 0 and math.isfinite(depth) and depth > 0 and
                     samples_x >= 2 and samples_z >= 2 and isinstance(heights, list) and
                     len(heights) == samples_x * samples_z and
                     all(is_number(v) for v in heights))
        except (TypeError, ValueError):
            valid = False
        if not valid:
            warnings.append({"code": "TERRAIN_UNSUPPORTED", "message": "地形数据不完整，跳过采样", "target": label})
            continue
        transform = geometry.transform_of(obj)
        rx, ry, rz = transform["rotation"]
        sx, sy, sz = transform["scale"]
        if abs(_wrapped(rx)) > 1e-6 or abs(_wrapped(rz)) > 1e-6 or sx <= 0 or sy <= 0 or sz <= 0:
            warnings.append({"code": "TERRAIN_UNSUPPORTED",
                             "message": "地形带非零 X/Z 旋转或非正缩放，暂不支持高度采样，已跳过",
                             "target": label})
            continue
        fields.append(TerrainField(obj))
    return fields


def sample_ground(fields, x, z):
    """返回 (最高地表高度或 None, 覆盖该点的地形 id 列表)。"""
    heights = []
    for field in fields:
        value = field.sample(x, z)
        if value is not None and math.isfinite(value):
            heights.append((value, field.id))
    if not heights:
        return None, []
    highest = max(value for value, _ in heights)
    return highest, [field_id for _, field_id in heights]


def _effective_leaf(leaf, transform):
    copy = dict(leaf)
    copy["transform"] = {
        "position": [float(v) for v in transform["position"]],
        "rotation": [float(v) for v in transform["rotation"]],
        "scale": [float(v) for v in transform["scale"]],
    }
    return copy


def _resolve_within(store, scene, within, unchanged, warnings):
    """解析 within，返回 (minx, minz, maxx, maxz) 或 None（没有可用界线）。"""
    if within is None:
        if not unchanged:
            return None
        low = [float("inf")] * 3
        high = [float("-inf")] * 3
        for geometry_item in unchanged:
            aabb = geometry_item.world_aabb
            for axis in range(3):
                low[axis] = min(low[axis], aabb[0][axis])
                high[axis] = max(high[axis], aabb[1][axis])
        if not all(math.isfinite(v) for v in low + high):
            return None
        return (low[0], low[2], high[0], high[2])
    if isinstance(within, list):
        if len(within) != 4 or not all(is_number(v) for v in within) or within[0] >= within[2] or within[1] >= within[3]:
            raise ToolError("INVALID_ARGUMENT", "within 必须是 [minX, minZ, maxX, maxZ] 且 min 小于 max",
                            argument="within")
        return (float(within[0]), float(within[1]), float(within[2]), float(within[3]))
    if not isinstance(within, str) or not within.strip():
        raise ToolError("INVALID_ARGUMENT", "within 必须是 [minX, minZ, maxX, maxZ] 或节点/选择集 id",
                        argument="within")
    key = within.strip()
    leaves = None
    try:
        from tree_model import resolve
        node = resolve(scene, key)
        leaves = node.all_leaves()
    except ToolError as error:
        if error.code not in ("NODE_NOT_FOUND", "NODE_AMBIGUOUS"):
            raise
        try:
            selection = store.selections.get(store, key)
        except ToolError:
            raise ToolError("NODE_NOT_FOUND", "within 找不到节点或选择集：%s" % key, argument="within")
        if selection.scene.id != scene.id:
            raise ToolError("INVALID_ARGUMENT", "选择集属于另一个场景", argument="within")
        leaves = [leaf for record in selection.records for leaf in
                  ([record.leaf] if record.leaf is not None else record.node.all_leaves())]
    low = [float("inf")] * 3
    high = [float("-inf")] * 3
    count = 0
    for leaf in leaves:
        if not isinstance(leaf, dict):
            continue
        geom = _safe_geometry(store, leaf, warnings)
        if geom is None:
            continue
        aabb = geom.world_aabb
        for axis in range(3):
            low[axis] = min(low[axis], aabb[0][axis])
            high[axis] = max(high[axis], aabb[1][axis])
        count += 1
    if count == 0:
        return None
    return (low[0], low[2], high[0], high[2])


def _safe_geometry(store, leaf, warnings, cell=None):
    cell = geometry.default_cell() if cell is None else cell
    return geometry.resolve_world_geometry(store, leaf, cell=cell, strict=False, warnings=warnings)[0]


def run_checks(store, scene, updates, checks=CHECKS, shape="footprint", cell=None, tol=0.05,
               ground_tol=0.5, within=None):
    """在内存副本上应用 updates 并执行 checks。返回 dict：
    {issues, summary, checked, mode, warnings, reasons}。不修改场景文档。"""
    checks = [check for check in CHECKS if check in set(checks)]
    cell = geometry.default_cell() if cell is None else float(cell)
    warnings = []
    lookup = leaf_lookup(scene)
    changed = {}
    changed_order = []
    for patch in updates:
        leaf = lookup.get(patch["id"])
        if leaf is None:
            raise ToolError("INVALID_ARGUMENT", "物件不存在：%s" % patch["id"], argument="updates", id=patch["id"])
        transform = geometry.transform_of(leaf)
        for key in ("position", "rotation", "scale"):
            if patch.get(key) is not None:
                transform[key] = [float(v) for v in patch[key]]
        changed[leaf["id"]] = (leaf, transform, _effective_leaf(leaf, transform))
        changed_order.append(leaf["id"])
    changed_issues = []
    all_issues = []

    updated_geoms = {}
    for leaf_id in changed_order:
        leaf, transform, effective = changed[leaf_id]
        geom = geometry.resolve_world_geometry(store, effective, cell=cell, strict=False, warnings=warnings)[0]
        if geom is not None:
            updated_geoms[leaf_id] = (leaf, geom)

    against = []
    if "overlap" in checks or "bounds" in checks:
        for leaf in scene.leaves:
            if not isinstance(leaf, dict):
                continue
            leaf_id = leaf.get("id")
            if not isinstance(leaf_id, str) or leaf_id in changed:
                continue
            if isinstance(leaf.get("terrain"), dict):
                continue
            geom = geometry.resolve_world_geometry(store, leaf, cell=cell, strict=False, warnings=warnings)[0]
            if geom is not None:
                against.append((leaf, geom))

    if "overlap" in checks:
        pairs = []
        updated_items = [(changed[leaf_id][0], updated_geoms[leaf_id][1]) for leaf_id in changed_order
                         if leaf_id in updated_geoms and not isinstance(changed[leaf_id][0].get("terrain"), dict)]
        # 被改物件 vs 未改物件
        for index, (leaf_a, geom_a) in enumerate(updated_items):
            aabb_a = geom_a.world_aabb
            for leaf_b, geom_b in against:
                if geometry.aabb_xz_overlap(aabb_a[0], aabb_a[1], geom_b.world_aabb[0],
                                            geom_b.world_aabb[1], tol) is None:
                    continue
                overlap = geometry.shape_overlap(geom_a, geom_b, shape, tol)
                if overlap is not None:
                    pairs.append(_overlap_issue(leaf_a, leaf_b, overlap))
            # 被改两两
            for other_index in range(index + 1, len(updated_items)):
                leaf_b, geom_b = updated_items[other_index]
                if geometry.aabb_xz_overlap(aabb_a[0], aabb_a[1], geom_b.world_aabb[0],
                                            geom_b.world_aabb[1], tol) is None:
                    continue
                overlap = geometry.shape_overlap(geom_a, geom_b, shape, tol)
                if overlap is not None:
                    pairs.append(_overlap_issue(leaf_a, leaf_b, overlap))
        pairs.sort(key=lambda issue: (issue["a"]["id"], issue["b"]["id"]))
        all_issues.extend(pairs)

    if "bounds" in checks and updated_geoms:
        bounds = _resolve_within(store, scene, within, [geom for _, geom in against], warnings)
        if bounds is None:
            warnings.append({"code": "NO_BOUNDS", "message": "没有可用的界线（没有其他物件，也没有给 within），跳过越界检查"})
        else:
            min_x, min_z, max_x, max_z = bounds
            issues = []
            for leaf_id in changed_order:
                if leaf_id not in updated_geoms:
                    continue
                leaf, geom = updated_geoms[leaf_id]
                aabb = geom.world_aabb
                sides = []
                overflow = 0.0
                for label, amount in (
                    ("-x", min_x - aabb[0][0]),
                    ("+x", aabb[1][0] - max_x),
                    ("-z", min_z - aabb[0][2]),
                    ("+z", aabb[1][2] - max_z),
                ):
                    if amount > 1e-6:
                        sides.append(label)
                        overflow = max(overflow, amount)
                if sides:
                    issues.append({"kind": "bounds", "id": leaf_id, "sides": sides, "overflow": round(overflow, 3)})
            issues.sort(key=lambda issue: issue["id"])
            all_issues.extend(issues)

    if "ground" in checks and updated_geoms:
        fields = build_terrains(scene, warnings)
        issues = []
        for leaf_id in changed_order:
            if leaf_id not in updated_geoms:
                continue
            leaf, transform, _effective = changed[leaf_id]
            if isinstance(leaf.get("terrain"), dict):
                continue
            x, y, z = transform["position"]
            if not fields:
                break
            ground_y, _covering = sample_ground(fields, x, z)
            if ground_y is None:
                warnings.append({"code": "NO_TERRAIN", "message": "物件位置不在地形覆盖范围内，跳过接地检查",
                                 "target": leaf_id})
                continue
            delta = y - ground_y
            if abs(delta) > ground_tol:
                issues.append({"kind": "ground", "id": leaf_id, "y": round(y, 3),
                               "groundY": round(ground_y, 3), "delta": round(delta, 3),
                               "state": "floating" if delta > 0 else "buried"})
        if not fields:
            warnings.append({"code": "NO_TERRAIN", "message": "场景里没有可采样的地形基底，跳过接地检查"})
        issues.sort(key=lambda issue: issue["id"])
        all_issues.extend(issues)

    # 稳定排序：先按 kind 固定顺序，再按各自字段
    order = {"overlap": 0, "bounds": 1, "ground": 2}
    all_issues.sort(key=lambda issue: (order.get(issue["kind"], 9),
                                       issue.get("a", {}).get("id", ""), issue.get("b", {}).get("id", ""),
                                       issue.get("id", "")))
    summary = dict((kind, 0) for kind in checks)
    for issue in all_issues:
        if issue["kind"] in summary:
            summary[issue["kind"]] += 1
    reasons = []
    if any(entry.get("code") in ("MODEL_NOT_FOUND", "MODEL_GEOMETRY_UNREADABLE") for entry in warnings):
        reasons.append("partial_failure")
    return {
        "issues": all_issues,
        "summary": {"overlap": summary.get("overlap", 0), "bounds": summary.get("bounds", 0),
                    "ground": summary.get("ground", 0)},
        "checked": {"updates": len(changed_order), "against": len(against)},
        "mode": {"checks": checks, "shape": shape, "cell": cell, "tol": tol, "groundTol": ground_tol},
        "warnings": _dedup_warnings(warnings),
        "reasons": reasons,
    }


def _dedup_warnings(warnings, limit=20):
    """去重并限制条数：warning 也占输出字节，超过 limit 时追加一条汇总。"""
    seen = set()
    out = []
    for entry in warnings:
        key = (entry.get("code"), entry.get("target"), entry.get("message"))
        if key in seen:
            continue
        seen.add(key)
        out.append(entry)
    if len(out) > limit:
        hidden = len(out) - limit
        out = out[:limit]
        out.append({"code": "WARNINGS_TRUNCATED", "message": "还有 %d 条同类提醒未列出" % hidden})
    return out


def _overlap_issue(leaf_a, leaf_b, overlap):
    first, second = sorted([leaf_a, leaf_b], key=lambda leaf: leaf.get("id") or "")
    payload = {"kind": "overlap",
               "a": {"id": first.get("id"), "name": first.get("name") or first.get("id"), "ref": first.get("ref")},
               "b": {"id": second.get("id"), "name": second.get("name") or second.get("id"), "ref": second.get("ref")},
               "area": round(overlap["area"], 3), "dx": round(overlap["dx"], 3), "dz": round(overlap["dz"], 3)}
    return payload


def preview_check(store, scene, updates, checks=CHECKS, limit=5, shape="footprint", cell=None, tol=0.05,
                  ground_tol=0.5):
    """给 place / align / arrange 的 preview 用：返回 {passed, summary, issues(前几条), issuesShown, issuesTotal}。"""
    if not updates:
        return {"passed": True, "summary": {"overlap": 0, "bounds": 0, "ground": 0}, "issues": [],
                "issuesShown": 0, "issuesTotal": 0}
    result = run_checks(store, scene, updates, checks=checks, shape=shape, cell=cell, tol=tol, ground_tol=ground_tol)
    issues = result["issues"]
    shown = issues[:limit]
    return {"passed": not issues, "summary": result["summary"], "issues": shown,
            "issuesShown": len(shown), "issuesTotal": len(issues)}
