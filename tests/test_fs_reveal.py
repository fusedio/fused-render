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


def _reveal(path):
    return fs_read.api_fs_reveal(body={"path": path}, x_fused="1")


def test_windows_directory_is_opened_with_startfile(monkeypatch, spy, tmp_path):
    monkeypatch.setattr(sys, "platform", "win32")
    assert _reveal(str(tmp_path)).status_code == 200
    assert spy["startfile"] == [str(tmp_path)]
    assert spy["popen"] == []


def test_windows_file_is_selected_in_explorer(monkeypatch, spy, tmp_path):
    monkeypatch.setattr(sys, "platform", "win32")
    f = tmp_path / "a.txt"
    f.write_text("x")
    assert _reveal(str(f)).status_code == 200
    assert spy["popen"] == [["explorer", f"/select,{os.path.normpath(str(f))}"]]
    assert spy["startfile"] == []


def test_windows_never_uses_xdg_open(monkeypatch, spy, tmp_path):
    monkeypatch.setattr(sys, "platform", "win32")
    f = tmp_path / "a.txt"
    f.write_text("x")
    _reveal(str(f))
    _reveal(str(tmp_path))
    assert all("xdg-open" not in c for c in spy["popen"])


def test_linux_and_macos_commands_unchanged(monkeypatch, spy, tmp_path):
    f = tmp_path / "a.txt"
    f.write_text("x")
    monkeypatch.setattr(sys, "platform", "linux")
    _reveal(str(f))
    _reveal(str(tmp_path))
    monkeypatch.setattr(sys, "platform", "darwin")
    _reveal(str(f))
    _reveal(str(tmp_path))
    assert spy["popen"] == [
        ["xdg-open", str(tmp_path)], ["xdg-open", str(tmp_path)],
        ["open", "-R", str(f)], ["open", str(tmp_path)],
    ]


def test_select_reveals_a_directory_in_its_parent(monkeypatch, spy, tmp_path):
    def reveal(platform):
        monkeypatch.setattr(sys, "platform", platform)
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
    monkeypatch.setattr(sys, "platform", "linux")
    body = {"path": str(tmp_path) + "/", "select": True}
    assert fs_read.api_fs_reveal(body=body, x_fused="1").status_code == 200
    assert spy["popen"] == [["xdg-open", os.path.dirname(str(tmp_path))]]
