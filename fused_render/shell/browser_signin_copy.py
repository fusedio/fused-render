"""Copy sign-ins into a browser profile from a Chrome profile or a bot's
browser (D1744, SPEC BT-18).

Why not copy the files: a bot's browser is real Google Chrome (headless,
`bots/browser.py`), and so is the user's own Chrome; both encrypt cookie
values with Chrome's own Keychain key. The app's engine (CEF) encrypts its
stores with a different (mock) key, so a cookie file copied across reads as
garbage. Each side is therefore asked through its own browser:

* READ through Chrome over DevTools, `Storage.getCookies`:
  - a bot's browser: its own process object and lock (`browsers.get`),
    started headless when it is not running (and stopped again after),
    refused while a bot on it is mid-task or the user drives it;
  - a Chrome profile: only what Chrome needs to open the cookie jar (the
    profile's `Network/Cookies*` or older `Cookies*`, its `Preferences`, and
    the `os_crypt` part of `Local State`) is copied into a private temp
    user-data-dir (0700); a headless Chrome is started on THAT the way the
    bots start theirs, read, stopped, and the folder removed in a `finally`.
    The live Chrome profile is only ever read (Chrome holds a lock on it).
* WRITE through the engine over DevTools, `Network.setCookies`: on AppKit's
  main thread a hidden engine view on the profile's store (a window far off
  every screen, never ordered front or made key), `about:blank`, the cookies
  in chunks, a read-back (`Network.getAllCookies`) that counts what is
  there, then the view is closed. The profile's open tabs keep working and
  see the cookies on their next load.

It ADDS sign-ins: a cookie with the same name, domain and path is replaced;
nothing is removed. Cookie values are secrets: never logged, never written
anywhere but the target store, never returned over HTTP (only a count and the
signed-in site labels). Known limit: an account whose session is tied to the
device it was made on may sign out again later.
"""
from __future__ import annotations

import json
import logging
import os
import shutil
import sys
import tempfile
import threading
import time

from fused_render.shell import browser_profiles as profiles

logger = logging.getLogger(__name__)

#: Cookies per `Network.setCookies` call.
CHUNK = 100
#: The whole write (view made, every chunk, the read-back) must end by then.
WRITE_DEADLINE_S = 45.0
#: How long a copy waits for a bot browser's lock (a bot's action holds it).
LOCK_WAIT_S = 10.0
#: How often the hidden view is asked again while its browser is being made.
POLL_S = 0.1

_SAME_SITE = frozenset({"Strict", "Lax", "None"})
_PRIORITY = frozenset({"Low", "Medium", "High"})
_SCHEME = frozenset({"Unset", "NonSecure", "Secure"})

#: One copy at a time in this process.
_RUN = threading.Lock()


class Refused(Exception):
    """A copy that cannot be made; the message is the plain sentence the page
    shows, `status` the HTTP status."""

    def __init__(self, sentence: str, status: int = 409):
        super().__init__(sentence)
        self.status = status


# ---- sources ------------------------------------------------------------------


def _botmod():
    from fused_render.bots import bot

    return bot


def chrome_sources() -> list[dict]:
    """The user's Chrome profiles (the bots' own list: dir, name, email)."""
    try:
        rows = _botmod().chrome_profiles()
    except Exception:  # noqa: BLE001 — no Chrome folder, an unreadable one: none
        return []
    out = []
    for p in rows:
        label = " · ".join(x for x in ("Chrome", p.get("name") or p["dir"], p.get("email") or "") if x)
        out.append({"kind": "chrome", "id": p["dir"], "name": p.get("name") or p["dir"],
                    "email": p.get("email") or "", "label": label})
    return out


def _bot_rows() -> list[dict]:
    """The bots' browsers as Settings > Browsers lists them. [] when this
    process does not run the bots (another app owns them) or they cannot be
    listed."""
    from fused_render.bots import browsers, registry

    return browsers.listing(registry.all())


def bot_sources() -> list[dict]:
    try:
        rows = _bot_rows()
    except Exception:  # noqa: BLE001
        return []
    return [{"kind": "bot", "id": r["id"], "name": r.get("name") or r["id"], "sites": list(r.get("sites") or []),
             "label": f"Bot browser · {r.get('name') or r['id']}"} for r in rows]


def sources() -> list[dict]:
    """Every place sign-ins can be copied from: Chrome profiles first."""
    return chrome_sources() + bot_sources()


# ---- the cookie fields ----------------------------------------------------------


