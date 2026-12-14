"""测试用的样例场景和临时目录。文件名按约定拼出来，理由见 scene_tree.SCENE_FILE。"""

import json
import os
import shutil
import tempfile

FILE_NAME = "scene" + ".json"


def _transform(position, scale=(1, 1, 1)):
    return {"position": list(position), "rotation": [0, 0, 0], "scale": list(scale)}


def _leaf(leaf_id, name, category, position, scale=(1, 1, 1)):
    row = {
        "id": leaf_id,
        "ref": "models/" + category + "-1",
        "transform": _transform(position, scale),
        "klass": category,
    }
    if name:
        row["name"] = name
    return row


def nested_doc():
    """嵌套形：全城 → 东区（两个街区）和西区（一个空街区），另有地形基底和一件未归属。"""
    terrain = {
        "id": "terrain-1",
        "ref": "generated/terrain",
        "name": "地面",
        "transform": _transform((0, 0, 0)),
        "terrain": {"width": 10, "depth": 10, "samplesX": 3, "samplesZ": 3, "heights": [0] * 9},
    }
    return {
        "meta": {"id": "demo", "name": "样例城", "version": 1, "unit": "m", "up": "+Y"},
        "environment": {"background": "#000000"},
        "cameras": [],
        "assetOrder": ["road-1", "road-2", "grass-1", "lamp-1", "loose-1", "terrain-1"],
        "root": {
            "id": "root",
            "name": "全城",
            "type": "Area",
            "source": {"rev": 7},
            "substrate": {"id": "substrate", "name": "地形基底", "objects": [terrain]},
            "unassigned": [{"id": "loose-1", "ref": "models/box", "transform": _transform((500, 0, 500))}],
            "areas": [
                {
                    "id": "area-a",
                    "name": "东区",
                    "type": "Area",
                    "status": "coarse",
                    "extent": [0, 0, 100, 100],
                    "blocks": [
                        {
                            "id": "area-a-b-park",
                            "name": "公园",
                            "type": "Block",
                            "status": "coarse",
                            "review": "待复核",
                            "objectCount": 3,
                            "groups": [
                                {
                                    "id": "area-a-b-park-g-road",
                                    "name": "道路",
                                    "type": "Group",
                                    "observed": True,
                                    "objects": [
                                        _leaf("road-1", "路面一", "road", (0, 0, 0)),
                                        _leaf("road-2", None, "road", (10, 0, 10)),
                                    ],
                                },
                                {
                                    "id": "area-a-b-park-g-grass",
                                    "name": "草地",
                                    "type": "Group",
                                    "observed": False,
                                    "objects": [_leaf("grass-1", "草地一", "grass", (20, 0, 20))],
                                },
                            ],
                        },
                        {
                            "id": "area-a-b-lamp",
                            "name": "路灯",
                            "type": "Block",
                            "status": "coarse",
                            "note": "这是一个写得很长的备注，用来验证字段截断。" * 4,
                            "groups": [
                                {
                                    "id": "area-a-b-lamp-g0",
                                    "name": "路灯",
                                    "type": "Group",
                                    "observed": True,
                                    "objects": [_leaf("lamp-1", "路灯一", "prop", (30, 1, 30), (2, 2, 3))],
                                },
                            ],
                        },
                    ],
                },
                {
                    "id": "area-b",
                    "name": "西区",
                    "type": "Area",
                    "status": "coarse",
                    "extent": [200, 0, 300, 300],
                    "blocks": [
                        {"id": "area-b-b-old", "name": "老城", "type": "Block", "status": "coarse", "groups": []},
                    ],
                },
            ],
        },
    }


def flat_doc():
    """扁平形：分组是带 group 标记的资产，靠 parentId 串起来。"""
    transform = _transform((0, 0, 0))
    return {
        "meta": {"id": "flat", "name": "扁平场景"},
        "environment": {},
        "assets": [
            {"id": "g-top", "ref": "group", "group": True, "name": "城区", "transform": transform},
            {"id": "g-a", "ref": "group", "group": True, "name": "甲区", "parentId": "g-top", "transform": transform},
            {"id": "g-b", "ref": "group", "group": True, "name": "乙区", "parentId": "g-top", "transform": transform},
            {"id": "tree-1", "ref": "models/tree", "name": "树", "parentId": "g-a", "transform": _transform((1, 0, 2))},
            {"id": "tree-2", "ref": "models/tree", "parentId": "g-a", "transform": _transform((3, 0, 4))},
            {"id": "orphan", "ref": "models/box", "transform": transform},
        ],
    }


class Workspace(object):
    """一个临时的场景根目录，预置 demo（嵌套形）和 flat（扁平形）两个场景，用完删掉。"""

    def __init__(self):
        self.root = tempfile.mkdtemp(prefix="scene-tree-test-")
        self.add("demo", nested_doc())
        self.add("flat", flat_doc())

    def add(self, name, doc):
        directory = os.path.join(self.root, name)
        os.makedirs(directory)
        self.write(directory, doc)
        return directory

    @staticmethod
    def write(directory, doc):
        with open(os.path.join(directory, FILE_NAME), "w", encoding="utf-8") as handle:
            json.dump(doc, handle, ensure_ascii=False)

    def dispose(self):
        shutil.rmtree(self.root, ignore_errors=True)
