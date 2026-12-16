"""Platform-neutral supervisor run loop.

Owns the lifecycle every desktop backend shares — single-instance election,
the supervised server process, the tray, forwarded opens, graceful shutdown
and teardown — and reaches all genuinely OS-specific behavior only through
`supervisor._backend` (job / instance / startup / ui). A new OS is a new
backend, not a new copy of this loop.
"""
from __future__ import annotations

import os
import queue
import secrets
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from enum import Enum, auto
from pathlib import Path

from fused_render import desktop_probe
from fused_render._branch import branch_port
from fused_render._view_url_codec import is_launch_url, open_target_url, view_url
from fused_render.desktop_probe import DESKTOP_INSTANCE_ID as _INSTANCE_ID
from fused_render.supervisor import _backend, protocol, tray
from fused_render.supervisor.paths import DesktopPaths

# The single live backend (Linux or Windows). Every platform-specific call in this
# module goes through these names; see supervisor/_backend.py for the contract.
Job = _backend.Job
instance = _backend.instance
startup = _backend.startup
ui = _backend.ui

# Optional backend hook (Linux): the native-window host. None elsewhere
# (Windows opens browser tabs by design), and on Linux until the launch-time start succeeds — `_open_browser` then uses the
# browser.
_window_host = None
_activation: str | None = None  # see _claim_activation_token

# `paths`/`port` for the background host start, set once by `run()` before
# anything can call `_open_browser`. A test driving `_open_browser` directly
# (no `run()`) leaves `_host_paths` None, which keeps the old no-host
# behaviour — never a reason to try spawning a real host.
_host_paths: DesktopPaths | None = None
_host_port: int | None = None
_host_starting = False  # guarded by _host_start_lock: a background start is in flight
#: Shutdown has begun: no new start, and a start that finishes now stops its
#: own host instead of publishing it.
_host_stopping = False  # guarded by _host_start_lock
#: Cleared the instant a start is kicked off, set once it concludes (success
#: or failure) — what `_resolve_window_host` actually waits on. (`Event.wait`
#: returns as soon as the event is SET, which is why "is starting" itself
#: cannot be the thing waited on — it is already set the moment a start
#: begins.)
_host_attempt_done = threading.Event()
_host_attempt_done.set()
_host_start_lock = threading.Lock()
#: How long `_open_browser` waits on a host that is still starting (spawned
#: at launch) before falling back to a browser tab for THIS open. The host
#: keeps starting either way.
_HOST_WAIT_S = 3.0

update = getattr(_backend, "update", None)  # optional hook (Windows only)
deintegrate = getattr(_backend, "deintegrate", None)  # optional hook (Linux only)

#: How long one start attempt waits for the server to answer its readiness
#: probe before killing it and starting over. A backend with a slower cold
#: start raises it with a READY_TIMEOUT_S hook (Windows, #3034).
_READY_TIMEOUT_S = 20.0
_START_ATTEMPTS = 3
_SHUTDOWN_TIMEOUT_S = 5.0
_STOP_PIPE_TIMEOUT_S = 10.0

_dialog_lock = threading.Lock()
_exit_dialog_lock = threading.Lock()
_uninstall_dialog_lock = threading.Lock()


class SupervisorStoppedError(RuntimeError):
    """run() got past startup — the server was ready and the tray was up —
    and then failed (the server died mid-session, or its process tree would
    not stop during teardown). Callers must not report this as "could not
    start": the app DID start; the accurate story is that it stopped."""


class _ExitReason(Enum):
    TRAY_EXIT = auto()      # user confirmed Exit in the tray dialog
    UPGRADE = auto()        # installer sent ShutdownForUpgrade over the pipe
    SERVER_DIED = auto()    # the Python server exited on its own
    RELAUNCH = auto()       # fused-render://relaunch: quit, then respawn the
                             # app (Linux: the AppImage on disk; Windows: the
                             # launcher — see _can_relaunch and
                             # _respawn_after_relaunch)


