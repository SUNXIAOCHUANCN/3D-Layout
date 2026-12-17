"""摆放类工具测试：place、align、arrange 增强（metric=gap / crossEdge / check）、camera_view 镜头参数。

用假的 control 拦截发往渲染器的请求，不真的改场景。
"""

import os
import unittest

import camera
import checking
import editing
import fixtures
import geomfix
import scene_tree
from test_tools import ToolCase
from tree_model import ToolError


# 模型库：两个盒子（长 4 宽 2）和一个小方块
def place_doc():
    def leaf(leaf_id, model, position, rotation=(0, 0, 0), scale=(1, 1, 1)):
        return {"id": leaf_id, "name": leaf_id, "ref": "models/" + model,
                "transform": {"position": list(position), "rotation": list(rotation), "scale": list(scale)}}

    terrain = {"id": "terrain-1", "ref": "generated/terrain", "name": "地面",
               "transform": {"position": [0, 0, 0], "rotation": [0, 0, 0], "scale": [1, 1, 1]},
               "terrain": {"width": 40, "depth": 40, "samplesX": 2, "samplesZ": 2, "heights": [0, 0, 0, 0]}}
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
                        {"id": "g-all", "name": "物件组", "objects": [
                            leaf("a", "long", (0, 0, 0)),
                            leaf("b", "long", (10, 0, 0)),
                            leaf("c", "small", (0, 0, 10)),
                        ]},
                        {"id": "g-long", "name": "长条组", "objects": [
                            leaf("d", "long", (20, 0, 0)),
                            leaf("e", "long", (30, 0, 0)),
                        ]},
                    ],
                }],
            }],
        },
    }


class FakeControlCase(ToolCase):
    def setUp(self):
        self.library = geomfix.ModelLibrary()
        self.models_env = os.environ.get("SCENE_TREE_MODEL_ROOT")
        os.environ["SCENE_TREE_MODEL_ROOT"] = self.library.root
        self.library.add_model("long", 4, 2, 1, glb=geomfix.glb_box(4, 2, 1))
        self.library.add_model("small", 1, 1, 1, glb=geomfix.glb_box(1, 1, 1))
        self.workspace = fixtures.Workspace()
        self.workspace.add("town", place_doc())
        self.store = scene_tree.Store(self.workspace.root)
        self.sent = []
        self.real_editing = editing.control
        self.real_camera = camera.control

        def fake_edit(store, scene, operation, payload, write=False):
            self.sent.append((operation, payload))
            updates = payload.get("updates") or []
            if not updates and payload.get("mode") == "line":
                # 模拟服务端 line 预览：按 id 排序、以平均中心 + spacing 生成新位置
                table = checking.leaf_lookup(scene)
                ids = sorted(payload["ids"])
                axis = 0 if payload["axis"] == "x" else 2
                center = sum(table[leaf_id]["transform"]["position"][axis] for leaf_id in ids) / len(ids)
                updates = []
                for index, leaf_id in enumerate(ids):
                    position = list(table[leaf_id]["transform"]["position"])
                    position[axis] = center + (index - (len(ids) - 1) / 2.0) * payload["spacing"]
                    updates.append({"id": leaf_id, "position": position})
            return {"planId": "p", "count": len(updates) or len(payload.get("ids") or []), "updates": updates,
                    "unchecked": ["碰撞", "区域越界", "地面接触"]}

        def fake_capture(store, scene, operation, payload, write=False):
            self.sent.append((operation, payload))
            return {"camera": {"position": [0, 10, 10]}, "image": "data:image/jpeg;base64,AAAA", "cached": False}

        editing.control = fake_edit
        camera.control = fake_capture

    def tearDown(self):
        editing.control = self.real_editing
        camera.control = self.real_camera
        ToolCase.tearDown(self)
        if self.models_env is None:
            os.environ.pop("SCENE_TREE_MODEL_ROOT", None)
        else:
            os.environ["SCENE_TREE_MODEL_ROOT"] = self.models_env
        self.library.dispose()

    def payload(self):
        self.assertEqual(len(self.sent), 1)
        return self.sent[0]

    def patch_by_id(self, payload):
        return dict((entry["id"], entry) for entry in payload["updates"])


