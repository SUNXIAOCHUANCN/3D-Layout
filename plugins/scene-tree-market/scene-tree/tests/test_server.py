"""端到端：用子进程起服务器，按 MCP 的 stdio 协议对话。"""

import json
import os
import subprocess
import sys
import unittest

import fixtures
import geomfix
import scene_tree

SERVER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "mcp", "server.py")
INITIALIZE = {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "0"}}
ENVELOPE = ["bytes", "protocol", "ok", "tool", "scene", "revision", "scope", "coverage", "pagination", "budget",
            "data", "warnings", "error"]
# 每个工具能给的最小参数（place/align 需要渲染器在线，用假 control 在 test_placing 里覆盖）
CALLS = (
    ("list_scenes", {}), ("summary", {}), ("tree", {}), ("node", {"node": "area-b"}), ("expand", {"node": "root"}),
    ("where", {"leaf": "road-1"}), ("search", {}), ("aggregate", {"metric": "count"}), ("batch", {"nodes": ["area-b"]}),
    ("select", {}), ("query", {"code": "print(top.name)"}),
    ("geometry", {"node": "root"}), ("overlaps", {"node": "root", "shape": "aabb"}),
    ("nearest", {"node": "root", "shape": "aabb", "k": 1}),
    ("layout_check", {"updates": [{"id": "road-1", "position": [0, 0, 0]}]}),
)
# 新工具在 tools/list 里的顺序：11 个结构检索 + 5 个相机 + 6 个几何/摆放 + 4 个编辑
NEW_TOOLS = ["geometry", "overlaps", "nearest", "layout_check", "place", "align"]
EDIT_TOOLS = ["arrange", "centers", "transform", "transaction"]


