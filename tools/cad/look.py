"""Makes machine_look.glb: the real CAD shapes, tidied so a browser draws them fast.

Used by export_sim.py. Parts that move together and share a colour are merged
into one mesh, because many separate parts slow a page down more than triangles.
Each moving part also gets one mesh of outlines, like those of a CAD program.
"""
import json
import re
import struct
from collections import defaultdict
from pathlib import Path

import numpy as np

TYPES = {5126: "<f4", 5125: "<u4", 5123: "<u2", 5121: "u1"}


def read_glb(path):
    data = path.read_bytes()
    size = struct.unpack("<I", data[12:16])[0]
    return json.loads(data[20:20 + size]), data[28 + size:]


def matrix(node):
    if "matrix" in node:
        return np.array(node["matrix"], float).reshape(4, 4).T
    x, y, z, w = node.get("rotation", [0, 0, 0, 1])
    m = np.eye(4)
    m[:3, :3] = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                          [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                          [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]) * node.get("scale", [1, 1, 1])
    m[:3, 3] = node.get("translation", [0, 0, 0])
    return m


def linear(color):
    """glTF wants colours without the screen's gamma."""
    return [((c / 255 + 0.055) / 1.055) ** 2.4 if c > 10 else c / 3294.6 for c in bytes.fromhex(color[1:])]


class RealShapes:
    """ADAM_SIM.sc has some parts filled or simplified, so that they are solid for
    simulation. real_shapes.npz keeps their true shapes, taken from the original
    CAD, in the same part coordinates. Frame bars are plain bars in ADAM_SIM.sc and
    get the real slotted profile, stretched to the length of the bar."""

    def __init__(self, sections):
        data = np.load(Path(__file__).with_name("real_shapes.npz"))
        self.shapes = {n[:-2]: (data[n].astype(float), data[n[:-2] + "|n"] / 127, data[n[:-2] + "|t"].ravel().astype(np.int64))
                       for n in data.files if n.endswith("|p")}
        # Volume of the simplified part: tells whether it was edited in the CAD since.
        self.volume = {n[:-2]: float(data[n]) for n in data.files if n.endswith("|v")}
        self.sections, self.used, self.changed = sections, 0, set()

    def __call__(self, name, points, normals, corners):
        low, high = points.min(0), points.max(0)
        if name in self.shapes:
            real = self.shapes[name]
            size = real[0].max(0) - real[0].min(0)
            a, b, c = points[corners.reshape(-1, 3)].transpose(1, 0, 2)
            volume = (a * np.cross(b, c)).sum() / 6
            same = abs(volume - self.volume[name]) < 0.01 * self.volume[name]
            # The carriages' real shape is up to 9 mm larger: grease nipples and a sensor tab.
            if same and (np.abs((high - low) - size) < 16).all() and (np.abs((low + high - real[0].min(0) - real[0].max(0)) / 2) < 5).all():
                self.used += 1
                return real
            self.changed.add(name)
        if len(corners) == 36:              # twelve triangles: a plain bar
            size = high - low
            order = np.argsort(size, kind="stable")
            for shape, section in self.sections.items():
                if size[order[2]] > 150 and np.allclose(size[order[:2]], section, atol=0.1):
                    return self.bar(shape, low, high, order)
        return points, normals, corners

    def bar(self, shape, low, high, order):
        points, normals, corners = self.shapes[shape]
        lo, hi = points.min(0), points.max(0)
        source = np.argsort(hi - lo, kind="stable")
        new, turned = np.empty_like(points), np.empty_like(normals)
        for to, of in zip(order, source):
            new[:, to] = low[to] + (points[:, of] - lo[of]) * (high[to] - low[to]) / (hi[of] - lo[of])
            turned[:, to] = normals[:, of]
        swap = np.zeros((3, 3))
        swap[order, source] = 1
        if np.linalg.det(swap) < 0:         # mirrored: keep the surfaces facing out
            corners = corners.reshape(-1, 3)[:, ::-1].ravel()
        self.used += 1
        return new, turned, corners


def outline(points, normals, corners, angle):
    """The lines a CAD program draws: where two surfaces meet at an angle. It
    compares surface directions, not triangles, so round surfaces get no lines."""
    _, first, same = np.unique(np.round(points, 3), axis=0, return_index=True, return_inverse=True)
    own = corners.ravel().astype(np.int64).reshape(-1, 3)
    t = same.ravel()[own]
    good = (t[:, 0] != t[:, 1]) & (t[:, 1] != t[:, 2]) & (t[:, 0] != t[:, 2])
    own, t = own[good], t[good]
    ends = np.vstack([t[:, [0, 1]], t[:, [1, 2]], t[:, [2, 0]]])
    vertex = np.vstack([own[:, [0, 1]], own[:, [1, 2]], own[:, [2, 0]]])
    flip = ends[:, 0] > ends[:, 1]
    ends[flip], vertex[flip] = ends[flip][:, ::-1], vertex[flip][:, ::-1]
    order = np.lexsort((ends[:, 1], ends[:, 0]))
    ends, vertex = ends[order], vertex[order]
    start = np.flatnonzero(np.r_[True, (ends[1:] != ends[:-1]).any(axis=1)])
    size = np.diff(np.r_[start, len(ends)])
    sharp = size != 2
    pair = start[size == 2]
    turn = [(normals[vertex[pair, k]] * normals[vertex[pair + 1, k]]).sum(axis=1) for k in (0, 1)]
    sharp[size == 2] = np.minimum(*turn) < np.cos(np.radians(angle))
    return points[first][ends[start[sharp]]].reshape(-1, 3)