def run(initial: protocol.Command) -> None:
    _claim_activation_token()
    initial = _absolute_command(initial)
    names = instance.InstanceNames.current_user()
    inst = instance.acquire(names)

    if isinstance(inst, instance.SecondaryInstance):
        try:
            # The primary answers its pipe only once its server is ready, so
            # a launch during its start waits out the whole start budget.
            inst.send(initial, _ready_budget()[1] + 15.0)
        except (instance.CommandRejected, UnicodeEncodeError):
            # CommandRejected: a healthy primary answered and rejected the
            # specific command. UnicodeEncodeError: a non-UTF-8 (surrogateescape)
            # argv path cannot be encoded into the UTF-16-LE wire frame at all
            # (raised inside protocol.encode, past SecondaryInstance.send's
            # OSError guard) — a healthy primary IS running, only this path is
            # unusable. Both mean the app is up; only this command failed.
            # Only an Open is safe to swallow this way (e.g. a bad/missing
            # forwarded path — the app did start, just not that file): report
            # it accurately instead of the generic "could not start" dialog.
            # Anything else (crucially ShutdownForUpgrade) must re-raise —
            # the installer's upgrade/uninstall step execs us with
            # --shutdown-for-upgrade and requires a non-zero exit code on
            # failure to know teardown didn't actually happen; swallowing a
            # rejection there would report a clean shutdown that never
            # occurred and let the installer proceed over a still-running
            # supervisor.
            if isinstance(initial, protocol.Open):
                ui.report_open_rejected(initial.path)
                return
            raise
        if isinstance(initial, protocol.ShutdownForUpgrade):
            inst.wait_for_exit(20.0)
        return

    # Primary instance.
    if isinstance(initial, protocol.ShutdownForUpgrade):
        inst.release()
        # No primary to tear down, but detached workers (template daemons)
        # may still hold the install directory locked (Windows-only hook).
        reap = getattr(instance, "reap_payload_processes", None)
        if reap is not None:
            reap(20.0)
        return

    paths = DesktopPaths.discover()
    paths.create()
    _spawn_desktop_integration(paths)
    token = _launch_token()
    job, process, port = _start_ready_server(paths, token)
    _start_window_host_at_launch(paths, port)

    # Dispatched off-thread like every other open: a hung Path.exists() or
    # xdg-open (stale network mount) must not stall run() before the
    # tray and pipe server exist, or the supervisor is alive but can't answer
    # ShutdownForUpgrade. A failed open is logged and ignored, never fatal.
    _spawn_open(port, initial, paths)

    try:
        login_enabled = startup.enabled()
    except OSError as error:
        paths.log(f"could not read sign-in setting, defaulting to off: {error}")
        login_enabled = False

    tray_handle = tray.start(port, login_enabled, paths)
    if update is not None:
        update.start_auto_checks(paths, tray_handle.set_update_available)
    pipe_requests: "queue.Queue[instance.Request]" = queue.Queue()
    pipe_thread = inst.serve(pipe_requests, paths.log)

    reason, upgrade_response = _event_loop(
        port, process, paths, tray_handle.actions, pipe_requests
    )
    try:
        _teardown(
            reason,
            upgrade_response,
            port=port,
            token=token,
            paths=paths,
            job=job,
            process=process,
            inst=inst,
            pipe_requests=pipe_requests,
            pipe_thread=pipe_thread,
            tray_handle=tray_handle,
        )
    finally:
        if reason is _ExitReason.RELAUNCH:
            # Drop the election lock BEFORE spawning the replacement process.
            # `PrimaryInstance.release()` is otherwise only ever called from
            # the early ShutdownForUpgrade branch above — the normal teardown
            # path just lets the process exit and the kernel drop the flock —
            # so without this call the lock stays held for as long as this
            # interpreter takes to unwind. If the freshly-Popen'd AppImage
            # reaches `instance.acquire()` before that happens, it gets
            # EWOULDBLOCK, demotes to a SecondaryInstance, and forwards to a
            # primary whose accept loop `_stop_pipe` (inside `_teardown`,
            # above) already shut down: the relaunch produces no app at all.
            # Releasing here, on the loop thread, before `_respawn_after_
            # relaunch`'s Popen, closes that window.
            #
            # In a `finally`, not after `_teardown` returns: by the time
            # `_teardown` can raise `SupervisorStoppedError` (the process
            # tree would not stop) it has already stopped the tray and the
            # pipe and run the graceful-shutdown request — the only thing
            # that didn't finish is the child process tree actually exiting.
            # A relaunch that skipped the respawn there would quit and never
            # come back for a failure that isn't otherwise fatal to the user
            # being able to run the app; respawning anyway costs nothing —
            # `_available_port()` already falls back past a port a lingering
            # old tree is still holding — so the new AppImage is launched
            # either way and the error still propagates to `__main__`, which
            # logs it exactly as it would for any other reason.
            inst.release()
            _respawn_after_relaunch(paths)


