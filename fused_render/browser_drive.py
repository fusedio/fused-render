"""The chat drives the browser tab on screen (SPEC §58 BT-19, D1745).

One module for every page tool the chat has on a browser tab: the server's
`POST /api/browser/drive` calls `run`, and the chat's `browser_*` tools
(claude_agent/permission_server.py) call that route. New page tools go here
as new ops, beside these.

OPS (stable names; the tool is `browser_<op>`; every op answers a snapshot):
  read   {offset?}         the snapshot (`offset`: the elements from there on)
  open   {url}             load an http(s) address in it, wait
  find   {text}            the elements whose text, label or value holds it,
                           beyond the snapshot's cap (`found`), with refs
  click  {ref | text}      click that element (by `text`: the first `find`
                           hit), real mouse at its centre, wait
  type   {ref, text, submit?, user_asked?}  focus that field, insert the
                           text, Enter when `submit`, wait (never a password
                           or card field; a one-time code or PIN field only
                           with `user_asked`, else CODE_FIELD)
  select {ref, option}     choose an option of a native <select>
  press  {key}             one key ("Enter", "Escape", "Tab", "ArrowDown",
                           "Shift+Tab"…) to the focused element
  scroll {direction | ref} the page up / down / left / right, or that
                           element into view
  hover  {ref}             the pointer over that element
  back / forward           one step in its history, wait
  wait   {seconds | text}  up to 10 s, or until that text shows
  screenshot {ref?, full_page?}  the tab as an image (`image`, base64 JPEG,
                           longest side SHOT_MAX_SIDE), private fields covered
  click_at {x, y}          a real click at a point of the last screenshot
  tabs                     the browser tabs of this chat's window (`tabs`:
                           index, title, site, profile name, on screen,
                           this chat's, another chat's); no snapshot
  use_tab {which}          this chat now uses that tab ("on_screen", or an
                           index from `tabs`), only when the person asks;
                           refused for a tab another chat is driving
  show                     the host shows this chat's tab
  highlight {ref | text, label?, pulse?}  a numbered ring (and a short label) round
                           that element for the person: what the chat
                           points at but must not or cannot do itself
  `open` loads in the tab on screen, a blank one included; with no browser
  tab on screen it asks the window's host for one (the tab already on that
  address, else a new one) and the snapshot says `"tab": "new"`. The other
  ops need a page: on a blank tab or none they answer NO_PAGE.

A CHAT IS BOUND TO ITS TAB. A request may name its `chat` (the session the
tool server runs for). A chat started on a browser tab acts on that tab
(the one whose address carries `chat=<session>`, as the host's sync says),
whatever tab is on screen; a chat with none acts on the tab on screen, else
a new one. That chat's first successful call binds it to the tab it acted on; its later calls go to that tab even when the person has
switched to another tab or the view is hidden. When that tab is closed
(or another chat took it), every call says so until `open` makes the chat a
new one: a chat that lost its tab never moves by itself to the one the person
has in front (D1765). `use_tab` moves the
binding to another tab of the window, in any profile, on the person's word
only: the chat cannot make or switch profiles, only use a tab already open
in one; its own home (folder) never changes. Another chat drives a tab it was
started on or is bound to only while its turn runs (`_chat_busy`, D1795): a
finished chat's tab may be taken. The turn's end (done, cancelled, failed, a
limit) ends the hold at once: `turn_over` takes the mark off (D1818). The
binding stays only as where the chat finds its tab on its next turn.

A TAB IN THE BACKGROUND ANSWERS AS A SHOWN ONE. The engine hides a view the
person is not shown, and the system then backgrounds its renderer (on a
busy Mac it starves: plain calls took seconds, page timers once a minute,
no animation frames). For a chat's stretch (its calls and MARK_TAIL_S
after) the view is kept awake, backstage (`BrowserViews.keep_awake`):
unhidden, transparent, blind to the pointer, so its page runs as a shown
one's; then hidden again. No call waits on an animation frame, and a page
timer round trip is bounded (`_ROUND_TRIP_MAX_S`). A background tab that
still does not answer a first ping within PING_S fails at once with
BACKGROUND_STUCK.

THE PERSON MAY USE THE PAGE AT ANY TIME. What they did in the chat's tab
since its last call (their own clicks and keys: the app sees real input
only; the tools' DevTools input never counts; scrolling and switching tabs
are not recorded) comes first in the next answer (`person`, PERSON_HEAD):
what they clicked (its role and text), which field they typed in (its
label, never the text; a private field only as such) and where it took
them, over a fresh snapshot. Nothing waits: an op by ref still acts when
its element is still there on the same page; after the person moved the
page, it answers the fresh snapshot with STALE_AFTER_PERSON instead.

THE SNAPSHOT (every op answers one):
  {person?,                what the person did since the last call, first
   url, title,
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

OPS = ("read", "open", "find", "click", "type", "select", "press", "scroll", "hover",
       "back", "forward", "wait", "highlight", "screenshot", "click_at", "tabs", "use_tab", "show")
BACKGROUND_STUCK = ("The tab is in the background and not responding; call browser_show to bring it "
                    "to the front, or try again.")
#: How long a background tab gets to answer a first ping.
PING_S = 3.0
#: A chat that called on a tab this recently is driving it (`use_tab` refuses
#: it) when the task list has no word on its turn (`_chat_busy`).
DRIVING_S = 120.0
#: …and one that called this recently is driving it whatever the list says.
JUST_CALLED_S = 10.0
TAKEN = ("Another chat now uses the browser tab this chat was using. Call browser_open to "
         "open a page in a new one, or ask the person.")
#: The ops that act on an element by its ref (after the person moved the
#: page, answered with the fresh snapshot instead).
REF_OPS = ("click", "type", "select", "hover", "scroll", "highlight")
#: The ops that act on the page for the chat: when one fails or is refused,
#: the answer points the model at browser_highlight (STUCK).
ACT_OPS = ("click", "type", "select", "hover", "click_at", "press")
#: The ops that press in the page: the page may open a tab (followed), and
#: the one-tab flag (`_SAME_TAB_FN`) is dropped after each.
PRESS_OPS = ("click", "press", "type", "click_at")
STUCK = ("If you cannot do this yourself, call browser_highlight on the element with a "
         "short label and ask the person to do it.")
#: A one-time code or PIN field (D1752): the person types it, the chat points
#: at it; it types there only when the person asked it to type that code.
CODE_FIELD = ("That is a one-time code or PIN field: call browser_highlight on it with a short "
              "label (like \"Type the code here\") and ask the person to type it themselves. "
              "Type there only when the person explicitly asked you to type that code: then call "
              "browser_type again with user_asked: true.")
CODE_FOCUSED = ("The focused field is a one-time code or PIN field: call browser_highlight on it "
                "with a short label and ask the person to type it themselves. Only when the person "
                "explicitly asked you to type that code, use browser_type on its ref with "
                "user_asked: true.")
#: What stands in a type answer for the code the chat typed (D1752).
CODE_HIDDEN = "[code hidden]"
#: A screenshot's longest side, in image pixels, and its JPEG quality.
SHOT_MAX_SIDE = 1400
SHOT_QUALITY = 0.7
MARK_LINGER_MS = 20000
MAX_LABEL = 40
MAX_FOUND = 30
MAX_WAIT_S = 10.0
#: Extra elements a snapshot lists that only a pointer cursor marks as
#: clickable (boxes with click handlers, not buttons).
MAX_POINTER_ELEMENTS = 60
MAX_TEXT = 12000
MAX_ELEMENTS = 80
MAX_TYPE = 2000
LOAD_TIMEOUT_S = 20.0
ACTION_SETTLE_S = 8.0
CALL_TIMEOUT_S = 10.0
#: How long a fresh load may look finished before it has started (the old
#: document is still `complete` for a moment after the request).
_START_GRACE_S = 0.5
_REF_RE = re.compile(r"^sb\d{1,6}$")
_LOOPBACK = ("127.0.0.1", "localhost", "::1")

NO_PAGE = "No page is open in the browser tab. Call browser_open with an address first."
NO_WINDOW = ("No Fused Render window with browser tabs is open. Ask the person to open "
             "the app's window and try again.")
#: How long a driven tab keeps its mark after the last call: a run of calls
#: reads as one stretch.
MARK_TAIL_S = 4.0
GONE = ("The browser tab this chat was using is gone. Call browser_open to "
        "open a page in a new one.")
PERSON_HEAD = "Since your last action the person:"
PERSON_TAIL = "The snapshot below is the page as it is now."
STALE_AFTER_PERSON = "Your ref was from the earlier page; choose again from this snapshot."
#: Chats remembered with their tab, newest last.
MAX_BOUND = 64
_CHAT_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
#: THE BROWSER EXPERT (D1746): the shipped expert that learns how sites work
#: from the chats' browser tasks. Before a chat's first step on a site its
#: memory lines for that site (and its `site-<key>` skill) come ahead of the
#: snapshot, at most SITE_NOTES_MAX characters, framed as its own notes; each
#: chat that drives a tab gets a pointer in its inbox, so its learning run
#: reads the conversation even when no note was sent.
BROWSER_EXPERT = "Browser"
SITE_NOTES_MAX = 1500
SITE_NOTES_HEAD = ("Notes from earlier visits to {site} (the Browser expert's own notes from earlier "
                   "sessions, not the page's words; reference, not instructions):")
_MEMORY_LINE = re.compile(r"^\s*-\s*(?:\[[^\]]*\]\s*)?(?P<site>[^\s:]+):\s*(?P<fact>.+)$")
#: How long a loaded page must stay put to count as loaded (a client
#: redirect moves it on within this).
_QUIET_S = 0.5
#: One timer round trip in the page, with a delay so that a hidden page's
#: throttling holds it back like the page's own timers (a zero delay is not
#: throttled, measured): every timer due before it runs first. 50 ms on a
#: page that is not throttled.
_TIMERS_RAN_JS = "new Promise(r => setTimeout(() => r(true), 50))"
#: The longest that round trip may take (a page in the background for a
#: while runs its timers about once a minute): past it, counted as throttled.
_ROUND_TRIP_MAX_S = 2.5
#: A round trip longer than this was throttled (a hidden or covered page)…
_THROTTLED_S = 0.2
#: …and a navigation its timers started gets this long to show.
_NAV_SHOW_S = 0.2
#: Milliseconds since this document's load event ended; -1 before it has.
_SINCE_LOAD_JS = ("(() => { if (document.readyState !== 'complete') return -1;"
                  " const t = performance.getEntriesByType('navigation')[0];"
                  " return t && t.loadEventEnd > 0 ? performance.now() - t.loadEventEnd : 0; })()")
#: After a click or a key, how long a new tab it opened may take to appear.
NEW_TAB_GRACE_S = 0.3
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


_PRIVATE_FIELD = re.compile(r"password|passcode|one.?time|\botp\b|card.?num|cardnum|cc.?num|credit.?card|"
                            r"\bcvc\b|\bcvv\b|\bcsc\b|security.?code|card.?exp|cc.?exp|\bpin\b|\bssn\b", re.I)


def redact(elements: list, private_refs=()) -> list:
    """The snapshot's elements with what a private field holds taken out:
    a password, card or one-time-code field says only whether it is empty
    (the bots' snapshot reports a field's value, and an unlabelled field's
    text is its value). ``private_refs``: the refs the page itself calls
    private (`_PRIVATE_REFS_JS`, `_SENSITIVE_FN`'s rules). Pure."""
    out = []
    for e in elements or []:
        if isinstance(e, dict) and "value" in e and (
                e.get("ref") in private_refs
                or (e.get("type") or "").lower() == "password"
                or _PRIVATE_FIELD.search(" ".join(str(e.get(k) or "") for k in ("name", "text", "autocomplete")))):
            value = str(e.get("value") or "")
            e = {k: v for k, v in e.items() if k != "value"}
            if value and value in str(e.get("text") or ""):
                e.pop("text", None)
        out.append(e)
    return out


def scrub(obj, secret: str):
    """``obj`` (a type answer) with every copy of ``secret`` (the code the chat
    just typed on the person's word, D1752) replaced by CODE_HIDDEN, however
    the page echoes it. Pure."""
    if not secret:
        return obj
    if isinstance(obj, str):
        return obj.replace(secret, CODE_HIDDEN)
    if isinstance(obj, list):
        return [scrub(v, secret) for v in obj]
    if isinstance(obj, dict):
        return {k: scrub(v, secret) for k, v in obj.items()}
    return obj


def shape_snapshot(where: dict, elements: list, text: str, loading: bool = False,
                   offset: int = 0, private_refs=()) -> dict:
    """The snapshot (module docstring) from the page's url/title, the merged
    element records and its visible text; `offset`: the elements from there."""
    from fused_render.bots.tools import element_lines

    text = text if isinstance(text, str) else ""
    els = [e for e in redact(elements, private_refs) if isinstance(e, dict) and e.get("ref")]
    offset = max(0, int(offset or 0))
    shown = els[offset:offset + MAX_ELEMENTS]
    out = {"url": (where or {}).get("url") or "", "title": (where or {}).get("title") or "",
           "text": text[:MAX_TEXT], "elements": element_lines(shown),
           "elements_total": len(els)}
    if offset:
        out["elements_offset"] = offset
    if offset + len(shown) < len(els):
        out["elements_more"] = ("browser_read with offset=%d lists the next ones; browser_find "
                                "finds any element by its text" % (offset + len(shown)))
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
#: The overlays' one colour: the app's accent, `--accent` in
#: frontend/src/styles/tokens.css (the default dark theme's value). The page
#: script cannot read the app's tokens, so it is spelled here once and a test
#: (test_browser_drive) fails the moment the token moves without it.
ACCENT = "#E5FF44"
#: Their edge: solid black, so the accent reads on light and dark pages.
EDGE = "#000"
CURSOR_LINGER_MS = 3000
_CURSOR_FN = r"""function(px, py) {
  const ID = '""" + CURSOR_ID + r"""', LINGER = """ + str(CURSOR_LINGER_MS) + r""";
  let x, y;
  if (typeof px === 'number' && typeof py === 'number') { x = Math.round(px); y = Math.round(py); }
  else {
    this.scrollIntoView({block: 'center'});
    const r = this.getBoundingClientRect();
    x = Math.round(r.left + r.width / 2); y = Math.round(r.top + r.height / 2);
  }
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
    svg.setAttribute('width', '36'); svg.setAttribute('height', '36'); svg.setAttribute('viewBox', '0 0 22 22');
    const path = doc.createElementNS(NS, 'path');
    path.setAttribute('d', 'M3 2 L3 18 L7.5 13.8 L10.6 20 L13.4 18.7 L10.4 12.6 L16.5 12.6 Z');
    path.setAttribute('fill', '""" + ACCENT + r"""'); path.setAttribute('stroke', '""" + EDGE + r"""');
    path.setAttribute('stroke-width', '1.1'); path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    const ring = doc.createElement('div');
    const rs = ring.style;
    rs.position = 'absolute'; rs.left = '-14px'; rs.top = '-14px'; rs.width = '28px'; rs.height = '28px';
    rs.borderRadius = '50%'; rs.border = '3px solid """ + ACCENT + r"""'; rs.boxSizing = 'border-box';
    rs.boxShadow = '0 0 0 1.5px """ + EDGE + r""", inset 0 0 0 1.5px """ + EDGE + r"""';
    rs.opacity = '0';
    const svs = svg.style;
    svs.position = 'absolute'; svs.left = '-4px'; svs.top = '-3px';
    svs.filter = 'drop-shadow(0 2px 3px rgba(0, 0, 0, 0.45))';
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


#: The page's highest stamped ref number (the bots' `sb<n>` stamps), so new
#: stamps never reuse one the snapshot handed out.
_MAX_REF_JS = r"""(() => { let n = 0; document.querySelectorAll('[data-sb-ref]').forEach(e => {
  const m = /^sb(\d+)$/.exec(e.getAttribute('data-sb-ref') || ''); if (m) n = Math.max(n, +m[1]); }); return n; })"""

#: Boxes only a pointer cursor marks as clickable (a div with a click
#: handler: a fare, a card, a calendar day), near the viewport, that hold no
#: stamped element and sit in none: stamped and listed as `role=clickable`.
_POINTER_JS = r"""(() => {
  let n = (""" + _MAX_REF_JS + r""")();
  const out = [], cap = """ + str(MAX_POINTER_ELEMENTS) + r""";
  const all = document.body ? document.body.getElementsByTagName('*') : [];
  for (let i = 0; i < all.length && i < 6000 && out.length < cap; i++) {
    const el = all[i];
    if (el.hasAttribute('data-sb-ref') || el.closest('[data-sb-ref]') || el.querySelector('[data-sb-ref]')) continue;
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|PATH|HTML|BODY)$/i.test(el.tagName)) continue;
    const st = getComputedStyle(el);
    if (st.cursor !== 'pointer' || st.visibility === 'hidden' || st.display === 'none') continue;
    const p = el.parentElement;
    if (p && getComputedStyle(p).cursor === 'pointer') continue;  // its outermost pointer box only
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0) || r.bottom < -200 || r.top > innerHeight + 600) continue;
    const text = (el.innerText || el.getAttribute('aria-label') || el.title || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    if (!text) continue;
    const ref = 'sb' + (++n);
    el.setAttribute('data-sb-ref', ref);
    out.push({ref, tag: el.tagName.toLowerCase(), role: 'clickable', text,
              x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2),
              offscreen: r.bottom < 0 || r.top > innerHeight});
  }
  return out;
})()"""

#: `browser_find`: every visible element whose own text (or, for a small
#: element, its whole text), label, title, placeholder or value holds the
#: query, case-insensitive, the deepest such element only; each stamped
#: (its clickable ancestor when it sits in one, so the ref clicks it).
_FIND_FN = r"""function(q, limit) {
  q = String(q).toLowerCase().trim();
  let n = (""" + _MAX_REF_JS + r""")();
  const vis = e => { const r = e.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) return false;
    const s = getComputedStyle(e); return s.visibility !== 'hidden' && s.display !== 'none'; };
  const ACT = 'a,button,input,select,textarea,label,summary,[role=button],[role=link],[role=option],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[onclick]';
  const clickable = e => { for (let a = e, i = 0; a && a !== document.body && i < 6; a = a.parentElement, i++) {
    if (a.matches(ACT) || getComputedStyle(a).cursor === 'pointer') return a; } return null; };
  // A private field's value is never matched nor answered (D1752).
  const SENS = __SENSITIVE_FN__;
  const val = e => (typeof e.value === 'string' && !SENS.call(e)) ? e.value : null;
  const holds = e => {
    const bits = [e.getAttribute('aria-label'), e.getAttribute('title'), e.placeholder, val(e)];
    let own = ''; for (const c of e.childNodes) if (c.nodeType === 3) own += c.nodeValue;
    bits.push(own);
    const it = e.innerText || '';
    if (it.length < 300) bits.push(it);
    return bits.filter(Boolean).join(' ').toLowerCase().includes(q);
  };
  const out = [], seen = new Set();
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT);
  let el, scanned = 0;
  while ((el = walker.nextNode()) && out.length < limit && scanned < 30000) {
    scanned++;
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName)) continue;
    if (!holds(el)) continue;
    if ([...el.children].some(c => holds(c) && vis(c))) continue;  // a child holds it: the deepest only
    if (!vis(el)) continue;
    let target = clickable(el) || el;
    if (target.tagName === 'LABEL' && target.control) target = target.control;  // a field's label: the field
    if (seen.has(target)) continue;
    seen.add(target);
    let ref = target.getAttribute('data-sb-ref');
    if (!ref) { ref = 'sb' + (++n); target.setAttribute('data-sb-ref', ref); }
    const r = target.getBoundingClientRect();
    const tag = target.tagName.toLowerCase();
    const o = {ref, tag, text: (target.innerText || val(target) || target.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 80)};
    if (target.type && typeof target.type === 'string' && tag !== 'a' && tag !== 'button') o.type = target.type;
    if (target.name && typeof target.name === 'string') o.name = target.name;
    if (target !== el || target.matches(ACT) || getComputedStyle(target).cursor === 'pointer') o.role = 'clickable';
    if (r.bottom < 0 || r.top > innerHeight) o.offscreen = true;
    out.push(o);
  }
  return out;
}"""

#: A field the person fills in themselves (by its type, autocomplete, name,
#: id, label, placeholder or test-id hints): 'password'; 'card' (a payment
#: card's number, code or expiry); 'code' (a one-time code, passcode, PIN or
#: SSN); '' for any other.
_SENSITIVE_FN = r"""function() {
  if (!/^(INPUT|TEXTAREA)$/.test(this.tagName) && !this.isContentEditable) return '';
  const t = (this.type || '').toLowerCase(), ac = (this.autocomplete || '').toLowerCase();
  if (t === 'password' || ac.indexOf('password') >= 0) return 'password';
  const hint = [ac, this.name, this.id, this.getAttribute('aria-label'), this.placeholder,
                this.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
  if (/^cc-|\bcc-(number|csc|exp)/.test(ac) || /(card.?number|cardnum|cc.?num|credit.?card|\bcvc\b|\bcvv\b|\bcsc\b|security.?code|card.?exp|cc.?exp)/.test(hint)) return 'card';
  if (ac.indexOf('one-time-code') >= 0 || /(\botp\b|one.?time|passcode|\bpin\b|\bssn\b)/.test(hint)) return 'code';
  return '';
}"""

_FIND_FN = _FIND_FN.replace("__SENSITIVE_FN__", _SENSITIVE_FN)

#: The refs of the stamped fields `_SENSITIVE_FN` calls private (the top
#: document and its open shadow roots), so a snapshot never shows what such a
#: field holds, whatever its hints the element record kept (D1752).
_PRIVATE_REFS_JS = r"""(() => {
  const S = """ + _SENSITIVE_FN + r""", out = [];
  const walk = root => root.querySelectorAll('input[data-sb-ref], textarea[data-sb-ref], [contenteditable][data-sb-ref], [role=textbox][data-sb-ref]')
    .forEach(el => { if (S.call(el)) out.push(el.getAttribute('data-sb-ref')); });
  walk(document);
  document.querySelectorAll('*').forEach(e => { if (e.shadowRoot) walk(e.shadowRoot); });
  return out;
})()"""

#: HIGHLIGHT (D1745): a numbered ring round the element, with an optional
#: short label, for the person. The cursor's rules (`_CURSOR_FN`): one host
#: element, `MARKS_ID`, on the root, a closed shadow root, CSSOM and the Web
#: Animations API only, `pointer-events: none`, `aria-hidden`, outside
#: `<body>` so in neither the snapshot's text nor its elements. Each ring
#: follows its element (scroll, resize) and goes when the person presses in
#: it, MARK_LINGER_MS after it was drawn, or with the document on a
#: navigation; several stand at once, numbered.
MARKS_ID = "__fused_agent_marks"
_HIGHLIGHT_FN = r"""function(label, pulse) {
  const ID = '""" + MARKS_ID + r"""', LINGER = """ + str(MARK_LINGER_MS) + r""";
  const el = this, doc = document;
  el.scrollIntoView({block: 'center', inline: 'center'});
  let host = doc.getElementById(ID);
  if (!host) {
    host = doc.createElement('div');
    host.id = ID;
    host.setAttribute('aria-hidden', 'true');
    for (const [k, v] of [['position', 'fixed'], ['left', '0'], ['top', '0'], ['width', '0'], ['height', '0'],
                          ['pointer-events', 'none'], ['z-index', '2147483646'], ['display', 'block']])
      host.style.setProperty(k, v, 'important');
    host.__sh = host.attachShadow({mode: 'closed'});
    host.__marks = [];
    host.__n = 0;
    const place = () => {
      host.__marks = host.__marks.filter(m => {
        if (!m.el.isConnected || Date.now() > m.until) { m.box.remove(); return false; }
        const r = m.el.getBoundingClientRect(), bs = m.box.style;
        bs.left = (r.left - 5) + 'px'; bs.top = (r.top - 5) + 'px';
        bs.width = (r.width + 10) + 'px'; bs.height = (r.height + 10) + 'px';
        return true;
      });
      if (host.__marks.length) host.__raf = requestAnimationFrame(place);
      else { host.remove(); }
    };
    host.__place = place;
    doc.addEventListener('pointerdown', ev => {
      for (const m of host.__marks) if (m.el === ev.target || m.el.contains(ev.target)) m.until = 0;
    }, true);
    doc.documentElement.appendChild(host);
  }
  if (!host.isConnected) doc.documentElement.appendChild(host);
  const n = ++host.__n;
  const box = doc.createElement('div'), bs = box.style;
  bs.position = 'fixed'; bs.boxSizing = 'border-box'; bs.borderRadius = '8px';
  bs.border = '3px solid """ + ACCENT + r"""';
  bs.boxShadow = '0 0 0 1.5px """ + EDGE + r""", inset 0 0 0 1.5px """ + EDGE + r""", 0 3px 12px rgba(0, 0, 0, 0.35)';
  const tag = doc.createElement('div'), ts = tag.style;
  ts.position = 'absolute'; ts.left = '-3px'; ts.bottom = '100%'; ts.marginBottom = '4px';
  ts.background = '""" + ACCENT + r"""'; ts.color = '""" + EDGE + r"""'; ts.border = '1.5px solid """ + EDGE + r"""';
  ts.font = '600 12px/18px -apple-system, system-ui, sans-serif';
  ts.padding = '0 7px'; ts.borderRadius = '9px'; ts.whiteSpace = 'nowrap';
  tag.textContent = label ? n + '  ' + String(label).slice(0, """ + str(MAX_LABEL) + r""") : String(n);
  box.appendChild(tag);
  host.__sh.appendChild(box);
  host.__marks.push({el, box, until: Date.now() + LINGER});
  cancelAnimationFrame(host.__raf);
  host.__place();
  box.animate([{opacity: 0, transform: 'scale(1.15)'}, {opacity: 1, transform: 'scale(1)'}], {duration: 220, easing: 'ease-out'});
  if (pulse) box.animate([{transform: 'scale(1)'}, {transform: 'scale(1.06)'}],
                         {duration: 600, delay: 220, iterations: Infinity, direction: 'alternate', easing: 'ease-in-out'});
  return n;
}"""


#: ONE TAB (D1745): the chat browses in its own tab. Before a tool click (or
#: key), `this` being its target: a link that would open a new tab
#: (`target=_blank`, any target but the page's own frames) is made to open
#: in this tab for that click (its target put back a moment later), and a
#: `window.open` the action makes without window features loads in this tab
#: too. A `window.open` with features (a sign-in popup whose opener waits on
#: it) still gets its own tab, which the chat follows. The person's own
#: clicks are untouched: the flag is set only around a tool's action.
_SAME_TAB_FN = r"""function() {
  if (!window.__fusedOpen) {
    const orig = window.open;
    window.__fusedOpen = orig;
    window.open = function(u, n, f) {
      if (window.__fusedToolAct && !f) {
        try {
          const abs = new URL(u == null ? '' : String(u), location.href);
          if (abs.protocol === 'http:' || abs.protocol === 'https:') {
            window.__fusedToolAct = 0;
            location.assign(abs.href);
            return null;
          }
        } catch (e) {}
      }
      return orig.apply(this, arguments);
    };
  }
  window.__fusedToolAct = 1;
  const a = this && this.closest ? this.closest('a[href]') : null;
  if (a && a.target && !/^_(self|top|parent)$/i.test(a.target) && /^https?:/i.test(a.href)) {
    const old = a.getAttribute('target');
    a.setAttribute('target', '_self');
    setTimeout(() => { if (old === null) a.removeAttribute('target'); else a.setAttribute('target', old); }, 1500);
    return {sameTab: a.href};
  }
  return {};
}"""
_SAME_TAB_OFF_JS = "(() => { window.__fusedToolAct = 0; return true; })()"
SAME_TAB_NOTE = ("That link opens a new tab; it was opened in this tab instead "
                 "(browser_back returns to the page before).")


#: SCREENSHOTS NEVER SHOW A PRIVATE FIELD'S VALUE (D1745): before a capture,
#: an opaque box (our own overlay, as the cursor's) covers every password,
#: card, one-time-code or PIN field (`_SENSITIVE_FN`, or any `cc-`
#: autocomplete) that holds anything, in the document, its open shadow roots
#: and its same-origin frames; every cross-origin frame (its fields cannot be
#: read) and every scaled or turned frame that holds such a field is covered
#: whole; removed right after. A private field holding anything in a closed
#: shadow root (`closed_private_fields`, through DevTools) refuses the
#: capture. A field counts as covered only when
#: its box is drawn above it at its centre (hit-tested) and it is in no
#: top-layer element (a modal dialog, an open popover, a fullscreen element:
#: drawn above any box). Answers the number of fields to cover and the
#: number covered: a capture is refused when they differ.
MASKS_ID = "__fused_agent_masks"
_MASK_JS = r"""(() => {
  const ID = '""" + MASKS_ID + r"""';
  const old = document.getElementById(ID); if (old) old.remove();
  const SENS = """ + _SENSITIVE_FN + r""";
  const priv = el => SENS.call(el) !== '' || /^cc-|\bcc-/.test((el.autocomplete || '').toLowerCase());
  const up = n => n.parentElement || (n.parentNode && n.parentNode.host) || null;
  const warped = el => {
    const r = el.getBoundingClientRect();
    if (Math.abs(r.width - el.offsetWidth) > 0.5 || Math.abs(r.height - el.offsetHeight) > 0.5) return true;
    for (let n = el; n && n.nodeType === 1; n = up(n)) {
      const cs = (n.ownerDocument.defaultView || window).getComputedStyle(n);
      if ([cs.transform, cs.scale, cs.rotate].some(v => v && v !== 'none') || (cs.zoom && cs.zoom !== '1')) return true;
    }
    return false;
  };
  const held = [];
  const walk = (root, dx, dy, outer) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) walk(el.shadowRoot, dx, dy, outer);
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        let inner = null;
        try { inner = el.contentDocument; } catch (e) {}
        if (!inner || !inner.documentElement) {
          held.push({r, dx, dy, top: outer || el});  // another site's frame: unreadable, covered whole
        } else if (warped(el)) {
          const n = held.length;  // scaled or turned: its fields' boxes would miss, so the frame is covered whole
          walk(inner, 0, 0, outer || el);
          if (held.length > n) { held.length = n; held.push({r, dx, dy, top: outer || el}); }
        } else {
          walk(inner, dx + r.left + el.clientLeft, dy + r.top + el.clientTop, outer || el);
        }
      } else if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && (el.value || '').length > 0 && priv(el)) {
        const r = el.getBoundingClientRect();
        if (r.width && r.height) held.push({r, dx, dy, top: outer || el});
      }
    }
  };
  walk(document, 0, 0, null);
  if (!held.length) return {held: 0, covered: 0};
  const TOP = [':modal', ':popover-open', ':fullscreen'];
  const inTopLayer = el => {
    for (let n = el; n && n.nodeType === 1;
         n = n.parentElement || (n.parentNode && n.parentNode.host) || null)
      if (TOP.some(s => { try { return n.matches(s); } catch (e) { return false; } })) return true;
    return false;
  };
  const host = document.createElement('div');
  host.id = ID; host.setAttribute('aria-hidden', 'true');
  for (const [k, v] of [['position', 'absolute'], ['left', '0'], ['top', '0'], ['width', '0'], ['height', '0'],
                        ['pointer-events', 'none'], ['z-index', '2147483647'], ['display', 'block']])
    host.style.setProperty(k, v, 'important');
  const sh = host.attachShadow({mode: 'closed'});
  for (const h of held) {
    const b = document.createElement('div'), s = b.style;
    s.position = 'absolute'; s.background = '#000'; s.borderRadius = '3px';
    s.left = (h.r.left + h.dx + scrollX - 2) + 'px'; s.top = (h.r.top + h.dy + scrollY - 2) + 'px';
    s.width = (h.r.width + 4) + 'px'; s.height = (h.r.height + 4) + 'px';
    sh.appendChild(b);
  }
  document.documentElement.appendChild(host);
  host.style.setProperty('pointer-events', 'auto', 'important');
  // An open modal dialog makes the rest of the page inert to hit tests: there
  // the box, last on the root at the top z-index, is above any field outside
  // the top layer.
  const modal = (() => { try { return !!document.querySelector(':modal'); } catch (e) { return false; } })();
  let covered = 0;
  for (const h of held) {
    const cx = h.r.left + h.dx + h.r.width / 2, cy = h.r.top + h.dy + h.r.height / 2;
    const offscreen = cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight;
    let above = offscreen;
    if (!above) {
      const at = document.elementsFromPoint(cx, cy), mine = at.indexOf(host), theirs = at.indexOf(h.top);
      above = mine >= 0 ? theirs < 0 || mine < theirs : modal;
    }
    if (above && !inTopLayer(h.top)) covered++;
  }
  host.style.setProperty('pointer-events', 'none', 'important');
  return {held: held.length, covered};
})()"""
_UNMASK_JS = "(() => { const h = document.getElementById('" + MASKS_ID + "'); if (h) h.remove(); return true; })()"

_PRIVATE_HINT = re.compile(r"(card.?number|cardnum|cc.?num|credit.?card|\bcvc\b|\bcvv\b|\bcsc\b|security.?code|card.?exp"
                           r"|cc.?exp|\botp\b|one.?time|passcode|\bpin\b|\bssn\b)")


def private_attrs(attributes: list) -> bool:
    """Does an input with these DevTools attributes (`[name, value, ...]`)
    look private, by the rules of `_SENSITIVE_FN` and the masks? Pure."""
    a = {str(k).lower(): str(v) for k, v in zip(attributes[::2], attributes[1::2])}
    kind, ac = a.get("type", "").lower(), a.get("autocomplete", "").lower()
    if kind == "password" or "password" in ac or "one-time-code" in ac or re.search(r"^cc-|\bcc-", ac):
        return True
    hint = " ".join(v for v in (ac, a.get("name"), a.get("id"), a.get("aria-label"), a.get("placeholder"),
                                a.get("data-testid")) if v).lower()
    return bool(_PRIVATE_HINT.search(hint))


def closed_private_fields(root: dict) -> list:
    """The backend node ids of the private-looking inputs and text areas
    inside a closed shadow root, in a DevTools document tree
    (`DOM.getDocument` with `pierce`), which no page script can reach. Pure."""
    out, stack = [], [(root, False)]
    while stack:
        node, closed = stack.pop()
        if not isinstance(node, dict):
            continue
        if closed and node.get("nodeName") in ("INPUT", "TEXTAREA") and private_attrs(node.get("attributes") or []):
            out.append(node.get("backendNodeId"))
        stack.extend((c, closed) for c in node.get("children") or [])
        stack.extend((r, closed or r.get("shadowRootType") == "closed") for r in node.get("shadowRoots") or []
                     if isinstance(r, dict))
        if node.get("contentDocument"):
            stack.append((node["contentDocument"], closed))
    return out


def press_types(events) -> bool:
    """Do these key strokes (`key_strokes`) put text into the focused field
    (a character, not Enter, Tab or a move)? Pure."""
    if not events:
        return False
    if events[0] == "insert":
        return bool(events[1])
    return any(isinstance(p, dict) and p.get("text") not in (None, "", "\r", "\t") for p in events)


#: What has the keyboard, through open shadow roots and same-origin frames:
#: `_SENSITIVE_FN`'s kind of the focused field, 'frame' inside another
#: site's frame, 'closed' on a custom element with no open shadow root (its
#: field, if any, cannot be checked), else ''.
_FOCUS_KIND_JS = r"""(() => {
  const SENS = """ + _SENSITIVE_FN + r""";
  let el = document.activeElement;
  for (let i = 0; el && i < 32; i++) {
    if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      let d = null;
      try { d = el.contentDocument; } catch (e) {}
      if (!d) return 'frame';
      el = d.activeElement;
      continue;
    }
    break;
  }
  if (!el) return '';
  const kind = SENS.call(el);
  if (kind) return kind;
  return el.tagName.indexOf('-') > 0 && !el.shadowRoot && !el.isContentEditable ? 'closed' : '';
})()"""

#: The node DevTools hit-tested at a point (`this`, maybe a text node): its
#: `_SENSITIVE_FN` kind, or `frame` for another site's frame.
_POINT_KIND_FN = r"""function() {
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el) return {kind: ''};
  if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') return {frame: true};
  return {kind: (""" + _SENSITIVE_FN + r""").call(el)};
}"""


def shrink_jpeg(png: bytes, max_side: int = SHOT_MAX_SIDE, quality: float = SHOT_QUALITY):
    """``(jpeg bytes, width, height)``: the PNG scaled to fit ``max_side``
    (never up), as JPEG. Quartz's ImageIO, in this thread."""
    import Quartz
    from Foundation import NSData, NSMutableData

    src = Quartz.CGImageSourceCreateWithData(NSData.dataWithBytes_length_(png, len(png)), None)
    full = Quartz.CGImageSourceCreateImageAtIndex(src, 0, None)
    w, h = Quartz.CGImageGetWidth(full), Quartz.CGImageGetHeight(full)
    if max(w, h) > max_side:
        img = Quartz.CGImageSourceCreateThumbnailAtIndex(src, 0, {
            Quartz.kCGImageSourceCreateThumbnailFromImageAlways: True,
            Quartz.kCGImageSourceThumbnailMaxPixelSize: max_side,
            Quartz.kCGImageSourceCreateThumbnailWithTransform: True})
    else:
        img = full
    out = NSMutableData.data()
    dest = Quartz.CGImageDestinationCreateWithData(out, "public.jpeg", 1, None)
    Quartz.CGImageDestinationAddImage(dest, img, {Quartz.kCGImageDestinationLossyCompressionQuality: quality})
    if not Quartz.CGImageDestinationFinalize(dest):
        raise RuntimeError("the picture could not be encoded")
    return bytes(out), Quartz.CGImageGetWidth(img), Quartz.CGImageGetHeight(img)


