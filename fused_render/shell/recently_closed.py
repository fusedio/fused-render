"""Recently closed tabs and windows — ONE list, newest first, like Chrome's
(SPEC §56 WS-60, D1593). ``~/.fused-render/recently-closed.json``.

A tab closed in a workspace strip (its ×, ⌘W, Delete, its menu's Close) is
pushed by the host page (``POST /api/workspace/closed``); a native window the
user closed (the red button, ⌘W on Home alone, File → Close Window — never the
app tearing its windows down for a quit or a relaunch) is pushed by the window
manager in this same process (`push`). ⌘⇧T, File → Reopen Closed Tab and Reopen
Closed Window take the newest entry off (`pop`, ``POST
/api/workspace/closed/pop``) and reopen it.

File shape::

    {"entries": [
        {"kind": "tab", "at": 1733400000.0, "url": "/apps/x", "index": 3,
         "pinned": false, "window": "w1a2b3"},
        {"kind": "window", "at": 1733399000.0, "path": "/home?_tabs=%2Fapps%2Fx,."}
    ]}

Paths only, never an origin: the app's port can change between launches
(SPEC §52). Garbage on disk reads as an empty list. Every write is atomic
(storage.write_json) and serialised by one lock, so the native side and the
API never lose each other's entry.
"""
from __future__ import annotations

import math
import os
import re
import threading
import time

from fastapi import APIRouter, Body, Header
from fastapi.responses import JSONResponse

from fused_render.shell import storage

router = APIRouter()

#: The list keeps this many entries (Chrome keeps 25).
CAP = 25
#: A tab's page url, a window's whole strip (a host URL lists every tab).
MAX_TAB_URL = 8 * 1024
MAX_WINDOW_PATH = 64 * 1024
MAX_WINDOW_ID = 64

_LOCK = threading.Lock()
_BAD_CHARS = re.compile(r"[\\\x00-\x1f\x7f]")


def _require_fused(x_fused: str | None) -> JSONResponse | None:
    # Same D3 guard as server._require_fused, duplicated to keep shell↛server
    # acyclic (see shell/bookmarks.py).
    if x_fused != "1":
        return JSONResponse({"error": "missing X-Fused header"}, status_code=403)
    return None


def _path() -> str:
    return os.path.join(storage.home_dir(), "recently-closed.json")


def plain_path(value, limit: int) -> bool:
    """A same-origin path+query a window may load: one leading ``/`` (never
    ``//``), no backslash or control character (the URL parser reads ``\\``
    as ``/`` and drops tabs/newlines — frontend workspace-lib `isPlainPath`)."""
    return (isinstance(value, str) and 0 < len(value) <= limit
            and value.startswith("/") and not value.startswith("//")
            and not _BAD_CHARS.search(value))


def clean_entry(raw) -> dict | None:
    """``raw`` as a stored entry, or None when it is not one."""
    if not isinstance(raw, dict):
        return None
    at = raw.get("at")
    if not isinstance(at, (int, float)) or isinstance(at, bool):
        return None
    try:
        at = float(at)  # an int past a float's range (a hand-edited file) is no time
    except OverflowError:
        return None
    if not math.isfinite(at):
        return None
    kind = raw.get("kind")
    if kind == "tab":
        url, index, pinned = raw.get("url"), raw.get("index", 0), raw.get("pinned", False)
        if not plain_path(url, MAX_TAB_URL):
            return None
        if not isinstance(index, int) or isinstance(index, bool) or index < 0:
            return None
        if not isinstance(pinned, bool):
            return None
        out = {"kind": "tab", "at": at, "url": url, "index": index, "pinned": pinned}
        window = raw.get("window")
        if isinstance(window, str) and 0 < len(window) <= MAX_WINDOW_ID:
            out["window"] = window
        return out
    if kind == "window":
        path = raw.get("path")
        if not plain_path(path, MAX_WINDOW_PATH):
            return None
        return {"kind": "window", "at": at, "path": path}
    return None


def pushed(entries: list[dict], entry: dict, cap: int = CAP) -> list[dict]:
    """``entries`` with ``entry`` in front (newest first), capped."""
    return [entry, *entries][:cap]


def _browser_off(entry: dict) -> bool:
    """A closed web tab while Browser is off: not there to reopen (D1803)."""
    path = str(entry.get("url") or "").split("?")[0]
    if entry.get("kind") != "tab" or path not in ("/browser", "/browser-history"):
        return False
    from fused_render.shell import prefs

    return not prefs.browser_enabled()


