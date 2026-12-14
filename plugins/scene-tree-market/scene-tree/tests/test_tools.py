"""原有六个工具的测试：参数校验、分页、过滤、三档叶子、重名不猜、硬上限。"""

import json
import os
import unittest

import fixtures
import protocol
import scene_tree
from tree_model import ToolError


def many_doc(count=600):
    """一个大编组里放很多物件，用来试硬上限。"""
    return {"meta": {"name": "大场景"}, "root": {"id": "root", "name": "大场景", "areas": [
        {"id": "area-1", "name": "大区", "blocks": [{"id": "block-1", "name": "大街区", "groups": [
            {"id": "group-1", "name": "小编组", "objects": [
                {"id": "obj-%04d" % index, "name": "物件%04d" % index, "ref": "models/thing-%04d" % index,
                 "transform": {"position": [index, 0, index], "rotation": [0, 0, 0], "scale": [1, 1, 1]}}
                for index in range(count)]}]}]}]}}


def large_field_doc():
    """一个区域带着很大的字段，用来试大字段的省略和点名读取。"""
    road = {"roads": [{"id": "road-%04d" % index, "points": [[index, 0, index], [index + 1, 0, index + 1]]}
                      for index in range(150)]}
    return {"meta": {"name": "大字段"}, "root": {"id": "root", "name": "大字段", "areas": [
        {"id": "area-1", "name": "枢纽区", "review": "待复核", "roadNetwork": road, "blocks": []}]}}


def rendered(tool, result):
    return protocol.render(protocol.success_body(tool, result)).encode("utf-8")


def objects_of(row):
    out = [obj["id"] for obj in row.get("objects", [])]
    for child in row.get("children", []):
        out += objects_of(child)
    return out


class ToolCase(unittest.TestCase):
    def setUp(self):
        self.workspace = fixtures.Workspace()
        self.store = scene_tree.Store(self.workspace.root)

    def tearDown(self):
        self.workspace.dispose()

    def call(self, function, **arguments):
        return function(self.store, arguments)

    def run_tool(self, function, **arguments):
        """只要业务数据，也就是响应里的 data。"""
        return self.call(function, **arguments).data

    def assertError(self, expected, function, **arguments):
        with self.assertRaises(ToolError) as caught:
            function(self.store, arguments)
        self.assertEqual(caught.exception.code, expected)
        return caught.exception


class Store(ToolCase):
    def test_scene_is_required_when_several_exist(self):
        error = self.assertError("SCENE_REQUIRED", scene_tree.tool_summary)
        self.assertEqual([entry["scene"] for entry in error.details["scenes"]], ["demo", "flat"])

    def test_single_scene_is_picked_automatically(self):
        single = os.path.join(self.workspace.root, "single")
        os.makedirs(os.path.join(single, "only"))
        fixtures.Workspace.write(os.path.join(single, "only"), fixtures.nested_doc())
        self.assertEqual(scene_tree.Store(single).load().id, "only")

    def test_default_scene_from_config(self):
        store = scene_tree.Store(self.workspace.root, "flat")
        self.assertEqual(store.load().id, "flat")

    def test_scene_id_and_lookup_errors(self):
        self.assertError("BAD_SCENE_ID", scene_tree.tool_summary, scene="../demo")
        self.assertError("BAD_SCENE_ID", scene_tree.tool_summary, scene="a/b")
        self.assertError("SCENE_NOT_FOUND", scene_tree.tool_summary, scene="nope")
        empty = self.workspace.add("empty", {})
        os.remove(os.path.join(empty, fixtures.FILE_NAME))
        self.assertError("SCENE_NOT_FOUND", scene_tree.tool_summary, scene="empty")

    def test_reload_when_file_changes(self):
        self.assertEqual(self.store.load("demo").top.name, "全城")
        doc = fixtures.nested_doc()
        doc["root"]["name"] = "改名之后的全城"
        fixtures.Workspace.write(os.path.join(self.workspace.root, "demo"), doc)
        self.assertEqual(self.store.load("demo").top.name, "改名之后的全城")

    def test_invalid_json(self):
        broken = os.path.join(self.workspace.root, "broken")
        os.makedirs(broken)
        with open(os.path.join(broken, fixtures.FILE_NAME), "w", encoding="utf-8") as handle:
            handle.write("{not json")
        self.assertError("SCENE_UNREADABLE", scene_tree.tool_summary, scene="broken")

    def test_revision_follows_the_file_content(self):
        first = self.store.load("demo").revision
        self.assertTrue(first.startswith("sha256:"))
        self.assertEqual(self.store.load("demo").revision, first)
        self.assertEqual(self.call(scene_tree.tool_summary, scene="demo").scene.revision, first)
        doc = fixtures.nested_doc()
        doc["root"]["name"] = "又改了一次名字"
        fixtures.Workspace.write(os.path.join(self.workspace.root, "demo"), doc)
        self.assertNotEqual(self.store.load("demo").revision, first)


