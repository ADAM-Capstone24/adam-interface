"""The model files, the calibration, and the page's own calculations."""
import json
import re
import shutil
import struct
import subprocess
import sys
from pathlib import Path

import pytest

from adam import homing

SIM = Path(__file__).parent.parent / "adam" / "web" / "sim"
KIN = json.loads((SIM / "model" / "kinematics.json").read_text(encoding="utf-8"))


def names(file):
    data = (SIM / "model" / file).read_bytes()
    assert data[:4] == b"glTF"
    length = struct.unpack("<I", data[12:16])[0]
    gltf = json.loads(data[20:20 + length])
    assert not gltf.get("extensionsRequired"), "the page has no extra decoders"
    return {n.get("name") for n in gltf["nodes"]}


def test_model_files_fit_together():
    found = names(KIN["glb"]["file"])
    needed = {KIN["clamp_width"]["node"], KIN["box_door"]["node"], *KIN["groups"]}
    needed |= {a["node"] for a in KIN["axes"]} | {m["node"] for m in KIN["tools"]["mount"].values()}
    for clamp in KIN["toggle_clamps"]["clamps"]:
        needed |= {clamp["node"], clamp["arm_node"], clamp["handle_node"], *clamp["tip_nodes"]}
    # sim.js finds the clamp opening from these, to test the edges of the sheet
    needed |= {"clamp_plate_left", "clamp_plate_right", "clamp_plate_front", "clamp_width_plate"}
    assert needed <= found
    assert any(n and n.startswith(KIN["calibration_station"]["node_prefix"]) for n in found)
    assert sorted(a["gcode_letter"] for a in KIN["axes"]) == sorted("XYZUVW")
    assert all(a["limits"][0] < a["limits"][1] for a in KIN["axes"])
    for tool in KIN["tools"]["files"]:
        assert tool["node"] in names(tool["file"])


def test_sheet_sizes_and_the_clamps_a_wide_one_goes_without():
    side = [c["name"] for c in KIN["toggle_clamps"]["clamps"] if abs(c["axis"][1]) > 0.5]   # as sim.js finds them
    assert side == [f"toggle_{n:02}" for n in [*range(9, 17), *range(25, 33)]]
    base = json.loads((SIM.parents[2] / "tools/cad/kinematics_base.json").read_text(encoding="utf-8"))
    assert base["sheet"]["allowed"] == KIN["sheet"]["allowed"]
    assert KIN["sheet"]["allowed"]["depth_mm"][0] == KIN["clamp_width"]["limits"][0]   # the bar has to reach the sheet


def test_detailed_look_moves_with_the_boxes():
    if "look" not in KIN:
        pytest.skip("this model has no detailed look")
    look = names(KIN["look"]["file"])
    moving = {a["node"] for a in KIN["axes"]} | {KIN["clamp_width"]["node"], KIN["box_door"]["node"]}
    moving |= {c[k] for c in KIN["toggle_clamps"]["clamps"] for k in ("arm_node", "handle_node")}
    assert moving <= look
    assert any(n and n.startswith(KIN["calibration_station"]["node_prefix"]) for n in look)


def test_jog_limits_are_inside_the_models_travel(cfg):
    travel = {a["gcode_letter"]: a["limits"] for a in KIN["axes"]}
    for axis in cfg["axes"]:
        low, high = travel[axis["letter"]]
        assert low <= axis["min"] < axis["max"] <= high


def test_calibration_needs_login_and_is_kept(rig, tmp_path):
    assert rig.client.get("/api/calibration").json() == {"axes": {}, "tools": {}, "station": {}}
    body = {"axes": {"X": {"start": -12.5, "end": None, "shift": 0.4}, "Y": {"start": None}},
            "tools": {"top": {"stickout": 101.5, "tip_radius": 5}, "bottom": {}}, "station": {"z": 1}}
    assert rig.post("/api/calibration", **body).status_code == 401
    rig.login()
    kept = {"axes": {"X": {"start": -12.5, "shift": 0.4}}, "tools": {"top": {"stickout": 101.5, "tip_radius": 5}}, "station": {"z": 1}}
    assert rig.post("/api/calibration", **body).json() == kept
    assert rig.client.get("/api/calibration").json() == kept
    assert json.loads((tmp_path / "calibration.json").read_text()) == kept
    limits = {a["letter"]: a["min"] for a in rig.state["axes"]}
    assert limits["X"] == 0   # the model's calibration never changes what may be jogged