def popped(entries: list[dict], kind: str | None = None) -> tuple[dict | None, list[dict]]:
    """The newest entry (of ``kind``, when given) and the list without it."""
    for i, e in enumerate(entries):
        if (kind is None or e.get("kind") == kind) and not _browser_off(e):
            return e, entries[:i] + entries[i + 1:]
    return None, list(entries)


def _read() -> list[dict]:
    data = storage.read_json(_path())
    raw = data.get("entries") if isinstance(data, dict) else None
    if not isinstance(raw, list):
        return []
    out = [e for e in (clean_entry(r) for r in raw) if e is not None]
    return out[:CAP]


def _write(entries: list[dict]) -> None:
    storage.write_json(_path(), {"entries": entries})


def entries() -> list[dict]:
    """The list as stored, newest first. Never raises."""
    try:
        return _read()
    except Exception:  # noqa: BLE001 — an unreadable list is an empty one
        return []


def push(raw: dict, now: float | None = None) -> dict | None:
    """Clean ``raw`` and put it first; the stored entry, or None when it was
    not one (or the file could not be written). Never raises."""
    if not isinstance(raw, dict):
        return None
    # Stamped here: the time of a push is the server's, whatever it says.
    entry = clean_entry({**raw, "at": time.time() if now is None else now})
    if entry is None:
        return None
    try:
        with _LOCK:
            _write(pushed(_read(), entry))
    except OSError:
        return None
    return entry


def push_window(path: str) -> dict | None:
    """A host window the user closed, by its path+query (its whole strip)."""
    return push({"kind": "window", "path": path})


def pop(kind: str | None = None) -> dict | None:
    """Take the newest entry (of ``kind``, when given) off the list. None when
    there is none. Never raises."""
    try:
        with _LOCK:
            items = _read()
            entry, rest = popped(items, kind)
            if entry is not None:
                _write(rest)
            return entry
    except OSError:
        return None


def drop_window(path: str) -> bool:
    """The newest WINDOW entry on ``path`` goes — the session restore just
    reopened that very window (the last one closed is in both the session
    and this list), so Reopen Closed Window must not open it a second time.
    True if one went. Never raises."""
    try:
        with _LOCK:
            items = _read()
            for i, e in enumerate(items):
                if e.get("kind") == "window" and e.get("path") == path:
                    _write(items[:i] + items[i + 1:])
                    return True
    except OSError:
        pass
    return False


_HAS_MEMO: dict = {"key": None, "kinds": frozenset()}


def has(kind: str | None = None) -> bool:
    """Is there an entry (of ``kind``) to reopen? For greying the menu items:
    AppKit asks on the main thread at every menu validation, so the file is
    parsed again only when it changed (its stat), never on each ask."""
    try:
        st = os.stat(_path())
        from fused_render.shell import prefs

        key = (st.st_mtime_ns, st.st_size, st.st_ino, prefs.browser_enabled())
    except OSError:
        return False
    if _HAS_MEMO["key"] != key:
        _HAS_MEMO["kinds"] = frozenset(str(e.get("kind")) for e in entries() if not _browser_off(e))
        _HAS_MEMO["key"] = key
    kinds = _HAS_MEMO["kinds"]
    return bool(kinds) if kind is None else kind in kinds


@router.get("/api/workspace/closed")
def get_closed():
    return {"entries": entries()}


@router.post("/api/workspace/closed")
def post_closed(body: dict = Body(...), x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    # Only a tab comes from a page: a window entry is the native side's.
    if not isinstance(body, dict) or body.get("kind") != "tab":
        return JSONResponse({"error": "only a tab entry can be pushed"}, status_code=400)
    entry = push(body)
    if entry is None:
        return JSONResponse({"error": "not a closed tab: {kind: 'tab', url: '/…', index: n, "
                                      "pinned: bool, window?: str}"}, status_code=400)
    return {"entry": entry}


@router.post("/api/workspace/closed/pop")
def post_closed_pop(body: dict | None = Body(default=None),
                    x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    kind = body.get("kind") if isinstance(body, dict) else None
    if kind not in (None, "tab", "window"):
        return JSONResponse({"error": "'kind' must be 'tab', 'window' or absent"}, status_code=400)
    return {"entry": pop(kind)}