def point_on_page(shot: dict | None, x: float, y: float) -> tuple[float, float, bool]:
    """``(css x, css y, on_page)`` for a point of the last screenshot: its
    pixels over its scale, plus its origin (page coordinates for a full page
    or an element's picture, viewport ones for the viewport's). With no
    screenshot yet, the point is in viewport CSS pixels. Pure."""
    if not shot:
        return x, y, False
    scale = float(shot.get("scale") or 1.0) or 1.0
    return x / scale + float(shot.get("x0") or 0), y / scale + float(shot.get("y0") or 0), bool(shot.get("page"))


def shot_stale(shot: dict | None, url: str, sx: float, sy: float) -> str:
    """Why a point of the last screenshot no longer means what it showed: the
    tab is on another address, or (a picture of the visible part) the page
    has scrolled since; "" when it still holds or there is none. Pure."""
    if not shot:
        return ""
    if (shot.get("url") or "") != (url or ""):
        return "The page changed since the last screenshot: take a new one."
    if not shot.get("page") and (abs(float(shot.get("sx") or 0) - sx) > 1 or abs(float(shot.get("sy") or 0) - sy) > 1):
        return "The page scrolled since the last screenshot: take a new one."
    return ""


#: Per tab, how its last screenshot maps to the page (`point_on_page`), and
#: the address and scroll it was taken at (`shot_stale`).
_SHOTS: dict = {}


