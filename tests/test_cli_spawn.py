"""Spawning the agent CLIs on Windows without cmd.exe (platutil's appended
half): launcher-script resolution, child env, registry PATH, spawn flags,
per-shell command lines and Claude Code hook entries.

Everything Windows-specific takes its OS as an argument, so these run on
Linux. The tests at the bottom marked `skipif(sys.platform != "win32")` do the
same work for real on the `test-python-windows` lane.
"""
from __future__ import annotations

import json
import ntpath
import os
import shutil
import subprocess
import sys

import pytest

from fused_render import _platform
from tests._cli_shim import NPM_CMD_TEMPLATE, make_shim

WIN = "win32"
NPM = r"C:\Users\me\AppData\Roaming\npm"

# --- real-world launcher texts ------------------------------------------------

#: npm's cmd-shim 6+ output (npm 7 and later), here for `@openai/codex`.
NPM_CMD_NEW = (
    "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n"
    ":start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\n"
    'IF EXIST "%dp0%\\node.exe" (\r\n'
    '  SET "_prog=%dp0%\\node.exe"\r\n'
    ") ELSE (\r\n"
    '  SET "_prog=node"\r\n'
    "  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n"
    ")\r\n\r\n"
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  '
    '"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n'
)

#: The older cmd-shim layout (npm 6 and before), here for Gemini.
NPM_CMD_OLD = (
    '@IF EXIST "%~dp0\\node.exe" (\r\n'
    '  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*\r\n'
    ") ELSE (\r\n"
    "  @SETLOCAL\r\n"
    "  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n"
    '  node  "%~dp0\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*\r\n'
    ")\r\n"
)

#: pnpm's global shim: a NODE_PATH preamble, then the old layout.
PNPM_CMD = (
    "@SETLOCAL\r\n"
    "@IF NOT DEFINED NODE_PATH (\r\n"
    '  @SET "NODE_PATH=C:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\node_modules"\r\n'
    ") ELSE (\r\n"
    '  @SET "NODE_PATH=C:\\Users\\me\\AppData\\Local\\pnpm\\global\\5\\node_modules;%NODE_PATH%"\r\n'
    ")\r\n"
    '@IF EXIST "%~dp0\\node.exe" (\r\n'
    '  "%~dp0\\node.exe"  "%~dp0\\global\\5\\node_modules\\opencode-ai\\bin\\opencode" %*\r\n'
    ") ELSE (\r\n"
    "  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n"
    '  node  "%~dp0\\global\\5\\node_modules\\opencode-ai\\bin\\opencode" %*\r\n'
    ")\r\n"
)

#: cmd-shim for a package whose `bin` is a native executable (no interpreter).
NPM_CMD_NATIVE = (
    "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n"
    ":start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\n"
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & '
    '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n'
)

#: npm's `.ps1` twin of the new layout.
NPM_PS1 = (
    "#!/usr/bin/env pwsh\n"
    "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n\n"
    '$exe=""\n'
    'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {\n  $exe=".exe"\n}\n'
    "$ret=0\n"
    'if (Test-Path "$basedir/node$exe") {\n'
    "  if ($MyInvocation.ExpectingInput) {\n"
    '    $input | & "$basedir/node$exe"  "$basedir/node_modules/@github/copilot/npm-loader.js" $args\n'
    "  } else {\n"
    '    & "$basedir/node$exe"  "$basedir/node_modules/@github/copilot/npm-loader.js" $args\n'
    "  }\n  $ret=$LASTEXITCODE\n} else {\n"
    "  if ($MyInvocation.ExpectingInput) {\n"
    '    $input | & "node$exe"  "$basedir/node_modules/@github/copilot/npm-loader.js" $args\n'
    "  } else {\n"
    '    & "node$exe"  "$basedir/node_modules/@github/copilot/npm-loader.js" $args\n'
    "  }\n  $ret=$LASTEXITCODE\n}\nexit $ret\n"
)

#: npm's own `npm.cmd`: variables this resolver does not follow.
NPM_ITSELF = (
    ":: Created by npm, please don't edit manually.\r\n@ECHO OFF\r\n\r\nSETLOCAL\r\n\r\n"
    'SET "NODE_EXE=%~dp0\\node.exe"\r\n'
    'IF NOT EXIST "%NODE_EXE%" (\r\n  SET "NODE_EXE=node"\r\n)\r\n\r\n'
    'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n'
    '"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n'
)

