"""Decides what may be sent to the Duet, by whom, and when."""
import asyncio
import json
import logging
import math
import time

from . import duet_config, durable
from .duet import JOB_DIR, Duet, DuetError, Missing
from .library import Library, safe_name

log = logging.getLogger(__name__)

RELEASE_AFTER = 20  # seconds without an open page before control is given up
CONFIG_EVERY = 15   # seconds between looks at config.g while the machine is idle
MAX_QUEUED = 2.0    # seconds of jog motion that may be waiting


class Refused(Exception):
    """An action that is not allowed right now; the text is shown to the user."""


class Control:
    def __init__(self, cfg: dict, duet: Duet, library: Library, demo: bool = False):
        self.cfg = cfg
        self.duet = duet
        self.library = library
        self.demo = demo
        self.axes = {a["letter"]: a for a in cfg["axes"]}
        self.holder: dict | None = None      # {"token", "name"}
        self.absent_since: float | None = None
        self.transfer: dict | None = None    # {"name", "progress"}
        self.transfer_task: asyncio.Task | None = None
        self.stops = 0
        self.current_run = library.open_run()       # the print being recorded, also after a restart
        self.run_seen = self.current_run is not None
        self.is_updating = lambda: False     # set by the app
        self.hold_until = 0.0                # waiting for a command to show in the status
        self.jog_end = 0.0
        self.jog_target: dict[str, float] = {}
        self.idle_poll = 2.0                 # must stay below the Duet's 8 s session timeout
        self.values_file = library.folder.parent / "duet.json"
        self.values = self._stored_values()  # limits and offsets last read from the Duet
        self.config_due = 0.0                # when config.g is read next
        self.setup_checks = lambda file: []  # set by the app: tools and collisions
        self.version = 0
        self._event = asyncio.Event()
        duet.on_reply = lambda text: library.log("Duet", text[:500])
        library.on_change = self.bump

    # --- change notification -------------------------------------------------
    def bump(self):
        self.version += 1
        event, self._event = self._event, asyncio.Event()
        event.set()

    async def changed(self, seen: int, timeout: float):
        if self.version == seen:
            try:
                await asyncio.wait_for(self._event.wait(), timeout)
            except TimeoutError:
                pass

    # --- state ---------------------------------------------------------------
    @property
    def status(self) -> str:
        if not self.duet.connected:
            return "disconnected"
        return self.duet.model.get("state", {}).get("status") or "unknown"

    def live_axes(self) -> dict[str, dict]:
        axes = self.duet.model.get("move", {}).get("axes") or []
        return {a["letter"]: a for a in axes if a and a.get("letter")}

    def snapshot(self) -> dict:
        model = self.duet.model
        live = self.live_axes()
        job = model.get("job", {})
        file = job.get("file") or {}
        busy = self.status in ("processing", "pausing", "paused", "resuming", "cancelling", "simulating")
        size = file.get("size") or 0
        sensors = model.get("sensors", {})
        box = model.get("state", {}).get("messageBox")
        board = (model.get("boards") or [{}])[0]
        return {
            "demo": self.demo,
            "status": self.status,
            "error": self.duet.error,
            "firmware": board.get("firmwareVersion"),
            "axes": [{
                "letter": name, "side": a["side"], "label": a["label"],
                "present": name in live,
                "position": live.get(name, {}).get("machinePosition"),
                "homed": bool(live.get(name, {}).get("homed")),
                "min": max(a["min"], live.get(name, {}).get("min", a["min"])),
                "max": min(a["max"], live.get(name, {}).get("max", a["max"])),
            } for name, a in self.axes.items()],
            "job": {
                "name": (file.get("fileName") or "").rsplit("/", 1)[-1],
                "progress": (job.get("filePosition") or 0) / size if size else 0,
                "duration": job.get("duration"),
                "left": (job.get("timesLeft") or {}).get("file"),
            } if busy else None,
            "duet": self.values if self.values.get("axes") else None,
            "last_job": {
                "name": job["lastFileName"].rsplit("/", 1)[-1],
                "stopped": bool(job.get("lastFileCancelled") or job.get("lastFileAborted")),
            } if job.get("lastFileName") else None,
            "transfer": self.transfer,
            "sensors": [{"name": s.get("name") or f"Sensor {i}", "value": s.get("lastReading")}
                        for i, s in enumerate(sensors.get("analog") or []) if s],
            "message": {k: box.get(k) for k in ("title", "message", "mode")} if box else None,
            "holder": self.holder["name"] if self.holder else None,
        }

    # --- the Duet's settings, for the simulation ------------------------------
    def _stored_values(self) -> dict:
        try:
            values = json.loads(self.values_file.read_text(encoding="utf-8"))
            return values if values.get("demo") == self.demo and values["axes"] else {}   # not the other kind of Duet's
        except (OSError, ValueError, KeyError, AttributeError):
            return {}

    def read_values(self):
        """Keeps the travel and offsets that are active on the Duet, for the 3D
        model. Taken from its live state rather than config.g, so tool offsets and
        G10 changes count too. Stored, so the model has them while the machine is off."""
        if self.status != "idle":
            return   # positions are not steady, so the difference below would not be
        axes = {}
        for letter, axis in self.live_axes().items():
            low, high = axis.get("min"), axis.get("max")
            machine, user = axis.get("machinePosition"), axis.get("userPosition")
            if letter not in self.axes or low is None or high is None or low >= high:
                continue
            # machine = user + offset, whatever mix of tool and workplace offsets made it
            offset = round(machine - user, 3) if machine is not None and user is not None else 0
            kept = self.values.get("axes", {}).get(letter, {}).get("offset")
            if kept is not None and abs(kept - offset) < 0.002:
                offset = kept   # rounding in the reported positions, not a change
            rates = {k: axis[k] for k in ("speed", "acceleration", "jerk") if axis.get(k)}
            axes[letter] = {"min": low, "max": high, "offset": offset, **rates}
        if axes:
            self._store_values(axes=axes)

    async def read_config(self):
        """Looks for changes in config.g. They only become active when the Duet
        restarts, so the live values above would not show them."""
        if self.status != "idle" or time.monotonic() < self.config_due:
            return
        self.config_due = time.monotonic() + CONFIG_EVERY

        async def download(name):
            try:
                return await self.duet.download(name)
            except Missing:
                return None
        try:
            found = await duet_config.read(download, self.axes)
        except DuetError:
            return   # the next poll reports a lost link
        self._store_values(config=found)

    def _store_values(self, **new):
        if all(self.values.get(k) == v for k, v in new.items()):
            return
        self.values = {"config": None, **self.values, "demo": self.demo, "time": int(time.time()), **new}
        try:
            durable.write(self.values_file, json.dumps(self.values))
        except OSError:
            log.exception("The Duet's limits and offsets could not be stored")

    # --- who is in control ---------------------------------------------------
    def take(self, token: str, name: str, force: bool):
        if self.holder and self.holder["token"] != token:
            if not force:
                raise Refused(f"{self.holder['name']} is in control")
            self.library.log(name, f"Took control from {self.holder['name']}")
        elif not self.holder:
            self.library.log(name, "Took control")
        self.holder, self.absent_since = {"token": token, "name": name}, None
        self.bump()

    def release(self, token: str, reason: str = "Released control"):
        if self.holder and self.holder["token"] == token:
            self.library.log(self.holder["name"], reason)
            self.holder = None
            self.bump()

    def check_presence(self, present: set[str]):
        if not self.holder or self.holder["token"] in present:
            self.absent_since = None
        elif self.absent_since is None:
            self.absent_since = time.monotonic()
        elif time.monotonic() - self.absent_since > RELEASE_AFTER:
            self.release(self.holder["token"], "Lost control (page closed)")

    def require_holder(self, token: str) -> str:
        if not self.holder or self.holder["token"] != token:
            raise Refused("Take control first")
        return self.holder["name"]

    # --- guards --------------------------------------------------------------
    def require_link(self):
        if not self.duet.connected or time.monotonic() - self.duet.updated > 5:
            raise Refused("The Duet is not connected")

    def require_idle(self):
        self.require_link()
        if self.is_updating():
            raise Refused("The interface is being updated")
        if self.transfer:
            raise Refused("A job is being sent to the machine")
        if self.status != "idle" or time.monotonic() < self.hold_until:
            raise Refused("The machine is busy")

    # --- actions -------------------------------------------------------------
    async def jog(self, token: str, letter: str, distance: float, feed: float):
        self.require_holder(token)
        self.require_idle()
        axis, live = self.axes.get(letter), self.live_axes().get(letter)
        if not axis or not live:
            raise Refused(f"The Duet has no {letter} axis")
        if not live.get("homed"):
            raise Refused(f"Home {letter} first")
        motion = self.cfg["motion"]
        if not (math.isfinite(distance) and math.isfinite(feed)) or distance == 0:
            raise Refused("Invalid jog")
        if abs(distance) > motion["max_jog_step"]:
            raise Refused(f"Jog steps are limited to {motion['max_jog_step']} mm")
        if not 0 < feed <= motion["max_feed"]:
            raise Refused(f"Feed rate must be up to {motion['max_feed']} mm/min")
        now = time.monotonic()
        if self.jog_end - now > MAX_QUEUED:
            raise Refused("Still moving")
        if now > self.jog_end + 1:   # settled: trust the reported position again
            self.jog_target = {}
        target = self.jog_target.get(letter, live["machinePosition"]) + distance
        low, high = max(axis["min"], live["min"]), min(axis["max"], live["max"])
        if not low - 1e-6 <= target <= high + 1e-6:
            raise Refused(f"{letter} would leave its range of {low:g} to {high:g} mm")
        self.jog_target[letter] = target
        self.jog_end = max(now, self.jog_end) + abs(distance) / feed * 60
        await self.duet.gcode(f"M120\nG21\nG91\nG1 {letter}{distance:.4f} F{feed:.0f}\nM121")

    async def home(self, token: str, letters: list[str]):
        name = self.require_holder(token)
        self.require_idle()
        if time.monotonic() < self.jog_end:
            raise Refused("Still moving")
        if any(a not in self.axes for a in letters):
            raise Refused("Unknown axis")
        self.hold_until = time.monotonic() + 1.5
        self.jog_target = {}
        await self.duet.gcode(" ".join(["G28", *letters]))
        self.library.log(name, f"Homed {' '.join(letters) or 'all axes'}")

    async def read_script(self, name: str, most: int) -> str:
        """A homing script from the Duet, for the simulation. Only while idle, so a
        print never has to share the Duet's memory with a download."""
        self.require_idle()
        text = await self.duet.download(f"0:/sys/{name}")
        if len(text) > most:
            raise Refused(f"{name} on the Duet is too long")
        return text

    async def stop(self, name: str):
        """Always allowed, for anyone. A convenience, not a safety device."""
        self.stops += 1
        self.jog_end, self.jog_target = 0.0, {}
        try:
            await self.duet.gcode("M112")
        except DuetError:
            self.duet.session = False
            await self.duet.gcode("M112")   # one retry with a new session
        self.library.log(name, "SOFTWARE STOP")

    async def reset(self, token: str):
        name = self.require_holder(token)
        if self.status != "halted":
            raise Refused("The machine is not stopped")
        await self.duet.gcode("M999")
        self.library.log(name, "Reset the Duet")

    async def job_command(self, token: str, action: str):
        name = self.require_holder(token)
        self.require_link()
        code, needed = {"pause": ("M25", "processing"), "resume": ("M24", "paused"),
                        "cancel": ("M0", "paused")}[action]
        if self.status != needed:
            raise Refused(f"Cannot {action} while the machine is {self.status}")
        await self.duet.gcode(code)
        self.library.log(name, f"{action.capitalize()} job")

    async def answer(self, token: str, ok: bool):
        self.require_holder(token)
        self.require_link()
        await self.duet.gcode(f"M292 P{0 if ok else 1}")

    def require_updatable(self, token: str) -> str:
        name = self.require_holder(token)
        if self.is_updating():
            raise Refused("An update is already running")
        # Without a Duet an update is fine; during motion or a job it is not.
        if self.transfer or time.monotonic() < max(self.jog_end, self.hold_until) or (
                self.status not in ("idle", "halted", "off", "disconnected")):
            raise Refused("Wait until the machine is idle")
        return name

    def positions(self) -> dict:
        """Where each axis is, or None while that is not known."""
        return {a: v.get("machinePosition") if v.get("homed") else None for a, v in self.live_axes().items()}

    def ready_checks(self, file: dict) -> list[dict]:
        """Everything a print needs, for the page before it. `start` applies the same."""
        def attempt(name, test, good):
            try:
                test()
            except Refused as e:
                return {"name": name, "ok": False, "text": str(e)}
            return {"name": name, "ok": True, "text": good}
        checks = [attempt("Machine", lambda: self.require_ready(file), "Connected, idle and homed"),
                  attempt("Travel", lambda: self.require_reach(file), "The file stays inside the travel set on the Duet")]
        return checks + self.setup_checks(file)

    def check_startable(self, file: dict, accept_warnings: bool, accept_collisions: float | None = None) -> int:
        """`accept_collisions` names the one collision check whose collisions were
        accepted, so an acceptance never covers another setup, file or later check.
        Returns how many were accepted."""
        self.require_ready(file, accept_warnings)
        self.require_reach(file)
        for check in self.setup_checks(file):
            if not check["ok"]:
                if check.get("accept") and check["accept"] == accept_collisions:
                    return len(file["collision"]["hits"])   # always the last check
                raise Refused(f"{check['name']}: {check['text']}")
        return 0

    def require_ready(self, file: dict, accept_warnings: bool = True):
        self.require_idle()
        if time.monotonic() < self.jog_end:
            raise Refused("Still moving")
        report = file["report"]
        if not report:
            raise Refused("The file is still being checked")
        if report["result"] == "blocked":
            raise Refused("This file did not pass its check")
        if report["result"] == "warning" and not accept_warnings:
            raise Refused("Review and accept the warnings first")
        live = self.live_axes()
        unhomed = [a for a in self.axes if not live.get(a, {}).get("homed")]
        if unhomed:
            raise Refused(f"Home all axes first ({', '.join(unhomed)})")

    def require_reach(self, file: dict):
        live = self.live_axes()
        for a, (low, high) in (file["report"] or {"bounds": {}})["bounds"].items():
            # An active offset shifts the whole file, so compare machine coordinates.
            if a not in live or live[a].get("machinePosition") is None:
                raise Refused(f"The position of {a} is not known")
            user = live[a].get("userPosition")
            shift = live[a]["machinePosition"] - user if user is not None else 0
            if low + shift < live[a]["min"] - 1e-3 or high + shift > live[a]["max"] + 1e-3:
                raise Refused(f"{a} would leave the range set on the Duet")

    def start(self, token: str, file: dict, accept_warnings: bool, accept_collisions: float | None = None):
        name = self.require_holder(token)
        self.check_startable(file, accept_warnings, accept_collisions)
        self.transfer = {"id": file["id"], "name": file["name"], "progress": 0}
        self.bump()
        self.transfer_task = asyncio.create_task(
            self._send_and_start(token, name, file, accept_warnings, accept_collisions, self.stops))

    async def _send_and_start(self, token, name, file, accept_warnings, accept_collisions, stops):
        def progress(value):
            if value - self.transfer["progress"] >= 0.01 or value == 1:
                self.transfer["progress"] = round(value, 3)
                self.bump()

        try:
            target = f"{JOB_DIR}/{safe_name(file['name'])}"
            await self.duet.clear_jobs()
            await self.duet.upload(self.library.path(file["id"]), target, file["crc32"], progress)
            await self.duet.poll()
            # The machine or the operator may have changed during the upload.
            transfer, self.transfer = self.transfer, None
            try:
                if self.stops != stops:
                    raise Refused("Stopped during upload")
                self.require_holder(token)
                accepted = self.check_startable(self.library.get(file["id"]) or file, accept_warnings, accept_collisions)
            finally:
                self.transfer = transfer
            self.hold_until = time.monotonic() + 3
            await self.duet.gcode(f'M32 "{target}"')
            self.library.start_run(file, target, name, accepted)
            self.current_run, self.run_seen = self.library.open_run(), False
            self.library.log(name, f"Started {file['name']}" + (
                f", accepting {accepted} collision{'s' if accepted > 1 else ''} found by the check" if accepted else ""))
        except (Refused, DuetError) as e:
            self.library.log(name, f"{file['name']} was not started: {e}")
        except Exception as e:
            self.library.log(name, f"{file['name']} was not started: internal error {type(e).__name__}")
            raise
        finally:
            self.transfer = None
            self.bump()

    def follow_run(self):
        """Records how the current print ended, from what the Duet reports."""
        if not self.current_run or not self.duet.connected:
            return
        if self.status == "halted":
            result = "stopped"
        elif self.status != "idle":
            self.run_seen = self.run_seen or self.status != "busy"
            return
        elif time.monotonic() < self.hold_until and not self.run_seen:
            return   # sent, but not started yet
        else:
            job = self.duet.model.get("job", {})
            if job.get("lastFileName") != self.current_run["target"]:
                result = "unknown"   # for example, the Duet was restarted
            elif job.get("lastFileCancelled"):
                result = "cancelled"
            elif job.get("lastFileAborted"):
                result = "stopped"
            else:
                result = "completed" if self.run_seen else "unknown"
        self.library.end_run(self.current_run["id"], result)
        self.current_run = None

    # --- polling -------------------------------------------------------------
    async def run(self, viewers):
        """viewers() returns (number of open pages, session tokens with a page)."""
        while True:
            try:
                await self.duet.poll()
            except DuetError:
                pass
            except Exception:  # never let the loop die and leave a stale screen
                log.exception("Polling the Duet failed")
                self.duet.connected = self.duet.session = False
                self.duet.error = "Internal error while reading the Duet"
            else:
                self.read_values()
                await self.read_config()
            self.follow_run()
            count, tokens = viewers()
            self.check_presence(tokens)
            self.bump()
            await asyncio.sleep(0.4 if count or self.transfer or self.current_run else self.idle_poll)
