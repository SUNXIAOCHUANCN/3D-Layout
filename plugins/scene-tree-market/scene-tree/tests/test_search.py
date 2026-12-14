"""新工具的测试：场景版本核对、search、aggregate、batch、select。"""

import os
import unittest

import fixtures
import scene_tree
import search
import selection
from test_tools import ToolCase


class Revision(ToolCase):
    """所有读具体场景的工具都认 expectedRevision。"""

    CALLS = (
        (scene_tree.tool_summary, {}), (scene_tree.tool_tree, {}), (scene_tree.tool_node, {"node": "root"}),
        (scene_tree.tool_expand, {"node": "root"}), (scene_tree.tool_where, {"leaf": "road-1"}),
        (search.tool_search, {}), (search.tool_aggregate, {"metric": "count"}),
        (scene_tree.tool_batch, {"nodes": ["root"]}), (selection.tool_select, {}),
        (scene_tree.tool_query, {"code": "print(1)"}),
    )

    def test_matching_revision_is_accepted(self):
        current = self.store.load("demo").revision
        for function, arguments in self.CALLS[:-1]:
            result = self.call(function, scene="demo", expectedRevision=current, **arguments)
            self.assertEqual(result.scene.revision, current)

    def test_stale_revision_is_rejected(self):
        for function, arguments in self.CALLS:
            error = self.assertError("SCENE_CHANGED", function, scene="demo", expectedRevision="sha256:old", **arguments)
            self.assertEqual((error.details["expected"], error.details["actual"]),
                             ("sha256:old", self.store.load("demo").revision))


class Search(ToolCase):
    def hits(self, **arguments):
        return [(item["kind"], item["id"])
                for item in self.run_tool(search.tool_search, scene="demo", **arguments)["items"]]

    def test_text_across_levels(self):
        self.assertEqual(self.hits(text="机场"), [])  # 没有命中是正常结果
        self.assertEqual(self.hits(text="路灯"), [("block", "area-a-b-lamp"), ("group", "area-a-b-lamp-g0"),
                                                ("object", "lamp-1")])
        self.assertEqual(self.hits(text="路灯", match="exact"), [("block", "area-a-b-lamp"), ("group", "area-a-b-lamp-g0")])
        self.assertEqual(self.hits(text="^road", match="regex", kinds=["object"]), [("object", "road-1"), ("object", "road-2")])
        self.assertEqual(self.hits(text="park", kinds=["block", "group"]),
                         [("block", "area-a-b-park"), ("group", "area-a-b-park-g-road"), ("group", "area-a-b-park-g-grass")])
        self.assertError("BAD_REGEX", search.tool_search, scene="demo", text="(", match="regex")
        self.assertError("INVALID_ARGUMENT", search.tool_search, scene="demo", kinds=["widget"])

    def test_ref_klass_and_scope(self):
        self.assertEqual(self.hits(ref="models/road-1"), [("object", "road-1"), ("object", "road-2")])
        self.assertEqual(self.hits(klass="grass"), [("object", "grass-1")])
        self.assertEqual(self.hits(text="road", scope="area-a-b-park"),
                         [("group", "area-a-b-park-g-road"), ("object", "road-1"), ("object", "road-2")])
        self.assertError("KLASS_MISSING", search.tool_search, scene="flat", klass="road")
        self.assertError("NODE_AMBIGUOUS", search.tool_search, scene="demo", scope="路灯")

    def test_filter(self):
        blocks = {"kinds": ["block"]}
        self.assertEqual(self.hits(filter={"review": "待复核"}, **blocks), [("block", "area-a-b-park")])
        # 调用方给不出对象参数时，也接受一段 JSON 文本
        self.assertEqual(self.hits(filter='{"review": "待复核"}', **blocks), [("block", "area-a-b-park")])
        self.assertError("INVALID_FILTER", search.tool_search, scene="demo", filter="{not json")
        self.assertEqual(self.hits(filter={"review": {"exists": False}}, **blocks),
                         [("block", "area-a-b-lamp"), ("block", "area-b-b-old")])
        # 缺字段不等于"不等于"
        self.assertEqual(self.hits(filter={"review": {"ne": "待复核"}}, **blocks), [])
        self.assertEqual(self.hits(filter={"objectCount": {"gte": 3}}, **blocks), [("block", "area-a-b-park")])
        self.assertEqual(self.hits(filter={"id": {"in": ["road-1", "grass-1"]}}), [("object", "road-1"), ("object", "grass-1")])
        self.assertEqual(self.hits(filter={"id": {"contains": "PARK"}}),
                         [("block", "area-a-b-park"), ("group", "area-a-b-park-g-road"), ("group", "area-a-b-park-g-grass")])
        # 按位置得出的字段：条件里写上级节点的 id
        self.assertEqual(self.hits(kinds=["object"], filter={"block": "area-a-b-park"}),
                         [("object", "road-1"), ("object", "road-2"), ("object", "grass-1")])
        self.assertEqual(self.hits(kinds=["object"], filter={"area": {"in": ["area-b"]}}), [])
        for bad in ({"review": {"like": "x"}}, {"review": {"exists": "yes"}}, {"id": {"in": "road-1"}}, [1]):
            self.assertError("INVALID_FILTER", search.tool_search, scene="demo", filter=bad)

    def test_fields_and_paging(self):
        data = self.run_tool(search.tool_search, scene="demo", kinds=["object"], fields=["ref", "position"], limit=2)
        self.assertEqual(data["items"][0], {"kind": "object", "id": "road-1", "name": "路面一",
                                           "path": "全城 / 东区 / 公园 / 道路", "ref": "models/road-1",
                                           "position": [0.0, 0.0, 0.0]})
        self.assertEqual(data["criteria"], {"kinds": ["object"]})
        result = self.call(search.tool_search, scene="demo", kinds=["object"], limit=3)
        self.assertEqual((result.pagination["total"], result.pagination["returned"], result.pagination["nextOffset"]),
                         (4, 3, 3))
        self.assertEqual(result.coverage, {"complete": False, "reasons": ["limit"]})

    def test_dry_run(self):
        result = self.call(search.tool_search, scene="demo", dryRun=True)
        self.assertEqual((result.data["rows"], result.data["fits"]), (13, True))
        self.assertNotIn("items", result.data)
        self.assertIsNone(result.pagination)