#: Cursor's installer launcher (dist-package/cursor-agent.cmd, 2026.11.22),
#: after the installer prepended its promote hook.
CURSOR_CMD = (
    "@echo off\r\nrem cursor-agent-promote-staged\r\n"
    'if exist "%~dp0versions\\promote-staged.cmd" call "%~dp0versions\\promote-staged.cmd"\r\n'
    "if errorlevel 1 exit /b 1\r\n\r\n"
    "@echo off\r\nsetlocal enabledelayedexpansion\r\n"
    'set "CURSOR_INVOKED_AS=%~nx0"\r\n\r\n'
    'set "SCRIPT_DIR=%~dp0"\r\n'
    'if "%SCRIPT_DIR:~-1%"=="\\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"\r\n\r\n'
    "%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile "
    '-ExecutionPolicy Bypass -File "%SCRIPT_DIR%\\cursor-agent.ps1" %*\r\n'
)


class FakeFs:
    """A Windows filesystem as a dict: path -> text (None for a binary)."""

    def __init__(self, files: dict, on_path: dict | None = None) -> None:
        self.files = {ntpath.normcase(k): v for k, v in files.items()}
        self.on_path = on_path or {}

    def isfile(self, path: str) -> bool:
        return ntpath.normcase(path) in self.files

    def read_text(self, path: str) -> str:
        text = self.files.get(ntpath.normcase(path))
        if text is None:
            raise OSError(path)
        return text

    def which(self, name: str):
        return self.on_path.get(name)

    def listdir(self, path: str) -> list:
        prefix = ntpath.normcase(path).rstrip("\\") + "\\"
        names = {k[len(prefix):].split("\\", 1)[0] for k in self.files if k.startswith(prefix)}
        if not names:
            raise OSError(path)
        return sorted(names)

    @property
    def inject(self) -> dict:
        return dict(isfile=self.isfile, read_text=self.read_text,
                    which=self.which, listdir=self.listdir)


def _resolve(shim: str, fs: FakeFs):
    return _platform.resolve_cli_shim(shim, **fs.inject)


# --- the launcher resolver ----------------------------------------------------

def test_new_npm_shim_uses_the_node_beside_it_when_there_is_one():
    shim = NPM + r"\codex.cmd"
    fs = FakeFs({shim: NPM_CMD_NEW, NPM + r"\node.exe": None})
    assert _resolve(shim, fs) == [
        NPM + r"\node.exe", NPM + r"\node_modules\@openai\codex\bin\codex.js"]


def test_new_npm_shim_falls_back_to_node_on_path():
    shim = NPM + r"\codex.cmd"
    node = r"C:\Program Files\nodejs\node.exe"
    fs = FakeFs({shim: NPM_CMD_NEW}, on_path={"node": node})
    assert _resolve(shim, fs) == [
        node, NPM + r"\node_modules\@openai\codex\bin\codex.js"]


def test_old_npm_shim_and_pnpm_shim():
    node = r"C:\Program Files\nodejs\node.exe"
    gemini = NPM + r"\gemini.cmd"
    fs = FakeFs({gemini: NPM_CMD_OLD}, on_path={"node": node})
    assert _resolve(gemini, fs) == [
        node, NPM + r"\node_modules\@google\gemini-cli\dist\index.js"]
    pnpm = r"C:\Users\me\AppData\Local\pnpm"
    opencode = pnpm + r"\opencode.cmd"
    fs = FakeFs({opencode: PNPM_CMD}, on_path={"node": node})
    # The entry point has no extension: it is whatever the shim hands node.
    assert _resolve(opencode, fs) == [
        node, pnpm + r"\global\5\node_modules\opencode-ai\bin\opencode"]


def test_a_shim_for_a_native_binary_resolves_to_the_binary():
    shim = NPM + r"\claude.cmd"
    exe = NPM + r"\node_modules\@anthropic-ai\claude-code\bin\claude.exe"
    fs = FakeFs({shim: NPM_CMD_NATIVE, exe: None})
    assert _resolve(shim, fs) == [exe]


def test_ps1_shim():
    shim = NPM + r"\copilot.ps1"
    node = r"C:\Program Files\nodejs\node.exe"
    fs = FakeFs({shim: NPM_PS1}, on_path={"node.exe": node})
    assert _resolve(shim, fs) == [
        node, NPM + r"\node_modules\@github\copilot\npm-loader.js"]
    fs = FakeFs({shim: NPM_PS1, NPM + r"\node.exe": None})
    assert _resolve(shim, fs)[0] == NPM + r"\node.exe"


def test_an_extensionless_path_resolves_through_its_cmd_twin():
    fs = FakeFs({NPM + r"\codex.cmd": NPM_CMD_NEW, NPM + r"\node.exe": None})
    assert _resolve(NPM + r"\codex", fs)[0] == NPM + r"\node.exe"


def test_node_found_only_as_another_cmd_is_not_used():
    # nvm-windows style `node.cmd`: starting it would be cmd.exe again.
    shim = NPM + r"\codex.cmd"
    fs = FakeFs({shim: NPM_CMD_NEW}, on_path={"node": r"C:\x\node.cmd"})
    assert _resolve(shim, fs) is None