def _event_loop(
    port: int,
    process,
    paths: DesktopPaths,
    tray_actions: "queue.Queue[tray.TrayAction]",
    pipe_requests: "queue.Queue[instance.Request]",
) -> "tuple[_ExitReason, queue.Queue[int] | None]":
    """Services tray actions and pipe requests until something ends the
    session, then returns why (teardown itself lives in _teardown, so every
    exit reason takes the same path). The second element is the installer's
    pending UPGRADE response queue, answered only after teardown, else None.

    Ordering is load-bearing: pipe requests are polled even while an exit
    dialog is unanswered, so a ShutdownForUpgrade pre-empts it; forwarded
    opens are dispatched via _spawn_open, never awaited, so a hung open can't
    stall answering a concurrent ShutdownForUpgrade in its 20s window.

    `relaunch_requested` follows the same queue idiom as `exit_confirm`/
    `uninstall_confirm` (created here, not passed in): `_open_command` — run
    off this loop, on one of `_spawn_open`'s worker threads, for a forwarded
    `fused-render://relaunch` deep link — puts onto it instead of tearing the
    process down itself, so the actual teardown still happens here, on the
    loop thread that owns it."""
    exit_confirm: "queue.Queue[bool]" = queue.Queue()
    uninstall_confirm: "queue.Queue[bool]" = queue.Queue()
    relaunch_requested: "queue.Queue[None]" = queue.Queue()
    while True:
        while True:
            try:
                action = tray_actions.get_nowait()
            except queue.Empty:
                break
            if action is tray.TrayAction.OPEN:
                _spawn_open(port, protocol.OpenHome(), paths, relaunch=relaunch_requested)
            elif action is tray.TrayAction.OPEN_FILE:
                _spawn_file_dialog(port, paths, relaunch=relaunch_requested)
            elif action is tray.TrayAction.OPEN_LOGS:
                _spawn_call(paths, lambda: ui.open_path(paths.logs))
            elif action is tray.TrayAction.DEFAULT_APPS:
                open_default_apps = getattr(ui, "open_default_apps", None)
                if open_default_apps is not None:
                    _spawn_call(paths, open_default_apps)
            elif action is tray.TrayAction.CHECK_UPDATES:
                if update is not None:
                    _spawn_update_check(paths)
            elif action is tray.TrayAction.UNINSTALL:
                _spawn_uninstall_confirm(uninstall_confirm)
            elif action is tray.TrayAction.EXIT:
                _spawn_exit_confirm(exit_confirm)

        # Poll uninstall BEFORE exit: both confirmations resolve to a TRAY_EXIT,
        # but uninstall is the superset (it must deintegrate first). Checking
        # exit first would let a plain exit win a race where the user confirmed
        # both dialogs, silently skipping the cleanup they asked for.
        try:
            if uninstall_confirm.get_nowait():  # False (clicked No) just resumes
                # Reverse the first-launch desktop integration before exiting, so
                # nothing is left pointing at a binary the user is about to
                # delete. Best-effort and guarded: a missing hook (non-Linux) or
                # a failure must still let the app exit through the normal
                # teardown path below (tray stop -> pipe -> graceful shutdown ->
                # job.close()). Integration-only — never the app data or binary.
                if deintegrate is not None:
                    try:
                        deintegrate(paths)
                    except Exception as error:  # noqa: BLE001 - never blocks exit
                        paths.log(f"uninstall: deintegrate failed: {error}")
                return _ExitReason.TRAY_EXIT, None
        except queue.Empty:
            pass

        try:
            if exit_confirm.get_nowait():  # False (user clicked No) just resumes
                return _ExitReason.TRAY_EXIT, None
        except queue.Empty:
            pass

        try:
            relaunch_requested.get_nowait()
            return _ExitReason.RELAUNCH, None
        except queue.Empty:
            pass

        try:
            request = pipe_requests.get(timeout=0.25)
        except queue.Empty:
            request = None

        if request is not None:
            if isinstance(request.command, protocol.ShutdownForUpgrade):
                return _ExitReason.UPGRADE, request.response
            _spawn_open(port, request.command, paths, request.response,
                       relaunch=relaunch_requested)
        elif process.wait(0):
            return _ExitReason.SERVER_DIED, None


def _teardown(
    reason: _ExitReason,
    upgrade_response: "queue.Queue[int] | None",
    *,
    port: int,
    token: str,
    paths: DesktopPaths,
    job: Job,
    process,
    inst: instance.PrimaryInstance,
    pipe_requests: "queue.Queue[instance.Request]",
    pipe_thread: threading.Thread,
    tray_handle: tray.TrayHandle,
) -> None:
    """The one teardown path. Invariants, identical for every reason: the
    tray stops first, then the pipe, then the server — and job.close() runs
    exactly once before this function returns or raises."""
    tray_handle.stop()
    _stop_window_host()

    if reason is not _ExitReason.UPGRADE:
        # UPGRADE: the pipe thread is parked in its ShutdownForUpgrade
        # handler waiting on upgrade_response and stops itself once that is
        # answered below; a self-sent stop now would just time out against
        # the busy pipe.
        _stop_pipe(inst, pipe_requests, pipe_thread)

    error: SupervisorStoppedError | None = None
    if reason is _ExitReason.SERVER_DIED:
        # The child itself already died, but any Job-assigned grandchildren
        # must not be left to PyHANDLE GC timing — close deterministically
        # before raising.
        job.close()
        error = SupervisorStoppedError("Python server exited unexpectedly")
    else:
        _safe_graceful_shutdown(port, token, paths)
        exited = process.wait(int(_SHUTDOWN_TIMEOUT_S * 1000))
        job.close()
        if not exited and not process.wait(int(_SHUTDOWN_TIMEOUT_S * 1000)):
            error = SupervisorStoppedError("Python process tree did not stop")

    if upgrade_response is not None:
        upgrade_response.put(1 if error else 0)
        pipe_thread.join(timeout=10)

    if error:
        raise error


