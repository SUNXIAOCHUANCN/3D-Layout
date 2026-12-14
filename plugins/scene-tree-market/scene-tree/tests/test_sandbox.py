"""查询沙箱的测试：能跑什么、拦什么、超时、输出上限、内存副本不落盘。"""

import time
import unittest

import fixtures
import protocol
import sandbox
import sandbox_child
import scene_tree
from tree_model import ToolError

REACH_BUILTINS = (
    "b = position.__globals__['__builtins__']\n"
    "if not isinstance(b, dict):\n"
    "    b = b.__dict__\n"
)


class Query(unittest.TestCase):
    def setUp(self):
        self.workspace = fixtures.Workspace()
        self.store = scene_tree.Store(self.workspace.root)
        self.scene = self.store.load("demo")

    def tearDown(self):
        self.workspace.dispose()

    def query(self, code, **options):
        """成功返回 Result，失败返回抛出的 ToolError。"""
        arguments = {"scene": "demo", "code": code}
        arguments.update(options)
        try:
            return scene_tree.tool_query(self.store, arguments)
        except ToolError as error:
            return error

    def test_plain_code(self):
        result = sandbox.run_query(self.scene, "print(1 + 1)", 10)
        self.assertEqual((result["ok"], result["out"], result["error"]), (True, "2\n", None))
        self.assertIsInstance(result["elapsedMs"], int)

    def test_helpers_and_chinese_output(self):
        code = (
            "for n in top.children:\n"
            "    c = collections.Counter(klass(o) for o in n.all_leaves())\n"
            "    print(n.name, n.total, dict(c))\n"
            "east = top.children[0]\n"
            "print(east.path(), position(east.all_leaves()[0]), bounds_of(east.all_leaves()))\n"
            "print(geo_of(east.all_leaves()), [round(v) for v in map(math.sqrt, [4, 9])])\n"
            "print(json.dumps({'a': 1}, separators=(',', ':')), bool(re.search('东.', east.name)))\n"
        )
        result = sandbox.run_query(self.scene, code, 10)
        self.assertTrue(result["ok"], result["error"])
        self.assertEqual(result["out"], (
            "东区 4 {'road': 2, 'grass': 1, 'prop': 1}\n"
            "西区 0 {}\n"
            "全城 / 东区 [0.0, 0.0, 0.0] ([0.0, 0.0, 0.0], [30.0, 1.0, 30.0])\n"
            "{'center': [15.0, 15.0], 'viewHeight': 32.4} [2, 3]\n"
            '{"a":1} True\n'
        ))

    def test_syntax_error(self):
        result = sandbox.run_query(self.scene, "def (:", 10)
        self.assertEqual(result["ok"], False)
        self.assertTrue(result["error"].startswith("语法错误"), result["error"])

    def test_runtime_error_points_at_the_line(self):
        result = sandbox.run_query(self.scene, "a = 1\nb = [][5]", 10)
        self.assertEqual(result["ok"], False)
        self.assertIn("第 2 行：b = [][5]", result["error"])
        self.assertTrue(result["error"].endswith("IndexError: list index out of range"), result["error"])

    def test_dangerous_builtins_are_absent(self):
        result = sandbox.run_query(self.scene, "print(open)", 10)
        self.assertEqual(result["ok"], False)
        self.assertIn("NameError: name 'open' is not defined", result["error"])
        result = sandbox.run_query(self.scene, "import json", 10)
        self.assertEqual(result["ok"], False)
        self.assertIn("ImportError", result["error"])

    def test_recovered_builtins_are_still_blocked(self):
        cases = {
            "b['open']('probe.txt')": "PermissionError: query 沙箱禁止：open",
            "b['__import__']('subprocess')": "ImportError: query 里不能 import",
            # 对字符串 exec 会先触发 compile，在那一层就被拦下
            "b['exec']('x = 1')": "PermissionError: query 沙箱禁止：compile",
            # 想拿现成的代码对象也不行：取 __code__ 触发 object.__getattr__
            "b['exec']((lambda: 0).__code__)": "PermissionError: query 沙箱禁止：object.__getattr__",
            "b['compile']('1', 'x', 'eval')": "PermissionError: query 沙箱禁止：compile",
        }
        for statement, expected in cases.items():
            result = sandbox.run_query(self.scene, REACH_BUILTINS + statement, 10)
            self.assertEqual(result["ok"], False, statement)
            self.assertIn(expected, result["error"])

    def test_already_loaded_module_is_reachable_but_inert(self):
        # 已经加载过的模块走快路径，不触发 import 事件，所以摸得到 os；
        # 这是"策略加固不是沙箱"的体现，真正兜底的是对具体操作的拦截
        code = REACH_BUILTINS + "os_module = b['__import__']('os')\nprint('got os:', os_module.__name__)\n"
        result = sandbox.run_query(self.scene, code, 10)
        self.assertEqual((result["ok"], result["out"]), (True, "got os: os\n"))
        code = REACH_BUILTINS + "os_module = b['__import__']('os')\nos_module.system('echo hi')\n"
        result = sandbox.run_query(self.scene, code, 10)
        self.assertTrue(result["error"].endswith("PermissionError: query 沙箱禁止：os.system"), result["error"])

    def test_reaching_os_does_not_enable_side_effects(self):
        code = (
            "os_module = None\n"
            "for c in ().__class__.__base__.__subclasses__():\n"
            "    space = getattr(getattr(c, '__init__', None), '__globals__', None)\n"
            "    if space and 'remove' in space and 'system' in space:\n"
            "        os_module = space\n"
            "        break\n"
            "print('reached os:', os_module is not None)\n"
            "os_module['system']('echo hi')\n"
        )
        result = sandbox.run_query(self.scene, code, 10)
        self.assertEqual(result["ok"], False)
        self.assertIn("reached os: True", result["out"])
        self.assertTrue(result["error"].endswith("PermissionError: query 沙箱禁止：os.system"), result["error"])

    def test_file_path_is_not_exposed(self):
        error = self.query("print(__file__)")
        self.assertEqual(error.code, "QUERY_FAILED")
        self.assertIn("NameError", error.details["traceback"])
        self.assertEqual((error.data["stdout"], error.message), ("", "NameError: name '__file__' is not defined"))

    def test_failure_keeps_what_was_printed(self):
        error = self.query("print('到这为止')\nb = [][5]")
        self.assertEqual((error.code, error.data["stdout"]), ("QUERY_FAILED", "到这为止\n"))
        self.assertIn("第 2 行：b = [][5]", error.details["traceback"])
        self.assertEqual(self.query("def (:").message, "语法错误：invalid syntax (<query>, line 1)")

    def test_timeout(self):
        started = time.perf_counter()
        self.assertEqual(self.query("while True:\n    pass", timeout=1).code, "QUERY_TIMEOUT")
        self.assertLess(time.perf_counter() - started, 20)
        # 超时的子进程被杀掉之后，下一次查询照常
        self.assertIsInstance(self.query("print('still alive')"), protocol.Result)

    def test_output_is_fitted_to_the_hard_cap(self):
        result = self.query("print('HEAD')\nfor i in range(60000):\n    print(i)\nprint('TAIL')", timeout=20)
        self.assertIsInstance(result, protocol.Result)
        self.assertEqual(result.coverage, {"complete": False, "reasons": ["stdout_clipped"]})
        self.assertGreater(result.data["originalChars"], 300000)
        self.assertTrue(result.data["stdout"].startswith("HEAD\n0\n1\n2\n"), result.data["stdout"][:40])
        self.assertTrue(result.data["stdout"].endswith("59999\nTAIL\n"), result.data["stdout"][-40:])
        text = protocol.render(protocol.success_body("query", result))
        self.assertLessEqual(len(text.encode("utf-8")), protocol.MAX_BYTES)

    def test_mutations_do_not_persist(self):
        self.query("doc['meta']['name'] = 'CHANGED'\ntop.name = 'CHANGED'\nnodes.clear()")
        result = self.query("print(doc['meta']['name'], top.name, len(nodes))")
        self.assertEqual(result.data["stdout"], "样例城 全城 9\n")

    def test_empty_code(self):
        self.assertEqual(self.query("   ").code, "CODE_REQUIRED")


