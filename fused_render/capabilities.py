"""Where each OS-bound feature runs: the one table.

fused-render ships on macOS, Linux and Windows, and not every feature exists on
all three. Some never can (iMessage reads a macOS database); some just have no
backend yet. Either way the answer is written here, once, instead of being
implied by whichever `sys.platform` check a module happens to contain.

A new feature that is not built for every OS adds a row naming the ones it
runs on. That is all "not on Windows yet" costs: the server reads the row to
refuse, and the shell reads `/api/config`'s `capabilities` to hide the entry
point. Leaving an OS out is a normal state, not a bug.

A row says whether the feature exists on that OS at all. Whether it is usable
in THIS process (an extra installed, a packaged app, a GUI session) is a
separate, runtime question the feature's own `available()` still answers.

Stdlib only, and imports nothing heavier than `_platform`: `/api/config` reads
it on every shell load.
"""
from __future__ import annotations

import sys

from fused_render import _platform

DARWIN, LINUX, WIN32 = "darwin", "linux", "win32"
PLATFORMS = (DARWIN, LINUX, WIN32)
_ALL = frozenset(PLATFORMS)
_UNIX = frozenset({DARWIN, LINUX})
_MAC = frozenset({DARWIN})

# feature -> the platforms it runs on. Keep the reason beside a missing OS:
# "never" (bound to another OS's software) reads differently from "not yet".
FEATURES = {
    # Bots: per-bot Chrome/Edge over CDP, the `claude -p` engine, routines.
    "bots": _ALL,
    # A bot's Chrome profile sealed at rest (bots/browser.py: macOS Keychain key + openssl/tar). Not yet elsewhere.
    "bot_profile_encryption": _MAC,
    # The drawer's "Claude" command-log tab: Claude Code's Bash commands are
    # mirrored through CLAUDE_CODE_SHELL_PREFIX, a POSIX sh wrapper
    # (claude_shell_prefix.sh; claude_agent/agent.py sets no prefix on Windows). Not yet.
    "claude_command_log": _UNIX,
    # `claude remote-control` in a pty; refused on win32 (claude_remote.py). Not yet.
    "remote_control": _UNIX,
    # The pre-forked run pool needs fork-safe workers (warm_run.py). Not yet.
    "warm_run": _UNIX,
    # sysmon: libproc (macOS), /proc (Linux), Toolhelp + ntdll (Windows).
    "system_monitor": _ALL,
    # capture/: ScreenCaptureKit (macOS), the desktop portal (Linux), GDI stills (Windows); off macOS a
    # recording is encoded by the page (`capture/_sink.py`).
    "screen_capture": _ALL,
    # In-app self-update of the packaged app (update/mac.py, update/linux.py,
    # update/windows.py).
    "self_update": _ALL,
    # App windows owned by the app instead of browser tabs: WKWebView/CEF
    # (macOS), WebKitGTK (Linux), WebView2 (Windows; browser tabs when the
    # WebView2 Runtime is missing).
    "native_windows": _ALL,
    # Local model runtime (fused_render/ai). Out of scope on Windows.
    "local_ai": _UNIX,
    # A routine that fires while the app is closed (schedule_wake.py: a LaunchAgent on macOS, a Task
    # Scheduler task on Windows). Linux relies on its start-at-login entry instead, by choice.
    "schedule_wake": frozenset({DARWIN, WIN32}),
    # AppKit panels: the Option-Space launcher, the recording pill, the menu-bar Dock.
    "launcher": _MAC,
    "recording_pill": _MAC,
    "menubar_dock": _MAC,
    # Bound to Apple software: never elsewhere.
    "imessage": _MAC,
    "apple_apps": _MAC,
}


def current(platform=None):
    """This process's platform as one of PLATFORMS (None for anything else).
    Pure when `platform` is passed."""
    if platform is None:
        # Read through `_platform` at call time, so a test that flips
        # `_platform.IS_WINDOWS` sees the Windows column.
        platform = WIN32 if _platform.IS_WINDOWS else sys.platform
    if platform.startswith("linux"):
        return LINUX
    return platform if platform in PLATFORMS else None


def supported(feature, platform=None):
    """Does `feature` exist on `platform` (default: here)? Raises KeyError for a
    feature with no row, so a typo cannot read as "unsupported"."""
    return current(platform) in FEATURES[feature]


def snapshot(platform=None):
    """`{feature: bool}` for `platform`, the shape `/api/config` serves."""
    here = current(platform)
    return {name: here in platforms for name, platforms in sorted(FEATURES.items())}
