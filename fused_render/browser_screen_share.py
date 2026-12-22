"""Screen sharing from a browser tab: what can be shared, and macOS's gate
(D1768 / SPEC BT-30).

The engine has no source picker of its own (an embedded Chromium answers a
getDisplayMedia with the whole first display, and the macOS system picker
is wired only into Chrome's own UI), so the app asks and picks: one sheet
per share — "<site> wants to share your screen", a menu of the screens and
the other apps' windows, Share / Don't Allow (`browser_views.BrowserViews.
pick_screen`) — and the engine opens exactly the source chosen
(FRCefApp.cc `kScreenShareShim`). Never remembered: every share asks.

macOS gates the capture itself (Screen & System Audio Recording, TCC). The
state is READ without a dialog (`granted`); macOS is asked (`request`)
only after the reader's Allow, and only its first answer is a dialog of its
own — a later refusal is explained by the app with the way to System
Settings. A grant counts from the app's next launch (macOS's rule).

Source ids are Chromium's DesktopMediaID strings: "screen:<CGDirectDisplayID>:0"
and "window:<CGWindowID>:0"."""
from __future__ import annotations

import logging
import os
import time

logger = logging.getLogger(__name__)

#: System Settings › Privacy & Security › Screen & System Audio Recording.
SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
#: Smallest window offered (points): toolbars, palettes and invisible
#: helper windows are not something anyone presents.
MIN_WINDOW = 60
#: Windows offered at most (front to back).
MAX_WINDOWS = 40
#: A window's title in the menu, at most.
MAX_TITLE = 80
#: Apps whose windows are never offered: the system's own surfaces.
_SYSTEM_OWNERS = frozenset({
    "Window Server", "Dock", "Control Center", "Notification Center", "SystemUIServer",
    "Spotlight", "loginwindow", "Wallpaper", "WindowManager", "TextInputMenuAgent",
})


def screen_id(display: int) -> str:
    return f"screen:{int(display)}:0"


def window_id(number: int) -> str:
    return f"window:{int(number)}:0"


def _clean(text, limit: int) -> str:
    """A title as menu text: control characters and bidi overrides out,
    whitespace folded, cut at ``limit``."""
    s = "".join(" " if (ord(c) < 32 or 0x202A <= ord(c) <= 0x202E or 0x2066 <= ord(c) <= 0x2069)
                else c for c in str(text or ""))
    s = " ".join(s.split())
    return s if len(s) <= limit else s[: limit - 1].rstrip() + "…"


def screen_rows(screens) -> list[dict]:
    """The screens, main first: ``screens`` = [(display id, name)] in
    NSScreen order (the first is the main one)."""
    rows: list[dict] = []
    several = len(screens) > 1
    for display, name in screens:
        try:
            num = int(display)
        except (TypeError, ValueError):
            continue
        label = "Entire screen"
        name = _clean(name, MAX_TITLE)
        if several and name:
            label = f"Entire screen — {name}"
        rows.append({"id": screen_id(num), "kind": "screen", "label": label, "pid": None})
    return rows


def window_rows(infos, own_pid: int) -> list[dict]:
    """The other apps' windows worth sharing, front to back, from
    CGWindowListCopyWindowInfo's dictionaries: normal level, visible, of a
    size, with a title (macOS gives titles only to an app it lets record
    the screen), never this app's own (its window would show itself)."""
    rows: list[dict] = []
    for info in infos or ():
        try:
            if int(info.get("kCGWindowLayer", 1)) != 0:
                continue
            pid = int(info.get("kCGWindowOwnerPID", -1))
            if pid == own_pid or pid < 0:
                continue
            if float(info.get("kCGWindowAlpha", 1.0)) <= 0:
                continue
            bounds = info.get("kCGWindowBounds") or {}
            if float(bounds.get("Width", 0)) < MIN_WINDOW or float(bounds.get("Height", 0)) < MIN_WINDOW:
                continue
            owner = _clean(info.get("kCGWindowOwnerName"), 40)
            title = _clean(info.get("kCGWindowName"), MAX_TITLE)
            if not title or owner in _SYSTEM_OWNERS:
                continue
            number = int(info["kCGWindowNumber"])
        except (KeyError, TypeError, ValueError):
            continue
        label = f"{owner} — {title}" if owner and owner != title else title
        rows.append({"id": window_id(number), "kind": "window", "label": label, "pid": pid})
        if len(rows) >= MAX_WINDOWS:
            break
    return rows


