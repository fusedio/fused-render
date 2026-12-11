"""The fused CLI seam: which `fused` CLI to run, and how.

Answers "which fused CLI do I run, and how?" (resolution + child-env hygiene +
error mapping) for canvases.py, which runs `fused login`/`canvas push`/`canvas
pull` through it. It owns NO endpoints and NO subprocess orchestration of its
own — canvases.py builds its child processes from these primitives.

Originally split out of deploy.py (now removed) when the account surface
landed (SPEC §27, DECISIONS D112), to keep feature routers mutually acyclic;
canvases.py is the sole remaining consumer.
"""
from __future__ import annotations

import dataclasses
import importlib
import importlib.util
import logging
import os
import re
import shlex
import stat
import sys

from fused_render import _platform

logger = logging.getLogger(__name__)


@dataclasses.dataclass(frozen=True)
class FusedCli:
    """The resolved fused CLI: the command vector, and whether it is an
    EXTERNAL interpreter (a FUSED_RENDER_FUSED_BIN override) — external
    children get PYTHONHOME/PYTHONPATH scrubbed so the packaged app's
    bundle-scoped interpreter env can't poison them (see child_env)."""

    command: list[str]
    external: bool


def _split_override(override: str, windows: bool | None = None) -> list[str]:
    """FUSED_RENDER_FUSED_BIN as an argv list, honouring quotes.

    Splitting is the point — a compound command ("uv run fused") is documented
    and supported. But a PLAIN whitespace split cannot express a path containing
    a space: it comes apart, so the override either "wasn't found" or ran
    something else entirely, with nothing in the failure pointing at the space
    as the cause. Quoting that component (or backslash-escaping the space, e.g.
    `/opt/my\\ app/py`) works, because this is the POSIX shell lexer.

    An unbalanced quote makes shlex raise. That is a malformed env var, not a
    reason to take down every caller (fused_cli() is on the canvases request
    path), so it degrades to the historical whitespace split and says so.

    Still not expressible: an UNQUOTED path containing a
    space. That is ambiguous by construction — a shell cannot read it either —
    and it is why the quoting above is the fix rather than some heuristic that
    tries to guess where the path ends.

    On Windows (`windows`, default: this platform) the lexer runs in non-POSIX
    mode: a backslash is a path separator there, not an escape, and
    `C:\\tools\\fused.exe` must survive. That mode keeps the quotes around a
    quoted component, so they are stripped here.
    """
    if windows is None:
        windows = _platform.IS_WINDOWS
    try:
        parts = shlex.split(override, posix=not windows)
        if windows:
            parts = [p[1:-1] if len(p) >= 2 and p[0] == p[-1] and p[0] in "\"'" else p
                     for p in parts]
        return parts
    except ValueError:
        logger.warning(
            "FUSED_RENDER_FUSED_BIN is not parseable as a command line (%r) — "
            "unbalanced quote? Falling back to a plain whitespace split, which "
            "cannot handle a path containing spaces.", override)
        return override.split()


def fused_cli() -> FusedCli | None:
    """Resolve the fused CLI, or None when there is none.

    Exactly TWO sources — one explicit, one autodetected — and nothing else
    (no venv-bin scan, no PATH lookup, no well-known-location guessing; a CLI
    this server didn't get from its own interpreter runs only because the
    user explicitly configured it):

      1. FUSED_RENDER_FUSED_BIN — trusted verbatim, split into an argv so a
         compound command works (e.g. "uv run fused"); quote a component that
         contains spaces (see _split_override). Mirrors the flow app's
         OPENFUSED_BIN seam; also how tests substitute a stub CLI.
      2. the `fused` package importable in THIS interpreter — run as
         ``[sys.executable, _fused_cli.py]`` (the shim sets argv[0] and calls
         fused._cli.main). Covers a venv server that pip-installed the
         [fused] extra AND the packaged macOS app, whose py2app bundle has no
         console scripts but bakes the fused package in (build_dmg.sh) and
         whose sys.executable is a real re-invokable interpreter (the
         executor's _child.py spawn pattern).
    """
    override = os.environ.get("FUSED_RENDER_FUSED_BIN")
    if override:
        parts = _split_override(override)
        return FusedCli(command=parts, external=True) if parts else None
    try:
        importable = importlib.util.find_spec("fused") is not None
    except (ImportError, ValueError):
        importable = False
    if importable:
        shim = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_fused_cli.py")
        return FusedCli(command=[sys.executable, shim], external=False)
    return None