class Hook(unittest.TestCase):
    """直接调审计钩子，确认哪些事件放行、哪些拦下。"""

    def test_denies_side_effects(self):
        for event in (
            "open", "compile", "input", "breakpoint", "os.remove", "os.system", "os.exec", "os.spawn",
            "os.posix_spawn", "os.fork", "os.startfile", "socket.__new__", "socket.connect", "socket.getaddrinfo",
            "subprocess.Popen", "shutil.rmtree", "shutil.copyfile", "tempfile.mkstemp", "winreg.OpenKey",
            "ctypes.dlopen", "urllib.Request", "sqlite3.connect", "glob.glob", "sys._getframe", "sys.settrace",
        ):
            with self.assertRaises(PermissionError, msg=event):
                sandbox_child.hook(event, ())

    def test_allows_benign_events(self):
        for event in ("os.urandom", "os.getrandom", "builtins.id", "builtins.len", "builtins.input"):
            self.assertIsNone(sandbox_child.hook(event, ()))

    def test_exec_is_allowed_once(self):
        sandbox_child._state["exec"] = 0
        self.assertIsNone(sandbox_child.hook("exec", ()))
        with self.assertRaises(PermissionError):
            sandbox_child.hook("exec", ())

    def test_import_is_rejected_as_import_error(self):
        with self.assertRaises(ImportError):
            sandbox_child.hook("import", ())


if __name__ == "__main__":
    unittest.main()
