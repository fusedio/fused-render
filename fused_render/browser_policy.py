"""Browser tabs (SPEC §58): the pure half of the native side.

With the ``browser_tabs_enabled`` preference on, a workspace host window
(SPEC §56) of the macOS app shows WEB PAGES as tabs. A browser tab
is an ordinary tab frame on the shell page ``/browser?url=…``; that page draws
a toolbar and an empty box, and the native side lays a second Chromium view
exactly over the box (`browser_views.py`). An iframe cannot do this job: most
sites refuse to be framed, and a framed site never gets its sign-in cookies.

This module holds everything about that which needs no AppKit, so it runs
under pytest on every platform:

- the page ↔ native PROTOCOL: what the host document may ask for
  (`parse_message`) and how the native side answers (`event_script`);
- the POLICY of a web view: which navigations it may make (`nav_action`),
  which right-click items it keeps (`context_menu_title`), what a permission
  prompt says (`permission_question`), the user-agent's Chrome token
  (`user_agent_product`);
- the GEOMETRY: the host sends rectangles in its own CSS pixels, the view
  wants points in its window (`view_frame`, `local_holes`).

WHO IS TRUSTED. Only the window's own top document — the shell — may drive
views, and only over `HANDLER_NAME` (the framework drops a script message
from any other frame). A web page shown in a view is never trusted: the same
handler name exists in its JavaScript world too (the engine installs the
shims in every page), so its messages reach `web_page_message`, which reads
exactly one thing, the address of the page's icon. Every string that comes
back from a web page (URL, title, icon) is data: length-capped here and
JSON-encoded on its way into the host document.
"""
from __future__ import annotations

import base64
import binascii
import json
import math
import re
from urllib.parse import urlsplit

from fused_render import browser_caps

#: `window.webkit.messageHandlers.<name>` — the page → native channel — and
#: the event the native side dispatches on the host's top document (frontend
#: platform/lib/browser-native.ts; tests/test_browser_policy.py pins both).
HANDLER_NAME = "fusedBrowser"
NATIVE_EVENT = "fused:browser-native"
PROTOCOL_VERSION = 1

MAX_BODY = 256 * 1024
MAX_URL = 16 * 1024
MAX_TITLE = 512
MAX_VIEWS = 256
MAX_HOLES = 64
MAX_KEYS = 32
#: A view's picture (`shot`), as base64: a full-screen slot at 2x is a few
#: MB of PNG; past this the page stays live rather than haul it across.
MAX_SHOT = 32 * 1024 * 1024
#: The `n` of a `shot`: a counter the page keeps.
MAX_SEQ = 2 ** 31 - 1
#: What a `pick` may say of one element (BT-13): the page being picked from is
#: untrusted, so the answer is cut to these before it leaves native.
MAX_PICK_ID = 256
MAX_PICK_PATH = 2048
MAX_PICK_TEXT = 80
MAX_PICK_COORD = 1_000_000
_PNG = b"\x89PNG\r\n\x1a\n"
#: Standard base64 (with whole quads, checked apart): the charset is checked
#: over the whole picture, but only its head is decoded (the PNG signature).
_B64 = re.compile(r"[A-Za-z0-9+/]+={0,2}")

_ID = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
#: Ids the NATIVE side makes (a popup's view, `p1`, `p2` …). The host only
#: ever adopts one that still exists: a `sync` naming one that is gone (the
#: popup closed before its tab was ready) makes no view.
_NATIVE_ID = re.compile(r"^p[0-9]{1,12}$")
_NAV = ("load", "back", "forward", "reload", "stop", "zoom_in", "zoom_out")
#: A browser profile's id (D1741 / SPEC BT-15; `chromium.PROFILE_ID_RE`).
#: The page names a profile, never a path: the native side resolves it.
_PROFILE_ID = re.compile(r"bp_[0-9a-f]{12}")


def is_profile_id(value) -> bool:
    return isinstance(value, str) and bool(_PROFILE_ID.fullmatch(value))


# ---- urls ---------------------------------------------------------------------

def is_web_url(url) -> bool:
    """An http(s) URL with a host, short enough and free of control
    characters: the only thing a view is ever asked to load and the only
    thing handed to the default browser."""
    if not isinstance(url, str) or not url or len(url) > MAX_URL:
        return False
    if any(ord(c) <= 0x20 or ord(c) == 0x7F for c in url):
        return False
    try:
        parts = urlsplit(url)
        return parts.scheme.lower() in ("http", "https") and bool(parts.hostname)
    except ValueError:
        return False


def scheme_of(url) -> str:
    if not isinstance(url, str):
        return ""
    try:
        return (urlsplit(url).scheme or "").lower()
    except ValueError:
        return ""


def host_of(url) -> str:
    """The host a prompt names ("github.com wants to …"), "" when unknown."""
    if not isinstance(url, str):
        return ""
    try:
        return (urlsplit(url).hostname or "").lower()
    except ValueError:
        return ""


def origin_key(url) -> str:
    """The origin an answer is remembered for: scheme, host and port
    (`http://localhost:3000` and `http://localhost:5173` are two sites),
    "" when ``url`` is no web address."""
    if not is_web_url(url):
        return ""
    try:
        parts = urlsplit(url)
        port = parts.port or (443 if parts.scheme.lower() == "https" else 80)
        return f"{parts.scheme.lower()}://{(parts.hostname or '').lower()}:{port}"
    except ValueError:
        return ""


def is_native_id(vid) -> bool:
    return isinstance(vid, str) and bool(_NATIVE_ID.match(vid))


# ---- page → native --------------------------------------------------------------

def _num(value) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        value = float(value)
    except OverflowError:  # an integer too long for a float
        return None
    return value if math.isfinite(value) and abs(value) < 1e7 else None


