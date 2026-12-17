"""模型几何：把模型库里的局部几何（GLB 顶点 / meta 尺寸）变换成场景里的世界几何。

只依赖标准库。能力：
  - 解析 GLB（header + JSON chunk + BIN chunk、accessor / bufferView / byteStride、节点层级 TRS / matrix）
  - 局部 AABB、XZ 凸包、最小面积 OBB、按 cell 栅格化的 XZ 占地 mask（行压缩 rows）
  - 把局部几何按叶子的 transform（position / 欧拉角 XYZ 度 / scale）完整变换成世界 AABB、世界 OBB、世界凸包
  - 相交与间隙计算：AABB、OBB（凸多边形裁剪）、footprint（公共栅格）、凸包最近距离

模型库根目录解析顺序（每次调用现读环境变量）：
  1. SCENE_TREE_MODEL_ROOT
  2. store.models_root（可选属性或参数）
  3. LAYOUT_ROOT + /assets/models
  4. store.root 的上一级 + /assets/models（默认仓库结构）
"""

import json
import math
import os
import struct
from collections import OrderedDict

from tree_model import ToolError

# 进程内缓存：模型目录（mtime + size 变了就重读）
_LOCAL_CACHE = OrderedDict()
_LOCAL_CACHE_LIMIT = 256
_LEAF_CACHE = OrderedDict()
_LEAF_CACHE_LIMIT = 4096

_EPS = 1e-9


def _check_model_id(model_id):
    if not isinstance(model_id, str) or not model_id or model_id in (".", ".."):
        return False
    if ".." in model_id:
        return False
    for char in model_id:
        if not (char.isalnum() or char in "_-."):
            return False
    return True


def model_root(store=None):
    """当前生效的模型库根目录；解析不到返回 None。"""
    env = os.environ.get("SCENE_TREE_MODEL_ROOT")
    if isinstance(env, str) and env.strip():
        return os.path.abspath(env.strip())
    attr = getattr(store, "models_root", None) if store is not None else None
    if isinstance(attr, str) and attr.strip():
        return os.path.abspath(attr.strip())
    layout = os.environ.get("LAYOUT_ROOT")
    if isinstance(layout, str) and layout.strip():
        candidate = os.path.abspath(os.path.join(layout.strip(), "assets", "models"))
        if os.path.isdir(candidate):
            return candidate
    root = getattr(store, "root", None) if store is not None else None
    if isinstance(root, str) and root.strip():
        parent = os.path.dirname(os.path.abspath(root.rstrip("/\\")))
        candidate = os.path.join(parent, "assets", "models")
        if os.path.isdir(candidate) or not (isinstance(layout, str) and layout.strip()):
            return candidate
    if isinstance(layout, str) and layout.strip():
        return os.path.abspath(os.path.join(layout.strip(), "assets", "models"))
    return None


def default_cell():
    """默认栅格边长（米）：环境变量 SCENE_TREE_GEOM_CELL 优先，否则 1。"""
    raw = os.environ.get("SCENE_TREE_GEOM_CELL")
    if isinstance(raw, str) and raw.strip():
        try:
            value = float(raw.strip())
        except ValueError:
            return 1.0
        if math.isfinite(value) and 0.05 <= value <= 100:
            return value
    return 1.0


def normalize_ref(ref):
    """'models/<id>' 或裸 <id> → (ref, model_id)；不合法返回 (ref, None)。"""
    text = ref.strip() if isinstance(ref, str) else ""
    if not text:
        return ref, None
    model_id = text[7:] if text.startswith("models/") else text
    if not _check_model_id(model_id):
        return text, None
    return ("models/" + model_id if text.startswith("models/") else text), model_id


def _model_dir(store, model_id):
    root = model_root(store)
    if not root:
        raise ToolError("MODEL_NOT_FOUND", "没有配置模型库根目录（SCENE_TREE_MODEL_ROOT 或仓库 assets/models）",
                        modelId=model_id)
    directory = os.path.join(root, model_id)
    if not os.path.isdir(directory):
        raise ToolError("MODEL_NOT_FOUND", "模型库里找不到模型：%s" % model_id,
                        modelId=model_id, modelRoot=root)
    return directory