def _stop_pipe(
    inst: instance.PrimaryInstance,
    pipe_requests: "queue.Queue[instance.Request]",
    pipe_thread: threading.Thread,
) -> None:
    """Stop the pipe server under one overall deadline. `stop_serving()` is
    retried each iteration because a single poke can race `_serve_pipe`'s stop
    check. Requests drained here are real external traffic: a genuine
    ShutdownForUpgrade gets status 0 (teardown completes right after), all
    else gets 1. At the deadline, give up — the daemon thread is reaped at
    process exit, and blocking longer would stall job.close()."""
    deadline = time.monotonic() + _STOP_PIPE_TIMEOUT_S
    while pipe_thread.is_alive() and time.monotonic() < deadline:
        inst.stop_serving()
        try:
            request = pipe_requests.get(timeout=0.25)
        except queue.Empty:
            continue
        is_shutdown = isinstance(request.command, protocol.ShutdownForUpgrade)
        request.response.put(0 if is_shutdown else 1)
    pipe_thread.join(timeout=max(0.0, deadline - time.monotonic()))


def _safe_open(
    port: int,
    command: protocol.Command,
    paths: DesktopPaths,
    relaunch: "queue.Queue[None] | None" = None,
) -> bool:
    try:
        _open_command(port, command, relaunch)
        return True
    except OSError as error:
        paths.log(f"open failed: {error}")
        return False


def _safe_call(paths: DesktopPaths, action) -> None:
    """Run a tray action (Open app logs, ...) without letting an
    `OSError` from the opener unwind `run()` — a routine tray click must
    never tear down the already-running Job-owned server (same rule as
    `_safe_open`, generalized to actions that aren't a browser open)."""
    try:
        action()
    except OSError as error:
        paths.log(f"tray action failed: {error}")


def _safe_graceful_shutdown(port: int, token: str, paths: DesktopPaths) -> None:
    try:
        _graceful_shutdown(port, token)
    except OSError as error:
        paths.log(f"graceful shutdown request failed: {error}")


def _spawn_open(
    port: int,
    command: protocol.Command,
    paths: DesktopPaths,
    response: "queue.Queue[int] | None" = None,
    relaunch: "queue.Queue[None] | None" = None,
) -> None:
    """Open on a dedicated thread: `_open_command` can hang (Path.exists on a
    stale network mount, an opener on a stuck association) and the loop
    must stay free to answer a concurrent ShutdownForUpgrade. A forwarded
    command's response is put from this worker once the open finishes, so a
    hung open times out that client, not the loop. `relaunch` — the
    `_event_loop`-owned signal queue for `fused-render://relaunch` — is
    threaded straight through to `_open_command`; the initial-launch caller in
    `run()` (before `_event_loop` exists) leaves it None, which just degrades
    that one call site to the pre-Task-5 no-op for a relaunch link."""

    def worker():
        ok = _safe_open(port, command, paths, relaunch)
        if response is not None:
            response.put(0 if ok else 1)

    threading.Thread(target=worker, daemon=True, name="fused-render-open").start()


def _spawn_update_check(paths: DesktopPaths) -> None:
    """Run the manual update check off the loop — it blocks on network I/O and
    its own dialogs. update.check is self-guarded, so a second click while a
    check is already running is a no-op."""
    threading.Thread(
        target=update.check, args=(paths,), daemon=True, name="fused-render-update"
    ).start()


def _spawn_call(paths: DesktopPaths, action) -> None:
    """Run a tray action (Open app logs, ...) on a dedicated thread
    (same idiom as `_spawn_open`). These land on the loop thread that services
    tray actions AND pipe_requests, so they must not block it: on Linux
    `ui.open_path` -> `_xdg_open` waits up to `_XDG_OPEN_WAIT_S` on the child, so
    a slow/foreground `xdg-open` would otherwise stall the loop — and a
    concurrent ShutdownForUpgrade must still be answered inside the pipe
    server's 20s window, or the upgrade fails even though the app is running
    fine (the same reasoning as `_spawn_exit_confirm`). `_safe_call` keeps an
    `OSError` from the action from unwinding this daemon worker."""

    def worker():
        _safe_call(paths, action)

    threading.Thread(
        target=worker, daemon=True, name="fused-render-tray-action"
    ).start()


