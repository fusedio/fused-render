"""Which host draws this process's browser tabs, for the code that acts on
them (the chat's tools, listening, the pills): `browser_views` (the macOS
app's Chromium views) or `browser_chrome` (Chrome-backed tabs, D1813). Both
answer the same questions about their windows, each window's owner has the
same methods, and each has one thread its state is read on.

Toolkit-free: nothing here imports AppKit off macOS.
"""
from __future__ import annotations

import sys


def host():
    """The module that hosts the tabs. A window connected to the Chrome host
    says so (it exists only where there is no native host); else the native
    module when the app has loaded it."""
    chrome = sys.modules.get("fused_render.browser_chrome")
    if chrome is None or not chrome.HOST.windows:
        native = sys.modules.get("fused_render.browser_views")
        if native is not None:
            return native
    from fused_render import browser_chrome

    return browser_chrome


def run_on_main(fn, timeout: float = 5.0):
    """``fn()`` on the host's own thread, its value (or its exception raised
    here; TimeoutError when that thread does not get to it)."""
    return host().run_on_main(fn, timeout)


def owners() -> list:
    """Every window's owner object."""
    h = host()
    return h.owners() if hasattr(h, "owners") else list(h._owners)


def post(owner, fn) -> None:
    """``fn()`` on ``owner``'s own thread, soon. Any thread. Raises where
    there is no such thread (tests without AppKit)."""
    mine = getattr(owner, "post", None)
    if mine is not None:
        mine(fn)
        return
    from PyObjCTools import AppHelper

    AppHelper.callAfter(fn)


def on_screen_tab():
    """``(owner, view id)`` of the browser tab on screen, or None. Host thread."""
    return host().on_screen_tab()


def front_window():
    """The owner of the window a new browser tab goes to, or None. Host thread."""
    return host().front_window()


def chat_tab(chat: str):
    """``(owner, view id)`` of the tab that carries ``chat``, or None. Host thread."""
    return host().chat_tab(chat)