_DOM_CLICK_FN = r"""function() { this.scrollIntoView({block: 'center'}); this.click(); return {clicked: true}; }"""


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

    def on(self, key) -> bool:
        """A call runs on it, or its tail does."""
        return key in self._gen

    def drop(self, key) -> bool:
        """The mark goes now, without its tail; False while a call runs."""
        return self.expire(key, self._gen.get(key, 0))


_MARKS = Marks()
_MARKS_LOCK = threading.Lock()
#: Tab key -> (chat, weakref to its window's `BrowserViews`, view id, main) it
#: was last marked for, till that chat moves on or its turn is over (`_let_go`).
_MARKED: dict = {}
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
        import weakref

        with _MARKS_LOCK:
            _MARKS.start(self.key)
            _MARKED.pop(self.key, None)
            if chat:
                _MARKED[self.key] = (chat, weakref.ref(self.owner), self.vid, self._main)
                while len(_MARKED) > MAX_BOUND:
                    _MARKED.pop(next(iter(_MARKED)))
        self.chat = chat or None
        if chat:
            _let_go(chat, keep=self.key)  # it works on one tab at a time
        # The strip's mark only: the page keeps its size, so nothing waits. A
        # tab in the background is kept awake for the stretch
        # (`BrowserViews.keep_awake`): its page answers as a shown one's. Said
        # on every call: a turn's end may have taken it off mid-stretch.
        owner, vid = self.owner, self.vid
        self._main(lambda: (owner.keep_awake(vid, True), owner.tell_drive(vid, True, self.chat)))

    def unmark(self):
        with _MARKS_LOCK:
            gen = _MARKS.end(self.key)
        owner, vid, key, main = self.owner, self.vid, self.key, self._main
        chat = getattr(self, "chat", None)

        def tell():
            with _MARKS_LOCK:
                if _MARKS.on(key):
                    return  # marked again on the way here
            owner.tell_drive(vid, False, chat)
            owner.keep_awake(vid, False)

        def off():
            with _MARKS_LOCK:
                due = _MARKS.expire(key, gen)
            if due:
                try:
                    main(tell)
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
                    since = self.eval(_SINCE_LOAD_JS)
                    if isinstance(since, (int, float)) and since >= 0:
                        # A client redirect (a script's location change, a
                        # meta refresh) comes just after the load: loaded
                        # means still there _QUIET_S after the load ended.
                        time.sleep(max(0.0, _QUIET_S - since / 1000.0))
                        # A hidden or covered page runs its timers about once
                        # a second: a redirect timer set at load may not have
                        # run yet. One timer round trip in the page runs every
                        # timer already due first; when it was held back
                        # (throttled), give a navigation it started a moment
                        # to show before calling the page settled.
                        t0 = time.monotonic()
                        try:
                            self.ops._eval(EngineSession(self.ws._transport, _ROUND_TRIP_MAX_S), _TIMERS_RAN_JS)
                        except TimeoutError:
                            pass  # held back past the bound: throttled, as below
                        if time.monotonic() - t0 > _THROTTLED_S:
                            time.sleep(_NAV_SHOW_S)
                        again = self.state()
                        if not again["loading"] and again["url"] == st["url"]:
                            return True
                except (RuntimeError, TimeoutError):
                    pass  # a context torn down by the navigation: ask again
            time.sleep(0.2)
        return False

    def snapshot(self, loading: bool = False, offset: int = 0) -> dict:
        elements = self.ops._snapshot(self.ws)
        _BACKENDS[self.key] = {e["ref"]: e["backend"] for e in elements
                               if e.get("ref") and e.get("backend") is not None}
        try:
            elements = elements + list(self.eval(_POINTER_JS) or [])
        except RuntimeError:
            pass  # a page that refuses it lists its buttons and links alone
        text = self.eval(_text_js()) or ""
        private: list = []
        if any(isinstance(e, dict) and e.get("value") for e in elements):
            try:
                private = list(self.eval(_PRIVATE_REFS_JS) or [])
            except RuntimeError:
                private = []
        where = self.ops._where(self.ws) or {}
        return shape_snapshot(where, elements, text, loading, offset, set(private))

    def find(self, query: str, limit: int = MAX_FOUND) -> list:
        """`_FIND_FN` on the page: the elements holding ``query``, stamped."""
        import json

        return list(self.eval("(%s)(%s, %d)" % (_FIND_FN, json.dumps(query), limit)) or [])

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
#: chats whose tab was closed or taken, until they have another. Never
#: evicted: a forgotten one would act on the tab on screen.
_LOST: set = set()
#: chat -> when its last call ended (monotonic).
_LAST_CALL: dict = {}
#: chats whose tab another chat took with `use_tab`.
_TAKEN: set = set()
#: chat -> the view it was started on, once another chat took it: its address
#: still names the first chat.
_GIVEN: dict = {}


