"""Per-profile browser history and address-field picks (D1743, SPEC §58 BT-17).

While browser profiles are live (D1741 / BT-15) a profile's history is not a
file of its own: it is the `visits` its site records already hold
(`browser_sites`, D1816 / BT-16), one folder per site. What the address field
ranks on, and what the History page lists, is read from those records through
an in-memory INDEX per profile folder, built lazily and never stale:

* every site-record write through `browser_sites` bumps its write count, and
  the index's stamp carries that count;
* the stamp also carries the folder's own mtime, which a site folder made,
  renamed or deleted in Finder changes — so a site deleted by hand drops out
  of the suggestions at the next read;
* a rebuild re-reads only the records whose (mtime, size) moved.

The learned picks ("gi" → GitHub) of a profile live in
`<Profile>/.fused/shortcuts.json`, same shape, rules and caps as the global
file (`browser_history`, D1740). Forget, clear and the one-time move of the
old global file into the default profile ("Personal") are here too. Pure
file work; the routes are `browser_history`'s (the global ones keep working
exactly as before while profiles are not live).
"""
from __future__ import annotations

import logging
import os
import threading
import time

from fused_render.shell import browser_history as bh
from fused_render.shell import browser_sites as sites
from fused_render.shell import storage

logger = logging.getLogger(__name__)

SHORTCUTS_FILE = "shortcuts.json"
#: The History page's pages: its default and its most rows per read.
PAGE_DEFAULT = 100
PAGE_MAX = 500

_INDEX: dict[str, dict] = {}
_INDEX_LOCK = threading.Lock()
_SHORTCUT_LOCK = threading.Lock()


# ---- the index ------------------------------------------------------------------


def _stamp(folder: str) -> tuple[int, int] | None:
    try:
        return (os.stat(folder).st_mtime_ns, sites.write_count())
    except OSError:
        return None


def index(folder: str) -> list[dict]:
    """Every visit of profile `folder`, newest first: `{url, title, count,
    typed, last, site}`. A shared list — callers copy before they change a
    row. A folder that is not there has none."""
    stamp = _stamp(folder)
    with _INDEX_LOCK:
        if stamp is None:
            _INDEX.pop(folder, None)
            return []
        hit = _INDEX.get(folder)
        if hit is not None and hit["stamp"] == stamp:
            return hit["visits"]
        old_files = hit["files"] if hit is not None else {}
        files: dict[str, tuple] = {}
        by_url: dict[str, dict] = {}
        for row in sites.list_sites(folder):
            path = row["path"]
            try:
                st = os.stat(sites.record_path(path))
            except OSError:
                continue
            key = (st.st_mtime_ns, st.st_size)
            memo = old_files.get(path)
            if memo is None or memo[0] != key:
                visits = [{**v, "site": row["key"]} for v in sites.read_file(path)["visits"]]
                memo = (key, visits)
            files[path] = memo
            for v in memo[1]:
                was = by_url.get(v["url"])
                if was is None or was["last"] < v["last"]:
                    by_url[v["url"]] = v
        visits = sorted(by_url.values(), key=lambda v: v["last"], reverse=True)
        # Stamped with what was seen BEFORE the read: a write during it makes
        # the next read rebuild again (never stale, at worst once too often).
        _INDEX[folder] = {"stamp": stamp, "files": files, "visits": visits}
        return visits


def forget_index(folder: str | None = None) -> None:
    """Drop the memo (tests; a profile deleted)."""
    with _INDEX_LOCK:
        if folder is None:
            _INDEX.clear()
        else:
            _INDEX.pop(folder, None)


# ---- reading ------------------------------------------------------------------------


def _public(v: dict) -> dict:
    return {k: v[k] for k in ("url", "title", "count", "typed", "last", "site")}


def omnibox(folder: str, now: float | None = None) -> dict:
    """What the address field ranks on for this profile: its strongest
    visits (the global file's cap and order, D1740) and its learned picks
    whose path is still there."""
    now = time.time() if now is None else now
    visits = bh.capped_visits([_public(v) for v in index(folder)], now)
    return {"visits": visits, "shortcuts": visible_shortcuts(folder)}