def _rect(raw) -> tuple[float, float, float, float] | None:
    if not isinstance(raw, (list, tuple)) or len(raw) != 4:
        return None
    vals = [_num(v) for v in raw]
    if any(v is None for v in vals):
        return None
    x, y, w, h = vals
    return (x, y, w, h) if w >= 1 and h >= 1 else None


def _hole(raw) -> tuple[float, float, float, float, float] | None:
    if not isinstance(raw, (list, tuple)) or len(raw) not in (4, 5):
        return None
    vals = [_num(v) for v in raw]
    if any(v is None for v in vals):
        return None
    x, y, w, h = vals[:4]
    r = vals[4] if len(vals) == 5 else 0.0
    if w <= 0 or h <= 0:
        return None
    return (x, y, w, h, max(0.0, r))


def _dim(raw) -> tuple[float, float, float, float] | None:
    if not isinstance(raw, (list, tuple)) or len(raw) != 4:
        return None
    vals = [_num(v) for v in raw]
    if any(v is None for v in vals):
        return None
    r, g, b, a = vals
    if a <= 0:
        return None
    clamp = lambda v: min(255.0, max(0.0, v))  # noqa: E731
    return (clamp(r), clamp(g), clamp(b), min(1.0, a))


#: A chat's session id as a tab's sync and a drive event name it (D1745).
_CHAT_ID = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")


def _view(raw) -> dict | None:
    if not isinstance(raw, dict):
        return None
    vid = raw.get("id")
    if not isinstance(vid, str) or not _ID.match(vid):
        return None
    url = raw.get("url")
    # The view's browser profile (D1741): absent / null = the default one.
    # Anything else that is not an id drops the view whole — a tab is
    # never put in another profile's store than the one it named.
    profile = raw.get("profile")
    if profile is not None and not is_profile_id(profile):
        return None
    holes = raw.get("holes")
    parsed = [h for h in (_hole(x) for x in holes[:MAX_HOLES * 2])
              if h is not None] if isinstance(holes, list) else []
    return {
        "id": vid,
        # Anything but an http(s) address makes an EMPTY view: a page is never
        # loaded from a `javascript:`, `file:` or `data:` url.
        "url": url if is_web_url(url) else None,
        "rect": _rect(raw.get("rect")),
        "holes": parsed[:MAX_HOLES],
        # More holes than the cap: the host's own UI must never end up under
        # the web page, so the view takes no pointer at all rather than a
        # partial list.
        "block": raw.get("block") is True or len(parsed) > MAX_HOLES,
        "dim": _dim(raw.get("dim")),
        "profile": profile,
        # The chat the tab carries (`chat=`): its browser tools act here (D1745).
        "chat": raw.get("chat") if isinstance(raw.get("chat"), str) and _CHAT_ID.match(raw.get("chat")) else None,
    }


def parse_message(body) -> dict | None:
    """One message of the host document on `HANDLER_NAME`, validated and
    normalized — or None for anything malformed, which is dropped whole.

    ``hello`` (this document is a workspace host with browser tabs on, with
    the key combos it wants back, `combo_of`), ``bye`` (it is not), ``sync``
    (every view it wants and where), ``nav``, ``focus``, ``external``,
    ``devtools``, ``shot`` (a picture of one view, `shot_event`), ``pick`` (the
    element of one view at a point, `pick_event`) and ``key`` (its answer to a
    forwarded key press)."""
    if not isinstance(body, str) or len(body) > MAX_BODY:
        return None
    try:
        msg = json.loads(body)
    except ValueError:
        return None
    if not isinstance(msg, dict):
        return None
    op = msg.get("op")
    if op == "hello":
        keys = msg.get("keys")
        keys = [k for k in keys if forwardable(k)] if isinstance(keys, list) else []
        return {"op": "hello", "keys": tuple(keys[:MAX_KEYS])}
    if op == "bye":
        return {"op": "bye"}
    if op == "sync":
        views = msg.get("views")
        if not isinstance(views, list):
            return None
        out, seen = [], set()
        for raw in views[:MAX_VIEWS]:
            view = _view(raw)
            if view is None or view["id"] in seen:
                continue
            seen.add(view["id"])
            out.append(view)
        dpr = _num(msg.get("dpr"))
        # The shown browser tab's view, even while something stands in for
        # it (D1745): one of `views`, else None.
        front = msg.get("front")
        front = front if isinstance(front, str) and front in seen else None
        return {"op": "sync", "dpr": dpr if dpr and dpr > 0 else None, "views": out,
                "front": front}
    if op == "nav":
        vid, do = msg.get("id"), msg.get("do")
        if not isinstance(vid, str) or not _ID.match(vid) or do not in _NAV:
            return None
        url = msg.get("url")
        if do == "load" and not is_web_url(url):
            return None
        return {"op": "nav", "id": vid, "do": do, "url": url if do == "load" else None}
    if op == "focus":
        vid = msg.get("id")
        if vid is not None and (not isinstance(vid, str) or not _ID.match(vid)):
            return None
        return {"op": "focus", "id": vid}
    if op == "external":
        url = msg.get("url")
        return {"op": "external", "url": url} if is_web_url(url) else None
    if op == "devtools":
        vid = msg.get("id")
        if not isinstance(vid, str) or not _ID.match(vid):
            return None
        return {"op": "devtools", "id": vid}
    if op == "shot":
        vid, n = msg.get("id"), msg.get("n")
        if not isinstance(vid, str) or not _ID.match(vid):
            return None
        if isinstance(n, bool) or not isinstance(n, int) or not 0 <= n <= MAX_SEQ:
            return None
        return {"op": "shot", "id": vid, "n": n}
    if op == "pick":
        vid, n = msg.get("id"), msg.get("n")
        if not isinstance(vid, str) or not _ID.match(vid):
            return None
        if isinstance(n, bool) or not isinstance(n, int) or not 0 <= n <= MAX_SEQ:
            return None
        x, y, w = _num(msg.get("x")), _num(msg.get("y")), _num(msg.get("w"))
        if x is None or y is None or w is None:
            return None
        if not (0 <= x <= MAX_PICK_COORD and 0 <= y <= MAX_PICK_COORD and 0 < w <= MAX_PICK_COORD):
            return None
        return {"op": "pick", "id": vid, "n": n, "x": x, "y": y, "w": w}
    if op == "listen":
        # The tab bar's Listen switch (D1781 / SPEC BT-26).
        vid = msg.get("id")
        if not isinstance(vid, str) or not _ID.match(vid):
            return None
        return {"op": "listen", "id": vid, "on": msg.get("on") is True}
    if op == "perm":
        # The bar's site permissions control (D1788 / SPEC BT-31): read the
        # tab's site's answers, change one kind, or forget them all.
        vid, do = msg.get("id"), msg.get("do")
        if not isinstance(vid, str) or not _ID.match(vid) or do not in ("get", "set", "reset"):
            return None
        if do == "set":
            kind, state = msg.get("kind"), msg.get("state")
            if kind not in SITE_PERMISSION_KINDS or state not in ("allow", "ask", "block"):
                return None
            return {"op": "perm", "id": vid, "do": "set", "kind": kind, "state": state}
        return {"op": "perm", "id": vid, "do": do}
    if op == "key":
        n = msg.get("n")
        if isinstance(n, bool) or not isinstance(n, int):
            return None
        return {"op": "key", "n": n, "handled": msg.get("handled") is True}
    return None


