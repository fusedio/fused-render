"""Copy browsing *site data* into a browser profile from a Chrome profile
(the sibling of `browser_signin_copy`, which does cookies). Covers history and
autofill now; site storage (localStorage) is a separate, engine-live path.

Why it is file-level, not DevTools. A cookie is set through the engine's own
DevTools (`Network.setCookies`), so the engine encrypts it and the profile's
open tabs keep working. History and autofill have no DevTools "add" call, so
they are written straight into the engine store's own SQLite files
(`History`, `Web Data`). That store is a real Chromium profile directory
(`browser_profiles.store_dir`); its `urls`, `visits` and `autofill` tables
carry the same schema the live Chrome profile uses (verified: identical across
the Chrome/CEF version gap), so rows move across by column. Neither table holds
an encrypted column, so nothing here needs a key.

The store is written ONLY while the engine has let go of it
(`browser_profiles` release path, as a reset uses): the caller closes the
profile's tabs and releases the store first, this writes, and the engine
reopens it on the profile's next tab. Writing a store the engine still holds
would race its own SQLite handles.

Rows are the user's own browsing; counts are logged, never a URL or a value.
"""
from __future__ import annotations

import logging
import os
import shutil
import sqlite3
import tempfile

logger = logging.getLogger(__name__)

TEMP_PREFIX = "fr-sitedata-"


class Refused(Exception):
    """A copy that cannot be made; the message is the sentence the page shows."""

    def __init__(self, sentence: str, status: int = 409):
        super().__init__(sentence)
        self.status = status


# ---- reading a Chrome profile (plaintext SQLite, no key) ------------------------


def _read_copy(src: str):
    """A read-only connection to a private copy of Chrome SQLite file `src`
    (Chrome locks the live one), with its `-wal`/`-shm` sidecars, or None when
    the file is absent. The caller removes nothing; this cleans its own temp."""
    if not os.path.isfile(src):
        return None, None
    fd, tmp = tempfile.mkstemp(prefix=TEMP_PREFIX, suffix=".db")
    os.close(fd)
    os.chmod(tmp, 0o600)
    extra = []
    shutil.copyfile(src, tmp)
    for suffix in ("-wal", "-shm"):
        if os.path.isfile(src + suffix):
            shutil.copyfile(src + suffix, tmp + suffix)
            extra.append(tmp + suffix)
    con = sqlite3.connect(tmp)
    return con, [tmp, *extra]


def _has_table(con: sqlite3.Connection, name: str) -> bool:
    return con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone() is not None


def read_history(profile_dir: str) -> list[dict]:
    """A Chrome profile's visited pages: one dict per visit with its url row
    (`url`, `title`, `visit_count`, `typed_count`, `last_visit_time`, `hidden`)
    and the visit's own `visit_time` and `transition`. Chrome time units are
    kept verbatim (the engine store counts the same way)."""
    con, paths = _read_copy(os.path.join(profile_dir, "History"))
    if con is None:
        return []
    try:
        if not (_has_table(con, "urls") and _has_table(con, "visits")):
            return []
        rows = con.execute(
            "SELECT u.url, u.title, u.visit_count, u.typed_count, u.last_visit_time, u.hidden, "
            "v.visit_time, v.transition "
            "FROM visits v JOIN urls u ON u.id = v.url "
            "WHERE u.url <> '' ORDER BY v.visit_time").fetchall()
        cols = ("url", "title", "visit_count", "typed_count", "last_visit_time", "hidden", "visit_time", "transition")
        return [dict(zip(cols, r)) for r in rows]
    finally:
        con.close()
        _cleanup(paths)


def read_autofill(profile_dir: str) -> list[dict]:
    """A Chrome profile's saved form-field entries (name → value, with counts
    and dates) from `Web Data`'s `autofill` table. Form autocomplete only; no
    addresses or cards."""
    con, paths = _read_copy(os.path.join(profile_dir, "Web Data"))
    if con is None:
        return []
    try:
        if not _has_table(con, "autofill"):
            return []
        rows = con.execute(
            "SELECT name, value, value_lower, date_created, date_last_used, count "
            "FROM autofill WHERE name <> '' ").fetchall()
        cols = ("name", "value", "value_lower", "date_created", "date_last_used", "count")
        return [dict(zip(cols, r)) for r in rows]
    finally:
        con.close()
        _cleanup(paths)


