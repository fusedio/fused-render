"""Navigation and download policy for the app's native windows (macOS).

Pure Python, no AppKit: `mac_window.py` asks these functions what to do with
a navigation WebKit is about to perform and enacts the answer. Keeping the
decisions here means they run under pytest on every platform, while the
AppKit half is only ever imported inside the packaged macOS app.

A URL is one of three kinds relative to the server this process owns:

- ``"app"``       loopback, our port — the shell, an app page, an embed, a
                  raw-file URL. Loads inside a window.
- ``"external"``  any other http(s) — the default browser's job.
- ``"other"``     anything else (about:blank, data:, blob:, javascript:).
                  Left to WebKit; never bounced out of the process — EXCEPT a
                  main-frame navigation to a scheme WebKit cannot load itself
                  (``fused-render://``, ``mailto:``, ...). WKWebView on macOS
                  does not hand those to LaunchServices the way Safari does:
                  the load fails in-view with "unsupported URL" and nothing
                  else happens. That is how the update dialog's Restart
                  (``fused-render://relaunch``), the FDA strip's relaunch and
                  the down card's launch link all did nothing inside a native
                  window — the page sat at "Quitting…" until its two-minute
                  cap. Those go out through NSWorkspace like an external link,
                  which is what delivers them to `application:openURLs:`.

Ported from Render App (fused-render-lite `window_policy.py`), where the
same decisions ran a year of `.fused` windows.
"""
from __future__ import annotations

import json
import os
import re
import threading
import unicodedata
from urllib.parse import parse_qsl, unquote, urlsplit

from fused_render._view_url_codec import (
    app_page_path,
    embed_url_path,
    entry_view_url_path,
    explorer_view_path,
    view_url_path,
)

#: Filled by app.py on macOS once the run loop is up: ``apply(enabled)`` builds
#: or drops the window manager when the ``native_windows_enabled`` preference
#: flips (shell/prefs.py). Empty under ``fused-render serve`` and on every other platform —
#: the preference still stores, nothing changes hands.
native_hooks: dict = {}


def shell_path_for(fs_path: str) -> str:
    """The shell URL PATH a filesystem path opens at: an app folder (one with
    a tagged entry page) on THE APP — its entry page in the explorer, the app
    page's own Open button's address (D1595; it was the app page,
    ``/apps/<folder>``, until 2026-12-06) — anything else on its explorer
    view / embed. One rule for a native window and for a browser tab, so the
    launcher lands on the same address whichever the preference picks."""
    fs_path = os.path.abspath(fs_path)
    if os.path.isdir(fs_path):
        try:
            from fused_render.app_listing import app_entry

            entry = app_entry(fs_path)
            if entry:
                # A UNC entry has no explorer URL: the app page, as before.
                return entry_view_url_path(entry) or app_page_path(fs_path)
        except OSError:
            pass
    return view_url_path(fs_path)

def app_folder_of_entry(fs_path: str) -> str | None:
    """The app folder whose ENTRY page `fs_path` is (`app_entry` of its
    folder names it), else None — what lets an explorer window on an app's
    entry page count as that app running (mac_window ``open_keys``): an app
    folder opened at `shell_path_for` lands there now (D1595). A page with no
    marker of its own is answered without listing the folder."""
    if not fs_path.lower().endswith(".html"):
        return None
    try:
        from fused_render.app_listing import app_entry, has_fused_meta

        if not os.path.isfile(fs_path) or not has_fused_meta(fs_path):
            return None
        folder = os.path.dirname(os.path.abspath(fs_path))
        entry = app_entry(folder)
        if entry and os.path.samefile(entry, fs_path):
            return folder
    except OSError:
        pass
    return None


def app_window_path(fs_path: str) -> str:
    """The URL PATH an app opens at in its OWN native window: the app's entry
    page as a chrome-free embed — the app alone, not its source. A `.fused`
    is already an embed; anything with no entry page (a plain folder, a lone
    file) falls back to `shell_path_for`, since there is no app to run. The
    Edit button (`edit_target`) is the way from here into the explorer."""
    fs_path = os.path.abspath(fs_path)
    if os.path.isdir(fs_path):
        try:
            from fused_render.app_listing import app_entry

            entry = app_entry(fs_path)
        except OSError:
            entry = None
        if entry:
            return embed_url_path(entry)
    return shell_path_for(fs_path)