def _read_json(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            value = json.load(handle)
        return value if isinstance(value, dict) else None
    except (OSError, ValueError):
        return None


def _meta_dimensions(meta):
    if not isinstance(meta, dict):
        return None
    dims = meta.get("dimensions")
    if not isinstance(dims, dict):
        return None
    try:
        w = float(dims.get("w"))
        d = float(dims.get("d"))
        h = float(dims.get("h"))
    except (TypeError, ValueError):
        return None
    if not all(math.isfinite(v) and v >= 0 for v in (w, d, h)):
        return None
    return {"w": w, "d": d, "h": h}


# ---- GLB 解析 ----

_COMPONENT = {
    5120: ("b", 1, 127.0),
    5121: ("B", 1, 255.0),
    5122: ("h", 2, 32767.0),
    5123: ("H", 2, 65535.0),
    5125: ("I", 4, 4294967295.0),
    5126: ("f", 4, None),
}
_TYPE_COUNT = {
    "SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4,
    "MAT2": 4, "MAT3": 9, "MAT4": 16,
}
_MAX_VERTICES = 2000000
_MAX_INDICES = 6000000


def _read_accessor(gltf, blob, index):
    """读出 accessor 的所有分量，返回 list of tuple。"""
    accessors = gltf.get("accessors")
    views = gltf.get("bufferViews")
    if not isinstance(accessors, list) or not isinstance(views, list):
        raise ValueError("缺少 accessors/bufferViews")
    if not isinstance(index, int) or index < 0 or index >= len(accessors):
        raise ValueError("accessor 索引越界")
    accessor = accessors[index]
    if not isinstance(accessor, dict):
        raise ValueError("accessor 不是对象")
    if accessor.get("sparse") is not None:
        raise ValueError("不支持 sparse accessor")
    view_index = accessor.get("bufferView")
    if not isinstance(view_index, int) or view_index < 0 or view_index >= len(views):
        raise ValueError("bufferView 索引越界")
    view = views[view_index]
    if not isinstance(view, dict):
        raise ValueError("bufferView 不是对象")
    if view.get("buffer") not in (None, 0):
        raise ValueError("只支持 GLB 内嵌 buffer")
    component = accessor.get("componentType")
    kind = accessor.get("type")
    if component not in _COMPONENT or kind not in _TYPE_COUNT:
        raise ValueError("不支持的 accessor 类型")
    fmt, size, norm_max = _COMPONENT[component]
    count = accessor.get("count")
    if not isinstance(count, int) or count < 0 or count > _MAX_VERTICES * 4:
        raise ValueError("accessor count 无效")
    width = _TYPE_COUNT[kind]
    elem = size * width
    stride = view.get("byteStride")
    if stride is None:
        stride = elem
    if not isinstance(stride, int) or stride < elem:
        raise ValueError("byteStride 无效")
    view_offset = view.get("byteOffset") or 0
    accessor_offset = accessor.get("byteOffset") or 0
    if not isinstance(view_offset, int) or not isinstance(accessor_offset, int):
        raise ValueError("byteOffset 无效")
    base = view_offset + accessor_offset
    length = view.get("byteLength")
    if isinstance(length, int) and length >= 0:
        end = view_offset + length
        if count and base + (count - 1) * stride + elem > end:
            raise ValueError("accessor 超出 bufferView 范围")
    if count and base + (count - 1) * stride + elem > len(blob):
        raise ValueError("accessor 超出 BIN 范围")
    normalized = bool(accessor.get("normalized")) and norm_max is not None
    unpack = struct.Struct("<" + fmt * width).unpack_from
    out = []
    if width == 1:
        for i in range(count):
            value = unpack(blob, base + i * stride)[0]
            out.append(float(value) / norm_max if normalized else value)
    else:
        if normalized:
            for i in range(count):
                values = unpack(blob, base + i * stride)
                out.append(tuple(float(v) / norm_max for v in values))
        else:
            for i in range(count):
                out.append(unpack(blob, base + i * stride))
    return out


def _mat_identity():
    return [1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0]  # row-major


def _mat_mul(a, b):
    out = [0.0] * 16
    for row in range(4):
        base = row * 4
        for col in range(4):
            out[base + col] = (a[base] * b[col] + a[base + 1] * b[4 + col] +
                               a[base + 2] * b[8 + col] + a[base + 3] * b[12 + col])
    return out


def _mat_from_node(node):
    """glTF 节点的局部变换：matrix（列主序）或 TRS（四元数 xyzw 顺序）。返回行主序 4x4。"""
    if isinstance(node.get("matrix"), list) and len(node["matrix"]) == 16:
        m = node["matrix"]
        # 列主序 m[col*4+row] → 行主序
        out = [0.0] * 16
        for col in range(4):
            for row in range(4):
                out[row * 4 + col] = float(m[col * 4 + row])
        return out
    t = node.get("translation") if isinstance(node.get("translation"), list) else [0.0, 0.0, 0.0]
    r = node.get("rotation") if isinstance(node.get("rotation"), list) else [0.0, 0.0, 0.0, 1.0]
    s = node.get("scale") if isinstance(node.get("scale"), list) else [1.0, 1.0, 1.0]
    if len(t) != 3 or len(r) != 4 or len(s) != 3:
        raise ValueError("节点变换长度无效")
    tx, ty, tz = float(t[0]), float(t[1]), float(t[2])
    qx, qy, qz, qw = float(r[0]), float(r[1]), float(r[2]), float(r[3])
    sx, sy, sz = float(s[0]), float(s[1]), float(s[2])
    xx, yy, zz = qx * qx, qy * qy, qz * qz
    xy, xz, yz = qx * qy, qx * qz, qy * qz
    wx, wy, wz = qw * qx, qw * qy, qw * qz
    return [
        (1 - 2 * (yy + zz)) * sx, 2 * (xy - wz) * sy, 2 * (xz + wy) * sz, tx,
        2 * (xy + wz) * sx, (1 - 2 * (xx + zz)) * sy, 2 * (yz - wx) * sz, ty,
        2 * (xz - wy) * sx, 2 * (yz + wx) * sy, (1 - 2 * (xx + yy)) * sz, tz,
        0.0, 0.0, 0.0, 1.0,
    ]


def _transform_point_mat(m, p):
    x, y, z = p
    return (
        m[0] * x + m[1] * y + m[2] * z + m[3],
        m[4] * x + m[5] * y + m[6] * z + m[7],
        m[8] * x + m[9] * y + m[10] * z + m[11],
    )


def _is_identity(m):
    ident = _mat_identity()
    return all(abs(m[i] - ident[i]) < 1e-12 for i in range(16))


def parse_glb(path):
    """解析 GLB，返回 {"vertices": [(x,y,z)...], "triangles": [(i,j,k)...]}。失败抛 ValueError。"""
    try:
        with open(path, "rb") as handle:
            data = handle.read()
    except OSError as error:
        raise ValueError("读不了 GLB：%s" % error)
    if len(data) < 20:
        raise ValueError("GLB 太短")
    magic, version, total = struct.unpack_from("<III", data, 0)
    if magic != 0x46546C67:
        raise ValueError("不是 GLB 文件")
    if version != 2:
        raise ValueError("只支持 glTF 2.0")
    length = min(total, len(data)) if total else len(data)
    offset = 12
    gltf = None
    blob = None
    while offset + 8 <= length:
        chunk_len, chunk_type = struct.unpack_from("<II", data, offset)
        start = offset + 8
        end = start + chunk_len
        if end > len(data):
            raise ValueError("GLB chunk 越界")
        chunk = data[start:end]
        if chunk_type == 0x4E4F534A and gltf is None:
            try:
                gltf = json.loads(chunk.decode("utf-8"))
            except (ValueError, UnicodeDecodeError) as error:
                raise ValueError("GLB JSON 无效：%s" % error)
        elif chunk_type == 0x004E4942 and blob is None:
            blob = chunk
        offset = end
    if not isinstance(gltf, dict):
        raise ValueError("缺少 JSON chunk")
    if blob is None:
        blob = b""
    nodes = gltf.get("nodes") if isinstance(gltf.get("nodes"), list) else []
    meshes = gltf.get("meshes") if isinstance(gltf.get("meshes"), list) else []
    scenes = gltf.get("scenes") if isinstance(gltf.get("scenes"), list) else []
    roots = None
    if scenes:
        scene_index = gltf.get("scene", 0)
        if isinstance(scene_index, int) and 0 <= scene_index < len(scenes):
            entry = scenes[scene_index]
            if isinstance(entry, dict) and isinstance(entry.get("nodes"), list):
                roots = [index for index in entry["nodes"] if isinstance(index, int)]
    if roots is None:
        children = set()
        for node in nodes:
            if isinstance(node, dict) and isinstance(node.get("children"), list):
                children.update(index for index in node["children"] if isinstance(index, int))
        roots = [index for index in range(len(nodes)) if index not in children]

    vertices = []
    triangles = []
    visited = set()

    def add_mesh(mesh_index, matrix):
        if not isinstance(mesh_index, int) or mesh_index < 0 or mesh_index >= len(meshes):
            return
        mesh = meshes[mesh_index]
        if not isinstance(mesh, dict):
            return
        primitives = mesh.get("primitives") if isinstance(mesh.get("primitives"), list) else []
        for primitive in primitives:
            if not isinstance(primitive, dict):
                continue
            attributes = primitive.get("attributes")
            if not isinstance(attributes, dict):
                continue
            position_index = attributes.get("POSITION")
            if not isinstance(position_index, int):
                continue
            raw = _read_accessor(gltf, blob, position_index)
            if len(raw) > _MAX_VERTICES or len(vertices) + len(raw) > _MAX_VERTICES:
                raise ValueError("顶点数超出上限")
            base = len(vertices)
            if _is_identity(matrix):
                for p in raw:
                    vertices.append((float(p[0]), float(p[1]), float(p[2])))
            else:
                for p in raw:
                    vertices.append(_transform_point_mat(matrix, (float(p[0]), float(p[1]), float(p[2]))))
            mode = primitive.get("mode", 4)
            indices_index = primitive.get("indices")
            if isinstance(indices_index, int):
                values = _read_accessor(gltf, blob, indices_index)
                if len(values) > _MAX_INDICES:
                    raise ValueError("索引数超出上限")
                indices = [int(v[0] if isinstance(v, (tuple, list)) else v) for v in values]
            else:
                indices = list(range(len(raw)))
            if mode == 4:  # TRIANGLES
                for i in range(0, len(indices) - 2, 3):
                    a, b, c = indices[i], indices[i + 1], indices[i + 2]
                    if 0 <= a < len(raw) and 0 <= b < len(raw) and 0 <= c < len(raw):
                        triangles.append((base + a, base + b, base + c))
            elif mode == 5:  # TRIANGLE_STRIP
                for i in range(len(indices) - 2):
                    a, b, c = indices[i], indices[i + 1], indices[i + 2]
                    if i % 2:
                        a, b = b, a
                    if 0 <= a < len(raw) and 0 <= b < len(raw) and 0 <= c < len(raw):
                        triangles.append((base + a, base + b, base + c))
            elif mode == 6:  # TRIANGLE_FAN
                for i in range(1, len(indices) - 1):
                    a, b, c = indices[0], indices[i], indices[i + 1]
                    if 0 <= a < len(raw) and 0 <= b < len(raw) and 0 <= c < len(raw):
                        triangles.append((base + a, base + b, base + c))

    def walk(index, parent_matrix):
        if not isinstance(index, int) or index < 0 or index >= len(nodes) or index in visited:
            return
        visited.add(index)
        node = nodes[index]
        if not isinstance(node, dict):
            return
        local = _mat_from_node(node)
        matrix = _mat_mul(parent_matrix, local)
        mesh_index = node.get("mesh")
        if isinstance(mesh_index, int):
            add_mesh(mesh_index, matrix)
        children = node.get("children") if isinstance(node.get("children"), list) else []
        for child in children:
            walk(child, matrix)

    for root in roots:
        walk(root, _mat_identity())
    if not vertices or not triangles:
        raise ValueError("GLB 里没有可用的三角面")
    for p in vertices:
        if not all(math.isfinite(v) for v in p):
            raise ValueError("顶点坐标不是有限数字")
    return {"vertices": vertices, "triangles": triangles}


# ---- 2D 几何 ----

def convex_hull(points):
    """monotonic chain；返回 CCW 顶点列表（无重复尾点）。少于 3 个点时退化为点/线段。"""
    unique = sorted(set((float(p[0]), float(p[1])) for p in points))
    if len(unique) <= 1:
        return unique
    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    lower = []
    for p in unique:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= _EPS:
            lower.pop()
        lower.append(p)
    upper = []
    for p in reversed(unique):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= _EPS:
            upper.pop()
        upper.append(p)
    return lower[:-1] + upper[:-1]


def _signed_area(poly):
    total = 0.0
    n = len(poly)
    for i in range(n):
        x1, z1 = poly[i]
        x2, z2 = poly[(i + 1) % n]
        total += x1 * z2 - x2 * z1
    return total / 2.0


def min_area_rect(points):
    """点集 XZ 的最小面积外包矩形，返回 {center:[x,z], yaw:度, half:[hx,hz]}。
    yaw 约定与 three.js 绕 Y 旋转一致：局部 x 轴 → (cos yaw, -sin yaw)，局部 z 轴 → (sin yaw, cos yaw)。"""
    hull = convex_hull(points)
    if not hull:
        return {"center": [0.0, 0.0], "yaw": 0.0, "half": [0.0, 0.0]}
    if len(hull) == 1:
        return {"center": [hull[0][0], hull[0][1]], "yaw": 0.0, "half": [0.0, 0.0]}
    best = None
    edges = range(len(hull)) if len(hull) > 2 else range(1)
    for i in edges:
        p0 = hull[i]
        p1 = hull[(i + 1) % len(hull)]
        dx, dz = p1[0] - p0[0], p1[1] - p0[1]
        length = math.hypot(dx, dz)
        if length < 1e-12:
            continue
        ux, uz = dx / length, dz / length
        vx, vz = -uz, ux
        us = [p[0] * ux + p[1] * uz for p in hull]
        vs = [p[0] * vx + p[1] * vz for p in hull]
        min_u, max_u = min(us), max(us)
        min_v, max_v = min(vs), max(vs)
        area = (max_u - min_u) * (max_v - min_v)
        if best is None or area < best[0] - 1e-12:
            cu = (min_u + max_u) / 2.0
            cv = (min_v + max_v) / 2.0
            center = [cu * ux + cv * vx, cu * uz + cv * vz]
            yaw = math.degrees(math.atan2(-uz, ux))
            if yaw <= -180.0:
                yaw += 360.0
            if yaw > 180.0:
                yaw -= 360.0
            best = (area, {"center": center, "yaw": yaw,
                           "half": [(max_u - min_u) / 2.0, (max_v - min_v) / 2.0]})
    if best is None:
        return {"center": [hull[0][0], hull[0][1]], "yaw": 0.0, "half": [0.0, 0.0]}
    return best[1]


def obb_corners(center, yaw_deg, half):
    """OBB 的四角（XZ，CCW）。"""
    angle = math.radians(yaw_deg)
    ux, uz = math.cos(angle), -math.sin(angle)
    vx, vz = -uz, ux
    cx, cz = center
    hx, hz = half
    return [
        (cx - ux * hx - vx * hz, cz - uz * hx - vz * hz),
        (cx + ux * hx - vx * hz, cz + uz * hx - vz * hz),
        (cx + ux * hx + vx * hz, cz + uz * hx + vz * hz),
        (cx - ux * hx + vx * hz, cz - uz * hx + vz * hz),
    ]


def _clip_polygon(subject, clip):
    """Sutherland-Hodgman：subject 被凸多边形 clip 裁剪；返回顶点列表。"""
    if len(clip) < 3:
        return []
    clip_poly = list(clip)
    if _signed_area(clip_poly) < 0:
        clip_poly.reverse()

    def inside(p, a, b):
        return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) >= -1e-12

    def intersect(p, q, a, b):
        # 线段 p-q 与直线 a-b 的交点
        x1, y1 = p
        x2, y2 = q
        x3, y3 = a
        x4, y4 = b
        denom = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4)
        if abs(denom) < 1e-15:
            return q
        t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / denom
        return (x1 + t * (x2 - x1), y1 + t * (y2 - y1))

    output = list(subject)
    for i in range(len(clip_poly)):
        a = clip_poly[i]
        b = clip_poly[(i + 1) % len(clip_poly)]
        if not output:
            return []
        current = output
        output = []
        prev = current[-1]
        prev_in = inside(prev, a, b)
        for point in current:
            cur_in = inside(point, a, b)
            if cur_in:
                if not prev_in:
                    output.append(intersect(prev, point, a, b))
                output.append(point)
            elif prev_in:
                output.append(intersect(prev, point, a, b))
            prev, prev_in = point, cur_in
    return output


