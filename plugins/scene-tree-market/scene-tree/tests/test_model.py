"""tree_model 的单元测试：两种形态的建树、路径、投影、范围。"""

import copy
import unittest

import fixtures
from tree_model import (
    LEAF_COMPACT,
    LEAF_FULL,
    LEAF_NAME,
    all_leaves,
    build,
    build_document,
    build_legacy,
    geo_of,
    is_nested,
    klass,
    position,
    project_leaf,
    scene_root,
    substrate_objects,
    unassigned_objects,
)


def find(nodes, node_id):
    return [node for node in nodes if node.id == node_id][0]


class BuildNested(unittest.TestCase):
    def setUp(self):
        self.doc = fixtures.nested_doc()
        self.nodes, self.top = build_document(self.doc)

    def test_kinds_follow_container_fields(self):
        self.assertEqual(self.top.kind, "scene")
        self.assertEqual([child.kind for child in self.top.children], ["area", "area"])
        east = find(self.nodes, "area-a")
        self.assertEqual([child.kind for child in east.children], ["block", "block"])
        group = find(self.nodes, "area-a-b-park-g-road")
        self.assertEqual(group.kind, "group")
        self.assertEqual(group.depth, 3)
        self.assertEqual(len(group.leaves), 2)

    def test_totals_roll_up(self):
        self.assertEqual(self.top.total, 4)
        self.assertEqual(find(self.nodes, "area-a").total, 4)
        self.assertEqual(find(self.nodes, "area-b").total, 0)
        self.assertEqual(find(self.nodes, "area-a-b-park-g-road").total, 2)

    def test_preorder_and_path(self):
        self.assertEqual([node.id for node in self.nodes][:3], ["root", "area-a", "area-a-b-park"])
        road = find(self.nodes, "area-a-b-park-g-road")
        self.assertEqual(road.path(), "全城 / 东区 / 公园 / 道路")
        chain = find(self.nodes, "area-a-b-lamp-g0").chain()
        self.assertEqual([node.id for node in chain], ["root", "area-a", "area-a-b-lamp"])
        self.assertEqual(road.all_leaves(), road.leaves)
        self.assertEqual(len(find(self.nodes, "area-a").all_leaves()), 4)

    def test_substrate_and_unassigned_stay_out_of_tree(self):
        tree = scene_root(self.doc)
        self.assertEqual([obj["id"] for obj in substrate_objects(tree)], ["terrain-1"])
        self.assertEqual([obj["id"] for obj in unassigned_objects(self.nodes)], ["loose-1"])
        self.assertEqual(len(all_leaves(self.nodes)), 4)

    def test_document_is_not_modified(self):
        before = copy.deepcopy(self.doc)
        build_document(self.doc)
        self.assertEqual(self.doc, before)

    def test_root_without_id_gets_placeholder(self):
        nodes, top = build({"name": "无名", "areas": []})
        self.assertEqual((top.id, top.name, len(nodes)), ("root", "无名", 1))


class BuildLegacy(unittest.TestCase):
    def setUp(self):
        self.doc = fixtures.flat_doc()
        self.nodes, self.top = build_document(self.doc)

    def test_groups_nest_by_parent_id(self):
        self.assertFalse(is_nested(self.doc))
        self.assertEqual([child.id for child in self.top.children], ["g-top"])
        self.assertEqual(find(self.nodes, "g-top").kind, "area")
        block = find(self.nodes, "g-a")
        self.assertEqual((block.kind, block.depth), ("block", 2))
        self.assertEqual([leaf["id"] for leaf in block.leaves], ["tree-1", "tree-2"])
        self.assertEqual(self.top.total, 3)

    def test_orphan_goes_to_root(self):
        self.assertEqual([leaf["id"] for leaf in self.top.leaves], ["orphan"])

    def test_parent_cycle_does_not_hang(self):
        doc = {"assets": [
            {"id": "x", "group": True, "parentId": "y"},
            {"id": "y", "group": True, "parentId": "x"},
        ]}
        nodes, _top = build_legacy(doc)
        self.assertEqual(sorted(node.depth for node in nodes if node.id in ("x", "y")), [1, 2])


class Leaves(unittest.TestCase):
    def test_position_and_klass(self):
        self.assertEqual(position({"transform": {"position": [1, 2, 3]}}), [1.0, 2.0, 3.0])
        self.assertIsNone(position({"transform": {"position": [1, 2]}}))
        self.assertIsNone(position({"transform": "bad"}))
        self.assertIsNone(position({"position": [1, 2, 3]}))
        self.assertIsNone(position({}))
        self.assertEqual(klass({"klass": "road"}), "road")
        self.assertIsNone(klass({}))

    def test_geo(self):
        leaves = [{"transform": {"position": [0, 0, 0]}}, {"transform": {"position": [10, 0, 20]}}]
        self.assertEqual(geo_of(leaves), {"center": [5.0, 10.0], "viewHeight": 21.6})
        self.assertIsNone(geo_of([{}]))
        self.assertIsNone(geo_of([]))

    def test_three_tiers(self):
        leaf = {"id": "a", "name": "甲", "klass": "road", "ref": "models/road",
                "transform": {"position": [1.23456, 0, -2]}}
        self.assertEqual(project_leaf(leaf, LEAF_FULL), leaf)
        self.assertEqual(project_leaf(leaf, LEAF_NAME), {"id": "a", "name": "甲"})
        self.assertEqual(project_leaf(leaf, LEAF_COMPACT),
                         {"id": "a", "name": "甲", "klass": "road", "position": [1.23, 0.0, -2.0]})

    def test_nameless_leaf_falls_back_to_id(self):
        leaf = {"id": "b", "transform": {"position": [0, 0, 0]}}
        self.assertEqual(project_leaf(leaf, LEAF_NAME), {"id": "b", "name": "b"})
        self.assertEqual(project_leaf(leaf, LEAF_COMPACT), {"id": "b", "name": "b", "position": [0.0, 0.0, 0.0]})


if __name__ == "__main__":
    unittest.main()