def edit_target(view: str | None, key: str | None) -> str | None:
    """The explorer URL PATH the Edit button opens for a window showing
    ``key`` in ``view`` (`window_view_of`), or None when there is nothing to
    edit from there: Home, /tasks, or a window already in the explorer.

    An embed edits the file it runs; an app page (``/apps/<folder>``) edits
    its entry page, or the folder itself when it has none."""
    if not key or view not in ("embed", "app"):
        return None
    target = key
    if view == "app":
        try:
            from fused_render.app_listing import app_entry

            target = app_entry(key) or key
        except OSError:
            pass
    return explorer_view_path(target)


_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "[::1]", "::1"}

HOME_FRAME_NAME = "FusedRenderWindow"


def frame_autosave_name(key: str | None, view: str | None = None) -> str:
    """The NSWindow frame-autosave name for a window opened on ``key``.

    ``key`` is what the window was opened to show — an app folder (an
    `/apps/<folder>` page) or a file (an explorer view/embed) — so each app
    reopens where the user last left *that* app, not where the last window
    of any app was. None (the shell home) gets the plain name.

    An EMBED gets a name of its own: an app's run window and an explorer window
    (the explorer view of the same entry file) share ``key``, and each must
    keep its own size and place.
    """
    if not key:
        return HOME_FRAME_NAME
    if view == "embed":
        return f"{HOME_FRAME_NAME}:embed:{os.path.abspath(key)}"
    return f"{HOME_FRAME_NAME}:{os.path.abspath(key)}"


_VIEW_PREFIXES = (("/apps/", "app"), ("/explorer/view/", "view"),
                  ("/explorer/embed/", "embed"))


def window_view_of(url: str | None) -> str | None:
    """How a shell URL shows its `window_key_of` key: ``"app"`` (an app
    page), ``"view"`` (the explorer) or ``"embed"`` (the page alone), or None
    for a URL with no key. The other half of a window's identity: an app's
    run window and an explorer window on it share a key and differ here."""
    if window_key_of(url) is None:
        return None
    path = urlsplit(url).path
    for prefix, view in _VIEW_PREFIXES:
        if path.startswith(prefix):
            return view
    return None


def window_key_of(url: str | None) -> str | None:
    """The filesystem path a shell URL is showing, or None.

    ``/apps/<segments>`` names an app folder; ``/explorer/view/<segments>``
    and ``/explorer/embed/<segments>`` name a file or folder. Everything else
    (home, /tasks, /preferences, the launcher) has no key. Segments are
    percent-decoded one by one, the way the shell's router encodes them.
    This is a window's identity for focus-or-open and the launcher's
    "running" dot; it is read live from the web view, since the shell is an
    SPA whose `pushState` navigations never pass through the policy delegate.
    """
    if not url:
        return None
    try:
        path = urlsplit(url).path
    except ValueError:
        return None
    for prefix, _view in _VIEW_PREFIXES:
        if path.startswith(prefix):
            rest = path[len(prefix):]
            segs = [unquote(s) for s in rest.split("/") if s]
            if not segs or any(s in (".", "..") or "/" in s for s in segs):
                return None
            return "/" + "/".join(segs)
    return None


def is_own_origin(host: str | None, port: int | None, app_port: int) -> bool:
    """Is a security origin (``host``, ``port``) this process's own server?

    The gate behind every "may this page …" question WebKit puts to the host:
    camera/mic, geolocation. Our own pages (loopback, our port) get the
    answer the browser would have given after the user clicked Allow once;
    anything else — a third-party iframe inside an app — does not. Same
    host rule as `classify` so the two never disagree about what "ours" is.
    """
    if not host or port is None:
        return False
    host = host.lower()
    if host not in _LOOPBACK_HOSTS and not host.startswith("127."):
        return False
    try:
        return int(port) == app_port
    except (TypeError, ValueError):
        return False


