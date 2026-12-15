"""`TabBrowser`: the bots' page actions (`bots.browser.PageActions`) on one
browser tab, over `CefTransport` instead of a DevTools socket.

Each action connects a fresh transport to the tab's view (Page and Runtime
enabled, downloads pointed at the profile's folder, the top frame's id read
from `Page.getFrameTree`, since a CEF view has no target id), runs, and closes
it, exactly like `Browser._run` over its WS. One re-entrant lock per tab, so
two callers (two agents, or an agent and a screenshot) take turns.

What differs from the bots' `Browser`:
- no screenshot files: `_shoot` does nothing, `screenshot()` / `screenshot_jpeg()`
  return bytes straight from `Page.captureScreenshot`;
- `headed()` is True: the view shares the Mac's real pasteboard, so `_clipboard`
  never reads it (what the user copied, a password, must not reach a transcript);
- `goto` refuses what a tab may not open (`normalize_url`).

`normalize_url` is the one rule for what a tab may load from the API or an
agent: http(s) and `about:blank` only, never this server's own origin.
"""
from __future__ import annotations

import base64
import logging
import os
import threading
from urllib.parse import urlsplit

from fused_render.bots.browser import VIEWPORT, PageActions, _with_scheme
from fused_render.browser_tabs.host import get_host
from fused_render.browser_tabs.transport import CefTransport

log = logging.getLogger(__name__)

BLANK = "about:blank"


class BadUrl(ValueError):
    """A URL a browser tab may not open."""


def _own_port() -> int | None:
    """This server's port, or None when unknown (FUSED_RENDER_ORIGIN / server.json)."""
    from fused_render.bots import paths as bpaths

    try:
        return urlsplit(bpaths.server_origin_quiet()).port
    except ValueError:
        return None


def normalize_url(url) -> str:
    """The URL a tab should load for what the user or an agent typed. "" is about:blank; no scheme gets
    https:// (the bots' rule, `_with_scheme`). Only http, https and about:blank pass: file:, javascript:,
    data:, chrome:, the app's own schemes are refused (D1696). So is this server's own origin, whose pages carry
    the app's full power (a tab showing them would be a way around the per-profile grants)."""
    if url is None:
        url = ""
    if not isinstance(url, str):
        raise BadUrl("url must be a string")
    url = url.strip()
    if not url or url.lower() == BLANK:
        return BLANK
    if any(c.isspace() or ord(c) < 32 for c in url):
        raise BadUrl("a URL cannot contain spaces or control characters")
    url = _with_scheme(url)
    try:
        parts = urlsplit(url)
        parts.port  # noqa: B018 — raises ValueError on a malformed port
    except ValueError:
        raise BadUrl(f"not a valid URL: {url[:200]}") from None
    if parts.scheme.lower() not in ("http", "https"):
        raise BadUrl("a browser tab opens only http and https pages")
    if not parts.hostname:
        raise BadUrl(f"no host in {url[:200]}")
    own = _own_port()
    if own is not None:
        from fused_render.window_policy import classify

        if classify(url, own) == "app":
            raise BadUrl("Fused Render's own pages cannot open in a browser tab")
    return url


class TabBrowser(PageActions):
    shoot_actions = False

    def __init__(self, tab_id, downloads_dir, host=None, on_page=None, tabs_fn=None):
        """`host`: the engine host (default: whatever `get_host()` returns at each action). `on_page(url,
        title)`: told the page each action ended on. `tabs_fn()`: the list `observe` reports as `tabs`."""
        self.tab_id = tab_id
        self.downloads = downloads_dir
        self._host = host
        self._on_page = on_page
        self._tabs_fn = tabs_fn
        self.lock = threading.RLock()
        self._viewport = VIEWPORT

    @property
    def host(self):
        return self._host or get_host()

    # -- PageActions hooks -----------------------------------------------------
    def _connect(self, timeout=30):
        ws = CefTransport(self.host, self.tab_id, timeout=timeout)
        try:
            ws.call("Page.enable")
            ws.call("Runtime.enable")
            tree = ws.call("Page.getFrameTree").get("frameTree") or {}
            ws.main_frame = (tree.get("frame") or {}).get("id") or ""
            try:
                css = ws.call("Page.getLayoutMetrics").get("cssLayoutViewport") or {}
                if css.get("clientWidth") and css.get("clientHeight"):
                    self._viewport = (int(css["clientWidth"]), int(css["clientHeight"]))
            except RuntimeError:
                pass
            # Per page only: the browser-wide Browser.setDownloadBehavior would also move the shell's and every
            # other profile's downloads. The view's own download handler is the authority (host.create was
            # given the folder); this keeps a CDP-started download in the same place.
            os.makedirs(self.downloads, exist_ok=True)
            try:
                ws.call("Page.setDownloadBehavior", behavior="allow", downloadPath=self.downloads)
            except RuntimeError:
                pass
            ws.mark()
        except BaseException:
            ws.close()
            raise
        return ws, None

    def headed(self):
        return True

    @property
    def viewport(self):
        return self._viewport

    def tabs(self):
        return list(self._tabs_fn()) if self._tabs_fn else []

    def _note_page(self, url, title):
        if self._on_page:
            try:
                self._on_page(url, title)
            except Exception:  # noqa: BLE001 — bookkeeping must not fail the action
                log.exception("recording a browser tab's page failed")

    def _shoot(self, ws):
        """No screenshot files for tabs; screenshot() / screenshot_jpeg() capture on demand."""

    # -- actions that differ -----------------------------------------------------
    def goto(self, url, settle=None):
        url = normalize_url(url)
        return super().goto(url) if settle is None else super().goto(url, settle)

    def screenshot(self, timeout=30):
        """The visible page as PNG bytes."""
        return self._run(lambda ws: self._capture(ws, format="png"), timeout=timeout)[0]

    def screenshot_jpeg(self, max_width=1280, quality=60):
        """The visible page as JPEG bytes. `max_width` is accepted for the bots' signature and not applied:
        a scaled capture makes Chromium emulate a smaller viewport for a moment, which the user would see
        on a visible tab."""
        return self._run(lambda ws: self._capture(ws, format="jpeg", quality=int(quality)))[0]

    @staticmethod
    def _capture(ws, **params):
        return base64.b64decode(ws.call("Page.captureScreenshot", **params)["data"])