def collect(raw, rules, is_station):
    """Reads SolidCraft's own GLB. Returns {(node, name prefix, colour): [points, normals, triangles]}."""
    gltf, data = read_glb(raw)
    look, merged, skipped = rules["look"], defaultdict(lambda: ([], [], [])), 0
    lines, real = defaultdict(list), RealShapes(look["bar_sections"])
    for name in gltf.get("extensionsRequired", []):
        raise ValueError(f"unexpected glTF extension {name}")

    def values(index):
        a = gltf["accessors"][index]
        view, width = gltf["bufferViews"][a["bufferView"]], 3 if a["type"] == "VEC3" else 1
        kind = np.dtype(TYPES[a["componentType"]])
        if view.get("byteStride", width * kind.itemsize) != width * kind.itemsize:
            raise ValueError("interleaved data is not supported")
        return np.frombuffer(data, kind, a["count"] * width,
                             view.get("byteOffset", 0) + a.get("byteOffset", 0)).reshape(-1, width)

    def target(name, path):
        group = path[0].rsplit(":", 1)[0]
        if re.fullmatch(r"toggle_\d+", group):
            part = path[1] if len(path) > 1 else name
            if "link" in part:          # moves on its own path, see simplify.toml
                return None
            link = "arm" if re.search("arm|tip", part) else "handle" if "handle" in part else "base"
            return f"{group}_{link}", f"{group}_{link}"
        if group not in rules["groups"]:
            return None
        return group, "frame_cal" if is_station(dict(name=name, path=path, group=group)) else group

    def walk(index, above, path):
        nonlocal skipped
        node = gltf["nodes"][index]
        here = above @ matrix(node)
        if "mesh" in node and path and (where := target(node["name"], path)):
            # A part can be stored in several pieces, one per colour: judge it as a whole.
            points, normals, pieces, count = [], [], [], 0
            for p in gltf["meshes"][node["mesh"]]["primitives"]:
                points.append(values(p["attributes"]["POSITION"]))
                normals.append(values(p["attributes"]["NORMAL"]))
                pieces.append((p.get("material"), values(p["indices"]).ravel().astype(np.int64) + count))
                count += len(points[-1])
            corners = np.concatenate([c for _, c in pieces])
            points, normals, shape = real(node["name"], np.vstack(points), np.vstack(normals), corners)
            if shape is not corners:
                pieces, corners = [(max(pieces, key=lambda x: len(x[1]))[0], shape)], shape
            points, normals = points @ here[:3, :3].T + here[:3, 3], normals @ here[:3, :3].T
            size = np.ptp(points, axis=0).max()
            fine = re.search(look["small_parts_path"], "/".join(path))
            if where[1] != "frame_cal" and (size < (look["small_parts_min_size"] if fine else look["min_size"])
                                            or re.match(look["skip"], node["name"])):
                skipped += 1
            else:
                lines[where].append(outline(points, normals, corners, look["line_angle"]))
                group = path[0].rsplit(":", 1)[0]
                for material, corners in pieces:
                    color = linear(rules["groups"].get(group, rules["toggle"])["look"])
                    if material is not None and re.search(look["own_color"], "/".join(path + [node["name"]])):
                        color = gltf["materials"][material].get("pbrMetallicRoughness", {}).get("baseColorFactor", color)
                    lists = merged[where + (tuple(round(c, 2) for c in color[:3]),)]
                    first = sum(len(x) for x in lists[0])
                    used, corners = np.unique(corners, return_inverse=True)
                    lists[0].append(points[used])
                    lists[1].append(normals[used])
                    lists[2].append(corners.ravel() + first)
        for child in node.get("children", []):
            walk(child, here, path + [node["name"]])

    root = gltf["nodes"][gltf["scenes"][0]["nodes"][0]]     # its transform only turns mm, Z up into metres, Y up
    for child in root["children"]:
        walk(child, np.eye(4), [])
    return merged, lines, skipped, real


