"""Saved runs of a SQL session's files (SPEC §55.6).

A page that loads data into the local SQL engine as a series of files (one
"run": file 0, 1, ... n-1, the order it registered them) can have the run
kept on disk, so that its next open links the same files back into an engine
at once instead of loading them again. fused-render never reads the files or
knows what they hold: a run is opaque bytes under a key.

  - `stage(run, index, src)`: while a run is loading, each file it registers
    is hard-linked aside into `staging/<run>/<index>` (no bytes copied: the
    engine's `files/` and this store are on the same volume, both under
    `<home>/cache/`).
  - `commit(run, key, count)`: once the page says the run finished with
    `count` files, the staged files become the saved run of `key`, replacing
    the previous one. A run that never finishes is never saved: `discard`
    drops it, and anything left staged is swept after STAGING_MAX_AGE_S.
  - `lookup(key)`: the saved run's files as link handles `run:<key>.<i>`,
    which `files.register_link` resolves through `open_file`.

Keys: `run_key(scope, page_key)` hashes the engine's scope (a canvas node
page's environment), the account the scope's credentials sign in as, and the
page's own key. The page never supplies the scope or the account, so a run is
only ever found by the same account in the same environment; two pages that
load the same thing under the same page key share one saved run.

Bounds are the saved UDF results' (§54.3 SR-3): no size limit, an entry older
than MAX_AGE_S is a miss and is removed, the daily `prune` deletes every such
entry nobody read again, and Preferences → Debugging clears them all.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import threading
import time

MAX_AGE_S = 7 * 24 * 3600.0
STAGING_MAX_AGE_S = 3600.0
#: Most files one run may hold.
MAX_FILES = 10000
KEY_VERSION = 1

PAGE_KEY_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
RUN_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
_KEY_RE = re.compile(r"^[0-9a-f]{64}$")
_TOKEN_RE = re.compile(r"^([0-9a-f]{64})\.([0-9]{1,6})$")
_META = "run.json"
_LOCK = threading.Lock()


class BadArgs(ValueError):
    """A malformed key, run id, index or count."""


class Missing(LookupError):
    """No such staged file or saved run."""


def root() -> str:
    base = os.environ.get("FUSED_RENDER_HOME") or os.path.expanduser("~/.fused-render")
    return os.path.join(base, "cache", "sql-saved")


def _runs_dir() -> str:
    return os.path.join(root(), "runs")


def _staging_dir() -> str:
    return os.path.join(root(), "staging")


def _account(scope: str) -> str:
    if not scope:
        return ""
    try:
        from fused_render import canvases

        return canvases._listing_account(scope) or ""
    except Exception:  # noqa: BLE001 - no account is still a key, just an unshared one
        return ""


def run_key(scope: str, page_key: str) -> str:
    """The store key of `page_key` for an engine of `scope`."""
    if not isinstance(page_key, str) or not PAGE_KEY_RE.match(page_key):
        raise BadArgs("a key is 1-128 of A-Z a-z 0-9 . _ -")
    raw = json.dumps([KEY_VERSION, scope or "", _account(scope or ""), page_key],
                     separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _check_run(run: str) -> str:
    if not isinstance(run, str) or not RUN_RE.match(run) or run in (".", ".."):
        raise BadArgs("a run id is 1-128 of A-Z a-z 0-9 . _ -")
    return run


def _check_index(index) -> int:
    if not isinstance(index, int) or isinstance(index, bool) or not 0 <= index < MAX_FILES:
        raise BadArgs(f"an index is an integer from 0 to {MAX_FILES - 1}")
    return index


def _read_meta(folder: str) -> dict | None:
    try:
        with open(os.path.join(folder, _META), encoding="utf-8") as fh:
            meta = json.load(fh)
    except (OSError, ValueError):
        return None
    return meta if isinstance(meta, dict) else None


def _rmtree(path: str) -> None:
    shutil.rmtree(path, ignore_errors=True)


def _link_or_copy(src: str, dst: str) -> None:
    try:
        os.link(src, dst)
    except OSError:
        # Another volume, or a filesystem without hard links.
        shutil.copyfile(src, dst)


def stage(run: str, index, src: str) -> None:
    """Keep the file at `src` (an engine's `files/<name>`) as file `index`
    of the loading run `run`. Replaces a file staged at the same index."""
    run = _check_run(run)
    index = _check_index(index)
    folder = os.path.join(_staging_dir(), run)
    os.makedirs(folder, exist_ok=True)
    dst = os.path.join(folder, str(index))
    tmp = os.path.join(folder, f".{index}.{secrets.token_hex(6)}.part")
    _link_or_copy(src, tmp)
    if os.name != "nt":
        # The same inode as the engine's `files/<name>`: read-only, so SQL
        # writing that name cannot change the bytes kept here (files.py
        # makes its links read-only for the same reason).
        os.chmod(tmp, 0o444)
    os.replace(tmp, dst)
    # Touched so the staging sweep measures from the last file, not the first.
    os.utime(folder)


def discard(run: str) -> None:
    """Drop whatever the run `run` staged. Nothing staged is not an error."""
    _rmtree(os.path.join(_staging_dir(), _check_run(run)))


def commit(run: str, key: str, count) -> dict:
    """Make the `count` files staged by `run` (indexes 0..count-1) the saved
    run of `key`, replacing the previous one. Missing when any is absent;
    the staged run is dropped either way. A count of 0 (the run finished
    with nothing to register) removes the saved run of `key`: an empty
    answer is not kept, and the previous one must not outlive it."""
    run = _check_run(run)
    if not isinstance(key, str) or not _KEY_RE.match(key):
        raise BadArgs("not a store key")
    if not isinstance(count, int) or isinstance(count, bool) or not 0 <= count <= MAX_FILES:
        raise BadArgs(f"a count is an integer from 0 to {MAX_FILES}")
    folder = os.path.join(_staging_dir(), run)
    if count == 0:
        with _LOCK:
            _rmtree(os.path.join(_runs_dir(), key))
        _rmtree(folder)
        return {"count": 0, "bytes": 0, "saved_at": None}
    try:
        total = 0
        for i in range(count):
            try:
                total += os.path.getsize(os.path.join(folder, str(i)))
            except OSError:
                raise Missing(f"file {i} of the run was not staged") from None
        for name in os.listdir(folder):
            if not (name.isdigit() and int(name) < count):
                try:
                    os.remove(os.path.join(folder, name))
                except OSError:
                    pass
        meta = {"count": count, "bytes": total, "saved_at": time.time()}
        with open(os.path.join(folder, _META), "w", encoding="utf-8") as fh:
            json.dump(meta, fh)
        os.makedirs(_runs_dir(), exist_ok=True)
        dst = os.path.join(_runs_dir(), key)
        with _LOCK:
            old = None
            if os.path.exists(dst):
                old = os.path.join(_runs_dir(), f".old-{key}-{secrets.token_hex(6)}")
                os.replace(dst, old)
            os.replace(folder, dst)
        if old:
            # Engines that linked the old files keep them: a hard link
            # outlives the directory entry removed here.
            _rmtree(old)
        return meta
    finally:
        _rmtree(folder)


def lookup(key: str) -> dict | None:
    """The saved run of `key`: `{handles, saved_at, bytes}`, or None. An
    entry past MAX_AGE_S is removed and is a miss."""
    if not isinstance(key, str) or not _KEY_RE.match(key):
        return None
    folder = os.path.join(_runs_dir(), key)
    meta = _read_meta(folder)
    if meta is None or not isinstance(meta.get("count"), int):
        return None
    saved_at = meta.get("saved_at")
    if not isinstance(saved_at, (int, float)) or saved_at < time.time() - MAX_AGE_S:
        with _LOCK:
            _rmtree(folder)
        return None
    count = meta["count"]
    if not all(os.path.isfile(os.path.join(folder, str(i))) for i in range(count)):
        return None
    return {
        "handles": [f"run:{key}.{i}" for i in range(count)],
        "saved_at": saved_at,
        "bytes": meta.get("bytes"),
    }


def open_file(token: str) -> str | None:
    """The path of a saved run's file named by a handle token `<key>.<i>`."""
    m = _TOKEN_RE.match(token) if isinstance(token, str) else None
    if m is None:
        return None
    path = os.path.join(_runs_dir(), m.group(1), str(int(m.group(2))))
    return path if os.path.isfile(path) else None


def _run_folders() -> list[str]:
    try:
        names = os.listdir(_runs_dir())
    except OSError:
        return []
    return [os.path.join(_runs_dir(), n) for n in names if _KEY_RE.match(n)]


def _folder_bytes(folder: str) -> int:
    total = 0
    try:
        names = os.listdir(folder)
    except OSError:
        return 0
    for name in names:
        try:
            total += os.path.getsize(os.path.join(folder, name))
        except OSError:
            pass
    return total


def stats() -> dict:
    """`{entries, bytes}` of the saved runs."""
    entries = 0
    total = 0
    for folder in _run_folders():
        entries += 1
        total += _folder_bytes(folder)
    return {"entries": entries, "bytes": total}


def clear() -> dict:
    """Delete every saved run (Preferences → Debugging). Runs still loading
    keep their staged files and may still be committed."""
    cleared = stats()
    with _LOCK:
        for folder in _run_folders():
            _rmtree(folder)
    return cleared


def prune(max_age_s: float = MAX_AGE_S) -> dict:
    """Delete every saved run older than `max_age_s`, runs staged longer
    than STAGING_MAX_AGE_S ago, and leftovers of an interrupted replace.
    Returns what went, `{entries, bytes}`."""
    now = time.time()
    cutoff = now - max_age_s
    entries = 0
    freed = 0
    for folder in _run_folders():
        meta = _read_meta(folder)
        saved_at = meta.get("saved_at") if meta else None
        if not isinstance(saved_at, (int, float)):
            try:
                saved_at = os.stat(folder).st_mtime
            except OSError:
                continue
        if saved_at >= cutoff:
            continue
        size = _folder_bytes(folder)
        with _LOCK:
            _rmtree(folder)
        entries += 1
        freed += size
    for parent, max_age in ((_staging_dir(), STAGING_MAX_AGE_S), (_runs_dir(), 60.0)):
        try:
            names = os.listdir(parent)
        except OSError:
            continue
        for name in names:
            if parent == _runs_dir() and not name.startswith(".old-"):
                continue
            path = os.path.join(parent, name)
            try:
                if os.stat(path).st_mtime < now - max_age:
                    _rmtree(path)
            except OSError:
                pass
    return {"entries": entries, "bytes": freed}