def polygon_overlap_area(poly_a, poly_b, tol=0.0):
    """两个凸多边形在 XZ 上的相交：返回 {area, dx, dz} 或 None（相交范围不超过 tol 不算）。"""
    clipped = _clip_polygon(poly_a, poly_b)
    if len(clipped) < 3:
        return None
    area = abs(_signed_area(clipped))
    xs = [p[0] for p in clipped]
    zs = [p[1] for p in clipped]
    dx = max(xs) - min(xs)
    dz = max(zs) - min(zs)
    if area <= _EPS or dx <= tol or dz <= tol:
        return None
    return {"area": area, "dx": dx, "dz": dz}


def _segments_intersect(a, b, c, d):
    def cross(o, p, q):
        return (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0])
    d1 = cross(a, b, c)
    d2 = cross(a, b, d)
    d3 = cross(c, d, a)
    d4 = cross(c, d, b)
    if ((d1 > _EPS and d2 < -_EPS) or (d1 < -_EPS and d2 > _EPS)) and \
       ((d3 > _EPS and d4 < -_EPS) or (d3 < -_EPS and d4 > _EPS)):
        return True
    def on_segment(p, q, r):
        return (min(p[0], q[0]) - _EPS <= r[0] <= max(p[0], q[0]) + _EPS and
                min(p[1], q[1]) - _EPS <= r[1] <= max(p[1], q[1]) + _EPS)
    if abs(d1) <= _EPS and on_segment(a, b, c):
        return True
    if abs(d2) <= _EPS and on_segment(a, b, d):
        return True
    if abs(d3) <= _EPS and on_segment(c, d, a):
        return True
    if abs(d4) <= _EPS and on_segment(c, d, b):
        return True
    return False


