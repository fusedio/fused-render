"""Menu-bar entry point for the packaged macOS app (SPEC DM-3/DM-5/DM-7).

Wraps the existing `create_app()` server with a `rumps` NSStatusItem whose
surface is the menu-bar Dock (menubar_dock.py: a tray of the user's apps and
bots in a floating panel). The rumps menu is only a fallback
if the Dock controller fails (PV-8). The CLI (`cli.py`,
`fused-render`) is unaffected and remains the dev entry point.

`rumps` is macOS-only and is not a core dependency (see the `app` extra in
pyproject.toml) — it is imported lazily, inside `main()`, so that
`import fused_render.app` never fails on another platform or in CI.
"""
import logging
import os
import plistlib
import posixpath
import secrets
import shlex
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser

from fused_render import _flavor, _platform, bundle_exec, desktop_probe, relaunch_windows
from fused_render._branch import branch_dir, branch_port
from fused_render.logs import log_dir, setup_logging, uvicorn_fast_kwargs, uvicorn_log_config

# NOT imported here: `uvicorn` and `fused_render.server` (create_app & co, which
# pull in FastAPI and every router) cost ~0.7 s warm and several seconds on a
# cold signed bundle, and they ran before the first log line and before any
# window could open. They load on the bootstrap thread in `_start_server_thread`
# instead, so a relaunch's windows are up while the server module is importing.

logger = logging.getLogger("fused_render")

_APP_SUPPORT_BASE = _flavor.app_support_base()
APP_SUPPORT_DIR = branch_dir(_APP_SUPPORT_BASE)
PIDFILE = os.path.join(APP_SUPPORT_DIR, "server.pid")
PORTFILE = os.path.join(APP_SUPPORT_DIR, "server.port")

DEFAULT_PORT = branch_port()
MAX_PORT = DEFAULT_PORT + 10


def view_url_path(fs_path: str) -> str:
    """Shell URL path for a Finder-opened file.

    A `.fused` app lands on its embed URL; everything else opens as a plain
    `/view/<path>`. Module-level (not a closure) so it is testable without
    AppKit.

    Delegates to the shared `_view_url_codec` (the single body, shared with
    deeplink/shell.seed) so macOS encodes paths exactly as the frontend router
    and the Linux supervisor do — per-segment with the `!*'()` safe set of
    `encodeURIComponent`.
    """
    from fused_render._view_url_codec import view_url_path as _shared

    return _shared(fs_path)


def clone_url_path(raw_url: str) -> str:
    """Shell URL path for an OS-delivered `<scheme>://` deep link (SPEC
    §26, D110): the /clone router with the raw link as ?src=. Parsing
    and validation happen server-side (deeplink.py); this only ferries the
    string. Module-level (not a closure) so it is testable without AppKit.

    Delegates to the shared `_view_url_codec.open_target_path` so all three
    platforms (macOS here, the Linux supervisor) ferry a deep link
    identically."""
    from fused_render._view_url_codec import open_target_path

    return open_target_path(raw_url)


def openurls_target_path(raw_url: str) -> str:
    """Shell URL path for an `application:openURLs:` event (SPEC §26, D110).

    AppKit delivers both `<scheme>://` deep links AND plain document
    opens (e.g. a Finder double-click on a registered `.fused` file, as
    a `file://` URL) through this one selector — unlike `openFiles:`, which
    only ever gets plain paths. Only a `fused-render:` URL is a deep link;
    anything else is a file open and must resolve the same way
    `application_openFiles_` does, via `view_url_path`. Module-level (not a
    closure) so it is testable without AppKit.

    Delegates to the shared `_view_url_codec.open_target_path` — the single
    implementation shared with the Linux supervisor.
    """
    from fused_render._view_url_codec import open_target_path

    return open_target_path(raw_url)


def openurls_app_folder(raw_url: str) -> str | None:
    """The ~/Fused/app app folder a `file://` open names, else None.

    The Spotlight launcher bundles (spotlight_apps.py) run `open -b <our id>
    <app folder>`, and LaunchServices delivers that folder HERE as a
    `file:///…/` URL — not through `openFiles:` (measured 2026-12-03). Such a
    folder opens as the app, not in the explorer. Never raises.
    """
    try:
        from urllib.parse import unquote, urlsplit

        parts = urlsplit(raw_url)
        if parts.scheme != "file" or parts.netloc not in ("", "localhost"):
            return None
        from fused_render.spotlight_apps import app_folder_for

        return app_folder_for(unquote(parts.path))
    except Exception:  # noqa: BLE001 — an AppKit delegate must never raise
        logger.debug("app-folder check failed for %s", raw_url, exc_info=True)
        return None


# ---- quit-time close of duckdb's default connection -------------------------


def _close_duckdb_default_connection() -> None:
    """Close duckdb's own DEFAULT connection — the handle INCIDENT 2026-07-29's
    fix could not reach.

    duckdb 1.5.5 (what the bundle ships) creates its default connection EAGERLY
    AT IMPORT and holds it in a C++ global, so a process that merely `import
    duckdb`s — which the in-process server does for /api/index, parquet, search,
    git_repos, h3, excel and tableau, none of which ever touch the reader's
    stash — carries one for its whole life without any code asking for it.

    WHAT THIS DOES AND DOES NOT BUY, measured on the shipped interpreter
    (Contents/MacOS/python, duckdb 1.5.5), `import duckdb` then
    `ctypes.CDLL(None).exit(0)` off the main thread, 10 runs each and fully
    deterministic:

        import only, nothing else                          SIGABRT
        duckdb.default_connection().close()                SIGABRT
        dc = duckdb.default_connection(); dc.close()       rc 0
        dc = duckdb.default_connection()   (never closed)  rc 0
        dc = ...; dc.close(); del dc                       SIGABRT

    So `close()` is NOT what makes the difference — a live Python reference to
    the wrapper is. The abort is `~DuckDBPyConnection`, which runs only when the
    LAST reference dies; `__cxa_finalize` dropping the C++ global's reference is
    what runs it, and any surviving Python reference (open or closed) keeps the
    refcount above zero so the destructor never runs at all. "Fixing" the crash
    that way means deliberately leaking a reference to dodge a destructor, which
    is a worse thing to own than the crash. `hard_exit` is the fix; this is
    shutdown hygiene: release what the default connection holds while the
    interpreter is healthy and the GIL is held, before the later teardown steps run.

    It does not latch, and cannot: duckdb's module-level API is ours to call but not to mediate — the next `duckdb.sql(...)` or
    `default_connection()` simply builds a fresh one. Nothing in `fused_render`
    uses that API (every call site goes through `duckdb.connect()`), so the
    window belongs to in-process template/user code alone.

    Calling `default_connection()` CONSTRUCTS one when none is live (8.7ms
    measured, versus 0.03ms to hand back the existing one), and duckdb exposes
    no way to ask: `_clean_default_connection` is a PyCapsule, not a callable.
    In practice the question never arises on 1.5.5 — the import already made
    one — and paying 8.7ms once on a future version that does not is a better
    trade than skipping the close on the version that does.

    `default_connection` is a builtin FUNCTION in 1.5.5, but the attribute has
    changed shape across duckdb releases (and may be gone in a future one), so
    both a callable and a bare connection object are accepted rather than
    assuming: it costs one `callable()`."""
    duckdb = sys.modules.get("duckdb")
    default = getattr(duckdb, "default_connection", None)
    if default is None:
        return
    con = default() if callable(default) else default
    close = getattr(con, "close", None)
    if callable(close):
        close()


def _close_duckdb_stash() -> None:
    """Best-effort quit-time close of the DuckDB connection this process can
    still be holding: duckdb's own default connection.

    Skips entirely when `duckdb` was never imported: no import means no
    connection can exist, and quit shouldn't pay a multi-hundred-ms duckdb
    import to discover that. Everything is swallowed (duckdb missing, a raising
    close): a failure here must not block the quit.

    The close is not what stops the abort — `hard_exit` is, by never reaching
    `__cxa_finalize` (and measurement says the default-connection close would
    not have been enough on its own anyway; see there). It stays as a one-shot
    release of whatever that connection holds at this instant, with no barrier
    behind it."""
    if "duckdb" not in sys.modules:
        return
    try:
        _close_duckdb_default_connection()
    except Exception:
        logger.warning("closing duckdb's default connection on quit failed",
                       exc_info=True)


def _read_int(path: str) -> int | None:
    try:
        with open(path) as f:
            return int(f.read().strip())
    except (OSError, ValueError):
        return None


def read_pidfile() -> tuple[int | None, int | None]:
    """`(pid, port)` the serving instance recorded once it was ready, or
    `(None, None)`. Just the file: whether that instance is alive and
    answering is `single_instance.enforce`'s question, decided against the
    instance lock rather than this file (the file is written late — after
    readiness — and removed early — at the quit press — so on its own it
    says nothing reliable about a process in either transition)."""
    return _read_int(PIDFILE), _read_int(PORTFILE)


def _port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.25)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def pick_port(start: int = DEFAULT_PORT, end: int = MAX_PORT) -> int:
    for port in range(start, end + 1):
        if not _port_in_use(port):
            return port
    raise RuntimeError(f"no free port between {start} and {end}; is something hogging the whole range?")


def configure_desktop_instance() -> tuple[str, str]:
    """Publish this launch's desktop instance id + a fresh 256-bit token into
    the environment. The in-process server reads them lazily per request via
    `fused_render.paths.desktop_instance()`, so `/api/config` echoes the id
    (and the token, only to a caller that already knows it) and the token-gated
    `POST /api/desktop/shutdown` endpoint becomes available — parity with the
    Linux supervisor's child server. Readiness is then verified against this
    exact token (shared `desktop_probe`), so a decoy server on the port cannot
    fool startup. Module-level (AppKit-free) so it is testable."""
    token = secrets.token_hex(32)  # 32 bytes == 256 bits, 64 hex chars
    os.environ["FUSED_RENDER_DESKTOP_INSTANCE_ID"] = desktop_probe.DESKTOP_INSTANCE_ID
    os.environ["FUSED_RENDER_DESKTOP_INSTANCE_TOKEN"] = token
    return desktop_probe.DESKTOP_INSTANCE_ID, token


def _write_pidfile(port: int) -> None:
    os.makedirs(APP_SUPPORT_DIR, exist_ok=True)
    with open(PIDFILE, "w") as f:
        f.write(str(os.getpid()))
    with open(PORTFILE, "w") as f:
        f.write(str(port))


def _remove_pidfile() -> None:
    # OURS ONLY. A quit that ran after another instance wrote the file would
    # otherwise leave that instance serving with no record of it.
    if _read_int(PIDFILE) not in (None, os.getpid()):
        return
    for path in (PIDFILE, PORTFILE):
        try:
            os.remove(path)
        except OSError:
            pass


def _start_server_thread(port: int) -> "tuple[uvicorn.Server, threading.Thread]":
    """Start uvicorn serving create_app(start_dir=Fused dir) on a daemon thread.
    Returns the server and its thread (quit drains it — `should_exit` alone is
    fire-and-forget, and uvicorn never resets `started`, so the thread ending is
    the only observable "it has stopped serving")."""
    import uvicorn

    from fused_render.server import (
        create_app, export_app_env, set_server_origin_env, write_server_json,
    )
    from fused_render.shell.seed import ensure_fused_dir

    # The D337 workspace migration does NOT run here: it runs in `main()`,
    # before the run loop and before anything reads state (see the call site).
    # This thread starts long after it, so onboarding below is still strictly
    # after the migration — the ordering cli._run_serve records.
    # First-run onboarding (D81): create ~/Fused.
    start_dir = ensure_fused_dir()
    # Upgrade edge for the first-run wizard: a workspace that already holds
    # apps is not a first run (shell/onboarding.py docstring).
    from fused_render.shell import onboarding as shell_onboarding

    shell_onboarding.seed_for_existing_users(start_dir)
    # One-time migrations over the workspace's app folders, one entry point:
    # the apps under <workspace>/local move to <workspace>/app (owner,
    # 2026-10-12; apps_root_migration docstring carries the rules) — the
    # renames run HERE, before serving, so the listing never sees a folder
    # mid-move — then, on one thread, the settle + git trail, the `fused-app`
    # meta stamp (meta_migration) and the local monorepo fold (D626,
    # local_monorepo). Chained, not parallel: the older two walk the very
    # folders being renamed.
    from fused_render import apps_root_migration

    apps_root_migration.run_once(start_dir)
    # Probe Claude Code (found / version / signed-in) off the request path, so
    # the first-run strip's GET is a disk read. Mirrors cli._run_serve — an entry
    # point, never create_app.
    # Each agent's probe follows its Preferences switch (D17), as in cli.py.
    from fused_render import claude_health, codex_health, copilot_health, gemini_health
    from fused_render.agent_backends import registry as _agent_registry

    if _agent_registry.is_enabled("claude"):
        claude_health.warm_in_background()
    if _agent_registry.is_enabled("copilot"):
        copilot_health.warm_in_background()
    if _agent_registry.is_enabled("codex"):
        codex_health.warm_in_background()
    if _agent_registry.is_enabled("gemini"):
        gemini_health.warm_in_background()
    if _agent_registry.is_enabled("opencode"):
        from fused_render import opencode_health
        opencode_health.warm_in_background()
    if _agent_registry.is_enabled("cursor"):
        from fused_render import cursor_health
        cursor_health.warm_in_background()
    app = create_app(start_dir=start_dir)
    # Publish the real bound origin so runPython children (e.g. the zarr_aoi
    # tile daemon) read store bytes from THIS port, not the branch default.
    set_server_origin_env(port, host="127.0.0.1")
    # Same lifecycle point, same reason: templates read the shell dirs
    # from the env (they can't import fused_render).
    export_app_env()
    # And the discovery file for a process this server did NOT spawn (SPEC
    # PY-19) — a server child already has FUSED_RENDER_ORIGIN above.
    write_server_json(port, host="127.0.0.1")
    # `log_config` routes uvicorn's own loggers (bind errors, "Exception in
    # ASGI application", lifespan failures) to the app log instead of the
    # default stderr handler with propagate=False — stderr is /dev/null under
    # a Finder launch (SPEC §50, logs.uvicorn_log_config docstring).
    # Loopback WebSockets carry runPython results (/api/run/ws): uvicorn's default
    # permessage-deflate would compress multi-MB replies ON the event loop for
    # zero gain over loopback, so it is off.
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning",
                            log_config=uvicorn_log_config(), ws_per_message_deflate=False,
                            **uvicorn_fast_kwargs())
    server = uvicorn.Server(config)
    # Named so a crashlog/threading.excepthook line and the D6 watchdog's
    # "server thread died" line both say WHICH thread it was.
    thread = threading.Thread(target=server.run, daemon=True, name="fused-server")
    thread.start()
    # Local-network sharing of ~/Fused/local (lan.py): a second listener the
    # `lan_enabled` preference controls; the loopback bind above is not touched.
    from fused_render import lan

    lan.attach(app)
    # A pairing announces itself in the shell's own status bar (Notifications
    # section polls /api/lan/pairings) — not in macOS notification center.
    lan.start_if_enabled()
    return server, thread


# ---- how the process actually dies (SPEC DM-9; INCIDENT 2026-08-19) ---------
# EVERY quit surface ends here, and none of them returns control to C `exit()`.
#
# The mechanism, measured twice now: `-[NSApplication terminate:]` ends in
# `exit()`, which runs `__cxa_finalize` over the static destructors of every
# loaded dylib. pyobjc releases the GIL for the duration of an ObjC call, so
# those destructors run on the main thread WITHOUT the GIL — and a native
# extension's C++ global that touches the Python C-API on the way out (duckdb's
# `~DuckDBPyConnection` -> `PyEval_SaveThread`) hits `_Py_FatalErrorFunc` and
# `abort()`s. The 2026-07-29 fix closed the one connection we knew about; on
# 2026-08-19 the app aborted 20ms after a teardown that had FULLY succeeded,
# because duckdb 1.5.5 also holds a default connection created at import — and
# closing THAT one does not fix it either: measured on the shipped interpreter,
# `import duckdb` + exit() off-thread aborts whenever the closed wrapper is
# released, and only a still-referenced (leaked) Python wrapper averts it, since
# the abort is a destructor that runs on the LAST reference dying (see
# `_close_duckdb_default_connection` for the full table). Every native extension
# the server loads (GDAL/rasterio, pyarrow, torch) is the same hazard, so
# chasing handles is whack-a-mole against a game we cannot win. The durable fix
# is to never reach `__cxa_finalize`. Same measurement, dying via os._exit
# instead: rc 0.
#
# `os._exit` skips atexit handlers, Python finalization (interpreter shutdown,
# gc, module teardown) and `__cxa_finalize`. That is safe here, and ONLY because
# quit already does its shutdown explicitly and in order: `quit_teardown` drains
# the server, closes duckdb and kills the children BEFORE this runs,
# and `begin_quit` removes the pidfile on the calling thread. What is given up is
# work we either do not have or do not want: the tree registers no `atexit`
# handler (logging's flush is the one that matters, and it is done here by hand);
# Python finalization would only free memory the kernel reclaims anyway; and
# AppKit's own termination is precisely the step that aborts.


