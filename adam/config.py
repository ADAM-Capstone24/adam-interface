"""Loads config/machine.toml, then applies this machine's own settings on top.

Those are in config/local.toml, or wherever ADAM_CONFIG points (on an installed
Pi: /etc/adam-interface/local.toml), so updates never touch them.
"""
import hashlib
import json
import os
import socket
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = Path(os.environ.get("ADAM_DATA") or ROOT / "data")
LOCAL = Path(os.environ.get("ADAM_CONFIG") or ROOT / "config" / "local.toml")


def load(local: Path = LOCAL) -> dict:
    cfg = tomllib.loads((ROOT / "config" / "machine.toml").read_text(encoding="utf-8"))
    if local.exists():
        for key, value in tomllib.loads(local.read_text(encoding="utf-8")).items():
            if key == "axes":  # change only the values given, matched by letter
                for change in value:
                    axis = next((a for a in cfg["axes"] if a["letter"] == change.get("letter")), None)
                    if axis is None:
                        raise ValueError(f"{local}: unknown axis {change.get('letter')!r}")
                    axis.update(change)
            elif isinstance(value, dict):
                cfg.setdefault(key, {}).update(value)
            else:
                cfg[key] = value
    cfg["machine"]["name"] = cfg["machine"]["name"] or socket.gethostname()
    return cfg


def check_rules(cfg: dict) -> dict:
    """The part of the configuration that decides whether a file passes."""
    return {
        "axes": {a["letter"]: [a["min"], a["max"]] for a in cfg["axes"]},
        "max_feed": cfg["motion"]["max_feed"],
    }


def rules_id(rules: dict, version: int) -> str:
    text = json.dumps([version, rules], sort_keys=True)
    return hashlib.sha256(text.encode()).hexdigest()[:16]
