"""WSL: opening a web address in the Windows browser (fused_render/_wsl.py)."""
import os
import shutil
import subprocess
import sys
import webbrowser

import pytest

from fused_render import _wsl

# Auth0's authorize address has this shape; the `=` in its query is what made `explorer.exe` (the end of both
# `webbrowser.open` and `xdg-open` under WSL) open the Documents folder instead of the browser.
SIGN_IN = "https://auth.example.invalid/authorize?audience=a&scope=openid+email&redirect_uri=http%3A%2F%2Flocalhost%3A3000"
# A WSL launcher can put its own `wsl-bin/xdg-open` first on PATH and name it in BROWSER. The one this models hands
# every address to `explorer.exe`: `copilot login` ran `$BROWSER <authorize url>` through it and got a folder window.
LAUNCHER_BIN = "/mnt/c/Users/ada/Documents/fused-render/wsl-bin"
RUNDLL32 = "/mnt/c/WINDOWS/system32/rundll32.exe"


def test_is_wsl_reads_the_distro_name_or_the_kernel_release():
    assert _wsl.is_wsl(env={"WSL_DISTRO_NAME": "Ubuntu"}, release="6.6.0", platform="linux")
    assert _wsl.is_wsl(env={}, release="5.15.167.4-microsoft-standard-WSL2", platform="linux")
    assert not _wsl.is_wsl(env={}, release="6.8.0-generic", platform="linux")
    assert not _wsl.is_wsl(env={"WSL_DISTRO_NAME": "Ubuntu"}, release="x", platform="darwin")


def test_a_sign_in_address_goes_to_rundll32_whole():
    argv = _wsl.url_argv(SIGN_IN, which=lambda n: f"/mnt/c/WINDOWS/system32/{n}")
    assert argv == ["/mnt/c/WINDOWS/system32/rundll32.exe", "url.dll,FileProtocolHandler", SIGN_IN]


def test_rundll32_is_found_without_the_windows_path():
    argv = _wsl.url_argv(SIGN_IN, which=lambda n: None, exists=lambda p: p == "/mnt/c/Windows/System32/rundll32.exe")
    assert argv and argv[0] == "/mnt/c/Windows/System32/rundll32.exe"
    assert _wsl.url_argv(SIGN_IN, which=lambda n: None, exists=lambda p: False) is None


@pytest.mark.parametrize("target", ["/home/ada/file.pdf", "file:///home/ada/x", "mailto:a@b.c", "fused-render://relaunch", "", None])
def test_only_web_addresses_go_that_way(target):
    assert _wsl.url_argv(target, which=lambda n: "/x/rundll32.exe") is None


def test_open_url_reports_a_start_that_failed(monkeypatch):
    def boom(*a, **k):
        raise OSError("Exec format error")  # Windows interop off

    monkeypatch.setattr(_wsl, "url_argv", lambda url: ["rundll32.exe", "url.dll,FileProtocolHandler", url])
    monkeypatch.setattr(_wsl.subprocess, "Popen", boom)
    assert _wsl.open_url(SIGN_IN) is False


@pytest.fixture
def registry(monkeypatch):
    """Leave `webbrowser`'s process-wide registry as it was."""
    webbrowser.get  # noqa: B018 — the module is imported; its registry fills lazily
    monkeypatch.setattr(_wsl, "_registered", False)
    yield
    webbrowser._browsers.pop(_wsl.BROWSER_NAME, None)
    if webbrowser._tryorder:
        webbrowser._tryorder[:] = [n for n in webbrowser._tryorder if n != _wsl.BROWSER_NAME]


def test_webbrowser_open_takes_the_windows_route_under_wsl(monkeypatch, registry):
    opened = []
    monkeypatch.setattr(_wsl, "is_wsl", lambda: True)
    monkeypatch.delenv("BROWSER", raising=False)
    monkeypatch.setattr(_wsl, "open_url", lambda url: opened.append(url) or True)
    assert _wsl.use_windows_browser() is True
    assert _wsl.use_windows_browser() is True  # twice: still one entry
    assert webbrowser._tryorder.count(_wsl.BROWSER_NAME) == 1
    assert webbrowser.open(SIGN_IN) is True
    assert opened == [SIGN_IN]


def test_a_browser_the_person_chose_stays_in_charge(monkeypatch, registry):
    monkeypatch.setattr(_wsl, "is_wsl", lambda: True)
    monkeypatch.setenv("BROWSER", "wslview")
    assert _wsl.use_windows_browser() is False
    assert _wsl.BROWSER_NAME not in webbrowser._browsers


@pytest.mark.parametrize("value,chosen", [
    ("", False), ("explorer.exe", False), ("/mnt/c/Windows/explorer.exe %s", False), ("Explorer.EXE", False),
    ("xdg-open", False), ("/usr/bin/xdg-open %s", False), (f"{LAUNCHER_BIN}/xdg-open", False),
    ("wslview", True), ("/usr/bin/firefox %s", True), ("explorer.exe:wslview", True), ("xdg-open:wslview", True),
])
def test_explorer_as_browser_does_not_count_as_a_choice(value, chosen):
    assert _wsl.browser_chosen({"BROWSER": value}) is chosen


def test_explorer_as_browser_still_takes_the_windows_route(monkeypatch, registry):
    monkeypatch.setattr(_wsl, "is_wsl", lambda: True)
    monkeypatch.setenv("BROWSER", "explorer.exe")
    assert _wsl.use_windows_browser() is True
    assert webbrowser._tryorder[0] == _wsl.BROWSER_NAME


