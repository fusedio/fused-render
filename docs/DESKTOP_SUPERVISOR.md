# Desktop supervisor architecture

The **supervisor** is the windowless process that owns a Fused Render desktop
install: it elects a single instance, launches and supervises the Python
server as a child, shows the tray, forwards "open this file" requests from
secondary launches, and tears everything down cleanly (including on
upgrade). It lives in `fused_render/supervisor/`.

The supervisor is pure Python, organized as a
platform-neutral core plus a per-OS backend, so a new operating system is a new
*backend*, not a reimplementation of the run loop. Linux and Windows are the
out-of-process backends; macOS runs its own in-process app (below).

## Module layout

```
fused_render/
  desktop_probe.py            # token-verified readiness probe (all platforms)
  _view_url_codec.py          # fs-path -> /view URL codec (all platforms + frontend)
  paths.py                    # server-side desktop_instance() (id/token echo)
  app.py                      # macOS menu-bar app (its own in-process design; see below)
  supervisor/
    __main__.py               # entry: env-before-import, arg parse, fatal reporting
    core.py                   # the run loop / event loop / teardown (platform-neutral)
    protocol.py               # IPC wire frames (byte-stable)
    tray.py                   # tray retry loop + per-OS dispatch (portable)
    paths.py                  # DesktopPaths + child/self environment contract
    _backend.py               # sys.platform dispatch -> the one live backend
    _linux/                   # Linux backend
      tree.py                 # process-group / pid-namespace tree kill
      instance.py             # flock single instance + Unix-socket IPC
      startup.py              # XDG autostart .desktop toggle
      ui.py                   # zenity / kdialog / tkinter dialogs, xdg-open shell opens
      tray.py                 # StatusNotifierItem + dbusmenu over D-Bus
      integration.py          # user-level .desktop / MIME / icon self-integration
      windows.py, window_host.py  # native WebKitGTK app windows
    _win32/                   # Windows backend (browser tabs, no window host)
      _api.py                 # every Win32 call, as ctypes (stdlib only)
      job.py                  # Job Object tree kill, spawn_breakaway()
      instance.py             # named mutex + named pipe, payload sweep
      startup.py              # HKCU Run key toggle, launcher discovery, respawn
      ui.py                   # MessageBoxW, file/folder pickers, os.startfile
      tray.py                 # pystray tray (windows-desktop extra)
```

`core.py` and `__main__.py` reach every OS-specific capability **only** through
`_backend`. `_backend` dispatches on `sys.platform`, imports the matching
backend package, and re-exports its namespace; a platform with no backend
raises a clear `RuntimeError` at import. Because exactly one backend is ever
live per process, this is a module namespace, not an ABC — no runtime
polymorphism, no interface class standing in front of a single implementation.

## The backend seam contract

A backend must provide all of these names (see `_backend.__all__`):

| Name | What it must guarantee |
| --- | --- |
| `Job` | A supervised process group. `Job().spawn(python, args, environment=, output=)` starts the server as a child; `.close()` **kills the whole tree** — no orphaned render subprocesses survive the supervisor, even on hard exit. |
| `instance` | Single-instance election + IPC. `InstanceNames.current_user()`, `acquire(names)` → `PrimaryInstance` or `SecondaryInstance`; a secondary can `send(command, timeout)` a `protocol.Command` to the primary and `wait_for_exit(...)`; a primary can `serve(requests, log)` and `stop_serving()`. Names must stay stable across builds (see invariants). |
| `startup` | Autostart toggle: `enabled() -> bool`, `set_enabled(bool)`. Failure is non-fatal (logged; the tray checkbox simply reflects the real state). |
| `ui` | Native dialogs + shell opens: `alert(message)`, `confirm_exit() -> bool`, `report_open_rejected(path)`, `pick_file() -> str | None`, `open_path(path)`, `open_uri(uri)`, `open_url(url)`. `alert` must be usable for fatal reporting even when the rest of the backend failed to import (so `ui` imports only the stdlib at module level). |
| `SPAWN_ERRORS` | Tuple of extra exception types `Job.spawn` may raise beyond the stdlib `OSError`/`RuntimeError`/`TimeoutError` the run loop already handles (a stdlib-only backend such as Linux: `()`). |

A backend may also offer optional hooks, which `core` finds with `getattr`
and which are listed in `_backend.py`'s docstring: `integrate`/`deintegrate`
and `windows` (Linux), `update`, `PYTHON_FLAGS`, `startup.respawn`,
`instance.reap_payload_processes`, `ui.open_default_apps` and
`ui.set_app_identity` (Windows).