def _point_segment_distance(p, a, b):
    px, pz = p
    ax, az = a
    bx, bz = b
    dx, dz = bx - ax, bz - az
    length2 = dx * dx + dz * dz
    if length2 < 1e-18:
        return math.hypot(px - ax, pz - az)
    t = ((px - ax) * dx + (pz - az) * dz) / length2
    t = max(0.0, min(1.0, t))
    return math.hypot(px - (ax + t * dx), pz - (az + t * dz))


def _edges(poly):
    n = len(poly)
    if n == 1:
        return [(poly[0], poly[0])]
    if n == 2:
        return [(poly[0], poly[1])]
    return [(poly[i], poly[(i + 1) % n]) for i in range(n)]


def polygons_intersect(poly_a, poly_b):
    """凸多边形（或退化成点/线段）是否相交/包含（接触算相交）。"""
    if not poly_a or not poly_b:
        return False
    for a, b in _edges(poly_a):
        for c, d in _edges(poly_b):
            if _segments_intersect(a, b, c, d):
                return True
    # 一个多边形完全在另一个内部
    if len(poly_a) >= 3 and _point_in_convex(poly_b[0], poly_a):
        return True
    if len(poly_b) >= 3 and _point_in_convex(poly_a[0], poly_b):
        return True
    return False


