"""Finds and requests updates. The update itself runs outside this program.

This program has no admin rights, so it only leaves a request file. systemd
notices it and runs the installer as root, which takes nothing from the file.
"""
import asyncio
import json
import os
import time
from pathlib import Path

from . import config

STATUS = Path(os.environ.get("ADAM_UPDATE_STATUS") or "/var/lib/adam-interface-update/status.json")


class UpdateError(Exception):
    pass


def _read(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


class Updates:
    def __init__(self, data: Path, version_file: Path = config.ROOT / ".version", status: Path = STATUS):
        self.request_file = data / "update-request"
        self.status_file = status
        self.version = _read(version_file)   # {"commit", "date", "branch", "repo"}
        self.latest: str | None = None
        self.checked = 0.0
        self.requested: float | None = None

    @property
    def running(self) -> bool:
        """True from the request until the updater reports a result."""
        if self.requested is None:
            return False
        status = _read(self.status_file)
        finished = status.get("state") in ("done", "failed") and status.get("time", 0) >= self.requested
        if finished or time.time() - self.requested > 1200:
            self.requested = None
            self.request_file.unlink(missing_ok=True)
        return self.requested is not None

    def info(self) -> dict:
        status = _read(self.status_file)
        return {
            "installed": bool(self.version),
            "commit": self.version.get("commit", "")[:7],
            "date": self.version.get("date"),
            "branch": self.version.get("branch"),
            "available": bool(self.latest and self.latest != self.version.get("commit")),
            "latest": (self.latest or "")[:7],
            "running": self.running,
            "result": {k: status.get(k) for k in ("state", "message", "time")} if status else None,
        }

    async def check(self):
        if not self.version:
            raise UpdateError("Updates only work on an installed Pi")
        if self.latest and time.monotonic() - self.checked < 20:
            return
        process = await asyncio.create_subprocess_exec(
            "git", "ls-remote", self.version["repo"], f"refs/heads/{self.version['branch']}",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0"}, cwd="/")
        try:
            out, _ = await asyncio.wait_for(process.communicate(), 20)
        except TimeoutError:
            process.kill()
            await process.wait()
            out = b""
        if not out:
            raise UpdateError("Could not reach GitHub. Is the router connected to the internet?")
        self.latest, self.checked = out.split()[0].decode(), time.monotonic()

    def request(self):
        if not self.version:
            raise UpdateError("Updates only work on an installed Pi")
        self.requested = int(time.time())  # the updater reports whole seconds
        self.request_file.touch()