def _spawn_file_dialog(
    port: int,
    paths: DesktopPaths,
    relaunch: "queue.Queue[None] | None" = None,
) -> None:
    """Open-file dialog on a dedicated thread (bugbot #2): the supervisor's
    main loop has no message pump, but the backend's file dialog pumps its own
    internally — it just must not run on a thread another blocking call owns.
    The thread + lock idiom lives here (platform-neutral); the actual native
    dialog is `ui.pick_file()`. The lock drops a second click while one dialog
    is already open rather than stacking dialogs. `relaunch` is threaded
    through to `_safe_open` only for signature symmetry with `_spawn_open` —
    a user-picked file path is never a `fused-render:` deep link, so it never
    actually reaches the relaunch branch in `_open_command`."""
    if not _dialog_lock.acquire(blocking=False):
        return

    def worker():
        try:
            path = ui.pick_file()
        finally:
            _dialog_lock.release()
        if path:
            _safe_open(port, protocol.Open(path), paths, relaunch)

    threading.Thread(target=worker, daemon=True, name="fused-render-open-file").start()


def _spawn_exit_confirm(results: "queue.Queue[bool]") -> None:
    """Exit confirmation on a dedicated thread: the modal MessageBoxW must not
    block the loop, so a ShutdownForUpgrade arriving while it's up is still
    answered in the 20s window (the upgrade wins — the process exits and the
    dialog vanishes with it). A separate lock from the file dialog, so an open
    file picker doesn't make Exit unclickable."""
    if not _exit_dialog_lock.acquire(blocking=False):
        return

    def worker():
        try:
            results.put(ui.confirm_exit())
        finally:
            _exit_dialog_lock.release()

    threading.Thread(target=worker, daemon=True, name="fused-render-exit-confirm").start()


def _spawn_uninstall_confirm(results: "queue.Queue[bool]") -> None:
    """Uninstall confirmation on a dedicated thread — same idiom as
    `_spawn_exit_confirm`: the modal dialog must not block the loop, so a
    ShutdownForUpgrade arriving while it's up is still answered in the pipe
    server's window. A separate lock from the exit/file dialogs drops a second
    click while one uninstall dialog is already open rather than stacking them."""
    if not _uninstall_dialog_lock.acquire(blocking=False):
        return

    def worker():
        try:
            results.put(ui.confirm_uninstall())
        finally:
            _uninstall_dialog_lock.release()

    threading.Thread(
        target=worker, daemon=True, name="fused-render-uninstall-confirm"
    ).start()


def _open_command(
    port: int,
    command: protocol.Command,
    relaunch: "queue.Queue[None] | None" = None,
) -> None:
    if isinstance(command, protocol.Open):
        if command.path.lower().startswith("fused-render:"):
            # Lazy import: deeplink pulls in fastapi, which the supervisor must
            # not pay for on the common file-open path (only a fused-render:
            # link ever reaches here). deeplink.is_launch_url is the STRICT,
            # action-only `fused-render://launch` matcher (D128) — distinct from
            # _view_url_codec.is_launch_url below, which matches any URL.
            from fused_render import deeplink

            if deeplink.is_relaunch_url(command.path):
                # fused-render://relaunch (D273): signal the
                # event loop rather than tearing the process down HERE — this
                # runs on one of `_spawn_open`'s worker threads, and
                # `_teardown` (tray -> pipe -> graceful shutdown -> job.close)
                # must run on the loop thread that owns those queues/handles.
                # `_can_relaunch()` is the same capability probe
                # `_respawn_after_relaunch` uses for the actual respawn; a
                # backend that cannot respawn degrades to the untouched
                # pre-Task-5 behaviour below (no tab, no relaunch; same as
                # is_launch_url). `?reason=fda`
                # (deeplink.is_fda_relaunch_url) never reaches this branch —
                # the two match disjoint, mutually exclusive URL forms — so it
                # keeps falling through exactly as before.
                if relaunch is not None and _can_relaunch():
                    relaunch.put(None)
                return
            if deeplink.is_launch_url(command.path):
                # D128 launch: by this point in the primary the server is up
                # (and a forwarded Open reaches here only after startup). The
                # server-down banner just needs the app running — the page that
                # linked here reconnects on its own, so open NO tab (matching
                # macOS app.py).
                return
        if is_launch_url(command.path):
            # A `fused-render:` deep link or a `file:`/scheme:// URL: there is
            # no file to stat — route through the shared helper (deep link ->
            # /clone?src=, file: -> /view). The file: decode here supersedes the
            # branch's old _normalize_target: open_target_path (deeplink.py's
            # sibling in _view_url_codec) decodes the URI to a filesystem path.
            url = open_target_url(port, command.path)
        else:
            url = _view_url(port, Path(command.path))
    elif isinstance(command, protocol.OpenHome):
        url = f"http://127.0.0.1:{port}/"
    else:
        return  # StartInBackground / ShutdownForUpgrade carry no browser action
    _open_browser(url, _activation_token())


