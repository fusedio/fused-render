"""The browser-tab registry: which tabs exist, what each shows, who drives it.

A tab is a record (id, profile, last url and title, who opened it, when),
persisted to `<base home>/browser_tabs/tabs.json`, plus live state the engine
reports through the host's state sink (url, title, loading, back/forward) and
the driver (below). Records outlive the process; views do not: after a restart
every record reads `live: False` until something opens it (`ensure_live`, which
`browser()` and `navigate` call), which re-creates the view at its last url.

Every change bumps the tab's `rev` and wakes `wait_changed`, the long-poll the
tab's page uses to follow it. `rev` restarts at 1 with the process, so a poller
asks "anything other than the rev I hold" (a restart then answers at once).
The registry as a whole has a revision too (`registry_rev`, bumped by every
change to any tab, a tab appearing or going): the list's long-poll.

Surfacing (D1701): a tab the user opened from the UI (`POST /tabs`) is `surfaced`: a
window shows it. A tab a popup or an agent opened is not, until some window
`claim`s it (first caller wins), so exactly one window adds it to its strip.
`source` is the tab a popup came from.

Writes of `tabs.json` happen outside the registry lock (a snapshot is taken
under it), so the event loop's non-blocking checks never wait on the disk.

Lifecycle and profiles: `open_tab` checks the profile exists and the engine is
usable, then `profiles.acquire` (unseals a sealed profile, counts the tab),
then `host.create`. `close_tab` and the host's own `{"closed": True}` (the page
called window.close(), the renderer went away) call `host.close` (the former
only) and `profiles.release`, which can wait a few seconds for the engine to let
go of the folder before sealing it, so it runs on a thread of its own, never
under the registry lock and never on the host's thread. `{"popup_url": url}`
(window.open, target=_blank, with a user gesture: the engine drops the rest)
opens a new tab in the same profile that belongs to the USER (D1701; no opener, no
driver), whoever drives the source: the click was the user's.

Driver: one at a time per tab, the user wins, the agent is told (D1694). `take_over`
makes the user the driver; until `hand_back`, `begin_agent_action` raises
`TabDriverError` with a sentence the agent can act on. An agent that acts
becomes the driver (the last agent to act holds it; agents never lock each
other out, the per-tab lock in `TabBrowser` serialises their actions).

URLs from the API and from agents go through `page.normalize_url`: http, https
and about:blank only, never this server's own pages.
"""
from __future__ import annotations

import json
import logging
import os
import re
import secrets
import threading
import time

from fused_render.bots.browser import write_json_atomic
from fused_render.browser_tabs import profiles
from fused_render.browser_tabs.host import HostUnavailable, get_host
from fused_render.browser_tabs.host_logic import safe_url
from fused_render.browser_tabs.page import BLANK, BadUrl, TabBrowser, normalize_url
from fused_render.shell.storage import base_home_dir

log = logging.getLogger(__name__)

TAB_ID_RE = re.compile(r"bt_[0-9a-f]{12}")
PROFILE_ID_RE = re.compile(r"bp_[0-9a-f]{12}")
AGENT_KINDS = ("expert", "task")
AGENT_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")
TITLE_MAX = 300
URL_MAX = 8192
MAX_TABS = 200          # live views (what the engine holds)
MAX_RECORDS = 500       # stored records that are not live; the oldest go first
MAX_LISTENERS = 256     # long-polls waiting at once; more answer at once (each holds a socket)

NOT_OPENED = "the engine could not open this tab"
CLOSED_TAB = "this browser tab was closed"

USER_HOLDS = ("The user has taken over this browser tab. Wait until they hand it back, or ask them to;"
              " do not act on the tab until then.")


class TabError(ValueError):
    """A bad request about a tab (400)."""


class TabNotFound(TabError):
    """No such tab, or no such profile (404)."""


class TabDriverError(TabError):
    """The user holds the tab: an agent may not act on it now (409)."""


# Record fields persisted to tabs.json; the rest of a tab dict is live state.
_STORED = ("id", "profile", "url", "title", "opener", "created", "source", "surfaced")