# ---- native → page ----------------------------------------------------------------

def shot_event(vid: str, n: int, result_json, error) -> dict:
    """The answer to a `shot`: the view's picture as a PNG data URL — or
    ``data`` None when there is none (the call failed, an engine without
    DevTools, a picture too big, anything but a PNG). ``result_json`` is
    DevTools' `Page.captureScreenshot` answer as it came. The page shows the
    picture in place of the view while a comment round is on (D1708)."""
    out = {"type": "shot", "id": vid, "n": n, "data": None}
    if error is not None or not isinstance(result_json, str) or len(result_json) > MAX_SHOT + 1024:
        return out
    try:
        data = json.loads(result_json).get("data")
    except (ValueError, AttributeError):
        return out
    if not isinstance(data, str) or not data or len(data) > MAX_SHOT:
        return out
    # Charset over the whole string; only the head is decoded (16 chars =
    # 12 bytes ⊇ the 8-byte signature): never megabytes on the main thread.
    if len(data) % 4 or not _B64.fullmatch(data):
        return out
    try:
        if not base64.b64decode(data[:16], validate=True).startswith(_PNG):
            return out
    except (binascii.Error, ValueError):
        return out
    out["data"] = "data:image/png;base64," + data
    return out


#: The script a `pick` runs in the page's top frame: the element under the
#: point (``x``, ``y`` in the view's own pixels, ``w`` the view's width in
#: them, so a zoomed page maps back to CSS pixels) as a JSON string, or the
#: string "null" when the point is on the page itself. ``path`` is the
#: `tag:nth-of-type(n)` chain from <body> the annotation code writes
#: (frontend ann/geometry `pathOf`); ``rect`` is the box in the view's pixels.
_PICK_JS = r"""(function (x, y, w) {
  try {
    var k = w > 0 && window.innerWidth > 0 ? window.innerWidth / w : 1;
    var el = document.elementFromPoint(x * k, y * k);
    if (!el || el === document.body || el === document.documentElement) return "null";
    var segs = [], node = el;
    while (node && node !== document.body && node.nodeType === 1) {
      var n = 1, sib = node.previousElementSibling;
      while (sib) { if (sib.tagName === node.tagName) n++; sib = sib.previousElementSibling; }
      segs.unshift(node.tagName.toLowerCase() + ":nth-of-type(" + n + ")");
      node = node.parentElement;
    }
    var r = el.getBoundingClientRect();
    return JSON.stringify({
      id: el.id || "",
      path: node === document.body ? segs.join(">") : "",
      tag: el.tagName.toLowerCase(),
      text: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80),
      rect: [r.left / k, r.top / k, r.width / k, r.height / k]
    });
  } catch (e) { return "null"; }
})(%s, %s, %s)"""


# The pick answers Element mode over a tab's picture (D1763).
def pick_script(x: float, y: float, w: float) -> str:
    """The JavaScript of a `pick` (`_PICK_JS`) for these numbers."""
    return _PICK_JS % (json.dumps(float(x)), json.dumps(float(y)), json.dumps(float(w)))


def devtools_value(result_json) -> str | None:
    """The string a DevTools `Runtime.evaluate` (``returnByValue``) answered
    with, or None for an error, an exception or anything but a string."""
    if not isinstance(result_json, str) or len(result_json) > 64 * 1024:
        return None
    try:
        out = json.loads(result_json)
        result = out.get("result")
        if out.get("exceptionDetails") is not None or not isinstance(result, dict):
            return None
        value = result.get("value")
    except (ValueError, AttributeError):
        return None
    return value if isinstance(value, str) else None


def _pick_str(value, limit: int) -> str | None:
    return value[:limit] if isinstance(value, str) else None


def pick_event(vid: str, n: int, value) -> dict:
    """The answer to a `pick`: ``el`` is the element at the point
    (``id`` and ``path`` as `pathOf` writes them — one of them non-empty —
    ``tag``, ``text`` and ``rect`` [left, top, width, height] in the view's
    pixels), or None when there is none (the point is on the page itself, the
    call failed, or the answer is not what `_PICK_JS` writes). ``value`` is
    the script's string. The page it came from is untrusted: every field is
    checked and cut to length here."""
    out = {"type": "pick", "id": vid, "n": n, "el": None}
    if not isinstance(value, str) or len(value) > 16 * 1024:
        return out
    try:
        raw = json.loads(value)
    except ValueError:
        return out
    if not isinstance(raw, dict):
        return out
    ident = _pick_str(raw.get("id"), MAX_PICK_ID)
    path = _pick_str(raw.get("path"), MAX_PICK_PATH)
    tag = _pick_str(raw.get("tag"), 32)
    text = _pick_str(raw.get("text"), MAX_PICK_TEXT)
    rect = raw.get("rect")
    if not (ident or path) or not tag or text is None:
        return out
    if not (isinstance(rect, list) and len(rect) == 4):
        return out
    nums = [_num(v) for v in rect]
    if any(v is None or abs(v) > MAX_PICK_COORD for v in nums):
        return out
    out["el"] = {"id": ident or "", "path": path or "", "tag": tag, "text": text,
                 "rect": nums}
    return out


