"""Windows in-app updater (Inno Setup installer) (docs/WINDOWS_NATIVE_DESIGN.md
section 5.3). A silent background loop checks the signed manifest and surfaces
a newer version only through /api/config's `update` field — the shell shows a
badge. Downloading happens solely on an explicit POST /api/update/install (or
the "Automatically download updates" preference).

The state machine, the throttle, the Activity-dock job mirroring, the cancel
flag and the shared constants all live in `update/_manager.py`
(`UpdateManager`), shared with `update/mac.py` and `update/linux.py`. This
module supplies only what is Windows-specific.

ONE install path, and it is STAGED, like the macOS bundle and unlike the
AppImage: Windows will not replace an exe or a .pyd that is loaded, so nothing
can be swapped under the running app. "Installing" here means: download the
installer, verify its SHA-256 against the ed25519-signed manifest
(`common.download_verified`), and park it in the updates directory with a stamp
(`_windows_stage`). From then on `installed.installed_version()` reports the
staged version, which drifts from `__version__` and raises the same restart
card every other platform shows. The restart is `fused-render://relaunch`: the
supervisor tears the app down and, instead of respawning it, runs the staged
installer silently (`fused_render.update.apply_on_relaunch` ->
`_windows_stage.apply_staged`). Setup — the same one a user double-clicks —
stops anything left (`--shutdown-for-upgrade`), swaps the payload directory,
and starts the new version (`/RELAUNCH=1`); if it fails it restarts the old
one, and the next boot drops the staged file so the update is offered again.

The installer is UNSIGNED (no Authenticode): the manifest signature is the
whole trust chain, exactly as it is for the DMG and the AppImage.

Everything runs on worker threads and never raises out of the manager.
"""
from __future__ import annotations

import logging
import os
import threading

from fused_render import __version__, _flavor
from fused_render.update import _manager as _base
from fused_render.update import _windows_stage as stage
from fused_render.update import common

logger = logging.getLogger("fused_render.update")

# Overridable for staging/E2E tests (point a test build at a test manifest).
# Safe to expose: the manifest must still verify against the pinned ed25519
# key, so redirecting the URL alone cannot feed the updater different bytes.
# The prefix is the one installs from before the removal (D1359) polled.
MANIFEST_URL = os.environ.get(
    "FUSED_RENDER_UPDATE_MANIFEST_URL",
    f"https://d2ic19jpchjovp.cloudfront.net/{_flavor.release_prefix()}-windows/latest.json")

# Re-exported from update/_manager.py so `windows.<name>` resolves for every
# test that patches it — see mac.py's identical block (UpdateManager._const()
# prefers the concrete subclass's own module over _manager.py's).
JOB_PREFIX = _base.JOB_PREFIX
PHASE_DOWNLOADING = _base.PHASE_DOWNLOADING
PHASE_INSTALLING = _base.PHASE_INSTALLING
INSTALL_HEARTBEAT_S = _base.INSTALL_HEARTBEAT_S
DEV_MANAGER_ENV = _base.DEV_MANAGER_ENV
MIN_CHECK_GAP_S = _base.MIN_CHECK_GAP_S
FAILED_CHECK_GAP_S = _base.FAILED_CHECK_GAP_S
CANCELLED_MESSAGE = _base.CANCELLED_MESSAGE
_DISK_SPACE_FACTOR = _base._DISK_SPACE_FACTOR
WINDOWS_STARTUP_DELAY_S = 1.0
# The PARTIAL download's shape — what `_sweep_stale_downloads()` (_manager.py)
# deletes on every boot. Deliberately not the staged installer's own
# `FusedRenderPy-<version>-setup.exe`: a staged installer has to survive a
# reboot to be applied at the next restart.
_DOWNLOAD_PREFIX = "fused-render-download-"
_DOWNLOAD_SUFFIX = ".part"


