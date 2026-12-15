"""Headless Chrome driven over the DevTools protocol (stdlib only).

Two classes. A `BrowserProcess` owns one Chrome process: its profile
directory, debugging port, the lock every action takes, encryption at rest,
start/stop. Chrome is always headless and is launched once per profile; a
take-over never relaunches it (the user drives the same tab from the page's
live view, which forwards input over CDP), so the process, port, target ids
and screencast sessions survive every hand-off. A `Browser` is one bot's view
of a process: the tabs that bot opened, its screenshots, its downloads and
every page action. Several bots may share one process (one set of logins,
docs/bots.md §1, §5); each then drives its own tabs, opened in their own
windows so headless Chrome composites every bot's foreground tab. A bot on a
process of its own drives every tab in it, exactly as before the split.
Bots never share cookies with the user's real Chrome. Port of OpenBot's
`browser.py`, plus an accessibility-tree snapshot.

`Browser` is two halves: `BrowserTargets` (the debugging port, windows, tabs)
and `PageActions` (every page action over any object with `WS`'s interface),
so browser tabs (browser_tabs/page.py) reuse the actions over CDP sent
in-process through the engine's view. `CdpEvents` / `NavSettle` are the event
bookkeeping both transports share.

    proc = BrowserProcess(data_dir=browsers/<bid>, cache_dir=cache/browsers/<bid>)
    b = Browser(bots.paths.bot_dir(id), bots.paths.bot_cache_dir(id), proc=proc)
    b.goto("https://example.com")
    b.observe()      -> {url, title, elements[], text, tabs, downloads}
    b.click(ref="sb3"); b.type("hi", ref="sb5", submit=True)
    b.screenshot()   -> absolute path of shot.png (the page fetches /api/bots/<id>/shot)
    b.screenshot_jpeg() -> JPEG bytes of the current frame (the agent engine's `screenshot` tool)

Elements carry `ref` (a `data-sb-ref="sb<n>"` stamp on the DOM node) and,
when the accessibility tree found them, `backend` (the node's
backendDOMNodeId). Every element method takes both: the stamped ref is tried
first (plain JS, exactly as OpenBot), then the backend node (reaches closed
shadow roots and same-process iframes, where `document.querySelector` cannot),
then OpenBot's text / coordinate guesses.
"""
from __future__ import annotations

import base64
import json
import logging
import os
import re
import secrets
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.request

from fused_render import _platform
# Under WSL the browser the person has open is on the Windows side, which the bots cannot drive (they launch
# their own, here), so a missing browser needs its own sentence (find_chrome).
from fused_render._wsl import is_wsl
from fused_render.bots import paths as bpaths

log = logging.getLogger(__name__)

IS_WINDOWS = sys.platform == "win32"


