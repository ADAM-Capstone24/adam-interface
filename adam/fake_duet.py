"""A stand-in for a Duet running RepRapFirmware, for development and tests.

It imitates the rr_* requests this project uses and moves its axes in real time.
It is NOT a faithful firmware: acceleration, macros and most codes are ignored.
"""
import asyncio
import re
import time
import zlib

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, PlainTextResponse

WORD = re.compile(r"([A-Z])([-+]?\d*\.?\d+)")


# Homing scripts on the SD card, in the usual Duet style: fast, back off, slow.
# This simulation of the firmware does not run them; G28 above simply homes.
SCRIPTS = {"homeall.g": "; homeall.g on the simulated Duet\n" + "".join(
    f'M98 P"home{a}.g"\n' for a in "zwxyuv")}
for _a, _far, _back in (("X", -600, 5), ("Y", -800, 5), ("Z", 300, -5),
                        ("U", -600, 5), ("V", -800, 5), ("W", -300, 5)):
    SCRIPTS[f"home{_a.lower()}.g"] = (
        f"; home{_a.lower()}.g on the simulated Duet\nG91\nG1 H1 {_a}{_far} F3000\n"
        f"G1 {_a}{_back} F3000\nG1 H1 {_a}{_far} F300\nG90\n")


def config_g(axes: list[dict]) -> str:
    def line(code, value):
        return " ".join([code, *(f"{a['letter']}{value(a):g}" for a in axes)])
    upright = "ZW"
    return "\n".join([
        "; config.g on the simulated Duet. Speeds and accelerations are made up",
        line("M208", lambda a: a["min"]) + " S1   ; axis minima",
        line("M208", lambda a: a["max"]) + " S0   ; axis maxima",
        line("M203", lambda a: 1200 if a["letter"] in upright else 6000) + "   ; top speed, mm/min",
        line("M201", lambda a: 100 if a["letter"] in upright else 500) + "   ; acceleration, mm/s2",
        line("M566", lambda a: 60 if a["letter"] in upright else 300) + "   ; jerk, mm/min", ""])