class Place(FakeControlCase):
    def test_position_mode_moves_anchor_and_keeps_y(self):
        data = self.run_tool(editing.place, scene="town", leaf="c", position=[5, 6])
        operation, payload = self.payload()
        self.assertEqual((operation, payload["action"], payload["mode"]), ("node.edit", "preview", "transform"))
        patch = self.patch_by_id(payload)["c"]
        # c 是小方块（1x1），中心在 (0,10)，移到 (5,6) → 位置 (5,0,6)
        self.assertEqual(patch["position"], [5.0, 0.0, 6.0])

    def test_position_mode_anchor_edges(self):
        editing.place(self.store, {"scene": "town", "leaf": "c", "position": [10, 20], "anchor": "min-x"})
        _op, payload = self.payload()
        patch = self.patch_by_id(payload)["c"]
        # min-x 是 -0.5，移到 x=10 → 原点 x=10.5；min-z 类似：center z 移到 20
        self.assertEqual(patch["position"], [10.5, 0.0, 20.0])

    def test_position_mode_3_values_sets_y(self):
        editing.place(self.store, {"scene": "town", "leaf": "c", "position": [1, 2, 3]})
        _op, payload = self.payload()
        self.assertEqual(self.patch_by_id(payload)["c"]["position"], [1.0, 2.0, 3.0])
        self.sent = []
        with self.assertRaises(ToolError) as caught:
            editing.place(self.store, {"scene": "town", "leaf": "c", "position": [1, 2, 3], "y": 5})
        self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")

    def test_reference_direction_places_with_gap(self):
        # d/e 在 y? 用 d 作参考，把 c 放到 d 的 +x 侧，间隙 2：d 世界 x 中心 20，半宽 2 → 右边界 22
        # c 宽 1，左边界 = 22 + 2 = 24 → 中心 x = 24.5
        editing.place(self.store, {"scene": "town", "leaf": "c", "reference": "d", "direction": "+x", "gap": 2})
        _op, payload = self.payload()
        patch = self.patch_by_id(payload)["c"]
        self.assertAlmostEqual(patch["position"][0], 24.5, places=3)
        # 垂直轴 z 对齐到 d 的中心 z=0
        self.assertAlmostEqual(patch["position"][2], 0.0, places=3)

    def test_reference_direction_minus_z_and_align_modes(self):
        # c 放到 d 的 -z 侧，gap 1；d 的 z 范围 -1..1，c 的 z 范围原 9.5..10.5
        editing.place(self.store, {"scene": "town", "leaf": "c", "reference": "d", "direction": "-z", "gap": 1,
                                   "align": "start"})
        _op, payload = self.payload()
        patch = self.patch_by_id(payload)["c"]
        # c 的最大 z 边 = d 的最小 z 边 - gap = -1 - 1 = -2 → 中心 z = -2.5
        self.assertAlmostEqual(patch["position"][2], -2.5, places=3)
        # x 轴 start：c 左边 = d 左边 = 18 → 中心 x = 18.5
        self.assertAlmostEqual(patch["position"][0], 18.5, places=3)
        self.sent = []
        editing.place(self.store, {"scene": "town", "leaf": "c", "reference": "d", "direction": "-z", "gap": 1,
                                   "align": "end"})
        patch = self.patch_by_id(self.payload()[1])["c"]
        # x 轴 end：c 右边 = d 右边 = 22 → 中心 x = 21.5
        self.assertAlmostEqual(patch["position"][0], 21.5, places=3)

    def test_multi_target_moves_as_whole(self):
        editing.place(self.store, {"scene": "town", "node": "g-long", "position": [0, 0]})
        _op, payload = self.payload()
        patches = self.patch_by_id(payload)
        # d(20,0)、e(30,0) 并集中心 (25,0)，移到 (0,0) → 偏移 (-25,0)
        self.assertEqual(patches["d"]["position"], [-5.0, 0.0, 0.0])
        self.assertEqual(patches["e"]["position"], [5.0, 0.0, 0.0])

    def test_rot_y_sets_rotation(self):
        editing.place(self.store, {"scene": "town", "leaf": "c", "position": [5, 5], "rotY": 90})
        _op, payload = self.payload()
        patch = self.patch_by_id(payload)["c"]
        self.assertEqual(patch["rotation"], [0.0, 90.0, 0.0])

    def test_y_ground_uses_terrain(self):
        editing.place(self.store, {"scene": "town", "leaf": "c", "position": [5, 5], "y": "ground"})
        _op, payload = self.payload()
        patch = self.patch_by_id(payload)["c"]
        self.assertEqual(patch["position"][1], 0.0)

    def test_y_numeric_sets_y(self):
        editing.place(self.store, {"scene": "town", "leaf": "c", "position": [5, 5], "y": 2.5})
        _op, payload = self.payload()
        self.assertEqual(self.patch_by_id(payload)["c"]["position"][1], 2.5)

    def test_check_option_attaches_summary(self):
        data = self.run_tool(editing.place, scene="town", leaf="c", position=[0, 0], check=True)
        self.assertIn("check", data)
        # c 移到 (0,0) 与 a（长 4 宽 2 在原点）重叠
        self.assertFalse(data["check"]["passed"])
        self.assertGreaterEqual(data["check"]["summary"]["overlap"], 1)
        self.assertLessEqual(len(data["check"]["issues"]), 5)
        self.assertEqual(data["check"]["issuesShown"], len(data["check"]["issues"]))
        self.assertGreaterEqual(data["check"]["issuesTotal"], 1)

    def test_argument_validation(self):
        cases = (
            {"scene": "town", "leaf": "c"},
            {"scene": "town", "leaf": "c", "position": [1, 2], "reference": "d"},
            {"scene": "town", "leaf": "c", "position": [1]},
            {"scene": "town", "leaf": "c", "position": [1, 2], "direction": "up"},
            {"scene": "town", "leaf": "c", "position": [1, 2], "gap": -1},
            {"scene": "town", "leaf": "c", "position": [1, 2], "align": "left"},
            {"scene": "town", "leaf": "c", "position": [1, 2], "anchor": "mid"},
            {"scene": "town", "leaf": "c", "position": [1, 2], "rotY": "90"},
            {"scene": "town", "leaf": "c", "position": [1, 2], "y": "sky"},
            {"scene": "town", "leaf": "c", "reference": "d", "direction": "+x", "rotY": True},
        )
        for arguments in cases:
            with self.assertRaises(ToolError) as caught:
                editing.place(self.store, arguments)
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT", arguments)
        self.assertEqual(self.sent, [])

    def test_missing_reference_reports_error(self):
        with self.assertRaises(ToolError) as caught:
            editing.place(self.store, {"scene": "town", "leaf": "c", "reference": "nope", "direction": "+x"})
        self.assertEqual(caught.exception.code, "NODE_NOT_FOUND")
        self.assertEqual(self.sent, [])