_cv = threading.Condition(threading.RLock())
_tabs: dict[str, dict] = {}        # tab id -> tab dict (stored + live fields)
_acquired: set[str] = set()        # tab ids whose profile count this process holds (acquire without release)
_browsers: dict[str, TabBrowser] = {}
_loaded = False
_sink_host = None                  # the host our state sink is installed on
_live_locks: dict[str, threading.Lock] = {}   # tab id -> one re-creation at a time (ensure_live)
_workers: list[threading.Thread] = []   # profile releases and popup opens in flight
_listeners: list = []              # callables run on every change (the async long-poll's wake-up)
_rev = 1                           # the registry's revision: any tab changed, appeared or went
_save_seq = 0                      # snapshots taken (under _cv) ...
_saved_seq = 0                     # ... and the newest one written (under _save_lock)
_save_lock = threading.Lock()


# -- persistence ---------------------------------------------------------------
def tabs_path() -> str:
    return os.path.join(base_home_dir(), "browser_tabs", "tabs.json")


def _check_tab(tab_id) -> str:
    if not isinstance(tab_id, str) or not TAB_ID_RE.fullmatch(tab_id):
        raise TabNotFound("no such browser tab")
    return tab_id


def _clean_agent(agent) -> dict | None:
    if agent is None:
        return None
    if (not isinstance(agent, dict) or agent.get("kind") not in AGENT_KINDS
            or not isinstance(agent.get("id"), str) or not AGENT_ID_RE.fullmatch(agent["id"])):
        raise TabError("agent must be {kind: expert|task, id}")
    return {"kind": agent["kind"], "id": agent["id"]}


def _live_fields() -> dict:
    return {"loading": False, "can_back": False, "can_forward": False, "driver": "none", "agent": None,
            "rev": 1, "live": False, "error": None}


def _load_locked() -> None:
    global _loaded
    if _loaded:
        return
    _loaded = True
    try:
        with open(tabs_path(), encoding="utf-8") as f:
            rows = (json.load(f) or {}).get("tabs") or []
    except (OSError, ValueError, AttributeError):
        rows = []
    for r in rows if isinstance(rows, list) else []:
        try:
            if not isinstance(r, dict) or not TAB_ID_RE.fullmatch(r.get("id") or "") \
                    or not PROFILE_ID_RE.fullmatch(r.get("profile") or ""):
                continue
            try:
                url = normalize_url(r.get("url") or "", resolve=False)  # under the lock: no DNS
            except BadUrl:
                url = BLANK
            src = r.get("source")
            _tabs[r["id"]] = {"id": r["id"], "profile": r["profile"], "url": url,
                              "title": str(r.get("title") or "")[:TITLE_MAX],
                              "opener": _clean_agent(r.get("opener")),
                              "created": float(r.get("created") or 0),
                              "source": src if isinstance(src, str) and TAB_ID_RE.fullmatch(src) else None,
                              "surfaced": r.get("surfaced") is not False, **_live_fields()}
        except (TabError, TypeError, ValueError):
            continue


def _snapshot_locked():
    """The records to write, taken under the lock; `_write` puts them on disk after it is released."""
    global _save_seq
    _save_seq += 1
    rows = [{k: t[k] for k in _STORED} for t in sorted(_tabs.values(), key=lambda t: t["created"])]
    return _save_seq, rows


def _write(snap) -> None:
    """Write a snapshot unless a newer one was written already (two writers finishing out of order)."""
    global _saved_seq
    if snap is None:
        return
    seq, rows = snap
    with _save_lock:
        if seq <= _saved_seq:
            return
        path = tabs_path()
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        write_json_atomic(path, {"tabs": rows})
        _saved_seq = seq


def _bump_locked(t: dict) -> None:
    t["rev"] += 1
    _changed_locked()


def _changed_locked() -> None:
    """Wake `wait_changed` and the listeners (a tab's rev moved, or a tab came or went)."""
    global _rev
    _rev += 1
    _cv.notify_all()
    for fn in list(_listeners):
        try:
            fn()
        except Exception:  # noqa: BLE001
            log.exception("a browser tab change listener failed")


def add_listener(fn) -> bool:
    """Call `fn()` (no arguments, any thread, under the registry lock: it must only signal) on every change.
    The route's long-poll waits this way, holding no thread. False (not added) when MAX_LISTENERS already
    wait: the caller answers at once instead."""
    with _cv:
        if len(_listeners) >= MAX_LISTENERS:
            return False
        _listeners.append(fn)
        return True


def remove_listener(fn) -> None:
    with _cv:
        try:
            _listeners.remove(fn)
        except ValueError:
            pass