def _installed_fused_version() -> str | None:
    """The version of the `fused` DISTRIBUTION installed in this interpreter.

    Distribution metadata, deliberately NOT ``fused.__version__``: a dev venv
    once held an older fused than pyproject pinned and every ``/api/run`` died
    with SIGSEGV, while that attribute reported misleadingly — so the attribute
    is not evidence of which wheel is actually installed.
    """
    try:
        from importlib.metadata import PackageNotFoundError, version

        return version("fused")
    except PackageNotFoundError:
        return None
    except Exception:  # noqa: BLE001 — a diagnostic must never raise
        return None


_PINNED_FUSED_RE = re.compile(r"^fused(?:\[[^\]]*\])?==")


def _pinned_fused_version() -> str | None:
    """What THIS project pins `fused` to, from fused-render's own installed
    metadata (``fused==X`` or ``fused[extra1,extra2]==X`` in Requires-Dist) —
    the only source that exists at runtime, since a shipped app has no
    pyproject.toml.

    The optional `[...]` extras group must be matched and stripped, not just
    the bare name: `[bundled]`/`[fused]` pin `fused[aws,mcp]==...` (since fused
    2.9.3b9/b10, boto3, pyarrow, `pyjwt[crypto]` and mcp sit behind those extras,
    so a bare `fused==` pin no longer builds a working DMG venv or a startable
    `fused app serve`; the pyproject.toml comment on that line has the detail). A plain `startswith("fused==")`
    check would silently stop matching the moment extras were added, turning
    this drift check into a permanent no-op with no failing test — exactly the
    class of defect `test_the_pin_is_discoverable_at_runtime` exists to catch.
    """
    try:
        from importlib.metadata import PackageNotFoundError, requires

        try:
            reqs = requires("fused-render") or []
        except PackageNotFoundError:
            return None
        for req in reqs:
            text = req.replace(" ", "")
            m = _PINNED_FUSED_RE.match(text)
            if m:
                return text[m.end():].split(";")[0].split(",")[0]
    except Exception:  # noqa: BLE001
        return None
    return None


def log_cli_provenance() -> str | None:
    """Log which `fused` CLI is in effect when it is NOT the one this app ships,
    and return the warning text (or None when all is well).

    A DEVELOPER diagnostic, not user-facing. For a shipping user there is no
    other fused: the DMG bakes the pre-release wheel into the app's own
    interpreter and `fused_cli()`'s second branch is the only path they take —
    so both states this reports (an explicit override, or an installed fused
    that does not match the pin) are conditions only a dev checkout reaches.
    That is precisely why they deserve a log rather than UI: the failures they
    cause are baffling and far from their cause. An older fused has no manifest
    shims, and BOTH the manifest-based two-way canvas sync and the clone's
    CLAUDE.md seeding are gated on those — so the override can quietly disable
    the machinery that depends on it, and it structurally bypasses the
    `_fused_cli.py` push interception too.

    The override itself stays fully supported: it is how the test suite
    substitutes a stub CLI, and how a dev points at a local build.
    """
    override = os.environ.get("FUSED_RENDER_FUSED_BIN")
    if override:
        message = (
            "using the fused CLI from FUSED_RENDER_FUSED_BIN (%s) instead of "
            "the one this app ships. The manifest shims the two-way canvas "
            "sync and clone CLAUDE.md seeding depend on may be missing, and "
            "the canvas-push interception is bypassed." % override)
        logger.warning("%s", message)
        return message
    installed = _installed_fused_version()
    if installed is None:
        # No fused importable at all: `fused_cli()` returns None and every
        # canvases endpoint already says so in its own error. Nothing to add.
        return None
    pinned = _pinned_fused_version()
    if pinned and installed != pinned:
        message = (
            "the installed fused is %s but this project pins %s. Version drift "
            "here has produced SIGSEGV on every /api/run before; reinstall "
            "with `pip install -e \".[fused]\"`." % (installed, pinned))
        logger.warning("%s", message)
        return message
    return None


