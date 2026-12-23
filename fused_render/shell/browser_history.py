"""Browser tab history — the web pages a ``/browser`` tab has shown and the
address-field picks the user made, for omnibox suggestions (SPEC §58 BT-14, D1740).
``~/.fused-render/browser-history.json``. Durable facts live here, never in
the page's storage (D1386).

File shape::

    {"visits":    [{"url": "https://example.com/a?b#c", "title": "Example",
                    "count": 3, "typed": 1, "last": 1733400000.0}],
     "shortcuts": [{"text": "exa", "kind": "url", "href": "https://example.com/",
                    "name": "Example", "sub": "example.com", "path": "",
                    "n": 2, "last": 1733400000.0}]}

A visit is one http(s) url, never its ``user:password@`` (stripped before it
is stored or matched); a search results page is stored with only the
parameters that make its query (``browser_sites.trim_search``), so one query
met twice is one visit with a count. Visits to a sign-in page
(``browser_sites.is_signin``) are kept — this file is the true record — but GET
leaves them out: the address-bar suggestions never offer one. A visit counts once per THROTTLE_S unless typed: a
reload, a restored tab, a back/forward hop or a page's own url flip inside
that window only refreshes ``last`` (and the title). A shortcut is what the user picked after typing
``text``: a web url (kind ``url``) or a same-origin page of this app (an app,
canvas, file or folder) with the filesystem ``path`` it stands for; a
shortcut whose path is gone is hidden from GET, never deleted (the file may
come back); the existence checks run on a bounded pool under one deadline,
and a check that does not finish keeps its row (a dead network mount never
stalls the list). Garbage on disk reads as empty, entry by entry. Every write is
atomic (storage.write_json) and serialised by one lock.

While browser profiles are live, a request that names a `profile` reads and
writes THAT profile's history instead — its site records and its own picks
(`browser_profile_history`, D1743, SPEC BT-17); one that names none, or any
request while profiles are off, is this file's, exactly as before.
"""
from __future__ import annotations

import math
import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor, wait
from typing import Any
from urllib.parse import urlsplit

from fastapi import APIRouter, Body, Header
from fastapi.responses import JSONResponse

from fused_render.shell import storage
from fused_render.shell.browser_sites import SIGNIN_HOSTS, is_signin, trim_search
from fused_render.shell.recently_closed import plain_path

router = APIRouter()

VISIT_CAP = 2000
SHORTCUT_CAP = 500
MAX_URL = 2048
MAX_HREF = 8 * 1024
MAX_TITLE = 300
MAX_SUB = 600
MAX_TEXT = 64
MAX_PATH = 4096
#: A visit this recent outranks any older one when the list is over its cap.
RECENT_S = 30 * 24 * 3600
KINDS = ("url", "app", "appfile", "canvas", "file", "folder")
#: A non-typed visit to a url counted this recently only refreshes ``last``.
THROTTLE_S = 30 * 60
#: GET's path checks: at most this long in all, on this many threads (as
#: shell/recents.py does for missing files).
CHECK_BUDGET_S = 1.5
_CHECK_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="browser-history-exists")

_LOCK = threading.Lock()
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_SPACES = re.compile(r"\s+")


def _require_fused(x_fused: str | None) -> JSONResponse | None:
    # Same D3 guard as server._require_fused, duplicated to keep shell↛server
    # acyclic (see shell/bookmarks.py).
    if x_fused != "1":
        return JSONResponse({"error": "missing X-Fused header"}, status_code=403)
    return None


def _path() -> str:
    return os.path.join(storage.home_dir(), "browser-history.json")


# ---- cleaning ---------------------------------------------------------------

def clean_url(value) -> str | None:
    """``value`` as a storable web url — http(s), a hostname, at most
    MAX_URL, no control character or backslash — with any credentials cut
    out; everything else kept as given. None when it is not one."""
    if not isinstance(value, str):
        return None
    url = value.strip()
    if not url or len(url) > MAX_URL or _CONTROL.search(url) or "\\" in url:
        return None
    try:
        parts = urlsplit(url)
        host = parts.hostname
        parts.port  # noqa: B018 — raises ValueError on a bad port
    except ValueError:
        return None
    scheme = parts.scheme
    if scheme not in ("http", "https") or not host:
        return None
    head = len(scheme) + 3  # "https://"
    if url[len(scheme):head] != "://" or url[head:head + len(parts.netloc)] != parts.netloc:
        return None
    netloc = parts.netloc.rpartition("@")[2]
    if not netloc:
        return None
    return trim_search(url[:head] + netloc + url[head + len(parts.netloc):])


