"""Updating and power cuts, with the real install.sh on a pretend Pi in a folder."""
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from test_updates import git

SCRIPT = (Path(__file__).parent.parent / "install.sh").read_text(encoding="utf-8")
pytestmark = pytest.mark.skipif(os.name == "nt" or not shutil.which("flock"), reason="install.sh only runs on Linux")


class Pi:
    def __init__(self, root: Path):
        self.root, self.repo, self.app = root, root / "repo", root / "opt" / "adam-interface"
        self.previous = root / "var/lib/adam-interface-update/previous"
        self.spare = root / "usr/local/lib/adam-interface/install.sh"
        (root / "opt").mkdir()
        (root / "run").mkdir()
        self.repo.mkdir()
        git(self.repo, "init", "-q", "-b", "main")

    def release(self, number: int, start: str = "true"):
        """Publish a version. `start` is what happens when it is set up."""
        text = SCRIPT
        for path in ("/opt/", "/var/lib/", "/usr/local/lib/", "/etc/adam", "/run/adam"):
            text = text.replace(path, f"{self.root}{path}")
        text = text.replace('"$(id -u)" = 0', "0 = 0").replace("  packages git\n", "").replace(
            "command -v apt-get", "true").replace('case "${1:-}" in', f'''finish() {{
  {start}
  install -D -m 755 "$APP/install.sh" "$SPARE"
  cp "$APP/number" "{self.root}/running"
}}
case "${{1:-}}" in''')
        (self.repo / "install.sh").write_text(text)
        (self.repo / "number").write_text(str(number))
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", str(number))

    def run(self, script, *args):
        return subprocess.run(["bash", str(script), *args], capture_output=True, text=True, stdin=subprocess.DEVNULL,
                              env={**os.environ, "ADAM_REPO": self.repo.as_uri()})

    def update(self):
        script = self.app / "install.sh"
        return self.run(script if script.exists() else self.repo / "install.sh")

    @property
    def running(self):
        return (self.root / "running").read_text(), (self.app / "number").read_text()

    @property
    def status(self):
        return json.loads((self.previous.parent / "status.json").read_text())


CUT = 'kill -9 "$PPID" $$'   # everything stops at once


@pytest.fixture
def pi(tmp_path):
    pi = Pi(tmp_path)
    pi.release(1)
    result = pi.update()
    assert result.returncode == 0, result.stderr
    assert pi.running == ("1", "1")
    return pi


def test_update_and_failed_update(pi):
    pi.release(2)
    assert pi.update().returncode == 0
    assert pi.running == ("2", "2") and pi.status["state"] == "done"
    pi.release(3, "exit 1")
    assert pi.update().returncode == 1
    assert pi.running == ("2", "2") and "put back" in pi.status["message"]
    assert not pi.previous.exists()


def test_power_cut_during_an_update_is_repaired_at_start(pi):
    pi.release(2, CUT)
    assert pi.update().returncode == -9
    assert pi.running == ("1", "2") and pi.previous.exists()   # new files, but not set up
    (pi.app / "install.sh").write_text("half a fi")
    (pi.app / ".git" / "index.lock").touch()
    result = pi.run(pi.spare, "--recover")
    assert result.returncode == 0, result.stderr
    assert pi.running == ("1", "1") and not pi.previous.exists()
    assert pi.status["state"] == "failed" and "power" in pi.status["message"]


def test_updating_again_after_a_cut_still_knows_the_working_version(pi):
    pi.release(2, CUT)
    pi.update()
    pi.release(3, "exit 1")
    git(pi.app, "checkout", "-q", "-f", "HEAD")
    pi.update()
    assert pi.running == ("1", "1")


def test_a_cut_while_noting_the_version_changes_nothing(pi):
    pi.previous.write_text("")
    assert pi.run(pi.spare, "--recover").returncode == 0
    assert pi.running == ("1", "1") and not pi.previous.exists()


def test_first_install_that_was_cut_off_can_run_again(tmp_path):
    pi = Pi(tmp_path)
    pi.release(1)
    (tmp_path / "opt" / "adam-interface.new" / ".git").mkdir(parents=True)
    assert pi.update().returncode == 0
    assert pi.running == ("1", "1")