def event_script(detail: dict) -> str:
    """The JavaScript that hands ``detail`` to the host's top document as a
    `NATIVE_EVENT`. ``json.dumps`` escapes every non-ASCII character and
    every quote, so a web page's title or URL cannot break out of the
    literal; the host reads the result as data."""
    return "window.dispatchEvent(new CustomEvent(%s,{detail:%s}));" % (
        json.dumps(NATIVE_EVENT), json.dumps(detail))


def _text(value, limit: int) -> str:
    return value[:limit] if isinstance(value, str) else ""


def state_event(vid: str, url, title, loading, back, forward) -> dict:
    return {"type": "state", "id": vid, "url": _text(url, MAX_URL),
            "title": _text(title, MAX_TITLE), "loading": bool(loading),
            "back": bool(back), "forward": bool(forward)}


def hello_event(profiles: bool, pick: bool = False, caps: dict | None = None) -> dict:
    """The answer to the host's `hello`. ``profiles``: this engine keeps each
    browser profile's cookies apart (D1741 / SPEC BT-15); False = every tab
    shares the global store whatever profile it names. ``pick``: this engine
    answers a `pick` (SPEC BT-13); False = a comment round on a tab's picture
    makes only spots. ``caps``: what this host can do (`browser_caps`, D1810 /
    SPEC BT-36); the UI draws only that, and one not said is False."""
    return {"type": "hello", "v": PROTOCOL_VERSION, "profiles": bool(profiles),
            "pick": bool(pick), "caps": browser_caps.clean(caps)}


def open_event(url, view: str | None, source: str | None, profile: str | None = None,
               fresh: bool = False) -> dict:
    """Open a NEW browser tab: on ``url`` (None only with a ``view``: a popup
    that starts blank), in the native view ``view`` when one was already made
    for it, asked for by web view ``source`` (None: by the app's own page),
    in browser profile ``profile`` — the source view's, so a link opened from
    a web page lands in the same profile (None: the default one). ``fresh``:
    always a new tab, never another tab already on that address (the chat's
    browser tools make their own tab, D1745)."""
    out = {"type": "open", "url": url if is_web_url(url) else None, "view": view, "from": source,
           "profile": profile if is_profile_id(profile) else None}
    if fresh:
        out["fresh"] = True
    return out


def drive_event(vid: str, on: bool, chat: str | None = None) -> dict:
    """The chat's browser tools are driving view ``vid`` (``on``), or have let
    go; ``chat``: the session driving it, whose Stop the tab's bar offers and
    whose turn keeps the mark on (D1745)."""
    return {"type": "drive", "id": vid, "on": bool(on),
            "chat": chat if isinstance(chat, str) and _CHAT_ID.match(chat) else None}


LISTEN_STATES = ("off", "starting", "listening", "error")
#: The call's captions for the live view (D1787): no adapter for the site,
#: captions off, on, giving lines, or used as the transcript.
LISTEN_CAPTIONS = ("none", "off", "on", "lines", "used")


def listen_event(vid: str, state: str, detail=None, site=None) -> dict:
    """View ``vid``'s Listen switch (D1781 / SPEC BT-26): ``state`` one of
    LISTEN_STATES, ``detail`` one plain line for the bar (a permission to
    give, an error and its fix), ``site`` the site it listens to."""
    return {"type": "listen", "id": vid, "state": state if state in LISTEN_STATES else "off",
            "detail": _text(detail, 200) if detail else None, "site": _text(site, 200) if site else None}


def listen_live_event(vid: str, pic: dict) -> dict:
    """View ``vid``'s live listening picture (D1786, `browser_listen.Session.live`):
    both channels' levels (0..1), whether each was ever heard, the last lines
    (who, text, final), when it started. Checked and capped here."""
    def level(v) -> float:
        return round(min(1.0, max(0.0, float(v))), 2) if isinstance(v, (int, float)) and not isinstance(v, bool) else 0.0

    lines = []
    for ln in (pic.get("lines") or [])[:3]:
        if isinstance(ln, dict) and ln.get("who") in ("Others", "You") and isinstance(ln.get("text"), str):
            line = {"who": ln["who"], "text": _text(ln["text"], 200), "final": ln.get("final") is True}
            if isinstance(ln.get("speaker"), str) and ln["speaker"].strip():
                line["speaker"] = _text(ln["speaker"], 60)   # named by the call's captions (D1787)
            lines.append(line)
    since = pic.get("since")
    sources = pic.get("sources")

    def count(v) -> int:
        return int(v) if isinstance(v, int) and not isinstance(v, bool) and 0 <= v < 1000 else 0

    # The capture's few facts for the view's Details (D1787): no audio, no words.
    d = pic.get("diag") if isinstance(pic.get("diag"), dict) else {}
    diag = {"streams": count(d.get("streams")),
            "arriving": d.get("arriving") if isinstance(d.get("arriving"), bool) else None,
            "captured": d.get("captured") is True,
            "way": _text(d.get("way"), 40) if isinstance(d.get("way"), str) else "",
            "voices": count(d.get("voices"))}   # voices known: a count only (D1798)
    return {"type": "listen-live", "id": vid, "others": level(pic.get("others")), "you": level(pic.get("you")),
            "heard_others": pic.get("heard_others") is True, "heard_you": pic.get("heard_you") is True,
            "you_muted": pic.get("you_muted") is True, "you_on": pic.get("you_on") is not False,
            "sources": int(sources) if isinstance(sources, int) and not isinstance(sources, bool) and 0 <= sources < 1000 else 0,
            "since": float(since) if isinstance(since, (int, float)) and not isinstance(since, bool) else 0.0,
            "lines": lines, "captions": pic.get("captions") if pic.get("captions") in LISTEN_CAPTIONS else "none",
            "speaking": _text(pic.get("speaking"), 60) or None,
            "diag": diag}


