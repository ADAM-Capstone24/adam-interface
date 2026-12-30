"""Homing scripts used by the Simulation page.

They have the same names and language as on the Duet: G28 runs homeall.g, G28 X
runs homex.g. The defaults ship in adam/homing/; a script changed by an operator
is kept in the data folder, so updates never touch it.

These only move the 3D model. The real machine always runs the scripts on the
Duet's own SD card, which can be read here but never written.
"""
import os
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field

DEFAULTS = Path(__file__).parent / "homing"
NAMES = ("homeall.g", "homex.g", "homey.g", "homez.g", "homeu.g", "homev.g", "homew.g")
MAX_CHARS = 20_000


class HomingError(Exception):
    pass


class Script(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str
    text: str | None = Field(None, max_length=MAX_CHARS)   # None goes back to the default


class HomingStore:
    def __init__(self, data: Path):
        self.folder = data / "homing"

    def read(self) -> list[dict]:
        scripts = []
        for name in NAMES:
            own = self.folder / name
            try:
                scripts.append({"name": name, "changed": own.exists(),
                                "text": (own if own.exists() else DEFAULTS / name).read_text(encoding="utf-8")})
            except (OSError, ValueError) as e:
                raise HomingError(f"{name} on the Pi cannot be read") from e
        return scripts

    def write(self, script: Script) -> list[dict]:
        if script.name not in NAMES:   # also keeps the path inside the folder
            raise HomingError(f"Unknown homing script {script.name[:40]}")
        path = self.folder / script.name
        if script.text is None:
            path.unlink(missing_ok=True)
        else:
            self.folder.mkdir(exist_ok=True)
            part = path.with_suffix(".part")
            part.write_text(script.text, encoding="utf-8", newline="\n")
            os.replace(part, path)   # never leaves half a file after a power cut
        return self.read()
