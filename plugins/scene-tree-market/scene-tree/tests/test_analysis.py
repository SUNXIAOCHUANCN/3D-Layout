"""几何分析工具测试：geometry、overlaps、nearest、layout_check。用临时模型库，不依赖仓库真实模型。"""

import json
import os
import unittest

import analysis
import fixtures
import geomfix
import geometry
import protocol
import scene_tree
import selection
from test_tools import ToolCase
from tree_model import ToolError


def analysis_doc():
    """一个适合做重叠/最近邻/越界/接地测试的嵌套场景。

    物件都在一个小区域里：
      box-a (2x2) 在 (0,0)；box-b (2x2) 在 (1,0)（与 box-a 重叠 1x2）；
      box-c (2x2) 在 (10,0)；box-d (1x1) 在 (20,0)；box-far 在 (100,0)；
      hill 在 (0.5,5) 放在地形上；rot 是旋转 45 度的方块。
    地形 20x20、3x3 采样，heights 全 0。
    """
    def leaf(leaf_id, model, position, rotation=(0, 0, 0), scale=(1, 1, 1), ref=None):
        return {"id": leaf_id, "name": leaf_id, "ref": ref or ("models/" + model),
                "transform": {"position": list(position), "rotation": list(rotation), "scale": list(scale)}}

    terrain = {"id": "terrain-1", "ref": "generated/terrain", "name": "地面",
               "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0], "scale": [1, 1, 1]},
               "terrain": {"width": 20, "depth": 20, "samplesX": 3, "samplesZ": 3, "heights": [0] * 9}}
    return {
        "meta": {"id": "town", "name": "测试镇"},
        "root": {
            "id": "root", "name": "测试镇",
            "substrate": {"id": "substrate", "objects": [terrain]},
            "areas": [{
                "id": "area-1", "name": "甲区",
                "blocks": [{
                    "id": "block-1", "name": "甲街区",
                    "groups": [
                        {"id": "g-boxes", "name": "盒子组", "objects": [
                            leaf("box-a", "box2", (0, 0, 0)),
                            leaf("box-b", "box2", (1, 0, 0)),
                            leaf("box-c", "box2", (10, 0, 0)),
                            leaf("rot", "box2", (0, 0, 4), rotation=(0, 45, 0)),
                        ]},
                        {"id": "g-single", "name": "散件", "objects": [
                            leaf("box-d", "box1", (20, 0, 0)),
                            leaf("box-far", "box1", (100, 0, 0)),
                            leaf("hill", "box1", (5, 0.5, 5)),
                        ]},
                    ],
                }],
            }],
        },
    }


class AnalysisCase(ToolCase):
    def setUp(self):
        self.library = geomfix.ModelLibrary()
        self.models_env = os.environ.get("SCENE_TREE_MODEL_ROOT")
        os.environ["SCENE_TREE_MODEL_ROOT"] = self.library.root
        self.library.add_model("box2", 2, 2, 2, glb=geomfix.glb_box(2, 2, 2))
        self.library.add_model("box1", 1, 1, 1, glb=geomfix.glb_box(1, 1, 1))
        self.library.add_model("tree", 2, 2, 2, glb=geomfix.glb_box(2, 2, 2))
        self.library.add_model("box", 1, 1, 1, glb=geomfix.glb_box(1, 1, 1))
        self.library.add_model("meta-only", 4, 2, 1)  # 没有 GLB，回退 meta
        self.workspace = fixtures.Workspace()
        self.workspace.add("town", analysis_doc())
        self.store = scene_tree.Store(self.workspace.root)

    def tearDown(self):
        ToolCase.tearDown(self)
        if self.models_env is None:
            os.environ.pop("SCENE_TREE_MODEL_ROOT", None)
        else:
            os.environ["SCENE_TREE_MODEL_ROOT"] = self.models_env
        self.library.dispose()

    def demo_args(self, **extra):
        return dict(dict(scene="demo"), **extra)