def _windows_chrome_candidates(env, which, join=os.path.join):
    """Chrome, then Edge, then Brave under the Program Files / Local AppData
    roots, then whatever `which` finds. Pure (env, which and join are passed in)
    so the Windows list is testable from any OS. Roots missing from `env` are
    skipped rather than joined onto an empty string."""
    roots = [env.get(k) for k in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA")]
    roots = [r for r in roots if r]
    rels = [
        ("Google", "Chrome", "Application", "chrome.exe"),
        ("Microsoft", "Edge", "Application", "msedge.exe"),
        ("BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    ]
    out = [join(root, *rel) for rel in rels for root in roots]
    out += [which("chrome") or "", which("msedge") or ""]
    return out


# The names a Chromium-family browser goes by on a Linux PATH, Chrome first: the Google .deb/.rpm installs
# `google-chrome` and `google-chrome-stable`, Debian `chromium`, Ubuntu's snap `chromium-browser` as well.
PATH_CHROME_NAMES = ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
                     "microsoft-edge", "microsoft-edge-stable", "brave-browser")
# Names a browser binary to use ahead of the walk below.
CHROME_ENV = "FUSED_RENDER_BOTS_CHROME"


# Where a Linux browser sits when the server's PATH does not say: the .deb/.rpm dirs, and snap's, which only a
# login shell's profile adds (a server started from a desktop entry or `wsl.exe -e` has no /snap/bin).
LINUX_BIN_DIRS = ("/usr/bin", "/usr/local/bin", "/snap/bin")


def _path_chrome_candidates(which, dirs=()):
    """Whatever `which` finds for PATH_CHROME_NAMES, in that order, then the same names under `dirs`.
    Pure, like the Windows list; a generator, so a walk that stops at the first hit asks `which` no further
    (each ask stats every PATH dir, and under WSL those include the slow /mnt/c ones)."""
    for n in PATH_CHROME_NAMES:
        yield which(n) or ""
    for d in dirs:
        for n in PATH_CHROME_NAMES:
            yield f"{d}/{n}"


MAC_CHROME_APPS = (
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
)


def chrome_candidates():
    """Every place a browser may be, best first. Walked afresh on each call, never kept: PATH is read now, so a
    browser installed while the server runs is found on the next try. (A list built once at import stayed empty
    until the server process restarted, which closing the Linux app's window does not do.)"""
    # An explicit pick goes first: a browser under a name or a path the walk does not know.
    yield os.environ.get(CHROME_ENV) or ""
    yield from MAC_CHROME_APPS
    yield from _path_chrome_candidates(shutil.which, LINUX_BIN_DIRS if sys.platform.startswith("linux") else ())
    if IS_WINDOWS:
        yield from _windows_chrome_candidates(os.environ, shutil.which)


def found_chrome():
    """The first candidate that exists, or None. The one walk `find_chrome`, the Bots page's setup line and the
    onboarding meter all read, so they cannot disagree."""
    return next((p for p in chrome_candidates() if p and os.path.exists(p)), None)


VIEWPORT = (1280, 800)
# Headless pages render at this device scale so the live view is crisp on a
# Retina display. The window is VIEWPORT; screenshots for the agent are scaled
# back to VIEWPORT width, aspect kept (see _shoot); the live view streams at full scale.
LIVE_SCALE = 1.5
STUCK_POPUP_URL = "https://accounts.google.com/gsi/select"
RECOVER_TIMEOUT_S = 5
INTERACT_TIMEOUT_S = 5
# Longest a navigation waits for the page to settle before reporting where it is. Only reached when no settle
# signal comes (a page that never finishes loading). NAV_SETTLE_S: back / forward / reload, and every navigation
# the user asks for from the live view (the stream shows the page meanwhile). GOTO_SETTLE_S: the bot's own goto,
# which reads the page right after. ACTION_GRACE_S: how long a click / Enter waits for a navigation to begin
# before deciding it only ran a script.
NAV_SETTLE_S = 5
GOTO_SETTLE_S = 15
ACTION_GRACE_S = 0.5
# A reply the renderer withholds behind a JS dialog is abandoned this soon, so the dialog gets settled instead.
DIALOG_GRACE_S = 1
# The Page events wait_loaded reads. Nothing else a call() drains is kept (a heavy page emits hundreds).
_NAV_EVENTS = frozenset({"Page.loadEventFired", "Page.frameStartedNavigating", "Page.frameStartedLoading",
                         "Page.frameStoppedLoading", "Page.navigatedWithinDocument", "Page.windowOpen"})
# Where the fused-render server listens when neither FUSED_RENDER_ORIGIN nor
# server.json says: the bare `fused-render` port (`_branch.branch_port()`,
# 1777 on the baseline, a per-branch port in a dev worktree). FusedBot's was 2777.
def _default_origin() -> str:
    from fused_render._branch import branch_port

    return f"http://127.0.0.1:{branch_port()}"
# Elements an observation lists at most (tools.FULL_ELEMENTS).
MAX_ELEMENTS = 160
# AX candidates resolved per frame at most: bounds the snapshot's cost on
# pages with thousands of links (the DOM scan still covers the viewport).
MAX_AX_CANDIDATES = 2000
# US-layout key table for Input.dispatchKeyEvent (Puppeteer's USKeyboardLayout): code -> (Windows virtual-key
# code, unshifted char, shifted char). The VK must come from this table, never from ord(char): Blink maps the VK to
# an editing command BEFORE it reads `text`: ord(".") is 46 = VK_DELETE (deletes forward instead of typing),
# ord("'") is 39 = VK_RIGHT, ord("-") 45 = VK_INSERT. Verified against Chrome 155.
_KEYS = {f"Digit{i}": (48 + i, str(i), s) for i, s in enumerate(")!@#$%^&*(")}
_KEYS.update({f"Key{c}": (ord(c), c.lower(), c) for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ"})
_KEYS.update({"Minus": (189, "-", "_"), "Equal": (187, "=", "+"), "BracketLeft": (219, "[", "{"), "BracketRight": (221, "]", "}"),
              "Backslash": (220, "\\", "|"), "Semicolon": (186, ";", ":"), "Quote": (222, "'", '"'), "Backquote": (192, "`", "~"),
              "Comma": (188, ",", "<"), "Period": (190, ".", ">"), "Slash": (191, "/", "?"), "Space": (32, " ", " ")})
_CHAR_CODE = {}
for _c, (_vk, _a, _b) in _KEYS.items():
    _CHAR_CODE.setdefault(_a, _c)
    _CHAR_CODE.setdefault(_b, _c)
# Non-printable keys: Windows virtual-key codes.
_NAMED_VK = {"Enter": 13, "Tab": 9, "Backspace": 8, "Delete": 46, "Escape": 27, "ArrowLeft": 37, "ArrowUp": 38, "ArrowRight": 39,
             "ArrowDown": 40, "Home": 36, "End": 35, "PageUp": 33, "PageDown": 34, "Insert": 45, "Shift": 16, "Control": 17,
             "Alt": 18, "Meta": 91, "CapsLock": 20, **{f"F{n}": 111 + n for n in range(1, 13)}}
# macOS editing commands (Playwright's macEditingCommands). CDP key events bypass Cocoa key bindings, so without
# `commands` Cmd+A/C/V/X/Z and Cmd/Option+arrow do nothing in a Chrome on macOS.
_CMD_LETTER = {"a": "SelectAll", "c": "Copy", "x": "Cut", "v": "Paste", "z": "Undo"}
_CMD_ARROW = {"ArrowLeft": "MoveToBeginningOfLine", "ArrowRight": "MoveToEndOfLine",
              "ArrowUp": "MoveToBeginningOfDocument", "ArrowDown": "MoveToEndOfDocument"}
_WORD_ARROW = {"ArrowLeft": "MoveWordLeft", "ArrowRight": "MoveWordRight",
               "ArrowUp": "MoveToBeginningOfParagraph", "ArrowDown": "MoveToEndOfParagraph"}
# URL schemes `goto` passes through as-is (OpenBot prefixed https:// to any
# url without "://", which broke data:/about: urls).
_PASS_SCHEMES = ("about:", "data:", "file:", "blob:", "chrome:", "javascript:")


def find_chrome():
    p = found_chrome()
    if p:
        return p
    msg = "No Chrome, Chromium, Edge or Brave browser found"
    # Installing one needs no restart (the walk is live); only the env var does, read from the server's own env.
    if is_wsl():
        msg += (" inside WSL. Bots launch their own browser on the Linux side, so the one on Windows does"
                " not count: install Google Chrome in WSL, then send the message again")
    elif sys.platform.startswith("linux"):
        msg += (f". Install one and send the message again, or set {CHROME_ENV} to a browser's path and"
                " restart Fused Render")
    raise RuntimeError(msg)


def write_json_atomic(path, obj):
    """Write to a temp file beside `path` and rename it into place. The temp name
    carries pid + thread id: a shared "<path>.tmp" let two writers (a bot's task
    thread and the poll thread both calling save()) race, and the loser's
    os.replace failed with FileNotFoundError after the winner had renamed it."""
    tmp = f"{path}.{os.getpid()}-{threading.get_ident()}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(obj, f)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def page_origin():
    """Origin the bots page is served from. The live view opens a DevTools
    WebSocket to Chrome straight from that page, and Chrome refuses a handshake
    carrying a browser Origin unless launched with that origin allowed
    (`--remote-allow-origins`), so a wrong value silently breaks the live view.
    FUSED_RENDER_ORIGIN (exported by the server before it serves), else
    `<home>/server.json`, else the default port."""
    try:
        return bpaths.server_origin_quiet() or _default_origin()
    except Exception:  # noqa: BLE001 — an unreadable server.json is "unknown"
        return _default_origin()


def _http(port, path, method="GET"):
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", method=method)
    with urllib.request.urlopen(req, timeout=3) as r:
        return json.loads(r.read().decode() or "null")


def key_events(key, code="", mods=0):
    """One key stroke as Input.dispatchKeyEvent params: `(down, up)`, or
    `("insert", text)` for a printable character the US table does not know
    (é, 日, emoji, a non-US layout): those go through Input.insertText, where no
    virtual key has to be guessed. CDP modifiers: Alt=1 Ctrl=2 Meta=4 Shift=8.
    Same table and rules as the live view's `keyAction` (frontend lib/live.ts). Never sets
    `nativeVirtualKeyCode`: on macOS that flips the tab hidden and the screencast stops."""
    shift, ctrl, alt, meta = bool(mods & 8), bool(mods & 2), bool(mods & 1), bool(mods & 4)
    prim = ctrl or meta  # Ctrl counts like Cmd: the target Chrome is macOS whatever keyboard the caller has
    sel = "AndModifySelection" if shift else ""

    def mk(vk, text=None, commands=()):
        base = {"key": key, "code": code, "modifiers": mods}
        if vk:
            base["windowsVirtualKeyCode"] = vk
        down = dict(base, type="keyDown" if text else "rawKeyDown")
        if text:
            down["text"] = down["unmodifiedText"] = text
        if commands:
            down["commands"] = list(commands)
        return down, dict(base, type="keyUp")

    if len(key) > 1 and key.isascii():  # a named key (Enter, ArrowLeft, F5); a non-ASCII string is text to insert
        cmds = ()
        if key in _CMD_ARROW and prim:
            cmds = (_CMD_ARROW[key] + sel,)
        elif key in _WORD_ARROW and alt:
            cmds = (_WORD_ARROW[key] + sel,)
        elif key == "Backspace" and prim:
            cmds = ("DeleteToBeginningOfLine",)
        elif key == "Backspace" and alt:
            cmds = ("DeleteWordBackward",)
        elif key == "Delete" and alt:
            cmds = ("DeleteWordForward",)
        elif key in ("Home", "End"):
            cmds = (("MoveToBeginningOfLine" if key == "Home" else "MoveToEndOfLine") + sel,)
        return mk(_NAMED_VK.get(key, 0), "\r" if key == "Enter" else None, cmds)
    c = code if code in _KEYS else _CHAR_CODE.get(key, "")
    if (ctrl or meta) and not (ctrl and alt):  # a chord: no text, a command where macOS needs one
        cmd = _CMD_LETTER.get(key.lower())
        cmds = (("Redo" if key.lower() == "z" and shift else cmd),) if cmd and not alt else ()
        return mk(_KEYS[c][0] if c else 0, None, cmds)
    if c and key in _KEYS[c][1:]:
        return mk(_KEYS[c][0], key)
    return "insert", key


def _sips(src, dst, *args):
    """Resize/convert an image with macOS's built-in sips. False on failure."""
    try:
        cmd = ["sips", *args, src] + ([] if dst == src else ["--out", dst])
        return subprocess.run(cmd, capture_output=True, timeout=10, close_fds=False).returncode == 0
    except Exception:
        return False


def _sips_width(path):
    """Pixel width of an image (sips -g), or 0 when unknown."""
    try:
        out = subprocess.run(["sips", "-g", "pixelWidth", path], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=10, close_fds=False).stdout
        m = re.search(r"pixelWidth:\s*(\d+)", out)
        return int(m.group(1)) if m else 0
    except Exception:
        return 0


def _clean_user_agent(chrome):
    ver = "0.0.0.0"
    try:
        out = subprocess.run([chrome, "--version"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=5, close_fds=False).stdout
        m = re.search(r"(\d+)\.\d+\.\d+\.\d+", out)
        if m:
            ver = m.group(1) + ".0.0.0"
    except Exception:
        pass
    return ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
            f"(KHTML, like Gecko) Chrome/{ver} Safari/537.36")


def _with_scheme(url):
    """OpenBot's rule (https:// when the url has no "://"), except for the
    schemes that never carry "://" (data:, about:, …)."""
    if "://" not in url and not url.lower().startswith(_PASS_SCHEMES):
        return "https://" + url
    return url


# ------------------------------------------------------ cdp event state ---
class CdpEvents:
    """The event bookkeeping every CDP transport shares: `WS` here, and the browser tabs' in-process transport
    (browser_tabs/transport.py). The transport feeds each message it reads (or each event the engine pushes)
    to `_note`; the page actions read `dialog` / `dialog_seen`, and `wait_loaded` reads `events`. The owner
    sets `dialog`, `dialog_seen`, `events` and `main_frame` in its own __init__."""

    def _note(self, msg):
        method = msg.get("method")
        if method == "Page.javascriptDialogOpening":
            self.dialog = self.dialog_seen = msg.get("params") or {}
        elif method == "Page.javascriptDialogClosed":
            self.dialog = None
        if method in _NAV_EVENTS:
            self.events.append(msg)
            del self.events[:-200]

    def mark(self):
        """Forget the navigation events seen so far. Call right before the action whose navigation wait_loaded
        will watch, so nothing the previous page did (a late load, its abort) counts as the new one settling."""
        self.events = []


class NavSettle:
    """`wait_loaded`'s rule for "the navigation the last action started has settled" (WS.wait_loaded's
    docstring), one per wait: called with each event in arrival order, it remembers whether a cross-document
    start was seen (`started`). `main` is the top frame's id ("" = unknown), `url` the expected destination
    of a same-document move (None = any)."""

    def __init__(self, main, url=None):
        self.main = main
        self.url = url
        self.started = False

    def __call__(self, msg):
        main = self.main
        m, p = msg.get("method"), msg.get("params") or {}
        if m == "Page.loadEventFired":
            return self.started or not main  # no frame filter possible: load is the only signal left
        if m == "Page.windowOpen":
            return True
        if not main or p.get("frameId") != main:
            return False
        if m == "Page.frameStartedNavigating":
            # Chrome sends this for same-document moves too (navigationType sameDocument / historySameDocument);
            # those never stop or load, so only a cross-document one arms the stop.
            if not (p.get("navigationType") or "").lower().endswith("samedocument"):
                self.started = True
        elif m == "Page.frameStartedLoading":
            self.started = True
        elif m == "Page.frameStoppedLoading":
            return self.started
        elif m == "Page.navigatedWithinDocument":
            return not self.started and (self.url is None or p.get("url") == self.url)
        return False


# ------------------------------------------------------ minimal websocket ---
class WS(CdpEvents):
    def __init__(self, url, timeout=30):
        rest = url.split("://", 1)[1]
        hostport, path = rest.split("/", 1)
        host, port = hostport.split(":")
        self.sock = socket.create_connection((host, int(port)), timeout=timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall(
            (
                f"GET /{path} HTTP/1.1\r\nHost: {hostport}\r\nUpgrade: websocket\r\n"
                f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
                "Sec-WebSocket-Version: 13\r\n\r\n"
            ).encode()
        )
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("websocket handshake failed")
            buf += chunk
        if b" 101 " not in buf.split(b"\r\n", 1)[0]:
            raise RuntimeError("websocket upgrade refused")
        self.timeout = timeout
        self._id = 0
        self.dialog = None       # Page.javascriptDialogOpening params while one is open
        self.dialog_seen = None  # the last one that opened on this connection, kept past its close (the action's report)
        self.dom_enabled = False
        # Navigation events read while a call() waited for its reply. A bfcache restore (back/forward) commits and
        # stops loading before Chrome even acks navigateToHistoryEntry, so wait_loaded must see what call() drained.
        self.events = []
        # The top frame's id (= the page target's id), set by whoever connects. "" = unknown: frame events are then
        # not trusted and only the load event settles a wait.
        self.main_frame = ""

    def _recv_exact(self, n):
        out = b""
        while len(out) < n:
            chunk = self.sock.recv(n - len(out))
            if not chunk:
                raise RuntimeError("websocket closed")
            out += chunk
        return out

    def send(self, text):
        data = text.encode()
        head = bytearray([0x81])
        n = len(data)
        if n < 126:
            head.append(0x80 | n)
        elif n < 65536:
            head.append(0x80 | 126)
            head += struct.pack(">H", n)
        else:
            head.append(0x80 | 127)
            head += struct.pack(">Q", n)
        mask = os.urandom(4)
        head += mask
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        self.sock.sendall(bytes(head) + masked)

    def recv(self):
        """One text message. Reassembles fragmented messages (FIN unset +
        continuation frames) so a large reply (a full AX tree) never comes
        back cut."""
        parts = []
        while True:
            b1, b2 = self._recv_exact(2)
            fin = b1 & 0x80
            op = b1 & 0x0F
            n = b2 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._recv_exact(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._recv_exact(8))[0]
            payload = self._recv_exact(n)
            if op == 0x8:
                raise RuntimeError("websocket closed by peer")
            if op in (0x9, 0xA):
                continue
            parts.append(payload)
            if fin:
                return b"".join(parts).decode()

    def notify(self, method, **params):
        """Send a command without waiting for its reply (replies are skipped by
        later call()s). Used for pointer events, whose acks Chrome can withhold
        for seconds (mouseWheel) or which simply do not need confirmation."""
        self._id += 1
        self.send(json.dumps({"id": self._id, "method": method, "params": params}))

    def call(self, method, _timeout=None, **params):
        """One command, its result. `_timeout` bounds this call alone (the dialog probe uses 3 s)."""
        self._id += 1
        mid = self._id
        self.send(json.dumps({"id": mid, "method": method, "params": params}))
        base = _timeout or self.timeout
        try:
            while True:
                # A JS dialog is open: the renderer withholds this reply until it closes (browser-side calls still
                # answer within this). Give up soon (socket.timeout) so _run can settle the dialog, instead of
                # sitting out the socket timeout. Re-evaluated per message: the live view may close it meanwhile.
                blocked = self.dialog and method != "Page.handleJavaScriptDialog"
                self.sock.settimeout(min(base, DIALOG_GRACE_S) if blocked else base)
                msg = json.loads(self.recv())
                self._note(msg)
                if msg.get("id") == mid:
                    if "error" in msg:
                        raise RuntimeError(f"{method}: {msg['error'].get('message')}")
                    return msg.get("result", {})
        finally:
            self.sock.settimeout(self.timeout)

    def call_many(self, calls, chunk=100):
        """Pipeline [(method, params)…]: send a chunk, then collect its replies.
        Returns one item per call, the result dict or a RuntimeError (never
        raises for a single failed command). The AX snapshot resolves hundreds
        of nodes; one round trip each would dominate observe()."""
        out = []
        for i in range(0, len(calls), chunk):
            ids = {}
            for j, (method, params) in enumerate(calls[i:i + chunk]):
                self._id += 1
                ids[self._id] = (j, method)
                self.send(json.dumps({"id": self._id, "method": method, "params": params}))
            res = [None] * len(ids)
            while ids:
                msg = json.loads(self.recv())
                self._note(msg)
                hit = ids.pop(msg.get("id"), None) if "id" in msg else None
                if hit is None:
                    continue
                j, method = hit
                res[j] = (RuntimeError(f"{method}: {msg['error'].get('message')}") if "error" in msg
                          else msg.get("result", {}))
            out += res
        return out

    def wait_loaded(self, timeout=15, grace=None, url=None):
        """Block until the navigation the last action started has settled, or `timeout` s pass (True / False).

        Settled, top frame only (child frames never count: an ad iframe's replaceState must not end a wait):
        - the load event, after a start was seen on this socket (a load with no start is the previous page's);
        - the frame stopping after a start (a bfcache restore commits and stops in ~20 ms and never fires load);
        - a same-document move with no cross-document start in flight (back/forward over pushState history, a
          hash goto, an SPA route change); `url` narrows it to that destination, so the page's own replaceState
          timer cannot pass for the traversal;
        - Page.windowOpen: the action opened a new tab, nothing more happens here.
        Gives up at once when a JS dialog opens (nothing proceeds until _run settles it). With `grace`, gives up
        that many seconds in if no navigation has started: a click that only ran a script is done.
        A stop with no start seen is the previous page being aborted and is ignored. Events call() drained
        while waiting for the command's reply are read first: a bfcache restore is done before the reply."""
        settled = NavSettle(self.main_frame, url)
        t0 = time.time()
        try:
            if self.dialog:
                return False
            if any(settled(msg) for msg in list(self.events)):
                return True
            while True:
                until = t0 + timeout if settled.started or grace is None else min(t0 + timeout, t0 + grace)
                left = until - time.time()
                if left <= 0:
                    return False
                self.sock.settimeout(left)
                msg = json.loads(self.recv())
                self._note(msg)
                if self.dialog:
                    return False
                if settled(msg):
                    return True
        except socket.timeout:
            return False
        finally:
            self.events = []
            self.sock.settimeout(self.timeout)

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass


# The DOM scan. Clears the previous pass's stamps first (a stale sb5 on a
# node this pass no longer lists would otherwise shadow the new sb5 in
# `querySelector`), stamps the first 160 matches, returns them plus the stamp
# counter (the AX pass continues numbering from it) and the CSS viewport.
SNAPSHOT_JS = r"""
(() => {
  document.querySelectorAll('[data-sb-ref]').forEach(e => e.removeAttribute('data-sb-ref'));
  const sel = 'a, button, input, textarea, select, [role=button], [role=link], [role=textbox], [contenteditable=true], [onclick], summary';
  const out = [];
  const seen = new Set();
  const vis = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'
      && r.bottom > -200 && r.top < innerHeight + 600; };
  // Dropdown/hover menus: their links are display:none until hovered, but
  // anchor.click() still navigates, so expose nav/header links even when hidden.
  const inMenu = el => !!el.closest('nav, header, [role=navigation], [role=menu], [aria-haspopup]');
  let n = 0;
  document.querySelectorAll(sel + ', [aria-haspopup], [aria-expanded], label').forEach(el => {
    if (n >= 160 || seen.has(el)) return;  // only what the observation can list gets a stamp
    // Labels count only when they stand in for a hidden file input (the usual "Upload" button).
    if (el.tagName === 'LABEL' && !(el.control && el.control.type === 'file')) return;
    const shown = vis(el);
    const isLink = el.tagName === 'A' && el.href;
    const isFile = el.tagName === 'INPUT' && el.type === 'file';  // usually hidden behind a styled button
    if (!shown && !(isLink && inMenu(el)) && !isFile) return;
    if (el.tagName === 'A' && !el.href && !(el.innerText || '').trim()) return;  // decorative anchors
    seen.add(el);
    const ref = 'sb' + (++n);
    el.setAttribute('data-sb-ref', ref);
    const tag = el.tagName.toLowerCase();
    const text = (el.innerText || el.textContent || el.value || el.getAttribute('aria-label') || el.placeholder || el.alt || el.title || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    const rc = el.getBoundingClientRect();
    const o = { ref, tag, text, x: Math.round(rc.left + rc.width / 2), y: Math.round(rc.top + rc.height / 2) };
    if (!shown && !isFile) o.menu = true;
    if (isFile) { o.upload = true; if (el.accept) o.accept = el.accept.slice(0, 60); }
    if (el.tagName === 'LABEL') { o.upload = true; if (el.control.accept) o.accept = el.control.accept.slice(0, 60); }
    if (el.closest('[role=dialog], [role=alertdialog], [aria-modal="true"], dialog[open]')) o.dialog = true;
    if (el.type && tag !== 'a' && tag !== 'button') o.type = el.type;
    if (tag === 'select') o.options = [...el.options].map(x => x.text.trim()).filter(Boolean).slice(0, 12);
    if (tag === 'select' && el.selectedIndex >= 0) o.value = (el.options[el.selectedIndex].text || '').trim().slice(0, 40);
    if ((el.type === 'checkbox' || el.type === 'radio') && 'checked' in el) o.checked = el.checked;
    if (el.getAttribute('aria-checked')) o.checked = el.getAttribute('aria-checked') === 'true';
    // Text fields: say whether they hold anything. An empty input reads as its
    // placeholder above, so without this a click that only focused it looks
    // like it changed nothing and the model clicks it again instead of typing.
    const typed = ['text', 'search', 'email', 'url', 'tel', 'password', 'number', ''];
    if ((tag === 'input' && typed.includes(el.type || '')) || tag === 'textarea' || el.isContentEditable || el.getAttribute('role') === 'textbox') {
      const v = (tag === 'input' || tag === 'textarea') ? (el.value || '') : (el.innerText || '').trim();
      o.empty = !v;
      if (v) o.value = v.slice(0, 40);
      if (document.activeElement === el) o.focused = true;
    }
    if (tag === 'a' && el.href) o.href = el.href.slice(0, 120);
    if (el.name) o.name = el.name;
    out.push(o);
  });
  return {elements: out.slice(0, 160), n, vw: innerWidth, vh: innerHeight};
})()
"""

TEXT_JS = r"""(document.body ? document.body.innerText : '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').slice(0, 30000)"""

# Offset of the running frame inside the top viewport, for nodes in a
# same-process child frame (their rects are frame-relative; Input events and
# the observation are top-viewport CSS px). 0,0 in the main frame.
_FRAME_OFF_JS = r"""let ox = 0, oy = 0;
  try { let w = window; while (w !== w.top && w.frameElement) { const fe = w.frameElement, fr = fe.getBoundingClientRect();
    ox += fr.left + fe.clientLeft; oy += fr.top + fe.clientTop; w = w.parent; } } catch (e) {}"""

# Stamps the AX pass's nodes: `Runtime.callFunctionOn(opts, ...elements)`
# once per frame group. A node the DOM scan stamped THIS pass (light DOM of
# the top document, whose old stamps SNAPSHOT_JS just cleared) keeps its ref;
# any other stamp (shadow roots, frames: never cleared) is stale and replaced.
# Zero-size nodes and nodes far outside the viewport (the DOM scan's window)
# are skipped unless already stamped.
STAMP_FN = r"""function(opts, ...els) {
  """ + _FRAME_OFF_JS + r"""
  const isTop = window === window.top;
  const typed = ['text', 'search', 'email', 'url', 'tel', 'password', 'number', ''];
  let n = opts.n;
  const out = els.map(el => {
    if (!el || el.nodeType !== 1) return null;
    const rc = el.getBoundingClientRect();
    const had = el.getAttribute('data-sb-ref');
    const fresh = !!(had && isTop && el.getRootNode() === document);
    if (!fresh) {
      if (!(rc.width > 0 && rc.height > 0)) return null;
      if (rc.bottom + oy < -200 || rc.top + oy > opts.vh + 600) return null;
    }
    const ref = fresh ? had : 'sb' + (++n);
    if (!fresh) el.setAttribute('data-sb-ref', ref);
    const tag = el.tagName.toLowerCase();
    const o = {ref, tag, x: Math.round(ox + rc.left + rc.width / 2), y: Math.round(oy + rc.top + rc.height / 2)};
    if (el.type && typeof el.type === 'string' && tag !== 'a' && tag !== 'button') o.type = el.type;
    if (tag === 'a' && el.href) o.href = String(el.href).slice(0, 120);
    if (el.name && typeof el.name === 'string') o.name = el.name;
    if (tag === 'input' && el.type === 'file') { o.upload = true; if (el.accept) o.accept = el.accept.slice(0, 60); }
    if ((tag === 'input' && typed.includes(el.type || '')) || tag === 'textarea' || el.isContentEditable) {
      const v = (tag === 'input' || tag === 'textarea') ? (el.value || '') : (el.innerText || '').trim();
      o.empty = !v;
      if (v) o.value = v.slice(0, 40);
    }
    return o;
  });
  return {els: out, n};
}"""


def _find_js(selector, ref, text, x=None, y=None, strict=False):
    """JS expression resolving the target element: stamped ref first; else a
    VISIBLE element with the same text, nearest to where the ref was (pages
    like Gmail keep several 'Reply' buttons in the DOM, most of them hidden);
    else whatever is at the ref's old coordinates. `strict` keeps only the
    ref/selector lookups (used before trying the AX backend node, which is
    exact, ahead of the text/coordinate guesses)."""
    if strict:
        text, x, y = "", None, None
    return f"""(() => {{
      let el = null;
      const ref = {json.dumps(ref)}, sel = {json.dumps(selector)}, txt = {json.dumps(text)};
      const px = {json.dumps(x)}, py = {json.dumps(y)};
      const vis = e => {{ const r = e.getBoundingClientRect(); const st = getComputedStyle(e);
        return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; }};
      if (ref) el = document.querySelector('[data-sb-ref=' + JSON.stringify(ref) + ']');
      if (el && !vis(el)) el = null;
      if (!el && sel) {{ try {{ el = document.querySelector(sel); }} catch (e) {{}} }}
      if (!el && txt) {{
        const cands = document.querySelectorAll('a, button, input, textarea, select, [role=button], [role=link], [role=textbox], [contenteditable=true], summary');
        let best = null, bd = Infinity;
        for (const c of cands) {{
          if (!vis(c)) continue;
          const t = (c.innerText || c.value || c.getAttribute('aria-label') || c.placeholder || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
          if (t !== txt) continue;
          const r = c.getBoundingClientRect();
          const d = (px == null) ? 0 : Math.hypot(r.left + r.width / 2 - px, r.top + r.height / 2 - py);
          if (d < bd) {{ bd = d; best = c; }}
        }}
        el = best;
      }}
      if (!el && px != null) {{
        const at = document.elementFromPoint(px, py);
        if (at) el = at.closest('a, button, input, textarea, select, [role=button], [role=link], [role=textbox], [contenteditable=true], summary') || at;
      }}
      return el;
    }})()"""


# Per-action element functions: `this` is the target element, whether it was
# found by `_find_js` (JS path) or resolved from its backend node
# (`Runtime.callFunctionOn`). One body serves both paths.
_CLICK_FN = r"""function() {
  """ + _FRAME_OFF_JS + r"""
  this.scrollIntoView({block: 'center'});
  const r = this.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const root = this.getRootNode();
  const top = (root && root.elementFromPoint ? root : document).elementFromPoint(cx, cy);
  if (!top || !(this === top || this.contains(top) || top.contains(this))) { this.click(); return {clicked: true}; }
  return {x: cx + ox, y: cy + oy};
}"""

_HOVER_FN = r"""function() {
  """ + _FRAME_OFF_JS + r"""
  this.scrollIntoView({block: 'center'});
  const r = this.getBoundingClientRect();
  return {x: r.left + r.width / 2 + ox, y: r.top + r.height / 2 + oy};
}"""

_TYPE_FN = r"""function() {
  this.scrollIntoView({block: 'center'}); this.focus();
  if ('value' in this) this.value = ''; return true;
}"""

_FOCUS_FN = r"""function() { this.scrollIntoView({block: 'center'}); this.focus(); return true; }"""

_SCROLL_FN = r"""function() { this.scrollIntoView({block: 'center'}); return true; }"""

_READ_FN = r"""function() { return (this.innerText || this.textContent || this.value || '').trim(); }"""

# Secret fields, for a page shared with a person (browser tabs: `PageActions.hide_secrets`): a password, a
# one-time code, a card number, whatever the page marks `autocomplete` current-password / new-password /
# one-time-code / cc-*. Their value never leaves the page; the observation says only filled or empty.
# The bots' own Chrome (no person typing in it) keeps the plain scripts above, unchanged.
SECRET_JS = r"""(el => {
    if (!el || el.nodeType !== 1) return false;
    const t = el.tagName;
    if (t !== 'INPUT' && t !== 'TEXTAREA' && t !== 'SELECT') return false;
    if (t === 'INPUT' && String(el.type || '').toLowerCase() === 'password') return true;
    return String(el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/)
      .some(w => w === 'current-password' || w === 'new-password' || w === 'one-time-code' || w.startsWith('cc-'));
  })"""


def _hiding(js: str, edits) -> str:
    """`js` with each (old, new) edit applied, each `old` found exactly once: a change to the plain script that
    moves one of them fails at import, not silently in a shared tab."""
    for old, new in edits:
        if js.count(old) != 1:
            raise RuntimeError(f"secret-hiding edit no longer matches the page script: {old[:60]!r}")
        js = js.replace(old, new)
    return js


_SECRET_DEF = "const secret = " + SECRET_JS + ";\n  "
_VALUE_IF = "if (v) o.value = v.slice(0, 40);"
_VALUE_IF_HIDING = "if (v && !secret(el)) o.value = v.slice(0, 40);"
SNAPSHOT_JS_HIDING = _hiding(SNAPSHOT_JS, [
    ("(() => {\n  document.querySelectorAll('[data-sb-ref]')",
     "(() => {\n  " + _SECRET_DEF + "document.querySelectorAll('[data-sb-ref]')"),
    ("const text = (el.innerText || el.textContent || el.value || ",
     "const text = ((secret(el) ? '' : (el.innerText || el.textContent || el.value)) || "),
    ("if (tag === 'select' && el.selectedIndex >= 0) o.value",
     "if (tag === 'select' && el.selectedIndex >= 0 && !secret(el)) o.value"),
    (_VALUE_IF, _VALUE_IF_HIDING),
])
STAMP_FN_HIDING = _hiding(STAMP_FN, [
    ("function(opts, ...els) {\n", "function(opts, ...els) {\n  " + _SECRET_DEF),
    (_VALUE_IF, _VALUE_IF_HIDING),
])
_READ_FN_HIDING = (r"""function() { const secret = """ + SECRET_JS + r""";
  if (secret(this)) return this.value ? '(a filled secret field; its value is hidden)' : '(an empty secret field)';
  return (this.innerText || this.textContent || this.value || '').trim(); }""")

_SELECT_FN = r"""function(value) {
  const sel = this.tagName === 'SELECT' ? this : this.querySelector('select');
  if (!sel) return {error: 'not a <select> element; click it and pick the option instead'};
  const want = String(value).trim().toLowerCase();
  const opts = [...sel.options];
  let o = opts.find(o => o.value.toLowerCase() === want || o.text.trim().toLowerCase() === want)
       || opts.find(o => o.text.trim().toLowerCase().includes(want));
  if (!o) return {error: 'no option matching ' + JSON.stringify(want) + '; options: ' + opts.map(o => o.text.trim()).slice(0, 30).join(' | ')};
  sel.value = o.value;
  sel.dispatchEvent(new Event('input', {bubbles: true}));
  sel.dispatchEvent(new Event('change', {bubbles: true}));
  return {chosen: o.text.trim()};
}"""

# upload's backend path: the file input for `this` (itself, the input it
# labels, one inside it / its form, the nearest one in its tree), returned
# as an object for DOM.setFileInputFiles(objectId=…).
_UPLOAD_PICK_FN = r"""function() {
  const isFile = e => e && e.tagName === 'INPUT' && e.type === 'file';
  const el = this, root = el.getRootNode();
  if (isFile(el)) return el;
  if (el.tagName === 'LABEL' && el.control && isFile(el.control)) return el.control;
  let inp = el.querySelector('input[type=file]');
  if (!inp && el.closest('form')) inp = el.closest('form').querySelector('input[type=file]');
  if (!inp) {
    const r = el.getBoundingClientRect(); let best = null, bd = Infinity;
    (root.querySelectorAll ? root : document).querySelectorAll('input[type=file]').forEach(i => { const q = i.getBoundingClientRect();
      const d = Math.hypot(q.left - r.left, q.top - r.top); if (d < bd) { bd = d; best = i; } });
    inp = best;
  }
  return inp || document.querySelector('input[type=file]');
}"""

_MISSING = "__sb_missing__"


# --------------------------------------------------- accessibility snapshot ---
# AX roles an observation lists (docs §5): the interactive ones plus the
# landmarks a model needs to read a page (headings, dialogs, tab lists,
# menus) and images that carry a name. Chrome reports ARIA names in lower
# case and its own internal roles in CamelCase; aliases fold the latter.
AX_KEEP = frozenset({
    "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "slider",
    "spinbutton", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "listbox", "treeitem",
    "heading", "dialog", "alertdialog", "tablist", "menu", "image",
})
AX_ROLE_ALIASES = {
    "img": "image", "popupbutton": "combobox", "menulistoption": "option", "listboxoption": "option",
    "disclosuretriangle": "button", "togglebutton": "button", "textfield": "textbox", "searchbox": "searchbox",
}
# Roles kept only when the node has a name (an unnamed heading or image says nothing).
AX_NEED_NAME = frozenset({"heading", "image"})
AX_CHECKABLE = frozenset({"checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"})
AX_DIALOG = frozenset({"dialog", "alertdialog"})
# Roles a DOM-scan record may be folded into by text + position (never a
# heading/dialog/landmark, whose text a nested link or button repeats).
_AX_ACTIONABLE = AX_KEEP - {"heading", "dialog", "alertdialog", "tablist", "menu", "image"}
# DOM-scan keys the merged record takes from the DOM side when present.
_FIELD_TAGS = frozenset({"input", "select", "textarea"})
DOM_EXTRA_KEYS = ("options", "value", "empty", "focused", "upload", "accept", "menu", "dialog", "type", "name", "href")


def _norm_role(role):
    r = (role or "").strip()
    low = r.lower()
    return AX_ROLE_ALIASES.get(low, low)


def _implicit_role(tag, typ=None):
    """The role an element has without saying so (`<a>` is a link), so the
    element line stays OpenBot's `sb3 a "Home"` and not `sb3 a role=link …`."""
    t = (tag or "").lower()
    if t == "a":
        return "link"
    if t in ("button", "summary"):
        return "button"
    if t == "select":
        return "combobox"
    if t == "textarea":
        return "textbox"
    if t == "img":
        return "image"
    if t in ("option", "dialog"):
        return t
    if re.fullmatch(r"h[1-6]", t):
        return "heading"
    if t == "input":
        return {"": "textbox", "text": "textbox", "email": "textbox", "tel": "textbox", "url": "textbox",
                "password": "textbox", "search": "searchbox", "checkbox": "checkbox", "radio": "radio",
                "range": "slider", "number": "spinbutton", "button": "button", "submit": "button",
                "reset": "button", "image": "button"}.get((typ or "").lower())
    return None


def _ax_value(v):
    return (v or {}).get("value") if isinstance(v, dict) else None


def ax_candidates(nodes, limit=MAX_AX_CANDIDATES):
    """The AX nodes worth listing, in document order (a DFS over childIds from
    the root), one per DOM node: [{backend, role, text, dialog?, checked?,
    expanded?, selected?, disabled?, focused?}]. Ignored nodes are skipped
    (their children still count); a node inside a dialog carries dialog=True."""
    by_id = {n.get("nodeId"): n for n in nodes or [] if n.get("nodeId") is not None}
    if not by_id:
        return []
    roots = [n for n in nodes if not n.get("parentId") or n.get("parentId") not in by_id]
    out, seen_backend, seen_node = [], set(), set()
    stack = [(r.get("nodeId"), False) for r in reversed(roots)]
    while stack and len(out) < limit:
        nid, in_dialog = stack.pop()
        if nid in seen_node or nid not in by_id:
            continue
        seen_node.add(nid)
        n = by_id[nid]
        role = _norm_role(_ax_value(n.get("role")))
        here_dialog = in_dialog or (role in AX_DIALOG and not n.get("ignored"))
        for c in reversed(n.get("childIds") or []):
            stack.append((c, here_dialog))
        if n.get("ignored") or role not in AX_KEEP:
            continue
        backend = n.get("backendDOMNodeId")
        if backend is None or backend in seen_backend:
            continue
        name = " ".join(str(_ax_value(n.get("name")) or "").split())[:80]
        if role in AX_NEED_NAME and not name:
            continue
        seen_backend.add(backend)
        rec = {"backend": backend, "role": role, "text": name}
        if here_dialog:
            rec["dialog"] = True
        for p in n.get("properties") or []:
            pn, pv = p.get("name"), _ax_value(p.get("value"))
            if pn == "checked" and role in AX_CHECKABLE:
                rec["checked"] = pv in ("true", True, "mixed")
            elif pn == "expanded" and pv is not None:
                rec["expanded"] = bool(pv)
            elif pn in ("selected", "disabled", "focused") and pv in (True, "true"):
                rec[pn] = True
        out.append(rec)
    return out


def _near(ax, taken, d, tol=6):
    """Index of an unmatched actionable AX record with the DOM record's text
    within `tol` px of it, closest first; None when there is none."""
    t = (d.get("text") or "").strip()
    if not t or d.get("x") is None or d.get("y") is None:
        return None
    best, bd = None, None
    for i, a in enumerate(ax):
        if i in taken or (a.get("text") or "").strip() != t or a.get("role") not in _AX_ACTIONABLE:
            continue
        if a.get("x") is None or a.get("y") is None:
            continue
        dx, dy = abs(a["x"] - d["x"]), abs(a["y"] - d["y"])
        if dx <= tol and dy <= tol and (bd is None or dx + dy < bd):
            best, bd = i, dx + dy
    return best


def _combine(a, d):
    """One record from an AX record and the DOM-scan record of the same
    control. Same element (same stamp): the DOM dict is the base (OpenBot's
    tag/text/extras, which `_find_js`'s text fallback matches) plus the AX
    role, backend and states. Matched by text + position (two nodes): the AX
    node stays the target, the DOM side lends its extras."""
    same = a.get("ref") == d.get("ref")
    if same:
        out = dict(d)
        out["text"] = d.get("text") or a.get("text") or ""
        if d.get("tag") in _FIELD_TAGS and a.get("text"):
            # A field's DOM text is its value / its options run together; the
            # accessible name is its label ("Email", "Colour"). The value
            # stays in `value`.
            out["text"] = a["text"]
        for k in ("role", "backend", "expanded", "selected", "disabled"):
            if k in a:
                out[k] = a[k]
        if "checked" in a:
            out["checked"] = a["checked"]
    else:
        out = dict(a)
        for k in DOM_EXTRA_KEYS:
            if k in d and k not in ("focused", "dialog"):
                out[k] = d[k]
    if a.get("focused") or d.get("focused"):
        out["focused"] = True
    if a.get("dialog") or d.get("dialog"):
        out["dialog"] = True
    return out


def _by_position(a, b):
    """Merge two document-ordered lists by (y, x); `a` first on a tie."""
    key = lambda e: (e.get("y") if e.get("y") is not None else 0, e.get("x") if e.get("x") is not None else 0)  # noqa: E731
    out, i, j = [], 0, 0
    while i < len(a) and j < len(b):
        if key(b[j]) < key(a[i]):
            out.append(b[j])
            j += 1
        else:
            out.append(a[i])
            i += 1
    return out + a[i:] + b[j:]


def merge_elements(ax_nodes, dom_nodes, viewport, cap=MAX_ELEMENTS):
    """The observation's element list from the AX pass and the DOM scan (pure).

    ax_nodes   resolved AX records in document order: {ref, role, tag, text, x, y, backend, states…}
    dom_nodes  SNAPSHOT_JS records in document order
    viewport   (css width, css height)

    A DOM record merges into the AX record carrying the same stamp, else into
    an actionable AX record with the same text within a few px; otherwise it
    is kept on its own, placed after the record its DOM predecessor merged
    into (so document order survives; records before the first merge are
    interleaved with the AX records ahead of it by position). Every record
    gets `offscreen` when its
    centre is outside the viewport; the result is the on-screen records then
    the off-screen ones, each in document order, capped."""
    vw, vh = viewport
    ax = [dict(a) for a in ax_nodes or [] if a.get("ref")]
    by_ref = {}
    for i, a in enumerate(ax):
        by_ref.setdefault(a["ref"], i)
    taken, extras, last = set(), {}, -1
    for d in dom_nodes or []:
        if not d.get("ref"):
            continue
        i = by_ref.get(d["ref"])
        if i is None or i in taken:
            i = _near(ax, taken, d)
        if i is None:
            extras.setdefault(last, []).append(dict(d))
            continue
        taken.add(i)
        ax[i] = _combine(ax[i], d)
        last = i
    # DOM-only records with no matched predecessor have no anchor: interleave
    # them with the AX records before the first match by reading position.
    first = min(taken) if taken else len(ax)
    merged = _by_position(ax[:first], extras.get(-1, []))
    for i in range(first, len(ax)):
        merged.append(ax[i])
        merged.extend(extras.get(i, []))
    on, off = [], []
    for e in merged:
        if e.get("role") and e.get("role") == _implicit_role(e.get("tag"), e.get("type")):
            e.pop("role")
        if e.get("tag") == "select":
            # Chrome reports every native <select> as collapsed; printed, that
            # invites click-to-expand instead of the `select` tool.
            e.pop("expanded", None)
        x, y = e.get("x"), e.get("y")
        e.pop("offscreen", None)
        if x is not None and y is not None and not (0 <= x <= vw and 0 <= y <= vh):
            e["offscreen"] = True
            off.append(e)
        else:
            on.append(e)
    return (on + off)[:cap]


# ------------------------------------------------------- profile at rest ---
# Opt-in per bot: while Chrome is closed, the profile folder lives as one
# AES-256 blob (profile.enc) and the plaintext folder is gone. The key is a
# random 256-bit secret kept in the user's login Keychain (one per machine).
# Uses the system `tar`, `openssl` and `security` so nothing is installed.
# Chrome already wraps cookies and passwords with its own Keychain key; this
# additionally covers history, local storage, IndexedDB and session files.
KEY_SERVICE = "fused browser-bot"
KEY_ACCOUNT = "profile-key"
SEAL_SKIP = ["Cache", "Code Cache", "GPUCache", "ShaderCache", "GrShaderCache", "DawnCache",
             "SingletonLock", "SingletonSocket", "SingletonCookie", "lockfile", "DevToolsActivePort"]


def _sec(*args):
    return subprocess.run(["security", *args], capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL, timeout=30, close_fds=False)


def profile_key():
    """The machine's profile key from the Keychain, created on first use."""
    r = _sec("find-generic-password", "-s", KEY_SERVICE, "-a", KEY_ACCOUNT, "-w")
    if r.returncode == 0 and r.stdout.strip():
        return r.stdout.strip()
    key = secrets.token_hex(32)
    r = _sec("add-generic-password", "-s", KEY_SERVICE, "-a", KEY_ACCOUNT, "-w", key,
             "-j", "Encrypts browser-bot Chrome profiles at rest. Deleting it makes sealed profiles unreadable.")
    if r.returncode:
        raise RuntimeError(f"could not store the profile key in the Keychain: {r.stderr.strip() or r.returncode}")
    r = _sec("find-generic-password", "-s", KEY_SERVICE, "-a", KEY_ACCOUNT, "-w")  # another worker may have won the race
    return (r.stdout.strip() if r.returncode == 0 else "") or key


def _openssl_cmd(*args):
    return ["openssl", "enc", "-aes-256-cbc", "-pbkdf2", "-iter", "100000", "-salt", "-pass", "env:BB_PROFILE_KEY", *args]


# ---------------------------------------------------------------- process ---
# Quit latch (app.py `_stop_children`, the PR #1400 pattern): armed before the
# quit's Chrome killers run, because the server is still answering while they
# do — the scheduler ticks every 20 s and the live view keeps polling through
# the bounded drain — and a relaunch in that window is a fresh Chrome that
# `os._exit` then orphans. `_launch` is the one place every Chrome is spawned,
# so the flag lives here and not on the registry. Checked on entry AND inside
# the launch's wait loops: a launch already holding the lock when the quit
# arrives kills its own half-started Chrome, since `stop` cannot (it blocks on
# the lock, and there is no session.json yet for it to act on).
_LAUNCHES_REFUSED = threading.Event()


def refuse_launches() -> None:
    _LAUNCHES_REFUSED.set()


def allow_launches() -> None:
    """Tests only (the app never un-arms a quit)."""
    _LAUNCHES_REFUSED.clear()


class BrowserProcess:
    """One Chrome process: profile folder, debugging port, lock, encryption at
    rest. `views` are the `Browser`s (bots) driving it. Every view keeps to its
    own Chrome window(s) (docs/bots.md §5): the process shares the profile and
    nothing else — no tab, no sleep, no viewport is held in common."""

    def __init__(self, data_dir, cache_dir):
        self.data_dir = data_dir
        self.cache_dir = cache_dir
        self.profile = os.path.join(data_dir, "profile")
        self.session_path = os.path.join(cache_dir, "session.json")
        self.sealed_path = os.path.join(data_dir, "profile.enc")
        self.encrypt = False  # from browser.json (browsers.py); seal the profile whenever Chrome stops
        self.lock = threading.RLock()
        self._proc = None
        self.views = []  # Browser views attached (one per bot on this profile)
        # Every bot on disk for this browser has been built (registry.all ran): only then can a window no
        # view owns be called an orphan (Browser._sweep_orphans). Set by browsers.mark_complete.
        self.complete = False
        self._first_seen = {}  # targetId -> when a target unknown to every view was first noticed (orphan grace)
        self._winmap = {}      # targetId -> windowId (a tab never changes windows in headless; closed ids fall out)
        # The size the last launch used (`--window-size`): the asking view's. Older installs kept one size
        # per process in viewport.json; it seeds a view that has none of its own (Browser._read_win).
        self.viewport = self._legacy_viewport()

    # -- viewport --------------------------------------------------------------
    VIEWPORT_W = (640, 3840)
    VIEWPORT_H = (480, 2400)

    @classmethod
    def _clamp_viewport(cls, w, h):
        return (max(cls.VIEWPORT_W[0], min(cls.VIEWPORT_W[1], int(w))),
                max(cls.VIEWPORT_H[0], min(cls.VIEWPORT_H[1], int(h))))

    def _legacy_viewport(self):
        try:
            with open(os.path.join(self.cache_dir, "viewport.json"), encoding="utf-8") as f:
                w, h = json.load(f)["viewport"]
            return self._clamp_viewport(w, h)
        except Exception:  # noqa: BLE001 — none saved (the usual): the default
            return tuple(VIEWPORT)

    @staticmethod
    def resize_window(bws, wid, tab_ws_url, size):
        """One window to `size`, as a CSS viewport: the window is set, the viewport measured
        (Page.getLayoutMetrics), and any UI strip Chrome keeps between the two is added once."""
        want = {"width": size[0], "height": size[1]}
        bws.call("Browser.setWindowBounds", windowId=wid, bounds={**want, "windowState": "normal"})
        pws = WS(tab_ws_url, timeout=3)
        try:
            vp = (pws.call("Page.getLayoutMetrics").get("cssLayoutViewport") or {})
        finally:
            pws.close()
        dw = size[0] - int(vp.get("clientWidth") or size[0])
        dh = size[1] - int(vp.get("clientHeight") or size[1])
        if 0 < dw < 200 or 0 < dh < 200:
            bws.call("Browser.setWindowBounds", windowId=wid,
                     bounds={"width": size[0] + max(0, dw), "height": size[1] + max(0, dh)})

    def attach(self, view):
        if view not in self.views:
            self.views.append(view)

    def detach(self, view):
        self.views = [v for v in self.views if v is not view]

    def window_of(self, bws, tid):
        """The windowId a page target sits in (cached: headless never moves a tab between windows)."""
        wid = self._winmap.get(tid)
        if wid is None:
            wid = bws.call("Browser.getWindowForTarget", targetId=tid)["windowId"]
            self._winmap[tid] = wid
        return wid

    def page_targets(self, port, bws=None):
        """[(targetInfo, windowId)] for every page target, with /json/list's socket url merged in as
        `ws`. Drops the window cache's dead ids on the way."""
        own = bws is None
        if own:
            bws = WS(_http(port, "/json/version")["webSocketDebuggerUrl"], timeout=5)
        try:
            infos = [t for t in bws.call("Target.getTargets")["targetInfos"] if t.get("type") == "page"]
            urls = {t.get("id"): t for t in _http(port, "/json/list")}
            live = {t["targetId"] for t in infos}
            for tid in [k for k in self._winmap if k not in live]:
                self._winmap.pop(tid, None)
                self._first_seen.pop(tid, None)
            out = []
            for t in infos:
                try:
                    wid = self.window_of(bws, t["targetId"])
                except Exception:  # noqa: BLE001 — a target closing under the query
                    continue
                j = urls.get(t["targetId"]) or {}
                wsu = j.get("webSocketDebuggerUrl") or ""
                out.append(({**t, "id": t["targetId"], "ws": wsu, "webSocketDebuggerUrl": wsu,
                             "title": j.get("title") or t.get("title") or "", "url": t.get("url") or j.get("url") or ""}, wid))
            return out
        finally:
            if own:
                bws.close()

    # -- profile at rest -----------------------------------------------------
    def sealed(self):
        return os.path.exists(self.sealed_path) and not os.path.isdir(self.profile)

    def seal(self):
        """Encrypt profile/ into profile.enc and remove the plaintext. Chrome must
        be stopped. Caches are skipped (Chrome rebuilds them)."""
        with self.lock:
            if self.alive():
                raise RuntimeError("cannot seal while Chrome is running")
            if not os.path.isdir(self.profile):
                return False
            key = profile_key()
            tmp = self.sealed_path + ".tmp"
            excludes = [f"--exclude=profile/{n}" for n in SEAL_SKIP] + [f"--exclude=profile/*/{n}" for n in SEAL_SKIP]
            tar = subprocess.Popen(["tar", "-C", self.data_dir, *excludes, "-cf", "-", "profile"],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=False)
            enc = subprocess.Popen(_openssl_cmd("-out", tmp), stdin=tar.stdout, stderr=subprocess.PIPE,
                                   env={**os.environ, "BB_PROFILE_KEY": key}, close_fds=False)
            tar.stdout.close()  # openssl holds the read end
            _, err = enc.communicate(timeout=600)
            _, tar_err = tar.communicate(timeout=60)
            if enc.returncode or tar.returncode not in (0, 1):  # tar 1 = a file changed while reading; fine
                try:
                    os.remove(tmp)
                except OSError:
                    pass
                raise RuntimeError("encrypting the profile failed: "
                                   f"{err.decode(errors='replace').strip() or tar_err.decode(errors='replace').strip()}")
            os.replace(tmp, self.sealed_path)
            shutil.rmtree(self.profile, ignore_errors=True)
            return True

    def unseal(self):
        """Restore profile/ from profile.enc. A plaintext folder always wins
        (it is the newer state), in which case a stale blob is dropped."""
        with self.lock:
            if os.path.isdir(self.profile):
                try:
                    os.remove(self.sealed_path)
                except FileNotFoundError:
                    pass
                return False
            if not os.path.exists(self.sealed_path):
                return False
            key = profile_key()
            tmpdir = self.profile + ".unseal"
            shutil.rmtree(tmpdir, ignore_errors=True)
            os.makedirs(tmpdir)
            dec = subprocess.Popen(_openssl_cmd("-d", "-in", self.sealed_path), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   env={**os.environ, "BB_PROFILE_KEY": key}, close_fds=False)
            tar = subprocess.Popen(["tar", "-C", tmpdir, "-xf", "-"], stdin=dec.stdout, stderr=subprocess.PIPE, close_fds=False)
            dec.stdout.close()
            _, tar_err = tar.communicate(timeout=600)
            _, dec_err = dec.communicate(timeout=60)
            if dec.returncode or tar.returncode:
                shutil.rmtree(tmpdir, ignore_errors=True)
                raise RuntimeError("decrypting the profile failed (wrong or missing Keychain key?): "
                                   f"{dec_err.decode(errors='replace').strip() or tar_err.decode(errors='replace').strip()}")
            os.replace(os.path.join(tmpdir, "profile"), self.profile)
            shutil.rmtree(tmpdir, ignore_errors=True)
            os.remove(self.sealed_path)
            return True

    # -- process -----------------------------------------------------------
    # -- process -----------------------------------------------------------
    def session(self):
        try:
            with open(self.session_path, encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return None

    def alive(self, sess=None):
        sess = sess or self.session()
        if not sess:
            return False
        try:
            _http(sess["port"], "/json/version")
            return True
        except Exception:
            return False

    def start(self, view=None):
        """Launch headless Chrome for this profile unless it is already up with the
        live view's origin allowed; returns the session. Chrome is never relaunched
        for a take-over: the user drives the same tab from the live view. A profile
        popped out as a real window (`popout`) is left as it is: `dock` ends that.
        `view` is the bot asking: its window comes back first (window.json remembers
        its tabs; session.json went with the quit)."""
        origin = page_origin()
        with self.lock:
            sess = self.session()
            awake = []
            if self.alive(sess):
                if sess.get("origin") == origin or sess.get("headed"):
                    return sess
                awake = self._awake()  # a relaunch just to pick up the flag keeps every bot's windows
                self.stop(seal=False)
            return self._launch(origin, False, view, awake)

    def _awake(self):
        """The views with a window up right now (snapshot before a relaunch: _launch forgets every window)."""
        return [v for v in self.views if v.running()]

    def headed(self):
        sess = self.session() or {}
        return bool(sess.get("headed") or sess.get("visible"))  # `visible`: a window popped out before this flag existed

    def popout(self, view=None):
        """The one deliberate relaunch left: the same profile as a real Chrome window
        on the desktop, for what no screencast can carry (passkeys, the password
        manager, print). `view` is the bot that asked: its window opens first; every
        other bot that was awake gets its own real window too (headed is a launch
        flag, so it is process-wide). Returns the session; a no-op when already headed."""
        return self._relaunch(True, view)

    def dock(self, view=None):
        """Back to headless after `popout` (the window may already be gone). Returns the session."""
        return self._relaunch(False, view)

    def _relaunch(self, headed, view):
        with self.lock:
            sess = self.session()
            if self.alive(sess) and bool(sess.get("headed")) == headed:
                return sess
            awake = self._awake() if self.alive(sess) else []
            if sess:
                self.stop(seal=False)  # clean: Chrome unlinks its Singleton* files, so the launch is never forwarded to it
            return self._launch(page_origin(), headed, view, awake)

    def window_closed(self):
        """A popped-out profile whose user closed the window: Chrome quit, or (macOS)
        is still running with no page target left. False for a headless profile."""
        sess = self.session()
        if not sess or not sess.get("headed"):
            return False
        if not self.alive(sess):
            return True
        try:
            return not any(t.get("type") == "page" for t in _http(sess["port"], "/json/list"))
        except Exception:  # noqa: BLE001
            return False  # a slow answer is not a closed window; the next poll asks again

    def _launch(self, origin, headed, view=None, awake=()):
        """Start Chrome on this profile (the caller holds the lock). `view` is the bot asking: it adopts
        the window Chrome opens at launch (on its last page), so that window is driven, not orphaned
        beside a new one. `awake` are the other views that had a window before a relaunch: each gets
        its window back (headed: one real window per awake bot)."""
        with self.lock:
            if _LAUNCHES_REFUSED.is_set():
                raise RuntimeError("the app is quitting; no Chrome is launched")
            view = view if view in self.views else (self.views[0] if self.views else None)
            restore = view.last_url() if view is not None else ""
            restore = restore if restore and restore != "about:blank" else ""
            self.viewport = tuple(view.viewport) if view is not None else tuple(VIEWPORT)
            self.unseal()
            os.makedirs(self.profile, exist_ok=True)
            os.makedirs(self.cache_dir, exist_ok=True)
            # Chrome picks the port (--remote-debugging-port=0) and writes it to <profile>/DevToolsActivePort
            # (line 1 the port, line 2 the browser socket path); picking a free port here first is a race.
            active = os.path.join(self.profile, "DevToolsActivePort")
            try:
                os.remove(active)  # a stale file from the previous run would read as "up" too early
            except FileNotFoundError:
                pass
            chrome = find_chrome()
            # Headless renders at LIVE_SCALE natively (crisp live view) instead of a per-session Emulation
            # override: overrides die with the DevTools session that set them, so every screenshot connection
            # closing made the viewport snap back to 1x and the live view flip size. A popped-out window is a
            # plain Chrome; occluded windows must keep compositing or the live view's mirror of it freezes.
            mode = ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"] if headed else [
                "--headless=new", f"--user-agent={_clean_user_agent(chrome)}", f"--force-device-scale-factor={LIVE_SCALE}"]
            args = [
                chrome, *mode,
                "--remote-debugging-port=0",
                # MEASURED (Chrome 155): `--remote-debugging-port=0` alone makes Chrome report navigator.webdriver
                # = true (an explicit port does not), and Google's sign-in refuses such a browser ("this browser or
                # app may not be secure"). This Blink switch turns that signal off; nothing else in the launch sets it.
                "--disable-blink-features=AutomationControlled",
                f"--remote-allow-origins={origin}",  # lets the page's live view connect directly
                f"--user-data-dir={self.profile}",
                "--no-first-run", "--no-default-browser-check",
                "--disable-background-networking", "--disable-sync", "--hide-scrollbars",
                # A crash (SIGKILL, power loss) leaves exit_type "Crashed" in the profile, which only a human
                # dismissing the restore bubble resets; headless never can, so the bubble must never be asked for.
                "--hide-crash-restore-bubble",
                f"--window-size={self.viewport[0]},{self.viewport[1]}",
                # Always about:blank, headed too: the asking view navigates its window itself (_restore). A profile
                # set to "continue where you left off" (a chrome_profile import) restores its old pages at launch
                # as well; those are nobody's, and only the blank page is taken as the launch tab below.
                "about:blank",
            ]
            proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL, start_new_session=True, close_fds=False)
            self._proc = proc
            sess = {"port": 0, "pid": proc.pid, "started": time.time(), "origin": origin, "headed": headed}

            def quitting():
                # The latch flipped while this launch held the lock (bugbot, PR #1540): `stop` is
                # waiting on the lock and would find no session.json to act on, so the launch ends
                # its own Chrome here — the whole group, Chrome's helpers are in it — within one poll.
                if not _LAUNCHES_REFUSED.is_set():
                    return False
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except Exception:  # noqa: BLE001
                    try:
                        proc.kill()
                    except Exception:  # noqa: BLE001
                        pass
                try:
                    proc.wait(timeout=1)
                except Exception:  # noqa: BLE001
                    pass
                self._proc = None
                return True

            for _ in range(100):
                if quitting():
                    raise RuntimeError("the app is quitting; Chrome launch abandoned")
                if not sess["port"]:
                    try:
                        with open(active, encoding="utf-8") as f:
                            sess["port"] = int(f.readline().strip() or 0)
                    except (OSError, ValueError):
                        pass
                if sess["port"] and self.alive(sess):
                    break
                if proc.poll() is not None:
                    raise RuntimeError(f"Chrome exited at launch (code {proc.returncode})")
                time.sleep(0.1)
            else:
                try:
                    proc.kill()  # never leave a half-started Chrome holding the profile
                except Exception:  # noqa: BLE001
                    pass
                raise RuntimeError("Chrome did not come up")
            port = sess["port"]
            # The window Chrome opened on launch: the first view to act adopts it
            # (_page_target). The page appears a beat after DevTools answers.
            sess["launch_tab"] = ""
            for _ in range(20):
                if quitting():
                    raise RuntimeError("the app is quitting; Chrome launch abandoned")
                try:
                    launch = [t for t in _http(port, "/json/list") if t.get("type") == "page"]
                except Exception:  # noqa: BLE001
                    launch = []
                blank = next((t for t in launch if (t.get("url") or "about:blank") == "about:blank"), None)
                if blank is not None:
                    sess["launch_tab"] = blank["id"]
                    break
                time.sleep(0.1)
            self._winmap.clear()
            self._first_seen.clear()
            for v in self.views:
                v.forget_windows()  # window ids belong to the Chrome that minted them
            write_json_atomic(self.session_path, sess)
            # Headless Chrome has no permission prompt: every request is silently denied. Clipboard access is granted
            # browser-wide so a page's own Copy buttons work (this Chrome's clipboard is private to it, measured, so a
            # site reading it sees only what was copied inside the bot's browser). Geolocation, camera, microphone and
            # notifications stay denied: granting those without a prompt would be a privacy decision made for the user.
            try:
                bws = WS(_http(port, "/json/version")["webSocketDebuggerUrl"], timeout=3)
                try:
                    bws.call("Browser.grantPermissions", permissions=["clipboardReadWrite", "clipboardSanitizedWrite"])
                finally:
                    bws.close()
            except Exception:  # noqa: BLE001 — a Chrome without the permission names just keeps denying
                log.debug("clipboard permission grant failed", exc_info=True)
            # The asking view adopts the launch window (navigated to its page, not awaited; headed: Chrome opened
            # on it already), then its other remembered tabs come back. Every other awake view gets a window of
            # its own. Non-fatal: a view whose restore fails opens its window on its next action.
            for v in ([view] if view is not None else []) + [v for v in awake if v is not view and v in self.views]:
                try:
                    v._restore(port, adopt=v is view)
                except Exception:  # noqa: BLE001
                    log.warning("restoring a bot's window after launch failed", exc_info=True)
            return sess

    def stop(self, seal=None):
        """Quit Chrome. With encryption on (or seal=True) the profile is sealed
        once the process is gone; seal=False skips that (relaunching)."""
        with self.lock:
            self._stop_proc()
            if self.encrypt if seal is None else seal:
                self.seal()

    def _stop_proc(self):
        with self.lock:
            sess = self.session()
            if sess:
                proc = self._proc if (self._proc and self._proc.pid == sess["pid"]) else None
                closing = False
                try:
                    info = _http(sess["port"], "/json/version")
                    ws = WS(info["webSocketDebuggerUrl"], timeout=3)
                    try:
                        ws.notify("Browser.close")  # no reply ever comes: Chrome tears the socket down while closing (measured)
                        closing = True
                    finally:
                        ws.close()
                except Exception:
                    pass
                # Browser.close first and alone: Chrome then unlinks its Singleton* files on the way out, so the next
                # launch is never forwarded to a dying pid (ProcessSingleton). SIGTERM only when that did not end it in
                # 3 s (it would race the clean exit and leave stale lock files Chrome has to detect itself), then SIGKILL.
                def gone():
                    if proc is not None:
                        return proc.poll() is not None
                    try:  # not our child (the server restarted since): launchd reaps it, so the pid probe is exact
                        _platform.probe_pid(sess["pid"])
                        return False
                    except ProcessLookupError:
                        return True
                    except OSError:
                        return False
                exited = False
                for step, grace in ((("close", 3.0),) if closing else ()) + (("term", 3.0), ("kill", 2.0)):
                    if step == "term":
                        try:
                            os.kill(sess["pid"], signal.SIGTERM)
                        except Exception:
                            pass
                    elif step == "kill":
                        try:
                            os.killpg(sess["pid"], signal.SIGKILL)
                        except Exception:
                            try:
                                os.kill(sess["pid"], signal.SIGKILL)
                            except Exception:
                                pass
                    end = time.time() + grace
                    while time.time() < end:
                        if gone():
                            exited = True
                            break
                        time.sleep(0.05)
                    if exited:
                        break
                if proc is not None:
                    try:
                        proc.wait(timeout=1)  # reap
                    except Exception:
                        pass
                self._proc = None
                try:
                    os.remove(self.session_path)
                except FileNotFoundError:
                    pass

    def stop_if_empty(self, seal=None):
        """Quit Chrome once no bot has a window in it (the last bot's sleep, leave or
        delete). Headless Chrome keeps running with zero windows (measured, Chrome 155),
        so the quit is ours to make. Returns True when Chrome was stopped."""
        with self.lock:
            sess = self.session()
            if not sess:
                return False
            if self.alive(sess):
                # A view's live windows keep Chrome up; a blank launch window or an orphan nobody owns does not.
                # Discovery failing on a Chrome that answers /json/version keeps it up too: another bot may be
                # mid-action on it, and the next sleeper asks again.
                try:
                    if any(v._my_targets(sess["port"]) for v in self.views):
                        return False
                    # Before a clean registry scan a page may be an unbuilt bot's window (a torn bot.json, a
                    # leave before the other bot is built): then any page keeps Chrome up, as the orphan sweep waits.
                    if not self.complete and any(t.get("type") == "page" for t in _http(sess["port"], "/json/list")):
                        return False
                except Exception:  # noqa: BLE001
                    return False
            self.stop(seal)
            return True

# ---------------------------------------------------------------- browser ---
class BrowserTargets:
    """The port-bound half of `Browser` (defined below as this plus `PageActions`):
    everything that talks to Chrome's debugging port and browser-level `Target.*`
    domain, i.e. the process delegation, windows, tabs and the `_connect` that
    hands the page actions a `WS` on the driven tab.

    One bot's view of a `BrowserProcess`: its window(s), tabs, screenshots,
    downloads and page actions. A view owns Chrome windows, never bare tabs: a
    tab is the view's when Chrome says it sits in one of its windows (or its
    opener chain leads there — a popup). `window.json` under the cache dir
    remembers the window ids (valid for one Chrome pid), the tabs in them (so a
    wake brings the whole window back) and the view's own viewport.
    `Browser(data_dir, cache_dir)` without `proc` makes a private process at the
    old per-bot paths (profile/ under data_dir), which is what tests get."""

    def __init__(self, data_dir, cache_dir, proc=None):
        self.data_dir = data_dir
        self.cache_dir = cache_dir
        self.proc = proc or BrowserProcess(data_dir, cache_dir)
        self.shot_path = os.path.join(cache_dir, "shot.png")
        self.downloads = os.path.join(data_dir, "downloads")
        self.win_path = os.path.join(cache_dir, "window.json")
        self._tab_order = []      # tab ids in open order (Chrome reports newest-first)
        self.win = self._read_win()  # {"pid", "windows": [ids], "tabs": [{url, title}], "active", "viewport"}
        self._main_tab = None  # target id of the tab we drive
        self.idle = False      # set by the bot's idle sleep; cleared on the next action
        self.live_seen = 0.0
        self.thumb_bytes = None  # JPEG of the last screenshot, for step thumbnails
        # Screenshot after every `_run` action. The agent engine turns this off for its
        # task: it observes after every browser step anyway, and each `_shoot` costs a
        # PNG capture plus two sips conversions. observe/screenshot always capture.
        self.shoot_actions = True
        self._ax_warned = False  # the AX snapshot failure is logged once per browser
        self.proc.attach(self)  # after own state: the process may consult the view's windows from here on

    # -- process delegation (the API bot.py and routes.py drive) -----------
    @property
    def lock(self):
        return self.proc.lock

    @property
    def profile(self):
        return self.proc.profile

    @property
    def encrypt(self):
        return self.proc.encrypt

    @encrypt.setter
    def encrypt(self, on):
        self.proc.encrypt = bool(on)

    @property
    def session_path(self):
        return self.proc.session_path

    @property
    def sealed_path(self):
        return self.proc.sealed_path

    def sealed(self):
        return self.proc.sealed()

    def seal(self):
        return self.proc.seal()

    def unseal(self):
        return self.proc.unseal()

    def session(self):
        return self.proc.session()

    def alive(self, sess=None):
        return self.proc.alive(sess)

    def running(self, sess=None):
        """This bot's browser is up: Chrome runs and this view has a window in it. A
        sleeping bot on a shared Chrome another bot keeps busy is not running."""
        sess = sess or self.session()
        if not sess or not self.win.get("windows") or self.win.get("pid") != sess.get("pid"):
            return False
        return self.alive(sess)

    def start(self):
        """Up, with this bot's window open: Chrome launched if it was down (the launch window becomes
        this bot's, on its last page), else a window opened now when this bot has none."""
        self.idle = False
        sess = self.proc.start(view=self)
        if not self.running(sess):
            with self.lock:
                self._page_target(sess["port"])
        return sess

    def headed(self):
        return self.proc.headed()

    @property
    def viewport(self):
        return tuple(self.win.get("viewport") or self.proc.viewport)

    def set_viewport(self, w, h):
        """Size this bot's window(s) to (w, h), clamped, and remember it for the next launch. Only this
        bot's windows: another bot's page under its bot is never resized. A popped-out (headed) window
        is the user's and is never resized; the size still applies once it docks back. Returns the size."""
        size = self.proc._clamp_viewport(w, h)
        with self.lock:
            if size == self.viewport:
                return size
            sess = self.session()
        if sess and not sess.get("headed") and self.running(sess):
            # Outside the lock: each resize takes Chrome up to seconds, and the live view sends this mid-action.
            # Resize first, remember after: a failed resize raises, so the caller (the live view) tries
            # again instead of believing a size Chrome never took.
            port = sess["port"]
            bws = self._browser_ws(port)
            done = 0
            try:
                seen = set()
                for t, wid in self._my_targets(port, bws):
                    if wid in seen:
                        continue
                    seen.add(wid)
                    try:
                        self.proc.resize_window(bws, wid, t["ws"], size)
                        done += 1
                    except Exception:  # noqa: BLE001 — a tab closing mid-loop
                        log.warning("resizing a bot window failed", exc_info=True)
            finally:
                bws.close()
            if not done:
                raise RuntimeError("no bot window could be resized")
        with self.lock:
            self.win["viewport"] = list(size)
            self._write_win()
        return size

    def popout(self):
        self.idle = False
        return self.proc.popout(view=self)

    def dock(self):
        self.idle = False
        return self.proc.dock(view=self)

    def window_closed(self):
        return self.proc.window_closed()

    def stop(self, seal=None):
        """Quit the process (every bot's windows). Idle sleep and leaving use `sleep()` / `leave()`."""
        self.proc.stop(seal)

    def sleep(self):
        """Idle sleep: close this bot's windows (its tabs are remembered for the wake) and quit Chrome
        when no bot has a window left. Returns True when something closed."""
        self.idle = True
        with self.lock:
            closed = self._close_mine()
            stopped = self.proc.stop_if_empty()
        return closed or stopped

    def leave(self, seal=None):
        """This bot is leaving the process (moved to another browser, deleted): close its windows,
        quit Chrome when that left it empty (`seal=False` when the folder goes next: no point sealing
        it), detach."""
        with self.lock:
            self._close_mine()
            self.proc.stop_if_empty(seal)
        self.proc.detach(self)

    # -- windows -----------------------------------------------------------
    def _read_win(self):
        d = {"pid": None, "windows": [], "tabs": [], "active": 0, "viewport": None, "main": None}
        try:
            with open(self.win_path, encoding="utf-8") as f:
                saved = json.load(f)
            d.update({k: saved[k] for k in d if k in saved})
        except Exception:
            # Before windows (tabs.json: own tab ids + the last page) — the page carries over so the first wake
            # after the upgrade still comes back where the bot was.
            try:
                with open(os.path.join(self.cache_dir, "tabs.json"), encoding="utf-8") as f:
                    old = json.load(f)
                if old.get("url"):
                    d["tabs"] = [{"url": old["url"], "title": old.get("title") or ""}]
            except Exception:
                pass
        if not isinstance(d["windows"], list):
            d["windows"] = []
        if not isinstance(d["tabs"], list):
            d["tabs"] = []
        return d

    def _write_win(self):
        try:
            os.makedirs(self.cache_dir, exist_ok=True)
            write_json_atomic(self.win_path, self.win)
        except Exception:
            pass

    def forget_windows(self):
        """The Chrome that minted the window ids is gone (relaunch): the tabs stay remembered."""
        self._main_tab = None
        self.win["windows"] = []
        self.win["pid"] = None
        self.win["main"] = None
        self._write_win()

    def _remember_tabs(self, tabs, main_id=None):
        """Record the window's tabs (open order) and which is driven, for the next wake (written on change
        only: this runs on every detail poll)."""
        rows = [{"id": t.get("id"), "url": t.get("url") or "", "title": (t.get("title") or "")[:80]} for t in tabs]
        ids = [t.get("id") for t in tabs]
        if main_id not in ids:  # unknown yet (a restart, then sleep before any action): the saved one stands if live
            main_id = self.win.get("main") if self.win.get("main") in ids else None
        active = ids.index(main_id) if main_id in ids else 0
        main = main_id
        if rows == self.win.get("tabs") and active == self.win.get("active") and main == self.win.get("main"):
            return
        self.win["tabs"], self.win["active"], self.win["main"] = rows, active, main
        self._write_win()

    def last_url(self):
        tabs = self.win.get("tabs") or []
        i = self.win.get("active") or 0
        try:
            return tabs[i]["url"] or ""
        except (IndexError, KeyError, TypeError):
            return tabs[0]["url"] if tabs else ""

    def _browser_ws(self, port, timeout=10):
        info = _http(port, "/json/version")
        return WS(info["webSocketDebuggerUrl"], timeout=timeout)

    def _my_targets(self, port, bws=None):
        """[(target, windowId)] for this view's page targets: those in its windows, plus any popup whose
        opener chain leads to one of them (a popup with window features gets a window of its own, which
        is then recorded as this view's too, so it stays ours after its opener closes). Also the orphan
        sweep (`_sweep_orphans`) when the process is complete."""
        pid = (self.session() or {}).get("pid")
        if self.win.get("pid") != pid:
            self.win["windows"], self.win["pid"] = [], pid
        own = bws is None
        if own:
            bws = self._browser_ws(port)
        try:
            all_ = self.proc.page_targets(port, bws)
            mine_w = set(self.win["windows"])
            mine = {t["id"] for t, w in all_ if w in mine_w}
            changed = True
            while changed:
                changed = False
                for t, w in all_:
                    if t["id"] not in mine and t.get("openerId") in mine:
                        mine.add(t["id"])
                        if w not in mine_w:
                            mine_w.add(w)
                            self.win["windows"].append(w)
                            self._write_win()
                        changed = True
            out = [(t, w) for t, w in all_ if t["id"] in mine]
            live_w = {w for _, w in out}
            if set(self.win["windows"]) - live_w:  # a window whose tabs all closed
                self.win["windows"] = [w for w in self.win["windows"] if w in live_w]
                self._write_win()
            self._sweep_orphans(bws, all_)
            return out
        finally:
            if own:
                bws.close()

    ORPHAN_GRACE_S = 30

    def _sweep_orphans(self, bws, all_):
        """Close windows no bot owns (a bot deleted mid-run, a crash between close and record). Only once
        every bot on this browser is built (the process is complete), never a headed (user's) window, never
        the blank launch window (adoptable), and only after a grace period: a popup whose opener is still
        navigating must not be taken for an orphan."""
        if not self.proc.complete or self.headed():
            return
        owned = set()
        for v in self.proc.views:
            owned.update(v.win.get("windows") or [])
        launch = (self.session() or {}).get("launch_tab")
        now = time.time()
        seen = self.proc._first_seen
        for t, w in all_:
            if w in owned or (t["id"] == launch and (t.get("url") or "about:blank") == "about:blank"):
                seen.pop(t["id"], None)
                continue
            opener = t.get("openerId")
            if opener and any(opener == o["id"] and ow in owned for o, ow in all_):
                continue
            first = seen.setdefault(t["id"], now)
            if now - first < self.ORPHAN_GRACE_S:
                continue
            try:
                bws.call("Target.closeTarget", targetId=t["id"])
                log.info("closed an orphan bot tab %s (%s)", t["id"][:8], (t.get("url") or "")[:80])
            except Exception:  # noqa: BLE001
                pass
            seen.pop(t["id"], None)

    def _new_window(self, port, bws, url="about:blank"):
        """A tab in a window of this view's own (headless composites each window's foreground tab, so
        bots sharing a process never throttle each other). Recorded before it is looked for."""
        tid = bws.call("Target.createTarget", url=url or "about:blank", newWindow=True)["targetId"]
        wid = self.proc.window_of(bws, tid)
        self.win["windows"].append(wid)
        self.win["pid"] = (self.session() or {}).get("pid")
        self._write_win()
        for _ in range(20):
            t = next((x for x in _http(port, "/json/list") if x.get("id") == tid), None)
            if t:
                return {**t, "ws": t.get("webSocketDebuggerUrl") or ""}
            time.sleep(0.1)
        raise RuntimeError("the new tab did not appear")

    def _adopt_launch_window(self, port, bws, url):
        """Chrome opens one window on about:blank at launch. The first view to need a window takes it
        instead of opening one beside it, so the profile keeps no blank window nobody drives. Only that
        launch window, only while still blank, only when no other view owns it (a page a restored
        session opened is never the launch tab: _launch picks the blank one)."""
        tid = (self.session() or {}).get("launch_tab")
        if not tid:
            return None
        t = next((x for x in _http(port, "/json/list") if x.get("id") == tid and x.get("type") == "page"), None)
        if t is None or (t.get("url") or "about:blank") != "about:blank":
            return None
        wid = self.proc.window_of(bws, tid)
        if any(wid in (v.win.get("windows") or []) for v in self.proc.views if v is not self):
            return None
        self.win["windows"].append(wid)
        self.win["pid"] = (self.session() or {}).get("pid")
        self._write_win()
        if url and url != "about:blank":
            ws = WS(t["webSocketDebuggerUrl"])
            try:
                ws.call("Page.navigate", url=url)  # do not wait for the load
            finally:
                ws.close()
        return {**t, "ws": t.get("webSocketDebuggerUrl") or ""}

    def _open_window(self, port, bws, url):
        """This view's window, opened on `url` (the launch window adopted when it is free)."""
        return self._adopt_launch_window(port, bws, url) or self._new_window(port, bws, url)

    def _open_in(self, port, bws, opener, url, seen):
        """A new tab in `opener`'s window, on `url`: window.open from the page lands in the opener's window
        (measured; Target.createTarget without newWindow lands in whatever window Chrome last focused, which
        may be another bot's). Opened blank and navigated over CDP, since a page may not open some URLs
        itself. `seen`: target ids present before. None when no tab appeared (blocked, no context)."""
        ws = WS(opener["ws"], timeout=5)
        try:
            ws.call("Runtime.evaluate", expression="window.open('about:blank', '_blank')", userGesture=True)
        finally:
            ws.close()
        for _ in range(20):
            time.sleep(0.1)
            fresh = [t for t, _ in self.proc.page_targets(port, bws) if t["id"] not in seen and t.get("openerId") == opener["id"]]
            if fresh:
                break
        else:
            return None
        t = fresh[-1]
        if url and url != "about:blank":
            pws = WS(t["ws"], timeout=5)
            try:
                pws.call("Page.navigate", url=url)  # not awaited
            finally:
                pws.close()
        return t

    def _restore(self, port, adopt=False):
        """After a launch or relaunch: this view's window back on its remembered tabs. `adopt`: take the
        launch window (the asking view)."""
        with self.lock:
            if self.win.get("windows") and self.win.get("pid") == (self.session() or {}).get("pid"):
                return
            tabs = list(self.win.get("tabs") or [])
            active = self.win.get("active") or 0
            first = self.last_url() or "about:blank"
            rest = [t["url"] for i, t in enumerate(tabs) if i != active and t.get("url") and t["url"] != "about:blank"]
            bws = self._browser_ws(port)
            try:
                # The window first (blank), its other tabs opened from it, the driven tab navigated LAST: a
                # window.open evaluated in a page that is navigating away is dropped with its context.
                t = (self._adopt_launch_window(port, bws, "") if adopt else None) \
                    or self._new_window(port, bws, "about:blank")
                self._main_tab = t.get("id")
                seen = {x["id"] for x, _ in self.proc.page_targets(port, bws)}
                rows = [{"id": t["id"], "url": first if first != "about:blank" else "", "title": ""}]
                for u in rest:
                    try:
                        nt = self._open_in(port, bws, t, u, seen)
                        if nt:
                            seen.add(nt["id"])
                            rows.append({"id": nt["id"], "url": u, "title": ""})
                    except Exception:  # noqa: BLE001 — one tab lost; the window is up
                        pass
                # The record now names the tabs just opened (driven one first), so the first action's _note_page
                # updates its row in place — a redirect or a trailing slash never appends a second row.
                self.win["tabs"], self.win["active"], self.win["main"] = rows, 0, t["id"]
                self._write_win()
                if first != "about:blank":
                    pws = WS(t["ws"], timeout=5)
                    try:
                        pws.call("Page.navigate", url=first)  # not awaited
                    finally:
                        pws.close()
                self._tab_order = [t["id"]]  # the driven tab is index 0; the others follow in open order
            finally:
                bws.close()

    def _close_mine(self):
        """Close this view's tabs (its windows go with their last tab) after remembering them. False when
        there was nothing to close."""
        sess = self.session()
        if not sess or not self.alive(sess):
            self.forget_windows()
            return False
        try:
            bws = self._browser_ws(sess["port"])
        except Exception:  # noqa: BLE001
            self.forget_windows()
            return False
        closed = False
        try:
            mine = self._my_targets(sess["port"], bws)
            if mine:
                order = [i for i in self._tab_order if i in {t["id"] for t, _ in mine}]
                tabs = [t for t, _ in mine]
                tabs.sort(key=lambda t: order.index(t["id"]) if t["id"] in order else len(order))
                self._remember_tabs(tabs, self._main_tab)
            for t, _ in mine:
                try:
                    bws.call("Target.closeTarget", targetId=t["id"])
                    closed = True
                except Exception:  # noqa: BLE001
                    pass
        finally:
            bws.close()
        self.forget_windows()
        return closed

    def _page_target(self, port):
        """The one tab we drive. Stays the same tab across calls (popups from
        target=_blank links would otherwise become tabs[0] and hijack us).
        Only this view's own tabs count; with none, its window opens (the
        launch window adopted when free), on the bot's last page, with its
        other remembered tabs beside it. At most one window is opened per call."""
        bws = self._browser_ws(port)
        try:
            mine = self._my_targets(port, bws)
            tabs = [t for t, _ in mine]
            if not tabs:
                self._restore(port, adopt=True)
                mine = self._my_targets(port, bws)
                tabs = [t for t, _ in mine]
                if not tabs:
                    raise RuntimeError("the bot's window did not open")
        finally:
            bws.close()
        main = next((t for t in tabs if t.get("id") == self._main_tab), None) or self._remembered_main(tabs) or tabs[-1]
        self._main_tab = main.get("id")
        return main, tabs

    def _remembered_main(self, tabs):
        """After a server restart `_main_tab` is unknown: the driven tab is the one window.json remembers,
        by target id while the Chrome that minted it is still up (two tabs may share a url), else by the
        active row's url, so status, screenshot and the live view stay on the page the bot was on."""
        mid = self.win.get("main")
        if mid and self.win.get("pid") == (self.session() or {}).get("pid"):
            hit = next((t for t in tabs if t.get("id") == mid), None)
            if hit is not None:
                return hit
        url = self.last_url()
        if not url or url == "about:blank":
            return None
        return next((t for t in tabs if (t.get("url") or "") == url), None)

    def _connect(self, timeout=30):
        self.idle = False
        sess = self.start()
        tab, _ = self._page_target(sess["port"])
        ws = WS(tab["webSocketDebuggerUrl"], timeout=timeout)
        ws.main_frame = tab["id"]  # a page target's id is its top frame's id
        ws.call("Page.enable")
        self._foreground(ws)
        ws.call("Runtime.enable")
        # Downloads land in this bot's own folder (not ~/Downloads), so the bot
        # and the page can list what arrived.
        os.makedirs(self.downloads, exist_ok=True)
        # The browser-wide setting is last-writer-wins across the bots on a process, so the per-page one
        # (older API, still honoured) goes first; the browser-wide call is the fallback.
        for method, extra in (("Page.setDownloadBehavior", {}), ("Browser.setDownloadBehavior", {"eventsEnabled": False})):
            try:
                ws.call(method, behavior="allow", downloadPath=self.downloads, **extra)
                break
            except Exception:
                continue
        ws.mark()
        return ws, sess

    def _foreground(self, ws):
        """Make the driven tab the window's foreground tab. Headless Chrome only
        composites the foreground tab: a hidden one (another tab opened in front
        of it, or a fresh worker binding to tabs[-1]) sends no screencast frames
        and throttles its timers, so the live view freezes and input drags.
        A popped-out window is the user's: nothing here may raise or resize their tabs."""
        if self.headed():
            return
        try:
            ws.call("Page.bringToFront")
            # bringToFront alone can leave a tab hidden (a popup that lost a focus fight with its opener
            # stays unpainted); focus emulation on this session reliably makes Chrome treat it as visible.
            ws.call("Emulation.setFocusEmulationEnabled", enabled=True)
            # Popups open at the size the site asked for (Google's sign-in: 534x400). Give them the full
            # window so the live view is sharp and the bot's screenshots match the usual viewport.
            w = ws.call("Browser.getWindowForTarget")
            b = w.get("bounds") or {}
            vw, vh = self.viewport
            if b.get("windowState", "normal") == "normal" and (b.get("width", 0) < vw or b.get("height", 0) < vh):
                ws.call("Browser.setWindowBounds", windowId=w["windowId"], bounds={"width": vw, "height": vh})
        except Exception:
            pass

    # -- tabs --------------------------------------------------------------
    def tabs(self):
        """[{i, title, url, active}] for every tab in this bot's window(s), in open order; also the
        record a wake restores (window.json)."""
        sess = self.session()
        if not self.alive(sess):
            return []
        # Lock-free and never opens a window: this runs on the status poll, which must not wait behind an
        # action (_run holds the lock for its whole duration) nor change what Chrome shows.
        try:
            tabs = [t for t, _ in self._my_targets(sess["port"])]
        except Exception:
            return []
        if not tabs:
            return []
        main = next((t for t in tabs if t.get("id") == self._main_tab), None) or self._remembered_main(tabs) or tabs[-1]
        # Target.getTargets lists tabs oldest-first (measured; /json/list is newest-first); keep our own
        # stable open-order so a tab's index never shifts under the bot (or the strip) mid-task.
        by_id = {t.get("id"): t for t in tabs}
        self._tab_order = [i for i in self._tab_order if i in by_id] + [i for i in by_id if i not in self._tab_order]
        ordered = [by_id[tid] for tid in self._tab_order]
        self._remember_tabs(ordered, main.get("id"))
        return [{"i": i, "id": t["id"], "title": (t.get("title") or "")[:80], "url": t.get("url") or "",
                 "active": t["id"] == main.get("id"), "ws": t.get("ws") or t.get("webSocketDebuggerUrl")} for i, t in enumerate(ordered)]

    def _note_page(self, url, title):
        """The driven tab's url/title into its window.json row (after an action), and which tab is driven:
        a tab switch or a new tab moves `main` (and the active row) here, so a restart with Chrome still
        up resumes on the tab the bot was driving. Rows are found by target id (two tabs may share a
        url); a driven tab with no row yet (a popup taken over) gets one, the next tabs() orders it."""
        tabs = list(self.win.get("tabs") or [])
        main = self._main_tab or self.win.get("main")
        i = next((k for k, r in enumerate(tabs) if main and r.get("id") == main), None)
        if i is None:
            if tabs and (not self._main_tab or self._main_tab == self.win.get("main")):
                i = self.win.get("active") or 0  # the row of the tab we were on (an older record without ids)
                if i >= len(tabs):
                    i = 0
            else:
                tabs.append({"id": main, "url": "", "title": ""})
                i = len(tabs) - 1
        row = {"id": main, "url": url, "title": (title or "")[:80]}
        if tabs[i] == row and self.win.get("active") == i and self.win.get("main") == main:
            return
        tabs[i] = row
        self.win["tabs"], self.win["active"], self.win["main"] = tabs, i, main
        self._write_win()

    def _switch_to(self, tab_id):
        """Make tab_id the tab we drive; the live view, screenshots and the
        take-over input session follow it."""
        with self.lock:
            self._main_tab = tab_id
            def f(ws):
                try:
                    ws.call("Page.bringToFront")
                except Exception:
                    pass
            return self._run(f, timeout=INTERACT_TIMEOUT_S)[1]

    def tab_switch(self, i):
        tabs = self.tabs()
        if not tabs:
            raise RuntimeError("browser not running")
        i = int(i)
        if not 0 <= i < len(tabs):
            raise RuntimeError(f"no tab {i}; tabs are 0..{len(tabs) - 1}")
        return self._switch_to(tabs[i]["id"])

    def tab_new(self, url="about:blank"):
        """A new tab in this bot's window: opened from the driven tab (window.open lands in the opener's
        window); when the page would not open one (blocked, no context), a window of this bot's own."""
        sess = self.start()
        if url and url != "about:blank":
            url = _with_scheme(url)
        port = sess["port"]
        with self.lock:
            main, before = self._page_target(port)
            bws = self._browser_ws(port)
            try:
                seen = {t["id"] for t, _ in self.proc.page_targets(port, bws)}
                try:
                    t = self._open_in(port, bws, main, url or "about:blank", seen)
                except Exception:  # noqa: BLE001
                    t = None
                if t is None:
                    t = self._new_window(port, bws, url or "about:blank")
            finally:
                bws.close()
        time.sleep(0.3)
        info = self._switch_to(t["id"])
        if url and url != "about:blank" and (info.get("url") or "about:blank") == "about:blank":
            info = self.goto(url)
        return info

    def tab_close(self, i=None):
        """Close tab i (default: the current one). Never closes the last tab."""
        tabs = self.tabs()
        if len(tabs) <= 1:
            raise RuntimeError("cannot close the only tab")
        cur = next(t for t in tabs if t["active"])
        target = cur if i is None or i == "" else (tabs[int(i)] if 0 <= int(i) < len(tabs) else None)
        if not target:
            raise RuntimeError(f"no tab {i}; tabs are 0..{len(tabs) - 1}")
        sess = self.session()
        try:
            _http(sess["port"], f"/json/close/{target['id']}")  # replies with plain text
        except ValueError:
            pass
        time.sleep(0.3)
        if target["id"] == cur["id"]:
            rest = [t for t in tabs if t["id"] != target["id"]]
            nxt = rest[min(target["i"], len(rest) - 1)]
            return self._switch_to(nxt["id"])
        return self._run(lambda ws: None, timeout=INTERACT_TIMEOUT_S)[1]

    def recover_stuck_google_popup(self):
        if not self.lock.acquire(blocking=False):
            return False
        try:
            sess = self.session()
            if not self.alive(sess):
                return False
            try:
                tab, tabs = self._page_target(sess["port"])
                ws = WS(tab["webSocketDebuggerUrl"], timeout=RECOVER_TIMEOUT_S)
            except Exception:
                return False
            try:
                targets = ws.call("Target.getTargets").get("targetInfos", [])
                ours = {t.get("id") for t in tabs}
                stuck = next((t for t in targets if t.get("type") == "page"
                              and t.get("openerId") in ours
                              and t.get("url", "").startswith(STUCK_POPUP_URL)
                              and t.get("canAccessOpener") is False), None)
                if not stuck:
                    return False
                opener = next((t for t in tabs if t.get("id") == stuck["openerId"]), None)
                if not opener:
                    return False
                ws.call("Target.closeTarget", targetId=stuck["targetId"])
                if stuck["targetId"] == self._main_tab:
                    self._main_tab = opener["id"]
                    ws.close()
                    ws = WS(opener["webSocketDebuggerUrl"], timeout=RECOVER_TIMEOUT_S)
                    ws.main_frame = opener["id"]
                try:
                    ws.call("Page.enable")
                    self._foreground(ws)
                    ws.mark()
                    ws.call("Page.reload")
                    ws.wait_loaded(NAV_SETTLE_S)
                except Exception:
                    pass
                return True
            finally:
                ws.close()
        finally:
            self.lock.release()


class PageActions:
    """The transport-agnostic half of `Browser`: every page action, the snapshot and `_run`. They only need an
    object with `WS`'s interface (call / notify / call_many / mark / wait_loaded / close, and the attributes
    dialog, dialog_seen, dom_enabled, events, main_frame, timeout), which the subclass's `_connect` hands
    them. The bots' subclass is `Browser` (headless Chrome over a debugging port); browser tabs have their own
    (browser_tabs/page.py, CDP sent in-process through the engine's view).

    Hooks a subclass provides: `lock` (a re-entrant lock every action holds), `_connect(timeout) -> (ws,
    session)`, `downloads` (folder), `shot_path` / `cache_dir` (used by `_shoot`). Hooks with a default here:
    `headed()`, `viewport`, `tabs()`, `_note_page(url, title)`, `_shoot(ws)`, `shoot_actions`."""

    shoot_actions = True  # a screenshot after every `_run` action (Browser sets it per instance)
    _ax_warned = False    # the AX snapshot failure is logged once per browser
    hide_secrets = False  # True: the observation and `read` never carry a secret field's value (SECRET_JS)

    def _connect(self, timeout=30):
        """(ws, session) for one action: a connected transport on the driven page, Page and Runtime enabled,
        `main_frame` set, navigation events marked. `_run` closes it."""
        raise NotImplementedError

    def headed(self):
        """True when the page shares the user's real pasteboard (`_clipboard` then never reads it)."""
        return False

    @property
    def viewport(self):
        """(w, h) in CSS px: where `scroll` aims its wheel."""
        return VIEWPORT

    def tabs(self):
        """The tab list `observe` reports."""
        return []

    def _note_page(self, url, title):
        """The page an action ended on (after every `_run`)."""

    def _checkpoint(self):
        """Called under `lock` before an action touches the page and between the input steps of one action
        (before a click's mouse events, a type's text and its Enter, a press's keys). Raise to stop the action
        there. No-op here; a browser tab stops when the user takes the tab over."""

    @staticmethod
    def _dom(ws):
        """DOM.enable + DOM.getDocument once per connection (backend node
        lookups and DOM.querySelector need the document pushed)."""
        if not getattr(ws, "dom_enabled", False):
            ws.call("DOM.enable")
            ws.call("DOM.getDocument", depth=0)
            ws.dom_enabled = True

    # -- element resolution --------------------------------------------------
    def _on_node(self, ws, backend, fn, args=(), by_value=True):
        """Run `fn` (a `function(...)` declaration) with the backend DOM node
        as `this`: DOM.resolveNode + Runtime.callFunctionOn. Reaches closed
        shadow roots and same-process frames. Returns the value (or the
        remote object when not by_value); raises when the node is gone.
        (resolveNode by backend id needs no DOM.enable.)"""
        obj = ws.call("DOM.resolveNode", backendNodeId=int(backend))["object"]
        r = ws.call("Runtime.callFunctionOn", objectId=obj["objectId"], functionDeclaration=fn,
                    arguments=[{"value": a} for a in args], returnByValue=by_value, awaitPromise=True)
        if "exceptionDetails" in r:
            ex = r["exceptionDetails"]
            raise RuntimeError(ex.get("exception", {}).get("description") or ex.get("text"))
        return r.get("result", {}).get("value") if by_value else r.get("result", {})

    def _js_on(self, ws, find, fn, args=()):
        """`fn` applied to the element `find` (a `_find_js` expression)
        resolves to, or _MISSING when it resolves to nothing."""
        return self._eval(ws, f"""(() => {{ const el = {find};
            if (!el) return {json.dumps(_MISSING)};
            return ({fn}).apply(el, {json.dumps(list(args))}); }})()""")

    def _on_element(self, ws, fn, args=(), selector="", ref="", text="", x=None, y=None, backend=None):
        """Apply `fn` to the target: the stamped ref (JS, as OpenBot); then,
        when the AX snapshot gave one, the backend node; then `_find_js`'s
        text / coordinate guesses. Raises 'Element not found' when all miss."""
        if backend is not None:
            out = self._js_on(ws, _find_js(selector, ref, "", strict=True), fn, args)
            if out != _MISSING:
                return out
            try:
                return self._on_node(ws, backend, fn, args)
            except Exception:
                pass  # the node is gone (re-render); fall back to text / position
        out = self._js_on(ws, _find_js(selector, ref, text, x, y), fn, args)
        if out == _MISSING:
            raise RuntimeError(f"Element not found: {ref or selector or text!r}")
        return out

    def upload(self, path, ref="", text="", x=None, y=None, backend=None):
        """Put a local file into a file input. With ref: that element if it is a
        file input, else the file input it labels / the nearest one in its form.
        Without ref: the first file input on the page."""
        if not os.path.isfile(path):
            raise RuntimeError(f"no such file: {path}")
        files = [os.path.abspath(path)]

        def by_backend(ws):
            """The backend node's file input, set by object id; False when the
            ref is reachable from the document (the JS path handles it) or the
            node cannot be resolved."""
            if backend is None or self._eval(ws, f"!!{_find_js('', ref, '', strict=True)}"):
                return False
            try:
                inp = self._on_node(ws, backend, _UPLOAD_PICK_FN, by_value=False)
            except Exception:
                return False
            if not inp.get("objectId") or inp.get("subtype") == "null":
                return False
            ws.call("DOM.setFileInputFiles", files=files, objectId=inp["objectId"])
            return True

        def f(ws):
            if not by_backend(ws):
                found = self._eval(ws, f"""(() => {{
                    document.querySelectorAll('[data-sb-upload]').forEach(e => e.removeAttribute('data-sb-upload'));
                    let el = {_find_js("", ref, text, x, y) if (ref or text) else "null"};
                    const isFile = e => e && e.tagName === 'INPUT' && e.type === 'file';
                    let inp = isFile(el) ? el : null;
                    if (!inp && el) {{
                      if (el.tagName === 'LABEL' && el.control && isFile(el.control)) inp = el.control;
                      if (!inp) inp = el.querySelector('input[type=file]');
                      if (!inp && el.closest('form')) inp = el.closest('form').querySelector('input[type=file]');
                      if (!inp) {{  // nearest file input on the page
                        const r = el.getBoundingClientRect(); let best = null, bd = Infinity;
                        document.querySelectorAll('input[type=file]').forEach(i => {{ const q = i.getBoundingClientRect();
                          const d = Math.hypot(q.left - r.left, q.top - r.top); if (d < bd) {{ bd = d; best = i; }} }});
                        inp = best;
                      }}
                    }}
                    if (!inp) inp = document.querySelector('input[type=file]');
                    if (!inp) return false;
                    inp.setAttribute('data-sb-upload', '1'); return true; }})()""")
                if not found:
                    raise RuntimeError("no file input on this page; click the upload button first so the site adds one")
                self._dom(ws)
                root = ws.call("DOM.getDocument", depth=0)["root"]["nodeId"]
                node = ws.call("DOM.querySelector", nodeId=root, selector="[data-sb-upload]")["nodeId"]
                ws.call("DOM.setFileInputFiles", files=files, nodeId=node)
            time.sleep(1.0)  # let the site's change handler run (preview, auto-submit)
        return self._run(f)[1]

    def list_files(self, folder, limit=20):
        """[{name, size, mtime, path}] newest first; `path` is absolute."""
        try:
            names = [n for n in os.listdir(folder) if not n.endswith(".crdownload") and not n.startswith(".")]
        except OSError:
            return []
        out = []
        for n in names:
            p = os.path.join(folder, n)
            try:
                st = os.stat(p)
                out.append({"name": n, "size": st.st_size, "mtime": st.st_mtime, "path": os.path.abspath(p)})
            except OSError:
                pass
        out.sort(key=lambda d: -d["mtime"])
        return out[:limit]

    def list_downloads(self, limit=20):
        return self.list_files(self.downloads, limit)

    def _run(self, fn, timeout=30, shoot=None):
        """Open a CDP connection, run fn(ws), record url + screenshot, close.
        shoot=None follows `self.shoot_actions`; True/False forces it."""
        if shoot is None:
            shoot = self.shoot_actions
        with self.lock:
            self._checkpoint()
            ws, sess = self._connect(timeout)
            try:
                clip = self._clipboard(ws)
                try:
                    out = fn(ws)
                except Exception:
                    if ws.dialog:  # the action's dialog withheld a reply: settle it now or every later action hangs on it too
                        self._settle_dialog(ws)
                    raise
                dialog = self._settle_dialog(ws)
                info = self._where(ws)
                if dialog:
                    info["dialog"] = dialog
                copied = self._clipboard(ws) if clip is not None else None
                if copied and copied != clip:  # a Copy / Copy link button the action pressed: the bot can see it now
                    info["copied"] = copied
                # window.json: session.json is removed with the quit, so this is the record of the page a wake
                # (Browser.start) brings back. The driven tab's row only; tabs() rewrites the whole window.
                self._note_page(info.get("url") or "", info.get("title") or "")
                if shoot:
                    self._shoot(ws)
                return out, info
            finally:
                ws.close()

    def _where(self, ws):
        """url + title after an action. A navigation still in flight (the wait gave up on a slow page) can
        destroy the context under the first evaluate; one short retry, then Chrome's history as the fallback."""
        expr = "({url: location.href, title: document.title})"
        for attempt in range(2):
            try:
                return self._eval(ws, expr) or {}
            except RuntimeError:
                if attempt:
                    break
                time.sleep(0.2)
        try:
            h = ws.call("Page.getNavigationHistory")
            e = h["entries"][h["currentIndex"]]
            return {"url": e.get("url"), "title": e.get("title")}
        except Exception:
            return {}

    @staticmethod
    def _settle_dialog(ws):
        """If the last action opened alert()/confirm()/prompt(), every evaluate
        would hang until it is closed. Probe briefly (skipped when the socket already saw it open);
        accept it and return its message so the model learns what popped up."""
        if not ws.dialog:
            try:
                ws.call("Runtime.evaluate", _timeout=3, expression="1", returnByValue=True)
                if ws.dialog_seen:  # it opened during the action and the live view (watching) already accepted it: still worth telling
                    d, ws.dialog_seen = ws.dialog_seen, None
                    return f"{d.get('type', 'dialog')}: {d.get('message', '')}".strip()
                return None
            except socket.timeout:
                pass
        d = ws.dialog or {}
        try:
            ws.call("Page.handleJavaScriptDialog", accept=True)
        except Exception:
            return None
        ws.dialog = ws.dialog_seen = None
        return f"{d.get('type', 'dialog')}: {d.get('message', '')}".strip()

    def _clipboard(self, ws):
        """Text on headless Chrome's clipboard, None when unreadable. That clipboard is private to the bot's
        Chrome (measured), so a page's Copy link lands where no ⌘V outside it reaches; read before and after an
        action, a change is what the action copied. Never headed: a popped-out Chrome shares the Mac's real
        pasteboard, and whatever the user copied there (a password) must not reach the transcript."""
        if self.headed():
            return None
        try:
            return self._eval(ws, "navigator.clipboard ? navigator.clipboard.readText().catch(() => null) : null")
        except Exception:  # noqa: BLE001 — a page mid-navigation, an unfocused document
            return None

    @staticmethod
    def _eval(ws, expr):
        r = ws.call("Runtime.evaluate", expression=expr, returnByValue=True, awaitPromise=True)
        if "exceptionDetails" in r:
            ex = r["exceptionDetails"]
            raise RuntimeError(ex.get("exception", {}).get("description") or ex.get("text"))
        return r.get("result", {}).get("value")

    def _nav(self, ws, url, settle=GOTO_SETTLE_S):
        """Navigate and wait for the page to settle. Returns the error text when Chrome refused the URL
        (net error) or turned it into a download: no load is coming then, so there is nothing to wait for."""
        ws.mark()
        r = ws.call("Page.navigate", url=_with_scheme(url))
        if r.get("errorText") or r.get("isDownload"):
            return r.get("errorText") or "the URL is a download, not a page"
        # No loaderId = a same-document move (a hash on the current page): the page never reloads.
        ws.wait_loaded(settle if r.get("loaderId") else 1)
        time.sleep(0.4)
        return None

    def _shoot(self, ws):
        os.makedirs(self.cache_dir, exist_ok=True)
        # Never pass a clip. A clipped/scaled capture makes Chrome apply a
        # temporary viewport emulation and undo it; the screencast shows that as
        # the page shrinking and snapping back on every screenshot. Take the plain
        # viewport at native device pixels and normalise to VIEWPORT afterwards
        # with sips (macOS built-in), so the agent's coordinates and vision cost
        # do not depend on LIVE_SCALE.
        r = ws.call("Page.captureScreenshot", format="png")
        tmp = self.shot_path + ".tmp.png"
        with open(tmp, "wb") as f:
            f.write(base64.b64decode(r["data"]))
        # Fit to the viewport width only: the CSS viewport is shorter than the window (Chrome's UI takes
        # the rest, 1280x713 today), so forcing 1280x800 stretched the image and the model's clicks landed low.
        _sips(tmp, tmp, "-Z", str(VIEWPORT[0]))
        os.replace(tmp, self.shot_path)
        # Small JPEG of the same frame for the transcript (bot.py files it per step).
        self.thumb_bytes = None
        tj = self.shot_path + ".thumb.jpg"
        try:
            if _sips(self.shot_path, tj, "-s", "format", "jpeg", "-s", "formatOptions", "50",
                     "-Z", str(int(VIEWPORT[0] * 0.4))):
                with open(tj, "rb") as f:
                    self.thumb_bytes = f.read()
        except Exception:
            self.thumb_bytes = None

    def shot_ts(self):
        try:
            return os.path.getmtime(self.shot_path)
        except OSError:
            return 0

    # -- actions -----------------------------------------------------------
    def goto(self, url, settle=GOTO_SETTLE_S):
        """`settle`: longest wait for the page; the live view passes NAV_SETTLE_S (the user sees it stream)."""
        err, info = self._run(lambda ws: self._nav(ws, url, settle))
        if err:
            info["error"] = err
        return info

    def _history(self, delta):
        def f(ws):
            h = ws.call("Page.getNavigationHistory")
            i = h["currentIndex"] + delta
            if 0 <= i < len(h["entries"]):
                ws.mark()
                ws.call("Page.navigateToHistoryEntry", entryId=h["entries"][i]["id"])
                ws.wait_loaded(NAV_SETTLE_S, url=h["entries"][i].get("url"))
                time.sleep(0.3)
        return self._run(f, timeout=INTERACT_TIMEOUT_S)[1]

    def forward(self):
        return self._history(+1)

    def back(self):
        return self._history(-1)

    def reload(self):
        def f(ws):
            ws.mark()
            ws.call("Page.reload")
            ws.wait_loaded(NAV_SETTLE_S)
        return self._run(f, timeout=INTERACT_TIMEOUT_S)[1]

    def scroll(self, direction="down", ref="", text="", x=None, y=None, backend=None):
        """Scroll like a user: a mouse wheel at the viewport centre, so apps whose
        body is overflow:hidden and whose feed lives in an inner scroller
        (LinkedIn, Gmail, Twitter) move too. If nothing moved, fall back to the
        largest scrollable container, then to the window. With ref/text, scroll
        that element into view instead (direction ignored)."""
        dy = 600 if direction == "down" else -600
        probe = """(() => { const els = [document.scrollingElement, ...document.querySelectorAll('*')];
            return els.reduce((a, e) => a + (e ? e.scrollTop : 0), 0); })()"""
        def f(ws):
            if ref or text or backend is not None:
                self._on_element(ws, _SCROLL_FN, (), "", ref, text, x, y, backend)
                time.sleep(0.4)
                return
            before = self._eval(ws, probe) or 0
            cx, cy = self.viewport[0] // 2, self.viewport[1] // 2
            ws.call("Input.dispatchMouseEvent", type="mouseMoved", x=cx, y=cy)
            ws.notify("Input.dispatchMouseEvent", type="mouseWheel", x=cx, y=cy, deltaX=0, deltaY=dy)
            time.sleep(0.4)
            if (self._eval(ws, probe) or 0) != before:
                return
            self._eval(ws, f"""(() => {{
                const cands = [...document.querySelectorAll('*')].filter(e => {{
                  const s = getComputedStyle(e);
                  return /(auto|scroll)/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 50 && e.clientHeight > 200; }});
                cands.sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth);
                const el = cands[0] || document.scrollingElement;
                el.scrollBy(0, {dy}); window.scrollBy(0, {dy}); }})()""")
            time.sleep(0.4)
        return self._run(f)[1]

    def hover(self, ref="", selector="", text="", x=None, y=None, backend=None):
        """Real mouse move over an element (opens hover menus), no click."""
        def f(ws):
            box = self._on_element(ws, _HOVER_FN, (), selector, ref, text, x, y, backend)
            ws.call("Input.dispatchMouseEvent", type="mouseMoved", x=box["x"], y=box["y"])
            time.sleep(0.7)
        return self._run(f)[1]

    def click(self, ref="", selector="", text="", x=None, y=None, backend=None):
        """Real mouse click at the element's centre (what a user does; works for
        rich editors and JS frameworks that ignore synthetic .click()). Falls
        back to el.click() when something else is layered over the element."""
        def f(ws):
            ws.mark()
            box = self._on_element(ws, _CLICK_FN, (), selector, ref, text, x, y, backend)
            if not box.get("clicked"):
                self._checkpoint()
                for t in ("mouseMoved", "mousePressed", "mouseReleased"):
                    ws.call("Input.dispatchMouseEvent", type=t, x=box["x"], y=box["y"], button="left", clickCount=1)
            ws.wait_loaded(3, grace=ACTION_GRACE_S)
            time.sleep(0.5)
        return self._run(f)[1]

    def type(self, text, ref="", selector="", label="", submit=False, x=None, y=None, backend=None):
        def f(ws):
            self._on_element(ws, _TYPE_FN, (), selector, ref, label, x, y, backend)
            self._checkpoint()
            ws.call("Input.insertText", text=text)
            if submit:
                self._checkpoint()
                ws.mark()
                for t in ("keyDown", "keyUp"):
                    ws.call("Input.dispatchKeyEvent", type=t, key="Enter", code="Enter",
                            windowsVirtualKeyCode=13, text="\r" if t == "keyDown" else "")
                ws.wait_loaded(8, grace=ACTION_GRACE_S)
                time.sleep(0.5)
        return self._run(f)[1]

    def press(self, key, ref="", text="", x=None, y=None, backend=None):
        """Press one key, optionally with modifiers: "Escape", "Enter", "Tab",
        "ArrowDown", "Control+a", "Meta+Enter", "Shift+Tab". With ref, focus
        that element first."""
        parts = [p for p in re.split(r"[+\-](?=.)", key.strip()) if p] or [key]
        mods_map = {"control": 2, "ctrl": 2, "alt": 1, "option": 1, "meta": 4, "cmd": 4, "command": 4, "shift": 8}
        mods = 0
        for p in parts[:-1]:
            mods |= mods_map.get(p.lower(), 0)
        k = parts[-1]
        aliases = {"esc": "Escape", "return": "Enter", "space": " ", "spacebar": " ", "del": "Delete",
                   "up": "ArrowUp", "down": "ArrowDown", "left": "ArrowLeft", "right": "ArrowRight",
                   "pageup": "PageUp", "pagedown": "PageDown", "backspace": "Backspace", "tab": "Tab", "enter": "Enter",
                   "escape": "Escape", "home": "Home", "end": "End", "delete": "Delete"}
        k = aliases.get(k.lower(), k) if len(k) > 1 else k
        code = k if len(k) > 1 else _CHAR_CODE.get(k, "")
        if len(k) == 1 and mods & 8 and code in _KEYS:
            k = _KEYS[code][2]  # "Shift+a" types "A", "Shift+1" types "!", as the keyboard would
        events = key_events(k, code, mods)
        def f(ws):
            if ref or text or backend is not None:
                self._on_element(ws, _FOCUS_FN, (), "", ref, text, x, y, backend)
            self._checkpoint()
            ws.mark()
            if events[0] == "insert":
                ws.call("Input.insertText", text=events[1])
            else:
                for params in events:
                    ws.call("Input.dispatchKeyEvent", **params)
            ws.wait_loaded(3 if k == "Enter" else 0.5, grace=ACTION_GRACE_S)
            time.sleep(0.4)
        return self._run(f)[1]

    def select(self, value, ref="", text="", x=None, y=None, backend=None):
        """Choose an option in a <select> by value or (case-insensitive, partial)
        label. Returns the chosen label in info['chosen']."""
        def f(ws):
            try:
                return self._on_element(ws, _SELECT_FN, (value,), "", ref, text, x, y, backend)
            except RuntimeError as e:
                if str(e).startswith("Element not found"):
                    return {"error": "not found"}
                raise
        out, info = self._run(f)
        if out.get("error"):
            raise RuntimeError(out["error"])
        info["chosen"] = out.get("chosen")
        return info

    def wait_for(self, text="", timeout=10):
        """Wait until `text` appears in the page (or just timeout seconds when
        no text). Returns info with found=True/False."""
        timeout = max(0.5, min(float(timeout or 10), 25))
        def f(ws):
            if not text:
                time.sleep(timeout)
                return True
            t0 = time.time()
            js = f"(document.body ? document.body.innerText : '').toLowerCase().includes({json.dumps(text.lower())})"
            while time.time() - t0 < timeout:
                try:
                    if self._eval(ws, js):
                        return True
                except RuntimeError:
                    pass  # a navigation finishing mid-poll destroys the context: keep polling the new page
                time.sleep(0.5)
            return False
        found, info = self._run(f)
        info["found"] = found
        return info

    def read(self, ref="", text="", x=None, y=None, limit=6000, backend=None):
        """Full text of one element (or the whole page when no ref), beyond the
        excerpt in the observation."""
        def f(ws):
            if ref or text or backend is not None:
                r = self._on_element(ws, _READ_FN_HIDING if self.hide_secrets else _READ_FN, (), "", ref, text,
                                     x, y, backend)
                return r or ""
            return self._eval(ws, "(document.body ? document.body.innerText : '')") or ""
        out, info = self._run(f)
        out = re.sub(r"[ \t]+\n", "\n", out)
        out = re.sub(r"\n{3,}", "\n\n", out)
        info["text"] = out[:limit] + (f"\n…[{len(out) - limit} more chars]" if len(out) > limit else "")
        return info

    # -- observation -------------------------------------------------------
    def _ax_elements(self, ws, n, vh):
        """The AX pass: Accessibility.getFullAXTree on the main frame and on
        every same-process child frame (out-of-process frames refuse and are
        skipped), the kept nodes resolved to DOM objects and stamped in one
        `callFunctionOn` per frame. Returns resolved records in document
        order (main frame, then child frames). Raises when the main tree
        cannot be read."""
        trees = [ws.call("Accessibility.getFullAXTree").get("nodes") or []]
        try:
            ft = ws.call("Page.getFrameTree").get("frameTree") or {}
            stack, kids = list(ft.get("childFrames") or []), []
            while stack and len(kids) < 8:
                fr = stack.pop(0)
                kids.append((fr.get("frame") or {}).get("id"))
                stack.extend(fr.get("childFrames") or [])
            for fid in kids:
                if not fid:
                    continue
                try:
                    trees.append(ws.call("Accessibility.getFullAXTree", frameId=fid).get("nodes") or [])
                except Exception:
                    pass  # out-of-process frame: its own target, not reachable from this session
        except Exception:
            pass
        group = "sb-snapshot"
        out, seen = [], set()
        # No DOM.enable here: resolveNode by backend id works without it, and
        # an enabled DOM agent streams a mutation event per change on busy pages.
        try:
            for nodes in trees:
                cands = [c for c in ax_candidates(nodes) if c["backend"] not in seen]
                seen.update(c["backend"] for c in cands)
                if not cands:
                    continue
                res = ws.call_many([("DOM.resolveNode", {"backendNodeId": c["backend"], "objectGroup": group})
                                    for c in cands])
                live = [(c, r["object"]["objectId"]) for c, r in zip(cands, res)
                        if isinstance(r, dict) and (r.get("object") or {}).get("objectId")]
                for i in range(0, len(live), 300):
                    chunk = live[i:i + 300]
                    r = ws.call("Runtime.callFunctionOn", objectId=chunk[0][1],
                                functionDeclaration=STAMP_FN_HIDING if self.hide_secrets else STAMP_FN,
                                arguments=[{"value": {"n": n, "vh": vh}}] + [{"objectId": o} for _, o in chunk],
                                returnByValue=True)
                    if "exceptionDetails" in r:
                        continue
                    val = (r.get("result") or {}).get("value") or {}
                    n = int(val.get("n") or n)
                    for (c, _), el in zip(chunk, val.get("els") or []):
                        if not el:
                            continue
                        rec = dict(c)
                        rec.update(el)
                        rec["text"] = c.get("text") or ""
                        out.append(rec)
        finally:
            try:
                ws.call("Runtime.releaseObjectGroup", objectGroup=group)
            except Exception:
                pass
        return out

    def _snapshot(self, ws):
        """The observation's elements (docs §5): the DOM scan, then the AX
        pass, merged. The DOM scan alone when the AX pass fails."""
        scan = self._eval(ws, SNAPSHOT_JS_HIDING if self.hide_secrets else SNAPSHOT_JS) or {}
        dom = scan.get("elements") or []
        vw, vh = scan.get("vw") or VIEWPORT[0], scan.get("vh") or VIEWPORT[1]
        try:
            ax = self._ax_elements(ws, int(scan.get("n") or len(dom)), vh)
        except Exception as e:  # noqa: BLE001
            if not self._ax_warned:
                log.warning("bots.browser: accessibility snapshot failed, using the DOM scan alone: %s", e)
                self._ax_warned = True
            ax = []
        return merge_elements(ax, dom, (vw, vh))

    def observe(self):
        """URL, title, interactive elements (with refs), visible text, tabs and
        downloads."""
        def f(ws):
            return {"elements": self._snapshot(ws),
                    "text": self._eval(ws, TEXT_JS) or ""}
        out, info = self._run(f, shoot=True)
        out.update(info)
        out["tabs"] = self.tabs()
        out["downloads"] = self.list_downloads(8)
        return out

    def screenshot(self, timeout=30):
        """Take a fresh screenshot; returns the absolute path of shot.png."""
        self._run(lambda ws: None, timeout=timeout, shoot=True)
        return self.shot_path

    def screenshot_jpeg(self, max_width=1280, quality=60):
        """The current frame as JPEG bytes (the agent engine's `screenshot`
        tool result): a fresh capture through `_shoot`, then sips converts a
        copy, at most `max_width` wide, aspect kept."""
        with self.lock:
            self._run(lambda ws: None, shoot=True)
            tmp = self.shot_path + f".{os.getpid()}-{threading.get_ident()}.jpg"
            try:
                args = ["-s", "format", "jpeg", "-s", "formatOptions", str(int(quality))]
                w = _sips_width(self.shot_path)
                if w and w > int(max_width):
                    args += ["--resampleWidth", str(int(max_width))]
                if not _sips(self.shot_path, tmp, *args):
                    raise RuntimeError("could not convert the screenshot to JPEG (sips failed)")
                with open(tmp, "rb") as f:
                    return f.read()
            finally:
                try:
                    os.remove(tmp)
                except OSError:
                    pass


class Browser(BrowserTargets, PageActions):
    """One bot's view of a `BrowserProcess` (`BrowserTargets`' docstring) with every page action
    (`PageActions`). Its targets come first, so the port-bound hooks (`headed`, `viewport`, `tabs`,
    `_note_page`, `_connect`) are today's."""

    def _status(self, probe):
        """`running` is this bot's: Chrome up AND this view has a window in it (a sleeping bot on a Chrome
        another bot keeps busy is asleep). url/title are the driven tab's, from window.json."""
        sess = self.session() or {}
        tabs = self.win.get("tabs") or []
        try:
            row = tabs[self.win.get("active") or 0]
        except (IndexError, TypeError):
            row = tabs[0] if tabs else {}
        has_window = bool(self.win.get("windows")) and self.win.get("pid") == sess.get("pid") and bool(sess.get("pid"))
        running = has_window and (self.alive(sess) if probe else True)
        return {"running": running, "url": row.get("url") or None, "title": row.get("title") or None,
                "headed": bool(sess.get("headed")), "sealed": self.sealed(), "encrypt": self.encrypt}

    def status(self):
        return self._status(True)

    def status_cached(self):
        """Like status() but trusts the session file instead of probing Chrome."""
        return self._status(False)
