"""Whether GitHub Copilot CLI is usable on this machine — asked BEFORE anything
needs it. The Copilot twin of `claude_health.py` (D10), with the same public
surface and the same snapshot keys, so the strip that renders one can render
the other without learning a second shape.

What is shared and what is copied, and why the line falls where it does:

  * the GENERIC pieces are imported from `claude_health` — the subprocess
    kwargs, version parsing and the floor comparison, `executable`, the
    shell-rc / `path_fix` machinery and the cache-age rule. They take a path or
    a string and have no idea which CLI they serve.
  * the pieces that spell "claude" in a string literal (the override name, the
    candidate list, the login-shell probe, `resolve` and its adoption record,
    the cache file, the fingerprint) are COPIED with the name changed. That
    module is deliberately left untouched: it is the one place in the package
    that names Claude's install directories and `server/ai.py` pins its tuples.

The probes differ where the CLIs differ. There is no `copilot auth status`;
the only party that knows whether Copilot has a usable credential is the CLI's
own ACP server, so `signed_in` speaks two JSON-RPC messages to it (D10, verified
2026-10-16 against 1.0.98: a stored credential answers `session/new` with a
result; none answers `{"code": -32000, "message": "Authentication required"}`).
There is no `copilot doctor` either, so `doctor` is always None and the install
method is a path guess.

**The snapshot is the authority on which credential a spawn uses.** The probe
runs in two steps (see `_sign_in`): the CLI's own credentials first — a
`copilot login`, or a token the USER put in the environment — and only when
that says signed out, a second probe with `gh auth token`'s answer as
COPILOT_GITHUB_TOKEN. `account.method` records which step answered, and the
host (claude_agent/agent.py) injects the gh token ONLY when the cached
snapshot's `account.method == "gh"`. So a `gh` account without Copilot access
never shadows a working `copilot login`, and a healthy machine never shells
out to `gh` at all: the second probe costs a spawn only when the first is False.

**The snapshot also carries the account's model list** (`models`), asked of
the CLI's headless SDK server right after the sign-in probe, with the
credential that probe proved: which ids `--model` takes on THIS plan, and per
model whether and at which levels `--reasoning-effort` applies. The catalog
serves it in place of the static shortlist and `agent.py` reads it to know
when to drop the effort flag — see the "which models" section below.

**Nothing here raises.** Same doctrine as the Claude module: a health report
that 500s is worth less than one that says "I could not tell".
"""
from __future__ import annotations

import json
import ntpath
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from typing import Optional

from fused_render import github_setup
from fused_render import claude_health
from fused_render.claude_health import (
    SUBPROCESS_KWARGS,
    detached_argv,
    _too_old,
    executable,
    parse_version,
    path_fix,
)
from fused_render import _platform, _wsl
from fused_render.shell import storage

# An explicit override beats every probe below. Same role as
# FUSED_RENDER_CLAUDE_BIN: `adopt` publishes a shell-only find into it so the
# spawn paths (copilot_host via agent.py) resolve the same binary health did.
BIN_ENV = "FUSED_RENDER_COPILOT_BIN"

# Where the installers put `copilot`, for when it isn't on the PATH this process
# inherited. The gh.io install script lands in ~/.local/bin (PREFIX=$HOME/.local
# as a non-root user); Homebrew is a cask; the rest are npm prefixes.
POSIX_CANDIDATES = (
    "~/.local/bin/copilot",
    "/opt/homebrew/bin/copilot",
    "/usr/local/bin/copilot",
    "~/.npm-global/bin/copilot",
    "~/.bun/bin/copilot",
    "~/Library/pnpm/copilot",
)


# Windows installs: npm, WinGet and the install script. Expanded by the same
# expanduser(expandvars()) the resolvers already apply.
WINDOWS_CANDIDATES = (
    r"%LOCALAPPDATA%\Microsoft\WinGet\Links\copilot.exe",
    # WinGet's machine scope: where the portable links when installed elevated.
    r"%PROGRAMFILES%\WinGet\Links\copilot.exe",
    r"%LOCALAPPDATA%\GitHubCopilotCLI\copilot.exe",
    "~/.local/bin/copilot.exe",
    r"%APPDATA%\npm\copilot.cmd",
)


def candidates() -> tuple:
    """The known install locations, unexpanded."""
    return WINDOWS_CANDIDATES if sys.platform == "win32" else POSIX_CANDIDATES


# The lowest `copilot` the host's spawn line is known to work with.
#
# DELIBERATELY CONSERVATIVE, same argument as claude_health.MIN_VERSION. The
# host passes --acp, --agent, --plugin-dir, --additional-mcp-config, --add-dir,
# --allow-tool and --session-id; all verified on 1.0.98 only. Nobody has
# bisected which 1.0.x minor introduced each, so the floor sits a few releases
# under the verified one rather than AT it — telling someone whose 1.0.95 works
# that it is too old would be the wrong-advice failure this module avoids.
# Raise it when a newly adopted flag needs more, and say which in the commit.
MIN_VERSION = "1.0.90"


def is_outdated(found: Optional[str], floor: str = MIN_VERSION) -> bool:
    """claude_health.is_outdated against THIS floor. Re-exporting it bare
    would default a `copilot_health.is_outdated("1.0.98")` to Claude's 2.0.0
    and answer "too old" to a working install."""
    return claude_health.is_outdated(found, floor)

_VERSION_TIMEOUT_S = 10
_SHELL_TIMEOUT_S = 8
#: The ACP sign-in probe: a Node start plus two local RPCs. Measured at ~1.5s
#: signed in and signed out alike; bounded so a wedged CLI cannot pin a
#: health read, and the timeout reads as "unknown", never as "signed out".
_ACP_TIMEOUT_S = 15
#: `gh auth token` is a local credential-store read.
_GH_TOKEN_TIMEOUT_S = 5


def augmented_path() -> str:
    """PATH with the known install dirs appended (deduped, order preserved).

    Built on top of claude_health's, not instead of it: a Copilot installed by
    npm needs `node`, and the Node prefixes a GUI-launched app is missing are
    exactly the ones the Claude list already knows.
    """
    seen, parts = set(), []
    dirs = [os.path.dirname(os.path.expanduser(os.path.expandvars(c)))
            for c in candidates()]
    for part in claude_health.augmented_path().split(os.pathsep) + dirs:
        if part and part not in seen:
            seen.add(part)
            parts.append(part)
    return os.pathsep.join(parts)


def is_vscode_shim(path_or_dir: str) -> bool:
    """True for a path inside a directory named `copilot-shim`.

    VS Code ships a `copilot-shim\\copilot.exe` launcher in its bin dir. It is
    not the GitHub Copilot CLI and does not answer `--version`, yet on Windows
    the system PATH (VS Code's dirs) precedes the user PATH (npm's), so it
    would win over a real install. The immediate parent directory is matched,
    case-insensitively, for either separator; a directory path itself counts.
    """
    parts = (path_or_dir, ntpath.dirname(path_or_dir))
    return any(ntpath.basename(p.rstrip("\\/")).lower() == "copilot-shim"
               for p in parts)