def classify(url: str | None, port: int) -> str:
    """Kind of ``url`` relative to the server on ``port`` (module docstring)."""
    if not url:
        return "other"
    try:
        parts = urlsplit(url)
    except ValueError:
        return "other"
    scheme = (parts.scheme or "").lower()
    if scheme not in ("http", "https"):
        return "other"
    host = (parts.hostname or "").lower()
    if host in _LOOPBACK_HOSTS or host.startswith("127."):
        try:
            url_port = parts.port
        except ValueError:
            return "external"
        if url_port is None:
            url_port = 443 if scheme == "https" else 80
        return "app" if url_port == port else "external"
    return "external"


def navigation_action(
    url: str | None,
    port: int,
    *,
    is_main_frame: bool,
    has_target_frame: bool,
    wants_download: bool,
    new_window_modifier: bool,
) -> str:
    """What to do with a navigation WebKit asks about, before any response.

    Returns ``"allow"``, ``"download"``, ``"new_window"`` or
    ``"open_external"``.

    Order matters: a ``download`` attribute wins over everything (an app's
    ``<a download href=fused.rawUrl(...)>`` must save, never navigate); then
    where the URL points; then how the click asked to open it. A navigation
    with no target frame is ``target=_blank`` / `window.open` — a new tab in a
    browser, so a new window here. ⌘-click and middle-click mean the same.
    Sub-frame navigations to foreign hosts are the page's own iframe business
    (tile servers, embeds) and stay allowed.
    """
    if wants_download:
        return "download"
    kind = classify(url, port)
    if kind == "app":
        if not has_target_frame or (is_main_frame and new_window_modifier):
            return "new_window"
        return "allow"
    if kind == "external":
        if is_main_frame or not has_target_frame:
            return "open_external"
        return "allow"
    if is_main_frame and needs_launch_services(url):
        return "open_external"
    return "allow"


#: Schemes WebKit renders or resolves on its own. Anything else with a scheme
#: is some other application's URL (a deep link, mailto:, tel:) and WKWebView
#: will not open it — see the module docstring.
WEBKIT_SCHEMES = frozenset({"http", "https", "about", "blob", "data",
                            "javascript", "file"})


def needs_launch_services(url: str | None) -> bool:
    """True for a URL whose scheme only another app can handle."""
    if not url:
        return False
    try:
        scheme = (urlsplit(url).scheme or "").lower()
    except ValueError:
        return False
    return bool(scheme) and scheme not in WEBKIT_SCHEMES


#: Right-click menu items WebKit proposes that would open a URL "in a new
#: window" (`WKMenuItemIdentifiersPrivate.h`), keyed by which URL of the
#: element they act on. The dictionary is what `context_menu_item` knows.
_OPEN_IN_NEW_WINDOW_ITEMS = {
    "WKMenuItemIdentifierOpenImageInNewWindow": ("image", "Open Image in Browser"),
    "WKMenuItemIdentifierOpenLinkInNewWindow": ("link", "Open Link in Browser"),
    "WKMenuItemIdentifierOpenMediaInNewWindow": ("media", "Open Media in Browser"),
}


def context_menu_item(
    identifier: str | None,
    port: int,
    *,
    image_url: str | None = None,
    link_url: str | None = None,
    media_url: str | None = None,
    in_host: bool = False,
) -> tuple[str, str | None]:
    """What to do with one item of the right-click menu WebKit proposes:
    ``("keep", None)``, ``("drop", None)`` or ``("retitle", "<title>")``.

    WebKit's default menu is a browser's. Its "Open … in New Window" items
    all go through the popup delegate, which does for the URL what it does
    for `window.open`: a page of ours gets a window, so the label is true;
    an external http(s) URL goes to the default browser, so the label is a
    lie — say "in Browser"; anything else (a generated image as a `blob:`
    or `data:` URL) has nowhere to go and the item would do nothing — drop
    it, Copy Image and Download Image are still there. Every other item
    stays: Copy, Copy Image, Look Up, Share, Inspect Element and the
    downloads, which `mac_window` adopts the way it adopts link downloads.

    ``in_host``: the window is a workspace host (tabs mode, SPEC §56 WS-52).
    There the popup delegate opens a link to an in-app page as a TAB of the
    window (`popup_route`), so the link item says "Open Link in New Tab".
    """
    entry = _OPEN_IN_NEW_WINDOW_ITEMS.get(identifier or "")
    if entry is None:
        return ("keep", None)
    which, browser_title = entry
    url = {"image": image_url, "link": link_url, "media": media_url}[which]
    kind = classify(url, port)
    if kind == "app":
        if in_host and which == "link" and is_tab_page(url, port):
            return ("retitle", OPEN_LINK_IN_NEW_TAB)
        return ("keep", None)
    if kind == "external":
        return ("retitle", browser_title)
    return ("drop", None)