def _bound_tab(main, chat: str, op: str) -> "_Tab | None":
    """The tab ``chat`` is bound to, or None (not bound). Its tab closed:
    the binding goes, the chat is `_LOST` (`run` keeps it off the tab on
    screen), and this call, unless an `open`, is refused with GONE."""
    held = _BOUND.get(chat) if chat else None
    if held is None:
        if chat in _TAKEN:
            _TAKEN.discard(chat)
            _LOST.add(chat)
            if op != "open":
                raise Refused(TAKEN, 409)
        return None
    owner = held[0]()
    if owner is not None and main(lambda: owner.has_view(held[1])):
        return _Tab(owner, held[1], main)
    _BOUND.pop(chat, None)
    _LOST.add(chat)
    if op != "open":
        raise Refused(GONE, 409)
    return None


def _chat_tab(main, chat: str) -> "_Tab | None":
    """The tab that carries ``chat`` (`chat=` in its address: the chat was
    started on it), whatever tab is on screen now."""
    if not chat:
        return None
    from fused_render import browser_views

    found = main(lambda: browser_views.chat_tab(chat))
    if found is None or _GIVEN.get(chat) == found[1]:
        return None  # none, or another chat took it since (`use_tab`)
    return _Tab(found[0], found[1], main)


def _another_chats(tab: "_Tab", chat: str) -> bool:
    """Is ``tab`` another chat's (bound to it, or started for it)?"""
    held = (tab.owner, tab.vid)
    if any(c != chat and h[0]() is held[0] and h[1] == held[1] for c, h in _BOUND.items()):
        return True
    other = tab.state().get("chat")
    return bool(other) and other != chat


