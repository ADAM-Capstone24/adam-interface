"""python -m adam [--demo] | python -m adam set-password (then restart)"""
import argparse
import asyncio
import getpass
import sys

import httpx
import uvicorn

from . import config
from .app import create_app, hash_password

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
    PASSWORD_FILE.touch(mode=0o600)
    PASSWORD_FILE.write_text(hash_password(first))
    print("Password saved.")


async def serve(args):
    cfg = config.load()
    port = args.port or cfg["server"]["port"]
    data = DATA
    if args.demo:
        cfg["duet"] = {"url": "simulated", "password": ""}
        data, stored = DATA / "demo", hash_password("demo")
        print(f"Demo with a simulated Duet: http://localhost:{port}  (operator password: demo)")
    else:
        stored = PASSWORD_FILE.read_text().strip() if PASSWORD_FILE.exists() else None
        if not stored:
            print("No operator password yet: view only. Run: python -m adam set-password")

    simulated = cfg["duet"]["url"] == "simulated"
    transport = background = None
    if simulated:
        from .fake_duet import FakeMachine, create_fake
        machine = FakeMachine(cfg["axes"], cfg["duet"]["password"])
        transport = httpx.ASGITransport(create_fake(machine))
        background = asyncio.create_task(machine.run())
        cfg["duet"]["url"] = "http://simulated"
    app = create_app(cfg, data, stored, simulated, transport)
    # --demo has a public password, so it stays on this computer.
    host = "127.0.0.1" if args.demo else "0.0.0.0"
    await uvicorn.Server(uvicorn.Config(app, host=host, port=port, log_level="warning")).serve()
    if background:
        background.cancel()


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