def page(folder: str, q: str = "", before: float | None = None,
         limit: int | None = None) -> dict:
    """One page of the History page's list, newest first: the visits whose
    url or title holds every word of `q` (any case), last seen before
    `before`. `next` is the `before` of the next page, None at the end. Rows
    seen in the same second as the page's last row all come with it, so a
    page edge never splits them."""
    limit = PAGE_DEFAULT if limit is None else max(1, min(int(limit), PAGE_MAX))
    words = [w for w in (q or "").lower().split() if w]
    out: list[dict] = []
    more = False
    for v in index(folder):
        if before is not None and v["last"] >= before:
            continue
        if words:
            hay = (v["url"] + " " + v["title"]).lower()
            if not all(w in hay for w in words):
                continue
        if len(out) >= limit and v["last"] != out[-1]["last"]:
            more = True
            break
        out.append(_public(v))
    return {"visits": out, "next": out[-1]["last"] if more and out else None}


# ---- shortcuts --------------------------------------------------------------------


def shortcuts_path(folder: str) -> str:
    return os.path.join(folder, ".fused", SHORTCUTS_FILE)


def read_shortcuts(folder: str) -> list[dict]:
    """The profile's learned picks, cleaned, one per (text, href), newest
    first. Garbage reads as empty, entry by entry."""
    data = storage.read_json(shortcuts_path(folder))
    raw = data.get("shortcuts") if isinstance(data, dict) else None
    out: dict[tuple, dict] = {}
    for s in (bh.clean_shortcut(r) for r in (raw if isinstance(raw, list) else [])):
        if s is None:
            continue
        key = (s["text"], s["href"])
        if key not in out or out[key]["last"] < s["last"]:
            out[key] = s
    return bh.capped_shortcuts(list(out.values()))


def _write_shortcuts(folder: str, rows: list[dict]) -> None:
    """Never makes the profile folder: one deleted in Finder stays gone."""
    if not os.path.isdir(folder):
        raise OSError(f"no profile folder at {folder}")
    storage.write_json(shortcuts_path(folder), {"shortcuts": bh.capped_shortcuts(rows)})


def visible_shortcuts(folder: str) -> list[dict]:
    """The picks to rank on: one whose path is gone is hidden, never deleted
    (the file may come back), the global file's rule."""
    rows = read_shortcuts(folder)
    paths = {s["path"] for s in rows if s["path"]}
    gone = bh._gone(paths) if paths else set()
    return [s for s in rows if s["path"] not in gone]


def learn(folder: str, entry: dict, now: float | None = None) -> None:
    """Upsert a pick (already clean) on its (text, href). Raises OSError."""
    now = time.time() if now is None else now
    with _SHORTCUT_LOCK:
        rows = read_shortcuts(folder)
        key = (entry["text"], entry["href"])
        found = next((s for s in rows if (s["text"], s["href"]) == key), None)
        if found is None:
            rows.append({**entry, "n": 1, "last": now})
        else:
            found.update({k: entry[k] for k in ("kind", "name", "sub", "path")},
                         n=found["n"] + 1, last=now)
        _write_shortcuts(folder, rows)


def _drop_shortcuts(folder: str, keep) -> int:
    with _SHORTCUT_LOCK:
        rows = read_shortcuts(folder)
        kept = [s for s in rows if keep(s)]
        if len(kept) != len(rows):
            _write_shortcuts(folder, kept)
        return len(rows) - len(kept)


# ---- forget and clear -----------------------------------------------------------------


def _settle(data: dict) -> None:
    """A site record's summary after visits went: its last page is the
    newest left, its title the site's name from what is left
    (`browser_sites.front_title`, D1742); none left: empty, titled with the
    site key."""
    visits = data["visits"]
    data["title"], data["title_root"] = sites.front_title(data)
    if not visits:
        data.update(first=0, last=0, last_url="")
        return
    newest = max(visits, key=lambda v: v["last"])
    oldest = min(v["last"] for v in visits)
    data["last"] = newest["last"]
    data["last_url"] = newest["url"]
    if not data["first"] or data["first"] > oldest:
        data["first"] = oldest


def _save_or_drop(path: str, data: dict) -> None:
    """A site left with no visits, no chats and nothing else in its folder
    goes (`sites.remove_file`); else its record is rewritten (its chats kept
    as they are)."""
    if data["visits"] or data["chats"] or not sites.remove_file(path):
        _settle(data)
        sites.write_file(path, data)


def forget(folder: str, url: str) -> bool:
    """Shift+Delete on a suggestion, or Delete on the History page: the page
    leaves its site's record (the site too when nothing else is in it) and
    every pick that leads to it. True when anything went."""
    forms = {u for u in (sites.clean_url(url), bh.clean_url(url)) if u}
    if not forms:
        return False
    gone = False
    key = sites.site_key(url)
    if key:
        with sites._LOCK:
            for path, site in sites._site_files(folder):
                if site != key:
                    continue
                data = sites.read_file(path)
                kept = [v for v in data["visits"] if v["url"] not in forms]
                if len(kept) != len(data["visits"]):
                    data["visits"] = kept
                    _save_or_drop(path, data)
                    gone = True
    if os.path.isdir(folder):
        gone = _drop_shortcuts(folder, lambda s: s["href"] not in forms) > 0 or gone
    return gone