class Aggregate(ToolCase):
    def test_distinct_and_count(self):
        result = self.call(search.tool_aggregate, scene="demo", metric="distinct", field="ref")
        self.assertEqual(result.data, {"metric": "distinct", "field": "ref", "scanned": 13, "missing": 9, "value": 3})
        self.assertEqual([entry["code"] for entry in result.warnings], ["MISSING_VALUES"])
        self.assertIsNone(result.pagination)
        # 只统计布置物件时没有缺失
        self.assertEqual(self.run_tool(search.tool_aggregate, scene="demo", kind="object", metric="distinct", field="ref"),
                         {"metric": "distinct", "field": "ref", "scanned": 4, "missing": 0,
                          "criteria": {"kind": "object"}, "value": 3})
        self.assertEqual(self.run_tool(search.tool_aggregate, scene="demo", kind="object", metric="count"),
                         {"metric": "count", "field": None, "scanned": 4, "criteria": {"kind": "object"}, "value": 4})

    def test_grouping(self):
        data = self.run_tool(search.tool_aggregate, scene="demo", kind="object", groupBy="block", metric="count")
        self.assertEqual(data["items"], [{"key": "area-a-b-park", "name": "公园", "value": 3},
                                         {"key": "area-a-b-lamp", "name": "路灯", "value": 1}])
        # 没有这个字段的归到键为 null 的一组；默认按统计值从大到小
        data = self.run_tool(search.tool_aggregate, scene="demo", groupBy="status", metric="count")
        self.assertEqual(data["items"], [{"key": None, "value": 8}, {"key": "coarse", "value": 5}])
        data = self.run_tool(search.tool_aggregate, scene="demo", groupBy="review", metric="count")
        self.assertEqual(data["items"], [{"key": None, "value": 12}, {"key": "待复核", "value": 1}])
        data = self.run_tool(search.tool_aggregate, scene="demo", kind="block", metric="count",
                             filter={"review": "待复核"})
        self.assertEqual((data["value"], data["scanned"]), (1, 1))

    def test_numeric_metrics_skip_missing_values(self):
        for metric, value in (("sum", 3), ("max", 3), ("avg", 3.0), ("missing", 2)):
            data = self.run_tool(search.tool_aggregate, scene="demo", kind="block", metric=metric, field="objectCount")
            self.assertEqual((data["value"], data["missing"]), (value, 2), metric)

    def test_order_and_paging_apply_after_aggregating(self):
        result = self.call(search.tool_aggregate, scene="demo", groupBy="kind", metric="count", order="asc", limit=2)
        self.assertEqual(result.data["items"], [{"key": "scene", "value": 1}, {"key": "area", "value": 2}])
        self.assertEqual((result.pagination["total"], result.pagination["nextOffset"]), (5, 2))
        self.assertEqual(result.coverage, {"complete": False, "reasons": ["limit"]})

    def test_arguments(self):
        self.assertError("INVALID_ARGUMENT", search.tool_aggregate, scene="demo")
        self.assertError("INVALID_ARGUMENT", search.tool_aggregate, scene="demo", metric="distinct")
        self.assertError("INVALID_ARGUMENT", search.tool_aggregate, scene="demo", metric="count", field="ref")
        self.assertError("INVALID_ARGUMENT", search.tool_aggregate, scene="demo", metric="median")
        self.assertError("INVALID_ARGUMENT", search.tool_aggregate, scene="demo", metric="count", kind="widget")


