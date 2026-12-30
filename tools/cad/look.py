"""Makes machine_look.glb: the real CAD shapes, tidied so a browser draws them fast.

Used by export_sim.py. Parts that move together and share a colour are merged
into one mesh, because many separate parts slow a page down more than triangles.
Each moving part also gets one mesh of outlines, like those of a CAD program.
"""
import json
import re
import struct
from collections import defaultdict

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


def outline(points, corners, angle):
    """The lines a CAD program draws: sharp corners and open borders of one part."""
    _, first, same = np.unique(np.round(points, 3), axis=0, return_index=True, return_inverse=True)
    t = same.ravel()[corners.ravel().astype(np.int64)].reshape(-1, 3)
    t = t[(t[:, 0] != t[:, 1]) & (t[:, 1] != t[:, 2]) & (t[:, 0] != t[:, 2])]
    p = points[first]
    n = np.cross(p[t[:, 1]] - p[t[:, 0]], p[t[:, 2]] - p[t[:, 0]])
    length = np.linalg.norm(n, axis=1)
    t, n = t[length > 1e-9], n[length > 1e-9] / length[length > 1e-9][:, None]
    edges = np.sort(np.vstack([t[:, [0, 1]], t[:, [1, 2]], t[:, [2, 0]]]), axis=1)
    faces = np.tile(np.arange(len(t)), 3)
    order = np.lexsort((edges[:, 1], edges[:, 0]))
    edges, faces = edges[order], faces[order]
    start = np.flatnonzero(np.r_[True, (edges[1:] != edges[:-1]).any(axis=1)])
    size = np.diff(np.r_[start, len(edges)])
    sharp = size != 2
    pair = start[size == 2]
    sharp[size == 2] = (n[faces[pair]] * n[faces[pair + 1]]).sum(axis=1) < np.cos(np.radians(angle))
    return p[edges[start[sharp]]].reshape(-1, 3)


def collect(raw, rules, is_station):
    """Reads SolidCraft's own GLB. Returns {(node, name prefix, colour): [points, normals, triangles]}."""
    gltf, data = read_glb(raw)
    look, merged, skipped = rules["look"], defaultdict(lambda: ([], [], [])), 0
    lines = defaultdict(list)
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
            for p in gltf["meshes"][node["mesh"]]["primitives"]:
                points = values(p["attributes"]["POSITION"]) @ here[:3, :3].T + here[:3, 3]
                size = np.ptp(points, axis=0).max()
                fine = re.search(look["small_parts_path"], "/".join(path))
                if where[1] != "frame_cal" and (size < (look["small_parts_min_size"] if fine else look["min_size"])
                                                or re.match(look["skip"], node["name"])):
                    skipped += 1
                    continue
                group = path[0].rsplit(":", 1)[0]
                color = linear(rules["groups"].get(group, rules["toggle"])["look"])
                if "material" in p and re.search(look["own_color"], "/".join(path + [node["name"]])):
                    color = gltf["materials"][p["material"]].get("pbrMetallicRoughness", {}).get("baseColorFactor", color)
                key = where + (tuple(round(c, 2) for c in color[:3]),)
                lists = merged[key]
                first = sum(len(x) for x in lists[0])
                lists[0].append(points)
                lines[where].append(outline(points, values(p["indices"]), look["line_angle"]))
                lists[1].append(values(p["attributes"]["NORMAL"]) @ here[:3, :3].T)
                lists[2].append(values(p["indices"]).ravel().astype(np.int64) + first)
        for child in node.get("children", []):
            walk(child, here, path + [node["name"]])

    root = gltf["nodes"][gltf["scenes"][0]["nodes"][0]]     # its transform only turns mm, Z up into metres, Y up
    for child in root["children"]:
        walk(child, np.eye(4), [])
    return merged, lines, skipped


def write_look(raw, machine, out, rules, is_station):
    """`machine` is the glTF of machine.glb. The new file has the same nodes, without the boxes."""
    merged, lines, skipped = collect(raw, rules, is_station)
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
    return {"triangles": triangles, "meshes": len(new["meshes"]), "skipped": skipped, "lines": segments}