def _public(t: dict) -> dict:
    out = dict(t)
    out["opener"] = dict(t["opener"]) if t["opener"] else None
    out["agent"] = dict(t["agent"]) if t["agent"] else None
    return out


def _require_locked(tab_id) -> dict:
    _load_locked()
    t = _tabs.get(_check_tab(tab_id))
    if t is None:
        raise TabNotFound("no such browser tab")
    return t


def _bind_host():
    """The current host, with our state sink installed on it (once per host)."""
    global _sink_host
    host = get_host()
    if host is not _sink_host:
        try:
            host.set_state_sink(_on_state)
        except HostUnavailable:
            pass
        _sink_host = host
    return host


def _require_usable(host) -> None:
    ok, reason = host.usable()
    if not ok:
        raise HostUnavailable(reason or "the browser engine is not available")


# -- profiles ------------------------------------------------------------------
def _release_later(pid: str) -> None:
    """`profiles.release` off the caller's thread: it may wait for the engine to let go of the folder."""
    def run():
        try:
            profiles.release(pid, files_released=_engine_probe(pid))
        except Exception:  # noqa: BLE001
            log.exception("releasing browser profile %s failed", pid)

    _start_worker(run, f"browser-tab-release-{pid}")


def _engine_probe(pid: str):
    """The host's own "the engine let go of this profile" probe, when it has one
    (`release_probe(cache_path)`, the macOS host); None: profiles' file probe."""
    probe = getattr(get_host(), "release_probe", None)
    if probe is None:
        return None
    try:
        return probe(profiles.cache_path(pid))
    except Exception:  # noqa: BLE001
        log.warning("browser profile %s: the engine's release probe is unavailable", pid, exc_info=True)
        return None


def _start_worker(fn, name: str) -> None:
    th = threading.Thread(target=fn, name=name, daemon=True)
    with _cv:
        _workers[:] = [x for x in _workers if x.is_alive()]
        _workers.append(th)
    th.start()


def wait_background(timeout_s: float = 10.0) -> bool:
    """Join the background work started so far (profile releases, popup opens): tests, quit. True when
    none is left running."""
    deadline = time.monotonic() + timeout_s
    with _cv:
        pending = list(_workers)
    for th in pending:
        th.join(max(0.0, deadline - time.monotonic()))
    return not any(th.is_alive() for th in pending)


def _cap_records_locked() -> None:
    """Keep at most MAX_RECORDS stored records that are not live: the oldest go (they are only memory of
    tabs no window shows)."""
    idle = sorted((t for t in _tabs.values() if not t["live"]), key=lambda t: t["created"])
    for t in idle[:max(0, len(idle) - MAX_RECORDS)]:
        _tabs.pop(t["id"], None)
        _browsers.pop(t["id"], None)


def _create_view(host, tab_id: str, pid: str, url: str) -> None:
    """acquire + host.create for one tab; the acquire is undone when the view could not be created."""
    cache = profiles.acquire(pid)
    downloads = profiles.downloads_dir(pid)
    # Counted before create: a host may report the view closed (a refused profile folder) before create
    # returns, and that report must release the count.
    with _cv:
        _acquired.add(tab_id)
    try:
        host.create(tab_id, cache, url, downloads)
    except BaseException:
        with _cv:
            held = tab_id in _acquired
            _acquired.discard(tab_id)
        if held:
            _release_later(pid)
        raise


# -- API -----------------------------------------------------------------------
def list_tabs() -> list[dict]:
    with _cv:
        _load_locked()
        return [_public(t) for t in sorted(_tabs.values(), key=lambda t: t["created"])]


def registry_rev() -> int:
    with _cv:
        _load_locked()
        return _rev


def list_since(since) -> tuple[int, list[dict]] | None:
    """`(rev, tabs)` when the registry's revision differs from `since` (None: at once), else None.
    Non-blocking: the list route's long-poll calls it after each wake-up."""
    with _cv:
        _load_locked()
        if since is not None and since == _rev:
            return None
        return _rev, [_public(t) for t in sorted(_tabs.values(), key=lambda t: t["created"])]


def get(tab_id) -> dict | None:
    with _cv:
        _load_locked()
        if not isinstance(tab_id, str) or not TAB_ID_RE.fullmatch(tab_id):
            return None
        t = _tabs.get(tab_id)
        return _public(t) if t else None