def _view_url(port: int, path: Path) -> str:
    if not path.exists():
        raise FileNotFoundError(f"file not found: {path}")
    fs_path = str(path if path.is_absolute() else Path.cwd() / path)
    return view_url(port, fs_path)


def _claim_activation_token() -> None:
    """Move this process's launch token (`XDG_ACTIVATION_TOKEN`, else
    `DESKTOP_STARTUP_ID`) out of the environment. `run()` calls it before
    anything is spawned: the token is single-use, so neither the server nor
    the window host may inherit it. A command forwarded from a secondary
    instance carries no token (`instance.py`'s wire frame holds only the
    command), so its open sends none."""
    global _activation
    xdg_token = os.environ.pop("XDG_ACTIVATION_TOKEN", None)
    startup_id = os.environ.pop("DESKTOP_STARTUP_ID", None)
    _activation = xdg_token or startup_id or None


def _activation_token() -> str | None:
    """The launch token for the first open that asks; None after that."""
    global _activation
    token, _activation = _activation, None
    return token


def _open_browser(url: str, activation_token: str | None = None) -> None:
    if "FUSED_RENDER_SUPERVISOR_NO_BROWSER" in os.environ:
        return
    host = _window_host or _resolve_window_host()
    if host is not None and host.open(url, activation_token):
        return
    ui.open_url(url, activation_token)


def _resolve_window_host():
    """Bridges a host that is still starting with an open that arrives before
    `_window_host` is set. `_host_paths` is None only when a caller drives
    `_open_browser` without going through `run()`; that open goes straight to
    the browser. Never starts a host itself — the only start is the one
    `run()` kicks off at launch (`_start_window_host_at_launch`); this just
    waits out that start, bounded by `_HOST_WAIT_S` (or the backend's
    `open_wait_s`), for an open that got here first."""
    if _host_paths is None:
        return None
    # A backend whose host is slow to start (Windows: .NET) may ask for longer.
    module = getattr(_backend, "windows", None)
    _host_attempt_done.wait(getattr(module, "open_wait_s", _HOST_WAIT_S))
    return _window_host


def _start_window_host_at_launch(paths: DesktopPaths, port: int) -> None:
    """Called once from `run()`, right after the server is ready: records
    `paths`/`port` for `_resolve_window_host` to wait on, and starts the host
    whenever the platform can run one at all, regardless of the
    `native_windows_enabled` preference — the host reads the preference from
    prefs.json itself once its socket is listening, and the preference PUT
    toggles it live afterwards (`apply` -> `set_enabled`)."""
    global _host_paths, _host_port
    _host_paths, _host_port = paths, port
    module = getattr(_backend, "windows", None)
    if module is not None and module.launchable():
        _start_window_host(paths, port)


def _start_window_host(paths: DesktopPaths, port: int) -> None:
    """Construct the host and hand its (blocking, up to ~10s) `start()` to a
    background thread — never fatal, and never something `run()` or an open
    waits out past `_HOST_WAIT_S`. Idempotent: a second call while one start
    is already in flight, after `_window_host` is already set, or once a
    shutdown is underway (`_host_stopping`), is a no-op. Any failure
    (construction or `start()`) leaves `_window_host` unset for the rest of
    the session; there is no retry."""
    global _host_starting
    module = getattr(_backend, "windows", None)
    if module is None:
        return
    with _host_start_lock:
        if _window_host is not None or _host_starting or _host_stopping:
            return
        try:
            host = module.WindowHost(paths, port)
        except Exception as error:  # noqa: BLE001 - windows are an enhancement
            paths.log(f"native windows unavailable, using browser tabs: {error}")
            return
        _host_starting = True
        _host_attempt_done.clear()

    def worker():
        global _window_host, _host_starting
        started_host = None
        try:
            if host.start():
                started_host = host
        except Exception as error:  # noqa: BLE001 - windows are an enhancement
            paths.log(f"native windows unavailable, using browser tabs: {error}")
        finally:
            with _host_start_lock:
                _host_starting = False
                orphan = started_host if _host_stopping else None
                if started_host is not None and orphan is None:
                    _window_host = started_host
            _host_attempt_done.set()
            if orphan is not None:
                orphan.stop()  # ready after shutdown began: nobody else will stop it

    threading.Thread(target=worker, daemon=True, name="fused-render-window-host").start()


