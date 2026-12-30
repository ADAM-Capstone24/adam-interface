"""Live pictures from a USB camera on the Pi.

The camera makes the JPEG pictures itself and the Pi only passes them on, so
nothing is encoded here. The program that reads the camera runs only while
somebody watches. Viewers ask for each picture, so a slow or dead connection
never holds anything up, and always gets the newest one.
"""
import asyncio
import logging
import sys
import time
from pathlib import Path

log = logging.getLogger(__name__)

LINGER = 5         # seconds the camera stays on after the last viewer
SILENCE = 6        # seconds without a picture before the camera counts as failed
BIGGEST = 8 << 20
START = b"\xff\xd8\xff"

# Many USB cameras leave out the standard tables, and browsers then show nothing.
TABLES = b"\xff\xc4\x01\xa2" + bytes.fromhex(
    "0000010501010101010100000000000000000102030405060708090a0b010003010101010101010101000000000000010203"
    "0405060708090a0b100002010303020403050504040000017d01020300041105122131410613516107227114328191a10823"
    "42b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a6364"
    "65666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2"
    "c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9fa11000201020404030407050404"
    "00010277000102031104052131061241510761711322328108144291a1b1c109233352f0156272d10a162434e125f1171819"
    "1a262728292a35363738393a434445464748494a535455565758595a636465666768696a737475767778797a828384858687"
    "88898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3"
    "e4e5e6e7e8e9eaf2f3f4f5f6f7f8f9fa")


def complete(picture: bytes) -> bytes:
    """Adds the standard Huffman tables when the picture has none."""
    at = 2
    while at + 4 <= len(picture) and picture[at] == 0xFF:
        kind = picture[at + 1]
        if kind == 0xC4:
            return picture
        if kind == 0xDA:   # the picture data starts here
            return picture[:at] + TABLES + picture[at:]
        at += 2 + int.from_bytes(picture[at + 2:at + 4], "big")
    return picture


def find_device(name: str) -> str | None:
    if name != "auto":
        return name if Path(name).exists() else None
    # Only real USB cameras are listed here, not the Pi's own video chips.
    return next((str(p) for p in sorted(Path("/dev/v4l/by-id").glob("*-video-index0"))), None)


def command(settings: dict) -> list[str] | None:
    device = find_device(settings["device"]) if sys.platform == "linux" else None
    return device and [
        "nice", "-n", "10", "v4l2-ctl", "-d", device,
        f"--set-fmt-video=width={settings['width']},height={settings['height']},pixelformat=MJPG",
        f"--set-parm={settings['fps']}", "--stream-mmap", "--stream-to=-"]


class Camera:
    def __init__(self, settings: dict, find=command):
        self.settings, self.find = settings, find
        self.watching: set = set()
        self.picture = b""
        self.number = 0
        self.error = ""
        self.task: asyncio.Task | None = None
        self._news = asyncio.Condition()

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()

    def join(self, viewer):
        self.watching.add(viewer)
        if not self.running:
            self.error, self.picture = "", b""
            self.task = asyncio.create_task(self._run())

    def leave(self, viewer):
        self.watching.discard(viewer)

    async def next(self, seen: int) -> tuple[int, bytes]:
        """The newest picture after number `seen`. Raises RuntimeError with the reason
        when the camera has stopped."""
        async with self._news:
            await self._news.wait_for(lambda: (self.picture and self.number != seen) or self.error or not self.running)
            if self.error or not self.running:
                raise RuntimeError(self.error or "The camera was switched off")
            return self.number, self.picture

    async def photo(self) -> bytes | None:
        """One picture, or None without a working camera. The first ones after a camera
        starts are too dark or too bright, so they are skipped."""
        viewer = object()
        self.join(viewer)
        try:
            async with asyncio.timeout(8):
                await self.next(0)
                await asyncio.sleep(1.5)
                return (await self.next(self.number))[1]
        except (RuntimeError, TimeoutError):
            return None
        finally:
            self.leave(viewer)

    async def close(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)

    async def _tell(self):
        async with self._news:
            self._news.notify_all()

    async def _run(self):
        process = None
        try:
            args = self.find(self.settings)
            if not args:
                self.error = "No camera found. Plug a USB camera into the Pi."
                return
            try:
                process = await asyncio.create_subprocess_exec(
                    *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=1 << 20)
            except OSError:
                self.error = "The camera software is missing on the Pi. Update the interface to install it."
                return
            messages = asyncio.create_task(self._messages(process.stderr))
            await self._read(process.stdout)
            if not self.error and self.watching:
                said = await asyncio.wait_for(messages, 2)
                log.warning("The camera stopped: %s", said)
                self.error = "The camera stopped. Check its cable."
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("The camera failed")
            self.error = "The camera failed. The reason is in the Pi's log."
        finally:
            if process and process.returncode is None:
                process.kill()
                await process.wait()
            self.picture = b""
            self.task = None
            await self._tell()

    @staticmethod
    async def _messages(stream) -> str:
        last = b""
        while part := await stream.read(4096):   # always emptied, or the program would block
            last = (last + part)[-300:]
        return last.decode(errors="replace").strip()

    async def _read(self, stream):
        """Cuts the stream into pictures. One ends where the next begins."""
        data = bytearray()
        alone = None
        fresh = time.monotonic()
        while True:
            try:
                part = await asyncio.wait_for(stream.read(1 << 18), 1)
                if not part:
                    return
                data += part
            except asyncio.TimeoutError:
                pass
            now = time.monotonic()
            begin = data.find(START)
            end = data.rfind(START)
            if 0 <= begin < end:
                previous = data.rfind(START, 0, end)   # skip to the newest whole one
                self.picture = complete(bytes(data[previous:end]))
                self.number += 1
                fresh = now
                del data[:end]
                await self._tell()
            if now - fresh > SILENCE or len(data) > BIGGEST:
                self.error = "The camera sends no usable pictures. Unplug it and plug it in again. It has to support MJPEG."
                return
            alone = None if self.watching else alone or now
            if alone and now - alone > LINGER:
                return