def share_event(vid: str, on: bool) -> dict:
    """A page of view ``vid`` shares the screen (``on``), or stopped: the
    tab's sharing mark (D1785)."""
    return {"type": "share", "id": vid, "on": bool(on)}


def capture_event(vid: str, camera: bool, microphone: bool) -> dict:
    """What a page of view ``vid`` is capturing now, as the engine reports
    it: the tab's and the bar's in-use marks (D1788)."""
    return {"type": "capture", "id": vid, "camera": bool(camera), "microphone": bool(microphone)}


def perm_hint_event(vid: str, host: str, kinds) -> dict:
    """A request was answered from a remembered Allow, the first time this
    run for that site: the bar says so for a moment (D1788)."""
    return {"type": "perm-hint", "id": vid, "site": _text(host, 253),
            "kinds": [k for k in kinds if k in SITE_PERMISSION_KINDS]}


def site_perms_event(vid: str, host: str, perms: dict, in_use: dict, reload: bool = False) -> dict:
    """The tab's site's answers for the bar's popover (D1788): each kind
    "allow" / "ask" / "block"; ``reload`` when a kind just blocked is still
    in use (the page keeps what it opened until it reloads)."""
    return {"type": "site-perms", "id": vid, "site": _text(host, 253),
            "perms": {k: perms.get(k) if perms.get(k) in ("allow", "block") else "ask" for k in SITE_PERMISSION_KINDS},
            "in_use": {k: bool(in_use.get(k)) for k in ("camera", "microphone")},
            "reload": bool(reload)}
_CHAT_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")


def call_chat_event(vid: str, chat: str) -> dict:
    """A chat a call started for view ``vid`` (D1791/D1792): its page binds
    it to the tab (the host's `bindTabChat`)."""
    return {"type": "call-chat", "id": vid,
            "chat": chat if isinstance(chat, str) and _CHAT_ID_RE.match(chat) else ""}


CALL_NOTES_STATES = ("summarising", "saved", "pending", "short", "off")


def call_notes_event(vid: str, state: str, site, path, chat, shown: bool, transcript="") -> dict:
    """An ended call's notes for view ``vid`` (D1792, D1794): being written,
    saved, pending (Summarise now), short (too short to summarise) or off
    (not summarised: "notes-off" is told as "off"); ``path`` the notes file
    ("" without one), ``transcript`` the transcript file, ``shown`` the tab
    still on screen (the panel opens on the summary then)."""
    state = "off" if state == "notes-off" else state
    return {"type": "call-notes", "id": vid, "state": state if state in CALL_NOTES_STATES else "pending",
            "site": _text(site, 200), "path": _text(path, 4096), "transcript": _text(transcript, 4096),
            "chat": chat if isinstance(chat, str) and _CHAT_ID_RE.match(chat) else "", "shown": bool(shown)}


def fullscreen_event(vid: str, on: bool) -> dict:
    """View ``vid``'s page entered (or left) its own full screen, a video's
    (D1784): the pills on the page step aside while it is."""
    return {"type": "fullscreen", "id": vid, "on": bool(on)}


def fail_event(vid: str, url, code, text) -> dict:
    return {"type": "fail", "id": vid, "url": _text(url, MAX_URL),
            "code": int(code) if isinstance(code, (int, float)) else 0,
            "text": _text(text, 200)}


#: Chromium's "the load was aborted" (a second navigation overtook it, a
#: download took the response, Stop was pressed): never an error to show.
ERR_ABORTED = -3


# ---- what a web view may do ------------------------------------------------------------

#: Schemes a web view shows itself.
_SHOWN = frozenset({"http", "https"})
#: …and those a page may still move ITSELF to: its own blank or generated
#: document.
_OWN = frozenset({"about", "blob"})
#: Never followed, never handed to another app: local files, script URLs,
#: inline documents and the engine's own pages.
_REFUSED = frozenset({"file", "javascript", "data", "chrome", "chrome-untrusted", "devtools",
                      "view-source", "ws", "wss", "ftp", "filesystem", "chrome-extension"})


def nav_action(
    url,
    *,
    is_main_frame: bool,
    has_target_frame: bool,
    wants_download: bool,
    new_tab_modifier: bool,
    user_gesture: bool,
) -> str:
    """What a web view does with a navigation Chromium asks about:
    ``"allow"``, ``"download"``, ``"new_tab"`` (a new browser tab; the
    navigation itself is cancelled), ``"ask_external"`` (another app's link —
    `mailto:`, `vscode:` — after the reader says yes) or ``"cancel"``.

    A download wins, as in the app's own windows. A navigation aimed at no
    frame (`target=_blank`) and a ⌘-click or middle-click open a tab. The
    page's own frames are Chromium's business. The page itself may go to any
    web address — the app's own included, as from any browser — and to its
    own blank or blob document; a link to another app's scheme asks first,
    and only on a click (a page cannot launch an app by itself)."""
    if wants_download:
        return "download"
    if not has_target_frame or (is_main_frame and new_tab_modifier):
        return "new_tab" if is_web_url(url) else "cancel"
    if not is_main_frame:
        return "allow"
    scheme = scheme_of(url)
    if scheme in _SHOWN:
        return "allow" if is_web_url(url) else "cancel"
    if scheme in _OWN:
        return "allow"
    if not scheme or scheme in _REFUSED:
        return "cancel"
    return "ask_external" if user_gesture else "cancel"


