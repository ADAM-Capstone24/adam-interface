import time
import json
import pytest
from starlette.websockets import WebSocketDisconnect

GOOD = "G21\nG90\nG1 X2 Y2 Z1 U2 V2 W1 F3000\nG1 X4\nG1 X0 Y0 Z0 U0 V0 W0\n"
LONG = "G21\nG90\n" + "G1 X20 F1000\nG1 X0\n" * 50


def test_viewer_sees_state_but_cannot_act(rig):
    with rig.client.websocket_connect("/ws") as ws:
        assert ws.receive_json()["type"] == "setup"
        state = ws.receive_json()["state"]
        assert [a["letter"] for a in state["axes"]] == list("XYZUVW")
        assert state["you"] == {"name": None, "control": False}
        ws.close()
        time.sleep(0.2)   # leaving at once cancels the page's task in the test client
    for path in ("control/take", "jog", "home", "reset", "job/pause", "files/x/start"):
        body = {"axis": "X", "distance": 1, "feed": 100} if path == "jog" else {}
        assert rig.post(f"/api/{path}", **body).status_code == 401


def test_actions_need_the_custom_header(rig):
    assert rig.client.post("/api/stop").status_code == 403


def test_wrong_password_and_lockout(rig):
    codes = [rig.post("/api/login", name="x", password="no").status_code for _ in range(11)]
    assert codes == [403] * 10 + [429]


def test_viewer_limit_never_locks_out_operators(rig):
    with rig.client.websocket_connect("/ws") as a, rig.client.websocket_connect("/ws") as b:
        a.receive_json(), b.receive_json()
        with rig.client.websocket_connect("/ws") as c, pytest.raises(WebSocketDisconnect) as e:
            c.receive_json()
        assert e.value.code == 4429
        rig.login()
        with rig.client.websocket_connect("/ws") as d:
            assert d.receive_json()["type"] == "setup"


def test_only_one_operator_in_control(rig):
    rig.login("Ada")
    assert rig.post("/api/control/take").status_code == 200
    rig.client.cookies.clear()
    rig.login("Bob")
    assert rig.post("/api/control/take").status_code == 409
    assert rig.post("/api/jog", axis="X", distance=1, feed=100).json()["detail"] == "Take control first"
    assert rig.post("/api/control/take", force=True).status_code == 200
    assert rig.state["holder"] == "Bob"


def test_jog(rig):
    rig.login()
    rig.wait(lambda s: s["status"] == "idle")
    rig.post("/api/control/take")
    r = rig.post("/api/jog", axis="X", distance=1, feed=1000)
    assert r.json()["detail"] == "Home X first"
    rig.ready()
    assert rig.post("/api/jog", axis="X", distance=5, feed=3000).status_code == 200
    rig.wait(lambda s: abs(s["axes"][0]["position"] - 5) < 1e-6)
    assert "G1 X5.0000 F3000" in rig.machine.sent[-1]


@pytest.mark.parametrize("axis,distance,feed", [
    ("X", -1, 1000), ("Z", 50.1, 1000), ("X", 5, 99999), ("X", 0, 100), ("Q", 1, 100)])
def test_bad_jogs_are_refused(rig, axis, distance, feed):
    rig.ready()
    count = len(rig.machine.sent)
    assert rig.post("/api/jog", axis=axis, distance=distance, feed=feed).status_code == 409
    assert len(rig.machine.sent) == count


def test_rapid_jogs_add_up_against_the_limit(rig):
    rig.ready()
    codes = [rig.post("/api/jog", axis="Z", distance=30, feed=3000).status_code for _ in range(3)]
    assert codes == [200, 200, 409]


def test_run_a_job(rig):
    rig.ready()
    file = rig.upload(GOOD)
    assert file["report"]["result"] == "pass"
    rig.cleared(file)
    assert rig.post(f"/api/files/{file['id']}/start").status_code == 200
    # A second start or a jog must not slip in while the first is being sent.
    rig.cleared(file)
    assert rig.post(f"/api/files/{file['id']}/start").status_code == 409
    assert rig.post("/api/jog", axis="X", distance=1, feed=100).status_code == 409
    rig.wait(lambda s: s["last_job"] and s["status"] == "idle")
    assert rig.state["last_job"] == {"name": "part.gcode", "stopped": False}