# Budget for the log flush below. Paid on every quit, so it may not be a visible
# stall; and it is a backstop against a wedged filesystem, not an I/O allowance —
# a flush that is going to work at all takes microseconds.
QUIT_LOG_FLUSH_S = 0.5


def _flush_logs() -> None:
    try:
        logging.shutdown()
    except Exception:
        pass


def hard_exit(code: int = 0, *, exit_process=os._exit,
              flush_budget_s: float = QUIT_LOG_FLUSH_S) -> None:
    """Kill this process immediately, skipping every finalizer (see above).

    Never returns. `exit_process` is injectable so tests can pin the behavior
    without killing the pytest worker.

    os._exit runs no atexit handler, and logging's flush IS one — without it the
    tail of the quit log, exactly what a crash report gets read against, can be
    lost. But the flush is BOUNDED and off-thread, because a try/except catches
    raises and not hangs, and the hang is the case that matters:
    `logging.shutdown()` acquires every handler's lock, and the one scenario the
    AppKit backstop exists for — a teardown thread wedged somewhere unbudgeted —
    is precisely the scenario where that thread may be wedged mid-emit holding
    the RotatingFileHandler lock (a rollover or write against a wedged
    FUSED_RENDER_LOG_DIR). Waiting on that acquire() would make the app
    unquittable: the exact outcome QUIT_HARD_DEADLINE_S and
    QUIT_APPKIT_REPLY_WAIT_S exist to rule out. A daemon flusher we stop waiting
    for costs at worst the last few log lines; blocking here costs the quit."""
    flusher = threading.Thread(target=_flush_logs, daemon=True,
                               name="quit-log-flush")
    flusher.start()
    flusher.join(flush_budget_s)
    exit_process(code)


# ---- quit teardown (SPEC DM-7; INCIDENT 2026-07-29) -------------------------
# Quit used to be four blocking statements inside the menu-item action. It hung
# for seconds (the reap runs synchronously on the AppKit main thread), and then
# aborted in exit()'s static destructors. The teardown is a module-level,
# injectable function so the ORDER is testable (tests/test_app_quit.py) instead
# of being an accident of statement order in a closure.

QUIT_SERVER_DRAIN_S = 2.0

# The drain for a RELAUNCH-initiated quit. On the packaged app the drain never
# succeeds anyway (the shell's SSE/websocket connections stay open, see
# QUIT_CHILDREN_BUDGET_S), so the full 2 s is pure latency; 0.5 s still lets an
# idle server exit on its first polls.
QUIT_FAST_SERVER_DRAIN_S = 0.5

# Budget for the "children" rung below. The server's lifespan shutdown
# handlers (engine_host.stop_all, ai supervisor.unload_all, the pty registry,
# index_watch.stop, remove_server_json) are what kill every child the server
# spawned — and on the packaged app they NEVER RUN: uvicorn's graceful shutdown
# waits on open connections with no timeout, the shell's SSE/websocket
# connections never close, so the 2s drain above always gives up and `os._exit`
# then skips the lifespan entirely. Measured on the owner's machine
# (2026-10-05): an engine worker 29h old and an MLX embed worker older than the
# running app, both with ppid 1. Across an update that means OLD-version
# workers survive into the new version's session. Same for the bots' Chromes
# (2026-10-09: every bot used in a session was still running after ⌥⌘Q, one
# headless Chrome per bot, never cleaned up — their only killer was the
# lifespan's `_shutdown_bots`). So the quit runs the same killers itself,
# each on its own daemon thread, joined against this budget.
# Each killer starts signalling at once but walks its own children in sequence
# with confirmation waits (SIGKILL lands at 3 s), so the budget bounds how long
# we wait for those confirmations, not whether the first signal is sent; a
# straggler is reparented and dies on its own escalation or with the process.
QUIT_CHILDREN_BUDGET_S = 5.0

# Ceiling on the whole teardown, after which the app terminates regardless. It
# has to exist: an app that can never be quit is worse than one that quits with
# a step unfinished.
#
# DERIVED from the bounds of the steps it waits on, never a hand-picked number,
# so tightening any of them moves this with it; tests/test_app_quit.py asserts
# the inequality. The margin covers the unbudgeted interstitials (thread
# starts, the duckdb close).
QUIT_DEADLINE_MARGIN_S = 2.0

QUIT_HARD_DEADLINE_S = (
    QUIT_SERVER_DRAIN_S
    + QUIT_CHILDREN_BUDGET_S
    + QUIT_DEADLINE_MARGIN_S
)

# The same derivation for a relaunch-initiated quit (`fast=True` through
# begin_quit -> start_quit -> quit_teardown). Only the tight terms change;
# the children budget is kept (a straggling engine worker surviving into the new
# version is the bug it exists for). A normal Quit keeps QUIT_HARD_DEADLINE_S.
QUIT_FAST_HARD_DEADLINE_S = (
    QUIT_FAST_SERVER_DRAIN_S
    + QUIT_CHILDREN_BUDGET_S
    + QUIT_DEADLINE_MARGIN_S
)


def _stop_children(budget_s: float = QUIT_CHILDREN_BUDGET_S) -> None:
    """Kill every child process the server owns, in parallel, under `budget_s`.

    The same work the server's lifespan shutdown does (server/app.py's
    `on_shutdown` handlers), run here because the lifespan never gets to run on
    the packaged app — see QUIT_CHILDREN_BUDGET_S. One daemon thread per
    killer: each is sequential over its own children with multi-second
    confirmation waits, and a wedged one must not hold the others back. Also
    tells any live index worker to stop (it polls a `cancel` file; the runner
    does not keep its Popen) and removes the discovery file a successor would
    otherwise read with a dead pid in it.

    Arms the spawn latches FIRST, before any killer runs: the server is still
    answering requests while this runs (the drain above is bounded and the
    shell's SSE connections never close), so an in-flight engine or AI route
    could otherwise call `ensure`/`load` after the registries were emptied and
    spawn a replacement that `os._exit` then orphans — the exact process this
    rung exists to kill (bugbot, PR #1400)."""
    def refuse_spawns():
        from fused_render.ai import supervisor
        from fused_render.bots import browser as bots_browser
        from fused_render.server import engine_host

        from fused_render import canvas_mirror, canvases, warm_run
        from fused_render.contrib import ai as contrib_ai

        engine_host.refuse_new_children()
        supervisor.refuse_new_workers()
        bots_browser.refuse_launches()
        canvases.refuse_new_managers()
        canvas_mirror.refuse_new_runs()
        warm_run.refuse_new()
        contrib_ai.refuse_children()
        from fused_render.udf import runner as udf_runner

        udf_runner.refuse_new()
        from fused_render.sql import runner as sql_runner

        sql_runner.refuse_new()

    def engines():
        from fused_render.server import engine_host

        from fused_render import warm_run

        # The pre-spawned idle interpreters (SPEC PY-20), first and fast so a
        # slow `stop_all` cannot keep them alive past `os._exit` (they would
        # otherwise only exit on stdin EOF).
        warm_run.shutdown()
        engine_host.stop_all()

    def ai_workers():
        from fused_render.ai import supervisor

        supervisor.unload_all()

    def terminals():
        from fused_render import pty_session

        pty_session.REGISTRY.shutdown_all()

    def index_runs():
        from fused_render.index.config import load_config
        from fused_render.index import runner
        from fused_render.server import index_watch

        index_watch.stop()
        cfg = load_config()
        for run in runner.list_runs(cfg).get("runs", []):
            if run.get("running"):
                runner.cancel(cfg, run["run_id"])

    def bots():
        # Every bot's task and Chrome (registry.shutdown: launch latch, stop
        # flags, then every Chrome told to close in parallel). The Chromes are
        # started with start_new_session=True, so nothing but this kills them.
        from fused_render.bots import registry as bots_registry

        bots_registry.shutdown(budget_s=budget_s)

    def canvas_sync():
        # Every canvas sync manager: a push CLI in flight terminated (not
        # waited for — so it does not outlive the app as an orphan, and its
        # fold never runs on a half state; the sync point stays unrotated, so
        # the next launch may read its own push as "server changed", which is
        # accepted), watcher + fs threads stopped with bounded joins, the
        # clone's writer lock (an flock on an open fd) released.
        from fused_render import canvases

        canvases.shutdown()

    def canvas_mirror():
        # The `fused canvas mirror` child, if one is running, and everything
        # it started: it would otherwise download on as an orphan, holding
        # its root's lock (which then reads "busy" for an hour). A killer of
        # its own, so a sync manager slow to stop never eats the time this
        # needs, and bounded by the rung's budget: every child is signalled
        # before any is waited for, and killed with its lock removed when
        # the budget runs out.
        from fused_render import canvas_mirror as _canvas_mirror

        _canvas_mirror.shutdown(budget_s=max(0.5, budget_s - 0.5))

    def contrib_claude():
        # The contribution loop's `claude` children (a safety review, a draft,
        # the Merge with Claude resolver): registered at spawn, killed here.
        # They are plain children (no new session — that would force fork(),
        # which dies with libproj resident), so nothing but this kills them.
        from fused_render.contrib import ai as contrib_ai

        contrib_ai.stop_children()

    def udf_workers():
        # The warm per-environment UDF workers (`fused.workbench.udf()`,
        # udf/runner.py): stdin closed, then killed after a short wait.
        from fused_render.udf import runner as udf_runner

        udf_runner.shutdown()

    def sql_engine():
        # The local SQL engine's worker (sql/runner.py): stdin closed, killed
        # after a short wait, its directory removed.
        from fused_render.sql import runner as sql_runner

        sql_runner.shutdown()

    def discovery():
        from fused_render.server.app import remove_server_json

        remove_server_json()

    try:
        refuse_spawns()
    except Exception:
        logger.warning("quit: arming the spawn latches failed", exc_info=True)
    threads = []
    for name, step in (("engines", engines), ("ai", ai_workers),
                       ("terminals", terminals), ("index", index_runs),
                       ("bots", bots), ("canvas-sync", canvas_sync),
                       ("canvas-mirror", canvas_mirror),
                       ("contrib-claude", contrib_claude),
                       ("udf-workers", udf_workers),
                       ("sql-engine", sql_engine),
                       ("discovery", discovery)):
        def _run(step=step, name=name):
            try:
                step()
            except Exception:
                logger.warning("quit: stopping %s failed", name, exc_info=True)

        t = threading.Thread(target=_run, daemon=True, name=f"quit-children-{name}")
        t.start()
        threads.append((name, t))
    deadline = time.monotonic() + budget_s
    for name, t in threads:
        t.join(max(0.0, deadline - time.monotonic()))
        if t.is_alive():
            logger.warning("quit: %s did not stop within %.1fs; leaving the rest "
                           "to the process exit", name, budget_s)


def _record_clean_exit() -> None:
    """The last teardown rung (SPEC §50): one `quit` row in outages.jsonl, then
    drop this process's crash file. `crashlog.release()` has to be called here
    explicitly — quit ends in `os._exit`, which skips the `atexit` hook
    `crashlog.install` registered — and a crash file left behind is exactly
    the "did not exit cleanly" signal the diagnostics bundle reads, so a clean
    quit that failed to release it would be reported as a crash."""
    from fused_render import crashlog, health

    try:
        health.record_event("quit")
    finally:
        crashlog.release()


def quit_teardown(server, *, server_thread=None, drain_s: "float | None" = None,
                  close_duckdb=None,
                  stop_captures=None, stop_children=None,
                  apply_update=None,
                  record_exit=None, fast: bool = False) -> list[str]:
    """Run the ordered quit teardown; returns the steps attempted, in order.

    The order is the point, and each rung is a precondition of the next:

      1. "server" — stop accepting requests and drain in-flight ones, bounded by
         `drain_s`.
      1b. "children" — kill every child the server spawned (engines, AI
         workers, terminal shells, the index worker). The lifespan handlers
         that normally do this never run here (QUIT_CHILDREN_BUDGET_S), and
         children may be what the daemons below are serving.
      2. "capture" — finalise every live native recording (SPEC §45). Here and
         not in an `atexit` handler because THIS FUNCTION IS THE ONLY THING THAT
         RUNS: quit ends in `os._exit` (see the DM-9 note above), which skips
         `atexit` entirely — so a recording left to it would be a .mov with no
         `moov` atom, i.e. an unplayable file behind a row that said "done".
      3. "duckdb" — close the reader's cached DuckDB connection while Python is
         healthy and the GIL is held. Anything still alive at
         `NSApplication.terminate:` destructs without the GIL and aborts.
      3b. "update" — rename a staged in-app update into place
         (update/mac.py `apply_staged`). HERE and nowhere else: the updater
         only ever stages beside the bundle, because swapping the bundle
         under a serving process broke every open window's next lazy chunk
         load (see update/mac.py's docstring). After the server has drained
         and the children are gone nothing but this process reads from the
         bundle, and it is about to `os._exit`. Every quit surface funnels
         through this ladder — the tray, ⌘Q, logout, and the update dialog's
         Restart (`begin_relaunch`, which then respawns from the bundle this
         rung just put in place) — so "quit with an update pending" and
         "restart for the update" are the same rename. A teardown the
         watchdog cuts off before this rung leaves the staged copy where it
         is; the next boot reports it as ready to restart again.
      4. "exit-record" — record a `quit` event and release the crash file
         (`_record_clean_exit`, SPEC §50). Last, so a teardown that wedges on
         an earlier rung and gets cut off by the hard deadline leaves the
         crash file in place — that quit was NOT clean.

    Every step is best-effort and independently guarded — a failure in one must
    not skip the ones after it. The step callables are injectable for
    tests; the defaults are the real ladder.

    `fast=True` is the RELAUNCH quit: identical steps in identical order, on the
    QUIT_FAST_* budgets (the drain). A normal quit passes
    nothing and keeps every budget it always had. Budgets resolve at call time, not def time."""
    steps: list[str] = []
    if drain_s is None:
        drain_s = QUIT_FAST_SERVER_DRAIN_S if fast else QUIT_SERVER_DRAIN_S
    if close_duckdb is None:
        close_duckdb = _close_duckdb_stash
    if stop_captures is None:
        def stop_captures():
            from fused_render import capture

            capture.stop_all()
    if stop_children is None:
        stop_children = _stop_children
    if apply_update is None:
        apply_update = _apply_staged_update
    if record_exit is None:
        # Late-bound through the module so tests can patch the one function.
        def record_exit():
            _record_clean_exit()

    started = time.monotonic()
    if server is not None:
        steps.append("server")
        try:
            server.should_exit = True
            if server_thread is not None:
                # Bounded: uvicorn's graceful shutdown waits on open connections,
                # and a hung handler must not become a hung quit.
                server_thread.join(drain_s)
                if server_thread.is_alive():
                    logger.warning("server did not drain within %.1fs; "
                                   "continuing teardown", drain_s)
        except Exception:
            logger.warning("stopping the server on quit failed", exc_info=True)
    for name, step in (("children", stop_children), ("capture", stop_captures),
                       ("duckdb", close_duckdb), ("update", apply_update),
                       ("exit-record", record_exit)):
        steps.append(name)
        try:
            step()
        except Exception:
            logger.warning("quit teardown step %r failed", name, exc_info=True)
    logger.info("quit teardown finished in %.1fs (steps: %s)",
                time.monotonic() - started, ", ".join(steps))
    return steps


def _apply_staged_update() -> None:
    """The "update" rung's default: apply whatever update/mac.py staged
    beside the bundle this process runs from. A no-op unpackaged (no bundle)
    and when nothing newer is staged. Imported lazily — like every other
    rung — and safe to: the bundle has not moved under this process, which
    is the whole point of staging."""
    bundle = bundle_path()
    if bundle is None:
        return
    from fused_render.update import mac as mac_update

    # A DMG install still under the pre-rename name (`FusedRender.app`)
    # moves to `Fused Render.app` with this update. Only when the install
    # method is already known to be "dmg": a Homebrew install keeps the path
    # its receipt names (the cask's own upgrade moves it), and an unknown
    # one would mean running brew on the quit path to find out.
    manager = mac_update.manager()
    method = manager.known_method() if manager is not None else None
    mac_update.apply_staged(bundle, rename_legacy=method == "dmg")


def start_quit(server, *, terminate, server_thread=None, teardown=None,
               deadline_s: "float | None" = None,
               fast: bool = False) -> threading.Thread:
    """Begin quitting WITHOUT blocking the caller, and terminate when done.

    Called from a menu-item action, i.e. on the AppKit main thread with the run
    loop blocked for as long as we stay in it — so every blocking step (the
    children reap) runs on a
    worker and this returns immediately. `terminate` is then called from the
    watchdog thread once teardown finishes OR `deadline_s` elapses, whichever
    comes first: teardown gets a real, bounded chance to complete, and a wedged
    step still cannot leave an app that refuses to quit. Exactly one call to
    `terminate` either way — only the watchdog ever calls it.

    `fast=True` (a relaunch quit) runs the teardown on the QUIT_FAST_* budgets and
    under QUIT_FAST_HARD_DEADLINE_S; the default is today's behaviour exactly.

    Returns the watchdog thread (tests join it; nothing in the app does — the
    process is gone by then)."""
    if deadline_s is None:
        deadline_s = QUIT_FAST_HARD_DEADLINE_S if fast else QUIT_HARD_DEADLINE_S
    if teardown is None:
        def teardown():
            if fast:
                quit_teardown(server, server_thread=server_thread, fast=True)
            else:
                quit_teardown(server, server_thread=server_thread)

    done = threading.Event()

    def _teardown() -> None:
        try:
            teardown()
        except Exception:
            logger.warning("quit teardown failed", exc_info=True)
        finally:
            done.set()

    threading.Thread(target=_teardown, daemon=True, name="quit-teardown").start()

    def _terminate_when_done() -> None:
        if not done.wait(deadline_s):
            logger.warning("quit teardown exceeded %.1fs; terminating anyway",
                           deadline_s)
        terminate()

    watchdog = threading.Thread(target=_terminate_when_done, daemon=True,
                                name="quit-terminate")
    watchdog.start()
    return watchdog


