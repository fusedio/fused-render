"""What Claude's features ask of a window's Chrome-backed tabs (SPEC §58
BT-39, D1813): the methods `browser_views.BrowserViews` gives the chat's
browser tools (`browser_drive`), the quick actions and listening, over the
DevTools pages of `browser_chrome`. Same names, same answers, same rules.

`ClaudeSide` is mixed into `browser_chrome.ChromeTabs`. Everything runs on the
host's loop thread unless it says otherwise. The state it keeps for one view
lives on its `Page` (`Drive`), and goes with it.

WHOSE INPUT IS WHOSE. The person's clicks and keys come in on their viewer's
socket (`person_did`); the tools' go straight to `Page.call`. Only the first
are recorded for the chat ("Since your last action the person: …"), and only
as what they landed on, never what was typed.
"""
from __future__ import annotations

import json
import logging
import queue
import sys
import threading
import time

from fused_render import browser_policy as bp

logger = logging.getLogger(__name__)

_KEYS = {"Enter": "key:Enter", "Tab": "key:Tab", "Escape": "key:Escape"}
_ALT, _CTRL, _META = 1, 2, 4  # DevTools' modifier bits


#: A page whose window went is frozen until one draws it again (`Page.freeze`).
FROZEN = "the app's window is reconnecting or was just reloaded; try again in a few seconds"


class Drive:
    """One view's state for the chat's tools (`browser_views._Entry`'s)."""

    __slots__ = ("tool_press", "dialogs", "failed", "watched", "log", "logged_url", "recent", "recent_url")

    def __init__(self) -> None:
        self.tool_press = 0.0
        self.dialogs: dict | None = None
        self.failed: dict | None = None
        self.watched = False
        self.log: list = []
        self.logged_url: str | None = None
        self.recent: list = []
        self.recent_url: str | None = None


def _append(log: list, item: dict) -> None:
    if log and log[-1] == item and item.get("how") == "type":
        return  # one "typed in" per field run
    log.append(item)
    del log[:-bp.PERSON_LOG_MAX]


#: What the shell says of the microphone it could not open -> the tab's line.
_MIC_WHY = {
    "denied": "Your microphone is not heard: allow it for this page in your browser.",
    "missing": "Your microphone is not heard: this computer has none your browser can use.",
    "ended": "Your microphone is not heard any more: your browser stopped it.",
}
_MIC_FAILED = "Your microphone is not heard: it did not start in your browser."


class ShellMic:
    """The person's microphone for one listening tab (`browser_listen`'s mic
    source): the shell document captures it (`browser-chrome-mic.ts`; their
    browser asks them) and sends 16 kHz mono 16-bit PCM down the window's
    socket. In memory only, on its way to the recogniser."""

    #: Pieces waiting for a recogniser that is behind; past it they are dropped.
    MAX_WAITING = 300

    def __init__(self, tabs, vid: str, feed, opened, lost) -> None:
        self._tabs, self._vid, self._feed, self._opened, self._lost = tabs, vid, feed, opened, lost
        self._q: queue.SimpleQueue = queue.SimpleQueue()
        self._stopped = self._on = False

    def start(self) -> None:
        threading.Thread(target=self._run, name="listen-mic", daemon=True).start()
        self._tabs.post(lambda: self._stopped or self._tabs.mic_wanted(self._vid, self))

    def stop(self) -> None:
        self._stopped = True
        self._q.put(None)
        self._tabs.post(lambda: self._tabs.mic_done(self._vid, self))

    def told(self, on: bool, why: str) -> None:
        if on and self._on:
            return  # said again for another tab of the window
        self._on = on
        self._q.put(on if on else _MIC_WHY.get(why, _MIC_FAILED))

    def hear(self, pcm: bytes) -> None:
        if self._on and not self._stopped and self._q.qsize() < self.MAX_WAITING:
            self._q.put(pcm)

    def _run(self) -> None:
        while True:
            item = self._q.get()
            if item is None or self._stopped:
                return
            try:
                if isinstance(item, bytes):
                    self._feed(item)
                elif item is True:
                    self._opened()
                else:
                    self._lost(item)
            except Exception:  # noqa: BLE001 — the tab's side still listens
                logger.info("listen: the microphone did not start")
                self._lost(_MIC_FAILED)