def test_a_launchers_xdg_open_as_browser_still_takes_the_windows_route(monkeypatch, registry):
    monkeypatch.setattr(_wsl, "is_wsl", lambda: True)
    monkeypatch.setenv("BROWSER", f"{LAUNCHER_BIN}/xdg-open")
    assert _wsl.use_windows_browser() is True
    assert webbrowser._tryorder[0] == _wsl.BROWSER_NAME


def _launcher_which(name, path=None):
    """`shutil.which` on a WSL box started by the launcher: rundll32 on the Windows PATH, its xdg-open first."""
    if name == "rundll32.exe":
        return RUNDLL32
    if name == "xdg-open" and LAUNCHER_BIN in (path or "").split(os.pathsep):
        return f"{LAUNCHER_BIN}/xdg-open"
    return None


def test_route_children_replaces_a_launchers_xdg_open_in_browser(monkeypatch, tmp_path):
    monkeypatch.setattr(_wsl, "is_wsl", lambda *a, **k: True)
    bin_dir = str(tmp_path / "wsl-bin")
    env = {"PATH": os.pathsep.join([LAUNCHER_BIN, "/usr/bin"]), "BROWSER": f"{LAUNCHER_BIN}/xdg-open"}
    assert _wsl.route_children(bin_dir, env=env, which=_launcher_which, exists=lambda p: False) is True
    assert env["BROWSER"] == os.path.join(bin_dir, _wsl.OPENER_NAME)
    assert env["PATH"].split(os.pathsep)[:2] == [bin_dir, LAUNCHER_BIN]
    # Anything not http(s) still reaches the launcher's xdg-open (it shows a folder in Explorer).
    expected = _wsl.opener_script(RUNDLL32, f"{LAUNCHER_BIN}/xdg-open")
    for name in ("xdg-open", _wsl.OPENER_NAME):
        assert (tmp_path / "wsl-bin" / name).read_text() == expected


def test_route_children_leaves_a_browser_the_person_chose(monkeypatch, tmp_path):
    monkeypatch.setattr(_wsl, "is_wsl", lambda *a, **k: True)
    env = {"PATH": "/usr/bin", "BROWSER": "wslview"}
    assert _wsl.route_children(str(tmp_path / "wsl-bin"), env=env, which=_launcher_which, exists=lambda p: False)
    assert env["BROWSER"] == "wslview"


@pytest.mark.skipif(sys.platform == "win32", reason="runs the /bin/sh opener")
def test_a_cli_that_runs_browser_reaches_rundll32_with_the_whole_address(monkeypatch, tmp_path):
    """What `copilot login` does on Linux: run `$BROWSER <url>`, and stop at the first launcher that starts."""
    log = tmp_path / "calls.log"

    def recorder(path):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f'#!/bin/sh\nprintf "%s" "{path.name}" >> "{log}"\n'
                        f'printf " %s" "$@" >> "{log}"\nprintf "\\n" >> "{log}"\n')
        path.chmod(0o755)
        return str(path)

    rundll32 = recorder(tmp_path / "System32" / "rundll32.exe")
    launcher = tmp_path / "launcher-bin"
    recorder(launcher / "xdg-open")  # stands in for the launcher's `explorer.exe "$1"`
    monkeypatch.setattr(_wsl, "is_wsl", lambda *a, **k: True)
    env = {"PATH": os.pathsep.join([str(launcher), "/usr/bin", "/bin"]), "BROWSER": str(launcher / "xdg-open")}

    def which(name, path=None):
        return rundll32 if name == "rundll32.exe" else shutil.which(name, path=path)

    assert _wsl.route_children(str(tmp_path / "wsl-bin"), env=env, which=which, exists=lambda p: False) is True
    subprocess.run([env["BROWSER"], SIGN_IN], env=env, check=True, timeout=30)
    subprocess.run(["xdg-open", "/home/ada"], env=env, check=True, timeout=30)  # PATH's xdg-open is the opener now
    assert log.read_text().splitlines() == [
        f"rundll32.exe url.dll,FileProtocolHandler {SIGN_IN}",
        "xdg-open /home/ada",
    ]


def test_the_fused_cli_shim_registers_the_windows_browser():
    import pathlib

    shim = pathlib.Path(_wsl.__file__).with_name("_fused_cli.py").read_text()
    assert shim.index("use_windows_browser()") < shim.rindex("main()")


def test_nothing_changes_off_wsl(monkeypatch, registry):
    monkeypatch.setattr(_wsl, "is_wsl", lambda: False)
    assert _wsl.use_windows_browser() is False
    assert _wsl.BROWSER_NAME not in webbrowser._browsers


def test_the_supervisor_sends_a_web_address_past_xdg_open_under_wsl(monkeypatch):
    from fused_render.supervisor._linux import ui

    opened, spawned = [], []
    monkeypatch.setattr(_wsl, "is_wsl", lambda: True)
    monkeypatch.delenv("BROWSER", raising=False)
    monkeypatch.setattr(_wsl, "open_url", lambda url: opened.append(url) or url.startswith("http"))

    class Proc:
        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr(ui.subprocess, "Popen", lambda argv, **k: spawned.append(argv) or Proc())
    ui.open_url(SIGN_IN)
    assert opened == [SIGN_IN] and spawned == []
    ui.open_path(ui.Path("/home/ada"))  # a folder still goes to xdg-open (the file manager)
    assert spawned == [["xdg-open", "/home/ada"]]
