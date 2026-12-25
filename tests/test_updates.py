import json
import subprocess
import time

import pytest

from adam.updates import UpdateError, Updates


def git(folder, *args):
    out = subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-C", str(folder), *args],
                         check=True, capture_output=True, text=True)
    return out.stdout.strip()


@pytest.fixture
def repo(tmp_path):
    folder = tmp_path / "repo"
    folder.mkdir()
    git(folder, "init", "-q", "-b", "main")
    git(folder, "commit", "-q", "--allow-empty", "-m", "one")
    return folder


@pytest.fixture
def updates(tmp_path, repo):
    version = tmp_path / ".version"
    version.write_text(json.dumps({"commit": git(repo, "rev-parse", "HEAD"), "branch": "main",
                                   "date": "2026-12-25T12:00:00Z", "repo": repo.as_uri()}))
    data = tmp_path / "data"
    data.mkdir()
    return Updates(data, version, tmp_path / "status.json")


@pytest.mark.anyio
async def test_finds_a_new_version(updates, repo):
    await updates.check()
    assert not updates.info()["available"]
    git(repo, "commit", "-q", "--allow-empty", "-m", "two")
    updates.checked = float("-inf")
    await updates.check()
    assert updates.info()["available"]


@pytest.mark.anyio
async def test_no_internet_is_reported(updates, tmp_path):
    updates.version["repo"] = (tmp_path / "missing").as_uri()
    with pytest.raises(UpdateError, match="GitHub"):
        await updates.check()


def test_running_until_the_updater_reports(updates):
    updates.request()
    assert updates.running and updates.request_file.exists()
    for state, time_, running in [("done", time.time() - 60, True), ("running", time.time() + 1, True),
                                  ("failed", time.time() + 1, False)]:
        updates.status_file.write_text(json.dumps({"state": state, "message": "m", "time": time_}))
        assert updates.running is running


def test_failure_within_the_same_second_counts(updates):
    updates.request()
    updates.status_file.write_text(json.dumps(
        {"state": "failed", "message": "m", "time": int(updates.requested)}))
    assert not updates.running


def test_development_copy_cannot_update(tmp_path):
    copy = Updates(tmp_path, tmp_path / "none", tmp_path / "none")
    assert not copy.info()["installed"]
    with pytest.raises(UpdateError):
        copy.request()


@pytest.fixture
def anyio_backend():
    return "asyncio"