class Align(FakeControlCase):
    def test_align_without_reference_flattens_to_union_center(self):
        # g-all 里 a(0,0)、b(10,0)、c(0,10) 的并集 x 中心 = (min -2, max 12)/2 = 5
        # 每件按中心对齐到 5：a→5, b→5, c→5
        editing.align(self.store, {"scene": "town", "node": "g-all", "axis": "x", "edge": "center"})
        _op, payload = self.payload()
        patches = self.patch_by_id(payload)
        self.assertAlmostEqual(patches["a"]["position"][0], 5.0, places=3)
        self.assertAlmostEqual(patches["b"]["position"][0], 5.0, places=3)
        self.assertAlmostEqual(patches["c"]["position"][0], 5.0, places=3)

    def test_align_to_reference_edges(self):
        # 把 g-all 的 x max 边对齐到 d 的 x min 边（d min=18），offset=1 → 目标 max 边 = 19
        editing.align(self.store, {"scene": "town", "node": "g-all", "axis": "x", "edge": "max",
                                   "reference": "d", "referenceEdge": "min", "offset": 1})
        _op, payload = self.payload()
        patches = self.patch_by_id(payload)
        # a、b 半宽 2：b 原 max 边 12 → 移 7 → 原点 17；a 原 max 2 → 移 17 → 原点 17
        self.assertAlmostEqual(patches["a"]["position"][0], 17.0, places=3)
        self.assertAlmostEqual(patches["b"]["position"][0], 17.0, places=3)
        # c 半宽 0.5：原 max 0.5 → 移 18.5 → 原点 18.5
        self.assertAlmostEqual(patches["c"]["position"][0], 18.5, places=3)

    def test_align_z_and_y_axes(self):
        editing.align(self.store, {"scene": "town", "leaf": "a", "axis": "z", "edge": "min",
                                   "reference": "c", "referenceEdge": "max"})
        _op, payload = self.payload()
        patch = self.patch_by_id(payload)["a"]
        # c max z = 10.5 → a 原点 z = 10.5 + 1 = 11.5
        self.assertAlmostEqual(patch["position"][2], 11.5, places=3)
        self.assertEqual(checking.leaf_lookup(self.store.load("town"))["a"]["transform"]["position"][2], 0)
        self.sent = []
        editing.align(self.store, {"scene": "town", "leaf": "a", "axis": "y", "edge": "center"})
        patch = self.patch_by_id(self.payload()[1])["a"]
        # 单件无参考：对齐到自身，不动
        self.assertAlmostEqual(patch["position"][1], 0.0, places=3)

    def test_align_check_and_validation(self):
        data = self.run_tool(editing.align, scene="town", leaf="c", axis="x", edge="center",
                             reference="a", referenceEdge="center", check=True)
        self.assertFalse(data["check"]["passed"])
        self.sent = []
        for arguments in (
            {"scene": "town", "leaf": "c", "axis": "w"},
            {"scene": "town", "leaf": "c", "edge": "top"},
            {"scene": "town", "leaf": "c", "reference": "a", "referenceEdge": "top"},
            {"scene": "town", "leaf": "c", "offset": "1"},
            {"scene": "town", "leaf": "c", "bogus": 1},
        ):
            with self.assertRaises(ToolError) as caught:
                editing.align(self.store, arguments)
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT", arguments)
        self.assertEqual(self.sent, [])