class Server(unittest.TestCase):
    def setUp(self):
        self.workspace = fixtures.Workspace()
        self.library = geomfix.ModelLibrary()
        for name, w, d, h in (("road-1", 4, 2, 0.5), ("road-2", 4, 2, 0.5), ("grass-1", 3, 3, 0.2),
                              ("prop-1", 1, 1, 2), ("box", 1, 1, 1), ("tree", 2, 2, 2)):
            self.library.add_model(name, w, d, h, glb=geomfix.glb_box(w, d, h))
        env = dict(os.environ)
        env["SCENE_TREE_ROOT"] = self.workspace.root
        env["SCENE_TREE_DEFAULT_SCENE"] = "demo"
        env["SCENE_TREE_MODEL_ROOT"] = self.library.root
        self.process = subprocess.Popen(
            [sys.executable, "-B", SERVER],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
        self.counter = 0

    def tearDown(self):
        self.process.stdin.close()
        try:
            self.assertEqual(self.process.wait(timeout=10), 0)
        finally:
            if self.process.poll() is None:
                self.process.kill()
            self.process.stdout.close()
            self.process.stderr.close()
            self.workspace.dispose()
            self.library.dispose()

    def send(self, message):
        self.process.stdin.write((json.dumps(message, ensure_ascii=False) + "\n").encode("utf-8"))
        self.process.stdin.flush()

    def receive(self):
        line = self.process.stdout.readline()
        self.assertTrue(line, "服务器没有回包")
        return json.loads(line.decode("utf-8"))

    def rpc(self, method, params=None):
        self.counter += 1
        self.send({"jsonrpc": "2.0", "id": self.counter, "method": method, "params": params or {}})
        response = self.receive()
        self.assertEqual(response["id"], self.counter)
        return response

    def call(self, name, arguments):
        response = self.rpc("tools/call", {"name": name, "arguments": arguments})
        self.assertNotIn("error", response)
        return response["result"]

    def test_handshake_and_tool_list(self):
        hello = self.rpc("initialize", INITIALIZE)["result"]
        self.assertEqual(hello["protocolVersion"], "2025-06-18")
        self.assertEqual(hello["capabilities"], {"tools": {"listChanged": False}})
        self.assertEqual(hello["serverInfo"], {"name": "scene-tree", "version": "0.5.0"})
        self.assertIn("scene-tree/2.0", hello["instructions"])
        # 通知不回包，下一行应该是 tools/list 的结果
        self.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        listed = self.rpc("tools/list")["result"]["tools"]
        self.assertEqual([tool["name"] for tool in listed[:11]], list(scene_tree.TOOL_NAMES))
        self.assertEqual([tool["name"] for tool in listed[11:16]], [
            "camera_list", "camera_view", "camera_focus", "camera_adjust", "camera_reset"])
        self.assertEqual([tool["name"] for tool in listed[16:22]], NEW_TOOLS)
        self.assertEqual([tool["name"] for tool in listed[22:]], EDIT_TOOLS)
        self.assertEqual(len(listed), 26)
        for tool in listed:
            self.assertEqual(tool["inputSchema"]["type"], "object")
            self.assertEqual(tool["inputSchema"]["additionalProperties"], False)
        by_name = dict((tool["name"], tool["inputSchema"]) for tool in listed)
        self.assertEqual(by_name["expand"]["required"], ["node"])
        self.assertEqual(by_name["expand"]["properties"]["format"]["enum"], ["flat", "tree"])
        self.assertEqual(by_name["aggregate"]["required"], ["metric"])
        self.assertEqual(by_name["search"]["properties"]["filter"]["type"], "object")
        # camera_view / camera_focus 暴露 azimuth/elevation/zoom
        for name in ("camera_view", "camera_focus"):
            props = by_name[name]["properties"]
            for key in ("azimuth", "elevation", "zoom"):
                self.assertEqual(props[key]["type"], "number", name)
        # 除了 query 和 transaction 都是只读的
        self.assertTrue(all(tool["annotations"]["readOnlyHint"] for tool in listed if tool["name"] not in ("query", "transaction")))
        self.assertFalse(next(tool for tool in listed if tool["name"] == "transaction")["annotations"]["readOnlyHint"])
        self.assertNotIn("readOnlyHint", next(tool for tool in listed if tool["name"] == "query")["annotations"])
        self.assertEqual(self.rpc("ping")["result"], {})

    def test_every_tool_answers_in_the_same_envelope(self):
        self.rpc("initialize", INITIALIZE)
        for name, arguments in CALLS:
            result = self.call(name, arguments)
            self.assertFalse(result["isError"], name)
            raw = result["content"][0]["text"]
            body = json.loads(raw)
            self.assertEqual(list(body.keys()), ENVELOPE, name)
            self.assertEqual((body["ok"], body["tool"], body["protocol"]), (True, name, "scene-tree/2.0"), name)
            self.assertEqual(body["bytes"], len(raw.encode("utf-8")), name)
            self.assertLessEqual(body["bytes"], 48000, name)
            self.assertEqual((body["error"], body["warnings"]), (None, []), name)
            self.assertEqual(body["budget"], {"maxBytes": 48000}, name)
            self.assertTrue(body["coverage"]["complete"], name)
            if name == "list_scenes":
                # 它不读场景
                self.assertEqual((body["scene"], body["revision"], body["scope"]), (None, None, None), name)
            else:
                self.assertEqual(body["scene"], "demo", name)
                self.assertTrue(body["revision"].startswith("sha256:"), name)
                # node 和 where 的数据属于那个节点自己；其余工具默认从根出发
                owner = {"node": "area-b", "where": "area-a-b-park-g-road"}.get(name, "root")
                self.assertEqual(body["scope"]["id"], owner, name)

    def test_tools_over_the_wire(self):
        self.rpc("initialize", INITIALIZE)
        def data(name, arguments):
            return json.loads(self.call(name, arguments)["content"][0]["text"])["data"]

        self.assertEqual(data("list_scenes", {})["items"][0]["scene"], "demo")
        summary = data("summary", {})
        self.assertEqual((summary["levels"]["group"], summary["refs"]["distinct"]), (3, 3))
        tree = data("tree", {"depth": 3, "name": "路灯"})
        self.assertEqual([row["id"] for row in tree["rows"] if not row.get("ancestor")],
                         ["area-a-b-lamp", "area-a-b-lamp-g0"])
        self.assertEqual([item["id"] for item in data("expand", {"node": "area-a-b-park", "leaves": "name"})["items"]],
                         ["road-1", "road-2", "grass-1"])
        self.assertEqual(data("node", {"node": "area-a"})["fields"]["status"], "coarse")
        self.assertEqual(data("where", {"leaf": "grass-1"})["found"][0]["node"]["path"], "全城 / 东区 / 公园 / 草地")
        self.assertEqual(data("search", {"text": "road"})["items"][0]["id"], "area-a-b-park-g-road")
        self.assertEqual(data("aggregate", {"kind": "object", "groupBy": "block", "metric": "count"})["items"],
                         [{"key": "area-a-b-park", "name": "公园", "value": 3},
                          {"key": "area-a-b-lamp", "name": "路灯", "value": 1}])
        self.assertEqual([item["input"] for item in data("batch", {"nodes": ["area-a", "area-b"]})["items"]],
                         ["area-a", "area-b"])
        chosen = data("select", {"klass": "road"})
        self.assertEqual(data("aggregate", {"selection": chosen["selectionId"], "metric": "count"})["value"], 2)
        query = data("query", {"code": "print(top.name, len(nodes), doc['meta']['name'])"})
        self.assertEqual((query["stdout"], query["elapsedMs"] >= 0), ("全城 9 样例城\n", True))

    def test_failures_use_the_same_envelope_and_set_is_error(self):
        self.rpc("initialize", INITIALIZE)
        result = self.call("tree", {"parent": "路灯"})
        self.assertTrue(result["isError"])
        body = json.loads(result["content"][0]["text"])
        self.assertEqual(list(body.keys()), ENVELOPE)
        self.assertEqual((body["ok"], body["scene"], body["coverage"], body["pagination"], body["data"]),
                         (False, "demo", None, None, None))
        self.assertTrue(body["revision"].startswith("sha256:"))  # 读到了场景，版本带得上
        self.assertEqual((body["error"]["code"], body["error"]["recoverable"]), ("NODE_AMBIGUOUS", True))
        self.assertEqual(len(body["error"]["details"]["candidates"]), 2)
        # 以前 query 失败时业务层 ok=false、MCP 层却按成功返回；现在两层一致
        result = self.call("query", {"code": "print('先输出')\n1/0"})
        self.assertTrue(result["isError"])
        body = json.loads(result["content"][0]["text"])
        self.assertEqual((body["ok"], body["error"]["code"]), (False, "QUERY_FAILED"))
        self.assertIn("ZeroDivisionError", body["error"]["details"]["traceback"])
        self.assertEqual(body["data"]["stdout"], "先输出\n")
        for name, arguments, code in (("expand", {"node": "root", "bogus": 1}, "INVALID_ARGUMENT"),
                                      ("node", {"node": "root", "fields": ["nope"]}, "FIELD_NOT_FOUND"),
                                      ("tree", {"scene": "demo", "expectedRevision": "sha256:old"}, "SCENE_CHANGED"),
                                      ("search", {"selection": "sel-0000-nope"}, "SELECTION_EXPIRED"),
                                      ("summary", {"scene": "nope"}, "SCENE_NOT_FOUND"),
                                      ("nope", {}, "UNKNOWN_TOOL")):
            result = self.call(name, arguments)
            self.assertTrue(result["isError"], name)
            body = json.loads(result["content"][0]["text"])
            self.assertEqual((body["ok"], body["error"]["code"]), (False, code))
            self.assertEqual(body["bytes"], len(result["content"][0]["text"].encode("utf-8")))

    def test_unknown_method(self):
        response = self.rpc("resources/list")
        self.assertEqual(response["error"]["code"], -32601)

    def test_protocol_stays_valid_utf8_with_chinese(self):
        self.rpc("initialize", INITIALIZE)
        raw = self.call("summary", {"scene": "demo"})["content"][0]["text"]
        self.assertIn("样例城", raw)


if __name__ == "__main__":
    unittest.main()
