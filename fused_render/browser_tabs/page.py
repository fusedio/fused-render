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
import ipaddress
import logging
import os
import re
import socket
import threading
from urllib.parse import urlsplit

from fused_render.bots.browser import SECRET_JS, VIEWPORT, PageActions, _with_scheme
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


#: How long `normalize_url` waits for a name to resolve before it lets the navigation go (the page then
#: fails or loads on its own; the server's Host guard is what refuses a rebound name at the door).
RESOLVE_TIMEOUT_S = 1.0
_getaddrinfo = socket.getaddrinfo   # injectable for tests
_IPV4_NUMERIC_RE = re.compile(r"(?:0x[0-9a-f]*|[0-9]+)(?:\.(?:0x[0-9a-f]*|[0-9]+)){0,3}")


def _ip_of(host: str):
    """`host` (lowercase, no brackets, no trailing dot) as an address when it is a numeric literal in any
    spelling a browser accepts (dotted quad, `127.1`, decimal `2130706433`, hex `0x7f.1`, octal `0177.0.0.1`,
    IPv6 incl. IPv4-mapped), else None."""
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        pass
    if _IPV4_NUMERIC_RE.fullmatch(host):
        try:
            return ipaddress.IPv4Address(socket.inet_aton(host))  # the legacy forms Chromium canonicalises too
        except (OSError, ValueError):
            return None
    return None


def _is_local_address(addr) -> bool:
    """Loopback or unspecified (0.0.0.0/8 and :: reach this machine too), IPv4-mapped included. The LAN's
    private ranges are NOT here: browsing a router or a NAS is legitimate (docs/BROWSER_TABS.md §7)."""
    mapped = getattr(addr, "ipv4_mapped", None)
    if mapped is not None:
        addr = mapped
    if addr.is_loopback or addr.is_unspecified:
        return True
    return addr.version == 4 and int(addr) >> 24 == 0


def _is_loopback_name(host: str) -> bool:
    """`host` names this machine without asking DNS: `localhost`, `*.localhost` (any trailing dot), or a
    local address in any spelling."""
    host = host.rstrip(".")
    if host == "localhost" or host.endswith(".localhost"):
        return True
    addr = _ip_of(host)
    return addr is not None and _is_local_address(addr)


def _resolves_local(host: str, timeout_s: float | None = None) -> bool:
    """Does `host` resolve to a loopback/unspecified address? Bounded: getaddrinfo has no timeout, so it runs
    on a helper thread and an answer later than `timeout_s` (or a failure) counts as "no"."""
    box: dict = {}

    def ask():
        try:
            box["infos"] = _getaddrinfo(host, None)
        except (OSError, UnicodeError, ValueError):
            box["infos"] = []

    th = threading.Thread(target=ask, name="browser-tab-resolve", daemon=True)
    th.start()
    th.join(RESOLVE_TIMEOUT_S if timeout_s is None else timeout_s)
    for info in box.get("infos") or ():
        try:
            addr = ipaddress.ip_address(str(info[4][0]).split("%")[0])
        except (ValueError, IndexError, TypeError):
            continue
        if _is_local_address(addr):
            return True
    return False


def normalize_url(url, *, resolve: bool = True) -> str:
    """The URL a tab should load for what the user or an agent typed. "" is about:blank; no scheme gets
    https:// (the bots' rule, `_with_scheme`). Only http, https and about:blank pass: file:, javascript:,
    data:, chrome:, the app's own schemes are refused (D1696). So is this server's own origin, whose pages carry
    the app's full power (a tab showing them would be a way around the per-profile grants): on this server's
    port, a loopback/unspecified host in ANY spelling (D1698: `localhost.`, `x.localhost`, `[::ffff:127.0.0.1]`,
    `2130706433`, `0x7f.1`, `0.0.0.0`, `[::]`) is refused, and with `resolve` a name that resolves to one
    (`localtest.me`; bounded, a failure lets it through). Other ports stay open (a dev server on localhost:3000),
    and so does the LAN. This is a courtesy check: the guard is the server's own Host check
    (`server/loopback_guard.py`), since a name can re-resolve between this check and the load.

    `resolve=False` for callers that must not wait on DNS (reading stored records under a lock). Never call
    with `resolve=True` on an event loop or the app's main thread."""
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

        port = parts.port if parts.port is not None else (443 if parts.scheme.lower() == "https" else 80)
        host = parts.hostname.lower()
        if classify(url, own) == "app" or (port == own and (
                _is_loopback_name(host) or (resolve and _ip_of(host.rstrip(".")) is None
                                            and _resolves_local(host.rstrip("."))))):
            raise BadUrl("Fused Render's own pages cannot open in a browser tab")
    return url


