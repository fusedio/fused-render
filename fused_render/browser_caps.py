"""What a browser-tab host can do (D1810, SPEC §58 BT-36): the one place its
capabilities are worked out. The host says them in its `hello` event
(`browser_policy.hello_event`) and the UI draws only what they allow, so a
control that cannot work on a host is never drawn there.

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

#: What each host is built to do. A capability also needs its machine fact.
HOSTS = {
    CHROMIUM: frozenset(CAPS),
    WEBKITGTK: frozenset({"media", "share"}),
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

class _Ask:
    def __init__(self) -> None:
        self.done = threading.Event()
        self.then: list = []


_lock = threading.Lock()
_asking: _Ask | None = None
_known = False


def _check() -> bool:
    try:
        from fused_render import browser_listen

        rec = browser_listen.FACTORIES["recognizer"]
        problem = getattr(rec, "problem", None)
        return not (problem() if problem is not None else None)
    except Exception:  # noqa: BLE001 — unknown means "cannot listen"
        logger.debug("recogniser probe failed", exc_info=True)
        return False


def _work(ask: _Ask) -> None:
    global _asking, _known
    now = _check()
    with _lock:
        _known, _asking = now, None
        then = list(ask.then)
    ask.done.set()
    for fn in then:
        try:
            fn(now)
        except Exception:  # noqa: BLE001 — the asker is gone
            logger.debug("recogniser answer not taken", exc_info=True)


def recogniser_runs(wait_s: float = 0.0, then=None) -> bool:
    """Can a speech recogniser run here (`browser_listen.FACTORIES`)? Asked
    again on every call, on a thread of its own: in a checkout the answer can
    first compile the helper, and the caller may be the main thread. Answers
    the fresh word when it comes within ``wait_s``, else the last one (False
    before any). ``then(answer)`` hears the fresh word on that thread."""
    global _asking
    with _lock:
        ask = _asking
        if ask is None:
            ask = _asking = _Ask()
            threading.Thread(target=_work, args=(ask,), name="browser-caps", daemon=True).start()
        if then is not None:
            ask.then.append(then)
    if wait_s > 0:
        ask.done.wait(wait_s)
    with _lock:
        return _known
