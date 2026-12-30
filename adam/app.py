"""Web server: pages, REST actions and the live WebSocket."""
import asyncio
import hashlib
import hmac
import json
import secrets
import shutil
import time
import zlib
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import config, durable, finder
from .camera import Camera
from .control import Control, Refused
from .duet import Duet, DuetError
from .homing import MAX_CHARS, NAMES, HomingError, HomingStore, Script
from .library import EXTENSIONS, Library, safe_name
from .prepare import SIZES, Preparation, Result, Setup
from .simulation import Calibration, CalibrationError, CalibrationStore
from .updates import UpdateError, Updates

SESSION_HOURS = 12
COOKIE = "adam_session"


def hash_password(password: str, salt: str | None = None) -> str:
    salt = salt or secrets.token_hex(16)
    digest = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=2**14, r=8, p=1)
    return f"{salt}:{digest.hex()}"


def password_ok(password: str, stored: str) -> bool:
    return hmac.compare_digest(hash_password(password, stored.split(":")[0]), stored)


class Login(BaseModel):
    name: str
    password: str


class Take(BaseModel):
    force: bool = False


class Jog(BaseModel):
    axis: str
    distance: float
    feed: float


class Home(BaseModel):
    axes: list[str] = []


class Address(BaseModel):
    url: str   # or "simulated"
    password: str = ""


class Start(BaseModel):
    accept_warnings: bool = False
    accept_collisions: float | None = None   # the time of the check whose collisions are accepted


class Answer(BaseModel):
    ok: bool


