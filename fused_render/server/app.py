"""FastAPI app: static shell, filesystem API, HTML rendering, Python execution.

No path restriction anywhere — the whole filesystem is in scope by design
(see DECISIONS.md D2/D3). All `path` query params are absolute filesystem
paths. Endpoints are sync `def` so FastAPI dispatches them to its threadpool,
giving free concurrency for blocking filesystem/subprocess work; /api/run is
async (the fused engine is async; the built-in executor is offloaded).

Execution engine (D69/D70/D204): /api/run follows the persisted preference,
which **defaults to the fused local compute backend** (`engine.py`) whenever the
`fused` package is importable and to the built-in executor otherwise — D204
reversed D70's builtin-by-default. `FUSED_RENDER_ENGINE` still overrides the
whole process: `=builtin` never touches the package even if importable, `=auto`
matches the default's behaviour, `=fused` requires it (fail loudly at startup if
missing).
"""

import asyncio
import logging
import inspect
import json
import os
import threading
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from fused_render import _platform
from fused_render import calls as shell_calls
from fused_render import health
from fused_render.canvases import router as canvases_router
from fused_render.shell.bookmarks import router as bookmarks_router
from fused_render.shell.browser_history import router as browser_history_router
from fused_render.shell.home_layout import router as home_layout_router
from fused_render.shell.notifications import router as notifications_router
from fused_render.shell.prefs import router as prefs_router
from fused_render.shell.recents import router as recents_router
from fused_render.shell.recently_closed import router as recently_closed_router
from fused_render.shell.ui_layout import router as ui_layout_router

from fused_render.server.ai import prewarm_ai, router as ai_router, shutdown_ai_session
from fused_render.server.common import (
    STATIC_DIR,
    logger,
    NoCacheAndLog,
    unhandled_exception,
    _forced_engine,
)
from fused_render.server.routers.apps import router as apps_router
from fused_render.server.routers.app_api import router as app_api_router
from fused_render.server.routers.background_apps import router as background_apps_router
from fused_render.server import browser_gate
from fused_render.server.routers.browser_chrome import router as browser_chrome_router
from fused_render.server.routers.browser_drive import router as browser_drive_router
from fused_render.server.routers.browser_profiles import router as browser_profiles_router
from fused_render.server.routers.browser_signins import router as browser_signins_router
from fused_render.server.routers.claude_agent import router as claude_agent_router
from fused_render.server.routers.claude_remote import router as claude_remote_router
from fused_render.server.routers.claude_artifacts import router as claude_artifacts_router
from fused_render.server.routers.claude_config import router as claude_config_router
from fused_render.server.routers.agent_backends import router as agent_backends_router
from fused_render.server.routers.claude_health import router as claude_health_router
from fused_render.server.routers.copilot_health import router as copilot_health_router
from fused_render.server.routers.codex_health import router as codex_health_router
from fused_render.server.routers.gemini_health import router as gemini_health_router
from fused_render.server.routers.opencode_health import router as opencode_health_router
from fused_render.server.routers.cursor_health import router as cursor_health_router
from fused_render.server.routers.claude_sessions import router as claude_sessions_router
from fused_render.server.routers.marketplace import router as marketplace_router
from fused_render.server.routers.github import router as github_router
from fused_render.server.routers.clipboard import router as clipboard_router
from fused_render.server.routers.omarchy import router as omarchy_router
from fused_render.server.routers.capture import router as capture_router
from fused_render.server.routers.terminal import router as terminal_router
from fused_render.server.routers.config import router as config_router
from fused_render.server.routers.health import router as health_router
from fused_render.server.routers.env import router as env_router
from fused_render.server.routers.export import router as export_router
from fused_render.server.fs_mutate import router as fs_mutate_router
from fused_render.server.routers.fs_read import router as fs_read_router
from fused_render.server.routers.git_repos import router as git_repos_router
from fused_render.server.routers.git_snapshot import router as git_snapshot_router
from fused_render.server.routers.git_rail import router as git_rail_router
from fused_render.server.routers.git_upstream import router as git_upstream_router
from fused_render.server.routers import index as index_routes
from fused_render.server.routers.jobs import router as jobs_router
from fused_render.server.routers.engines import router as engines_router
from fused_render.server import serverstats
from fused_render.server.routers.system import router as system_router
from fused_render.server.routers.system_net import router as system_net_router
from fused_render.server.routers.ai_models import router as ai_models_router
from fused_render.server.routers.hf_auth import router as hf_auth_router
from fused_render.connect.routes import router as connect_router
from fused_render.server.routers.hub_models import router as hub_models_router
from fused_render.server.routers.ai_runtime import router as ai_runtime_router
from fused_render.server.routers.ai_benchmark import router as ai_benchmark_router
from fused_render.server.routers.v1 import router as v1_router
from fused_render.server.routers.render import router as render_router
from fused_render.server.routers.run import router as run_router
from fused_render.server.routers.schedule import router as schedule_router
from fused_render.server.routers.search import router as search_router
from fused_render.server.routers.shell import router as shell_router
from fused_render.server.routers.current_apps import router as current_apps_router
from fused_render.server.routers.app_uninstall import router as app_uninstall_router
from fused_render.server.routers.launcher import router as launcher_router
from fused_render.server.routers.dock import router as dock_router
from fused_render.server.routers.drafts import router as drafts_router
from fused_render.server.routers.queue_events import router as queue_events_router
from fused_render.server.routers.tasks import router as tasks_router
from fused_render.server.routers.update import router as update_router
# The MODULE, not `from … import TEMPLATES_DIR`: that constant is a live seam
# (tests repoint it at a staged copy before calling create_app, and
# core_templates staging is the reason it can move at all), and a by-value
# re-binding here would freeze the asset mounts on the package directory no
# matter what the module says. Same class of bug as D178's `_STAT_CACHE_GEN`.
from fused_render.server import templates as _server_templates




def set_server_origin_env(port: int, host: str = "127.0.0.1") -> str:
    """Publish the server's ACTUAL bound origin so in-process runPython
    children read store bytes from the port the server is really on.

    The zarr_aoi tile daemon (and any other child that fetches bytes back
    through ``/api/fs/raw``) reads the origin from ``FUSED_RENDER_ORIGIN``.
    Without this, it falls back to ``_branch.branch_port()`` — the baseline
    default ``1777`` — which is wrong under any ``--port`` override (e.g. the
    desktop launcher's auto-picked free port), sending every read to a dead
    port and surfacing "No group found in store" from zarr. Set it before the
    server starts serving so every child process inherits the correct origin.
    """
    origin = f"http://{host}:{port}"
    os.environ["FUSED_RENDER_ORIGIN"] = origin
    return origin


def export_app_env() -> None:
    """Publish the resolved shell dirs so template children can find them
    WITHOUT importing ``fused_render`` (SPEC PY-15 / D166).

    Templates learn their environment through ``templates/shared/appenv.py``,
    which reads only env vars. That indirection exists because the fused local
    execution backend strips ``PYTHONPATH`` from child processes: a template's
    guarded ``from fused_render.shell import ...`` then silently takes its
    fallback branch. Env vars cross
    that boundary intact.

    Values are exported ALREADY RESOLVED — ``home_dir()`` includes the
    per-branch nesting (``FUSED_RENDER_BRANCH``) — so no consumer re-implements
    those rules. Called from the same place as ``set_server_origin_env``, i.e.
    before the server starts serving, so every child process inherits them.

    Also starts the one-shot login-shell PATH probe (login_path.py), so a
    Finder-launched app's children see fnm/nvm/volta tools too.
    """
    from fused_render import canvases
    from fused_render import skill_plugin
    from fused_render.shell import seed as shell_seed
    from fused_render.shell import storage as shell_storage

    os.environ["FUSED_RENDER_HOME_DIR"] = shell_storage.home_dir()
    # Where app folders live — the claude template commits a finished turn
    # into the containing app's repo, and scopes that to this workspace.
    os.environ["FUSED_RENDER_WORKSPACE_DIR"] = shell_seed.fused_dir()
    # The skill plugin the chats we spawn are handed (D216). Here rather than in
    # a startup event because this is the export path: it assembles the root and
    # publishes it as one more FUSED_RENDER_* var for every child to inherit.
    # Keep it that way only while it stays filesystem-only — this line once also
    # ran `claude --help`, and blocking here blocks the socket bind, which the
    # desktop supervisor reads as a server that failed to start.
    skill_plugin.export_skill_plugin_env()
    # And the `workbench` plugin's canvas/UDF skills, if the app's own clone of
    # them is already on disk: a SECOND --plugin-dir, handed to CANVAS-clone
    # sessions only (the gate is in claude_agent/agent.py), so a canvas
    # clone's CLAUDE.md can name the canvas.toml format reference without the
    # app ever telling the user to go install something.
    #
    # Filesystem-only HERE, deliberately: this line runs before the socket bind,
    # and a git clone on a slow network would blow the desktop supervisor's
    # readiness budget — a server that failed to start. Fetching the clone is
    # the canvases path's job (`skill_plugin.sync_workbench_plugin`, called from
    # POST /api/canvases/clone); startup only publishes what already validated,
    # and "nothing there yet" is a normal outcome.
    skill_plugin.export_workbench_plugin_env()
    # Where canvas clones live. Exported so the templates can answer "is this
    # target a canvas clone?" (appenv.canvases_root) the same way the server
    # does — re-deriving it there would drift the instant either side changes,
    # and a wrong answer silently withholds the workbench skills from the one
    # session shape that needs them. The env-independent BASE
    # (`~/Fused/canvas`), never one `canvases_root(env)`: clones of BOTH
    # environments sync at once and a session in either needs the skills,
    # and `canvases_base()` reads this very var first — exporting one env's
    # folder would nest every root under it (`<env>/<env>/user/<name>`).
    os.environ["FUSED_RENDER_CANVASES_DIR"] = canvases.canvases_base()
    canvases.log_url_override_without_pin()
    # The `fused` CLI wrapper the chats we spawn can run (D334): a wrapper
    # script under home_dir()/fused-bin goes on PATH and its dir is published
    # as one more FUSED_RENDER_* var, so a Claude session can `fused workbench
    # canvas push` against the same environment the canvases iframe shows.
    # Filesystem-only, like the skill plugin export above.
    from fused_render import fusedcli
    fusedcli.export_fused_cli_env()
    _export_bundled_uv_path()
    # Under WSL, `webbrowser.open` must reach the Windows browser itself: the stock route shows the Documents
    # folder for any address with a query (_wsl.py), which is every sign-in address.
    from fused_render import _wsl
    _wsl.use_windows_browser()
    # The same for the CLIs this server spawns (`claude auth login`, `gh auth login`, …): they open their
    # sign-in page through xdg-open / $BROWSER, not through this process's `webbrowser`.
    from fused_render.shell.storage import home_dir
    _wsl.route_children(os.path.join(home_dir(), "wsl-bin"))
    # MUST stay last: every PATH writer above is a synchronous read-modify-write
    # of os.environ["PATH"], and the probe's background thread does the same.
    # Started earlier, it could overwrite a prepend made after it began.
    from fused_render import login_path
    login_path.start()