class FakeMachine:
    def __init__(self, axes: list[dict], password: str = "", speed: float = 1.0):
        self.axes = [dict(a) for a in axes]
        self.password = password
        self.speed = speed
        self.board_id = "SIM-1"
        self.files: dict[str, bytes] = {f"0:/sys/{n}": t.encode() for n, t in SCRIPTS.items()}
        self.files["0:/sys/config.g"] = config_g(axes).encode()
        self.sent: list[str] = []
        self.reply = ""
        self.reply_seq = 0
        self.keys: set[str] = set()
        self.visits = 0
        self.reset()

    def reset(self):
        self.pos = {a["letter"]: 0.0 for a in self.axes}
        self.homed = {a["letter"]: False for a in self.axes}
        self.offset = {a["letter"]: 0.0 for a in self.axes}   # machine = user + offset
        self.status = "idle"
        self.job = None
        self.job_pos = 0
        self.job_start = 0.0
        self.last_job = None
        self.last_cancelled = False
        self.message = None
        self.relative = False
        self.stack: list[bool] = []
        self.feed = 1000.0
        self.queue: asyncio.Queue = asyncio.Queue()
        self.boot = time.monotonic()
        self.changes = 0
        for line in self.files.get("0:/sys/config.g", b"").decode().splitlines():
            self.configure(line)

    def configure(self, line: str) -> bool:
        line = line.split(";")[0].strip().upper()
        code = line.split()[0] if line else ""
        words = dict((k, float(v)) for k, v in WORD.findall(line[len(code):]))
        field = {"M203": "speed", "M201": "acceleration", "M566": "jerk",
                 "M208": "min" if words.get("S") == 1 else "max"}.get(code)
        if not field:
            return False
        for a in self.axes:
            a[field] = words.get(a["letter"], a.get(field))
        self.changes += 1
        return True

    def say(self, text: str):
        self.reply = text
        self.reply_seq += 1

    async def run(self):
        """Executes queued G-code and the active job."""
        while True:
            if self.status == "processing":
                await self.job_line()
            elif not self.queue.empty():
                await self.execute(self.queue.get_nowait())
            else:
                await asyncio.sleep(0.01)

    async def job_line(self):
        data = self.files.get(self.job, b"")
        if self.job_pos >= len(data):
            self.last_job, self.last_cancelled = self.job, False
            self.job, self.status = None, "idle"
            self.changes += 1
            self.say("Finished printing file")
            return
        end = data.find(b"\n", self.job_pos)
        end = len(data) if end < 0 else end + 1
        line = data[self.job_pos:end].decode(errors="replace")
        await self.execute(line)
        if self.job:
            self.job_pos = end
        await asyncio.sleep(0)

    async def execute(self, line: str):
        line = line.split(";")[0].strip().upper()
        if not line or self.configure(line):
            return
        code = line.split()[0]
        words = dict((k, float(v)) for k, v in WORD.findall(line[len(code):]))
        if code == "G90":
            self.relative = False
        elif code == "G91":
            self.relative = True
        elif code == "M120":
            self.stack.append(self.relative)
        elif code == "M121" and self.stack:
            self.relative = self.stack.pop()
        elif code == "G10" and words.get("L") == 2:   # workplace offset; only the first one here
            self.offset.update({a: v for a, v in words.items() if a in self.offset})
            self.changes += 1
        elif code == "G28":
            letters = [a for a in line[len(code):].split() if a in self.pos] or list(self.pos)
            previous, self.status = self.status, "busy"
            for letter in letters:
                await self.move({letter: 0.0}, 6000)
                self.homed[letter] = True
            self.changes += 1
            if self.status == "busy":
                self.status = previous
        elif code in ("G0", "G1"):
            self.feed = words.pop("F", self.feed)
            target = {
                a: v + (self.pos[a] if self.relative else self.offset[a])
                for a, v in words.items() if a in self.pos
            }
            unhomed = [a for a in target if not self.homed[a]]
            if unhomed:
                self.say("Error: G0/G1: insufficient axes homed")
                return
            for a in self.axes:
                if a["letter"] in target:
                    target[a["letter"]] = min(a["max"], max(a["min"], target[a["letter"]]))
            await self.move(target, self.feed)

    async def move(self, target: dict, feed: float):
        start = {a: self.pos[a] for a in target}
        distance = sum((target[a] - start[a]) ** 2 for a in target) ** 0.5
        duration = distance / max(feed, 1) * 60 / self.speed
        begin = time.monotonic()
        while (t := time.monotonic() - begin) < duration:
            if self.status == "halted":
                return
            for a in target:
                self.pos[a] = start[a] + (target[a] - start[a]) * t / duration
            await asyncio.sleep(0.02)
        if self.status != "halted":
            self.pos.update(target)

    def command(self, code: str):
        self.sent.append(code)
        for line in code.split("\n"):
            word = line.split()[0].upper() if line.split() else ""
            if word == "M112":
                self.status, self.job = "halted", None
            elif word == "M999":
                files, seq = self.files, self.reply_seq
                self.reset()
                self.files, self.reply_seq = files, seq
                self.keys.clear()
            elif self.status == "halted":
                continue
            elif word == "M32":
                name = line.split('"')[1]
                if name in self.files:
                    self.job, self.job_pos, self.job_start = name, 0, time.monotonic()
                    self.relative = False
                    self.status = "processing"
                    self.changes += 1
                else:
                    self.say("Error: M32: file not found")
            elif word == "M25" and self.status == "processing":
                self.status = "paused"
            elif word == "M24" and self.status == "paused":
                self.status = "processing"
            elif word == "M0" and self.status == "paused":
                self.last_job, self.last_cancelled = self.job, True
                self.job, self.status = None, "idle"
                self.changes += 1
            elif word == "M292":
                self.message = None
            else:
                self.queue.put_nowait(line)

    def model(self) -> dict:
        size = len(self.files.get(self.job, b"")) if self.job else 0
        running = time.monotonic() - self.job_start if self.job else None
        left = None
        if running and self.job_pos:
            left = running * (size - self.job_pos) / self.job_pos
        depth = max(0.0, -self.pos.get("Z", 0)) / 80   # pressing down is negative Z
        return {
            "network": {"name": "Simulated machine"},
            "boards": [{"name": "Simulated 6XD", "uniqueId": self.board_id, "firmwareVersion": "simulated"}],
            "job": {
                "file": {"fileName": self.job, "size": size},
                "filePosition": self.job_pos,
                "duration": running,
                "timesLeft": {"file": left},
                "lastFileName": self.last_job,
                "lastFileCancelled": self.last_cancelled,
                "lastFileAborted": False,
            },
            "move": {"axes": [{
                "letter": a["letter"], "homed": self.homed[a["letter"]],
                "machinePosition": self.pos[a["letter"]],
                "userPosition": self.pos[a["letter"]] - self.offset[a["letter"]],
                "min": a["min"], "max": a["max"],
                "speed": a.get("speed"), "acceleration": a.get("acceleration"), "jerk": a.get("jerk"),
            } for a in self.axes]},
            "sensors": {
                "analog": [
                    {"name": "Top position", "lastReading": round(self.pos.get("Z", 0), 2)},
                    {"name": "Bottom position", "lastReading": round(self.pos.get("W", 0), 2)},
                    {"name": "Load cell", "lastReading": round(depth * 400, 1)},
                ],
                "endstops": [{"triggered": self.homed[a["letter"]]
                              and self.pos[a["letter"]] <= a["min"]} for a in self.axes],
            },
            "state": {"status": self.status, "messageBox": self.message,
                      "upTime": int(time.monotonic() - self.boot)},
        }