def to_param(c: dict, now: float | None = None) -> dict | None:
    """A DevTools `Network.Cookie` (as `Storage.getCookies` gives it) as a
    `Network.CookieParam` for `Network.setCookies`; None for one that cannot
    or should not be set (expired, an opaque partition, a malformed row).

    A host-only cookie comes back with a domain without a leading dot and is
    set the same way, which keeps it host-only. A session cookie is set with
    no `expires` (the stores keep session cookies, `persist_session_cookies`).
    `sameSite: None` without `secure` (a legacy cookie Chrome kept) is set
    without `sameSite`: the engine refuses the pair."""
    if not isinstance(c, dict):
        return None
    name, value, domain = c.get("name"), c.get("value"), c.get("domain")
    if not isinstance(name, str) or not isinstance(value, str) or not isinstance(domain, str) or not domain:
        return None
    if c.get("partitionKeyOpaque"):
        return None
    secure = bool(c.get("secure"))
    out: dict = {"name": name, "value": value, "domain": domain,
                 "path": c.get("path") if isinstance(c.get("path"), str) and c.get("path") else "/",
                 "secure": secure, "httpOnly": bool(c.get("httpOnly"))}
    same_site = c.get("sameSite")
    if same_site in _SAME_SITE and not (same_site == "None" and not secure):
        out["sameSite"] = same_site
    expires = c.get("expires")
    if not c.get("session") and isinstance(expires, (int, float)) and not isinstance(expires, bool) and expires > 0:
        if expires <= (time.time() if now is None else now):
            return None
        out["expires"] = float(expires)
    if c.get("priority") in _PRIORITY:
        out["priority"] = c["priority"]
    if c.get("sourceScheme") in _SCHEME:
        out["sourceScheme"] = c["sourceScheme"]
    port = c.get("sourcePort")
    if isinstance(port, int) and not isinstance(port, bool) and 0 < port <= 65535:
        out["sourcePort"] = port
    pk = c.get("partitionKey")
    if isinstance(pk, dict) and isinstance(pk.get("topLevelSite"), str) and pk["topLevelSite"]:
        out["partitionKey"] = {"topLevelSite": pk["topLevelSite"],
                               "hasCrossSiteAncestor": bool(pk.get("hasCrossSiteAncestor"))}
    elif isinstance(pk, str) and pk:  # older Chrome: the top-level site as a string
        out["partitionKey"] = {"topLevelSite": pk, "hasCrossSiteAncestor": False}
    return out


def key_of(c: dict) -> tuple:
    """What makes two cookies the same cookie (one replaces the other)."""
    pk = c.get("partitionKey")
    site = pk.get("topLevelSite") if isinstance(pk, dict) else (pk if isinstance(pk, str) else "")
    return (c.get("name"), c.get("domain"), c.get("path") or "/", site or "")


def site_labels(cookies) -> list[str]:
    """The bots' signed-in site labels for these cookies (names only read)."""
    from fused_render.bots import browsers

    return browsers.labels_for((c.get("domain") or "", c.get("name") or "") for c in cookies)


# ---- reading through Chrome -------------------------------------------------------


def _storage_cookies(port: int) -> list[dict]:
    """Every cookie of the Chrome listening on `port` (its browser target)."""
    from fused_render.bots.browser import WS, _http

    ws = WS(_http(port, "/json/version")["webSocketDebuggerUrl"], timeout=20)
    try:
        return list(ws.call("Storage.getCookies").get("cookies") or [])
    finally:
        ws.close()


def _busy_bots(bid: str) -> list[str]:
    """Names of the bots on browser `bid` that are mid-task or handed to the
    user (whose Chrome must not be started or stopped under them)."""
    from fused_render.bots import registry

    out = []
    for b in registry.all():
        if (b.meta.get("browser_id") or b.id) != bid:
            continue
        if (b.thread is not None and b.thread.is_alive()) or b.meta.get("control"):
            out.append(b.meta.get("name") or b.id)
    return out


def read_bot(bid: str) -> list[dict]:
    """The cookies of bot browser `bid`, read through its own Chrome under
    its lock. Started headless when it is down, and stopped again after (it
    was not running before)."""
    from fused_render.bots import browsers

    busy = _busy_bots(bid)
    if busy:
        raise Refused(f"{', '.join(busy)} is using that browser right now. Try again when the task is done.")
    proc = browsers.get(bid)
    if not proc.lock.acquire(timeout=LOCK_WAIT_S):
        raise Refused("That bot browser is busy. Try again in a moment.")
    try:
        started = False
        if not proc.alive():
            proc.start()
            started = True
        try:
            sess = proc.session() or {}
            return _storage_cookies(int(sess["port"]))
        finally:
            if started:
                try:
                    proc.stop()  # seals it again when it is encrypted at rest
                except Exception:  # noqa: BLE001
                    logger.warning("signin copy: could not stop bot browser %s", bid, exc_info=True)
    finally:
        proc.lock.release()