OPEN_LINK_IN_NEW_TAB = "Open Link in New Tab"


# ---- tabs mode: new-window opens become tabs of a workspace host -------------
#
# SPEC §56 WS-52 (D1557). A window whose top document is the workspace host
# (frontend shell/workspace) shows its pages as tabs. Every native way of opening an in-app page "in a new window" opens a
# tab of a host window instead; the frontend does the same for itself (WS-51),
# so this is the second net under it and the door for the opens only the
# native side sees (the menu-bar Dock, Finder, the File menu; never the
# launcher, whose picks always take a window, D1571).
# Whether a window IS a host is what its page says at boot
# (`workspace_message`): an embed window (`?embed=1`) is not one, so only the
# page can answer.

#: The page → native channel (`window.webkit.messageHandlers.<name>`), and the
#: event the native side dispatches on a host's top document (frontend
#: platform/lib/workspace-bridge.ts WS_NATIVE_HANDLER / WS_NATIVE_OPEN_EVENT).
WORKSPACE_HANDLER_NAME = "fusedWorkspace"
WORKSPACE_OPEN_EVENT = "fused:ws-native-open"
#: …and the one that asks a host to reopen the newest recently closed entry
#: (File → Reopen Closed Tab, ⌥⇧T heard natively; SPEC §56 WS-61; frontend
#: WS_NATIVE_REOPEN_EVENT).
WORKSPACE_REOPEN_EVENT = "fused:ws-native-reopen"

#: The shell's own pages (frontend shell/workspace/workspace-lib.ts
#: SHELL_ROUTES / SHELL_ROUTE_PREFIXES; tests/test_window_policy_tabs.py pins
#: the two lists together), plus ``/render`` (a page a tab holds, WS-8).
SHELL_PAGES = frozenset({
    "/", "/home", "/apps", "/tasks", "/preferences", "/templates", "/monitor",
    "/marketplace", "/canvases", "/bots", "/ai-models", "/explorer",
    "/claude-config", "/claude-md", "/skills", "/install", "/new-tab",
})
SHELL_PAGE_PREFIXES = (
    "/apps/", "/canvases/", "/bots/", "/ai-models/", "/marketplace/",
    "/explorer/view", "/explorer/embed", "/browser/",
)


def is_tab_page(url: str | None, port: int) -> bool:
    """Is ``url`` an in-app PAGE the native side may open as a workspace tab?
    One of this server's (`classify` "app"), a shell page or ``/render`` —
    never ``/api/…`` (raw bytes, downloads, an OAuth start), a static file or
    the setup wizard, and never an EMBED spelling (``/explorer/embed/…``,
    ``embed=1``): an app's chrome-free run window keeps a window of its own,
    as "Open in embed" and a ``.fused`` open always had."""
    if classify(url, port) != "app":
        return False
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    path = parts.path or "/"
    if path.startswith("/explorer/embed"):
        return False
    if any(k == "embed" and v == "1" for k, v in parse_qsl(parts.query, keep_blank_values=True)):
        return False
    if path == "/render":
        return True
    return path in SHELL_PAGES or any(path.startswith(p) for p in SHELL_PAGE_PREFIXES)


def new_window_route(url: str | None, port: int, *, in_host: bool) -> str:
    """Where a ``"new_window"`` verdict (`navigation_action`: ⌘-click,
    middle-click, ``target=_blank``) of a window goes: ``"tab"`` — a tab of
    that same window, when it is a workspace host and ``url`` an in-app page
    (`is_tab_page`) — else ``"window"``, a new window as before."""
    return "tab" if in_host and is_tab_page(url, port) else "window"