def _point_in_convex(p, poly):
    if len(poly) < 3:
        return False
    sign = 0
    n = len(poly)
    for i in range(n):
        a = poly[i]
        b = poly[(i + 1) % n]
        cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
        if abs(cross) <= 1e-12:
            continue
        current = 1 if cross > 0 else -1
        if sign == 0:
            sign = current
        elif current != sign:
            return False
    return True


def polygon_gap(poly_a, poly_b):
    """两个凸多边形 / 点 / 线段的 XZ 最近距离；相交或接触返回 0。"""
    if not poly_a or not poly_b:
        return None
    if polygons_intersect(poly_a, poly_b):
        return 0.0
    best = float("inf")
    for a, b in _edges(poly_a):
        for p in poly_b:
            distance = _point_segment_distance(p, a, b)
            if distance < best:
                best = distance
    for c, d in _edges(poly_b):
        for p in poly_a:
            distance = _point_segment_distance(p, c, d)
            if distance < best:
                best = distance
    return best if best != float("inf") else 0.0


def aabb_xz_overlap(a_min, a_max, b_min, b_max, tol=0.0):
    dx = min(a_max[0], b_max[0]) - max(a_min[0], b_min[0])
    dz = min(a_max[2], b_max[2]) - max(a_min[2], b_min[2])
    if dx <= tol or dz <= tol:
        return None
    return {"area": dx * dz, "dx": dx, "dz": dz}


def aabb_gap(a_min, a_max, b_min, b_max):
    dx = max(0.0, max(a_min[0], b_min[0]) - min(a_max[0], b_max[0]))
    dz = max(0.0, max(a_min[2], b_min[2]) - min(a_max[2], b_max[2]))
    return math.hypot(dx, dz)


# ---- 栅格化 ----

class Footprint(object):
    """XZ 占地栅格：rows 为 {iz: [[ix0, ix1], ...]}（闭区间、已合并），cell 为边长（米）。"""

    __slots__ = ("cell", "rows", "count", "bbox")

    def __init__(self, cell, rows):
        self.cell = float(cell)
        self.rows = rows
        count = 0
        min_ix = min_iz = None
        max_ix = max_iz = None
        for iz in sorted(rows):
            for ix0, ix1 in rows[iz]:
                count += ix1 - ix0 + 1
                min_ix = ix0 if min_ix is None else min(min_ix, ix0)
                max_ix = ix1 if max_ix is None else max(max_ix, ix1)
                min_iz = iz if min_iz is None else min(min_iz, iz)
                max_iz = iz if max_iz is None else max(max_iz, iz)
        self.count = count
        self.bbox = None if min_ix is None else [min_ix, min_iz, max_ix, max_iz]

    def summary(self):
        return {
            "cell": self.cell,
            "cells": self.count,
            "bbox": self.bbox,
            "sizeMeters": None if self.bbox is None else [(self.bbox[2] - self.bbox[0] + 1) * self.cell,
                                                           (self.bbox[3] - self.bbox[1] + 1) * self.cell],
        }

    def rows_json(self):
        return dict((str(iz), [[ix0, ix1] for ix0, ix1 in self.rows[iz]]) for iz in sorted(self.rows))


def _add_interval(rows, iz, ix0, ix1):
    if ix1 < ix0:
        ix0, ix1 = ix1, ix0
    rows.setdefault(iz, []).append((ix0, ix1))


def _merge_rows(rows):
    merged = {}
    for iz, intervals in rows.items():
        intervals.sort()
        out = []
        for start, end in intervals:
            if out and start <= out[-1][1] + 1:
                if end > out[-1][1]:
                    out[-1] = (out[-1][0], end)
            else:
                out.append((start, end))
        merged[iz] = [list(pair) for pair in out]
    return merged


def _clip_triangle_to_z(tri, z0, z1):
    """把三角形裁剪到 z0 <= z <= z1，返回多边形顶点（XZ）。"""
    def clip(points, keep_above, bound):
        if not points:
            return []
        out = []
        prev = points[-1]
        prev_ok = (prev[1] >= bound - _EPS) if keep_above else (prev[1] <= bound + _EPS)
        for point in points:
            cur_ok = (point[1] >= bound - _EPS) if keep_above else (point[1] <= bound + _EPS)
            if cur_ok != prev_ok:
                dz = point[1] - prev[1]
                if abs(dz) > 1e-15:
                    t = (bound - prev[1]) / dz
                    out.append((prev[0] + t * (point[0] - prev[0]), bound))
            if cur_ok:
                out.append(point)
            prev, prev_ok = point, cur_ok
        return out
    return clip(clip(list(tri), True, z0), False, z1)


def _cell_range(low, high, cell):
    """区间 [low, high] 覆盖的 cell 索引范围（闭区间）。格线上的端点归到右侧/上方格子，避免相邻盒子共享格子。"""
    lo = low / cell
    hi = high / cell
    if abs(lo - round(lo)) < 1e-9:
        lo = round(lo)
    if abs(hi - round(hi)) < 1e-9:
        hi = round(hi)
    ix0 = int(math.floor(lo))
    if hi - lo <= 1e-9:
        return ix0, ix0
    ix1 = int(math.ceil(hi)) - 1
    if ix1 < ix0:
        ix1 = ix0
    return ix0, ix1


def _polygon_area2(poly):
    total = 0.0
    n = len(poly)
    for i in range(n):
        x1, z1 = poly[i]
        x2, z2 = poly[(i + 1) % n]
        total += x1 * z2 - x2 * z1
    return abs(total)


