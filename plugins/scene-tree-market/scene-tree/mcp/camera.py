"""Node-based visual inspection through the local 3D-Layout renderer."""
import json
import math
import os
import uuid
from collections import OrderedDict
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from protocol import Result, check_args, load_scene, opt_bool, opt_choice, opt_str, scope_of
from tree_model import ToolError, resolve


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def control(store, scene, operation, payload, *, write=False):
    endpoint = os.environ.get("LAYOUT_URL", "http://127.0.0.1:5173").rstrip("/")
    url = urlsplit(endpoint)
    if url.scheme != "http" or url.hostname not in ("127.0.0.1", "localhost", "::1") or url.netloc != url.netloc.split("@")[-1] or url.path or url.query or url.fragment:
        raise ToolError("INVALID_ARGUMENT", "LAYOUT_URL 必须是本机 HTTP 服务地址")
    token = os.environ.get("LAYOUT_EDIT_TOKEN" if write else "LAYOUT_MAP_TOKEN")
    if not token:
        root = Path(os.environ.get("LAYOUT_ROOT") or Path(store.root).parent)
        try:
            token = (root / ".data/layout-map" / ("edit-token" if write else "control-token")).read_text(encoding="utf-8").strip()
        except OSError:
            raise ToolError("RENDERER_OFFLINE", "请启动 3D-Layout 并打开目标场景")
    body = {"sessionId": "scene-tree", "requestId": uuid.uuid4().hex,
            "operation": operation, "args": dict(payload, sceneId=scene.id, revision=scene.revision)}
    request = Request(endpoint + "/api/layout-map/control", data=json.dumps(body).encode("utf-8"),
                      headers={"Content-Type": "application/json", "Authorization": "Bearer " + token})
    try:
        with build_opener(NoRedirect(), ProxyHandler({})).open(request, timeout=30) as response:
            data = json.loads(response.read(65536))["data"]
    except HTTPError as error:
        try:
            problem = json.loads(error.read(8192))["error"]
        except (ValueError, KeyError, TypeError):
            problem = {}
        raise ToolError(problem.get("code", "REQUEST_FAILED"), problem.get("message", "场景服务请求失败"))
    except (URLError, OSError, ValueError, KeyError):
        raise ToolError("RENDERER_OFFLINE", "无法读取渲染结果，请检查 3D-Layout 服务和打开的场景")
    return data


def capture(store, scene, payload):
    data = control(store, scene, "node.capture", payload)
    image = data.pop("image", "")
    prefix = "data:image/jpeg;base64,"
    if not image.startswith(prefix) or len(image) > 40000:
        raise ToolError("RENDER_FAILED", "视觉服务没有返回有效图片")
    return data, {"type": "image", "mimeType": "image/jpeg", "data": image[len(prefix):]}


def target(store, args):
    if sum(args.get(key) is not None for key in ("node", "leaf", "selection")) != 1:
        raise ToolError("INVALID_ARGUMENT", "请指定 node、leaf 或 selection 中的一项")
    selection = opt_str(args, "selection")
    if selection:
        entry = store.selections.get(store, selection)
        scene = load_scene(store, dict(args, scene=args.get("scene") or entry.scene.id))
        if scene.id != entry.scene.id:
            raise ToolError("INVALID_ARGUMENT", "选择集属于另一个场景")
        leaves = [leaf for record in entry.records for leaf in
                  ([record.leaf] if record.leaf is not None else record.node.all_leaves())]
        scope = scope_of(entry.start)
        default = "perspective"
    else:
        scene = load_scene(store, args)
        leaf_id = opt_str(args, "leaf")
        if leaf_id:
            leaves = [leaf for leaf in scene.leaves + scene.substrate + scene.unassigned if leaf.get("id") == leaf_id]
            scope = {"kind": "object", "id": leaf_id}
            default = "perspective"
        else:
            node = resolve(scene, opt_str(args, "node"))
            leaves = node.all_leaves()
            scope = scope_of(node)
            default = "perspective" if node.kind == "group" else "top"
    ids = sorted({leaf["id"] for leaf in leaves if leaf.get("id")})
    if not ids:
        raise ToolError("EMPTY_TARGET", "观察目标没有可取景的物件")
    return scene, scope, ids, default