def popup_route(url: str | None, port: int, *, in_host: bool, sized: bool) -> str:
    """Where a page's `window.open` goes — and ``target=_blank`` and the
    context menu's "Open Link in New …" on an engine that sends those through
    its popup delegate: ``"tab"`` (a tab of the opener's window), ``"popup"``
    (a real popup window with a live opener), ``"external"`` (the default
    browser) or ``"none"`` (nothing opens).

    In a workspace host an in-app page opens as a tab — unless the opener
    asked for a SIZED window (``width``/``height`` features, which only
    WebKit reports): that is a popup the opener talks to, and it keeps its
    live handle. A same-origin popup that is no page (``/api/…``, an OAuth
    start) stays a popup everywhere."""
    kind = classify(url, port)
    if kind == "app":
        if in_host and not sized and is_tab_page(url, port):
            return "tab"
        return "popup"
    if kind == "external":
        return "external"
    return "none"


def tab_path(url: str) -> str:
    """``url``'s path+query+hash: what a host is told to open. Never its
    origin — the window may have loaded the shell on another loopback
    spelling (``localhost``) than the URL the native side built."""
    parts = urlsplit(url)
    return ((parts.path or "/") + (f"?{parts.query}" if parts.query else "")
            + (f"#{parts.fragment}" if parts.fragment else ""))


def host_open_script(url: str | None) -> str:
    """The JavaScript the native side evaluates on a host window's TOP
    document: open ``url`` (an in-app page, `is_tab_page`) as a new tab of
    it, or with None the new tab menu (what ⌘T does there). The host takes
    the event at once — from boot on, before its layout has mounted (frontend
    main.tsx) — and marks it handled. Unheard (that document is no host
    after all), it hands the open back over `WORKSPACE_HANDLER_NAME` as
    ``open:<path>`` (``open:`` for a new window on Home), and the native side
    opens a window as before (`workspace_message`). Evaluated without asking
    for a value: a Chromium window cannot return one."""
    path = tab_path(url) if url else None
    return (
        "(function(u){"
        "var e=new CustomEvent(%s,{detail:{url:u},cancelable:true});"
        "if(window.dispatchEvent(e)){"
        "try{window.webkit.messageHandlers.%s.postMessage('open:'+(u||''));}catch(x){}"
        "}"
        "})(%s);"
    ) % (json.dumps(WORKSPACE_OPEN_EVENT), WORKSPACE_HANDLER_NAME, json.dumps(path))


#: The event that hands a settings page to the settings modal already open on
#: a window's top document (frontend platform/lib/settings-modal.ts
#: SETTINGS_OPEN_EVENT; SettingsModalHost takes it).
SETTINGS_OPEN_EVENT = "fused:settings-open"


def settings_open_script(url: str) -> str:
    """The JavaScript that shows ``url`` (a settings page) in a window's
    settings modal (a workbench's setup link comes back to the Add page the
    person left for the browser). Unheard (the page still booting), it hands
    it to the host, else the window loads it; both end in the modal too
    (Preferences is never a page). Decided in the page, not by asking for a
    value: a Chromium window cannot return one."""
    path = tab_path(url)
    return (
        "(function(u){"
        "if(!window.dispatchEvent(new CustomEvent(%s,{detail:{href:u},cancelable:true})))return;"
        "if(window.dispatchEvent(new CustomEvent(%s,{detail:{url:u},cancelable:true})))location.assign(u);"
        "})(%s);"
    ) % (json.dumps(SETTINGS_OPEN_EVENT), json.dumps(WORKSPACE_OPEN_EVENT), json.dumps(path))


def host_reopen_script() -> str:
    """The JavaScript the native side evaluates on a host window's TOP
    document for File → Reopen Closed Tab: the host takes the newest recently
    closed entry (a tab into its strip, a window handed back as
    ``window:<path>``). Unheard (no host after all, or its layout not up), it
    hands the press back as ``reopen`` and the native side reopens the entry
    as a window (`workspace_message`)."""
    return (
        "(function(){"
        "var e=new CustomEvent(%s,{cancelable:true});"
        "if(window.dispatchEvent(e)){"
        "try{window.webkit.messageHandlers.%s.postMessage('reopen');}catch(x){}"
        "}"
        "})();"
    ) % (json.dumps(WORKSPACE_REOPEN_EVENT), WORKSPACE_HANDLER_NAME)