def rasterize_xz_triangles(triangles, cell):
    """把一组 XZ 三角形（每项为 3 个 (x,z)）栅格化成 Footprint（保守：边碰到单元格即算）。
    cell 索引约定：单元格 ix 覆盖 [ix*cell, (ix+1)*cell)；恰好在格线上的点只归到右侧/上方那个格子，
    这样两个恰好贴边的轴对齐盒子不会共享格子。"""
    rows = {}
    cell = float(cell)
    for tri in triangles:
        if _polygon_area2(tri) <= 1e-12:
            continue  # 侧立面在 XZ 上投影退化成线段，不占格子
        zs = [p[1] for p in tri]
        zmin, zmax = min(zs), max(zs)
        if zmax - zmin <= 1e-9:
            iz = _cell_range(zmin, zmax, cell)[0]
            xs = [p[0] for p in tri]
            _add_interval(rows, iz, *_cell_range(min(xs), max(xs), cell))
            continue
        iz0, iz1 = _cell_range(zmin, zmax, cell)
        for iz in range(iz0, iz1 + 1):
            poly = _clip_triangle_to_z(tri, iz * cell, (iz + 1) * cell)
            if len(poly) < 2:
                continue
            if len(poly) >= 3 and _polygon_area2(poly) <= 1e-12:
                continue  # 只在格线上擦到的退化多边形不算
            xs = [p[0] for p in poly]
            _add_interval(rows, iz, *_cell_range(min(xs), max(xs), cell))
    return Footprint(cell, _merge_rows(rows))


def footprint_overlap(fa, fb, tol=0.0):
    """同一 cell 的两个 Footprint 的公共栅格：返回 {area, dx, dz, cells} 或 None。"""
    if fa is None or fb is None or fa.cell != fb.cell or not fa.rows or not fb.rows:
        return None
    if len(fa.rows) > len(fb.rows):
        fa, fb = fb, fa
    window = fa.bbox
    common = 0
    min_ix = min_iz = None
    max_ix = max_iz = None
    for iz, intervals in fa.rows.items():
        other = fb.rows.get(iz)
        if not other:
            continue
        i = j = 0
        while i < len(intervals) and j < len(other):
            a0, a1 = intervals[i]
            b0, b1 = other[j]
            lo = max(a0, b0)
            hi = min(a1, b1)
            if lo <= hi:
                common += hi - lo + 1
                min_ix = lo if min_ix is None else min(min_ix, lo)
                max_ix = hi if max_ix is None else max(max_ix, hi)
                min_iz = iz if min_iz is None else min(min_iz, iz)
                max_iz = iz if max_iz is None else max(max_iz, iz)
            if a1 < b1:
                i += 1
            else:
                j += 1
    if common <= 0:
        return None
    cell = fa.cell
    dx = (max_ix - min_ix + 1) * cell
    dz = (max_iz - min_iz + 1) * cell
    if dx <= tol or dz <= tol:
        return None
    return {"area": common * cell * cell, "dx": dx, "dz": dz, "cells": common}


# ---- 变换 ----

def transform_of(leaf):
    """取叶子的 TRS，统一成 dict：position/rotation 度（欧拉 XYZ，与 three.js 一致）/scale。"""
    raw = leaf.get("transform") if isinstance(leaf, dict) and isinstance(leaf.get("transform"), dict) else {}
    def vec(value, default):
        if isinstance(value, (list, tuple)) and len(value) == 3:
            try:
                nums = [float(v) for v in value]
            except (TypeError, ValueError):
                return list(default)
            if all(math.isfinite(v) for v in nums):
                return nums
        return list(default)
    return {
        "position": vec(raw.get("position"), (0.0, 0.0, 0.0)),
        "rotation": vec(raw.get("rotation"), (0.0, 0.0, 0.0)),
        "scale": vec(raw.get("scale"), (1.0, 1.0, 1.0)),
    }


def transform_key(transform):
    return tuple(round(v, 6) for key in ("position", "rotation", "scale") for v in transform[key])


def euler_matrix(rotation, scale):
    """three.js 欧拉 XYZ（度）：R = Rx * Ry * Rz，再右乘对角缩放。返回 3x3 行主序列表。"""
    rx, ry, rz = [math.radians(float(v)) for v in rotation]
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)
    r00 = cy * cz
    r01 = -cy * sz
    r02 = sy
    r10 = cx * sz + sx * sy * cz
    r11 = cx * cz - sx * sy * sz
    r12 = -sx * cy
    r20 = sx * sz - cx * sy * cz
    r21 = sx * cz + cx * sy * sz
    r22 = cx * cy
    sx_, sy_, sz_ = [float(v) for v in scale]
    return [r00 * sx_, r01 * sy_, r02 * sz_,
            r10 * sx_, r11 * sy_, r12 * sz_,
            r20 * sx_, r21 * sy_, r22 * sz_]


def apply_matrix(matrix, position, point):
    x, y, z = point
    return (matrix[0] * x + matrix[1] * y + matrix[2] * z + position[0],
            matrix[3] * x + matrix[4] * y + matrix[5] * z + position[1],
            matrix[6] * x + matrix[7] * y + matrix[8] * z + position[2])


def _is_pure_y_rotation(rotation):
    rx, ry, rz = rotation
    def mod180(value):
        return abs(((value + 180.0) % 360.0) - 180.0)
    return (mod180(rx) < 1e-6 or abs(mod180(rx) - 180.0) < 1e-6) and \
           (mod180(rz) < 1e-6 or abs(mod180(rz) - 180.0) < 1e-6)


# ---- 局部几何 ----

class LocalGeometry(object):
    """一个模型的局部几何。source 为 "glb" 或 "meta"。"""

    def __init__(self, model_id, ref, source, dimensions, aabb, hull, obb, vertices, triangles, warning=None):
        self.model_id = model_id
        self.ref = ref
        self.source = source
        self.dimensions = dimensions
        self.aabb = aabb  # ((minx,miny,minz), (maxx,maxy,maxz))
        self.hull = hull  # [(x,z)...]
        self.obb = obb
        self.vertices = vertices  # [(x,y,z)...]
        self.triangles = triangles  # [(i,j,k)...]
        self.warning = warning
        self._footprints = {}

    @property
    def vertex_count(self):
        return len(self.vertices)

    @property
    def triangle_count(self):
        return len(self.triangles)

    def footprint(self, cell):
        cell = float(cell)
        cached = self._footprints.get(cell)
        if cached is not None:
            return cached
        if self.source == "glb":
            verts = self.vertices
            tris = [((verts[a][0], verts[a][2]), (verts[b][0], verts[b][2]), (verts[c][0], verts[c][2]))
                    for a, b, c in self.triangles]
        else:
            # 回退盒子：直接用局部 AABB 的矩形
            (minx, _, minz), (maxx, _, maxz) = self.aabb
            tris = [((minx, minz), (maxx, minz), (maxx, maxz)),
                    ((minx, minz), (maxx, maxz), (minx, maxz))]
        fp = rasterize_xz_triangles(tris, cell)
        if len(self._footprints) > 8:
            self._footprints.pop(next(iter(self._footprints)))
        self._footprints[cell] = fp
        return fp


