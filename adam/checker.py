"""Checks a G-code file before it may run.

The file is read line by line, so memory use does not grow with file size.
Anything the checker cannot reason about is blocked rather than guessed at.

Not covered: contact between the two tools, or with clamps, frame and gantry.
"""
import math
import re

from . import part
from .preview import Preview

VERSION = 3  # raise when the rules change, so stored results are redone

WORD = re.compile(r"([A-Z])([-+]?(?:\d+\.?\d*|\.\d+))|(\S)")
CODE = re.compile(r"([GMT])(-?\d+(?:\.\d+)?)(?![\d.])")
SECOND_CODE = re.compile(r"\s[GM]\d")
QUOTED = re.compile(r'"[^"]*"')
BRACKETS = re.compile(r"\([^)]*\)")
META = re.compile(r"(IF|ELIF|ELSE|WHILE|BREAK|CONTINUE|ABORT|ECHO|VAR|GLOBAL|SET|PARAM|SKIP)\b")

HARMLESS_M = {0, 1, 2, 3, 4, 5, 73, 82, 83, 117, 118, 400}
BLOCKED_M = {
    20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 32, 36, 37, 38, 39, 92, 98, 99, 112, 120, 121,
    201, 203, 204, 205, 206, 208, 302, 350, 425, 453, 451, 452, 470, 471, 472,
    906, 913, 915, 917, 918, 929, 950, 997, 998, 999,
    *range(500, 600), *range(665, 675),
}


class Report:
    def __init__(self):
        self.issues: dict[str, dict] = {}
        self.blocked = False  # kept separately: the issue list is capped

    def add(self, level: str, code: str, line: int, message: str):
        self.blocked = self.blocked or level == "blocked"
        issue = self.issues.get(code)
        if issue:
            issue["count"] += 1
        elif len(self.issues) < 60:
            self.issues[code] = {"level": level, "line": line, "message": message, "count": 1}

    def block(self, code, line, message):
        self.add("blocked", code, line, message)

    def warn(self, code, line, message):
        self.add("warning", code, line, message)


def _arc_extremes(start, end, centre, clockwise):
    """Points to test so that an arc's full bounding box is covered."""
    cx, cy = centre
    radius = math.hypot(start[0] - cx, start[1] - cy)
    a0 = math.atan2(start[1] - cy, start[0] - cx)
    a1 = math.atan2(end[1] - cy, end[0] - cx)
    if clockwise:
        a0, a1 = a1, a0
    sweep = (a1 - a0) % math.tau
    if sweep < 1e-9:
        sweep = math.tau
    points = [end]
    steps = max(8, min(200, int(radius * sweep)))
    first = math.atan2(start[1] - cy, start[0] - cx)
    turn = -sweep if clockwise else sweep
    path = [(cx + radius * math.cos(first + turn * i / steps),
             cy + radius * math.sin(first + turn * i / steps)) for i in range(steps + 1)]
    for k in range(4):
        angle = k * math.pi / 2
        if (angle - a0) % math.tau <= sweep:
            points.append((cx + radius * math.cos(angle), cy + radius * math.sin(angle)))
    return points, path, radius, radius * sweep