# The env var that pins the workbench environment for the whole process. When
# set it wins over the preference and the Preferences row shows as locked.
WORKBENCH_ENV_VAR = "FUSED_RENDER_WORKBENCH_ENV"
# The environments a canvas can belong to (the `<env>` segment of
# `~/Fused/canvas/<env>/user/<name>`, every canvases endpoint's `env`) and that the
# DEFAULT preference may name. The env var still accepts the CLI's full table
# (stg, dev, a PR number) — but canvases.py refuses every canvas call under a
# pin outside this tuple (`_require_env`).
WORKBENCH_ENV_CHOICES = ("unstable", "staging", "prod")
# The key the settings file's old top-level on-prem setup is moved to
# (canvases.name_custom_once): an ordinary `[envs.custom]` deployment, kept
# under the env id it had before named deployments so its clones, chats and
# links never move.
CUSTOM_WORKBENCH_ENV = "custom"


def _settings() -> dict:
    """fused's settings file as canvases.py reads it (one reader, which the
    tests repoint). Lazy: canvases imports this module."""
    from fused_render.canvases import _fused_settings

    return _fused_settings()


def deployment_keys() -> tuple[str, ...]:
    """Every named on-prem deployment that can be an env id: the `[envs.<key>]`
    tables of the settings file whose key is a valid slug, usable or not
    (fused_envs.py). Read at call time: a table added in Preferences is an
    environment on the next call."""
    from fused_render import fused_envs

    try:
        return fused_envs.all_keys(_settings())
    except Exception:  # noqa: BLE001 — a settings read never takes a caller down
        logger.warning("could not read the named Fused deployments", exc_info=True)
        return ()


def user_workbench_envs() -> tuple[str, ...]:
    """The environments anyone may turn on: Fused prod and every named
    deployment (USER_WORKBENCH_ENVS is defined further down)."""
    return USER_WORKBENCH_ENVS + tuple(k for k in deployment_keys()
                                       if k not in USER_WORKBENCH_ENVS)


def workbench_env_choices() -> tuple[str, ...]:
    """Every environment a canvas can belong to right now: the built-in ones
    (WORKBENCH_ENV_CHOICES) then each named deployment in file order."""
    return WORKBENCH_ENV_CHOICES + tuple(k for k in deployment_keys()
                                         if k not in WORKBENCH_ENV_CHOICES)


def is_known_env(env: object) -> bool:
    return isinstance(env, str) and env in workbench_env_choices()


def is_deployment_env(env: object) -> bool:
    """A named deployment's key: an `[envs]` table, never a built-in env."""
    return isinstance(env, str) and env in deployment_keys()


# Owner, 2026-10-17: unstable while embed v3 landed on the unstable workbench
# first; owner, 2026-10-22: prod now that it is live there. Only the default
# moves — a stored `workbench_env` preference and every clone's own env are
# untouched.
DEFAULT_WORKBENCH_ENV = "prod"


def workbench_env() -> str:
    """The DEFAULT Fused environment — not "the" environment any more: a
    canvas carries its own (the `<env>` of `~/Fused/canvas/<env>/user/<name>`), and
    a prod canvas and an unstable one sync at once (owner, 2026-10-20). What
    still follows this default: the canvas catalog's initial environment, the
    `fused` wrapper's FUSED_ENV when a session runs it OUTSIDE a clone (inside
    one the wrapper takes the clone's env from the path —
    `_wrapper_text`), file / app SHARING uploads (share_file.py,
    share_app.py), and which environment's S3 bucket indexes are shown
    (remote_buckets.gateway).

    A person sets it in one place, Preferences > Integrations > Default
    environment (owner, 2026-12-01). Picking an environment in the canvas
    catalog no longer moves it: that used to point S3 at another server and
    start a full sync of its buckets as a side effect of looking around.

    Resolved at CALL time, never cached by a caller: the env var
    (FUSED_RENDER_WORKBENCH_ENV, a process-level pin that also restricts every
    canvases call to this env) wins; else the `workbench_env` preference in
    prefs.json (PUT /api/prefs, which rewrites the wrapper) while that
    environment is turned on (`enabled_workbench_envs`); else
    DEFAULT_WORKBENCH_ENV if it is on, else the first environment that is. Lives here rather than in canvases.py because
    canvases imports this module, not the other way around."""
    pinned = os.environ.get(WORKBENCH_ENV_VAR)
    if pinned:
        return pinned
    from fused_render.shell import prefs

    return default_env_from(prefs.read_prefs())


def default_env_from(stored_prefs: dict) -> str:
    """`workbench_env()` for a prefs dict, ignoring the env-var pin."""
    enabled = _enabled_envs_from(stored_prefs)
    stored = stored_prefs.get("workbench_env")
    if stored in enabled:
        return stored
    if DEFAULT_WORKBENCH_ENV in enabled:
        return DEFAULT_WORKBENCH_ENV
    return enabled[0]


