"""Files stored on the Pi, their check results, and the action log."""
import asyncio
import json
import multiprocessing
import os
import re
import sqlite3
import time
import uuid
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from . import checker, config, durable

PHOTOGRAPHED = 300   # prints; about 100 MB at most
EXTENSIONS = (".gcode", ".g", ".nc", ".gc")


def _low_priority():
    if hasattr(os, "nice"):
        os.nice(10)


def safe_name(name: str) -> str:
    name = re.split(r"[\\/]", name)[-1]
    name = re.sub(r"[^A-Za-z0-9._ -]+", "_", name).strip(" .")
    stem, dot, ext = name.rpartition(".")
    return f"{stem[:60].strip()}{dot}{ext}" if stem else ""


class DamagedFile(Exception):
    pass


class Library:
    def __init__(self, folder: Path, rules: dict, on_change=None):
        self.folder = folder / "files"
        self.folder.mkdir(parents=True, exist_ok=True)
        for leftover in self.folder.glob("*.part"):
            leftover.unlink()
        self.rules = rules
        self.rules_id = config.rules_id(rules, checker.VERSION)
        self.on_change = on_change or (lambda: None)
        self.db = sqlite3.connect(folder / "adam.db", check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            CREATE TABLE IF NOT EXISTS files (
                id TEXT PRIMARY KEY, name TEXT, size INTEGER, crc32 TEXT,
                uploaded REAL, uploader TEXT, rules_id TEXT, report TEXT);
            CREATE TABLE IF NOT EXISTS runs (
                id INTEGER PRIMARY KEY, file_id TEXT, name TEXT, target TEXT, who TEXT,
                started REAL, ended REAL, result TEXT);
            CREATE TABLE IF NOT EXISTS collisions (
                file_id TEXT PRIMARY KEY, time REAL, who TEXT, result TEXT);
            CREATE TABLE IF NOT EXISTS log (
                id INTEGER PRIMARY KEY, time REAL, who TEXT, action TEXT);
        """)
        if "accepted" not in {c["name"] for c in self.db.execute("PRAGMA table_info(runs)")}:
            self.db.execute("ALTER TABLE runs ADD COLUMN accepted INTEGER DEFAULT 0")   # collisions
        self.pool = ProcessPoolExecutor(
            1, mp_context=multiprocessing.get_context("spawn"), initializer=_low_priority)
        self.tasks: set[asyncio.Task] = set()
        self.photos = folder / "photos"
        self.photos.mkdir(exist_ok=True)
        self.taken: dict[int, list[str]] = {}   # run: which photos there are
        for path in sorted(self.photos.glob("*.jpg"), reverse=True):   # "start" before "end"
            run, _, moment = path.stem.partition("-")
            self.taken.setdefault(int(run), []).append(moment)
        self.on_run = lambda run_id, moment: None   # "start" or "end" of a print
        self.basis_key = lambda: None   # which setup a collision check has to belong to

    def close(self):
        for task in self.tasks:
            task.cancel()
        self.pool.shutdown(wait=False, cancel_futures=True)
        self.db.close()

    def path(self, file_id: str) -> Path:
        return self.folder / f"{file_id}.gcode"

    def preview(self, file_id: str) -> Path:
        return self.folder / f"{file_id}.png"

    def part(self, file_id: str) -> Path:
        return self.folder / f"{file_id}.sheet"

    def _public(self, row, key: str | None) -> dict:
        current = row["rules_id"] == self.rules_id
        runs = self.db.execute("SELECT COUNT(*), MAX(started) FROM runs WHERE file_id = ?",
                               (row["id"],)).fetchone()
        collision = self.collision(row["id"])
        return {
            # Older than the setup or the file's own check: as if it was never made
            "collision": collision if collision and collision["key"] == key else None,
            "runs": runs[0], "last_run": runs[1],
            "preview": f"{self.rules_id}" if current and self.preview(row["id"]).exists() else None,
            "part": current and self.part(row["id"]).exists(),
            "id": row["id"], "name": row["name"], "size": row["size"],
            "crc32": row["crc32"], "uploaded": row["uploaded"], "uploader": row["uploader"],
            "report": json.loads(row["report"]) if row["report"] and current else None,
        }

    def all(self) -> list[dict]:
        key = self.basis_key()
        return [self._public(r, key) for r in
                self.db.execute("SELECT * FROM files ORDER BY uploaded DESC")]

    def get(self, file_id: str) -> dict | None:
        row = self.db.execute("SELECT * FROM files WHERE id = ?", (file_id,)).fetchone()
        return self._public(row, self.basis_key()) if row else None

    def collision(self, file_id: str) -> dict | None:
        row = self.db.execute("SELECT * FROM collisions WHERE file_id = ?", (file_id,)).fetchone()
        return {**json.loads(row["result"]), "time": row["time"], "who": row["who"]} if row else None

    def set_collision(self, file_id: str, result: dict, who: str):
        with self.db:
            self.db.execute("INSERT OR REPLACE INTO collisions VALUES (?,?,?,?)",
                            (file_id, time.time(), who, json.dumps(result)))
        self.on_change()

    def new_part(self) -> tuple[str, Path]:
        file_id = uuid.uuid4().hex[:12]
        return file_id, self.folder / f"{file_id}.part"

    def add(self, file_id: str, part: Path, name: str, size: int, crc32: str, who: str):
        """`part` must already be synced; the entry is only made once it is in place."""
        durable.move(part, self.path(file_id))
        with self.db:
            self.db.execute("INSERT INTO files VALUES (?,?,?,?,?,?,NULL,NULL)",
                            (file_id, name, size, crc32, time.time(), who))
        self.start_check(file_id)

    def delete(self, file_id: str):
        with self.db:
            self.db.execute("DELETE FROM files WHERE id = ?", (file_id,))
            self.db.execute("DELETE FROM collisions WHERE file_id = ?", (file_id,))
        self.path(file_id).unlink(missing_ok=True)
        self.preview(file_id).unlink(missing_ok=True)
        self.part(file_id).unlink(missing_ok=True)

    def recheck_outdated(self):
        for row in self.db.execute("SELECT id, rules_id FROM files").fetchall():
            if row["rules_id"] != self.rules_id or self.damaged(row["id"]):
                self.start_check(row["id"])

    def start_check(self, file_id: str):
        task = asyncio.create_task(self._check(file_id))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    def damaged(self, file_id: str) -> bool:
        """The list and the stored file disagree, as after a power cut during an upload."""
        row = self.db.execute("SELECT size FROM files WHERE id = ?", (file_id,)).fetchone()
        path = self.path(file_id)
        return bool(row) and (not path.exists() or path.stat().st_size != row["size"])

    async def _check(self, file_id: str):
        try:
            if self.damaged(file_id):
                raise DamagedFile
            report = await asyncio.get_running_loop().run_in_executor(
                self.pool, checker.check, str(self.path(file_id)), self.rules)
        except Exception as e:  # a failed check must never look like a pass
            message = ("The stored file is incomplete, perhaps after a power cut. Upload it again"
                       if isinstance(e, DamagedFile) else f"The check itself failed ({type(e).__name__})")
            report = {"result": "blocked", "lines": 0, "moves": 0, "seconds": 0, "bounds": {},
                      "issues": [{"level": "blocked", "line": 0, "count": 1,
                                  "message": message}]}
        made = {self.preview(file_id): report.pop("preview", None), self.part(file_id): report.pop("part", None)}
        if not self.db.execute("SELECT 1 FROM files WHERE id = ?", (file_id,)).fetchone():
            return   # deleted while it was being checked
        for path, content in made.items():
            if content:
                durable.write(path, content)
            else:
                path.unlink(missing_ok=True)
        with self.db:
            self.db.execute("UPDATE files SET report = ?, rules_id = ? WHERE id = ?",
                            (json.dumps(report), self.rules_id, file_id))
        self.on_change()

    # --- print history -------------------------------------------------------
    def start_run(self, file: dict, target: str, who: str, accepted: int = 0):
        with self.db:
            self.db.execute("UPDATE runs SET ended = ?, result = 'unknown' WHERE ended IS NULL", (time.time(),))
            self.db.execute("INSERT INTO runs (file_id, name, target, who, started, accepted) VALUES (?,?,?,?,?,?)",
                            (file["id"], file["name"], target, who, time.time(), accepted))
        self.on_change()
        self.on_run(self.open_run()["id"], "start")

    def open_run(self) -> dict | None:
        row = self.db.execute("SELECT * FROM runs WHERE ended IS NULL ORDER BY id DESC LIMIT 1").fetchone()
        return dict(row) if row else None

    def end_run(self, run_id: int, result: str):
        with self.db:
            self.db.execute("UPDATE runs SET ended = ?, result = ? WHERE id = ?",
                            (time.time(), result, run_id))
        self.on_change()
        self.on_run(run_id, "end")

    def photo(self, run_id: int, moment: str) -> Path:
        return self.photos / f"{run_id}-{moment}.jpg"

    def add_photo(self, run_id: int, moment: str, picture: bytes):
        """Keeps the photos of the newest prints, so they never fill the card."""
        durable.write(self.photo(run_id, moment), picture)
        self.taken.setdefault(run_id, []).append(moment)
        for old in sorted(self.taken)[:-PHOTOGRAPHED]:
            for m in self.taken.pop(old):
                self.photo(old, m).unlink(missing_ok=True)
        self.on_change()

    def recent_runs(self, limit: int = 200) -> list[dict]:
        return [{**dict(r), "photos": self.taken.get(r["id"], [])} for r in self.db.execute(
            "SELECT id, file_id, name, who, started, ended, result, accepted FROM runs ORDER BY id DESC LIMIT ?",
            (limit,))]

    def log(self, who: str, action: str):
        with self.db:
            self.db.execute("INSERT INTO log (time, who, action) VALUES (?,?,?)",
                            (time.time(), who, action))
        self.on_change()

    def recent_log(self, limit: int = 100) -> list[dict]:
        rows = self.db.execute("SELECT * FROM log ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
        return [dict(r) for r in reversed(rows)]
