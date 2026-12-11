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
  - `lookup(key)`: the saved run's files as link handles
    `run:<key>.<gen>.<i>`, which `files.register_link` resolves through
    `open_file`. `gen` names one commit: a handle of a run since replaced
    resolves to nothing (`still_current`), so a reader never mixes the
    files of two runs.

A run is bound to the account its first file was staged under: a commit
under another account (the credentials changed while it loaded) is refused,
so one account's data is never saved under another's key.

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

from fused_render import _platform

MAX_AGE_S = 7 * 24 * 3600.0
STAGING_MAX_AGE_S = 3600.0
#: Most files one run may hold.
MAX_FILES = 10000
KEY_VERSION = 1

PAGE_KEY_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
RUN_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
_KEY_RE = re.compile(r"^[0-9a-f]{64}$")
_TOKEN_RE = re.compile(r"^([0-9a-f]{64})\.([0-9a-f]{16})\.([0-9]{1,6})$")
_META = "run.json"
_ACCOUNT = ".account"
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


def account_of(scope: str) -> str:
    """The account an engine of `scope` signs in as ("" when unknown)."""
    return _account(scope or "")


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


def _bind_account(folder: str, account: str) -> None:
    """The run in `folder` is `account`'s: its first file says so, every
    later one must agree."""
    path = os.path.join(folder, _ACCOUNT)
    try:
        with open(path, "x", encoding="utf-8") as fh:
            fh.write(account)
        return
    except FileExistsError:
        pass
    with open(path, encoding="utf-8") as fh:
        if fh.read() != account:
            raise BadArgs("the run was started under another account")


def stage(run: str, index, src: str, account: str = "") -> None:
    """Keep the file at `src` (an engine's `files/<name>`) as file `index`
    of the loading run `run`, a run of `account`. Replaces a file staged at
    the same index."""
    run = _check_run(run)
    index = _check_index(index)
    folder = os.path.join(_staging_dir(), run)
    os.makedirs(folder, exist_ok=True)
    _bind_account(folder, account)
    dst = os.path.join(folder, str(index))
    tmp = os.path.join(folder, f".{index}.{secrets.token_hex(6)}.part")
    _link_or_copy(src, tmp)
    # The same inode as the engine's `files/<name>`: read-only, so SQL
    # writing that name cannot change the bytes kept here (files.py makes its
    # links read-only for the same reason). POSIX only, inside the seam.
    _platform.make_readonly(tmp)
    _platform.replace(tmp, dst)
    # Touched so the staging sweep measures from the last file, not the first.
    os.utime(folder)


def discard(run: str) -> None:
    """Drop whatever the run `run` staged. Nothing staged is not an error."""
    _rmtree(os.path.join(_staging_dir(), _check_run(run)))


def commit(run: str, key: str, count, account: str = "") -> dict:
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
        try:
            with open(os.path.join(folder, _ACCOUNT), encoding="utf-8") as fh:
                bound = fh.read()
        except OSError:
            raise Missing("file 0 of the run was not staged") from None
        if bound != account:
            raise BadArgs("the run was kept under another account")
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
        meta = {
            "count": count,
            "bytes": total,
            "saved_at": time.time(),
            "gen": secrets.token_hex(8),
        }
        with open(os.path.join(folder, _META), "w", encoding="utf-8") as fh:
            json.dump(meta, fh)
        os.makedirs(_runs_dir(), exist_ok=True)
        dst = os.path.join(_runs_dir(), key)
        with _LOCK:
            old = None
            if os.path.exists(dst):
                old = os.path.join(_runs_dir(), f".old-{key}-{secrets.token_hex(6)}")
                _platform.replace(dst, old)
            _platform.replace(folder, dst)
        if old:
            # Engines that linked the old files keep them: a hard link
            # outlives the directory entry removed here.
            _rmtree(old)
        return meta
    finally:
        _rmtree(folder)


def lookup(key: str) -> dict | None:
    """The saved run of `key`: `{handles, saved_at, bytes, gen}`, or None. An
    entry past MAX_AGE_S is removed and is a miss."""
    if not isinstance(key, str) or not _KEY_RE.match(key):
        return None
    folder = os.path.join(_runs_dir(), key)
    meta = _live_meta(folder)
    if meta is None:
        return None
    count = meta["count"]
    if not all(os.path.isfile(os.path.join(folder, str(i))) for i in range(count)):
        return None
    gen = meta["gen"]
    return {
        "handles": [f"run:{key}.{gen}.{i}" for i in range(count)],
        "saved_at": meta["saved_at"],
        "bytes": meta.get("bytes"),
        "gen": gen,
    }


def _expired(meta: dict | None, cutoff: float) -> bool:
    saved_at = meta.get("saved_at") if meta else None
    return not isinstance(saved_at, (int, float)) or saved_at < cutoff


def _expire(folder: str, cutoff: float) -> bool:
    """Remove the run in `folder` if it is (still) older than `cutoff`,
    deciding under the lock a commit replaces runs under, so a run that
    replaced an expired one in between is kept. True when it went."""
    with _LOCK:
        meta = _read_meta(folder)
        if meta is not None and not _expired(meta, cutoff):
            return False
        _rmtree(folder)
        return True


def _live_meta(folder: str) -> dict | None:
    """The meta of the run in `folder` when it is whole and fresh; an
    expired one is removed."""
    meta = _read_meta(folder)
    if meta is None:
        return None
    if _expired(meta, time.time() - MAX_AGE_S):
        _expire(folder, time.time() - MAX_AGE_S)
        return None
    if not isinstance(meta.get("count"), int) or not isinstance(meta.get("gen"), str):
        return None
    return meta


def _parse_token(token: str):
    m = _TOKEN_RE.match(token) if isinstance(token, str) else None
    if m is None:
        return None
    return m.group(1), m.group(2), int(m.group(3))


def still_current(token: str) -> bool:
    """Whether the run a handle token `<key>.<gen>.<i>` names is still the
    key's saved run, fresh, and holds file `i`."""
    parsed = _parse_token(token)
    if parsed is None:
        return False
    key, gen, index = parsed
    meta = _live_meta(os.path.join(_runs_dir(), key))
    return meta is not None and meta["gen"] == gen and index < meta["count"]


def open_file(token: str) -> str | None:
    """The path of a saved run's file named by a handle token
    `<key>.<gen>.<i>`, or None when that run is gone, expired or replaced.
    A caller that opens or links the path checks `still_current` after, to
    know it got that run's file and not a replacement's."""
    if not still_current(token):
        return None
    key, _gen, index = _parse_token(token)
    path = os.path.join(_runs_dir(), key, str(index))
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
        if meta is None:
            try:
                if os.stat(folder).st_mtime >= cutoff:
                    continue
            except OSError:
                continue
        elif not _expired(meta, cutoff):
            continue
        size = _folder_bytes(folder)
        if _expire(folder, cutoff):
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