class ArrangeEnhancements(FakeControlCase):
    def test_default_center_line_still_uses_server_mode(self):
        editing.arrange(self.store, {"scene": "town", "node": "g-long", "axis": "x", "spacing": 6})
        _op, payload = self.payload()
        self.assertEqual((payload["mode"], payload["axis"], payload["spacing"]), ("line", "x", 6))
        self.assertEqual(sorted(payload["ids"]), ["d", "e"])

    def test_gap_metric_sends_transform_updates(self):
        # d/e 都是 4x2 长条，位于 x=20、30（中心）。并集中心 x=25（总宽 4+4+gap）
        # gap=2：总长 4+4+2=10，从 25-5=20 开始 → d 左边界 20 → 原点 22；e 左边界 26 → 原点 28
        editing.arrange(self.store, {"scene": "town", "node": "g-long", "axis": "x", "metric": "gap",
                                     "spacing": 2})
        _op, payload = self.payload()
        self.assertEqual((payload["action"], payload["mode"]), ("preview", "transform"))
        patches = self.patch_by_id(payload)
        self.assertAlmostEqual(patches["d"]["position"][0], 22.0, places=3)
        self.assertAlmostEqual(patches["e"]["position"][0], 28.0, places=3)
        self.assertAlmostEqual(patches["d"]["position"][2], 0.0, places=3)

    def test_gap_metric_uses_world_aabb_widths(self):
        # a、b 在 x=0、10，各宽 4；c 在 z=10 宽 1。用 g-all 按 z 轴 gap 排：
        # 按 z 最大边排序：a(-1..1)、b(-1..1)、c(9.5..10.5)
        # 世界宽度（z 向）分别 2、2、1，gap 0：总长 5，中心 (min z -1, max z 10.5)/2 = 4.75
        # 起点 4.75-2.5=2.25 → a zmin=2.25 → 原点 z=3.25；b zmin=4.25 → 原点 5.25；c zmin=6.25 → 原点 6.75
        editing.arrange(self.store, {"scene": "town", "node": "g-all", "axis": "z", "metric": "gap", "spacing": 0})
        _op, payload = self.payload()
        patches = self.patch_by_id(payload)
        self.assertAlmostEqual(patches["a"]["position"][2], 3.25, places=3)
        self.assertAlmostEqual(patches["b"]["position"][2], 5.25, places=3)
        self.assertAlmostEqual(patches["c"]["position"][2], 6.75, places=3)

    def test_cross_edge_min_aligns_vertical_axis(self):
        # g-all 按 x 轴 gap 排，crossEdge=min：所有物件 z 最小边对齐到并集 z 最小边
        # 并集 z 最小边 = -1（a、b 的 z 范围 -1..1），c 的 z 最小边 9.5 → 要移 -10.5
        editing.arrange(self.store, {"scene": "town", "node": "g-all", "axis": "x", "metric": "gap",
                                     "spacing": 1, "crossEdge": "min"})
        _op, payload = self.payload()
        patches = self.patch_by_id(payload)
        self.assertAlmostEqual(patches["c"]["position"][2], -0.5, places=3)  # 原 10 - 10.5
        self.assertAlmostEqual(patches["a"]["position"][2], 0.0, places=3)

    def test_cross_edge_max_and_center_with_center_metric(self):
        # metric=center + crossEdge=max 也走插件计算（mode=transform）
        editing.arrange(self.store, {"scene": "town", "node": "g-long", "axis": "x", "spacing": 10,
                                     "crossEdge": "max"})
        _op, payload = self.payload()
        self.assertEqual(payload["mode"], "transform")
        patches = self.patch_by_id(payload)
        # 原始 x 位置 20、30 平均 25，间距 10 → 20、30 不变
        self.assertAlmostEqual(patches["d"]["position"][0], 20.0, places=3)
        self.assertAlmostEqual(patches["e"]["position"][0], 30.0, places=3)

    def test_check_option_for_line_and_ring(self):
        data = self.run_tool(editing.arrange, scene="town", node="g-long", axis="x", spacing=2, check=True)
        self.assertIn("check", data)
        self.assertFalse(data["check"]["passed"])
        self.sent = []
        data = self.run_tool(editing.arrange, scene="town", node="g-long", mode="ring", radius=10, check=True)
        self.assertIn("check", data)
        _op, payload = self.payload()
        self.assertEqual(payload["mode"], "ring")

    def test_gap_argument_validation(self):
        base = {"scene": "town", "node": "g-long", "axis": "x"}
        for bad in ({"metric": "gap", "spacing": -1}, {"metric": "center", "spacing": 0},
                    {"metric": "center", "spacing": 1, "crossEdge": "side"}, {"metric": "bogus", "spacing": 1}):
            with self.assertRaises(ToolError) as caught:
                editing.arrange(self.store, dict(base, **bad))
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT", bad)
        self.assertEqual(self.sent, [])


