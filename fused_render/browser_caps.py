"""What a browser-tab host can do (D1810, SPEC §58 BT-36): the one place its
capabilities are worked out. The host says them in its `hello` event
(`browser_policy.hello_event`) and the UI draws only what they allow, so a
control that cannot work on a host is never drawn there. `server_caps` says
the same of this server's own app, in `/api/config`: the chat's side reads
that one, whatever window it is shown in.

  * `drive`:  the chat's `browser_*` tools can act on this host's tabs;
  * `listen`: a tab's call can be heard AND transcribed here;
  * `perm`:   the host answers the `perm` op (site permissions, BT-31);
  * `media`:  pages can use the camera and the microphone;
  * `share`:  pages can share the screen.

`host_caps` is pure. Importable everywhere, the Linux window host's process
included: nothing heavy at module level, and that host never asks for the
recogniser (it cannot tap a tab's sound).
"""
from __future__ import annotations

import logging
import threading

logger = logging.getLogger(__name__)

CAPS = ("drive", "listen", "perm", "media", "share")

#: The macOS app's Chromium windows (`browser_views`).
CHROMIUM = "chromium"
#: The Linux app's WebKitGTK windows (`supervisor/_linux/browser_tabs`).
WEBKITGTK = "webkitgtk"

#: A headless Chrome of this server's, where no window has a host (`browser_chrome`, D1812).
CHROME = "chrome"

#: What each host is built to do. A capability also needs its machine fact.
HOSTS = {
    CHROMIUM: frozenset(CAPS),
    WEBKITGTK: frozenset({"media", "share"}),
    CHROME: frozenset({"drive", "listen", "perm", "media"}),
}


def host_caps(host: str, *, drive: bool, recogniser: bool,
              media: bool = True, share: bool = True) -> dict:
    """``host``'s capabilities on this machine: ``drive`` = the chat's tools
    can reach it now, ``recogniser`` = a speech recogniser can run here,
    ``media`` / ``share`` = its pages have those APIs. An unknown host can do
    nothing."""
    can = HOSTS.get(host, frozenset())
    facts = {"drive": drive, "listen": recogniser, "perm": True, "media": media, "share": share}
    return {c: c in can and bool(facts[c]) for c in CAPS}


def clean(caps) -> dict:
    """``caps`` with every key, as plain booleans; anything else is False."""
    caps = caps if isinstance(caps, dict) else {}
    return {c: caps.get(c) is True for c in CAPS}


# ---- can a recogniser run on this machine ------------------------------------------

_lock = threading.Lock()
#: The one answer of this process; None until the probe has it.
_known: bool | None = None
_asking = False
_waiting: list = []


def _probe() -> bool:
    try:
        from fused_render import browser_listen

        rec = browser_listen.FACTORIES["recognizer"]
        problem = getattr(rec, "problem", None)
        why = problem() if problem is not None else None
    except Exception:  # noqa: BLE001 — unknown means "cannot listen"
        logger.warning("the speech recogniser could not be asked", exc_info=True)
        return False
    if why:
        logger.info("no speech recogniser here: %s", why)
    return not why


def _work() -> None:
    global _asking, _known
    now = _probe()
    with _lock:
        _known, _asking = now, False
        then = list(_waiting)
        _waiting.clear()
    for fn in then:
        try:
            fn(now)
        except Exception:  # noqa: BLE001 — the asker is gone
            logger.debug("recogniser answer not taken", exc_info=True)


def recogniser_runs(then=None) -> bool | None:
    """Can a speech recogniser run here (`browser_listen.FACTORIES`)? Never
    waits: None while it is not known. Asked ONCE per process, whatever the
    answer, on a thread of its own: in a checkout asking can compile the
    helper, which must never run again and again nor on the main thread.
    ``then(answer)`` hears an answer that was not known yet, on that thread."""
    global _asking
    with _lock:
        if _known is not None:
            return _known
        if then is not None:
            _waiting.append(then)
        if not _asking:
            _asking = True
            threading.Thread(target=_work, name="browser-caps", daemon=True).start()
        return None


def recogniser_now() -> bool:
    """`recogniser_runs`, waited for: the server's own tab host (`browser_chrome`)
    has no main thread to spare, and the answer is file checks alone there."""
    global _known
    with _lock:
        if _known is not None:
            return _known
    now = _probe()
    with _lock:
        _known = now if _known is None else _known
        return _known


# ---- the tab host of this server's own app ------------------------------------------

def server_host() -> str | None:
    """The kind of tab host the desktop app around this server process has,
    or this server itself (`browser_chrome`, which says when it stands in);
    None with none (no engine, no Chrome) or with Browser off (D1803)."""
    from fused_render import browser_chrome
    from fused_render.shell import prefs

    if not prefs.browser_enabled():
        return None
    if browser_chrome.available():
        return CHROME
    if prefs.browser_tabs_on_linux():
        return WEBKITGTK
    return CHROMIUM if prefs.chromium_engine_in_use() else None


def server_listens() -> bool | None:
    """Can this server's tab host hear and transcribe a call? None: not known
    yet (`recogniser_runs`). Nothing is probed where the host cannot."""
    host = server_host()
    if host == CHROME:
        return recogniser_now()
    return recogniser_runs() if host == CHROMIUM else False


def server_caps() -> dict:
    """What THIS SERVER's own tab host can do, for the controls that work
    through the server (the chat's tools drive the app's tab from any window
    of it, D1810), and for a window's first paint before its hello. The Linux
    host is another process: its media and share come with its hello."""
    host = server_host()
    if host is None:
        return clean(None)
    if host == CHROME:
        from fused_render import browser_chrome

        return browser_chrome.capabilities()
    drive = False
    if host == CHROMIUM:
        from fused_render import browser_drive

        drive = browser_drive.available() is None
    return host_caps(host, drive=drive, recogniser=server_listens() is True, media=host == CHROMIUM,
                     share=host == CHROMIUM)


def warm() -> None:
    """At the macOS app's start, before its first window: with Browser on, the
    recogniser is asked now, so the first page is served the answer."""
    try:
        from fused_render import chromium
        from fused_render.shell import prefs

        if prefs.browser_enabled() and chromium.status()["state"] == chromium.READY:
            recogniser_runs()
    except Exception:  # noqa: BLE001 — asked again by the first page
        logger.warning("the speech recogniser was not asked at start", exc_info=True)
