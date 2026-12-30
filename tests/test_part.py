import gzip
import math
import struct

from adam import part


def ring(radius, z):
    return {(round(100 + radius * math.cos(a / 200)), round(100 + radius * math.sin(a / 200))): z
            for a in range(int(math.tau * 200) + 1)}


def at(shape, x, y):
    return shape["z"][(y - shape["front"]) * shape["width"] + x - shape["left"]]


def test_the_inside_of_a_closed_path_is_pushed_down_and_the_outside_stays_flat():
    shape = part.shape({**ring(40, -2.0), **ring(37, -4.0)})
    assert abs(at(shape, 100, 100) + 4) < 0.3
    assert at(shape, 100 - 45, 100) == 0 and at(shape, shape["left"], shape["front"]) == 0


def test_an_open_path_does_not_fill():
    shape = part.shape({(x, 100): -3.0 for x in range(50, 100)})
    assert abs(at(shape, 75, 100)) > 1 and at(shape, 75, 110) == 0


def test_nothing_formed_and_far_too_large():
    assert part.shape({}) is None
    assert part.shape({(0, 0): -1.0, (5000, 0): -1.0}) is None


def test_file_and_picture():
    shape = part.shape(ring(30, -5.0))
    data = gzip.decompress(part.pack(shape))
    left, front, width, height = struct.unpack_from("<4i", data)
    assert len(data) == 16 + 2 * width * height and left < 70
    assert min(struct.unpack_from(f"<{width * height}h", data, 16)) < -300
    assert part.picture(shape).startswith(b"\x89PNG")