def test_an_exe_is_not_a_shim():
    assert _platform.resolve_cli_shim(r"C:\bin\claude.exe") is None
    assert _platform.cli_argv([r"C:\bin\claude.exe", "<x>"], platform=WIN) == [
        r"C:\bin\claude.exe", "<x>"]


def test_cursor_launcher_picks_the_newest_version_dir():
    root = r"C:\Users\me\AppData\Local\cursor-agent"
    files = {root + r"\cursor-agent.cmd": CURSOR_CMD, root + r"\agent.cmd": CURSOR_CMD}
    for version in ("2026.9.30-aaaaaaa", "2026.11.22-e9042b2", "2026.11.3-0f0f0f0",
                    "2026.11.22-e9042b2.previous"):
        files[root + "\\versions\\" + version + r"\node.exe"] = None
        files[root + "\\versions\\" + version + r"\index.js"] = "//"
    fs = FakeFs(files)
    newest = root + r"\versions\2026.11.22-e9042b2"
    for name in ("cursor-agent.cmd", "agent.cmd"):
        assert _resolve(root + "\\" + name, fs) == [
            newest + r"\node.exe", newest + r"\index.js"]


def test_cursor_launcher_prefers_node_beside_the_script():
    here = r"C:\cursor\versions\2026.11.22-e9042b2"
    fs = FakeFs({here + r"\cursor-agent.cmd": CURSOR_CMD,
                 here + r"\node.exe": None, here + r"\index.js": "//"})
    assert _resolve(here + r"\cursor-agent.cmd", fs) == [
        here + r"\node.exe", here + r"\index.js"]


# --- cli_argv -------------------------------------------------------------------

HAZARDS = ["<live-app-state>", "a > b", "x & y", "p | q", "100%", "%PATH%",
           'say "hi"', "caret ^ here", "bang!", "line\nbreak"]


def test_cli_argv_is_the_identity_off_windows():
    argv = ["/usr/local/bin/codex", "-c", "x=<y>"]
    assert _platform.cli_argv(argv, platform="linux") == argv
    assert _platform.cli_argv(argv, platform="darwin") == argv
    assert _platform.cli_argv(argv) == argv  # this (non-Windows) process


def test_cli_argv_swaps_the_launcher_and_keeps_every_argument():
    shim = NPM + r"\codex.cmd"
    fs = FakeFs({shim: NPM_CMD_NEW, NPM + r"\node.exe": None})
    args = ["app-server", "-c", 'model="o<3>"', *HAZARDS, "x" * 9000]
    got = _platform.cli_argv([shim, *args], platform=WIN, **fs.inject)
    assert got == [NPM + r"\node.exe",
                   NPM + r"\node_modules\@openai\codex\bin\codex.js", *args]


def test_an_unreadable_launcher_runs_only_with_inert_arguments():
    shim = r"C:\Program Files\nodejs\npm.cmd"
    fs = FakeFs({shim: NPM_ITSELF})
    inert = [shim, "install", "-g", "@openai/codex"]
    assert _platform.cli_argv(inert, platform=WIN, **fs.inject) == inert
    for hazard in HAZARDS:
        with pytest.raises(_platform.ShimError):
            _platform.cli_argv([shim, "run", hazard], platform=WIN, **fs.inject)
    with pytest.raises(_platform.ShimError):  # past cmd.exe's line limit
        _platform.cli_argv([shim, "x" * 9000], platform=WIN, **fs.inject)
    assert issubclass(_platform.ShimError, OSError)


def test_the_generated_test_shim_is_one_the_resolver_reads(tmp_path):
    """`tests/_cli_shim.make_shim`'s Windows layout is npm's, so product code
    resolves it: checked here with Windows paths on any OS."""
    text = NPM_CMD_TEMPLATE.format(prog=r"C:\Python312\python.exe", script="fake.py")
    shim = r"C:\t\fake.cmd"
    fs = FakeFs({shim: text, r"C:\Python312\python.exe": None})
    assert _resolve(shim, fs) == [r"C:\Python312\python.exe", r"C:\t\fake.py"]


# --- env ------------------------------------------------------------------------

def test_merge_env_never_carries_two_spellings_of_one_name_on_windows():
    merged = _platform.merge_env({"Path": r"C:\a", "Keep": "1"},
                                 {"PATH": r"C:\b", "drop": "x"},
                                 {"DROP": None}, platform=WIN)
    assert merged == {"PATH": r"C:\b", "KEEP": "1"}


def test_merge_env_is_case_sensitive_elsewhere():
    merged = _platform.merge_env({"Path": "a"}, {"PATH": "b"}, platform="linux")
    assert merged == {"Path": "a", "PATH": "b"}


