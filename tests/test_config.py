import pytest

from adam import config


def test_local_settings_override_defaults(tmp_path):
    local = tmp_path / "local.toml"
    local.write_text('[machine]\nname = "ADAM 3"\n[duet]\nurl = "http://10.0.0.5"\n'
                     '[[axes]]\nletter = "X"\nmax = 295\n')
    cfg = config.load(local)
    axes = {a["letter"]: a for a in cfg["axes"]}
    assert cfg["machine"]["name"] == "ADAM 3"
    assert cfg["duet"] == {"url": "http://10.0.0.5", "password": ""}
    assert axes["X"]["max"] == 295 and axes["X"]["side"] == "top"
    assert axes["Y"]["max"] == 300 and len(axes) == 6


def test_defaults_without_local_file(tmp_path):
    cfg = config.load(tmp_path / "missing.toml")
    assert cfg["machine"]["name"]
    assert cfg["duet"]["url"] == "simulated"


def test_unknown_axis_is_an_error(tmp_path):
    local = tmp_path / "local.toml"
    local.write_text('[[axes]]\nletter = "Q"\nmax = 1\n')
    with pytest.raises(ValueError):
        config.load(local)
