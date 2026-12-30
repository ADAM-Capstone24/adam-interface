"""python -m adam [--demo] | python -m adam set-password (then restart)"""
import argparse
import asyncio
import getpass
import sys

import httpx
import uvicorn

from . import config, durable
from .app import create_app, hash_password
from .finder import Link

DATA = config.DATA
PASSWORD_FILE = DATA / "operator.hash"


def set_password(from_stdin: bool):
    ask = (lambda prompt: first_line) if from_stdin else getpass.getpass
    first_line = sys.stdin.readline().rstrip("\n") if from_stdin else ""
    first = ask("New operator password: ")
    if len(first) < 8:
        raise SystemExit("Use at least 8 characters")
    if first != ask("Repeat: "):
        raise SystemExit("Passwords do not match")
    DATA.mkdir(parents=True, exist_ok=True)
    durable.write(PASSWORD_FILE, hash_password(first), 0o600)
    print("Password saved.")


async def serve(args):
    sessions: dict = {}
    while await serve_once(args, sessions):   # again after another Duet was chosen
        pass


async def serve_once(args, sessions: dict) -> bool:
    cfg = config.load()
    port = args.port or cfg["server"]["port"]
    data, link = DATA, None
    if args.demo:
        cfg["duet"] = {"url": "simulated", "password": ""}
        data, stored = DATA / "demo", hash_password("demo")
        print(f"Demo with a simulated Duet: http://localhost:{port}  (operator password: demo)")
    else:
        stored = PASSWORD_FILE.read_text().strip() if PASSWORD_FILE.exists() else None
        if not stored:
            print("No operator password yet: view only. Run: python -m adam set-password")

        link = Link(data, cfg["duet"])
        cfg["duet"] = link.read()
    simulated = cfg["duet"]["url"] == "simulated"
    transport = background = None
    if simulated:
        from .fake_duet import FakeMachine, create_fake
        machine = FakeMachine(cfg["axes"], cfg["duet"]["password"])
        transport = httpx.ASGITransport(create_fake(machine))
        background = asyncio.create_task(machine.run())
        cfg["duet"]["url"] = "http://simulated"
    app = create_app(cfg, data, stored, simulated, transport, link=link, sessions=sessions)
    # --demo has a public password, so it stays on this computer.
    host = "127.0.0.1" if args.demo else "0.0.0.0"
    # Camera pictures are compressed already; doing it again would only cost time.
    server = uvicorn.Server(uvicorn.Config(app, host=host, port=port, log_level="warning",
                                           ws_per_message_deflate=False, timeout_graceful_shutdown=2))
    again = False

    def restart():
        nonlocal again
        again = server.should_exit = True
    app.state.restart = restart
    await server.serve()
    if background:
        background.cancel()
    return again


def main():
    parser = argparse.ArgumentParser(prog="adam")
    parser.add_argument("command", nargs="?", choices=["serve", "set-password"], default="serve")
    parser.add_argument("--demo", action="store_true", help="simulated Duet, this computer only")
    parser.add_argument("--port", type=int)
    parser.add_argument("--stdin", action="store_true", help="read the new password from standard input")
    args = parser.parse_args()
    if args.command == "set-password":
        set_password(args.stdin)
    else:
        asyncio.run(serve(args))


if __name__ == "__main__":
    main()