class UpdateManager(_base.UpdateManager):
    """State machine behind /api/config's `update` field, specialised for the
    Windows installer (see the module docstring). `bundle` is the installed
    payload directory; `updates` is where the installer is staged.

    states: idle -> checking -> (idle | available) -> installing(progress)
            -> installed | error(message)
    "installed" means the installer is verified and staged: it is what the
    next restart runs."""

    _DOWNLOAD_PREFIX = _DOWNLOAD_PREFIX
    _DOWNLOAD_SUFFIX = _DOWNLOAD_SUFFIX

    @property
    def _STARTUP_DELAY_S(self) -> float:
        # A property so a test patching the module global is seen (mac.py).
        return WINDOWS_STARTUP_DELAY_S

    def __init__(self, *, manifest_url: str = MANIFEST_URL, bundle: str | None = None,
                 method: str | None = None, check_only: bool = False,
                 updates: str | None = None):
        super().__init__(
            manifest_url=manifest_url,
            bundle=bundle if bundle is not None or check_only else stage.payload_dir(),
            method=method, check_only=check_only)
        self._updates = updates

    # -- status ---------------------------------------------------------------

    def method(self) -> str:
        if self._method is None:
            self._method = "installer" if self._bundle is not None else "none"
        return self._method

    def _updates_dir(self) -> str:
        path = self._updates if self._updates is not None else stage.updates_dir()
        os.makedirs(path, exist_ok=True)
        return path

    def _disk_version(self) -> str | None:
        """What launches next: the staged installer's version when one is
        waiting, else the payload's. Same read as installed.installed_version(),
        against this manager's own paths so tests can point it at a fixture."""
        if self._bundle is None:
            return None
        try:
            updates = self._updates_dir()
        except OSError:
            return stage.payload_version(self._bundle)
        return stage.installed_version(payload=self._bundle, updates=updates)

    # -- installing -----------------------------------------------------------

    def _install_artifact(self, manifest: dict) -> None:
        if self._bundle is None:
            raise RuntimeError("not running from an installed app")
        version = manifest["version"]
        if not stage.is_version(version):
            raise RuntimeError(f"update manifest names an unusable version: {version!r}")
        updates = self._updates_dir()
        self._check_disk_space(updates)

        # The manifest carries no size field (schema 1); the total comes from
        # the download response's Content-Length.
        def on_bytes(done: int, size: int | None) -> None:
            total = float(size) if size is not None else None
            with self._lock:
                self._progress = float(done)
                self._progress_total = total
            self._job_report(done=float(done), total=total,
                             detail=PHASE_DOWNLOADING, cancellable=True)

        downloaded = common.download_verified(
            manifest, dir=updates, prefix=_DOWNLOAD_PREFIX,
            suffix=_DOWNLOAD_SUFFIX, progress=on_bytes,
            should_abort=self._cancel_requested)
        try:
            # A ✕ learned on the LAST byte tick has no next chunk to be
            # honoured on (same race mac/linux guard against): nothing is
            # staged yet, so cancelling still costs nothing.
            self._job_report()
            if self._cancel_requested():
                raise common.UpdateCancelled("cancelled after download")
            with self._lock:
                self._phase = "installing"
            self._job_report(detail=PHASE_INSTALLING, message="", done=None,
                             total=None, cancellable=False)
            # An installer staged earlier (an older release the user never
            # restarted for) is superseded. Readers tolerate every
            # in-between state: a stamp whose file is gone, or a file with no
            # stamp, both read as "nothing staged" (stage.read_staged).
            stage.discard_staged(updates)
            target = os.path.join(updates, stage.installer_name(version))
            size = os.path.getsize(downloaded)
            os.replace(downloaded, target)
            stage.write_staged(updates, stage.Staged(
                version=version, path=target, sha256=manifest["sha256"], size=size))
            logger.info("update: staged v%s at %s; installed on the next restart",
                        version, target)
        finally:
            # A no-op once os.replace() has moved it.
            common.discard(downloaded)


_manager: UpdateManager | None = None
_manager_lock = threading.Lock()


def manager() -> UpdateManager | None:
    """The process-wide manager, or None when start() was never called."""
    return _manager


def start() -> UpdateManager | None:
    """Create the singleton and start its background checks. Called from the
    server's startup (server/app.py, through update.start()); idempotent.
    No-op (None) outside the installed app — a pip install or a dev checkout
    has no payload for Setup to replace — and without `cryptography`, the
    same two rules as mac.start()/linux.start()."""
    global _manager
    with _manager_lock:
        if _manager is None:
            if not common.CRYPTO_AVAILABLE:
                logger.warning(
                    "cryptography is not installed; the in-app updater is "
                    "unavailable on this install (use `pip install -U "
                    "fused-render` to update)")
                return None
            payload = stage.payload_dir()
            if payload is None:
                if not os.environ.get(DEV_MANAGER_ENV):
                    return None
                _manager = UpdateManager(bundle=None, method="none", check_only=True)
            else:
                _manager = UpdateManager(bundle=payload)
                # A staged installer that was already applied, overtaken by a
                # manual install, or tried and failed, must not raise a
                # restart card whose restart changes nothing.
                try:
                    if stage.discard_stale(payload, _manager._updates_dir()):
                        logger.info("update: removed a spent staged installer")
                except OSError:
                    logger.warning("update: could not clear the staged installer",
                                   exc_info=True)
            _manager.start_auto_checks()
        return _manager
