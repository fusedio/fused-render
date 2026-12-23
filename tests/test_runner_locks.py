"""scripts/runner_locks.py, which .github/workflows/runner-locks.yml runs (D1823).

uv is faked: the real installs are that workflow's job.
"""
import importlib.util
import os
import subprocess

import pytest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_spec = importlib.util.spec_from_file_location(
    "runner_locks", os.path.join(_ROOT, "scripts", "runner_locks.py"))
rl = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(rl)

_LOCK = '[[package]]\nname = "mlx"\nversion = "{}"\n'


def test_every_mac_runner_has_an_import_check():
    assert set(rl.IMPORTS) == set(rl.mac_runners(rl.all_runners()))
    assert set(rl.HOLDS) <= set(rl.all_runners())


@pytest.fixture
def runner(tmp_path, monkeypatch):
    folder = tmp_path / "engine"
    folder.mkdir()
    (folder / "pyproject.toml").write_text("[project]\n")
    (folder / "uv.lock").write_text(_LOCK.format("0.32.4"))
    monkeypatch.setattr(rl, "RUNNERS", str(tmp_path))
    return folder


def test_a_refresh_backs_off_a_version_with_no_macos_14_wheel(runner, monkeypatch):
    calls = []

    def fake_uv(folder, *args, **env):
        lock = os.path.join(folder, "uv.lock")
        if args[0] == "lock":
            calls.append(args)
            with open(lock, "w") as f:
                f.write(_LOCK.format("0.32.5" if "mlx<0.33.0" in args else "0.33.0"))
            return subprocess.CompletedProcess(args, 0, "", "")
        with open(lock) as f:
            bad = "0.33.0" in f.read()
        return subprocess.CompletedProcess(args, int(bad), "", (
            "error: Distribution `mlx==0.33.0 @ registry+https://pypi.org/simple` can't be "
            "installed because it is marked as `--no-build` but has no binary distribution")
            if bad else "")

    monkeypatch.setattr(rl, "uv", fake_uv)
    lines, holds = rl.refresh("engine")
    assert lines == ["mlx 0.32.4 → 0.32.5"] and holds == ["mlx<0.33.0"]
    assert (runner / "uv.lock").read_text() == _LOCK.format("0.32.5")
    assert all("--upgrade" in c for c in calls)


def test_a_failed_refresh_keeps_the_old_lock(runner, monkeypatch, capsys):
    monkeypatch.setattr(rl, "uv", lambda folder, *args, **env: subprocess.CompletedProcess(
        args, 1, "", "error: no solution"))
    assert rl.cmd_refresh(["engine"]) == 1
    assert "not refreshed" in capsys.readouterr().out
    assert (runner / "uv.lock").read_text() == _LOCK.format("0.32.4")