def next_env_after(gone: str, enabled: tuple[str, ...]) -> str:
    """The environment that takes over as default when `gone` is turned off
    (owner, 2026-12-11): the next one on in workbench_env_choices order,
    wrapping round to the first."""
    order = workbench_env_choices()
    if gone in order:
        i = order.index(gone)
        for e in order[i + 1:] + order[:i]:
            if e in enabled:
                return e
    return enabled[0]


# The hosted environment ANYONE turns on (Preferences > Integrations > Fused
# Workbench), beside every named deployment. The internal ones are not among them
# (owner, 2026-11-26): they exist only for a Fused employee signed in to
# hosted Fused (`is_staff`), who alone is shown their switches and may store
# them. A stored `workbench_envs_enabled` naming one simply loses it on read.
USER_WORKBENCH_ENVS = ("prod",)
# Fused's internal hosted environments (owner, 2026-11-27: staging joins
# unstable, each with its own switch). All share prod's sign-in.
STAFF_WORKBENCH_ENVS = ("unstable", "staging")
# prefs.json key holding which internal environments a staff member turned
# on. Absent means DEFAULT_STAFF_ENVS: unstable was on by itself for staff
# before it had a switch, and stays on until they turn it off.
STAFF_ENVS_PREF_KEY = "workbench_staff_envs"
DEFAULT_STAFF_ENVS = ("unstable",)
# The email domain whose hosted sign-in turns unstable on. Matched on the
# address's domain part exactly (`is_staff_email`), never as a suffix.
STAFF_EMAIL_DOMAIN = "fused.io"
# prefs.json key holding the last verdict for the hosted sign-in: True once a
# whoami against prod/unstable answered with a STAFF_EMAIL_DOMAIN address.
# Written only by canvases.record_staff_email; a person never sets it.
STAFF_PREF_KEY = "workbench_staff"


def is_staff_email(email: object) -> bool:
    """Whether `email`'s domain part is exactly STAFF_EMAIL_DOMAIN (case
    folded). `a@fused.io` yes; `a@notfused.io`, `a@fused.io.evil.com`,
    `a@sub.fused.io` and anything without exactly one `@` no."""
    if not isinstance(email, str) or email.count("@") != 1:
        return False
    local, domain = email.strip().split("@")
    return bool(local) and domain.lower() == STAFF_EMAIL_DOMAIN


def is_staff(stored_prefs: dict) -> bool:
    """The internal environments exist on this machine: the last hosted
    whoami said staff AND the hosted `fused login` store still exists (a
    logout removes it, and they go with it on the next read — no write
    needed). They share that one store with prod, so there is never a second
    sign-in."""
    if stored_prefs.get(STAFF_PREF_KEY) is not True:
        return False
    # Lazy: canvases imports this module. Explicit "prod" never consults the
    # default env, so this cannot recurse through workbench_env().
    from fused_render.canvases import credentials_file

    return os.path.isfile(credentials_file("prod"))


def _staff_envs_from(stored_prefs: dict) -> tuple[str, ...]:
    """The internal environments turned on, for staff; () for anyone else."""
    if not is_staff(stored_prefs):
        return ()
    raw = stored_prefs.get(STAFF_ENVS_PREF_KEY)
    if not isinstance(raw, list):
        return DEFAULT_STAFF_ENVS
    return tuple(e for e in STAFF_WORKBENCH_ENVS if e in raw)


def _enabled_envs_from(stored_prefs: dict) -> tuple[str, ...]:
    """The enabled environments a prefs dict names, in WORKBENCH_ENV_CHOICES
    order and never empty: the person's own picks among USER_WORKBENCH_ENVS
    (with no `workbench_envs_enabled` stored, the default env plus whatever
    `workbench_env` they had chosen, so an install from before the toggles
    keeps the environment it was using), plus the internal ones a staff
    member has on (`_staff_envs_from`)."""
    raw = stored_prefs.get("workbench_envs_enabled")
    deployments = deployment_keys()
    if isinstance(raw, list):
        picked = {e for e in raw if e in USER_WORKBENCH_ENVS or e in deployments}
    else:
        picked = {DEFAULT_WORKBENCH_ENV}
        if stored_prefs.get("workbench_env") in USER_WORKBENCH_ENVS + deployments:
            picked.add(stored_prefs["workbench_env"])
    if not picked:
        # Only unstable was on (Q6, 2026-11-26): hosted takes its place.
        picked = {DEFAULT_WORKBENCH_ENV}
    picked.update(_staff_envs_from(stored_prefs))
    return tuple(e for e in workbench_env_choices() if e in picked)


