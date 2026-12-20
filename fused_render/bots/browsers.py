"""Browsers: the Chrome profiles bots run on, one `BrowserProcess` each (docs/bots.md §1, §5).

A browser is a folder, `<home>/bots/data/browsers/<bid>/` (profile/, profile.enc,
browser.json: id, name, encrypt, created, chrome_profile), plus a cache folder
`<home>/bots/cache/browsers/<bid>/` (session.json, Chrome's live handle). A bot
names its browser in bot.json (`browser_id`); several bots may name the same one
and then share its logins: one Chrome process, a window per bot. A bot made
without one gets a browser of its own, with the bot's id.

Bots from before browsers existed kept their profile under the bot folder
(`bots/<id>/profile`); `adopt()` moves it into `browsers/<id>/` the first time
that bot loads, so nothing is copied and an upgrade changes no login.

The process objects are kept here (one per folder, like the bot registry) so
two bots sharing a browser share the lock and the Chrome handle.
"""
from __future__ import annotations

import json
import logging
import os
import shutil
import sqlite3
import tempfile
import threading
import time

from fused_render.bots import paths as bpaths
from fused_render.bots.browser import BrowserProcess, write_json_atomic

log = logging.getLogger(__name__)

_lock = threading.Lock()
_procs: dict = {}  # browser dir -> BrowserProcess
_complete = False  # the latest registry scan built every bot on disk (mark_complete)


def data_dir() -> str:
    p = os.path.join(bpaths.data_root(), "browsers")
    os.makedirs(p, exist_ok=True)
    return p


def cache_dir() -> str:
    p = os.path.join(bpaths.cache_root(), "browsers")
    os.makedirs(p, exist_ok=True)
    return p


def browser_dir(bid: str) -> str:
    return os.path.join(data_dir(), bid)


def browser_cache_dir(bid: str) -> str:
    return os.path.join(cache_dir(), bid)


def meta_path(bid: str) -> str:
    return os.path.join(browser_dir(bid), "browser.json")


