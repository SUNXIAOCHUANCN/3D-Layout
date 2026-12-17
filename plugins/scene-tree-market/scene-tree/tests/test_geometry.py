"""geometry.py 的单元测试：GLB 解析（含 byteStride 与节点变换）、凸包、OBB、栅格、世界变换、回退。"""

import json
import math
import os
import struct
import tempfile
import unittest

import geomfix
import geometry
from tree_model import ToolError


def strided_glb(w, d, h):
    """POSITION 放在 byteStride=16 的交错缓冲里（12 字节坐标 + 4 字节填充），验证 byteStride 读取。"""
    positions = geomfix._box_positions(w, d, h)
    pos_blob = b"".join(struct.pack("<ffff", p[0], p[1], p[2], 0.0) for p in positions)
    idx_blob = b"".join(struct.pack("<I", i) for i in geomfix.BOX_INDICES)
    blob = pos_blob + idx_blob
    gltf = {
        "asset": {"version": "2.0"},
        "buffers": [{"byteLength": len(blob)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(pos_blob), "byteStride": 16, "target": 34962},
            {"buffer": 0, "byteOffset": len(pos_blob), "byteLength": len(idx_blob), "target": 34963},
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(positions), "type": "VEC3"},
            {"bufferView": 1, "componentType": 5125, "count": len(idx_blob) // 4, "type": "SCALAR"},
        ],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1}]}],
        "nodes": [{"mesh": 0}],
        "scenes": [{"nodes": [0]}],
        "scene": 0,
    }
    json_blob = geomfix._pad4(json.dumps(gltf).encode("utf-8"), b" ")
    length = 12 + 8 + len(json_blob) + 8 + len(blob)
    return (struct.pack("<III", 0x46546C67, 2, length) +
            struct.pack("<II", len(json_blob), 0x4E4F534A) + json_blob +
            struct.pack("<II", len(blob), 0x004E4942) + blob)