# Guards the quit bookkeeping on `state` — the lazy `quit_ready` event and
# begin_quit's check-then-set of `quitting`. NOT because the surfaces are exotic:
# the tray item and the delegate hook are both AppKit callbacks on the main thread,
# but `_bootstrap_server`'s readiness-failure abort calls the same quit action from
# the BOOTSTRAP thread, so a Dock/⌘Q quit can genuinely interleave with it. Unlocked,
# both callers saw `quitting` False and ran two teardowns (the
# second raising "did not exit"), and two lazily-created events meant one surface
# waiting on a signal the other never set — an app AppKit never gets a reply from.
_quit_lock = threading.Lock()


def _quit_ready_event(state: dict) -> threading.Event:
    """The one "teardown is finished (or its deadline fired) — dying is now
    correct" signal, shared by every quit surface. Lazily created on `state` so a
    surface that arrives while another's teardown is mid-flight observes the SAME
    event instead of inventing a second answer.

    Callers already holding `_quit_lock` must use `_quit_ready_event_locked`."""
    with _quit_lock:
        return _quit_ready_event_locked(state)


def _quit_ready_event_locked(state: dict) -> threading.Event:
    event = state.get("quit_ready")
    if event is None:
        event = state["quit_ready"] = threading.Event()
    return event


def begin_quit(state: dict, *, terminate=None, start=None,
               remove_pidfile=None, on_claim=None, surface: str = "menu",
               fast: bool = False) -> bool:
    """Start THE teardown unless one is already running; True if this call
    started it.

    Every quit surface funnels through here — the tray menu item, the popover's
    `quitApp_`, and AppKit's own `terminate:` (Dock menu Quit, ⌘Q,
    logout/restart) — because they must converge on ONE teardown: the app stays
    alive and clickable while it runs, so a second Quit from any surface has to
    join the one in flight rather than race a second teardown against it.

    `terminate` (optional) runs after `state["quit_ready"]` is set, so a surface
    that owes AppKit an action at the end can hang it there while every surface
    still observes the same event. The pidfile is removed on the calling (main)
    thread: it costs microseconds, and a relaunch during a slow teardown must not
    find this dying instance and hand the user a browser tab on a closing
    server.

    `on_claim` (optional) runs INSIDE the claim — after the pidfile is gone,
    before the teardown is started — for work that must be finished before this
    process can die. That ordering has to be enforced here now: since D357 the
    quit ends in `os._exit` on the watchdog thread with no main-thread hop, so
    "after begin_quit returns" is no longer safely before the exit. An instance
    with nothing to tear down and a server that drains on its first poll can complete
    the whole teardown and exit while the caller is still executing its next
    statement — which for `begin_relaunch` is the `Popen` that parks its
    successor (a fork+exec of a large process under `start_new_session`), i.e.
    the app quits and nothing comes back. The old
    `AppHelper.callAfter(rumps.quit_application)` made that impossible by
    construction, and this hook is what replaces that guarantee.

    `fast` marks a RELAUNCH quit (begin_relaunch): the teardown runs on the tighter
    QUIT_FAST_* budgets. It reaches `start` only when True, so a `start` written
    before the flag existed keeps working for every normal quit."""
    if start is None:
        start = start_quit
    if remove_pidfile is None:
        remove_pidfile = _remove_pidfile
    # One critical section for the event and the flag: claiming the teardown has to
    # be atomic against another surface doing the same (see _quit_lock). The lock is
    # released before `start`, which spawns threads — nothing under it blocks.
    with _quit_lock:
        ready = _quit_ready_event_locked(state)
        if state.get("quitting"):
            logger.info("quit already in progress; joining it (via %s)", surface)
            return False
        state["quitting"] = True
    # THE press, timestamped. Until this line the log showed only how long the
    # teardown took, never when it was asked for — so a field report of "quit
    # took two minutes" could not be split into press-to-teardown (the restart
    # dialog's own wait) and teardown-to-exit.
    state["pressed_at"] = time.monotonic()
    logger.info("quit requested via %s (pid %s)", surface, os.getpid())
    remove_pidfile()
    if on_claim is not None:
        try:
            on_claim()
        except Exception:
            # Best-effort like the teardown steps, and for a sharper reason: a
            # quit that is CLAIMED but never torn down is the worst state
            # available — quit_ready is never set, so every later surface waits
            # out its backstop before the app can die at all.
            logger.warning("quit: the on-claim hook failed", exc_info=True)

    def _finished() -> None:
        # Set BEFORE the surface's own action, because that action is typically
        # what re-enters AppKit's terminate: — and the delegate hook reads this
        # event to answer NSTerminateNow instead of waiting on a teardown that
        # has already finished.
        ready.set()
        if terminate is not None:
            terminate()

    extra = {"fast": True} if fast else {}
    start(state.get("server"), terminate=_finished,
          server_thread=state.get("server_thread"), **extra)
    return True


def bundle_path() -> str | None:
    """The .app bundle root when running packaged, None otherwise.

    sys.executable is …/<app_name><branch_suffix>.app/Contents/MacOS/python
    under py2app (Fused Render.app)
    (same anatomy fusedcli.setup_cli_hint and installed.installed_version
    rely on).
    """
    if getattr(sys, "frozen", None) != "macosx_app":
        return None
    contents = os.path.dirname(os.path.dirname(os.path.abspath(sys.executable)))
    return os.path.dirname(contents)


# How long `_bootstrap_server` gives its own server to answer the desktop probe
# before it gives up — and, because `_write_pidfile` runs AFTER that wait, the
# ceiling on how late a perfectly healthy successor's pidfile can appear. Named
# rather than spelled at the call site because the relauncher below has to be
# sized against it: a relauncher that gives up first would "retry" a launch
# that was still booting (bugbot, PR #1214).
#
# 60 s, not the 15 s it was (INCIDENT 2026-10-13): a quiet boot of the signed
# bundle is ~9 s, and every startup handler (server/app.py `_lifespan`) runs
# before uvicorn answers the probe — the tasks warm, the engine warm-up, the
# bots takeover, the index scan all compete for one GIL. On a busy Mac (an
# update's restart with the old instance still tearing down, a build, a test
# run, Spotlight after an OS update) that stretched past 15 s six times in a
# row and the app quit itself each time with nothing on screen: measured 15.4 s
# and 15.7 s on the two launches that DID make it. The cutoff exists to catch a
# server that will never answer (a bind error, a crashed thread), and for that
# a minute loses nothing; a healthy-but-slow boot is the case it must not kill.
SERVER_READY_TIMEOUT_S = 60.0

def _load_words() -> str:
    """`os.getloadavg()` as "1.2/3.4/5.6", or "?" where it is unavailable — one
    glance at the timeout line tells a busy Mac from a broken server."""
    try:
        return "/".join(f"{x:.1f}" for x in os.getloadavg())
    except (AttributeError, OSError):
        return "?"


# The relauncher's poll cadence while it waits for this process to die. Every
# tick of it is dead time between "the old windows vanish" and "the new ones
# appear", so it is 50 ms (a `kill -0` + a sleep, 20 forks a second for a few
# seconds) rather than the 0.2 s it was. Also the cadence of its
# watch for the successor afterwards.
RELAUNCH_POLL_S = 0.05

# How long the relauncher waits AFTER our pid disappears before it asks
# LaunchServices for a new instance. The pid going away is not the same event as
# LaunchServices letting go of the app: for a moment the dead instance is still
# the registered owner of the bundle, and `open -a` in that window is delivered
# to a process that is already gone — it exits 0 having done nothing at all,
# which is exactly the silent failure this file could not diagnose (real-app test
# of PR #1214: teardown finished, no successor, no crash report, `open` by hand
# 20 s later worked first time).
RELAUNCH_SETTLE_S = 1.0

# How long a VISIBLY ALIVE successor is given to produce its pidfile before the
# relauncher stops expecting one. Strictly longer than SERVER_READY_TIMEOUT_S,
# and that is the point: `_bootstrap_server` waits up to that ceiling for its own
# server and only then calls `_write_pidfile`, so a slow-but-perfectly-healthy
# launch has no pidfile for up to a minute after it starts — plus the seconds a
# cold start of a signed bundle takes before any Python runs.
RELAUNCH_BOOT_WAIT_S = SERVER_READY_TIMEOUT_S + 15.0

# How long after an ask before the relauncher checks whether ANYTHING started at
# all. Much shorter than the boot wait above, and for a different question: "is
# the app running" is answerable within a second or two of `open` (the process
# execs long before it has a server), where "has it finished booting" is not.
# Keeping the two apart is what lets a genuinely silent `open` be retried
# promptly without ever mistaking a booting successor for a failed launch.
RELAUNCH_RETRY_AFTER_S = 5.0

# The relauncher's overall deadline, COUNTED FROM ITS OWN START — which is the
# press, not the pid's death: it is spawned by `begin_quit`'s `on_claim`, at the
# very start of the teardown. That distinction is load-bearing. The teardown may
# take up to QUIT_HARD_DEADLINE_S (39 s; a relaunch quit runs the tighter
# QUIT_FAST_HARD_DEADLINE_S, so this is a conservative cap), so a deadline counted from the pid's
# death could still be running long after the page gave up at RESTART_GIVE_UP_MS
# (120 s, frontend/src/platform/lib/restart-flow.ts) and told the user the app
# is not running. Counted from the press it is under that cap whatever the
# teardown does (bugbot, PR #1214).
#
# Sized from the pieces, not spelled: a relaunch quit's teardown, then a
# successor that may legitimately take the whole SERVER_READY_TIMEOUT_S before
# it writes its pidfile, then a margin. A deadline shorter than that sum (the
# 50 s it was, against a 60 s readiness cutoff) has the relauncher log "giving
# up: the app did not come back" over a successor that is still booting fine.
# Must stay under RESTART_GIVE_UP_MS (tests/test_app_relaunch.py pins both).
RELAUNCH_DEADLINE_S = QUIT_FAST_HARD_DEADLINE_S + SERVER_READY_TIMEOUT_S + 10.0

# How many times it asks, the first ask included.
RELAUNCH_OPEN_TRIES = 3

# Where a relaunching instance writes down its open native windows for the
# successor (fused_render/relaunch_windows.py). Beside PIDFILE: branch-scoped
# like it, so a dev branch's restart never feeds another branch's app.
RELAUNCH_WINDOWS_FILE = os.path.join(APP_SUPPORT_DIR, "relaunch-windows.json")

# How old a snapshot may be and still be replayed. Twice the relauncher's own
# deadline: the successor writes nothing until it is serving, and the longest a
# healthy restart takes end to end is that deadline — past it the file is a
# leftover (a restart that never came back), and replaying it into some later,
# unrelated launch would be a surprise.
RELAUNCH_SNAPSHOT_MAX_AGE_S = 2 * RELAUNCH_DEADLINE_S

# "Continue where you left off" (SPEC §56 WS-57, D1593): the workspace host
# windows, SAVED AS YOU GO — on every host window's address change (debounced,
# SESSION_SAVE_DELAY_S) and every window close, and at quit — and reopened by
# the next launch in place of the Home window (a document or deep-link launch
# too, the link opening on top). A host's URL IS its whole strip (`_tabs`,
# `_pinned`, the active tab), and a host mounts only its active tab's frame
# (WorkspaceHost TM-5), so every other tab comes back in the strip and loads
# when first clicked. No age limit — yesterday's tabs are the point. Read
# without consuming it (the next save overwrites it), so a crash, a
# force-quit or a SIGKILL brings the last windows back; and never written
# empty, so closing every window (or quitting with none) brings back the last
# one closed (relaunch_windows `write_session`).
LAST_SESSION_FILE = os.path.join(APP_SUPPORT_DIR, "last-session-windows.json")
#: Written before a launch restores the session (counting the restores in a
#: row that never stood), removed once it has stood SESSION_SURVIVE_S (or at
#: quit): after MAX_FAILED_RESTORES in a row a launch skips the restore and
#: keeps its windows in Reopen Closed Window (relaunch_windows
#: `failed_restores`, `park_skipped_session`).
RESTORING_MARKER = os.path.join(APP_SUPPORT_DIR, "restoring-session")
SESSION_SURVIVE_S = 30.0
#: How long a window's address must stand still before the session is saved:
#: a tab switch writes the URL several times in a burst.
SESSION_SAVE_DELAY_S = 1.0

#: Fallback for where the menu-bar icon is seeded the first time the app
#: launches, in points from the right edge of the screen (see the autosave-name
#: block in main()). Used only when Control Center's own defaults hold no item
#: positions to derive from; wide enough to clear a stock cluster (Wi-Fi,
#: Sound, Battery, Focus, Control Center). The user's ⌘-drag overrides it.
STATUS_ITEM_FALLBACK_POSITION_PT = 480.0

#: Gap left between the leftmost macOS item and ours when deriving the seed:
#: about one status item's width, so a tie or rounding never sorts us inside
#: the system cluster.
STATUS_ITEM_GAP_PT = 48.0

#: The seed PR #1609 wrote: 1 pt from the edge, which sorts the item RIGHT of
#: Wi-Fi/Battery/Sound (they sit at 150-450 pt). A ⌘-drag never lands on
#: exactly this value, so finding it means "never placed by the user": re-seed.
STATUS_ITEM_LEGACY_SEED_PT = 1.0


def bundle_executable(bundle: str) -> str:
    """The bundle's MAIN binary name — `CFBundleExecutable`, e.g. FusedRender.

    Not "anything under Contents/MacOS": the bundle also ships
    `Contents/MacOS/python` (the packaged interpreter every engine run, index
    worker and helper execs — see engine.py) and `Contents/MacOS/fused-apple-ai`.
    Those are the app's CHILDREN, and `os._exit` REPARENTS children rather than
    killing them, so a leftover one outlives the quit — which is why the liveness
    probe has to name the app itself. A probe that matched the directory would
    read a stranded helper as "the successor is booting", refuse to escalate, and
    leave the user with no app at all (bugbot, PR #1214).

    Falls back to the conventional name: a bundle whose Info.plist cannot be read
    is one the relauncher is about to `open` anyway, and a probe that is slightly
    wrong is better than one that matches everything.
    """
    try:
        with open(posixpath.join(bundle, "Contents", "Info.plist"), "rb") as f:
            name = plistlib.load(f).get("CFBundleExecutable")
        if isinstance(name, str) and name:
            return name
    except (OSError, plistlib.InvalidFileException):
        pass
    return _flavor.app_name()


def relauncher_log_path(pid: int) -> str:
    """Where the relauncher writes its own timeline.

    Beside the app's own `fused-render-<pid>.log`, named for the pid it is
    watching, so `ls -t` in the log dir puts the two next to each other: the app
    log ends with "quit teardown finished" and this one says what happened next.
    A separate file because the process that would have written those lines into
    the app log is the one that just exited — a relauncher that logs nowhere is
    precisely why "the app never came back" was undiagnosable the first time.
    """
    return os.path.join(log_dir(), f"fused-render-relaunch-{int(pid)}.log")


# The "is a successor already running?" test, as a shell fragment that exits 0
# when one is. `pgrep -f` sees the successor from the instant it execs, long
# before it has a server — let alone the pidfile, which `_bootstrap_server`
# writes only after `wait_until_ready`. The `grep -v` is not optional: this
# shell's OWN command line carries the bundle path, so `pgrep -f` matches it too
# and an unfiltered probe would report "alive" forever, on every run, and never
# escalate.
#
# Its own constant so a test can swap in a probe it controls and assert the RULE
# (never `-n` over a live process) without depending on the host's `pgrep`
# semantics — which differ on Linux, where CI runs the string-level tests.
ALIVE_PROBE = '/usr/bin/pgrep -f "^$exe" >/dev/null 2>&1'