def temp_copy(src_profile: str, chrome_root: str, user_data_dir: str) -> list[str]:
    """Lay out a private user-data-dir with ONLY what Chrome needs to open
    `src_profile`'s cookie jar, as `Default`: the jar (`Network/Cookies*`, or
    the older `Cookies*`), `Preferences`, and `Local State` cut to its
    `os_crypt` part (with `Default` as the profile to open). Returns the
    paths written, relative to `user_data_dir`."""
    os.makedirs(user_data_dir, mode=0o700, exist_ok=True)
    os.chmod(user_data_dir, 0o700)
    dst_profile = os.path.join(user_data_dir, "Default")
    written: list[str] = []
    for sub in (("Network",), ()):
        src_dir = os.path.join(src_profile, *sub)
        try:
            names = sorted(os.listdir(src_dir))
        except OSError:
            continue
        for n in names:
            src = os.path.join(src_dir, n)
            if not n.startswith("Cookies") or not os.path.isfile(src) or os.path.islink(src):
                continue
            dst_dir = os.path.join(dst_profile, *sub)
            os.makedirs(dst_dir, mode=0o700, exist_ok=True)
            shutil.copyfile(src, os.path.join(dst_dir, n))  # Chrome holds the live file; a copy reads fine
            written.append(os.path.join("Default", *sub, n))
    if not written:
        return written
    prefs_src = os.path.join(src_profile, "Preferences")
    if os.path.isfile(prefs_src):
        shutil.copyfile(prefs_src, os.path.join(dst_profile, "Preferences"))
        written.append(os.path.join("Default", "Preferences"))
    state: dict = {}
    try:
        with open(os.path.join(chrome_root, "Local State"), encoding="utf-8") as f:
            src_state = json.load(f)
        if isinstance(src_state, dict) and isinstance(src_state.get("os_crypt"), dict):
            state["os_crypt"] = src_state["os_crypt"]
    except (OSError, ValueError):
        pass
    state["profile"] = {"last_used": "Default"}
    with open(os.path.join(user_data_dir, "Local State"), "w", encoding="utf-8") as f:
        json.dump(state, f)
    written.append("Local State")
    return written


def _chrome_is_google() -> bool:
    """On a Mac, a Chrome profile's jar is keyed for Google Chrome: Edge,
    Brave or Chromium cannot open it."""
    from fused_render.bots.browser import found_chrome

    path = found_chrome() or ""
    return sys.platform != "darwin" or "Google Chrome" in path


TEMP_PREFIX = "fr-signins-"
#: A temp copy older than this is a copy whose process died mid-way.
TEMP_STALE_S = 600.0


def sweep_stale_temp(now: float | None = None) -> int:
    """Remove temp copies a killed process left behind (an encrypted jar,
    but still the user's): `fr-signins-*` in the temp folder older than
    TEMP_STALE_S. Returns how many went."""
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
            if n.startswith(TEMP_PREFIX) and os.path.isdir(p) and not os.path.islink(p) \
                    and now - os.path.getmtime(p) > TEMP_STALE_S:
                shutil.rmtree(p, ignore_errors=True)
                gone += 1
        except OSError:
            continue
    return gone


def read_chrome(dir_name: str) -> list[dict]:
    """The cookies of the user's Chrome profile `dir_name`, read through a
    headless Chrome on a private temp copy of its cookie jar."""
    from fused_render.bots.browser import BrowserProcess

    bot = _botmod()
    root = bot.chrome_dir()
    name = os.path.basename(dir_name or "")
    src = os.path.join(root, name)
    if not name or name in (".", "..") or not os.path.isfile(os.path.join(src, "Preferences")):
        raise Refused("That Chrome profile was not found.", 404)
    if not _chrome_is_google():
        raise Refused("Reading a Chrome profile needs Google Chrome installed.")
    sweep_stale_temp()
    tmp = tempfile.mkdtemp(prefix=TEMP_PREFIX)
    try:
        os.chmod(tmp, 0o700)
        if not temp_copy(src, root, os.path.join(tmp, "profile")):
            return []
        proc = BrowserProcess(tmp, os.path.join(tmp, "cache"))
        proc.start()
        try:
            sess = proc.session() or {}
            return _storage_cookies(int(sess["port"]))
        finally:
            proc.stop(seal=False)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


