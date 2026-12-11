"""The agent harnesses on Windows, driven on Linux with the OS injected:
where each CLI is looked for, the hook entries Claude Code is handed, the
"continue in terminal" line, the registry PATH, the installers, the gh asset,
the ConPTY child behind `opencode auth login`, and the terminal's shells.
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import subprocess
import sys
import zipfile

import pytest

from fused_render import (
    _platform,
    _win32_pty_child,
    claude_health,
    codex_health,
    copilot_health,
    cursor_health,
    cursor_install,
    gemini_health,
    github_setup,
    login_path,
    opencode_health,
    opencode_login,
    shell_integration,
    terminal_profiles,
)
from fused_render.agent_backends import base as backends_base
from fused_render.agent_backends import cursor as cursor_backend


def _load_agent():
    path = os.path.join("fused_render", "claude_agent", "agent.py")
    spec = importlib.util.spec_from_file_location("claude_agent_windows", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture()
def agent(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    mod = _load_agent()
    runs = tmp_path / "runs"
    runs.mkdir()
    monkeypatch.setattr(mod, "RUNS", str(runs))
    monkeypatch.setattr(mod, "_claude_bin", lambda: "/bin/claude")
    return mod


@pytest.fixture()
def windows(agent, monkeypatch):
    """The agent module as it behaves on Windows. It reads `IS_WINDOWS` off
    the `platutil` module it imported, which is also the global platutil's
    own functions read (the skill's "patching trap")."""
    monkeypatch.setattr(agent._platform, "IS_WINDOWS", True)
    return agent


@pytest.fixture()
def posix(monkeypatch):
    """The seam as it behaves off Windows, whatever OS runs the suite: the
    "elsewhere" half of a test must not read the host. Both copies of the flag
    are pinned (the skill's "patching trap"); the agent module's own platutil
    is pinned by `posix_agent`."""
    monkeypatch.setattr(_platform, "IS_WINDOWS", False)
    monkeypatch.setattr(_platform._mod, "IS_WINDOWS", False)


@pytest.fixture()
def posix_agent(agent, monkeypatch):
    monkeypatch.setattr(agent._platform, "IS_WINDOWS", False)
    return agent


# --- where the CLIs are looked for ----------------------------------------------

def test_the_agents_windows_candidates_are_the_health_modules(agent):
    table = agent._WINDOWS_CLI_CANDIDATES
    assert table["claude"] == claude_health.WINDOWS_CANDIDATES
    assert table["codex"] == codex_health.WINDOWS_CANDIDATES
    assert table["copilot"] == copilot_health.WINDOWS_CANDIDATES
    assert table["gemini"] == gemini_health.WINDOWS_CANDIDATES
    assert table["opencode"] == opencode_health.WINDOWS_CANDIDATES
    assert table["cursor"] == cursor_health.WINDOWS_CANDIDATES
    assert table["gh"] == github_setup.WINDOWS_CANDIDATES


def test_a_real_exe_is_looked_for_before_an_npm_launcher(agent):
    for name in ("claude", "copilot", "opencode"):
        kinds = [c.rsplit(".", 1)[-1] for c in agent._WINDOWS_CLI_CANDIDATES[name]]
        assert kinds.index("exe") < kinds.index("cmd"), name


def test_candidates_follow_the_platform(posix_agent, monkeypatch):
    agent = posix_agent
    assert agent._cli_candidates("claude", agent._POSIX_CANDIDATES) == agent._POSIX_CANDIDATES
    monkeypatch.setattr(agent._platform, "IS_WINDOWS", True)
    assert agent._cli_candidates("claude", agent._POSIX_CANDIDATES) == (
        agent._WINDOWS_CLI_CANDIDATES["claude"])


def test_claude_is_found_in_a_windows_install_dir(tmp_path, monkeypatch):
    agent = _load_agent()
    exe = tmp_path / ".local" / "bin" / "claude.exe"
    exe.parent.mkdir(parents=True)
    exe.write_bytes(b"MZ")
    monkeypatch.setattr(agent._platform, "IS_WINDOWS", True)
    monkeypatch.delenv("FUSED_RENDER_CLAUDE_BIN", raising=False)
    monkeypatch.setattr(agent.shutil, "which", lambda name, **kw: None)
    monkeypatch.setitem(agent._WINDOWS_CLI_CANDIDATES, "claude",
                        (str(exe), r"%APPDATA%\npm\claude.cmd"))
    assert agent._claude_bin() == str(exe)


@pytest.mark.parametrize("alias", [
    lambda agent: agent._cursor_agent_alias,
    lambda agent: cursor_health.agent_alias,
])
def test_cursors_agent_name_is_trusted_only_in_cursors_own_folder(agent, alias):
    find = alias(agent)
    ours = r"C:\Users\me\AppData\Local\cursor-agent\agent.cmd"
    assert find(which=lambda n: ours, is_windows=True) == ours
    assert find(which=lambda n: ours.replace("\\", "/"), is_windows=True)
    for other in (r"C:\tools\agent.exe", r"C:\Users\me\cursor-agent-old\agent.cmd", None):
        assert not find(which=lambda n, other=other: other, is_windows=True)
    # Never off Windows, where the installer's `agent` alias stays unused.
    assert not find(which=lambda n: ours, is_windows=False)


def test_cursor_install_runs_the_powershell_installer_on_windows(posix, monkeypatch):
    posix_argv, posix_display = cursor_install.install_argv()
    assert posix_argv[:2] == ["bash", "-c"] and "win32" not in posix_display
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    argv, display = cursor_install.install_argv()
    assert display == cursor_health.INSTALL_COMMAND_WINDOWS
    assert argv[0] == "powershell" and argv[-1] == display and "-Command" in argv
    assert "cursor.com/install?win32=true" in display


def test_cursor_install_method_reads_a_windows_path(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    path = r"C:\Users\Me\AppData\Local\cursor-agent\cursor-agent.cmd"
    assert cursor_health.install_method(path) == "installer"


# --- spawn env and flags --------------------------------------------------------

def test_the_spawn_path_adds_registry_and_install_dirs(agent):
    got = agent._windows_spawn_path(
        r"C:\Windows;C:\Program Files\nodejs",
        registry=[r"c:\program files\nodejs\\", r"C:\Users\me\AppData\Roaming\npm"])
    parts = got.split(";")
    assert parts[:3] == [r"C:\Windows", r"C:\Program Files\nodejs",
                         r"C:\Users\me\AppData\Roaming\npm"]
    assert len(parts) == len({p.lower().rstrip("\\") for p in parts})


def test_detach_and_host_spawn_keep_their_posix_shape(agent):
    # Both are built once, at import, for the OS the module really runs on.
    if sys.platform == "win32":
        flags = agent._DETACH["creationflags"]
        assert set(agent._DETACH) == {"creationflags"}
        assert flags & _platform._mod.CREATE_NO_WINDOW
        assert flags & _platform._mod.CREATE_NEW_PROCESS_GROUP
        assert agent._HOST_SPAWN == agent._DETACH
    else:
        assert agent._DETACH == {"start_new_session": True}
        assert agent._HOST_SPAWN == {"close_fds": False}


def test_cli_argv_reaches_the_seam_with_the_childs_path(agent, monkeypatch):
    seen = {}
    monkeypatch.setattr(agent._platform, "cli_argv",
                        lambda argv, path=None: seen.update(argv=argv, path=path) or argv)
    assert agent._cli_argv(["codex", "app-server"], {"PATH": "/x"}) == ["codex", "app-server"]
    assert seen == {"argv": ["codex", "app-server"], "path": "/x"}


# --- hooks Claude Code runs -----------------------------------------------------

def _argv(agent, tmp_path, **kw):
    (tmp_path / "rd" / "perm").mkdir(parents=True, exist_ok=True)
    args = dict(run_dir=str(tmp_path / "rd"), pane=False, cli_mode=None,
                session_id="chat1", model="", effort="", extra_read_dirs=[],
                file=str(tmp_path / "f"))
    args.update(kw)
    return agent._claude_argv(**args)


def _settings(argv):
    assert argv.count("--settings") == 1
    return json.loads(argv[argv.index("--settings") + 1])


def _all_hooks(settings):
    return [hook for groups in settings.get("hooks", {}).values()
            for group in groups for hook in group["hooks"]]


def test_posix_hooks_are_still_shell_strings(posix_agent, tmp_path):
    agent = posix_agent
    breakout, allow_once = _settings(_argv(agent, tmp_path, breakout=True))["hooks"]["PreToolUse"]
    assert breakout["hooks"][0]["command"].startswith("sh -c ")
    assert breakout["hooks"][0]["command"].endswith("|| exit 2'")
    assert allow_once["hooks"][0]["command"].startswith("[ -s ")
    for hook in breakout["hooks"] + allow_once["hooks"]:
        assert set(hook) == {"type", "command", "timeout"}


def test_windows_hooks_are_exec_form_with_no_shell_syntax(windows, tmp_path):
    settings = _settings(_argv(windows, tmp_path, breakout=True))
    breakout, allow_once = settings["hooks"]["PreToolUse"]
    (hook,) = breakout["hooks"]
    assert hook["command"] == windows._stable_python()
    assert "-I" in hook["args"] and hook["args"][-1].startswith("--breakout-hook=")
    # Fail closed without `|| exit 2`: the CLI blocks when the hook cannot run.
    assert hook["onFailure"] == "block" and hook["timeout"] == 10
    (once,) = allow_once["hooks"]
    assert once["args"][-1].startswith("--allow-once-hook=") and "onFailure" not in once
    for h in _all_hooks(settings):
        assert isinstance(h["args"], list)
        assert not any(tok in h["command"] for tok in ("||", "&&", ";", '"', "sh -c"))


def test_windows_canvas_hooks_are_exec_form(windows, tmp_path, monkeypatch):
    monkeypatch.setattr(windows, "_in_synced_clone", lambda f: True)
    settings = _settings(_argv(windows, tmp_path))
    events = {name: groups[0]["hooks"][0] for name, groups in settings["hooks"].items()}
    assert {"PreToolUse", "PostToolUse", "Stop", "UserPromptSubmit"} <= set(events)
    assert [events[n]["args"][-1] for n in ("PreToolUse", "PostToolUse", "Stop",
                                            "UserPromptSubmit")] == ["pre", "post", "stop", "start"]
    assert all(h["timeout"] == 5 and "args" in h for h in _all_hooks(settings))


# --- the line typed into the user's terminal --------------------------------------

def test_terminal_command_is_spelled_for_the_shell(posix_agent, tmp_path, monkeypatch):
    agent = posix_agent
    target = tmp_path / "my proj"
    target.mkdir()
    monkeypatch.setenv("FUSED_RENDER_FUSED_CLI_DIR", "/opt/fused bin")
    monkeypatch.setattr(agent, "_plugin_argv", lambda target=None: [])
    monkeypatch.setattr(agent.shutil, "which", lambda name, **kw: "/usr/bin/" + name)
    posix = agent._terminal_command(str(target))["command"]
    assert posix.startswith("cd ") and " && PATH='/opt/fused bin':$PATH claude" in posix

    for shell in ("powershell", r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
                  "pwsh"):
        line = agent._terminal_command(str(target), shell=shell)["command"]
        assert line.startswith("Set-Location -LiteralPath '")
        assert "&&" not in line and "PATH=" not in line.replace("$env:PATH =", "")
        assert line.endswith("claude }")
    cmd = agent._terminal_command(str(target), shell="cmd.exe")["command"]
    assert cmd.startswith('cd /d "') and cmd.endswith("&& claude")
    assert 'set "PATH=/opt/fused bin;%PATH%"' in cmd


def test_terminal_command_defaults_to_the_app_terminals_shell(agent, tmp_path, monkeypatch):
    monkeypatch.delenv("FUSED_RENDER_FUSED_CLI_DIR", raising=False)
    monkeypatch.setattr(agent, "_plugin_argv", lambda target=None: [])
    monkeypatch.setattr(agent._platform, "default_shell_kind", lambda: "powershell")
    line = agent._terminal_command(str(tmp_path), backend="cursor")["command"]
    assert line.startswith("Set-Location") and "cursor-agent" in line


def test_backend_resume_lines_use_the_same_helper(posix):
    assert cursor_backend._terminal_resume("/a b", "s1") == "cd '/a b' && cursor-agent --resume s1"
    assert backends_base.terminal_line(["codex", "resume", "s1"], r"C:\p q", "powershell") == (
        r"Set-Location -LiteralPath 'C:\p q'; if ($?) { codex resume s1 }")
    assert backends_base.terminal_line(["gemini"], r"C:\p", "cmd") == r'cd /d "C:\p" && gemini'


# --- registry PATH --------------------------------------------------------------

class _Reg:
    HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE = "HKCU", "HKLM"

    def __init__(self, user):
        self.user = user

    class _Key:
        def __init__(self, value):
            self.value = value

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def OpenKey(self, root, sub):
        if root != "HKCU":
            raise OSError("absent")
        return self._Key(self.user)

    def QueryValueEx(self, key, name):
        return key.value, 1


def test_login_path_refresh_merges_the_registry_path(monkeypatch):
    monkeypatch.setenv("PATH", r"C:\Windows")
    added = login_path.refresh(winreg=_Reg(r"C:\Users\me\AppData\Roaming\npm;C:\Windows"))
    assert added == [r"C:\Users\me\AppData\Roaming\npm"]
    assert os.environ["PATH"] == r"C:\Windows;C:\Users\me\AppData\Roaming\npm"


def test_login_path_refresh_does_nothing_off_windows(posix, monkeypatch):
    monkeypatch.setenv("PATH", "/usr/bin")
    assert login_path.refresh() == []
    assert os.environ["PATH"] == "/usr/bin"


def test_login_path_start_reads_the_registry_instead_of_a_login_shell(monkeypatch):
    calls = []
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setattr(login_path, "refresh", lambda: calls.append("refresh") or [])
    monkeypatch.setattr(login_path, "_user_shell",
                        lambda: pytest.fail("no login shell is asked on Windows"))
    monkeypatch.delenv(login_path.OPT_OUT_ENV, raising=False)
    login_path._reset_for_tests()
    try:
        login_path.start()
        assert calls == ["refresh"] and login_path.wait(0.0)
    finally:
        login_path._reset_for_tests()


# --- gh on Windows --------------------------------------------------------------

def test_gh_windows_asset_names():
    assert github_setup._target_os("win32") == "windows"
    assert github_setup._target_os("darwin") == "macOS"
    assert github_setup._target_os("linux") == "linux"
    assert github_setup._asset_name("windows", "amd64", "2.100.0") == "gh_2.100.0_windows_amd64.zip"
    assert github_setup._member_for("windows", "amd64", "2.100.0") == "bin/gh.exe"
    assert github_setup._binary_name("windows") == "gh.exe"
    assert github_setup._binary_name("linux") == "gh"


@pytest.mark.parametrize("layout", ["bin/gh.exe", "gh_2.100.0_windows_amd64/bin/gh.exe"])
def test_gh_unpack_finds_the_windows_binary_in_either_layout(tmp_path, layout):
    archive = tmp_path / "gh.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("LICENSE", "x")
        zf.writestr(layout, b"MZ-gh")
    dest = tmp_path / "out" / "gh.exe"
    github_setup._unpack(str(archive), github_setup._member_for("windows", "amd64", "2.100.0"),
                         str(dest))
    assert dest.read_bytes() == b"MZ-gh"


def test_gh_unpack_refuses_an_archive_without_the_binary(tmp_path):
    archive = tmp_path / "gh.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("LICENSE", "x")
    with pytest.raises(github_setup.InstallError):
        github_setup._unpack(str(archive), "bin/gh.exe", str(tmp_path / "gh.exe"))


def test_gh_candidates_follow_the_platform(posix, monkeypatch):
    assert github_setup.candidates()[1:] == github_setup.POSIX_CANDIDATES
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    got = github_setup.candidates()
    assert got[0].endswith("gh.exe") and got[1:] == github_setup.WINDOWS_CANDIDATES


# --- the ConPTY child behind `opencode auth login` ------------------------------

class _FakeConsole:
    """What pywinpty's PtyProcess gives: str reads, EOFError at the end."""

    def __init__(self, chunks, exit_code=0):
        self.chunks = list(chunks)
        self.exitstatus = None
        self._exit_code = exit_code
        self.pid = 4242
        self.terminated = []
        self.written = []
        self.closed = False

    def read(self, size):
        if not self.chunks:
            self.exitstatus = self._exit_code
            raise EOFError("closed")
        return self.chunks.pop(0)

    def write(self, text):
        self.written.append(text)

    def isalive(self):
        return self.exitstatus is None

    def terminate(self, force=False):
        self.terminated.append(force)
        self.exitstatus = 1

    def close(self, force=False):
        self.closed = True


def test_pty_child_reads_bytes_and_skips_idle_ticks(monkeypatch):
    monkeypatch.setattr(_win32_pty_child, "_POLL_S", 0)
    console = _FakeConsole(["", "0011Ignore", "Select a provider\r\n", "0011Ignoreé"])
    seen = {}

    def spawner(argv, cwd=None, env=None, dimensions=None):
        seen.update(argv=argv, env=env, dimensions=dimensions)
        return console

    child = _win32_pty_child.spawn(["node.exe", "x.js"], {"A": "1"}, spawner=spawner)
    assert seen == {"argv": ["node.exe", "x.js"], "env": {"A": "1"}, "dimensions": (30, 120)}
    assert child.pid == 4242 and child.stdin is None and child.stdout is None
    assert child.read() == b"Select a provider\r\n"
    assert child.read() == "é".encode("utf-8")
    assert child.read() == b""            # drained and exited
    assert child.wait(1) == 0 and child.poll() == 0


def test_pty_child_wait_times_out_and_kill_ends_it(monkeypatch):
    monkeypatch.setattr(_win32_pty_child, "_POLL_S", 0)
    console = _FakeConsole(["x"])
    child = _win32_pty_child.PtyChild(console)
    with pytest.raises(subprocess.TimeoutExpired):
        child.wait(0)
    child.terminate()
    child.kill()
    assert console.terminated == [False, True]
    assert child.wait(1) == 1
    child.write("1\r")
    child.close()
    assert console.written == ["1\r"] and console.closed


def test_a_spawn_failure_is_an_oserror():
    def boom(*a, **kw):
        raise RuntimeError("winpty: no such file")
    with pytest.raises(OSError):
        _win32_pty_child.spawn(["x"], {}, spawner=boom)


def test_opencode_login_drains_a_console_child(monkeypatch):
    monkeypatch.setattr(_win32_pty_child, "_POLL_S", 0)
    console = _FakeConsole(["Select a provider\r\nEnter ", "your API key\r\nInvalid key\r\n"],
                           exit_code=1)
    child = _win32_pty_child.PtyChild(console)
    login = opencode_login._Login(
        proc=child, started_at=0.0,
        tail=__import__("collections").deque(maxlen=40), master_fd=None)
    opencode_login._run(login)
    assert login.settled.is_set() and login.outcome == 1
    assert login.error == "Invalid key"     # the prompt line is skipped
    assert console.closed


def test_opencode_login_uses_the_console_on_windows(monkeypatch):
    made = {}
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setitem(__import__("sys").modules, "pty", None)   # import pty -> ImportError
    monkeypatch.setattr(_win32_pty_child, "available", lambda: True)
    monkeypatch.setattr(_win32_pty_child, "spawn",
                        lambda argv, env: made.update(argv=argv, env=env) or "child")
    monkeypatch.setattr(_platform, "cli_argv", lambda argv, **kw: ["node.exe", "oc.js", *argv[1:]])
    proc, master = opencode_login._spawn(r"C:\npm\opencode.cmd")
    assert (proc, master) == ("child", None)
    assert made["argv"] == ["node.exe", "oc.js", "auth", "login"]
    assert made["env"]["TERM"]


# --- terminal shells ------------------------------------------------------------

def test_git_bash_is_found_beside_git_and_never_from_where_bash():
    files = {r"C:\Program Files\Git\bin\bash.exe"}
    asked = []

    def which(name):
        asked.append(name)
        return r"C:\Program Files\Git\cmd\git.exe" if name == "git" else r"C:\Windows\System32\bash.exe"

    assert terminal_profiles.git_bash(which=which, isfile=files.__contains__) == (
        r"C:\Program Files\Git\bin\bash.exe")
    assert asked == ["git"]
    assert terminal_profiles.git_bash(which=lambda n: None, isfile=lambda p: False) is None
    found = terminal_profiles.git_bash(
        which=lambda n: None, isfile=lambda p: p == r"D:\Apps\Git\bin\bash.exe",
        expandvars=lambda s: s.replace("%ProgramFiles%", r"D:\Apps"))
    assert found == r"D:\Apps\Git\bin\bash.exe"


def test_windows_profiles_list_git_bash_only_when_installed():
    env = {"ComSpec": r"C:\Windows\System32\cmd.exe"}
    which = lambda n: {"pwsh": r"C:\ps7\pwsh.exe", "powershell": r"C:\ps5\powershell.exe"}.get(n)  # noqa: E731
    rows = terminal_profiles.windows_profiles(which=which, env=env, isfile=lambda p: False)
    assert [r["id"] for r in rows] == ["pwsh", "powershell", "cmd"]
    which_git = lambda n: r"C:\Git\cmd\git.exe" if n == "git" else which(n)  # noqa: E731
    rows = terminal_profiles.windows_profiles(
        which=which_git, env=env, isfile=lambda p: p == r"C:\Git\bin\bash.exe")
    assert rows[-1] == {"id": "git-bash", "label": "Git Bash", "shell": r"C:\Git\bin\bash.exe"}


def test_the_shell_override_goes_first():
    env = {"ComSpec": "cmd.exe", terminal_profiles.SHELL_ENV: "git-bash"}
    which = lambda n: {"git": r"C:\Git\cmd\git.exe", "pwsh": "pwsh.exe"}.get(n)  # noqa: E731
    shells = terminal_profiles._windows_shells(
        which=which, env=env, isfile=lambda p: p == r"C:\Git\bin\bash.exe")
    assert shells == (r"C:\Git\bin\bash.exe", "pwsh.exe", None, "cmd.exe")
    env[terminal_profiles.SHELL_ENV] = "cmd"
    assert terminal_profiles._windows_shells(which=which, env=env)[0] == "cmd.exe"
    env[terminal_profiles.SHELL_ENV] = r"D:\nu\nu.exe"
    assert terminal_profiles._windows_shells(which=which, env=env)[0] == r"D:\nu\nu.exe"


def test_git_bash_profile_is_a_login_shell_that_stays_in_the_cwd(tmp_path, monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setattr(_platform._mod, "IS_WINDOWS", True)   # merge_env upper-cases
    monkeypatch.setattr(terminal_profiles, "executable", lambda p: True)
    monkeypatch.setenv("Path", "x")
    bash = r"C:\Program Files\Git\bin\bash.exe"
    profile = terminal_profiles.resolve_profile(cwd=str(tmp_path), shells=(bash,))
    assert profile.argv == [bash, "--login", "-i"]
    assert profile.env["CHERE_INVOKING"] == "1" and profile.env["MSYSTEM"] == "MINGW64"
    assert all(k == k.upper() for k in profile.env)       # one spelling per name
    integrated = shell_integration.integrate(profile)
    assert "--init-file" in integrated.argv and "--login" not in integrated.argv
    assert integrated.env["FUSED_SHELL_LOGIN"] == "1"


def test_config_reports_the_terminal_shell_kind():
    assert _platform.default_shell_kind(platform="linux") == "posix"
    assert _platform.default_shell_kind(platform="win32", which=lambda n: None, env={}) == "cmd"
    with io.open(os.path.join("fused_render", "server", "routers", "config.py"),
                 encoding="utf-8") as fh:
        assert '"terminal_shell": _platform.default_shell_kind()' in fh.read()


# --- what the windows-latest probe measured -------------------------------------

def test_powershell_installers_never_inherit_psmodulepath(monkeypatch):
    """Claude's install.ps1 failed on a real runner (`Get-FileHash is not
    recognized`) because powershell.exe inherited pwsh 7's PSModulePath."""
    from fused_render import claude_install, copilot_install

    monkeypatch.setenv("PSModulePath", r"C:\Program Files\PowerShell\7\Modules")
    monkeypatch.setattr(_platform._mod, "IS_WINDOWS", True)
    seen = []

    class Stop(Exception):
        pass

    def popen(argv, **kw):
        seen.append(kw["env"])
        raise OSError("stop here")

    for mod in (claude_install, copilot_install, cursor_install):
        monkeypatch.setattr(mod.subprocess, "Popen", popen)
        monkeypatch.setattr(mod, "_publish", lambda **kw: None)
        mod._run("install", ["powershell", "-Command", "x"], "x")
    assert len(seen) == 3
    for env in seen:
        assert not [k for k in env if k.upper() == "PSMODULEPATH"]
        assert env.get("PATH")


def test_windows_powershell_terminal_drops_psmodulepath_but_pwsh_keeps_it(monkeypatch, tmp_path):
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setattr(_platform._mod, "IS_WINDOWS", True)
    monkeypatch.setattr(terminal_profiles, "executable", lambda p: True)
    monkeypatch.setenv("PSModulePath", "pwsh-modules")
    old = terminal_profiles.resolve_profile(
        cwd=str(tmp_path), shells=(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",))
    assert "PSMODULEPATH" not in old.env and old.argv[-1] == "-NoLogo"
    new = terminal_profiles.resolve_profile(
        cwd=str(tmp_path), shells=(r"C:\Program Files\PowerShell\7\pwsh.exe",))
    assert new.env["PSMODULEPATH"] == "pwsh-modules"


def test_claude_on_windows_needs_the_release_with_exec_form_hooks(monkeypatch):
    assert claude_health.min_version(is_windows=False) == claude_health.MIN_VERSION == "2.0.0"
    floor = claude_health.min_version(is_windows=True)
    assert floor == "2.1.295"            # hook `args` is 2.1.139, `onFailure` 2.1.295
    assert claude_health.is_outdated("2.1.294 (Claude Code)", floor)
    assert claude_health.is_outdated("2.1.138", floor)
    assert not claude_health.is_outdated("2.1.295", floor)
    assert not claude_health.is_outdated("2.1.332 (Claude Code)", floor)
    assert not claude_health.is_outdated("2.1.138")          # fine everywhere else
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    assert claude_health.min_version() == floor


def test_health_reports_an_old_claude_as_outdated_on_windows(posix, monkeypatch):
    monkeypatch.setattr(claude_health, "resolve", lambda allow_shell=True: ("/x/claude", "path"))
    monkeypatch.setattr(claude_health, "executable", lambda p: True)
    monkeypatch.setattr(claude_health, "probe_version", lambda p: "2.1.200 (Claude Code)")
    monkeypatch.setattr(claude_health, "signed_in", lambda p=None: True)
    monkeypatch.setattr(claude_health, "_auth_status", lambda p: None)
    monkeypatch.setattr(claude_health, "_doctor", lambda p: None)
    assert claude_health._measure(allow_shell=False)["outdated"] is False
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    data = claude_health._measure(allow_shell=False)
    assert data["outdated"] is True and data["min_version"] == "2.1.295"


class _IdleConsole:
    """pywinpty as measured: the read never reports the exit by itself. With
    a socket timeout each read ends in TimeoutError; without one an idle read
    returns '' at once."""

    def __init__(self, with_socket):
        self.reads = 0
        self.alive = True
        self.timeouts = []
        if with_socket:
            self.fileobj = self

    def settimeout(self, seconds):
        self.timeouts.append(seconds)

    def read(self, size):
        self.reads += 1
        if self.reads == 2:
            return "0011Ignorehello"
        if self.reads == 4:
            self.alive = False            # the program exits; no EOF follows
        if hasattr(self, "fileobj"):
            raise TimeoutError("timed out")
        return ""

    def isalive(self):
        return self.alive


@pytest.mark.parametrize("with_socket", [True, False])
def test_read_console_neither_spins_nor_waits_for_ever(with_socket, monkeypatch):
    naps = []
    monkeypatch.setattr(_win32_pty_child.time, "sleep", naps.append)
    console = _IdleConsole(with_socket)
    assert _win32_pty_child.read_console(console, poll_s=0.2) == "hello"
    # The program then exits without the read ever saying so: a few more
    # bounded reads and the console is reported finished.
    assert _win32_pty_child.read_console(console, poll_s=0.2) is None
    assert console.reads <= 4 + _win32_pty_child._DRAIN_READS
    if with_socket:
        assert console.timeouts and set(console.timeouts) == {0.2} and naps == []
    else:
        assert naps and all(n > 0 for n in naps)     # every empty tick sleeps


def test_the_command_log_tab_has_a_capability_row():
    from fused_render import capabilities
    assert capabilities.supported("claude_command_log", "linux")
    assert not capabilities.supported("claude_command_log", "win32")


def test_the_copilot_winget_folder_is_a_candidate():
    assert r"%LOCALAPPDATA%\GitHubCopilotCLI\copilot.exe" in copilot_health.WINDOWS_CANDIDATES


def test_a_long_appended_prompt_rides_in_a_file_on_windows_only(agent, tmp_path):
    short, long = "s" * 3000, "é" + "x" * 20000
    for is_windows in (False, True):
        assert agent._append_prompt_argv(str(tmp_path), short, is_windows) == [
            "--append-system-prompt", short]
    assert agent._append_prompt_argv(str(tmp_path), long, False) == [
        "--append-system-prompt", long]
    flag, path = agent._append_prompt_argv(str(tmp_path), long, True)
    assert flag == "--append-system-prompt-file"
    with open(path, encoding="utf-8") as fh:
        assert fh.read() == long


def test_claudes_usual_command_line_is_far_from_the_windows_limit(windows, tmp_path):
    argv = _argv(windows, tmp_path, breakout=True, pane=True)
    assert len(subprocess.list2cmdline(argv)) < _platform._mod.WIN_COMMAND_LINE_MAX // 3
    _platform.check_command_line(argv, platform="win32")
