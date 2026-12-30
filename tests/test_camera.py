"""The camera runs only while somebody watches, and never encodes."""
import sys
import time

import pytest
from starlette.websockets import WebSocketDisconnect

from adam import camera as module
from adam.camera import TABLES, Camera, complete

BODY = b"\xff\xda\x00\x02picture"
BARE = b"\xff\xd8\xff\xdb\x00\x04ab"
SOURCE = f"""
import sys, time
n = 0
while True:
    n += 1
    sys.stdout.buffer.write({BARE!r} + {BODY!r} + b"%06d" % n + b"\\xff\\xd9" + bytes(5))
    sys.stdout.buffer.flush()
    time.sleep(0.02)
"""


@pytest.fixture
def source(monkeypatch):
    monkeypatch.setattr(module, "LINGER", 0.3)
    monkeypatch.setattr(module, "SILENCE", 1.5)
    script = {"text": SOURCE}
    monkeypatch.setattr(module, "command", lambda settings: script["text"] and [sys.executable, "-c", script["text"]])
    monkeypatch.setattr(Camera.__init__, "__defaults__", (lambda settings: module.command(settings),))
    return script


def ask(ws):
    ws.send_text("next")
    return ws.receive_bytes()


def test_tables():
    assert len(TABLES) == 420
    assert complete(BARE + BODY) == BARE + TABLES + BODY
    assert complete(complete(BARE + BODY)) == BARE + TABLES + BODY
    assert complete(b"\xff\xd8\xff") == b"\xff\xd8\xff"


def test_runs_only_while_watched(source, rig):
    camera = rig.client.app.state.camera
    assert not camera.running
    with rig.client.websocket_connect("/ws/camera") as ws:
        first, second = ask(ws), ask(ws)
        assert first.startswith(BARE + TABLES + BODY) and first != second
        assert camera.running
        with rig.client.websocket_connect("/ws/camera") as other:
            ask(other)
            assert len(camera.watching) == 2
    end = time.monotonic() + 5
    while camera.running and time.monotonic() < end:
        time.sleep(0.05)
    assert not camera.running and not camera.watching


def test_limit_and_other_websites(source, rig, cfg):
    app = rig.client.app
    app.state.camera.watching.update(range(cfg["camera"]["max_viewers"]))
    with pytest.raises(WebSocketDisconnect) as full, rig.client.websocket_connect("/ws/camera") as ws:
        ws.receive_text()
    assert full.value.code == 4429
    rig.login()
    with rig.client.websocket_connect("/ws/camera") as ws:   # never refused after login
        ask(ws)
    with pytest.raises(WebSocketDisconnect) as foreign, rig.client.websocket_connect(
            "/ws/camera", headers={"origin": "http://elsewhere.example"}) as ws:
        ws.receive_text()
    assert foreign.value.code == 4403
    app.state.camera.watching.clear()


@pytest.mark.parametrize("text, reason", [
    (None, "No camera found"), ("print('x')", "The camera stopped"),
    ("import time, sys; sys.stdout.write('raw' * 99); sys.stdout.flush(); time.sleep(60)", "support MJPEG")])
def test_problems_are_explained(source, rig, text, reason):
    source["text"] = text
    with rig.client.websocket_connect("/ws/camera") as ws:
        ws.send_text("next")
        assert reason in ws.receive_text()
