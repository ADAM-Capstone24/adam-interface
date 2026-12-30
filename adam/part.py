"""The shape of the formed sheet, worked out from where the tool tips go.

One height per 1 mm cell. It is a picture of the result, not a prediction: it
knows nothing of springback, thinning or the radius of the tips.
"""
import gzip
import struct
import zlib

GAP = 4         # cells between two loops of the path that still count as closed
MARGIN = 14     # flat sheet shown around the shape
LARGEST = 460   # cells; bigger than any sheet
METAL, DEEP = (206, 212, 217), (86, 132, 168)


def _spread(mask: bytearray, width: int, height: int, by: int) -> bytearray:
    """Every cell within `by` cells (a square) of one that is set."""
    for step, length, lines, jump in ((1, width, height, width), (width, height, width, 1)):
        out = bytearray(len(mask))
        for line in range(lines):
            left = 0
            start = line * jump
            for i in range(length):          # carried forwards
                cell = start + i * step
                left = by + 1 if mask[cell] else left - 1
                if left > 0:
                    out[cell] = 1
            left = 0
            for i in range(length - 1, -1, -1):   # and backwards
                cell = start + i * step
                left = by + 1 if mask[cell] else left - 1
                if left > 0:
                    out[cell] = 1
        mask = out
    return mask


def _outside(wall: bytearray, width: int, height: int) -> bytearray:
    """Cells that can be reached from the edge without crossing the wall."""
    seen = bytearray(len(wall))
    todo = [i for i in range(len(wall)) if (i < width or i >= width * (height - 1) or i % width in (0, width - 1)) and not wall[i]]
    for i in todo:
        seen[i] = 1
    while todo:
        i = todo.pop()
        x = i % width
        for j in (i - 1 if x else -1, i + 1 if x < width - 1 else -1, i - width, i + width):
            if 0 <= j < len(wall) and not seen[j] and not wall[j]:
                seen[j] = 1
                todo.append(j)
    return seen


def shape(cells: dict[tuple[int, int], float]) -> dict | None:
    """`cells`: the height the sheet is pushed to, where a tool touched it."""
    if len(cells) < 2:
        return None
    xs, ys = [c[0] for c in cells], [c[1] for c in cells]
    left, front = min(xs) - MARGIN, min(ys) - MARGIN
    width, height = max(xs) + MARGIN + 1 - left, max(ys) + MARGIN + 1 - front
    if width > LARGEST or height > LARGEST:
        return None
    z = [0.0] * (width * height)
    known = bytearray(width * height)
    for (x, y), value in cells.items():
        i = (y - front) * width + x - left
        z[i], known[i] = value, 1
    # Loops lie apart, so close the gaps before asking what is inside the shape.
    outside = _spread(_outside(_spread(known, width, height, GAP), width, height), width, height, GAP)
    inside = [i for i in range(width * height) if not known[i] and not outside[i]]
    done = bytearray(a or b for a, b in zip(known, outside))
    around = (-1, 1, -width, width)
    waiting = inside
    while waiting:   # from the path inwards
        found, later = [], []
        for i in waiting:
            near = [z[i + d] for d in around if done[i + d]]
            if near:
                found.append((i, sum(near) / len(near)))
            else:
                later.append(i)
        if not found:
            break
        for i, value in found:
            z[i], done[i] = value, 1
        waiting = later
    for _ in range(12):
        for i in inside:
            z[i] = (z[i - 1] + z[i + 1] + z[i - width] + z[i + width]) / 4
    pressed = [i for i in range(width * height) if known[i]]
    for i, value in [(i, (2 * z[i] + z[i - 1] + z[i + 1] + z[i - width] + z[i + width]) / 6) for i in pressed]:
        z[i] = value   # rounding to cells leaves small steps along the path
    return {"left": left, "front": front, "width": width, "height": height, "z": z}


def pack(part: dict) -> bytes:
    """Left, front (mm), width, height (cells), then heights in 0.01 mm. Gzipped."""
    n = part["width"] * part["height"]
    return gzip.compress(struct.pack(f"<4i{n}h", part["left"], part["front"], part["width"], part["height"],
                                     *(max(-32767, min(32767, round(v * 100))) for v in part["z"])), 6)


def png(width: int, height: int, rows: list[bytearray]) -> bytes:
    def chunk(kind, data):
        return (struct.pack(">I", len(data)) + kind + data
                + struct.pack(">I", zlib.crc32(kind + data)))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"".join(b"\0" + bytes(r) for r in rows)))
            + chunk(b"IEND", b""))


def picture(part: dict) -> bytes:
    """The sheet seen from the front right, above. Cells are drawn from far to near,
    each as a column of pixels down to the next one, so nearer ones cover it."""
    w, d, z = part["width"], part["height"], part["z"]
    tilt = 0.7
    low, high = min(z), max(z)
    depth = max(abs(low), abs(high), 1e-6)
    top = (d - 1) * tilt + max(high, 0) + 3
    size = w + d + 6
    rows = [bytearray(size * 4) for _ in range(int(top + (w - 1) * tilt - min(low, 0)) + 8)]
    for order in range(-(d - 1), w):   # x - y: larger is nearer
        for x in range(max(0, order), min(w, d + order)):
            y = x - order
            i = y * w + x
            here = z[i]
            east = z[i + 1] if x < w - 1 else here
            north = z[i + w] if y < d - 1 else here
            # Light from the upper left
            slope = (here - east) * -0.55 + (here - north) * 0.35
            light = max(0.45, min(1.18, 1 + slope / (1 + abs(slope))))
            t = min(1, abs(here) / depth) * 0.75
            colour = bytes([*(min(255, round((a + (b - a) * t) * light)) for a, b in zip(METAL, DEEP)), 255])
            at = order * tilt + top - here
            near = (order + 2) * tilt + top - z[i - w + 1] if x < w - 1 and y else at + 3   # the edge of the sheet
            column = (x + y + 3) * 4
            for row in range(int(at), max(int(at), int(near)) + 1):
                rows[row][column:column + 4] = colour
    while not any(rows[-1]):
        rows.pop()
    tall = max(size, len(rows) + 3)   # in the middle of a square
    above = (tall - len(rows)) // 2
    blank = bytes(size * 4)
    return png(size, tall, [blank] * above + rows + [blank] * (tall - len(rows) - above))