class ModelRoot(unittest.TestCase):
    def setUp(self):
        self.library = geomfix.ModelLibrary()
        self.saved = {name: os.environ.get(name) for name in ("SCENE_TREE_MODEL_ROOT", "LAYOUT_ROOT")}
        os.environ["SCENE_TREE_MODEL_ROOT"] = self.library.root
        os.environ.pop("LAYOUT_ROOT", None)

    def tearDown(self):
        for name, value in self.saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        self.library.dispose()

    def test_model_root_prefers_env_then_store_attribute(self):
        class Store(object):
            root = os.path.join(self.library.root, "scenes")
            models_root = os.path.join(self.library.root, "other")
        self.assertEqual(geometry.model_root(Store()), self.library.root)
        os.environ.pop("SCENE_TREE_MODEL_ROOT")
        self.assertEqual(geometry.model_root(Store()), os.path.abspath(Store.models_root))
        store = type("S", (), {"root": os.path.join(tempfile.gettempdir(), "x", "scenes")})()
        self.assertEqual(geometry.model_root(store), os.path.join(tempfile.gettempdir(), "x", "assets", "models"))

    def test_glb_parse_and_local_geometry(self):
        self.library.add_model("road-1", 4, 2, 0.5, glb=geomfix.glb_box(4, 2, 0.5))
        local = geometry.load_local(None, "models/road-1")
        self.assertEqual((local.source, local.vertex_count, local.triangle_count), ("glb", 8, 12))
        self.assertAlmostEqual(local.aabb[0][0], -2.0)
        self.assertAlmostEqual(local.aabb[1][1], 0.5)
        self.assertEqual(len(local.hull), 4)
        # 矩形的最小面积 OBB
        self.assertAlmostEqual(local.obb["half"][0] * local.obb["half"][1] * 4, 8.0, places=3)
        # 栅格：4x2 的盒子在 cell=1 下是 8 格
        fp = local.footprint(1.0)
        self.assertEqual(fp.count, 8)
        self.assertEqual(fp.summary()["cell"], 1.0)
        rows = fp.rows_json()
        self.assertEqual(sorted(rows.keys()), ["-1", "0"])
        self.assertEqual(rows["0"], [[-2, 1]])

    def test_byte_stride_and_node_translation(self):
        self.library.add_model("stride", 2, 2, 1, glb=strided_glb(2, 2, 1))
        local = geometry.load_local(None, "stride")
        self.assertEqual(local.source, "glb")
        self.assertAlmostEqual(local.aabb[0][0], -1.0)
        self.assertAlmostEqual(local.aabb[1][1], 1.0)
        # 带 _normalized 节点 translation 的 GLB：y 整体抬高
        self.library.add_model("shifted", 2, 2, 1, glb=geomfix.glb_box(2, 2, 1, translation=(0.0, 2.5, 3.0)))
        shifted = geometry.load_local(None, "shifted")
        self.assertAlmostEqual(shifted.aabb[0][1], 2.5)
        self.assertAlmostEqual(shifted.aabb[1][1], 3.5)
        self.assertAlmostEqual(shifted.aabb[0][2], 2.0)
        self.assertAlmostEqual(shifted.aabb[1][2], 4.0)

    def test_missing_glb_falls_back_to_meta_with_warning(self):
        self.library.add_model("road-2", 6, 3, 1)
        local = geometry.load_local(None, "road-2")
        self.assertEqual(local.source, "meta")
        self.assertAlmostEqual(local.aabb[1][0], 3.0)
        self.assertEqual(local.warning["code"], "GEOMETRY_FALLBACK")
        self.assertIn("缺少 model.glb", local.warning["message"])

    def test_corrupt_glb_falls_back_to_meta(self):
        path = self.library.add_model("broken", 2, 2, 2)
        with open(path, "wb") as handle:
            handle.write(b"not a glb at all")
        local = geometry.load_local(None, "broken")
        self.assertEqual(local.source, "meta")
        self.assertEqual(local.warning["code"], "GEOMETRY_FALLBACK")

    def test_missing_model_and_bad_ref(self):
        with self.assertRaises(ToolError) as caught:
            geometry.load_local(None, "models/nope")
        self.assertEqual(caught.exception.code, "MODEL_NOT_FOUND")
        with self.assertRaises(ToolError) as caught:
            geometry.load_local(None, "../etc")
        self.assertEqual(caught.exception.code, "MODEL_NOT_FOUND")

    def test_unreadable_without_meta_or_glb(self):
        os.makedirs(os.path.join(self.library.root, "empty"))
        with self.assertRaises(ToolError) as caught:
            geometry.load_local(None, "models/empty")
        self.assertEqual(caught.exception.code, "MODEL_GEOMETRY_UNREADABLE")

    def test_cache_invalidates_when_file_changes(self):
        path = self.library.add_model("cached", 2, 2, 2, glb=geomfix.glb_box(2, 2, 2))
        first = geometry.load_local(None, "models/cached")
        self.assertEqual(first.source, "glb")
        with open(path, "wb") as handle:
            handle.write(b"bad")
        second = geometry.load_local(None, "models/cached")
        self.assertEqual(second.source, "meta")


class Shapes(unittest.TestCase):
    def test_convex_hull_removes_interior_points(self):
        points = [(0, 0), (4, 0), (4, 2), (0, 2), (2, 1), (1, 1.2)]
        hull = geometry.convex_hull(points)
        self.assertEqual(len(hull), 4)
        self.assertEqual(set(hull), {(0, 0), (4, 0), (4, 2), (0, 2)})

    def test_min_area_rect_for_rotated_square(self):
        # 边长为 2 的正方形绕原点转 45 度后，最小面积矩形仍是 2x2，只是方向转了 45 度
        angle = math.radians(45.0)
        c, s = math.cos(angle), math.sin(angle)
        corners = []
        for x, z in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
            corners.append((x * c - z * s, x * s + z * c))
        obb = geometry.min_area_rect(corners)
        self.assertAlmostEqual(obb["half"][0], 1.0, places=6)
        self.assertAlmostEqual(obb["half"][1], 1.0, places=6)
        self.assertAlmostEqual(abs(obb["yaw"]), 45.0, places=3)

    def test_obb_overlap_and_tol(self):
        a = geometry.obb_corners([0, 0], 0, [2, 1])
        b = geometry.obb_corners([4, 0], 0, [2, 1])  # 贴边：a 到 x=2，b 从 x=2 起
        self.assertIsNone(geometry.polygon_overlap_area(a, b, 0.05))
        overlap = geometry.polygon_overlap_area(a, geometry.obb_corners([3, 0], 0, [2, 1]), 0.05)
        self.assertAlmostEqual(overlap["area"], 2.0, places=6)
        self.assertAlmostEqual(overlap["dx"], 1.0, places=6)
        self.assertAlmostEqual(overlap["dz"], 2.0, places=6)

    def test_polygon_gap(self):
        a = geometry.obb_corners([0, 0], 0, [1, 1])
        b = geometry.obb_corners([4, 0], 0, [1, 1])
        self.assertAlmostEqual(geometry.polygon_gap(a, b), 2.0, places=6)
        self.assertEqual(geometry.polygon_gap(a, geometry.obb_corners([1, 0], 0, [1, 1])), 0.0)
        # 斜向分离：a 的右上角 (1,1) 到 c 的左下角 (3,2) 距离是 sqrt(1+4)
        c = geometry.obb_corners([4, 3], 0, [1, 1])
        self.assertAlmostEqual(geometry.polygon_gap(a, c), math.sqrt(5.0), places=6)