def clean_text(value, limit: int) -> str:
    """A title-like string: control characters out, whitespace collapsed,
    capped. Anything not a string is ``""``."""
    if not isinstance(value, str):
        return ""
    return _SPACES.sub(" ", _CONTROL.sub(" ", value)).strip()[:limit]


def _time(value) -> float | None:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    try:
        value = float(value)
    except OverflowError:
        return None
    return value if math.isfinite(value) else None


def _count(value, low: int) -> int | None:
    if not isinstance(value, int) or isinstance(value, bool) or value < low:
        return None
    return value


def _text(value) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip().lower()
    if not 0 < len(text) <= MAX_TEXT or _CONTROL.search(text):
        return None
    return text


def _fs_path(value) -> str | None:
    if value is None or value == "":
        return ""
    if (not isinstance(value, str) or len(value) > MAX_PATH or _CONTROL.search(value)
            or not os.path.isabs(value)):
        return None
    return value


def _href(kind: str, value) -> str | None:
    if kind == "url":
        return clean_url(value)
    return value if plain_path(value, MAX_HREF) else None


def clean_visit(raw) -> dict | None:
    """``raw`` as a stored visit, or None when it is not one."""
    if not isinstance(raw, dict):
        return None
    url = clean_url(raw.get("url"))
    count, typed = _count(raw.get("count"), 1), _count(raw.get("typed", 0), 0)
    last = _time(raw.get("last"))
    if url is None or count is None or typed is None or last is None:
        return None
    return {"url": url, "title": clean_text(raw.get("title"), MAX_TITLE),
            "count": count, "typed": typed, "last": last}


def clean_shortcut(raw) -> dict | None:
    """``raw`` as a stored shortcut, or None when it is not one."""
    if not isinstance(raw, dict):
        return None
    kind = raw.get("kind")
    if kind not in KINDS:
        return None
    text, href, path = _text(raw.get("text")), _href(kind, raw.get("href")), _fs_path(raw.get("path"))
    n, last = _count(raw.get("n"), 1), _time(raw.get("last"))
    if text is None or href is None or path is None or n is None or last is None:
        return None
    return {"text": text, "kind": kind, "href": href,
            "name": clean_text(raw.get("name"), MAX_TITLE),
            "sub": clean_text(raw.get("sub"), MAX_SUB), "path": path, "n": n, "last": last}


# ---- the lists --------------------------------------------------------------

def capped_visits(visits: list[dict], now: float, cap: int | None = None) -> list[dict]:
    """The strongest ``cap`` visits (seen in the last 30 days, then most
    visited, then newest), newest first."""
    cap = VISIT_CAP if cap is None else cap
    if len(visits) > cap:
        visits = sorted(visits, key=lambda v: (v["last"] >= now - RECENT_S, v["count"], v["last"]),
                        reverse=True)[:cap]
    return sorted(visits, key=lambda v: v["last"], reverse=True)


def capped_shortcuts(shortcuts: list[dict], cap: int | None = None) -> list[dict]:
    """The newest ``cap`` shortcuts, newest first."""
    cap = SHORTCUT_CAP if cap is None else cap
    return sorted(shortcuts, key=lambda s: s["last"], reverse=True)[:cap]


def _read(now: float | None = None) -> dict:
    data = storage.read_json(_path())
    if not isinstance(data, dict):
        data = {}
    raw_v, raw_s = data.get("visits"), data.get("shortcuts")
    visits: dict[str, dict] = {}
    for v in (clean_visit(r) for r in (raw_v if isinstance(raw_v, list) else [])):
        if v is None:
            continue
        hit = visits.get(v["url"])
        if hit is None:
            visits[v["url"]] = v
            continue
        # Two stored urls that are one now (a search page stored before it
        # was trimmed): one visit, the counts added, the newest title.
        newer = v if v["last"] > hit["last"] else hit
        visits[v["url"]] = {**newer, "count": hit["count"] + v["count"],
                            "typed": hit["typed"] + v["typed"]}
    shortcuts: dict[tuple, dict] = {}
    for s in (clean_shortcut(r) for r in (raw_s if isinstance(raw_s, list) else [])):
        key = (s["text"], s["href"]) if s is not None else None
        if s is not None and (key not in shortcuts or shortcuts[key]["last"] < s["last"]):
            shortcuts[key] = s
    return {"visits": capped_visits(list(visits.values()), time.time() if now is None else now),
            "shortcuts": capped_shortcuts(list(shortcuts.values()))}


def _write(data: dict) -> None:
    storage.write_json(_path(), data)


def history() -> dict:
    """Both lists as stored, newest first. Never raises."""
    try:
        return _read()
    except Exception:  # noqa: BLE001 — an unreadable history is an empty one
        return {"visits": [], "shortcuts": []}


def _exists(path: str) -> bool:
    try:
        return os.path.exists(path)
    except (OSError, ValueError):
        return False