def popup_action(url) -> str:
    """A web page's `window.open` / `target=_blank` / "Open Link in New Tab":
    ``"tab"`` — a new browser tab, in a view made at once so the opener keeps
    its handle (a sign-in popup talks to the page that opened it) — or
    ``"none"``. A popup with no address yet (`window.open()` then
    `location = …`) is a tab too; one aimed at a scheme no view shows is
    nothing."""
    scheme = scheme_of(url)
    if not url or scheme in _OWN:
        return "tab"
    return "tab" if is_web_url(url) else "none"


#: The right-click items that open a URL "in a new window" (WebKit's
#: identifiers, which the Chromium framework translates its own commands to),
#: by which URL they act on and what they say in a browser tab.
_NEW_WINDOW_ITEMS = {
    "WKMenuItemIdentifierOpenLinkInNewWindow": ("link", "Open Link in New Tab"),
    "WKMenuItemIdentifierOpenImageInNewWindow": ("image", "Open Image in New Tab"),
    "WKMenuItemIdentifierOpenMediaInNewWindow": ("media", "Open Media in New Tab"),
}


def context_menu_title(identifier, title, *, link_url=None, image_url=None, media_url=None):
    """The title of one right-click item in a web view, or None to drop it.
    The "Open … in New Window" items open a browser TAB here (the popup path,
    `popup_action`), so they say so — and vanish for a URL no tab can show."""
    entry = _NEW_WINDOW_ITEMS.get(identifier or "")
    if entry is None:
        return title
    which, new_title = entry
    url = {"link": link_url, "image": image_url, "media": media_url}[which]
    return new_title if is_web_url(url) else None


#: What a permission prompt says, by the framework's permission kind. A kind
#: not listed here is refused without asking. A screen share (getDisplayMedia)
#: is "screen": its question is asked by `BrowserViews.pick_screen` (D1785).
_PERMISSION_WORDS = {
    "camera": "use your camera",
    "microphone": "use your microphone",
    "screen": "share your screen",
    "geolocation": "know your location",
    "clipboard": "read your clipboard",
}

#: The kinds macOS gates too (TCC): after the reader's yes, the system is
#: asked once for these before the page gets the device (D1750).
SYSTEM_GATED_KINDS = ("camera", "microphone")

#: The kinds the bar's site permissions control lists and changes (D1788),
#: in its order. A screen share is not one: it asks every time (D1785).
SITE_PERMISSION_KINDS = ("camera", "microphone", "geolocation", "clipboard")


def permission_kinds(kinds) -> list[str]:
    """One request's kinds, each once, in the engine's order; a lone string
    is one kind."""
    if isinstance(kinds, str):
        kinds = [kinds]
    out: list[str] = []
    for k in kinds or ():
        k = str(k) if k is not None else ""
        if k not in out:
            out.append(k)
    return out


def permission_question(kinds, origin) -> str | None:
    """The ONE question for a web page's permission request — several kinds
    asked together (getUserMedia with video and audio is camera AND
    microphone, D1750) — or None when the request is refused outright (a
    kind not listed, an origin that is no web address)."""
    ks = permission_kinds(kinds)
    host = host_of(origin)
    if not ks or not host or not origin_key(origin):
        return None
    if any(k not in _PERMISSION_WORDS for k in ks):
        return None
    if "camera" in ks and "microphone" in ks:
        words = ["use your camera and microphone"] + [
            _PERMISSION_WORDS[k] for k in ks if k not in ("camera", "microphone")]
    else:
        words = [_PERMISSION_WORDS[k] for k in ks]
    return f"{host} wants to {' and '.join(words)}"


def permission_prompt(kind, origin) -> str | None:
    """The question for one kind (`permission_question` with one kind)."""
    if not isinstance(kind, str):
        return None
    return permission_question([kind], origin)


#: The Chrome release the user-agent's Chrome token is counted from, and the
#: release train's length (Chrome ships a major every four weeks).
_UA_TRAIN_BASE = (139, 2025, 8, 5)
_UA_TRAIN_DAYS = 28
#: How many majors behind the train's count the token stays: holidays
#: stretch some cycles, and a token ahead of Chrome's own stable is worse
#: than one a little behind.
_UA_TRAIN_LAG = 2


def user_agent_chrome_major(engine_major: int, today=None) -> int:
    """The Chrome major the user-agent names (D1751): about the current
    stable Chrome's, never below the engine's own. Sites turn away an old
    Chrome by its user-agent string (Slack's "your browser is not
    supported" at Chrome 142 and below), and the engine is updated less
    often than Chrome, so the token follows Chrome's release train from
    today's date instead of the engine's version."""
    import datetime

    major, y, m, d = _UA_TRAIN_BASE
    day = today or datetime.date.today()
    try:
        majors = (day - datetime.date(y, m, d)).days // _UA_TRAIN_DAYS
    except TypeError:
        majors = 0
    try:
        engine_major = int(engine_major)
    except (TypeError, ValueError):
        engine_major = 0
    return max(engine_major, major + majors - _UA_TRAIN_LAG)


def user_agent_product(marker: str, engine_major: int, today=None) -> str:
    """The engine's whole user-agent product: a current Chrome token, then
    the app's marker ("Chrome/155.0.0.0 FusedRender/1.2.3", D1751)."""
    return f"Chrome/{user_agent_chrome_major(engine_major, today)}.0.0.0 {marker}"


# ---- a reader's press, standing in for Chromium's "user gesture" ---------------------

#: How long a press in a web page lets that page open ONE tab (Chromium's
#: transient activation), and how long a right-click does (its menu may stay
#: up a while before "Open Link in New Tab" is picked).
ACTIVATION_S = 5.0
MENU_ACTIVATION_S = 120.0
#: How long after a press a download counts as asked for.
DOWNLOAD_INPUT_S = 10.0


