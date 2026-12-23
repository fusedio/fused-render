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
import sys
import tempfile
import threading
import time

from fused_render.shell import browser_profiles as profiles

#: Only ordinary web pages are imported; never javascript:, data:, file:,
#: chrome:, etc. (a stored javascript: "visit" is an injection vector).
_WEB_SCHEMES = ("http://", "https://")

logger = logging.getLogger(__name__)

TEMP_PREFIX = "fr-sitedata-"
#: What `copy` can bring across (cookies have their own route: live engine).
ITEMS = ("history", "autofill")
#: One site-data copy at a time in this process.
_RUN = threading.Lock()


class Refused(Exception):
    """A copy that cannot be made; the message is the sentence the page shows."""

    def __init__(self, sentence: str, status: int = 409):
        super().__init__(sentence)
        self.status = status


# ---- reading a Chrome profile (plaintext SQLite, no key) ------------------------


def _read_copy(src: str):
    """A connection to a private copy of Chrome SQLite file `src` (Chrome locks
    the live one), with its `-wal`/`-shm` sidecars, or None when the file is
    absent. These are PLAINTEXT (history, autofill), so the copies live in a
    0700 temp dir and are swept if a crash leaves them. The caller removes
    nothing; this cleans its own temp on any failure before it returns."""
    if not os.path.isfile(src):
        return None, None
    sweep_stale_temp()
    d = tempfile.mkdtemp(prefix=TEMP_PREFIX)  # 0700; one dir holds db + sidecars, no 0644 window
    try:
        tmp = os.path.join(d, "db")
        shutil.copyfile(src, tmp)
        for suffix in ("-wal", "-shm"):
            if os.path.isfile(src + suffix):
                shutil.copyfile(src + suffix, tmp + suffix)
        con = sqlite3.connect(tmp)
        con.execute("PRAGMA trusted_schema=OFF")  # a crafted db must not run views/triggers
        return con, [d]
    except Exception:  # noqa: BLE001 — a copy/connect failure must not leak plaintext
        shutil.rmtree(d, ignore_errors=True)
        raise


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
        return [dict(zip(cols, r)) for r in rows if (r[0] or "").lower().startswith(_WEB_SCHEMES)]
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
        shutil.rmtree(p, ignore_errors=True)


#: A temp copy older than this is one a killed read left behind.
TEMP_STALE_S = 600.0


def sweep_stale_temp(now: float | None = None) -> int:
    """Remove `fr-sitedata-*` temp dirs a killed read left behind (plaintext
    history/autofill must not linger). Returns how many went."""
    root = tempfile.gettempdir()
    now = time.time() if now is None else now
    gone = 0
    try:
        names = os.listdir(root)
    except OSError:
        return 0
    for n in names:
        p = os.path.join(root, n)
        try:
            if not n.startswith(TEMP_PREFIX) or os.path.islink(p) or now - os.path.getmtime(p) <= TEMP_STALE_S:
                continue
            shutil.rmtree(p, ignore_errors=True) if os.path.isdir(p) else os.remove(p)
            gone += 1
        except OSError:
            continue
    return gone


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


# ---- the whole copy -------------------------------------------------------------


def _chrome_profile_path(source_id: str) -> str:
    """The folder of the user's Chrome profile `source_id`, validated."""
    from fused_render.bots import bot

    root = bot.chrome_dir()
    name = os.path.basename(source_id or "")
    src = os.path.join(root, name)
    if not name or name in (".", "..") or not os.path.isfile(os.path.join(src, "Preferences")):
        raise Refused("That Chrome profile was not found.", 404)
    return src


_READERS = {"history": read_history, "autofill": read_autofill}
_IMPORTERS = {"history": import_history, "autofill": import_autofill}


def copy(profile_id: str, kind: str, source_id: str, items) -> dict:
    """Copy the chosen site data (`items` ⊆ ITEMS) of Chrome profile
    `source_id` into browser profile `profile_id`. The engine must let go of
    the target store first, so the page closes the profile's tabs before this.
    Returns a count per item; raises Refused."""
    want = [i for i in (items or []) if i in ITEMS]
    if kind != "chrome" or not isinstance(source_id, str) or not source_id:
        raise Refused("Pick a Chrome profile to copy from.", 400)
    if not want:
        raise Refused("Pick what to copy: history or autofill.", 400)
    from fused_render.shell import browser_signin_copy as signin

    if sys.platform != "darwin":
        raise Refused("Copying site data works only in the desktop app on a Mac.")
    problem = signin.engine_problem() or signin.profiles_problem()
    if problem:
        raise Refused(problem)
    target = profiles.get(profile_id)
    if target is None:
        raise Refused("No such profile.", 404)
    src = _chrome_profile_path(source_id)
    if not _RUN.acquire(blocking=False):
        raise Refused("Another copy is running. Try again when it is done.")
    try:
        data = {}
        for item in want:
            try:
                data[item] = _READERS[item](src)
            except Refused:
                raise
            except Exception as exc:  # noqa: BLE001 — never name a row
                logger.warning("sitedata copy: reading %s failed: %s", item, exc)
                raise Refused("That site data could not be read from Chrome.") from None
        store = profiles.store_dir(target["id"])
        release = getattr(profiles, "_STORE_RELEASE", None)
        freed = False
        if release is not None:
            try:
                freed = bool(release(store))
            except Exception:  # noqa: BLE001
                logger.warning("sitedata copy: store release failed for %s", target["id"], exc_info=True)
        if not freed:
            raise Refused("Close this profile's open tabs, then import again.")
        out = {}
        for item in want:
            out[item] = _IMPORTERS[item](store, data[item])
        logger.info("sitedata copy: %s into profile %s", ", ".join(f"{k}={v}" for k, v in out.items()), target["id"])
        return out
    finally:
        _RUN.release()