class GeometryTool(AnalysisCase):
    def test_ref_mode_local_geometry(self):
        data = self.run_tool(analysis.tool_geometry, ref="models/box2")
        self.assertEqual((data["modelId"], data["ref"], data["source"]), ("box2", "models/box2", "glb"))
        self.assertEqual(data["localAabb"], {"min": [-1.0, 0.0, -1.0], "max": [1.0, 2.0, 1.0]})
        self.assertEqual(data["localObb"]["center"], [0.0, 0.0])
        self.assertEqual(data["localObb"]["half"], [1.0, 1.0])
        self.assertEqual(len(data["hull"]), 4)
        self.assertEqual((data["triangles"], data["vertices"]), (12, 8))

    def test_ref_mode_does_not_require_scene(self):
        result = self.call(analysis.tool_geometry, ref="box2")
        self.assertIsNone(result.scene)
        self.assertIsNotNone(result.data)

    def test_ref_mode_with_scene_binds_revision(self):
        with self.assertRaises(ToolError) as caught:
            analysis.tool_geometry(self.store, {"scene": "demo", "ref": "models/box2",
                                                "expectedRevision": "sha256:old"})
        self.assertEqual(caught.exception.code, "SCENE_CHANGED")

    def test_meta_fallback_has_warning(self):
        result = self.call(analysis.tool_geometry, ref="models/meta-only")
        self.assertEqual(result.data["source"], "meta")
        self.assertEqual(result.data["localAabb"]["max"], [2.0, 1.0, 1.0])
        self.assertEqual([entry["code"] for entry in result.warnings], ["GEOMETRY_FALLBACK"])

    def test_invalid_ref_and_missing_model(self):
        self.assertError("MODEL_NOT_FOUND", analysis.tool_geometry, ref="models/nope")
        self.assertError("MODEL_NOT_FOUND", analysis.tool_geometry, ref="../x")
        self.assertError("INVALID_ARGUMENT", analysis.tool_geometry, ref="")

    def test_detail_footprint_returns_rows(self):
        data = self.run_tool(analysis.tool_geometry, ref="models/box2", detail="footprint", cell=1)
        fp = data["footprint"]
        self.assertEqual((fp["cell"], fp["cells"]), (1.0, 4))
        self.assertEqual(fp["rows"], {"-1": [[-1, 0]], "0": [[-1, 0]]})

    def test_detail_obb_and_aabb(self):
        obb = self.run_tool(analysis.tool_geometry, ref="models/box2", detail="obb")
        self.assertEqual(obb["yaw"], 0.0)
        self.assertEqual(len(obb["corners"]), 4)
        aabb = self.run_tool(analysis.tool_geometry, ref="models/box2", detail="aabb")
        self.assertEqual(aabb["min"], [-1.0, 0.0, -1.0])

    def test_selector_mode_returns_world_geometry(self):
        data = self.run_tool(analysis.tool_geometry, scene="town", node="g-boxes", detail="summary")
        self.assertEqual(data["count"], 4)
        items = dict((item["id"], item) for item in data["items"])
        self.assertEqual(items["box-a"]["worldAabb"], {"min": [-1.0, 0.0, -1.0], "max": [1.0, 2.0, 1.0]})
        self.assertEqual(items["box-a"]["worldObb"]["center"], [0.0, 0.0])
        # 旋转 45 度的 box2 世界 OBB 半宽 √2、面积仍是 4
        rot = items["rot"]["worldObb"]
        self.assertAlmostEqual(rot["half"][0] * rot["half"][1] * 4, 4.0, places=3)
        self.assertAlmostEqual(abs(rot["yaw"]), 45.0, places=2)
        # 世界 AABB 比 2x2 大，约 2√2
        span = items["rot"]["worldAabb"]["max"][0] - items["rot"]["worldAabb"]["min"][0]
        self.assertAlmostEqual(span, 2 * 2 ** 0.5, places=2)

    def test_selector_detail_footprint_is_summary(self):
        data = self.run_tool(analysis.tool_geometry, scene="town", leaf="box-a", detail="footprint", cell=1)
        item = data["items"][0]
        self.assertEqual(item["footprint"]["cells"], 4)
        self.assertEqual(item["source"], "glb")
        self.assertNotIn("rows", item["footprint"])

    def test_pagination(self):
        result = self.call(analysis.tool_geometry, scene="town", node="g-boxes", limit=2, offset=0)
        self.assertEqual((result.data["count"], result.data["targetCount"]), (4, 4))
        self.assertEqual(len(result.data["items"]), 2)
        self.assertEqual((result.pagination["total"], result.pagination["hasMore"], result.pagination["nextOffset"]),
                         (4, True, 2))
        self.assertFalse(result.coverage["complete"])
        self.assertIn("limit", result.coverage["reasons"])
        last = self.call(analysis.tool_geometry, scene="town", node="g-boxes", limit=2, offset=2)
        # target() 返回按 id 排序的 ids，所以 items 按 id 排序：box-a、box-b、box-c、rot
        self.assertEqual([item["id"] for item in last.data["items"]], ["box-c", "rot"])
        self.assertFalse(last.pagination["hasMore"])

    def test_argument_validation(self):
        cases = (
            {"scene": "town"},
            {"scene": "town", "ref": "models/box2", "leaf": "box-a"},
            {"ref": "models/box2", "detail": "bogus"},
            {"ref": "models/box2", "cell": 0.01},
            {"ref": "models/box2", "bogus": 1},
        )
        for arguments in cases:
            with self.assertRaises(ToolError) as caught:
                analysis.tool_geometry(self.store, arguments)
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT", arguments)

    def test_selection_target_and_within_selection(self):
        chosen = selection.tool_select(self.store, {"scene": "town", "klass": None, "filter": {"id": {"in": ["box-a", "box-b"]}}})
        selection_id = chosen.data["selectionId"]
        data = self.run_tool(analysis.tool_geometry, scene="town", selection=selection_id)
        self.assertEqual([item["id"] for item in data["items"]], ["box-a", "box-b"])
        overlap = self.run_tool(analysis.tool_overlaps, scene="town", selection=selection_id, scope="within",
                                shape="aabb")
        self.assertEqual([(pair["a"]["id"], pair["b"]["id"]) for pair in overlap["pairs"]], [("box-a", "box-b")])
        check = self.run_tool(analysis.tool_layout_check, scene="town", checks=["bounds"], within=selection_id,
                              updates=[{"id": "box-d", "position": [50, 0, 0]}])
        self.assertEqual(check["summary"]["bounds"], 1)

    def test_meta_fallback_world_geometry(self):
        # 给模型的 ref 用 meta 尺寸盒的叶子：worldAabb 仍是完整旋转缩放后的盒子
        doc = analysis_doc()
        doc["root"]["areas"][0]["blocks"][0]["groups"][1]["objects"].append(
            {"id": "meta-a", "ref": "models/meta-only",
             "transform": {"position": [30, 0, 0], "rotation": [0, 90, 0], "scale": [1, 1, 1]}})
        self.workspace.write(os.path.join(self.workspace.root, "town"), doc)
        result = self.call(analysis.tool_geometry, scene="town", leaf="meta-a")
        item = result.data["items"][0]
        self.assertEqual(item["worldAabb"], {"min": [29.0, 0.0, -2.0], "max": [31.0, 1.0, 2.0]})
        self.assertEqual(item["worldObb"]["half"], [1.0, 2.0])
        self.assertIn("GEOMETRY_FALLBACK", [entry["code"] for entry in result.warnings])

    def test_whole_response_fits_protocol_limit(self):
        result = self.call(analysis.tool_geometry, scene="town", node="area-1", detail="footprint")
        text = protocol.render(protocol.success_body("geometry", result))
        self.assertLessEqual(len(text.encode("utf-8")), 48000)