def activated(now: float, touched: float, menu_until: float) -> bool:
    """May a page open a tab now? Only shortly after the reader pressed a
    key or a button in it. The framework's popup door carries no "user
    gesture" flag, and Chromium embedded this way has no popup blocker of
    its own: without this a page opens tabs — each a browser of its own —
    from a timer, without end."""
    return (touched > 0 and 0 <= now - touched <= ACTIVATION_S) or now <= menu_until


# ---- the web page's own message -----------------------------------------------------------

#: Run in a web page as soon as it is the view's document: it reports its
#: icon over the one handler name the engine gives every page — once its
#: `<head>` is read, not when the last image has arrived (a page with a slow
#: resource "loads" for a long time and would wear the globe meanwhile).
FAVICON_SCRIPT = (
    "(function(){function p(){try{"
    "var l=document.querySelector('link[rel~=\"icon\"]');"
    "var h=l&&l.href?l.href:(/^https?:$/.test(location.protocol)?location.origin+'/favicon.ico':'');"
    "if(h)window.webkit.messageHandlers.%s.postMessage(JSON.stringify({favicon:h}));"
    "}catch(e){}}"
    "if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',p,{once:true});"
    "else p();})();" % HANDLER_NAME
)


#: VIDEO THE ENGINE CANNOT PLAY. Run in a web page beside the icon probe:
#: once per document, a capture-phase `error` listener on the document sees a
#: video or audio element (or its <source>) fail, and the elements already
#: there are checked once. It counts only a format failure: a media error
#: whose message names an unsupported stream or decoder (the engine has no
#: H.264 / AAC: an MP4 fails with "DEMUXER_ERROR_NO_SUPPORTED_STREAMS",
#: measured), or a <source> that left its element with no playable source
#: and whose type the element cannot play, or is MP4-family by its type or
#: address (a bare "video/mp4" is a "maybe": the container is known) while
#: the engine cannot play H.264 + AAC at all (asked by codec: the codec
#: engine, D1761, can, so there a <source> MP4 that fails — a missing file,
#: a network error — is no format line). A media element's missing file
#: ("Format error") is not one. It posts one fixed message per document; it
#: reads no page text and keeps nothing.
MEDIA_SCRIPT = (
    "(function(){try{"
    "if(window.__fusedMediaWatch)return;"
    "Object.defineProperty(window,'__fusedMediaWatch',{value:1});"
    "var told=false;"
    "function tell(){if(told)return;told=true;"
    "window.webkit.messageHandlers.%s.postMessage(JSON.stringify({media:'unsupported'}));}"
    "var H264='video/mp4; codecs=\"avc1.42E01E, mp4a.40.2\"';"
    "function bad(m){var e=m.error;return !!e&&(e.code===3||e.code===4)"
    "&&/NO_SUPPORTED_STREAMS|NOT_SUPPORTED|nsupported/.test(e.message||'');}"
    "function check(el){"
    "if(el instanceof HTMLSourceElement){var m=el.parentElement;"
    "if(!(m instanceof HTMLMediaElement))return;"
    "setTimeout(function(){if(m.networkState!==3)return;"
    "var t=el.getAttribute('type')||'';"
    "var mp4=/^(video|audio)\\/(mp4|quicktime|x-m4v)/i.test(t)"
    "||(!t&&/\\.(mp4|m4v|m4a|mov)([?#]|$)/i.test(el.src||''));"
    "if((t&&m.canPlayType(t)==='')||(mp4&&m.canPlayType(H264)===''))tell();},0);return;}"
    "if(el instanceof HTMLMediaElement&&bad(el))tell();}"
    "document.addEventListener('error',function(ev){check(ev.target);},true);"
    "var all=document.querySelectorAll('video,audio');"
    "for(var i=0;i<all.length;i++)check(all[i]);"
    "}catch(e){}})();" % HANDLER_NAME
)


def web_media_message(body) -> bool:
    """Is this message a WEB PAGE posted on `HANDLER_NAME` (untrusted) the
    media probe's "a video here cannot play" (`MEDIA_SCRIPT`)? Nothing else
    is read from it."""
    if not isinstance(body, str) or len(body) > 64:
        return False
    try:
        msg = json.loads(body)
    except ValueError:
        return False
    return isinstance(msg, dict) and msg == {"media": "unsupported"}


def web_page_message(body) -> str | None:
    """A message a WEB PAGE posted on `HANDLER_NAME` (untrusted): the http(s)
    address of its icon, or None. Nothing else is ever read from it."""
    if not isinstance(body, str) or len(body) > 4096:
        return None
    try:
        msg = json.loads(body)
    except ValueError:
        return None
    if not isinstance(msg, dict):
        return None
    href = msg.get("favicon")
    return href if is_web_url(href) and len(href) <= 2048 else None


# ---- keys ------------------------------------------------------------------------------------

# NSEvent modifier flags, in the protocol's spelling order.
_MODIFIERS = ((1 << 20, "meta"), (1 << 18, "ctrl"), (1 << 19, "alt"), (1 << 17, "shift"))


def combo_of(chars, flags) -> str | None:
    """The protocol's spelling of a key press (`meta+shift+t`) from an
    NSEvent's ``charactersIgnoringModifiers`` and ``modifierFlags``, or None
    for a press that is never forwarded: one with neither ⌘ nor Control, or
    no single printable key."""
    if not isinstance(chars, str) or len(chars) != 1:
        return None
    key = chars.lower()
    if len(key) != 1:  # one character that lower-cases to two (`İ`)
        return None
    code = ord(key)
    # Function and arrow keys arrive as private-use characters.
    if key.isspace() or code < 0x21 or code == 0x7F or 0xF700 <= code <= 0xF8FF:
        return None
    try:
        flags = int(flags)
    except (TypeError, ValueError):
        return None
    mods = [name for bit, name in _MODIFIERS if flags & bit]
    if "meta" not in mods and "ctrl" not in mods:
        return None
    return "+".join(mods + [key])