def open_tab(profile_id, url="", *, opener: dict | None = None, source: str | None = None,
             surfaced: bool | None = None) -> dict:
    """A new tab in `profile_id` on `url` (about:blank when empty). `opener`: the agent that opened it
    (it is then the driver), None for the user. `source`: the tab a popup came from. `surfaced`: a window
    shows it already (default: only a tab the user opened from the UI, i.e. no opener and no source).
    Raises TabNotFound for an unknown profile, TabError / BadUrl for a bad url, HostUnavailable when there
    is no engine or the engine closed the view while making it."""
    if not isinstance(profile_id, str) or not PROFILE_ID_RE.fullmatch(profile_id):
        raise TabNotFound("no such browser profile")
    url = normalize_url(url)
    opener = _clean_agent(opener)
    if source is not None and (not isinstance(source, str) or not TAB_ID_RE.fullmatch(source)):
        raise TabError("source must be a browser tab id")
    if profiles.get(profile_id) is None:
        raise TabNotFound("no such browser profile")
    host = _bind_host()
    _require_usable(host)
    with _cv:
        _load_locked()
        if sum(1 for x in _tabs.values() if x["live"]) >= MAX_TABS:
            raise TabError(f"at most {MAX_TABS} browser tabs can be open; close some first")
    tab_id = "bt_" + secrets.token_hex(6)
    t = {"id": tab_id, "profile": profile_id, "url": url, "title": "",
         "opener": opener, "created": time.time(), **_live_fields()}
    t["live"] = True
    t["source"] = source
    t["surfaced"] = (opener is None and source is None) if surfaced is None else bool(surfaced)
    if opener:
        t["driver"], t["agent"] = "agent", dict(opener)
    # No registry-wide lock around the creation: `acquire` may wait on that profile's seal (tar, openssl),
    # and that must not hold up tabs of every other profile. A new id needs no serialising.
    with _cv:
        # Registered before the view exists: the engine may report state for it from inside create.
        _tabs[tab_id] = t
    try:
        _create_view(host, tab_id, profile_id, url)
    except BaseException:
        with _cv:
            _tabs.pop(tab_id, None)
            _changed_locked()
        raise
    with _cv:
        if _tabs.get(tab_id) is not t:
            # The engine reported the view closed from inside create (a refused folder): its record and
            # profile count are gone already. Not a tab to hand back.
            raise HostUnavailable(NOT_OPENED)
        _cap_records_locked()
        snap = _snapshot_locked()
        _bump_locked(t)
        out = _public(t)
    _write(snap)
    return out


def _forget(tab_id: str) -> tuple[dict | None, bool]:
    """Drop a tab from the registry: (its dict, whether this process holds a profile count for it)."""
    snap = None
    with _cv:
        t = _tabs.pop(tab_id, None)
        held = tab_id in _acquired
        _acquired.discard(tab_id)
        _browsers.pop(tab_id, None)
        _live_locks.pop(tab_id, None)
        if t is not None:
            snap = _snapshot_locked()
            _changed_locked()
    _write(snap)
    return t, held


def forget_profile(pid: str) -> int:
    """A profile was deleted: its tab records go (a live view, which `profiles.delete` refuses to leave
    behind, is closed too). Returns how many went."""
    with _cv:
        _load_locked()
        ids = [tid for tid, t in _tabs.items() if t["profile"] == pid]
        live = [tid for tid in ids if _tabs[tid]["live"]]
    for tid in live:
        try:
            _bind_host().close(tid)
        except Exception:  # noqa: BLE001 — gone already, or no engine
            log.debug("closing browser tab %s of a deleted profile failed", tid, exc_info=True)
    for tid in ids:
        _forget(tid)  # its profile count (if any) is moot: the profile is gone
    return len(ids)


def close_all_views() -> int:
    """The feature was turned off: every live view closes (records stay, `live: False`, reopened at their
    last url when the feature comes back). Returns how many closed."""
    with _cv:
        _load_locked()
        live = [tid for tid, t in _tabs.items() if t["live"]]
    host = _bind_host()
    for tid in live:
        try:
            host.close(tid)
        except Exception:  # noqa: BLE001
            log.debug("closing browser tab %s failed", tid, exc_info=True)
        with _cv:
            t = _tabs.get(tid)
            held = tid in _acquired
            _acquired.discard(tid)
            _browsers.pop(tid, None)
            if t is not None and t["live"]:
                t["live"] = False
                t["loading"] = False
                _bump_locked(t)
        if held and t is not None:
            _release_later(t["profile"])
    return len(live)