class ListScenes(ToolCase):
    def test_lists_without_parsing(self):
        result = self.call(scene_tree.tool_list_scenes)
        self.assertEqual([row["scene"] for row in result.data["items"]], ["demo", "flat"])
        self.assertTrue(all(row["fileBytes"] > 0 for row in result.data["items"]))
        # 不读场景，所以外层的场景信息都是 null
        self.assertEqual((result.scene, result.scope, result.pagination["total"]), (None, None, 2))

    def test_name_filter_and_paging(self):
        rows = self.run_tool(scene_tree.tool_list_scenes, name="FLA")["items"]
        self.assertEqual([row["scene"] for row in rows], ["flat"])
        first = self.call(scene_tree.tool_list_scenes, limit=1)
        self.assertEqual((first.data["items"][0]["scene"], first.pagination["nextOffset"]), ("demo", 1))
        self.assertEqual(first.coverage, {"complete": False, "reasons": ["limit"]})
        second = self.call(scene_tree.tool_list_scenes, limit=1, offset=1)
        self.assertEqual((second.data["items"][0]["scene"], second.pagination["hasMore"]), ("flat", False))
        self.assertTrue(second.coverage["complete"])

    def test_name_shows_up_once_the_scene_has_been_read(self):
        self.assertNotIn("name", self.run_tool(scene_tree.tool_list_scenes, name="demo")["items"][0])
        self.store.load("demo")
        row = self.run_tool(scene_tree.tool_list_scenes, name="样例")["items"][0]
        self.assertEqual((row["scene"], row["name"]), ("demo", "样例城"))

    def test_missing_root(self):
        with self.assertRaises(ToolError) as caught:
            scene_tree.tool_list_scenes(scene_tree.Store(""), {})
        self.assertEqual(caught.exception.code, "ROOT_MISSING")


