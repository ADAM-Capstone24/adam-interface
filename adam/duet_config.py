"""Reads axis limits, speeds and accelerations out of the Duet's config.g.

Only those numbers leave this module: config.g may hold the Duet's password.
What is active on the Duet comes from its live state; this shows what it will
use after its next restart. Conditions and calculated values need the firmware
to work out, so they are reported and never guessed.
"""
import re

SYS = "0:/sys/"
FILES = 10          # most files followed from config.g
FIELDS = {"M203": "speed", "M201": "acceleration", "M566": "jerk"}   # mm/min, mm/s2, mm/min
COMMAND = re.compile(r'(?<![A-Z0-9.{])([GMT]\d+(?:\.\d+)?)((?:"[^"]*"|\{[^}]*\}|(?![GMT]\d)[^"{])*)', re.I)
WORD = re.compile(r'([A-Z])\s*("[^"]*"|\{[^}]*\}|[-+]?[\d.]+(?::[-+]?[\d.]+)*)?', re.I)
BLOCK = re.compile(r"(if|elif|else|while)\b", re.I)


def strip(line: str) -> str:
    """Without the comment; a ; inside quotes is not one."""
    return re.sub(r'("[^"]*")|;.*', lambda m: m[1] or "", line)


def path(name: str) -> str:
    name = name.strip('"')
    return name if ":" in name else "0:" + name if name.startswith("/") else SYS + name


async def read(download, letters) -> dict:
    """`download(path)` gives a file's text, or None when there is none.
    Returns {"axes": {letter: {field: value}}, "unsure": [text]}."""
    axes: dict[str, dict] = {}
    unsure: dict[tuple, str] = {}
    seen = 0

    def put(letter, field, value, where, sure):
        try:
            number = float(value)
        except (TypeError, ValueError):
            sure = False
        if sure:
            axes.setdefault(letter, {})[field] = number
            unsure.pop((letter, field), None)
        else:
            axes.get(letter, {}).pop(field, None)
            unsure[letter, field] = f"{letter} {field} ({where})"

    async def include(name, sure, trail):
        nonlocal seen
        text = None
        if name.lower() not in trail and seen < FILES:
            seen += 1
            text = await download(name)
        if text is None:
            if name != SYS + "config-override.g":
                unsure[name, ""] = f"{name.rsplit('/', 1)[-1]} could not be followed"
            return
        blocks: list[int] = []   # indents of the conditions this line is inside
        for number, raw in enumerate(text.splitlines(), 1):
            line = strip(raw).rstrip()
            if not line.strip():
                continue
            indent = len(line) - len(line.lstrip())
            blocks = [b for b in blocks if b < indent]
            if BLOCK.match(line.strip()):
                blocks.append(indent)
                continue
            where = f"{name.rsplit('/', 1)[-1]} line {number}"
            certain = sure and not blocks
            for code, rest in COMMAND.findall(line):
                code = code.upper()
                words = {k.upper(): v for k, v in WORD.findall(rest)}
                if code == "M98" and "P" in words:
                    if words["P"].startswith('"'):
                        await include(path(words["P"]), certain, [*trail, name.lower()])
                    else:
                        unsure[where, ""] = f"M98 ({where})"
                elif code == "M501":
                    await include(SYS + "config-override.g", certain, [*trail, name.lower()])
                elif code == "G20":
                    unsure[where, ""] = f"inches ({where})"
                elif code in FIELDS or code == "M208":
                    for letter in words.keys() & set(letters):
                        value = words[letter]
                        if code != "M208":
                            put(letter, FIELDS[code], value, where, certain)
                        elif ":" in value and not value.startswith("{"):
                            low, high = value.split(":", 1)
                            put(letter, "min", low, where, certain)
                            put(letter, "max", high, where, certain)
                        elif words.get("S", "0") in ("0", "1"):
                            put(letter, "min" if words.get("S") == "1" else "max", value, where, certain)
                        else:
                            put(letter, "min", None, where, False)
                            put(letter, "max", None, where, False)

    await include(SYS + "config.g", True, [])
    return {"axes": axes, "unsure": list(unsure.values())}