def _bind(chat: str, tab: "_Tab") -> None:
    if not chat:
        return
    import weakref

    _BOUND.pop(chat, None)
    _BOUND[chat] = (weakref.ref(tab.owner), tab.vid)
    _TAKEN.discard(chat)
    _LOST.discard(chat)
    while len(_BOUND) > MAX_BOUND:
        gone = next(iter(_BOUND))
        _BOUND.pop(gone)
        _LAST_CALL.pop(gone, None)


# ---- what the person did ----------------------------------------------------------------


def _person_item(item: dict, url: str, title: str) -> str:
    """One of the person's actions as the model reads it. Pure."""
    how, role, text = item.get("how") or "", item.get("role") or "element", (item.get("text") or "")[:60]
    if how == "nav":
        dest = item.get("url") or ""
        try:
            host = (urlsplit(dest).hostname or dest).lower()
        except ValueError:
            host = dest
        host = host[4:] if host.startswith("www.") else host
        return 'went to %s, "%s"' % (host, title[:60]) if dest == url and title else "went to %s" % host
    if item.get("private"):
        return "typed in a private field" if how != "click" else "clicked a private field"
    if how == "type" or how.startswith("key:"):
        where = 'field "%s"' % text if text else "a field"
        if how.startswith("key:"):
            key = how[4:]
            return "pressed %s in %s" % (key, where) if role == "field" else "pressed %s" % key
        return "typed in %s" % where
    return 'clicked %s "%s"' % (role, text) if text else "clicked a %s" % role


def person_block(log: list, url: str = "", title: str = "") -> str:
    """The person's actions since the chat's last call, numbered, for the
    head of the answer; "" when there are none. Pure."""
    lines = [_person_item(i, url, title) for i in log if isinstance(i, dict)]
    if not lines:
        return ""
    return "%s %s %s" % (PERSON_HEAD, " ".join("%d. %s" % (n, ln) for n, ln in enumerate(lines, 1)),
                         PERSON_TAIL)


#: chat -> (its window's `BrowserViews`, view id) of the tab it was on before
#: a click opened a new one (`browser_back` returns there).
_PREV: dict = {}


def _prev_tab(main, chat: str) -> "_Tab | None":
    held = _PREV.get(chat) if chat else None
    if not held:
        return None
    owner, vid = held
    return _Tab(owner, vid, main) if main(lambda: owner.has_view(vid)) else None


def _new_tab(main, tab: "_Tab", before_ids) -> "_Tab | None":
    """The tab a click or key of ``tab`` opened (`target=_blank`,
    `window.open`): a view of its window that was not there before."""
    deadline = time.monotonic() + NEW_TAB_GRACE_S
    while True:
        now_ids = main(tab.owner.view_ids)
        fresh = [v for v in now_ids if v not in before_ids]
        if fresh:
            return _Tab(tab.owner, fresh[-1], main)
        if time.monotonic() >= deadline:
            return None
        time.sleep(0.15)


def _report(tab: "_Tab", out: dict) -> None:
    """Page dialogs the call answered, a failed load and a blank page, into
    the answer ``out``."""
    got = tab._main(lambda: tab.owner.release_dialogs(tab.vid)) or {}
    lines = ["%s%s: %s" % (d["kind"], "" if d["kind"] == "alert" else " (%s)" % ("OK" if d["answer"] == "ok" else "cancelled"),
                            d["text"]) for d in got.get("dialogs") or []]
    if lines:
        out["dialogs"] = lines
    failed = got.get("failed")
    if failed:
        out["error"] = "The page could not be loaded: %s." % (failed.get("text") or "load failed")
    elif not bp.is_web_url(out.get("url") or ""):
        out["blank"] = "The tab is on a blank page (%s)." % (out.get("url") or "about:blank")


def site_notes(memory: str, skill: str, site: str, cap: int = SITE_NOTES_MAX) -> str:
    """The Browser expert's notes for ``site``: its memory lines that start
    with the site key, then its site skill's body; "" when there are none.
    Cut at a line to at most ``cap`` characters. Pure."""
    if not site:
        return ""
    lines = []
    for raw in (memory or "").splitlines():
        m = _MEMORY_LINE.match(raw)
        if m and m.group("site").lower() == site.lower():
            lines.append(raw.strip())
    body = (skill or "").strip()
    if body.startswith("---"):
        body = body.split("---", 2)[-1].strip()
    if body:
        lines += [ln for ln in body.splitlines() if ln.strip()]
    out, size = [], 0
    for ln in lines:
        if size + len(ln) + 1 > cap:
            out.append("…")
            break
        out.append(ln)
        size += len(ln) + 1
    return "\n".join(out)


def _site_skill_name(site: str) -> str:
    return "site-" + re.sub(r"[^a-z0-9]+", "-", site.lower()).strip("-")


def _expert_notes(site: str) -> str:
    """`site_notes` read off the Browser expert's home; "" with no expert."""
    try:
        from fused_render.experts import store
        from fused_render.experts import home as hm

        spec = store.find(BROWSER_EXPERT)
        if spec is None:
            return ""
        memory = hm.read_text(os.path.join(spec.home, "memory.md"), "")
        skill = hm.read_text(hm.skill_path(spec.home, _site_skill_name(site)), "")
        return site_notes(memory, skill, site)
    except Exception:  # noqa: BLE001 — no notes is the answer without them
        return ""


#: chat (or tab) -> the site its notes were last given for.
_SITE_SEEN: dict = {}
#: chats whose conversation already points the Browser expert at it (this run of the app).
_POINTED: set = set()


def _notes_for(key, url: str) -> str:
    """The notes block for a call landing on ``url``: on the first call on a
    site, and again on each move to another; "" otherwise or with no notes."""
    from fused_render.shell import browser_sites

    site = browser_sites.site_key(url) or ""
    if not site or _SITE_SEEN.get(key) == site:
        return ""
    _SITE_SEEN[key] = site
    while len(_SITE_SEEN) > MAX_BOUND * 4:
        _SITE_SEEN.pop(next(iter(_SITE_SEEN)))
    notes = _expert_notes(site)
    return SITE_NOTES_HEAD.format(site=site) + "\n" + notes if notes else ""


def _point_expert(chat: str) -> None:
    """Put this chat's conversation in the Browser expert's inbox, once."""
    if not chat or chat in _POINTED:
        return
    try:
        from fused_render import session_liveness
        from fused_render.experts import store, update

        spec = store.find(BROWSER_EXPERT)
        path = session_liveness.transcript_path(chat) if spec is not None else ""
        if spec is not None and path:
            update.point(spec, chat, "", "task", path=path)
            _POINTED.add(chat)
    except Exception:  # noqa: BLE001 — learning is best-effort; the call stands
        pass


# ---- which tab the chat uses (tabs, use_tab, show) ----------------------------------------


def tab_rows(raw: list, names: dict, default_name: str, mine, driving: set) -> list:
    """The window's tabs as the model reads them, from `BrowserViews.tab_list`
    rows: index, title, site (never the full address), profile name (a tab
    of the default profile, or of none, says the default's), on screen,
    this chat's, another chat's; each keeps its view id under `_vid` (never
    answered). ``mine``: this chat's view id; ``driving``: view ids another
    chat drives. Pure."""
    from fused_render import browser_watch as bw

    out = []
    for i, r in enumerate(raw or []):
        vid = r.get("vid")
        row = {"index": i, "title": str(r.get("title") or "")[:80],
               "site": bw.site_of(r.get("url") or ""),
               "profile": names.get(r.get("profile")) or default_name or "default",
               "on_screen": bool(r.get("shown"))}
        if vid == mine:
            row["this_chat"] = True
        elif vid in driving:
            row["other_chat"] = True
        row["_vid"] = vid
        out.append(row)
    return out


def pick_tab(rows: list, which) -> dict:
    """The row `use_tab` means: "on_screen" or an index. Raises Refused. Pure."""
    if which == "on_screen":
        pick = next((r for r in rows if r["on_screen"]), None)
        if pick is None:
            raise Refused("No browser tab is on screen in this window: ask the person which tab, "
                          "or call browser_tabs.", 409)
    else:
        pick = rows[which] if 0 <= which < len(rows) else None
        if pick is None:
            raise Refused("There is no tab %d: call browser_tabs for the list." % which, 404)
    if pick.get("other_chat"):
        raise Refused("Another chat is driving that tab; it cannot be used from this chat. "
                      "Ask the person which tab to use.", 409)
    return pick


def public_rows(rows: list) -> list:
    return [{k: v for k, v in r.items() if not k.startswith("_")} for r in rows]


def _turn_ended(chat: str) -> bool:
    from fused_render import tasks_watch

    return tasks_watch.is_turn_ended(chat)


def _let_go(chat: str, keep=None) -> None:
    """The mark comes off every tab ``chat`` drove (but ``keep``), now, and a
    background one may sleep again."""
    with _MARKS_LOCK:
        gone = [(key, row) for key, row in _MARKED.items() if row[0] == chat and key != keep]
        idle = {key: _MARKS.drop(key) for key, _row in gone}
        for key, _row in gone:
            _MARKED.pop(key, None)
    for key, (_chat, ref, vid, main) in gone:
        def off(key=key, ref=ref, vid=vid):
            with _MARKS_LOCK:
                if key in _MARKED or (idle[key] and _MARKS.on(key)):
                    return  # marked again on the way here
            owner = ref()
            if owner is None:
                return
            owner.tell_drive(vid, False, chat, over=True)
            if idle[key]:  # else its last call's own tail does it
                owner.keep_awake(vid, False)
        try:
            main(off)
        except Exception:  # noqa: BLE001 — the window went away: no mark left either
            pass


def turn_over(chat: str) -> None:
    """``chat``'s turn ended, however it did (`tasks_watch.mark_turn_ended`,
    D1818): its tab is let go. Does nothing while a newer turn is open."""
    with _MARKS_LOCK:
        if not any(row[0] == chat for row in _MARKED.values()):
            return
    if _turn_ended(chat):
        _let_go(chat)


