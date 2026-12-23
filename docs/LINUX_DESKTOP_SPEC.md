# Linux desktop supervisor — spec + acceptance gates

Status: **in progress.** This document is gates-before-code: the behavioral
contract below is the **requirements, stated user-first**, each with an
acceptance gate. Where sockets/XDG/namespaces make a problem simple, the Linux
backend solves it the Linux-native way.

The current desktop architecture and the per-OS backend seam this plugs into
live in [`DESKTOP_SUPERVISOR.md`](DESKTOP_SUPERVISOR.md). Linux support is a new
`fused_render/supervisor/_linux/` package plus one dispatch branch in
`fused_render/supervisor/_backend.py` — **no changes to `core.py`**. The seam
`core.py` consumes is: `Job` (a supervised process tree with `.spawn(...)` and
`.close()` = tree-kill), `instance` (single-instance election + IPC), `startup`
(autostart toggle), `ui` (native dialogs/shell), and `SPAWN_ERRORS`.

## Goal

Ship Fused Render as a single-file Linux desktop app with the user-visible
guarantees a desktop app owes — single instance, file "Open with", tray,
start-at-login, no orphaned process trees on crash, clean upgrade — packaged as
an **AppImage** (download, `chmod +x`, run; no admin, no package-manager
matrix).

## Requirements → Linux mechanism