def enabled_workbench_envs() -> tuple[str, ...]:
    """The environments turned on: the person's (Preferences > Fused
    Workbench) plus the internal ones a staff member has on. What the canvas catalog's environment
    picker offers and what the default environment is chosen from. It gates
    nothing else — a clone of an environment turned off keeps syncing. Under
    a FUSED_RENDER_WORKBENCH_ENV pin it is the pinned env alone (empty when
    the pin is outside WORKBENCH_ENV_CHOICES); a pin to unstable works for
    anyone, as a developer's escape hatch."""
    pinned = os.environ.get(WORKBENCH_ENV_VAR)
    if pinned:
        return (pinned,) if is_known_env(pinned) else ()
    from fused_render.shell import prefs

    return _enabled_envs_from(prefs.read_prefs())


def set_fused_env(child: dict[str, str], env: str) -> None:
    """Point the child environment `child` at `env` (FUSED_ENV=<env>)."""
    child["FUSED_ENV"] = env


def workbench_env_locked() -> bool:
    """Whether the env var pins the environment (the preference is ignored
    and the Preferences row says so)."""
    return bool(os.environ.get(WORKBENCH_ENV_VAR))


# The env var that carries the wrapper dir to the templates (SPEC PY-15):
# set by `export_fused_cli_env` before the server serves, read only by
# `templates/shared/appenv.py:fused_cli_dir`. Absent means "no fused CLI" —
# a template then neither pre-allows `fused` nor mentions it in its prompt.
CLI_DIR_ENV = "FUSED_RENDER_FUSED_CLI_DIR"

# The wrapper dir's basename under home_dir(). A name of its own (not the
# skill plugin's dir) because it is prepended to PATH, and a PATH entry
# should hold executables and nothing else.
CLI_BIN_SUBDIR = "fused-bin"


# The env var `fused app serve` reads to pick the interpreter its compute
# backend runs tools on (openfused #364, fused >= 2.9.3b7; OPENFUSED_ prefix,
# not FUSED_). Unset means the CLI's legacy behaviour — a stdlib venv of its
# own — which is why the wrapper below always names it.
APP_SERVE_PYTHON_ENV = "OPENFUSED_APP_SERVE_PYTHON"


def _app_serve_python() -> str:
    """The interpreter `fused app serve` should compute tools on: OURS.

    Exactly `engine.get_backend()`'s `python_executable=envinstall.script_python()`
    — the same call, not a second resolution of the same question — because the
    venv cache key is (interpreter identity + sorted requirements): equal inputs
    mean a tool resolves the environment the PAGE already built instead of
    filling a parallel one nothing else reads, and a tool with no declared
    dependencies runs on that interpreter rather than in a bare stdlib venv.

    `script_python()` returning None means "ours" (D214: a standalone 3.12 in a
    dev checkout, None in every packaged build that already runs 3.12), and the
    backend resolves that None to the interpreter it is running IN — so None maps
    to `sys.executable` here. Verbatim, deliberately: `os.path.realpath` of a
    venv's python names the BASE interpreter, which is a different identity and
    therefore a different venv key than our own runs use.

    Cheap enough for the pre-serve path that calls it: the resolution is at most
    two bounded, `close_fds=False` spawns (`uv python find` plus a version probe)
    and is memoized once it succeeds — the same measurement every /api/run
    pre-flight already makes, just made one step earlier.

    Never raises — a wrapper is best-effort (see `export_fused_cli_env`), and
    importing `envinstall` drags in the app's own machinery, so an ImportError
    here must degrade to "this interpreter" rather than take the wrapper down.
    """
    try:
        from fused_render import envinstall

        resolved = envinstall.script_python()
    except Exception:  # noqa: BLE001 — best-effort: fall back to ours
        logger.warning("could not resolve the script interpreter for %s; "
                       "using %s", APP_SERVE_PYTHON_ENV, sys.executable,
                       exc_info=True)
        resolved = None
    return resolved or sys.executable


