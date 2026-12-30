"""Reading limits and speeds from the Duet's config.g."""
import asyncio

from adam import duet_config


def read(**files):
    async def download(path):
        return files.get(path.removeprefix("0:/sys/").removesuffix(".g").replace("-", "_"))
    return asyncio.run(duet_config.read(download, "XYZUVW"))


def test_the_usual_commands():
    got = read(config="""
M550 P"X9 M208 X1"      ; a name, not a command
M551 P"secret"
M208 X-5 Y0 S1          ; minima
M208 X295.5 Y300 S0     ; maxima M208 X1
M208 Z-80:60
m203 X6000 'y3000 Z1200 I30
M201 X500 M566 X300
""")
    assert got == {"unsure": [], "axes": {
        "X": {"min": -5, "max": 295.5, "speed": 6000, "acceleration": 500, "jerk": 300},
        "Y": {"min": 0, "max": 300, "speed": 3000}, "Z": {"min": -80, "max": 60, "speed": 1200}}}
    assert "secret" not in str(got)


def test_files_it_calls_and_saved_values():
    got = read(config='M203 X1000\nM98 P"axes.g"\nM501\n', axes="M203 X2000 Y2000", config_override="M203 Y2500")
    assert got["axes"] == {"X": {"speed": 2000}, "Y": {"speed": 2500}}
    assert read(config="M501\nM203 X1")["unsure"] == []   # nothing saved yet is normal
    assert read(config='M98 P"config.g"\nM98 P"gone.g"')["unsure"] == [
        "config.g could not be followed", "gone.g could not be followed"]


def test_conditions_and_calculations_are_not_guessed():
    got = read(config="""M203 X1000 Y1000 Z1000
if boards[0].name == "x"
  M203 X5000
else
  M203 X6000
M203 Y{global.fast * 2}
M208 Z{var.a}:5 S7
""")
    assert got["axes"] == {"X": {}, "Y": {}, "Z": {"speed": 1000}}
    assert got["unsure"][0] == "X speed (config.g line 5)" and len(got["unsure"]) == 4


def test_no_config():
    assert read()["axes"] == {}