| Concern | Linux mechanism (`_linux`) |
| --- | --- |
| Single instance | `flock(LOCK_EX\|LOCK_NB)` on `$XDG_RUNTIME_DIR/fused-render/supervisor.lock`. The kernel releases the lock on **any** death including `SIGKILL`, so a crashed primary never blocks the next launch. |
| IPC (secondary → primary) | Unix stream socket (`supervisor.sock`) in the same `0700` runtime dir, socket mode `0600`; carries the **identical** `protocol.py` frames with a 4-byte status reply. |
| Process-tree kill | **baseline**: `start_new_session` (setsid) + `PR_SET_PDEATHSIG(SIGKILL)` via `prctl` in a `preexec_fn`, with `killpg` for deliberate teardown. **strong**: wrap the server in an unprivileged user+pid namespace (`unshare --user --map-root-user --pid --fork --kill-child`) so the kernel reaps every descendant when ns-init dies. Selected by `FUSED_RENDER_LINUX_TREE_KILL` (`pgroup` default, `namespace` opt-in); the gate decides which ships by default. |
| Tray | Native **StatusNotifierItem over D-Bus** (`dbus-fast`); works on any StatusNotifier host — waybar, KDE, AppIndicator-GNOME. No X11/XEmbed, so it renders on Wayland. Absence on a session with no StatusNotifier host (stock GNOME w/o extension) is an accepted degraded mode (gate (c)). |
| Start at login | `~/.config/autostart/fused-render.desktop` (`$XDG_CONFIG_HOME` honored). |
| Dialogs / shell-open | `_linux/ui.py`: first available of `zenity` → `kdialog` → bundled tkinter; `xdg-open` for open_path/open_uri/open_url (same pattern as `server.py`'s reveal-in-file-manager). |
| Paths | Durable state IS the flat dotdir `~/.fused-render` — the same dir the dev/CLI and macOS app use, shared by design (all user config in one known place); `logs/` and `temp/` are subdirs of it. Disposable cache stays OS-native at `$XDG_CACHE_HOME/fused-render` (fallback `~/.cache`), runtime at `$XDG_RUNTIME_DIR/fused-render` (fallback: a `0700` dir under cache when `XDG_RUNTIME_DIR` is unset). |
| Installer / upgrade | Replace the `.AppImage` file; old instance shuts down via the same `--shutdown-for-upgrade` command over the socket. |

The `.desktop` `Exec` uses `%u` (a **single** URL/file field code), not `%F`,
because `protocol.parse_args` accepts exactly one argument. `%u` rather than
`%f` because the same entry must receive both plain file paths (from a file
manager's "Open with") **and** `fused-render://` deep-link URLs (from the
`x-scheme-handler/fused-render` registration, §26/D110) — `%f` is files-only and
would never carry a URL. A multi-file "Open with" therefore launches one
instance per file; the second and later instances forward their open to the
primary over the socket and exit, exactly as a second manual launch does — the
desktop environment coalesces, the supervisor never sees more than one argument
per process. A deep link routes to the server's `/clone?src=…` link router
instead of a `/view` URL; the same shared mapping (`_view_url_codec`) macOS
uses, so an OS-delivered link resolves identically everywhere.

The associations themselves register out of the box, with no third-party
AppImage integrator: at first supervisor start the app self-integrates its
`.desktop`, MIME package, and icon into the user's `$XDG_DATA_HOME` (D130).
Following the macOS "Alternate rank" tiering (D129), an extension with a
standard shared-mime-info type registers under that type and a custom
`application/x-fused-render-<token>` glob type is minted only for orphan
extensions the shared database doesn't name; no `xdg-mime default` is set for any
file type (only for the deep-link scheme), so the user's chosen default apps are
never stolen.

## Acceptance gates (go / no-go)

- **(a) No orphans on `SIGKILL` of the supervisor.** Server + template daemons
  all die. This is the riskiest guarantee; it is encoded as a CI
  test (`tests/test_supervisor_linux_tree.py`) so it is enforced forever, not
  just measured once.
- **(b) Port does not clash** with a running dev server (ephemeral port; the
  run loop already retries 3 ports).
- **(c) Tray** works on any StatusNotifier host — waybar (Hyprland), KDE, and a
  GNOME with an AppIndicator extension — and its *absence* on a session with no
  StatusNotifier host (stock GNOME) still leaves the app fully usable — browser
  reachable and a second launch forwards (opens home) instead of double-serving.
- **(d) Open-with** association works out of the box (the app self-integrates its
  `.desktop`/MIME/icon at first supervisor start, D130), and `fused-render://`
  deep links route to `/clone` (D110). No third-party AppImage integrator needed.
- **(e) Upgrade** = replace the file while running; the old instance shuts down
  via `--shutdown-for-upgrade`.
- **(f) Runs on the two oldest supported targets** — Ubuntu 22.04 + Debian 12 —
  with **no FUSE2 assumption** (type-2 / static-runtime AppImage).

### Which gates run where

| Gate | Where verified |
| --- | --- |
| (a) no-orphans | `tests/test_supervisor_linux_tree.py` in CI (Linux runner) + manual `kill -9` walk on a VM |
| (b) port clash | unit + manual |
| (c) tray / degraded mode | **manual** — headless CI cannot see a tray; KDE + stock-GNOME VMs |
| (d) open-with / deep links | self-integration + MIME tiering + deep-link routing are unit-tested in CI (headless); the actual DE association + a `fused-render://` click are **manual** — need a desktop session |
| (e) upgrade | **manual** — replace-file-while-running walk |
| (f) 22.04 / Debian 12 | AppImage build smoke in CI + **manual** VM walk |

Gates (c), (d), (e), (f)-manual are a desktop-session checklist that headless CI
cannot exercise; they are signed off on a VM before release and recorded in the
Decision section below.

## Non-goals / accepted trade-offs

- **Tray fragmentation.** With a native StatusNotifierItem the icon renders on
  any StatusNotifier host (waybar, KDE, AppIndicator-GNOME); it is absent only
  where no such host runs (stock GNOME w/o extension) → no icon. Accepted:
  everything is reachable via the browser and a re-launch. There is no
  cross-desktop Linux "default apps" settings page, so the tray has **no
  "Default apps..." item** (rather than a dead entry). `_linux/ui.open_default_apps` still exists and raises `OSError`
  for any other caller, a logged no-op. Cosmetic, not a launch blocker.
- **Template daemons that outlive the server on purpose** (tile daemons started with `start_new_session`): under either tree-kill they die
  with the app, differing from dev/macOS — an accepted trade-off.
- **glibc floor.** python-build-standalone needs glibc ≥ 2.17; `[bundled]`
  manylinux wheels (duckdb, pyarrow…) have their own floors, as do the wheels a
  template's own `pyproject.toml` resolves at runtime (rasterio, geopandas…). Ubuntu 22.04 /
  Debian 12 clear all of them. musl/Alpine is out of scope.
- **x86_64 only** first. aarch64 is a follow-up once the pipeline exists.

## Native app windows (WebKitGTK window host)

Linux gets the same native windows macOS has (home window, one window per app
with focus-or-open, external links to the default browser, the **Native
windows** preference), decision D1314.

**Design.** A separate process, `fused_render/supervisor/_linux/window_host.py`
(GTK3 + WebKit2 4.1 through PyGObject), is spawned by the supervisor once, *after*
the server is ready, in its own `Job` so it dies with the supervisor. It starts
whenever the platform can run one at all (a display plus the toolkit typelibs),
regardless of the `native_windows_enabled` preference — the host reads that
preference from prefs.json itself, once its socket is listening, for its
initial enabled state, and the preference is applied live afterwards. A
preference PUT writes prefs.json before it calls `apply`, so a write that
races the host's startup is already on disk by the time the host reads it;
nothing is lost, and no command dispatches before that read. It listens on
`$XDG_RUNTIME_DIR/fused-render/window-host.sock`
(`window_host_ipc.py`: one JSON line in, one out; `ping`, `open`, `set_enabled`,
`quit`). Callers:

| Caller | Path |
|---|---|
| Supervisor open / OPEN_HOME / tray | `core._open_browser` asks the host, else `xdg-open` |
| Preference toggle | `native_hooks["apply"]` -> `set_enabled`; off closes every window and the host declines opens |

The server only installs hooks when the supervisor put
`FUSED_RENDER_WINDOW_HOST_SOCKET` in its environment, so `fused-render serve`
and macOS behave exactly as before. Preferences reports
`native_windows.available` on Linux while the host answers a ping, or while
the supervisor says one could run here (`FUSED_RENDER_WINDOW_HOST_LAUNCHABLE`)
even though the preference being off left none running to ping.

**GPU rendering.** The host leaves WebKitGTK's DMABUF (GPU) renderer on:
CPU compositing (`WEBKIT_DISABLE_DMABUF_RENDERER=1`) makes scrolling slow on
shadow-heavy pages. Setting that variable in the environment still turns the
renderer off. With the renderer on, the host marks each page
`data-gpu-rendering` at document start. This renderer draws some opacity fades
wrong: the faded element vanishes for a few frames as the fade lands. The
stylesheets turn those fades off under the mark: the route fade on `#content`
and the rail peek's transitions.

**Fallback matrix.** Every row ends in `xdg-open` browser tabs, logged once to
`logs/supervisor.log` (and `logs/window-host.log` for the host's own reason):

| Condition | Result |
|---|---|
| PyGObject not installed | host exits with code 3, tabs |
| `gir1.2-webkit2-4.1` / `webkit2gtk-4.1` missing | same |
| No `WAYLAND_DISPLAY` / `DISPLAY` | host is not started, tabs |
| `FUSED_RENDER_NO_NATIVE_WINDOWS=1` | host is not started, tabs |
| Host crashes or stops answering | tabs for the rest of the session (no respawn) |
| Preference off | host declines `open`, tabs |

**Dependencies.** WebKitGTK and GTK are the *system's*, never bundled. The
`[linux-desktop]` extra adds `PyGObject>=3.48,<3.51` (Linux marker). It has no
manylinux wheel, so it compiles from the sdist at install/build time against
`libgirepository1.0-dev` and `libcairo2-dev` (CI and release jobs install them)
and links the user's `libgirepository-1.0` at run time. 3.51+ needs
girepository-2.0 (glib >= 2.80), which Ubuntu 22.04 lacks. The AppImage build
fails if a GTK/WebKit/girepository/GStreamer library lands in the bundle.
Per-distro runtime packages: Debian/Ubuntu `gir1.2-webkit2-4.1`
(+ `libgirepository1.0-1` and GTK3 via `python3-gi`-style installs), Arch
(Omarchy) `webkit2gtk-4.1`, Fedora `webkit2gtk4.1`.

**Known limitations.**

- **Omarchy / no-GStreamer WebKitGTK:** Omarchy's `webkit2gtk-4.1` ships without
  GStreamer plugins, so HTML5 audio/video aborts the web process. The host
  handles `web-process-terminated` with a "page stopped unexpectedly" view and a
  Reload link; media pages do not play in a native window on such a system
  (install the GStreamer plugin packages, or turn the preference off).
- Sub-frame vs main-frame cannot be told apart on WebKit2 4.1 navigation
  actions. For a target that needs `xdg-open` (a launch-service scheme, or
  external **http(s)**) the host only hands off on a user-gesture link click
  or form submission; anything else (a script-driven `location.href`, a
  sub-frame's own back/forward or reload) is left to the page — so a user
  clicking a genuine external link *inside* a third-party iframe still opens
  the browser, same as a top-level click, and a script-driven external
  `location.href` navigates the window in place rather than opening the
  browser. A script-driven navigation to a launch-service scheme
  (`fused-render:`, `mailto:`, ...) is still always handed to `xdg-open`,
  regardless of frame — WebKit cannot load those itself either way.
- `window.open("")` blank popups are blocked.
- Wayland ignores window positioning; only size is restored.

**To verify on a real Linux desktop (not CI, not macOS):** a window opens and
renders the shell; second open of the same app focuses it; external link opens
the default browser; toggling the preference closes/re-enables windows; killing
the host mid-session degrades to tabs; behaviour on Ubuntu 24.04, Omarchy and a
machine with no WebKitGTK; the AppImage build and its `import gi` smoke in CI.

## Browser tabs in the window host (D1762)

SPEC §58 on Linux, same `fusedBrowser` protocol as macOS
(`browser_policy.py`), so the frontend is unchanged.

- **Views.** Each window holds a `Gtk.Overlay`: the shell view is the main
  child, and each browser tab is one more WebKitWebView overlaid on its slot
  (`_linux/browser_gtk.py`; the per-window pure controller is
  `_linux/browser_tabs.py`). Views are created lazily, hidden for a null
  rect, and reaped on `bye`, a host document reload or a web-process crash.
- **Layering (BT-6).** The page must not cover the shell's menus, tooltips
  and modals, which live in the shell view below it. Holes are cut out of the
  view's own drawing with a cairo even-odd clip, `block` and `dim` are painted
  over it, and its pointer region is its box minus the holes
  (`input_shape_combine_region`, `set_overlay_pass_through` for `block`).
  Without pycairo a view with any hole, block or dim is hidden while covered
  (degraded: the page vanishes behind a menu instead of showing around it).
- **BT-10.** The handler is registered on the shell view and also visible to
  subframes, so a user script in the top frame makes its `postMessage` carry
  a per-window nonce; the host drops messages without it.
- **Pick (BT-13, D1763).** The Comment round's Element mode asks the host
  `pick {id, n, x, y, w}`; the host runs a script in the view's isolated
  world "fused-pick" (`evaluate_javascript`, top frame only) and answers with
  the element's id, path, tag, text and box, or null. `hello` reports `pick`
  when WebKit has `evaluate_javascript_finish`; a missing entry, hidden view
  or script error answers null.
- **Profiles (BT-15).** One WebContext per profile, with its own cookie store
  under the state dir.
- **Not on Linux.** The chat's browser tools, the Browser expert, quick actions,
  and "Learn from my browsing" (they need the Chromium engine's DevTools).
- **Gating.** `browser_enabled` (the one "Browser" switch, D1801), off by default; Settings shows the row
  when native windows are usable. Under it "Assisted calls and suggested actions" (`browser_assist_enabled`, D1815),
  off by default: suggestion pills and the bar's ear are not drawn while it is off.

## Tree-kill mechanism — measurement & decision

Two candidates, both implemented thin behind `_linux/tree.py`, selected by
`FUSED_RENDER_LINUX_TREE_KILL`:

- **`pgroup` (baseline, default).** `PR_SET_PDEATHSIG(SIGKILL)` kills the direct
  child when the supervisor dies; `killpg` on the session handles deliberate
  teardown. **Known gap:** a grandchild that calls `setsid` itself escapes the
  process group — those are not guaranteed reaped on supervisor crash.
- **`namespace` (strong, opt-in).** `unshare --user --map-root-user --pid --fork
  --kill-child` makes the server pid-1 of a private pid namespace; the kernel
  tears down the whole namespace when pid-1 dies, and `--kill-child` propagates a
  supervisor kill down. Airtight, but depends on unprivileged userns being
  enabled (default on Ubuntu/Fedora/Debian ≥ 12, sometimes disabled by
  hardening).

**Decision (default committed, pending the VM walk):** `pgroup` ships as the
default (`FUSED_RENDER_LINUX_TREE_KILL` unset → `pgroup`); `namespace` is
opt-in. Rationale: `pgroup` has no host prerequisite, so it works on every
target including hosts that disable unprivileged userns by hardening;
`namespace`'s airtight escaped-grandchild guarantee is available for operators
who want it and whose hosts allow userns. This is revisited to make `namespace`
the default only if the VM walk shows userns is reliably available across the
target matrix AND the escaped-grandchild case matters in practice (the escaping
daemons the app spawns — tile daemons — are the same ones the spec
already accepts dying with the app). `tests/test_supervisor_linux_tree.py`
measures both mechanisms wherever userns is available.

## Decision record (gate results)

- **(a) no-orphans — partially enforced in CI, full guarantee pending VM.**
  `tests/test_supervisor_linux_tree.py` runs in the `linux-desktop` CI job. On a
  stock GitHub runner unprivileged userns is usually unavailable, so only the
  `pgroup` parametrization runs there — it enforces "the direct child dies when
  the supervisor is SIGKILLed" and "job.close() reaps the same-session tree" on
  every push. The `namespace` parametrization (and thus the escaped-grandchild
  guarantee) runs only where userns is enabled: a self-hosted/privileged runner
  or the manual VM walk. **Action for the VM walk:** confirm on Ubuntu 22.04 +
  Debian 12 that `kill -9` of the supervisor leaves zero `fused`/server
  processes under each mechanism the host supports.
- **(b)–(f):** pending the manual VM walk (see the "Which gates run where"
  table). The AppImage build + its import/`_child.py` smoke tests run in
  the CI job (a slice of (f)); tray/dialogs/upgrade are the manual
  desktop-session checklist. For **(d)** the logic below the DE boundary is now
  CI-tested headlessly — the standard-MIME tiering + XML/MimeType generation
  (`tests/test_file_associations.py`, `tests/test_mime_package.py`), the
  self-integration file-writing + idempotence + tool invocation
  (`tests/test_supervisor_linux_integration.py`), and the deep-link routing
  (`tests/test_supervisor_deep_link.py`) — so only the DE actually honoring the
  association and a real `fused-render://` click remain for the VM walk.

_The manual VM sign-off (KDE + stock-GNOME, Ubuntu 22.04 + Debian 12) is
recorded here at release time._