def _wrapper_text(cli: FusedCli, msys: bool = False) -> str:
    """The sh wrapper script for the resolved CLI (`_wrapper_text_cmd` is its
    batch twin). `msys` is the copy written on Windows for Git Bash, the shell
    Claude Code runs commands in there: same script, with the clone rule
    matching Git Bash's `/c/...` paths.

    It bakes in what canvases.py's `_cli_env`/`child_env` set explicitly for
    its own runs, as DEFAULTS the caller can still override from the command
    line (`FUSED_ENV=prod fused ...` wins — an unconditional export here
    would silently clobber a deliberate target):
      * FUSED_ENV, when unset, comes from the working directory first: under
        `~/Fused/canvas/<env>/` it is that `<env>`, because the path segment
        IS the clone's environment (D1382) and a session in a prod clone must
        reach prod even when the default is another env — a bare `fused
        workbench canvas pull`/`validate`/`whoami` there would otherwise hit
        the wrong Fused. Both `$PWD` and `pwd -P` are matched against both
        the base as given and its realpath, so a symlinked path (macOS
        `/var` → `/private/var`, a symlinked home) still matches. Outside a
        clone it defaults to workbench_env(), the DEFAULT environment.
      * OPENFUSED_APP_SERVE_PYTHON defaults to `_app_serve_python()`, so the
        `fused app serve` the MCP panel registers globally (SPEC MC-5) computes
        its tools on the interpreter page runs use — see that helper. Baked at
        generation time, which is once per server start, and the wrapper is
        rewritten on every start: an interpreter that only appears later (a 3.12
        download landing mid-session) takes effect on the next one, exactly like
        a changed FUSED_RENDER_FUSED_BIN.
      * an EXTERNAL cli gets PYTHONHOME/PYTHONPATH unset (same scrub as
        child_env — the packaged app's bundle-scoped interpreter vars break
        any other Python). The in-interpreter shim keeps them: they are what
        make sys.executable work in the bundle.
    """
    env_name = workbench_env()
    serve_python = _app_serve_python()
    lines = ["#!/bin/sh",
             "# generated by fused-render (fusedcli.export_fused_cli_env);",
             "# rewritten on every server start — do not edit.",
             *_clone_env_lines(msys)]
    lines += [f'[ -n "${{FUSED_ENV:-}}" ] || FUSED_ENV={shlex.quote(env_name)}',
             "export FUSED_ENV",
             f'[ -n "${{{APP_SERVE_PYTHON_ENV}:-}}" ] || '
             f"{APP_SERVE_PYTHON_ENV}={shlex.quote(serve_python)}",
             f"export {APP_SERVE_PYTHON_ENV}"]
    if cli.external:
        lines.append("unset PYTHONHOME PYTHONPATH")
    quoted = " ".join(shlex.quote(part) for part in cli.command)
    lines.append(f'exec {quoted} "$@"')
    return "\n".join(lines) + "\n"


def _clone_bases() -> list[str]:
    """The canvases folder as the wrapper's cwd rule compares it: its realpath
    and its spelling as given, deduplicated; empty when it cannot be resolved.
    canvases is imported lazily: it imports this module at its top."""
    try:
        from fused_render.canvases import canvases_base

        raw = os.path.abspath(canvases_base())
    except Exception:  # noqa: BLE001 — never take the wrapper down
        logger.warning("could not resolve the canvases folder for the fused "
                       "wrapper's clone rule", exc_info=True)
        return []
    return list(dict.fromkeys((os.path.realpath(raw), raw)))


def _msys_path(path: str) -> str | None:
    """`C:\\Users\\me` as Git Bash spells it in `$PWD`: `/c/Users/me`. None
    for a path with no drive letter (UNC)."""
    m = re.match(r"^([A-Za-z]):[\\/](.*)$", path)
    if not m:
        return None
    rest = m.group(2).replace("\\", "/").rstrip("/")
    return f"/{m.group(1).lower()}/{rest}" if rest else f"/{m.group(1).lower()}"


def _cmd_literal(value: str) -> str:
    """`value` for the inside of a batch file's `set "NAME=value"` or a quoted
    argument: a literal `%` is doubled (cmd expands `%NAME%` even inside
    quotes). A double quote cannot appear in a Windows path."""
    return value.replace("%", "%%")