def _fallback_local(model_id, ref, dimensions, reason):
    w, d, h = dimensions["w"], dimensions["d"], dimensions["h"]
    minx, maxx = -w / 2.0, w / 2.0
    minz, maxz = -d / 2.0, d / 2.0
    miny, maxy = 0.0, h
    vertices = [(x, y, z) for y in (miny, maxy) for z in (minz, maxz) for x in (minx, maxx)]
    triangles = [
        (0, 1, 3), (0, 3, 2),  # bottom
        (4, 6, 7), (4, 7, 5),  # top
        (0, 4, 5), (0, 5, 1),  # -z
        (2, 3, 7), (2, 7, 6),  # +z
        (0, 2, 6), (0, 6, 4),  # -x
        (1, 5, 7), (1, 7, 3),  # +x
    ]
    hull = [(minx, minz), (maxx, minz), (maxx, maxz), (minx, maxz)]
    obb = {"center": [0.0, 0.0], "yaw": 0.0, "half": [w / 2.0, d / 2.0]}
    warning = {"code": "GEOMETRY_FALLBACK", "message": "模型几何不可用，回退到 meta 尺寸盒子：%s" % reason}
    return LocalGeometry(model_id, ref, "meta", dimensions, ((minx, miny, minz), (maxx, maxy, maxz)),
                         hull, obb, vertices, triangles, warning)


def _local_from_glb(model_id, ref, dimensions, parsed):
    vertices = parsed["vertices"]
    triangles = parsed["triangles"]
    xs = [p[0] for p in vertices]
    ys = [p[1] for p in vertices]
    zs = [p[2] for p in vertices]
    aabb = ((min(xs), min(ys), min(zs)), (max(xs), max(ys), max(zs)))
    hull = convex_hull((p[0], p[2]) for p in vertices)
    obb = min_area_rect(hull)
    return LocalGeometry(model_id, ref, "glb", dimensions, aabb, hull, obb, vertices, triangles)


def load_local(store, ref):
    """加载 ref 对应的模型局部几何。失败：MODEL_NOT_FOUND / MODEL_GEOMETRY_UNREADABLE。"""
    raw_ref, model_id = normalize_ref(ref)
    if model_id is None:
        raise ToolError("MODEL_NOT_FOUND", "不是模型库里的引用：%s" % ref, ref=ref)
    directory = _model_dir(store, model_id)
    meta_path = os.path.join(directory, "meta.json")
    glb_path = os.path.join(directory, "model.glb")
    stamps = []
    for path in (meta_path, glb_path):
        try:
            stat = os.stat(path)
            stamps.append((stat.st_mtime_ns, stat.st_size))
        except OSError:
            stamps.append(None)
    cache_key = (os.path.abspath(directory), tuple(stamps))
    cached = _LOCAL_CACHE.get(cache_key)
    if cached is not None:
        _LOCAL_CACHE.move_to_end(cache_key)
        return cached
    meta = _read_json(meta_path)
    dimensions = _meta_dimensions(meta)
    if dimensions is None and not os.path.isfile(glb_path):
        raise ToolError("MODEL_GEOMETRY_UNREADABLE", "模型没有 meta 尺寸也没有 GLB：%s" % model_id, modelId=model_id)
    geometry = None
    reason = None
    if os.path.isfile(glb_path):
        try:
            parsed = parse_glb(glb_path)
            geometry = _local_from_glb(model_id, raw_ref, dimensions, parsed)
        except ValueError as error:
            reason = str(error)
    else:
        reason = "缺少 model.glb"
    if geometry is None:
        if dimensions is None:
            raise ToolError("MODEL_GEOMETRY_UNREADABLE", "模型几何解析失败且没有 meta 尺寸：%s（%s）"
                            % (model_id, reason), modelId=model_id, reason=reason)
        geometry = _fallback_local(model_id, raw_ref, dimensions, reason or "未知原因")
    _LOCAL_CACHE[cache_key] = geometry
    while len(_LOCAL_CACHE) > _LOCAL_CACHE_LIMIT:
        _LOCAL_CACHE.popitem(last=False)
    return geometry


# ---- 世界几何 ----

class LeafGeometry(object):
    """一个场景叶子（给定 transform）的世界几何，惰性计算并缓存。"""

    __slots__ = ("local", "transform", "cell", "_aabb", "_obb", "_hull", "_footprint", "_matrix", "leaf_id")

    def __init__(self, local, transform, cell, leaf_id=None):
        self.local = local
        self.transform = transform
        self.cell = cell
        self.leaf_id = leaf_id
        self._aabb = None
        self._obb = None
        self._hull = None
        self._footprint = None
        self._matrix = None

    def _mat(self):
        if self._matrix is None:
            self._matrix = euler_matrix(self.transform["rotation"], self.transform["scale"])
        return self._matrix

    def _world_point(self, point):
        return apply_matrix(self._mat(), self.transform["position"], point)

    @property
    def world_aabb(self):
        if self._aabb is None:
            (minx, miny, minz), (maxx, maxy, maxz) = self.local.aabb
            xs, ys, zs = [], [], []
            for x in (minx, maxx):
                for y in (miny, maxy):
                    for z in (minz, maxz):
                        wx, wy, wz = self._world_point((x, y, z))
                        xs.append(wx); ys.append(wy); zs.append(wz)
            self._aabb = ((min(xs), min(ys), min(zs)), (max(xs), max(ys), max(zs)))
        return self._aabb

    @property
    def center_xz(self):
        low, high = self.world_aabb
        return [(low[0] + high[0]) / 2.0, (low[2] + high[2]) / 2.0]

    @property
    def world_obb(self):
        if self._obb is None:
            obb = self.local.obb
            (_, miny, _), (_, maxy, _) = self.local.aabb
            corners = []
            base = obb_corners(obb["center"], obb["yaw"], obb["half"])
            # 绕 Y 旋转时只投影一层；带 X/Z 旋转时取底面与顶面，覆盖高度方向的投影变化
            ys = (0.0,) if _is_pure_y_rotation(self.transform["rotation"]) else (miny, maxy)
            for y in ys:
                for cx, cz in base:
                    wx, _, wz = self._world_point((cx, y, cz))
                    corners.append((wx, wz))
            self._obb = min_area_rect(corners)
        return self._obb

    @property
    def world_hull(self):
        if self._hull is None:
            if _is_pure_y_rotation(self.transform["rotation"]):
                points = []
                for cx, cz in self.local.hull:
                    wx, _, wz = self._world_point((cx, 0.0, cz))
                    points.append((wx, wz))
                self._hull = convex_hull(points)
            else:
                points = []
                for vertex in self.local.vertices:
                    wx, _, wz = self._world_point(vertex)
                    points.append((wx, wz))
                self._hull = convex_hull(points)
        return self._hull

    def world_footprint(self):
        if self._footprint is None:
            verts = [self._world_point(v) for v in self.local.vertices]
            tris = [((verts[a][0], verts[a][2]), (verts[b][0], verts[b][2]), (verts[c][0], verts[c][2]))
                    for a, b, c in self.local.triangles]
            self._footprint = rasterize_xz_triangles(tris, self.cell)
        return self._footprint