def _stop_window_host() -> None:
    """Waits out a start already in flight (bounded by `_HOST_WAIT_S`) before
    taking `_window_host`, so a host that finishes starting during shutdown
    is stopped by `worker` itself (above) rather than published and then
    orphaned here with nothing left to stop."""
    global _window_host, _host_stopping
    with _host_start_lock:
        _host_stopping = True
        starting = _host_starting
    if starting:
        _host_attempt_done.wait(_HOST_WAIT_S)
    host, _window_host = _window_host, None
    if host is not None:
        host.stop()


def _window_host_environment(paths: DesktopPaths) -> dict[str, str]:
    module = getattr(_backend, "windows", None)
    if module is None:
        return {}
    return module.server_environment(paths)


def _can_relaunch() -> bool:
    """Whether the live backend can restart the app: `startup.appimage_path`
    (Linux) or `startup.respawn` (Windows)."""
    return hasattr(startup, "appimage_path") or hasattr(startup, "respawn")


def _respawn_after_relaunch(paths: DesktopPaths) -> None:
    """fused-render://relaunch, after `run()`'s call to `_teardown` above has
    already stopped the tray, pipe, and supervised server exactly as for
    TRAY_EXIT: spawn the AppImage on disk in its own session so it outlives
    this process, then let `run()` return — there is no parent process left
    to park behind (unlike mac's relauncher script, D273, which does have
    one). `getattr(startup, "appimage_path", None)` is the same capability
    probe `_open_command` used to decide whether to signal RELAUNCH at all —
    None here would mean a backend swap raced this between the signal and
    teardown, which should not happen in practice, but costs nothing to
    guard. `appimage_path()` itself returning None means this Linux process
    isn't running from an AppImage at all (an unpackaged dev supervisor) —
    nothing to Popen, so the process just exits."""
    # A staged update takes the relaunch over (Windows: the downloaded
    # installer is run now, with nothing of ours left running, and starts the
    # new version itself). False on every other platform and when nothing is
    # staged — see fused_render/update/__init__.py.
    from fused_render import update as _update

    if _update.apply_on_relaunch(paths.log):
        return
    appimage_path = getattr(startup, "appimage_path", None)
    appimage = appimage_path() if appimage_path is not None else None
    if appimage is None:
        # No AppImage: a backend with `startup.respawn` (Windows) starts its
        # own successor. There it has to be created outside the Job Object,
        # which only the backend knows how to do.
        respawn = getattr(startup, "respawn", None)
        if respawn is not None:
            try:
                respawn()
            except OSError as error:
                paths.log(f"relaunch respawn failed: {error}")
        return
    try:
        subprocess.Popen([str(appimage)], start_new_session=True, close_fds=True)
    except OSError as error:
        paths.log(f"relaunch respawn failed: {error}")


def _launch_token() -> str:
    return secrets.token_hex(32)  # 32 bytes == 256 bits, 64 hex chars


def _spawn_desktop_integration(paths: DesktopPaths) -> None:
    """Kick off best-effort user-level desktop self-integration on a daemon
    thread (Linux only; a no-op backend hook elsewhere). It shells out to
    update-mime-database / update-desktop-database, which must never delay the
    server/tray coming up — and it must never break startup, so any failure is
    swallowed inside the backend (log-and-continue) with a final guard here."""
    integrate = getattr(_backend, "integrate", None)
    if integrate is None:
        return

    def worker():
        try:
            integrate(paths)
        except Exception as error:  # noqa: BLE001 - integration is never fatal to startup
            paths.log(f"desktop integration failed: {error}")

    threading.Thread(target=worker, daemon=True, name="fused-render-integrate").start()


def _absolute_command(command: protocol.Command) -> protocol.Command:
    # A URL payload (a `fused-render:` deep link, a `file:`/scheme:// URI) is
    # not a filesystem path — prepending cwd would mangle it. Only resolve a
    # genuine relative path. (A `file:` URI is left intact here and decoded
    # later by open_target_url in _open_command, superseding the branch's old
    # _normalize_target file:// handling.)
    if (
        isinstance(command, protocol.Open)
        and not is_launch_url(command.path)
        and not Path(command.path).is_absolute()
    ):
        return protocol.Open(str(Path.cwd() / command.path))
    return command


def _current_python_dir() -> Path:
    return Path(sys.executable).resolve().parent