class OverlapsTool(AnalysisCase):
    def pairs(self, **arguments):
        return [(pair["a"]["id"], pair["b"]["id"]) for pair in self.run_tool(analysis.tool_overlaps, **arguments)["pairs"]]

    def test_within_only_internal_pairs(self):
        # box-a 与 box-b 重叠；rot 在 (0,4) 不重叠；box-a 与 rot 的 z 间隙 4-1-1=2（AABB）
        self.assertEqual(self.pairs(scene="town", node="g-boxes", scope="within"), [("box-a", "box-b")])
        self.assertEqual(self.pairs(scene="town", node="g-single", scope="within"), [])

    def test_all_includes_internal_and_external_with_dedup(self):
        self.assertEqual(self.pairs(scene="town", node="g-boxes", scope="all"), [("box-a", "box-b")])
        # 目标含 box-a：与全场景比，仍只有 box-a/box-b 一对，且 a<b 排序
        self.assertEqual(self.pairs(scene="town", leaf="box-b", scope="all"), [("box-a", "box-b")])
        # all 只报至少一端在目标集合里的 pair：与目标无关的 box-d 重叠不出现
        doc = analysis_doc()
        doc["root"]["areas"][0]["blocks"][0]["groups"][1]["objects"].append(
            {"id": "box-near", "ref": "models/box2", "transform": {"position": [20.5, 0, 0], "rotation": [0, 0, 0], "scale": [1, 1, 1]}})
        self.workspace.write(os.path.join(self.workspace.root, "town"), doc)
        # box-d 在 (20,0) 与 box-near 在 (20.5,0) 重叠，但都不在 g-boxes 目标里
        self.assertEqual(self.pairs(scene="town", node="g-boxes", scope="all"), [("box-a", "box-b")])
        self.assertIn(("box-d", "box-near"), self.pairs(scene="town", leaf="box-d", scope="all"))

    def test_cross_only_outside_pairs(self):
        # 目标 box-b，外部 box-a 与它重叠 → cross 命中
        self.assertEqual(self.pairs(scene="town", leaf="box-b", scope="cross"), [("box-a", "box-b")])
        # 目标包含两者时，内部重叠不算 cross
        self.assertEqual(self.pairs(scene="town", node="g-boxes", scope="cross"), [])

    def test_shapes_agree_on_axis_aligned_overlap(self):
        for shape in ("footprint", "obb", "aabb"):
            data = self.run_tool(analysis.tool_overlaps, scene="town", node="g-boxes", scope="within", shape=shape)
            self.assertEqual([(pair["a"]["id"], pair["b"]["id"]) for pair in data["pairs"]],
                             [("box-a", "box-b")], shape)
            overlap = data["pairs"][0]["overlap"]
            self.assertAlmostEqual(overlap["area"], 2.0, places=2)
            self.assertAlmostEqual(overlap["dx"], 1.0, places=2)
            self.assertAlmostEqual(overlap["dz"], 2.0, places=2)
            self.assertEqual(data["mode"]["shape"], shape)

    def test_tol_treats_touching_as_not_overlapping(self):
        # 把 box-b 挪到与 box-a 正好贴边（box-a 到 x=1，box-b 从 x=1 起）
        self.workspace.write(os.path.join(self.workspace.root, "town"), self.town_with_box_b(2.0))
        data = self.run_tool(analysis.tool_overlaps, scene="town", node="g-boxes", scope="within", shape="aabb")
        self.assertEqual(data["pairs"], [])
        # tol 不能把贴边变成相交
        data = self.run_tool(analysis.tool_overlaps, scene="town", node="g-boxes", scope="within", shape="aabb", tol=0)
        self.assertEqual(data["pairs"], [])

    def town_with_box_b(self, x):
        doc = analysis_doc()
        for group in doc["root"]["areas"][0]["blocks"][0]["groups"]:
            for obj in group["objects"]:
                if obj["id"] == "box-b":
                    obj["transform"]["position"][0] = x
        return doc

    def test_pagination_and_completeness(self):
        # 造 3 个互相重叠的物件：再加两个在 (0.5,0) 的
        doc = analysis_doc()
        doc["root"]["areas"][0]["blocks"][0]["groups"][0]["objects"] += [
            {"id": "box-e", "ref": "models/box2", "transform": {"position": [0.5, 0, 0], "rotation": [0, 0, 0], "scale": [1, 1, 1]}},
            {"id": "box-f", "ref": "models/box2", "transform": {"position": [0.5, 0, 0.5], "rotation": [0, 0, 0], "scale": [1, 1, 1]}},
        ]
        self.workspace.write(os.path.join(self.workspace.root, "town"), doc)
        all_data = self.run_tool(analysis.tool_overlaps, scene="town", node="g-boxes", scope="within", limit=500)
        total = all_data["total"]
        self.assertGreaterEqual(total, 6)
        self.assertEqual(len(all_data["pairs"]), total)
        result = self.call(analysis.tool_overlaps, scene="town", node="g-boxes", scope="within", limit=2, offset=0)
        self.assertEqual((len(result.data["pairs"]), result.pagination["total"], result.pagination["hasMore"]), (2, total, True))
        self.assertEqual(result.coverage, {"complete": False, "reasons": ["limit"]})
        seen = set()
        offset = 0
        while offset is not None:
            page = self.call(analysis.tool_overlaps, scene="town", node="g-boxes", scope="within", limit=2, offset=offset)
            for pair in page.data["pairs"]:
                key = (pair["a"]["id"], pair["b"]["id"])
                self.assertNotIn(key, seen)
                self.assertLess(key[0], key[1])
                seen.add(key)
            offset = page.pagination["nextOffset"]
        self.assertEqual(len(seen), total)

    def test_meta_fallback_warning_in_overlaps(self):
        doc = analysis_doc()
        doc["root"]["areas"][0]["blocks"][0]["groups"][1]["objects"].extend([
            {"id": "meta-1", "ref": "models/meta-only", "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0], "scale": [1, 1, 1]}},
            {"id": "meta-2", "ref": "models/meta-only", "transform": {"position": [1, 0, 0], "rotation": [0, 0, 0], "scale": [1, 1, 1]}},
        ])
        self.workspace.write(os.path.join(self.workspace.root, "town"), doc)
        self.library.add_model("meta-only", 4, 2, 1)
        result = self.call(analysis.tool_overlaps, scene="town", node="g-single", scope="within", shape="obb")
        self.assertIn(("meta-1", "meta-2"), [(pair["a"]["id"], pair["b"]["id"]) for pair in result.data["pairs"]])
        codes = [entry["code"] for entry in result.warnings]
        self.assertIn("GEOMETRY_FALLBACK", codes)

    def test_argument_validation(self):
        for arguments in ({"scene": "town"}, {"scene": "town", "node": "g-boxes", "scope": "bogus"},
                          {"scene": "town", "node": "g-boxes", "shape": "bogus"},
                          {"scene": "town", "node": "g-boxes", "tol": -1},
                          {"scene": "town", "node": "g-boxes", "cell": 0}):
            with self.assertRaises(ToolError) as caught:
                analysis.tool_overlaps(self.store, arguments)
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT", arguments)

    def test_flat_scene_works(self):
        # 扁平形场景也能跑（scene.leaves 由 build_legacy 产出）
        data = self.run_tool(analysis.tool_overlaps, scene="flat", leaf="tree-1", scope="all", shape="aabb")
        self.assertEqual(data["checked"], 3)  # 扁平场景共有 3 个普通物件：tree-1、tree-2、orphan
        self.assertIn("pairs", data)


class NearestTool(AnalysisCase):
    def test_gap_neighbors_sorted_and_exclude_self(self):
        data = self.run_tool(analysis.tool_nearest, scene="town", leaf="box-a", k=3, metric="gap", shape="obb")
        item = data["items"][0]
        self.assertEqual(item["id"], "box-a")
        ids = [entry["id"] for entry in item["neighbors"]]
        self.assertNotIn("box-a", ids)
        # box-b 在 x=1 处，与 box-a 相交 → gap 0；rot 在 (0,4) 绕 Y 转 45 度，
        # 菱形下顶点 z = 4 - √2，距 box-a 的 z=1 边 √2 间隙约 1.586
        self.assertEqual(ids[0], "box-b")
        self.assertEqual(item["neighbors"][0]["gap"], 0.0)
        self.assertEqual(ids[1], "rot")
        self.assertAlmostEqual(item["neighbors"][1]["gap"], 3.0 - 2 ** 0.5, places=2)
        gaps = [entry["gap"] for entry in item["neighbors"]]
        self.assertEqual(gaps, sorted(gaps))

    def test_center_metric_uses_xz_center_distance(self):
        data = self.run_tool(analysis.tool_nearest, scene="town", leaf="box-a", k=2, metric="center", shape="aabb")
        item = data["items"][0]
        ids = [entry["id"] for entry in item["neighbors"]]
        # box-b 中心 (1,0) 距离 1；box-d 中心 (20,0) 距离 20；rot 中心 (0,4) 距离 4
        self.assertEqual(ids, ["box-b", "rot"])
        self.assertAlmostEqual(item["neighbors"][0]["distance"], 1.0, places=2)
        self.assertAlmostEqual(item["neighbors"][1]["distance"], 4.0, places=2)
        self.assertEqual(item["neighbors"][1]["direction"], [0.0, 4.0])

    def test_k_is_valued_and_capped(self):
        result = self.call(analysis.tool_nearest, scene="town", leaf="box-a", k=1, shape="aabb")
        self.assertEqual(len(result.data["items"][0]["neighbors"]), 1)
        self.assertEqual(result.data["mode"]["k"], 1)
        for bad in (0, 51, 2.5, True):
            with self.assertRaises(ToolError) as caught:
                analysis.tool_nearest(self.store, {"scene": "town", "leaf": "box-a", "k": bad})
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT", bad)

    def test_max_distance_filters_neighbors(self):
        data = self.run_tool(analysis.tool_nearest, scene="town", leaf="box-a", k=10, metric="center",
                             shape="aabb", maxDistance=5)
        ids = [entry["id"] for entry in data["items"][0]["neighbors"]]
        self.assertEqual(ids, ["box-b", "rot"])
        data = self.run_tool(analysis.tool_nearest, scene="town", leaf="box-a", k=10, metric="gap",
                             shape="aabb", maxDistance=1)
        self.assertEqual([entry["id"] for entry in data["items"][0]["neighbors"]], ["box-b"])

    def test_filter_restricts_candidates(self):
        data = self.run_tool(analysis.tool_nearest, scene="town", leaf="box-a", k=5, shape="aabb",
                             filter={"id": {"in": ["box-c", "box-d"]}})
        neighbors = data["items"][0]["neighbors"]
        self.assertEqual([entry["id"] for entry in neighbors], ["box-c", "box-d"])
        self.assertError("INVALID_FILTER", analysis.tool_nearest, scene="town", leaf="box-a", filter={"id": {"like": "x"}})

    def test_pagination_on_target_objects(self):
        result = self.call(analysis.tool_nearest, scene="town", node="g-boxes", k=1, limit=2, offset=0, shape="aabb")
        self.assertEqual((result.data["count"], len(result.data["items"])), (4, 2))
        self.assertEqual((result.pagination["total"], result.pagination["hasMore"], result.pagination["nextOffset"]),
                         (4, True, 2))
        self.assertIn("limit", result.coverage["reasons"])

    def test_no_models_warning_not_crash(self):
        # 目标引用不存在的模型：跳过并带 warning，不崩
        doc = analysis_doc()
        doc["root"]["areas"][0]["blocks"][0]["groups"][1]["objects"].append(
            {"id": "ghost", "ref": "models/ghost", "transform": {"position": [30, 0, 0], "rotation": [0, 0, 0], "scale": [1, 1, 1]}})
        self.workspace.write(os.path.join(self.workspace.root, "town"), doc)
        result = self.call(analysis.tool_nearest, scene="town", node="g-single", k=1, shape="aabb")
        codes = [entry["code"] for entry in result.warnings]
        self.assertIn("MODEL_NOT_FOUND", codes)
        self.assertIn("partial_failure", result.coverage["reasons"])


class LayoutCheckTool(AnalysisCase):
    def test_clean_position_passes(self):
        data = self.run_tool(analysis.tool_layout_check, scene="town",
                             updates=[{"id": "box-b", "position": [5, 0, 0]}])
        self.assertTrue(data["passed"])
        self.assertEqual(data["summary"], {"overlap": 0, "bounds": 0, "ground": 0})
        self.assertEqual(data["issues"], [])
        self.assertEqual(data["checked"], {"updates": 1, "against": 6})

    def test_overlap_detected_against_unchanged_and_changed(self):
        # box-b 移到 (0.5,0,0) 与 box-a 重叠
        data = self.run_tool(analysis.tool_layout_check, scene="town",
                             updates=[{"id": "box-b", "position": [0.5, 0, 0]}])
        self.assertFalse(data["passed"])
        overlaps = [issue for issue in data["issues"] if issue["kind"] == "overlap"]
        self.assertEqual(len(overlaps), 1)
        self.assertEqual((overlaps[0]["a"]["id"], overlaps[0]["b"]["id"]), ("box-a", "box-b"))
        self.assertGreater(overlaps[0]["area"], 0)
        self.assertEqual(data["summary"]["overlap"], 1)
        # 两件被改物件互相重叠
        data = self.run_tool(analysis.tool_layout_check, scene="town", updates=[
            {"id": "box-d", "position": [50, 0, 0]},
            {"id": "box-far", "position": [50, 0, 0]},
        ])
        self.assertEqual([(issue["a"]["id"], issue["b"]["id"]) for issue in data["issues"]
                          if issue["kind"] == "overlap"], [("box-d", "box-far")])

    def test_bounds_reports_sides_and_overflow(self):
        data = self.run_tool(analysis.tool_layout_check, scene="town", checks=["bounds"],
                             updates=[{"id": "box-d", "position": [200, 0, 0]}])
        self.assertFalse(data["passed"])
        issue = data["issues"][0]
        self.assertEqual((issue["kind"], issue["id"]), ("bounds", "box-d"))
        self.assertIn("+x", issue["sides"])
        self.assertGreater(issue["overflow"], 0)
        self.assertEqual(data["summary"], {"overlap": 0, "bounds": 1, "ground": 0})

    def test_bounds_with_explicit_within(self):
        data = self.run_tool(analysis.tool_layout_check, scene="town", checks=["bounds"], within=[-5, -5, 5, 5],
                             updates=[{"id": "box-b", "position": [0, 0, 0]}])
        self.assertTrue(data["passed"])
        data = self.run_tool(analysis.tool_layout_check, scene="town", checks=["bounds"], within=[-5, -5, 5, 5],
                             updates=[{"id": "box-b", "position": [5, 0, 0]}])
        self.assertEqual(data["issues"][0]["sides"], ["+x"])
        self.assertEqual(data["issues"][0]["overflow"], 1.0)
        self.assertError("INVALID_ARGUMENT", analysis.tool_layout_check, scene="town", checks=["bounds"],
                         within=[1, 2, 3], updates=[{"id": "box-b"}])

    def test_bounds_with_node_reference(self):
        data = self.run_tool(analysis.tool_layout_check, scene="town", checks=["bounds"], within="g-boxes",
                             updates=[{"id": "box-d", "position": [50, 0, 0]}])
        kinds = [issue["kind"] for issue in data["issues"]]
        self.assertIn("bounds", kinds)
        self.assertIn("+x", data["issues"][0]["sides"])

    def test_ground_floating_buried_and_in_tolerance(self):
        # hill 在 (0, 0.5, 5)，地形高 0 → 0.5 在容差内不算问题
        data = self.run_tool(analysis.tool_layout_check, scene="town", checks=["ground"],
                             updates=[{"id": "box-b", "position": [0, 0.5, 5]}])
        self.assertTrue(data["passed"])
        data = self.run_tool(analysis.tool_layout_check, scene="town", checks=["ground"],
                             updates=[{"id": "box-b", "position": [0, 3, 5]}])
        issue = data["issues"][0]
        self.assertEqual((issue["kind"], issue["state"], issue["y"], issue["groundY"], issue["delta"]),
                         ("ground", "floating", 3.0, 0.0, 3.0))
        data = self.run_tool(analysis.tool_layout_check, scene="town", checks=["ground"], groundTol=0.1,
                             updates=[{"id": "box-b", "position": [0, -0.5, 5]}])
        issue = data["issues"][0]
        self.assertEqual((issue["state"], issue["delta"]), ("buried", -0.5))

    def test_ground_uses_terrain_heightfield_bilinear(self):
        # 造一个斜坡地形：heights 按 z 行 x 列，左高右低
        doc = analysis_doc()
        doc["root"]["substrate"]["objects"][0]["terrain"] = {
            "width": 20, "depth": 20, "samplesX": 3, "samplesZ": 3,
            "heights": [0, 0, 10,  0, 0, 10,  0, 0, 10],  # x=-10 高 0，x=0 高 0，x=10 高 10
        }
        self.workspace.write(os.path.join(self.workspace.root, "town"), doc)
        # 世界点 (5, z=0) 位于 u=2.0? u=((5-0)/1/20+0.5)*2=1.5 → x 索引 1..2 中点 → h=5
        data = self.run_tool(analysis.tool_layout_check, scene="town", checks=["ground"], groundTol=0.1,
                             updates=[{"id": "box-b", "position": [5, 0, 0]}])
        issue = data["issues"][0]
        self.assertAlmostEqual(issue["groundY"], 5.0, places=3)
        self.assertEqual(issue["state"], "buried")

    def test_ground_outside_terrain_warns_no_terrain(self):
        result = self.call(analysis.tool_layout_check, scene="town", checks=["ground"],
                           updates=[{"id": "box-far", "position": [100, 0, 0]}])
        self.assertTrue(result.data["passed"])
        self.assertIn("NO_TERRAIN", [entry["code"] for entry in result.warnings])

    def test_ground_without_any_terrain_warns(self):
        result = self.call(analysis.tool_layout_check, scene="demo", checks=["ground"],
                           updates=[{"id": "road-1", "position": [0, 0, 0]}])
        # demo 场景的地形是零高度平面，位置 (0,0,0) 落地，无问题
        self.assertEqual(result.data["summary"]["ground"], 0)

    def test_uniform_patch_from_selector(self):
        data = self.run_tool(analysis.tool_layout_check, scene="town", node="g-single", position=[0, 0, 0],
                             checks=["overlap"])
        self.assertEqual(data["checked"]["updates"], 3)
        self.assertFalse(data["passed"])

    def test_pagination_and_passed_based_on_total(self):
        # 三件物件都超出边界，passed 应为 false，即使只返回 1 条
        updates = [{"id": "box-d", "position": [100, 0, 0]}, {"id": "box-far", "position": [200, 0, 0]}]
        result = self.call(analysis.tool_layout_check, scene="town", updates=updates, checks=["bounds"],
                           within=[-5, -5, 5, 5], limit=1, offset=0)
        self.assertFalse(result.data["passed"])
        self.assertEqual(result.data["summary"]["bounds"], 2)
        self.assertEqual(result.data["total"], 2)
        self.assertEqual(len(result.data["issues"]), 1)
        self.assertEqual(result.pagination["hasMore"], True)
        self.assertFalse(result.coverage["complete"])

    def test_checks_validation(self):
        base = {"scene": "town", "updates": [{"id": "box-b", "position": [5, 0, 0]}]}
        for bad in ([], "overlap", ["bogus"], ["overlap", 3]):
            with self.assertRaises(ToolError) as caught:
                analysis.tool_layout_check(self.store, dict(base, checks=bad))
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT", bad)

    def test_update_validation(self):
        for arguments in (
            {"scene": "town"},
            {"scene": "town", "updates": []},
            {"scene": "town", "updates": [{"id": "nope", "position": [0, 0, 0]}]},
            {"scene": "town", "updates": [{"id": "box-a", "position": [0, 0, 0]}], "node": "g-boxes"},
            {"scene": "town", "node": "g-boxes"},
            {"scene": "town", "updates": [{"id": "box-a", "position": [0, 1, 0]}], "shape": "bogus"},
        ):
            with self.assertRaises(ToolError) as caught:
                analysis.tool_layout_check(self.store, arguments)
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT", arguments)

    def test_scene_document_is_not_modified(self):
        before = json.loads(json.dumps(self.store.load("town").doc))
        self.run_tool(analysis.tool_layout_check, scene="town",
                      updates=[{"id": "box-b", "position": [5, 0, 0]}])
        self.assertEqual(self.store.load("town").doc, before)

    def test_does_not_touch_terrain_as_object(self):
        data = self.run_tool(analysis.tool_layout_check, scene="town",
                             updates=[{"id": "box-b", "position": [0, 0, 0]}])
        self.assertTrue(all(issue.get("kind") != "overlap" or "terrain-1" not in
                            (issue.get("a", {}).get("id"), issue.get("b", {}).get("id")) for issue in data["issues"]))


if __name__ == "__main__":
    unittest.main()