def _server_json_path() -> str:
    from fused_render.shell import storage as shell_storage

    return os.path.join(shell_storage.home_dir(), "server.json")


def write_server_json(port: int, host: str = "127.0.0.1") -> None:
    """Publish this server's origin + the shared-template dir to
    `<home_dir()>/server.json`, for a process the server did NOT spawn (SPEC
    PY-19, D472) — `fused_ai.py`'s `resolve_origin()` reads it as the fallback
    below `FUSED_RENDER_ORIGIN`. A server child already inherits the env var
    (`set_server_origin_env`, right above); a user-launched app inherits
    nothing and cannot compute the port itself, since the desktop launcher
    auto-picks a free one and `_branch.branch_port()` is only right for a bare
    `fused-render` run.

    Written at the SAME lifecycle point as `set_server_origin_env`/
    `export_app_env` — before the server starts serving — into
    `shell.storage.home_dir()`, which is already branch-resolved, so a
    per-branch dev server writes its own file rather than colliding with
    another branch's.

    **Best-effort and non-fatal, like every other startup export here.** This
    runs before the socket bind; a write failure (a read-only home dir, a
    disk full) must never block or crash startup — the desktop supervisor
    reads a slow start as a failed one. A stale file from a crashed server is
    expected and is the CLIENT's problem to detect (a connect probe before
    trusting it), not something this side heartbeats.
    """
    try:
        import fused_render

        path = _server_json_path()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        shared = os.path.join(
            os.path.dirname(os.path.abspath(fused_render.__file__)),
            "templates", "shared")
        payload = {
            "origin": f"http://{host}:{port}",
            "pid": os.getpid(),
            "shared": shared,
            "version": fused_render.__version__,
            "started": time.time(),
            # Same id `/api/health` returns and the app log's boot line
            # carries, so an outside reader can tell this server.json from a
            # stale one a crashed predecessor left behind (SPEC §50).
            "boot_id": health.boot_id(),
        }
        # Write-then-rename so a reader never observes a half-written file —
        # `resolve_origin()` may be polling this path from another process at
        # the same moment.
        tmp_path = path + f".{os.getpid()}.tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(payload, f)
        os.replace(tmp_path, path)
    except OSError:
        logger.warning("could not write server.json (non-fatal)", exc_info=True)


def remove_server_json() -> None:
    """Undo `write_server_json` at shutdown. Best-effort: a file that is
    already gone, or a home dir that went away underneath the server, is not
    a reason to raise from a shutdown handler.

    **Only ever removes a file THIS process wrote.** `write_server_json` is
    last-writer-wins into one branch-resolved path with no locking, and two
    servers on the same branch (different ports — the desktop app plus a
    manually-launched `fused-render serve --port 8001`) both write it. With
    no ownership check, whichever shuts down first deletes the file the
    survivor is still relying on, and every external `resolve_origin()` then
    raises `ServerNotRunning` while a server genuinely is. Read the file
    back and compare its recorded `pid` against this process's own before
    deleting — a read failure (also best-effort) or a pid mismatch means
    "not mine", and this is a no-op either way.
    """
    path = _server_json_path()
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return
    if not isinstance(data, dict) or data.get("pid") != os.getpid():
        return
    try:
        os.remove(path)
    except OSError:
        pass


def _export_bundled_uv_path() -> None:
    """Put the bundled ``uv`` on PATH so template daemons can find it.

    Five templates build their daemon's venv with uv and resolve it as
    ``shutil.which("uv")`` — geotiff, zarr_aoi and netcdf's tile servers, plus
    las and pyramid. They have to resolve it that way: a template may ASK a fact
    about its environment but never branch on how the app was installed
    (SPEC §26/MD-11, D166), so "if this is a bundle, look in Contents/Resources"
    cannot live in a template file.

    The macOS bundle ships uv at ``Contents/Resources/bin/uv``, which is neither
    beside the interpreter nor on anyone's PATH — ``envinstall._worker_env()`` was
    the only thing that prepended it, and only for the install worker. So on a DMG
    with no user-installed uv every one of those five silently fell back to
    ``sys.executable``: geotiff lost ``imagecodecs``/``pyproj`` (LZW and JPEG
    tiles stop decoding), zarr_aoi lost ``s3fs``/``gcsfs``/``crc32c`` (every
    remote store fails to open), and las/pyramid raised advice a DMG user cannot
    act on. Before PEP 723 headers were dropped from those templates the script
    venv had incidentally supplied the deps, which is why this only surfaced now
    (D174 accepted a narrower version of it back when the DMG shipped no uv at
    all — it does now, so the premise is gone).

    Fixed here, once, rather than in five templates: the /api/run child and the
    daemon it spawns both inherit this process's environment, so prepending the
    directory makes every existing ``shutil.which("uv")`` start working with no
    template edit. It is also the SAME mechanism the Linux desktop
    supervisor already uses — it prepends its payload's tools dir to the
    server's PATH (``supervisor/paths.py``) — so this closes the platform gap
    instead of adding a second pattern.

    Prepended, so the bundled uv wins over an older system one, matching
    ``_worker_env``. Resolution is ``envinstall.uv_bin()``'s, shared rather than
    restated: it already knows all three packaged layouts, and a second copy would
    drift. No uv anywhere is not an error here — a dev checkout without uv is
    normal, and the templates say so themselves when they need it.
    """
    from fused_render import envinstall

    uv = envinstall.uv_bin()
    if not uv:
        return
    uv_dir = os.path.dirname(os.path.abspath(uv))
    path = os.environ.get("PATH", "")
    if uv_dir in path.split(os.pathsep):
        return  # already reachable; do not grow PATH on every call
    os.environ["PATH"] = (uv_dir + os.pathsep + path) if path else uv_dir


def _lifespan(startup_handlers: list, shutdown_handlers: list):
    """The startup/shutdown contract `on_event` used to provide.

    Lifted out of `create_app` so it can be driven with fake handlers rather
    than with the 19 real ones, which start schedulers and warm engines. The
    lists are read when the app STARTS, not when this is called, so a handler
    registered further down `create_app` is still picked up.

    Two details are the whole reason this is not a one-liner, both taken from
    what `on_event` actually did (fastapi/routing.py, `_startup`/`_shutdown`
    and `_DefaultLifespan`):

    * Both lists run in REGISTRATION order. Shutdown is **not** reversed — it
      reads like it ought to be, and it never was, so reversing it here would
      be a silent behaviour change wearing the clothes of a cleanup.
    * Shutdown runs even when the served application raised, because
      `__aexit__` ran regardless once `__aenter__` had returned. A bare
      `yield` with no `finally` would quietly stop doing that. A startup that
      raises still skips shutdown entirely, because `__aenter__` never
      returned — which is why the `try` opens after the startup loop rather
      than around it.
    """

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        t_all = time.monotonic()
        loop = asyncio.get_running_loop()
        for handler in startup_handlers:
            name = _handler_name(handler)
            t0 = time.monotonic()
            # Logged WHILE it runs, not only after: the handler still hung when
            # the desktop app hits its readiness cutoff is the one the log has
            # to name, and that one never returns to be timed.
            watchdog = loop.call_later(
                STARTUP_SLOW_HANDLER_S, logger.info,
                "startup: %s still running after %.0fs", name, STARTUP_SLOW_HANDLER_S)
            try:
                await handler()
            finally:
                watchdog.cancel()
            took = time.monotonic() - t0
            if took >= STARTUP_SLOW_HANDLER_S:
                logger.info("startup: %s took %.1fs", name, took)
        logger.info("startup: %d handler(s) in %.1fs",
                    len(startup_handlers), time.monotonic() - t_all)
        # "Every startup handler finished" — what work deferred past the
        # boot (the low-impact startup index scan) waits on.
        done = getattr(getattr(app, "state", None), "startup_done", None)
        if done is not None:
            done.set()
        try:
            yield
        finally:
            for handler in shutdown_handlers:
                await handler()

    return lifespan


#: A startup handler slower than this gets a "startup: <name> still running
#: after Ns" line while it runs and a "startup: <name> took Ns" line after. The desktop app quits itself when the whole startup outlasts
#: `app.SERVER_READY_TIMEOUT_S`, and without these lines the log says only
#: "did not become ready" — which step was still running is the one fact that
#: incident needs (2026-10-13: six silent self-quits in a row on a busy Mac).
STARTUP_SLOW_HANDLER_S = 1.0


def _handler_name(handler) -> str:
    return getattr(handler, "__name__", None) or repr(handler)


# FastAPI >= 0.165 wraps every request in its own OpenTelemetry layer, on by
# default. fused-render is a local app with no exporter, and that layer has
# already broken every request once (FastAPI 0.165 calls a `get_logger`
# signature opentelemetry-api 1.46 removed: TypeError on each request, so the
# server starts but answers nothing). Turn it off where the option exists;
# older FastAPI has neither the layer nor the keyword.
_NO_NATIVE_TELEMETRY = (
    {"telemetry": {"tracing": False, "metrics": False, "logs": False}}
    if "telemetry" in inspect.signature(FastAPI.__init__).parameters
    else {}
)


