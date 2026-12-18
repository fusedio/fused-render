"""POST /api/fs/reveal: open a path in the OS file manager, per platform."""
import os
import sys

import pytest

from fused_render.server.routers import fs_read


@pytest.fixture
def spy(monkeypatch):
    calls = {"popen": [], "startfile": []}
    monkeypatch.setattr(fs_read.subprocess, "Popen",
                        lambda cmd, **kw: calls["popen"].append(cmd))
    monkeypatch.setattr(os, "startfile", lambda p: calls["startfile"].append(p),
                        raising=False)
    return calls


def _on(monkeypatch, platform):
    """Pretend to be `platform`: reveal.py reads `IS_WINDOWS` for Windows and
    `sys.platform` for macOS vs Linux."""
    from fused_render import reveal
    monkeypatch.setattr(sys, "platform", platform)
    monkeypatch.setattr(reveal, "IS_WINDOWS", platform == "win32")


def _reveal(path):
    return fs_read.api_fs_reveal(body={"path": path}, x_fused="1")


def test_windows_directory_is_opened_with_startfile(monkeypatch, spy, tmp_path):
    _on(monkeypatch, "win32")
    assert _reveal(str(tmp_path)).status_code == 200
    assert spy["startfile"] == [str(tmp_path)]
    assert spy["popen"] == []


def test_windows_file_is_selected_in_explorer(monkeypatch, spy, tmp_path):
    _on(monkeypatch, "win32")
    f = tmp_path / "a.txt"
    f.write_text("x")
    assert _reveal(str(f)).status_code == 200
    assert spy["popen"] == [["explorer", f"/select,{os.path.normpath(str(f))}"]]
    assert spy["startfile"] == []


def test_windows_never_uses_xdg_open(monkeypatch, spy, tmp_path):
    _on(monkeypatch, "win32")
    f = tmp_path / "a.txt"
    f.write_text("x")
    _reveal(str(f))
    _reveal(str(tmp_path))
    assert all("xdg-open" not in c for c in spy["popen"])


def test_linux_and_macos_commands_unchanged(monkeypatch, spy, tmp_path):
    f = tmp_path / "a.txt"
    f.write_text("x")
    _on(monkeypatch, "linux")
    _reveal(str(f))
    _reveal(str(tmp_path))
    _on(monkeypatch, "darwin")
    _reveal(str(f))
    _reveal(str(tmp_path))
    assert spy["popen"] == [
        ["xdg-open", str(tmp_path)], ["xdg-open", str(tmp_path)],
        ["open", "-R", str(f)], ["open", str(tmp_path)],
    ]


def test_select_reveals_a_directory_in_its_parent(monkeypatch, spy, tmp_path):
    def reveal(platform):
        _on(monkeypatch, platform)
        return fs_read.api_fs_reveal(body={"path": str(tmp_path), "select": True}, x_fused="1")

    for platform in ("darwin", "linux", "win32"):
        assert reveal(platform).status_code == 200
    assert spy["popen"] == [
        ["open", "-R", str(tmp_path)],
        ["xdg-open", os.path.dirname(str(tmp_path))],
        ["explorer", f"/select,{os.path.normpath(str(tmp_path))}"],
    ]
    assert spy["startfile"] == []


def test_linux_select_with_a_trailing_slash_opens_the_parent(monkeypatch, spy, tmp_path):
    _on(monkeypatch, "linux")
    body = {"path": str(tmp_path) + "/", "select": True}
    assert fs_read.api_fs_reveal(body=body, x_fused="1").status_code == 200
    assert spy["popen"] == [["xdg-open", os.path.dirname(str(tmp_path))]]


def _wsl(monkeypatch, *, explorer="/mnt/c/Windows/explorer.exe", win="\\\\wsl.localhost\\Ubuntu\\tmp\\x"):
    from fused_render import _wsl as wsl, reveal
    _on(monkeypatch, "linux")
    monkeypatch.setattr(wsl, "is_wsl", lambda *a, **k: True)
    monkeypatch.setattr(wsl, "windows_exe", lambda name, *a, **k: explorer)
    monkeypatch.setattr(reveal, "_windows_path", lambda p: win)


def test_wsl_directory_opens_in_windows_explorer_not_xdg_open(monkeypatch, spy, tmp_path):
    # No Linux file manager under WSL: xdg-open would fall back to a browser (and once ran away).
    _wsl(monkeypatch)
    assert _reveal(str(tmp_path)).status_code == 200
    assert spy["popen"] == [["/mnt/c/Windows/explorer.exe", "\\\\wsl.localhost\\Ubuntu\\tmp\\x"]]


def test_wsl_file_is_selected_in_explorer(monkeypatch, spy, tmp_path):
    _wsl(monkeypatch)
    f = tmp_path / "a.txt"
    f.write_text("x")
    assert _reveal(str(f)).status_code == 200
    assert spy["popen"] == [["/mnt/c/Windows/explorer.exe", "/select,\\\\wsl.localhost\\Ubuntu\\tmp\\x"]]


def test_wsl_without_explorer_starts_nothing(monkeypatch, spy, tmp_path):
    _wsl(monkeypatch, explorer=None)
    assert _reveal(str(tmp_path)).status_code == 501
    assert spy["popen"] == []
