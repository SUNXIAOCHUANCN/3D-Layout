"""select：把一次筛选的结果留在服务器内存里，之后用 selection 参数引用，不用模型来回传一大串 id。

结果集绑定场景版本：场景文件一变就失效；服务器进程退出也就没了。
"""

import secrets
import time
from collections import OrderedDict

from filters import candidates
from protocol import Result, check_args, load_scene, opt_str, scope_of
from tree_model import ToolError

SELECT_ARGS = ("scene", "expectedRevision", "scope", "text", "kinds", "ref", "klass", "match", "filter")
# search / aggregate 带 selection 时不能再出现的筛选参数
FILTER_ARGS = ("scope", "text", "kinds", "ref", "klass", "match", "filter", "kind")
CRITERIA = ("kinds", "text", "match", "ref", "klass", "filter")
CAPACITY = 32
TTL_SECONDS = 1800
SAMPLE = 10


class Selection(object):
    def __init__(self, selection_id, scene, start, records, criteria):
        self.id = selection_id
        self.scene = scene
        self.start = start
        self.records = records
        self.criteria = criteria
        self.created = time.time()


class SelectionBook(object):
    """服务器进程内存里的结果集：装满就挤掉最旧的，过期即弃。"""

    def __init__(self, capacity=CAPACITY, ttl=TTL_SECONDS):
        self.capacity = capacity
        self.ttl = ttl
        self.items = OrderedDict()
        self.serial = 0

    def add(self, scene, start, records, criteria):
        self.prune()
        self.serial += 1
        selection_id = "sel-%04d-%s" % (self.serial % 10000, secrets.token_hex(3))
        while len(self.items) >= self.capacity:
            self.items.popitem(last=False)
        selection = Selection(selection_id, scene, start, records, criteria)
        self.items[selection_id] = selection
        return selection

    def get(self, store, selection_id):
        """取结果集，顺带确认场景还是存下时的那个版本。"""
        self.prune()
        selection = self.items.get(selection_id)
        if selection is None:
            raise ToolError("SELECTION_EXPIRED", "结果集不存在或已经过期：%s" % selection_id, selection=selection_id)
        if store.load(selection.scene.id).revision != selection.scene.revision:
            del self.items[selection_id]
            raise ToolError("SELECTION_EXPIRED", "场景在存下结果集之后变过了，请重新 select", selection=selection_id)
        return selection

    def prune(self):
        now = time.time()
        for key in [key for key, item in self.items.items() if now - item.created > self.ttl]:
            del self.items[key]


def records_of(store, args):
    """search / aggregate 带 selection 时走这里：记录直接取自结果集，不能再叠加筛选条件。"""
    stacked = [name for name in FILTER_ARGS if args.get(name) is not None]
    if stacked:
        raise ToolError("INVALID_ARGUMENT", "selection 不能和筛选条件一起用，条件已经存在结果集里了：%s"
                        % ", ".join(stacked), arguments=stacked)
    selection = store.selections.get(store, opt_str(args, "selection"))
    scene_id = opt_str(args, "scene")
    if scene_id is not None and scene_id != selection.scene.id:
        raise ToolError("INVALID_ARGUMENT", "这个结果集属于场景 %s" % selection.scene.id, argument="scene")
    expected = opt_str(args, "expectedRevision")
    if expected is not None and expected != selection.scene.revision:
        raise ToolError("SCENE_CHANGED", "场景在存下结果集之后变过了，请重新 select",
                        expected=expected, actual=selection.scene.revision, scene=selection.scene.id)
    return selection


def tool_select(store, args):
    args = check_args(args, SELECT_ARGS)
    scene = load_scene(store, args)
    start, records = candidates(scene, args)
    criteria = dict((name, args[name]) for name in CRITERIA if args.get(name) is not None)
    selection = store.selections.add(scene, start, records, criteria)
    return Result({
        "selectionId": selection.id,
        "count": len(records),
        "sample": [record.id for record in records[:SAMPLE]],
        "expiresInSeconds": store.selections.ttl,
        "criteria": criteria,
    }, scene=scene, scope=scope_of(start))