class FakeWinreg:
    HKEY_CURRENT_USER = "HKCU"
    HKEY_LOCAL_MACHINE = "HKLM"

    def __init__(self, user=None, machine=None):
        self.values = {"HKCU": user, "HKLM": machine}

    class _Key:
        def __init__(self, value):
            self.value = value

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def OpenKey(self, root, sub):
        if self.values[root] is None:
            raise OSError("no such key")
        return self._Key(self.values[root])

    def QueryValueEx(self, key, name):
        assert name == "Path"
        return key.value, 2


def test_registry_path_reads_both_hives_and_expands():
    reg = FakeWinreg(user=r"%APPDATA%\npm;;C:\Tools ", machine='"C:\\Program Files\\nodejs"')
    got = _platform.registry_path(
        reg, expandvars=lambda s: s.replace("%APPDATA%", r"C:\Users\me\AppData\Roaming"))
    assert got == [r"C:\Users\me\AppData\Roaming\npm", r"C:\Tools",
                   r"C:\Program Files\nodejs"]


def test_registry_path_survives_a_missing_hive_and_is_empty_off_windows():
    assert _platform.registry_path(FakeWinreg(user=None, machine=r"C:\m")) == [r"C:\m"]
    assert _platform.registry_path(platform="linux") == []


def test_refresh_path_from_registry_appends_only_what_is_new():
    env = {"PATH": r"C:\Windows;C:\Program Files\nodejs\\"}
    reg = FakeWinreg(user=r"C:\Users\me\AppData\Roaming\npm",
                     machine=r"c:\program files\NODEJS;C:\Windows")
    added = _platform.refresh_path_from_registry(env, reg)
    assert added == [r"C:\Users\me\AppData\Roaming\npm"]
    assert env["PATH"] == (r"C:\Windows;C:\Program Files\nodejs\\"
                           r";C:\Users\me\AppData\Roaming\npm")
    assert _platform.refresh_path_from_registry(env, reg) == []


def test_refresh_path_from_registry_is_a_no_op_off_windows():
    env = {"PATH": "/usr/bin"}
    assert _platform.refresh_path_from_registry(env, platform="linux") == []
    assert env == {"PATH": "/usr/bin"}


# --- spawn flags ----------------------------------------------------------------

def test_no_window_kwargs():
    assert _platform.no_window_kwargs(platform="linux") == {}
    assert _platform.no_window_kwargs(platform="darwin", detach=True) == {
        "start_new_session": True}
    assert _platform.no_window_kwargs(platform=WIN) == {
        "creationflags": _platform._mod.CREATE_NO_WINDOW}
    assert _platform.no_window_kwargs(platform=WIN, detach=True) == {
        "creationflags": (_platform._mod.CREATE_NO_WINDOW
                          | _platform._mod.CREATE_NEW_PROCESS_GROUP)}


# --- command lines per shell ----------------------------------------------------