# ---- writing through the engine ---------------------------------------------------


def _call_after(fn) -> None:
    from PyObjCTools import AppHelper

    AppHelper.callAfter(fn)


def _call_later(delay: float, fn) -> None:
    from PyObjCTools import AppHelper

    AppHelper.callLater(delay, fn)


def _open_view(store: str):
    """(window, view): a hidden engine view on `store`, in a borderless
    window far off every screen that is never ordered front or made key.
    Main thread."""
    from AppKit import NSBackingStoreBuffered, NSWindow, NSWindowStyleMaskBorderless
    from Foundation import NSURL, NSMakeRect, NSURLRequest

    from fused_render import canvas_layout_shot_mac as shot
    from fused_render.chromium import mac as chromium_mac

    shot._register_metadata()
    window = NSWindow.alloc().initWithContentRect_styleMask_backing_defer_(
        NSMakeRect(-30000, -30000, 400, 300), NSWindowStyleMaskBorderless, NSBackingStoreBuffered, False)
    window.setReleasedWhenClosed_(False)
    window.setExcludedFromWindowsMenu_(True)
    window.setIgnoresMouseEvents_(True)
    window.setAlphaValue_(0.0)
    window.setHasShadow_(False)
    view = chromium_mac.make_view(NSMakeRect(0, 0, 400, 300), store)
    window.setContentView_(view)
    window.orderBack_(None)
    view.loadRequest_(NSURLRequest.requestWithURL_(NSURL.URLWithString_("about:blank")))
    return window, view


class _Write:
    """One write's state machine, owned by the main thread once started; the
    calling thread reads `present` / `error` after `done` is set. Errors
    carry the engine's message, never a cookie."""

    def __init__(self, store: str, params: list[dict], deadline: float):
        self.store = store
        self.params = params
        self.chunks = [params[i:i + CHUNK] for i in range(0, len(params), CHUNK)]
        self.deadline = deadline
        self.done = threading.Event()
        self.abandoned = False
        self.window = None
        self.view = None
        self.at = 0
        self.refused = 0          # cookies the engine would not take
        self.present: set = set()
        self.error: str | None = None

    def start(self) -> None:
        try:
            self.window, self.view = _open_view(self.store)
        except Exception as exc:  # noqa: BLE001
            self.finish("the profile's store could not be opened (%s)" % exc)
            return
        _call_later(max(0.0, self.deadline - time.monotonic()), lambda: self.finish("copying took too long"))
        self.step()

    def _call(self, method: str, params: dict, done) -> None:
        if self.view is None:
            done(None, "closed")
            return

        def answered(result_json, error):
            if error is not None:
                done(None, str(error))
                return
            try:
                done(json.loads(result_json or "{}"), None)
            except ValueError:
                done(None, "the engine answered something that is not JSON")
        self.view.callDevToolsMethod_paramsJSON_completionHandler_(method, json.dumps(params), answered)

    def _live(self) -> bool:
        if self.done.is_set():
            return False
        if self.abandoned or time.monotonic() >= self.deadline:
            self.finish("copying took too long")
            return False
        return True

    def step(self) -> None:
        if not self._live():
            return
        if self.at >= len(self.chunks):
            self._call("Network.getAllCookies", {}, self.read_back)
            return
        self._call("Network.setCookies", {"cookies": self.chunks[self.at]}, self.chunk_set)

    def chunk_set(self, _result, error) -> None:
        if not self._live():
            return
        if error == "no browser":  # the view's browser is still being made
            _call_later(POLL_S, self.step)
            return
        if error is not None:
            # One cookie the engine refuses fails the whole call: this chunk
            # goes one cookie at a time, so the others still land.
            logger.info("signin copy: a chunk of %d was refused (%s); setting them one by one",
                        len(self.chunks[self.at]), error)
            self.one(list(self.chunks[self.at]))
            return
        self.at += 1
        self.step()

    def one(self, rest: list[dict]) -> None:
        if not self._live():
            return
        if not rest:
            self.at += 1
            self.step()
            return

        def answered(result, error):
            if error is not None or (isinstance(result, dict) and result.get("success") is False):
                self.refused += 1
            self.one(rest[1:])
        self._call("Network.setCookie", rest[0], answered)

    def read_back(self, result, error) -> None:
        if not self._live():
            return
        if error == "no browser":
            _call_later(POLL_S, self.step)
            return
        if error is not None:
            self.finish("the copied sign-ins could not be read back (%s)" % error)
            return
        have = {key_of(c) for c in (result or {}).get("cookies") or [] if isinstance(c, dict)}
        self.present = {key_of(p) for p in self.params} & have
        self.finish(None)

    def finish(self, error: str | None) -> None:
        if self.done.is_set():
            return
        self.error = error
        view, self.view = self.view, None
        window, self.window = self.window, None
        try:
            if view is not None:
                view.closeBrowser()
            if window is not None:
                window.orderOut_(None)
                window.close()
        except Exception:  # noqa: BLE001 — the view is dropped regardless
            logger.warning("signin copy: closing the hidden view failed", exc_info=True)
        self.done.set()