def _which_copilot(path: Optional[str] = None) -> Optional[str]:
    """`_wsl.which("copilot")` over PATH (or `path`) minus every `copilot-shim` dir."""
    search = os.environ.get("PATH", "") if path is None else path
    kept = [d for d in search.split(os.pathsep) if not is_vscode_shim(d)]
    return _wsl.which("copilot", path=os.pathsep.join(kept))


def _child_env(extra: Optional[dict] = None) -> dict:
    """The environment every probe and child here runs with.

    PYTHONHOME/PYTHONPATH scrubbed (the packaged app's bundled interpreter
    exports both; a Node child that inherits them is unaffected, but a shell
    probe that execs python is not), PATH augmented so the CLI finds its own
    runtime. `extra` is for the one caller that has a token to hand over.
    """
    env = {k: v for k, v in os.environ.items()
           if k not in ("PYTHONHOME", "PYTHONPATH")}
    env["PATH"] = augmented_path()
    if extra:
        env.update(extra)
    return env


def kill_tree(proc) -> None:
    """End `proc` and, on Windows, everything it started. Raises OSError
    like `Popen.kill`; every caller already catches it.

    WHY WINDOWS IS DIFFERENT. An npm install's `copilot` is `copilot.cmd`, so
    the process this app holds is cmd.exe, which runs node (`npm-loader.js`),
    which runs the native `copilot.exe` — three processes, verified against
    @github/copilot 1.0.126. `Popen.kill()` there is TerminateProcess on
    cmd.exe ALONE: node and copilot.exe live on, still holding the pipes, so
    the CLI keeps running and a reader waiting for EOF on them never gets one.
    `taskkill /T /F` (`_platform.kill_tree`) ends the tree, walking it from
    the root — which is why it must run while the root is still alive, i.e.
    INSTEAD of `kill()`, never after it.

    POSIX keeps the plain kill: these children are not group leaders
    (`_acp_probe` has the fork argument), so a group kill reaches nothing more.
    """
    if _platform.IS_WINDOWS and _platform.kill_tree(proc.pid):
        return
    proc.kill()


#: How long a probe killed for its deadline gets to release its pipes.
_REAP_TIMEOUT_S = 5


