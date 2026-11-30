"""Resolve the user's shell into a spawn profile for the status-bar terminal.

One resolved profile, not a settings-file *list* of them — VS Code's
`terminal.integrated.profiles` earns its complexity by serving many shells;
this app targets macOS + Linux (see Task in PLAN-status-bar-terminal.md) and
`$SHELL` is right by default. Revisit if someone asks for fish-vs-zsh
switching.

Ports a rule already proven in `fused_render/claude_health.py` rather than
re-deriving it:

  * `$SHELL` or `/bin/bash` as the fallback (claude_health.py:281), checked
    with the same `executable()` used there so a non-executable value never
    gets spawned.

Deliberately does NOT scrub PYTHONHOME/PYTHONPATH here, unlike
claude_health.py:283. There, the immediate Popen target IS the shell, so
scrubbing in the env handed to Popen is correct. Here, `pty_session.py`'s
immediate Popen target is `sys.executable` running `_pty_exec_helper.py` — in
a packaged (py2app) build that IS the bundled interpreter, which per
`engine.py`'s documented failure mode needs PYTHONHOME to find its own
runtime; stripped, it reports the build machine's Homebrew framework as its
prefix and fails to start. The scrub belongs one process later, in the
helper, right before it execs the actual shell — see
`_pty_exec_helper.py`.

`-l` (login shell) is added on darwin only. macOS GUI apps inherit launchd's
environment, not the user's shell profile — PATH has none of nvm/volta/asdf's
shims, none of the aliases a user's .zshrc sets up. A login shell re-reads
that profile. This is exactly what VS Code's integrated terminal does on
macOS, and `claude_health._shell_rc` (claude_health.py:547) already documents
the same asymmetry for bash/zsh. Linux desktop sessions already export a
profile-shaped environment to GUI apps, so no `-l` there — matching VS Code's
own default.

WSL is the exception on Linux: no desktop session starts the server there, so
nothing has read /etc/profile, /etc/profile.d or ~/.profile for it, while the
WSL terminal the person compares this one with (`wsl.exe`, Windows Terminal)
always starts a login shell. `-l` there gives the same PATH and exports.
"""
from __future__ import annotations

import dataclasses
import os
import shutil
import sys
from typing import Optional

from fused_render import _platform, _wsl
from fused_render.claude_health import executable


@dataclasses.dataclass(frozen=True)
class TerminalProfile:
    """A fully resolved shell spawn: executable path, argv, env overlay, cwd.

    `env` is the COMPLETE environment to spawn with (not a delta) — the
    caller passes it straight to Popen's `env=`.
    """
    shell: str
    argv: list[str]
    env: dict[str, str]
    cwd: str


#: Windows only: the shell the terminal opens instead of the default order.
#: A path to a shell, or one of `pwsh`, `powershell`, `cmd`, `git-bash`.
SHELL_ENV = "FUSED_RENDER_TERMINAL_SHELL"

#: Where Git for Windows keeps its bash. Never `where bash`: on a machine
#: with WSL that is `System32\bash.exe`, the WSL launcher.
_GIT_BASH_CANDIDATES = (
    r"%ProgramFiles%\Git\bin\bash.exe",
    r"%ProgramFiles(x86)%\Git\bin\bash.exe",
    r"%LOCALAPPDATA%\Programs\Git\bin\bash.exe",
)


def git_bash(which=None, isfile=None, expandvars=None) -> Optional[str]:
    """Git for Windows' `bash.exe`, or None when it is not installed: beside
    the `git.exe` on PATH (`<root>/cmd/git.exe` -> `<root>/bin/bash.exe`),
    else in the installer's usual folders. Pure with the three injected."""
    which = which or shutil.which
    isfile = isfile or os.path.isfile
    expandvars = expandvars or os.path.expandvars
    found = []
    git = which("git")
    if git:
        root = git.replace("/", "\\").rsplit("\\", 2)[0]
        found.append(root + "\\bin\\bash.exe")
    found.extend(expandvars(c) for c in _GIT_BASH_CANDIDATES)
    for candidate in found:
        if "%" not in candidate and isfile(candidate):
            return candidate
    return None


def windows_profiles(which=None, env=None, isfile=None) -> list:
    """The shells a Windows terminal can open, in default order, as
    `{"id", "label", "shell"}`: PowerShell 7, Windows PowerShell, cmd, and
    Git Bash when Git for Windows is installed."""
    which = which or shutil.which
    env = os.environ if env is None else env
    rows = (("pwsh", "PowerShell", which("pwsh")),
            ("powershell", "Windows PowerShell", which("powershell")),
            ("cmd", "Command Prompt", env.get("ComSpec") or env.get("COMSPEC")),
            ("git-bash", "Git Bash", git_bash(which=which, isfile=isfile)))
    return [{"id": id_, "label": label, "shell": shell}
            for id_, label, shell in rows if shell]


