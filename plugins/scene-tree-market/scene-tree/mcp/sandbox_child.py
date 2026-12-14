"""query 工具的子进程：在受限环境里跑模型写的 Python。

输入（stdin）是一段 JSON：{"code": 源码, "doc": 场景文档}。
输出（stdout）是哨兵夹着的 base64(JSON)，由 sandbox.py 解析。

限制手段：
  1. 文档是主进程传进来的内存副本，这里没有文件路径，跑完即弃
  2. 模型代码的 __builtins__ 里没有 open、exec、eval、__import__ 等
  3. 审计钩子拦住 import、再 exec、读写文件、联网、起子进程、注册表、动态库这类事件
  4. 输出有硬上限，时间由主进程管

边界：这是策略加固，不是沙箱。Python 没有可靠的进程内沙箱：模型代码能拿到
帮助函数的 __globals__，从而摸到真正的 builtins 和 sys.modules。第 3 条是真正的
执行层，第 2 条只是减少无意犯错。
"""

import base64
import builtins
import collections
import itertools
import json
import math
import os
import re
import sys
import time

SENTINEL = "__SCENE_TREE_RESULT__"
# 攒到这个量就不再攒，免得一句 print 把内存吃光
CAPTURE_LIMIT = 2000000

SAFE_BUILTINS = (
    "abs", "all", "any", "ascii", "bin", "bool", "bytearray", "bytes", "callable", "chr", "classmethod",
    "complex", "dict", "divmod", "enumerate", "filter", "float", "format", "frozenset", "getattr", "hasattr",
    "hash", "hex", "id", "int", "isinstance", "issubclass", "iter", "len", "list", "map", "max", "min",
    "next", "oct", "ord", "pow", "print", "property", "range", "repr", "reversed", "round", "set", "setattr",
    "sorted", "staticmethod", "str", "sum", "super", "tuple", "type", "zip",
    "True", "False", "None", "NotImplemented", "Ellipsis",
    "BaseException", "Exception", "ArithmeticError", "AssertionError", "AttributeError", "IndexError",
    "KeyError", "LookupError", "NameError", "TypeError", "ValueError", "ZeroDivisionError", "StopIteration",
    "StopAsyncIteration", "RuntimeError", "RecursionError", "OverflowError", "FloatingPointError",
    "GeneratorExit", "UnicodeError", "UnicodeDecodeError", "UnicodeEncodeError", "UnicodeTranslateError",
    "ImportError", "ModuleNotFoundError", "PermissionError", "OSError", "IOError", "MemoryError",
    "BufferError", "EOFError", "NotImplementedError", "object",
)

# open 包含所有文件读写（os.open 也发这个事件）；装钩子之后的 import 会被单独拦下
DENY_EXACT = frozenset((
    "open", "compile", "input", "breakpoint", "os.startfile", "subprocess.Popen",
    "sys.settrace", "sys.setprofile", "sys._getframe", "sys._current_frames",
    "sys.excepthook", "sys.unraisablehook",
    "code.__new__", "function.__new__", "object.__getattr__",
))
# os.* 单独处理：除了取随机数，其余一律拦下
DENY_PREFIX = (
    "ctypes.", "socket.", "subprocess.", "shutil.", "tempfile.", "winreg.",
    "importlib.", "urllib.", "http.", "ftplib.", "smtplib.", "telnetlib.", "wsgiref.", "xmlrpc.",
    "asyncio.", "multiprocessing.", "concurrent.", "sqlite3.", "glob.", "zipapp.", "venv.",
    "cpython.", "funcsys.", "gcc.", "webbrowser.", "antigravity.", "pdb.", "cProfile.", "profile.",
)
SAFE_OS_EVENTS = frozenset(("os.urandom", "os.getrandom"))

_state = {"exec": 0}