def test_shell_kind():
    kind = _platform.shell_kind
    assert kind(r"C:\Program Files\PowerShell\7\pwsh.exe") == "pwsh"
    assert kind(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe") == "powershell"
    assert kind(r"C:\Windows\System32\cmd.exe") == "cmd"
    assert kind(r"C:\Program Files\Git\bin\bash.exe") == "posix"
    assert kind("/bin/zsh") == "posix"
    assert kind("", platform=WIN) == "powershell"
    assert kind(None, platform="linux") == "posix"


def test_default_shell_kind_follows_the_terminal_profile_order():
    kind = _platform.default_shell_kind
    have = lambda *names: (lambda n: "x" if n in names else None)  # noqa: E731
    assert kind(platform="linux") == "posix"
    assert kind(platform=WIN, which=have("pwsh", "powershell"), env={}) == "pwsh"
    assert kind(platform=WIN, which=have("powershell"), env={}) == "powershell"
    assert kind(platform=WIN, which=have(), env={}) == "cmd"
    assert kind(platform=WIN, which=have("pwsh"),
                env={"FUSED_RENDER_TERMINAL_SHELL": r"C:\Git\bin\bash.exe"}) == "posix"


ARGV = ["claude", "--plugin-dir", r"C:\Users\J S\plug", "--resume", "it's"]


def test_posix_line_is_what_it_always_was():
    line = _platform.shell_command_line(
        ["claude", "--resume", "abc"], kind="posix", cwd="/tmp/my dir",
        path_prepend="/opt/fused bin")
    assert line == "cd '/tmp/my dir' && PATH='/opt/fused bin':$PATH claude --resume abc"
    assert _platform.shell_command_line(["x"], kind="posix") == "x"
    assert _platform.shell_command_line(kind="posix", cwd="/a") == "cd /a"


def test_git_bash_gets_an_msys_path_in_PATH():
    # Inside Git Bash `:` separates PATH entries, so `C:\\x` cannot be one.
    line = _platform.shell_command_line(
        ["claude"], kind="posix", cwd=r"C:\Users\J S\proj", path_prepend=r"C:\fused cli\bin")
    assert line == r"cd 'C:\Users\J S\proj' && PATH='/c/fused cli/bin':$PATH claude"


@pytest.mark.parametrize("kind", ["pwsh", "powershell"])
def test_powershell_line_has_no_andand_and_no_path_prefix(kind):
    line = _platform.shell_command_line(
        ARGV, kind=kind, cwd=r"C:\Users\J S\it's", path_prepend=r"C:\fused cli")
    assert line == (
        r"Set-Location -LiteralPath 'C:\Users\J S\it''s'; if ($?) { "
        r"$env:PATH = 'C:\fused cli;' + $env:PATH; "
        r"claude --plugin-dir 'C:\Users\J S\plug' --resume 'it''s' }")
    assert "&&" not in line and "PATH=C" not in line


def test_powershell_quoted_command_word_gets_the_call_operator():
    assert _platform.shell_join([r"C:\Program Files\x\claude.exe", "-p"], "pwsh") == (
        r"& 'C:\Program Files\x\claude.exe' -p")
    assert _platform.shell_join(["copilot", "--resume=abc-123"], "powershell") == (
        "copilot --resume=abc-123")
    # Never bare: PowerShell would read these as its own syntax.
    for odd in ("$HOME", "a;b", "@x", "a b", "(x)", "`t", ""):
        assert _platform.shell_quote(odd, "pwsh").startswith("'")


def test_cmd_line():
    line = _platform.shell_command_line(
        ["codex", "resume", "abc"], kind="cmd", cwd=r"D:\my proj",
        path_prepend=r"C:\fused cli")
    assert line == (r'cd /d "D:\my proj" && set "PATH=C:\fused cli;%PATH%" '
                    r"&& codex resume abc")
    assert _platform.shell_join([r"C:\a b\x.exe", "y z"], "cmd") == r'"C:\a b\x.exe" "y z"'


def test_an_unknown_shell_kind_is_an_error():
    with pytest.raises(ValueError):
        _platform.shell_command_line(["x"], kind="fish?")


# --- hook entries ---------------------------------------------------------------

def test_hook_entry_is_shell_form_on_posix_and_exec_form_on_windows():
    argv = ["/usr/bin/python3", "-I", "/x y/hook.py", "--flag=/a b"]
    posix = _platform.hook_entry(argv, timeout=5, platform="linux")
    assert posix == {"type": "command", "timeout": 5,
                     "command": "/usr/bin/python3 -I '/x y/hook.py' '--flag=/a b'"}
    wrapped = _platform.hook_entry(argv, posix_command="sh -c '…'", platform="darwin")
    assert wrapped == {"type": "command", "command": "sh -c '…'"}

    win_argv = [r"C:\Program Files\Py\python.exe", "-I",
                r"C:\Users\J S\hook.py", r"--breakout-hook=C:\Users\J S\out"]
    win = _platform.hook_entry(win_argv, timeout=10, fail_closed=True,
                               posix_command="unused", platform=WIN)
    assert win == {"type": "command", "command": win_argv[0], "args": win_argv[1:],
                   "onFailure": "block", "timeout": 10}
    # No shell syntax anywhere: nothing for Git Bash or PowerShell to parse.
    assert "||" not in json.dumps(win) and "&" not in json.dumps(win)
    assert "onFailure" not in _platform.hook_entry(win_argv, platform=WIN)


# --- real Windows ---------------------------------------------------------------

ECHO_ARGV = """
    import json, sys
    sys.stdout.reconfigure(encoding="utf-8")
    json.dump(sys.argv[1:], sys.stdout)
"""

only_windows = pytest.mark.skipif(sys.platform != "win32",
                                  reason="spawns through a real .cmd launcher")


@only_windows
def test_arguments_round_trip_through_an_npm_style_launcher(tmp_path):
    shim = make_shim(tmp_path / "bin dir", "fakecli", ECHO_ARGV)
    assert shim.endswith(".cmd")
    args = ["-c", 'model="o<3>"', *[h for h in HAZARDS], "tab\there", "", "x" * 9000,
            "trailing\\", 'q"uo"te\\"']
    argv = _platform.cli_argv([shim, *args])
    assert os.path.splitext(argv[0])[1].lower() == ".exe"
    done = subprocess.run(argv, capture_output=True, text=True, encoding="utf-8",
                          timeout=60, **_platform.no_window_kwargs())
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout) == args


@only_windows
def test_the_launcher_is_found_on_path_and_resolved(tmp_path):
    make_shim(tmp_path, "fakecli", ECHO_ARGV)
    found = shutil.which("fakecli", path=str(tmp_path))
    assert found and found.lower().endswith(".cmd")
    done = subprocess.run(_platform.cli_argv([found, "<in>", "&", "a|b"]),
                          capture_output=True, text=True, encoding="utf-8", timeout=60)
    assert json.loads(done.stdout) == ["<in>", "&", "a|b"]


