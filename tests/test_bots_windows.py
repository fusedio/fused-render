"""Bots on native Windows (fused_render/capabilities.py `bots`).

Three kinds of test:
* the Windows answers of pure functions, with the inputs injected (run everywhere);
* behaviour that is the same contract on every OS and is exercised for real on
  each one (the owner record read from a second process, the engine's tree
  kill): on the `test-python-windows` CI job these ARE the Windows proof;
* real-Windows-only checks, skipped elsewhere.
"""
from _bots_conftest import *  # noqa: F401,F403 — app_home (autouse)
import json
import ntpath
import os
import subprocess
import sys
import time

import pytest

from fused_render import _platform, capabilities
from fused_render.bots import _windows, agent_engine, chrome_install, registry
from fused_render.bots import bot as botmod
from fused_render.bots import browser as browser_mod
from fused_render.bots import paths as bpaths

WINDOWS_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="exercises the real Win32 behaviour")


# ---------------------------------------------------------------- the table ---
def test_bots_run_on_all_three_platforms():
    for plat in capabilities.PLATFORMS:
        assert capabilities.supported("bots", plat) is True
    assert capabilities.supported("bot_profile_encryption", "win32") is False
    assert capabilities.supported("bot_profile_encryption", "darwin") is True


# ------------------------------------------------------------ pure helpers ---
def test_chrome_version_is_read_from_the_versioned_folder_not_by_running_chrome():
    chrome = os.path.join("Program Files", "Google", "Chrome", "Application", "chrome.exe")
    seen = []

    def listdir(d):
        seen.append(d)
        return ["chrome.exe", "126.0.6478.127", "125.0.1.2", "SetupMetrics", "chrome_proxy.exe"]

    assert _windows.chrome_major_version(chrome, listdir) == "126"
    assert seen == [os.path.dirname(chrome)]
    assert "Windows NT 10.0" in _windows.user_agent(chrome, listdir)
    assert "Chrome/126.0.0.0" in _windows.user_agent(chrome, listdir)
    assert "Headless" not in _windows.user_agent(chrome, listdir)


def test_chrome_version_unknown_is_not_an_error():
    def gone(_d):
        raise FileNotFoundError

    assert _windows.chrome_major_version("x", gone) == ""
    assert _windows.chrome_major_version("x", lambda d: ["chrome.exe"]) == ""
    assert "Chrome/0.0.0.0" in _windows.user_agent("x", gone)


def test_user_agent_never_runs_chrome_on_windows(monkeypatch):
    """`chrome.exe --version` opens a browser window on Windows instead of printing."""
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setattr(browser_mod.subprocess, "run", lambda *a, **k: pytest.fail("ran the browser"))
    assert "Windows NT" in browser_mod._clean_user_agent(os.path.join("nowhere", "chrome.exe"))


def test_profile_dirs_come_from_localappdata():
    env = {"LOCALAPPDATA": r"C:\Users\me\AppData\Local"}
    assert _windows.chrome_user_data_dirs(env, ntpath.join) == [
        r"C:\Users\me\AppData\Local\Google\Chrome\User Data",
        r"C:\Users\me\AppData\Local\Microsoft\Edge\User Data"]
    assert _windows.chrome_user_data_dirs({}, ntpath.join) == []


def test_bot_shells_are_powershell_7_then_windows_powershell():
    env = {"SystemRoot": r"C:\Windows", "PROGRAMFILES": r"C:\Program Files"}
    builtin = r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
    gitbash = r"C:\Program Files\Git\bin\bash.exe"
    which = {"pwsh": r"C:\Program Files\PowerShell\7\pwsh.exe", "powershell": builtin.upper()}.get
    got = _windows.bot_shells(env, which, exists={builtin, gitbash}.__contains__, join=ntpath.join)
    assert got == [r"C:\Program Files\PowerShell\7\pwsh.exe", builtin.upper()]  # the built-in listed once; no Git Bash
    # Nothing on PATH (a server started from a shortcut): the built-in PowerShell is still found.
    assert _windows.bot_shells(env, lambda n: None, exists={builtin}.__contains__, join=ntpath.join) == [builtin]


