"""Draws a small picture of a file: the area worked, coloured by tool height.
It is used for files that do not form the sheet; the others show the part itself.

Only a grid of 1 mm cells is kept, so memory does not grow with file size.
"""
import math

from .part import png

LOW, HIGH = (18, 74, 112), (240, 178, 88)   # colours of the lowest and highest cell


class Preview:
    """`side` is -1 for the top tool, which pushes the sheet down, or 1 for the bottom one."""
    def __init__(self, side: int = -1):
        self.side = side
        self.pushed: dict[tuple[int, int], float] = {}   # the furthest, where it is past the flat sheet
        self.cells: dict[tuple[int, int], float] = {}
        self.last = None

    def line(self, x0, y0, z0, x1, y1, z1):
        end = (math.floor(x1), math.floor(y1))
        if end == self.last and math.floor(x0) == end[0] and math.floor(y0) == end[1]:
            if z1 * self.side > self.pushed.get(end, 0) * self.side:
                self.pushed[end] = z1
            return
        self.last = end
        length = max(abs(x1 - x0), abs(y1 - y0))
        if length > 2000 or abs(x1) > 5000 or abs(y1) > 5000:
            return   # far outside any machine; such a file is blocked anyway
        steps = math.ceil(length) or 1
        for i in range(steps + 1):
            t = i / steps
            cell = math.floor(x0 + (x1 - x0) * t), math.floor(y0 + (y1 - y0) * t)
            z = self.cells[cell] = z0 + (z1 - z0) * t
            if z * self.side > self.pushed.get(cell, 0) * self.side:
                self.pushed[cell] = z

    def picture(self) -> bytes | None:
        if not self.cells:
            return None
        xs = [c[0] for c in self.cells]
        ys = [c[1] for c in self.cells]
        size = max(max(xs) - min(xs), max(ys) - min(ys)) + 5
        if size > 2000:
            return None
        # A square image with the path in the middle
        left = (min(xs) + max(xs) - size) // 2 + 1
        bottom = (min(ys) + max(ys) - size) // 2 + 1
        low, high = min(self.cells.values()), max(self.cells.values())
        rows = [bytearray(size * 4) for _ in range(size)]
        for (x, y), z in self.cells.items():
            t = (z - low) / (high - low) if high > low else 0.5
            i = (x - left) * 4
            row = rows[size - 1 - (y - bottom)]   # the back of the machine at the top
            row[i:i + 4] = bytes([*(round(a + (b - a) * t) for a, b in zip(LOW, HIGH)), 255])
        return png(size, size, rows)