def spawn_relauncher(bundle: str, pid: int, *, popen=subprocess.Popen,
                     log=None, pidfile=None, opener="/usr/bin/open",
                     alive_probe=None):
    """Detached shell child that waits for `pid` to exit, then `open`s the
    bundle — and keeps watching until a successor actually answers.

    A dying app cannot start its own successor — `open` on a bundle that is
    still running only foregrounds it — so the wait has to happen in a process
    that survives us: its own session, no inherited pipes.

    The poll loop has no timeout of its own: the pid it waits on is guaranteed
    to die within QUIT_FAST_HARD_DEADLINE_S (the relaunch quit's watchdog
    terminates the app past it, teardown finished or not), so a bounded wait here would only
    duplicate that guarantee.

    IT VERIFIES, RATHER THAN HOPING. `open` exits 0 for "I handed the URL to
    something", which includes handing it to the instance that is in the middle
    of disappearing — so its exit code says nothing about whether the app came
    back. The successor's PIDFILE is the signal that does: `begin_quit` removes
    it before this shell is ever spawned (the removal is ordered ahead of the
    `on_claim` hook, deliberately), so the file existing again can only mean a
    new instance booted.

    AND IT NEVER ASKS TWICE OVER A LIVE PROCESS. The pidfile is a LATE signal —
    `_bootstrap_server` writes it only after `wait_until_ready`, up to
    SERVER_READY_TIMEOUT_S after the process started — so "no pidfile yet" and
    "the launch failed" are not the same statement, and treating them as one is
    how a retry with `-n` would fork a second copy onto a port the first is
    still claiming (bugbot, PR #1214). Two things keep them apart: the boot wait
    is strictly longer than that ceiling, and before any retry the shell asks
    `pgrep` whether ANY process is running out of this bundle — an EARLY signal,
    true from the moment the successor execs. While one is alive the answer is
    always "keep waiting", never "ask again", and `-n` is reachable only when
    nothing at all is running for this bundle.
    """
    if log is None:
        log = relauncher_log_path(pid)
    if pidfile is None:
        pidfile = PIDFILE
    if alive_probe is None:
        alive_probe = ALIVE_PROBE
    # Paths go through variables rather than being spliced into every command:
    # `shlex.quote` makes each one safe as an argument, and a single assignment
    # keeps a path containing a quote or a `$` from having to be re-escaped for
    # the log messages as well as for `open`.
    script = (
        f"bundle={shlex.quote(bundle)}; "
        f"pidfile={shlex.quote(pidfile)}; "
        f"log={shlex.quote(log)}; "
        f"opener={shlex.quote(opener)}; "
        # `bundle` is always a macOS bundle path (forward slashes).
        f"exe={shlex.quote(posixpath.join(bundle, 'Contents', 'MacOS', bundle_executable(bundle)))}; "
        # THE CLOCK STARTS HERE, not when the pid dies. This shell is spawned by
        # `begin_quit`'s `on_claim`, at the very start of the teardown, so its
        # own start is the press — and the teardown may take up to
        # QUIT_HARD_DEADLINE_S, which a deadline counted from the pid's death
        # would add on top of its own budget and blow straight through the page's
        # cap.
        "t0=$(/bin/date +%s); "
        'say() { printf "%s relauncher[%s] %s\\n" '
        '"$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ)" "$$" "$1" >>"$log" 2>/dev/null; }; '
        # ANY process running as the app ITSELF — see ALIVE_PROBE and
        # `bundle_executable`. A shell FRAGMENT, not an argument, so it is
        # spliced rather than quoted; the only caller that passes one is a test.
        f"alive() {{ {alive_probe}; }}; "
        f'say "parked on pid {int(pid)}; bundle=$bundle"; '
        f"while /bin/kill -0 {int(pid)} 2>/dev/null; do /bin/sleep {RELAUNCH_POLL_S}; done; "
        f'say "pid {int(pid)} has exited"; '
        f"/bin/sleep {RELAUNCH_SETTLE_S}; "
        # The quit's "update" rung may have moved the bundle from its
        # pre-rename name (update/mac.py `_rename_legacy_bundle`): open it
        # where it is now. Same executable name, new folder.
        + _relaunch_renamed_fragment(bundle) +
        # `open -a <bundle> <scheme>://launch`, not a plain `open <bundle>`:
        # a plain open is a normal launch, which boots onto a fresh home tab and
        # steals focus from the page that asked for the restart. Delivering the
        # launch action instead makes the successor's handler set state["docs"]
        # and open nothing (D128); -a pins WHICH copy launches, so the deep link
        # can't resolve to some other registered install.
        f'"$opener" -a "$bundle" "{_flavor.scheme()}://launch"; rc=$?; '
        'say "open attempt 1 exited $rc"; '
        f"try=1; next=$(( $(/bin/date +%s) + {int(RELAUNCH_RETRY_AFTER_S)} )); "
        "while :; do "
        'if [ -f "$pidfile" ]; then '
        'say "successor is up after attempt $try"; exit 0; fi; '
        "now=$(/bin/date +%s); left=$(( t0 + "
        f"{int(RELAUNCH_DEADLINE_S)} - now )); "
        'if [ "$left" -le 0 ]; then break; fi; '
        'if [ "$now" -ge "$next" ]; then '
        "if alive; then "
        'say "no pidfile yet, but the app is running — still booting, not asking again"; '
        f'next=$(( now + {int(RELAUNCH_RETRY_AFTER_S)} )); '
        # A retry needs room to be WORTH anything: enough of the deadline left to
        # see whether the new ask started anything at all. No try is ever issued
        # on the deadline tick.
        f'elif [ "$try" -lt {RELAUNCH_OPEN_TRIES} ] && [ "$left" -ge {int(RELAUNCH_RETRY_AFTER_S)} ]; then '
        "try=$((try + 1)); "
        # `-n` ONLY here: nothing is running as the app, so forcing a new instance
        # cannot produce a second server racing the first.
        f'"$opener" -n -a "$bundle" "{_flavor.scheme()}://launch"; rc=$?; '
        'say "open attempt $try (-n, nothing was running) exited $rc"; '
        f'next=$(( now + {int(RELAUNCH_RETRY_AFTER_S)} )); '
        "else "
        'say "no successor and nothing running; no room for another ask"; '
        f'next=$(( now + {int(RELAUNCH_RETRY_AFTER_S)} )); '
        "fi; fi; "
        f"/bin/sleep {RELAUNCH_POLL_S}; "
        "done; "
        'say "giving up: the app did not come back"; '
        "exit 1"
    )
    return popen(
        ["/bin/sh", "-c", script],
        start_new_session=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def _relaunch_renamed_fragment(bundle: str) -> str:
    """Shell that repoints `bundle`/`exe` at the renamed bundle when the
    given one is gone and the renamed one exists; "" when `bundle` is not
    under a legacy name (nothing can move it)."""
    try:
        from fused_render.update.mac import renamed_bundle_path

        renamed = renamed_bundle_path(bundle)
    except Exception:  # noqa: BLE001 - the relaunch must not fail over this
        logger.debug("could not work out the renamed bundle path", exc_info=True)
        renamed = None
    if renamed is None:
        return ""
    exe = posixpath.join(renamed, "Contents", "MacOS", bundle_executable(bundle))
    return (
        f'if [ ! -d "$bundle" ] && [ -d {shlex.quote(renamed)} ]; then '
        f"bundle={shlex.quote(renamed)}; exe={shlex.quote(exe)}; "
        'say "bundle moved to $bundle"; fi; '
    )


def _spawn_relauncher_logged(bundle: str, pid: int):
    """`spawn_relauncher` plus the one line that says it happened.

    The first cut logged NOTHING here, which is why a restart that quit cleanly
    and never came back could not be told apart from one where the spawn never
    ran at all (real-app test of PR #1214). One line, naming the child's pid, the
    bundle it will open and the file it writes to, is the difference between a
    guess and a diagnosis.
    """
    log = relauncher_log_path(pid)
    child = spawn_relauncher(bundle, pid, log=log)
    logger.info("relauncher parked: pid %s watching pid %s, bundle %s, log %s",
                getattr(child, "pid", "?"), pid, bundle, log)
    return child


def begin_relaunch(*, quit_action, bundle=None, spawn=None,
                   running=None, installed=None, same_version=False,
                   fda_granted=None, stale=None) -> bool:
    """<scheme>://relaunch: quit through the normal teardown and park a
    relauncher on our pid. True if the relaunch was started.

    Acts ONLY when this process is provably stale — the disk version is known
    and differs from the running one. The OS may LAUNCH a fresh instance just
    to deliver this link (app not running, or a second click landing after the
    old pid died): that instance IS the disk version, and quitting it to boot
    itself again would be a pointless extra cycle that can even race a second
    instance past the pidfile begin_quit already removed.

    Also no-ops when unpackaged (no bundle to respawn — the app keeps running)
    and when a quit is already in flight — respawning an app the user is
    quitting would be worse than ignoring the link. The in-flight case rides
    `quit_action`'s return (begin_quit's claim bool) rather than reading
    state["quitting"] here: that flag's check-then-set is only atomic under
    _quit_lock, and begin_quit already owns that critical section.

    The spawn is handed to the quit as its `on_claim` hook rather than run after
    it returns, and that is load-bearing, not tidiness: since D357 the quit ends
    in `os._exit` off a watchdog thread, so an instance with nothing to tear down
    can be dead before a statement after `quit_action()` finishes — and a
    relauncher that was never spawned means the app quits with no successor.
    "The teardown drains for seconds" used to make this safe by accident; the
    hook makes it safe by construction.

    `same_version=True` (<scheme>://relaunch?reason=fda) swaps the
    staleness check for a different "am I the one who needs replacing" test:
    a Full Disk Access grant applies to the next process, so respawning the
    very same version is the whole point — but ONLY while THIS process still
    lacks the grant. (If an update happens to be staged, the quit's "update"
    rung applies it on the way out like any other quit, and the successor is
    the newer version; the grant reaches it all the same.) The same fresh-instance hazard applies here: the OS may
    launch a new instance just to deliver the link (a second click after the
    old pid died, or a cold start), and that instance already has the grant
    and reads fine — quitting it would re-run the pidfile race the version
    guard exists to avoid. `fda_granted` is the in-process probe
    (shell/fda.py granted()), injectable for tests. The bundle check and the
    quit-in-flight check still apply.

    `stale` (with `same_version`) replaces the Full Disk Access test with
    another "does THIS process need replacing" probe: <scheme>://relaunch?
    reason=browser passes `browser_profiles.waiting_for_restart` (D1749), so a
    fresh instance the OS launched to deliver the link, which already has
    profiles live, does not quit itself again."""
    if bundle is None:
        bundle = bundle_path()
    if bundle is None:
        logger.info("relaunch deep link ignored: not running from a bundle")
        return False
    if same_version and stale is not None:
        if not stale():
            logger.info("relaunch deep link ignored: this process needs no restart")
            return False
        if spawn is None:
            spawn = _spawn_relauncher_logged
        if not quit_action(on_claim=lambda: spawn(bundle, os.getpid())):
            logger.info("relaunch deep link ignored: quit already in progress")
            return False
        return True
    if same_version:
        if fda_granted is None:
            from fused_render.shell import fda as shell_fda

            fda_granted = shell_fda.granted
        if fda_granted() is not False:
            logger.info("fda relaunch deep link ignored: this process already "
                        "reads fine — nothing a relaunch would change")
            return False
        if spawn is None:
            spawn = _spawn_relauncher_logged
        if not quit_action(on_claim=lambda: spawn(bundle, os.getpid())):
            logger.info("relaunch deep link ignored: quit already in progress")
            return False
        return True
    if running is None:
        from fused_render import __version__ as running
    if installed is None:
        from fused_render.installed import installed_version

        installed = installed_version()
    if installed is None or installed == running:
        logger.info("relaunch deep link ignored: running %s, disk %s — nothing to swap",
                    running, installed)
        return False
    if spawn is None:
        spawn = _spawn_relauncher_logged
    if not quit_action(on_claim=lambda: spawn(bundle, os.getpid())):
        logger.info("relaunch deep link ignored: quit already in progress")
        return False
    return True


def make_windows_quit(begin, *, state: dict, close_windows, snapshot, discard):
    """The quit action `main()` hands every surface.

    An ordinary quit (menu, popover; the AppKit hook closes its own) closes the
    windows first, then runs the ordered teardown (`begin` — `make_quit_action`'s).

    A RELAUNCH is the one caller that passes `on_claim`, and it does NOT close
    the windows: they stay up, showing the frontend's RestartOverlay, until
    `os._exit` takes them with the process. The user keeps a visible app for the
    whole teardown and the successor reopens the same pages (see
    `reopen_windows_early`). Why not closing them is safe, where the ordinary
    quit closes them FIRST so every WKWebView deallocs before the server drains:
    that ordering exists so a page is not left talking to a dying server and so
    nothing is mid-teardown when AppKit's own `exit()` runs its destructors. A
    relaunch has neither concern — the overlay is the intended answer to a
    page whose server goes away, and the process ends in `hard_exit`
    (`os._exit`), which runs no destructor of any kind; WebKit's web-content and
    networking processes are XPC children that die with their UI process. A
    close at the end would only add a main-thread hop and a dealloc of views
    about to be unmapped anyway.

    What closing used to do for free is saving each window's frame
    (`_Window.teardown`), so the relaunch saves them itself (inside `snapshot`)
    before the teardown starts. The snapshot is still recorded first, from the
    live windows, and withdrawn if the claim is refused. A quit already in
    flight has closed the windows itself, so a snapshot then would be empty and
    would erase a good one — skipped."""
    def _do_quit(on_claim=None) -> bool:
        wrote = False
        relaunch = on_claim is not None
        if relaunch and not state.get("quitting"):
            try:
                wrote = bool(snapshot())
            except Exception:
                logger.warning("could not record the open windows", exc_info=True)
        if not relaunch:
            close_windows()
        claimed = begin(on_claim=on_claim)
        if wrote and not claimed:
            discard()
        return claimed

    return _do_quit


def reopen_windows_early(manager, port: int, *, snapshot_file: str,
                         max_age_s: float, html: str, take=None, log=None) -> list:
    """The successor's half of a relaunch: open the predecessor's windows NOW,
    as "Restarting…" placeholders, instead of when the server is ready.

    Windows only need the AppKit run loop, not the server; the server is the
    ~5 s tail of the boot (and the part a restart is waiting on), so tying the
    windows to it left the screen empty for the whole of it. Returns
    ``[(url, window)]`` for `navigate_restored`. Empty (and the snapshot left
    unread) when there is no manager or it is switched off, so the
    browser-tab fallback at server-ready keeps working exactly as before. The
    snapshot is still one-shot and age-bounded — `take_snapshot` owns that."""
    if manager is None or not getattr(manager, "enabled", False):
        return []
    if take is None:
        take = relaunch_windows.take_snapshot
    ages: list[float] = []
    targets = take(snapshot_file, max_age_s=max_age_s, on_age=ages.append)
    restored = []
    for path in targets:
        url = f"http://127.0.0.1:{port}" + path
        try:
            win = manager.open(url, html=html)
        except Exception:
            logger.warning("could not reopen relaunch window %s", url,
                           exc_info=True)
            continue
        if win is not None:
            restored.append((url, win))
    if targets:
        (log or logger.info)(
            "relaunch timing: %d window(s) reopened as placeholders%s",
            len(restored),
            f", {ages[0]:.2f}s after the press" if ages else "")
    return restored


def navigate_restored(restored: list) -> None:
    """Server is serving: send every placeholder to the page it stands for.
    Main thread (it drives WebKit)."""
    for url, win in restored:
        try:
            win.load(url)
        except Exception:
            logger.warning("could not navigate a restored window to %s", url,
                           exc_info=True)
    if restored:
        logger.info("relaunch timing: server ready, %d restored window(s) "
                    "navigated to their pages", len(restored))


def make_quit_action(state: dict, *, terminate, start=None, remove_pidfile=None):
    """The Quit action for the two surfaces WE own — the rumps menu item and the
    popover's `quitApp_`, which receives it through the controller's actions
    dict. Module-level (not a `main()` closure) so it is testable without AppKit;
    it takes `main()`'s `state` dict because the server and its thread only exist
    once the bootstrap thread has published them."""
    def _do_quit(on_claim=None) -> bool:
        # The claim bool matters to one caller — begin_relaunch only parks a
        # relauncher behind a quit THIS call started, and hands its spawn in as
        # `on_claim` so it happens before anything can exit. The menu/popover
        # surfaces pass nothing and ignore the bool.
        # `on_claim` doubles as "this is the relaunch": only that caller gets the
        # fast teardown (QUIT_FAST_*); the menu/popover keep the full budgets.
        relaunch = on_claim is not None
        return begin_quit(state, terminate=terminate, start=start,
                          remove_pidfile=remove_pidfile, on_claim=on_claim,
                          surface="relaunch" if relaunch else "menu/popover",
                          fast=relaunch)

    return _do_quit


# AppKit's NSApplicationTerminateReply values, spelled out because AppKit is
# macOS-only and this module must import everywhere (see the module docstring).
# Verified against the real framework, and ABI-stable: NSTerminateCancel 0,
# NSTerminateNow 1, NSTerminateLater 2.
NS_TERMINATE_NOW = 1
NS_TERMINATE_LATER = 2

# Backstop on the wait for `quit_ready` in the AppKit quit thread. An app AppKit
# is still waiting on an answer from cannot be quit at all, so a teardown that
# somehow never signals must not strand it: die anyway. Past the quit deadline,
# since a teardown that hits the deadline DOES signal — so reaching this backstop
# means the teardown thread is wedged somewhere unbudgeted, and it has already
# had more than its bounded chance. A step left unfinished beats an unquittable
# app (the same trade QUIT_HARD_DEADLINE_S makes).
QUIT_APPKIT_REPLY_WAIT_S = QUIT_HARD_DEADLINE_S + 5.0


def launcher_home_action(state: dict, url: str, nsapp) -> None:
    """The launcher's Home row / <modifier>+0 (main thread): the same rule as
    the macOS Dock icon — raise the window last used (an app's own run
    window excepted), else open Home
    (`WindowManager.focus_or_open_home`; a browser tab with the windows
    off). ``nsapp`` is passed in so a test can drive this without AppKit.
    With no window manager at all (its build failed) the fallback is a
    browser tab on ``url``."""
    manager = state["windows"]
    if manager is None:
        webbrowser.open(url)
        return
    nsapp.activateIgnoringOtherApps_(True)
    manager.focus_or_open_home()


def make_appkit_terminate_hook(state: dict, *, reply, start=None,
                               remove_pidfile=None, exit_now=None):
    """`applicationShouldTerminate:` for the quit surfaces AppKit owns itself.

    The app is a REGULAR app — `scripts/setup_py2app.py` deliberately sets no
    LSUIElement (D34: Dock icon AND menu bar item) — so the Dock icon's
    right-click Quit, ⌘Q and logout/restart all go straight to
    `-[NSApplication terminate:]` and, without this hook, straight on to C
    `exit()`: no drain, no duckdb close, no children reap. Every defect
    the teardown exists to fix was fully live on those surfaces, and none of them
    passes through the tray action.

    Half of the canonical Cocoa answer applies: return NSTerminateLater so the
    teardown runs off the main thread while AppKit waits. The other half —
    `replyToApplicationShouldTerminate:`, which resumes `terminate:` and lands in
    `exit()` — is exactly the step that aborts (see `hard_exit`), and so is the
    NSTerminateNow that AppKit would act on the same way. Once dying is correct
    we therefore `exit_now` (hard_exit) instead of answering. AppKit is not owed
    a tidy shutdown: the ordered teardown has already done everything AppKit's
    termination would have given us, and more.

    `reply` survives as the LAST RESORT only, on the one path where the process
    is somehow still alive after `exit_now` returned or raised. `os._exit` cannot
    fail, so this is unreachable in practice, but an app AppKit never hears back
    from cannot be quit at all — that property is worth a two-line fallback
    rather than a comment claiming it can't happen.

    Three cases, all of which must end in the process dying exactly once:
      * teardown already finished — a second Quit after one completed: die on the
        spot, nothing to wait for (answering Later here would hang the quit).
      * a teardown in flight (a tray/popover Quit first) — do NOT start a second;
        wait for the shared event, then die. Its own end-of-teardown hard exit
        may win the race; whichever does, the other is moot.
      * nothing started yet — AppKit is the first surface: start the same
        teardown, with the hard exit as its ending.
    """
    if exit_now is None:
        exit_now = hard_exit

    def _exit() -> None:
        """Die. Guarded only so a broken exit falls through to the caller's
        fallback instead of raising into an AppKit callback or a daemon thread."""
        try:
            exit_now(0)
        except Exception:
            logger.warning("quit: the hard exit failed", exc_info=True)

    def _exit_when_ready(ready: threading.Event) -> None:
        if not ready.wait(QUIT_APPKIT_REPLY_WAIT_S):
            logger.warning("quit: teardown never signalled; exiting anyway "
                           "rather than leaving the app unquittable")
        _exit()
        # Unreachable while exit_now is os._exit-backed. If we do get here the
        # process is still alive and AppKit is still waiting on the reply we owe
        # it for the NSTerminateLater above, so give it one — a quit that aborts
        # in exit() beats an app that cannot be quit at all.
        try:
            reply(True)
        except Exception:
            logger.warning("quit: replying to AppKit failed", exc_info=True)

    def _should_terminate() -> int:
        ready = _quit_ready_event(state)
        if ready.is_set():
            # No reply is owed on this path — we never answered Later — so there
            # is no fallback to make here. The return is unreachable in the app,
            # and is the honest answer if a stubbed or broken exit hands control
            # back: NSTerminateNow is what this branch meant before the hard exit.
            _exit()
            return NS_TERMINATE_NOW
        begin_quit(state, start=start, remove_pidfile=remove_pidfile,
                   surface="appkit (Dock/⌘Q/logout)")
        threading.Thread(target=_exit_when_ready, args=(ready,), daemon=True,
                         name="quit-appkit-exit").start()
        return NS_TERMINATE_LATER

    return _should_terminate


def install_terminate_hook(delegate_class, hook) -> bool:
    """Attach `applicationShouldTerminate:` to rumps' delegate class; True on
    success.

    rumps builds ONE delegate (`rumps.rumps.NSApp`, a pyobjc NSObject subclass)
    and sets it as the NSApplication delegate in `App.run()`. It defines no
    `applicationShouldTerminate_`, so adding the method to the class is enough —
    pyobjc registers the selector automatically and resolves its real signature
    from AppKit's protocol metadata (verified: `I@:@`, an unsigned-int return, so
    returning NSTerminateLater actually reaches AppKit as 2). This is the same
    mechanism the openFiles/openURLs/reopen patches above already rely on, which
    is also why it survives a rumps upgrade: it adds a method rumps has no
    opinion about instead of wrapping one.

    Never raises (PV-8 shape): if a future rumps rejects the patch, log it and
    keep today's behavior — an app that won't launch is worse than one whose
    AppKit-initiated quit skips the teardown."""
    def applicationShouldTerminate_(self, _app):
        return hook()

    try:
        delegate_class.applicationShouldTerminate_ = applicationShouldTerminate_
    except Exception:
        logger.exception("could not install applicationShouldTerminate_; Dock/⌘Q "
                         "quits will bypass the teardown")
        return False
    return True


# D6: how often the watchdog looks at the uvicorn thread. Coarse on purpose —
# the cost of a dead server is a menu bar that does nothing, and 3 s of that
# is invisible next to the relaunch it triggers.
SERVER_WATCHDOG_INTERVAL_S = 3.0


def watch_server_thread(thread, is_quitting, on_dead, interval_s: float = SERVER_WATCHDOG_INTERVAL_S,
                        sleep=time.sleep) -> bool:
    """Block until `thread` dies or a quit starts (SPEC §50, D6).

    The uvicorn server runs on a daemon thread inside the AppKit process
    (`_start_server_thread`), and nothing watched it after readiness: if it
    died — an uncaught exception escaping `server.run`, a lifespan crash — the
    menu bar stayed up forever serving nothing, with no log line saying why.
    This loop polls `thread.is_alive()` every `interval_s` while
    `is_quitting()` is false; on a death it calls `on_dead()` exactly once and
    returns True. A quit (which drains the thread on purpose) returns False
    without calling it. `sleep` is injectable so tests run without waiting;
    nothing here touches AppKit."""
    while not is_quitting():
        if not thread.is_alive():
            # Re-check: quit_teardown joins the thread, so a quit that began
            # between the two reads is a clean stop, not a death.
            if is_quitting():
                return False
            on_dead()
            return True
        sleep(interval_s)
    return False


def _save_diagnostics_sync() -> str | None:
    from fused_render import diagnostics

    try:
        path = diagnostics.build_bundle(reveal=True)
    except Exception:
        logger.exception("saving diagnostics failed")
        return None
    logger.info("diagnostics bundle saved to %s", path)
    return path


def save_diagnostics_async() -> threading.Thread:
    """Build the diagnostics bundle (SPEC §50) off the calling thread and reveal
    it in Finder. Off-thread because `build_bundle` shells out to `log show`
    and can take up to a minute — every caller is a menu click on the AppKit
    main thread. Shared by the status-item menu, the menu-bar Dock and
    the Help menu (mac_window), which imports it lazily: importing this module
    is safe anywhere since `rumps` is only imported inside `main()`."""
    t = threading.Thread(target=_save_diagnostics_sync, daemon=True, name="save-diagnostics")
    t.start()
    return t


def _status_item_seed_position() -> float:
    """Points from the right edge that put a new status item just LEFT of
    every macOS item: the largest "NSStatusItem Preferred Position *" in
    Control Center's defaults plus one item's width, or the fallback constant
    when that domain holds no positions (a Mac where nothing was ever
    dragged, or a read that failed)."""
    try:
        from Foundation import NSUserDefaults

        cc = NSUserDefaults.alloc().initWithSuiteName_("com.apple.controlcenter")
        prefix = "NSStatusItem Preferred Position "
        values = [float(v) for k, v in cc.dictionaryRepresentation().items()
                  if str(k).startswith(prefix)]
    except Exception:
        logger.exception("reading Control Center item positions failed")
        values = []
    if not values:
        return STATUS_ITEM_FALLBACK_POSITION_PT
    return max(values) + STATUS_ITEM_GAP_PT


def _enforce_single_instance() -> tuple[int, int] | None:
    """single_instance.py at startup. Returns the live app to defer to — the
    caller opens it and exits — or None when this process is the app (any
    leftover copies already stopped). Never raises: housekeeping is not a
    reason not to launch. A lock holder that is alive but never serves is
    the one case the user is asked about (`_stalled_copy_alert`)."""
    from fused_render import health, single_instance

    try:
        outcome = single_instance.enforce(APP_SUPPORT_DIR, read_pidfile,
                                          support_base=_APP_SUPPORT_BASE,
                                          record=health.record_event)
    except Exception:  # noqa: BLE001 — housekeeping, never a reason not to launch
        # The lock dir itself is unusable (read-only, quota, a dead mount):
        # fall back to the old question — is the recorded instance alive and
        # answering? — so at least a plainly running app is not doubled.
        logger.exception("single instance: lock check failed; falling back to the pidfile")
        # A holder still booting has no pidfile yet: give it the floor budget
        # before concluding nobody is home.
        deadline = time.monotonic() + single_instance.MIN_WAIT_S
        while True:
            try:
                pid, port = read_pidfile()
                if (pid and port and single_instance.alive(pid)
                        and single_instance._probe_ok(port)):
                    return pid, port
            except Exception:  # noqa: BLE001
                logger.debug("single instance: pidfile fallback failed", exc_info=True)
                return None
            if time.monotonic() >= deadline:
                return None
            time.sleep(single_instance.POLL_S)
    if outcome.role == "primary":
        return None
    if outcome.live is not None:
        if outcome.waited_s > 2:
            logger.info("single instance: waited %.0fs for pid %s to serve",
                        outcome.waited_s, outcome.live[0])
        return outcome.live
    logger.warning("single instance: %s holds the instance lock but served nothing "
                   "in %.0fs", f"pid {outcome.holder}" if outcome.holder else "another copy",
                   outcome.waited_s)
    if not _stalled_copy_alert(outcome.holder):
        _release_crashlog()
        hard_exit(1)
        return None  # unreachable; hard_exit never returns
    # "Stop it and start". The modal may have stood for minutes: look again
    # first — the holder may have died and a fresh instance may be serving
    # by now (defer to it), or the lock may simply be free (take it). The
    # FULL budget: a successor that took the lock under the modal is a
    # booting app and gets its own 75 s from its own start, while the same
    # stalled holder gets only the floor (its `since` is long past).
    try:
        again = single_instance.enforce(APP_SUPPORT_DIR, read_pidfile,
                                        support_base=_APP_SUPPORT_BASE,
                                        record=health.record_event)
    except Exception:  # noqa: BLE001
        logger.exception("single instance: re-check after the alert failed")
        again = outcome
    if again.role == "primary":
        return None
    if again.live is not None:
        return again.live
    # Still the same stalled holder: stop it, take the lock, then clear every
    # OTHER leftover too. Trusted by the lock, as defer trusts it — a copy run
    # from the DMG or a translocated bundle holds the lock and fails an
    # executable-path check, and leaving it would start us WITHOUT the lock
    # (the leftover that parks the scheduler lease). "Same pid as the one
    # the user was asked about, still alive, still named by the record" is
    # the guard against a pid recycled under the modal.
    target = again.holder
    if target is not None and target == outcome.holder and single_instance.alive(target):
        # Identity by NAME as well as path (`canvases._is_fused_process`, the
        # force-quit rule): a translocated or DMG copy is still "FusedRender"
        # to `ps`, a pid recycled by something else is not.
        single_instance.sweep([single_instance.Rival(target, 0.0)],
                              still_rival=_is_fused_process)
    if single_instance.claim(APP_SUPPORT_DIR):
        single_instance.sweep_leftovers(record=health.record_event,
                                        support_base=_APP_SUPPORT_BASE)
        return None
    # The holder would not die (a process stuck in the kernel keeps its
    # flock). Starting without the lock beats not starting — the old code
    # started here too — but say so: scheduled tasks may wait behind it.
    logger.error("single instance: could not take the instance lock after stopping %s; "
                 "starting WITHOUT it — scheduled tasks may wait behind that process",
                 target)
    _notice_alert("Fused Render started, but another copy is still running",
                  f"Process {target or 'unknown'} could not be stopped. Fused Render will "
                  "work, but scheduled tasks may not start until that process is gone. "
                  "Quit it from Activity Monitor or restart your Mac.")
    return None


def _is_fused_process(pid: int) -> bool:
    try:
        from fused_render import canvases

        return bool(canvases._is_fused_process(pid))
    except Exception:  # noqa: BLE001 — unknowable means "not ours to signal"
        return False


#: How long the stalled-copy alert waits for an answer before it counts as
#: Quit. Launches can pile up behind an unanswered modal (each later launch
#: defers to the same stalled holder and asks the same question).
STALLED_ALERT_TIMEOUT_S = 10 * 60.0


def _release_crashlog() -> None:
    try:
        from fused_render.crashlog import release

        release()
    except Exception:  # noqa: BLE001
        pass


def _stalled_copy_alert(pid: int | None) -> bool:
    """One modal: a copy of Fused Render holds the instance lock but is not
    serving. True when the user chose to stop it and start this one; False
    for Quit, for no answer within `STALLED_ALERT_TIMEOUT_S`, and on any
    platform without AppKit (where the WARNING in the log is the whole of
    it). Runs before rumps owns the run loop, so the shared application is
    created and activated here first — a modal under an unactivated
    accessory app would sit behind every window."""
    if sys.platform != "darwin":
        return False
    try:
        from AppKit import (NSAlert, NSAlertFirstButtonReturn, NSApplication,
                            NSApplicationActivationPolicyAccessory)

        app = NSApplication.sharedApplication()
        app.setActivationPolicy_(NSApplicationActivationPolicyAccessory)
        app.activateIgnoringOtherApps_(True)
        alert = NSAlert.alloc().init()
        alert.setMessageText_("Fused Render is already running, but not responding")
        who = f"process {pid}" if pid else "another copy"
        alert.setInformativeText_(
            f"An earlier copy of Fused Render ({who}) is still running and did not "
            "start serving. Stop it and start this one? Scheduled tasks cannot run "
            "while it stays.")
        alert.addButtonWithTitle_("Stop it and start")
        alert.addButtonWithTitle_("Quit")
        # `abortModal` is the one modal-ending call AppKit allows from a
        # secondary thread; the timer fires only if nobody answered.
        timer = threading.Timer(STALLED_ALERT_TIMEOUT_S, app.abortModal)
        timer.daemon = True
        timer.start()
        try:
            answer = alert.runModal()
        finally:
            timer.cancel()
        if answer == NSAlertFirstButtonReturn:
            return True
        if answer != NSAlertFirstButtonReturn + 1:
            logger.warning("single instance: alert returned %r (timeout or abort); "
                           "treating as Quit", answer)
        return False
    except Exception:  # noqa: BLE001 — no AppKit, no alert; the log has it
        logger.warning("single instance: could not show the stalled-copy alert for %s",
                       pid, exc_info=True)
        return False


def _notice_alert(title: str, text: str) -> None:
    """One OK-only modal, macOS only; silent elsewhere (the log has it)."""
    if sys.platform != "darwin":
        return
    try:
        from AppKit import NSAlert, NSApplication

        NSApplication.sharedApplication().activateIgnoringOtherApps_(True)
        alert = NSAlert.alloc().init()
        alert.setMessageText_(title)
        alert.setInformativeText_(text)
        alert.addButtonWithTitle_("OK")
        alert.runModal()
    except Exception:  # noqa: BLE001
        logger.warning("single instance: could not show notice %r", title, exc_info=True)


def main() -> None:
    os.makedirs(APP_SUPPORT_DIR, exist_ok=True)
    setup_logging()  # first: everything after this can crash-report to the file
    # Crash hooks (SPEC §50, D4): faulthandler on a dedicated crash file plus
    # sys/threading excepthooks into the log. Guarded — a diagnostics aid must
    # never be the reason the app fails to launch.
    try:
        from fused_render.crashlog import install as _install_crashlog

        _install_crashlog("app")
    except Exception:
        logger.exception("crash log install failed")
    from fused_render.health import boot_id

    # The boot id joins this line to /api/health, server.json and
    # outages.jsonl rows (health.py docstring, D1).
    logger.info("app starting (pid %s, boot %s)", os.getpid(), boot_id())
    # The launcher that got us here never execs `Contents/MacOS/python`; every
    # worker, agent and engine run spawned below does. If that file arrived
    # non-executable (seen after an in-app update, 2026-10-23), log its state
    # and set the bits now, before the first spawn — see bundle_exec.
    bundle_exec.repair_own_bundle()

    existing = _enforce_single_instance()
    if existing is not None:
        pid, port = existing
        # Another instance holds the instance lock and serves; don't start a
        # second server, point the browser at it and go. `hard_exit`, not
        # `return`: a duplicate that returned from main() could outlive it
        # (anything keeping the interpreter up) and sit beside the real app
        # for a day — exactly the leftover single_instance.py exists to
        # prevent.
        logger.info("found live server (pid %s, port %s); reusing it", pid, port)
        webbrowser.open(f"http://127.0.0.1:{port}/")
        _release_crashlog()  # hard_exit skips atexit; an empty crash file would read as a crash
        hard_exit(0)

    # One-shot relocation of the workspace out of iCloud-synced ~/Documents
    # (D337) — HERE, before the run loop, not in the server thread. The
    # migration rewrites on-disk state, so it is a precondition of every
    # component that READS that state, and the menu-bar pin reads its
    # (workspace-absolute) path in PinController.__init__, which the boot timer
    # runs before the server thread has even started: migrating later left the
    # popover pointing at the pre-move path for the whole upgrade session.
    # Cost is a same-filesystem os.rename (metadata only — the workspace holds
    # git trees but no bytes move) plus a few small JSON reads, so the run loop
    # starts imperceptibly later. Still strictly BEFORE ensure_fused_dir(),
    # which only `_start_server_thread` calls, on a thread started below.
    # Placed after the reuse-a-running-instance return above: that instance
    # already migrated, and we are about to exit.
    from fused_render import workspace_migration

    workspace_migration.run()

    port = pick_port()
    url = f"http://127.0.0.1:{port}/"

    # Publish this launch's instance id + token before the server thread starts
    # so the in-process server echoes them from /api/config; readiness is then
    # verified against this token (a decoy server on the port can't satisfy it).
    _, desktop_token = configure_desktop_instance()

    import rumps  # macOS-only; see module docstring

    # `_flavor.menubar_icon()`: a black+alpha template glyph, so
    # `template=True` below recolors it for the menu bar.
    icon_path = os.path.join(os.path.dirname(__file__), "assets", _flavor.menubar_icon())

    # Startup ordering matters (learned the hard way): the AppKit run loop
    # starts FIRST and the server boots in the background AFTER it. Document
    # open events (Finder double-click) are delivered once the run loop is
    # up; the server takes seconds to become ready. Deciding home-vs-file
    # AFTER server readiness therefore happens long after any launch document
    # event has arrived — no timing race, unlike every timer-window variant.
    state = {
        "ready": False,      # server answers; safe to open browser tabs
        "docs": False,       # at least one document open event arrived
        "pending": [],       # file views requested before the server was ready
        "server": None,      # uvicorn.Server, set by the bootstrap thread
        "server_thread": None,  # its thread, so quit can drain it (bounded)
        "quitting": False,   # a teardown is in flight; later Quits join it
        "quit_ready": threading.Event(),  # teardown done/deadline hit: die now
        "dock": None,        # menubar_dock.DockController, the default status-item surface
        "windows": None,     # mac_window.WindowManager, built after run loop start
        "launcher": None,    # launcher_panel.LauncherController, after the windows
        "pill": None,        # recording_pill_panel.RecordingPillController
        "restored": [],      # relaunch placeholders [(url, window)] awaiting the server
        "pending_apps": [],  # app folders opened before the server was ready
        "open_app": None,    # `_open_app_native`, set once the windows exist
    }

    def _open_target(target: str, as_tab: bool = False) -> None:
        """Show ``target`` in a NEW window of this app (mac_window.py) — or,
        ``as_tab``, as a tab of the front workspace host window when there is
        one (SPEC §56 WS-52; `WindowManager.open_page`). Callable
        from any thread. A browser tab only if the window manager failed to
        build — the app is never left without a surface."""
        manager = state["windows"]
        if manager is None:
            webbrowser.open(target)
            return
        from PyObjCTools import AppHelper

        AppHelper.callAfter(manager.open_page if as_tab else manager.open, target)

    def open_file_view(fs_path: str) -> None:
        target = f"http://127.0.0.1:{port}" + view_url_path(fs_path)
        if state["ready"]:
            logger.info("opening file view: %s", target)
            _open_target(target, as_tab=True)
        else:
            logger.info("queuing file view until server is ready: %s", target)
            state["pending"].append(target)

    # ---- Finder "Open with Fused Render" -------------------------------------
    # AppKit delivers double-clicked documents to the app delegate's
    # application:openFiles:. rumps's delegate (rumps.rumps.NSApp, a pyobjc
    # NSObject subclass) doesn't implement it — adding the method to the class
    # is all that's needed; pyobjc registers the selector automatically.
    def open_app_folder(fs_path: str) -> None:
        # An app folder in ~/Fused/app: its own app window, as the launcher
        # opens it — the Spotlight launcher bundles (spotlight_apps.py) send
        # their folder, which arrives through openURLs (a file:// URL) or
        # openFiles. Queued like a file view until the server is up.
        hook = state["open_app"]
        if state["ready"] and hook is not None:
            from PyObjCTools import AppHelper

            logger.info("opening app folder: %s", fs_path)
            AppHelper.callAfter(hook, fs_path)
        else:
            logger.info("queuing app folder until server is ready: %s", fs_path)
            state["pending_apps"].append(fs_path)

    def application_openFiles_(self, _app, filenames):
        # This is the "Right-Click open" path: Finder "Open with Fused Render".
        # Log the raw filenames the OS handed us — if a view later 500s, the
        # log ties the failing URL back to the file the user actually clicked.
        # Never raises: an exception escaping an AppKit delegate method
        # aborts the process silently.
        try:
            from fused_render.spotlight_apps import app_folder_for

            names = [str(n) for n in filenames]
            logger.info("Finder open-files event: %s", names)
            state["docs"] = True
            for name in names:
                app_dir = app_folder_for(name)
                if app_dir is not None:
                    open_app_folder(app_dir)
                else:
                    open_file_view(name)
        except Exception:
            logger.exception("open-files event failed")

    rumps.rumps.NSApp.application_openFiles_ = application_openFiles_

    # ---- <scheme>:// deep links (SPEC §26, D110) -----------------------------
    # The scheme is `_flavor.scheme()` (fused-render://); deeplink.py builds
    # the accepted forms from it.
    # AppKit delivers URL-scheme opens (CFBundleURLTypes in the py2app plist)
    # to application:openURLs:. Same delegate-patch mechanism as openFiles
    # above; GET /clone does all parsing and every open link ends on an
    # install page, so this handler only ferries the raw URL to the server.
    #
    # AppKit also routes plain document opens (Finder double-click on a
    # registered file type, e.g. .fused) through this same selector as a
    # file:// URL on some launches, not through application:openFiles:.
    # openurls_target_path tells the two apart.
    def application_openURLs_(self, _app, urls):
        from fused_render.deeplink import (
            ADD_DEPLOYMENT_PARAM,
            DEPLOYMENT_PREFS_PAGE,
            deployment_payload_from,
            is_browser_relaunch_url,
            is_fda_relaunch_url,
            is_launch_url,
            is_relaunch_url,
        )

        raws = [str(u.absoluteString()) for u in urls]
        logger.info("deep-link open-URLs event: %s", raws)
        state["docs"] = True  # a deep-link launch shouldn't also open the home tab
        for raw in raws:
            if is_browser_relaunch_url(raw):
                # <scheme>://relaunch?reason=browser (Preferences' or a browser
                # tab's "Restart now", D1749): profiles go live only in a fresh
                # process; windows come back from the snapshot, session hosts
                # (running chats) outlive the quit.
                from fused_render.chromium import engine_fetch
                from fused_render.shell import browser_profiles

                # …or the engine fetched into the store (D1762) waits for
                # a process that starts on it.
                logger.info("browser relaunch deep link: quitting to respawn with profiles")
                begin_relaunch(quit_action=_do_quit, same_version=True,
                               stale=lambda: (browser_profiles.waiting_for_restart()
                                              or engine_fetch.waiting_for_restart()))
                continue
            if is_fda_relaunch_url(raw):
                # <scheme>://relaunch?reason=fda (FdaStrip / FdaStep's
                # "Relaunch" button): a Full Disk Access grant only reaches a
                # fresh process, so respawn this same version.
                logger.info("fda relaunch deep link: quitting to respawn for the grant")
                begin_relaunch(quit_action=_do_quit, same_version=True)
                continue
            if is_relaunch_url(raw):
                # <scheme>://relaunch (the update dialog's Restart button,
                # through frontend platform/lib/restart-store):
                # park a relauncher on our pid and quit through the normal
                # teardown — the successor boots from the bundle on disk, and
                # the page that linked here reconnects + reloads on its own
                # (server-status.ts). `_do_quit` is assigned later in main(),
                # before the run loop starts delivering URL events.
                logger.info("relaunch deep link: quitting to respawn from disk")
                begin_relaunch(quit_action=_do_quit)
                continue
            if is_launch_url(raw):
                # <scheme>://launch (D128): the OS launching/foregrounding
                # this app IS the whole action — the server boot is already in
                # flight and the page that linked here reconnects on its own
                # (D126 banner), so no tab is opened now and nothing is queued
                # to open later. state["docs"] above also keeps the bootstrap
                # from auto-opening the home tab on a fresh launch. (A restart
                # from native windows is the exception, and it is not decided
                # HERE: the bootstrap reopens the windows the predecessor
                # recorded once the server is ready — relaunch_windows.py.)
                logger.info("launch deep link: ensuring app/server only, no tab")
                # …and no session restore either (WS-57): the page that
                # linked here is the surface.
                state["launch_only"] = True
                continue
            setup = deployment_payload_from(raw)
            if setup and state["ready"] and state["windows"] is not None:
                # A workbench's setup link comes back to the window the
                # person left for the browser: into its open settings modal
                # (the Add page reopens on the link there), not a new one.
                from PyObjCTools import AppHelper

                AppHelper.callAfter(
                    state["windows"].open_settings_in_last_used,
                    f"http://127.0.0.1:{port}{DEPLOYMENT_PREFS_PAGE}&{ADD_DEPLOYMENT_PARAM}={setup}")
                continue
            app_dir = openurls_app_folder(raw)
            if app_dir is not None:
                # An app folder in ~/Fused/app (a Spotlight launcher bundle):
                # the app's own window, not its folder in the explorer.
                open_app_folder(app_dir)
                continue
            try:
                target = f"http://127.0.0.1:{port}" + openurls_target_path(raw)
            except OSError as error:
                # A host-bearing file:// URL or a foreign scheme:// — there is
                # no local file behind it (see open_target_path). Surface the
                # failure like the supervisor's _safe_open does (log + skip)
                # instead of opening a garbage /view tab.
                logger.error("cannot open delivered URL %s: %s", raw, error)
                continue
            if state["ready"]:
                logger.info("opening open-URLs target: %s", target)
                _open_target(target, as_tab=True)
            else:
                logger.info("queuing open-URLs target until server is ready: %s", target)
                state["pending"].append(target)

    rumps.rumps.NSApp.application_openURLs_ = application_openURLs_

    # ---- Dock icon click on the running app ---------------------------------
    # AppKit sends applicationShouldHandleReopen:hasVisibleWindows: when the
    # user clicks the Dock icon (or double-clicks the app in Finder) while the
    # app is already running. rumps's delegate doesn't implement it, so without
    # this patch a Dock click does nothing. The click raises the window last
    # used (an app's own run window excepted), opening Home only when none is
    # open (`WindowManager.reopen`; a browser tab only when the window
    # manager failed to build); if the server is still
    # booting, queue the home URL on the same pending list the bootstrap
    # flushes.
    # Must return a BOOL — returning None here breaks the pyobjc bridge.
    def applicationShouldHandleReopen_hasVisibleWindows_(self, _app, _flag):
        logger.info("dock reopen event (server ready=%s)", state["ready"])
        if state["ready"]:
            manager = state["windows"]
            if manager is None:
                webbrowser.open(url)
            else:
                from PyObjCTools import AppHelper

                AppHelper.callAfter(manager.reopen)
        elif url not in state["pending"]:
            state["pending"].append(url)
        return True

    rumps.rumps.NSApp.applicationShouldHandleReopen_hasVisibleWindows_ = (
        applicationShouldHandleReopen_hasVisibleWindows_
    )

    # ---- Dock icon right-click menu -------------------------------------------
    # AppKit asks the delegate for applicationDockMenu: and appends the result
    # to the system items (window list, Hide, Quit). With native windows on it
    # carries "New Window" (same as File → New Window); in browser-tab mode
    # there is no manager and the system menu stays as is. The method returns
    # an object, so None is valid here (unlike the BOOL reopen method above),
    # and nothing may escape a delegate callback.
    def applicationDockMenu_(self, _app):
        try:
            manager = state["windows"]
            if manager is not None and manager.enabled:
                return manager.dock_menu()
        except Exception:
            logger.exception("dock menu failed")
        return None

    rumps.rumps.NSApp.applicationDockMenu_ = applicationDockMenu_

    # ---- AppKit-initiated quit (Dock menu Quit, ⌘Q, logout/restart) ----------
    # Same delegate-patch mechanism as the three handlers above, for the quit
    # surfaces that never touch our menu item — see make_appkit_terminate_hook for
    # why they would otherwise reach exit() with no teardown at all.
    def _reply_to_appkit(should_terminate: bool) -> None:
        # The hook's LAST RESORT only — it hard-exits instead of replying, and
        # this runs solely if that somehow did not kill us (see
        # make_appkit_terminate_hook). replyToApplicationShouldTerminate: is
        # AppKit, so main-thread only, and we are on the quit thread. callAfter
        # is delivered in the run loop's common modes, which includes the mode
        # AppKit runs while it waits for this reply.
        from AppKit import NSApplication
        from PyObjCTools import AppHelper

        AppHelper.callAfter(
            lambda: NSApplication.sharedApplication()
            .replyToApplicationShouldTerminate_(should_terminate))

    def _close_windows() -> None:
        """Close every native window — only from the main thread (AppKit):
        every page unloads and every WKWebView deallocs before the teardown
        drains the server they were talking to. `quit_teardown` itself runs
        off the main thread (DM-9) and cannot drive AppKit, so this cannot be
        a rung of it; it is the first step of BOTH quit entrances instead —
        `_do_quit` (our menu's ⌘Q, the popover's Quit) and the AppKit hook
        below (the Dock menu's Quit, logout/restart). The bootstrap-thread
        abort has no windows to close."""
        manager = state.get("windows")
        if manager is None:
            return
        try:
            from Foundation import NSThread

            if NSThread.isMainThread():
                _save_session(manager)
                manager.close_all()
                manager.shutdown_engines()
        except Exception:
            logger.debug("closing windows on quit failed", exc_info=True)

    def _write_session(manager, closed_url: str | None = None, closed_frame=None) -> bool:
        """Record the open workspace host windows (LAST_SESSION_FILE), each
        with its frame — or, none left, the host window that just closed
        (``closed_url``, ``closed_frame``); with neither the file is left as
        it is, never emptied (relaunch_windows `session_targets`). Main
        thread (asks WebKit for each URL). While a skipped restore still has
        windows the recently closed list could not take (`_restore_session`),
        each save retries them first and leaves the file as it is until all
        are kept: the file is then their only copy."""
        unparked = state.get("unparked_session")
        if unparked:
            from fused_render.shell import recently_closed

            state["unparked_session"] = unparked = relaunch_windows.park_skipped_session(
                unparked, recently_closed.push_window)
            if unparked:
                logger.warning("session not saved: %d skipped window(s) are not in "
                               "Reopen Closed Window yet", len(unparked))
                return False
        try:
            open_targets, open_frames = [], []
            for u, frame in manager.host_snapshot():
                for t in relaunch_windows.targets_from_urls([u], port):
                    open_targets.append(t)
                    open_frames.append(frame)
            closed = relaunch_windows.targets_from_urls([closed_url], port) if closed_url else []
            targets = relaunch_windows.session_targets(open_targets, closed[0] if closed else None)
            frames = open_frames if open_targets else [closed_frame]
            return relaunch_windows.write_session(LAST_SESSION_FILE, targets, frames=frames)
        except Exception:
            logger.warning("could not record the session's windows", exc_info=True)
            return False

    def _session_changed(closed: bool = False, closed_url: str | None = None,
                         closed_frame=None) -> None:
        """`WindowManager.on_session_change`: save as you go (WS-57). A close
        saves at once — a quit may follow straight after; an address change
        once the windows' addresses have stood still SESSION_SAVE_DELAY_S
        (a tab switch rewrites the URL in a burst). Nothing before the
        launch has decided what to open (`session_live`: a save then could
        catch the restore half done) and nothing once a quit has recorded
        the session. Main thread."""
        if not state.get("session_live") or state.get("session_saved") or state.get("quitting"):
            return
        manager = state.get("windows")
        if manager is None:
            return
        state["session_gen"] = gen = state.get("session_gen", 0) + 1
        if closed:
            _write_session(manager, closed_url, closed_frame)
            return
        from PyObjCTools import AppHelper

        def _later() -> None:
            if state.get("session_gen") != gen or state.get("session_saved") \
                    or state.get("quitting"):
                return
            _write_session(manager)

        AppHelper.callLater(SESSION_SAVE_DELAY_S, _later)

    def _save_session(manager) -> None:
        """Record the open workspace host windows for the next launch, at
        quit (LAST_SESSION_FILE). Once per quit: both quit entrances run
        `_close_windows`, and the second would find no windows. No host open
        (every host window closed before quitting) leaves the file as the
        last close wrote it, so the next launch brings back the last window
        closed. Main thread (asks WebKit for each URL)."""
        if state.get("session_saved"):
            return
        state["session_saved"] = True
        relaunch_windows.clear_restoring(RESTORING_MARKER)
        if _write_session(manager):
            logger.info("quit: recorded the tab windows for the next launch")

    def _restore_session() -> bool:
        """Reopen the host windows the session recorded (WS-57), each on its
        own URL — its whole tab strip, pins included; only the active tab
        loads. Native windows only; anything else leaves the file for a
        later launch. The file stays (the next save overwrites it); a garbage
        one opens nothing. True if anything opened."""
        manager = state.get("windows")
        if manager is None or not getattr(manager, "enabled", False):
            return False
        windows = relaunch_windows.read_session_windows(LAST_SESSION_FILE)
        paths = [p for p, _ in windows]
        if not paths:
            relaunch_windows.clear_restoring(RESTORING_MARKER)
            return False
        try:
            from fused_render.shell import recently_closed
        except Exception:  # noqa: BLE001 — the restore never waits on the list
            recently_closed = None
        # The last restores never stood (the app died within
        # SESSION_SURVIVE_S of each): after MAX_FAILED_RESTORES in a row this
        # one is skipped — Home opens — and its windows go on the recently
        # closed list, so Reopen Closed Window / ⌘⇧T bring them back. One
        # death (a force-quit, a kill in the first seconds) restores again.
        failed = relaunch_windows.failed_restores(RESTORING_MARKER)
        if relaunch_windows.should_skip_restore(failed):
            relaunch_windows.clear_restoring(RESTORING_MARKER)
            left = relaunch_windows.park_skipped_session(
                paths, recently_closed.push_window if recently_closed is not None else (lambda _p: None))
            # Any the list could not take: no save replaces the session file
            # until they are in it (`_write_session` retries them).
            state["unparked_session"] = left
            logger.warning("launch: the last %d session restores did not survive; opening Home "
                           "instead, %d of its %d window(s) kept in Reopen Closed Window",
                           failed, len(paths) - len(left), len(paths))
            return False
        relaunch_windows.mark_restoring(RESTORING_MARKER, failed + 1)
        stood = threading.Timer(SESSION_SURVIVE_S,
                                lambda: relaunch_windows.clear_restoring(RESTORING_MARKER))
        stood.daemon = True
        stood.start()
        from PyObjCTools import AppHelper

        def _reopen(path: str, frame) -> None:
            # At its own size and place (`WindowManager.open_restored`).
            try:
                win = manager.open_restored(f"http://127.0.0.1:{port}" + path, frame)
            except Exception:  # noqa: BLE001 — one window must not lose the rest
                logger.warning("launch: a session window failed to open", exc_info=True)
                return
            # The last window closed is both the session and the newest
            # closed window: reopened, it leaves that list (WS-60) — only
            # once it opened, so a failed open stays reopenable from there.
            if win is not None and recently_closed is not None:
                recently_closed.drop_window(path)

        for path, frame in windows:
            AppHelper.callAfter(_reopen, path, frame)
        logger.info("launch: reopened %d tab window(s) from the last session", len(paths))
        return True

    _appkit_terminate = make_appkit_terminate_hook(state, reply=_reply_to_appkit)

    def _appkit_terminate_with_windows() -> int:
        # applicationShouldTerminate: arrives on the main thread.
        _close_windows()
        return _appkit_terminate()

    install_terminate_hook(rumps.rumps.NSApp, _appkit_terminate_with_windows)

    # ---- the status item's spot in the menu bar ------------------------------
    # macOS keeps every status item's position in the app's defaults under
    # "NSStatusItem Preferred Position <autosaveName>", as a distance in
    # points from the RIGHT edge of the screen (lower = further right). Only
    # the clock and the Control Center pill are pinned: Wi-Fi, Sound, Battery,
    # Focus and the rest are ordinary ordered items, kept the same way in
    # Control Center's own domain, and a third-party item seeded below their
    # values sorts in among them or right of them. rumps never sets an autosave
    # name, so AppKit mints one per launch and a new item lands LEFTMOST —
    # which on a notched MacBook with a busy bar is the slot that is never
    # drawn: the icon is simply not there. A fixed name makes AppKit read and
    # write that key, so the spot the user ⌘-drags it to survives restarts;
    # seeding the key once, before the item exists, is what places it the
    # first time: just left of the leftmost macOS item, read from Control
    # Center's defaults (a fallback constant when it holds none). The name
    # must be set BEFORE the item is first laid out: rumps' run() creates it
    # (initializeStatusBar), then emits before_start, then enters the run
    # loop — so the hook goes there, not in the _kickoff timer below, which
    # fires after the first run-loop pass.
    from Foundation import NSUserDefaults

    status_item_name = _flavor.app_name()  # FusedRender
    position_key = f"NSStatusItem Preferred Position {status_item_name}"
    defaults = NSUserDefaults.standardUserDefaults()
    stored = defaults.objectForKey_(position_key)
    if stored is None or float(stored) == STATUS_ITEM_LEGACY_SEED_PT:
        defaults.setDouble_forKey_(_status_item_seed_position(), position_key)

    @rumps.events.before_start.register
    def _name_status_item():
        try:
            status_app._nsapp.nsstatusitem.setAutosaveName_(status_item_name)
        except Exception:
            logger.exception("status item autosave name failed")

    def _bootstrap_server() -> None:
        logger.info("starting server on port %s", port)
        server, server_thread = _start_server_thread(port)
        state["server"] = server
        state["server_thread"] = server_thread
        if not desktop_probe.wait_until_ready(port, desktop_token,
                                              SERVER_READY_TIMEOUT_S, poll_interval=0.2):
            # Log file, not print: Finder-launched apps have no visible stderr.
            # The "startup: ..." lines above it name the handler that was still
            # running (server/app.py `_lifespan` logs each slow one).
            logger.error("server did not become ready on port %s within %.0fs "
                         "(machine load %s); see the 'startup:' lines above for "
                         "the slow step", port, SERVER_READY_TIMEOUT_S, _load_words())
            # Through the quit ACTION, not straight to quit_application: by now
            # the server has been up for as long as a minute, so it may have
            # spawned children — aborting past the teardown would strand them.
            _do_quit()
            return
        _write_pidfile(port)
        state["ready"] = True
        logger.info("server ready on port %s", port)
        # D6 watchdog (SPEC §50): nothing else observes the uvicorn thread
        # after readiness. A death outside a quit becomes a logged, recorded
        # quit — which the relaunch/Dock path can recover from — instead of a
        # menu bar that silently serves nothing.
        fired = threading.Event()

        def _server_died() -> None:
            if fired.is_set():  # once, even if something re-enters
                return
            fired.set()
            logger.critical("server thread died unexpectedly (pid %s); quitting so "
                            "the app can be relaunched", os.getpid())
            try:
                from fused_render import health

                health.record_event("server-thread-died", port=port)
            except Exception:
                logger.warning("could not record server-thread-died", exc_info=True)
            # Main thread: `_do_quit` closes the native windows first.
            from PyObjCTools import AppHelper

            AppHelper.callAfter(_do_quit)

        threading.Thread(
            target=watch_server_thread,
            args=(server_thread, lambda: state["quitting"], _server_died),
            daemon=True, name="fused-server-watchdog",
        ).start()
        # Self-update checks (update/mac.py): a background loop that only
        # flips /api/config's `update` field — the shell shows the badge and
        # drives install from there. Never on the startup critical path.
        try:
            from fused_render.update import mac as mac_update

            mac_update.start()
        except Exception:
            logger.exception("update manager failed to start")
        # The Chromium engine that suits this Mac, fetched once into the
        # engine store when the app carries none (D1762; off unless its
        # preference is on). A thread of its own; startup never waits.
        try:
            from fused_render.chromium import engine_fetch

            engine_fetch.start_if_needed()
        except Exception:
            logger.exception("chromium engine fetch failed to start")
        if state["dock"] is not None:
            # AppKit is main-thread-only; this bootstrap runs on a worker. The
            # Dock loads its page off the live server now.
            from PyObjCTools import AppHelper

            AppHelper.callAfter(state["dock"].server_ready)
        if state["launcher"] is not None:
            # The panel loads its page off the live server, and the global
            # shortcut binds now — Carbon and the page live on the main thread.
            from PyObjCTools import AppHelper

            launcher_ctl = state["launcher"]
            AppHelper.callAfter(launcher_ctl.server_ready)
            AppHelper.callAfter(launcher_ctl.bind_hotkey)
        if state["pill"] is not None:
            # The recording pill loads its page off the live server too; a
            # recording that began before this is shown once it has.
            from PyObjCTools import AppHelper

            AppHelper.callAfter(state["pill"].server_ready)
        # The last session's windows (`_restore_session`, WS-57) — on a plain
        # launch in place of Home, and on a document / deep-link launch too,
        # the link then opening on top of them (below). Not after a relaunch
        # (its predecessor's windows are the relaunch snapshot's, below), not
        # for `<scheme>://launch` (no window by design, D128).
        relaunched = bool(state.get("restored")) or relaunch_windows.has_snapshot(
            RELAUNCH_WINDOWS_FILE, max_age_s=RELAUNCH_SNAPSHOT_MAX_AGE_S)
        session_restored = False
        if (not relaunched and not state.get("launch_only")
                and not os.environ.get("FUSED_RENDER_NO_BROWSER")):
            session_restored = _restore_session()
        pending, state["pending"] = state["pending"], []
        for target in pending:
            # A Dock click while booting asked for "a window": the session's
            # are. A document or link: a tab of the front restored window (a
            # page it already shows is switched to), as on a running app;
            # with no session restored, a window as before.
            route = relaunch_windows.queued_open_route(target, url, session_restored)
            if route == "tab" and state["windows"] is not None:
                from PyObjCTools import AppHelper

                AppHelper.callAfter(state["windows"].open_page_when_ready, target)
            elif route != "skip":
                _open_target(target)
        pending_apps, state["pending_apps"] = state["pending_apps"], []
        if pending_apps:
            from PyObjCTools import AppHelper

            from fused_render import window_policy
        for app_dir in pending_apps:
            if state["open_app"] is not None:
                AppHelper.callAfter(state["open_app"], app_dir)
            else:
                _open_target(f"http://127.0.0.1:{port}" + window_policy.shell_path_for(app_dir))
        # Fused apps in macOS Spotlight (spotlight_apps.py): one launcher
        # bundle per ~/Fused/app app, synced in the background. The packaged
        # release app only; never on the startup path.
        try:
            from fused_render import spotlight_apps

            spotlight_apps.start()
        except Exception:
            logger.exception("spotlight launchers failed to start")
        # Windows `_kickoff` already reopened as placeholders: navigate them.
        restored = state.get("restored") or []
        if restored:
            state["docs"] = True
            from PyObjCTools import AppHelper

            AppHelper.callAfter(navigate_restored, restored)
        # The windows a relaunch's predecessor had open (relaunch_windows.py).
        # Through `_open_target` like every other open: a native window, or —
        # with the preference off / no manager — a browser tab. `docs` is set
        # so the home window below is not added on top of them; with no
        # snapshot (a restart from a browser tab, or any ordinary launch)
        # nothing here fires and the launch behaves exactly as before.
        for path in relaunch_windows.take_snapshot(
                RELAUNCH_WINDOWS_FILE, max_age_s=RELAUNCH_SNAPSHOT_MAX_AGE_S):
            state["docs"] = True
            _open_target(f"http://127.0.0.1:{port}" + path)
        # Home window only when this launch wasn't a document double-click
        # and the session brought back no window (above).
        if (not state["docs"] and not session_restored
                and not os.environ.get("FUSED_RENDER_NO_BROWSER")):
            _open_target(url)
        # From here on every window change is saved (WS-57): the launch has
        # opened what it opens (each restored window counts while it boots).
        # The opens above run on the main thread and may have said their URLs
        # already, unheard: one save queued behind them catches those (never
        # an empty write, `session_targets`).
        state["session_live"] = True
        from PyObjCTools import AppHelper

        AppHelper.callAfter(_session_changed)

    class FusedRenderStatusApp(rumps.App):
        def __init__(self):
            # Template icon (black+alpha) — macOS recolors it for menu bar
            # appearance. Icon beats a text title: recognizable and compact
            # in a crowded (notched) menu bar.
            # This menu is normally never seen: the popover controller strips
            # it from the status item and carries these actions in its header
            # row (SPEC §25 PV-3, D98). It stays built as the fallback surface
            # if the controller fails to construct (PV-8) — the app must never
            # be left unquittable.
            super().__init__(_flavor.app_support_name(), icon=icon_path, template=True,
                             quit_button=None)
            self.menu = ["Open in browser", "Copy URL", "Open app logs",
                         "Save Diagnostics…", "Quit"]

        @rumps.clicked("Open in browser")
        def open_browser(self, _sender):
            _open_browser()

        @rumps.clicked("Copy URL")
        def copy_url(self, _sender):
            _copy_url()

        @rumps.clicked("Open app logs")
        def open_logs(self, _sender):
            _open_logs()

        @rumps.clicked("Save Diagnostics…")
        def save_diagnostics(self, _sender):
            save_diagnostics_async()

        @rumps.clicked("Quit")
        def quit(self, _sender):
            _do_quit()

    def _open_browser():
        webbrowser.open(url)

    def _copy_url():
        subprocess.run(["pbcopy"], input=url.encode(), check=False)

    def _open_logs():
        # Open the log FOLDER in Finder, not `-R` on this pid's file (SPEC
        # §50): after a crash and relaunch, the current pid's file is the new,
        # nearly empty session. The folder shows the crashed session's log,
        # the relaunch log, crash/, outages.jsonl and resources.jsonl side by
        # side. Not Console.app (the .log default handler) — it confuses more
        # than it helps.
        subprocess.run(["open", log_dir()], check=False)

    def _terminate():
        # NOT rumps.quit_application() -> NSApplication.terminate: -> exit(),
        # which aborts in __cxa_finalize after a teardown that already succeeded
        # (see hard_exit). By the time this runs, begin_quit has set quit_ready
        # and quit_teardown has drained the server, closed duckdb and killed the
        # children — there is nothing AppKit's termination would
        # still do for us. os._exit is thread-safe and needs no main thread, so
        # the callAfter hop this used to need is gone with it.
        pressed = state.get("pressed_at")
        if state.get("relaunching") and pressed is not None:
            logger.info("relaunch timing: exiting %.2fs after the press "
                        "(windows were left up for the overlay)",
                        time.monotonic() - pressed)
        hard_exit()

    # Returns immediately — the AppKit run loop must not block here — and lets
    # quit_teardown do the blocking work off-thread under a hard deadline.
    _begin_quit_action = make_quit_action(state, terminate=_terminate)

    def _snapshot_windows() -> bool:
        # Main thread only (AppKit), like `_close_windows`: a relaunch deep link
        # arrives there. Off it, or with no manager, there is nothing to record.
        manager = state.get("windows")
        if manager is None:
            return False
        from Foundation import NSThread

        if not NSThread.isMainThread():
            return False
        targets = relaunch_windows.targets_from_urls(manager.snapshot_urls(), port)
        logger.info("relaunch: recording %d open window(s) for the successor",
                    len(targets))
        state["relaunching"] = True
        # A relaunch is a clean end: the session's restore stood, though the
        # windows never close (so `_save_session` never runs to say so).
        relaunch_windows.clear_restoring(RESTORING_MARKER)
        # The windows are not closed on a relaunch, so nothing else saves
        # their frames (see make_windows_quit).
        manager.save_frames()
        return relaunch_windows.write_snapshot(RELAUNCH_WINDOWS_FILE, targets)

    # The windows first (`_close_windows`), then the ordered teardown. Same
    # signature and return as `make_quit_action`'s: `begin_relaunch` passes
    # `on_claim` and reads the claim bool — and the relaunch also records its
    # windows first (see make_windows_quit).
    _do_quit = make_windows_quit(
        _begin_quit_action, state=state, close_windows=_close_windows,
        snapshot=_snapshot_windows,
        discard=lambda: relaunch_windows.discard_snapshot(RELAUNCH_WINDOWS_FILE))

    status_app = FusedRenderStatusApp()

    def _kickoff(timer):
        # One-shot, fired right after the run loop starts — the status item
        # (status_app._nsapp.nsstatusitem) exists only from this point on.
        timer.stop()
        def _show_launcher() -> None:
            ctl = state["launcher"]
            if ctl is not None:
                ctl.show()

        # The windows (mac_window.py) need the AppKit run loop — the manager
        # installs the main menu and sets the activation policy — so they
        # are built here, on the first timer tick, and never at import time.
        # ON BY DEFAULT (`native_windows_enabled`, shell/prefs.py, opt-out):
        # with the preference off the app runs the way it used to, every
        # surface a browser tab (`_open_target` and friends fall back on
        # `state["windows"] is None`). The Preferences checkbox applies live
        # through `window_policy.native_hooks["apply"]`: on builds the
        # manager, off closes every window and drops it. Guarded either way:
        # a manager that fails to build is the browser, never a dead app.
        from PyObjCTools import AppHelper

        from fused_render import window_policy
        from fused_render.shell import prefs as prefs_mod
        from fused_render.shell.prefs import native_windows_enabled

        def _apply_windows(on: bool) -> None:
            # Main thread. The manager is built on the first ON and kept for
            # the life of the process: the main menu it installs targets it,
            # so dropping the object would leave ⌘N and File → Open making
            # windows through a manager nobody closes on quit. OFF is the
            # manager's own mode (`WindowManager.enabled`): it closes its
            # windows and every later open it is asked for goes to the
            # browser. With no manager at all (never turned on, or it failed
            # to build) every seam falls back to `webbrowser.open` on
            # `state["windows"] is None`.
            manager = state["windows"]
            if manager is None:
                if not on:
                    return
                try:
                    from fused_render.mac_window import WindowManager

                    manager = state["windows"] = WindowManager(
                        port, quit=_do_quit, show_launcher=_show_launcher)
                    # Save as you go (WS-57).
                    manager.on_session_change = _session_changed
                except Exception:
                    logger.exception("windows unavailable; falling back to browser tabs")
                    return
            try:
                manager.set_enabled(on)
            except Exception:
                logger.debug("applying the windows preference failed", exc_info=True)

        _apply_windows(native_windows_enabled())
        window_policy.native_hooks["apply"] = lambda on: AppHelper.callAfter(_apply_windows, on)

        # The Chromium-engine row (shell/prefs.py): how many open windows are
        # on the other engine, and "close them all, open one Home window on
        # the current one". The reopen is deferred a beat so the request's
        # response lands before the Preferences window itself goes away.
        def _windows_not_on(engine: str) -> int:
            manager = state["windows"]
            return manager.windows_not_on(engine) if manager is not None else 0

        def _reopen_windows() -> bool:
            manager = state["windows"]
            if manager is None:
                return False
            threading.Timer(0.3, lambda: AppHelper.callAfter(manager.reopen_all)).start()
            return True

        window_policy.native_hooks["windows_not_on"] = _windows_not_on
        window_policy.native_hooks["reopen_windows"] = _reopen_windows

        def _open_window(target: str) -> None:
            # A menu-bar surface's `window.open` / target=_blank, main
            # thread already. Classified FIRST, like a window's own policy:
            # only this server's pages get a window of ours; an external link
            # goes to the default browser, which is what the new window's
            # policy would do anyway — after leaving a blank window behind.
            manager = state["windows"]
            if manager is None or window_policy.classify(target, port) != "app":
                webbrowser.open(target)
            else:
                # A tab of the front host window (§56 WS-52).
                manager.open_page(target)

        def _open_app_native(fs_path: str, as_tab: bool = True) -> None:
            """An app picked in the launcher or clicked in the menu-bar Dock:
            its own run window, focused if already open — the path every
            native "open this app" goes through, so the per-app saved window
            frame (`window_policy.frame_autosave_name`) applies to all of
            them. ``as_tab`` False (the launcher) never hands it to a
            workspace host: always that window. Main thread."""
            manager = state["windows"]
            # `enabled`, not just a manager: it outlives the preference
            # being switched off, and off must be a browser tab on the app
            # (its entry page in the explorer, `shell_path_for`, D1595) —
            # never the run window's embed.
            if manager is None or not manager.enabled:
                webbrowser.open(url.rstrip("/") + window_policy.shell_path_for(fs_path))
                return
            from AppKit import NSApp

            # Dock semantics; the panel is non-activating, so bring
            # this app forward or the window opens behind the caller.
            # Only these native doors give an app a window of its own; a
            # click inside the shell opens it in that same window. In tabs
            # mode the app (its entry page, D1595) is a tab of the front host
            # window instead (SPEC §56 WS-52) — except from the launcher
            # (as_tab False, D1571).
            NSApp.activateIgnoringOtherApps_(True)
            if as_tab and manager.send_to_host(
                    None, url.rstrip("/") + window_policy.shell_path_for(fs_path)):
                return
            manager.focus_or_open_app(fs_path)

        # A Spotlight launcher bundle's open (spotlight_apps.py): a window,
        # never a host tab, like a launcher pick (D1571).
        state["open_app"] = lambda fs_path: _open_app_native(fs_path, as_tab=False)

        def _open_bot_native(bid: str, as_tab: bool = True) -> None:
            """A bot picked in the launcher or clicked in the menu-bar Dock:
            selected in a Bots window (`WindowManager.show_bot`) — the one
            door every native "open this bot" goes through, as apps go
            through `_open_app_native`. A browser tab on the bots page with
            the windows off. Main thread."""
            from fused_render import dock as dock_mod

            manager = state["windows"]
            if manager is None or not manager.enabled:
                webbrowser.open(url.rstrip("/") + dock_mod.bot_view_path(bid))
                return
            from AppKit import NSApp

            NSApp.activateIgnoringOtherApps_(True)
            manager.show_bot(bid, as_tab=as_tab)

        def _open_page_native(path: str, as_tab: bool = True) -> None:
            """A shell PAGE picked in the launcher (the Bots page row, a
            canvas row's editor): a window already on it comes
            forward, else one opens (`WindowManager.show_page`; ``as_tab``
            False never makes it a tab of a host window); a browser
            tab with the windows off. Main thread."""
            manager = state["windows"]
            if manager is None or not manager.enabled:
                webbrowser.open(url.rstrip("/") + path)
                return
            from AppKit import NSApp

            NSApp.activateIgnoringOtherApps_(True)
            manager.show_page(path, as_tab=as_tab)

        def _open_bots_native(as_tab: bool = True) -> None:
            """The launcher's Fused Bot row (launcher.BOTS_ROW): the Bots
            page itself, no bot picked."""
            _open_page_native("/bots", as_tab=as_tab)

        def _open_canvas_native(clone_dir: str, as_tab: bool = True) -> None:
            """A canvas picked in the launcher (`kind: "canvas"`, key = the
            clone dir, or where its clone would be for one not on this
            machine yet): its editor (`launcher.canvas_page_for`, judged by
            the key's shape, so the editor clones a canvas it does not
            have), the sidebar's canvas-row door. A key outside every clone
            root opens nothing."""
            from fused_render import launcher as launcher_mod

            path = launcher_mod.canvas_page_for(clone_dir)
            if path is not None:
                _open_page_native(path, as_tab=as_tab)

        # The launcher (launcher_panel.py): a Spotlight-like panel on a
        # global shortcut (⌥Space by default) that opens any known app or,
        # by typing, any bot. NOT behind the
        # windows preference: with native windows on its pick
        # focuses-or-opens a window, off it opens a browser tab at the same
        # address. A row opens through `open_row(kind, key)`: a bot to
        # `_open_bot_native`, a canvas to `_open_canvas_native` (its project
        # page), anything else to `_open_app_native`, the same doors the
        # Dock uses — as windows, never host tabs (D1571). Guarded — no launcher is a lesser outcome than
        # no app; `state["launcher"]` then stays None, which is what the
        # ready path, the "Search …" menu key and /api/launcher's
        # `available` key off.
        try:
            from AppKit import NSApp

            from fused_render import launcher as launcher_mod
            from fused_render.launcher_panel import LauncherController

            def _open_from_launcher(kind: str, key: str) -> None:
                # Main thread (the panel's script handler / a row hotkey).
                # A pick opens in a WINDOW, never a tab of a workspace host;
                # the in-app ⌘K search is the one that opens tabs (SPEC §56
                # WS-52).
                if kind == "bot":
                    _open_bot_native(key, as_tab=False)
                elif kind == "bots":
                    _open_bots_native(as_tab=False)
                elif kind == "canvas":
                    _open_canvas_native(key, as_tab=False)
                elif kind == "new-canvas":
                    # "Create canvas <name>" (launcher.new_canvas_row, key
                    # `<env>/<name>`): the catalog, which makes it and opens it.
                    page = launcher_mod.new_canvas_page_for(key)
                    if page is not None:
                        _open_page_native(page, as_tab=False)
                elif kind == "s3":
                    # An S3 row: the explorer on its `s3://`
                    # address. Never `_open_app_native`, which reads its key
                    # as a local path.
                    page = launcher_mod.remote_page_for(key)
                    if page is not None:
                        _open_page_native(page, as_tab=False)
                elif kind == "task":
                    # A task row (launcher.task_results, key = the task's
                    # key): the Tasks page with its chat in the side panel.
                    # Never `_open_app_native`, which reads its key as a path.
                    page = launcher_mod.task_page_for(key)
                    if page is not None:
                        _open_page_native(page, as_tab=False)
                else:
                    _open_app_native(key, as_tab=False)

            def _home_from_launcher() -> None:
                launcher_home_action(state, url, NSApp)

            def _open_keys() -> set[str]:
                # Read live: the manager comes and goes with the preference.
                manager = state["windows"]
                return manager.open_keys() if manager is not None else set()

            launcher_ctl = LauncherController(port, _open_from_launcher, _home_from_launcher)
            state["launcher"] = launcher_ctl

            # What the uvicorn thread may call (PUT /api/prefs, GET
            # /api/launcher): rebinding hops to the main thread; the
            # bound flag and the open-window set are plain attribute
            # reads, safe from any thread.
            def _rebind(spec) -> None:
                AppHelper.callAfter(launcher_ctl.bind_hotkey, spec)

            def _suspend(on: bool) -> None:
                AppHelper.callAfter(launcher_ctl.suspend_shortcuts, on)

            def _is_shown() -> bool:
                # NSPanel.isVisible() is AppKit: read it on the main
                # thread and wait (bounded) for the answer.
                import threading

                done = threading.Event()
                out = [False]

                def _read() -> None:
                    try:
                        out[0] = bool(launcher_ctl.is_shown())
                    finally:
                        done.set()

                AppHelper.callAfter(_read)
                done.wait(0.5)
                return out[0]

            launcher_mod.native_hooks.update({
                "rebind": _rebind,
                "suspend": _suspend,
                # POST /api/launcher/show (the Claude rail's Search door):
                # main thread, like the Dock's "Search Apps…" key.
                "show": lambda anchor=None: AppHelper.callAfter(launcher_ctl.show, anchor),
                "hotkey_bound": launcher_ctl.hotkey_bound,
                "open_keys": _open_keys,
                # GET /api/launcher/shown: the rail's Search door wears its
                # open state while the panel stands (read on the main thread).
                "is_shown": _is_shown,
            })
            if os.environ.get("FUSED_RENDER_LAUNCHER_SHOW"):
                # Dev only: SIGUSR2 toggles the launcher, so a script can
                # screenshot it without Accessibility access to press the
                # shortcut. Python signal handlers run only between
                # bytecodes; an idle AppKit run loop executes none, so a
                # no-op tick keeps the interpreter breathing.
                import signal

                signal.signal(signal.SIGUSR2, lambda *_: AppHelper.callAfter(
                    launcher_ctl.toggle))
                status_app.launcher_dev_tick = rumps.Timer(lambda _t: None, 0.5)
                status_app.launcher_dev_tick.start()
        except Exception:
            logger.exception("launcher unavailable")
            state["launcher"] = None

        # ---- the recording pill: a floating panel while audio is recorded ----
        # Not behind `native_windows_enabled`: it is a status surface like the
        # menu-bar item, and a recording must show it whatever the window
        # preference says. Its click ("open the recording app") reuses the
        # launcher's `_open_app_native`, which already falls back to the browser.
        try:
            from PyObjCTools import AppHelper

            from fused_render import recording_pill
            from fused_render.recording_pill_panel import RecordingPillController

            pill_ctl = RecordingPillController(port, _open_app_native)
            state["pill"] = pill_ctl
            recording_pill.native_hooks.update({
                "show": lambda info: AppHelper.callAfter(pill_ctl.show, info),
                "hide": lambda cid: AppHelper.callAfter(pill_ctl.hide, cid),
                "hide_all": lambda: AppHelper.callAfter(pill_ctl.hide_all),
            })
        except Exception:
            logger.exception("recording pill unavailable")
            state["pill"] = None

        # ---- the status item's surface: the menu-bar Dock ----
        # The pinned-file popover (menubar_pin.py) used to be the alternative,
        # swapped live behind a `menubar_pin_enabled` preference; that and its
        # Preferences control are retired (the Dock has been the default since
        # 2026-10-08). menubar_pin.py stays for its native file pickers, which
        # server/dirpicker.py uses.
        # Lazy + guarded, like the windows: pyobjc-framework-WebKit may be
        # missing in an older [app] env; on failure the rumps menu stays
        # attached and the app runs menu-only (PV-8).
        menubar_actions = {
            "open_browser": _open_browser,
            "copy_url": _copy_url,
            "open_logs": _open_logs,
            "save_diagnostics": save_diagnostics_async,
            "quit": _do_quit,
            "open_window": _open_window,
            # Present only when the launcher was built: both surfaces show
            # "Search Apps…" off this key.
            **({"show_launcher": _show_launcher} if state["launcher"] is not None else {}),
        }

        def _show_home_native() -> None:
            # The Dock's Home tile / "Open <app>": raise the window last used
            # (an app's own run window excepted), else open Home; a browser
            # tab with the windows off.
            manager = state["windows"]
            if manager is None or not manager.enabled:
                webbrowser.open(url)
                return
            from AppKit import NSApp

            NSApp.activateIgnoringOtherApps_(True)
            manager.focus_or_open_home()

        def _show_tasks_native() -> None:
            manager = state["windows"]
            if manager is None or not manager.enabled:
                webbrowser.open(url.rstrip("/") + "/tasks")
                return
            from AppKit import NSApp

            NSApp.activateIgnoringOtherApps_(True)
            manager.show_tasks()

        def _build_dock():
            from fused_render.menubar_dock import DockController

            return DockController(status_app._nsapp.nsstatusitem, port, actions={
                **menubar_actions,
                "show_home": _show_home_native,
                "show_tasks": _show_tasks_native,
            })

        def _install_dock() -> None:
            # Main thread. Build the Dock and hand it the status item; if it
            # cannot be built, the rumps menu stays attached (PV-8).
            try:
                state["dock"] = _build_dock()
                if state["ready"]:
                    state["dock"].server_ready()
            except Exception:
                logger.exception("dock surface unavailable")
                logger.warning("falling back to the status-item menu")
                return
            state["dock"]._take_over_status_item()
            logger.info("status item surface: dock")

        def _dock_open(kind: str, key: str) -> None:
            # A tile clicked in the Dock (its own menu or POST /api/dock/open),
            # from any thread. Apps go through `_open_app_native` — the same
            # door as the launcher, so a window already running the app is
            # raised and the app's saved frame applies; a bot goes through
            # `_open_bot_native`, the launcher's bot door, selected in a Bots
            # window (`WindowManager.show_bot`).
            def run():
                dock = state["dock"]
                if dock is not None:
                    dock.close_popover()
                if kind == "bot":
                    _open_bot_native(key)
                else:
                    _open_app_native(key)

            AppHelper.callAfter(run)

        def _dock_home() -> None:
            def run():
                dock = state["dock"]
                if dock is not None:
                    dock.close_popover()
                _show_home_native()

            AppHelper.callAfter(run)

        _install_dock()
        window_policy.native_hooks["dock_open"] = _dock_open
        window_policy.native_hooks["show_home"] = _dock_home
        if os.environ.get("FUSED_RENDER_DOCK_SHOW"):
            # Dev only: SIGUSR1 toggles the Dock tray, so a script can
            # screenshot it without clicking the status item. Same no-op
            # tick as the launcher's: an idle AppKit run loop runs no Python
            # between bytecodes, so a signal handler never fires without it.
            import signal

            signal.signal(signal.SIGUSR1, lambda *_: AppHelper.callAfter(
                lambda: state["dock"] is not None and state["dock"].toggle_popover()))
            status_app.dock_dev_tick = rumps.Timer(lambda _t: None, 0.5)
            status_app.dock_dev_tick.start()
        # A relaunch's windows come back NOW, before the server is up (see
        # reopen_windows_early). With no snapshot this is a no-op.
        try:
            state["restored"] = reopen_windows_early(
                state["windows"], port, snapshot_file=RELAUNCH_WINDOWS_FILE,
                max_age_s=RELAUNCH_SNAPSHOT_MAX_AGE_S,
                html=relaunch_windows.RESTARTING_HTML)
        except Exception:
            logger.exception("could not reopen the relaunch windows early")
            state["restored"] = []
        if state["restored"]:
            state["docs"] = True
        threading.Thread(target=_bootstrap_server, daemon=True).start()

    boot_timer = rumps.Timer(_kickoff, 0.1)
    boot_timer.start()

    status_app.run()


if __name__ == "__main__":
    main()
