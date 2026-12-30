"""Writing files so that a power cut leaves the old one or the new one, whole.

Without the explicit syncs the system may hold data in memory for half a minute
and then lose it, or keep the new name with nothing in it.
"""
import os
from pathlib import Path


def sync_folder(folder: Path):
    """Make renames and deletions in a folder permanent."""
    if os.name == "nt":   # Windows cannot open folders; it is only used for development
        return
    handle = os.open(folder, os.O_RDONLY)
    try:
        os.fsync(handle)
    finally:
        os.close(handle)


def sync_file(path: Path):
    with path.open("rb+") as f:
        os.fsync(f.fileno())


def move(part: Path, target: Path):
    """Put a finished file in its place, surely on the card before its name is."""
    sync_file(part)
    os.replace(part, target)
    sync_folder(target.parent)


def write(path: Path, content: str | bytes, mode: int = 0o644):
    part = path.with_name(path.name + ".part")
    part.unlink(missing_ok=True)
    data = content.encode("utf-8") if isinstance(content, str) else content
    with open(os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), mode), "wb") as f:
        f.write(data)
    move(part, path)
