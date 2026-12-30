"""Calibration of the 3D model: how this machine differs from its CAD.

Stored in calibration.json in the data folder, so updates never touch it. Only
values that differ from the CAD are kept; everything else follows the model.
This changes the simulation only, never what may be sent to the Duet.
"""
import json
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from . import durable

MODEL = Path(__file__).parent / "web" / "sim" / "model" / "kinematics.json"


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class AxisCalibration(Strict):
    start: float | None = Field(None, ge=-2000, le=2000)   # axis reading at each end of travel
    end: float | None = Field(None, ge=-2000, le=2000)
    shift: float | None = Field(None, ge=-500, le=500)     # real position minus reading


class StationCalibration(Strict):
    x: float | None = Field(None, ge=-500, le=500)
    y: float | None = Field(None, ge=-500, le=500)
    z: float | None = Field(None, ge=-500, le=500)


class ToolSetup(Strict):
    stickout: float | None = Field(None, ge=30, le=140)    # tip to holder face; the rod is 145 mm
    tip_radius: float | None = Field(None, gt=0, le=20)    # which end points out


class Calibration(Strict):
    axes: dict[str, AxisCalibration] = {}
    tools: dict[Literal["top", "bottom"], ToolSetup] = {}
    station: StationCalibration = StationCalibration()


class CalibrationError(Exception):
    pass


def model_limits() -> dict[str, list[float]]:
    model = json.loads(MODEL.read_text(encoding="utf-8"))
    return {a["gcode_letter"]: a["limits"] for a in model["axes"]}


class CalibrationStore:
    kind = Calibration

    def __init__(self, data: Path):
        self.path = data / "calibration.json"

    def read(self) -> dict:
        if not self.path.exists():
            return {"axes": {}, "tools": {}, "station": {}}
        try:
            return self._clean(Calibration.model_validate_json(self.path.read_text(encoding="utf-8")))
        except (ValueError, OSError) as e:
            raise CalibrationError(f"{self.path.name} on the Pi cannot be read") from e

    def write(self, value: Calibration) -> dict:
        limits = model_limits()
        for letter, axis in value.axes.items():
            if letter not in limits:
                raise CalibrationError(f"Unknown axis {letter}")
            start = limits[letter][0] if axis.start is None else axis.start
            end = limits[letter][1] if axis.end is None else axis.end
            if start >= end:
                raise CalibrationError(f"{letter} must start below where it ends ({start:g} to {end:g} mm)")
        clean = self._clean(value)
        durable.write(self.path, json.dumps(clean, indent=2) + "\n")
        return clean

    @staticmethod
    def _clean(value: Calibration) -> dict:
        clean = value.model_dump(exclude_none=True)
        clean["axes"] = {letter: axis for letter, axis in clean["axes"].items() if axis}
        clean["tools"] = {side: tool for side, tool in clean["tools"].items() if tool}
        return clean