def test_pause_resume_cancel(rig):
    rig.ready()
    file = rig.upload(LONG)
    rig.cleared(file)
    rig.post(f"/api/files/{file['id']}/start")
    rig.wait(lambda s: s["status"] == "processing")
    assert rig.post("/api/job/cancel").status_code == 409
    assert rig.post("/api/job/pause").status_code == 200
    rig.wait(lambda s: s["status"] == "paused")
    assert rig.post("/api/job/resume").status_code == 200
    rig.wait(lambda s: s["status"] == "processing")
    rig.post("/api/job/pause")
    rig.wait(lambda s: s["status"] == "paused")
    assert rig.post("/api/job/cancel").status_code == 200
    rig.wait(lambda s: s["status"] == "idle" and s["last_job"]["stopped"])


def test_blocked_and_unhomed_jobs_do_not_start(rig):
    rig.login()
    rig.wait(lambda s: s["status"] == "idle")
    rig.post("/api/control/take")
    good, bad = rig.upload(GOOD), rig.upload("G90\nG21\nG1 X900 F100\n")
    warn = rig.upload("G1 X5 F100\n")
    rig.cleared(good)
    assert "Home all" in rig.post(f"/api/files/{good['id']}/start").json()["detail"]
    rig.ready()
    assert "did not pass" in rig.post(f"/api/files/{bad['id']}/start", accept_warnings=True).json()["detail"]
    assert "warnings" in rig.post(f"/api/files/{warn['id']}/start").json()["detail"]
    assert not any("M32" in s for s in rig.machine.sent)


def test_duet_limits_override_the_config(rig):
    rig.ready()
    file = rig.upload(GOOD)
    rig.machine.axes = [{**a, "max": 3} if a["letter"] == "X" else a for a in rig.machine.axes]
    rig.wait(lambda s: s["axes"][0]["max"] == 3)
    rig.cleared(file)
    assert "range set on the Duet" in rig.post(f"/api/files/{file['id']}/start").json()["detail"]


def test_stop_by_a_viewer_then_reset(rig):
    rig.ready()
    file = rig.upload(LONG)
    rig.cleared(file)
    rig.post(f"/api/files/{file['id']}/start")
    rig.wait(lambda s: s["status"] == "processing")
    token = dict(rig.client.cookies)
    rig.client.cookies.clear()
    assert rig.post("/api/stop").status_code == 200
    rig.wait(lambda s: s["status"] == "halted")
    rig.client.cookies.update(token)
    assert rig.post("/api/jog", axis="X", distance=1, feed=100).status_code == 409
    assert rig.post("/api/reset").status_code == 200
    state = rig.wait(lambda s: s["status"] == "idle")
    assert not any(a["homed"] for a in state["axes"])


def test_stop_during_upload_prevents_start(rig, monkeypatch):
    import asyncio
    rig.ready()
    file = rig.upload(GOOD)
    duet = rig.client.app.state.control.duet
    original = duet.upload

    async def slow(*args):
        await original(*args)
        await asyncio.sleep(0.5)

    monkeypatch.setattr(duet, "upload", slow)
    rig.cleared(file)
    rig.post(f"/api/files/{file['id']}/start")
    rig.post("/api/stop")
    rig.wait(lambda s: s["transfer"] is None)
    assert not any("M32" in s for s in rig.machine.sent)


def runs(rig):
    return [(r["name"], r["result"]) for r in rig.client.app.state.library.recent_runs()]


def finished(rig, count):
    rig.wait(lambda s: len(runs(rig)) == count and all(r[1] for r in runs(rig)))


def test_history_records_how_each_print_ended(rig):
    rig.ready()
    # Longer than the time between two polls, so that the page surely sees it run
    short, long = rig.upload(GOOD + "G1 X10 F600\n", "short.gcode"), rig.upload(LONG, "long.gcode")
    rig.cleared(short)
    rig.post(f"/api/files/{short['id']}/start")
    finished(rig, 1)
    rig.client.app.state.control.hold_until = 0
    rig.cleared(long)
    assert rig.post(f"/api/files/{long['id']}/start").status_code == 200
    rig.wait(lambda s: s["status"] == "processing")
    rig.post("/api/job/pause")
    rig.wait(lambda s: s["status"] == "paused")
    rig.post("/api/job/cancel")
    finished(rig, 2)
    rig.wait(lambda s: s["status"] == "idle")
    rig.client.app.state.control.hold_until = 0
    rig.cleared(long)
    assert rig.post(f"/api/files/{long['id']}/start").status_code == 200
    rig.wait(lambda s: s["status"] == "processing")
    rig.post("/api/stop")
    finished(rig, 3)
    assert runs(rig) == [("long.gcode", "stopped"), ("long.gcode", "cancelled"), ("short.gcode", "completed")]
    file = next(f for f in rig.client.get("/api/files").json() if f["id"] == long["id"])
    assert file["runs"] == 2 and file["last_run"]
    # History outlives the file.
    rig.client.delete(f"/api/files/{long['id']}", headers={"X-Adam": "1"})
    assert len(runs(rig)) == 3