def leaf_geometry(store, leaf, cell=None, transform=None, strict=True):
    """返回叶子的 LeafGeometry。strict=False 时模型不存在会抛 MODEL_NOT_FOUND 由调用方决定。"""
    cell = default_cell() if cell is None else float(cell)
    tr = transform if transform is not None else transform_of(leaf)
    ref = leaf.get("ref")
    local = load_local(store, ref)
    key = (os.path.abspath(model_root(store) or ""), local.model_id, local.source,
           tuple(round(v, 6) for v in tr["position"]), tuple(round(v, 6) for v in tr["rotation"]),
           tuple(round(v, 6) for v in tr["scale"]), round(cell, 6), leaf.get("id"))
    cached = _LEAF_CACHE.get(key)
    if cached is not None:
        _LEAF_CACHE.move_to_end(key)
        return cached
    geometry = LeafGeometry(local, tr, cell, leaf.get("id"))
    _LEAF_CACHE[key] = geometry
    while len(_LEAF_CACHE) > _LEAF_CACHE_LIMIT:
        _LEAF_CACHE.popitem(last=False)
    return geometry


def resolve_world_geometry(store, leaf, cell=None, transform=None, strict=True, warnings=None):
    """给工具用：返回 (LeafGeometry 或 None, warning 列表)。strict=False 时模型缺失返回 None 并记 warning。"""
    try:
        geometry = leaf_geometry(store, leaf, cell=cell, transform=transform, strict=strict)
    except ToolError as error:
        if strict:
            raise ToolError(error.code, error.message, **dict(error.details, id=leaf.get("id"), ref=leaf.get("ref")))
        if warnings is not None:
            warnings.append({"code": error.code, "message": error.message, "target": leaf.get("id")})
        return None, warnings
    if geometry.local.warning and warnings is not None:
        tag = geometry.local.ref or geometry.local.model_id
        if not any(entry.get("target") == tag and entry.get("code") == "GEOMETRY_FALLBACK" for entry in warnings):
            warnings.append(dict(geometry.local.warning, target=tag))
    return geometry, warnings


# —— 供上方工具复用的小包装 ——

def round_vector(values, digits=3):
    return [round(float(v), digits) for v in values]


def aabb_json(aabb, digits=3):
    return {"min": round_vector(aabb[0], digits), "max": round_vector(aabb[1], digits)}


def obb_json(obb, digits=3):
    return {"center": round_vector(obb["center"], digits), "yaw": round(obb["yaw"], digits),
            "half": round_vector(obb["half"], digits)}


def hull_json(hull, digits=3, limit=None):
    points = hull if limit is None or len(hull) <= limit else hull[:limit]
    return [round_vector(point, digits) for point in points]


def shape_overlap(geom_a, geom_b, shape, tol):
    """按 shape 计算两个 LeafGeometry 的相交；返回 {area, dx, dz, cells?} 或 None。"""
    if shape == "aabb":
        return aabb_xz_overlap(geom_a.world_aabb[0], geom_a.world_aabb[1],
                               geom_b.world_aabb[0], geom_b.world_aabb[1], tol)
    if shape == "obb":
        pa = obb_corners(geom_a.world_obb["center"], geom_a.world_obb["yaw"], geom_a.world_obb["half"])
        pb = obb_corners(geom_b.world_obb["center"], geom_b.world_obb["yaw"], geom_b.world_obb["half"])
        return polygon_overlap_area(pa, pb, tol)
    return footprint_overlap(geom_a.world_footprint(), geom_b.world_footprint(), tol)


def shape_gap(geom_a, geom_b, shape):
    """按 shape 计算两个 LeafGeometry 的 XZ 间隙（相交=0）。"""
    if shape == "aabb":
        return aabb_gap(geom_a.world_aabb[0], geom_a.world_aabb[1], geom_b.world_aabb[0], geom_b.world_aabb[1])
    if shape == "obb":
        pa = obb_corners(geom_a.world_obb["center"], geom_a.world_obb["yaw"], geom_a.world_obb["half"])
        pb = obb_corners(geom_b.world_obb["center"], geom_b.world_obb["yaw"], geom_b.world_obb["half"])
        return polygon_gap(pa, pb)
    if footprint_overlap(geom_a.world_footprint(), geom_b.world_footprint(), 0.0) is not None:
        return 0.0
    return polygon_gap(geom_a.world_hull, geom_b.world_hull)


def aabb_lower_gap(a, b):
    """两个世界 AABB 的 XZ 边距下界（用于 gap 最近邻的剪枝）。"""
    return aabb_gap(a[0], a[1], b[0], b[1])