def _gone(paths: set[str]) -> set[str]:
    """The ``paths`` confirmed missing within CHECK_BUDGET_S. A check still
    running at the deadline (a dead mount) or one that failed keeps its path
    (fail open); its thread finishes on its own."""
    futures = {_CHECK_POOL.submit(_exists, p): p for p in paths}
    done, pending = wait(futures, timeout=CHECK_BUDGET_S)
    for f in pending:
        f.cancel()
    return {futures[f] for f in done if not f.cancelled() and f.exception() is None and not f.result()}


def visit(url: str, title: str = "", typed: bool = False, bump: bool = True,
          now: float | None = None) -> None:
    """Count a visit to ``url`` (already clean), or with ``bump`` False only
    retitle the visit already stored for it. Raises OSError on a failed write."""
    now = time.time() if now is None else now
    with _LOCK:
        data = _read(now)
        found = next((v for v in data["visits"] if v["url"] == url), None)
        if not bump:
            if found is None or not title or found["title"] == title:
                return
            found["title"] = title
        elif found is None:
            data["visits"].append({"url": url, "title": title, "count": 1,
                                   "typed": 1 if typed else 0, "last": now})
        else:
            if typed or now - found["last"] >= THROTTLE_S:
                found["count"] += 1
            found["typed"] += 1 if typed else 0
            found["last"] = now
            if title:
                found["title"] = title
        data["visits"] = capped_visits(data["visits"], now)
        _write(data)


def forget(url: str) -> None:
    """Drop the visit to ``url`` (already clean) and every shortcut to it."""
    with _LOCK:
        data = _read()
        visits = [v for v in data["visits"] if v["url"] != url]
        shortcuts = [s for s in data["shortcuts"] if s["href"] != url]
        if len(visits) != len(data["visits"]) or len(shortcuts) != len(data["shortcuts"]):
            _write({"visits": visits, "shortcuts": shortcuts})


def shortcut(entry: dict, now: float | None = None) -> None:
    """Upsert ``entry`` (already clean) on its (text, href)."""
    now = time.time() if now is None else now
    with _LOCK:
        data = _read(now)
        key = (entry["text"], entry["href"])
        found = next((s for s in data["shortcuts"] if (s["text"], s["href"]) == key), None)
        if found is None:
            data["shortcuts"].append({**entry, "n": 1, "last": now})
        else:
            found.update({k: entry[k] for k in ("kind", "name", "sub", "path")}, n=found["n"] + 1, last=now)
        data["shortcuts"] = capped_shortcuts(data["shortcuts"])
        _write(data)


# ---- routes -----------------------------------------------------------------

def _bad(message: str) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=400)


def _saved(fn, *args) -> Any:
    try:
        fn(*args)
    except OSError as e:
        return JSONResponse({"error": f"could not save: {e}"}, status_code=500)
    return {"ok": True}


def offered(data: dict) -> dict:
    """What the address-bar suggestions may rank on: `data`'s visits and url
    shortcuts minus every sign-in page (`browser_sites.is_signin`; D1742),
    whichever store they came from, plus `signin_hosts` so the page leaves
    its own fresh visits to them out too (omnibox-data)."""
    return {**data,
            "visits": [v for v in data["visits"] if not is_signin(v["url"])],
            "shortcuts": [s for s in data["shortcuts"]
                          if not (s["kind"] == "url" and is_signin(s["href"]))],
            "signin_hosts": sorted(SIGNIN_HOSTS)}


def _profile_folder(value) -> tuple[str | None, JSONResponse | None]:
    """A request's `profile` (D1743): its folder while browser profiles are
    live — an unknown id is the default profile's (contract §2). None (and
    no error) when the request names none or profiles are not live: the
    global file, exactly as before. A value not shaped like an id is a 400.
    The first per-profile request moves the old global file into the
    default profile, once (`browser_profile_history.migrate_global`)."""
    if value in (None, ""):
        return None, None
    from fused_render.shell import browser_profile_history as bph
    from fused_render.shell import browser_profiles as bp

    if not bp.valid_id(value):
        return None, _bad("'profile' is not a profile id")
    if not bp.enabled() or bp.waiting_for_restart():
        return None, None
    row = bp.resolve(value) or bp.ensure_default()
    if row is None:
        return None, None
    if os.path.isfile(_path()):
        default = bp.default_profile()
        if default is not None:
            bph.migrate_global(default["path"])
    return row["path"], None