def create_app(cfg: dict, data: Path, password_hash: str | None = None,
               demo: bool = False, transport=None,
               app_updates: Updates | None = None, link: finder.Link | None = None,
               camera: Camera | None = None, sessions: dict | None = None) -> FastAPI:
    data.mkdir(parents=True, exist_ok=True)
    sessions = {} if sessions is None else sessions   # kept when the Duet is changed
    pages: dict[WebSocket, dict] = {}
    failures: list[float] = []
    updates = app_updates or Updates(data)
    calibration = CalibrationStore(data)
    homing = HomingStore(data)
    preparation = Preparation(data, calibration, cfg["motion"]["max_feed"])
    camera = camera or Camera(cfg["camera"])
    camera_limit = cfg["camera"]["max_viewers"]
    searching = asyncio.Lock()
    max_viewers = cfg["server"]["max_viewers"]
    max_upload = cfg["server"]["max_upload_mb"] * 1024 * 1024

    def viewers():
        return len(pages), {p["token"] for p in pages.values() if p["token"]}

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        library = Library(data, config.check_rules(cfg))
        duet = Duet(cfg["duet"]["url"], cfg["duet"]["password"], transport, board=cfg["duet"].get("id"))
        control = Control(cfg, duet, library, demo)
        app.state.library, app.state.control, app.state.camera = library, control, camera
        async def photograph(run_id: int, moment: str):
            picture = await camera.photo()
            if picture:
                library.add_photo(run_id, moment, picture)

        def on_run(run_id: int, moment: str):
            task = asyncio.create_task(photograph(run_id, moment))
            library.tasks.add(task)
            task.add_done_callback(library.tasks.discard)

        library.on_run = on_run
        library.basis_key = lambda: basis()["key"]
        control.setup_checks = lambda file: preparation.checks(basis(), file["collision"], control.positions())
        control.is_updating = lambda: updates.running
        library.recheck_outdated()
        poller = asyncio.create_task(control.run(viewers))
        yield
        poller.cancel()
        if control.transfer_task:
            control.transfer_task.cancel()
        await asyncio.gather(poller, *filter(None, [control.transfer_task]), return_exceptions=True)
        await camera.close()
        await duet.close()
        library.close()

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    @app.exception_handler(Refused)
    async def refused(request, exc):
        return JSONResponse({"detail": str(exc)}, 409)

    @app.exception_handler(DuetError)
    async def duet_error(request, exc):
        return JSONResponse({"detail": str(exc)}, 502)

    @app.exception_handler(finder.LinkError)
    async def link_error(request, exc):
        return JSONResponse({"detail": str(exc)}, 400)

    @app.exception_handler(UpdateError)
    async def update_error(request, exc):
        return JSONResponse({"detail": str(exc)}, 502)

    @app.exception_handler(CalibrationError)
    async def calibration_error(request, exc):
        return JSONResponse({"detail": str(exc)}, 422)

    @app.exception_handler(HomingError)
    async def homing_error(request, exc):
        return JSONResponse({"detail": str(exc)}, 422)

    @app.middleware("http")
    async def guard(request: Request, call_next):
        # Another website cannot send this header, so it cannot trigger actions.
        if request.method not in ("GET", "HEAD") and request.headers.get("x-adam") != "1":
            return JSONResponse({"detail": "Missing X-Adam header"}, 403)
        response = await call_next(request)
        response.headers.setdefault("Cache-Control", "no-cache")
        return response

    def session_of(token: str | None) -> dict | None:
        session = sessions.get(token or "")
        if session and session["expires"] < time.time():
            del sessions[token]
            return None
        return session

    def operator(request: Request) -> dict:
        session = session_of(request.cookies.get(COOKIE))
        if not session:
            raise HTTPException(401, "Log in first")
        return session

    Operator = Depends(operator)

    def control() -> Control:
        return app.state.control

    def library() -> Library:
        return app.state.library

    def basis() -> dict:
        return preparation.basis(control().values.get("axes"))

    # --- session -------------------------------------------------------------
    @app.post("/api/login")
    async def login(body: Login, request: Request, response: Response):
        if not password_hash:
            raise HTTPException(503, "No operator password is set on the Pi yet")
        now = time.time()
        failures[:] = [t for t in failures if now - t < 60]
        if len(failures) >= 10:
            raise HTTPException(429, "Too many attempts, wait a minute")
        name = " ".join(body.name.split())[:30]
        if not name:
            raise HTTPException(400, "Enter your name")
        if not await asyncio.to_thread(password_ok, body.password, password_hash):
            failures.append(now)
            raise HTTPException(403, "Wrong password")
        old = request.cookies.get(COOKIE, "")
        if sessions.pop(old, None):
            control().release(old, "Logged in again")
        token = secrets.token_urlsafe(32)
        sessions[token] = {"token": token, "name": name, "expires": now + SESSION_HOURS * 3600}
        response.set_cookie(COOKIE, token, max_age=SESSION_HOURS * 3600,
                            httponly=True, samesite="strict")
        library().log(name, "Logged in")
        return {"name": name}

    @app.post("/api/logout")
    async def logout(response: Response, me=Operator):
        control().release(me["token"])
        sessions.pop(me["token"], None)
        response.delete_cookie(COOKIE)
        return {}

    # --- machine -------------------------------------------------------------
    @app.post("/api/control/take")
    async def take(body: Take, me=Operator):
        control().take(me["token"], me["name"], body.force)
        return {}

    @app.post("/api/control/release")
    async def release(me=Operator):
        control().release(me["token"])
        return {}

    @app.post("/api/stop")
    async def stop(request: Request):
        session = session_of(request.cookies.get(COOKIE))
        await control().stop(session["name"] if session else "Viewer")
        return {}

    @app.post("/api/reset")
    async def reset(me=Operator):
        await control().reset(me["token"])
        return {}

    @app.post("/api/jog")
    async def jog(body: Jog, me=Operator):
        await control().jog(me["token"], body.axis, body.distance, body.feed)
        return {}

    @app.post("/api/home")
    async def home(body: Home, me=Operator):
        await control().home(me["token"], body.axes)
        return {}

    @app.post("/api/job/{action}")
    async def job(action: str, me=Operator):
        if action not in ("pause", "resume", "cancel"):
            raise HTTPException(404)
        await control().job_command(me["token"], action)
        return {}

    @app.post("/api/answer")
    async def answer(body: Answer, me=Operator):
        await control().answer(me["token"], body.ok)
        return {}

    # --- updates -------------------------------------------------------------
    @app.get("/api/update")
    async def update_info():
        return updates.info()

    @app.post("/api/update/check")
    async def update_check(me=Operator):
        await updates.check()
        return updates.info()

    @app.post("/api/update/start")
    async def update_start(me=Operator):
        name = control().require_updatable(me["token"])
        updates.request()
        library().log(name, "Started an update")
        return updates.info()

    # --- which Duet ------------------------------------------------------------
    @app.get("/api/duet")
    async def duet_link():
        """Never includes the password. Without a link the choice is fixed (the demo)."""
        return {"url": "simulated" if demo else cfg["duet"]["url"], "fixed": link is None}

    @app.post("/api/duet/find")
    async def duet_find(me=Operator):
        if searching.locked():
            raise Refused("A search is already running")
        async with searching:
            return await finder.search(cfg["duet"]["url"])

    @app.post("/api/duet")
    async def duet_choose(body: Address, me=Operator):
        name = control().require_updatable(me["token"])
        if link is None:
            raise Refused("The demo always uses its simulated Duet")
        if body.url == "simulated":
            link.write("simulated", "", None)
        else:
            url = finder.clean_address(body.url)
            found = await finder.ask(url, body.password, keep=url == cfg["duet"]["url"])
            if not found:
                raise finder.LinkError("No Duet answers at this address")
            if found["state"] == "password":
                raise finder.LinkError("Wrong password" if body.password else "This Duet needs its password")
            if found["state"] == "full":
                raise finder.LinkError("This Duet has no free connections. Close other pages that use it, then try again")
            link.write(url, body.password, found["id"])
        library().log(name, f"Connected the interface to {body.url}")
        app.state.restart()
        return {}

    # --- 3D model --------------------------------------------------------------
    @app.get("/api/homing")
    async def read_homing():
        return homing.read()

    @app.post("/api/homing")
    async def write_homing(body: Script, me=Operator):
        saved = homing.write(body)
        library().log(me["name"], f"{'Reset' if body.text is None else 'Changed'} "
                                  f"{body.name} for the simulation")
        return saved

    @app.get("/api/homing/duet/{name}")
    async def duet_homing(name: str, me=Operator):
        if name not in NAMES:
            raise HTTPException(404)
        return {"text": await control().read_script(name, MAX_CHARS)}

    @app.get("/api/calibration")
    async def read_calibration():
        return calibration.read()

    @app.post("/api/calibration")
    async def write_calibration(body: Calibration, me=Operator):
        saved = calibration.write(body)
        library().log(me["name"], "Changed the 3D model calibration")
        return saved

    # --- files ---------------------------------------------------------------
    @app.get("/api/files")
    async def files():
        return library().all()

    @app.post("/api/files")
    async def upload(request: Request, name: str, me=Operator):
        clean = safe_name(name)
        if not clean.lower().endswith(EXTENSIONS):
            raise HTTPException(400, f"Only {', '.join(EXTENSIONS)} files are accepted")
        file_id, part = library().new_part()
        size = crc = 0
        try:
            with part.open("wb") as f:
                async for chunk in request.stream():
                    size += len(chunk)
                    if size > max_upload:
                        raise HTTPException(413, f"Files are limited to {max_upload >> 20} MB")
                    if shutil.disk_usage(data).free < 200 * 1024 * 1024:
                        raise HTTPException(507, "The Pi is almost out of storage")
                    crc = zlib.crc32(chunk, crc)
                    f.write(chunk)
            if not size:
                raise HTTPException(400, "The file is empty")
            await asyncio.to_thread(durable.sync_file, part)   # slow on an SD card
            library().add(file_id, part, clean, size, f"{crc:08x}", me["name"])
        finally:
            part.unlink(missing_ok=True)
        library().log(me["name"], f"Uploaded {clean}")
        return library().get(file_id)

    def find(file_id: str) -> dict:
        file = library().get(file_id)
        if not file:
            raise HTTPException(404, "File not found")
        return file

    @app.get("/api/files/{file_id}/preview.png")
    async def preview(file_id: str):
        find(file_id)
        path = library().preview(file_id)
        if not path.exists():
            raise HTTPException(404, "No preview")
        # The page adds the check version to the address, so this never goes stale.
        return FileResponse(path, headers={"Cache-Control": "max-age=31536000, immutable"})

    @app.get("/api/files/{file_id}/part")
    async def part(file_id: str):
        path = library().part(find(file_id)["id"])
        if not path.exists():
            raise HTTPException(404, "This file does not form the sheet")
        return FileResponse(path, media_type="application/octet-stream",
                            headers={"Content-Encoding": "gzip", "Cache-Control": "max-age=31536000, immutable"})

    @app.get("/api/runs/{run_id}/{moment}.jpg")
    async def photo(run_id: int, moment: Literal["start", "end"]):
        path = library().photo(run_id, moment)
        if not path.exists():
            raise HTTPException(404, "No photo")
        return FileResponse(path, headers={"Cache-Control": "max-age=31536000, immutable"})

    @app.get("/api/files/{file_id}/content")
    async def content(file_id: str):
        find(file_id)
        return FileResponse(library().path(file_id), media_type="text/plain; charset=utf-8")

    @app.delete("/api/files/{file_id}")
    async def delete(file_id: str, me=Operator):
        file = find(file_id)
        transfer = control().transfer
        if transfer and transfer["id"] == file_id:
            raise Refused("This file is being sent to the machine")
        library().delete(file_id)
        library().log(me["name"], f"Deleted {file['name']}")
        return {}

    # --- before a print --------------------------------------------------------
    @app.get("/api/basis")
    async def read_basis():
        """What a collision check has to be made with."""
        return {**basis(), "positions": control().positions(),
                "choices": {"radii": preparation.radii, "stickout": preparation.stickout, "sheet": SIZES}}

    @app.post("/api/setup")
    async def write_setup(body: Setup, me=Operator):
        preparation.write(body)
        s, t = body.sheet, body.tools
        library().log(me["name"], f"Set up a {s.width:g} x {s.depth:g} x {s.thickness:g} mm sheet, top tool "
                                  f"{t.top.stickout:g} mm out, bottom tool {t.bottom.stickout:g} mm out")
        return await read_basis()

    @app.post("/api/files/{file_id}/collisions")
    async def collisions(file_id: str, body: Result, me=Operator):
        file = find(file_id)
        if not file["report"]:
            raise Refused("The file is still being checked")
        if body.key != basis()["key"]:
            raise Refused("The setup changed during the collision check. Check again")
        library().set_collision(file_id, body.model_dump(), me["name"])
        library().log(me["name"], f"Checked {file['name']} for collisions: {len(body.hits) or 'none'} found")
        return find(file_id)

    @app.get("/api/files/{file_id}/ready")
    async def ready(file_id: str):
        return control().ready_checks(find(file_id))

    @app.post("/api/files/{file_id}/start")
    async def start(file_id: str, body: Start, me=Operator):
        control().start(me["token"], find(file_id), body.accept_warnings, body.accept_collisions)
        return {}

    # --- live updates --------------------------------------------------------
    @app.websocket("/ws")
    async def live(ws: WebSocket):
        await ws.accept()
        token = ws.cookies.get(COOKIE)
        if not session_of(token):
            token = None
        # The limit protects the Pi; operators must always be able to get in.
        if len(pages) >= max_viewers and not token:
            await ws.close(4429)
            return
        pages[ws] = {"token": token}
        control().bump()

        async def send():
            await ws.send_text(json.dumps({
                "type": "setup", "name": cfg["machine"]["name"],
                "version": updates.version.get("commit"), "motion": cfg["motion"]}))
            log_seen, files_seen = 0, None
            while True:
                version = control().version
                session = session_of(token)
                holder = control().holder
                state = control().snapshot()
                state["viewers"] = [len(pages), max_viewers]
                state["you"] = {
                    "name": session["name"] if session else None,
                    "control": bool(session and holder and holder["token"] == token),
                }
                await ws.send_text(json.dumps({"type": "state", "state": state}))
                log = [e for e in library().recent_log() if e["id"] > log_seen]
                if log:
                    log_seen = log[-1]["id"]
                    await ws.send_text(json.dumps({"type": "log", "entries": log}))
                files = json.dumps({"type": "files", "files": library().all(), "runs": library().recent_runs()})
                if files != files_seen:
                    files_seen = files
                    await ws.send_text(files)
                await asyncio.sleep(0.1)  # at most ten updates a second
                await control().changed(version, 2)

        async def receive():
            while True:
                await ws.receive_text()

        tasks = [asyncio.create_task(send()), asyncio.create_task(receive())]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for task in tasks:
                task.cancel()
            results = await asyncio.gather(*tasks, return_exceptions=True)
            pages.pop(ws, None)
            control().bump()
            for r in results:
                if isinstance(r, Exception) and not isinstance(r, (WebSocketDisconnect, RuntimeError)):
                    raise r

    # --- camera --------------------------------------------------------------
    @app.websocket("/ws/camera")
    async def watch(ws: WebSocket):
        """The page asks for each picture. One that stops asking is dropped, so the
        camera never keeps running for a lost connection."""
        await ws.accept()
        origin = ws.headers.get("origin")
        if origin and origin.split("://")[-1] != ws.headers.get("host"):
            return await ws.close(4403)
        if len(camera.watching) >= camera_limit and not session_of(ws.cookies.get(COOKIE)):
            return await ws.close(4429)
        camera.join(ws)
        seen = 0
        try:
            while True:
                await asyncio.wait_for(ws.receive_text(), 10)
                seen, picture = await camera.next(seen)
                await asyncio.wait_for(ws.send_bytes(picture), 10)
        except RuntimeError as e:
            try:
                await ws.send_text(str(e))
                await ws.close()
            except RuntimeError:
                pass   # it was the connection that ended
        except (WebSocketDisconnect, asyncio.TimeoutError):
            pass
        finally:
            camera.leave(ws)

    app.mount("/", StaticFiles(directory=Path(__file__).parent / "web", html=True))
    return app
