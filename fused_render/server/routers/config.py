import os

from fastapi import APIRouter, Depends, Header, HTTPException, Request

from fused_render import __version__, _flavor, _platform, capabilities, launcher, pty_session
from fused_render import calls as shell_calls
from fused_render import paths as _paths
from fused_render.installed import installed_version
from fused_render.server import dirpicker
from fused_render.server.common import get_start_dir
from fused_render._view_url_codec import canonical_fs_path
from fused_render.shell import fda as shell_fda
from fused_render.shell import prefs as shell_prefs
from fused_render.shell.storage import home_dir as shell_home_dir
from fused_render.shell.seed import fused_dir

router = APIRouter()


@router.get("/api/config")
def api_config(
    start_dir: str = Depends(get_start_dir),
    token: str | None = Header(default=None, alias="X-Fused-Desktop-Token"),
):
    from fused_render import engine as _engine
    from fused_render.paths import desktop_instance

    # First shell load: start the engine warm-up (fire-and-forget, once per
    # process). `effective_engine()` below uses the non-blocking probe.
    _engine.ensure_warm()

    config = {
        # Every path below goes out in the shell's canonical form
        # (fused_render/paths.py): forward slashes and an upper-case drive
        # letter on Windows, unchanged on macOS and Linux. The shell compares
        # these with the paths in its URLs, which have that form.
        "start_dir": canonical_fs_path(start_dir),
        "home": _paths.canon_native(os.path.expanduser("~")),
        # The roots the explorer can browse from: every drive letter on
        # Windows (which has no single "/" to start at), `["/"]` elsewhere.
        "fs_roots": _paths.list_roots(),
        # The Fused workspace dir (~/Fused, D81) — the sidebar's
        # "Fused" entry navigates here. Path only; the dir is created + seeded
        # at the process entry points (cli/app), not on this read.
        "fused_dir": _paths.canon_native(fused_dir()),
        # The fused-render package version, surfaced in the sidebar brand.
        "version": __version__,
        # Version installed on disk (bundle Info.plist), None when unpackaged.
        # Drifts from `version` after a DMG install replaces the bundle under
        # this still-running process — the shell then asks for an app restart.
        "installed_version": installed_version(),
        # Is this server a DEV RUN (scripts/dev.sh exports FUSED_RENDER_DEV=1)?
        # The shell's status banner asks because its update prompt is a lie
        # here: `version` is whatever the checkout says, while the bundle in
        # the tab was rebuilt by the vite watch seconds ago — so a version bump
        # or a branch switch popped a blocking "refresh to update" modal at a
        # developer who is already looking at the newest code.
        # Read per request, like `engine` below: the env belongs to the
        # launcher, and nothing in a packaged app ever sets it.
        "dev": os.environ.get("FUSED_RENDER_DEV") == "1",
        # Which /api/run engine is in effect (D69/§20): "fused" | "builtin".
        # Read per request — it can change under the Preferences switch.
        "engine": shell_prefs.effective_engine(),
        # The call-log store (calls.py). A call-log file is APPENDED TO by the
        # act of viewing it, so a page watching one reloads, re-reads, appends,
        # and reloads again. Watching it is never useful either — the viewers
        # that want live updates (log_studio's Tail) poll instead, precisely so
        # a reload cannot rebuild the frame mid-poll. Keyed off this prefix +
        # suffix so generic templates (code, duckdb, tree) need to know
        # nothing about the call log.
        #
        # Canonicalized on the way out, through the one seam every path the
        # runtime holds goes through, so the prefix test in `isCallLog` fires.
        "calls_dir": canonical_fs_path(os.path.abspath(shell_calls.store_dir())),
        "calls_suffix": shell_calls.SUFFIX,
        # Where shell code may write SCRATCH files — bytes the app made and can
        # remake, never the user's own documents. `~/.fused-render/cache`, under
        # the same branch-aware home every other piece of shell state lives in
        # (storage.home_dir), so a worktree's leftovers are its own. It exists so
        # a surface that has to put bytes somewhere has ONE answer that is not
        # the user's home: the image playground's webcam captures are the first,
        # and a capture in `~/ai/images` — a folder the user browses, holding
        # renders — is a file nobody can tell from a generated one. Path only;
        # whoever writes there creates it, exactly as `fused_dir` above is a
        # path and not a mkdir on this read. Canonicalized for `calls_dir`'s
        # reason.
        "cache_dir": canonical_fs_path(
            os.path.abspath(os.path.join(shell_home_dir(), "cache"))),
        # Whether POST /api/fs/pick-folder can raise a REAL OS folder dialog
        # here (server/dirpicker.py). A template asking the user where to write
        # something uses the native chooser when this is true and its own in-page
        # dialog when it is false — a hosted or headless deploy has no GUI
        # session to raise a modal into, and must never be left waiting on one
        # nobody can see. Read per request: on macOS the answer depends on
        # whether an AppKit run loop is up, which is a property of the process,
        # not of the build.
        "native_dir_picker": dirpicker.available(),
        # Whether the Bots feature exists here. The server never runs bots on
        # Windows (server/app.py: no election, `/api/bots/*` answers 503), so the
        # shell drops the pulse poll off this, and the sidebar entry and the page
        # too unless Experts are on: those are task sessions, not bots
        # (docs/experts.md), and the page then lists them alone.
        "bots_available": capabilities.supported("bots"),
        # Which OS-bound features exist on this platform at all
        # (fused_render/capabilities.py): `{feature: bool}`. The shell hides an
        # entry point whose feature is false here. A feature's own `*_available`
        # flag still says whether it is usable in this process.
        "capabilities": capabilities.snapshot(),
        # Whether THIS process has the launcher panel (the ⌥Space search over
        # the apps; fused_render/launcher_panel.py) to show on request: the
        # packaged macOS app installs the hook, a `fused-render serve` has no
        # panel. The Claude rail's Search door stands off this
        # (POST /api/launcher/show). Read per request, like `engine`.
        "launcher_available": "show" in launcher.native_hooks,
        # Whether the status-bar terminal can start here: always off Windows,
        # and on Windows only with pywinpty (the `[cli]` extra) installed. The
        # shell hides the terminal button and `fused.terminal` refuses off this.
        "terminal_available": pty_session.terminal_available(),
        # Is this window a workspace (tabs on the left, D1514)? Here and not
        # only in /api/prefs because the shell must know before its first
        # render whether it is a tab host; prefs are read after it.
        "workspace_tabs_enabled": shell_prefs.workspace_tabs_enabled(),
        # The command language of the shell that terminal opens ("posix",
        # "pwsh", "powershell", "cmd"): the shell spells `cd <dir> && <cmd>`
        # for it when it types a command for the user.
        "terminal_shell": _platform.default_shell_kind(),
    }
    # Self-update state (update/mac.py, update/linux.py) — present only when
    # this platform started an in-app manager (mac, or Linux running from an
    # AppImage); the shell shows the sidebar badge / install panel off this.
    # Rides this endpoint so the ServerStatusBanner poll carries it.
    from fused_render import update as self_update

    if (update_manager := self_update.manager()) is not None:
        config["update"] = update_manager.status()
    # Full Disk Access nudge state (shell/fda.py) — present only on the
    # packaged mac app when the probe is conclusive; absent = render nothing.
    if (fda := shell_fda.snapshot()) is not None:
        config["fda"] = fda
    # First-run wizard flag (shell/onboarding.py) — always present; the shell
    # auto-shows the wizard while both timestamps are null.
    from fused_render.shell import onboarding as shell_onboarding

    config["onboarding"] = shell_onboarding.snapshot()
    # The app's deep-link scheme and the name the shell shows for it
    # (fused_render/_flavor.py).
    config["scheme"] = _flavor.scheme()
    config["display_name"] = _flavor.display_name()
    # The .app folder's name as Finder and System Settings list it: the one
    # this process runs from when packaged (an install from before the
    # rename may still be "FusedRender"), else `_flavor.bundle_name()`.
    from fused_render import installed

    config["bundle_name"] = installed.running_bundle_name() or _flavor.bundle_name()
    if instance := desktop_instance():
        config["desktop_instance"] = {"id": instance[0]}
        if token == instance[1]:
            config["desktop_instance"]["token"] = instance[1]
    return config

@router.get("/api/desktop/ready")
def api_desktop_ready(
    token: str | None = Header(default=None, alias="X-Fused-Desktop-Token"),
):
    # Readiness probe (desktop_probe.matching_server): echoes only the launch token, touching no heavy subsystem, so a slow cold-start subsystem can't make the supervisor kill a healthy server.
    from fused_render.paths import desktop_instance

    instance = desktop_instance()
    if instance is None:
        return {}
    echo = {"id": instance[0]}
    if token == instance[1]:
        echo["token"] = instance[1]
    return {"desktop_instance": echo}

@router.post("/api/desktop/shutdown")
def api_desktop_shutdown(
    request: Request,
    token: str | None = Header(default=None, alias="X-Fused-Desktop-Token"),
):
    from fused_render.paths import desktop_instance

    instance = desktop_instance()
    if instance is None:
        raise HTTPException(status_code=404, detail="desktop supervisor is not active")
    if token != instance[1]:
        raise HTTPException(status_code=403, detail="invalid desktop supervisor token")
    uvicorn_server = getattr(request.app.state, "uvicorn_server", None)
    if uvicorn_server is None:
        raise HTTPException(status_code=503, detail="server shutdown is not ready")
    uvicorn_server.should_exit = True
    return {"ok": True}