@router.get("/api/browser/history")
def get_history(profile: str = "", q: str = "", before: float | None = None,
                limit: int | None = None):
    """Both lists, newest first, as the address-bar suggestions rank them: a
    shortcut whose path is gone is hidden, and so is every visit and url
    shortcut on a sign-in page (`offered`).

    With `profile` while profiles are live (D1743, SPEC BT-17): that
    profile's own — from its site records and its own picks. Asked with
    `q`, `before` or `limit` it is the History page's read instead: one page
    of `{visits, next}`, newest first, searched by url and title — the true
    record, sign-in pages listed."""
    folder, err = _profile_folder(profile)
    if err is not None:
        return err
    if folder is not None:
        from fused_render.shell import browser_profile_history as bph

        if q or before is not None or limit is not None:
            return bph.page(folder, q, before, limit)
        return offered(bph.omnibox(folder))
    data = history()
    paths = {s["path"] for s in data["shortcuts"] if s["path"]}
    gone = _gone(paths) if paths else set()
    data["shortcuts"] = [s for s in data["shortcuts"] if s["path"] not in gone]
    return offered(data)


@router.post("/api/browser/history/visit")
def post_visit(body: Any = Body(default=None), x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    if not isinstance(body, dict):
        return _bad("body must be {url, title?, typed?, bump?}")
    url = clean_url(body.get("url"))
    if url is None:
        return _bad("'url' must be an http(s) url with a host, at most 2048 characters")
    typed, bump = body.get("typed", False), body.get("bump", True)
    if not isinstance(typed, bool) or not isinstance(bump, bool):
        return _bad("'typed' and 'bump' must be booleans")
    return _saved(visit, url, clean_text(body.get("title"), MAX_TITLE), typed, bump)


@router.post("/api/browser/history/forget")
def post_forget(body: Any = Body(default=None), x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    url = clean_url(body.get("url")) if isinstance(body, dict) else None
    if url is None:
        return _bad("'url' must be an http(s) url with a host, at most 2048 characters")
    folder, err = _profile_folder(body.get("profile"))
    if err is not None:
        return err
    if folder is not None:
        from fused_render.shell import browser_profile_history as bph

        return _saved(bph.forget, folder, url)
    return _saved(forget, url)


@router.post("/api/browser/history/clear")
def post_clear(body: Any = Body(default=None), x_fused: str | None = Header(default=None)):
    """Clear browsing data's history part for one profile (D1743): the
    visits and picks since `since` (unix seconds; all when absent). Only
    while profiles are live: 409 otherwise."""
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    if not isinstance(body, dict):
        return _bad("body must be {profile, since?}")
    since = body.get("since")
    if since is not None and _time(since) is None:
        return _bad("'since' must be a time in seconds")
    if body.get("profile") in (None, ""):
        return _bad("'profile' is required")
    folder, err = _profile_folder(body.get("profile"))
    if err is not None:
        return err
    if folder is None:
        return JSONResponse({"error": "Browser profiles are off."}, status_code=409)
    from fused_render.shell import browser_profile_history as bph

    try:
        removed = bph.clear(folder, _time(since) if since is not None else None)
    except OSError as e:
        return JSONResponse({"error": f"could not save: {e}"}, status_code=500)
    if since is None:
        # All time: the voices remembered from this profile's calls go too (D1798).
        from fused_render.shell import browser_profiles

        err = browser_profiles._forget_voices(folder)
        if err is not None:
            return JSONResponse({"error": err}, status_code=500)
    return {"ok": True, "removed": removed}


@router.post("/api/browser/history/shortcut")
def post_shortcut(body: Any = Body(default=None), x_fused: str | None = Header(default=None)):
    guard = _require_fused(x_fused)
    if guard is not None:
        return guard
    if not isinstance(body, dict):
        return _bad("body must be {text, kind, href, name, sub?, path?}")
    kind = body.get("kind")
    if kind not in KINDS:
        return _bad(f"'kind' must be one of {', '.join(KINDS)}")
    text = _text(body.get("text"))
    if text is None:
        return _bad("'text' must be 1 to 64 characters, no control characters")
    href = _href(kind, body.get("href"))
    if href is None:
        return _bad("'href' must be an http(s) url" if kind == "url" else "'href' must be a same-origin path")
    path = _fs_path(body.get("path"))
    if path is None:
        return _bad("'path' must be empty or an absolute path")
    if not isinstance(body.get("name"), str) or ("sub" in body and not isinstance(body["sub"], (str, type(None)))):
        return _bad("'name' and 'sub' must be strings")
    entry = {"text": text, "kind": kind, "href": href,
             "name": clean_text(body.get("name"), MAX_TITLE),
             "sub": clean_text(body.get("sub"), MAX_SUB), "path": path}
    folder, err = _profile_folder(body.get("profile"))
    if err is not None:
        return err
    if folder is not None:
        from fused_render.shell import browser_profile_history as bph

        return _saved(bph.learn, folder, entry)
    return _saved(shortcut, entry)