def hook(event, args):
    if event == "import":
        raise ImportError("query 里不能 import：只预载了 json、re、math、collections、itertools")
    if event == "exec":
        if _state["exec"] == 0:
            _state["exec"] = 1  # 第一次是运行模型代码本身
            return
        raise PermissionError("query 沙箱禁止：exec")
    if event == "compile":
        raise PermissionError("query 沙箱禁止：compile")
    if event in DENY_EXACT:
        raise PermissionError("query 沙箱禁止：" + event)
    if event.startswith("os.") and event not in SAFE_OS_EVENTS:
        raise PermissionError("query 沙箱禁止：" + event)
    if event.startswith(DENY_PREFIX):
        raise PermissionError("query 沙箱禁止：" + event)


class Capture(object):
    """替身 stdout：把 print 的内容攒在内存里，超过上限就丢弃并记一笔。"""

    def __init__(self):
        self.parts = []
        self.size = 0
        self.cut = False
        self.encoding = "utf-8"
        self.errors = "strict"

    def write(self, text):
        if self.size >= CAPTURE_LIMIT:
            self.cut = True
            return len(text)
        self.parts.append(text)
        self.size += len(text)
        return len(text)

    def flush(self):
        pass

    def text(self):
        return "".join(self.parts)[:CAPTURE_LIMIT]


def describe(failure, source):
    """只保留模型代码自己的那几帧，带上源码行，模型能直接对着改。"""
    lines = source.splitlines()
    frames = []
    tb = failure.__traceback__
    while tb is not None:
        if tb.tb_frame.f_code.co_filename == "<query>":
            number = tb.tb_lineno
            text = lines[number - 1].strip() if 0 < number <= len(lines) else ""
            frames.append("  第 %d 行：%s" % (number, text))
        tb = tb.tb_next
    return "Traceback（query）:\n%s\n%s: %s" % (
        "\n".join(frames[-8:]), type(failure).__name__, failure)


def send(result):
    blob = base64.b64encode(json.dumps(result, ensure_ascii=False).encode("utf-8", "replace")).decode("ascii")
    stream = sys.__stdout__ if sys.__stdout__ is not None else sys.stdout
    buffer = getattr(stream, "buffer", None)
    if buffer is not None:
        buffer.write((SENTINEL + blob + SENTINEL + "\n").encode("ascii"))
        buffer.flush()


def main():
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    source = request.get("code") or ""
    doc = request.get("doc")
    doc = doc if isinstance(doc, dict) else {}

    # 这些都在装钩子之前做完：加载自己的模型模块要读文件
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import tree_model

    nodes, top = tree_model.build_document(doc)

    try:
        code = compile(source, "<query>", "exec")
    except (SyntaxError, ValueError) as error:
        send({"ok": False, "out": "", "error": "语法错误：%s" % error, "cut": False, "elapsedMs": 0})
        return

    capture = Capture()
    real_stdout = sys.stdout

    space = {}
    for name in SAFE_BUILTINS:
        if hasattr(builtins, name):
            space[name] = getattr(builtins, name)
    space["__build_class__"] = builtins.__build_class__

    user = {
        "__builtins__": space,
        "__name__": "__query__",
        "doc": doc,
        "nodes": nodes,
        "top": top,
        "json": json,
        "re": re,
        "math": math,
        "collections": collections,
        "itertools": itertools,
        "position": tree_model.position,
        "bounds_of": tree_model.bounds_of,
        "klass": tree_model.klass,
        "geo_of": tree_model.geo_of,
    }

    sys.addaudithook(hook)
    sys.stdout = capture
    ok, error = True, None
    started = time.perf_counter()
    try:
        exec(code, user)
    except BaseException as failure:  # 包括被钩子拦下的 PermissionError 和 exit()
        ok, error = False, describe(failure, source)
    finally:
        sys.stdout = real_stdout
    elapsed = int((time.perf_counter() - started) * 1000)

    send({
        "ok": ok,
        "out": capture.text(),
        "error": error,
        "cut": capture.cut,
        "elapsedMs": elapsed,
    })


if __name__ == "__main__":
    main()
