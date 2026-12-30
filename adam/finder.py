"""Finds Duet boards on the network, and remembers the one that was chosen.

Boards are only listed, never connected to on their own: this one moves a machine.
"""
import asyncio
import ipaddress
import json
import re
import socket
import time
from pathlib import Path

import httpx

from . import durable

ADDRESS = re.compile(r"(?:http://)?([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)(:\d{1,5})?/?")
AT_ONCE = 32


class LinkError(Exception):
    """Shown to the user."""


def clean_address(text: str) -> str:
    match = ADDRESS.fullmatch(text.strip())
    if not match:
        raise LinkError("Enter an address such as 192.168.8.50")
    return f"http://{match[1].lower()}{match[2] or ''}"


def own_address() -> str | None:
    """This computer's address on the network with the router. Nothing is sent."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.connect(("192.0.2.1", 9))
            return s.getsockname()[0]
        except OSError:
            return None


async def ask(url: str, password: str = "", keep: bool = False, transport=None) -> dict | None:
    """What answers at this address, or None when it is not a Duet. `keep` leaves
    an address-based session open, for the board that is in use right now."""
    async with httpx.AsyncClient(base_url=url, transport=transport, timeout=httpx.Timeout(4, connect=2)) as http:
        async def get(path, **params):
            r = await http.get(path, params=params)
            r.raise_for_status()
            return r.json()
        try:
            hello = await get("/rr_connect", password=password, sessionKey="yes")
            error = hello["err"]
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            return None
        found = {"url": url, "state": {0: "open", 1: "password"}.get(error, "full"),
                 "type": hello.get("boardType"), "name": None, "id": None}
        if error != 0:
            return found
        key = hello.get("sessionKey")
        if key is not None:
            http.headers["X-Session-Key"] = str(key)
        try:
            found["name"] = ((await get("/rr_model", key="network", flags="d99vn"))["result"] or {}).get("name")
            board = ((await get("/rr_model", key="boards", flags="d99vn"))["result"] or [{}])[0]
            found["type"], found["id"] = board.get("name") or found["type"], board.get("uniqueId")
        except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError, IndexError):
            pass   # it is a Duet all the same
        if key is not None or not keep:   # it only has a few places for visitors
            try:
                await http.get("/rr_disconnect")
            except httpx.HTTPError:
                pass
        return found


async def search(current: str = "", hosts=None, port: int = 80) -> list[dict]:
    """Tries every address next to this computer's own, in about five seconds."""
    if hosts is None:
        own = own_address()
        if not own or not ipaddress.ip_address(own).is_private:
            raise LinkError("The Pi is not connected to a local network")
        hosts = [str(h) for h in ipaddress.ip_network(f"{own}/24", strict=False).hosts() if str(h) != own]
    gate = asyncio.Semaphore(AT_ONCE)

    async def look(host):
        async with gate:
            try:
                _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), 0.6)
            except (OSError, asyncio.TimeoutError):
                return None
            writer.close()
            url = f"http://{host}" + ("" if port == 80 else f":{port}")
            return await ask(url, keep=url == current)
    return [f for f in await asyncio.gather(*map(look, hosts)) if f]


class Link:
    """The Duet chosen on the System page. The settings file still counts: when its
    Duet lines are changed later, they win again."""

    def __init__(self, data: Path, settings: dict):
        self.path = data / "duet-link.json"
        self.settings = {"url": settings["url"], "password": settings["password"]}

    def read(self) -> dict:
        """{"url", "password", "id"}: what to connect to."""
        try:
            chosen = json.loads(self.path.read_text(encoding="utf-8"))
            if chosen["instead_of"] == self.settings:
                return {k: chosen[k] for k in ("url", "password", "id")}
        except (OSError, ValueError, KeyError, TypeError):
            pass
        return {**self.settings, "id": None}

    def write(self, url: str, password: str, board: str | None):
        durable.write(self.path, json.dumps({
            "url": url, "password": password, "id": board, "time": int(time.time()),
            "instead_of": self.settings}), 0o600)