def test_registry_path_is_not_read_when_the_login_path_opt_out_is_set(monkeypatch):
    """The suite runs with FUSED_RENDER_NO_LOGIN_PATH set so no test sees this
    machine's real PATH. On Windows that has to cover the registry too: a test
    that pointed PATH at a fake `npm` once got the runner's real one back and
    installed a real CLI globally."""
    import sys
    import types

    def boom(*a, **k):
        raise AssertionError("the registry was read")

    monkeypatch.setitem(sys.modules, "winreg", types.SimpleNamespace(
        OpenKey=boom, QueryValueEx=boom, HKEY_CURRENT_USER=1, HKEY_LOCAL_MACHINE=2))
    monkeypatch.setenv("FUSED_RENDER_NO_LOGIN_PATH", "1")
    assert _platform.registry_path(platform="win32") == []
    env = {"PATH": "C:\\fake"}
    assert _platform.refresh_path_from_registry(env, platform="win32") == []
    assert env["PATH"] == "C:\\fake"


@only_windows
def test_registry_path_reads_the_real_registry(monkeypatch):
    monkeypatch.delenv("FUSED_RENDER_NO_LOGIN_PATH", raising=False)
    dirs = _platform.registry_path()
    assert dirs and any(os.path.isdir(d) for d in dirs)
    env = {"PATH": ""}
    assert _platform.refresh_path_from_registry(env) and env["PATH"]


HOOK_SCRIPT = """
    import json, sys
    payload = json.load(sys.stdin)
    print(json.dumps({"got": payload, "args": sys.argv[1:]}))
    sys.exit(2 if "--block" in sys.argv else 0)
"""


@only_windows
def test_a_windows_hook_entry_runs_with_no_shell(tmp_path):
    """The exec form is `command` + `args` handed to CreateProcess as they
    are: a path with spaces and an argument with shell syntax arrive whole,
    and the script's own exit code is the verdict."""
    script = tmp_path / "hook dir" / "hook.py"
    script.parent.mkdir()
    script.write_text(__import__("textwrap").dedent(HOOK_SCRIPT), encoding="utf-8")
    for extra, code in (([], 0), (["--block"], 2)):
        entry = _platform.hook_entry(
            [sys.executable, "-I", str(script), "--note=a && b || c", *extra],
            fail_closed=True)
        done = subprocess.run([entry["command"], *entry["args"]], input='{"tool_name": "Write"}',
                              capture_output=True, text=True, encoding="utf-8", timeout=60)
        assert done.returncode == code
        assert json.loads(done.stdout)["args"][0] == "--note=a && b || c"


@only_windows
@pytest.mark.parametrize("shell", ["powershell", "pwsh", "bash"])
def test_generated_command_lines_run_in_the_real_shells(tmp_path, shell):
    """`shell_command_line` output, typed at each shell that exists here:
    the cd happens, the PATH prefix is honoured, the arguments survive."""
    if shell == "bash":
        from fused_render import terminal_profiles
        exe = terminal_profiles.git_bash()
    else:
        exe = shutil.which(shell)
    if not exe:
        pytest.skip(f"no {shell} on this machine")
    bindir = tmp_path / "cli dir"
    shim = make_shim(bindir, "fakecli", ECHO_ARGV)
    work = tmp_path / "work dir"
    work.mkdir()
    kind = _platform.shell_kind(exe)
    env = None
    if kind == "posix":
        # What Git Bash runs is the extensionless sh launcher (npm writes one
        # beside every `.cmd`, the app writes one beside `fused.cmd`). It does
        # not take the `.cmd`: MSYS hands that to `cmd /c`, which splits a
        # launcher path with a space in it once an argument is quoted too.
        script = os.path.splitext(shim)[0] + ".py"
        with open(bindir / "fakecli", "w", encoding="utf-8", newline="\n") as fh:
            fh.write('#!/bin/sh\nexec "{}" "$(dirname "$0")/{}" "$@"\n'.format(
                sys.executable.replace("\\", "/"), os.path.basename(script)))
        flags = ["-c"]
    else:
        # -NonInteractive and (below) no stdin: Windows PowerShell 5.1 does
        # not exit while an inherited stdin pipe stays open, and under xdist
        # that pipe is the worker's channel. `powershell_env`: 5.1 must not
        # inherit a PowerShell 7 parent's PSModulePath.
        flags = ["-NoProfile", "-NonInteractive", "-Command"]
        if kind == "powershell":
            env = _platform.powershell_env()
    line = _platform.shell_command_line(
        ["fakecli", "--resume", "a b"], kind=kind, cwd=str(work), path_prepend=str(bindir))
    done = subprocess.run([exe, *flags, line], capture_output=True, text=True,
                          encoding="utf-8", timeout=120, stdin=subprocess.DEVNULL, env=env)
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout.strip().splitlines()[-1]) == ["--resume", "a b"]