def _run_probe(path: str, *args: str, timeout: float):
    """Run a bounded probe, returning the completed process (or raising
    `subprocess.TimeoutExpired` once the deadline passed and it was killed).

    Not `subprocess.run(timeout=)`: on Windows its timeout path kills only the
    direct child and then reads the pipes with NO deadline (CPython collects
    the output in `communicate()` after `kill()`), so a `copilot.cmd` whose
    copilot.exe hangs holds this read — and the health lock above it — for as
    long as copilot.exe lives. Here the whole tree is killed (`kill_tree`) and
    the drain after it is bounded."""
    proc = subprocess.Popen(
        _platform.cli_argv([path, *args]), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=_child_env(), **SUBPROCESS_KWARGS,
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            kill_tree(proc)
        except OSError:
            pass
        if _platform.IS_WINDOWS:
            # Windows reads the pipes on helper threads; collect them, bounded
            # (the tree is gone, so they close unless something escaped it).
            try:
                proc.communicate(timeout=_REAP_TIMEOUT_S)
            except (OSError, ValueError, subprocess.SubprocessError):
                pass
        else:
            # POSIX as `subprocess.run` does it: reap, and don't wait for a
            # pipe an orphaned grandchild may still hold.
            proc.wait()
            for stream in (proc.stdout, proc.stderr):
                try:
                    stream.close()
                except OSError:
                    pass
        raise
    except BaseException:
        proc.kill()
        proc.wait()
        raise
    return subprocess.CompletedProcess(proc.args, proc.returncode, stdout, stderr)


def _shell_probe() -> Optional[str]:
    """Ask the user's LOGIN SHELL where `copilot` is.

    A copy of claude_health._shell_probe with the binary name changed — see
    that docstring for why it exists (volta/fnm/nvm installs no list can
    guess), why PYTHONHOME/PYTHONPATH are scrubbed, and why three flag
    spellings are tried. Last resort, and cached like everything else here.
    """
    if sys.platform == "win32":
        return None  # no login shell to ask; the plain PATH was already searched
    shell = os.environ.get("SHELL") or "/bin/bash"
    if not executable(shell):
        return None
    env = {k: v for k, v in os.environ.items()
           if k not in ("PYTHONHOME", "PYTHONPATH")}
    for flags in (["-lic"], ["-l", "-c"], ["-ic"]):
        try:
            out = subprocess.run(
                detached_argv([shell, *flags, "command -v copilot"]),
                capture_output=True, timeout=_SHELL_TIMEOUT_S, env=env,
                **SUBPROCESS_KWARGS,
            ).stdout
        except (OSError, subprocess.SubprocessError):
            continue
        for line in (out or "").splitlines():
            cand = line.strip()
            # Under WSL the login shell's PATH carries the Windows one too.
            if (cand and executable(cand) and not _wsl.foreign(cand)
                    and not is_vscode_shim(cand)):
                return cand
    return None


#: The path THIS PROCESS published into the override (see `adopt`), so it can
#: be told apart from one the user set — see claude_health for the argument.
_ADOPTED: Optional[str] = None


def _forget() -> None:
    """Drop an adoption that no longer resolves, override and record together."""
    global _ADOPTED
    if _ADOPTED is not None and os.environ.get(BIN_ENV) == _ADOPTED:
        os.environ.pop(BIN_ENV, None)
    _ADOPTED = None


def adopt(path: str) -> bool:
    """Publish `path` as the override, so every spawn path finds it too.

    Process-scoped, never overwrites a user's own setting — the same contract
    as claude_health.adopt. The host (claude_agent/copilot_host.py, via
    agent.py) inherits the server's environment, which is how a binary only
    the login shell could find reaches code that may not import this module.
    """
    global _ADOPTED
    if os.environ.get(BIN_ENV):
        return False
    os.environ[BIN_ENV] = path
    _ADOPTED = path
    return True


def resolve(allow_shell: bool = True) -> tuple:
    """`(path, source)` for the `copilot` to run, or `(None, None)`.

    A copy of claude_health.resolve against this module's override and
    candidate list; the source vocabulary (override / path / candidate /
    shell) and every rule about it are that function's.
    """
    forced = os.environ.get(BIN_ENV)
    if forced and forced != _ADOPTED:
        return forced, "override"
    if forced:
        if executable(forced) and not is_vscode_shim(forced):
            return forced, "shell"
        _forget()
    found = _which_copilot()
    if found:
        return found, "path"
    for candidate in candidates():
        path = os.path.expanduser(os.path.expandvars(candidate))
        if executable(path):
            return path, "candidate"
    augmented = _which_copilot(augmented_path())
    if augmented:
        return augmented, "candidate"
    if allow_shell:
        via_shell = _shell_probe()
        if via_shell:
            return via_shell, "shell"
    return None, None


#: Why the last `probe_version` on THIS thread came back None, as a clause the
#: card can print ("timed out after 10 seconds"). Thread-local because the
#: snapshot reads it right after its own probe, in the same thread, and a
#: concurrent refresh must not hand it another read's reason. A side channel
#: rather than a second return value so `probe_version` keeps its one-string
#: contract for every caller and stub.
_why = threading.local()

#: Longest output tail quoted back; a stack trace is for the terminal.
_WHY_TAIL_CHARS = 200


def _tail(*texts: Optional[str]) -> str:
    """The last non-empty line across `texts` (stderr first), trimmed."""
    for text in texts:
        lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
        if lines:
            line = lines[-1]
            return line if len(line) <= _WHY_TAIL_CHARS else line[:_WHY_TAIL_CHARS] + "…"
    return ""


def _exit_code(rc: int) -> str:
    """A Windows NTSTATUS exit (0xC0000135, a missing DLL) reads in hex, as
    every search result for it is spelled; anything small stays decimal."""
    if _platform.IS_WINDOWS and (rc < 0 or rc > 0xFFFF):
        return f"0x{rc & 0xFFFFFFFF:08X}"
    return str(rc)


def version_failure() -> Optional[str]:
    """Why this thread's last `probe_version` returned None, or None."""
    return getattr(_why, "reason", None)


def probe_version(path: str) -> Optional[str]:
    """What `path --version` says, or None if it would not tell us.

    1.0.98 prints `GitHub Copilot CLI 1.0.98.` then an update hint on a second
    line; parse_version takes the first dotted run and ignores the rest.

    On None, `version_failure()` says which of the four ways it failed —
    could not start, hung, exited non-zero, printed no version — with the
    CLI's own last line where it had one. The snapshot carries it, because
    "it did not report its version" alone is a dead end for the user and,
    seen only on Windows so far, for us too.
    """
    _why.reason = None
    try:
        res = _run_probe(path, "--version", timeout=_VERSION_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        _why.reason = f"it was still running after {_VERSION_TIMEOUT_S} seconds"
        return None
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        _why.reason = f"it could not be started ({exc})"
        return None
    said = _tail(res.stderr, res.stdout)
    if res.returncode != 0:
        _why.reason = (f"it exited with code {_exit_code(res.returncode)}"
                       + (f" and said: {said}" if said else " and said nothing"))
        return None
    text = (res.stdout or "") + "\n" + (res.stderr or "")
    got = parse_version(text)
    if not got:
        _why.reason = ("it printed no version number" + (f", only: {said}" if said else ""))
        return None
    return ".".join(str(p) for p in got)


def config_dir() -> str:
    """Copilot's config dir: `COPILOT_HOME` is the CLI's own override
    (`copilot help environment`), `~/.copilot` otherwise."""
    return os.environ.get("COPILOT_HOME") or os.path.expanduser("~/.copilot")


# --- the credential, and whose it is ------------------------------------------
#
# Copilot has three ways to be signed in and reads them in this order: a token
# in COPILOT_GITHUB_TOKEN (then GH_TOKEN, GITHUB_TOKEN), else the credential
# `copilot login` stored. D10 adds the fused twist: when those leave Copilot
# signed out and `gh` is signed in, `gh auth token`'s answer goes into
# COPILOT_GITHUB_TOKEN, so a machine with no Copilot login and a working `gh`
# still works. It is a FALLBACK, never a precedence: a user-set
# COPILOT_GITHUB_TOKEN is never overridden, and a stored login that works is
# never shadowed by a gh account that has no Copilot seat.

#: The env names Copilot reads a token from, in its own precedence order.
TOKEN_ENV = ("COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN")


def gh_token() -> Optional[str]:
    """`gh auth token`'s answer, or None. The value is handed to one child
    process and then dropped: NEVER logged, never cached, never in the
    snapshot — `account.method == "gh"` is the only trace it leaves.

    `gh` is resolved through github_setup, not `which`: the app installs its
    own `gh` under the shell home, which a Dock-launched PATH never sees.
    """
    path, _source = github_setup.resolve()
    if not path or not executable(path):
        return None
    try:
        res = subprocess.run(
            [path, "auth", "token"], capture_output=True,
            timeout=_GH_TOKEN_TIMEOUT_S, env=_child_env(), **SUBPROCESS_KWARGS,
        )
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    if res.returncode != 0:
        return None
    token = (res.stdout or "").strip()
    return token or None


#: What `session/new` answers with a credential missing (observed on 1.0.98:
#: `{"code": -32000, "message": "Authentication required"}`). The message is
#: matched ANCHORED: a substring test on "auth"/"sign" also matches "not
#: authorized to use Copilot" — an entitlement error, which a sign-in does not
#: fix — and "design", "signal", "author".
_SIGNED_OUT_CODE = -32000
_SIGNED_OUT_RE = re.compile(r"(?:authentication required|not logged in)\b")

#: A Copilot session id. The probe deletes `session-state/<id>/` by it, so
#: anything else — `..`, a slash — is never joined onto a path. Either case:
#: a UUID's hex digits may be spelled upper.
_SESSION_ID_RE = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I)


def _classify(reply: dict) -> Optional[bool]:
    """A `session/new` reply → True / False / None-unknown. Only the signed-out
    error is False; every other error is None, because False is what puts
    "sign in" in front of the user and a sign-in cannot fix those."""
    if "result" in reply:
        return True
    error = reply.get("error")
    if not isinstance(error, dict):
        return None
    text = str(error.get("message") or "").strip().lower()
    if error.get("code") == _SIGNED_OUT_CODE or _SIGNED_OUT_RE.match(text):
        return False
    return None


def _forget_session(reply: dict) -> None:
    """Delete the session the probe's `session/new` created. Copilot persists
    every ACP session under `session-state/<id>/` (verified live), so without
    this each health read leaves one behind for `copilot --resume` to list."""
    result = reply.get("result")
    sid = result.get("sessionId") if isinstance(result, dict) else None
    if isinstance(sid, str) and _SESSION_ID_RE.fullmatch(sid):
        shutil.rmtree(os.path.join(config_dir(), "session-state", sid),
                      ignore_errors=True)


def _acp_probe(path: str, token: Optional[str]) -> Optional[bool]:
    """Ask the CLI's ACP server for a session — True / False / None-unknown.

    `initialize` then `session/new` on a throwaway cwd; `_classify` reads the
    reply. Timeout, a dead child, output we could not parse — all None,
    because "could not tell" must never render as "sign in". A session that
    was created is deleted again once the child is reaped.

    `token` goes into COPILOT_GITHUB_TOKEN unless the user already set that
    name: theirs is the credential Copilot will use, so it is the one probed.

    PLAIN `proc.kill()`, NOT A PROCESS GROUP. `start_new_session=True` forces
    CPython off posix_spawn onto fork()+exec, and this runs in the server, where
    a fork with libproj resident dies SIGSEGV before exec (claude_spawn.py's
    history). --disable-builtin-mcps keeps the child from starting MCP servers
    of its own, so there is nothing a group kill would reach that a kill of the
    child does not. No `cwd=` for the same reason; the tempdir travels only in
    the RPC params. (Windows is the exception `kill_tree` makes: there the
    child may be `copilot.cmd`, and the CLI is its grandchild.)
    """
    extra = ({"COPILOT_GITHUB_TOKEN": token}
             if token and not os.environ.get("COPILOT_GITHUB_TOKEN") else None)
    workdir = tempfile.mkdtemp(prefix="fused-copilot-probe-")
    proc = None
    answer: list = []

    def _reader(stream) -> None:
        # Runs until EOF; the deadline is kept by the join below.
        try:
            for line in stream:
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if isinstance(msg, dict) and msg.get("id") == 2:
                    answer.append(msg)
                    return
        except (OSError, ValueError):
            pass

    try:
        proc = subprocess.Popen(
            _platform.cli_argv(
                [path, "--acp", "--no-auto-update", "--disable-builtin-mcps"]),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, env=_child_env(extra),
            **SUBPROCESS_KWARGS,
        )
        for msg in (
            {"jsonrpc": "2.0", "id": 1, "method": "initialize",
             "params": {"protocolVersion": 1, "clientCapabilities": {}}},
            {"jsonrpc": "2.0", "id": 2, "method": "session/new",
             "params": {"cwd": workdir, "mcpServers": []}},
        ):
            proc.stdin.write(json.dumps(msg) + "\n")
        proc.stdin.flush()
        thread = threading.Thread(target=_reader, args=(proc.stdout,), daemon=True)
        thread.start()
        thread.join(_ACP_TIMEOUT_S)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    finally:
        if proc is not None:
            # The host's own reap order (contract §5): close stdin, wait, THEN
            # kill. An ACP server exits on stdin EOF and tears down the MCP
            # servers it started (a user's ~/.copilot/mcp-config.json ones are
            # not covered by --disable-builtin-mcps); a bare SIGKILL would
            # orphan those, once per health read.
            try:
                proc.stdin.close()
            except (OSError, ValueError):
                pass
            try:
                proc.wait(2)
            except subprocess.TimeoutExpired:
                try:
                    kill_tree(proc)
                    proc.wait(5)
                except (OSError, subprocess.SubprocessError):
                    pass
            except OSError:
                pass
        shutil.rmtree(workdir, ignore_errors=True)
    if not answer:
        return None
    # After the reap, never before: a live child could still write the dir.
    _forget_session(answer[0])
    return _classify(answer[0])


def _user_tokens() -> list:
    """The token values the USER put in the environment, in TOKEN_ENV order."""
    return [v for v in ((os.environ.get(n) or "").strip() for n in TOKEN_ENV) if v]


def _sign_in_detail(path: str) -> tuple:
    """`(signed, via_gh, token)` — the two-step probe the module docstring
    describes, with the gh token the second step proved (None otherwise) so
    the model listing that follows can spawn with the same credential.

    Step one probes the CLI's own credentials (stored login, or a user-set
    token, which stays in the env). Only a definite False goes on to step two,
    and only when there is a gh token that is not already the user's — with
    GH_TOKEN set, `gh auth token` just echoes it back — and the user has not
    set COPILOT_GITHUB_TOKEN, which the gh token would otherwise override.
    A second probe that says False leaves step one's False standing: without
    `method == "gh"` the host spawns without the token, so False is the truth
    about the spawn that will happen. One that could not tell (a timeout)
    makes the whole answer None — a slow probe on a gh-only machine must not
    read as "sign in" (`_measure` then carries the last account forward).
    """
    first = _acp_probe(path, None)
    if first is not False or os.environ.get("COPILOT_GITHUB_TOKEN"):
        return first, False, None
    token = gh_token()
    if not token or token in _user_tokens():
        return first, False, None
    second = _acp_probe(path, token)
    if second is None:
        return None, False, None
    return (True, True, token) if second else (first, False, None)


def _sign_in(path: str) -> tuple:
    """`(signed, via_gh)` — `_sign_in_detail` without the token."""
    signed, via_gh, _token = _sign_in_detail(path)
    return signed, via_gh


def signed_in(path: Optional[str] = None) -> Optional[bool]:
    """Whether Copilot has a credential — True, False, or None for unknown.

    Tri-state like claude_health.signed_in and for the same reason: False is
    what puts "sign in" in front of the user, so only the CLI may say it.
    With a runnable CLI the two-step probe is the answer; without one, a
    token in the environment is positive evidence, and absence of one is
    nothing.
    """
    if path:
        answer, _via_gh = _sign_in(path)
        if answer is not None:
            return answer
    return True if _user_tokens() else None


def account(signed: Optional[bool], via_gh: bool,
            identity: Optional[dict] = None) -> Optional[dict]:
    """WHO is signed in, in the shape the wizard's "Signed in" row reads:
    `{method, email, org, plan, login, host}`. Copilot's ACP tells us
    nothing about the account (email and org stay None); `login`, `host`
    and `plan` come from the headless server's `account.getCurrentAuth`
    (`discover_account`'s `identity`), when it answered — they are what
    binds a carried model list to its user (`_carried_models`). `method`
    says which credential the host will spawn with, and agent.py reads it
    to decide whether to inject the gh token:

      * "token"   — a token the user put in the environment, and it works;
      * "copilot" — no such token; the CLI's stored `copilot login` works;
      * "gh"      — neither works and the gh-token probe did (`_sign_in`).
    """
    if signed is not True:
        return None
    if via_gh:
        method = "gh"
    elif any((os.environ.get(n) or "").strip() for n in TOKEN_ENV):
        method = "token"
    else:
        method = "copilot"
    ident = identity if isinstance(identity, dict) else {}
    return {"method": method, "email": None, "org": None,
            "plan": ident.get("plan") or None,
            "login": ident.get("login") or None,
            "host": ident.get("host") or None}


# --- which models this account may run, and what each takes ------------------
#
# Copilot's model list is PER ACCOUNT: the plan (Free, Pro, Pro+, Business,
# Enterprise) and an organisation's model policy decide which ids `--model`
# accepts, and the set moves with every release. ACP has no `models.list`, but
# the CLI's SDK server (`copilot --headless --stdio`, JSON-RPC with
# Content-Length framing, the transport the bundled `copilot-sdk` speaks) has
# one, and it answers with the ids the signed-in account may run and, per
# model, whether `--reasoning-effort` applies and which levels it takes
# (verified 2026-10-23 against 1.0.103: `connect` → `{ok, protocolVersion:3,
# version}`, `models.list` → `{models:[{id, name, capabilities{supports{
# reasoningEffort}}, policy{state}, billing{multiplier}, supportedReasoning
# Efforts?, defaultReasoningEffort?, modelPickerCategory?, vendor?}]}`; signed
# out it answers `-32603 "... Not authenticated. Please authenticate first."`).
#
# The list rides in the health snapshot as `models`, measured right after the
# sign-in probe with the credential that probe found works, and the catalog
# (`agent_backends/copilot.py`) serves it in place of the static shortlist
# while `agent.py` reads the same file to know which models take an effort.
# A listing that could not tell carries the previous snapshot's list forward,
# the way `account` is carried: a slow read must not shrink the picker.

#: The SDK server: a Node start plus two local RPCs, the second of which asks
#: the Copilot API for the account's catalog. Bounded like the ACP probe; a
#: timeout reads as "could not tell", never as "no models".
_HEADLESS_TIMEOUT_S = 20
#: How the app introduces itself on `connect` (the server refuses the ACP
#: `clientInfo` shape: it wants editor/extension names).
_HEADLESS_CLIENT = {"editorName": "fused-render", "editorVersion": "1"}


def _frame(msg: dict) -> bytes:
    body = json.dumps(msg).encode("utf-8")
    return b"Content-Length: %d\r\n\r\n%s" % (len(body), body)


def _read_frames(stream, want_ids, out: list) -> None:
    """Read Content-Length frames off `stream`, collecting every REPLY in
    `out`, until a reply to EACH id in `want_ids` has arrived or EOF. The
    server may answer out of order (the account question is local, the
    model listing goes to the Copilot API), so stopping at the last id
    sent could drop an earlier one still in flight. Runs on a thread; the
    deadline is the caller's join."""
    buf = b""
    pending = set(want_ids)
    try:
        while True:
            chunk = stream.read1(65536) if hasattr(stream, "read1") else stream.read(1)
            if not chunk:
                return
            buf += chunk
            while True:
                cut = buf.find(b"\r\n\r\n")
                if cut < 0:
                    break
                length = None
                for header in buf[:cut].decode("ascii", "replace").split("\r\n"):
                    name, _, value = header.partition(":")
                    if name.strip().lower() == "content-length":
                        try:
                            length = int(value.strip())
                        except ValueError:
                            length = None
                if length is None:
                    return  # not the protocol we expected: give up, not guess
                if len(buf) < cut + 4 + length:
                    break
                body, buf = buf[cut + 4:cut + 4 + length], buf[cut + 4 + length:]
                try:
                    msg = json.loads(body)
                except ValueError:
                    continue
                if isinstance(msg, dict) and "id" in msg and "method" not in msg:
                    out.append(msg)  # a reply; notifications are skipped
                    pending.discard(msg.get("id"))
                    if not pending:
                        return
    except (OSError, ValueError):
        return


#: The request ids of the headless session, in the order they are sent:
#: `connect`, then `account.getCurrentAuth` (WHO the credential is: login,
#: host, Copilot plan — verified 2026-10-23 on 1.0.103 to answer
#: `{authInfo: {type, host, login, copilotUser{login, copilot_plan,
#: access_type_sku, …}}, authErrors[]}`; signed out, `authErrors` alone),
#: then `models.list`. The reader waits for both replies, in any order.
_RPC_CONNECT, _RPC_AUTH, _RPC_MODELS = 1, 2, 3


def _headless_session(path: str, token: Optional[str]) -> dict:
    """One headless server session: `connect`, `account.getCurrentAuth`,
    `models.list` — the raw replies by request id (`{2: <reply>, 3:
    <reply>}`), fewer or none when the server could not be asked (timeout,
    a dead child, output that is not the protocol). Never raises. Same
    child discipline as `_acp_probe`: no process group, no `cwd=`,
    close-then-wait-then-kill. `token` rides in COPILOT_GITHUB_TOKEN unless
    the user set that name."""
    extra = ({"COPILOT_GITHUB_TOKEN": token}
             if token and not os.environ.get("COPILOT_GITHUB_TOKEN") else None)
    # BYTES on both pipes: Content-Length counts bytes, so the text mode the
    # shared kwargs ask for would miscount any non-ASCII model name.
    kwargs = {k: v for k, v in SUBPROCESS_KWARGS.items()
              if k not in ("text", "encoding", "errors", "universal_newlines")}
    proc = None
    answers: list = []
    try:
        proc = subprocess.Popen(
            _platform.cli_argv(
                [path, "--headless", "--stdio", "--no-auto-update"]),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, env=_child_env(extra), **kwargs,
        )
        proc.stdin.write(_frame({
            "jsonrpc": "2.0", "id": _RPC_CONNECT, "method": "connect",
            "params": {"clientInfo": dict(_HEADLESS_CLIENT),
                       "supportedTaskKinds": ["agent", "client", "shell"]}}))
        proc.stdin.write(_frame({
            "jsonrpc": "2.0", "id": _RPC_AUTH, "method": "account.getCurrentAuth",
            "params": {}}))
        proc.stdin.write(_frame({
            "jsonrpc": "2.0", "id": _RPC_MODELS, "method": "models.list", "params": {}}))
        proc.stdin.flush()
        thread = threading.Thread(target=_read_frames,
                                  args=(proc.stdout, (_RPC_AUTH, _RPC_MODELS), answers),
                                  daemon=True)
        thread.start()
        thread.join(_HEADLESS_TIMEOUT_S)
    except Exception:  # noqa: BLE001 - a session that fails is "could not tell"
        return {}
    finally:
        if proc is not None:
            try:
                proc.stdin.close()
            except (OSError, ValueError):
                pass
            try:
                proc.wait(2)
            except subprocess.TimeoutExpired:
                try:
                    kill_tree(proc)
                    proc.wait(5)
                except (OSError, subprocess.SubprocessError):
                    pass
            except OSError:
                pass
    return {m.get("id"): m for m in answers if isinstance(m, dict)}


def _headless_models(path: str, token: Optional[str]) -> Optional[list]:
    """`models.list`'s raw model dicts, or None when it could not tell."""
    return _models_of(_headless_session(path, token).get(_RPC_MODELS))


def _models_of(reply) -> Optional[list]:
    result = reply.get("result") if isinstance(reply, dict) else None
    models = result.get("models") if isinstance(result, dict) else None
    return models if isinstance(models, list) else None


def _identity_of(reply) -> Optional[dict]:
    """`account.getCurrentAuth`'s reply → the CREDENTIAL-FREE identity the
    snapshot may store: `{login, host, kind, plan, sku}`, or None when the
    server named no authenticated user (signed out: `authErrors` alone) or
    the reply is not the shape. The `authInfo` variants for a gh or an env
    token CARRY THE TOKEN ITSELF; only these five named fields are copied,
    so nothing else in that object can reach the cache file."""
    result = reply.get("result") if isinstance(reply, dict) else None
    info = result.get("authInfo") if isinstance(result, dict) else None
    if not isinstance(info, dict):
        return None
    user = info.get("copilotUser") if isinstance(info.get("copilotUser"), dict) else {}
    login = str(info.get("login") or user.get("login") or "").strip()
    host = str(info.get("host") or "").strip()
    if not login and not host:
        return None
    return {
        "login": login or None,
        "host": host or None,
        "kind": str(info.get("type") or "") or None,
        "plan": str(user.get("copilot_plan") or "") or None,
        "sku": str(user.get("access_type_sku") or "") or None,
    }


def _effort_vocabulary() -> tuple:
    """The effort ids every surface of this app speaks (`agent_backends`
    EFFORTS, one list for all agents — pinned by tests). The CLI's flag also
    takes `none` and `minimal`, which no picker, record or router here knows,
    so a model's list is cut to this vocabulary, in this order."""
    from fused_render.agent_backends.copilot import EFFORTS
    return tuple(EFFORTS)


def normalize_models(raw: list) -> list:
    """The SDK's model dicts → the rows the snapshot stores and the catalog
    serves: `{id, label, reasoning, efforts, default_effort, category,
    vendor, multiplier}`. A model an organisation policy DISABLED is left
    out (the CLI refuses it at `--model`); `unconfigured` is kept — it is the
    state of every model on a plan without a policy page. A model whose
    capabilities say no reasoning effort gets `efforts: []`; one that says
    yes but names no levels gets the whole vocabulary (what the CLI accepted
    for every GPT and Gemini id before it published lists). Rows without an
    id, and duplicate ids, are dropped."""
    vocab = _effort_vocabulary()
    out, seen = [], set()
    for m in raw:
        if not isinstance(m, dict):
            continue
        mid = str(m.get("id") or "").strip()
        if not mid or mid in seen:
            continue
        policy = m.get("policy") if isinstance(m.get("policy"), dict) else {}
        if str(policy.get("state") or "") == "disabled":
            continue
        caps = m.get("capabilities") if isinstance(m.get("capabilities"), dict) else {}
        supports = caps.get("supports") if isinstance(caps.get("supports"), dict) else {}
        listed = m.get("supportedReasoningEfforts")
        listed = [str(e) for e in listed] if isinstance(listed, list) else None
        flag = supports.get("reasoningEffort")
        reasoning = bool(flag) if isinstance(flag, bool) else bool(listed)
        if not reasoning:
            efforts: list = []
        elif listed:
            efforts = [e for e in vocab if e in listed]
        else:
            efforts = list(vocab)
        default = str(m.get("defaultReasoningEffort") or "")
        if default not in efforts:
            default = ""
        billing = m.get("billing") if isinstance(m.get("billing"), dict) else {}
        multiplier = billing.get("multiplier")
        if not isinstance(multiplier, (int, float)) or isinstance(multiplier, bool):
            multiplier = None
        seen.add(mid)
        out.append({
            "id": mid,
            "label": str(m.get("name") or mid).strip() or mid,
            "reasoning": bool(efforts),
            "efforts": efforts,
            "default_effort": default,
            "category": str(m.get("modelPickerCategory") or "") or None,
            "vendor": str(m.get("vendor") or "") or None,
            "multiplier": multiplier,
        })
    return out


def discover_account(path: str, token: Optional[str] = None) -> dict:
    """WHO the credential is and WHICH models it may run, from one headless
    session: `{"identity": {login, host, kind, plan, sku} | None, "models":
    [normalized rows] | None}`. Either half is None when the CLI could not
    say (signed out, timed out, an older CLI without the method). An empty
    model list is None too: no account has no models, so an empty list is
    a reply we misread, not a catalog to serve."""
    replies = _headless_session(path, token)
    raw = _models_of(replies.get(_RPC_MODELS))
    rows = normalize_models(raw) if raw is not None else []
    return {"identity": _identity_of(replies.get(_RPC_AUTH)),
            "models": rows or None}


def list_models(path: str, token: Optional[str] = None) -> Optional[list]:
    """`discover_account`'s models alone."""
    return discover_account(path, token)["models"]


def _same_identity(a: Optional[dict], b: Optional[dict]) -> bool:
    """Two account records name the SAME signed-in user: both carry a login
    and they agree on login and host. No login on either side is no
    identity, and two unknowns are never "the same"."""
    if not isinstance(a, dict) or not isinstance(b, dict):
        return False
    if not a.get("login") or not b.get("login"):
        return False
    return (a.get("login"), a.get("host")) == (b.get("login"), b.get("host"))


def _carried_models(acct: Optional[dict]) -> Optional[list]:
    """The last snapshot's `models`, for a measure whose listing could not
    tell — read like `_carried_account`, regardless of the fingerprint,
    from the same store (`config_dir`), and ONLY for the same signed-in
    user (`_same_identity`: the login and host `account.getCurrentAuth`
    named, carried on `account`). The list is the account's; two `copilot
    login`s in one store are two accounts with two plans, so a measure
    that cannot name its user — or names another — carries nothing and the
    static shortlist shows until the next listing."""
    prev = _read_cache()
    if not prev or prev.get("config_dir") != config_dir():
        return None
    if not _same_identity(prev.get("account"), acct):
        return None
    models = prev.get("models")
    return list(models) if isinstance(models, list) and models else None


def cached_models() -> Optional[list]:
    """The models the last snapshot listed, or None — read RAW, without the
    freshness gates `cached()` applies: a moved PATH or an upgraded binary
    does not change which models the account may run, and the pickers are
    better served by yesterday's list than by the static shortlist. The
    catalog (`agent_backends/copilot.py`) and nothing else reads this;
    `agent.py` reads the same file by hand."""
    snap = _read_cache()
    models = snap.get("models") if isinstance(snap, dict) else None
    return list(models) if isinstance(models, list) and models else None


# --- what kind of install is this, and can we repair it ----------------------

#: The install line the app runs itself (copilot_install.py) and shows first.
#:
#: WHY THE SCRIPT AND NOT NPM. docs.github.com (install-copilot-cli, read
#: 2026-10-16) lists five equal ways — `npm install -g @github/copilot`,
#: `winget install GitHub.Copilot`, `brew install --cask copilot-cli`, and the
#: curl/wget forms of https://gh.io/copilot-install — and marks none as
#: primary. The script is the one a Dock-launched app can run without a
#: prerequisite it cannot check (npm needs Node 22+), it lands in ~/.local/bin
#: (first in `candidates()`), and it is the same `curl … | bash` shape
#: claude_install already runs. Windows is not a target of this package.
INSTALL_COMMAND_POSIX = "curl -fsSL https://gh.io/copilot-install | bash"

#: Windows has two lines, because the gh.io script is bash-only. npm first,
#: when it can work: it is the same prerequisite Codex and Gemini already
#: have there, it tracks the newest release, and it is what VS Code's own
#: Copilot CLI shim tries first. But only with Node 22+ behind it (GitHub's
#: stated floor): an npm on an older Node installs a CLI that cannot start.
INSTALL_COMMAND_WINDOWS = "npm install -g @github/copilot"

#: ...and WinGet when npm cannot: no Node at all is the commonest way a
#: Windows setup failed. The package (winget-pkgs manifests/g/GitHub/Copilot,
#: read 2026-12-15) is a zip around one portable `copilot.exe`, linked into
#: `WinGet\Links` (`WINDOWS_CANDIDATES`) — a real executable, no Node, no
#: `.cmd`. The two `--accept-*` flags answer the source and package agreements
#: a button cannot, and `--disable-interactivity` makes anything else a
#: failure rather than a prompt nobody sees. Two costs, which is why it is the
#: fallback: its manifests trail npm by weeks (v1.0.104 there against 1.0.126
#: on npm, both above MIN_VERSION), and the package depends on PowerShell 7,
#: which WinGet installs alongside when missing (that may raise a UAC prompt).
WINGET_ID = "GitHub.Copilot"
_WINGET_FLAGS = (f"--id {WINGET_ID} --exact --source winget "
                 "--accept-source-agreements --accept-package-agreements "
                 "--disable-interactivity")
INSTALL_COMMAND_WINDOWS_WINGET = f"winget install {_WINGET_FLAGS}"

#: GitHub's stated Node floor for the npm install.
NODE_MIN_MAJOR = 22
_NODE_TIMEOUT_S = 5

#: Where WinGet's App Execution Alias lives, for a PATH that lacks the dir.
_WINGET_ALIAS = r"%LOCALAPPDATA%\Microsoft\WindowsApps\winget.exe"


def _find_tool(name: str) -> Optional[str]:
    """`name` on the augmented PATH (the registry's live PATH included), or
    None. One seam for every Windows tool lookup here."""
    return shutil.which(name, path=augmented_path())


def _node_major() -> Optional[int]:
    """The major version of the `node` an npm install would run, or None."""
    node = _find_tool("node")
    if not node:
        return None
    try:
        res = subprocess.run([node, "--version"], capture_output=True,
                             timeout=_NODE_TIMEOUT_S, env=_child_env(),
                             **SUBPROCESS_KWARGS)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    got = parse_version(res.stdout or "") if res.returncode == 0 else None
    return got[0] if got else None


def _winget_available() -> bool:
    if _find_tool("winget"):
        return True
    # An App Execution Alias is a reparse point `isfile` can reject; lexists
    # is enough to know the alias is installed.
    return os.path.lexists(os.path.expandvars(_WINGET_ALIAS))


def windows_installer() -> str:
    """Which Windows install line this machine can run: `npm` or `winget`.
    npm when there is an npm AND a Node it supports; WinGet when not and
    WinGet is here; npm otherwise, whose failure then names what is missing."""
    if (_find_tool("npm")
            and (_node_major() or 0) >= NODE_MIN_MAJOR):
        return "npm"
    if _winget_available():
        return "winget"
    return "npm"


def install_command() -> str:
    """The install line, as a user would type it."""
    if sys.platform == "win32":
        if windows_installer() == "winget":
            return INSTALL_COMMAND_WINDOWS_WINGET
        return INSTALL_COMMAND_WINDOWS
    return INSTALL_COMMAND_POSIX


#: Install methods where `copilot update` genuinely updates the binary, and
#: the commands for the ones it does not. `copilot update --help` says a
#: downloaded version applies "on standalone-binary installations" — that is
#: the script install. A cask is Homebrew's to upgrade; an npm install is
#: npm's, and `copilot update` on one is unverified, so it is named rather
#: than offered. A WinGet portable is WinGet's: it tracks the version it
#: installed. "system" is a package we cannot name a manager for.
UPDATES_ITSELF = ("native",)
MANAGED_UPDATE_COMMANDS = {
    "brew": "brew upgrade --cask copilot-cli",
    "npm": "npm install -g @github/copilot@latest",
    "winget": f"winget upgrade {_WINGET_FLAGS}",
}

#: Path fingerprints — `(method, needles, anchored)` exactly as claude_health
#: keeps them, including the anchoring argument (`/bin/` as a substring
#: matches nearly every path). `/usr/local/bin` is absent on purpose: an npm
#: prefix, an Intel-Mac cask link and a root-run script install all land
#: there, and unknown keeps the update on offer where a wrong guess takes it
#: away. Windows paths are matched with their backslashes turned forward
#: (`install_method`): `WinGet\Links` and `WinGet\Packages` are WinGet's, and
#: `%APPDATA%\npm` is npm's global prefix.
_PATH_METHODS = (
    ("winget", ("/microsoft/winget/", "/winget/links/", "/winget/packages/"),
     False),
    ("brew", ("/opt/homebrew/", "/usr/local/cellar/", "/usr/local/caskroom/",
              "/home/linuxbrew/"), False),
    ("npm", ("/node_modules/", "/.npm-global/", "/library/pnpm/",
             "/.bun/bin/", "/appdata/roaming/npm/"), False),
    ("native", ("/.local/bin/", "/.local/share/copilot/"), False),
    ("system", ("/usr/bin/", "/usr/lib/", "/bin/"), True),
)


def install_method(path: Optional[str]) -> Optional[str]:
    """How this copy was installed, by path, or None. There is no `copilot
    doctor` to ask, so this is always the guess — and None is a real answer
    that never suppresses the update offer."""
    if not path:
        return None
    lowered = path.lower().replace("\\", "/")
    for method, needles, anchored in _PATH_METHODS:
        match = lowered.startswith if anchored else lowered.__contains__
        if any(match(needle) for needle in needles):
            return method
    return None


def update_plan(method: Optional[str]) -> dict:
    """Whether an update can be offered, and what would run — the three
    outcomes of claude_health.update_plan. No DISABLE_UPDATES analogue:
    COPILOT_AUTO_UPDATE=false stops only the background check and leaves
    `copilot update` working (`copilot update --help`)."""
    if method in UPDATES_ITSELF:
        return {"updatable": True, "command": "copilot update", "manager": None,
                "reason": None}
    if method in MANAGED_UPDATE_COMMANDS:
        return {"updatable": False, "command": MANAGED_UPDATE_COMMANDS[method],
                "manager": method,
                "reason": f"{method} owns this install, so it updates through {method}"}
    if method == "system":
        return {"updatable": False, "command": None, "manager": "system",
                "reason": "a system package manager owns this install"}
    return {"updatable": None, "command": "copilot update", "manager": None,
            "reason": None}


def add_to_shell_path() -> dict:
    """Append the PATH line to the user's shell rc — the strip's one-click fix.

    claude_health.add_to_shell_path against this module's resolver; the
    idempotence rule (by directory, not by line) and the error sentences are
    its. Returns `{ok, rc_file, line}` or `{ok: False, error}`.
    """
    path, _source = resolve(allow_shell=False)
    if not path or not executable(path):
        return {"ok": False, "error": "there is no Copilot CLI on this machine "
                                      "to put on the PATH — install it first"}
    fix = path_fix(path)
    if not fix:
        return {"ok": False, "error": "this shell's profile isn't one the app "
                                      "can safely edit — add the directory to "
                                      "your PATH by hand"}
    rc_path = os.path.expanduser(fix["rc_file"])
    bindir = os.path.dirname(os.path.abspath(path))
    rel = "$HOME" + bindir[len(os.path.expanduser("~")):]
    try:
        os.makedirs(os.path.dirname(rc_path) or ".", exist_ok=True)
        existing = ""
        if os.path.exists(rc_path):
            with open(rc_path, "r", encoding="utf-8", errors="replace") as f:
                existing = f.read()
        if bindir in existing or rel in existing:
            return {"ok": True, "rc_file": fix["rc_file"], "line": fix["line"],
                    "already": True}
        with open(rc_path, "a", encoding="utf-8") as f:
            lead = "" if (not existing or existing.endswith("\n")) else "\n"
            f.write(f"{lead}{fix['line']}\n")
    except OSError as exc:
        return {"ok": False, "error": f"could not write {fix['rc_file']}: {exc}"}
    return {"ok": True, "rc_file": fix["rc_file"], "line": fix["line"],
            "already": False}


# --- the cached snapshot ------------------------------------------------------
#
# Same shape and same two gates as claude_health: a fingerprint for "is this
# the same binary" and an age for "could the answer have changed anyway" (a
# sign-out moves no file). Its own cache file, so the two reports never read
# each other's.

_CACHE_NAME = "copilot-health.json"
_LOCK = threading.Lock()
#: 2: the snapshot carries `models` (2026-10-23); a 1 re-measures once.
_CACHE_VERSION = 2
_MAX_AGE_S = 60.0


def _cache_path() -> str:
    return os.path.join(storage.home_dir(), _CACHE_NAME)


def _fingerprint(path: Optional[str]) -> str:
    """What must be unchanged for a cached snapshot to still be true. COPILOT_HOME
    is in it because it moves the credential store, which moves `signed_in`;
    the NAMES of the set token variables because one appearing or vanishing
    moves `signed_in` and `account.method` (never the values — this string is
    written to disk)."""
    stamp = ""
    if path:
        try:
            stamp = str(os.stat(path).st_mtime_ns)
        except OSError:
            stamp = "missing"
    tokens = ",".join(n for n in TOKEN_ENV if (os.environ.get(n) or "").strip())
    return "\x1f".join([str(_CACHE_VERSION), os.environ.get(BIN_ENV, ""),
                        os.environ.get("PATH", ""),
                        os.environ.get("COPILOT_HOME", ""), tokens,
                        path or "", stamp])


def _measure(allow_shell: bool = True) -> dict:
    """Run every probe and build a fresh snapshot. Never raises."""
    path, source = resolve(allow_shell=allow_shell)
    if source == "shell" and path:
        adopt(path)
    _why.reason = None
    version = probe_version(path) if path else None
    version_error = version_failure() if path and version is None else None
    usable = bool(path) and (source != "override" or executable(path))
    outdated = is_outdated(version, MIN_VERSION)
    method = install_method(path) if usable else None
    plan = update_plan(method)

    on_shell_path: Optional[bool] = None
    if usable:
        if source in ("path", "shell"):
            on_shell_path = True
        elif source == "candidate" and allow_shell:
            on_shell_path = _shell_probe() is not None
    fix = path_fix(path) if (usable and on_shell_path is False) else None

    # One ACP spawn answers "signed in?", two only when the first says no and
    # `gh` has a token to try (`_sign_in`). The token lives inside that call.
    signed, via_gh, token = _sign_in_detail(path) if usable else (None, False, None)
    # BROKEN IS A CLI THAT ANSWERS NOTHING, not one that only withheld its
    # version. `broken` short-circuits every other issue in the UI, and Copilot
    # has no `doctor` to offer there, so a signed-out machine whose `--version`
    # failed (seen on Windows/WSL) got no Sign in button at all. A definite
    # yes/no from the ACP probe is the same binary answering, so the version
    # stays unknown (never "outdated") and the sign-in row is shown.
    broken = usable and version is None and signed is None
    # WHO THE CREDENTIAL IS AND WHICH MODELS IT MAY RUN (`discover_account`,
    # one headless session): asked only of a CLI that just proved a
    # credential, with that credential.
    found = (discover_account(path, token) if (usable and signed is True)
             else {"identity": None, "models": None})
    acct = account(signed, via_gh=via_gh, identity=found["identity"])
    if signed is None:
        signed = signed_in(None)
        # A probe that could not tell is no news about the credential, so the
        # last snapshot's account stands — above all its `method`, which is
        # agent.py's gh-token gate. Dropping it on one slow read would spawn
        # a gh-only machine signed out.
        acct = (_carried_account() if usable else None) or account(signed, False)
    # A listing that could not tell keeps the last snapshot's list for the
    # SAME signed-in user (`_carried_models`), as the account is kept; a
    # definite sign-out, another user, or no user named drops it (the static
    # shortlist shows again until the next listing).
    models = found["models"]
    if models is None and usable and signed is not False:
        models = _carried_models(acct)

    return {
        "found": usable,
        "path": path,
        "source": source,
        "version": version,
        "min_version": MIN_VERSION,
        "outdated": outdated,
        "broken": broken,
        # Why `--version` came back empty, when it did — the clause the broken
        # card prints (`probe_version`). None when it answered, or when the
        # probe was stubbed and could not say.
        "version_error": version_error,
        "signed_in": signed,
        "account": acct,
        "config_dir": config_dir(),
        "platform": sys.platform,
        "install_command": install_command(),
        "install_method": method,
        "updatable": plan["updatable"],
        "update_command": plan["command"],
        "update_manager": plan["manager"],
        "update_blocked_reason": plan["reason"],
        # No `copilot doctor` exists; kept so the two snapshots share a shape.
        "doctor": None,
        # The account's model list (`normalize_models` rows), or None when
        # the CLI could not say — then the catalog serves its static rows.
        "models": models,
        "on_shell_path": on_shell_path,
        "path_fix_command": fix["command"] if fix else None,
        "checked_at": time.time(),
        "fingerprint": _fingerprint(path),
    }


def _read_cache() -> Optional[dict]:
    data = storage.read_json(_cache_path())
    return data if isinstance(data, dict) else None


def _carried_account() -> Optional[dict]:
    """The last snapshot's `account`, for a measure whose probe could not
    tell. Read regardless of the fingerprint — an upgraded binary or a moved
    PATH does not move the credential — but only from the same credential
    store, which is what `config_dir` names."""
    prev = _read_cache()
    if not prev or prev.get("config_dir") != config_dir():
        return None
    acct = prev.get("account")
    return dict(acct) if isinstance(acct, dict) else None


def cached() -> Optional[dict]:
    """The cached snapshot if still trustworthy, else None — NEVER a measure."""
    c = _read_cache()
    if c and c.get("fingerprint") == _fingerprint(c.get("path")) and not _too_old(c):
        return dict(c)
    return None


def snapshot(refresh: bool = False) -> dict:
    """The health snapshot: cached when still valid, re-measured when not."""
    with _LOCK:
        if not refresh:
            c = _read_cache()
            if (c and c.get("fingerprint") == _fingerprint(c.get("path"))
                    and not _too_old(c)):
                return dict(c)
        fresh = _measure()
        try:
            storage.write_json(_cache_path(), fresh)
        except OSError:
            pass  # an unwritable home is not a reason to withhold the answer
        return fresh


def warm_in_background() -> None:
    """Fill the cache off the request path. Called from the server entry
    points, never from create_app — importing the server in a test must not
    spawn the user's login shell. Failures are swallowed."""
    def _run() -> None:
        try:
            snapshot()
        except Exception:  # noqa: BLE001 - a warm-up must never be the failure
            pass

    threading.Thread(target=_run, daemon=True, name="copilot-health").start()


def _public(data: dict) -> dict:
    """A snapshot without its cache bookkeeping (the fingerprint carries PATH)."""
    return {k: v for k, v in data.items() if k != "fingerprint"}


def summary() -> dict:
    """The cached snapshot, as the endpoint answers it."""
    return _public(snapshot())


def summary_refreshed() -> dict:
    """`summary()` after a forced re-measure, answering with the measurement
    it just took (see claude_health.summary_refreshed for the two reasons)."""
    return _public(snapshot(refresh=True))
