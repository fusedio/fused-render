"""Getting this Mac's Chromium engine in the background, once (D1762).

`start_if_needed()` runs after the server is up: when the download
preference is on, the app carries no engine that suits this Mac, and the
manifest's entry for it (`engines.chosen`) is published but not in the
store, one daemon thread fetches it. Startup never waits on it.

The steps, each one undoable until the last:

1. download the archive to ``<store>/.partial/<name>.part``, resuming a
   partial file of the same archive with an HTTP Range request;
2. check its size and sha256 against the manifest (a mismatch deletes it);
3. unpack it into ``<store>/.tmp-<name>-<random>/`` (tar, the `data`
   filter: no absolute paths, no `..`, no links out of the folder);
4. check the engine inside names the entry's CEF and this arch, and, when
   the running app is signed with a Team ID, that every bundle of the engine
   has a valid signature with the SAME Team ID;
5. write `record.json`, then rename the folder to ``<store>/<id>-<cef>/``
   (atomic: an engine is either all there or not there).

`state()` is what Settings and a browser tab show: ``idle``,
``downloading`` (``percent``), ``verifying``, ``ready``, ``failed``
(``error``, ``offline``). A process that finished the download has not
loaded the engine: new windows get it at once (`chromium.current` finds it
in the store); the open ones ask to restart (`waiting_for_restart`, the
D1749 twin).
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.request

from fused_render import chromium
from fused_render.chromium import engines

logger = logging.getLogger(__name__)

CHUNK = 256 * 1024
TIMEOUT_S = 30
#: Offline, the fetch tries again by itself after this long.
OFFLINE_RETRY_S = 60.0
#: Progress is published at most this often (the page polls).
PROGRESS_EVERY_S = 0.25

IDLE, DOWNLOADING, VERIFYING, READY, FAILED = "idle", "downloading", "verifying", "ready", "failed"

_lock = threading.Lock()
_state: dict = {"state": IDLE}
_thread: threading.Thread | None = None


class FetchError(Exception):
    """A step failed; ``offline`` when the network was not reachable."""

    def __init__(self, message: str, offline: bool = False, detail: str = ""):
        super().__init__(message)
        self.offline = offline
        self.detail = detail  # for the log, not the person


def state() -> dict:
    with _lock:
        return dict(_state)


def _set(**kw) -> None:
    with _lock:
        _state.clear()
        _state.update(kw)


def needed() -> dict | None:
    """The manifest entry to fetch now, or None: the preference is off, this
    is not macOS, a dev override or a bundled engine is in use, there is no
    published engine for this Mac, or it is already in the store."""
    if not engines.enabled() or not chromium.platform_supported():
        return None
    c = chromium.current()
    if c["source"] in ("override", "store") or (c["source"] == "bundled" and chromium.is_ready()):
        return None
    entry = engines.chosen()
    if not engines.downloadable(entry) or engines.installed(entry):
        return None
    return entry


def start_if_needed() -> bool:
    """Start the background fetch when `needed`; True when one runs now."""
    global _thread
    entry = needed()
    if entry is None:
        return False
    with _lock:
        if _thread is not None and _thread.is_alive():
            return True
        _state.clear()
        _state.update({"state": DOWNLOADING, "id": entry["id"], "percent": 0})
        _thread = threading.Thread(target=_run_logged, args=(entry,), daemon=True,
                                   name="chromium-engine-fetch")
        _thread.start()
    return True


def retry() -> bool:
    """Try again after a failure (the page's Try again): the same as a
    start; True when a fetch runs now."""
    with _lock:
        if _state.get("state") == FAILED:
            _state.clear()
            _state.update({"state": IDLE})
    return start_if_needed()


def waiting_for_restart() -> bool:
    """The store's engine is ready for this Mac but this process started no
    engine (its windows are WebKit): a restart brings browser tabs
    (`relaunch?reason=browser`, D1749's door)."""
    if not engines.enabled():
        return False
    try:
        c = chromium.current()
        if c["source"] != "store" or not chromium.is_ready():
            return False
        from fused_render.chromium import mac as chromium_mac

        return not chromium_mac.started()
    except Exception:  # noqa: BLE001 — no restart offered
        return False


def _run_logged(entry: dict) -> None:
    try:
        path = fetch(entry, progress=_progress)
    except FetchError as exc:
        logger.warning("chromium engine fetch failed: %s %s (%r)", exc, exc.detail, exc.__cause__)
        _set(state=FAILED, id=entry["id"], error=str(exc), offline=exc.offline)
        if exc.offline:
            # Offline: tried again by itself a while later (what arrived stays).
            t = threading.Timer(OFFLINE_RETRY_S, retry)
            t.daemon = True
            t.start()
        return
    except Exception as exc:  # noqa: BLE001 — a bug must not kill the app
        logger.exception("chromium engine fetch crashed")
        _set(state=FAILED, id=entry["id"], error="Something went wrong. Try again.", offline=False)
        return
    logger.info("chromium engine %s ready at %s", engines.install_name(entry), path)
    _set(state=READY, id=entry["id"])


_last_progress = [0.0]


def _progress(step: str, done: int, total: int) -> None:
    now = time.monotonic()
    if step == DOWNLOADING and done < total and now - _last_progress[0] < PROGRESS_EVERY_S:
        return
    _last_progress[0] = now
    pct = int(done * 100 / total) if total else 0
    with _lock:
        _state.update({"state": step, "percent": min(pct, 100)})


# ---- the steps -------------------------------------------------------------------

def fetch(entry: dict, progress=None, verify_signature=None, opener=None) -> str:
    """Download, check and install ``entry`` into the store; the engine
    folder's path. Raises `FetchError`. ``verify_signature(engine_dir)``
    defaults to `check_signatures`; ``opener`` to `urllib.request.urlopen`
    (both seams for tests)."""
    if not engines.downloadable(entry):
        raise FetchError("This engine is not published yet.")
    progress = progress or (lambda *_: None)
    store = engines.store_dir()
    partial_dir = os.path.join(store, engines.PARTIAL_DIR)
    os.makedirs(partial_dir, mode=0o700, exist_ok=True)
    name = engines.install_name(entry)
    part = os.path.join(partial_dir, name + ".part")
    _download(entry, part, progress, opener or urllib.request.urlopen)
    progress(VERIFYING, entry["size"], entry["size"])
    _check_archive(entry, part)
    tmp = os.path.join(store, f"{engines.TEMP_PREFIX}{name}-{secrets.token_hex(4)}")
    try:
        engine = _unpack(part, tmp)
        _check_engine(entry, engine)
        (verify_signature or check_signatures)(engine)
        engines.write_record(tmp, {"id": entry["id"], "cef_version": entry["cef_version"],
                                   "sha256": entry["sha256"], "size": entry["size"],
                                   "engine": os.path.relpath(engine, tmp), "installed": time.time()})
        final = engines.install_dir(entry)
        if os.path.lexists(final):
            # A folder without a matching record (an older try, a hand edit):
            # out of the way first, removed after.
            aside = os.path.join(store, f"{engines.TRASH_PREFIX}{name}-{secrets.token_hex(4)}")
            os.rename(final, aside)
            shutil.rmtree(aside, ignore_errors=True)
        os.rename(tmp, final)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    for p in (part, part + ".json"):
        try:
            os.unlink(p)
        except OSError:
            pass
    return os.path.join(final, os.path.relpath(engine, tmp))


def _download(entry: dict, part: str, progress, opener) -> None:
    """``entry``'s archive into ``part``, resuming it when ``part.json`` says
    it is the same archive (url + sha256)."""
    meta_path = part + ".json"
    meta = {"url": entry["url"], "sha256": entry["sha256"]}
    have = 0
    try:
        with open(meta_path, encoding="utf-8") as f:
            same = json.load(f) == meta
        have = os.path.getsize(part) if same else 0
    except (OSError, ValueError):
        have = 0
    total = entry["size"]
    if have > total:
        have = 0
    if have == total:
        return
    if have == 0:
        with open(meta_path, "w", encoding="utf-8") as f:
            json.dump(meta, f)
    req = urllib.request.Request(entry["url"], headers={"User-Agent": "FusedRender-engine-fetch"})
    if have:
        req.add_header("Range", f"bytes={have}-")
    try:
        resp = opener(req, timeout=TIMEOUT_S)
    except urllib.error.HTTPError as exc:
        if exc.code == 416 and have:
            # The server has nothing past what we hold: start over.
            _drop(part)
            raise FetchError("The download was damaged. It starts over next time.") from exc
        raise FetchError(f"The download failed (error {exc.code}).") from exc
    except (urllib.error.URLError, socket.timeout, ConnectionError, OSError) as exc:
        raise FetchError("no connection", offline=True) from exc
    with resp:
        code = getattr(resp, "status", None) or resp.getcode()
        mode = "ab" if (have and code == 206) else "wb"
        if mode == "wb":
            have = 0
        progress(DOWNLOADING, have, total)
        try:
            with open(part, mode) as out:
                while True:
                    chunk = resp.read(CHUNK)
                    if not chunk:
                        break
                    have += len(chunk)
                    if have > total:
                        raise FetchError("The download was damaged.")
                    out.write(chunk)
                    progress(DOWNLOADING, have, total)
        except (socket.timeout, ConnectionError, urllib.error.URLError) as exc:
            # What arrived stays: the next try resumes from it.
            raise FetchError("the connection dropped", offline=True) from exc
    if have != total:
        raise FetchError("the download stopped early", offline=True)


def _drop(part: str) -> None:
    for p in (part, part + ".json"):
        try:
            os.unlink(p)
        except OSError:
            pass


def sha256_of(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _check_archive(entry: dict, part: str) -> None:
    size = os.path.getsize(part)
    digest = sha256_of(part)
    if size != entry["size"] or digest != entry["sha256"]:
        _drop(part)
        raise FetchError("The download was damaged.", detail="size or sha256 mismatch")


def _unpack(archive: str, dest: str) -> str:
    """Unpack ``archive`` (tar, any compression) into ``dest``; the engine
    folder inside it."""
    os.makedirs(dest, mode=0o700)
    try:
        with tarfile.open(archive, "r:*") as tar:
            tar.extractall(dest, filter="data")
    except (tarfile.TarError, OSError, ValueError) as exc:
        raise FetchError("The download was damaged.", detail=f"unpack: {exc}") from exc
    engine = engines.find_engine(dest)
    if engine is None:
        raise FetchError("The download was the wrong engine.", detail="no FusedChromium/ inside")
    return engine


def _check_engine(entry: dict, engine: str) -> None:
    try:
        chromium.check_engine_info(chromium.info_path(engine), entry.get("arch", "arm64"),
                                   entry["cef_version"])
    except ValueError as exc:
        raise FetchError("The download was the wrong engine.", detail=str(exc)) from exc
    if not os.path.isdir(os.path.join(engine, chromium.FRAMEWORK_NAME)):
        raise FetchError("The download was the wrong engine.", detail="no framework")


# ---- code signatures -------------------------------------------------------------

def _team_id(path: str) -> str | None:
    """The Team ID ``path`` (a bundle) is signed with, or None (unsigned,
    ad-hoc, or codesign missing)."""
    try:
        out = subprocess.run(["/usr/bin/codesign", "-dv", "--verbose=2", path],
                             capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return None
    for line in (out.stderr or "").splitlines():
        if line.startswith("TeamIdentifier="):
            v = line.split("=", 1)[1].strip()
            return None if v in ("", "not set") else v
    return None


def app_team_id() -> str | None:
    """The running app's Team ID: None for a dev checkout or an unsigned /
    ad-hoc build (then signatures are not required, the sha256 still is)."""
    if getattr(sys, "frozen", None) != "macosx_app":
        return None
    contents = os.path.dirname(os.path.dirname(os.path.abspath(sys.executable)))
    return _team_id(os.path.dirname(contents))


def engine_bundles(engine: str) -> list[str]:
    """Every bundle of the engine: the two frameworks and the helper apps."""
    return [os.path.join(engine, n) for n in sorted(os.listdir(engine))
            if n.endswith((".framework", ".app"))]


def check_signatures(engine: str, team: str | None = None) -> None:
    """When the app is signed with a Team ID (``team``, else `app_team_id`),
    each bundle of the engine must pass ``codesign --verify --strict`` and be
    signed with that same Team ID. No Team ID: nothing to compare against
    (a dev or ad-hoc build), the sha256 already checked the bytes."""
    team = team if team is not None else app_team_id()
    if not team:
        return
    for b in engine_bundles(engine):
        try:
            res = subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", b],
                                 capture_output=True, text=True, timeout=120)
        except (OSError, subprocess.SubprocessError) as exc:
            raise FetchError("The engine's signature could not be checked.", detail=str(exc)) from exc
        if res.returncode != 0:
            raise FetchError("The engine's signature is not valid.", detail=os.path.basename(b))
        if _team_id(b) != team:
            raise FetchError("The engine is not signed by this app's developer.", detail=os.path.basename(b))
