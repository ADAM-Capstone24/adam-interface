"""What is on the card after a power cut."""

import pytest

from adam import durable


def test_a_failed_write_keeps_the_old_file(tmp_path, monkeypatch):
    path = tmp_path / "a.json"
    durable.write(path, "old")
    monkeypatch.setattr(durable, "move", lambda *_: (_ for _ in ()).throw(OSError("power cut")))
    with pytest.raises(OSError):
        durable.write(path, "new")
    monkeypatch.undo()
    assert path.read_text() == "old"
    durable.write(path, "newer")   # the leftover does not get in the way
    assert path.read_text() == "newer" and [p.name for p in tmp_path.iterdir()] == ["a.json"]


def test_files_are_synced_before_they_get_their_name(tmp_path, monkeypatch):
    order = []
    monkeypatch.setattr(durable, "sync_file", lambda p: order.append(("sync", p.name)))
    monkeypatch.setattr(durable.os, "replace", lambda a, b: order.append(("name", b.name)))
    monkeypatch.setattr(durable, "sync_folder", lambda p: order.append(("folder", p.name)))
    durable.move(tmp_path / "x.part", tmp_path / "x")
    assert order == [("sync", "x.part"), ("name", "x"), ("folder", tmp_path.name)]


@pytest.mark.parametrize("damage", [lambda p: p.write_bytes(b""), lambda p: p.unlink()])
def test_a_damaged_upload_is_blocked_after_a_restart(rig, tmp_path, damage):
    rig.login()
    good, bad = rig.upload("G90\nG1 X10 F600\n", "good.gcode"), rig.upload("G90\nG1 X20 F600\n", "bad.gcode")
    library = rig.client.app.state.library
    assert library.db.execute("PRAGMA synchronous").fetchone()[0] == 2   # FULL
    damage(library.path(bad["id"]))
    rig.client.portal.call(library_recheck, library)
    state = {f["name"]: f["report"] for f in rig.client.get("/api/files").json()}
    assert state["bad.gcode"]["result"] == "blocked"
    assert "Upload it again" in state["bad.gcode"]["issues"][0]["message"]
    assert state["good.gcode"] == good["report"]


async def library_recheck(library):
    import asyncio
    library.recheck_outdated()
    await asyncio.gather(*library.tasks)