class Summary(ToolCase):
    def test_summary(self):
        result = self.run_tool(scene_tree.tool_summary, scene="demo")
        self.assertEqual(result["form"], "nested")
        self.assertEqual(result["levels"], {"scene": 1, "area": 2, "block": 3, "group": 3})
        self.assertEqual((result["objects"], result["substrate"], result["unassigned"]), (4, 1, 1))
        self.assertEqual(result["klass"], {"road": 2, "grass": 1, "prop": 1})
        self.assertEqual(result["refs"], {"distinct": 3, "omitted": 0,
                                          "top": [["models/road-1", 2], ["models/grass-1", 1], ["models/prop-1", 1]]})
        self.assertEqual((result["nameless"], result["scaled"]), (1, 1))
        self.assertEqual(result["meta"]["name"], "样例城")
        self.assertEqual(result["frame"], {"unit": "m", "up": "+Y"})
        self.assertEqual(result["capabilities"], {"klass": True, "review": True, "roadNetwork": False})
        self.assertEqual(result["bounds"], {"min": [0.0, 0.0, 0.0], "max": [30.0, 1.0, 30.0]})
        self.assertEqual([row["id"] for row in result["areas"]], ["area-a", "area-b"])
        east = result["areas"][0]
        self.assertEqual((east["blocks"], east["groups"], east["objects"]), (2, 3, 4))
        self.assertEqual((east["center"], east["klass"]), ([15.0, 15.0], {"road": 2, "grass": 1, "prop": 1}))
        self.assertEqual(result["areasOmitted"], 0)
        self.assertEqual(result["annotations"]["block"]["values"]["review"], [["待复核", 1]])
        self.assertEqual(result["annotations"]["scene"]["fields"]["source"], 1)
        self.assertEqual(result["substrateObjects"][0]["terrain"], {"heights": 9, "weightMap": "NonexNone"})

    def test_omitted_counts_and_coverage(self):
        result = self.call(scene_tree.tool_summary, scene="demo", limit=1)
        self.assertEqual((len(result.data["areas"]), result.data["areasOmitted"]), (1, 1))
        self.assertEqual(result.coverage, {"complete": False, "reasons": ["top_k"]})
        self.assertTrue(self.call(scene_tree.tool_summary, scene="demo").coverage["complete"])
        # 模型引用多于展示条数时，refs 里写明省略了多少
        self.workspace.add("many", many_doc())
        refs = self.run_tool(scene_tree.tool_summary, scene="many")["refs"]
        self.assertEqual((refs["distinct"], len(refs["top"]), refs["omitted"]), (600, 8, 592))

    def test_summary_without_klass(self):
        result = self.run_tool(scene_tree.tool_summary, scene="flat")
        self.assertIsNone(result["klass"])
        self.assertEqual(result["form"], "flat")
        self.assertNotIn("klass", result["areas"][0])


class Tree(ToolCase):
    def test_default_stops_at_blocks(self):
        result = self.run_tool(scene_tree.tool_tree, scene="demo")
        self.assertEqual([(row["depth"], row["id"]) for row in result["rows"]], [
            (0, "root"), (1, "area-a"), (2, "area-a-b-park"), (2, "area-a-b-lamp"), (1, "area-b"), (2, "area-b-b-old"),
        ])
        park = result["rows"][2]
        self.assertEqual((park["children"], park["leaves"], park["kind"]), ({"group": 2}, 3, "block"))
        self.assertEqual((park["center"], park["viewHeight"]), ([10.0, 10.0], 21.6))
        self.assertEqual(result["start"]["path"], "全城")
        self.assertNotIn("matched", result)

    def test_one_level_below_a_node(self):
        result = self.run_tool(scene_tree.tool_tree, scene="demo", parent="area-a-b-park", depth=1, geo=False)
        self.assertEqual([(row["depth"], row["id"]) for row in result["rows"]], [
            (0, "area-a-b-park"), (1, "area-a-b-park-g-road"), (1, "area-a-b-park-g-grass"),
        ])
        self.assertNotIn("viewHeight", result["rows"][0])
        self.assertEqual(result["start"]["path"], "全城 / 东区 / 公园")

    def test_depth_zero_is_the_node_itself(self):
        result = self.run_tool(scene_tree.tool_tree, scene="demo", parent="area-b", depth=0)
        self.assertEqual([row["id"] for row in result["rows"]], ["area-b"])

    def test_paging(self):
        first = self.call(scene_tree.tool_tree, scene="demo", limit=4)
        self.assertEqual((first.data["rows"][0]["id"], first.pagination), ("root", {
            "total": 6, "returned": 4, "offset": 0, "limit": 4, "hasMore": True, "nextOffset": 4}))
        self.assertEqual(first.coverage, {"complete": False, "reasons": ["limit"]})
        second = self.call(scene_tree.tool_tree, scene="demo", limit=4, offset=4)
        self.assertEqual((second.pagination["returned"], second.pagination["hasMore"]), (2, False))
        self.assertIsNone(second.pagination["nextOffset"])
        beyond = self.call(scene_tree.tool_tree, scene="demo", offset=50)
        self.assertEqual((beyond.data["rows"], beyond.pagination["hasMore"]), ([], False))
        self.assertEqual(first.scope, {"kind": "scene", "id": "root", "name": "全城"})

    def test_name_filter_keeps_ancestors(self):
        result = self.run_tool(scene_tree.tool_tree, scene="demo", depth=3, name="^路灯$", geo=False)
        self.assertEqual([row["id"] for row in result["rows"]],
                         ["root", "area-a", "area-a-b-lamp", "area-a-b-lamp-g0"])
        # 命中项不带 ancestor，被留下来的祖先才带
        self.assertEqual([row.get("ancestor") for row in result["rows"]], [True, True, None, None])
        self.assertEqual((result["matched"], result["ancestors"], result["filter"]), (2, 2, "^路灯$"))

    def test_name_filter_matches_id_too(self):
        result = self.run_tool(scene_tree.tool_tree, scene="demo", depth=3, name="PARK-G-GRASS", geo=False)
        self.assertEqual([row["id"] for row in result["rows"] if not row.get("ancestor")],
                         ["area-a-b-park-g-grass"])

    def test_fields(self):
        result = self.run_tool(scene_tree.tool_tree, scene="demo", depth=2, geo=False,
                               fields=["review", "extent", "missing"])
        rows = dict((row["id"], row) for row in result["rows"])
        self.assertEqual(rows["area-a-b-park"]["review"], "待复核")
        self.assertEqual(rows["area-a"]["extent"], [0, 0, 100, 100])
        self.assertNotIn("review", rows["area-a"])
        self.assertNotIn("missing", rows["root"])

    def test_flat_scene(self):
        result = self.run_tool(scene_tree.tool_tree, scene="flat")
        self.assertEqual([(row["depth"], row["kind"], row["id"]) for row in result["rows"]],
                         [(0, "scene", "root"), (1, "area", "g-top"), (2, "block", "g-a"), (2, "block", "g-b")])