class TabBrowser(PageActions):
    shoot_actions = False
    hide_secrets = True  # the user types passwords in the same tab: their values never reach an agent (D1700)
    #: Called by `_checkpoint` (under the tab's lock, before an action touches the page and between its input
    #: steps) while set: the agent tools (browser_tabs/tools.py) set it for one action, under the lock, so the
    #: action stops as soon as the user takes the tab over. It raises to stop.
    guard = None

    # What an action would land on, read from the page as it is now (browser_tabs/tools.py judges risk on
    # it, not on the cached observation): tag, input/button type, role, labels (accessible-name sources, the
    # first is `label`), whether it submits a form, is a search field, is a control at all, is a frame. A
    # secret field's value is never among its labels.
    _FACTS_JS = r"""(el => {
      const secret = """ + SECRET_JS + r""";
      const norm = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, 80);
      const tag = el.tagName.toLowerCase();
      const role = String(el.getAttribute('role') || '').trim().toLowerCase();
      const itype = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
      const page = tag === 'body' || tag === 'html';
      const frame = tag === 'iframe' || tag === 'frame';
      const btn = el.closest('button, input[type=submit], input[type=image]');
      const submit = !!btn && (btn.tagName === 'INPUT' || (btn.type === 'submit'
        && (!!btn.form || String(btn.getAttribute('type') || '').toLowerCase() === 'submit')));
      const search = itype === 'search' || role === 'searchbox' || !!el.closest('[role=search], search');
      const ROLES = ['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch',
        'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'slider', 'spinbutton', 'listbox',
        'treeitem', 'gridcell'];
      const control = !page && (frame || el.isContentEditable
        || ['input', 'textarea', 'select', 'button', 'summary', 'option'].includes(tag)
        || (tag === 'a' && el.hasAttribute('href')) || ROLES.includes(role) || el.hasAttribute('tabindex')
        || el.hasAttribute('onclick') || !!el.closest('button, a[href], [role=button], [role=link]'));
      const field = (tag === 'input' && !['submit', 'image', 'button', 'reset', 'checkbox', 'radio', 'file',
        'range', 'color'].includes(itype)) || tag === 'textarea' || tag === 'select' || el.isContentEditable
        || ['textbox', 'searchbox', 'combobox'].includes(role);
      let labels = [];
      if (!page) {
        const hide = secret(el);
        const root = el.getRootNode();
        const byId = id => { const n = (root && root.getElementById ? root : document).getElementById(id);
          return n ? n.textContent : ''; };
        const by = String(el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(byId).join(' ');
        const inner = [...el.querySelectorAll('img[alt], [aria-label], [title], svg title')].slice(0, 6)
          .map(n => n.tagName.toLowerCase() === 'title' ? n.textContent
            : (n.getAttribute('alt') || n.getAttribute('aria-label') || n.getAttribute('title')));
        const own = el.labels ? [...el.labels].map(l => l.innerText) : [];
        labels = [el.getAttribute('aria-label'), by, hide ? '' : el.innerText, hide ? '' : el.textContent,
          (tag === 'input' && !hide) ? el.value : '', el.getAttribute('alt'), el.getAttribute('title'),
          el.getAttribute('placeholder'), ...own, ...inner].map(norm).filter(Boolean);
        labels = [...new Set(labels)].slice(0, 12);
      }
      return {tag, role, type: tag === 'button' ? String(el.getAttribute('type') || '').toLowerCase() : itype,
        label: labels[0] || '', labels, submit, search, control, field, frame};
    })"""
    _INSPECT_FN = "function() { /*sb-inspect*/ return (" + _FACTS_JS + ")(this); }"
    # The element a key press goes to: the focused one, through open shadow roots and same-origin frames. A
    # cross-origin frame stops the walk (its facts say `frame`: what has focus inside it cannot be known).
    _FOCUSED_JS = r"""(() => { /*sb-inspect*/
      let el = document.activeElement;
      for (let i = 0; i < 20 && el; i++) {
        if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
        if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
          let d = null;
          try { d = el.contentDocument; } catch (e) { d = null; }
          if (d && d.activeElement) { el = d.activeElement; continue; }
        }
        break;
      }
      return el ? (""" + _FACTS_JS + r""")(el) : null;
    })()"""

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

    def _checkpoint(self):
        if self.guard is not None:
            self.guard()

    def inspect(self, ref="", text="", x=None, y=None, backend=None):
        """The facts (`_FACTS_JS`) of what an action with these element arguments lands on, read now and
        resolved exactly as the action resolves it (`_on_element`); with none of them, of the focused element
        (where a key press goes). None when no element is found."""
        def f(ws):
            if ref or text or backend is not None:
                try:
                    return self._on_element(ws, self._INSPECT_FN, (), "", ref, text, x, y, backend)
                except RuntimeError as e:
                    if str(e).startswith("Element not found"):
                        return None
                    raise
            return self._eval(ws, self._FOCUSED_JS)
        out = self._run(f)[0]
        return out if isinstance(out, dict) else None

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