TARGET_ARGS = ("scene", "expectedRevision", "node", "leaf", "selection")
VIEW_ARGS = TARGET_ARGS + ("preset", "highlight", "azimuth", "elevation", "zoom")
PRESETS = ("top", "perspective")
# 与 layout-map 服务端 captureNode 的范围一致（只透传，不在插件里改渲染）
AZIMUTH_DEFAULT = 45
ELEVATION_DEFAULT = 50
ELEVATION_MIN = -80
ELEVATION_MAX = 89
ZOOM_DEFAULT = 1
ZOOM_MIN = 0.25
ZOOM_MAX = 4
CONTROLS = {
    "azimuth": {"min": 0, "max": 360, "default": AZIMUTH_DEFAULT,
                "description": "绕 Y 轴的水平方位角（度），默认 45；360 等价于 0"},
    "elevation": {"min": ELEVATION_MIN, "max": ELEVATION_MAX, "default": ELEVATION_DEFAULT,
                  "description": "俯仰角（度），-80 到 89，默认 50"},
    "zoom": {"min": ZOOM_MIN, "max": ZOOM_MAX, "default": ZOOM_DEFAULT,
             "description": "缩放倍率，0.25 到 4，默认 1；越大越近"},
}


def _camera_number(args, name, low, high, default):
    value = args.get(name)
    if value is None:
        return default
    if isinstance(value, bool) or type(value) not in (int, float) or not math.isfinite(value):
        raise ToolError("INVALID_ARGUMENT", "%s 必须是有限数字" % name, argument=name)
    if value < low or value > high:
        raise ToolError("INVALID_ARGUMENT", "%s 必须在 %s 到 %s 之间" % (name, low, high), argument=name)
    return float(value)


def list_cameras(store, args):
    scene, scope, ids, default = target(store, check_args(args, TARGET_ARGS))
    return Result({"presets": list(PRESETS), "default": default, "targetCount": len(ids),
                   "controls": CONTROLS,
                   "note": "目标中心固定为所选物件包围盒中心；图片会被服务端缩到不超过 40K 字符"},
                  scene, scope)


def render(store, scene, scope, payload):
    data, image = capture(store, scene, payload)
    book = getattr(store, "node_cameras", None)
    if book is None:
        book = store.node_cameras = OrderedDict()
    camera_id = uuid.uuid4().hex
    book[camera_id] = (scene.id, scope, dict(payload, treeRevision=scene.revision))
    if len(book) > 32:
        book.popitem(last=False)
    result = Result(dict(data, cameraId=camera_id, preset=payload["preset"], targetCount=len(payload["ids"]),
                         highlight=payload["highlight"]), scene, scope)
    result.image = image
    return result


def view(store, args):
    args = check_args(args, VIEW_ARGS)
    scene, scope, ids, default = target(store, args)
    payload = {"ids": ids, "preset": opt_choice(args, "preset", PRESETS, default),
               "default": default, "highlight": opt_bool(args, "highlight", True)}
    for name, control in (("azimuth", CONTROLS["azimuth"]), ("elevation", CONTROLS["elevation"]),
                          ("zoom", CONTROLS["zoom"])):
        if args.get(name) is not None:
            payload[name] = _camera_number(args, name, control["min"], control["max"], control["default"])
    return render(store, scene, scope, payload)


def camera_state(store, args):
    camera_id = opt_str(args, "cameraId")
    entry = getattr(store, "node_cameras", {}).get(camera_id)
    if entry is None:
        raise ToolError("CAMERA_EXPIRED", "镜头不存在或已过期，请重新观察节点")
    scene_id, scope, payload = entry
    scene = load_scene(store, dict(args, scene=scene_id))
    if scene.revision != payload["treeRevision"]:
        raise ToolError("SCENE_CHANGED", "场景树已变化，请重新选择观察目标", scene=scene.id)
    return scene, scope, dict(payload)


def adjust(store, args):
    args = check_args(args, ("cameraId", "expectedRevision", "orbit", "elevationDelta", "zoom", "preset", "highlight"))
    scene, scope, payload = camera_state(store, args)
    for key, default, limit in (("orbit", 0, 360), ("elevationDelta", 0, 180), ("zoom", 1, 4)):
        value = args.get(key, default)
        if type(value) not in (int, float) or not math.isfinite(value) or abs(value) > limit or (key == "zoom" and value < 0.25):
            raise ToolError("INVALID_ARGUMENT", "无效的镜头调整参数 %s" % key)
    fallback = "perspective" if args.get("orbit") or args.get("elevationDelta") else payload["preset"]
    payload.update(preset=opt_choice(args, "preset", PRESETS, fallback),
                   highlight=opt_bool(args, "highlight", payload["highlight"]),
                   azimuth=(payload.get("azimuth", 45) + args.get("orbit", 0)) % 360,
                   elevation=max(-80, min(89, payload.get("elevation", 50) + args.get("elevationDelta", 0))),
                   zoom=max(0.25, min(4, payload.get("zoom", 1) * args.get("zoom", 1))))
    return render(store, scene, scope, payload)


def reset(store, args):
    scene, scope, payload = camera_state(store, check_args(args, ("cameraId", "expectedRevision")))
    return render(store, scene, scope, dict(ids=payload["ids"], preset=payload["default"],
                                            default=payload["default"], highlight=payload["highlight"]))