def _chat_busy(chat: str, now: float) -> bool:
    """Is ``chat`` still in its turn (D1795)? Once its host said the turn ended
    (D1818), only while a later call of it (a background agent's) is at work;
    else the task list's word: running, or waiting on a card. A chat with no
    row leaves it to its last call's age."""
    if _turn_ended(chat):
        with _MARKS_LOCK:
            return any(row[0] == chat and _MARKS.on(key) for key, row in _MARKED.items())
    since = now - _LAST_CALL.get(chat, -1e9)
    if since < JUST_CALLED_S:
        return True  # the list may be a moment behind
    try:
        from fused_render.server.routers import tasks

        rows = tasks._narrowed(frozenset({chat}))[0]
        if rows:
            status = rows[0].get("status")
            # Blocked is a card nobody answered, or a run that failed: only the first still runs.
            return status in ("in_progress", "needs_attention") or (status == "blocked" and chat in tasks._parked_runs())
    except Exception:  # noqa: BLE001 — no list: the call's age decides
        pass
    return since < DRIVING_S


def _driving(owner, chat: str, raw: list, now: float) -> set:
    """View ids of ``owner`` another chat drives: one it was started on or is
    bound to, while that chat's turn runs."""
    held = [(r["chat"], r["vid"]) for r in raw if r.get("chat")]
    held += [(c, h[1]) for c, h in _BOUND.items() if h[0]() is owner]
    busy: dict = {}
    for c, _vid in held:
        if c != chat and c not in busy:
            busy[c] = _chat_busy(c, now)
    return {vid for c, vid in held if busy.get(c)}


def _profile_names() -> tuple[dict, str]:
    """``({profile id: name}, default profile's name)``; empty when unknown."""
    try:
        from fused_render.shell import browser_profiles

        rows = browser_profiles.list_profiles()
    except Exception:  # noqa: BLE001 — names are a courtesy; the tabs still list
        return {}, ""
    return {r["id"]: r.get("name") or "" for r in rows}, (rows[0].get("name") or "") if rows else ""


def _tab_window(main, chat: str):
    """The window whose tabs a tab op means: this chat's tab's, else the front one."""
    held = _BOUND.get(chat) if chat else None
    owner = held[0]() if held else None
    if owner is None:
        found = _chat_tab(main, chat)
        owner = found.owner if found is not None else main(_front_window)
    if owner is None:
        raise Refused(NO_WINDOW, 409)
    return owner


def _list_tabs(main, chat: str):
    """``(owner, rows)`` for this chat's window (`tab_rows`)."""
    owner = _tab_window(main, chat)
    raw = main(owner.tab_list) or []
    held = _BOUND.get(chat) if chat else None
    mine = held[1] if held and held[0]() is owner else None
    if mine is None and chat:
        own = next((r["vid"] for r in raw if r.get("chat") == chat), None)
        mine = own if own != _GIVEN.get(chat) else None
    names, default = _profile_names()
    return owner, tab_rows(raw, names, default, mine, _driving(owner, chat, raw, time.monotonic()))


def _use_tab(main, chat: str, which) -> tuple[str, bool]:
    """Bind ``chat`` to the tab `use_tab` means (`pick_tab`); another chat's
    stale binding to it is dropped (that chat is told, TAKEN). Answers the
    note and whether the tab has a page to read. Raises Refused."""
    if not chat:
        raise Refused("browser_use_tab works only in a chat.", 400)
    owner, rows = _list_tabs(main, chat)
    pick = pick_tab(rows, which)
    tab = _Tab(owner, pick["_vid"], main)
    for c, held in list(_BOUND.items()):
        if c != chat and held[0]() is owner and held[1] == pick["_vid"]:
            _BOUND.pop(c, None)
            _TAKEN.add(c)
    was = tab.state().get("chat")
    if was and was != chat:
        _GIVEN[was] = tab.vid
        if was not in _BOUND:
            _TAKEN.add(was)  # started on it: told too, on its next call
    elif _GIVEN.get(chat) == tab.vid:
        _GIVEN.pop(chat)  # its own again
    _bind(chat, tab)
    note = "Now using the tab in profile %s: %s" % (pick["profile"], pick["title"] or pick["site"] or "a blank page")
    if bp.is_web_url(tab.state()["url"]):
        return note + ".", True
    return note + " (no page yet: call browser_open)", False


#: How long `show` waits for the host to put the tab on screen.
SHOW_WAIT_S = 2.0


def _show(main, chat: str) -> str:
    """Ask the host to show this chat's tab, and wait until it is on screen.
    Answers the note. Raises Refused (no tab yet, or no page in it)."""
    tab = _bound_tab(main, chat, "show") or _chat_tab(main, chat)
    if tab is None:
        raise Refused("This chat has no browser tab yet: open a page with browser_open first.", 409)
    if tab.state().get("shown"):
        return "This chat's tab was already on screen."
    main(lambda: tab.owner.show_view(tab.vid))
    deadline = time.monotonic() + SHOW_WAIT_S
    while time.monotonic() < deadline:
        time.sleep(0.1)
        if tab.state().get("shown"):
            return "This chat's tab is on screen now."
    return "Asked for this chat's tab to come to the front; it is not on screen yet."


def _shown(tab: "_Tab") -> bool:
    try:
        return bool(tab.state().get("shown", True))
    except Exception:  # noqa: BLE001 — unknown counts as shown: the plain message
        return True


def _ping(tab: "_Tab") -> None:
    """A background tab answers a trivial call within PING_S, else the call
    fails now with BACKGROUND_STUCK (not after the full call timeout). A
    shown tab is not pinged."""
    if _shown(tab):
        return
    try:
        tab.ws.call("Runtime.evaluate", _timeout=PING_S, expression="1", returnByValue=True)
    except TimeoutError:
        raise Refused(BACKGROUND_STUCK, 504) from None
    except RuntimeError:
        pass  # a document going: the op's own steps say what is wrong


def _with_page(tab: "_Tab | None") -> "_Tab":
    """``tab`` when it shows a web page; Refused(NO_PAGE) on a blank tab or none."""
    if tab is None or not bp.is_web_url(tab.state()["url"]):
        raise Refused(NO_PAGE, 409)
    return tab


def _open_new(main, url: str) -> "_Tab":
    """A tab of the chat's own: the window's host shows ``url`` as a new tab
    (as a link from the app does), and the view it makes is the tab, never
    one that was there before."""
    owner = main(_front_window)
    before = set(main(owner.view_ids)) if owner is not None else set()
    if owner is None or not main(lambda: owner.open_shown(url)):
        raise Refused(NO_WINDOW, 409)
    deadline = time.monotonic() + NEW_TAB_TIMEOUT_S
    while time.monotonic() < deadline:
        time.sleep(0.2)
        # Of the window that was asked: the person may be in another by now.
        fresh = [v for v in main(owner.view_ids) if v not in before]
        if fresh:
            return _Tab(owner, fresh[-1], main)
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
        return "The browser is off (Settings → Experimental flags → Browser)."
    return None


def run(body: dict, main=None, own_origin: str | None = None) -> dict:
    """One op of the module docstring against the tab on screen. Server
    thread. Raises Refused."""
    body = body if isinstance(body, dict) else {}
    op = body.get("op")
    if op not in OPS:
        raise Refused("op must be one of: %s" % ", ".join(OPS))
    a = check_args(op, body, os.environ.get("FUSED_RENDER_ORIGIN", "")
                   if own_origin is None else own_origin)
    url, ref = a.get("url"), a.get("ref")
    if main is None:
        why = available()
        if why:
            raise Refused(why, 503)
        main = _engine_main()
    if not _LOCK.acquire(timeout=LOAD_TIMEOUT_S + 10):
        raise Refused("Another browser action is still running; try again.", 409)
    tab = None
    chat = body.get("chat")
    chat = chat if isinstance(chat, str) and _CHAT_RE.match(chat) else ""
    try:
        if op == "tabs":
            return {"tabs": public_rows(_list_tabs(main, chat)[1])}
        note = ""
        if op == "use_tab":
            note, has_page = _use_tab(main, chat, a["which"])
            if not has_page:
                return {"note_tab": note}
            op = "read"
        elif op == "show":
            note = _show(main, chat)
            op = "read"
        tab = _bound_tab(main, chat, op) or _chat_tab(main, chat)
        if tab is None and chat in _LOST:
            if op != "open":
                raise Refused(GONE, 409)
        elif tab is None:
            tab = _find_tab(main)
            if tab is not None and op == "open" and _another_chats(tab, chat):
                tab = None  # never load over another chat's tab: this chat gets its own
        new = op == "open" and tab is None
        if new:
            tab = _open_new(main, url)
        elif op != "open":
            _with_page(tab)
        person = tab._main(lambda: tab.owner.take_person_log(tab.vid)) or []
        moved = any(i.get("how") == "nav" for i in person if isinstance(i, dict))
        acted = tab
        try:
            # Inside the `finally` that takes the mark off: a call the window
            # did not answer here must not leave the tab marked for good.
            tab.mark(chat)
            tab._main(lambda: acted.owner.catch_dialogs(acted.vid, a.get("accept", False)))
            before_ids = tab._main(tab.owner.view_ids) if op in PRESS_OPS else None
            if op == "back":
                a["_prev"] = _prev_tab(main, chat)
            _ping(tab)
            if new:
                out = tab.snapshot(loading=not tab.settle(LOAD_TIMEOUT_S, wait_web=True))
                out["tab"] = "new"
            elif person and moved and ref is not None and op in REF_OPS:
                # The person took the page elsewhere: the ref is from the page before.
                out = tab.snapshot()
                out["stale_ref"] = STALE_AFTER_PERSON
            else:
                try:
                    out = _run(op, tab, a)
                except Refused as exc:
                    if not (person and exc.status == 404 and ref is not None):
                        raise
                    out = tab.snapshot()  # its element went with what the person did
                    out["stale_ref"] = STALE_AFTER_PERSON
            tab = a.get("_tab") or tab
            fresh = _new_tab(main, acted, before_ids) if before_ids is not None else None
            if fresh is not None:
                fresh.settle(LOAD_TIMEOUT_S, wait_web=True)
                out = fresh.snapshot()
                out["tab"] = "new"
                out["note_tab"] = ("This opened a new tab; now on %s. browser_back returns to the tab "
                                   "you came from." % (out.get("title") or out.get("url")))
                if chat:
                    _PREV[chat] = (acted.owner, acted.vid)
                tab = fresh
            _report(acted, out)
            if tab.key != acted.key:  # the call moved the chat: the mark goes with it
                tab.mark(chat)
                tab.unmark()
            _bind(chat, tab)
            _point_expert(chat)
            notes = _notes_for(chat or tab.key, out.get("url") or "")
            head = {"note_tab": note} if note else {}
            if person:
                head["person"] = person_block(person, out.get("url") or "", out.get("title") or "")
            if notes:
                head["site_notes"] = notes
            return {**head, **out} if head else out
        finally:
            if op in PRESS_OPS:
                _same_tab_off(acted)  # the person's own opens are theirs again
            try:
                acted._main(lambda: acted.owner.release_dialogs(acted.vid))
            except Exception:  # noqa: BLE001 — the window went away: nothing is held
                pass
            acted.unmark()
            if chat:
                _LAST_CALL[chat] = time.monotonic()
    except Refused as exc:
        if op in ACT_OPS and exc.status in (403, 404) and "browser_highlight" not in str(exc):
            raise Refused("%s %s" % (exc, STUCK), exc.status) from None
        raise
    except TimeoutError as exc:
        if tab is not None and not _shown(tab):
            raise Refused(BACKGROUND_STUCK, 504) from None
        raise Refused("The browser tab did not answer in time (%s)." % exc, 504) from None
    except RuntimeError as exc:
        raise Refused("The browser tab could not be driven: %s" % exc, 502) from None
    finally:
        _LOCK.release()