@only_windows
def test_cmd_command_line_runs_in_cmd(tmp_path):
    bindir = tmp_path / "cli dir"
    make_shim(bindir, "fakecli", ECHO_ARGV)
    work = tmp_path / "work dir"
    work.mkdir()
    line = _platform.shell_command_line(
        ["fakecli", "--resume", "abc"], kind="cmd", cwd=str(work), path_prepend=str(bindir))
    done = subprocess.run(os.environ.get("ComSpec", "cmd.exe") + " /d /s /c \"" + line + "\"",
                          capture_output=True, text=True, encoding="utf-8", timeout=120)
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout.strip().splitlines()[-1]) == ["--resume", "abc"]


# --- launcher texts recorded on a real windows-latest runner (2026-11-28) -------
#
# Verbatim from the probe's `bin.<cli>.2.shim_text` values (npm 10, prefix
# `C:\npm\prefix`), with the targets it recorded as `resolved_argv`. The
# fixtures above were written from the cmd-shim source; these are what npm
# actually wrote for each CLI this app drives.

_REAL_HEAD = ("@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n"
              ":start\nSETLOCAL\nCALL :find_dp0\n")
_REAL_NODE = (_REAL_HEAD + '\nIF EXIST "%dp0%\\node.exe" (\n'
              '  SET "_prog=%dp0%\\node.exe"\n) ELSE (\n  SET "_prog=node"\n'
              "  SET PATHEXT=%PATHEXT:;.JS;=;%\n)\n\n"
              'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  '
              '"%dp0%\\node_modules\\{entry}" %*\n')
_REAL_NATIVE = _REAL_HEAD + '"%dp0%\\node_modules\\{entry}"   %*\n'
_REAL_CURSOR_BODY = (
    '@echo off\nsetlocal enabledelayedexpansion\nset "CURSOR_INVOKED_AS=%~nx0"\n\n'
    'REM Get the directory of this script\nset "SCRIPT_DIR=%~dp0"\n'
    'REM Remove trailing backslash\n'
    'if "%SCRIPT_DIR:~-1%"=="\\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"\n\n'
    "%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile "
    '-ExecutionPolicy Bypass -File "%SCRIPT_DIR%\\cursor-agent.ps1" %*\n')
_REAL_CURSOR_TOP = (
    "@echo off\nrem cursor-agent-promote-staged\n"
    'if exist "%~dp0versions\\promote-staged.cmd" call "%~dp0versions\\promote-staged.cmd"\n'
    "if errorlevel 1 exit /b 1\n" + _REAL_CURSOR_BODY + "\n")

# The probe printed the texts with `\n`; the byte counts it recorded (341,
# 160, 148) only add up with the CRLF line ends npm writes on Windows.
_REAL_NODE, _REAL_NATIVE, _REAL_CURSOR_BODY, _REAL_CURSOR_TOP = (
    text.replace("\n", "\r\n")
    for text in (_REAL_NODE, _REAL_NATIVE, _REAL_CURSOR_BODY, _REAL_CURSOR_TOP))

PREFIX = r"C:\npm\prefix"
RUNNER_NODE = r"C:\hostedtoolcache\windows\node\22.23.5\x64\node.EXE"
#: cli -> (shim text, entry under node_modules, True when the target is native)
REAL_NPM = {
    "claude": (_REAL_NATIVE, r"@anthropic-ai\claude-code\bin\claude.exe", True),
    "opencode": (_REAL_NATIVE, r"opencode-ai\bin\opencode.exe", True),
    "codex": (_REAL_NODE, r"@openai\codex\bin\codex.js", False),
    "gemini": (_REAL_NODE, r"@google\gemini-cli\bundle\gemini.js", False),
    "copilot": (_REAL_NODE, r"@github\copilot\npm-loader.js", False),
}


@pytest.mark.parametrize("cli", sorted(REAL_NPM))
def test_real_npm_shims_resolve_to_the_target_the_runner_recorded(cli):
    template, entry, native = REAL_NPM[cli]
    # `shutil.which` on the runner answered with an upper-case extension.
    shim = PREFIX + "\\" + cli + ".CMD"
    target = PREFIX + "\\node_modules\\" + entry
    assert "{entry}" in template
    fs = FakeFs({shim: template.replace("{entry}", entry), target: None},
                on_path={"node": RUNNER_NODE})
    expected = [target] if native else [RUNNER_NODE, target]
    assert _resolve(shim, fs) == expected
    args = ["-p", "<live-app-state>", "a&b", "a|b", "a^b", "%PATH%", "line1\nline2", "x" * 9000]
    assert _platform.cli_argv([shim, *args], platform=WIN, **fs.inject) == [*expected, *args]