def read_meta(bid: str) -> dict:
    try:
        with open(meta_path(bid), encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:  # noqa: BLE001
        return {}


def write_meta(bid: str, meta: dict) -> None:
    os.makedirs(browser_dir(bid), exist_ok=True)
    write_json_atomic(meta_path(bid), meta)


def exists(bid: str) -> bool:
    return bool(bid) and os.path.isfile(meta_path(bid))


def ensure(bid: str, name: str = "", encrypt: bool = False) -> dict:
    """The browser's browser.json, written on first use."""
    m = read_meta(bid)
    if not m:
        m = {"id": bid, "name": name or "", "encrypt": bool(encrypt), "created": time.time()}
        write_meta(bid, m)
    return m


def get(bid: str) -> BrowserProcess:
    """The process for browser `bid` (built on first ask, then kept)."""
    bid = os.path.basename(bid or "")
    if not bid:
        raise ValueError("no browser id")
    key = browser_dir(bid)
    with _lock:
        p = _procs.get(key)
        if p is None:
            p = BrowserProcess(key, browser_cache_dir(bid))
            p.encrypt = bool(read_meta(bid).get("encrypt"))
            p.complete = _complete  # a process built after the scan inherits its verdict
            _procs[key] = p
        return p


def mark_complete(complete: bool = True) -> None:
    """Every bot on disk is built (registry.all ran clean): a window no view owns is now an orphan
    a view may close (Browser._sweep_orphans). A scan that could not list or build a bot passes
    False: until a clean one, a window may be an unbuilt bot's."""
    global _complete
    with _lock:
        _complete = complete
        for p in _procs.values():
            p.complete = complete


def stop_all(budget_s: float = 8.0) -> int:
    """Quit every Chrome this process launched, in parallel, waiting at most
    `budget_s` for the confirmations. Returns how many processes were told.

    The quit path (app.py `_stop_children`): `BrowserProcess.stop` escalates
    Browser.close → SIGTERM → SIGKILL with 3 + 3 + 2 s of waits, so walking the
    processes in sequence would spend the whole children budget on the first
    Chrome and never signal the second. One thread each: every Chrome gets
    Browser.close at once. Browser.close is the load-bearing step (measured: a
    headless Chrome is gone well inside a second); the quit terminates when
    its 5 s children budget ends, so a Chrome that outlived close AND SIGTERM
    is already hung and may never see the SIGKILL. The walk is `_procs`: every
    browser this process holds a handle for, exactly what the lifespan path
    always stopped — `stop` quits whatever pid the profile's session.json
    names, ours or (a restart since) not. Idempotent: a process already
    stopped has no session and `stop` is a no-op on it."""
    with _lock:
        procs = list(_procs.values())
    threads = []
    for p in procs:
        t = threading.Thread(target=p.stop, daemon=True, name="bots-chrome-stop")
        t.start()
        threads.append(t)
    deadline = time.monotonic() + budget_s
    for t in threads:
        t.join(max(0.0, deadline - time.monotonic()))
    return len(procs)


def forget(bid: str) -> None:
    with _lock:
        _procs.pop(browser_dir(bid), None)


def set_encrypt(bid: str, on: bool) -> None:
    m = ensure(bid)
    m["encrypt"] = bool(on)
    write_meta(bid, m)
    get(bid).encrypt = bool(on)


def set_field(bid: str, key: str, value) -> None:
    m = ensure(bid)
    m[key] = value
    write_meta(bid, m)


def rename(bid: str, name: str) -> str:
    name = " ".join(str(name or "").split())[:60]
    if not name:
        raise ValueError("give the browser a name")
    set_field(bid, "name", name)
    return name


def display_name(bid: str, bots) -> str:
    """The browser's name for pickers: its own, else the first bot on it."""
    m = read_meta(bid)
    if m.get("name"):
        return m["name"]
    for b in bots:
        if (b.meta.get("browser_id") or b.id) == bid:
            return b.meta.get("name") or bid
    return bid


# Sites a browser is signed in to, read off the cookie jar's host keys (no values: those are
# encrypted and none of our business). Best effort: a missing or busy jar gives [].
SITE_HOSTS = [
    ("google.com", "Google"), ("linkedin.com", "LinkedIn"), ("github.com", "GitHub"), ("x.com", "X"), ("twitter.com", "X"),
    ("instagram.com", "Instagram"), ("facebook.com", "Facebook"), ("reddit.com", "Reddit"), ("youtube.com", "YouTube"),
    ("tiktok.com", "TikTok"), ("notion.so", "Notion"), ("slack.com", "Slack"), ("amazon.com", "Amazon"), ("apple.com", "Apple"),
    ("microsoft.com", "Microsoft"), ("live.com", "Microsoft"), ("airbnb.com", "Airbnb"), ("booking.com", "Booking"),
]
# Cookies that mean "signed in" per host (an anonymous visit sets plenty of cookies too).
SIGNED_IN = {"google.com": ("SID", "SAPISID"), "linkedin.com": ("li_at",), "github.com": ("user_session", "logged_in"),
             "x.com": ("auth_token",), "twitter.com": ("auth_token",), "instagram.com": ("sessionid",), "facebook.com": ("c_user",),
             "reddit.com": ("reddit_session",), "youtube.com": ("SID", "SAPISID"), "tiktok.com": ("sessionid",),
             "notion.so": ("token_v2",), "slack.com": ("d",), "amazon.com": ("x-main", "sess-at-main"), "apple.com": ("myacinfo",),
             "microsoft.com": ("ESTSAUTH",), "live.com": ("ESTSAUTH",), "airbnb.com": ("_aat",), "booking.com": ("bkng",)}
_sites_cache: dict = {}  # jar path -> (jar mtime, [names])


def cookie_jar(profile_dir: str) -> str | None:
    """The cookie jar of a Chromium profile folder (`<dir>/Network/Cookies`, or
    the older `<dir>/Cookies`), None when it has none yet. Also used for the
    browser tabs' own profile stores (shell/browser_profiles, D1741)."""
    return next((p for p in (os.path.join(profile_dir, "Network", "Cookies"), os.path.join(profile_dir, "Cookies"))
                 if os.path.isfile(p)), None)


def sites(bid: str) -> list[str]:
    jar = cookie_jar(os.path.join(browser_dir(bid), "profile", "Default"))
    if jar is None:  # Chrome 115+ keeps the jar under Network/; older profiles (and imports from them) at Default/Cookies
        return []
    return signed_in_sites(jar)


def signed_in_sites(jar: str) -> list[str]:
    """The SITE_HOSTS labels the cookie jar at `jar` is signed in to, cached on
    the jar's mtime. Best effort: a missing or busy jar gives []."""
    try:
        mt = os.path.getmtime(jar)
    except OSError:
        return []
    hit = _sites_cache.get(jar)
    if hit and hit[0] == mt:
        return hit[1]
    out: list[str] = []
    tmp = None
    try:
        fd, tmp = tempfile.mkstemp(suffix=".sqlite")
        os.close(fd)
        shutil.copyfile(jar, tmp)  # Chrome holds the live file locked; a copy reads fine
        con = sqlite3.connect(tmp)
        try:
            rows = con.execute("select host_key, name from cookies").fetchall()
        finally:
            con.close()
        out = labels_for(rows)
    except Exception:  # noqa: BLE001
        out = []
    finally:
        if tmp:
            try:
                os.remove(tmp)
            except OSError:
                pass
    _sites_cache[jar] = (mt, out)
    return out


def labels_for(rows) -> list[str]:
    """The SITE_HOSTS labels a set of (host, cookie name) pairs is signed in
    to, in SITE_HOSTS order, each once. Also used on cookies read over
    DevTools (shell/browser_signin_copy, D1744)."""
    have = {}
    for host, name in rows:
        h = (host or "").lstrip(".")
        for dom, label in SITE_HOSTS:
            if (h == dom or h.endswith("." + dom)) and name in SIGNED_IN.get(dom, ()):
                have[label] = True
    out = [label for _, label in SITE_HOSTS if have.get(label)]
    seen: set = set()
    return [x for x in out if not (x in seen or seen.add(x))]


def remove(bid: str) -> None:
    """Delete a browser's folders (its logins). The caller stops Chrome first."""
    forget(bid)
    shutil.rmtree(browser_dir(bid), ignore_errors=True)
    shutil.rmtree(browser_cache_dir(bid), ignore_errors=True)


# ------------------------------------------------------------------ adopt ---
_MOVE = ("profile", "profile.enc")


def adopt(bot_id: str, bot_dir: str, bot_cache_dir: str, meta: dict) -> str:
    """A bot without `browser_id`: give it a browser of its own (same id) and
    move its old per-bot profile there. A Chrome still holding the old profile
    (left from before the upgrade) is stopped first. Returns the browser id."""
    bid = bot_id
    old_profile = os.path.join(bot_dir, "profile")
    old_sealed = os.path.join(bot_dir, "profile.enc")
    if os.path.exists(old_profile) or os.path.exists(old_sealed):
        old = BrowserProcess(bot_dir, bot_cache_dir)
        try:
            if old.alive():
                old.stop(seal=False)
        except Exception:  # noqa: BLE001
            log.warning("browser %s: could not stop the pre-upgrade Chrome", bid, exc_info=True)
        dst = browser_dir(bid)
        os.makedirs(dst, exist_ok=True)
        for name in _MOVE:
            src, to = os.path.join(bot_dir, name), os.path.join(dst, name)
            if os.path.exists(src) and not os.path.exists(to):
                try:
                    shutil.move(src, to)
                except OSError:
                    log.warning("browser %s: could not move %s", bid, src, exc_info=True)
        try:
            os.remove(os.path.join(bot_cache_dir, "session.json"))
        except OSError:
            pass
    ensure(bid, name=meta.get("name") or "", encrypt=bool(meta.get("encrypt")))
    if meta.get("chrome_profile"):
        set_field(bid, "chrome_profile", meta["chrome_profile"])
    return bid


# ------------------------------------------------------------------ listing ---
def users(bid: str, bots) -> list:
    """The bots (objects) whose browser is `bid`."""
    return [b for b in bots if (b.meta.get("browser_id") or b.id) == bid]


def _metas_on_disk() -> list[dict] | None:
    """Every bot.json as written (no Bot built), or None when one is unreadable:
    a decision about deleting logins must not be made on a partial list."""
    from fused_render.bots import store
    # Straight off the bots root, not store.list_ids(): the folder index leaves out a folder whose bot.json is
    # torn (or a symlink, or claims an id twice), and that bot's browser would then read as an orphan.
    out = store.read_all_metas()
    if out is None:
        return None
    # Bots still in the pre-v3 legacy tree (the migration has not lifted them yet) name browsers too; reading them
    # here is what keeps the sweep from removing their logins in the window before the stamp.
    # …and bots the v3 migration parked under `<bots_root>/.unmigrated/<id>/` (unreadable bot.json or a bad id):
    # the user may repair them by hand, so their logins stay until then. A parked bot.json that cannot be read is
    # a partial list like any other (its `browser_id` may be a shared browser's, not its folder name): None.
    legacy = bpaths.legacy_data_dir()
    parked = os.path.join(bpaths.bots_root(), ".unmigrated")
    for base in (legacy, parked):
        try:
            names = sorted(os.listdir(base)) if os.path.isdir(base) else []
        except OSError:
            return None
        for n in names:
            meta = os.path.join(base, n, "bot.json")
            # lexists, not isfile: a DANGLING bot.json symlink is a bot.json nobody can read, not "no bot.json".
            if not os.path.lexists(meta):
                continue
            m = store._read_object(meta)  # None for a symlink, a non-regular file, bad JSON or a non-object
            if m is None:
                return None
            out.append({**m, "id": m.get("id") or n})
    return out


def used_on_disk(bid: str, except_id: str = "") -> bool | None:
    """True when a bot other than `except_id` names browser `bid` in its
    bot.json (loaded or not, this app or the other one sharing the home),
    None when a bot.json could not be read."""
    metas = _metas_on_disk()
    if metas is None:
        return None
    return any(((m.get("browser_id") or m["id"]) == bid) and m["id"] != except_id for m in metas)


def listing(bots) -> list[dict]:
    """[{id, name, encrypt, running, bots: [{id, name}]}] for every browser a bot
    uses (orphan folders are left out; `sweep` removes them)."""
    out = {}
    for b in bots:
        bid = b.meta.get("browser_id") or b.id
        row = out.get(bid)
        if row is None:
            m = read_meta(bid)
            p = get(bid)
            row = out[bid] = {"id": bid, "name": m.get("name") or "", "encrypt": bool(m.get("encrypt")),
                              "chrome_profile": m.get("chrome_profile") or "", "sites": sites(bid),
                              "running": bool((p.session() or {}).get("pid")), "bots": []}
        row["bots"].append({"id": b.id, "name": b.meta.get("name") or ""})
    for row in out.values():
        if not row["name"]:
            row["name"] = row["bots"][0]["name"] or row["id"]  # unnamed: the first bot's name stands in
    return list(out.values())


def sweep(bots) -> int:
    """Remove browser folders no bot names (a bot deleted while its Chrome was
    busy, or a crash between detach and remove). Returns how many went."""
    metas = _metas_on_disk()
    if metas is None:
        log.warning("browser sweep skipped: a bot.json is unreadable")
        return 0
    used = {(m.get("browser_id") or m["id"]) for m in metas} | {b.id for b in bots}
    gone = 0
    try:
        names = os.listdir(data_dir())
    except OSError:
        return 0
    for n in names:
        if n in used or n.startswith("."):
            continue
        p = _procs.get(browser_dir(n)) or BrowserProcess(browser_dir(n), browser_cache_dir(n))
        if p.views or p.alive():  # a Chrome still up on it (the other app's, say) is not an orphan
            continue
        remove(n)
        gone += 1
    return gone