def could_be_host(url: str | None, port: int) -> bool:
    """Could ``url`` be a workspace host's own address — a shell page a host
    may sit on (frontend workspace-lib `hostCanSit`): an in-app page
    (`is_tab_page`, so no embed spelling) that is not ``/render``. A window
    that has not yet said what it is (still booting) counts as its session's
    window when its URL could be a host's (SPEC §56 WS-57)."""
    if not is_tab_page(url, port):
        return False
    try:
        return (urlsplit(url).path or "/") != "/render"
    except ValueError:
        return False


def workspace_message(body, port: int) -> tuple[str, str | None]:
    """A message from a window's top document on `WORKSPACE_HANDLER_NAME`:
    ``("host", None)`` — it is a workspace host; ``("page", None)`` — it is
    not; ``("open", url)`` — a tab it was sent was not taken, so open ``url``
    (None: Home) in a new window instead; ``("tab", url)`` — a top-level
    embed leaving for a page (a ``.fused`` install page's "Open in explorer",
    a bot file's "Open bot"): a tab of the front host window, else that same
    window loads it; ``("window", url)`` — a host reopening a closed WINDOW
    (SPEC §56 WS-61): a new window on ``url``, the asking window left as it
    is; ``("reopen", None)`` — a Reopen Closed Tab the host did not take: the
    native side reopens the newest entry as a window; ``("browser",
    {"id", "rect"})`` — where a browser tab's native view goes
    (`browser_placement`); ``("ignore", None)`` for anything else, an
    ``open:``, ``tab:`` or ``window:`` naming no path of this server's
    included."""
    if not isinstance(body, str):
        return ("ignore", None)
    if body in ("host", "page", "reopen"):
        return (body, None)
    if body.startswith(BROWSER_PLACE_PREFIX):
        placement = browser_placement(body[len(BROWSER_PLACE_PREFIX):])
        return ("browser", placement) if placement is not None else ("ignore", None)
    for verb in ("open", "tab", "window"):
        if not body.startswith(verb + ":"):
            continue
        rest = body[len(verb) + 1:]
        if not rest:
            return ("open", None) if verb == "open" else ("ignore", None)
        if not rest.startswith("/") or rest.startswith("//") or "\\" in rest:
            return ("ignore", None)
        url = f"http://127.0.0.1:{port}{rest}"
        return (verb, url) if classify(url, port) == "app" else ("ignore", None)
    return ("ignore", None)


# ---- browser tabs: where a tab's native view goes ----------------------------
#
# The workspace host (the window's top document, frontend
# platform/lib/browser-place.ts) posts
# ``"browser:" + JSON.stringify({id, rect: {x, y, w, h} | null})``: whole CSS
# px from the window content's top-left, null = hide. The body is plain data
# from a page, so it is read strictly: anything off-shape is ignored, never
# guessed at.

BROWSER_PLACE_PREFIX = "browser:"
_BROWSER_TAB_ID = re.compile(r"bt_[0-9a-f]{12}")
#: Longer than any honest message (~90 chars): a bigger one is not parsed.
_BROWSER_PLACE_MAX = 512
#: No window is this big; a coordinate past it is clamped, not trusted.
BROWSER_PLACE_LIMIT = 100_000


def _place_number(v) -> float | None:
    # bool is an int in Python (JSON true); it is never a coordinate.
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    try:
        v = float(v)
    except OverflowError:  # an int literal past a double: not a coordinate
        return None
    return v if v == v and v not in (float("inf"), float("-inf")) else None


