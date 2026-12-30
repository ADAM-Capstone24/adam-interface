"""Client for RepRapFirmware's standalone HTTP interface (rr_* requests).

API reference: https://github.com/Duet3D/RepRapFirmware/wiki/HTTP-requests
"""
import time
from datetime import datetime
from pathlib import Path

import httpx

MODEL_KEYS = ("boards", "job", "move", "sensors", "state")
JOB_DIR = "0:/gcodes/adam"


class DuetError(Exception):
    pass


class Missing(DuetError):
    """The file is not on the Duet's SD card."""


def merge(old, new):
    """Overlay frequently-changing values on the full object model."""
    if isinstance(old, dict) and isinstance(new, dict):
        return {**old, **{k: merge(old.get(k), v) for k, v in new.items()}}
    if isinstance(old, list) and isinstance(new, list):
        return [merge(old[i], v) if i < len(old) else v for i, v in enumerate(new)]
    return new


class Duet:
    def __init__(self, url: str, password: str = "", transport=None, on_reply=None,
                 board: str | None = None):
        self.password = password
        self.board = board   # the unique ID it must have, once it was chosen from a list
        self.on_reply = on_reply or (lambda text: None)
        self.http = httpx.AsyncClient(
            base_url=url, transport=transport, timeout=httpx.Timeout(5, connect=2)
        )
        self.session = False
        self.connected = False
        self.error = "Connecting"
        self.model: dict = {}
        self.seqs: dict = {}
        self.updated = 0.0

    async def close(self):
        await self.http.aclose()

    async def _request(self, method: str, path: str, missing: bool = False, **kw) -> httpx.Response:
        try:
            r = await self.http.request(method, path, **kw)
        except httpx.HTTPError as e:
            raise DuetError(f"Duet not reachable ({type(e).__name__})") from e
        if r.status_code == 401:
            self.session = False
            raise DuetError("Duet session expired")
        if r.status_code != 200 and not (missing and r.status_code == 404):
            raise DuetError(f"Duet returned HTTP {r.status_code}")
        return r

    async def _json(self, path: str, **params) -> dict:
        r = await self._request("GET", path, params=params)
        try:
            return r.json()
        except ValueError as e:
            raise DuetError(f"Duet sent an unreadable reply to {path}") from e

    async def connect(self):
        self.http.headers.pop("X-Session-Key", None)
        r = await self._json(
            "/rr_connect",
            password=self.password,
            time=datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),
            sessionKey="yes",
        )
        if r.get("err") == 1:
            raise DuetError("Duet rejected the password")
        if r.get("err") != 0:
            raise DuetError("Duet has no free sessions")
        if r.get("sessionKey") is not None:
            self.http.headers["X-Session-Key"] = str(r["sessionKey"])
        self.seqs = {}
        self.session = True

    async def poll(self):
        """Refresh self.model. Raises DuetError and marks the link down on failure."""
        try:
            if not self.session:
                await self.connect()
            live = (await self._json("/rr_model", flags="d99fn"))["result"]
            seqs = live.get("seqs") or {}
            for key in MODEL_KEYS:
                if key not in self.model or seqs.get(key) != self.seqs.get(key):
                    r = await self._json("/rr_model", key=key, flags="d99vn")
                    self.model[key] = r["result"]
                elif key in live:
                    self.model[key] = merge(self.model[key], live[key])
            answers = ((self.model.get("boards") or [{}])[0] or {}).get("uniqueId")
            if self.board and answers and answers != self.board:
                raise DuetError("A different Duet answers at this address. Choose yours again under System")
            if seqs.get("reply") != self.seqs.get("reply"):
                text = (await self._request("GET", "/rr_reply")).text.strip()
                if text:
                    self.on_reply(text)
            self.seqs = seqs
        except (DuetError, KeyError, TypeError) as e:
            self.connected = False
            self.session = False
            self.error = str(e) if isinstance(e, DuetError) else "Unexpected data from Duet"
            raise DuetError(self.error) from e
        self.connected, self.error, self.updated = True, "", time.monotonic()

    async def gcode(self, code: str):
        if not self.session:
            await self.connect()
        await self._json("/rr_gcode", gcode=code)

    async def download(self, name: str) -> str:
        """A small text file from the SD card."""
        if not self.session:
            await self.connect()
        r = await self._request("GET", "/rr_download", params={"name": name}, missing=True)
        if r.status_code == 404:
            raise Missing(f"The Duet has no {name.rsplit('/', 1)[-1]}")
        return r.content.decode("utf-8", errors="replace")

    async def clear_jobs(self):
        """Remove earlier job copies so the SD card does not fill up."""
        await self._json("/rr_mkdir", dir=JOB_DIR)
        first = 0
        names = []
        while True:
            r = await self._json("/rr_filelist", dir=JOB_DIR, first=first)
            if r.get("err"):
                return
            names += [f["name"] for f in r.get("files", []) if f.get("type") == "f"]
            first = r.get("next") or 0
            if not first:
                break
        for name in names:
            await self._json("/rr_delete", name=f"{JOB_DIR}/{name}")

    async def upload(self, path: Path, target: str, crc32: str, progress):
        size = path.stat().st_size

        async def body():
            sent = 0
            with path.open("rb") as f:
                while chunk := f.read(32768):
                    yield chunk
                    sent += len(chunk)
                    progress(sent / size)

        r = await self._request(
            "POST",
            "/rr_upload",
            params={
                "name": target,
                "crc32": crc32,
                "time": datetime.now().strftime("%Y-%m-%dT%H:%M:%S"),
            },
            content=body(),
            headers={"Content-Length": str(size)},
            timeout=httpx.Timeout(60, connect=2),
        )
        try:
            ok = r.json().get("err") == 0
        except ValueError:
            ok = False
        if not ok:
            raise DuetError("The Duet reported a failed upload")