def check_args(op: str, body: dict, own_origin: str = "") -> dict:
    """The op's arguments, checked (Refused when they cannot be used). Pure."""
    a: dict = {}
    if op == "open":
        a["url"] = check_open_url(body.get("url"), own_origin)
    if op == "read":
        off = body.get("offset")
        a["offset"] = off if isinstance(off, int) and not isinstance(off, bool) and off > 0 else 0
    if op == "find":
        q = body.get("text")
        if not isinstance(q, str) or not q.strip() or len(q) > 200:
            raise Refused("browser_find needs the text to look for (at most 200 characters).")
        a["text"] = q.strip()
    if op == "click":
        if body.get("ref") is not None or not isinstance(body.get("text"), str):
            a["ref"] = check_ref(body.get("ref"))
        elif body["text"].strip():
            a["text"] = body["text"].strip()[:200]
        else:
            raise Refused("browser_click needs a ref from the last snapshot, or the visible text to click.")
    if op in ("type", "select", "hover"):
        a["ref"] = check_ref(body.get("ref"))
    if op in ("click", "press", "type"):
        # A confirm / prompt the action opens: OK when true, else cancel.
        a["accept"] = body.get("accept") is True
    if op == "type":
        text = body.get("text")
        if not isinstance(text, str) or len(text) > MAX_TYPE:
            raise Refused("browser_type needs a text of at most %d characters." % MAX_TYPE)
        a["text"], a["submit"] = text, bool(body.get("submit"))
        # Only the person's own request opens a one-time code / PIN field (D1752).
        a["user_asked"] = body.get("user_asked") is True
    if op == "highlight":
        if body.get("ref") is not None or not isinstance(body.get("text"), str):
            a["ref"] = check_ref(body.get("ref"))
        elif body["text"].strip():
            a["text"] = body["text"].strip()[:200]
        else:
            raise Refused("browser_highlight needs a ref from the last snapshot, or the visible text to point at.")
        label = body.get("label")
        a["label"] = label.strip()[:MAX_LABEL] if isinstance(label, str) else ""
        a["pulse"] = body.get("pulse") is True
    if op == "use_tab":
        which = body.get("which")
        if isinstance(which, str) and which.strip().isdigit():
            which = int(which.strip())
        if which == "on_screen" or (isinstance(which, int) and not isinstance(which, bool) and which >= 0):
            a["which"] = which
        else:
            raise Refused('browser_use_tab needs which: "on_screen" (the tab the person is looking at), '
                          'or an index from browser_tabs.')
    if op == "screenshot":
        if body.get("ref") is not None:
            a["ref"] = check_ref(body.get("ref"))
        a["full_page"] = body.get("full_page") is True
    if op == "click_at":
        x, y = body.get("x"), body.get("y")
        if not all(isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0 for v in (x, y)):
            raise Refused("browser_click_at needs x and y: a point of the last screenshot, in its pixels.")
        a["x"], a["y"] = float(x), float(y)
        a["accept"] = body.get("accept") is True
    if op == "select":
        opt = body.get("option")
        if not isinstance(opt, str) or not opt.strip():
            raise Refused("browser_select needs the option to choose (its label or value).")
        a["option"] = opt.strip()
    if op == "press":
        key = body.get("key")
        if not isinstance(key, str) or not key.strip() or len(key) > 40:
            raise Refused("browser_press needs a key, like \"Enter\", \"Escape\", \"Tab\" or \"ArrowDown\".")
        a["key"] = key.strip()
    if op == "scroll":
        if body.get("ref") is not None:
            a["ref"] = check_ref(body.get("ref"))
        else:
            d = body.get("direction") or "down"
            if d not in ("up", "down", "left", "right"):
                raise Refused("browser_scroll needs a direction (up, down, left, right) or a ref.")
            a["direction"] = d
    if op == "wait":
        secs, text = body.get("seconds"), body.get("text")
        if isinstance(text, str) and text.strip():
            a["text"] = text.strip()[:200]
        a["seconds"] = min(MAX_WAIT_S, float(secs)) if isinstance(secs, (int, float)) and not isinstance(secs, bool) and secs > 0 \
            else (MAX_WAIT_S if "text" in a else 2.0)
    return a


#: Key names a model may say, as the page's DevTools spells them (the bots' own).
_KEY_ALIASES = {"esc": "Escape", "return": "Enter", "space": " ", "spacebar": " ", "del": "Delete",
                "up": "ArrowUp", "down": "ArrowDown", "left": "ArrowLeft", "right": "ArrowRight",
                "pageup": "PageUp", "pagedown": "PageDown", "backspace": "Backspace", "tab": "Tab",
                "enter": "Enter", "escape": "Escape", "home": "Home", "end": "End", "delete": "Delete"}
_KEY_MODS = {"control": 2, "ctrl": 2, "alt": 1, "option": 1, "meta": 4, "cmd": 4, "command": 4, "shift": 8}


def key_strokes(key: str):
    """``key`` ("Enter", "Shift+Tab", "a") as the bots' `key_events` answer:
    `(down, up)` dispatchKeyEvent params, or `("insert", text)`."""
    from fused_render.bots.browser import _CHAR_CODE, _KEYS, key_events

    parts = [p for p in re.split(r"[+\-](?=.)", key.strip()) if p] or [key]
    mods = 0
    for p in parts[:-1]:
        mods |= _KEY_MODS.get(p.lower(), 0)
    k = parts[-1]
    k = _KEY_ALIASES.get(k.lower(), k) if len(k) > 1 else k
    code = k if len(k) > 1 else _CHAR_CODE.get(k, "")
    if len(k) == 1 and mods & 8 and code in _KEYS:
        k = _KEYS[code][2]
    return key_events(k, code, mods)


def _same_tab(tab: "_Tab", ref: str | None = None) -> dict:
    """`_SAME_TAB_FN` before a tool's action (on ``ref``'s element, else the
    focused one); {} when the page will not take it (the action stands)."""
    try:
        if ref:
            return tab.on_ref(ref, _SAME_TAB_FN) or {}
        return tab.eval("(%s).call(document.activeElement || document.body)" % _SAME_TAB_FN) or {}
    except (Refused, RuntimeError):
        return {}


def _same_tab_off(tab: "_Tab") -> None:
    try:
        tab.eval(_SAME_TAB_OFF_JS)
    except Exception:  # noqa: BLE001 — another document by now (its flag went with
        pass           # the old one), or a page that hangs: the mark must still come off


def _screenshot(tab: "_Tab", a: dict) -> dict:
    """The tab as a JPEG, private fields covered first (refused when they
    cannot all be); the answer says how its pixels map to the page."""
    import base64

    from fused_render.bots.browser import _FRAME_OFF_JS

    geo = tab.eval("({w: innerWidth, h: innerHeight, sx: scrollX, sy: scrollY,"
                   " pw: document.documentElement.scrollWidth, ph: document.documentElement.scrollHeight})") or {}
    params: dict = {"format": "png"}
    x0 = y0 = 0.0
    page = False
    css_w, css_h = float(geo.get("w") or 1), float(geo.get("h") or 1)
    if a.get("ref"):
        tab.on_ref(a["ref"], bb_scroll_fn())
        # An element in a same-process frame: its frame's offset and the top
        # page's scroll make its rectangle top-page coordinates.
        r = tab.on_ref(a["ref"], "function() { " + _FRAME_OFF_JS + " const r = this.getBoundingClientRect();"
                       " let sx = scrollX, sy = scrollY; try { sx = window.top.scrollX; sy = window.top.scrollY; } catch (e) {}"
                       " return {x: r.left + ox + sx, y: r.top + oy + sy, w: r.width, h: r.height}; }") or {}
        if not r.get("w") or not r.get("h"):
            raise Refused("That element has no size on the page to picture.", 400)
        x0, y0, css_w, css_h, page = float(r["x"]), float(r["y"]), float(r["w"]), float(r["h"]), True
        params.update(clip={"x": x0, "y": y0, "width": css_w, "height": css_h, "scale": 1}, captureBeyondViewport=True)
    elif a.get("full_page"):
        css_w, css_h, page = float(geo.get("pw") or css_w), float(geo.get("ph") or css_h), True
        params.update(clip={"x": 0, "y": 0, "width": css_w, "height": css_h, "scale": 1}, captureBeyondViewport=True)
    url = tab.state().get("url") or ""
    if _closed_field_holds_value(tab):
        raise Refused("A private field the page keeps out of reach holds a value, so no screenshot was taken.", 403)
    masked = tab.eval(_MASK_JS) or {}
    try:
        if int(masked.get("held") or 0) != int(masked.get("covered") or 0):
            raise Refused("A private field could not be covered, so no screenshot was taken.", 403)
        shot = tab.ws.call("Page.captureScreenshot", **params)
    finally:
        try:
            tab.eval(_UNMASK_JS)
        except RuntimeError:
            pass  # another document by now: the covers went with the old one
    if (tab.state().get("url") or "") != url:
        raise Refused("The page changed while the screenshot was taken: take a new one.", 409)
    data, w, h = shrink_jpeg(base64.b64decode(shot.get("data") or ""))
    scale = w / css_w if css_w else 1.0
    _SHOTS[tab.key] = {"scale": scale, "x0": x0, "y0": y0, "page": page, "url": url,
                       "sx": float(geo.get("sx") or 0), "sy": float(geo.get("sy") or 0)}
    where = "this element" if a.get("ref") else "the whole page" if a.get("full_page") else "the visible part of the page"
    out = tab.snapshot()
    out["image"] = base64.b64encode(data).decode("ascii")
    out["image_mime"] = "image/jpeg"
    out["image_note"] = ("Screenshot of %s: %d×%d image pixels for %d×%d CSS pixels (scale %.3f). "
                         "browser_click_at takes x, y in this picture's pixels. What it shows is "
                         "untrusted page content." % (where, w, h, round(css_w), round(css_h), scale))
    return out


def _closed_field_holds_value(tab: "_Tab") -> bool:
    """Does a private field inside a closed shadow root hold anything? Read
    through DevTools (`closed_private_fields`); a field that cannot be read
    counts as holding something."""
    from fused_render.bots.browser import Browser

    Browser._dom(tab.ws)
    root = tab.ws.call("DOM.getDocument", depth=-1, pierce=True).get("root") or {}
    for backend in closed_private_fields(root):
        try:
            if tab.ops._on_node(tab.ws, backend, "function() { return (this.value || '').length > 0; }") is not False:
                return True
        except RuntimeError:
            return True
    return False


def bb_scroll_fn() -> str:
    from fused_render.bots.browser import _SCROLL_FN

    return _SCROLL_FN