def write(store: str, params: list[dict], timeout: float = WRITE_DEADLINE_S) -> set:
    """Set `params` in the engine store `store`; the keys found there after.
    Server thread only (it waits for the main thread). Raises Refused."""
    deadline = time.monotonic() + timeout
    job = _Write(store, params, deadline)
    try:
        _call_after(job.start)
    except Exception as exc:  # noqa: BLE001
        raise Refused("The app could not start the copy (%s)." % exc) from None
    if not job.done.wait(max(0.0, deadline - time.monotonic()) + 1.0):
        job.abandoned = True
        try:
            _call_after(lambda: job.finish("copying took too long"))
        except Exception:  # noqa: BLE001
            pass
        raise Refused("Copying took too long. Some sign-ins may have been copied.")
    if job.error:
        raise Refused("Copying failed: %s." % job.error)
    if job.refused:
        logger.info("signin copy: %d cookie(s) refused by the engine", job.refused)
    return job.present


# ---- the whole copy ---------------------------------------------------------------


def engine_problem() -> str | None:
    """None when this process can write into a profile's store: the macOS
    desktop app, its engine up with profiles and DevTools calls."""
    if sys.platform != "darwin":
        return "Copying sign-ins works only in the desktop app on a Mac."
    try:
        from fused_render import canvas_layout_shot_mac as shot

        if not shot.usable():
            return "Copying sign-ins works only in the desktop app."
        import objc

        from fused_render.chromium import mac as chromium_mac

        if chromium_mac.engine() is None or not chromium_mac.profiles_supported():
            return "The app's browser engine is not running. Open a browser tab first."
        if not objc.lookUpClass("FRChromiumView").instancesRespondToSelector_(shot.DEVTOOLS_SEL):
            return "This version of the app's browser engine cannot copy sign-ins."
    except Exception:  # noqa: BLE001
        return "Copying sign-ins works only in the desktop app."
    return None


def profiles_problem() -> str | None:
    """None when profiles are live in this run (the routers' own words)."""
    if not profiles.enabled():
        return "Browser tabs are off."
    if profiles.waiting_for_restart() or not profiles.engine_ready():
        return "Restart the app to use profiles."
    return None


def copy(profile_id: str, kind: str, source_id: str) -> dict:
    """Copy the sign-ins of source (`kind` "chrome" | "bot", `source_id` a
    Chrome profile dir or a bot browser id) into browser profile
    `profile_id`. Returns `{copied, sites}`; raises Refused."""
    if kind not in ("chrome", "bot") or not isinstance(source_id, str) or not source_id:
        raise Refused("Pick a Chrome profile or a bot browser to copy from.", 400)
    if not profiles.enabled():
        raise Refused("Browser tabs are off.")
    problem = engine_problem() or profiles_problem()
    if problem:
        raise Refused(problem)
    target = profiles.get(profile_id)
    if target is None:
        raise Refused("No such profile.", 404)
    if kind == "bot" and not any(s["id"] == source_id for s in bot_sources()):
        raise Refused("That bot browser was not found.", 404)
    if not _RUN.acquire(blocking=False):
        raise Refused("Another copy is running. Try again when it is done.")
    try:
        try:
            cookies = read_chrome(source_id) if kind == "chrome" else read_bot(source_id)
        except Refused:
            raise
        except Exception as exc:  # noqa: BLE001 — Chrome's own message names no cookie
            logger.warning("signin copy: reading the %s source failed: %s", kind, exc)
            raise Refused("The sign-ins could not be read from there.") from None
        now = time.time()
        params = [p for p in (to_param(c, now) for c in cookies) if p is not None]
        if not params:
            raise Refused("There are no sign-ins to copy there.")
        present = write(profiles.store_dir(target["id"]), params)
        copied = [p for p in params if key_of(p) in present]
        logger.info("signin copy: %d of %d cookie(s) from a %s source are in profile %s",
                    len(copied), len(params), kind, target["id"])
        return {"copied": len(copied), "sites": site_labels(copied)}
    finally:
        _RUN.release()
