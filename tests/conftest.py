import asyncio
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from adam import config
from adam.app import create_app, hash_password
from adam.fake_duet import FakeMachine, create_fake
from adam.finder import Link
from adam.updates import Updates

HEADERS = {"X-Adam": "1"}


class Rig:
    def __init__(self, client, machine):
        self.client, self.machine = client, machine

    def post(self, path, **body):
        return self.client.post(path, json=body, headers=HEADERS)

    def login(self, name="Ada"):
        assert self.post("/api/login", name=name, password="secret-pw").status_code == 200

    def ready(self):
        """Logged in, in control, all axes homed."""
        self.login()
        self.wait(lambda s: s["status"] == "idle")
        assert self.post("/api/control/take").status_code == 200
        assert self.post("/api/home").status_code == 200
        self.wait(lambda s: s["status"] == "idle" and all(a["homed"] for a in s["axes"]))
        control = self.client.app.state.control
        control.hold_until = 0

    @property
    def state(self):
        return self.client.app.state.control.snapshot()

    def wait(self, test, seconds=8):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if test(self.state):
                return self.state
            time.sleep(0.02)
        raise AssertionError(f"Timed out; state is {self.state}")

    def cleared(self, file, hits=()):
        """As the page does before a print: a collision check from where the tools are."""
        basis = self.client.get("/api/basis").json()
        start = [basis["positions"].get(a) or 0 for a in "XYZUVW"]
        return self.post(f"/api/files/{file['id']}/collisions", key=basis["key"], start=start, gap=5, hits=list(hits))

    def upload(self, text, name="part.gcode"):
        r = self.client.post("/api/files", params={"name": name}, content=text, headers=HEADERS)
        assert r.status_code == 200, r.text
        end = time.monotonic() + 20
        while time.monotonic() < end:
            file = next(f for f in self.client.get("/api/files").json() if f["id"] == r.json()["id"])
            if file["report"]:
                return file
            time.sleep(0.05)
        raise AssertionError("check never finished")


@pytest.fixture
def cfg():
    # Not config.load(): a developer's local.toml must not affect tests.
    import tomllib
    c = tomllib.loads((config.ROOT / "config/machine.toml").read_text(encoding="utf-8"))
    c["duet"] = {"url": "http://fake", "password": "duet-pw"}
    c["server"]["max_viewers"] = 2
    return c


@pytest.fixture
def rig(cfg, tmp_path):
    machine = FakeMachine(cfg["axes"], password="duet-pw")
    fake = create_fake(machine)
    version = tmp_path / ".version"
    version.write_text('{"commit": "abc", "branch": "main", "repo": "none", "date": null}')
    app = create_app(cfg, tmp_path, hash_password("secret-pw"), transport=httpx.ASGITransport(fake),
                     app_updates=Updates(tmp_path, version, tmp_path / "status.json"),
                     link=Link(tmp_path, cfg["duet"]))

    @app.get("/test/run")
    async def run():
        app.state.fake_task = asyncio.create_task(machine.run())

    app.router.routes.insert(0, app.router.routes.pop())  # ahead of the static files
    with TestClient(app) as client:
        client.get("/test/run")
        app.state.control.idle_poll = 0.05
        yield Rig(client, machine)
        client.portal.call(app.state.fake_task.cancel)