def _port_in_use(port: int) -> bool:
    """True if something is actively listening on the loopback port. A connect
    probe — the same one app.pick_port uses — is correct where a bind probe is
    not: a live listener reads as taken, but a port merely lingering in
    TIME_WAIT after a clean shutdown reads as free (TIME_WAIT refuses
    connects)."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.25)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def _available_port() -> int:
    """Prefer the branch's stable base port (1777 for a shipped build) so the
    server keeps the same origin across restarts — open browser tabs stay valid
    and per-origin localStorage (e.g. the onboarding tour's "seen" flag) isn't
    wiped every launch. Fall back to an OS-assigned ephemeral port only if the
    whole range is already serving."""
    base = branch_port()
    for port in range(base, base + 11):
        if not _port_in_use(port):
            return port
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _start_server(job: Job, paths: DesktopPaths, port: int, token: str):
    python_dir = _current_python_dir()
    python = Path(sys.executable)
    if not python.is_file():
        raise FileNotFoundError(f"private Python runtime not found: {python}")
    arguments = [
        "-I",
        *getattr(_backend, "PYTHON_FLAGS", ()),  # optional backend hook
        "-m", "fused_render.cli", "serve", "--no-browser", "--port", str(port),
    ]
    return job.spawn(
        python,
        arguments,
        environment={
            **paths.child_environment(_INSTANCE_ID, token, python_dir),
            **_window_host_environment(paths),
        },
        output=paths.logs / "server-console.log",
    )


def _ready_budget() -> tuple[float, float]:
    """(one attempt's wait, all attempts' waits together). The total is three
    default attempts, or one whole backend ceiling if that is longer: a server
    still alive and starting at the long ceiling is not killed and restarted
    (which only starts the slow import over), while one that dies early is
    retried with what is left."""
    attempt_s = getattr(_backend, "READY_TIMEOUT_S", _READY_TIMEOUT_S)  # optional hook
    return attempt_s, max(attempt_s, _START_ATTEMPTS * _READY_TIMEOUT_S)


def _wait_until_ready(process, port: int, token: str, timeout_s: float,
                      listening: list[float] | None = None) -> None:
    """Raises RuntimeError at once if the child dies, TimeoutError if it is
    alive but has not answered the probe within `timeout_s`. Appends the
    monotonic time the port first accepted a connection to `listening`."""
    def _poll() -> None:
        if process.wait(0):
            raise RuntimeError("Python server failed during startup")
        if listening is not None and not listening and _port_in_use(port):
            listening.append(time.monotonic())

    if not desktop_probe.wait_until_ready(
        port, token, timeout_s, instance_id=_INSTANCE_ID, on_poll=_poll
    ):
        raise TimeoutError("Python server did not become ready")


def _start_ready_server(paths: DesktopPaths, token: str):
    attempt_s, budget_s = _ready_budget()
    waited = 0.0
    last_error = None
    for attempt in range(_START_ATTEMPTS):
        timeout_s = min(attempt_s, budget_s - waited)
        if timeout_s <= 0:
            break
        port = _available_port()
        job = Job()
        process = None
        listening: list[float] = []
        t0 = time.monotonic()
        try:
            # job.spawn must be inside this try too: its failure modes
            # (FileNotFoundError, OSError) would otherwise escape the
            # loop and skip job.close() below.
            process = _start_server(job, paths, port, token)
            _wait_until_ready(process, port, token, timeout_s, listening)
            if not listening:  # bound between the last port check and the probe
                listening.append(time.monotonic())
            paths.log(f"server ready in {time.monotonic() - t0:.1f}s "
                      f"(attempt {attempt + 1}, {_listening_note(listening, t0)})")
            return job, process, port
        except (OSError, RuntimeError, TimeoutError, *_backend.SPAWN_ERRORS) as error:
            elapsed = time.monotonic() - t0
            paths.log(f"start attempt {attempt + 1} failed after {elapsed:.1f}s "
                      f"({_listening_note(listening, t0)}): {error}")
            waited += timeout_s if isinstance(error, TimeoutError) else elapsed
            job.close()
            if process is not None:
                process.wait(5000)
            last_error = error
    raise last_error or RuntimeError("Python server failed to start")


def _listening_note(listening: list[float], t0: float) -> str:
    """Spawn to port bound: the interpreter start and imports a cold start
    spends its time in, apart from the server's own startup after it."""
    if not listening:
        return "port never opened"
    return f"port open after {listening[0] - t0:.1f}s"


def _graceful_shutdown(port: int, token: str) -> None:
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/desktop/shutdown",
        method="POST",
        headers={"X-Fused-Desktop-Token": token, "Content-Length": "0"},
    )
    with urllib.request.urlopen(req, timeout=2) as resp:
        if resp.status != 200:
            raise OSError("Python server rejected graceful shutdown")