def clear(folder: str, since: float | None = None) -> int:
    """Clear browsing history: every visit last seen at or after `since`
    (all of them when None) leaves its record, and so does every pick made
    since then. A site left with nothing is deleted; one that holds chats or
    files keeps them. Answers how many visits went.

    A visit is kept per page, not per load: a page seen yesterday and again
    within the range goes whole (its older loads are not kept apart)."""
    removed = 0
    with sites._LOCK:
        for path, _site in sites._site_files(folder):
            data = sites.read_file(path)
            kept = [v for v in data["visits"] if since is not None and v["last"] < since]
            # Nothing in range: left alone (all time: an empty file goes).
            if len(kept) == len(data["visits"]) and (since is not None or data["chats"]):
                continue
            removed += len(data["visits"]) - len(kept)
            data["visits"] = kept
            _save_or_drop(path, data)
    if os.path.isdir(folder):
        _drop_shortcuts(folder, lambda s: since is not None and s["last"] < since)
        # The suggestion pills' memory of this profile goes with it (D1780).
        from fused_render import browser_pills

        browser_pills.forget_since(folder, since)
    return removed


# ---- the old global file -----------------------------------------------------------


def migrated_path() -> str:
    return bh._path() + ".migrated"


def migrate_global(folder: str, now: float | None = None) -> bool:
    """Once, when profiles first go live: the old global history
    (`browser-history.json`) folds into profile `folder` (the default one,
    "Personal") — its visits into that profile's site records, its picks
    into its picks — and the old file is renamed `….migrated`. Safe to run
    twice: a page or pick already there keeps the larger count and the newer
    time, never the sum. False when there was nothing to move or a write
    failed (the old file then stays, for the next try)."""
    src = bh._path()
    if not os.path.isfile(src) or not os.path.isdir(folder):
        return False
    now = int(time.time() if now is None else now)
    with bh._LOCK:
        data = bh._read(now)
    groups: dict[str, list[dict]] = {}
    for v in data["visits"]:
        key = sites.site_key(v["url"])
        url = sites.clean_url(v["url"])
        if key and url:
            groups.setdefault(key, []).append({**v, "url": url})
    with sites._LOCK:
        for key, visits in groups.items():
            path = sites.site_path(folder, key)
            cur = sites.read_file(path) if sites.is_site(path) else sites.empty_file(key, now)
            by_url = {v["url"]: v for v in cur["visits"]}
            for v in visits:
                title = sites.clean_text(v["title"], sites.MAX_TITLE)
                last = int(v["last"])
                hit = by_url.get(v["url"])
                if hit is None:
                    hit = {"url": v["url"], "title": title, "count": v["count"],
                           "typed": v["typed"], "last": last}
                    cur["visits"].append(hit)
                    by_url[v["url"]] = hit
                    continue
                hit["count"] = max(hit["count"], v["count"])
                hit["typed"] = max(hit["typed"], v["typed"])
                if last > hit["last"]:
                    hit["last"] = last
                    hit["title"] = title or hit["title"]
            cur["visits"] = sites._cap_visits(cur["visits"], now)
            _settle(cur)
            if not sites.write_file(path, cur):
                logger.warning("browser: could not move the old history into %s", path)
                return False
    with _SHORTCUT_LOCK:
        rows = {(s["text"], s["href"]): s for s in read_shortcuts(folder)}
        for s in data["shortcuts"]:
            key = (s["text"], s["href"])
            hit = rows.get(key)
            if hit is None:
                rows[key] = dict(s)
            else:
                hit["n"] = max(hit["n"], s["n"])
                if s["last"] > hit["last"]:
                    hit.update({k: s[k] for k in ("kind", "name", "sub", "path", "last")})
        try:
            _write_shortcuts(folder, list(rows.values()))
        except OSError:
            logger.warning("browser: could not move the old address picks", exc_info=True)
            return False
    try:
        os.replace(src, migrated_path())
    except OSError:
        logger.warning("browser: could not rename the old history file", exc_info=True)
        return False
    logger.info("browser: moved the old history (%d pages) into %s",
                len(data["visits"]), folder)
    return True