def _wrapper_text_cmd(cli: FusedCli, env_name: str, serve_python: str,
                      bases: list[str]) -> str:
    """`fused.cmd`: the wrapper for cmd.exe, PowerShell and anything that
    starts programs through `CreateProcess` with `PATHEXT`. Same defaults as
    the POSIX script (see `_wrapper_text`), in batch.

    `setlocal` keeps the variables it sets out of an interactive cmd session:
    without it one `fused` call in a prod clone would leave `FUSED_ENV=prod`
    set for every later command in that window. The exit code of the last
    line, the CLI itself, is the script's.

    The cwd rule is a case-insensitive prefix test of `%CD%\\` against each
    `<canvases>\\<env>\\`, done with a substring of fixed length because batch
    has no "starts with"."""
    lines = ["@echo off",
             "rem generated by fused-render (fusedcli.export_fused_cli_env);",
             "rem rewritten on every server start - do not edit.",
             "setlocal",
             'set "_fused_cwd=%CD%\\"']
    for base in bases:
        for env in workbench_env_choices():
            prefix = base.rstrip("\\/") + "\\" + env + "\\"
            lines.append("if not defined FUSED_ENV "
                         f'if /i "%_fused_cwd:~0,{len(prefix)}%"=="{_cmd_literal(prefix)}" '
                         f'set "FUSED_ENV={env}"')
    lines.append(f'if not defined FUSED_ENV set "FUSED_ENV={_cmd_literal(env_name)}"')
    lines.append(f'if not defined {APP_SERVE_PYTHON_ENV} '
                 f'set "{APP_SERVE_PYTHON_ENV}={_cmd_literal(serve_python)}"')
    if cli.external:
        lines += ["set PYTHONHOME=", "set PYTHONPATH="]
    quoted = " ".join('"%s"' % _cmd_literal(part) for part in cli.command)
    lines.append(f"{quoted} %*")
    return "\r\n".join(lines) + "\r\n"


def _clone_env_lines(msys: bool = False) -> list[str]:
    """The wrapper's cwd rule: FUSED_ENV from a canvas clone's path segment
    when unset (see `_wrapper_text`). canvases is imported lazily: it imports
    this module at its top. Best-effort like the whole wrapper: without the
    rule a session in a clone falls back to the default env, which the push
    interception still refuses for a clone of the other env.

    `msys` (the sh wrapper written on Windows, for Git Bash) compares against
    the bases as Git Bash spells them (`/c/Users/...`) as well."""
    bases = _clone_bases()
    if not bases:
        return []
    if msys:
        bases = list(dict.fromkeys(
            [m for m in (_msys_path(b) for b in bases) if m]
            + [b.replace("\\", "/") for b in bases]))
    arms = [f"      {shlex.quote(base)}/{env}/*) FUSED_ENV={env}; break ;;"
            for base in bases for env in workbench_env_choices()]
    return ['if [ -z "${FUSED_ENV:-}" ]; then',
            '  for _fused_cwd in "$PWD/" "$(pwd -P 2>/dev/null)/"; do',
            '    case "$_fused_cwd" in',
            *arms,
            "    esac",
            "  done",
            "fi"]


