"""编辑类工具的参数校验测试：arrange（线形/环形）、centers、transform。用假 control 拦截发往编辑器的请求。"""

import unittest

import editing
import fixtures
import scene_tree
from test_tools import ToolCase
from tree_model import ToolError


class Editing(ToolCase):
    def setUp(self):
        ToolCase.setUp(self)
        self.sent = []
        self.real = editing.control

        def fake(store, scene, operation, payload, write=False):
            self.sent.append((operation, payload))
            return {"planId": "p", "count": 1, "updates": []}

        editing.control = fake

    def tearDown(self):
        editing.control = self.real
        ToolCase.tearDown(self)

    def payload(self):
        self.assertEqual(len(self.sent), 1)
        return self.sent[0]

    def test_line_arrange_defaults_to_line_mode(self):
        editing.arrange(self.store, {"scene": "demo", "node": "area-a-b-park-g-road", "axis": "x", "spacing": 4})
        operation, payload = self.payload()
        self.assertEqual(operation, "node.edit")
        self.assertEqual((payload["action"], payload["mode"], payload["axis"], payload["spacing"]),
                         ("preview", "line", "x", 4))
        self.assertEqual(sorted(payload["ids"]), ["road-1", "road-2"])

    def test_ring_arrange(self):
        editing.arrange(self.store, {"scene": "demo", "node": "area-a-b-park-g-road", "mode": "ring",
                                     "radius": 10, "center": [1, 2], "startAngle": 30, "sweep": 180})
        _operation, payload = self.payload()
        self.assertEqual((payload["action"], payload["mode"], payload["radius"], payload["center"],
                          payload["startAngle"], payload["sweep"]),
                         ("preview", "ring", 10.0, [1.0, 2.0], 30.0, 180.0))
        self.assertEqual(len(payload["ids"]), 2)

    def test_ring_validation(self):
        base = {"scene": "demo", "node": "area-a-b-park-g-road", "mode": "ring"}
        for bad in ({"radius": 0}, {"radius": -1}, {"radius": 10000.5}, {"radius": 5, "sweep": 0},
                    {"radius": 5, "sweep": 361}, {"radius": 5, "center": [1]}, {"radius": 5, "center": [1, "a"]}):
            with self.assertRaises(ToolError) as caught:
                editing.arrange(self.store, dict(base, **bad))
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT", bad)
        self.assertEqual(self.sent, [])

    def test_centers_returns_positions_and_centroid(self):
        result = editing.centers(self.store, {"scene": "demo", "node": "area-a-b-park-g-road"})
        self.assertEqual(result.data["count"], 2)
        self.assertEqual([item["position"] for item in result.data["items"]], [[0.0, 0.0, 0.0], [10.0, 0.0, 10.0]])
        self.assertEqual(result.data["centroid"], [5.0, 0.0, 5.0])
        self.assertIn("base-center", result.data["note"])

    def test_transform_updates_only_given_components(self):
        editing.transform(self.store, {"scene": "demo", "updates": [
            {"id": "road-1", "rotation": [0, 90, 0]},
            {"id": "road-2", "position": [1, 2, 3], "scale": [2, 2, 2]},
        ]})
        _operation, payload = self.payload()
        self.assertEqual((payload["action"], payload["mode"]), ("preview", "transform"))
        self.assertEqual(payload["updates"], [
            {"id": "road-1", "rotation": [0.0, 90.0, 0.0]},
            {"id": "road-2", "position": [1.0, 2.0, 3.0], "scale": [2.0, 2.0, 2.0]},
        ])

    def test_transform_uniform_patch_from_selection(self):
        editing.transform(self.store, {"scene": "demo", "node": "area-a-b-park-g-road", "position": [1, 2, 3]})
        _operation, payload = self.payload()
        self.assertEqual([entry for entry in payload["updates"]],
                         [{"position": [1.0, 2.0, 3.0], "id": "road-1"},
                          {"position": [1.0, 2.0, 3.0], "id": "road-2"}])

    def test_transform_validation(self):
        cases = (
            {"scene": "demo", "updates": []},
            {"scene": "demo", "updates": [{"id": "road-1"}]},
            {"scene": "demo", "updates": [{"id": "road-1", "position": [1, 2]}]},
            {"scene": "demo", "updates": [{"id": "road-1", "scale": [1, 0, 1]}]},
            {"scene": "demo", "updates": [{"id": "road-1", "rotation": [0, 1, 0]}, {"id": "road-1", "scale": [1, 1, 1]}]},
            {"scene": "demo", "updates": [{"id": "road-1", "bogus": 1}]},
            {"scene": "demo", "node": "area-a-b-park-g-road"},
        )
        for arguments in cases:
            with self.assertRaises(ToolError) as caught:
                editing.transform(self.store, arguments)
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT", arguments)
        self.assertEqual(self.sent, [])


if __name__ == "__main__":
    unittest.main()