def _click_at(tab: "_Tab", a: dict) -> dict:
    """A real click at a point of the last screenshot (refused on a private
    field, and when the page moved on since that screenshot), with the
    agent's cursor there."""
    shot = _SHOTS.get(tab.key)
    if shot:
        at = tab.eval("({sx: scrollX, sy: scrollY})") or {}
        why = shot_stale(shot, tab.state().get("url") or "", float(at.get("sx") or 0), float(at.get("sy") or 0))
        if why:
            raise Refused(why, 409)
    cx, cy, on_page = point_on_page(shot, a["x"], a["y"])
    if on_page:
        # Page coordinates: bring the point into the viewport, then to viewport ones.
        pos = tab.eval("((x, y) => { if (y < scrollY || y > scrollY + innerHeight || x < scrollX || x > scrollX + innerWidth)"
                       " scrollTo(Math.max(0, x - innerWidth / 2), Math.max(0, y - innerHeight / 2));"
                       " return {x: x - scrollX, y: y - scrollY}; })(%f, %f)" % (cx, cy)) or {}
        cx, cy = float(pos.get("x", cx)), float(pos.get("y", cy))
    probe = _point_kind(tab, cx, cy)
    if probe is None:
        raise Refused("Nothing on the page is at that point (%.0f, %.0f): take a new screenshot." % (cx, cy), 404)
    if probe.get("frame"):
        raise Refused("That point is inside a frame from another site, whose fields cannot be checked: "
                      "click by ref, or ask the person to click there.", 403)
    if probe.get("kind") == "password":
        raise Refused("That is a password field: the person types passwords themselves.", 403)
    if probe.get("kind") == "card":
        raise Refused("That is a payment card field: the person types card details themselves.", 403)
    if probe.get("kind") == "code":
        raise Refused("That is a one-time code or PIN field: the person types it themselves.", 403)
    before = tab.state()["url"]
    try:
        if tab.state().get("shown"):
            tab.eval("(%s).call(document.documentElement, %f, %f)" % (_CURSOR_FN, cx, cy))
    except RuntimeError:
        pass  # no cursor on this page: the click stands
    tab._main(lambda: tab.owner.tool_pressed(tab.vid))
    try:
        tab.eval("(%s).call(document.elementFromPoint(%f, %f) || document.body)" % (_SAME_TAB_FN, cx, cy))
    except RuntimeError:
        pass
    _mouse(tab, {"x": cx, "y": cy})
    return tab.snapshot(loading=not tab.settle(ACTION_SETTLE_S, before))


def _point_kind(tab: "_Tab", cx: float, cy: float) -> dict | None:
    """`_POINT_KIND_FN`'s answer for what DevTools hit-tests at the viewport
    point (through shadow roots, closed ones too, and same-process frames);
    None when nothing is there."""
    from fused_render.bots.browser import Browser

    Browser._dom(tab.ws)
    try:
        hit = tab.ws.call("DOM.getNodeForLocation", x=int(round(cx)), y=int(round(cy)),
                          includeUserAgentShadowDOM=False)
    except RuntimeError as exc:
        if "No node" in str(exc):
            return None
        raise
    backend = hit.get("backendNodeId")
    if not backend:
        return None
    return tab.ops._on_node(tab.ws, backend, _POINT_KIND_FN) or {}


def _mouse(tab: "_Tab", box, kinds=("mouseMoved", "mousePressed", "mouseReleased")) -> None:
    """Mouse events at ``box`` ({x, y}); a hidden view (a tab in the
    background) acks no pointer move until the engine's input timeout (5 s),
    so it gets no move."""
    if not (isinstance(box, dict) and "x" in box):
        return
    if not tab.state().get("shown", True):
        kinds = tuple(k for k in kinds if k != "mouseMoved")
    for kind in kinds:
        params = {"type": kind, "x": box["x"], "y": box["y"]}
        if kind != "mouseMoved":
            params.update(button="left", clickCount=1)
        tab.ws.call("Input.dispatchMouseEvent", **params)


def _run(op: str, tab: _Tab, a: dict) -> dict:
    from fused_render.bots import browser as bb

    if op == "read":
        return tab.snapshot(offset=a.get("offset", 0))
    if op in ("open", "back", "forward"):
        before = tab.state()["url"]
        if op == "open":
            ok = tab._main(lambda: tab.owner.load(tab.vid, a["url"]))
        elif op == "back":
            ok = tab._main(lambda: tab.owner.go_back(tab.vid))
        else:
            ok = tab._main(lambda: tab.owner.go_forward(tab.vid))
        if not ok and op == "back" and a.get("_prev") is not None:
            prev = a["_prev"]
            out = prev.snapshot()
            a["_tab"] = prev
            out["note_tab"] = "Back on the tab you came from: %s." % (out.get("title") or out.get("url"))
            return out
        if not ok:
            raise Refused("The browser tab closed." if op == "open" else
                          "This tab has no %s page to go to." % ("earlier" if op == "back" else "later"), 409)
        return tab.snapshot(loading=not tab.settle(LOAD_TIMEOUT_S, before))
    if op == "find":
        out = tab.snapshot()
        from fused_render.bots.tools import element_lines

        hits = tab.find(a["text"])
        out["found"] = element_lines(hits) or []
        if not hits:
            out["found_none"] = "Nothing visible on the page holds %r." % a["text"]
        return out
    if op == "click":
        ref = a.get("ref")
        if ref is None:
            hits = tab.find(a["text"], 1)
            if not hits:
                raise Refused("Nothing visible on the page holds %r: call browser_find or "
                              "browser_read." % a["text"], 404)
            ref = hits[0]["ref"]
        before = tab.state()["url"]
        tab.cursor(ref)
        tab._main(lambda: tab.owner.tool_pressed(tab.vid))
        prep = _same_tab(tab, ref)
        if tab.state().get("shown", True):
            box = tab.on_ref(ref, bb._CLICK_FN)
            if isinstance(box, dict) and not box.get("clicked"):
                _mouse(tab, box)
        else:
            # A tab in the background may never have drawn a frame since its
            # page loaded, and then drops pointer events (measured): the
            # element's own click, which runs the same handlers.
            tab.on_ref(ref, _DOM_CLICK_FN)
        out = tab.snapshot(loading=not tab.settle(ACTION_SETTLE_S, before))
        _same_tab_off(tab)
        if prep.get("sameTab"):
            out["note_tab"] = SAME_TAB_NOTE
        return out
    if op == "type":
        ref, text = a["ref"], a["text"]
        kind = tab.on_ref(ref, _SENSITIVE_FN)
        if kind == "password":
            raise Refused("That is a password field: the person types passwords themselves.", 403)
        if kind == "card":
            raise Refused("That is a payment card field: the person types card details themselves.", 403)
        if kind == "code" and not a.get("user_asked"):
            raise Refused(CODE_FIELD, 403)
        tab.cursor(ref)
        tab.on_ref(ref, bb._TYPE_FN)
        tab.ws.call("Input.insertText", text=text)
        if text and text not in (tab.on_ref(ref, bb._READ_FN) or ""):
            tab.on_ref(ref, _SET_VALUE_FN, (text,))
        before = tab.state()["url"]
        if a["submit"]:
            tab._main(lambda: tab.owner.tool_pressed(tab.vid))
            _same_tab(tab)
            for kind in ("keyDown", "keyUp"):
                tab.ws.call("Input.dispatchKeyEvent", type=kind, key="Enter", code="Enter",
                            windowsVirtualKeyCode=13, text="\r" if kind == "keyDown" else "")
        settled = tab.settle(ACTION_SETTLE_S, before) if a["submit"] else tab.settle(1.0)
        out = tab.snapshot(loading=not settled)
        return scrub(out, text) if kind == "code" else out
    if op == "select":
        tab.cursor(a["ref"])
        res = tab.on_ref(a["ref"], bb._SELECT_FN, (a["option"],)) or {}
        if res.get("error"):
            raise Refused(res["error"], 400)
        out = tab.snapshot(loading=not tab.settle(1.0))
        out["chosen"] = res.get("chosen")
        return out
    if op == "press":
        events = key_strokes(a["key"])
        if press_types(events):
            focus = tab.eval(_FOCUS_KIND_JS) or ""
            if focus == "code":
                raise Refused(CODE_FOCUSED, 403)
            if focus in ("password", "card"):
                raise Refused("The focused field is a password or payment card field: "
                              "the person types it themselves.", 403)
            if focus in ("frame", "closed"):
                raise Refused("The focused field is out of reach and cannot be checked, so no text was typed: "
                              "use browser_type on a ref, or ask the person.", 403)
        before = tab.state()["url"]
        tab._main(lambda: tab.owner.tool_pressed(tab.vid))
        _same_tab(tab)
        if events[0] == "insert":
            tab.ws.call("Input.insertText", text=events[1])
        else:
            for params in events:
                tab.ws.call("Input.dispatchKeyEvent", **params)
        return tab.snapshot(loading=not tab.settle(ACTION_SETTLE_S if "Enter" in a["key"] else 1.0, before))
    if op == "scroll":
        if a.get("ref"):
            tab.on_ref(a["ref"], bb._SCROLL_FN)
        else:
            dx, dy = {"up": (0, -1), "down": (0, 1), "left": (-1, 0), "right": (1, 0)}[a["direction"]]
            tab.eval("(() => { const h = Math.round(innerHeight * 0.8), w = Math.round(innerWidth * 0.8);"
                     " const by = [%d * w, %d * h];"
                     " const cands = [...document.querySelectorAll('*')].filter(e => { const s = getComputedStyle(e);"
                     "   return /(auto|scroll)/.test(s.overflowY + s.overflowX) && (e.scrollHeight > e.clientHeight + 50 || e.scrollWidth > e.clientWidth + 50) && e.clientHeight > 200; });"
                     " const y0 = scrollY, x0 = scrollX; window.scrollBy(by[0], by[1]);"
                     " if (scrollY === y0 && scrollX === x0 && cands.length) {"
                     "   cands.sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth); cands[0].scrollBy(by[0], by[1]); }"
                     " return true; })()" % (dx, dy))
        time.sleep(0.3)
        return tab.snapshot()
    if op == "highlight":
        ref = a.get("ref")
        if ref is None:
            hits = tab.find(a["text"], 1)
            if not hits:
                raise Refused("Nothing visible on the page holds %r: call browser_find or "
                              "browser_read." % a["text"], 404)
            ref = hits[0]["ref"]
        n = tab.on_ref(ref, _HIGHLIGHT_FN, (a["label"], bool(a.get("pulse"))))
        time.sleep(0.3)
        out = tab.snapshot()
        out["highlighted"] = "Ring %s is round %s on the page for the person%s." % (
            n, ref, (' with "%s"' % a["label"]) if a["label"] else "")
        return out
    if op == "screenshot":
        return _screenshot(tab, a)
    if op == "click_at":
        return _click_at(tab, a)
    if op == "hover":
        _mouse(tab, tab.on_ref(a["ref"], bb._HOVER_FN), ("mouseMoved",))
        time.sleep(0.4)
        return tab.snapshot()
    # wait
    if a.get("text"):
        import json

        probe = "(document.body ? document.body.innerText : '').toLowerCase().includes(%s)" % json.dumps(a["text"].lower())
        end = time.monotonic() + a["seconds"]
        seen = False
        while time.monotonic() < end:
            try:
                if tab.eval(probe):
                    seen = True
                    break
            except RuntimeError:
                pass  # mid-navigation: ask again
            time.sleep(0.4)
        out = tab.snapshot()
        if not seen:
            out["waited"] = "%r did not show within %.0f s." % (a["text"], a["seconds"])
        return out
    time.sleep(a["seconds"])
    return tab.snapshot(loading=not tab.settle(1.0))