class Batch(ToolCase):
    def test_keeps_input_order_and_reports_failures_per_item(self):
        result = self.call(scene_tree.tool_batch, scene="demo", nodes=["area-b", "nope", "area-a"],
                           fields=["status", "extent"])
        items = result.data["items"]
        self.assertEqual([item["input"] for item in items], ["area-b", "nope", "area-a"])
        self.assertEqual(items[0]["fields"], {"status": "coarse", "extent": [200, 0, 300, 300]})
        self.assertEqual(items[1], {"input": "nope", "error": {"code": "NODE_NOT_FOUND", "message": "找不到节点：nope"}})
        self.assertEqual((result.data["failed"], result.coverage), (1, {"complete": False, "reasons": ["partial_failure"]}))
        self.assertIsNone(result.pagination)

    def test_limits(self):
        self.assertError("INVALID_ARGUMENT", scene_tree.tool_batch, scene="demo", nodes=[])
        self.assertError("INVALID_ARGUMENT", scene_tree.tool_batch, scene="demo", nodes=["a"] * 51)

    def test_missing_field_is_listed_not_failed(self):
        # 各层节点的标注不一样：没有所要求的字段不算这一项失败
        result = self.call(scene_tree.tool_batch, scene="demo", nodes=["area-a", "area-a-b-park"], fields=["review"])
        items = result.data["items"]
        self.assertEqual((items[0]["missing"], "missing" in items[1], result.data["failed"]), (["review"], False, 0))
        self.assertEqual(items[1]["fields"], {"review": "待复核"})
        # 公园街区的标注没复核过，照常提醒
        self.assertEqual([entry["code"] for entry in result.warnings], ["MISSING_VALUES", "UNVERIFIED_ANNOTATION"])
        self.assertTrue(result.coverage["complete"])


class Select(ToolCase):
    def test_selection_feeds_search_and_aggregate(self):
        chosen = self.run_tool(selection.tool_select, scene="demo", klass="road")
        self.assertEqual((chosen["count"], chosen["sample"], chosen["criteria"]),
                         (2, ["road-1", "road-2"], {"klass": "road"}))
        listed = self.run_tool(search.tool_search, selection=chosen["selectionId"])
        self.assertEqual([item["id"] for item in listed["items"]], ["road-1", "road-2"])
        self.assertEqual(listed["criteria"]["selection"], chosen["selectionId"])
        counted = self.run_tool(search.tool_aggregate, selection=chosen["selectionId"], metric="distinct", field="ref")
        self.assertEqual((counted["scanned"], counted["value"]), (2, 1))

    def test_selection_rules(self):
        self.assertError("SELECTION_EXPIRED", search.tool_search, selection="sel-0000-nope")
        chosen = self.run_tool(selection.tool_select, scene="demo", klass="road")
        self.assertError("INVALID_ARGUMENT", search.tool_search, selection=chosen["selectionId"], text="x")
        self.assertError("INVALID_ARGUMENT", search.tool_search, scene="flat", selection=chosen["selectionId"])
        self.assertError("INVALID_ARGUMENT", selection.tool_select, scene="demo", limit=5)

    def test_selection_dies_with_the_scene(self):
        chosen = self.run_tool(selection.tool_select, scene="demo", klass="road")
        doc = fixtures.nested_doc()
        doc["root"]["name"] = "存下结果集之后改的"
        fixtures.Workspace.write(os.path.join(self.workspace.root, "demo"), doc)
        self.assertError("SELECTION_EXPIRED", search.tool_search, selection=chosen["selectionId"])


if __name__ == "__main__":
    unittest.main()
