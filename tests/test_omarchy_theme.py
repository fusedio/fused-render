"""GET /api/omarchy/theme (server/routers/omarchy.py): the current Omarchy
theme's resolved palette (`live: true`), or Tokyo Night (`live: false`) on any
machine without one.

HOME is pointed at a tmp dir and `shutil.which` at nothing, so the pure-Python
resolver runs the same on every platform and never reads the developer's real
desktop theme.
"""
import pytest
from fastapi.testclient import TestClient

from fused_render import omarchy_theme
from fused_render.server import create_app

DARK = """
mode = "dark"
accent = "#dcd7ba"
selection = "#363646"
muted = "#54546D"
background = "#1f1f28"
foreground = "#dcd7ba"
dark_foreground = "#727169"
red = "#c34043"
green = "#76946a"
yellow = "#c0a36e"
blue = "#7e9cd8"
magenta = "#957fb8"
cyan = "#6a9589"
"""

LIGHT = """
mode = "light"
accent = "#1e66f5"
background = "#eff1f5"
foreground = "#4c4f69"
red = "#d20f39"
"""

LEGACY = """
color0 = "#101010"
color1 = "#aa0000"
color2 = "#00aa00"
color3 = "#aaaa00"
color4 = "#0000aa"
color5 = "#aa00aa"
color6 = "#00aaaa"
color7 = "#cccccc"
color8 = "#555555"
color9 = "#ff0000"
color10 = "#00ff00"
color11 = "#ffff00"
color12 = "#0000ff"
color13 = "#ff00ff"
color14 = "#00ffff"
color15 = "#ffffff"
"""


@pytest.fixture()
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(omarchy_theme.shutil, "which", lambda _name: None)
    return tmp_path


@pytest.fixture()
def client(home):
    return TestClient(create_app(start_dir=str(home)))


def _install(home, colors, name="kanagawa", generation="123-456"):
    cur = home / ".local" / "state" / "omarchy" / "current"
    (cur / "theme").mkdir(parents=True)
    (cur / "theme" / "colors.toml").write_text(colors)
    if name is not None:
        (cur / "theme.name").write_text(name + "\n")
    if generation is not None:
        (cur / "theme.generation").write_text(generation + "\n")


def _assert_fallback(body):
    assert body["available"] is True
    assert body["live"] is False
    assert body["name"] == "tokyo-night"
    assert body["mode"] == "dark"
    assert body["generation"] == "tokyo-night"
    assert body["watch_path"] is None
    c = body["colors"]
    assert c["background"] == "#1a1b26"
    assert c["accent"] == "#7aa2f7"
    # resolved like a file on disk: the ANSI aliases are filled in
    assert c["color0"] == "#1a1b26"
    assert c["color1"] == "#f7768e"
    assert c["color15"] == "#c0caf5"
    assert all(len(v) == 7 and v[0] == "#" for v in c.values())


def test_tokyo_night_fallback_without_an_omarchy_theme(client):
    r = client.get("/api/omarchy/theme")
    assert r.status_code == 200
    _assert_fallback(r.json())


def test_fallback_with_an_empty_theme_dir(client, monkeypatch, tmp_path):
    empty = tmp_path / "nothing-here"
    empty.mkdir()
    monkeypatch.setattr(omarchy_theme, "theme_dir", lambda: empty)
    _assert_fallback(client.get("/api/omarchy/theme").json())


def test_dark_palette(client, home):
    _install(home, DARK)
    body = client.get("/api/omarchy/theme").json()
    assert body["available"] is True
    assert body["live"] is True
    assert body["name"] == "kanagawa"
    assert body["generation"] == "123-456"
    assert body["mode"] == "dark"
    # the file the frontend watches for a theme switch, as an absolute path
    assert body["watch_path"] == str(home / ".local/state/omarchy/current/theme.generation")
    c = body["colors"]
    assert c["background"] == "#1f1f28"
    assert c["foreground"] == "#dcd7ba"
    assert c["accent"] == "#dcd7ba"
    assert c["red"] == "#c34043"
    assert c["color1"] == "#c34043"
    assert c["color0"] == "#1f1f28"
    assert c["color8"] == "#54546D"
    assert all(len(v) == 7 and v[0] == "#" for v in c.values())