class Transforms(unittest.TestCase):
    def setUp(self):
        self.library = geomfix.ModelLibrary()
        self.saved = os.environ.get("SCENE_TREE_MODEL_ROOT")
        os.environ["SCENE_TREE_MODEL_ROOT"] = self.library.root
        self.library.add_model("road-1", 4, 2, 0.5, glb=geomfix.glb_box(4, 2, 0.5))

    def tearDown(self):
        if self.saved is None:
            os.environ.pop("SCENE_TREE_MODEL_ROOT", None)
        else:
            os.environ["SCENE_TREE_MODEL_ROOT"] = self.saved
        self.library.dispose()

    def leaf(self, position, rotation=(0, 0, 0), scale=(1, 1, 1)):
        return {"id": "x", "ref": "models/road-1",
                "transform": {"position": list(position), "rotation": list(rotation), "scale": list(scale)}}

    def test_world_aabb_applies_rotation_and_scale(self):
        geom = geometry.leaf_geometry(None, self.leaf((10, 0, 20), (0, 90, 0)))
        aabb = geom.world_aabb
        self.assertAlmostEqual(aabb[0][0], 9.0, places=4)
        self.assertAlmostEqual(aabb[1][0], 11.0, places=4)
        self.assertAlmostEqual(aabb[0][2], 18.0, places=4)
        self.assertAlmostEqual(aabb[1][2], 22.0, places=4)
        scaled = geometry.leaf_geometry(None, self.leaf((0, 1, 0), (0, 0, 0), (2, 3, 4)))
        box = scaled.world_aabb
        self.assertAlmostEqual(box[0][0], -4.0, places=4)
        self.assertAlmostEqual(box[1][0], 4.0, places=4)
        self.assertAlmostEqual(box[0][1], 1.0, places=4)
        self.assertAlmostEqual(box[1][1], 2.5, places=4)
        self.assertAlmostEqual(box[1][2], 4.0, places=4)

    def test_world_obb_after_yaw_rotation(self):
        geom = geometry.leaf_geometry(None, self.leaf((0, 0, 0), (0, 90, 0)))
        obb = geom.world_obb
        self.assertAlmostEqual(obb["center"][0], 0.0, places=4)
        self.assertAlmostEqual(obb["center"][1], 0.0, places=4)
        self.assertAlmostEqual(obb["half"][0] * obb["half"][1] * 4, 8.0, places=4)
        self.assertEqual(sorted(round(v, 3) for v in obb["half"]), [1.0, 2.0])

    def test_world_aabb_uses_full_euler_xyz(self):
        # 绕 X 轴 90 度：盒子的 z 方向长度转到 y 方向
        geom = geometry.leaf_geometry(None, self.leaf((0, 0, 0), (90, 0, 0)))
        box = geom.world_aabb
        self.assertAlmostEqual(box[0][1], -1.0, places=4)
        self.assertAlmostEqual(box[1][1], 1.0, places=4)
        self.assertAlmostEqual(box[0][2], 0.0, places=4)
        self.assertAlmostEqual(box[1][2], 0.5, places=4)

    def test_world_footprint_and_overlap(self):
        a = geometry.leaf_geometry(None, self.leaf((0, 0, 0)))
        b = geometry.leaf_geometry(None, self.leaf((1, 0, 0)))
        self.assertEqual(a.world_footprint().count, 8)
        overlap = geometry.footprint_overlap(a.world_footprint(), b.world_footprint(), 0.05)
        self.assertEqual(overlap["area"], 6.0)  # 重叠 3x2
        far = geometry.leaf_geometry(None, self.leaf((10, 0, 0)))
        self.assertIsNone(geometry.footprint_overlap(a.world_footprint(), far.world_footprint(), 0.05))


if __name__ == "__main__":
    unittest.main()