# ---- macOS ------------------------------------------------------------------------------

def granted() -> bool:
    """May this app record the screen? Read only: never a dialog."""
    try:
        import Quartz

        return bool(Quartz.CGPreflightScreenCaptureAccess())
    except Exception:  # noqa: BLE001 — unknown: ask, and let macOS answer
        logger.warning("browser: could not read the Screen Recording permission", exc_info=True)
        return False


def request() -> bool:
    """macOS's own question (its dialog the first time only); True when
    the app may record now."""
    import Quartz

    return bool(Quartz.CGRequestScreenCaptureAccess())


def _asked_path() -> str:
    from fused_render.shell import storage

    return os.path.join(storage.base_home_dir(), "browser_profiles", "screen-asked")


def asked_before() -> bool:
    """Has macOS been asked already (by this app's earlier share)? Then a
    refusal gets the app's own explanation: macOS shows its dialog once."""
    return os.path.exists(_asked_path())


def mark_asked() -> None:
    path = _asked_path()
    try:
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(str(int(time.time())))
    except OSError:
        logger.warning("browser: could not note the Screen Recording question", exc_info=True)


def sources() -> list[dict]:
    """The screens, then the other apps' windows (front to back)."""
    from AppKit import NSScreen

    screens = []
    for s in NSScreen.screens() or ():
        try:
            number = s.deviceDescription().objectForKey_("NSScreenNumber")
            name = s.localizedName() if s.respondsToSelector_(b"localizedName") else ""
            screens.append((int(number), str(name or "")))
        except Exception:  # noqa: BLE001 — a screen we cannot name is not offered
            logger.debug("browser: screen skipped", exc_info=True)
    rows = screen_rows(screens)
    try:
        import Quartz

        infos = Quartz.CGWindowListCopyWindowInfo(
            Quartz.kCGWindowListOptionOnScreenOnly | Quartz.kCGWindowListExcludeDesktopElements,
            Quartz.kCGNullWindowID) or []
        rows += window_rows([dict(i) for i in infos], os.getpid())
    except Exception:  # noqa: BLE001 — the screens still are
        logger.warning("browser: could not list windows to share", exc_info=True)
    return rows


def menu(rows: list[dict]):
    """An NSPopUpButton of ``rows`` (an icon each: a display for a screen,
    the app's for a window; a line between screens and windows), the
    first selected: the accessory of the share sheet."""
    from AppKit import NSImage, NSMakeRect, NSMakeSize, NSMenuItem, NSPopUpButton, NSRunningApplication

    popup = NSPopUpButton.alloc().initWithFrame_pullsDown_(NSMakeRect(0, 0, 340, 26), False)
    items = popup.menu()
    shown_kind = None
    for i, row in enumerate(rows):
        if shown_kind is not None and row["kind"] != shown_kind:
            items.addItem_(NSMenuItem.separatorItem())
        shown_kind = row["kind"]
        # Added through the menu, not addItemWithTitle:, which drops an
        # item with an equal title (two windows named alike).
        item = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(row["label"], None, "")
        item.setTag_(i)
        icon = None
        try:
            if row["kind"] == "screen":
                icon = NSImage.imageWithSystemSymbolName_accessibilityDescription_("display", None)
            elif row.get("pid"):
                app = NSRunningApplication.runningApplicationWithProcessIdentifier_(row["pid"])
                icon = app.icon() if app is not None else None
                if icon is not None:
                    icon = icon.copy()
        except Exception:  # noqa: BLE001 — no icon then
            icon = None
        if icon is not None:
            icon.setSize_(NSMakeSize(16, 16))
            item.setImage_(icon)
        items.addItem_(item)
    popup.selectItemWithTag_(0)
    return popup


def chosen(popup, rows: list[dict]) -> str | None:
    """The source the menu shows chosen, or None."""
    try:
        item = popup.selectedItem()
        i = int(item.tag()) if item is not None else -1
    except Exception:  # noqa: BLE001
        return None
    return rows[i]["id"] if 0 <= i < len(rows) else None