def write_look(raw, machine, out, rules, is_station):
    """`machine` is the glTF of machine.glb. The new file has the same nodes, without the boxes."""
    merged, lines, skipped, real = collect(raw, rules, is_station)
    new = {"asset": {"version": "2.0", "generator": "ADAM export_sim.py"}, "scene": 0, "scenes": [{"nodes": [0]}],
           "nodes": [], "meshes": [], "materials": [], "accessors": [], "bufferViews": [], "buffers": []}
    index, pivot, data = {}, {}, bytearray()

    def copy(i, parent, origin):
        node = machine["nodes"][i]
        if "mesh" in node:
            return
        if parent is not None:
            origin = origin + np.array(node.get("translation", [0, 0, 0]))
        index[node["name"]], pivot[node["name"]] = len(new["nodes"]), origin
        new["nodes"].append({k: v for k, v in node.items() if k != "children"})
        if parent is not None:
            new["nodes"][parent].setdefault("children", []).append(len(new["nodes"]) - 1)
        for child in node.get("children", []):
            copy(child, index[node["name"]], origin)

    copy(0, None, np.zeros(3))

    def store(array, component, kind, purpose, **extra):
        raw_bytes = array.tobytes()
        new["bufferViews"].append({"buffer": 0, "byteOffset": len(data), "byteLength": len(raw_bytes), "target": purpose})
        data.extend(raw_bytes + b"\0" * (-len(raw_bytes) % 4))
        new["accessors"].append({"bufferView": len(new["bufferViews"]) - 1, "componentType": component,
                                 "count": len(array), "type": kind, **extra})
        return len(new["accessors"]) - 1

    colors, count, triangles = {}, defaultdict(int), 0
    for (node, prefix, color), (points, normals, corners) in sorted(merged.items(), key=lambda x: x[0]):
        points = np.round(np.vstack(points) - pivot[node], 2)
        normals = np.vstack(normals)
        normals = normals / np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-9)
        _, keep, back = np.unique(np.hstack([points, np.round(normals, 2)]), axis=0, return_index=True, return_inverse=True)
        points, normals = points[keep].astype("<f4"), normals[keep].astype("<f4")
        t = back.ravel()[np.concatenate(corners)].reshape(-1, 3)
        t = t[(t[:, 0] != t[:, 1]) & (t[:, 1] != t[:, 2]) & (t[:, 0] != t[:, 2])].ravel()
        triangles += len(t) // 3
        if color not in colors:
            colors[color] = len(new["materials"])
            new["materials"].append({"pbrMetallicRoughness": {"baseColorFactor": [*color, 1],
                                                              "metallicFactor": 0, "roughnessFactor": 0.85}})
        count[prefix] += 1
        name, small = f"{prefix}_look_{count[prefix]}", len(points) < 65536
        new["meshes"].append({"name": name, "primitives": [{"attributes": {
            "POSITION": store(points, 5126, "VEC3", 34962, min=points.min(0).tolist(), max=points.max(0).tolist()),
            "NORMAL": store(normals, 5126, "VEC3", 34962)},
            "indices": store(t.astype("<u2" if small else "<u4"), 5123 if small else 5125, "SCALAR", 34963),
            "material": colors[color]}]})
        new["nodes"].append({"name": name, "mesh": len(new["meshes"]) - 1})
        new["nodes"][index[node]].setdefault("children", []).append(len(new["nodes"]) - 1)

    segments = 0
    ink = len(new["materials"])
    new["materials"].append({"name": "lines", "pbrMetallicRoughness": {"baseColorFactor": [0.0168, 0.0194, 0.0242, 1],
                                                                              "metallicFactor": 0, "roughnessFactor": 1}})
    for (node, prefix), sets in sorted(lines.items()):
        points = np.round(np.vstack(sets) - pivot[node], 2).astype("<f4")
        points, back = np.unique(points, axis=0, return_inverse=True)
        t = back.ravel()
        segments += len(t) // 2
        name, small = f"{prefix}_look_lines", len(points) < 65536
        new["meshes"].append({"name": name, "primitives": [{"mode": 1, "attributes": {
            "POSITION": store(points, 5126, "VEC3", 34962, min=points.min(0).tolist(), max=points.max(0).tolist())},
            "indices": store(t.astype("<u2" if small else "<u4"), 5123 if small else 5125, "SCALAR", 34963), "material": ink}]})
        new["nodes"].append({"name": name, "mesh": len(new["meshes"]) - 1})
        new["nodes"][index[node]].setdefault("children", []).append(len(new["nodes"]) - 1)

    empty = [g for g in rules["groups"] if not count[g]]
    if empty:
        raise ValueError(f"nothing to draw in {', '.join(empty)}")
    new["buffers"] = [{"byteLength": len(data)}]
    text = json.dumps(new, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    out.write_bytes(struct.pack("<III", 0x46546C67, 2, 28 + len(text) + len(data))
                    + struct.pack("<II", len(text), 0x4E4F534A) + text
                    + struct.pack("<II", len(data), 0x004E4942) + bytes(data))
    return {"triangles": triangles, "meshes": len(new["meshes"]), "skipped": skipped, "lines": segments,
            "real": real.used, "changed": sorted(real.changed)}
