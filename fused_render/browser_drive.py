"""The chat drives the browser tab on screen (SPEC §58 BT-19, D1745).

One module for every page tool the chat has on a browser tab: the server's
`POST /api/browser/drive` calls `run`, and the chat's `browser_*` tools
(claude_agent/permission_server.py) call that route. New page tools go here
as new ops, beside these.

OPS (stable names; the tool is `browser_<op>`):
  read                     the snapshot of the tab on screen
  open   {url}             load an http(s) address in it, wait, snapshot
  click  {ref}             click that element, wait, snapshot
  type   {ref, text, submit?}  focus that field, insert the text, Enter when
                           `submit`, wait, snapshot (never a password field)
  back                     one step back in its history, wait, snapshot
  `open` loads in the tab on screen, a blank one included; with no browser
  tab on screen it asks the window's host for one (the tab already on that
  address, else a new one) and the snapshot says `"tab": "new"`. The other
  ops need a page: on a blank tab or none they answer NO_PAGE.

A CHAT IS BOUND TO ITS TAB. A request may name its `chat` (the session the
tool server runs for). That chat's first successful call binds it to the tab
it acted on; its later calls go to that tab even when the person has
switched to another tab or the view is hidden. When that tab is closed, the
next call says so (GONE) and `open` binds a new one.

TOUCHING THE PAGE PAUSES THE CHAT. A real click or key press of the
person's in the chat's tab since its last call (the app sees real input
only; the tools' own DevTools input never counts), with no new prompt of
the person's in between, makes the next call wait while the tab's bar asks
"You touched the page. Let Claude continue, or take over?" (`answer`).
Continue: the call goes on. Take over, or no answer in ASK_TIMEOUT_S: the
call and every later one of that chat are refused (TAKEN) until the person
sends the chat a new message. Switching tabs is not a touch.

THE SNAPSHOT (every op answers one):
  {url, title,
   text,                   the page's visible text, at most MAX_TEXT chars
   text_truncated?,        true when it was cut
   elements: [str],        one line per interactive element, on-screen first:
                           `<ref> <tag> [role=…] [type=…] [name=…] "<text>" …`
                           (the bots' `element_lines` format), at most
                           MAX_ELEMENTS
   elements_total,         how many the page has
   loading?}               true when the page had not finished loading in time
  A ref is valid until the next snapshot of the same tab; a stale one is
  refused with "call browser_read again".

The page is reached through the engine's DevTools (`BrowserViews.devtools_batch`)
and read with the bots' own snapshot code (`bots/browser.py`: SNAPSHOT_JS,
the AX pass, `merge_elements`, the click / type element functions), run
unchanged over `EngineSession`, a `call` / `call_many` adapter. Page text
reaches the model only through these ops, each approved by the person on its
card (D1745); nothing here reads cookies or sign-in data.
"""
from __future__ import annotations

import os
import re
import threading
import time
from urllib.parse import urlsplit

from fused_render import browser_policy as bp

OPS = ("read", "open", "click", "type", "back")
MAX_TEXT = 12000
MAX_ELEMENTS = 80
MAX_TYPE = 2000
LOAD_TIMEOUT_S = 20.0
ACTION_SETTLE_S = 8.0
CALL_TIMEOUT_S = 10.0
#: How long a fresh load may look finished before it has started (the old
#: document is still `complete` for a moment after the request).
_START_GRACE_S = 1.5
_REF_RE = re.compile(r"^sb\d{1,6}$")
_LOOPBACK = ("127.0.0.1", "localhost", "::1")

NO_PAGE = "No page is open in the browser tab. Call browser_open with an address first."
NO_WINDOW = ("No Fused Render window with browser tabs is open. Ask the person to open "
             "the app's window and try again.")
#: How long a driven tab keeps its mark after the last call: a run of calls
#: reads as one stretch.
MARK_TAIL_S = 4.0
#: How long the first call of a stretch waits after putting the mark on: the
#: page's bar comes in and the view settles at its new size before any
#: element is measured.
MARK_SETTLE_S = 0.3
GONE = ("The browser tab this chat was using was closed. Call browser_open to "
        "open a page in a new one.")