def close_tab(tab_id) -> None:
    with _cv:
        t = _require_locked(tab_id)
        live = t["live"]
    host = _bind_host()
    if live:
        try:
            host.close(tab_id)
        except Exception:  # noqa: BLE001 — gone already, or no engine: the record goes either way
            log.warning("closing browser tab %s in the engine failed", tab_id, exc_info=True)
    t, held = _forget(tab_id)
    if t is not None and held:
        _release_later(t["profile"])


def ensure_live(tab_id) -> dict:
    """The tab's view exists, re-created at its last url when it does not (after a restart). A record
    whose profile was deleted is forgotten (TabNotFound: the tab is closed)."""
    with _cv:
        t = _require_locked(tab_id)
        if t["live"]:
            return _public(t)
        pid = t["profile"]
        lock = _live_locks.setdefault(tab_id, threading.Lock())
    if profiles.get(pid) is None:
        _forget(tab_id)
        raise TabNotFound(CLOSED_TAB)
    host = _bind_host()
    _require_usable(host)
    with lock:  # this tab only: another tab's re-creation (or its profile's unseal) never waits on it
        with _cv:
            t = _require_locked(tab_id)
            if t["live"]:
                return _public(t)
            pid, url = t["profile"], t["url"] or BLANK
            t["live"] = True  # before create: state the engine reports from inside it must land
        try:
            _create_view(host, tab_id, pid, url)
        except BaseException:
            with _cv:
                if tab_id in _tabs:
                    _tabs[tab_id]["live"] = False
            raise
    with _cv:
        t = _tabs.get(tab_id)
        if t is None:
            raise HostUnavailable(NOT_OPENED)  # closed by the engine from inside create
        _bump_locked(t)
        return _public(t)


def browser(tab_id) -> TabBrowser:
    """The page actions for one tab (its view made live first). One TabBrowser per tab, so its lock is
    the tab's."""
    ensure_live(tab_id)
    with _cv:
        t = _require_locked(tab_id)
        b = _browsers.get(tab_id)
        if b is None:
            b = _browsers[tab_id] = TabBrowser(tab_id, profiles.downloads_dir(t["profile"]),
                                               on_page=lambda url, title: _on_page(tab_id, url, title))
        return b


def _on_page(tab_id: str, url, title) -> None:
    _on_state(tab_id, {"url": url, "title": title})


def navigate(tab_id, url) -> dict:
    url = normalize_url(url)
    ensure_live(tab_id)
    _bind_host().navigate(tab_id, url)
    return get(tab_id) or {}


def _host_op(tab_id, op: str) -> dict:
    with _cv:
        t = _require_locked(tab_id)
        if not t["live"]:
            raise HostUnavailable("this tab is not open; open it first")
    getattr(_bind_host(), op)(tab_id)
    return get(tab_id) or {}


def back(tab_id) -> dict:
    return _host_op(tab_id, "back")


def forward(tab_id) -> dict:
    return _host_op(tab_id, "forward")


def reload(tab_id) -> dict:
    return _host_op(tab_id, "reload")


def stop(tab_id) -> dict:
    return _host_op(tab_id, "stop")


def take_over(tab_id) -> dict:
    """The user drives the tab; agent actions are refused until `hand_back`. `agent` (the last agent that
    drove it) is kept, so the page can offer to hand the tab back to it."""
    with _cv:
        t = _require_locked(tab_id)
        if t["driver"] != "user":
            t["driver"] = "user"
            _bump_locked(t)
        return _public(t)


def hand_back(tab_id) -> dict:
    """The user lets go: the agent that drove the tab drives it again (`"agent"`), or nobody (`"none"`)."""
    with _cv:
        t = _require_locked(tab_id)
        if t["driver"] == "user":
            t["driver"] = "agent" if t["agent"] else "none"
            _bump_locked(t)
        return _public(t)