def browser_placement(text) -> dict | None:
    """The JSON half of a ``browser:`` message as ``{"id": "bt_…", "rect":
    {"x", "y", "w", "h"} | None}`` (ints), or None when it is not exactly
    that shape: an object with only ``id`` (a browser tab id) and ``rect``
    (null, or an object with only finite numbers ``x``, ``y``, ``w``, ``h``,
    sizes not negative). Coordinates are rounded and clamped to
    ±`BROWSER_PLACE_LIMIT`; a rect with no area is a hide."""
    if not isinstance(text, str) or len(text) > _BROWSER_PLACE_MAX:
        return None

    def no_constants(name):
        raise ValueError(name)  # NaN / Infinity are not JSON numbers

    try:
        data = json.loads(text, parse_constant=no_constants)
    except (ValueError, RecursionError):
        return None
    if not isinstance(data, dict) or set(data) != {"id", "rect"}:
        return None
    tab_id = data["id"]
    if not isinstance(tab_id, str) or not _BROWSER_TAB_ID.fullmatch(tab_id):
        return None
    raw = data["rect"]
    if raw is None:
        return {"id": tab_id, "rect": None}
    if not isinstance(raw, dict) or set(raw) != {"x", "y", "w", "h"}:
        return None
    nums = {k: _place_number(raw[k]) for k in ("x", "y", "w", "h")}
    if any(v is None for v in nums.values()) or nums["w"] < 0 or nums["h"] < 0:
        return None
    lim = BROWSER_PLACE_LIMIT
    rect = {k: int(round(max(-lim, min(lim, v)))) for k, v in nums.items()}
    rect["w"], rect["h"] = max(0, rect["w"]), max(0, rect["h"])
    if rect["w"] == 0 or rect["h"] == 0:
        return {"id": tab_id, "rect": None}
    return {"id": tab_id, "rect": rect}


def response_action(
    *,
    is_main_frame: bool,
    can_show_mime: bool,
    content_disposition: str | None,
) -> str:
    """``"allow"`` or ``"download"`` for a response WebKit is about to render.

    Anything the engine cannot show inline (a parquet, a zip, a .fused) and
    anything the server marks ``attachment`` becomes a download instead of a
    blank page or a "cannot show" sheet.
    """
    if not is_main_frame:
        return "allow"
    if _is_attachment(content_disposition):
        return "download"
    if not can_show_mime:
        return "download"
    return "allow"


def _is_attachment(disposition: str | None) -> bool:
    if not disposition:
        return False
    return disposition.split(";", 1)[0].strip().lower() == "attachment"


_UNSAFE_NAME = re.compile(r"[\x00-\x1f/\\:]")


# Destinations handed out for downloads still in flight. A download's file
# does not exist yet when its name is chosen (WebKit and Chromium both create
# it a moment later), so two back-to-back downloads of the same name would
# both be handed `name.ext` and the second would replace the first. Released
# by `release_download_destination` when the download finishes or fails; a
# release that never comes (the window closed mid-download) only costs one
# skipped number.
_reserved_destinations: set[str] = set()
_reserved_lock = threading.Lock()


def _reservation_key(path: str) -> str:
    """Names the default macOS filesystem treats as one file share a key:
    APFS ignores case and Unicode normalization (`Report.csv` is
    `report.csv`). On a case-sensitive filesystem this only ever costs a
    skipped number."""
    return unicodedata.normalize("NFC", path).casefold()


def download_destination(downloads_dir: str, suggested: str | None,
                         exists=os.path.exists) -> str:
    """A path under ``downloads_dir`` that does not exist yet, reserved for
    this download until `release_download_destination`.

    Named the way Chrome names a repeat download: ``name.ext``, then
    ``name (1).ext``, ``name (2).ext`` … — a download is always saved, never
    skipped or written over an earlier one. The suggested name is reduced to
    one safe path component first; an empty or unusable one becomes
    ``download``.
    """
    name = _UNSAFE_NAME.sub("_", (suggested or "").strip()) or "download"
    if name in (".", ".."):
        name = "download"
    stem, ext = os.path.splitext(name)
    if not stem:  # ".bashrc"-style names: keep the whole thing as the stem
        stem, ext = name, ""
    with _reserved_lock:
        candidate = os.path.join(downloads_dir, name)
        counter = 1
        while _reservation_key(candidate) in _reserved_destinations or exists(candidate):
            candidate = os.path.join(downloads_dir, f"{stem} ({counter}){ext}")
            counter += 1
        _reserved_destinations.add(_reservation_key(candidate))
    return candidate


def release_download_destination(path: str | None) -> None:
    """Give back a name `download_destination` reserved, once its download
    has finished (the file now exists and `exists` guards it) or failed."""
    if not path:
        return
    with _reserved_lock:
        _reserved_destinations.discard(_reservation_key(str(path)))