def test_the_real_shim_sizes_match_the_probe():
    # 341, 160 and 148 bytes: a typo in a fixture would show here.
    assert len(REAL_NPM["codex"][0].replace("{entry}", REAL_NPM["codex"][1])) == 341
    assert len(REAL_NPM["claude"][0].replace("{entry}", REAL_NPM["claude"][1])) == 160
    assert len(REAL_NPM["opencode"][0].replace("{entry}", REAL_NPM["opencode"][1])) == 148


@pytest.mark.parametrize("name", ["agent.CMD", "cursor-agent.CMD"])
def test_real_cursor_launchers_resolve_to_node_in_the_version_dir(name):
    root = r"C:\Users\runneradmin\AppData\Local\cursor-agent"
    version = root + r"\versions\2026.11.22-e9042b2"
    fs = FakeFs({root + "\\" + name: _REAL_CURSOR_TOP,
                 version + r"\cursor-agent.cmd": _REAL_CURSOR_BODY,
                 version + r"\node.exe": None, version + r"\index.js": "//"})
    assert _resolve(root + "\\" + name, fs) == [version + r"\node.exe", version + r"\index.js"]
    # The copy inside the version dir (no promote hook) runs the node beside it.
    assert _resolve(version + r"\cursor-agent.cmd", fs) == [
        version + r"\node.exe", version + r"\index.js"]


def test_registry_refresh_finds_what_winget_and_cursor_added():
    """The three directories the runner had on the registry PATH and not on
    the process PATH, where the winget and Cursor installs landed."""
    local = r"C:\Users\runneradmin\AppData\Local"
    reg = FakeWinreg(user=";".join([r"C:\npm\prefix", local + r"\cursor-agent",
                                    local + "\\GitHubCopilotCLI\\",
                                    local + r"\Microsoft\WinGet\Links"]),
                     machine=r"C:\Windows\system32")
    env = {"PATH": r"C:\Windows\system32;C:\npm\prefix"}
    assert _platform.refresh_path_from_registry(env, reg) == [
        local + r"\cursor-agent", local + "\\GitHubCopilotCLI\\",
        local + r"\Microsoft\WinGet\Links"]


# --- limits measured on the runner ----------------------------------------------

def test_a_newline_is_never_inert_for_cmd():
    """Through a .cmd everything after the first line is dropped, silently and
    with exit code 0. `$` would let a trailing newline through."""
    shim = r"C:\Program Files\nodejs\npm.cmd"
    fs = FakeFs({shim: NPM_ITSELF})
    for arg in ("line1\nline2", "trailing\n", "\n", "cr\rlf", "tab\there"):
        with pytest.raises(_platform.ShimError):
            _platform.cli_argv([shim, arg], platform=WIN, **fs.inject)


def test_the_cmd_fallback_stays_far_below_cmds_line_limit():
    shim = r"C:\Program Files\nodejs\npm.cmd"
    fs = FakeFs({shim: NPM_ITSELF})
    assert _platform._mod._CMD_LINE_MAX <= 4000      # 9,000 failed; 8,191 is the limit
    ok = [shim, "install", "a" * 1500]
    assert _platform.cli_argv(ok, platform=WIN, **fs.inject) == ok
    with pytest.raises(_platform.ShimError):
        _platform.cli_argv([shim, "install", "a" * 2500], platform=WIN, **fs.inject)


def test_an_over_long_command_line_is_named_before_the_spawn():
    """40,000 characters failed everywhere on the runner with WinError 206;
    the limit is CreateProcess's 32,767."""
    exe = r"C:\bin\claude.exe"
    fine = [exe, "--append-system-prompt", "x" * 30000]
    assert _platform.cli_argv(fine, platform=WIN) == fine
    with pytest.raises(_platform.CommandLineTooLong) as err:
        _platform.cli_argv([exe, "--append-system-prompt", "x" * 40000], platform=WIN)
    assert "32767" in str(err.value) and "40000" in str(err.value)
    assert issubclass(_platform.CommandLineTooLong, OSError)
    # Also once a launcher has been swapped for its target.
    shim = PREFIX + r"\codex.CMD"
    fs = FakeFs({shim: _REAL_NODE.replace("{entry}", REAL_NPM["codex"][1])},
                on_path={"node": RUNNER_NODE})
    with pytest.raises(_platform.CommandLineTooLong):
        _platform.cli_argv([shim, "x" * 40000], platform=WIN, **fs.inject)
    # Never on POSIX, where the limit is not this one.
    _platform.check_command_line(["/bin/x", "y" * 40000], platform="linux")


def test_powershell_env_drops_psmodulepath_whatever_its_case():
    env = {"PSModulePath": r"C:\Program Files\PowerShell\7\Modules", "PATH": "p",
           "PSMODULEPATH": "dup"}
    assert _platform.powershell_env(env, platform=WIN) == {"PATH": "p"}
    assert env["PSModulePath"]                       # the caller's dict is not touched
    assert _platform.powershell_env(env, platform="linux") == env
    assert "PATH" in _platform.powershell_env()      # default: a copy of os.environ