class TransformCheck(FakeControlCase):
    def test_transform_check_option(self):
        data = self.run_tool(editing.transform, scene="town", updates=[{"id": "c", "position": [0, 0, 0]}], check=True)
        self.assertIn("check", data)
        self.assertFalse(data["check"]["passed"])
        self.assertGreaterEqual(data["check"]["summary"]["overlap"], 1)

    def test_default_transform_has_no_check_field(self):
        data = self.run_tool(editing.transform, scene="town", updates=[{"id": "c", "position": [0, 0, 0]}])
        self.assertNotIn("check", data)


class CameraParams(FakeControlCase):
    def test_list_cameras_exposes_controls(self):
        data = self.run_tool(camera.list_cameras, scene="town", leaf="a")
        controls = data["controls"]
        self.assertEqual(controls["azimuth"], {"min": 0, "max": 360, "default": 45,
                                               "description": controls["azimuth"]["description"]})
        self.assertEqual((controls["elevation"]["min"], controls["elevation"]["max"], controls["elevation"]["default"]),
                         (-80, 89, 50))
        self.assertEqual((controls["zoom"]["min"], controls["zoom"]["max"], controls["zoom"]["default"]),
                         (0.25, 4, 1))

    def test_view_passes_camera_parameters(self):
        camera.view(self.store, {"scene": "town", "leaf": "a", "azimuth": 90, "elevation": 30, "zoom": 2})
        operation, payload = self.payload()
        self.assertEqual(operation, "node.capture")
        self.assertEqual((payload["azimuth"], payload["elevation"], payload["zoom"]), (90.0, 30.0, 2.0))
        self.assertEqual(payload["ids"], ["a"])
        self.assertEqual(payload["preset"], "perspective")
        # 未给参数时不传，让服务端用自己的默认值
        self.sent = []
        camera.view(self.store, {"scene": "town", "leaf": "a"})
        payload = self.payload()[1]
        for key in ("azimuth", "elevation", "zoom"):
            self.assertNotIn(key, payload)

    def test_view_validation(self):
        base = {"scene": "town", "leaf": "a"}
        for bad in ({"azimuth": 361}, {"azimuth": -1}, {"azimuth": "x"}, {"azimuth": True},
                    {"elevation": -81}, {"elevation": 90}, {"zoom": 0.2}, {"zoom": 4.1},
                    {"zoom": float("nan")}):
            with self.assertRaises(ToolError) as caught:
                camera.view(self.store, dict(base, **bad))
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT", bad)
        self.assertEqual(self.sent, [])

    def test_focus_is_same_handler_as_view(self):
        data = self.run_tool(camera.view, scene="town", node="g-long", elevation=89, zoom=0.25, azimuth=360)
        self.assertEqual(data["targetCount"], 2)
        payload = self.payload()[1]
        self.assertEqual((payload["elevation"], payload["zoom"], payload["azimuth"]), (89.0, 0.25, 360.0))


if __name__ == "__main__":
    unittest.main()
