"""What has to be right before a print: the setup, and a collision check made with it.

The collision check itself runs in the operator's browser, on the same shapes as
the Simulation page: the Pi is too slow for it. The Pi decides whether the result
counts. A result belongs to one file and one `basis`: the sheet, tools and
calibration kept here, what the Duet reports, and the model and code used. When
any of these change, the check has to be made again.
"""
import hashlib
import json
from pathlib import Path

from pydantic import Field

from . import durable
from .simulation import MODEL, CalibrationError, CalibrationStore, Strict

NEAR = 0.5     # mm the machine may have moved since the check
MATCH = 0.05   # mm between the Duet's offset and how far a tool sticks out
CODE = ("check.js", "precise.js", "collide.js", "gcode.js", "sim.js")
ORDER = "XYZUVW"
SIZES = json.loads(MODEL.read_text(encoding="utf-8"))["sheet"]["allowed"]   # the page uses the same ones


class Sheet(Strict):
    width: float = Field(450, ge=SIZES["width_mm"][0], le=SIZES["width_mm"][1])
    depth: float = Field(450, ge=SIZES["depth_mm"][0], le=SIZES["depth_mm"][1])
    thickness: float = Field(1.0, ge=0.5, le=1.5)


class Tool(Strict):
    stickout: float = Field(ge=30, le=140)
    tip_radius: float = Field(gt=0, le=20)


class Tools(Strict):
    top: Tool
    bottom: Tool


class Setup(Strict):
    sheet: Sheet
    tools: Tools


class Hit(Strict):
    text: str = Field(max_length=300)
    line: int = Field(ge=0)
    pose: list[float] | None = Field(None, min_length=6, max_length=6)


class Result(Strict):
    key: str = Field(max_length=64)
    start: list[float] = Field(min_length=6, max_length=6)
    gap: float | None = None
    hits: list[Hit] = Field([], max_length=200)


class Preparation:
    def __init__(self, data: Path, calibration: CalibrationStore, max_feed: float):
        self.path = data / "setup.json"
        self.calibration, self.max_feed = calibration, max_feed
        model = json.loads(MODEL.read_text(encoding="utf-8"))
        self.normal = round(model["tools"]["tool_length_from_mount_mm"], 1)
        self.radii = [f["tip_radius_mm"] for f in model["tools"]["files"]]
        self.stickout = [round(self.normal + v, 1) for v in model["tools"]["offset"]["limits"]]
        digest = hashlib.sha256()
        for path in [*sorted(MODEL.parent.iterdir()), *(MODEL.parent.parent / name for name in CODE)]:
            digest.update(path.read_bytes())
        self.version = digest.hexdigest()[:16]
        try:
            self.sheet = Sheet.model_validate_json(self.path.read_text(encoding="utf-8")).model_dump()
        except (OSError, ValueError):
            self.sheet = Sheet().model_dump()
        self._seen = None

    def _calibration(self) -> dict:
        """Read again only when the file changed: this is asked many times a second."""
        path = self.calibration.path
        stamp = path.stat().st_mtime_ns if path.exists() else 0
        if not self._seen or self._seen[0] != stamp:
            self._seen = stamp, self.calibration.read()
        return self._seen[1]

    def write(self, setup: Setup):
        kept = self.calibration.read()
        kept["tools"] = setup.tools.model_dump()
        self.calibration.write(type(self.calibration).kind.model_validate(kept))
        durable.write(self.path, setup.sheet.model_dump_json())
        self.sheet, self._seen = setup.sheet.model_dump(), None

    def basis(self, duet_axes: dict | None) -> dict:
        calibration = self._calibration()
        tools = {side: {"stickout": self.normal, "tip_radius": self.radii[0], **calibration["tools"].get(side, {})}
                 for side in ("top", "bottom")}
        duet = {a: {k: v[k] for k in ("min", "max", "offset")} for a, v in (duet_axes or {}).items()} or None
        basis = {"sheet": self.sheet, "tools": tools, "duet": duet, "max_feed": self.max_feed,
                 "calibration": {**calibration, "tools": {}}, "version": self.version}
        key = hashlib.sha256(json.dumps(basis, sort_keys=True).encode()).hexdigest()[:24]
        return {**basis, "calibration": calibration, "key": key}

    def tool_errors(self, basis: dict) -> dict[str, float]:
        """How much higher each tip is than a program says. Zero when the offset on
        the Duet, the calibration and the tool agree."""
        errors = {}
        for side, letter, sign in (("top", "Z", -1), ("bottom", "W", 1)):
            offset = (basis["duet"] or {}).get(letter, {}).get("offset", 0)
            shift = basis["calibration"]["axes"].get(letter, {}).get("shift", 0)
            errors[side] = round(offset + shift + sign * (basis["tools"][side]["stickout"] - self.normal), 3)
        return errors

    def checks(self, basis: dict, collision: dict | None, live: dict) -> list[dict]:
        """The part of the list before a print that is about the setup. Every one
        of these must be true, or the print is refused. Only collisions that were
        found can be accepted; `accept` is then the check that has to be named."""
        found = []

        def add(name, ok, text):
            found.append({"name": name, "ok": ok, "text": text})
        for side, error in self.tool_errors(basis).items():
            out = basis["tools"][side]["stickout"]
            add(f"{side.capitalize()} tool", abs(error) <= MATCH,
                f"Sticks out {out:g} mm, which matches the offset on the Duet" if abs(error) <= MATCH else
                f"The tip would be {abs(error):g} mm {'higher' if error > 0 else 'lower'} than the file says. "
                f"Correct how far it sticks out ({out:g} mm), or the {'Z' if side == 'top' else 'W'} offset on the Duet")
        if not collision or collision["key"] != basis["key"]:
            add("Collisions", False, "Not checked with this setup yet")
        elif any(live.get(a) is None or abs(live[a] - v) > NEAR for a, v in zip(ORDER, collision["start"])):
            add("Collisions", False, "Not checked from where the tools are now")
        elif collision["hits"]:
            count = len(collision["hits"])
            add("Collisions", False, f"{count} collision{'s' if count > 1 else ''} found")
            found[-1]["accept"] = collision["time"]
        else:
            add("Collisions", True, "None found, from where the tools are now")
        return found


__all__ = ["SIZES", "CalibrationError", "Preparation", "Result", "Setup"]
