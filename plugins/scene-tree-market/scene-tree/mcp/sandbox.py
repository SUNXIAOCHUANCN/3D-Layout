"""自定义 Python 查询的受限执行（主进程这一侧）。只读。

做法：主进程读好场景文档，把内存副本交给一个短命的子进程去跑模型写的代码。
子进程拿不到文件路径，收掉了 open / exec / eval / __import__，只预载几个纯计算模块，
并用审计钩子拦住读写文件、联网、起子进程这类事件。具体见 sandbox_child.py。

边界：这是策略加固，不是沙箱。Python 没有可靠的进程内沙箱，蓄意的内省仍可能
探到一些只读信息。它防的是模型随手读写文件、联网、起进程这类行为。
"""

import base64
import json
import os
import subprocess
import sys

from tree_model import ToolError

SENTINEL = "__SCENE_TREE_RESULT__"
# 子进程的启动、加载模块、解析文档不算在查询超时里，这里是留给它们的余量
STARTUP_ALLOWANCE = 4.0


def child_env():
    """子进程只拿最少的环境变量。Windows 上缺 SystemRoot 时 Python 起不来。"""
    if os.name != "nt":
        return {}
    system_root = os.environ.get("SystemRoot") or os.environ.get("SYSTEMROOT") or ""
    return {"SystemRoot": system_root} if system_root else {}


def run_query(scene, code, timeout):
    """在子进程里跑 code，返回子进程的结果字典：ok / out / error / elapsedMs / cut。"""
    if not code.strip():
        raise ToolError("CODE_REQUIRED", "code 不能为空")
    here = os.path.dirname(os.path.abspath(__file__))
    payload = json.dumps({"code": code, "doc": scene.doc}, ensure_ascii=False).encode("utf-8")
    options = {
        "cwd": here,
        "stdin": subprocess.PIPE,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "env": child_env(),
    }
    if os.name == "nt":
        # ZCode 是桌面应用，别让子进程弹控制台窗口
        options["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        process = subprocess.Popen([sys.executable, "-I", "-B", os.path.join(here, "sandbox_child.py")], **options)
    except OSError as error:
        raise ToolError("SANDBOX_START_FAILED", "无法启动 Python 子进程：%s" % error)
    try:
        out, err = process.communicate(payload, timeout=timeout + STARTUP_ALLOWANCE)
    except subprocess.TimeoutExpired:
        process.kill()
        process.communicate()
        raise ToolError("QUERY_TIMEOUT", "查询超过 %d 秒，已终止" % timeout, timeout=timeout)

    text = out.decode("utf-8", "replace")
    # 取最后一对哨兵：模型代码若往真正的 stdout 写了东西，也不会混进结果
    end = text.rfind(SENTINEL)
    begin = text.rfind(SENTINEL, 0, end) if end >= 0 else -1
    if begin < 0:
        raise ToolError(
            "SANDBOX_FAILED",
            "查询子进程没有返回结果",
            exitCode=process.returncode,
            stderr=err.decode("utf-8", "replace")[-1500:],
        )
    try:
        return json.loads(base64.b64decode(text[begin + len(SENTINEL):end]).decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as error:
        raise ToolError("SANDBOX_FAILED", "查询子进程的返回无法解析：%s" % error)
