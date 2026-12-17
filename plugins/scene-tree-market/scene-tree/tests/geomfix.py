"""测试用的临时模型库：手写最小 GLB 和 meta.json（不依赖仓库里的真实模型）。"""

import json
import os
import struct
import tempfile
import shutil


def _pad4(data, pad=b"\x00"):
    extra = (-len(data)) % 4
    return data + pad * extra


def _build_glb(positions, indices, node=None):
    """positions: [(x,y,z)...]；indices: [i,j,k,...]（uint32）；node: 可选 glTF 节点（带 translation 等）。"""
    pos_blob = b"".join(struct.pack("<fff", *p) for p in positions)
    idx_blob = b"".join(struct.pack("<I", i) for i in indices)
    pos_blob = _pad4(pos_blob)
    idx_blob = _pad4(idx_blob)
    blob = pos_blob + idx_blob
    gltf = {
        "asset": {"version": "2.0"},
        "buffers": [{"byteLength": len(blob)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(pos_blob), "target": 34962},
            {"buffer": 0, "byteOffset": len(pos_blob), "byteLength": len(idx_blob), "target": 34963},
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(positions), "type": "VEC3"},
            {"bufferView": 1, "componentType": 5125, "count": len(indices), "type": "SCALAR"},
        ],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1}]}],
        "nodes": [node if node is not None else {"mesh": 0}],
        "scenes": [{"nodes": [0]}],
        "scene": 0,
    }
    json_blob = _pad4(json.dumps(gltf).encode("utf-8"), b" ")
    length = 12 + 8 + len(json_blob) + 8 + len(blob)
    return (struct.pack("<III", 0x46546C67, 2, length) +
            struct.pack("<II", len(json_blob), 0x4E4F534A) + json_blob +
            struct.pack("<II", len(blob), 0x004E4942) + blob)


def _box_positions(w, d, h):
    """底面中心在原点、尺寸 w(x) × h(y) × d(z) 的盒子 8 个顶点。"""
    x, z = w / 2.0, d / 2.0
    return [(-x, 0.0, -z), (x, 0.0, -z), (x, 0.0, z), (-x, 0.0, z),
            (-x, h, -z), (x, h, -z), (x, h, z), (-x, h, z)]


BOX_INDICES = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7,
               0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6,
               1, 2, 6, 1, 6, 5, 0, 4, 7, 0, 7, 3]


def glb_box(w, d, h, translation=None):
    """盒子的 GLB。给 translation 时按 _normalized 节点模式包一层父节点（translation + child mesh）。"""
    positions = _box_positions(w, d, h)
    if translation is None:
        return _build_glb(positions, BOX_INDICES, {"mesh": 0})
    base = _build_glb(positions, BOX_INDICES, {"mesh": 0})
    # 重新生成带两层节点的 GLB：nodes[0] 带 translation，children=[1]；nodes[1] 挂 mesh
    pos_blob = b"".join(struct.pack("<fff", *p) for p in positions)
    idx_blob = b"".join(struct.pack("<I", i) for i in BOX_INDICES)
    pos_blob = _pad4(pos_blob)
    idx_blob = _pad4(idx_blob)
    blob = pos_blob + idx_blob
    gltf = {
        "asset": {"version": "2.0"},
        "buffers": [{"byteLength": len(blob)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(pos_blob), "target": 34962},
            {"buffer": 0, "byteOffset": len(pos_blob), "byteLength": len(idx_blob), "target": 34963},
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(positions), "type": "VEC3"},
            {"bufferView": 1, "componentType": 5125, "count": len(idx_blob) // 4, "type": "SCALAR"},
        ],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1}]}],
        "nodes": [{"name": "_normalized", "translation": list(translation), "children": [1]}, {"mesh": 0}],
        "scenes": [{"nodes": [0]}],
        "scene": 0,
    }
    json_blob = _pad4(json.dumps(gltf).encode("utf-8"), b" ")
    length = 12 + 8 + len(json_blob) + 8 + len(blob)
    return (struct.pack("<III", 0x46546C67, 2, length) +
            struct.pack("<II", len(json_blob), 0x4E4F534A) + json_blob +
            struct.pack("<II", len(blob), 0x004E4942) + blob)


class ModelLibrary(object):
    """临时模型库目录。add_model(name, w, d, h, ..., glb=bytes 或 None, meta=True)。"""

    def __init__(self):
        self.root = tempfile.mkdtemp(prefix="scene-tree-models-")

    def add_model(self, name, w, d, h, glb=None, translation=None):
        directory = os.path.join(self.root, name)
        os.makedirs(directory, exist_ok=True)
        meta = {"id": name, "name": name, "category": "test",
                "dimensions": {"w": w, "d": d, "h": h},
                "source": {"type": "glb" if glb is not None else "primitive", "shape": "box"}}
        with open(os.path.join(directory, "meta.json"), "w", encoding="utf-8") as handle:
            json.dump(meta, handle)
        if glb is not None:
            with open(os.path.join(directory, "model.glb"), "wb") as handle:
                handle.write(glb)
        elif translation is not None:
            with open(os.path.join(directory, "model.glb"), "wb") as handle:
                handle.write(glb_box(w, d, h, translation))
        return os.path.join(directory, "model.glb")

    def dispose(self):
        shutil.rmtree(self.root, ignore_errors=True)
