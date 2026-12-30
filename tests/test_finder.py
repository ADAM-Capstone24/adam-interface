"""Finding, choosing and remembering a Duet."""
import asyncio
import contextlib
import json
import socket
import stat

import httpx
import pytest
import uvicorn

from adam import finder
from adam.duet import Duet, DuetError
from adam.fake_duet import FakeMachine, create_fake
from adam.finder import Link, LinkError

AXES = [{"letter": "X", "min": 0, "max": 300}]


@contextlib.asynccontextmanager
async def network(*machines):
    """Pretend Duets at 127.0.0.1, 127.0.0.2, ... on one port."""
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    servers = [uvicorn.Server(uvicorn.Config(create_fake(m), host=f"127.0.0.{i}", port=port, log_level="critical"))
               for i, m in enumerate(machines, 1)]
    tasks = [asyncio.create_task(s.serve()) for s in servers]
    while not all(s.started for s in servers):
        await asyncio.sleep(0.02)
    yield port
    for s in servers:
        s.should_exit = True
    await asyncio.gather(*tasks)


def test_search_lists_duets_and_leaves_no_connection_open():
    async def go():
        free, locked = FakeMachine(AXES), FakeMachine(AXES, password="pw")
        async with network(free, locked) as port:
            hosts = [f"127.0.0.{i}" for i in range(1, 6)]
            got = await finder.search(hosts=hosts, port=port)
        assert [(f["url"], f["state"], f["name"], f["id"]) for f in got] == [
            (f"http://127.0.0.1:{port}", "open", "Simulated machine", "SIM-1"),
            (f"http://127.0.0.2:{port}", "password", None, None)]
        assert not free.keys and not free.sent
    asyncio.run(go())


def test_something_else_is_not_a_duet():
    for answer in (httpx.Response(200, text="<html>"), httpx.Response(200, json=[1]), httpx.Response(404)):
        assert asyncio.run(finder.ask("http://x", transport=httpx.MockTransport(lambda r: answer))) is None


def test_addresses():
    assert finder.clean_address(" 192.168.8.50 ") == "http://192.168.8.50"
    assert finder.clean_address("http://Duet.local:81/") == "http://duet.local:81"
    for bad in ("", "a b", "https://x", "x/y", "u:p@x", "x?y", "x:port"):
        with pytest.raises(LinkError):
            finder.clean_address(bad)


def test_the_latest_choice_wins(tmp_path):
    settings = {"url": "simulated", "password": ""}
    link = Link(tmp_path, settings)
    assert link.read() == {**settings, "id": None}
    link.write("http://192.168.8.50", "pw", "A")
    assert Link(tmp_path, settings).read() == {"url": "http://192.168.8.50", "password": "pw", "id": "A"}
    assert stat.S_IMODE(link.path.stat().st_mode) in (0o600, 0o666)   # Windows has no such modes
    changed = {"url": "http://192.168.8.60", "password": ""}   # someone edited the settings file afterwards
    assert Link(tmp_path, changed).read()["url"] == "http://192.168.8.60"
    link.path.write_text("half")
    assert link.read()["url"] == "simulated"


def test_another_board_at_the_same_address_is_refused():
    async def go():
        machine = FakeMachine(AXES)
        duet = Duet("http://x", transport=httpx.ASGITransport(create_fake(machine)), board="SIM-1")
        await duet.poll()
        assert duet.connected
        machine.board_id, machine.changes = "SIM-2", machine.changes + 1
        with pytest.raises(DuetError, match="different Duet"):
            await duet.poll()
        assert not duet.connected
        await duet.close()
    asyncio.run(go())


def test_choosing_on_the_page(rig, tmp_path, monkeypatch):
    app = rig.client.app
    assert rig.client.get("/api/duet").json() == {"url": "http://fake", "fixed": False}
    assert rig.post("/api/duet/find").status_code == 401
    rig.login()
    assert rig.post("/api/duet", url="192.168.8.50").status_code == 409   # not in control
    rig.ready()
    restarts = []
    app.state.restart = lambda: restarts.append(1)
    answers = {"state": "password", "id": None}

    async def ask(url, password="", keep=False):
        return {**answers, "state": "open", "id": "B"} if password == "s3cret-word" else answers
    monkeypatch.setattr(finder, "ask", ask)
    assert rig.post("/api/duet", url="192.168.8.50", password="x").json()["detail"] == "Wrong password"
    assert not restarts and not (tmp_path / "duet-link.json").exists()
    assert rig.post("/api/duet", url="192.168.8.50", password="s3cret-word").status_code == 200
    saved = json.loads((tmp_path / "duet-link.json").read_text())
    assert restarts and (saved["url"], saved["id"]) == ("http://192.168.8.50", "B")
    assert "s3cret-word" not in rig.client.get("/api/duet").text + json.dumps(rig.state)