def claim(tab_id) -> dict:
    """A window adds an unsurfaced tab (a popup's, an agent's) to its strip. Atomic, first caller wins:
    `{claimed: True, tab}` once, `{claimed: False}` to everyone after (and for a tab surfaced already)."""
    with _cv:
        t = _require_locked(tab_id)
        if t["surfaced"]:
            return {"claimed": False}
        t["surfaced"] = True
        snap = _snapshot_locked()
        _bump_locked(t)
        out = _public(t)
    _write(snap)
    return {"claimed": True, "tab": out}


def begin_agent_action(tab_id, agent) -> None:
    """An agent is about to act on the tab: refused (TabDriverError) while the user holds it; otherwise
    the agent becomes the driver."""
    agent = _clean_agent(agent)
    if agent is None:
        raise TabError("agent must be {kind: expert|task, id}")
    with _cv:
        t = _require_locked(tab_id)
        if t["driver"] == "user":
            raise TabDriverError(USER_HOLDS)
        if t["driver"] != "agent" or t["agent"] != agent:
            t["driver"], t["agent"] = "agent", agent
            _bump_locked(t)


def wait_changed(tab_id, since_rev, timeout_s) -> dict | None:
    """The tab once its rev differs from `since_rev` (at once when it already does), None when
    `timeout_s` passes first. Raises TabNotFound when the tab does not exist or closes meanwhile."""
    deadline = time.monotonic() + max(0.0, float(timeout_s))
    with _cv:
        while True:
            t = _require_locked(tab_id)
            if t["rev"] != since_rev:
                return _public(t)
            left = deadline - time.monotonic()
            if left <= 0:
                return None
            _cv.wait(left)


# -- engine -> registry --------------------------------------------------------
def _on_state(tab_id, d) -> None:
    """The host's state sink: any thread (the engine's main thread included), so it never blocks and
    never raises into the engine."""
    try:
        if not isinstance(d, dict) or not isinstance(tab_id, str):
            return
        if d.get("closed"):
            t, held = _forget(tab_id)
            if t is not None and held:
                _release_later(t["profile"])
            return
        if "popup_url" in d:
            _open_popup(tab_id, d.get("popup_url"))
            return
        snap = None
        with _cv:
            t = _tabs.get(tab_id)
            if t is None:
                return
            changed = persist = False
            if "error" in d:
                err = str(d["error"] or "")[:200] or None  # "" / None: the next load succeeded
                if t["error"] != err:
                    t["error"] = err
                    changed = True
            for key, kind in (("url", str), ("title", str), ("loading", bool), ("can_back", bool),
                              ("can_forward", bool)):
                if key not in d or d[key] is None:
                    continue
                v = kind(d[key])
                if key == "url":
                    v = v[:URL_MAX]
                elif key == "title":
                    v = v[:TITLE_MAX]
                if t[key] != v:
                    t[key] = v
                    changed = True
                    persist = persist or key in ("url", "title")
            if persist:
                snap = _snapshot_locked()
            if changed:
                _bump_locked(t)
        _write(snap)
    except Exception:  # noqa: BLE001
        log.exception("browser tab state update failed")


def _open_popup(source_id: str, url) -> None:
    """A popup from a tab (window.open, target=_blank, ⌘-click: the engine reports only those with a user
    gesture): a new tab in the same profile, opened on a thread of its own (the host's thread must not wait
    on view creation, nor on the URL check's DNS lookup). The gesture was the user's, so the tab is the
    user's too (no opener, no driver) even when an agent drives the source: an agent gets no tab out of a
    click the user made. `source` names the tab it came from; it is not surfaced until a window claims it."""
    with _cv:
        src = _tabs.get(source_id)
        if src is None:
            return
        pid = src["profile"]
    url = url if isinstance(url, str) else ""

    def run():
        try:
            open_tab(pid, url, source=source_id)
        except BadUrl:
            log.info("browser tab %s: popup to %s refused", source_id, safe_url(url))
        except Exception as e:  # noqa: BLE001
            log.warning("opening a popup from browser tab %s failed: %s", source_id, type(e).__name__)

    _start_worker(run, f"browser-tab-popup-{source_id}")


def reset_for_tests() -> None:
    """Forget every in-memory tab (records reload from disk on next use)."""
    global _loaded, _sink_host
    wait_background(10.0)
    with _cv:
        _tabs.clear()
        _acquired.clear()
        _browsers.clear()
        _live_locks.clear()
        _listeners.clear()
        _loaded = False
        _sink_host = None