def export_fused_cli_env() -> str | None:
    """Write a `fused` wrapper the sessions we spawn can run, put its dir on
    PATH, and publish it for the templates; returns the wrapper dir, or None
    when there is no CLI to wrap.

    Called from `server.export_app_env`, i.e. once before the server serves,
    so every child inherits both the PATH entry and CLI_DIR_ENV — same
    mechanism as `_export_bundled_uv_path` (PATH) and the skill plugin
    (env contract, D216). Best-effort and never raises: a chat without the
    CLI is still a working chat.

    The wrapper is regenerated on every call (a few lines — cheaper to
    rewrite than to fingerprint) so a changed FUSED_RENDER_FUSED_BIN or script
    interpreter takes effect on restart; PUT /api/prefs calls it again when
    the default environment changes.
    """
    from fused_render.shell.storage import home_dir

    # Say so in the log when the CLI in effect is not the one this app ships.
    # Here because this runs once before serving, and a dev whose canvas sync
    # silently lost its manifest shims has no other breadcrumb.
    log_cli_provenance()
    cli = fused_cli()
    if cli is None:
        os.environ.pop(CLI_DIR_ENV, None)
        return None
    bin_dir = os.path.join(home_dir(), CLI_BIN_SUBDIR)
    wrapper = os.path.join(bin_dir, "fused")
    # POSIX: one sh script. Windows: `fused.cmd` for cmd.exe, PowerShell and
    # CreateProcess callers, plus the same sh script (extensionless, as
    # there) for Git Bash, which does not look for `.cmd` and is the shell
    # Claude Code runs commands in.
    texts = {wrapper: _wrapper_text(cli, msys=_platform.IS_WINDOWS)}
    if _platform.IS_WINDOWS:
        texts[wrapper + ".cmd"] = _wrapper_text_cmd(
            cli, workbench_env(), _app_serve_python(), _clone_bases())
    try:
        os.makedirs(bin_dir, exist_ok=True)
        # Written beside and renamed over: the wrapper is also REWRITTEN while
        # the server runs (the default environment changed, PUT /api/prefs),
        # and a Claude session exec'ing `fused` in that instant must see the
        # old file or the new one, never a truncated one.
        for target, text in texts.items():
            tmp = target + ".tmp"
            with open(tmp, "w", encoding="utf-8", newline="") as fh:
                fh.write(text)
            os.chmod(tmp, os.stat(tmp).st_mode
                     | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
            _platform.replace(tmp, target)
    except OSError as exc:
        logger.warning("could not write the fused CLI wrapper at %s: %s",
                       wrapper, exc)
        os.environ.pop(CLI_DIR_ENV, None)
        return None
    path = os.environ.get("PATH", "")
    if bin_dir not in path.split(os.pathsep):
        os.environ["PATH"] = (bin_dir + os.pathsep + path) if path else bin_dir
    os.environ[CLI_DIR_ENV] = bin_dir
    return bin_dir


def child_env(cli: FusedCli, env_name: str | None = None) -> dict[str, str]:
    """The child environment for a fused CLI run.

    OPENFUSED_ENV targets the chosen env when one is given (the CLI's own
    override channel). Callers that have no env to target (canvases.py's
    `fused login`/`canvas push`/`canvas pull`) pass None and get the variable
    CLEARED instead of inherited, so an ambient value in the server's own
    environment can't leak an unrelated env target into the child.
    For an EXTERNAL cli (FUSED_RENDER_FUSED_BIN), interpreter-scoped vars are
    scrubbed: inside the packaged macOS app the process carries PYTHONHOME/
    PYTHONPATH pointing into the bundle, which would break any other Python's
    interpreter (same scrub the las template does for its external spawns).
    The in-interpreter shim keeps them — they are what make sys.executable
    work in the bundle.
    """
    child = dict(os.environ)
    if env_name is not None:
        child["OPENFUSED_ENV"] = env_name
    else:
        child.pop("OPENFUSED_ENV", None)
    if cli.external:
        for var in ("PYTHONHOME", "PYTHONPATH"):
            child.pop(var, None)
    return child


def setup_cli_hint() -> str:
    """The command users type in a terminal for one-time CLI setup
    (`fused cloud setup`, `fused cloud login`).

    Inside the packaged macOS app (py2app sets sys.frozen) there is no
    user-facing `fused` on PATH — but the bundle ships a terminal wrapper
    that runs the same baked-in CLI canvases.py uses, at
    ``Contents/Resources/bin/fused`` (build_dmg.sh §4c — under Resources, not
    MacOS, because a shell script in a code directory breaks the codesign
    bundle seal). sys.executable is ``…/Contents/MacOS/python``; the wrapper
    is resolved relative to it. Point guidance at it so a .app user never
    needs a separate fused install.
    """
    if getattr(sys, "frozen", None) == "macosx_app":
        contents = os.path.dirname(os.path.dirname(os.path.abspath(sys.executable)))
        wrapper = os.path.join(contents, "Resources", "bin", "fused")
        if os.path.isfile(wrapper):
            # Shell-quoted: a command to type, and the bundle path holds a
            # space (`/Applications/Fused Render.app/...`).
            return shlex.quote(wrapper)
    return "fused"


def cli_error(stderr: str, fallback: str) -> str:
    """Last non-empty stderr line with click's `Error: ` prefix stripped — the
    CLI's messages already name the fix, so they reach the UI verbatim.

    One adjustment: login errors say `fused cloud login`, which doesn't
    resolve inside the packaged app (no `fused` on PATH) — when the bundled
    wrapper is the setup CLI, its real path is appended so the instruction is
    runnable as printed.
    """
    lines = [line.strip() for line in (stderr or "").splitlines() if line.strip()]
    message = lines[-1] if lines else fallback
    message = message.removeprefix("Error: ")
    setup = setup_cli_hint()
    if setup != "fused" and "fused cloud login" in message:
        message += f" (in this app: {setup} cloud login)"
    return message