class Expand(ToolCase):
    def test_flat_is_the_default(self):
        result = self.call(scene_tree.tool_expand, scene="demo", node="area-a-b-park")
        data = result.data
        self.assertEqual((data["leafTotal"], data["leafShown"], data["leaves"], data["format"]), (3, 3, "compact", "flat"))
        self.assertEqual(data["klassCounts"], {"road": 2, "grass": 1})
        self.assertEqual(data["node"]["path"], "全城 / 东区 / 公园")
        self.assertEqual(data["items"][0], {"id": "road-1", "name": "路面一", "klass": "road",
                                           "position": [0.0, 0.0, 0.0], "group": "area-a-b-park-g-road",
                                           "path": "全城 / 东区 / 公园 / 道路"})
        self.assertEqual([item["id"] for item in data["items"]], ["road-1", "road-2", "grass-1"])
        self.assertEqual(result.scope, {"kind": "block", "id": "area-a-b-park", "name": "公园"})
        self.assertTrue(result.coverage["complete"])
        # flat 行是拷贝，不能把 group、path 写回场景里的物件
        leaf = self.store.load("demo").by_id["area-a-b-park-g-road"][0].leaves[0]
        self.assertNotIn("group", leaf)

    def test_tree_format_keeps_nesting(self):
        data = self.run_tool(scene_tree.tool_expand, scene="demo", node="area-a-b-park", format="tree", leaves="name")
        tree = data["tree"]
        self.assertEqual((tree["kind"], tree["leaves"], tree["id"]), ("block", 3, "area-a-b-park"))
        road = tree["children"][0]
        self.assertEqual(road["id"], "area-a-b-park-g-road")
        self.assertNotIn("children", road)
        self.assertEqual(road["objects"], [{"id": "road-1", "name": "路面一"}, {"id": "road-2", "name": "road-2"}])

    def test_paging_neither_loses_nor_repeats(self):
        seen, offset = [], 0
        while True:
            result = self.call(scene_tree.tool_expand, scene="demo", node="root", leaves="name", limit=2, offset=offset)
            seen += [item["id"] for item in result.data["items"]]
            if not result.pagination["hasMore"]:
                break
            self.assertEqual(result.pagination["nextOffset"], offset + result.pagination["returned"])
            offset = result.pagination["nextOffset"]
        self.assertEqual(seen, ["road-1", "road-2", "grass-1", "lamp-1"])

    def test_tree_and_flat_hold_the_same_objects(self):
        flat = self.run_tool(scene_tree.tool_expand, scene="demo", node="area-a", limit=2, offset=1)["items"]
        tree = self.run_tool(scene_tree.tool_expand, scene="demo", node="area-a", format="tree", limit=2, offset=1)["tree"]
        self.assertEqual([item["id"] for item in flat], objects_of(tree))
        self.assertEqual([child["id"] for child in tree["children"]], ["area-a-b-park"])

    def test_full_tier_adds_group_and_path(self):
        raw = fixtures.nested_doc()["root"]["areas"][0]["blocks"][0]["groups"][0]["objects"][0]
        full = self.run_tool(scene_tree.tool_expand, scene="demo", node="area-a-b-park-g-road", leaves="full")["items"][0]
        self.assertEqual(dict((key, value) for key, value in full.items() if key not in ("group", "path")), raw)
        self.assertEqual(full["group"], "area-a-b-park-g-road")

    def test_klass_and_filter(self):
        by_klass = self.run_tool(scene_tree.tool_expand, scene="demo", node="area-a", klass="grass")
        self.assertEqual((by_klass["leafTotal"], by_klass["leafShown"], by_klass["klassValues"]),
                         (4, 1, ["road", "grass", "prop"]))
        self.assertEqual([item["id"] for item in by_klass["items"]], ["grass-1"])
        by_filter = self.run_tool(scene_tree.tool_expand, scene="demo", node="area-a",
                                  filter={"ref": {"eq": "models/road-1"}})
        self.assertEqual([item["id"] for item in by_filter["items"]], ["road-1", "road-2"])
        nothing = self.run_tool(scene_tree.tool_expand, scene="demo", node="area-b", klass="road")
        self.assertEqual((nothing["leafShown"], nothing["items"]), (0, []))

    def test_fields_and_dry_run(self):
        data = self.run_tool(scene_tree.tool_expand, scene="demo", node="area-a-b-park-g-road", fields=["ref"])
        self.assertEqual(data["items"][0]["ref"], "models/road-1")
        result = self.call(scene_tree.tool_expand, scene="demo", node="root", dryRun=True)
        self.assertEqual((result.data["rows"], result.data["fits"]), (4, True))
        self.assertNotIn("items", result.data)
        self.assertIsNone(result.pagination)

    def test_klass_on_scene_without_klass(self):
        self.assertError("KLASS_MISSING", scene_tree.tool_expand, scene="flat", node="g-top", klass="road")

    def test_hard_cap_cuts_the_page_instead_of_truncating_json(self):
        self.workspace.add("many", many_doc())
        result = self.call(scene_tree.tool_expand, scene="many", node="root", leaves="full", limit=500)
        page = result.pagination
        self.assertEqual((page["total"], page["limit"], page["offset"]), (600, 500, 0))
        self.assertLess(page["returned"], 500)
        self.assertEqual(page["nextOffset"], page["returned"])
        self.assertEqual(result.coverage, {"complete": False, "reasons": ["limit", "byte_budget"]})
        self.assertLessEqual(len(rendered("expand", result)), protocol.MAX_BYTES)