def forwardable(combo) -> bool:
    """May the host ask for ``combo`` back? Only one `combo_of` can spell:
    the modifiers in its order, ⌘ or Control among them, then ONE printable
    key. The web page keeps every plain key and every shortcut the host did
    not name."""
    if not isinstance(combo, str):
        return False
    rest, mods = combo, []
    for _bit, name in _MODIFIERS:
        prefix = name + "+"
        if rest.startswith(prefix) and len(rest) > len(prefix):
            rest = rest[len(prefix):]
            mods.append(name)
    if "meta" not in mods and "ctrl" not in mods:
        return False
    return len(rest) == 1 and combo_of(rest, 1 << 20) is not None and rest == rest.lower()


# ---- geometry -----------------------------------------------------------------------------------

def scale_factor(dpr, backing) -> float:
    """Points per CSS pixel of the host document: 1 unless the page is
    zoomed (its `devicePixelRatio` over the window's backing scale)."""
    try:
        factor = float(dpr) / float(backing)
    except (TypeError, ValueError, ZeroDivisionError):
        return 1.0
    return factor if math.isfinite(factor) and 0.2 <= factor <= 5.0 else 1.0


def view_frame(rect, factor: float, bounds_w: float, bounds_h: float):
    """The frame of a view's box in its window's (flipped) content view, in
    points: ``rect`` (host CSS px) scaled and cut to the content view. None
    when nothing of it is inside."""
    if rect is None:
        return None
    x, y, w, h = (v * factor for v in rect)
    x0, y0 = max(0.0, x), max(0.0, y)
    x1, y1 = min(float(bounds_w), x + w), min(float(bounds_h), y + h)
    if x1 - x0 < 1 or y1 - y0 < 1:
        return None
    return (round(x0, 2), round(y0, 2), round(x1 - x0, 2), round(y1 - y0, 2))


def local_holes(frame, holes, factor: float) -> list[tuple[float, float, float, float, float]]:
    """``holes`` (host CSS px, with a corner radius) in the coordinates of the
    box at ``frame``. Each stays WHOLE, even where it sticks out of the box:
    the mask rounds the corners that are inside and cuts straight where the
    hole leaves (a menu hanging in from the bar above keeps its rounded
    bottom corners). A hole with nothing inside the box is dropped."""
    if frame is None:
        return []
    fx, fy, fw, fh = frame
    out = []
    for x, y, w, h, r in holes:
        x, y, w, h, r = x * factor - fx, y * factor - fy, w * factor, h * factor, r * factor
        if min(fw, x + w) - max(0.0, x) < 0.5 or min(fh, y + h) - max(0.0, y) < 0.5:
            continue
        out.append((round(x, 2), round(y, 2), round(w, 2), round(h, 2),
                    round(max(0.0, min(r, w / 2, h / 2)), 2)))
    return out


def in_hole(holes, x: float, y: float) -> bool:
    """Is the point (box coordinates) inside one of ``holes``? The corner
    radius is ignored: a press on a card's rounded corner is the card's."""
    return any(hx <= x < hx + w and hy <= y < hy + h for hx, hy, w, h, _r in holes)


#: THE PERSON'S ACTIONS (D1745): what the reader's own press or key landed
#: on, described in the page at that moment — its role and its visible text
#: or label (at most PERSON_TEXT_MAX characters), never what is typed; a
#: password, card or one-time-code field is only "private".
PERSON_LOG_MAX = 10
PERSON_TEXT_MAX = 60
DESCRIBE_FN = r"""function(el, how) {
  if (!el || el.nodeType !== 1) return null;
  const ACT = 'a,button,input,select,textarea,summary,label,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[role=textbox],[role=combobox],[contenteditable=true],[onclick]';
  let t = el.closest(ACT);
  if (!t) { for (let a = el, i = 0; a && a !== document.body && i < 6; a = a.parentElement, i++) if (getComputedStyle(a).cursor === 'pointer') { t = a; break; } }
  t = t || el;
  if (t.tagName === 'LABEL' && t.control) t = t.control;
  const tag = t.tagName.toLowerCase(), type = (t.type || '').toLowerCase(), r = (t.getAttribute('role') || '').toLowerCase();
  const field = tag === 'textarea' || t.isContentEditable || r === 'textbox' || r === 'combobox' ||
    (tag === 'input' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'image', 'file', 'range', 'color'].includes(type));
  const ac = (t.autocomplete || '').toLowerCase();
  const hint = [ac, t.name, t.id, t.getAttribute('aria-label'), t.placeholder].filter(Boolean).join(' ').toLowerCase();
  const priv = field && (type === 'password' || /password|one-time-code|^cc-|cc-/.test(ac) ||
    /(card.?number|cardnum|cc.?num|credit.?card|cvc|cvv|csc|security.?code|otp|one.?time|passcode|pin|ssn)/.test(hint));
  const clean = s => String(s || '').trim().replace(/\s+/g, ' ').slice(0, """ + str(PERSON_TEXT_MAX) + r""");
  const label = () => clean((t.labels && t.labels[0] && t.labels[0].innerText) || t.getAttribute('aria-label') ||
    t.placeholder || t.title || t.name || '');
  const role = field ? 'field' : (r || ({a: 'link', button: 'button', select: 'dropdown', summary: 'button'}[tag]) ||
    (tag === 'input' ? (type === 'checkbox' || type === 'radio' ? type : 'button') : 'element'));
  const text = field ? label() : clean(t.getAttribute('aria-label') || t.innerText || (tag === 'input' ? t.value : '') || t.title || t.alt || label());
  return {how, role, text: priv ? '' : text, private: !!priv};
}"""
