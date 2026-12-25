"""python -m adam [--demo] | python -m adam set-password"""
import argparse
import asyncio
import getpass

import httpx
import uvicorn

from . import config
from .app import create_app, hash_password

DATA = config.ROOT / "data"
PASSWORD_FILE = DATA / "operator.hash"


def set_password():
    first = getpass.getpass("New operator password: ")
    if len(first) < 8:
        raise SystemExit("Use at least 8 characters")
    if first != getpass.getpass("Repeat: "):
        raise SystemExit("Passwords do not match")
    DATA.mkdir(exist_ok=True)
    PASSWORD_FILE.write_text(hash_password(first))
    PASSWORD_FILE.chmod(0o600)
    print("Saved. Restart the interface to apply it.")


async def serve(args):
    cfg = config.load()
    port = args.port or cfg["server"]["port"]
    if args.demo:
        from .fake_duet import FakeMachine, create_fake
        machine = FakeMachine(cfg["axes"])
        cfg["duet"] = {"url": "http://simulated-duet", "password": ""}
        transport = httpx.ASGITransport(create_fake(machine))
        app = create_app(cfg, DATA / "demo", hash_password("demo"), True, transport)
        background = asyncio.create_task(machine.run())  # noqa: F841 (keeps a reference)
        print(f"Demo with a simulated Duet: http://localhost:{port}  (operator password: demo)")
    else:
        stored = PASSWORD_FILE.read_text().strip() if PASSWORD_FILE.exists() else None
        if not stored:
            print("No operator password yet: view only. Run: python -m adam set-password")
        app = create_app(cfg, DATA, stored)
    # The demo has a public password, so it stays on this computer.
    host = "127.0.0.1" if args.demo else "0.0.0.0"
    await uvicorn.Server(uvicorn.Config(app, host=host, port=port, log_level="warning")).serve()


def main():
    parser = argparse.ArgumentParser(prog="adam")
    parser.add_argument("command", nargs="?", choices=["serve", "set-password"], default="serve")
    parser.add_argument("--demo", action="store_true", help="use a simulated Duet")
    parser.add_argument("--port", type=int)
    args = parser.parse_args()
    if args.command == "set-password":
        set_password()
    else:
        asyncio.run(serve(args))


if __name__ == "__main__":
    main()