class NodeAndWhere(ToolCase):
    def test_node_fields(self):
        result = self.call(scene_tree.tool_node, scene="demo", node="area-a-b-park")
        self.assertEqual(result.data["fields"], {
            "id": "area-a-b-park", "name": "公园", "type": "Block", "status": "coarse",
            "review": "待复核", "objectCount": 3, "groups": "<2 项>",
        })
        self.assertEqual((result.data["children"], result.data["leaves"]), ({"group": 2}, 3))
        self.assertIn("viewHeight", result.data["geo"])
        self.assertEqual((result.data["clipped"], result.data["omitted"]), ([], []))
        self.assertEqual([entry["code"] for entry in result.warnings], ["UNVERIFIED_ANNOTATION"])
        self.assertEqual(result.scope["id"], "area-a-b-park")

    def test_long_field_is_clipped_and_named(self):
        result = self.call(scene_tree.tool_node, scene="demo", node="area-a-b-lamp", width=30)
        note = result.data["fields"]["note"]
        self.assertTrue(note.startswith('"这是一个'), note)
        self.assertIn("…(共 ", note)
        self.assertEqual((result.data["clipped"], result.coverage["reasons"]), (["note"], ["field_clipped"]))
        self.assertEqual([entry["code"] for entry in result.warnings], ["FIELD_CLIPPED"])

    def test_large_field_is_summarized_until_asked_for(self):
        doc = large_field_doc()
        road = doc["root"]["areas"][0]["roadNetwork"]
        self.workspace.add("big", doc)
        result = self.call(scene_tree.tool_node, scene="big", node="area-1")
        chars = len(json.dumps(road, ensure_ascii=False))
        self.assertEqual(result.data["fields"]["roadNetwork"],
                         {"type": "object", "omitted": True, "reason": "large_field", "chars": chars, "count": 1})
        self.assertEqual((result.data["omitted"], result.coverage["reasons"]), (["roadNetwork"], ["large_field"]))
        self.assertEqual([entry["code"] for entry in result.warnings],
                         ["UNVERIFIED_ANNOTATION", "LARGE_FIELD_OMITTED"])
        asked = self.call(scene_tree.tool_node, scene="big", node="area-1", fields=["roadNetwork"])
        self.assertEqual(asked.data["fields"], {"roadNetwork": road})
        self.assertEqual([entry["code"] for entry in asked.warnings], ["UNVERIFIED_ANNOTATION", "CANDIDATE_DATA"])
        self.assertTrue(asked.coverage["complete"])

    def test_unknown_field_is_an_error(self):
        error = self.assertError("FIELD_NOT_FOUND", scene_tree.tool_node, scene="demo", node="area-a", fields=["review"])
        self.assertEqual(error.details["fields"], ["review"])

    def test_where(self):
        by_id = self.call(scene_tree.tool_where, scene="demo", leaf="road-1")
        found = by_id.data["found"][0]
        self.assertEqual(by_id.data["matchedBy"], "id")
        self.assertEqual((found["in"], found["node"]["path"], found["leaf"]["ref"]),
                         ("tree", "全城 / 东区 / 公园 / 道路", "models/road-1"))
        self.assertEqual(found["leaf"]["position"], [0.0, 0.0, 0.0])
        self.assertEqual(found["pathIds"], ["root", "area-a", "area-a-b-park", "area-a-b-park-g-road"])
        self.assertEqual(by_id.scope["id"], "area-a-b-park-g-road")
        self.assertEqual(self.run_tool(scene_tree.tool_where, scene="demo", leaf="路灯一")["matchedBy"], "name")
        self.assertEqual(self.run_tool(scene_tree.tool_where, scene="demo", leaf="loose-1")["found"][0]["in"], "unassigned")
        substrate = self.run_tool(scene_tree.tool_where, scene="demo", leaf="terrain-1")["found"][0]
        self.assertEqual((substrate["in"], "node" in substrate), ("substrate", False))
        self.assertError("LEAF_NOT_FOUND", scene_tree.tool_where, scene="demo", leaf="nope")
        self.assertError("LEAF_REQUIRED", scene_tree.tool_where, scene="demo")

    def test_where_pages_through_same_named_objects(self):
        doc = many_doc(5)
        for obj in doc["root"]["areas"][0]["blocks"][0]["groups"][0]["objects"]:
            obj["name"] = "同名物件"
        self.workspace.add("twins", doc)
        first = self.call(scene_tree.tool_where, scene="twins", leaf="同名物件", limit=3)
        self.assertEqual((first.data["matchedBy"], first.pagination["total"], first.pagination["returned"]), ("name", 5, 3))
        self.assertIsNone(first.scope)
        second = self.call(scene_tree.tool_where, scene="twins", leaf="同名物件", limit=3, offset=3)
        self.assertEqual([row["leaf"]["id"] for row in second.data["found"]], ["obj-0003", "obj-0004"])

    def test_ambiguous_name_is_not_guessed(self):
        error = self.assertError("NODE_AMBIGUOUS", scene_tree.tool_expand, scene="demo", node="路灯")
        self.assertEqual([entry["id"] for entry in error.details["candidates"]],
                         ["area-a-b-lamp", "area-a-b-lamp-g0"])
        self.assertError("NODE_NOT_FOUND", scene_tree.tool_expand, scene="demo", node="nope")
        self.assertError("NODE_REQUIRED", scene_tree.tool_expand, scene="demo", node="  ")