def create_fake(machine: FakeMachine) -> FastAPI:
    app = FastAPI()
    app.state.machine = machine

    @app.middleware("http")
    async def session(request: Request, call_next):
        if request.url.path != "/rr_connect":
            if request.headers.get("X-Session-Key") not in machine.keys:
                return PlainTextResponse("", 401)
        return await call_next(request)

    @app.get("/rr_connect")
    async def connect(password: str = ""):
        if password != machine.password:
            return {"err": 1}
        machine.visits += 1
        key = str(1000 + machine.visits)
        machine.keys.add(key)
        return {"err": 0, "sessionTimeout": 8000, "sessionKey": key, "boardType": "fake"}

    @app.get("/rr_disconnect")
    async def disconnect(request: Request):
        machine.keys.discard(request.headers.get("X-Session-Key"))
        return {"err": 0}

    @app.get("/rr_model")
    async def model(key: str = "", flags: str = ""):
        full = machine.model()
        if key:
            return {"key": key, "flags": flags, "result": full.get(key)}
        full.pop("boards"), full.pop("network")
        full["seqs"] = {k: machine.changes for k in ("boards", "job", "move", "sensors", "state")}
        full["seqs"]["reply"] = machine.reply_seq
        return {"key": key, "flags": flags, "result": full}

    @app.get("/rr_gcode")
    async def gcode(gcode: str):
        machine.command(gcode)
        return {"buff": 250}

    @app.get("/rr_reply")
    async def reply():
        return PlainTextResponse(machine.reply)

    @app.get("/rr_mkdir")
    async def mkdir(dir: str):
        return {"err": 0}

    @app.get("/rr_filelist")
    async def filelist(dir: str, first: int = 0):
        names = [n[len(dir) + 1:] for n in machine.files if n.startswith(dir + "/")]
        return {"dir": dir, "first": first, "next": 0, "err": 0,
                "files": [{"type": "f", "name": n} for n in names]}

    @app.get("/rr_download")
    async def download(name: str):
        body = machine.files.get(name)
        return PlainTextResponse("", 404) if body is None else PlainTextResponse(body)

    @app.get("/rr_delete")
    async def delete(name: str):
        return {"err": 0 if machine.files.pop(name, None) is not None else 1}

    @app.post("/rr_upload")
    async def upload(request: Request, name: str, crc32: str = ""):
        body = await request.body()
        if crc32 and int(crc32, 16) != zlib.crc32(body):
            return JSONResponse({"err": 1})
        machine.files[name] = body
        return {"err": 0}

    return app