def test_light_palette_mode_and_derived_keys(client, home):
    _install(home, LIGHT)
    body = client.get("/api/omarchy/theme").json()
    assert body["available"] is True
    assert body["mode"] == "light"
    c = body["colors"]
    # keys the file never names are derived, so the frontend never branches
    assert c["selection"].startswith("#")
    assert c["muted"].startswith("#")
    assert c["bright_foreground"] == "#4c4f69"


def test_mode_is_detected_from_background_when_unnamed(client, home):
    _install(home, 'background = "#fafafa"\nforeground = "#222222"\n')
    assert client.get("/api/omarchy/theme").json()["mode"] == "light"


def test_legacy_ansi_only_palette(client, home):
    _install(home, LEGACY)
    body = client.get("/api/omarchy/theme").json()
    assert body["available"] is True
    c = body["colors"]
    assert c["background"] == "#101010"
    assert c["foreground"] == "#cccccc"
    assert c["red"] == "#aa0000"
    assert c["bright_blue"] == "#0000ff"
    assert body["mode"] == "dark"


def test_junk_values_are_dropped(client, home):
    _install(
        home,
        DARK.replace('"#6a9589"', '"javascript:alert(1)"') + 'brown = "rgb(1,2,3)"\n',
    )
    body = client.get("/api/omarchy/theme").json()
    assert body["available"] is True
    c = body["colors"]
    assert "brown" not in c
    assert "javascript:alert(1)" not in c.values()
    assert all(len(v) == 7 and v[0] == "#" for v in c.values())


def test_malformed_file_falls_back_not_a_500(client, home):
    _install(home, "this is [[ not toml ===\n")
    r = client.get("/api/omarchy/theme")
    assert r.status_code == 200
    _assert_fallback(r.json())


def test_palette_without_background_and_foreground_falls_back(client, home):
    _install(home, 'accent = "#ffffff"\n')
    _assert_fallback(client.get("/api/omarchy/theme").json())


def test_missing_name_and_generation_are_empty_strings(client, home):
    _install(home, DARK, name=None, generation=None)
    body = client.get("/api/omarchy/theme").json()
    assert body["name"] == "" and body["generation"] == ""


def test_the_omarchy_tool_is_preferred_when_on_path(client, home, monkeypatch):
    _install(home, DARK)
    seen = {}

    class Done:
        returncode = 0
        stdout = "background\t#000000\nforeground\t#ffffff\nmode\tlight\nred\t#ff0000\n"

    def fake_run(cmd, **kw):
        seen["cmd"] = cmd
        return Done()

    monkeypatch.setattr(omarchy_theme.shutil, "which", lambda _n: "/bin/omarchy-theme-color")
    monkeypatch.setattr(omarchy_theme.subprocess, "run", fake_run)
    body = client.get("/api/omarchy/theme").json()
    assert seen["cmd"][0] == "/bin/omarchy-theme-color"
    assert "--all" in seen["cmd"]
    assert body["mode"] == "light"
    assert body["colors"]["background"] == "#000000"


def test_the_omarchy_tool_without_a_mode_row_still_gets_a_mode(client, home, monkeypatch):
    _install(home, "accent = \"#1e66f5\"\n")

    class Done:
        returncode = 0
        stdout = "background\t#eff1f5\nforeground\t#4c4f69\n"

    monkeypatch.setattr(omarchy_theme.shutil, "which", lambda _n: "/bin/omarchy-theme-color")
    monkeypatch.setattr(omarchy_theme.subprocess, "run", lambda *a, **k: Done())
    body = client.get("/api/omarchy/theme").json()
    assert body["available"] is True
    assert body["mode"] == "light"