Readiness and shutdown are **not** in the backend — they are cross-platform and
live in `desktop_probe.py` + the server's `/api/config` and
`/api/desktop/shutdown`. Each launch publishes a per-launch instance id + 256-bit
token into the child/in-process server's environment (`paths.child_environment`
on Linux, `app.configure_desktop_instance` on macOS); the server echoes them
from `/api/config` and gates `/api/desktop/shutdown` on the token. The probe
polls until the echoed id + token match, so a decoy server holding the port
cannot satisfy startup.

## Platform matrix

| Capability | Linux (`_linux`) | Windows (`_win32`) | macOS (`app.py`) |
| --- | --- | --- | --- |
| Process model | out-of-process supervisor + child server | same | in-process server thread under the rumps app |
| Single instance | `flock` on `$XDG_RUNTIME_DIR/fused-render/supervisor.lock` | named mutex `Local\FusedRender.Supervisor.v1.<sid>` | pidfile + `/` probe (`find_running_server`) |
| IPC (forwarded opens) | Unix socket `supervisor.sock`, `protocol` frames | message-mode named pipe `\\.\pipe\FusedRender.Supervisor.v1.<sid>`, DACL: the user and SYSTEM, same frames | AppKit `openFiles:` / `openURLs:` delegates |
| No-orphans tree-kill | process group + `PR_SET_PDEATHSIG` (opt-in pid namespace) | Job Object, `KILL_ON_JOB_CLOSE`; child created suspended, no console window | *not guaranteed* (deferred; see below) |
| Leaving the tree on purpose | new session | `job.spawn_breakaway()` (`CREATE_BREAKAWAY_FROM_JOB`; the job sets `BREAKAWAY_OK`) | n/a |
| App windows | WebKitGTK window host, else browser tabs | browser tabs | AppKit windows |
| Tray | StatusNotifierItem over D-Bus | pystray | `rumps` status item + pinned-view popover |
| Autostart | XDG autostart `.desktop` | `HKCU\...\Run` value `FusedRenderDesktop` | not wired |
| Paths root | `~/.fused-render` (flat, shared with dev/CLI; cache under `$XDG_CACHE_HOME/fused-render`, runtime under `$XDG_RUNTIME_DIR`) | `~/.fused-render` (same; cache and runtime under `%LOCALAPPDATA%\FusedRender`) | `~/Library/Application Support/fused-render` |
| `/view` URL codec | shared `_view_url_codec` | shared `_view_url_codec` | shared `_view_url_codec` |
| Token readiness / shutdown | shared `desktop_probe` + `/api/*` | shared `desktop_probe` + `/api/*` | shared `desktop_probe` + `/api/*` |

The Windows backend's election, pipe, Job Object and autostart are stdlib
ctypes/`winreg`, so they run (and are tested) with no extra installed. Only the
tray and the pickers need the `windows-desktop` extra.

## Invariants (upgrade compatibility)

The only hard backward-compatibility constraint is narrow: **a newly-installed
supervisor must be able to shut down an already-installed older one during an
upgrade.** That requires two things to stay stable:

- the **lock/socket paths** (`supervisor.lock` / `supervisor.sock` under the
  runtime dir; on Windows the mutex and pipe names above), and
- the **`protocol` wire frames** a secondary sends (magic/version/opcode
  layout) must keep decoding.

Everything else — internal function shapes, module boundaries, the run-loop
structure — is free to change. The `__main__` **env-before-import** ordering is
also load-bearing (the desktop env, including the branch opt-out, must be
applied before anything under `fused_render` imports and caches a branch ref);
`tests/test_supervisor_env_ordering.py` exists precisely to guard it.

## Deliberately unshared: the macOS app architecture

macOS keeps its own in-process design in `app.py` (the rumps app runs the
uvicorn server on a daemon thread inside the same process) rather than adopting
the out-of-process supervisor. The one-line reason: **rumps needs to own the
AppKit main thread**, so the menu-bar app cannot also be a headless child of a
separate supervisor process without a larger rework. macOS has converged on the
genuinely shared pieces — the `_view_url_codec` and the `desktop_probe`
token-verified readiness/shutdown contract — but full supervisor convergence
(which would also give macOS the no-orphans guarantee it currently lacks) is
deferred.