class WindowRef:
    """The window that has view ``vid`` now, for a chat bound to it. View ids
    are this host's own, never used twice: a window whose socket dropped and
    came back with that view is still the chat's."""

    #: How long a view that went with its window (`window_gone`) may be made
    #: again before it counts as closed.
    AWAY_S = 10.0

    def __init__(self, host, vid: str) -> None:
        self._host, self._vid = host, vid

    def __call__(self):
        return next((t for t in list(self._host.windows.values()) if self._vid in t._views), None)

    def away(self) -> bool:
        """Not closed, only not drawn again yet: its window is reconnecting,
        or its page was reloaded."""
        tabs = self()
        if tabs is not None:
            entry = tabs._views.get(self._vid)
            return entry is not None and entry.deadline is not None
        if any(self._vid in t.left for t in list(self._host.windows.values())):
            return True
        if any(self._vid in t._views or self._vid in t.left for t in list(self._host.parked.values())):
            return True
        return time.monotonic() - self._host.dropped.get(self._vid, -1e9) < self.AWAY_S


class ClaudeSide:
    """`browser_chrome.ChromeTabs`' half for the chat's tools."""

    #: The shell document says when the person is in it (`message`, op "front").
    seen = 0.0
    visible = True

    #: `Page._prime` registers listening's page script itself.
    primes_itself = True
    #: Chrome sizes the chat's pictures itself (`browser_drive._screenshot`).
    small_shots = True
    #: `browser_listen.start` starts the recogniser on a thread of its own.
    starts_off_thread = True

    def post(self, fn) -> None:
        """``fn()`` on the tabs' thread, soon. Any thread."""
        self.host.loop.post(fn)

    # ---- listening

    def _other(self, msg: dict) -> None:
        if msg["op"] == "listen":
            self._listen(msg["id"], msg["on"])
        elif msg["op"] == "perm":
            self._perm(msg)

    def _listen(self, vid: str, on: bool) -> None:
        """The bar's Listen switch, as `BrowserViews._listen`."""
        from fused_render import browser_listen

        if not on:
            if not browser_listen.stop(self, vid, "off"):
                self._emit(bp.listen_event(vid, "off"))
            return
        out = browser_listen.start(self, vid, by="person")
        if out.get("error"):
            self._emit(bp.listen_event(vid, "error", out["error"]))

    def _close(self, vid: str) -> None:
        listen = sys.modules.get("fused_render.browser_listen")
        if listen is not None and vid in self._views:
            listen.view_closed(self, vid)  # its switch goes off with it, for good
        super()._close(vid)

    def window_gone(self) -> None:
        """The window's socket ended. Its pages wait for a reload to draw them
        again (`ChromeTabs.park`), but nothing hears or sees meanwhile: every
        tab stops listening, and a page that was let to the camera or the
        microphone is closed at once (made again on its address if the window
        comes back)."""
        listen = sys.modules.get("fused_render.browser_listen")
        now = time.monotonic()
        self.host.dropped = {v: t for v, t in self.host.dropped.items() if now - t < WindowRef.AWAY_S}
        for vid, entry in list(self._views.items()):
            if listen is not None and listen.session_of(self, vid) is not None:
                listen.view_closed(self, vid)
                entry.handle.call("Runtime.evaluate", {"expression": listen.STOP_JS})
            if entry.handle.media_given:
                self.host.dropped[vid] = now
                self._close(vid)

    def view_moved(self, was: str, vid: str) -> None:
        """After a reload the page of view ``was`` is this window's ``vid``:
        so are the chat bound to it and a call's notes still being written."""
        drive = sys.modules.get("fused_render.browser_drive")
        if drive is not None:
            drive.view_moved(was, self, vid)
        calls = sys.modules.get("fused_render.browser_call_chat")
        if calls is not None:
            calls.view_moved(was, self, vid)

    def mic_source(self, vid: str, feed, opened, lost) -> ShellMic:
        return ShellMic(self, vid, feed, opened, lost)

    def mic_wanted(self, vid: str, mic: ShellMic) -> None:
        self.mics[vid] = mic
        self._emit({"type": "mic", "on": True})  # answered by `mic_told`, each time

    def mic_done(self, vid: str, mic: ShellMic) -> None:
        if self.mics.get(vid) is mic:
            self.mics.pop(vid)
        if not self.mics:
            self._emit({"type": "mic", "on": False})

    def mic_told(self, body: str) -> None:
        """The shell's word on the microphone it was asked for."""
        try:
            msg = json.loads(body)
        except ValueError:
            return
        for mic in list(self.mics.values()):
            mic.told(msg.get("on") is True, str(msg.get("why") or ""))

    # ---- which view

    def _claude(self, vid: str) -> Drive | None:
        entry = self._views.get(vid)
        return entry.handle.claude if entry is not None else None

    def _live(self, vid: str):
        entry = self._views.get(vid)
        return entry if entry is not None and entry.deadline is None else None

    # ---- which tab, which window

    def fronted(self, on: bool, visible: bool) -> None:
        self.visible = visible
        if on:
            self.seen = time.monotonic()

    def shown_id(self) -> str | None:
        for entry in self._views.values():
            if entry.deadline is None and entry.shown:
                return entry.id
        front = self._live(self._front) if self._front else None
        return front.id if front is not None else None

    def view_ids(self) -> list:
        return [vid for vid, e in self._views.items() if e.deadline is None]

    def has_view(self, vid: str) -> bool:
        return self._live(vid) is not None

    def view_state(self, vid: str) -> dict | None:
        entry = self._views.get(vid)
        if entry is None:
            return None
        page = entry.handle
        return {"url": page.url or entry.asked, "loading": bool(page.loading), "back": bool(page.back),
                "shown": entry.shown, "chat": entry.chat,
                "input": True}  # its page takes real input off screen too (measured)

    def tab_list(self) -> list:
        shown = self.shown_id()
        return [{"vid": vid, "url": e.handle.url or e.asked or "", "title": e.handle.title or "",
                 "profile": e.profile, "chat": e.chat, "shown": vid == shown}
                for vid, e in self._views.items() if e.deadline is None]

    # ---- moving it

    def load(self, vid: str, url: str) -> bool:
        entry = self._views.get(vid)
        if entry is None:
            return False
        self._load(entry, url)
        return True

    def go_back(self, vid: str) -> bool:
        return self._go(vid, "back")

    def go_forward(self, vid: str) -> bool:
        return self._go(vid, "forward")

    def _go(self, vid: str, do: str) -> bool:
        entry = self._views.get(vid)
        if entry is None or not getattr(entry.handle, do):
            return False
        entry.handle.nav(do)
        return True

    def open_shown(self, url: str) -> bool:
        return self.enabled and bp.is_web_url(url) and self._emit(bp.open_event(url, None, None, fresh=True))

    def show_view(self, vid: str) -> bool:
        return self.enabled and self.has_view(vid) and self._emit({"type": "show", "id": vid})

    def tell_drive(self, vid: str, on: bool, chat: str | None = None) -> None:
        if self.enabled and vid in self._views:
            self._emit(bp.drive_event(vid, on, chat))

    def keep_awake(self, vid: str, on: bool) -> None:
        """Nothing to do: every tab's page is in a Chrome window of its own
        and never hidden from it, on screen here or not."""

    # ---- its DevTools

    def devtools_batch(self, vid: str, calls: list, timeout: float = 10.0) -> list:
        """`BrowserViews.devtools_batch`: every ``(method, params)`` sent in
        order, one result dict or RuntimeError each. Any thread but the loop."""
        if self.host.loop.on_loop():
            raise RuntimeError("devtools_batch waits for the tabs' thread: never call it there")
        calls = list(calls)
        out: list = [None] * len(calls)
        entry = self._views.get(vid)
        if entry is None:
            raise RuntimeError("the browser tab is gone")
        page = entry.handle
        if page.frozen:
            raise RuntimeError(FROZEN)
        box: queue.SimpleQueue = queue.SimpleQueue()
        for i, (method, params) in enumerate(calls):
            page.call(method, params or {}, lambda r, e, i=i: box.put((i, r, e)))
        end = time.monotonic() + timeout
        for _ in calls:
            while True:
                try:
                    i, result, error = box.get(timeout=max(0.0, min(0.5, end - time.monotonic())))
                    break
                except queue.Empty:
                    if page.frozen:  # its window went meanwhile: a frozen page does not answer
                        raise RuntimeError(FROZEN) from None
                    if time.monotonic() >= end:
                        raise TimeoutError("the browser tab did not answer in %.0f s" % timeout) from None
            out[i] = RuntimeError("%s: %s" % (calls[i][0], error)) if error else (result or {})
        return out

    def pixel_ratio(self, vid: str) -> float:
        """Device pixels per CSS pixel of the tab's page, by our own account."""
        entry = self._views.get(vid)
        return max(0.1, self.dpr * (entry.handle.zoom if entry is not None else 1.0))

    def devtools(self, vid: str, method: str, params: dict | None = None, timeout: float = 10.0) -> dict:
        res = self.devtools_batch(vid, [(method, params or {})], timeout)[0]
        if isinstance(res, Exception):
            raise res
        return res

    # ---- the tools' presses, the page's dialogs

    def tool_pressed(self, vid: str) -> None:
        c = self._claude(vid)
        if c is not None:
            c.tool_press = self._now()

    def _spend_press(self, vid: str) -> bool:
        c = self._claude(vid)
        if c is not None and bp.activated(self._now(), c.tool_press, 0.0):
            c.tool_press = 0.0  # the chat's own click is spent, the person's kept
            return True
        return super()._spend_press(vid)

    def catch_dialogs(self, vid: str, accept: bool) -> None:
        c = self._claude(vid)
        if c is not None:
            c.dialogs = {"accept": bool(accept), "seen": []}
            c.failed = None

    def release_dialogs(self, vid: str) -> dict:
        c = self._claude(vid)
        if c is None:
            return {"dialogs": [], "failed": None}
        held, c.dialogs = c.dialogs, None
        return {"dialogs": (held or {}).get("seen", []), "failed": c.failed}

    def dialog_caught(self, vid: str, kind: str, text) -> bool | None:
        """A page dialog while the chat's tools hold it: True OK, False
        cancel; None when they do not (the person's dialog). Leaving a page
        is never asked while a tool moves it, as on macOS."""
        c = self._claude(vid)
        if c is None or c.dialogs is None:
            return None
        if kind == "beforeunload":
            return True
        ok = kind == "alert" or c.dialogs["accept"]
        c.dialogs["seen"].append({"kind": kind, "text": str(text)[:300], "answer": "ok" if ok else "cancel"})
        return ok

    def view_failed(self, vid: str, code: int, url: str | None, text: str) -> None:
        c = self._claude(vid)
        if c is not None and code != bp.ERR_ABORTED:
            c.failed = {"url": url, "code": code, "text": text}
        super().view_failed(vid, code, url, text)

    # ---- what the person did

    def person_did(self, vid: str, method: str, p: dict) -> None:
        """One command of the person's viewer, before it is sent: a press or
        a key is described where it lands."""
        c = self._claude(vid)
        if c is None:
            return
        self.fronted(True, True)
        if p.get("type") in ("mousePressed", "keyDown", "rawKeyDown"):
            self._views[vid].handle.media_quiet = False
        if method == "Input.dispatchMouseEvent" and p.get("type") == "mousePressed":
            try:
                where = "document.elementFromPoint(%f, %f)" % (float(p.get("x")), float(p.get("y")))
            except (TypeError, ValueError):
                return
            how = "click"
        elif method == "Input.insertText":
            where, how = "document.activeElement", "type"
        elif method == "Input.dispatchKeyEvent" and p.get("type") in ("keyDown", "rawKeyDown"):
            key, mods = str(p.get("key") or ""), p.get("modifiers") or 0
            mods = mods if isinstance(mods, int) else 0
            # AltGr is Ctrl+Alt on Windows: a character, not a shortcut.
            if mods & _META or (mods & _CTRL and not mods & _ALT) or key.startswith("Arrow") \
                    or key in ("Shift", "Control", "Alt", "AltGraph", "Meta", "CapsLock"):
                return
            where, how = "document.activeElement", _KEYS.get(key, "type")
        else:
            return
        if not c.watched and how not in ("click", "key:Enter"):
            return  # the quick actions read only clicks and an Enter (D1748)
        page = self._views[vid].handle

        def said(result) -> None:
            val = (result or {}).get("value")
            if not isinstance(val, dict):
                return
            if val.get("how") in ("click", "key:Enter"):
                c.recent.append(val)
                del c.recent[:-bp.PERSON_LOG_MAX]
            if c.watched:
                _append(c.log, val)

        # In this app's own world: the page's scripts have no say in what is told.
        page.evaluate("(%s)(%s, %s)" % (bp.DESCRIBE_FN, where, json.dumps(how)), said)

    def _flush_state(self, vid: str) -> None:
        super()._flush_state(vid)
        entry, c = self._views.get(vid), self._claude(vid)
        url = (entry.last_state or {}).get("url") if entry is not None else None
        if not url:
            return
        if url != c.recent_url:
            if c.recent and c.recent[-1].get("how") != "nav" and c.dialogs is None:
                c.recent.append({"how": "nav"})  # a move the person's action made
                del c.recent[:-bp.PERSON_LOG_MAX]
            c.recent_url = url
        if c.watched and c.dialogs is None and url != c.logged_url and c.log:
            # A move the person caused: their press or key came first.
            if c.log[-1].get("how") == "nav":
                c.log[-1]["url"] = url
            else:
                _append(c.log, {"how": "nav", "url": url})
            c.logged_url = url
        if c.dialogs is not None or not c.watched:
            c.logged_url = url

    def take_person_log(self, vid: str) -> list:
        c = self._claude(vid)
        if c is None:
            return []
        c.watched = True
        log, c.log = c.log, []
        c.logged_url = self._views[vid].handle.url or c.logged_url
        return log

    def recent_actions(self, vid: str) -> list:
        c = self._claude(vid)
        return list(c.recent) if c is not None else []