class Arguments(ToolCase):
    def test_missing_arguments_object_is_accepted(self):
        # 调用方不带 arguments 时，每个工具都要能按默认参数工作，不能崩成内部错误
        with self.assertRaises(ToolError) as caught:
            scene_tree.tool_summary(self.store, None)
        self.assertEqual(caught.exception.code, "SCENE_REQUIRED")
        store = scene_tree.Store(self.workspace.root, "demo")
        self.assertEqual(scene_tree.tool_summary(store, None).data["form"], "nested")
        self.assertEqual(len(scene_tree.tool_tree(store, None).data["rows"]), 6)
        with self.assertRaises(ToolError) as caught:
            scene_tree.tool_expand(store, None)
        self.assertEqual(caught.exception.code, "NODE_REQUIRED")
        self.assertEqual(scene_tree.tool_list_scenes(store, None).pagination["total"], 2)

    def test_argument_errors(self):
        self.assertError("INVALID_ARGUMENT", scene_tree.tool_tree, scene="demo", bogus=1)
        self.assertError("INVALID_ARGUMENT", scene_tree.tool_tree, scene="demo", depth="2")
        self.assertError("INVALID_ARGUMENT", scene_tree.tool_tree, scene="demo", limit=0)
        self.assertError("INVALID_ARGUMENT", scene_tree.tool_tree, scene="demo", geo="yes")
        self.assertError("INVALID_ARGUMENT", scene_tree.tool_tree, scene="demo", fields="review")
        self.assertError("BAD_REGEX", scene_tree.tool_tree, scene="demo", name="(")
        self.assertError("INVALID_ARGUMENT", scene_tree.tool_expand, scene="demo", node="root", leaves="huge")
        self.assertError("INVALID_ARGUMENT", scene_tree.tool_expand, scene="demo", node="root", format="round")


class Render(unittest.TestCase):
    def test_bytes_come_first_and_match(self):
        for obj in ({"scene": "样例", "rows": [1, 2]}, {"bytes": 0, "protocol": "scene-tree/2.0", "data": "样例"}):
            text = protocol.render(obj)
            self.assertTrue(text.startswith('{"bytes":'))
            self.assertEqual(text.count('"bytes"'), 1)
            self.assertEqual(json.loads(text)["bytes"], len(text.encode("utf-8")))

    def test_head_tail(self):
        text = "".join("第%d行\n" % index for index in range(5000))
        shown, truncated = protocol.head_tail(text, 1000)
        self.assertTrue(truncated)
        self.assertTrue(shown.startswith("第0行\n"))
        self.assertTrue(shown.endswith("第4999行\n"))
        self.assertLessEqual(len(shown.encode("utf-8")), 1000 + 80)
        self.assertEqual(protocol.head_tail("短", 100), ("短", False))

    def test_clip_keeps_characters_whole(self):
        shown = protocol.clip_text("中文中文", 7)
        self.assertEqual((shown, len(shown.encode("utf-8"))), ("中文", 6))


if __name__ == "__main__":
    unittest.main()
