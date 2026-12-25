"""Loads config/machine.toml, overridden by the untracked config/local.toml."""
import hashlib
import json
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def load(folder: Path = ROOT / "config") -> dict:
    cfg = tomllib.loads((folder / "machine.toml").read_text(encoding="utf-8"))
    local = folder / "local.toml"
    if local.exists():
        for key, value in tomllib.loads(local.read_text(encoding="utf-8")).items():
            if isinstance(value, dict):
                cfg.setdefault(key, {}).update(value)
            else:
                cfg[key] = value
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
