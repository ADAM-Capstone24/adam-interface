import pytest

from adam.checker import check

RULES = {"axes": {**{a: [0, 300] for a in "XYUV"}, "Z": [0, 80], "W": [0, 80]}, "max_feed": 3000}
HEAD = "G21\nG90\n"


@pytest.fixture
def run(tmp_path):
    def _run(text):
        path = tmp_path / "f.gcode"
        path.write_text(text)
        return check(str(path), RULES)
    return _run


def messages(report):
    return " | ".join(i["message"] for i in report["issues"])


def test_good_six_axis_file(run):
    r = run(HEAD + "; comment\nG1 X10 Y20 Z5 U10 V20 W6 F600\nG1 X20.5 W7\nG0 Z0 (lift)\n")
    assert r["result"] == "pass", messages(r)
    assert r["moves"] == 3
    assert r["bounds"]["X"] == [10, 20.5]
    assert r["bounds"]["Z"] == [0, 5]


@pytest.mark.parametrize("line", [
    "G1 X301 F600", "G1 Z-0.1 F600", "G1 W80.01 F600",     # limits
    "G91\nG1 X1 F600",                                       # relative from unknown
    "G1 X1 F600\nG91\nG1 X-2",                              # relative past the limit
    "G20\nG1 X20 F10",                                       # inches past the limit
    "G1 X{1+1} F600", "if true", "set global.x = 1",         # meta commands
    "G92 X0", "G10 L2 P1 X5", "G54", "G53 G1 X1",            # offsets
    "G1 H1 X5 F600", "G1 H2 X5 F600",                        # bypasses limits
    "M208 X500", "M564 S0", "M98 P\"x.g\"", "M112", "M500",  # reconfigures or escapes
    "M596 P1", "M606 S1",
    "X10 Y10", "G1 X1..2 F600", "G1 X F600", "G1 X1 X400 F600", "G1 X1 F600 G1 X900",
    "G1 X1 F0", "G1 A5 F600",
    "G2 X10 Y0 I5 F600",                                     # arc from unknown
    "G1 X10 Y10 F600\nG2 X20 Y10 R5",                        # radius arcs
    "G1 X5 Y10 F600\nG3 X5 Y30 I0 J10\nG3 X5 Y10 I0 J-10",   # bulges below X0
])
def test_blocked(run, line):
    r = run(HEAD + "G1 X1 Y1 F600\n" * (line[:2] not in ("G9", "G2")) + line + "\n")
    assert r["result"] == "blocked", messages(r)


@pytest.mark.parametrize("line", ["M104 S200", "G1 X5 E1 F600", "T0", "G1 X5 F9000", "G28", "M84"])
def test_warnings(run, line):
    r = run(HEAD + line + "\nG1 X1 F600\n")
    assert r["result"] == "warning", messages(r)


def test_arc_inside_limits_passes(run):
    r = run(HEAD + "G1 X50 Y50 F600\nG2 X70 Y50 I10 J0\n")
    assert r["result"] == "pass", messages(r)
    assert r["bounds"]["Y"] == [50, 60]


def test_assumed_modes_are_reported(run):
    assert "absolute positioning assumed" in messages(run("G1 X1 F600\n"))


def test_part(run):
    ring = "G1 X50 Y50 Z-3 F600\nG1 X90\nG1 Y90\nG1 X50\nG1 Y50\n"
    RULES["axes"]["Z"] = [-80, 80]
    try:
        assert run(HEAD + ring)["part"]
        assert run(HEAD + ring.replace("Z-3", "Z3"))["part"] is None        # above the sheet
    finally:
        RULES["axes"]["Z"] = [0, 80]
    assert run(HEAD + ring)["part"] is None                                 # outside the limits
    assert run(HEAD + ring.translate(str.maketrans("XYZ", "UVW")).replace("W-3", "W3"))["part"]   # pushed up


def test_preview(run):
    assert run(HEAD + "G0 X5 Y5\nG0 X50\n")["preview"] is None              # travel only
    assert run(HEAD + "G0 U5 V5\nG1 U50 F600\n")["preview"]                 # bottom tool only
    assert run(HEAD + "G1 X50 Y50 F600\nG2 X50 Y50 I10 J0\n")["preview"]    # full circle
    assert run(HEAD + "G1 X5 Y5 F600\nG1 X1e9\nG1 X999999999\n")["result"] == "blocked"


def test_empty_file_is_blocked(run):
    assert run("; nothing\n")["result"] == "blocked"


def test_blocked_even_when_issue_list_is_full(run):
    r = run(HEAD + "".join(f"M{n}\n" for n in range(700, 780)) + "G1 X999 F600\n")
    assert r["result"] == "blocked"


def test_repeated_issue_is_counted_once(run):
    r = run(HEAD + "G1 X400 F600\n" * 50)
    assert [i["count"] for i in r["issues"]] == [50]
