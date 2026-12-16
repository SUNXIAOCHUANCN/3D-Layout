"""Preview and apply a deterministic layout operation through the editor."""
import math

from camera import TARGET_ARGS, control, target
from protocol import Result, check_args, load_scene, opt_choice, opt_str
from tree_model import ToolError


def arrange(store, args):
    args = check_args(args, TARGET_ARGS + ("axis", "spacing"))
    axis = opt_choice(args, "axis", ("x", "z"), None)
    spacing = args.get("spacing")
    if axis is None or type(spacing) not in (int, float) or not 0 < spacing <= 10000 or not math.isfinite(spacing):
        raise ToolError("INVALID_ARGUMENT", "指定 x 或 z 轴及有效中心距（米）")
    scene, scope, ids, _ = target(store, args)
    if not 2 <= len(ids) <= 64:
        raise ToolError("INVALID_ARGUMENT", "请选择 2 至 64 个物件")
    data = control(store, scene, "node.edit", dict(action="preview", ids=ids, axis=axis, spacing=spacing), write=True)
    return Result(data, scene, scope)


def transaction(store, args):
    args = check_args(args, ("scene", "expectedRevision", "planId", "action"))
    scene = load_scene(store, args)
    action = opt_choice(args, "action", ("commit", "undo"), None)
    plan_id = opt_str(args, "planId")
    if action is None or not plan_id:
        raise ToolError("INVALID_ARGUMENT", "指定动作及预览 ID")
    data = control(store, scene, "node.edit", dict(action=action, planId=plan_id), write=True)
    return Result(data, scene)