def _windows_shells(which=None, env=None, isfile=None) -> tuple:
    """Candidate shells on Windows: the `SHELL_ENV` choice first (a profile
    id or a path), then every profile in default order."""
    which = which or shutil.which
    env = os.environ if env is None else env
    default = (which("pwsh"), which("powershell"),
               env.get("ComSpec") or env.get("COMSPEC"))
    chosen = (env.get(SHELL_ENV) or "").strip()
    if not chosen:
        return default
    by_id = {"pwsh": default[0], "powershell": default[1], "cmd": default[2]}
    if chosen.lower() == "git-bash":
        first = git_bash(which=which, isfile=isfile)
    else:
        first = by_id.get(chosen.lower(), chosen)
    return (first, *default)


def _default_shells() -> tuple:
    """Candidate shells in preference order: PowerShell 7, Windows
    PowerShell, then cmd.exe on Windows (after a `SHELL_ENV` choice);
    `$SHELL`, bash, sh elsewhere."""
    if _platform.IS_WINDOWS:
        return _windows_shells()
    return (os.environ.get("SHELL"), "/bin/bash", "/bin/sh")


def _is_bash(shell: str) -> bool:
    name = shell.replace("\\", "/").rsplit("/", 1)[-1].lower()
    return name in ("bash", "bash.exe")


def _is_powershell(shell: str) -> bool:
    # Split on both separators: os.path.basename on POSIX ignores backslashes.
    name = shell.replace("\\", "/").rsplit("/", 1)[-1].lower()
    return name in ("pwsh", "pwsh.exe", "powershell", "powershell.exe")


def resolve_profile(cwd: Optional[str] = None, shells: Optional[tuple] = None) -> Optional[TerminalProfile]:
    """The resolved profile, or None when no usable shell is found."""
    # `$SHELL` can be SET but stale (a shell that was uninstalled, a path
    # that never existed on this machine) — that is not "the user asked for
    # no terminal," so this falls through to /bin/bash and then /bin/sh
    # instead of refusing on a machine that plainly has a POSIX shell.
    for shell in (shells if shells is not None else _default_shells()):
        if shell and executable(shell):
            break
    else:
        return None

    # `merge_env`: one `PATH` on Windows, never `Path` beside it.
    env = _platform.merge_env(os.environ)
    # FUSED_RENDER_ORIGIN and friends (and PYTHONHOME/PYTHONPATH — see the
    # module docstring for why those two are NOT scrubbed here) are left to
    # the default (inherit); the child gets whatever the server process
    # already has.
    # FUSED_ENV is the exception, as for Claude sessions (claude_agent
    # `env.pop("FUSED_ENV")`): the `fused` wrapper only picks the canvas
    # clone's env when FUSED_ENV is unset, so a value the SERVER happened to
    # inherit would send a bare `fused` in a clone to the wrong Fused — and
    # in a custom clone, unset is the target itself. A value the user's own
    # shell rc exports, or `FUSED_ENV=x fused ...`, still wins.
    env.pop("FUSED_ENV", None)
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"

    argv = [shell]
    if _platform.IS_WINDOWS:
        # No `-l` on Windows. PowerShell gets `-NoLogo` (the banner is noise
        # in a drawer tab) and, unlike POSIX shells, `-NoProfile` is NOT
        # passed: the user's $PROFILE should load. cmd.exe takes no flags.
        if _is_powershell(shell):
            argv.append("-NoLogo")
            if _platform.shell_kind(shell) == "powershell":
                # Windows PowerShell 5.1 under a server started from pwsh 7:
                # pwsh's PSModulePath would break its own modules.
                env = _platform.powershell_env(env, platform="win32")
        elif _is_bash(shell):
            # Git Bash: a login shell is what runs /etc/profile, which puts
            # its own /usr/bin on PATH; CHERE_INVOKING keeps that profile
            # from changing to $HOME, and MSYSTEM picks the MinGW toolchain
            # the Git Bash shortcut itself runs under.
            argv += ["--login", "-i"]
            env.setdefault("MSYSTEM", "MINGW64")
            env["CHERE_INVOKING"] = "1"
    elif sys.platform == "darwin" or _wsl.is_wsl(platform=sys.platform):
        argv.append("-l")

    resolved_cwd = cwd if cwd and os.path.isdir(cwd) else os.path.expanduser("~")

    return TerminalProfile(shell=shell, argv=argv, env=env, cwd=resolved_cwd)
