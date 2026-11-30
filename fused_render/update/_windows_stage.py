"""Windows update staging: where the installed payload is, what version it
holds, and the downloaded installer waiting to be run.

Windows cannot replace an exe or a .pyd that is loaded, so an update cannot be
swapped in under the running app the way the AppImage is. It is staged instead,
the way the macOS bundle is (update/mac.py): `update/windows.py` downloads the
signed installer and records it here, and the installer is RUN at the one
moment nothing of ours is running — the supervisor's relaunch
(`fused_render.update.apply_on_relaunch`, called from
`supervisor/core.py:_respawn_after_relaunch` after the teardown).

Kept apart from `windows.py` and stdlib-only on purpose: the supervisor and
`installed.installed_version()` read it, and neither should pay for the update
manager's imports (jobs, cryptography) to do so.

Layout (scripts/windows/installer.iss):

    %LOCALAPPDATA%\\Programs\\FusedRenderPy\\      {app}
        payload\\                                 swapped whole by Setup
            FusedRenderPy.exe                    launcher (windows/launcher)
            payload.complete                     the version, one line
            python\\python.exe, pythonw.exe       sys.executable

Every OS fact is an argument (`executable`, `env`, `popen`), so all of this is
exercised on Linux (tests/test_windows_update.py).
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass

from fused_render import _flavor

# Must match scripts/windows/installer.iss, scripts/build_windows_installer.ps1
# and scripts/windows/generate_installer_registry.py.
LAUNCHER_NAME = "FusedRenderPy.exe"
VERSION_FILE = "payload.complete"
INSTALLER_PREFIX = "FusedRenderPy-"
INSTALLER_SUFFIX = "-setup.exe"
STAMP_NAME = "staged-update.json"
LOG_NAME = "last-update.log"

# CreateProcess flags, spelled out because `subprocess` only defines them on
# Windows. BREAKAWAY: the supervisor's Job Object kills everything in it when
# the supervisor exits (KILL_ON_JOB_CLOSE), and Setup has to outlive exactly
# that. DETACHED + NEW_PROCESS_GROUP: no console, no Ctrl-C from ours.
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
DETACHED_PROCESS = 0x00000008
CREATE_NEW_PROCESS_GROUP = 0x00000200

_VERSION_RE = re.compile(r"^\d+(\.\d+){0,5}$")


def is_version(text: object) -> bool:
    return isinstance(text, str) and _VERSION_RE.match(text) is not None


def _newer(candidate: str, current: str) -> bool:
    """`update.common.is_newer`, without importing it (cryptography)."""
    def parts(version: str) -> tuple[int, ...]:
        return tuple(int(part) for part in version.split("."))
    try:
        return parts(candidate) > parts(current)
    except ValueError:
        return False


def payload_dir(executable: str | None = None, *, isfile=os.path.isfile,
                path=None) -> str | None:
    """The installed payload directory when this interpreter is the packaged
    one, else None (a pip install, a dev checkout, a venv).

    Recognised by shape, not by path: the interpreter sits in `python\\` beside
    the launcher and the version file Setup writes last. `path` is the path
    module to split with (ntpath in the tests, which run on Linux)."""
    if path is None:
        path = os.path
    if executable is None:
        executable = sys.executable
    if not executable:
        return None
    python_dir = path.dirname(path.abspath(executable))
    if path.basename(python_dir).lower() != "python":
        return None
    payload = path.dirname(python_dir)
    if not isfile(path.join(payload, LAUNCHER_NAME)):
        return None
    if not isfile(path.join(payload, VERSION_FILE)):
        return None
    return payload


def payload_version(payload: str | None) -> str | None:
    """The version of the payload on disk: what launches next when nothing is
    staged. Read from the file the build writes (`Set-Content payload.complete`)."""
    if payload is None:
        return None
    try:
        with open(os.path.join(payload, VERSION_FILE), encoding="utf-8-sig") as handle:
            text = handle.read(64).strip()
    except (OSError, UnicodeDecodeError):
        return None
    return text if is_version(text) else None


def app_dir(payload: str, *, path=None) -> str:
    """{app}: the directory Setup owns, one above the payload it swaps."""
    return (path or os.path).dirname(payload)


def updates_dir(env=None) -> str:
    """Where a downloaded installer waits. Under %LOCALAPPDATA%, never inside
    {app} (Setup renames that tree) and never %TEMP% (cleaners empty it)."""
    return os.path.join(_flavor.app_support_base(windows=True, env=env), "updates")


def installer_name(version: str) -> str:
    if not is_version(version):
        raise ValueError(f"not a version: {version!r}")
    return f"{INSTALLER_PREFIX}{version}{INSTALLER_SUFFIX}"


@dataclass(frozen=True)
class Staged:
    version: str
    path: str
    sha256: str
    size: int
    # Setup was already started on this file once. If the version is still
    # not installed at the next boot, that run failed.
    attempted: bool = False


def _stamp_path(updates: str) -> str:
    return os.path.join(updates, STAMP_NAME)


def read_staged(updates: str) -> Staged | None:
    """The staged installer, if the stamp names one that is still there at the
    size it was written with. Anything else is "nothing staged"."""
    try:
        with open(_stamp_path(updates), encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    version, name, sha256, size = (data.get("version"), data.get("name"),
                                   data.get("sha256"), data.get("size"))
    if not is_version(version) or name != installer_name(version):
        return None
    if not isinstance(sha256, str) or not isinstance(size, int):
        return None
    # The stamp stores a bare name, never a path: the file run at relaunch is
    # always one inside the updates directory.
    full = os.path.join(updates, name)
    try:
        if os.path.getsize(full) != size:
            return None
    except OSError:
        return None
    return Staged(version=version, path=full, sha256=sha256, size=size,
                  attempted=bool(data.get("attempted")))


def write_staged(updates: str, staged: Staged) -> None:
    payload = {"version": staged.version, "name": os.path.basename(staged.path),
               "sha256": staged.sha256, "size": staged.size,
               "attempted": staged.attempted}
    tmp = _stamp_path(updates) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(payload, handle)
    os.replace(tmp, _stamp_path(updates))


def discard_staged(updates: str) -> None:
    """Remove the stamp and every staged installer. Best effort."""
    try:
        names = os.listdir(updates)
    except OSError:
        return
    for name in names:
        if name == STAMP_NAME or (name.startswith(INSTALLER_PREFIX)
                                  and name.endswith(INSTALLER_SUFFIX)):
            try:
                os.unlink(os.path.join(updates, name))
            except OSError:
                pass


def staged_version(payload: str | None, updates: str) -> str | None:
    """The staged version when it is newer than the payload and Setup has not
    already been run on it, else None."""
    current = payload_version(payload)
    if current is None:
        return None
    staged = read_staged(updates)
    if staged is None or staged.attempted or not _newer(staged.version, current):
        return None
    return staged.version


def installed_version(*, payload: str | None = None, updates: str | None = None,
                      executable: str | None = None) -> str | None:
    """What launches next: the staged version when one is waiting, else the
    payload's own. None outside the packaged app. `installed.installed_version()`
    on Windows — its drift from the running `__version__` raises the restart
    card, exactly as the staged bundle does on macOS."""
    if payload is None:
        payload = payload_dir(executable)
    if payload is None:
        return None
    if updates is None:
        updates = updates_dir()
    return staged_version(payload, updates) or payload_version(payload)


def discard_stale(payload: str | None, updates: str) -> bool:
    """Drop a staged installer no relaunch should run: one that is not newer
    than the payload (it was applied, or a manual install overtook it), and
    one Setup already ran without the version changing (it failed; the next
    check offers the update again rather than a restart that changes nothing).
    True when something was dropped."""
    staged = read_staged(updates)
    if staged is None:
        if os.path.exists(_stamp_path(updates)):
            discard_staged(updates)
            return True
        return False
    current = payload_version(payload)
    if current is None:
        return False
    if staged.attempted or not _newer(staged.version, current):
        discard_staged(updates)
        return True
    return False


def _sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def installer_command(installer: str, *, relaunch: bool, log: str | None) -> list[str]:
    """Setup, silent. /RELAUNCH=1 is ours (installer.iss `WantsRelaunch`):
    start the app again afterwards, or the previous one if the install fails.
    /NOWARM=1 skips the first-launch warm-up import, which only delays that."""
    command = [installer, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART",
               "/NOWARM=1"]
    if relaunch:
        command.append("/RELAUNCH=1")
    if log:
        command.append(f"/LOG={log}")
    return command


def launch_installer(installer: str, *, relaunch: bool = True, log: str | None = None,
                     popen=subprocess.Popen):
    """Start Setup so that it outlives this process and its Job Object.

    Tried with CREATE_BREAKAWAY_FROM_JOB first. That flag is refused
    (ERROR_ACCESS_DENIED) when this process sits in a job that does not allow
    breakaway — not the supervisor's own job, which it is outside of, but one
    a parent put it in (a terminal, a CI runner) — so the spawn is retried
    without it: in that case there was no job of ours to escape.

    The working directory is the installer's own folder, never ours: a child
    that inherits `payload\\` as its cwd holds the directory Setup must rename."""
    command = installer_command(installer, relaunch=relaunch, log=log)
    kwargs = dict(cwd=os.path.dirname(installer) or None, close_fds=True,
                  stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                  stderr=subprocess.DEVNULL)
    flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    try:
        return popen(command, creationflags=flags | CREATE_BREAKAWAY_FROM_JOB, **kwargs)
    except PermissionError:
        return popen(command, creationflags=flags, **kwargs)


def apply_staged(log=None, *, payload: str | None = None, updates: str | None = None,
                 executable: str | None = None, popen=subprocess.Popen) -> bool:
    """Run the staged installer, if there is one worth running. True when Setup
    was started: the caller must then NOT respawn the app (Setup stops what is
    left of it, swaps the payload and starts the new one).

    The file is hashed again against the signed sha256 recorded when it was
    downloaded, so what runs is what was verified, not whatever is at that
    path now. Never raises."""
    def say(message: str) -> None:
        if log is not None:
            try:
                log(message)
            except Exception:  # noqa: BLE001 - logging must not stop a relaunch
                pass

    try:
        if payload is None:
            payload = payload_dir(executable)
        if payload is None:
            return False
        if updates is None:
            updates = updates_dir()
        current = payload_version(payload)
        staged = read_staged(updates)
        if current is None or staged is None or not _newer(staged.version, current):
            return False
        if staged.attempted:
            say(f"update: v{staged.version} was already tried; not running it again")
            return False
        if _sha256(staged.path) != staged.sha256:
            say(f"update: staged v{staged.version} no longer matches its signed hash; discarded")
            discard_staged(updates)
            return False
        # Marked BEFORE the spawn: if this process dies between the two, the
        # next boot must not treat an installer that may be running as fresh.
        write_staged(updates, Staged(staged.version, staged.path, staged.sha256,
                                     staged.size, attempted=True))
        launch_installer(staged.path, relaunch=True,
                         log=os.path.join(updates, LOG_NAME), popen=popen)
    except Exception as error:  # noqa: BLE001 - a failed apply is a plain relaunch
        say(f"update: could not start the staged installer: {error}")
        return False
    say(f"update: started the installer for v{staged.version}")
    return True