def test_every_windows_bot_shell_is_one_shell_integration_can_mark():
    """terminal_run waits on OSC 133;D, which only an integrated shell emits."""
    from fused_render import shell_integration
    from fused_render.terminal_profiles import TerminalProfile
    env = {"SystemRoot": r"C:\Windows"}
    which = {"pwsh": r"C:\Program Files\PowerShell\7\pwsh.exe"}.get
    shells = _windows.bot_shells(env, which, exists=lambda p: True, join=ntpath.join)
    assert len(shells) == 2
    for shell in shells:
        prof = TerminalProfile(shell=shell, argv=[shell], env={}, cwd=".")
        assert shell_integration.integrate(prof) is not prof, shell


def test_bot_shells_dispatch(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", False)
    monkeypatch.setenv("SHELL", "/usr/bin/fish")
    assert botmod.bot_shells() == ("/bin/zsh", "/bin/bash")
    monkeypatch.setenv("SHELL", "/opt/bin/zsh")
    assert botmod.bot_shells() == ("/opt/bin/zsh", "/bin/zsh", "/bin/bash")
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setattr(_windows, "bot_shells", lambda: ["pwsh.exe"])
    assert botmod.bot_shells() == ("pwsh.exe",)


def test_terminal_run_sends_carriage_return_on_windows(monkeypatch):
    """A ConPTY console's Enter is CR; PowerShell's line editor does not run a line on a bare LF."""
    from fused_render.bots import tools

    class State:
        done_count, last_exit = 0, 0

    class Sess:
        alive, cwd, shell_state = True, "here", State()

        def __init__(self):
            self.wrote = []

        def wait_shell_foreground(self, _t):
            return True

        def write(self, data):
            self.wrote.append(data)
            self.shell_state.done_count += 1

        def last_output(self, _n):
            return "out"

    class Bot:
        def __init__(self):
            self.sess = Sess()

        def terminal_session(self):
            return self.sess

    for windows, want in ((True, b"echo hi\r"), (False, b"echo hi\n")):
        monkeypatch.setattr(_platform, "IS_WINDOWS", windows)
        bot = Bot()
        assert tools._terminal_exec(bot, "terminal_run", {"command": "echo hi"}).startswith("exit code: 0")
        assert bot.sess.wrote == [want]


# ----------------------------------------------------- chrome install plan ---
def test_install_plan_answers_unavailable_without_geteuid(monkeypatch):
    """Windows has no os.geteuid: the plan must answer, not raise (Edge is always there; no button needed)."""
    monkeypatch.delattr(os, "geteuid", raising=False)
    plan = chrome_install.plan(env={}, machine="AMD64", which=lambda n: None, wsl=False)
    assert plan["available"] is False and plan["reason"]


# ------------------------------------------------------- "my Chrome profile" ---
def test_windows_profiles_come_from_the_browser_the_bots_drive(tmp_path, monkeypatch):
    local = tmp_path / "Local"
    for vendor, product, name in (("Google", "Chrome", "Work"), ("Microsoft", "Edge", "Edgy")):
        d = local / vendor / product / "User Data" / "Default"
        d.mkdir(parents=True)
        (d / "Preferences").write_text(json.dumps({"profile": {"name": name}, "account_info": [{"email": "a@b.c"}]}),
                                       encoding="utf-8")
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setenv("LOCALAPPDATA", str(local))
    monkeypatch.setattr(browser_mod, "found_chrome", lambda: os.path.join("x", "chrome.exe"))
    assert botmod.chrome_profiles() == [{"dir": "Default", "name": "Work", "email": "a@b.c"}]
    monkeypatch.setattr(browser_mod, "found_chrome", lambda: os.path.join("x", "msedge.exe"))
    assert botmod.chrome_profiles() == [{"dir": "Default", "name": "Edgy", "email": "a@b.c"}]
    # Said up front: a copy made on Windows starts signed out (app-bound cookie encryption).
    assert "signed out" in botmod.chrome_profile_note()
    monkeypatch.delenv("LOCALAPPDATA")
    assert botmod.chrome_dir() == "" and botmod.chrome_profiles() == []


def test_no_profile_note_off_windows(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", False)
    assert botmod.chrome_profile_note() == ""
    # The macOS location, spelled with `/` whatever the host's separator is.
    assert botmod.chrome_dir().replace("\\", "/").endswith("Application Support/Google/Chrome")


# ------------------------------------------------------- profile seal gate ---
def test_seal_is_a_no_op_where_there_is_no_key_store(tmp_path, monkeypatch):
    monkeypatch.setitem(capabilities.FEATURES, "bot_profile_encryption", frozenset())
    proc = browser_mod.BrowserProcess(str(tmp_path / "b"), str(tmp_path / "c"))
    os.makedirs(proc.profile)
    monkeypatch.setattr(browser_mod, "profile_key", lambda: pytest.fail("asked for a key"))
    assert proc.seal() is False
    assert os.path.isdir(proc.profile) and not os.path.exists(proc.sealed_path)  # the profile is never lost


# --------------------------------------------------------- the owner record ---
def test_owner_record_is_also_kept_beside_the_lock_on_windows(monkeypatch):
    """A Windows lock is mandatory: the record inside the locked file may be unreadable to the very
    processes that need it, so the same record sits in a sidecar nobody locks."""
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    lock = os.path.join(bpaths.data_root(), "routines.lock")
    try:
        assert registry._elect()
        side = lock + registry.RECORD_SUFFIX
        with open(side, encoding="utf-8") as f:
            assert json.load(f)["pid"] == os.getpid()
        # The lock file gives nothing (refused read, or empty): the sidecar answers.
        real_open = open

        def refusing(path, *a, **k):
            if os.path.abspath(path) == os.path.abspath(lock):
                raise PermissionError(13, "locked")
            return real_open(path, *a, **k)

        monkeypatch.setattr("builtins.open", refusing)
        assert registry._read_lock_record()["pid"] == os.getpid()
    finally:
        monkeypatch.undo()
        registry.reset_for_tests()


def test_no_sidecar_off_windows(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", False)
    lock = os.path.join(bpaths.data_root(), "routines.lock")
    try:
        assert registry._elect()
        assert registry._read_lock_record()["pid"] == os.getpid()
        assert not os.path.exists(lock + registry.RECORD_SUFFIX)
    finally:
        registry.reset_for_tests()


_HOLD_OWNERSHIP = """
import sys
from fused_render.bots import registry
assert registry._elect(), "could not take the bots lock"
print("held", flush=True)
sys.stdin.readline()
"""


def test_a_second_process_can_read_the_owner_record_while_the_lock_is_held():
    """What forwarding stands on: a non-owner reads who owns (pid, origin) while the owner holds the lock.
    Real processes, real lock: on Windows this is the mandatory-lock case."""
    env = {**os.environ, "FUSED_RENDER_ORIGIN": "http://127.0.0.1:45999", "PYTHONUTF8": "1"}
    owner = subprocess.Popen([sys.executable, "-c", _HOLD_OWNERSHIP], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, env=env, encoding="utf-8")
    try:
        line = owner.stdout.readline()
        assert line.strip() == "held", owner.stderr.read() if owner.poll() is not None else line
        assert registry._try_probe_lock() is False  # held by the other process
        info = registry.owner_info()
        assert info is not None and info["known"] is True and info["this"] is False, info
        assert info["pid"] == owner.pid
        assert info["origin"] == "http://127.0.0.1:45999"
    finally:
        try:
            owner.stdin.close()
        except OSError:
            pass
        try:
            owner.wait(timeout=30)
        except subprocess.TimeoutExpired:
            owner.kill()
            owner.wait(timeout=30)
        owner.stdout.close()
        owner.stderr.close()
        registry.reset_for_tests()
    assert registry._try_probe_lock() is True  # the owner quit: the lock is free again


# ------------------------------------------------------- the engine's kill ---
_PARENT = """
import subprocess, sys, time
child = subprocess.Popen([sys.executable, "-c", sys.argv[1], sys.argv[2]])
print("up", flush=True)
time.sleep(600)
"""
_GRANDCHILD = """
import sys, time
n = 0
while True:
    n += 1
    with open(sys.argv[1], "w", encoding="utf-8") as f:
        f.write(str(n))
    time.sleep(0.05)
"""


def _beat(path):
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except OSError:
        return None


def test_stopping_a_task_ends_the_cli_and_what_it_started(tmp_path):
    """The CLI's own child (botmcp.py) must die with it: the engine spawns the CLI in its own group and
    signals the group (`taskkill /T /F` on Windows, where killing only the CLI used to orphan botmcp)."""
    beat = str(tmp_path / "beat")
    proc = agent_engine._spawn([sys.executable, "-c", _PARENT, _GRANDCHILD, beat], str(tmp_path))
    tree_gone = False
    try:
        assert proc.stdout.readline().strip() == b"up", proc.stderr.read()
        deadline = time.monotonic() + 30
        while _beat(beat) is None and time.monotonic() < deadline:
            time.sleep(0.05)
        assert _beat(beat) is not None, "the grandchild never started"
        agent_engine._terminate(proc, grace=0.2)
        assert proc.poll() is not None
        # A live grandchild rewrites the file every 50 ms; a dead one never does again.
        deadline = time.monotonic() + 30
        last, still_since = _beat(beat), time.monotonic()
        while time.monotonic() < deadline:
            time.sleep(0.1)
            now = _beat(beat)
            if now != last:
                last, still_since = now, time.monotonic()
            elif time.monotonic() - still_since > 2.0:
                break
        assert time.monotonic() - still_since > 2.0, "the grandchild outlived the CLI"
        tree_gone = True
    finally:
        # Nothing by number once the tree is known to be gone: `_terminate`
        # reaped the CLI, so its pid is free for the OS to hand to anyone, and
        # a kill there seconds later is a SIGKILL for a stranger. On a failure
        # the group may still hold the grandchild (which loops for ever), and
        # a group that has a member keeps its id.
        if proc.poll() is None:
            _platform.kill_tree(proc.pid)
            proc.wait(timeout=30)
        elif not tree_gone:
            _platform.kill_group(proc.pid)
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            try:
                stream.close()
            except OSError:
                pass


def test_launch_argv_goes_through_the_seams_shim_resolver(monkeypatch):
    """The bot engine starts the CLI through the same resolver as every chat
    harness (`_platform.cli_argv`), so an npm `.cmd` shim never runs through
    cmd.exe. Off Windows the resolver hands the argv back unchanged."""
    cmd = ["/usr/local/bin/claude", "-p", "<live-app-state>"]
    assert agent_engine._launch_argv(cmd) == cmd
    seen = []
    monkeypatch.setattr(_platform, "cli_argv", lambda argv: seen.append(argv) or ["node.exe", "cli.js", *argv[1:]])
    assert agent_engine._launch_argv(cmd) == ["node.exe", "cli.js", "-p", "<live-app-state>"]
    assert seen == [cmd]


# ------------------------------------------------------------ real Windows ---
@WINDOWS_ONLY
def test_a_browser_is_found_on_windows():
    """Edge ships with Windows 10/11, so the walk always ends on a real file."""
    found = browser_mod.found_chrome()
    assert found and os.path.isfile(found), list(browser_mod.chrome_candidates())
    assert _windows.chrome_major_version(found).isdigit(), os.listdir(os.path.dirname(found))


@WINDOWS_ONLY
def test_windows_has_a_shell_for_the_bot_terminal():
    shells = _windows.bot_shells()
    assert shells and all(os.path.isfile(s) for s in shells), shells


@WINDOWS_ONLY
def test_killing_a_launched_browser_takes_its_helpers(tmp_path):
    """`_stop_proc`'s last rung on Windows: kill_tree ends the browser and its child processes."""
    chrome = browser_mod.found_chrome()
    proc = subprocess.Popen([chrome, "--headless=new", "--remote-debugging-port=0", "--no-first-run",
                             f"--user-data-dir={tmp_path / 'profile'}", "about:blank"],
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            **_platform.detach_kwargs())
    try:
        active = tmp_path / "profile" / "DevToolsActivePort"
        deadline = time.monotonic() + 60
        while not active.exists() and time.monotonic() < deadline and proc.poll() is None:
            time.sleep(0.1)
        assert active.exists(), "the browser never came up"
        assert _platform.kill_tree(proc.pid) is True
        proc.wait(timeout=30)
    finally:
        if proc.poll() is None:
            proc.kill()


def test_botmcp_gets_utf8_mode_on_the_command_line_on_windows(tmp_path, monkeypatch):
    """The packaged Windows interpreter runs with -I, which ignores PYTHONUTF8."""
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    with open(agent_engine.write_mcp_config(str(tmp_path / "mcp.json"), "http://127.0.0.1:1", "b1", "tok"),
              encoding="utf-8") as f:
        server = next(iter(json.load(f)["mcpServers"].values()))
    assert server["args"][:2] == ["-X", "utf8"] and server["args"][2].endswith("botmcp.py")
    assert server["args"][3:] == ["http://127.0.0.1:1", "b1", "tok"]
    monkeypatch.setattr(_platform, "IS_WINDOWS", False)
    with open(agent_engine.write_mcp_config(str(tmp_path / "mcp.json"), "http://127.0.0.1:1", "b1", "tok"),
              encoding="utf-8") as f:
        server = next(iter(json.load(f)["mcpServers"].values()))
    assert server["args"][0].endswith("botmcp.py")


def _image_names():
    """Every running process's image name, lower-cased, with its pid (tasklist CSV)."""
    out = subprocess.run(["tasklist", "/FO", "CSV", "/NH"], capture_output=True, timeout=60).stdout.decode("utf-8", "replace")
    rows = [line.strip().strip('"').split('","') for line in out.splitlines() if line.strip()]
    return {int(r[1]): r[0].lower() for r in rows if len(r) > 1 and r[1].isdigit()}


@WINDOWS_ONLY
def test_stopping_a_bot_browser_leaves_no_browser_process_behind(tmp_path):
    """The real stop path (`BrowserProcess.stop`) on a real launched browser: neither the browser nor
    any process it started may outlive it (Windows CI used to end with orphaned msedge processes)."""
    from fused_render.sysmon import windows as sysmon_windows
    proc = browser_mod.BrowserProcess(str(tmp_path / "data"), str(tmp_path / "cache"))
    try:
        sess = proc.start()
        pid = sess["pid"]
        deadline = time.monotonic() + 30
        tree = {}
        while not tree and time.monotonic() < deadline:  # the helpers appear a moment after the port does
            tree = sysmon_windows.descendants(pid)
            time.sleep(0.2)
        mine = {pid, *tree}
        assert len(mine) > 1, "the browser started no helper processes?"
    finally:
        proc.stop(seal=False)
    image = os.path.basename(browser_mod.found_chrome()).lower()
    deadline = time.monotonic() + 30
    left = mine
    while time.monotonic() < deadline:
        names = _image_names()
        left = {p for p in mine if names.get(p) == image}
        if not left:
            break
        time.sleep(0.25)
    assert not left, f"browser processes survived stop(): {sorted(left)}"
    assert proc.session() is None or not proc.alive()