def create_app(start_dir: str, lean: bool = False) -> FastAPI:
    """Build the FastAPI app. ``lean=True`` (``fused-render open``) wires every
    router so requests still work, but skips every BACKGROUND and WARM-UP
    side effect below (and the one started directly in this body: the
    one-time legacy-mount cleanup) — nothing here runs beyond what a single
    render/runPython/AI request needs. The rule `lean` follows throughout:
    anything a request needs in order to be CORRECT is always set up;
    anything that only makes a later request faster, or keeps something
    running/current in the background with no request asking for it, is
    skipped. See `on_startup`/`on_startup_always` just below for the two
    registration points that split it.

    Shutdown cleanup is gated the same way, not by `lean`: an engine, a
    local AI worker, a terminal session and a capture
    can all still start ON DEMAND from an ordinary request in a lean
    app even when their eager `@on_startup` warm-up was skipped, so their
    `@on_shutdown_always` cleanup always runs too, lean or not, and is a
    no-op when nothing was started. See `on_shutdown_always` just below.
    """
    # Engine (D69/D70 + SPEC §20): validate any FUSED_RENDER_ENGINE override
    # ONCE at startup — this raises on a bad value and fails loudly for
    # `=fused` when the package is missing, and logs the choice. Dispatch
    # itself goes through the single live resolver (`prefs.effective_engine`,
    # which re-reads the override + pref + availability per request), so the
    # Preferences switch and a mid-session install both apply with no restart
    # and the page's "running" label never drifts from what actually runs.
    _forced_engine()

    # Startup/shutdown work, collected here and run by `lifespan` below.
    #
    # These were 19 `on_event` hooks until FastAPI deprecated that decorator.
    # The lists exist because a `lifespan` has to be handed to `FastAPI(...)`
    # at construction, while the handlers are defined further down — several
    # of them beside the routes they belong with. So the decorators keep
    # working exactly where they are, and the lifespan reads the lists when
    # the app is STARTED rather than when it is built.
    #
    # The ORDER is the contract, and it is deliberately the one `on_event`
    # had (fastapi/routing.py, `_startup`/`_shutdown`): both lists run in
    # REGISTRATION order. Shutdown is NOT reversed — it looks like it ought
    # to be and it never was, so reversing it here would be a silent
    # behaviour change wearing the clothes of a cleanup.
    startup_handlers: list = []
    shutdown_handlers: list = []

    # The one switch `lean` acts through: every `@on_startup`/`@on_shutdown`
    # below is still DEFINED (so the decorated function stays a normal name
    # in this scope, readable and testable), just never collected — so
    # `_lifespan` iterates an empty list and runs nothing. Registration
    # points, not sprinkled `if lean` checks inside 19 handler bodies.
    def on_startup(func):
        if not lean:
            startup_handlers.append(func)
        return func

    def on_shutdown(func):
        if not lean:
            shutdown_handlers.append(func)
        return func

    # `lean` only ever skips STARTUP work. A handful of things below start on
    # demand from an ordinary request — regardless of `lean` — rather than
    # from an `@on_startup` hook: an engine (runPython/render spawn a
    # template daemon or a background-app child), a local AI worker
    # (`/api/ai_runtime`'s load route), a status-bar terminal session, a
    # screen/mic capture. `lean` skipping
    # their STARTUP hooks only ever skips an eager warm-up — none of them are
    # the only way to start the thing they clean up. Their `@on_shutdown`
    # cleanup has to run in every app, lean included, or a lean server that
    # ever ran Python/AI leaves child processes (an engine, a local model
    # worker, a shell, a capture's recorder) behind when it exits. Each of
    # these cleanup functions is already a safe no-op when nothing was
    # started (`tests/test_app_lifespan.py` covers this for lean).
    def on_shutdown_always(func):
        shutdown_handlers.append(func)
        return func

    # The other half of that same rule: `lean` skips WARM-UP, never anything a
    # request needs to be CORRECT rather than merely fast. Hooks registered
    # through `on_startup_always` run in every app, lean included.
    def on_startup_always(func):
        startup_handlers.append(func)
        return func

    app = FastAPI(title="fused-render",
                  lifespan=_lifespan(startup_handlers, shutdown_handlers),
                  **_NO_NATIVE_TELEMETRY)
    # Exposed so the registry is inspectable — `on_event` kept its own on
    # `app.router.on_startup`/`on_shutdown`, and losing that would mean the
    # ORDER these run in, which is the contract, could only be checked by
    # reading 450 lines of decorators. `tests/test_app_lifespan.py` asserts
    # the exact sequence against what `on_event` produced.
    app.state.startup_handlers = startup_handlers
    app.state.shutdown_handlers = shutdown_handlers
    app.state.startup_done = threading.Event()
    app.state.start_dir = start_dir

    @on_startup
    async def _startup_prewarm_ai():
        # Only when Claude is enabled (Preferences): the resident process IS
        # a `claude` CLI, so a machine with Claude off would pay a spawn for
        # nothing. Checked at hook time so a pref flipped before boot counts.
        # Delayed: the spawn would otherwise compete with the first requests
        # and the other startup warms.
        from fused_render.agent_backends import registry as agent_registry

        if not agent_registry.is_enabled("claude"):
            return
        prewarm_ai(app, delay=5.0)

    # No boot hook for the fused engine warm-up: `engine.ensure_warm()` starts
    # it once, on the first shell load (/api/config) or the first Python run.

    # Background apps (background_apps.py): resurrect every autostart-opted-in
    # app's daemon at server startup. A daemon thread, not the create_app body
    # or an unthreaded await here — same D228 rationale as
    # _startup_sync_user_plugin below: each bring-up is a subprocess spawn
    # plus a bootstrap wait (BOOTSTRAP_TIMEOUT_S), nowhere near cheap enough
    # for the pre-bind path, and one folder's failure (dead manifest, project
    # venv not built, a spawn error) must never delay server readiness or the
    # other apps' bring-up — `resurrect_autostart` already logs-and-skips
    # those itself. Autostart is opt-in (D511): only paths explicitly present
    # in the autostart store come back here — a `start()` with no `autostart`
    # call never persisted anything and does NOT return at the next launch.
    #
    # `_background_apps_shutdown` is a per-app-instance Event (a local here,
    # not a module global): a bring-up only registers its child once `_spawn`
    # returns, up to BOOTSTRAP_TIMEOUT_S (120s) later, so a shutdown landing
    # mid-spawn would otherwise have `engine_host.stop_all()` walk a
    # `_children` that does not hold it yet, and the child would start
    # running unowned right after `stop_all()` already finished. Setting this
    # on shutdown lets `resurrect_autostart`'s own thread catch that — see its
    # docstring — for exactly the race a code review caught (2026-08-26).
    _background_apps_shutdown = threading.Event()

    @on_startup
    async def _startup_resurrect_background_apps():
        from fused_render import background_apps

        threading.Thread(target=background_apps.resurrect_autostart,
                         args=(_background_apps_shutdown,),
                         name="background-apps-resurrect", daemon=True).start()

    @on_shutdown
    async def _shutdown_background_apps_resurrection():
        _background_apps_shutdown.set()

    # The published `fusedio/fused-render` plugin, installed or refreshed in
    # the user's own Claude config (user_plugin.py, D492) — for sessions
    # fused-render did NOT launch, the user's own `claude` in a terminal or
    # their app folder, which `--plugin-dir` cannot reach. The ones we do launch
    # are handed the local plugin root instead (export_app_env above) and owe
    # nothing to this.
    #
    # `start()` and not the sync itself: it spawns `claude` and clones over the
    # network, so it belongs on a daemon thread and emphatically not on the
    # pre-bind path (D228). A startup event rather than the create_app body for
    # the usual reason — tests build apps without running lifespan, so they
    # never reach the user's real config.
    @on_startup
    async def _startup_sync_user_plugin():
        from fused_render import user_plugin
        from fused_render.agent_backends import registry

        # It spawns `claude plugin install/update`: with Claude switched off
        # in Preferences (D17) nothing of Claude's is started at all.
        if not registry.is_enabled("claude"):
            return
        user_plugin.start()

    # Fused Web's `~/Fused/canvas` folder, if it already exists at startup, also
    # gets the workbench skills fetch kicked — `canvases._kick_workbench_skills`,
    # the SAME best-effort, off-thread, lock-guarded, never-raising call the
    # canvases page's /clone route and its watcher already make. Without this,
    # a Fused Web-only user whose `~/Fused/canvas` predates this server start
    # would have no clone on disk until their FIRST task after a restart
    # happened to land here via `api_task_create`'s own kick (routers/tasks.py)
    # — one request paying for a cold clone instead of finding it ready. This
    # handler only ever shortens that wait; `api_task_create` still covers a
    # `~/Fused/canvas` folder CREATED after this ran.
    #
    # Filesystem check only (an `isdir`), same discipline as
    # `export_workbench_plugin_env` above: this runs on the pre-bind path, so
    # the git clone itself must stay off it — `_kick_workbench_skills` already
    # hands that to its own daemon thread, so this handler returns at once
    # either way and never delays the socket bind. Never kicks for a machine
    # with no `~/Fused/canvas` at all: this must stay scoped to Fused Web's
    # folder, not a general warm-up for every machine.
    @on_startup
    async def _startup_kick_fused_web_workbench_skills():
        from fused_render import canvases
        from fused_render.skill_plugin import fused_web_canvas_root

        try:
            if os.path.isdir(fused_web_canvas_root()):
                canvases._kick_workbench_skills()
        except Exception:  # noqa: BLE001 — never worth delaying/failing startup
            logger.warning("could not kick the workbench skills fetch for "
                           "~/Fused/canvas", exc_info=True)

    # Canvas clones from before the scoped layout (D1476) move to
    # `~/Fused/canvas/<env>/user/<name>` here, off-thread: every canvas path
    # runs the same idempotent pass on first use (canvas_layout.ensure_layout),
    # so this only makes it happen before the sidebar draws a desk row that
    # still names the old folder. A clone that cannot move yet (a session in
    # it, another fused-render syncing it) is retried by those paths.
    @on_startup
    async def _startup_canvas_layout():
        def run() -> None:
            try:
                from fused_render import canvas_layout

                canvas_layout.ensure_all()
            except Exception:  # noqa: BLE001 — never worth failing startup
                logger.warning("could not check the canvas folders' layout",
                               exc_info=True)

        threading.Thread(target=run, name="canvas-layout", daemon=True).start()

    # The reference canvases (canvas_mirror.py, D1477): `fused canvas mirror`
    # run in the background — first ~30 s after the bind, then every half
    # hour — for the environments in use. `@on_startup`, so a lean
    # `fused-render open` process and a bare create_app() (tests) never
    # spawn it; `start()` only arms a daemon timer and returns.
    # The settings file's old top-level setup moves into `[envs.custom]`
    # here, before the first request (canvases.start_name_custom).
    @on_startup
    async def _startup_name_custom():
        from fused_render import canvases as _canvases_mod

        await asyncio.to_thread(_canvases_mod.start_name_custom)

    @on_startup
    async def _startup_canvas_mirror():
        try:
            from fused_render import canvas_mirror

            canvas_mirror.start()
        except Exception:  # noqa: BLE001 — never worth failing startup
            logger.warning("could not start the canvas mirror runner", exc_info=True)

    # The project queue's dispatcher (queue_manager.py), wired EXPLICITLY.
    #
    # `routers/tasks._wire_manager()` registers the factory, and importing that
    # router at the top of this file already ran it once — but the scheduler,
    # the event transport, the doors and `/api/run`'s gate all reach the manager,
    # and which of them happens to be first must not decide whether this process
    # has one at all. `schedule._qm()` still self-wires as a FALLBACK (and the
    # scheduler's tests rely on that path); this is the rule, said once, at the
    # moment the process is brought up. Wiring runs in EVERY process — it only
    # registers how to build this process's own manager, nothing machine-wide.
    #
    # Then start this process's machine-duties waiter (B2): a dedicated
    # daemon thread that blocks on the machine-duties lease until it holds
    # it, then runs the scheduler (`schedule.start()`, which also SENDS
    # whatever is already overdue on its first tick) and a reconcile resume
    # so a restart picks every folder's line back up immediately rather than
    # on whatever event happens to arrive first.
    # `queue_manager.ensure_duties_waiter()` starts that thread idempotently
    # — `serve` and every lean process both call it (here, and again from
    # `routers/tasks.py`'s `_ensure_duties` on a lean process's first
    # `/api/tasks*` request), so every process that can ever run ends up
    # with a waiter parked and ready. Whichever waiter's lease-acquire
    # unblocks first runs the startup work; if that process later exits or
    # crashes, the OS drops its flock with it and another already-parked
    # waiter wakes and takes over — no separate retry mechanism anywhere.
    #
    # A startup event and not the create_app body for the usual reason — tests
    # build apps without running lifespan, and claiming the lease or reconciling
    # must never happen just because a test constructed an app (reconciling
    # PUMPS, which SPAWNS; see `queue_manager.peek`). Resuming runs on a daemon
    # thread like `_startup_tasks_warm`: it can spawn several Claude processes
    # and must not hold up the first page paint.
    #
    # `on_startup_always`, NOT `on_startup`: a lean `fused-render open` process
    # must park its waiter at startup too. Scheduled messages, queued tasks and
    # fused.tasks have to work in lean apps, and the lease only hands over
    # promptly if EVERY live process is already blocked on it — a lean process
    # that waited for its first /api/tasks* hit (the pre-fix behaviour; the
    # `/api/schedule*` routes and `schedule.create` never started it at all)
    # would leave the machine with no scheduler after the leader exited. Cost
    # per lean process: one daemon thread blocked in flock.
    @on_startup_always
    async def _startup_queue_manager():
        from fused_render import queue_manager
        from fused_render.server.routers import tasks as tasks_router_mod

        tasks_router_mod._wire_manager()
        # For tests, the same seam `_startup_tasks_warm` leaves. Always a
        # `Thread`, never `None` — it may still be blocked on the lease when
        # this returns, so a test joining it needs a timeout; a plain
        # `.join()` can legitimately hang forever if another live process
        # still holds the lease.
        app.state.queue_resume = queue_manager.ensure_duties_waiter()

    # The Tasks page's change signal (tasks_watch.py): a stat-poll thread over
    # Claude Code's live-session registry, prompt history and live transcripts.
    # A startup event for the same reason as `_startup_queue_manager`: it is a
    # thread for the life of the process that reads the user's real ~/.claude,
    # and tests build apps without lifespan.
    #
    # Always (lean too) for the same reason: it is the thing that lets a lean
    # page's long-poll hear about edits made by ANOTHER process's scheduler.
    @on_startup_always
    async def _startup_tasks_watch():
        from fused_render import tasks_watch

        tasks_watch.start()

    # Warm the Tasks listing's transcript caches (routers/tasks.py `warm`) so
    # the first `/api/tasks` or `/api/tasks/pulse` of the process answers in
    # milliseconds instead of reading every transcript on the machine inside
    # that request. A daemon thread: the read is seconds on a big ~/.claude and
    # must not hold up the rest of startup or the first page paint. A startup
    # event for the same reason as `_startup_tasks_watch`.
    @on_startup
    async def _startup_tasks_warm():
        # Skipped on a machine with no agent transcript root at all (no
        # Claude/Copilot/Codex/Gemini ever ran here): there is nothing to
        # read and no builder worth keeping. `_listing`/`_narrowed` build on
        # demand when the builder is not running, so `/api/tasks*` still
        # answers; nothing waits on `tasks_warm` (None when skipped). The
        # roots are checked rather than the enabled backends because
        # `registry.enabled_ids` is never empty and a disabled backend's old
        # sessions are still listed, so an enabled-check would never skip.
        from fused_render import tasks_store

        app.state.tasks_warm = None
        if not any(os.path.isdir(root) for _, root in tasks_store.projects_roots()):
            return
        from fused_render.server.routers import tasks as tasks_router_mod

        thread = threading.Thread(target=tasks_router_mod.warm, daemon=True,
                                  name="fused-tasks-warm")
        thread.start()
        # For tests, which need to know when the warm's own listing is done
        # before they count listings of their own.
        app.state.tasks_warm = thread

    # No boot warm for the Claude artifacts listing (claude_artifacts.py): the
    # first `/api/claude-artifacts` request runs `list_artifacts()` and its
    # in-memory `_CACHE` serves the rest. A machine that never opens the
    # artifacts view never scans ~/.claude for it.

    # `_AI_SESSION` is constructed at import time and can be started by the
    # first `/api/ai` request even under `lean` (its prewarm startup hook is
    # lean-skipped, but the session object itself is not gated on it) — so
    # this cleanup has to run regardless of `lean` too. `shutdown_ai_session`
    # is a no-op when nothing was ever spawned.
    @on_shutdown_always
    async def _startup_shutdown_ai():
        await shutdown_ai_session(app)

    # The warm UDF workers (fused_render/udf/runner.py): started by the first
    # `fused.workbench.udf()` run in an environment, lean or not, so stopped
    # regardless too. A no-op when none was started.
    @on_shutdown_always
    async def _shutdown_udf_workers():
        from fused_render.udf import runner as udf_runner

        await asyncio.to_thread(udf_runner.shutdown)

    # The local SQL engine (fused_render/sql/runner.py): started by the first
    # query on a session, lean or not, so stopped regardless too. A no-op
    # when none was started.
    @on_shutdown_always
    async def _shutdown_sql_engine():
        from fused_render.sql import runner as sql_runner

        await asyncio.to_thread(sql_runner.shutdown)

    # Engine directories left by servers that are gone (a crash, a kill):
    # removed on a thread so startup never waits on it. Only directories whose
    # owner lock nobody holds go; another live server sharing this home keeps
    # its own.
    @on_startup_always
    async def _startup_sweep_sql_engine_dirs():
        from fused_render.sql import runner as sql_runner

        threading.Thread(target=sql_runner.sweep, daemon=True,
                         name="sql-engine-sweep").start()

    # Saved UDF results older than 7 days (udf/store.py `prune`, SPEC §54
    # SR-3), deleted at startup and then once a day on a daemon thread: the
    # expiry on read never reaches an entry nobody runs again. Skipped in
    # `lean`: a short-lived `open` server leaves the sweep to the desktop one.
    @on_startup
    async def _startup_udf_cache_prune():
        from fused_render.udf import store as udf_store

        udf_store.start_pruner()

    # Secret files a Claude run saved (`request_secret`) whose run is gone or
    # whose time is up: swept now and every minute, so one never outlives its
    # run waiting for a next save. A lean `open` server skips this hook; its
    # first saved secret starts the same sweeper (`_save_secret`).
    @on_startup
    async def _startup_secret_sweeper():
        from fused_render import claude_agent

        def start():
            try:
                claude_agent.agent_module().start_secret_sweeper()
            except Exception:  # noqa: BLE001 - housekeeping never blocks startup
                logging.getLogger(__name__).exception("secret sweeper not started")

        await asyncio.to_thread(start)

    # The idle-unload reaper (SPEC AI-13): unloads a resident local model once
    # nothing has used it for the configured window (default 5 min, 0 = off).
    # No startup hook for it — `supervisor._start_resident` calls
    # `start_reaper()` itself the moment a worker actually becomes resident,
    # idempotently, which starts it in `lean` mode too (where this hook would
    # have been skipped) and never starts it at all on a process that never
    # loads a local model.

    # GPU/VRAM detection (SPEC AI-18, D519): `hw_detect.detect_hardware` is a
    # subprocess probe (nvidia-smi/rocm-smi/sysctl),
    # 50-500ms cold — the same cost `fit._wired_limit_mb` refuses on the
    # per-request verdict path, which is why `fit.py`/`speed.py` only ever
    # read `hw_detect.cached_hardware()`. No startup hook for it — like the
    # idle reaper above, `hw_detect.cached_hardware()` itself calls
    # `supervisor.start_hardware_refresh()` on EVERY read by ANY reader (a route
    # handler, or `_child_env`'s budget computation at worker-spawn time)
    # hits the cache, idempotently, which starts it in `lean` mode
    # too (where a startup hook would have been skipped) and never starts
    # it at all on a process that never touches an AI route.

    # Hub-metadata pre-warming (code review finding 1, on top of SPEC AI-17):
    # no startup hook. `ai_runtime._hub_meta_cached` (every `hub_metadata.cached()`
    # read on the AI catalog path) and `api_hub_search` call
    # `supervisor.start_hub_refreshers()`
    # on first use — idempotent, started in `lean` mode too, never started on a
    # process that never opens an AI catalog page. Same shape as
    # `hw_detect.cached_hardware()` -> `start_hardware_refresh()` above. The
    # metadata thread is the sole writer behind those reads (they are plain disk
    # reads, never a network GET on the polled route).

    # Local model workers die with the app. They hold GIGABYTES — a stranded one
    # is not a leaked file handle, it is a machine that has quietly lost 8GB of
    # memory to a process nothing on screen mentions any more.
    # Live native recordings are finalised on the way out (SPEC §45/CP-4): a
    # .mov whose `moov` atom was never written does not play, so a server that
    # stops while one is running must not just vanish. This covers the plain
    # `fused-render` server (Ctrl-C, uvicorn's own shutdown); the packaged app
    # never gets here — it exits via `os._exit` — so `app.quit_teardown` has a
    # "capture" rung of its own.
    # Undo `write_server_json` on an ordinary shutdown (Ctrl-C, uvicorn's own
    # stop). The packaged app's other exit path (`os._exit`) runs no shutdown
    # event at all — a stale file there is exactly the case `resolve_origin()`
    # is required to connect-probe before trusting, so it is a correctness gap
    # this side does not need to close.
    #
    # Kept behind `on_shutdown` (skipped in `lean`), not `on_shutdown_always`:
    # a lean `open` server never calls `write_server_json` in the first
    # place, so it has nothing of its own to undo — and `remove_server_json`
    # is pid-checked (see its docstring) so even calling it here unconditionally
    # could only ever remove a file THIS process wrote, never the desktop
    # server's.
    @on_shutdown
    async def _shutdown_server_json():
        remove_server_json()

    # Event-loop lag gauge (serverstats.py) for the Monitor's Overview: a task
    # on the serving loop, cancelled at shutdown. Skipped in `lean` like the
    # other background gauges: a lean server has no Monitor to read it.
    @on_startup
    async def _startup_loop_lag():
        from fused_render.server import dashboard
        lag = serverstats.loop_lag()
        if dashboard.record_loop_state not in lag.on_tick:
            lag.on_tick.append(dashboard.record_loop_state)
        lag.start()

    @on_shutdown
    async def _shutdown_loop_lag():
        await serverstats.loop_lag().stop()

    # Resource trail (health.py, SPEC §50): one RSS/swap/load line per INTERVAL_S
    # into resources.jsonl, so a diagnostics bundle shows what memory looked
    # like in the hours before an outage. Its own daemon thread; a failure to
    # start is a missing diagnostic, never a reason to refuse to serve.
    @on_startup
    async def _startup_resource_trail():
        try:
            health.start_resource_trail()
        except Exception:  # noqa: BLE001 - never block startup on diagnostics
            logger.exception("could not start the resource trail")

    @on_shutdown
    async def _shutdown_resource_trail():
        try:
            health.stop_resource_trail()
        except Exception:  # noqa: BLE001
            logger.exception("could not stop the resource trail")

    @on_shutdown_always
    async def _shutdown_captures():
        from fused_render import capture

        capture.stop_all()

    # A server that was killed left its browser tabs' Chromes running, signed
    # in (D1812): they quit, off the event loop.
    @on_startup
    async def _startup_browser_chrome():
        from fused_render import browser_chrome

        threading.Thread(target=browser_chrome.startup, name="chrome-tabs-sweep", daemon=True).start()

    # The browser tabs' headless Chromes (D1812) quit with the server.
    @on_shutdown_always
    async def _shutdown_browser_chrome():
        from fused_render import browser_chrome

        await asyncio.to_thread(browser_chrome.shutdown)

    @on_shutdown_always
    async def _shutdown_ai_workers():
        from fused_render.ai import supervisor

        supervisor.unload_all()

    # Every canvas sync manager stops with the server, and its clone's writer
    # lock is released. The Mac app's quit rung (app.py `_stop_children`) does
    # this itself because the lifespan never runs there; every exit that IS a
    # lifespan one — the Linux supervisor's child server, a pip `fused-render`
    # on Windows — had NO rung at all, so a lock file stayed behind naming a
    # dead pid. Harmless under flock (the kernel drops it), but on Windows the
    # lock is that file plus a pid probe, and a reused pid made the clone
    # refuse every later start. `latch=False`: not a quit, so a later app in
    # this process (tests) may still start managers.
    @on_shutdown_always
    async def _shutdown_canvas_sync():
        from fused_render import canvases as _canvases

        await asyncio.to_thread(_canvases.shutdown, latch=False)

    # The mirror runner's timer and any `fused canvas mirror` child in
    # flight: stopped with the server, never left to outlive it. A no-op in
    # a process that never started it. `latch=False` for the same reason as
    # the sync's just above.
    @on_shutdown_always
    async def _shutdown_canvas_mirror():
        from fused_render import canvas_mirror

        await asyncio.to_thread(canvas_mirror.shutdown, latch=False)

    # Every managed engine dies with the app: template daemons and
    # background/daemon children alike (stop_all clears both).
    @on_shutdown_always
    async def _shutdown_engines():
        from fused_render.server import engine_host

        engine_host.stop_all()

    # Reclaim project venvs whose source folder is gone (SPEC PY-16). Keying a
    # venv on the folder's path means moving or renaming a project orphans its
    # environment BY DESIGN — a moved project starts clean — so without this the
    # store grows by one full environment per rename and nothing ever reclaims
    # them. Startup, once, and off the event loop: it is a directory walk plus
    # rmtree over trees that can hold tens of thousands of files.
    #
    # Best-effort like every other startup chore here: a home dir that cannot be
    # listed is a disk problem, not a reason to refuse to serve.
    @on_startup
    async def _startup_gc_project_venvs():
        from fused_render import projectenv

        def _run_gc():
            try:
                removed = projectenv.gc()
            except Exception:  # noqa: BLE001 - never block startup on housekeeping
                logger.exception("could not garbage-collect orphaned project venvs")
                return
            if removed:
                logger.info("reclaimed %d orphaned project venv(s)", removed)

        # Fire and forget: nobody waits on this, so it must not hold the bind.
        threading.Thread(target=_run_gc, name="project-venv-gc", daemon=True).start()

    app.exception_handler(Exception)(unhandled_exception)
    browser_gate.install(app)
    # A route whose feature group is not installed: 503 + `missing_extra`
    # naming the extra (fused_render/extras.py).
    from fused_render import extras as _extras

    _extras.install_handler(app)
    # A PermissionError no route caught: 403 + the Full Disk Access warning
    # hears about it (shell/fda.py), instead of a 500 that explains nothing.
    # Routes that handle their own denial return shell_fda.refused() and
    # never reach this.
    from fused_render.shell import fda as _shell_fda

    app.exception_handler(PermissionError)(_shell_fda.permission_error_handler)

    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
    # Vendored JS libraries (marked, CodeMirror) that templates load by absolute
    # URL. Templates render at /render?path=… so a relative <script src> in a
    # template would resolve against /render, not the templates dir — hence a
    # dedicated absolute mount. Everything here is a committed local file: the
    # product has no network at runtime (no CDNs anywhere).
    app.mount(
        "/template-assets",
        StaticFiles(directory=os.path.join(_server_templates.TEMPLATES_DIR, "vendor")),
        name="template-assets",
    )
    # First-party ESM shared by the sci preview templates (geotiff/netcdf
    # sciViz core — colormaps, stretch/stats/histogram, canvas draw helpers, UI
    # kit). Same absolute-URL rationale as /template-assets above. A dedicated
    # mount (rather than nesting under templates/vendor/) keeps vendor/ strictly
    # third-party; templates/shared/ has no template.html, so it can never be
    # resolved as a template name.
    app.mount(
        "/template-shared",
        StaticFiles(directory=os.path.join(_server_templates.TEMPLATES_DIR, "shared")),
        name="template-shared",
    )

    app.add_middleware(NoCacheAndLog)

    # React shell (D52/D54): built by Vite from frontend/ into static/
    # shell-dist/. The output is NOT committed — dev machines build it
    # themselves; wheels/DMG builds run it via the hatch hook
    # (scripts/hatch_build.py). Fail at startup with the fix, not with a
    # bare 404 on first page load.
    shell_path = os.path.join(STATIC_DIR, "shell-dist", "index.html")
    if not os.path.exists(shell_path):
        raise RuntimeError(
            "React shell not built (fused_render/static/shell-dist/ missing). "
            "Run: cd frontend && npm install && npm run build"
        )
    app.state.shell_path = shell_path

    app.include_router(shell_router)

    # Shell-specific state backends live in fused_render/shell/ (bookmarks,
    # prefs, recents), kept out of this module's fs/render internals.
    app.include_router(bookmarks_router)
    app.include_router(home_layout_router)
    # The shell's durable layout and the Notifications panel's memory (D1386):
    # moved off localStorage, which the desktop app's port walk resets.
    app.include_router(ui_layout_router)
    app.include_router(notifications_router)
    app.include_router(prefs_router)
    # Local-network sharing (lan.py): the desktop's pairing + device routes.
    # Loopback only in effect — the LAN wrapper's allowlist never forwards them.
    from fused_render.lan import router as lan_router

    app.include_router(lan_router)
    app.include_router(recents_router)
    # Recently closed tabs and windows (SPEC §56 WS-60).
    app.include_router(recently_closed_router)
    # Browser tab history for the address field's suggestions (SPEC §58 BT-14, D1740).
    app.include_router(browser_history_router, dependencies=browser_gate.GATE)
    # The app call log (calls.py): GET /api/calls/config + the page-error
    # event POST. The records themselves are written by the middleware above.
    app.include_router(shell_calls.router)
    # Full Disk Access nudge (shell/fda.py): open the Settings pane + persist
    # "Not now". The state itself rides /api/config's `fda` field.
    from fused_render.shell import fda as shell_fda

    app.include_router(shell_fda.router)
    # First-run wizard flag (shell/onboarding.py): complete / dismiss. The
    # state itself rides /api/config's `onboarding` field.
    from fused_render.shell import onboarding as shell_onboarding

    app.include_router(shell_onboarding.router)
    # TEMPORARY upgrade shim (see fused_render/legacy_mounts_cleanup.py):
    # remove in a later release once old homes have been swept. A startup hook
    # (so skipped in lean, and not run by building an app, e.g. a TestClient
    # that never enters the lifespan); it only starts a daemon thread.
    @on_startup
    async def _startup_legacy_mounts_cleanup():
        from fused_render import legacy_mounts_cleanup
        legacy_mounts_cleanup.start_background()

    # /api/config and /api/desktop/shutdown — a generic app-info/control grab-bag that doesn't
    # map to any single fs/template/ai concern (_server_config.py).
    app.include_router(config_router)
    # Liveness probe, outage beacon and diagnostics bundle (routers/health.py,
    # SPEC §50). Its own async router, not a field on /api/config: the probe
    # must not queue behind the sync threadpool /api/config lives on.
    app.include_router(health_router)
    # Native screen / microphone / still capture (routers/capture.py, SPEC §45):
    # `fused.capture.*`. macOS-only today, and it says so in `sources()` rather
    # than by the routes being absent — a page must be able to ask.
    app.include_router(capture_router)
    # Status-bar terminal (routers/terminal.py): pty session create/list/kill
    # plus the byte-stream WebSocket (pty_session.py owns the registry).
    # Reaped on shutdown below so a server restart never leaves an orphaned
    # shell running.
    app.include_router(terminal_router)

    @on_shutdown_always
    async def _shutdown_terminal_sessions():
        from fused_render import pty_session as _pty_session

        await asyncio.to_thread(_pty_session.REGISTRY.shutdown_all)

    # Self-update triggers (routers/update.py) — POSTs that kick a manifest
    # check / an install; both carry the D3 X-Fused guard and 404 unless the
    # mac app started the update manager.
    app.include_router(update_router)
    # Managed template engines (routers/engines.py): a template's daemon rides
    # this stable origin instead of its ephemeral port, and the routes heal a
    # dead child under the URLs the page holds (engine_host.py). The map
    # template's tile daemon is the first user.
    app.include_router(engines_router)
    # Live CPU/memory of fused-render's own processes (routers/system.py,
    # fused_render/sysmon): the status bar's System chip and the /monitor page.
    app.include_router(system_router)
    app.include_router(system_net_router)
    # The Home view's apps backend (routers/apps.py): list workspace app
    # folders + scaffold new ones from the app starter kit.
    app.include_router(apps_router)
    # The menu-bar Dock (routers/dock.py): the tray page at /dock and the
    # /api/dock* pins + opens it and the shell read and write.
    app.include_router(dock_router)
    # The app page's API tab (routers/app_api.py): every .py in one app folder
    # described by the api template's inspector, one request per folder.
    app.include_router(app_api_router)
    # Background apps (routers/background_apps.py): enable/disable/stop/
    # restart/status for a folder's declared long-running daemon, backed by
    # engine_host's own per-child fields (`Child.folder`, `idle_timeout_s`,
    # `retry_post`) + background_apps.py's enabled store. See the startup
    # resurrection hook below.
    app.include_router(background_apps_router)
    # Claude Code project folders for the Explorer homepage's "Claude
    # sessions" tab (routers/claude_sessions.py) — read-only, no auth guard.
    app.include_router(claude_sessions_router)
    # The chat's backend, in process (routers/claude_agent.py): agent.py's
    # actions, the app-entry lookup and the artifacts reads that used to run
    # as one /api/run interpreter per call. X-Fused-guarded like /api/run.
    app.include_router(claude_agent_router)
    app.include_router(claude_remote_router)
    # Artifacts published from those sessions, recovered from the same
    # transcripts (routers/claude_artifacts.py) — read-only, no auth guard.
    app.include_router(claude_artifacts_router)
    # Scheduled Claude messages (routers/schedule.py): the durable list, and the
    # POSTs that add to and cancel from it. The loop that SENDS them is started
    # as a startup event below, not here — see there.
    app.include_router(schedule_router)
    # Tasks (routers/tasks.py): the sessions above and the schedule above,
    # joined into one noun — a task IS a Claude session, and its thread is every
    # message that entered it, typed or scheduled. Reads are unguarded; the one
    # POST marks a message read, the same weight of change as the triage POST.
    app.include_router(tasks_router)
    # The queue's event transport (routers/queue_events.py): one POST that the
    # session host and the permission server call when a turn ends, a session
    # exits or a card goes up. Its own router because the callers are TEMPLATE
    # processes on the far side of an HTTP hop, and because it is a no-op
    # whenever `project_queue_enabled` is off.
    app.include_router(queue_events_router)
    # Drafts (routers/drafts.py): the composer's unsent text and the New task
    # modal's half-filled form, kept server-side so the `✎ Draft` chip the
    # listing above paints can be a JOIN rather than a second store the client
    # keeps. Unguarded like the tasks POSTs — a draft executes nothing.
    app.include_router(drafts_router)
    # The Current apps desk (fused_render/current_apps.py): GET the table,
    # DELETE one app (archiving its tasks). Fed by the tasks listing above.
    app.include_router(current_apps_router)
    # Browser profiles and domain files (routers/browser_profiles.py, D1741 /
    # D1742): which folder under <fused_dir>/browser/ is which profile, the
    # sites each one visited, and the chats started on a web tab. Writes are
    # X-Fused guarded. Every browser router refuses while Browser is off (D1803).
    app.include_router(browser_profiles_router, dependencies=browser_gate.GATE)
    # Copy sign-ins into a profile from Chrome or a bot browser (D1744).
    app.include_router(browser_signins_router, dependencies=browser_gate.GATE)
    # The chat drives the browser tab on screen (D1745).
    app.include_router(browser_drive_router, dependencies=browser_gate.GATE)
    # Browser tabs where no native window can draw them: a headless Chrome,
    # streamed into the tab (D1812). This machine only.
    app.include_router(browser_chrome_router, dependencies=browser_gate.GATE)
    # Uninstall (AF-15): off every list and, by the user's choice, off disk —
    # with or without the app's own `.fused/` data.
    app.include_router(app_uninstall_router)
    # The macOS launcher panel's page at /launcher and its search
    # (fused_render/launcher.py): the desk, the workspace, linked and exported
    # apps ranked by a query, and bots by typing.
    app.include_router(launcher_router)
    # An app clicked inside a macOS native window opens in its own window.
    # The Marketplace (TEMPORARY backend, routers/marketplace.py): the
    # community-apps catalog, assets, and install/update jobs into
    # <workspace>/app/. The Community is always offered (owner, 2026-10-29).
    app.include_router(marketplace_router)
    # Git repositories on this machine for the Explorer homepage's "Repos" tab
    # (routers/git_repos.py) — candidates come from the file index, never a
    # fresh walk, so it cannot touch a mount. Read-only, no auth guard.
    app.include_router(git_repos_router)
    # GET /api/git/snapshot (routers/git_snapshot.py): the app folder enclosing
    # a path, `git archive`d to ~/.fused-render/app-versions/<key>/<sha>/ so
    # every read under it — runPython included — can be rewritten against a
    # real file on disk. Backs the shell's `_snapshot=<sha>` URL state. Cached
    # by (repo root, app-relative folder, sha); read-only, no guard.
    app.include_router(git_snapshot_router)
    # GET /api/git/rail + POST /api/git/rail/check (routers/git_rail.py): the
    # Claude rail's Git section — branch, ahead/behind, last three commits.
    app.include_router(git_rail_router)
    # /api/git-upstream (routers/git_upstream.py): repos with a known
    # upstream update, for the activity card's repo-update rows. GET is
    # unguarded (the check that populates it runs off GET /render, D301,
    # throttled per repo root); POST (the card's Update/Switch buttons) is
    # guarded by X-Fused (D3) and only accepts a `root` the GET side has
    # already recorded — never an arbitrary client-supplied path.
    app.include_router(git_upstream_router)
    # What the Hugging Face cache holds on this machine, for the sidebar's
    # "AI Models" page (routers/ai_models.py). The reads are unguarded;
    # its one destructive POST (delete a repo/revision) carries the D3 X-Fused
    # guard. It never downloads anything.
    app.include_router(ai_models_router)
    # The other half of that page: what the Hugging Face Hub has that this app
    # can actually run, joined to what this disk already holds
    # (routers/hub_models.py). It downloads nothing itself — the page hands a
    # result's `capability` to the runtime's download route — and it is the only
    # outbound request this feature makes. A separate module because "what is on
    # my disk" and "what is on the network" fail differently and share nothing
    # but the join.
    app.include_router(hub_models_router)
    # Signing this machine in to the Hub (routers/hf_auth.py, D402). The app
    # stores no token: the button drives huggingface_hub's own browser login and
    # hf persists what comes back, so this router holds a device flow and
    # nothing else. The read is unguarded and carries no credential — not even
    # the value of an environment variable that may be overriding hf's store.
    app.include_router(hf_auth_router)
    # Connected services (connect/routes.py, SPEC-connect-oauth): sign-in to
    # Notion, GitHub, Slack and the rest, and their tools for pages and bots.
    # Tokens stay in connect/store.py; no response carries one.
    app.include_router(connect_router)
    # Local inference (routers/ai_runtime.py, SPEC §40): which models this
    # machine is holding in memory, what they cost, and the load/unload/download
    # that change that. Reads unguarded; the three POSTs start processes and
    # write gigabytes, so they carry the D3 X-Fused guard.
    app.include_router(ai_runtime_router)
    # The AI Models page's Benchmark tab (routers/ai_benchmark.py, SPEC AI-14):
    # run a fixed per-capability workload against a local model and keep the
    # throughput/memory/load figures forever. The read is unguarded; the run and
    # the delete carry the D3 X-Fused guard — the first spends minutes of GPU
    # time, the second destroys measurements that cannot be recomputed for an
    # app version that has moved on.
    app.include_router(ai_benchmark_router)
    # The local model gateway (routers/v1.py, docs/LOCAL_MODEL_GATEWAY.md):
    # OpenAI-compatible `/v1/models` and `/v1/chat/completions` over every
    # local text runner, for agent CLIs. Bearer-key guarded (ai/gateway_keys)
    # and therefore EXEMPT from the D3 X-Fused guard (common.CSRF_EXEMPT_
    # PREFIXES); never allow-listed on the LAN (lan.py).
    app.include_router(v1_router)
    # Claude Code CONFIG editing for the Preferences page's "Claude config" tab
    # (routers/claude_config.py): one dispatch POST over the
    # fused_render/claude_config/ feature modules, plus a cheap availability
    # probe. Its POSTs mutate, so they carry the D3 X-Fused guard.
    app.include_router(claude_config_router)
    # Is Claude Code usable at all (routers/claude_health.py): found / version /
    # signed-in, so the first run can be TOLD rather than left to discover it by
    # failing — the gate for everything Claude-dependent, so no surface is ever
    # a dead link. Its own endpoint, not a /api/config field:
    # the facts behind it are process spawns, and /api/config is read on every
    # page load. The cache is warmed by the entry points (claude_health.
    # warm_in_background), never from here — importing the server in a test must
    # not spawn the user's login shell.
    app.include_router(claude_health_router)
    # The Copilot twin (routers/copilot_health.py): /api/copilot/{health,
    # health/refresh, install, login, login/cancel}, same snapshot keys, same
    # entry-point warm-up rule.
    app.include_router(copilot_health_router)
    # The Codex twin (routers/codex_health.py): /api/codex/{health,
    # health/refresh, install, login, login/cancel, link-path}, same rules.
    app.include_router(codex_health_router)
    # ...and Gemini's (routers/gemini_health.py): /api/gemini/{health,
    # health/refresh, install, login, login/cancel, link-path}, same rules.
    app.include_router(gemini_health_router)
    # ...and OpenCode's (routers/opencode_health.py): /api/opencode/{health,
    # health/refresh, install, login, login/cancel, link-path}, same rules.
    app.include_router(opencode_health_router)
    # ...and Cursor's (routers/cursor_health.py): /api/cursor/{health,
    # health/refresh, install, login, login/cancel, link-path}, same rules.
    app.include_router(cursor_health_router)
    # The agent catalog (routers/agent_backends.py): which agents exist, which
    # are on, and each one's models/efforts/modes/caps — the one list every
    # picker reads (docs/COPILOT_BACKEND.md D11). Read-only, no auth guard.
    app.include_router(agent_backends_router)
    # Is the GitHub CLI usable at all (routers/github.py): found / version /
    # signed-in, so "Publish to GitHub" can be TOLD up front rather than left
    # to discover it by failing — same doctrine as claude_health just above.
    # Its own endpoint, not a /api/config field: the facts behind it are
    # process spawns, and /api/config is read on every page load.
    app.include_router(github_router)
    # The GitHub contribution loop (routers/contrib.py, docs/CONTRIB_LOOP.md
    # §12): install sources, your changes + Propose, the author's inbox,
    # remixes. Reads are cached and never wait on GitHub; every POST carries
    # the D3 X-Fused guard, names a workspace app, and answers
    # `{ok:false, reason:"disabled"}` while its phase flag is off.
    from fused_render.server.routers.contrib import router as contrib_router

    app.include_router(contrib_router)
    # Publish to the Marketplace (routers/listing.py, §18.6): an own copy's
    # listing status, draft and actions. Guarded: the module lands with its
    # workstream, and a build without it simply has no listing routes.
    try:
        from fused_render.server.routers.listing import router as listing_router
    except ImportError:
        listing_router = None
    if listing_router is not None:
        app.include_router(listing_router)
    # The Community tab's ladder read and its Put it on GitHub door
    # (routers/ladder.py, §19.2). Guarded like the listing routes.
    try:
        from fused_render.server.routers.ladder import router as ladder_router
    except ImportError:
        ladder_router = None
    if ladder_router is not None:
        app.include_router(ladder_router)

    # The contrib inbox-count sweep (contrib/refresh.py): one daemon thread
    # that, only while the inbox phase is on, re-lists every own app's
    # proposals every 10 min so Apps cards carry counts. A startup hook so a
    # TestClient that never enters the lifespan never gets the thread.
    @on_startup
    async def _startup_contrib_sweep():
        from fused_render.contrib import refresh as contrib_refresh

        contrib_refresh.start()

    # The Marketplace block list at launch (docs/CONTRIB_LOOP.md §18.4 B4):
    # fetch the list and enforce it on every copy (`contrib.blocks.startup`
    # — refresh + enforce_all on its own daemon thread, the last list on
    # disk when offline): it touches the network and git, and a hard block
    # found here must not hold up the boot. `on_startup`, not `_full`: Fused
    # Bot's bots install Marketplace apps too, and the block list is
    # enforced whatever the Marketplace switch says (§18.8). A build
    # without the module skips.
    @on_startup
    async def _startup_marketplace_blocks():
        try:
            from fused_render.contrib import blocks
        except ImportError:
            return
        try:
            blocks.startup()
        except Exception:  # noqa: BLE001 — a background check never fails the server
            logger.exception("marketplace block list check at startup failed")

    # Deep links (SPEC §26): GET /clone routes every OS-delivered open link
    # to an install page or the shell's fetch hand-off. deeplink.py never
    # imports server, so the include stays acyclic like shell/*.
    from fused_render.deeplink import router as deeplink_router

    app.include_router(deeplink_router)
    # .fused single-file app export/install (SPEC §43, AF-14): GET
    # /api/appfile/export download + the GET/POST /api/appfile/install pair
    # the install page (frontend FusedFilePage) calls (no user-facing open route).
    from fused_render.server.routers.appfile import router as appfile_router

    app.include_router(appfile_router)
    # Canvases (canvases.py) — local development on legacy-workbench canvases:
    # `fused login`, list/clone via the CLI, the folder-watch → `canvas push`
    # sync loop, and the access token the workspace iframe is seeded with.
    app.include_router(canvases_router)
    # Fused UDF runs for pages (`fused.workbench.udf()`, SPEC §54): the
    # /api/udf/ws run socket and the result bytes, over the warm per-env SDK
    # workers of fused_render/udf/.
    from fused_render.server.routers.udf import router as udf_router

    app.include_router(udf_router)
    # A local SQL engine for pages (SPEC §55): DuckDB in a worker process of
    # its own, /api/sql/session/... routes answering in Arrow IPC streams.
    from fused_render.server.routers.sql import router as sql_router

    app.include_router(sql_router)
    # Remote (S3) locations: an `s3://bucket/key` address is an explorer
    # location. `routers/remote.py` stats, lists and downloads an object into
    # the local cache (remote_access.py is the one seam that knows how a
    # bucket is reached; remote_fetch.py owns the cache), and
    # `routers/remote_index.py` ranks over the one-off index of the public
    # account's bucket indexes (remote_index.py, sibling stores beside the main
    # index). Every route gates on the canvases flag itself.
    from fused_render.server.routers.remote import router as remote_router
    from fused_render.server.routers.remote_index import router as remote_index_router

    app.include_router(remote_router)
    app.include_router(remote_index_router)

    # Fetch the bucket index when the canvases flag is already on at boot
    # (turning it on later is prefs.put_prefs' side effect). A startup hook,
    # so lean apps and a TestClient that never enters the lifespan skip it;
    # it only starts a daemon thread, and never raises.
    @on_startup
    async def _startup_remote_index():
        try:
            from fused_render import remote_index
            from fused_render.shell import prefs as _prefs

            if _prefs.canvases_enabled():
                remote_index.startup_check()
        except Exception:
            logger.exception("remote index startup check failed")

    # The reference canvases' background runner (canvas_mirror.py, D1477):
    # its status and refresh routes. Imported here, not at the top: it
    # imports canvases, which is already loaded by then.
    from fused_render.canvas_mirror import router as canvas_mirror_router

    app.include_router(canvas_mirror_router)
    # Bots (fused_render/bots/, docs/bots.md): per-bot Chrome over CDP driven
    # by `claude -p` or the steps engine, `/api/bots/*` + `/api/bot-apps/*`.
    # The router imports only `paths`/`registry`; bot/browser code loads on
    # the first bot request. Imported here, not at the top like canvases: the
    # router takes `_error`/`_require_fused` from `fused_render.server.common`,
    # and a top-level import would be a cycle for anyone importing
    # `fused_render.bots.routes` before the server.
    from fused_render.bots import registry as _bots_registry
    from fused_render.bots.routes import forward_middleware as _bots_forward
    from fused_render.bots.file_routes import router as botfile_router
    from fused_render.bots.routes import router as bots_router

    app.include_router(bots_router)
    # The `.fusedbot` install page's `/api/botfile/*` (bots/file_routes.py, docs/bots.md §17): outside the
    # owned prefixes ("file" would parse as a bot id), so its install POST forwards to the owner itself.
    app.include_router(botfile_router)
    # The iOS app's one route of its own (server/routers/phone_tasks.py): `POST /api/phone/tasks/new-app`,
    # the grid's "+". Everything else the phone draws is the desktop's own routes, allow-listed by the LAN
    # listener (lan.py `_DOORS`, docs/bots.md §14).
    from fused_render.server.routers.phone_tasks import router as phone_tasks_router
    app.include_router(phone_tasks_router)
    # One owner per machine (bots/registry.py module docstring): the process holding the bots flock serves
    # `/api/bots/*` itself, every other one forwards there. A lean `open` never elects: it forwards when an
    # owner exists and answers 503 otherwise, instead of building Bots and running engines beside the app's.
    # Windows never elects: the engines and per-bot Chrome lean on POSIX process groups and
    # signals, so there it forwards (to no one) and answers 503 like a lean server.
    _bots_registry.set_lean(lean or _platform.IS_WINDOWS)
    app.middleware("http")(_bots_forward)

    # The bots' scheduler thread. `@on_startup`, so a lean `fused-render open`
    # starts none; and only on a machine that has used bots (else lazily, see below). Its first pass elects the owner; the winner then runs the
    # layout migration, the FusedBot import, the Super Bot seed, the orphan
    # browser sweep and the channels router before its first tick
    # (registry._become_owner) — all of which used to run here in every process.
    @on_startup
    async def _startup_bots():
        if _platform.IS_WINDOWS:
            logger.info("bots are not supported on Windows; the scheduler is not started")
            return
        from fused_render.bots import registry as bots_registry

        # Only a machine that has used bots (a bot, the Super seed stamp, or a
        # pending FusedBot import) pays the election/migration/seed at boot; any
        # other starts the scheduler on its first bots request
        # (`bots/routes.forward_middleware` -> `registry.ensure_started`).
        if not bots_registry.has_been_used():
            logger.info("bots: no prior use on this machine; the scheduler starts on the first bots request")
            return
        try:
            # Off the loop: a win runs the layout migration, the import and the takeover walk before returning.
            await asyncio.to_thread(bots_registry.start)
        except Exception:  # noqa: BLE001 - a bots failure must not block serving
            logger.exception("could not start the bots scheduler")

    # Every loaded bot's task and Chrome stop with the server. `_always`: a
    # request can start a bot's Chrome in a lean app too (the rule above
    # `on_shutdown_always`), and `shutdown()` is a no-op when none was loaded.
    @on_shutdown_always
    async def _shutdown_bots():
        from fused_render.bots import registry as bots_registry

        await asyncio.to_thread(bots_registry.shutdown)

    # Experts (fused_render/experts/, docs/experts.md): `/api/experts*`. The tools router goes first: its literal
    # `/tools/*` paths must win over the `/{id}` routes.
    from fused_render.experts import file_routes as sp_file_routes
    from fused_render.experts import routes as sp_routes
    from fused_render.experts import tools as sp_tools

    app.include_router(sp_tools.router)
    app.include_router(sp_file_routes.router)  # literal `/file/*`, like `/tools/*`: before the `/{id}` routes
    app.include_router(sp_routes.router)

    @on_startup
    async def _startup_experts():
        # Specialists become experts (experts/migrate.py), once, before seeding: seeding must find the homes that
        # came across.
        from fused_render.experts import migrate

        await asyncio.to_thread(migrate.run_once)
        from fused_render.experts import scheduler, seed

        try:
            await asyncio.to_thread(seed.seed)
        except Exception:  # noqa: BLE001 — the shipped experts are a convenience; the server still starts
            logger.exception("could not create the shipped experts")
        scheduler.start()

    @on_shutdown_always
    async def _shutdown_experts():
        from fused_render.experts import scheduler

        scheduler.stop()

    # Share an app as a public link (share_app.py): the .fused export handed
    # to the user's Fused account as a one-node canvas, through the same
    # `fused login` provider canvases.py owns (credentials-file presence,
    # duplicated there rather than imported). Imported lazily like its
    # siblings so the feature routers stay mutually acyclic.
    from fused_render.share_app import router as share_app_router

    app.include_router(share_app_router)
    # Share any file whose extension resolves to a Fused catalog file-preview
    # UDF (share_file.py) — the generalised sibling of share_app_router
    # above, reusing its record store, lock and shim plumbing.
    from fused_render.share_file import router as share_file_router

    app.include_router(share_file_router)

    # The file-preview rule table (share_file_rules.py) that `share_file`'s
    # status/publish routes resolve a viewer from: nothing else ever calls
    # the shim's `rules` action (code review finding — the cache was never
    # built on a fresh install, so every extension but `.fused` refused to
    # share). A daemon thread, same reasoning as `_startup_tasks_warm` below:
    # it is a subprocess spawn plus a network round trip to the catalog, and
    # must not delay server readiness. Best-effort and silent on failure
    # (no CLI, not signed in, offline) — status/publish already fall back to
    # the built-in `.fused` rule alone when the cache stays empty.
    @on_startup
    async def _startup_warm_share_rules():
        from fused_render import share_file

        # `share_file._kick_warm_once` is the same guarded entry point a
        # lean app's first `_cached_rules()` read falls back to — sharing it
        # means the two can never both spawn the shim subprocess for the
        # same process. `None` back means either a lazy read already won
        # the race (a startup hook running behind the very first request it
        # warms for) or nobody is signed in yet; nothing to join either way.
        thread = share_file._kick_warm_once()
        # For tests, the same seam `_startup_tasks_warm`/`_startup_queue_manager`
        # leave: join this instead of racing the background fetch.
        app.state.share_rules_warm = thread

    # Template management (templates_api.py) — the Templates view backend:
    # inventory across sources, registry bindings edit, import/export. It owns
    # GET /api/templates/registry (the extended §2.2 shape). Imported here
    # (not at module top) because templates_api reads server helpers/dirs —
    # a lazy include keeps the server<->templates_api import acyclic.
    from fused_render.templates_api import router as templates_router

    app.include_router(templates_router)

    # The fs read routes (stat/conditions/list/walk/raw/events/reveal —
    # _server_fs_read.py), the fs mutation routes
    # (write/mkdir/delete/rename/copy — _server_fs_mutate.py), /render
    # (_server_render.py), /api/run (_server_run.py), fused.ai (_server_ai.py),
    # and /api/export (_server_export.py). GET/PUT /api/session used to lead
    # this list; the per-file session restore it served is gone (D329).
    app.include_router(fs_read_router)
    app.include_router(search_router)
    app.include_router(fs_mutate_router)
    app.include_router(render_router)
    app.include_router(run_router)
    # The script-venv install loader (routers/env.py): /api/env/install,
    # /api/env/progress, /api/env/cancel — what the page shell drives after
    # /api/run's pre-flight answers `needs_install` (PY-18 / D173).
    app.include_router(env_router)
    # The background-job registry (routers/jobs.py): /api/jobs — where a page's
    # long-running work (a model download, a generation) reports its progress,
    # and where the shell's download manager reads it back (SPEC §36 / D244).
    app.include_router(jobs_router)
    app.include_router(ai_router)
    app.include_router(export_router)
    # The OS clipboard bridge (routers/clipboard.py): /api/clipboard/files, the
    # local-machine seam that lets a Copy here paste in Finder/Explorer and a
    # copy there paste here (SPEC §3).
    app.include_router(clipboard_router)
    # The current Omarchy desktop theme (routers/omarchy.py): the palette the
    # "Omarchy" colour preset paints the shell with; `available: false` anywhere else.
    app.include_router(omarchy_router)
    # The filesystem metadata index (fused_render/index/): scan control,
    # status polling, stats/lookup, and the in-folder corpus the explorer's
    # search reads. Engine-side there is no HTTP; this router is the adapter.
    app.include_router(index_routes.router)

    # Keep the index warm. The scan is a detached worker, so this hook only
    # spawns it — it cannot delay serving — and it debounces on the last scan
    # of each root, so a reload loop does not queue scan after scan. First boot
    # takes seconds over a whole home; while it runs, the explorer's search
    # falls back to the live walk with no error state (SPEC server-api.md §2).
    @on_startup
    async def _startup_index_scan():
        from fused_render import extras

        if not extras.available("index"):
            return
        from fused_render.shell.prefs import index_low_impact_enabled

        if index_low_impact_enabled():
            # Low-impact indexing: nothing index-shaped on the boot path. A
            # daemon thread waits for every startup handler to finish, plus a
            # grace period, then prunes, scans and warms — owner or not (the
            # store is per branch; only the watcher is owner-gated).
            index_routes.start_deferred_startup_scan(
                start_dir, app.state.startup_done)
            index_routes.start_index_job_bridge()
            return
        # The scan (prune + one detached worker per root) and then the warm of
        # the corpus path the explorer's home search reads (index/specs/
        # server-api.md §4) run on one daemon thread, so neither delays the bind.
        index_routes.start_startup_scan_and_warm(start_dir)
        # ...and mirror every scan run into a sys:index:<run_id> Job so it
        # shows up in the Activity card the same way a download does. Same
        # idempotent start-once pattern as the resource-trail start
        # above; called here rather than at import time so a test that never
        # boots the app never gets a background thread.
        index_routes.start_index_job_bridge()

    # ...and watch the filesystem for changes the app did not make itself
    # (a download, `touch ~/a.txt`, a sync client) so the index stays fresh
    # without guessing staleness from a clock — see
    # fused_render/server/index_watch.py's module docstring for why the
    # previous approach (a time-based freshness check) failed three times.
    # One background thread per configured root; `index_watch.start()` is
    # idempotent, same singleton-start convention as the resource-trail
    # start.
    @on_startup
    async def _startup_index_watch():
        from fused_render import extras
        from fused_render.server import index_watch

        if not extras.available("index"):
            return
        from fused_render.shell.prefs import index_low_impact_enabled

        if index_low_impact_enabled():
            # Low-impact indexing: one watcher per Mac. The owner lease
            # (server/index_owner.py) starts this process's watcher only
            # while it holds the lease, and stops it on handover.
            from fused_render.server import index_owner

            index_owner.ensure_owner_waiter(on_acquire=index_watch.start,
                                            on_release=index_watch.stop)
            return
        index_watch.start()

    @on_shutdown
    async def _shutdown_index_watch():
        from fused_render.server import index_owner, index_watch

        index_routes.stop_deferred_startup_scan()
        index_owner.stop_waiter()
        index_watch.stop()

    # THE IN-APP UPDATE MANAGER (update/mac.py, update/linux.py), for every
    # platform whose server ever boots through this create_app() — which is
    # every platform's: the packaged mac app embeds this same FastAPI server
    # inside its AppKit process, and on Linux this server IS the whole
    # process, spawned as a child of the desktop supervisor. `update.start()`
    # (the platform dispatch, fused_render/update/__init__.py) is always
    # safe to call unconditionally here:
    # - Linux, running from an AppImage: starts the real manager — this is
    #   ITS bootstrap, there being no separate native wrapper process the way
    #   app.py is for mac.
    # - mac, packaged: also starts the real manager, redundantly with (and
    #   before) app.py's own explicit call after its desktop-probe wait —
    #   start() is idempotent, so the second call just hands back the same
    #   singleton.
    # - an unpackaged dev run on either platform, with
    #   update/_manager.DEV_MANAGER_ENV set: starts a check-only manager (no
    #   bundle/AppImage to swap, so no install can be attempted) — otherwise
    #   the sidebar's "Check for updates" row would have nowhere to try
    #   against. Each platform's own start() already contains this fallback,
    #   so there is nothing left for this hook to gate on.
    # - `fused-render serve` from a pip/uv/pipx install (cli.py calls
    #   update.enable_cli_check() before create_app): start() falls through to
    #   the check-only PyPI manager (update/pypi.py), which surfaces a newer
    #   release plus the upgrade command. The flag lives in the CLI, not here,
    #   so create_app() in tests never reaches the network.
    # - the env var unset, nothing packaged, not the CLI: a no-op (None).
    # Last, and off the request path: the manager's first manifest fetch runs
    # on its own thread.
    # Kept as `_startup_update_dev_manager` (not renamed to match the comment
    # above): tests/test_app_lifespan.py pins the exact registered handler
    # names as a record of a past on_event -> on_startup migration, unrelated
    # to this change, and a rename here would only cost that test for no
    # benefit.
    @on_startup
    async def _startup_update_dev_manager():
        from fused_render import update

        update.start()

    return app
