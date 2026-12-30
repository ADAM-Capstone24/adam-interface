"""Turns the ADAM CAD (a SolidCraft .sc file) into the simulation's model files.

    python tools/cad/export_sim.py path/to/ADAM_SIM.sc

Writes machine.glb, machine_look.glb, tool_*.glb and kinematics.json to
adam/web/sim/model. Needs Python 3.11+, numpy and SolidCraft (solidcraft-cli on the PATH). The CAD file is
copied first and never changed. See docs/cad-export.md.
"""
import argparse
import json
import math
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path

try:
    from look import write_look
except ModuleNotFoundError:
    sys.exit("numpy is missing. Install it with:  python -m pip install numpy")

HERE = Path(__file__).resolve().parent
OUT = HERE.parent.parent / "adam" / "web" / "sim" / "model"
AXES = {"Y": "top_y", "X": "top_x", "Z": "top_z", "V": "bottom_v", "U": "bottom_u", "W": "bottom_w"}


def fail(text):
    sys.exit(f"STOPPED: {text}\nNothing was written.")


class Cad:
    """Talks to a windowless SolidCraft over its MCP interface."""

    def __init__(self, path: Path):
        exe = shutil.which("solidcraft-cli") or fail("solidcraft-cli was not found. Is SolidCraft installed and on the PATH?")
        self.count = 0
        self.log = open(path.parent / "cad.log", "w")
        self.process = subprocess.Popen(
            [exe, "mcp", "--headless", "--in", str(path), "--allow-path", str(path.parent), "--all-tools", "--compact"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, cwd=path.parent)
        self.request("initialize", {"protocolVersion": "2024-11-05", "capabilities": {},
                                    "clientInfo": {"name": "export_sim", "version": "1"}})
        self.send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def send(self, message):
        self.process.stdin.write((json.dumps(message) + "\n").encode())
        self.process.stdin.flush()

    def request(self, method, params):
        self.count += 1
        self.send({"jsonrpc": "2.0", "id": self.count, "method": method, "params": params})
        while line := self.process.stdout.readline():
            reply = json.loads(line)
            if reply.get("id") == self.count:
                if "error" in reply:
                    fail(f"SolidCraft: {reply['error']}")
                return reply["result"]
        fail("SolidCraft closed unexpectedly")

    def tool(self, tool_name, **arguments):
        reply = self.request("tools/call", {"name": tool_name, "arguments": arguments})
        text = "".join(c.get("text", "") for c in reply["content"])
        if reply.get("isError"):
            fail(f"SolidCraft {arguments.get('id', tool_name)}: {text[:500]}")
        return json.JSONDecoder().raw_decode(text)[0]

    def command(self, command_id, **params):
        return self.tool("call_command", id=command_id, params=params)

    def close(self):
        self.process.stdin.close()
        try:
            self.process.wait(20)
        except subprocess.TimeoutExpired:
            self.process.kill()
        self.log.close()


def read_cad(path, home, raw, tolerance):
    """Moves every joint home, then returns parts, joints and placements, and
    saves the real shapes in that pose to `raw`."""
    cad = Cad(path)
    try:
        joints = {j["name"]: j for j in cad.command("joint.list", quiet=True)["joints"]}
        missing = [n for n in home if n not in joints]
        if missing:
            fail(f"these joints are missing from the CAD: {', '.join(missing)}")
        wanted = dict(home) | {n: 0 for n in joints if re.fullmatch(r"toggle_\d+_handle", n)}
        for name, value in wanted.items():
            if abs(joints[name]["values"][0]["value"] - value) > 1e-6:
                cad.command("joint.drive", joint=name, value=value, quiet=True)
        listing = cad.command("joint.list", quiet=True)
        if listing["conflicts"] or listing["errors"]:
            fail(f"the CAD has joint problems: {listing['conflicts'] or listing['errors']}")
        components = {c["id"]: c for c in cad.command("component.list", compact=False)["components"]}
        measured = {b["name"]: b for b in cad.tool("measure", summary=True)["bodies"]}
        cad.command("file.export", path=str(raw), format="glb", chord=tolerance, overwrite=True)
    finally:
        cad.close()

    # A part placed once has a plain name; other placements add "(path)" to it.
    placed = []

    def walk(component, path):
        for body in component["bodies"]:
            placed.append((body, path))
        for child in component["children"]:
            walk(components[child["component"]], path + [child["name"]])

    walk(components[0], [])
    parts, lost = [], []
    for body, path in placed:
        full = f"{body} ({'/'.join(path)})"
        item = measured.pop(full, None)
        if item is None:
            lost.append((body, path))
        else:
            parts.append(dict(name=body, path=path, item=item))
    for body, path in lost:
        item = measured.pop(body, None)
        if item is None:
            fail(f"could not find where '{body}' is placed ({'/'.join(path)}). Give that part a unique name in the CAD.")
        parts.append(dict(name=body, path=path, item=item))
    for p in parts:
        if not p["item"]["closed"]:
            fail(f"'{p['name']}' is not a closed solid")
        p["box"] = p["item"]["bbox"]["min"] + p["item"]["bbox"]["max"]
        p["group"] = p["path"][0].rsplit(":", 1)[0] if p["path"] else None
    joints = {j["name"]: j for j in listing["joints"]}
    return parts, joints, components


def union(boxes):
    return [min(b[k] for b in boxes) for k in range(3)] + [max(b[k] for b in boxes) for k in range(3, 6)]


def fits(rule, p):
    return (("group" not in rule or rule["group"] == p["group"])
            and ("match" not in rule or re.match(rule["match"], p["name"]))
            and ("path" not in rule or re.search(rule["path"], "/".join(p["path"]))))


def simplify(parts, rules):
    """Returns {group: {node name: shape}} and a report of automatic choices."""
    named, shapes, report = {}, {}, {"automatic": [], "skipped": []}
    loose = [p["name"] for p in parts if p["group"] is None]
    if loose:
        fail(f"these parts are in no group: {', '.join(loose[:10])}. Move each into a top-level component such as 'frame'.")
    known = set(rules["groups"]) | set(rules["not_in_machine"]["components"])
    strange = {p["group"] for p in parts if p["group"] not in known and not re.fullmatch(r"toggle_\d+", p["group"])}
    if strange:
        fail(f"unknown top-level components: {', '.join(sorted(strange))}. Put the parts in an existing group, or add the group to simplify.toml.")

    for p in sorted(parts, key=lambda p: p["box"]):
        group = p["group"]
        if group not in rules["groups"] or any(fits(r, p) for r in rules["ignore"]):
            continue
        rule = next((r for r in rules["part"] if fits(r, p)), None)
        clean = re.sub(r"[^A-Za-z0-9]+", "_", p["name"]).strip("_")
        if rule is None:
            size = max(p["box"][k + 3] - p["box"][k] for k in range(3))
            if size < rules["automatic"]["min_size"]:
                report["skipped"].append(p["name"])
                continue
            rule, name = {}, clean if clean.startswith(group + "_") else f"{group}_{clean}"
            while (group, name) in named:
                name += "_more"
            report["automatic"].append(name)
        else:
            if not rule["name"]:
                continue
            c = [(p["box"][k] + p["box"][k + 3]) / 2 for k in range(3)]
            name = rule["name"].replace("{n}", "\0").format(
                lr="L" if c[0] < 160 else "R", fr="front" if c[1] < 315 else "rear",
                tb="top" if c[2] > 200 else "bottom", yv="Y" if c[2] > 200 else "V", g=group,
                part=clean.removeprefix("cal_station_"))
            if "\0" in name:
                i = 1
                while (group, name.replace("\0", str(i))) in named:
                    i += 1
                name = name.replace("\0", str(i))
            if "{part}" in rule["name"]:
                i, first = 2, name
                while (group, name) in named:
                    name, i = f"{first}_{i}", i + 1
        named.setdefault((group, name), (rule, []))[1].append(p["box"])

    for (group, name), (rule, boxes) in named.items():
        b, add = union(boxes), shapes.setdefault(group, {})
        x0, y0, z0, x1, y1, z1 = b
        shape = rule.get("shape", "box")
        if shape == "box":
            add[name] = ("box", b)
        elif shape == "boxes":
            for key, box in rule["boxes"].items():
                add[f"{name}_{key}"] = ("box", box)
        elif shape == "u_plate":
            arm, back = rule["arm"], y1 - rule["back"]
            add[name + "_L"] = ("box", [x0, y0, z0, x0 + arm, back, z1])
            add[name + "_R"] = ("box", [x1 - arm, y0, z0, x1, back, z1])
            add[name + "_rear"] = ("box", [x0, back, z0, x1, y1, z1])
        elif shape == "open_box":
            t = rule["wall"]
            y0, y1 = y0 + rule["back_offset"], y1 - rule["front_trim"]
            add[name + "_back"] = ("box", [x0, y0, z0, x1, y0 + t, z1])
            add[name + "_left"] = ("box", [x0, y0 + t, z0, x0 + t, y1, z1])
            add[name + "_right"] = ("box", [x1 - t, y0 + t, z0, x1, y1, z1])
            add[name + "_bottom"] = ("box", [x0 + t, y0 + t, z0, x1 - t, y1, z0 + t])
            add[name + "_top"] = ("box", [x0 + t, y0 + t, z1 - t, x1 - t, y1, z1])
        elif shape == "cylinders":
            up = group.startswith("top")
            for key, (r, a, c) in rule["cylinders"].items():
                lo, hi = (z0 + a, z0 + c) if up else (z1 - c, z1 - a)
                add[f"{name}_{key}"] = ("cylinder", [(x0 + x1) / 2, (y0 + y1) / 2, r, lo, hi])
    return shapes, report


# --- glTF ------------------------------------------------------------------
class Glb:
    """A minimal glTF writer. Geometry is in mm, Z up; the root node converts."""

    def __init__(self, name):
        self.data = bytearray()
        s = math.sqrt(0.5)
        self.json = {"asset": {"version": "2.0", "generator": "ADAM export_sim.py"}, "scene": 0,
                     "scenes": [{"nodes": [0]}],
                     "nodes": [{"name": name, "rotation": [-s, 0, 0, s], "scale": [0.001] * 3, "children": []}],
                     "meshes": [], "materials": [], "accessors": [], "bufferViews": [], "buffers": []}
        self.colors = {}

    def node(self, name, parent=0, translation=None, mesh=None):
        node = {"name": name}
        if translation and any(translation):
            node["translation"] = translation
        if mesh is not None:
            node["mesh"] = mesh
        self.json["nodes"].append(node)
        index = len(self.json["nodes"]) - 1
        self.json["nodes"][parent].setdefault("children", []).append(index)
        return index

    def accessor(self, values, code, kind, component, target):
        raw = struct.pack(f"<{len(values)}{code}", *values)
        self.data += b"\0" * (-len(self.data) % 4)
        self.json["bufferViews"].append({"buffer": 0, "byteOffset": len(self.data), "byteLength": len(raw), "target": target})
        self.data += raw
        width = {"VEC3": 3, "SCALAR": 1}[kind]
        item = {"bufferView": len(self.json["bufferViews"]) - 1, "componentType": component, "count": len(values) // width, "type": kind}
        if kind == "VEC3" and target == 34962:
            stored = struct.unpack(f"<{len(values)}f", raw)
            item |= {"min": [min(stored[k::3]) for k in range(3)], "max": [max(stored[k::3]) for k in range(3)]}
        self.json["accessors"].append(item)
        return len(self.json["accessors"]) - 1

    def material(self, color):
        if color not in self.colors:
            linear = [((c / 255 + 0.055) / 1.055) ** 2.4 if c > 10 else c / 3294.6 for c in bytes.fromhex(color[1:])]
            self.json["materials"].append({"name": color, "pbrMetallicRoughness": {
                "baseColorFactor": [round(c, 5) for c in linear] + [1], "metallicFactor": 0, "roughnessFactor": 0.6}})
            self.colors[color] = len(self.json["materials"]) - 1
        return self.colors[color]

    def mesh(self, name, points, normals, triangles, color):
        self.json["meshes"].append({"name": name, "primitives": [{
            "attributes": {"POSITION": self.accessor([v for p in points for v in p], "f", "VEC3", 5126, 34962),
                           "NORMAL": self.accessor([v for n in normals for v in n], "f", "VEC3", 5126, 34962)},
            "indices": self.accessor(triangles, "H", "SCALAR", 5123, 34963), "material": self.material(color)}]})
        return len(self.json["meshes"]) - 1

    def save(self, path):
        self.data += b"\0" * (-len(self.data) % 4)
        self.json["buffers"] = [{"byteLength": len(self.data)}]
        text = json.dumps(self.json, separators=(",", ":")).encode()
        text += b" " * (-len(text) % 4)
        path.write_bytes(struct.pack("<III", 0x46546C67, 2, 28 + len(text) + len(self.data))
                         + struct.pack("<II", len(text), 0x4E4F534A) + text
                         + struct.pack("<II", len(self.data), 0x004E4942) + bytes(self.data))


def box_mesh(b, o=(0, 0, 0)):
    lo, hi = [b[k] - o[k] for k in range(3)], [b[k + 3] - o[k] for k in range(3)]
    points, normals, triangles = [], [], []
    for axis in range(3):
        u, v = (axis + 1) % 3, (axis + 2) % 3
        for side in (0, 1):
            first = len(points)
            for a, c in ((0, 0), (1, 0), (1, 1), (0, 1)):
                p = [0.0] * 3
                p[axis], p[u], p[v] = (lo, hi)[side][axis], (lo, hi)[a][u], (lo, hi)[c][v]
                points.append(p)
                normals.append([(2 * side - 1) if k == axis else 0 for k in range(3)])
            triangles += [first + i for i in ((0, 1, 2, 0, 2, 3) if side else (0, 2, 1, 0, 3, 2))]
    return points, normals, triangles


def round_mesh(profile, centre=(0, 0), o=(0, 0, 0), steps=32):
    """Turns a list of (radius, z), given from low to high z, about a vertical line."""
    points, normals, triangles = [], [], []
    for (r0, z0), (r1, z1) in zip(profile, profile[1:]):
        length = math.hypot(r1 - r0, z1 - z0)
        if length < 1e-9:
            continue
        nr, nz, first = (z1 - z0) / length, -(r1 - r0) / length, len(points)
        for i in range(steps + 1):
            c, s = math.cos(math.tau * i / steps), math.sin(math.tau * i / steps)
            for r, z in ((r0, z0), (r1, z1)):
                points.append([centre[0] + r * c - o[0], centre[1] + r * s - o[1], z - o[2]])
                normals.append([nr * c, nr * s, nz])
        for i in range(steps):
            a = first + 2 * i
            if r0 > 0:
                triangles += [a, a + 2, a + 1]
            if r1 > 0:
                triangles += [a + 1, a + 2, a + 3]
    return points, normals, triangles


def shape_mesh(shape, o=(0, 0, 0)):
    kind, v = shape
    if kind == "box":
        return box_mesh(v, o)
    x, y, r, z0, z1 = v
    return round_mesh([(0, z0), (r, z0), (r, z1), (0, z1)], (x, y), o)


def tool_profile(tip, other, tool, reach):
    """Rod outline with its tip at -reach and the mounting point at 0."""
    angle, radius, length = math.radians(tool["half_angle"]), tool["rod_diameter"] / 2, tool["rod_length"]

    def end(r):
        points = [(r * math.sin(a), r - r * math.cos(a)) for a in ((math.pi / 2 - angle) * i / 8 for i in range(9))]
        x, z = points[-1]
        return points + [(radius, z + (radius - x) / math.tan(angle))]

    return [(x, z - reach) for x, z in end(tip)] + [(x, length - z - reach) for x, z in reversed(end(other))]


# --- main ------------------------------------------------------------------
def apply(T, p):     # T is column-major: [x axis, y axis, z axis, origin]
    return [sum(T[k][r] * p[k] for k in range(3)) + T[3][r] for r in range(3)]


def multiply(A, B):
    return [[sum(A[k][r] * B[c][k] for k in range(4)) for r in range(4)] for c in range(4)]


IDENTITY = [[float(i == j) for i in range(4)] for j in range(4)]


def rounded(values, digits=4):
    return [round(v, digits) + 0.0 for v in values]


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("cad", type=Path, help="the .sc file to export")
    parser.add_argument("--out", type=Path, default=OUT, help="output folder (default: adam/web/sim/model)")
    args = parser.parse_args()
    if not args.cad.is_file():
        fail(f"{args.cad} does not exist")
    rules = tomllib.loads((HERE / "simplify.toml").read_text(encoding="utf-8"))
    kin = json.loads((HERE / "kinematics_base.json").read_text(encoding="utf-8"))

    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as temp:
        export(args, rules, kin, Path(temp))


def export(args, rules, kin, temp):
    copy = temp / "cad.sc"
    shutil.copyfile(args.cad, copy)
    print("Reading the CAD (about a minute)...", flush=True)
    parts, joints, components = read_cad(copy, rules["home"], temp / "raw.glb", rules["look"]["curve_tolerance"])
    shapes, report = simplify(parts, rules)

    # Kinematics: numbers come from the CAD, wording and choices from the base file.
    def limits(name):
        return joints[name]["values"][0]["limits"]

    origin = kin["machine_frame"]["origin_in_cad_mm"]
    for axis in kin["axes"]:
        letter, k = axis["gcode_letter"], axis["direction"].index(1)
        origin[k] = round(joints[letter]["frame_a"]["origin"][k], 4)
    for axis in kin["axes"]:
        letter, k = axis["gcode_letter"], axis["direction"].index(1)
        if abs(joints[letter]["frame_a"]["origin"][k] - origin[k]) > 1e-3:
            fail(f"axis {letter} has a different zero from the other side. Both sides must share one zero.")
        axis |= {"node": AXES[letter], "limits": limits(letter), "home": rules["home"][letter],
                 "exported_pose_value": rules["home"][letter], "cad_coordinate_minus_axis_value": origin[k]}
    kin["machine_frame"]["conversion"] = f"cad = machine + {origin}"
    kin["clamp_width"] |= {"node": "clamp_width", "limits": limits("clamp_width"), "home": rules["home"]["clamp_width"]}
    hinge = rounded(joints["box_door"]["frame_a"]["origin"])
    kin["box_door"] |= {"node": "box_door", "limits": limits("box_door"), "home": 0, "pivot_cad_mm": hinge}
    kin["groups"] = {g: {"node": g, "node_prefix": g + "_", "parent": v.get("parent"), "color": v["color"],
                         "nodes": sorted(shapes.get(g, {}))} for g, v in rules["groups"].items()}
    empty = [g for g in rules["groups"] if not shapes.get(g)]
    if empty:
        fail(f"these groups have no parts: {', '.join(empty)}")
    sheet = next((p["box"] for p in parts if p["group"] == "sheet"), None) or fail("the 'sheet' component is missing")
    kin["sheet"] |= {"size_mm": rounded([sheet[3] - sheet[0], sheet[4] - sheet[1]]),
                     "bottom_face_cad_z": round(sheet[2], 4), "bottom_face_machine_z": round(sheet[2] - origin[2], 4) + 0.0,
                     "centre_cad_xy": rounded([(sheet[0] + sheet[3]) / 2, (sheet[1] + sheet[4]) / 2]),
                     "centre_machine_xy": rounded([(sheet[0] + sheet[3]) / 2 - origin[0], (sheet[1] + sheet[4]) / 2 - origin[1]])}
    if abs(sheet[5] - sheet[2] - 1) > 1e-6:
        fail("set sheet_thickness back to 1 mm in the CAD before exporting; the clamps are drawn for that")
    reach = None
    for side in ("top", "bottom"):
        rod = next((p["box"] for p in parts if p["group"] == side + "_tool"), None) or fail(f"the {side}_tool component is empty")
        mount = rounded(joints[side + "_tool_offset"]["frame_a"]["origin"])
        length = round(mount[2] - rod[2] if side == "top" else rod[5] - mount[2], 3)
        if reach is not None and abs(reach - length) > 0.01:
            fail(f"the two tools stick out by different lengths: {reach} and {length} mm")
        reach = length
        kin["tools"]["mount"][side] |= {"node": "tool_mount_" + side, "point_cad_mm": mount}
    if abs(rod[5] - rod[2] - rules["tool"]["rod_length"]) > 0.01:
        fail(f"the rod is {rod[5] - rod[2]:.3f} mm long in the CAD but {rules['tool']['rod_length']} in simplify.toml")
    kin["tools"] |= {"tool_length_from_mount_mm": reach, "rod_diameter_mm": rules["tool"]["rod_diameter"],
                     "rod_length_mm": rules["tool"]["rod_length"],
                     "files": [{"id": i.upper(), "file": f"tool_{i}.glb", "node": f"tool_{i}", "tip_radius_mm": t["tip_radius"]}
                               for i, t in rules["tool"]["tips"].items()]}
    kin["tools"]["offset"]["limits"] = limits("top_tool_offset")

    # Machine
    glb = Glb("machine")
    index, pivots = {}, {"box_door": hinge}
    for group, info in rules["groups"].items():
        o = pivots.get(group, [0, 0, 0])
        index[group] = glb.node(group, index[info["parent"]] if "parent" in info else 0, o)
        for name, shape in shapes[group].items():
            glb.node(name, index[group], mesh=glb.mesh(name, *shape_mesh(shape, o), info["color"]))
    for side, group in (("top", "top_z"), ("bottom", "bottom_w")):
        glb.node("tool_mount_" + side, index[group], kin["tools"]["mount"][side]["point_cad_mm"])

    # Toggle clamps
    top = {c["component"]: c for c in components[0]["children"]}
    ids = {c["id"]: c["name"].rsplit(":", 1)[0] for c in components[0]["children"]}
    toggle, clamps = rules["toggle"], []
    for part_id, placement in sorted(top.items(), key=lambda t: t[1]["name"]):
        name = placement["name"].rsplit(":", 1)[0]
        if not re.fullmatch(r"toggle_\d+", name):
            continue
        base = next((c for c in components[part_id]["children"] if c["name"].startswith("toggle_base")), None)
        bolt, handle = joints.get(name + "_bolted"), joints.get(name + "_handle")
        if not (base and bolt and handle):
            fail(f"{name} needs a toggle_base part and the joints {name}_bolted and {name}_handle")
        T = multiply(placement.get("transform") or IDENTITY, base.get("transform") or IDENTITY)
        carrier = ids.get(bolt["a"])
        if carrier not in ("clamp", "clamp_width"):
            fail(f"{name}_bolted must join the clamp to 'clamp' or 'clamp_width'")
        # Boxes stay boxes only for quarter turns about Z
        if any(min(abs(v), abs(abs(v) - 1)) > 1e-6 for column in T[:3] for v in column[:3]) or abs(T[2][2] - 1) > 1e-6:
            fail(f"{name} is turned by an angle that is not a multiple of 90 degrees")
        spots = {k: rounded(apply(T, p)) for k, p in toggle["pivots"].items()}
        parent = glb.node(name, index[carrier])
        nodes = {"base": glb.node(name + "_base", parent),
                 "arm": glb.node(name + "_arm", parent, spots["arm"]),
                 "handle": glb.node(name + "_handle", parent, spots["handle"])}
        for key, v in (toggle["boxes"] | toggle["cylinders"]).items():
            link = key.split("_")[0]
            if key in toggle["boxes"]:
                a, b = apply(T, v[:3]), apply(T, v[3:])
                shape = ("box", [min(p) for p in zip(a, b)] + [max(p) for p in zip(a, b)])
            else:
                x, y, _ = apply(T, [v[0], v[1], 0])
                shape = ("cylinder", [x, y, v[2], v[3], v[4]])
            mesh = glb.mesh(f"{name}_{key}", *shape_mesh(shape, spots.get(link, (0, 0, 0))), toggle["color"])
            glb.node(f"{name}_{key}", nodes[link], mesh=mesh)
        clamps.append({"name": name, "node": name, "mounted_on": carrier, "axis": rounded(T[1][:3]),
                       "base_node": name + "_base",
                       "arm_node": name + "_arm", "arm_pivot_cad_mm": spots["arm"],
                       "handle_node": name + "_handle", "handle_pivot_cad_mm": spots["handle"],
                       "tip_nodes": [name + "_arm_tip_foot", name + "_arm_tip_rod"]})
    if not clamps:
        fail("no toggle clamps were found")
    kin["toggle_clamps"] |= {"count": len(clamps), "handle_limits_deg": limits(clamps[0]["name"] + "_handle"), "clamps": clamps}
    kin["clamp_width"]["carries"] = [c["name"] for c in clamps if c["mounted_on"] == "clamp_width"]

    names = [n["name"] for n in glb.json["nodes"]]
    doubles = {n for n in names if names.count(n) > 1}
    if doubles:
        fail(f"node names are used twice: {', '.join(sorted(doubles))}")
    unknown = missing_nodes(kin, set(names))
    if unknown:
        fail(f"kinematics.json names nodes that are not in machine.glb: {', '.join(sorted(unknown))}")

    def is_station(p):
        rule = next((r for r in rules["part"] if fits(r, p)), None)
        return bool(rule) and rule["name"].startswith("frame_cal_")

    try:
        look = write_look(temp / "raw.glb", glb.json, temp / "machine_look.glb", rules, is_station)
    except ValueError as error:
        fail(f"the detailed look could not be made: {error}")
    kin["look"] = {"file": "machine_look.glb", "triangles": look["triangles"], "lines": look["lines"], "meshes": look["meshes"],
                   "note": "For drawing only; collisions use machine.glb. It has the same nodes, nesting and pivots, "
                           "with meshes named <node>_look_N and outlines named <node>_look_lines. "
                           "Calibration station meshes are frame_cal_look_N and frame_cal_look_lines."}
    kin = {k: kin[k] for k in sorted(kin, key=lambda k: list(kin).index("glb") + 0.5 if k == "look" else list(kin).index(k))}

    args.out.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(temp / "machine_look.glb", args.out / "machine_look.glb")
    glb.save(args.out / "machine.glb")
    for tip, t in rules["tool"]["tips"].items():
        tool = Glb("tool")
        profile = tool_profile(t["tip_radius"], t["other_end"], rules["tool"], reach)
        tool.node("tool_" + tip, mesh=tool.mesh("tool_" + tip, *round_mesh(profile, steps=48), "#d9d9d9"))
        tool.save(args.out / f"tool_{tip}.glb")
    (args.out / "kinematics.json").write_text(json.dumps(kin, indent=1) + "\n", encoding="utf-8", newline="\n")

    print(f"Read {len(parts)} CAD parts.")
    for g in rules["groups"]:
        print(f"  {g:12} {len(shapes[g]):3} simple shapes")
    print(f"  {'toggles':12} {len(clamps):3} clamps, {len(kin['clamp_width']['carries'])} on the sliding bar")
    print(f"Added automatically, no rule yet: {', '.join(report['automatic']) or 'none'}")
    print(f"Skipped as too small: {', '.join(sorted(set(report['skipped']))) or 'none'}")
    print(f"Detailed look: {look['triangles']} triangles and {look['lines']} lines in {look['meshes']} meshes, {look['skipped']} small parts left out")
    print(f"Real shapes used for {look['real']} parts that are filled or simplified in the CAD")
    for name in look["changed"]:
        print(f"  {name} was changed in the CAD, so it is drawn as it is there")
    for file in sorted(args.out.glob("*.glb")):
        print(f"  {file.name}: {file.stat().st_size / 1024:.0f} KB")
    print(f"Written to {args.out}")


def missing_nodes(kin, names):
    """Every node name used in kinematics.json, except the tools' own files."""
    used = {x["node"] for x in [*kin["axes"], *kin["groups"].values(), kin["clamp_width"], kin["box_door"],
                                *kin["tools"]["mount"].values(), *kin["toggle_clamps"]["clamps"]]}
    for g in kin["groups"].values():
        used |= set(g["nodes"])
    for c in kin["toggle_clamps"]["clamps"]:
        used |= {c["base_node"], c["arm_node"], c["handle_node"], *c["tip_nodes"]}
    for a in kin["axes"]:
        used |= {a["parent"], a["child"]}
    return used - names


if __name__ == "__main__":
    main()