def test_preview_picture(rig):
    rig.login()
    file = rig.upload(GOOD)
    r = rig.client.get(f"/api/files/{file['id']}/preview.png")
    assert r.status_code == 200 and r.content.startswith(b"\x89PNG")
    assert rig.client.get("/api/files/none/preview.png").status_code == 404


def test_file_content_for_the_simulation(rig):
    rig.login()
    file = rig.upload(GOOD)
    assert rig.client.get(f"/api/files/{file['id']}/content").text == GOOD
    assert rig.client.get("/api/files/none/content").status_code == 404


def test_bad_uploads(rig):
    headers = {"X-Adam": "1"}
    assert rig.client.post("/api/files?name=a.gcode", content="G1", headers=headers).status_code == 401
    rig.login()
    assert rig.client.post("/api/files?name=a.exe", content="G1", headers=headers).status_code == 400
    assert rig.client.post("/api/files?name=a.gcode", content="", headers=headers).status_code == 400
    assert rig.upload(GOOD, "../../evil\".gcode")["name"] == "evil_.gcode"


def test_lost_page_gives_up_control(rig, monkeypatch):
    monkeypatch.setattr("adam.control.RELEASE_AFTER", 0.2)
    rig.login()
    rig.post("/api/control/take")
    rig.wait(lambda s: s["holder"] is None)


def test_duet_offline_and_back(rig):
    rig.ready()
    http = rig.client.app.state.control.duet.http
    good, http._transport = http._transport, None
    rig.wait(lambda s: s["status"] == "disconnected")
    assert rig.post("/api/jog", axis="X", distance=1, feed=100).status_code == 409
    http._transport = good
    rig.wait(lambda s: s["status"] == "idle")


def test_update_needs_control_and_an_idle_machine(rig, tmp_path):
    assert rig.post("/api/update/start").status_code == 401
    rig.login()
    assert rig.post("/api/update/start").json()["detail"] == "Take control first"
    rig.ready()
    file = rig.upload(LONG)
    rig.cleared(file)
    rig.post(f"/api/files/{file['id']}/start")
    rig.wait(lambda s: s["status"] == "processing")
    assert rig.post("/api/update/start").status_code == 409
    assert not (tmp_path / "update-request").exists()
    rig.post("/api/job/pause")
    rig.wait(lambda s: s["status"] == "paused")
    assert rig.post("/api/update/start").status_code == 409


def test_no_motion_while_updating(rig, tmp_path):
    rig.ready()
    assert rig.post("/api/update/start").json()["running"]
    assert (tmp_path / "update-request").exists()
    assert "updated" in rig.post("/api/jog", axis="X", distance=1, feed=100).json()["detail"]
    assert rig.post("/api/update/start").status_code == 409
    assert rig.post("/api/stop").status_code == 200


def test_limits_and_offsets_follow_the_duet(rig, tmp_path):
    values = rig.wait(lambda s: s["duet"])["duet"]
    assert values["axes"]["X"]["offset"] == 0 and values["axes"]["X"]["min"] < values["axes"]["X"]["max"]
    rig.machine.command("G10 L2 P1 Z7.5")
    rig.wait(lambda s: s["duet"]["axes"]["Z"]["offset"] == 7.5)
    next(a for a in rig.machine.axes if a["letter"] == "X")["max"] = 250
    rig.machine.changes += 1
    rig.wait(lambda s: s["duet"]["axes"]["X"]["max"] == 250)
    kept = json.loads((tmp_path / "duet.json").read_text())   # for when the machine is off
    assert kept["axes"]["Z"]["offset"] == 7.5


def test_a_changed_config_is_noticed_before_the_duet_restarts(rig):
    values = rig.wait(lambda s: s["duet"] and s["duet"]["config"])["duet"]
    assert values["config"]["unsure"] == []
    for letter, axis in values["config"]["axes"].items():   # just started, so the same
        assert axis == {k: values["axes"][letter][k] for k in axis} and len(axis) == 5
    config = rig.machine.files["0:/sys/config.g"].replace(b"M203 X6000", b"M203 X2400")
    rig.machine.files["0:/sys/config.g"] = config
    rig.client.app.state.control.config_due = 0
    values = rig.wait(lambda s: s["duet"]["config"]["axes"]["X"]["speed"] == 2400)["duet"]
    assert values["axes"]["X"]["speed"] == 6000   # still active
    rig.machine.command("M999")
    rig.wait(lambda s: s["duet"]["axes"]["X"]["speed"] == 2400)