TAKEN = ("The person took over the browser tab. Do not act in it again until "
         "you have asked them in the chat and they have answered.")
#: How long a call waits for the person's answer after they touched the page.
ASK_TIMEOUT_S = 120.0
#: Chats remembered with their tab, newest last.
MAX_BOUND = 64
_CHAT_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
#: How long `open` waits for the tab the host makes to come up.
NEW_TAB_TIMEOUT_S = 10.0
STALE_REF = "No element {ref} on the page now: call browser_read again for fresh refs."


class Refused(Exception):
    """A drive that did not happen: the sentence for the model, an HTTP status."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


# ---- pure parts ---------------------------------------------------------------------------


def check_open_url(url, own_origin: str = "") -> str:
    """``url`` when the chat may open it: an http(s) address with a host (the
    tabs' own `is_web_url` rule), never the app's own origin. Raises Refused."""
    if not isinstance(url, str) or not url.strip():
        raise Refused("browser_open needs a url, e.g. https://www.google.com/search?q=…")
    url = url.strip()
    if not bp.is_web_url(url):
        raise Refused("Only http(s) web addresses can be opened (not file:, data:, "
                      "javascript: or an app address).")
    if _is_own_origin(url, own_origin):
        raise Refused("That address is Fused Render itself; only web pages can be opened.")
    return url


def _is_own_origin(url: str, own_origin: str) -> bool:
    if not own_origin:
        return False
    try:
        page, own = urlsplit(url), urlsplit(own_origin)
        page_port = page.port or (443 if page.scheme == "https" else 80)
        own_port = own.port or (443 if own.scheme == "https" else 80)
    except ValueError:
        return True
    hosts = {(own.hostname or "").lower()}
    if hosts & set(_LOOPBACK):
        hosts |= set(_LOOPBACK)
    return (page.hostname or "").lower() in hosts and page_port == own_port


def check_ref(ref) -> str:
    if not isinstance(ref, str) or not _REF_RE.match(ref.strip()):
        raise Refused("Pass a ref from the last snapshot (like \"sb12\"); call "
                      "browser_read to get one.")
    return ref.strip()


def shape_snapshot(where: dict, elements: list, text: str, loading: bool = False) -> dict:
    """The snapshot (module docstring) from the page's url/title, the merged
    element records and its visible text."""
    from fused_render.bots.tools import element_lines

    text = text if isinstance(text, str) else ""
    els = [e for e in (elements or []) if isinstance(e, dict) and e.get("ref")]
    out = {"url": (where or {}).get("url") or "", "title": (where or {}).get("title") or "",
           "text": text[:MAX_TEXT], "elements": element_lines(els[:MAX_ELEMENTS]),
           "elements_total": len(els)}
    if len(text) > MAX_TEXT:
        out["text_truncated"] = True
    if loading:
        out["loading"] = True
    return out


class EngineSession:
    """The bots' `ws` (`call`, `call_many`) over a batch transport:
    ``transport(calls, timeout) -> [result dict | Exception]``."""

    def __init__(self, transport, timeout: float = CALL_TIMEOUT_S):
        self._transport = transport
        self.timeout = timeout

    def call(self, method, _timeout=None, **params):
        res = self._transport([(method, params)], _timeout or self.timeout)[0]
        if isinstance(res, Exception):
            raise res if isinstance(res, RuntimeError) else RuntimeError(str(res))
        return res

    def call_many(self, calls, chunk=100):
        out = []
        for i in range(0, len(calls), chunk):
            out += self._transport(list(calls[i:i + chunk]), self.timeout)
        return out


def _page_ops():
    """The bots' page functions, borrowed off `Browser` so they run here
    unchanged with an `EngineSession` as their `ws`."""
    from fused_render.bots import browser as bb

    class _PageOps:
        _eval = staticmethod(bb.Browser._eval)
        _ax_elements = bb.Browser._ax_elements
        _snapshot = bb.Browser._snapshot
        _on_node = bb.Browser._on_node
        _js_on = bb.Browser._js_on
        _on_element = bb.Browser._on_element
        _where = bb.Browser._where
        _ax_warned = True  # a page without an AX tree uses the DOM scan, quietly

    return _PageOps()


_PASSWORD_FN = r"""function() {
  const t = (this.type || '').toLowerCase(), ac = (this.autocomplete || '').toLowerCase();
  return this.tagName === 'INPUT' && (t === 'password' || ac.indexOf('password') >= 0);
}"""

#: THE AGENT'S CURSOR (D1745): before a click or a type on a tab the person
#: can see, a small pointer glides to the element's centre and pulses. One
#: element, `CURSOR_ID`, on the top document's root (never `<body>`): a closed
#: shadow root, so page CSS cannot restyle it; styled through CSSOM and the Web
#: Animations API only, which a page's CSP does not block (no <style>, no style
#: attribute in markup); `pointer-events: none`, so it takes no input and is
#: never what `elementFromPoint` finds; `aria-hidden` and no text, so it is in
#: neither the snapshot's text nor its elements. It removes itself
#: CURSOR_LINGER_MS after the last action, and goes with the document on a
#: navigation. Any failure is no cursor, never a failed action.
CURSOR_ID = "__fused_agent_cursor"
CURSOR_LINGER_MS = 3000
_CURSOR_FN = r"""function() {
  const ID = '""" + CURSOR_ID + r"""', LINGER = """ + str(CURSOR_LINGER_MS) + r""";
  this.scrollIntoView({block: 'center'});
  const r = this.getBoundingClientRect();
  const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
  const doc = document, root = doc.documentElement;
  let host = doc.getElementById(ID), fresh = false;
  if (!host) {
    fresh = true;
    host = doc.createElement('div');
    host.id = ID;
    host.setAttribute('aria-hidden', 'true');
    const hs = host.style;
    hs.setProperty('position', 'fixed', 'important');
    hs.setProperty('left', '0', 'important');
    hs.setProperty('top', '0', 'important');
    hs.setProperty('width', '0', 'important');
    hs.setProperty('height', '0', 'important');
    hs.setProperty('pointer-events', 'none', 'important');
    hs.setProperty('z-index', '2147483647', 'important');
    hs.setProperty('display', 'block', 'important');
    const sh = host.attachShadow({mode: 'closed'});
    const NS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(NS, 'svg');
    svg.setAttribute('width', '22'); svg.setAttribute('height', '22'); svg.setAttribute('viewBox', '0 0 22 22');
    const path = doc.createElementNS(NS, 'path');
    path.setAttribute('d', 'M3 2 L3 18 L7.5 13.8 L10.6 20 L13.4 18.7 L10.4 12.6 L16.5 12.6 Z');
    path.setAttribute('fill', '#111'); path.setAttribute('stroke', '#fff');
    path.setAttribute('stroke-width', '1.5'); path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    const ring = doc.createElement('div');
    const rs = ring.style;
    rs.position = 'absolute'; rs.left = '-11px'; rs.top = '-11px'; rs.width = '22px'; rs.height = '22px';
    rs.borderRadius = '50%'; rs.border = '2px solid rgba(64, 120, 255, 0.9)'; rs.boxSizing = 'border-box';
    rs.opacity = '0';
    const svs = svg.style;
    svs.position = 'absolute'; svs.left = '-3px'; svs.top = '-2px';
    svs.filter = 'drop-shadow(0 1px 2px rgba(0,0,0,0.35))';
    sh.appendChild(ring); sh.appendChild(svg);
    host.__ring = ring;
    root.appendChild(host);
  }
  const from = host.__at || {x: Math.round(innerWidth / 2), y: Math.round(innerHeight / 2)};
  host.__at = {x, y};
  const to = 'translate(' + x + 'px,' + y + 'px)';
  if (host.__glide) host.__glide.cancel();
  const glide = host.__glide = host.animate([{transform: 'translate(' + from.x + 'px,' + from.y + 'px)'}, {transform: to}],
                             {duration: fresh ? 380 : 300, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards'});
  clearTimeout(host.__gone);
  host.__gone = setTimeout(() => host.remove(), LINGER);
  return glide.finished.then(() => {
    host.__ring.animate([{opacity: 0.9, transform: 'scale(0.5)'}, {opacity: 0, transform: 'scale(1.8)'}],
                        {duration: 420, easing: 'ease-out'});
    return new Promise((done) => setTimeout(() => done(true), 120));
  });
}"""


_SET_VALUE_FN = r"""function(text) {
  const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(this), 'value');
  if (d && d.set) d.set.call(this, text); else if (this.isContentEditable) this.textContent = text; else return false;
  this.dispatchEvent(new Event('input', {bubbles: true}));
  this.dispatchEvent(new Event('change', {bubbles: true}));
  return true;
}"""


# ---- one drive against the tab on screen ----------------------------------------------------

class Marks:
    """Which tabs wear the "being driven" mark (D1745). A call `start`s
    (True: the mark was off and goes on), then `end`s, handing back a
    generation; the mark goes off when `expire` is asked with that same
    generation after the tail (no call came meanwhile)."""

    def __init__(self):
        self._gen: dict = {}
        self._busy: dict = {}

    def start(self, key) -> bool:
        fresh = key not in self._gen
        self._gen[key] = self._gen.get(key, 0) + 1
        self._busy[key] = self._busy.get(key, 0) + 1
        return fresh

    def end(self, key) -> int:
        self._busy[key] = max(0, self._busy.get(key, 0) - 1)
        return self._gen.get(key, 0)

    def expire(self, key, gen: int) -> bool:
        """True when the mark goes off now: no call since ``gen`` and none running."""
        if self._gen.get(key) != gen or self._busy.get(key):
            return False
        self._gen.pop(key, None)
        self._busy.pop(key, None)
        return True


_MARKS = Marks()
_MARKS_LOCK = threading.Lock()
_LOCK = threading.Lock()
#: Per tab, the AX backend node of each ref of its last snapshot (refs the DOM
#: scan cannot reach: shadow roots, frames).
_BACKENDS: dict = {}


class _Tab:
    """The tab on screen: its owner (`BrowserViews`), view id, session."""

    def __init__(self, owner, vid, main):
        self.owner, self.vid, self._main = owner, vid, main
        self.key = (id(owner), vid)
        self.ws = EngineSession(lambda calls, t: owner.devtools_batch(vid, calls, t))
        self.ops = _page_ops()

    def mark(self, chat: str = ""):
        """Put the mark on this tab for this call (naming ``chat``, the session
        driving it); call `unmark` after."""
        with _MARKS_LOCK:
            fresh = _MARKS.start(self.key)
        self.chat = chat or None
        if fresh:
            self._main(lambda: self.owner.tell_drive(self.vid, True, self.chat))
            time.sleep(MARK_SETTLE_S)

    def unmark(self):
        with _MARKS_LOCK:
            gen = _MARKS.end(self.key)
        owner, vid, key, main = self.owner, self.vid, self.key, self._main
        chat = getattr(self, "chat", None)

        def off():
            with _MARKS_LOCK:
                due = _MARKS.expire(key, gen)
            if due:
                try:
                    main(lambda: owner.tell_drive(vid, False, chat))
                except Exception:  # noqa: BLE001 — the window went away: no mark left either
                    pass

        timer = threading.Timer(MARK_TAIL_S, off)
        timer.daemon = True
        timer.start()

    def state(self) -> dict:
        st = self._main(lambda: self.owner.view_state(self.vid))
        if st is None:
            raise Refused("The browser tab closed.", 409)
        return st

    def eval(self, expr):
        return self.ops._eval(self.ws, expr)

    def settle(self, timeout: float, before_url: str | None = None,
               wait_web: bool = False) -> bool:
        """Wait until the page has loaded: the view is not loading and the
        document is `complete` (and, after a new request, it has started or
        the grace is over; ``wait_web``: a new view is on a web address).
        False at the timeout."""
        start = time.monotonic()
        seen_loading = False
        time.sleep(0.2)
        while time.monotonic() - start < timeout:
            st = self.state()
            seen_loading = seen_loading or st["loading"]
            started = (before_url is None or seen_loading or st["url"] != before_url
                       or time.monotonic() - start > _START_GRACE_S)
            if wait_web and not bp.is_web_url(st["url"]):
                started = False
            if started and not st["loading"]:
                try:
                    if self.eval("document.readyState") == "complete":
                        return True
                except (RuntimeError, TimeoutError):
                    pass  # a context torn down by the navigation: ask again
            time.sleep(0.2)
        return False

    def snapshot(self, loading: bool = False) -> dict:
        elements = self.ops._snapshot(self.ws)
        _BACKENDS[self.key] = {e["ref"]: e["backend"] for e in elements
                               if e.get("ref") and e.get("backend") is not None}
        text = self.eval(_text_js()) or ""
        where = self.ops._where(self.ws) or {}
        return shape_snapshot(where, elements, text, loading)

    def cursor(self, ref: str) -> None:
        """The agent's cursor glides to ``ref`` and pulses (`_CURSOR_FN`), on a
        tab the person can see; never on a background one (it is not
        watched, and its timers are throttled). Never fails the action."""
        try:
            if self.state().get("shown"):
                self.on_ref(ref, _CURSOR_FN)
        except Refused:
            raise
        except Exception:  # noqa: BLE001 — a page that refuses it simply has none
            pass

    def on_ref(self, ref: str, fn: str, args=()):
        backend = _BACKENDS.get(self.key, {}).get(ref)
        try:
            return self.ops._on_element(self.ws, fn, args, "", ref, "", None, None, backend)
        except RuntimeError as exc:
            if "Element not found" in str(exc):
                raise Refused(STALE_REF.format(ref=ref), 404) from None
            raise


def _text_js() -> str:
    from fused_render.bots.browser import TEXT_JS

    return TEXT_JS


def _on_screen():
    from fused_render import browser_views

    return browser_views.on_screen_tab()


def _front_window():
    from fused_render import browser_views

    return browser_views.front_window()


def _find_tab(main) -> "_Tab | None":
    found = main(_on_screen)
    return _Tab(found[0], found[1], main) if found is not None else None


#: chat -> (weakref to its window's `BrowserViews`, view id), newest last.
_BOUND: dict = {}


def _bound_tab(main, chat: str, op: str) -> "_Tab | None":
    """The tab ``chat`` is bound to, or None (not bound). Its tab closed:
    the binding goes, and anything but `open` is refused with GONE."""
    held = _BOUND.get(chat) if chat else None
    if held is None:
        return None
    owner = held[0]()
    if owner is not None and main(lambda: owner.has_view(held[1])):
        return _Tab(owner, held[1], main)
    _BOUND.pop(chat, None)
    if op != "open":
        raise Refused(GONE, 409)
    return None


def _bind(chat: str, tab: "_Tab") -> None:
    if not chat:
        return
    import weakref

    _BOUND.pop(chat, None)
    _BOUND[chat] = (weakref.ref(tab.owner), tab.vid)
    while len(_BOUND) > MAX_BOUND:
        _BOUND.pop(next(iter(_BOUND)))


# ---- touching the page pauses the chat ----------------------------------------------------

#: chat -> {"key": its tab, "touched": the tab's last real input then, "at": wall time}
_LAST: dict = {}
#: chat -> wall time the person took over its tab.
_TAKEN: dict = {}
#: chat -> {"event", "answer"} while a call waits for the person.
_ASKING: dict = {}


def touch_verdict(last: dict | None, key, touched: float, new_prompt: bool) -> str:
    """"ask" when the person touched the chat's tab since its last call and
    has not written to the chat since; else "go". Pure."""
    if not last or last.get("key") != key or new_prompt:
        return "go"
    return "ask" if touched > float(last.get("touched") or 0.0) else "go"


def _new_prompt_since(chat: str, since: float) -> bool:
    """Has the person sent ``chat`` a message since ``since`` (wall time)? Read
    off its transcript; unknown is no."""
    try:
        from fused_render import session_liveness as sl

        path = sl.transcript_path(chat)
        rows = sl._rows_since(path, since) if path else None
        for row in rows or []:
            ts = sl.parse_ts(row.get("timestamp"))
            if ts is not None and ts.timestamp() > since and sl._opens_a_turn(row):
                return True
    except Exception:  # noqa: BLE001 — an unreadable transcript says nothing
        return False
    return False


def _check_taken(chat: str) -> None:
    at = _TAKEN.get(chat) if chat else None
    if at is None:
        return
    if _new_prompt_since(chat, at):
        _TAKEN.pop(chat, None)
        return
    raise Refused(TAKEN, 423)


def _ask_if_touched(tab: "_Tab", chat: str) -> None:
    if not chat:
        return
    last = _LAST.get(chat)
    if not last or last.get("key") != tab.key:
        return
    touched = tab._main(lambda: tab.owner.touched_at(tab.vid))
    if touch_verdict(last, tab.key, touched, _new_prompt_since(chat, last["at"])) == "go":
        return
    waiting = {"event": threading.Event(), "answer": None}
    _ASKING[chat] = waiting
    tab._main(lambda: tab.owner.tell_drive(tab.vid, True, chat, ask=True))
    try:
        waiting["event"].wait(ASK_TIMEOUT_S)
    finally:
        _ASKING.pop(chat, None)
        try:
            tab._main(lambda: tab.owner.tell_drive(tab.vid, True, chat, ask=False))
        except Exception:  # noqa: BLE001 — the window went away
            pass
    if waiting["answer"] != "continue":
        _TAKEN[chat] = time.time()
        raise Refused(TAKEN, 423)


def _note_call(tab: "_Tab", chat: str) -> None:
    if chat:
        touched = tab._main(lambda: tab.owner.touched_at(tab.vid))
        _LAST[chat] = {"key": tab.key, "touched": touched, "at": time.time()}
        while len(_LAST) > MAX_BOUND:
            _LAST.pop(next(iter(_LAST)))


def answer(body: dict) -> dict:
    """The person's answer in the tab's bar: `{chat, answer: "continue" |
    "takeover"}` → `{ok: true}`. Refused when no call of that chat waits."""
    body = body if isinstance(body, dict) else {}
    chat, said = body.get("chat"), body.get("answer")
    waiting = _ASKING.get(chat) if isinstance(chat, str) else None
    if said not in ("continue", "takeover"):
        raise Refused("answer must be continue or takeover")
    if waiting is None:
        if said == "takeover" and isinstance(chat, str) and _CHAT_RE.match(chat):
            _TAKEN[chat] = time.time()
            return {"ok": True}
        raise Refused("Nothing is waiting for an answer.", 404)
    waiting["answer"] = said
    waiting["event"].set()
    return {"ok": True}


def _with_page(tab: "_Tab | None") -> "_Tab":
    """``tab`` when it shows a web page; Refused(NO_PAGE) on a blank tab or none."""
    if tab is None or not bp.is_web_url(tab.state()["url"]):
        raise Refused(NO_PAGE, 409)
    return tab


def _open_new(main, url: str) -> "_Tab":
    """No browser tab on screen: the window's host shows ``url`` as a tab
    (as a link from the app does), and the view it makes is the tab."""
    owner = main(_front_window)
    if owner is None or not main(lambda: owner.open_shown(url)):
        raise Refused(NO_WINDOW, 409)
    deadline = time.monotonic() + NEW_TAB_TIMEOUT_S
    while time.monotonic() < deadline:
        time.sleep(0.2)
        tab = _find_tab(main)
        if tab is not None:
            return tab
    raise Refused("The browser tab did not open in time; try again.", 504)


def _engine_main():
    from fused_render import browser_views

    return lambda fn: browser_views.run_on_main(fn, CALL_TIMEOUT_S)


def available() -> str | None:
    """Why the browser tools cannot run in this process, or None when they can."""
    import sys

    if sys.platform != "darwin" or not os.environ.get("FUSED_RENDER_DESKTOP_INSTANCE_ID"):
        return "Browser tabs exist only in the macOS desktop app."
    from fused_render.shell import browser_profiles

    if not browser_profiles.enabled():
        return "Browser tabs are off (Settings → Browser tabs)."
    return None


def run(body: dict, main=None, own_origin: str | None = None) -> dict:
    """One op of the module docstring against the tab on screen. Server
    thread. Raises Refused."""
    body = body if isinstance(body, dict) else {}
    op = body.get("op")
    if op not in OPS:
        raise Refused("op must be one of: %s" % ", ".join(OPS))
    url = ref = None
    if op == "open":
        url = check_open_url(body.get("url"), os.environ.get("FUSED_RENDER_ORIGIN", "")
                             if own_origin is None else own_origin)
    if op in ("click", "type"):
        ref = check_ref(body.get("ref"))
    text = body.get("text")
    if op == "type" and (not isinstance(text, str) or len(text) > MAX_TYPE):
        raise Refused("browser_type needs a text of at most %d characters." % MAX_TYPE)
    if main is None:
        why = available()
        if why:
            raise Refused(why, 503)
        main = _engine_main()
    if not _LOCK.acquire(timeout=LOAD_TIMEOUT_S + ASK_TIMEOUT_S + 10):
        raise Refused("Another browser action is still running; try again.", 409)
    try:
        chat = body.get("chat")
        chat = chat if isinstance(chat, str) and _CHAT_RE.match(chat) else ""
        _check_taken(chat)
        tab = _bound_tab(main, chat, op) or _find_tab(main)
        new = op == "open" and tab is None
        if new:
            tab = _open_new(main, url)
        elif op != "open":
            _with_page(tab)
        tab.mark(chat)
        try:
            _ask_if_touched(tab, chat)
            if new:
                out = tab.snapshot(loading=not tab.settle(LOAD_TIMEOUT_S, wait_web=True))
                out["tab"] = "new"
            else:
                out = _run(op, tab, url, ref, text, bool(body.get("submit")))
            _bind(chat, tab)
            _note_call(tab, chat)
            return out
        finally:
            tab.unmark()
    except TimeoutError as exc:
        raise Refused("The browser tab did not answer in time (%s)." % exc, 504) from None
    except RuntimeError as exc:
        raise Refused("The browser tab could not be driven: %s" % exc, 502) from None
    finally:
        _LOCK.release()


def _run(op: str, tab: _Tab, url, ref, text, submit: bool) -> dict:
    if op == "read":
        return tab.snapshot()
    if op == "open":
        before = tab.state()["url"]
        if not tab._main(lambda: tab.owner.load(tab.vid, url)):
            raise Refused("The browser tab closed.", 409)
        return tab.snapshot(loading=not tab.settle(LOAD_TIMEOUT_S, before))
    if op == "back":
        before = tab.state()["url"]
        if not tab._main(lambda: tab.owner.go_back(tab.vid)):
            raise Refused("This tab has no earlier page to go back to.", 409)
        return tab.snapshot(loading=not tab.settle(LOAD_TIMEOUT_S, before))
    if op == "click":
        from fused_render.bots.browser import _CLICK_FN

        before = tab.state()["url"]
        tab.cursor(ref)
        box = tab.on_ref(ref, _CLICK_FN)
        if isinstance(box, dict) and not box.get("clicked") and "x" in box:
            # A hidden view (a tab in the background) acks no pointer move
            # until the engine's input timeout (5 s): press and release only.
            kinds = ("mouseMoved",) if tab.state().get("shown", True) else ()
            for kind in kinds + ("mousePressed", "mouseReleased"):
                tab.ws.call("Input.dispatchMouseEvent", type=kind, x=box["x"], y=box["y"],
                            button="left", clickCount=1)
        return tab.snapshot(loading=not tab.settle(ACTION_SETTLE_S, before))
    # type
    from fused_render.bots.browser import _READ_FN, _TYPE_FN

    if tab.on_ref(ref, _PASSWORD_FN):
        raise Refused("That is a password field: the person types passwords themselves.", 403)
    tab.cursor(ref)
    tab.on_ref(ref, _TYPE_FN)
    tab.ws.call("Input.insertText", text=text)
    if text and text not in (tab.on_ref(ref, _READ_FN) or ""):
        tab.on_ref(ref, _SET_VALUE_FN, (text,))
    before = tab.state()["url"]
    if submit:
        for kind in ("keyDown", "keyUp"):
            tab.ws.call("Input.dispatchKeyEvent", type=kind, key="Enter", code="Enter",
                        windowsVirtualKeyCode=13, text="\r" if kind == "keyDown" else "")
    settled = tab.settle(ACTION_SETTLE_S, before) if submit else tab.settle(1.0)
    return tab.snapshot(loading=not settled)