def check(path: str, rules: dict) -> dict:
    limits = rules["axes"]
    max_feed = rules["max_feed"]
    rep = Report()
    pos: dict[str, float | None] = {a: None for a in limits}
    low: dict[str, float] = {}
    high: dict[str, float] = {}
    relative = False
    mode_set = units_set = False
    scale = 1.0
    feed = None
    # The picture shows the top tool; the bottom one only if the top never moves.
    pictures = {"XYZ": Preview(-1), "UVW": Preview(1)}
    moves = 0
    seconds = 0.0
    number = 0

    def visit(axis, value, line):
        if axis not in low or value < low[axis]:
            low[axis] = value
        if axis not in high or value > high[axis]:
            high[axis] = value
        lo, hi = limits[axis]
        if value < lo - 1e-6 or value > hi + 1e-6:
            rep.block(f"limit-{axis}", line,
                      f"{axis} goes to {value:.3f} mm, outside {lo} to {hi} mm")

    with open(path, encoding="utf-8", errors="replace") as f:
        for number, raw in enumerate(f, 1):
            text = raw.split(";", 1)[0] if '"' not in raw else QUOTED.sub('""', raw).split(";", 1)[0]
            if "(" in text:
                text = BRACKETS.sub(" ", text)
            text = text.strip().upper()
            if not text or text == "%":
                continue
            if text[0] == "N":
                text = re.sub(r"^N\d+\s*", "", text)
                text = re.sub(r"\*\d+$", "", text).strip()
                if not text:
                    continue
            if "{" in text or META.match(text):
                rep.block("meta", number, "Uses variables or conditional G-code, which cannot be checked")
                continue
            m = CODE.match(text)
            if not m:
                rep.block("syntax", number, f"Line does not start with a command: {text[:40]}")
                continue
            letter, value = m.group(1), m.group(2)
            rest = text[m.end():]
            if value.startswith("-") and letter != "T":
                rep.block("syntax", number, f"Not a valid command: {text[:40]}")
                continue

            if letter == "T":
                rep.warn("tool", number, "Selects a tool; tool offsets are not checked")
                continue
            if SECOND_CODE.search(rest) and not (letter == "M" and value in ("117", "118")):
                rep.block("multiple", number, "More than one command on a line")
                continue
            if letter == "M":
                code = int(float(value))
                if code in (596, 606):
                    rep.block("dual", number, "Uses separate motion systems (M596/M606), not supported yet")
                elif code in BLOCKED_M:
                    rep.block(f"M{value}", number, f"M{value} is not allowed inside a job")
                elif code in (18, 84):
                    pos = {a: None for a in limits}
                    rep.warn("motors-off", number, "Switches motors off, which can lose the home position")
                elif code not in HARMLESS_M:
                    rep.warn(f"M{value}", number, f"M{value} is not recognised and was not checked")
                continue

            if value not in ("0", "1", "2", "3", "00", "01", "02", "03"):
                if value == "90":
                    relative, mode_set = False, True
                elif value == "91":
                    relative, mode_set = True, True
                elif value == "21":
                    scale, units_set = 1.0, True
                elif value == "20":
                    scale, units_set = 25.4, True
                elif value == "28":
                    pos = {a: None for a in limits}
                    rep.warn("home", number, "Homes the machine during the job")
                elif value not in ("4", "17"):
                    rep.block(f"G{value}", number, f"G{value} is not supported by the file check")
                continue

            words: dict[str, float] = {}
            bad = False
            for name, num, junk in WORD.findall(rest):
                if junk or name in words:
                    bad = True
                    break
                words[name] = float(num)
            if bad:
                rep.block("syntax", number, f"Could not understand: {text[:40]}")
                continue

            kind = int(value)
            if "F" in words:
                feed = words.pop("F") * scale
                if feed <= 0:
                    rep.block("feed-zero", number, "Feed rate must be above zero")
                    feed = None
                elif feed > max_feed:
                    rep.warn("feed-high", number,
                             f"Feed rate {feed:.0f} mm/min is above the {max_feed} mm/min limit")
            target = {}
            start_known = True
            for name, num in words.items():
                if name in limits:
                    v = num * scale
                    if relative:
                        if pos[name] is None:
                            rep.block("relative", number,
                                      f"Relative {name} move before its position is known")
                            start_known = False
                            continue
                        v += pos[name]
                    target[name] = v
                elif name in "IJ" and kind > 1:
                    pass
                elif name == "E":
                    rep.warn("extruder", number, "Contains extruder (E) values; this machine has none")
                else:
                    rep.block(f"word-{name}", number, f"{name} is not supported on G{kind}")
            if not target and kind < 2:
                continue
            moves += 1
            if not mode_set:
                rep.warn("mode", number, "Moves before G90 or G91; absolute positioning assumed")
                mode_set = True
            if not units_set:
                rep.warn("units", number, "Moves before G20 or G21; millimetres assumed")
                units_set = True
            if feed is None:
                rep.warn("feed-missing", number, "Moves before a feed rate (F) is set")

            distance = None
            path = None
            if kind > 1:
                if "X" not in limits or "Y" not in limits or not ("I" in words or "J" in words):
                    rep.block("arc", number, "Arcs must be given with I and J in the XY plane")
                elif pos["X"] is None or pos["Y"] is None:
                    rep.block("arc-start", number, "Arc starts from an unknown position")
                elif start_known:
                    start = (pos["X"], pos["Y"])
                    end = (target.get("X", start[0]), target.get("Y", start[1]))
                    centre = (start[0] + words.get("I", 0) * scale,
                              start[1] + words.get("J", 0) * scale)
                    points, path, radius, distance = _arc_extremes(start, end, centre, kind == 2)
                    if abs(math.hypot(end[0] - centre[0], end[1] - centre[1]) - radius) > 0.05:
                        rep.block("arc-end", number, "Arc end point does not lie on the arc")
                    for x, y in points:
                        visit("X", x, number)
                        visit("Y", y, number)
            for axis, v in target.items():
                visit(axis, v, number)
            if distance is None:
                distance = math.sqrt(sum(
                    (v - pos[a]) ** 2 for a, v in target.items() if pos[a] is not None))
            if feed:
                seconds += distance / min(feed, max_feed) * 60
            if kind:   # G0 only travels
                for (a, b, c), picture in pictures.items():
                    if a in target or b in target or c in target:
                        x0, y0, z0 = pos.get(a), pos.get(b), pos.get(c)
                        if x0 is None or y0 is None:
                            continue
                        z0 = z0 or 0.0
                        z1 = target.get(c, z0)
                        if path and a == "X":
                            for (px, py), (qx, qy) in zip(path, path[1:]):
                                picture.line(px, py, z0, qx, qy, z1)
                        else:
                            picture.line(x0, y0, z0, target.get(a, x0), target.get(b, y0), z1)
            pos.update(target)

    if not moves:
        rep.block("empty", number, "The file contains no moves")
    # Where both tools press, the top one shapes the sheet and the other supports it.
    formed = part.shape({**pictures["UVW"].pushed, **pictures["XYZ"].pushed}) if not rep.blocked else None
    issues = sorted(rep.issues.values(), key=lambda i: (i["level"] != "blocked", i["line"]))
    return {
        "result": "blocked" if rep.blocked else "warning" if issues else "pass",
        "issues": issues,
        "lines": number,
        "moves": moves,
        "seconds": round(seconds),
        "preview": part.picture(formed) if formed else pictures["XYZ"].picture() or pictures["UVW"].picture(),
        "part": part.pack(formed) if formed else None,
        "bounds": {a: [round(low[a], 4), round(high[a], 4)] for a in limits if a in low},
    }