@pytest.mark.parametrize("body", [
    {"axes": {"X": {"start": 400}}}, {"axes": {"X": {"start": 5, "end": 5}}}, {"axes": {"Q": {"start": 1}}},
    {"axes": {"X": {"start": "abc"}}}, {"axes": {"X": {"shift": 9999}}}, {"other": 1},
    {"tools": {"top": {"stickout": 500}}}, {"tools": {"side": {"stickout": 100}}}])
def test_bad_calibration_is_refused(rig, body):
    rig.login()
    assert rig.post("/api/calibration", **body).status_code == 422
    assert rig.client.get("/api/calibration").json() == {"axes": {}, "tools": {}, "station": {}}


def test_damaged_calibration_is_reported(rig, tmp_path):
    (tmp_path / "calibration.json").write_text("{oops")
    assert rig.client.get("/api/calibration").status_code == 422


@pytest.mark.skipif(not shutil.which("node"), reason="Node is only needed for this test")
def test_page_calculations():
    result = subprocess.run(["node", "--test", str(Path(__file__).parent / "sim.test.mjs")],
                            capture_output=True, text=True)
    assert result.returncode == 0, result.stdout + result.stderr


def test_homing_scripts_are_kept_apart_from_the_defaults(tmp_path):
    store = homing.HomingStore(tmp_path)
    default = store.read()
    assert [s["name"] for s in default] == list(homing.NAMES)
    assert not any(s["changed"] for s in default)
    saved = store.write(homing.Script(name="homex.g", text="G91\n"))
    assert next(s for s in saved if s["name"] == "homex.g") == {"name": "homex.g", "changed": True, "text": "G91\n"}
    assert store.write(homing.Script(name="homex.g")) == default
    for name in ("config.g", "../homex.g", "HOMEX.G"):
        with pytest.raises(homing.HomingError):
            store.write(homing.Script(name=name, text=""))


def test_homing_over_the_web(rig):
    assert len(rig.client.get("/api/homing").json()) == 7
    assert rig.post("/api/homing", name="homex.g", text="G91").status_code == 401
    assert rig.client.get("/api/homing/duet/homex.g").status_code == 401
    rig.login()
    rig.wait(lambda s: s["status"] == "idle")
    assert rig.post("/api/homing", name="homex.g", text="G91").json()[1]["changed"]
    assert rig.post("/api/homing", name="config.g", text="").status_code == 422
    before = dict(rig.machine.files)
    assert "G1 H1 X" in rig.client.get("/api/homing/duet/homex.g").json()["text"]
    assert rig.client.get("/api/homing/duet/config.g").status_code == 404
    del rig.machine.files["0:/sys/homey.g"]
    assert "no homey.g" in rig.client.get("/api/homing/duet/homey.g").json()["detail"]
    assert rig.machine.files == {k: v for k, v in before.items() if k != "0:/sys/homey.g"}   # only read
    assert not any("G28" in s for s in rig.machine.sent)


def test_online_simulator_has_every_file_it_loads(tmp_path):
    subprocess.run([sys.executable, SIM.parents[2] / "tools" / "build_site.py", tmp_path / "site"], check=True, capture_output=True)
    site = tmp_path / "site"
    for page in [*site.glob("*.js"), *site.glob("sim/*.js")]:
        for target in re.findall(r'^import .* from "(.+)";$', page.read_text(encoding="utf-8"), re.M):
            assert (page.parent / target).resolve().is_file(), f"{page.name} needs {target}"
    assert {p.name for p in (site / "homing").iterdir()} == set(homing.NAMES)
    assert not list(site.rglob("*.py")) and not list(site.rglob("*.toml"))