def test_a_print_needs_a_clear_collision_check(rig):
    rig.ready()
    file = rig.upload(LONG)
    start = lambda: rig.post(f"/api/files/{file['id']}/start")
    refused = lambda text: (r := start()).status_code == 409 and text in r.json()["detail"]
    assert refused("Not checked with this setup")
    assert rig.cleared(file, [{"text": "top tool hits clamp 05", "line": 4, "pose": [0] * 6}]).status_code == 200
    assert refused("1 collision found")
    # Accepted for this one check only
    found = next(c for c in rig.client.get(f"/api/files/{file['id']}/ready").json() if c["name"] == "Collisions")
    assert rig.post(f"/api/files/{file['id']}/start", accept_collisions=found["accept"] - 1).status_code == 409
    assert rig.cleared(file).json()["collision"]["hits"] == []
    # Another sheet makes the result worthless
    setup = {"sheet": {"width": 450, "depth": 450, "thickness": 1.5},
             "tools": {"top": {"stickout": 94.4, "tip_radius": 3}, "bottom": {"stickout": 94.4, "tip_radius": 3}}}
    assert rig.post("/api/setup", **setup).status_code == 200
    assert refused("Not checked with this setup")
    # So does another place to start from
    rig.cleared(file)
    assert rig.post("/api/jog", axis="X", distance=10, feed=3000).status_code == 200
    rig.wait(lambda s: s["status"] == "idle" and s["axes"][0]["position"] == 10)
    rig.client.app.state.control.jog_end = 0
    assert refused("where the tools are now")
    rig.cleared(file)
    assert all(c["ok"] for c in rig.client.get(f"/api/files/{file['id']}/ready").json())
    assert start().status_code == 200


def test_a_print_needs_tools_that_match_the_duet(rig):
    rig.ready()
    file = rig.upload(GOOD)
    setup = {"sheet": {"width": 450, "depth": 450, "thickness": 1},
             "tools": {"top": {"stickout": 100, "tip_radius": 3}, "bottom": {"stickout": 94.4, "tip_radius": 3}}}
    rig.post("/api/setup", **setup)
    rig.cleared(file)
    r = rig.post(f"/api/files/{file['id']}/start")
    assert r.status_code == 409 and "5.6 mm lower" in r.json()["detail"]
    for change, status in (({"thickness": 9}, 422), ({"width": 1200}, 200), ({"width": 429}, 422), ({"width": 10001}, 422),
                           ({"depth": 400}, 200), ({"depth": 399}, 422), ({"depth": 451}, 422)):
        wanted = {**setup, "sheet": {**setup["sheet"], **change}}
        assert rig.post("/api/setup", **wanted).status_code == status, change


def test_collision_results_need_a_login_and_the_current_setup(rig):
    rig.ready()
    file = rig.upload(GOOD)
    r = rig.post(f"/api/files/{file['id']}/collisions", key="old", start=[0] * 6, hits=[])
    assert r.status_code == 409
    rig.post("/api/logout")
    assert rig.cleared(file).status_code == 401


def test_print_despite_collisions(rig):
    rig.ready()
    file = rig.upload(GOOD + "G1 X10 F600\n")
    ready = lambda: next(c for c in rig.client.get(f"/api/files/{file['id']}/ready").json() if c["name"] == "Collisions")
    hit = {"text": "top tool hits clamp 05", "line": 4, "pose": [0] * 6}
    rig.cleared(file, [hit])
    old = ready()["accept"]
    rig.cleared(file, [hit, {**hit, "text": "top tool hits clamp 06"}])   # another check, another decision
    assert rig.post(f"/api/files/{file['id']}/start", accept_collisions=old).status_code == 409
    assert rig.post(f"/api/files/{file['id']}/start", accept_collisions=ready()["accept"]).status_code == 200
    finished(rig, 1)
    assert rig.client.app.state.library.recent_runs()[0]["accepted"] == 2
    assert any("accepting 2 collisions" in e["action"] for e in rig.client.app.state.library.recent_log())
    # Something that is not a collision cannot be accepted
    assert "accept" not in {k for c in rig.client.get(f"/api/files/{file['id']}/ready").json() if c["name"] != "Collisions" for k in c}