def _cleanup(paths) -> None:
    for p in paths or ():
        try:
            os.remove(p)
        except OSError:
            pass


# ---- writing into the engine store (SQLite, store already released) -------------


def import_history(store_dir: str, rows: list[dict]) -> int:
    """Add `rows` (from `read_history`) to the engine store's `History`. A url
    already there keeps its id and takes the higher visit/typed counts and the
    later `last_visit_time`; each visit is added against that id. Intra-history
    links (`from_visit`, `opener_visit`) are dropped, so no visit points at a
    row that is not here. Returns visits added. The engine must not hold the
    store. Raises Refused when there is no store to write to."""
    db = os.path.join(store_dir, "History")
    if not os.path.isfile(db):
        raise Refused("This profile has no history store yet. Open a tab in it first, then import.")
    con = sqlite3.connect(db)
    try:
        con.execute("PRAGMA foreign_keys=OFF")
        added = 0
        url_id: dict[str, int] = {}
        for r in rows:
            url = r.get("url") or ""
            if not url:
                continue
            uid = url_id.get(url)
            if uid is None:
                existing = con.execute("SELECT id, visit_count, typed_count, last_visit_time FROM urls WHERE url=?",
                                       (url,)).fetchone()
                if existing:
                    uid = existing[0]
                    con.execute("UPDATE urls SET visit_count=MAX(visit_count,?), typed_count=MAX(typed_count,?), "
                                "last_visit_time=MAX(last_visit_time,?), title=COALESCE(NULLIF(?, ''), title) WHERE id=?",
                                (r.get("visit_count") or 0, r.get("typed_count") or 0, r.get("last_visit_time") or 0,
                                 r.get("title") or "", uid))
                else:
                    cur = con.execute(
                        "INSERT INTO urls (url, title, visit_count, typed_count, last_visit_time, hidden) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        (url, r.get("title") or "", r.get("visit_count") or 0, r.get("typed_count") or 0,
                         r.get("last_visit_time") or 0, r.get("hidden") or 0))
                    uid = cur.lastrowid
                url_id[url] = uid
            vt = r.get("visit_time") or 0
            if vt and con.execute("SELECT 1 FROM visits WHERE url=? AND visit_time=?", (uid, vt)).fetchone():
                continue  # same visit already imported
            con.execute("INSERT INTO visits (url, visit_time, transition, visit_duration) VALUES (?, ?, ?, 0)",
                        (uid, vt, r.get("transition") or 0))
            added += 1
        con.commit()
        return added
    finally:
        con.close()


def import_autofill(store_dir: str, rows: list[dict]) -> int:
    """Add `rows` (from `read_autofill`) to the engine store's `Web Data`
    `autofill` table. A (name, value) already there takes the summed count and
    the wider date range; others are inserted. Returns entries written. The
    engine must not hold the store."""
    db = os.path.join(store_dir, "Web Data")
    if not os.path.isfile(db):
        raise Refused("This profile has no autofill store yet. Open a tab in it first, then import.")
    con = sqlite3.connect(db)
    try:
        written = 0
        for r in rows:
            name, value = r.get("name") or "", r.get("value") or ""
            if not name or not value:
                continue
            con.execute(
                "INSERT INTO autofill (name, value, value_lower, date_created, date_last_used, count) "
                "VALUES (?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(name, value) DO UPDATE SET count=count+excluded.count, "
                "date_created=MIN(date_created, excluded.date_created), "
                "date_last_used=MAX(date_last_used, excluded.date_last_used)",
                (name, value, r.get("value_lower") or value.lower(),
                 r.get("date_created") or 0, r.get("date_last_used") or 0, r.get("count") or 1))
            written += 1
        con.commit()
        return written
    finally:
        con.close()
