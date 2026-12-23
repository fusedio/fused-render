"""Chrome-backed browser tabs (SPEC §58 BT-38, D1812): the third tab host.

Where no native window can lay a web view over a browser tab — the app served
to the person's own browser on Windows, a pip install on any OS, a Mac whose
app ships no engine — the tab's page is a REAL CHROME this server runs,
headless, streamed into the tab's slot.

SOUND is the page's own: Chrome plays it on this computer, as any browser
does, whichever tab is shown, until the tab closes. For TESTS only, the
environment variable `FUSED_RENDER_BROWSER_MUTE=1` launches Chrome with
`--mute-audio`; it is no setting and nothing in the app reads it out.

THE SHAPE. Nothing of the protocol is new; only who enacts it is:

- the shell's stand-in for the native handler (frontend
  `platform/lib/browser-chrome.ts`) sends the very messages a native host
  gets, over one WebSocket per window (`Window`, `server/routers/
  browser_chrome.py`), and dispatches what comes back as the same
  `fused:browser-native` events;
- each window has the toolkit-free controller the Linux host uses
  (`supervisor/_linux/browser_tabs.BrowserTabs`: ids, popups, presses,
  downloads, dialogs, permissions — one set of rules, `browser_policy`), over
  a DevTools backend (`ChromeBackend`);
- one Chrome per browser profile (`ProfileChrome`), launched by the bots' own
  `BrowserProcess` (discovery, launch, quit latch, clean stop) on a
  user-data-dir of its own, `<home>/browser_chrome/<profile id>/`. A tab is a
  DevTools page target (`Page`), in a Chrome window of its own so every shown
  tab is painted;
- the tab's page opens a second WebSocket for its own view (`Viewer`): JPEG
  frames out, input in. It draws the stream in its own slot, so the app's
  menus sit above it by ordinary stacking and the native hosts' holes, dim
  and block do nothing here.

A PAGE WITH NO WINDOW. A reload of the window, or its socket dropping, leaves
its pages for the window that comes in its place: `PARK_S`, and for tabs not
drawn there yet `LEFT_S`, both counted once from when the page first lost its
window. Until it is drawn again such a page is FROZEN (`Page.freeze`): no
sound, no script, no timer; what it had already asked the network for, and a
shared or service worker of its site, may still run. A tab closed before it was
drawn ends its page at once (`ChromeTabs._drop`).

THREADS. Everything but frames runs on ONE thread (`Loop`), as the controller
expects. Each Chrome has a reader thread; it hands every event to the loop,
and a screencast frame straight to the viewers.

WHO MAY CONNECT. This machine's own shell, nobody else. The two sockets and
the upload ask `is_local` (peer address AND Host are loopback) and
`ws_origin_ok` / X-Fused, then the window's 128-bit token. Chrome's DevTools port is
Chrome's own on 127.0.0.1; it is launched WITHOUT `--remote-allow-origins`, so
Chrome refuses it to every web page, ours included, and no address of it is
ever sent to a page. A web page in a tab has no handler to post to, and cannot
reach this app's port under any name (a name of its own re-pointed at this
machine too): Chrome is launched with a resolver rule that finds no address
for that port, whoever asks (a page, a frame, a worker, a WebSocket), and
`Page._paused` fails the page's own requests to it before that. What is left:
a system proxy ON THIS MACHINE that resolves names itself could still carry a
worker's or a WebSocket's connection.

A KNOWN LIMIT: Chrome's DevTools port has no password. Another program or
another account on this computer that finds it can drive this profile's Chrome,
signed in as the person (the bots' Chrome is the same). The fix is
`--remote-debugging-pipe`, which has no port; it is not built.

CLAUDE'S SIDE (the chat driving these tabs, D1813) is `browser_chrome_claude`;
`front_window`, `on_screen_tab`, `chat_tab` and `run_on_main` below answer for
this host what `browser_views` answers on macOS (`browser_engine` picks).
`HOST.page_of(view)` is a tab's `Page`; `Page.call(method, params, done)` runs a DevTools command on its
session from any thread, `Page.call_sync` waits for the answer, and
`HOST.add_listener` hears every DevTools event of every page.
"""
from __future__ import annotations

import base64
import heapq
import ipaddress
import itertools
import json
import logging
import os
import queue
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit

from fused_render import _platform, browser_caps
from fused_render import browser_chrome_media as media
from fused_render import browser_policy as bp
from fused_render.browser_chrome_claude import ClaudeSide, Drive, WindowRef
from fused_render.browser_chrome_media import MediaSide
from fused_render import window_policy
from fused_render.bots import browser as bots_browser
from fused_render.shell import browser_profiles as profiles
from fused_render.shell import prefs, storage
from fused_render.supervisor._linux.browser_tabs import ADOPT_TTL_S, ICON_REPORTS, BrowserTabs

logger = logging.getLogger(__name__)

#: Tests only (module docstring): a Chrome launched without sound.
MUTE_ENV = "FUSED_RENDER_BROWSER_MUTE"
#: A Chrome with no tab left quits after this long: long enough that closing
#: the last tab and opening another does not lose session cookies.
IDLE_STOP_S = 300.0
#: How often the switch is looked at while anything runs.
WATCH_S = 1.0
#: How often the pages' titles are read (`ProfileChrome._titles`).
TITLES_S = 1.0
#: A slot being dragged to a new size resizes the page at most this often.
RESIZE_S = 0.08
#: The person's own browser is where a frame is shown: past 2x a JPEG costs
#: far more than it shows.
MAX_SCALE = 2.0
JPEG_QUALITY = 80
MAX_SLOT = 8000
ZOOMS = (0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0, 5.0)
#: The DevTools errors the shell has a plain sentence for (`failReason`).
_ERRORS = {"ERR_NAME_NOT_RESOLVED": -105, "ERR_NAME_RESOLUTION_FAILED": -137, "ERR_CONNECTION_REFUSED": -102,
           "ERR_INTERNET_DISCONNECTED": -106, "ERR_CONNECTION_TIMED_OUT": -118, "ERR_TIMED_OUT": -7,
           "ERR_ABORTED": bp.ERR_ABORTED}
#: One DevTools message past this is dropped unread, one answer or event for a
#: viewer past that is not passed on: a page's own data decides their size.
MAX_CDP = 48 * 1024 * 1024
#: (`MAX_COPY` characters of any script, at up to four bytes each, fit.)
MAX_TELL = 8 * 1024 * 1024
#: Questions of one tab waiting for the person at once.
MAX_ASKS = 8
#: A window that went (its page was reloaded, its socket dropped) leaves its
#: tabs' pages alive this long for the one that comes in its place…
PARK_S = 10.0
#: …and those of tabs not shown there yet this long. Never again from the start:
#: a second reload adds nothing.
LEFT_S = 600.0
#: How long the end of one Chrome is waited for: asked, asked again, ended.
STOP_WAIT_S = 30.0
#: A target nobody claims is a page paused for ever: closed after this long.
UNCLAIMED_S = 5.0
#: Why no Chrome came up, where the page would be.
NO_CHROME = "No Chrome, Chromium, Edge or Brave was found on this computer"
NOT_STARTED = "The browser could not be started"
STILL_HELD = "An earlier browser of this profile is still running and could not be ended"
#: A picture that is not of its page's size: asked for anew so many times, so soon.
MISFITS = 5
MISFIT_S = 0.05
#: How often a tab whose renderer dies before its first page is sent there again.
FIRST_PAGE_TRIES = 3
TOO_BIG = "the answer is too big"
OWN_PAGE = "This app's own pages can't be shown in a web tab"
TOKEN_RE = re.compile(r"[0-9a-f]{32}")

#: What a viewer may ask of its tab's DevTools session by name: input. (Its
#: probes are `eval` messages, `Page.evaluate`.)
VIEWER_METHODS = frozenset({
    "Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Input.insertText", "Input.dispatchDragEvent",
})
#: The page's DevTools events its viewer hears as they are.
VIEWER_EVENTS = frozenset({"Input.dragIntercepted"})


# ---- may this process host such tabs? ------------------------------------------------

def _native_host() -> bool:
    """Does this process have a NATIVE tab host? Then that one is used, as
    before. THE ONE POLICY LINE for Linux: without the first check below, the
    Linux app would prefer Chrome-backed tabs to its WebKitGTK views."""
    if prefs.browser_tabs_on_linux():
        return True
    return prefs.chromium_engine_in_use()


def status() -> dict:
    """`host`: Chrome-backed tabs are this process's kind (no native host);
    `chrome`: a Chrome, Chromium, Edge or Brave was found to run them;
    `busy`: another Fused Render on this home runs them already."""
    host = not _native_host()
    chrome = bool(host and bots_browser.found_chrome())
    return {"host": host, "chrome": chrome, "busy": bool(chrome and prefs.browser_enabled() and not _owner())}


def available() -> bool:
    """The one question: may a browser tab of THIS process be Chrome-backed
    now? The switch on, no native host, a Chrome found, the stores ours. Who
    is asking (this machine only) is each socket's own check (`is_local`)."""
    if not prefs.browser_enabled():
        return False
    state = status()
    return state["host"] and state["chrome"] and not state["busy"]


def tell_agents(on: bool) -> None:
    """Said to the agent processes (their environment is this one's): a chat
    gets the browser tools where a host can drive its tabs (agent.py
    `_browser_tools_supported`, D1813)."""
    if on:
        os.environ["FUSED_RENDER_BROWSER_HOST"] = "chrome"
    else:
        os.environ.pop("FUSED_RENDER_BROWSER_HOST", None)


def capabilities() -> dict:
    """What this host can do (D1810), in its hello and in `/api/config`: what
    `browser_caps.HOSTS` says is built, where its machine facts hold."""
    return browser_caps.host_caps(browser_caps.CHROME, drive=True, recogniser=browser_caps.recogniser_now(), media=True, share=False)


def is_local(conn) -> bool:
    """Is this request or socket from this very machine: the peer's address
    AND the name it asked for are loopback? A LAN or tailnet peer fails the
    first, a page that re-points its own name at 127.0.0.1 the second."""
    client = getattr(conn, "client", None)
    host = urlsplit("//" + (conn.headers.get("host") or "")).hostname or ""
    if host not in ("127.0.0.1", "localhost", "::1") and not host.endswith(".localhost"):
        return False
    try:
        ip = ipaddress.ip_address((client.host if client else "").split("%")[0])
    except ValueError:
        return False
    return (getattr(ip, "ipv4_mapped", None) or ip).is_loopback


# ---- the stores ----------------------------------------------------------------------

_OWNER: dict = {"fh": None}
_OWNER_LOCK = threading.Lock()


def root_dir() -> str:
    return os.path.join(storage.base_home_dir(), "browser_chrome")


def store_dir(profile_id: str) -> str:
    if not profiles.valid_id(profile_id):
        raise ValueError(f"not a profile id: {profile_id!r}")
    return os.path.join(root_dir(), profile_id)


def uploads_dir() -> str:
    return os.path.join(root_dir(), "uploads")


def new_upload_folder() -> str:
    """Where one pick's files are kept until its tab closes; whatever is left
    goes when the server stops, and when it starts."""
    os.makedirs(uploads_dir(), mode=0o700, exist_ok=True)
    return tempfile.mkdtemp(dir=uploads_dir())


def _owner() -> bool:
    """Chrome takes a user-data-dir for itself, so one server at a time runs
    the ones under this home: an flock, held until `HOST.stop_all`."""
    with _OWNER_LOCK:
        if _OWNER["fh"] is not None:
            return True
        try:
            os.makedirs(root_dir(), mode=0o700, exist_ok=True)
            fh = open(os.path.join(root_dir(), ".lock"), "a+", encoding="utf-8")
        except OSError:
            return False
        if not _platform.flock(fh, blocking=False):
            fh.close()
            return False
        _OWNER["fh"] = fh
        return True


def _disown() -> None:
    with _OWNER_LOCK:
        fh, _OWNER["fh"] = _OWNER["fh"], None
        if fh is not None:
            fh.close()


def user_agent(chrome: str) -> str:
    """A plain Chrome's user-agent for this OS: headless Chrome names itself
    otherwise, and sites turn it away."""
    major = 0
    try:
        if sys.platform == "win32":
            # `chrome.exe --version` opens a window there: the version is the folder beside it.
            names = [n for n in os.listdir(os.path.dirname(chrome)) if re.fullmatch(r"\d+(\.\d+){3}", n)]
            major = max((int(n.split(".")[0]) for n in names), default=0)
        else:
            out = subprocess.run([chrome, "--version"], capture_output=True, text=True, encoding="utf-8",
                                 errors="replace", timeout=5, close_fds=False).stdout
            m = re.search(r"(\d+)\.\d+\.\d+\.\d+", out)
            major = int(m.group(1)) if m else 0
    except Exception:  # noqa: BLE001 — a version nobody could read: the train's count
        pass
    system = {"darwin": "Macintosh; Intel Mac OS X 10_15_7", "win32": "Windows NT 10.0; Win64; x64"}.get(
        sys.platform, "X11; Linux x86_64")
    return (f"Mozilla/5.0 ({system}) AppleWebKit/537.36 (KHTML, like Gecko) "
            f"Chrome/{major or bp.user_agent_chrome_major(0)}.0.0.0 Safari/537.36")


def _command_lines() -> list[tuple[int, str]] | None:
    """(pid, command line) of every process here that may be a Chrome of ours;
    None when the system would not say. Windows has no `ps`: WMI is asked
    through PowerShell, as `canvas_sync_state.process_argv` does."""
    if sys.platform.startswith("linux"):
        out = []
        try:
            pids = [int(n) for n in os.listdir("/proc") if n.isdigit()]
        except OSError:
            return None
        for pid in pids:
            try:
                with open(f"/proc/{pid}/cmdline", "rb") as fh:
                    # Chrome writes its own over this with spaces: one spelling for both.
                    out.append((pid, fh.read().replace(b"\0", b" ").decode("utf-8", "replace")))
            except OSError:
                continue
        return out
    if sys.platform == "win32":
        # Never by its bare name: Windows looks in the current folder first.
        cmd = [os.path.join(os.environ.get("SystemRoot") or r"C:\Windows", "System32", "WindowsPowerShell", "v1.0",
                            "powershell.exe"), "-NoProfile", "-NonInteractive", "-Command",
               "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "
               "\"CommandLine LIKE '%--user-data-dir=%'\" -ErrorAction Stop | "
               "ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }"]
    else:
        cmd = ["/bin/ps", "-axww", "-o", "pid=,command="]
    try:
        got = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=15,
                             close_fds=False,
                             # An app started from Finder has no locale, and `ps` then spells an accented
                             # folder in escapes.
                             env={**os.environ, "LC_ALL": "en_US.UTF-8"})
    except (OSError, subprocess.SubprocessError):
        return None
    if got.returncode:
        return None
    rows = (line.strip().split(" ", 1) for line in got.stdout.splitlines())
    return [(int(r[0]), r[1]) for r in rows if len(r) == 2 and r[0].isdigit()]


def holders(profile: str) -> list[int] | None:
    """The browser processes (never their helpers) running on exactly this
    user-data-dir; None when that cannot be told."""
    rows = _command_lines()
    if rows is None:
        return None
    # `launch_args` always puts another switch after it; Windows quotes one with a space in it.
    mine = re.compile(r'(^|[\s"])--user-data-dir=' + re.escape(profile) + r'"?(\s+--|\s*$)')
    return [pid for pid, line in rows
            if pid != os.getpid() and " --type=" not in line and mine.search(line) and _is_browser(line)]


def _is_browser(line: str) -> bool:
    """Is the program of this command line a browser, not something that only
    names one (a shell, a `grep`)? What stands before its first switch."""
    program = line.split(" --", 1)[0].strip().strip('"')
    ours = bots_browser.found_chrome()
    if ours and re.match(r'"?' + re.escape(ours) + r'"?(\s|$)', line):
        return True
    name = re.split(r"[/\\]", program)[-1]
    return bool(re.search(r"chrome|chromium|edge|brave", name, re.I)) and (os.path.isfile(program) or " /" not in program)


def _gone(pid: int) -> bool:
    try:
        _platform.probe_pid(pid)
        return False
    except ProcessLookupError:
        return True
    except OSError:
        return False


def _end(pid: int) -> None:
    """Ask, then insist (a stopped or stuck process takes no asking). Chrome's
    helpers go with it."""
    for sig in (signal.SIGTERM, getattr(signal, "SIGKILL", signal.SIGTERM)):  # Windows: both end it at once
        try:
            os.kill(pid, sig)
        except OSError:
            pass
        end = time.monotonic() + 3
        while time.monotonic() < end:
            try:
                _platform.probe_pid(pid)
            except OSError:
                return
            time.sleep(0.05)


class _Child:
    """A process `os.posix_spawn` started, as `BrowserProcess` uses a Popen."""

    def __init__(self, pid: int) -> None:
        self.pid, self.returncode = pid, None
        self._lock = threading.Lock()

    def poll(self) -> int | None:
        with self._lock:
            if self.returncode is None:
                try:
                    pid, status = os.waitpid(self.pid, os.WNOHANG)
                    if pid:
                        self.returncode = os.waitstatus_to_exitcode(status)
                except ChildProcessError:  # reaped by somebody else
                    self.returncode = -1
            return self.returncode

    def wait(self, timeout: float | None = None) -> int:
        end = None if timeout is None else time.monotonic() + timeout
        while self.poll() is None:
            if end is not None and time.monotonic() >= end:
                raise subprocess.TimeoutExpired(str(self.pid), timeout or 0)
            time.sleep(0.02)
        return self.returncode

    def kill(self) -> None:
        if self.poll() is None:
            os.kill(self.pid, signal.SIGKILL)


class TabsProcess(bots_browser.BrowserProcess):
    """The bots' Chrome process with a browser tab's command line: always
    headless, nothing granted, DevTools refused to web pages."""

    GRANTS = ()

    def __init__(self, data_dir: str) -> None:
        super().__init__(data_dir, os.path.join(data_dir, "run"))
        self.scale = 1.0
        self.app_port = 0

    @property
    def pid_path(self) -> str:
        return os.path.join(self.cache_dir, "chrome.pid")

    def spawn(self, args):
        """NEVER A FORK: with libproj loaded in this server (any map or raster
        page) a forked child dies before it is Chrome, and `start_new_session`
        makes a Popen fork (tests/test_git_posix_spawn.py has the rule). A
        session of its own all the same: a terminal's Ctrl+C is not Chrome's,
        and it and its helpers end as one group."""
        if sys.platform == "win32":
            return super().spawn(args)
        actions = [(os.POSIX_SPAWN_OPEN, fd, os.devnull, os.O_RDWR, 0) for fd in (0, 1, 2)]
        reset = [getattr(signal, n) for n in ("SIGPIPE", "SIGXFSZ") if hasattr(signal, n)]  # as Popen does
        try:
            pid = os.posix_spawn(args[0], args, os.environ, file_actions=actions, setsid=True, setsigdef=reset)
        except NotImplementedError:  # a C library with no such flag: a group of its own, then
            pid = os.posix_spawn(args[0], args, os.environ, file_actions=actions, setpgroup=0, setsigdef=reset)
        return _Child(pid)

    def launched(self, pid) -> None:
        with open(self.pid_path, "w", encoding="utf-8") as fh:
            fh.write(str(pid))

    def answers(self) -> bool:
        """Does the Chrome `session` names answer, and is it this profile's?
        A port or a pid can be another program's by now: the browser's own id,
        written into the profile, says. No answer is NOT "not running"."""
        sess = self.session()
        if not sess:
            return False
        try:
            with open(os.path.join(self.profile, "DevToolsActivePort"), encoding="utf-8") as fh:
                browser = fh.read().split("\n")[1].strip()
            url = bots_browser._http(sess["port"], "/json/version")["webSocketDebuggerUrl"]
            return bool(browser) and url.endswith(browser)
        except Exception:  # noqa: BLE001 — nobody answers there
            return False

    def _recorded(self) -> list[int]:
        out = [(self.session() or {}).get("pid")]
        try:
            with open(self.pid_path, encoding="utf-8") as fh:
                out.append(int(fh.read()))
        except (OSError, ValueError):
            pass
        return [p for p in out if isinstance(p, int) and p > 0]

    def left_traces(self) -> bool:
        return os.path.exists(self.session_path) or os.path.exists(self.pid_path)

    def quit(self, sure: bool = False) -> bool:
        """Stop what runs on this profile, whoever started it and whether it
        answers or not. True only once nothing does; False when that cannot
        be had or told, and then what names it is kept. ``sure``: look even
        where nothing says one was started."""
        with self.lock:
            named = self.left_traces()
            own = self._proc  # forgotten by `stop`
            pids = self._recorded()
            if self.answers() or (self._proc is not None and self._proc.poll() is None):
                self.stop(seal=False)
            if not named and not sure:
                return True
            held = holders(self.profile)
            if held is None and ((own is not None and own.poll() is not None) or all(_gone(p) for p in pids)):
                # The system will not list its processes (PowerShell can be
                # forbidden): this server saw its own end, or every process
                # ever recorded here is gone.
                held = []
            for pid in held or ():
                logger.info("browser tabs: a Chrome left on %s is ended (pid %d)", os.path.basename(self.data_dir), pid)
                _end(pid)
            if held is None or (held and holders(self.profile) != []):
                logger.warning("browser tabs: could not tell or end what runs on %s", os.path.basename(self.data_dir))
                return False
            for path in (self.session_path, self.pid_path):
                try:
                    os.remove(path)
                except OSError:
                    pass
            return True

    def launch_args(self, chrome, origin, headed):
        return [
            chrome, "--headless=new", *(["--mute-audio"] if os.environ.get(MUTE_ENV) == "1" else []),
            f"--user-agent={user_agent(chrome)}",
            f"--force-device-scale-factor={self.scale:g}",  # what a frame's pixels are counted in
            "--remote-debugging-port=0", "--disable-blink-features=AutomationControlled",
            f"--user-data-dir={self.profile}", "--no-first-run", "--no-default-browser-check",
            # Not `--disable-background-networking`, as the bots have it: people sign in here, and it
            # stops the Safe Browsing and certificate-revocation lists being kept up to date.
            # Without it a profile takes in Chrome's components, about 170 MB (measured). Its own AI
            # models are left out of that: the one a page can ask for is several GB.
            "--disable-features=OptimizationGuideModelDownloading,OptimizationGuideOnDeviceModel,"
            "OptimizationHintsFetching,OptimizationTargetPrediction,OptimizationHints",
            "--disable-sync", "--hide-crash-restore-bubble",
            # Headless Chrome has nowhere to draw these: a page is told no at once, never left waiting
            # (a screen-sharing picker nobody sees never answers, measured).
            # A camera or microphone the person said yes to is granted over DevTools (`browser_chrome_media`).
            "--deny-permission-prompts", "--auto-reject-capture", *media.launch_flags(),
            # No address is ever found for the app's own port, under any name and for any kind of request.
            *([f"--host-resolver-rules=MAP *:{self.app_port} ~NOTFOUND"] if _guards_port(self.app_port) else []),
            f"--window-size={self.viewport[0]},{self.viewport[1]}", "about:blank",
        ]


# ---- the one thread ------------------------------------------------------------------

class Loop:
    """The thread the controller, the pages and every DevTools event but a
    frame run on."""

    def __init__(self) -> None:
        self._q: queue.SimpleQueue = queue.SimpleQueue()
        self._timers: list = []
        self._seq = itertools.count()
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()

    def post(self, fn) -> None:
        with self._lock:
            if self._thread is None:
                self._thread = threading.Thread(target=self._run, name="chrome-tabs", daemon=True)
                self._thread.start()
        self._q.put((0.0, fn))

    def after(self, delay_s: float, fn) -> None:
        """``fn`` later (0: after what is queued now). From any thread."""
        self._q.put((time.monotonic() + delay_s if delay_s > 0 else 0.0, fn))

    def on_loop(self) -> bool:
        return threading.current_thread() is self._thread

    def _run(self) -> None:
        while True:
            wait = None
            if self._timers:
                wait = max(0.0, self._timers[0][0] - time.monotonic())
            try:
                due, fn = self._q.get(timeout=wait) if wait is not None else self._q.get()
                if due:
                    heapq.heappush(self._timers, (due, next(self._seq), fn))
                    fn = None
            except queue.Empty:
                fn = heapq.heappop(self._timers)[2]
            if fn is not None:
                try:
                    fn()
                except Exception:  # noqa: BLE001 — one page's trouble never stops the others
                    logger.exception("browser tabs: a step failed")


#: What Chrome waits for an answer to: a message of these that was dropped is
#: answered with a no, or the page behind it would hang for ever.
_REFUSALS = {
    "Fetch.requestPaused": lambda r: ("Fetch.failRequest", {"requestId": r, "errorReason": "BlockedByClient"}),
    "Fetch.authRequired": lambda r: ("Fetch.continueWithAuth", {"requestId": r, "authChallengeResponse": {"response": "CancelAuth"}}),
    "Page.javascriptDialogOpening": lambda _r: ("Page.handleJavaScriptDialog", {"accept": False}),
}


def dropped(head: bytes, tail: bytes) -> str:
    """What stands for a message too big to take: an error for the call it
    answers, or its event's name, session and request alone. Only from its
    two ends, which are Chrome's own words, never the page's."""
    start, end = head.decode("utf-8", "replace"), tail.decode("utf-8", "replace")
    answer = re.match(r'\s*\{"id":(\d+)', start)
    if answer:
        return json.dumps({"id": int(answer[1]), "error": {"message": TOO_BIG}})
    event = re.match(r'\s*\{"method":"([A-Za-z.]+)"(?:,"params":\{"requestId":"([^"\\]{1,200})")?', start)
    session = re.search(r'"sessionId":"([0-9A-Za-z]+)"\}\s*$', end)
    return json.dumps({"dropped": event[1], "request": event[2], "sessionId": session and session[1]}) if event else "{}"


class _Socket(bots_browser.WS):
    """The bots' DevTools socket, a message past `MAX_CDP` read and dropped:
    a page may put any amount of text in a dialog or a title."""

    def recv(self):
        parts, size, head, tail = [], 0, b"", b""
        while True:
            b1, b2 = self._recv_exact(2)
            n = b2 & 0x7F
            if n == 126:
                n = int.from_bytes(self._recv_exact(2), "big")
            elif n == 127:
                n = int.from_bytes(self._recv_exact(8), "big")
            op = b1 & 0x0F
            if op == 0x8:
                raise RuntimeError("websocket closed by peer")
            size += n if op < 0x8 else 0
            if size > MAX_CDP:
                head = head or b"".join(parts)[:4096]
                tail = b"".join(parts)[-4096:] or tail
                parts = []
                while n:
                    chunk = self._recv_exact(min(n, 1 << 20))
                    n -= len(chunk)
                    if len(head) < 4096:
                        head += chunk[:4096 - len(head)]
                    tail = (tail + chunk)[-4096:]
            else:
                data = self._recv_exact(n)
                if op < 0x8:
                    parts.append(data)
            if op < 0x8 and b1 & 0x80:
                return b"".join(parts).decode() if size <= MAX_CDP else dropped(head, tail)


class Cdp:
    """One Chrome's browser-level DevTools socket, every page on it as a flat
    session. Commands never wait: an answer comes back on the loop."""

    def __init__(self, url: str, loop: Loop, on_event, on_frame, on_closed) -> None:
        self._ws = _Socket(url, timeout=10)
        self._ws.sock.settimeout(None)
        self._ws.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        self._loop, self._on_event, self._on_frame, self._on_closed = loop, on_event, on_frame, on_closed
        self._lock = threading.Lock()
        self._ids = itertools.count(1)
        self._waiting: dict[int, object] = {}
        self.closed = False
        threading.Thread(target=self._read, name="chrome-tabs-read", daemon=True).start()

    def call(self, method: str, params: dict | None = None, session: str | None = None, done=None) -> None:
        """``done(result, error)`` on the loop; ``result`` None with an error."""
        msg = {"id": next(self._ids), "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        try:
            with self._lock:
                if self.closed:
                    raise OSError("closed")
                if done is not None:
                    self._waiting[msg["id"]] = done
                self._ws.send(json.dumps(msg))
        except OSError:
            if done is not None:
                self._waiting.pop(msg["id"], None)
                self._loop.post(lambda: done(None, "closed"))

    def _read(self) -> None:
        try:
            while True:
                msg = json.loads(self._ws.recv())
                if "id" in msg:
                    done = self._waiting.pop(msg["id"], None)
                    if done is not None:
                        err = msg.get("error")
                        text = str(err.get("message") or "error") if isinstance(err, dict) else None
                        self._loop.post(lambda d=done, r=msg.get("result"), e=text: d(None if e else (r or {}), e))
                elif msg.get("dropped"):
                    logger.warning("browser tabs: a %s too big to take was dropped", msg["dropped"])
                    if msg["dropped"] in _REFUSALS:
                        self.call(*_REFUSALS[msg["dropped"]](msg.get("request")), msg.get("sessionId"))
                elif msg.get("method") == "Page.screencastFrame":
                    self._on_frame(msg.get("sessionId"), msg.get("params") or {})
                elif msg.get("method"):
                    self._loop.post(lambda m=msg: self._on_event(m["method"], m.get("params") or {}, m.get("sessionId")))
        except Exception:  # noqa: BLE001 — closed, by us or by Chrome going away
            pass
        self.close()
        for done in list(self._waiting.values()):
            self._loop.post(lambda d=done: d(None, "closed"))
        self._waiting.clear()
        self._loop.post(self._on_closed)

    def close(self) -> None:
        self.closed = True
        try:
            self._ws.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self._ws.close()


# ---- what runs in every page before its own scripts ------------------------------------

# COPY: headless Chrome's clipboard is private to it, so what a page copied is
# remembered for the viewer to read after the person's own press
# (`window[Symbol.for("fused.copy")]()`), and written to the real clipboard there.
# PASSKEYS: headless Chrome has nowhere to draw its sheet and the call would
# never settle: it is refused, so the page offers another way.
PAGE_SCRIPT = r"""(() => {
  const K = Symbol.for("fused.copy");
  if (window[K]) return;
  let n = 0, text = "", long = false;
  const note = (t) => { if (typeof t === "string" && t) { long = t.length > 1000000; text = long ? "" : t; n++; } };
  Object.defineProperty(window, K, { value: () => ({ n, text, long }) });
  const C = window.Clipboard && Clipboard.prototype;
  if (C && C.writeText) {
    const w = C.writeText;
    C.writeText = { writeText(t) { return w.call(this, t).then((r) => { note(String(t)); return r; }); } }.writeText;
  }
  if (C && C.write) {
    const w = C.write;
    C.write = { write(items) { return w.call(this, items).then((r) => {
      for (const i of items || []) if (i.types.includes("text/plain")) i.getType("text/plain").then((b) => b.text()).then(note, () => {});
      return r; }); } }.write;
  }
  const picked = () => { const a = document.activeElement;
    if (a && /^(INPUT|TEXTAREA)$/.test(a.tagName) && a.selectionEnd > a.selectionStart) return a.type === "password" ? "" : a.value.slice(a.selectionStart, a.selectionEnd);
    return String(getSelection() || ""); };
  for (const type of ["copy", "cut"]) window.addEventListener(type, (e) => {
    if (e.isTrusted) note((e.defaultPrevented && e.clipboardData && e.clipboardData.getData("text/plain")) || picked()); });
  const P = window.CredentialsContainer && CredentialsContainer.prototype;
  if (P) for (const kind of ["get", "create"]) {
    const real = P[kind];
    if (typeof real !== "function") continue;
    P[kind] = { [kind](o) {
      return o && o.publicKey && o.mediation !== "conditional"
        ? Promise.reject(new DOMException("The operation either timed out or was not allowed.", "NotAllowedError"))
        : real.call(this, o); } }[kind];
  }
})()"""


# Freezing a page pauses what it plays for good: what was playing is remembered,
# and goes on with the page.
PLAYING = """(() => { const k = Symbol.for("fused.playing");
  window[k] = [...document.querySelectorAll("video,audio")].filter((m) => !m.paused); })()"""
PLAY_AGAIN = """(() => { const k = Symbol.for("fused.playing"), was = window[k] || [];
  delete window[k]; for (const m of was) if (m.paused) m.play().catch(() => {}); })()"""


# ---- one tab ---------------------------------------------------------------------------

class Page:
    """One browser tab's page: a DevTools target of its profile's Chrome.
    Everything here runs on the loop unless it says otherwise."""

    def __init__(self, host: "Host", tabs: "ChromeTabs", vid: str, chrome: "ProfileChrome") -> None:
        self.host, self.tabs, self.vid, self.chrome = host, tabs, vid, chrome
        self.target: str | None = None
        self.session: str | None = None
        self.creating = False               # its target is being made
        self.fresh = False                  # made, and on the blank page it was made on
        self.begun = False                  # a load of ours has begun in this target
        self.again = 0                      # how often its first page was asked for again
        self.going = ""                     # the last address it was sent to
        self.children: set[str] = set()     # sessions of its other-site frames
        self.url = ""
        self.at = ""                        # the address last COMMITTED: what the tab truly shows
        self.title = ""
        self.loading = False
        self.back = self.forward = False
        self.want: str | None = None        # the address to be on once the target exists
        self.failed: str | None = None      # the address whose load just failed
        self.error = ""
        self.crashed = False
        self.gone = False
        self.shown = False
        self.casting = False
        self.misfits = 0
        self.frozen = False
        self.lone_since: float | None = None  # when it first lost its window, while it has none
        self.size: tuple[int, int] | None = None
        self.applied: tuple | None = None
        self.resizing = False
        self.zoom = 1.0
        self.opening: str | None = None     # the address of the window.open under way
        self.asks: dict[str, dict] = {}     # what the page waits for an answer to
        self.uploads: list[str] = []
        self.permission_asks: dict = {}     # ask key -> (origin, kinds, reply)
        self.uses: dict = {}                # document -> (what it captures, when it said so)
        self.uses_told = {"camera": False, "microphone": False}
        self.uses_watched = False
        self.media_asking: set = set()      # requests being answered: (session, document, n)
        self.media_given = False            # this document was let to a device
        self.media_quiet = False            # a question was closed unanswered: none till the person acts
        self.claude = Drive()               # what the chat's tools keep of it
        self.docs = 0                       # documents its top frame has shown
        self.world: int | None = None       # `evaluate`'s, in this document
        self.sent = 0
        self.looking = self.look_again = False  # `_moved`: the history is being read
        self.deep = False                   # …and is too big to read
        self.frames: set[str] = set()       # its other-site frames' targets
        self._asked = 0

    # -- commands

    def call(self, method: str, params: dict | None = None, done=None, session: str | None = None) -> None:
        """One DevTools command on this page's session. Any thread;
        ``done(result, error)`` comes on the loop."""
        cdp, sid = self.chrome.cdp, session or self.session
        if cdp is None or sid is None:
            if done is not None:
                self.host.loop.post(lambda: done(None, "no page"))
            return
        cdp.call(method, params, sid, done)

    def call_sync(self, method: str, params: dict | None = None, timeout: float = 10.0):
        """`call`, waited for: ``(result, error)``. Never on the loop."""
        if self.host.loop.on_loop():
            raise RuntimeError("call_sync on the browser tabs' own thread")
        box: queue.SimpleQueue = queue.SimpleQueue()
        self.call(method, params, lambda r, e: box.put((r, e)))
        try:
            return box.get(timeout=timeout)
        except queue.Empty:
            return None, "timeout"

    def evaluate(self, source: str, done, main: bool = False) -> None:
        """``done(remote object or None)`` of ``source`` in the top frame, by
        value, in a world of this app's own: the page's scripts cannot change
        what the DOM says there. ``main``: in the page's."""
        def ran(result, error) -> None:
            if error:
                self.world = None
            value = None if error or (result or {}).get("exceptionDetails") else result.get("result")
            done(value if value is not None and _size(value) <= MAX_TELL else None)

        def run(world) -> None:
            self.call("Runtime.evaluate", {"expression": source, "returnByValue": True,
                                           **({"contextId": world} if world is not None else {})}, ran)

        def made(result, error) -> None:
            if error:
                done(None)
                return
            self.world = result.get("executionContextId")
            run(self.world)

        if main or self.world is not None:
            run(None if main else self.world)
        else:
            self.call("Page.createIsolatedWorld", {"frameId": self.target, "worldName": "fused"}, made)

    # -- the target

    def open(self, url: str | None) -> None:
        self.want = url or self.want
        if self.want:
            self.url, self.loading = self.want, True
        if self.session is not None:
            if self.want:
                self._navigate(self.want)
            return
        self.chrome.run(self._create)

    def _create(self) -> None:
        if self.gone or self.session is not None or self.creating:
            return
        self.crashed = False
        self.creating = self.fresh = True
        self.again = 0
        self.chrome.create(self)

    def adopt(self, target: str, session: str) -> None:
        """This page's target is attached and on a blank page: everything it
        must stand under is set, then it goes to its address."""
        self.target, self.session = target, session
        self.chrome.sessions[session] = self
        self.creating = self.begun = False
        self.applied = self.world = None
        self.looking = self.deep = False
        self.call("Page.enable")
        self.call("Inspector.enable")
        self.call("Page.addScriptToEvaluateOnNewDocument", {"source": PAGE_SCRIPT, "runImmediately": True})
        self._prime(session)
        media.prepare(self, session)
        self.call("Input.setInterceptDrags", {"enabled": True})
        self._guard(session)
        self._fit()
        self.call("Emulation.setFocusEmulationEnabled", {"enabled": True})
        self.call("Runtime.runIfWaitingForDebugger")
        if self.want:
            self._navigate(self.want)
        if self.shown:
            self._cast()

    def _prime(self, session: str) -> None:
        """Listening's dormant registry (`browser_listen.HOOK_JS`, D1786) in
        every document from its first line, so a call set up before Listen is
        pressed is still heard."""
        from fused_render import browser_listen

        if browser_listen.enabled() and browser_caps.recogniser_now():
            self.call("Page.addScriptToEvaluateOnNewDocument", {"source": browser_listen.HOOK_JS, "runImmediately": True},
                      session=session)

    def _guard(self, session: str) -> None:
        """What every session of the tab, its other-site frames' too, stands
        under: the app's own port refused, documents seen (sign-in prompts),
        the file chooser ours."""
        self.call("Target.setAutoAttach", {"autoAttach": True, "waitForDebuggerOnStart": True, "flatten": True,
                                           # Chrome holds a worker still too, listed or not (measured, 159):
                                           # listed, it is let go on.
                                           "filter": [{"type": "iframe"}, {"type": "worker"}]}, session=session)
        self.call("Fetch.enable", {"handleAuthRequests": True, "patterns": [
            {"urlPattern": f"*://*:{self.host.port}/*"}, {"urlPattern": "*", "resourceType": "Document"}]},
            session=session)
        self.call("Page.setInterceptFileChooserDialog", {"enabled": True}, session=session)

    def _navigate(self, url: str) -> None:
        self.want = None
        self.crashed = False
        self.sent += 1
        self.going = url
        mine = self.sent

        def answered(result, error) -> None:
            # Refused (the page's "Leave this page?" answered no) or never
            # begun: the tab is where it was, and must say so. A load that
            # failed shows its own page, told by `_stopped`.
            why = error or (result or {}).get("errorText")
            if why and mine == self.sent and (error or why == "net::ERR_ABORTED") and not self.gone:
                # Said now, from what is known: no answer of Chrome's, which a
                # page can make late or lost, stands between.
                self.loading = False
                self.url = self.at
                self.tabs.tell_again(self.vid)
                self.tabs.view_changed(self.vid)
                self._moved()

        self.call("Page.navigate", {"url": url}, answered)

    def nav(self, do: str) -> None:
        if self.crashed and do == "reload":
            self.open(self.url if bp.is_web_url(self.url) else None)
        elif do == "reload":
            self.call("Page.reload")
        elif do == "stop":
            self.call("Page.stopLoading")
        else:
            step = -1 if do == "back" else 1

            def go(result, _error) -> None:
                entries = (result or {}).get("entries") or []
                at = (result or {}).get("currentIndex", 0) + step
                if 0 <= at < len(entries):
                    self.call("Page.navigateToHistoryEntry", {"entryId": entries[at]["id"]})

            self.call("Page.getNavigationHistory", None, go)

    def close(self) -> None:
        self.gone = True
        self.shown = False
        if self.target is not None and self.chrome.cdp is not None:
            self.chrome.cdp.call("Target.closeTarget", {"targetId": self.target})
        self.chrome.forget(self)
        self.drop_uploads()

    def drop_uploads(self) -> None:
        files, self.uploads = self.uploads, []
        for folder in files:
            shutil.rmtree(folder, ignore_errors=True)

    # -- size, zoom, frames

    def place(self, width: float, height: float) -> None:
        self.size = (max(1, min(MAX_SLOT, round(width))), max(1, min(MAX_SLOT, round(height))))
        if not self.resizing:
            self._fit()
            self.resizing = True
            self.host.loop.after(RESIZE_S, self._refit)
        if not self.shown:
            self.shown = True
            self._cast()

    def _refit(self) -> None:
        self.resizing = False
        if not self.gone:
            self._fit()

    def _fit(self) -> None:
        """The page's viewport is the slot, a zoomed page's smaller by the
        zoom (that is what page zoom is)."""
        if self.session is None or self.size is None:
            return
        want = (self.size, self.zoom, self.tabs.dpr)
        if want == self.applied:
            return
        self.applied = want

        def reshaped(_result, _error) -> None:
            # A page that has nothing to redraw may never send a frame of its
            # new size (measured, Chrome 159, most resizes): asked for anew,
            # the stream begins with one.
            if self.casting and self.applied == want:
                self._cast()

        self.call("Emulation.setDeviceMetricsOverride", self._metrics(), reshaped)

    def _metrics(self) -> dict:
        width, height = self.size or (1, 1)
        return {"width": max(1, round(width / self.zoom)), "height": max(1, round(height / self.zoom)),
                "deviceScaleFactor": self.tabs.dpr * self.zoom, "mobile": False}

    def set_zoom(self, step: int) -> bool:
        at = min(range(len(ZOOMS)), key=lambda i: abs(ZOOMS[i] - self.zoom)) + step
        if not 0 <= at < len(ZOOMS):
            return False
        self.zoom = ZOOMS[at]
        self._fit()
        return True

    def hide(self) -> None:
        self.shown = False
        if self.casting:
            self.casting = False
            self.call("Page.stopScreencast")

    def _cast(self) -> None:
        if self.session is None or not self.shown or not self.host.viewers.get(self.key):
            return
        if self.casting:
            self.call("Page.stopScreencast")
        self.casting = True
        self.call("Page.bringToFront")
        self.call("Emulation.setFocusEmulationEnabled", {"enabled": True})
        if self.size is not None:
            # Coming to the front puts a page at its Chrome window's own size
            # (1280x713), whatever it was told before (measured, Chrome 159).
            self.call("Emulation.setDeviceMetricsOverride", self._metrics())
        self.call("Page.startScreencast", {"format": "jpeg", "quality": JPEG_QUALITY, "maxWidth": 2 * MAX_SLOT,
                                           "maxHeight": 2 * MAX_SLOT, "everyNthFrame": 1})

    def freeze(self) -> None:
        """No window draws this page now: nothing of it is heard or runs until
        one does again (`thaw`). A page is only ever frozen hidden, and the
        focus emulation is what keeps it visible (measured, Chrome 159)."""
        self.hide()
        if self.frozen or self.session is None:
            return
        self.frozen = True
        for sid in (self.session, *self.children):
            self.call("Runtime.evaluate", {"expression": PLAYING}, session=sid)
        self.call("Emulation.setFocusEmulationEnabled", {"enabled": False})
        self.call("Page.setWebLifecycleState", {"state": "frozen"})

    def thaw(self) -> None:
        if not self.frozen:
            return
        self.frozen = False
        self.call("Page.setWebLifecycleState", {"state": "active"})
        self.call("Emulation.setFocusEmulationEnabled", {"enabled": True})
        for sid in (self.session, *self.children):
            self.call("Runtime.evaluate", {"expression": PLAY_AGAIN}, session=sid)

    @property
    def key(self) -> tuple[str, str]:
        return (self.tabs.token, self.vid)

    def frame(self, params: dict) -> None:
        """A screencast frame, on Chrome's reader thread: to the viewers,
        whose answer (`ack`) lets Chrome send the next."""
        viewers = self.host.viewers.get(self.key)
        ack = params.get("sessionId")
        if not viewers or not self.shown:
            self.call("Page.screencastFrameAck", {"sessionId": ack})
            return
        meta = params.get("metadata") or {}
        head = json.dumps({"w": meta.get("deviceWidth"), "h": meta.get("deviceHeight"), "z": self.zoom, "s": ack}).encode()
        picture = base64.b64decode(params.get("data") or "")
        body = len(head).to_bytes(2, "big") + head + picture
        for v in tuple(viewers):
            v.send(body)
        if fits(picture, meta.get("deviceWidth"), meta.get("deviceHeight")):
            self.misfits = 0
        elif self.misfits < MISFITS:
            # The last size's picture under the new size's name (measured, a
            # few in a hundred at scale 2), and a still page sends no other.
            self.misfits += 1
            self.host.loop.after(MISFIT_S, self._cast)

    # -- the viewer

    def tell(self, msg: dict) -> None:
        for v in tuple(self.host.viewers.get(self.key) or ()):
            v.send(msg)

    def viewer_came(self, viewer: "Viewer") -> None:
        for ask in self.asks.values():
            viewer.send({"t": "ask", **ask})
        if self.shown:
            self._cast()

    def viewer_message(self, viewer: "Viewer", msg: dict) -> None:
        kind = msg.get("t")
        if kind == "cdp":
            method, params = msg.get("m"), msg.get("p")
            if method not in VIEWER_METHODS or not isinstance(params, dict):
                return
            if method == "Input.dispatchDragEvent":
                params = {**params, "data": _drag_data(params.get("data"))}
            self._note_press(method, params)
            self.tabs.person_did(self.vid, method, params)
            self.call(method, params)
        elif kind == "eval":
            n, js = msg.get("n"), msg.get("js")
            if isinstance(js, str):
                self.evaluate(js, lambda v: viewer.send({"t": "reply", "n": n, "r": v}), msg.get("main") is True)
        elif kind == "ack":
            self.call("Page.screencastFrameAck", {"sessionId": msg.get("s")})
        elif kind == "answer":
            self._answer(msg)
        elif kind == "open":
            # "Open link in new tab" of the viewer's own right-click menu.
            self.tabs.open_tab(msg.get("url"), self.vid)

    def _note_press(self, method: str, params: dict) -> None:
        if method == "Input.dispatchMouseEvent" and params.get("type") == "mousePressed":
            self.tabs.note_input(self.vid, "menu" if params.get("button") == "right" else "button")
        elif method == "Input.dispatchKeyEvent" and params.get("type") in ("keyDown", "rawKeyDown") \
                and params.get("key") not in ("Shift", "Control", "Alt", "Meta", "CapsLock"):
            self.tabs.note_input(self.vid, "key")

    # -- what the page asks the person

    def ask(self, **what) -> bool:
        """Ask under a key never used before: an answer to a question that is
        gone reaches nothing. False with too many waiting (a dialog always
        gets through: it holds its page still, one at a time)."""
        if len(self.asks) >= MAX_ASKS and what["kind"] not in DIALOGS:
            return False
        self._asked += 1
        key = f"{what['kind']}-{self._asked}"
        self.asks[key] = {"key": key, **what}
        self.tell({"t": "ask", **self.asks[key]})
        return True

    def last_ask(self) -> str:
        return next(reversed(self.asks))

    def drop_asks(self, gone) -> None:
        """Those ``gone(ask)`` is true of: what asked them is no more."""
        for key in [k for k, a in self.asks.items() if gone(a)]:
            self.unask(key)

    def unask(self, key: str) -> None:
        held = self.permission_asks.pop(key, None)
        if held is not None:
            held[2](False)
        if self.asks.pop(key, None) is not None:
            self.tell({"t": "unask", "key": key})

    def _answer(self, msg: dict) -> None:
        ask = self.asks.pop(str(msg.get("key")), None)
        if ask is None:
            return
        ok, kind = msg.get("ok") is True, ask["kind"]
        self.tell({"t": "unask", "key": ask["key"]})
        if msg.get("mute") is True:
            self.tabs.mute_dialogs(self.vid)
        if kind == "auth":
            user, password = msg.get("user"), msg.get("password")
            creds = ok and isinstance(user, str) and isinstance(password, str)
            answer = {"response": "ProvideCredentials", "username": user, "password": password} if creds \
                else {"response": "CancelAuth"}
            self.call("Fetch.continueWithAuth", {"requestId": ask["request"], "authChallengeResponse": answer},
                      session=ask["session"])
        elif kind == "permission":
            self.tabs.permission_answered(self, ask["key"], ok, ok or msg.get("no") is True)
        elif kind == "files":
            pass  # nothing picked: the field keeps what it had
        elif kind != "external":  # alert, confirm, prompt, beforeunload (an external link opens in the viewer)
            text = msg.get("text")
            params = {"accept": ok or kind == "alert"}
            if kind == "prompt" and isinstance(text, str):
                params["promptText"] = text[:10000]
            self.call("Page.handleJavaScriptDialog", params)

    def _give_files(self, ask: dict, paths: list[str]) -> None:
        self.call("DOM.setFileInputFiles", {"files": paths, "backendNodeId": ask["node"]}, session=ask["session"])

    def files_chosen(self, key: str, folder: str, paths: list[str]) -> bool:
        """The person's files, uploaded into ``folder``, for the page's file
        field that asked (`ask` ``key``). Kept until the tab closes."""
        ask = self.asks.get(key)
        if ask is None or ask["kind"] != "files":
            return False
        self.asks.pop(key)
        self.uploads.append(folder)
        self._give_files(ask, paths if ask["multiple"] else paths[:1])
        return True

    # -- what Chrome says about it

    def event(self, method: str, p: dict, session: str) -> None:
        fn = _EVENTS.get(method)
        if method in VIEWER_EVENTS:
            p = {**p, "data": _drag_data(p.get("data"))}
            if _size(p) <= MAX_TELL:
                self.tell({"t": "event", "m": method, "p": p})
        if fn is not None:
            fn(self, p, session)

    def _main(self, p: dict, session: str) -> bool:
        return session == self.session and p.get("frameId") == self.target

    def _attached(self, p: dict, session: str) -> None:
        child, info = p.get("sessionId"), p.get("targetInfo") or {}
        self.children.add(child)
        self.chrome.sessions[child] = self
        if info.get("type") == "worker":
            self.call("Target.setAutoAttach", {"autoAttach": True, "waitForDebuggerOnStart": True, "flatten": True,
                                               "filter": [{"type": "worker"}]}, session=child)
            self.call("Runtime.runIfWaitingForDebugger", session=child)
            return
        self.frames.add(str(info.get("targetId")))
        self.call("Page.enable", session=child)
        self.call("Page.addScriptToEvaluateOnNewDocument", {"source": PAGE_SCRIPT, "runImmediately": True}, session=child)
        self._prime(child)
        media.prepare(self, child)
        self._guard(child)
        self.call("Runtime.runIfWaitingForDebugger", session=child)

    def _detached(self, p: dict, session: str) -> None:
        child = p.get("sessionId")
        self.children.discard(child)
        self.frames.discard(str(p.get("targetId")))
        self.chrome.sessions.pop(child, None)
        self.drop_asks(lambda a: a.get("session") == child)

    def _paused(self, p: dict, session: str) -> None:
        url = (p.get("request") or {}).get("url")
        if is_apps_port(url, self.host.port):
            if p.get("resourceType") == "Document" and p.get("frameId") == self.target:
                self.error = OWN_PAGE
            self.call("Fetch.failRequest", {"requestId": p["requestId"], "errorReason": "BlockedByClient"}, session=session)
            return
        self.call("Fetch.continueRequest", {"requestId": p["requestId"]}, session=session)

    def _auth(self, p: dict, session: str) -> None:
        ch = p.get("authChallenge") or {}
        if not self.ask(kind="auth", host=bp.host_of(ch.get("origin")) or "The site", request=p.get("requestId"),
                        session=session):
            self.call("Fetch.continueWithAuth", {"requestId": p.get("requestId"),
                                                 "authChallengeResponse": {"response": "CancelAuth"}}, session=session)

    def _asked_nav(self, p: dict, session: str) -> None:
        """A page moving itself to another app's link (`mailto:`): Chrome
        does nothing with it, the person is asked."""
        if not self._main(p, session):
            return
        entry = self.tabs._views.get(self.vid)
        now = self.tabs._now()
        action = bp.nav_action(p.get("url"), is_main_frame=True, has_target_frame=True, wants_download=False,
                               new_tab_modifier=False,
                               user_gesture=entry is not None and bp.activated(now, entry.touched, 0.0))
        if action == "ask_external":
            entry.touched = 0.0
            self.drop_asks(lambda a: a["kind"] == "external")
            self.ask(kind="external", url=str(p.get("url"))[:bp.MAX_URL], scheme=bp.scheme_of(p.get("url")))

    def _nav_start(self, p: dict, session: str) -> None:
        if self._main(p, session) and not str(p.get("navigationType") or "").lower().endswith("samedocument"):
            self.loading = self.begun = True
            self.tabs.view_changed(self.vid)

    def _navigated(self, p: dict, session: str) -> None:
        frame = p.get("frame") or {}
        media.renew(self, session)
        if session != self.session or frame.get("parentId"):
            self.drop_asks(lambda a: a.get("frame") == frame.get("id"))
            return
        self.docs += 1
        self.world = None
        self.looking = self.deep = False
        if self.fresh:
            self.fresh = False
            self.call("Page.resetNavigationHistory")  # no blank page behind the first one
        dead = frame.get("unreachableUrl")
        self.failed = dead or None
        was, self.at = self.url, dead or str(frame.get("url") or "") + str(frame.get("urlFragment") or "")
        self.url = self.at
        if self.url != was or dead:
            self.title = ""  # never the last page's name on this one's address
        self.drop_asks(lambda a: True)
        self.uses = {}
        self.media_asking.clear()
        self.media_quiet = self.media_given = False
        self.tabs.tell_uses(self)
        self.tabs.site_opened(self)
        # A hop to another site is another renderer: what is told once per
        # renderer is told again.
        if self.shown:
            self.call("Page.bringToFront")
        if not self.frozen:
            self.call("Emulation.setFocusEmulationEnabled", {"enabled": True})
        self._moved()

    def _within(self, p: dict, session: str) -> None:
        if self._main(p, session):
            self.at = self.url = str(p.get("url") or self.at)
            self._moved()

    def _ready(self, _p: dict, session: str) -> None:
        if session == self.session and not self.failed:
            self.tabs.backend.run_script(self, bp.FAVICON_SCRIPT)

    def _stopped(self, p: dict, session: str) -> None:
        if not self._main(p, session):
            return
        if self.fresh and not self.begun and not self.crashed:
            return  # the blank page it was made on: its own first page is still to come
        failed, own, self.error = self.failed, self.error, ""

        def over(code: int = 0, text: str = "") -> None:
            # A failure is told before the load is: a page that never came is
            # no visit.
            if failed is not None:
                self.tabs.view_failed(self.vid, code, failed, text)
            self.loading = False
            if not self.crashed:  # (a reload goes where it was going)
                self.url = self.at  # a load that was stopped left the page where it was
            self._moved()

        if failed is None or own:
            over(-2, own)
            return

        def why(result, _error) -> None:
            name = bp.devtools_value(json.dumps(result)) if result else None
            over(_ERRORS.get(name or "", -2), name or "")

        self.call("Runtime.evaluate", {"returnByValue": True, "expression":
                                       "((document.body||{}).innerText||'').match(/\\bERR_[A-Z_]+/)?.[0]||''"}, why)

    def _moved(self) -> None:
        def got(result, error) -> None:
            self.looking = False
            if error == TOO_BIG:
                # A page that fills its history with huge addresses: not asked
                # again in this document (each answer is the whole of them).
                self.deep, self.back = True, True
                self.tabs.view_changed(self.vid)
                return
            entries = (result or {}).get("entries") or []
            at = (result or {}).get("currentIndex", 0)
            # The blank page a tab may start on is no page to go back to.
            first = 1 if entries and entries[0].get("url") in ("", "about:blank") else 0
            self.back, self.forward = at > first, at + 1 < len(entries)
            if at < len(entries) and not self.failed and not self.crashed:  # (a reload goes where it was)
                self.title = str(entries[at].get("title") or "")
                self.at = str(entries[at].get("url") or self.at)
                if not self.loading:
                    self.url = self.at
            self.tabs.view_changed(self.vid)
            if self.look_again:
                self._moved()

        if self.loading or self.deep:
            self.tabs.view_changed(self.vid)  # over: told once, with its name
        if self.looking or self.deep:
            self.look_again = True
            return
        self.looking, self.look_again = True, False
        self.call("Page.getNavigationHistory", None, got)

    def _dialog(self, p: dict, _session: str) -> None:
        kind = p.get("type")
        caught = self.tabs.dialog_caught(self.vid, str(kind), p.get("message") or "")
        if caught is not None:  # the chat's own call opened it: answered for the chat
            text = {"promptText": str(p.get("defaultPrompt") or "")} if caught and kind == "prompt" else {}
            self.call("Page.handleJavaScriptDialog", {"accept": caught, **text})
            return
        if not self.tabs.dialog_allowed(self.vid):
            self.call("Page.handleJavaScriptDialog", {"accept": kind == "beforeunload"})
            return
        again = self.tabs.dialog_shown(self.vid)
        self.ask(kind=kind if kind in DIALOGS else "alert",
                 host=bp.host_of(p.get("url")), text=str(p.get("message") or "")[:4000],
                 value=str(p.get("defaultPrompt") or "")[:4000], again=again)

    def _dialog_closed(self, _p: dict, _session: str) -> None:
        self.drop_asks(lambda a: a["kind"] in DIALOGS)

    def _said(self, p: dict, session: str) -> None:
        self.tabs.page_said(self, p, session)

    def _chooser(self, p: dict, session: str) -> None:
        if p.get("backendNodeId"):
            node = p["backendNodeId"]
            self.drop_asks(lambda a: a["kind"] == "files" and (a["node"], a["session"]) == (node, session))
            self.ask(kind="files", multiple=p.get("mode") == "selectMultiple", node=node, session=session,
                     frame=p.get("frameId"))

    def _window_open(self, p: dict, _session: str) -> None:
        self.opening = p.get("url")

    def _crash(self, _p: dict, session: str) -> None:
        if session != self.session:
            return
        self.casting = False
        if self.fresh and bp.is_web_url(self.going):
            # Its renderer died before its first page came. The load it was on
            # may have answered "aborted" first, and the address with it: the
            # one it was sent to is kept, for this and for Reload.
            self.url = self.going
            if self.again < FIRST_PAGE_TRIES:
                # Nothing is lost: it goes once more (seen on macOS 15 runners).
                self.again += 1
                self.loading = True
                logger.warning("browser view %s: web process died before its page, once more (%d)", self.vid, self.again)
                self.host.loop.after(0.3 * self.again, self._once_more)
                return
        self.crashed, self.loading = True, False
        self.asks.clear()
        self.permission_asks.clear()
        self.uses = {}
        self.tabs.tell_uses(self)
        self.tabs.view_crashed(self.vid)

    def _once_more(self) -> None:
        if not self.gone and self.fresh and self.session is not None:
            self.url, self.loading = self.going, True
            self.tabs.view_changed(self.vid)
            self._navigate(self.going)
            self._cast()

    def _download(self, p: dict, _session: str) -> None:
        guid = str(p.get("guid") or "")
        if self.tabs.download_allowed(self.vid):
            self.chrome.downloads[guid] = (self, str(p.get("suggestedFilename") or ""))
        else:
            self.chrome.cdp.call("Browser.cancelDownload", {"guid": guid})


_EVENTS = {
    "Target.attachedToTarget": Page._attached, "Target.detachedFromTarget": Page._detached,
    "Fetch.requestPaused": Page._paused, "Fetch.authRequired": Page._auth,
    "Page.frameRequestedNavigation": Page._asked_nav, "Page.frameStartedNavigating": Page._nav_start,
    "Page.frameNavigated": Page._navigated, "Page.navigatedWithinDocument": Page._within,
    "Page.domContentEventFired": Page._ready, "Page.frameStoppedLoading": Page._stopped,
    "Page.javascriptDialogOpening": Page._dialog, "Page.javascriptDialogClosed": Page._dialog_closed,
    "Page.fileChooserOpened": Page._chooser, "Page.windowOpen": Page._window_open,
    "Inspector.targetCrashed": Page._crash, "Page.downloadWillBegin": Page._download,
    "Runtime.bindingCalled": Page._said,
}


#: Kept at "not answered yet" for every site while a Chrome runs. A request is
#: refused all the same (`--deny-permission-prompts`), but without this Chrome
#: writes each refusal into the profile as the person's own "Block" (measured,
#: 159), and the site would never ask again, whoever could answer it later. A
#: grant for one site (`Browser.setPermission` with its ``origin``) wins over it,
#: at once for a page that has not asked yet; one already refused holds on to
#: that for camera and microphone until it is loaded again.
PERMISSIONS = ("camera", "microphone", "geolocation", "notifications", "clipboard-read", "midi", "idle-detection",
               "window-management", "local-fonts", "storage-access")
DIALOGS = frozenset({"alert", "confirm", "prompt", "beforeunload"})


def fits(jpeg: bytes, width, height) -> bool:
    """Is this picture of a page ``width`` by ``height``, at whatever scale:
    the same shape, to a pixel or two? Yes for what cannot be read."""
    at = 2
    while at + 9 <= len(jpeg) and jpeg[at] == 0xFF:
        if jpeg[at + 1] in (0xC0, 0xC1, 0xC2):
            h, w = int.from_bytes(jpeg[at + 5:at + 7], "big"), int.from_bytes(jpeg[at + 7:at + 9], "big")
            if not (w and h and width and height):
                return True
            return abs(w - width * h / height) <= 2 + 2 * w / h
        at += 2 + int.from_bytes(jpeg[at + 2:at + 4], "big")
    return True


def _size(value) -> int:
    """Bytes of ``value`` as JSON on the wire, in UTF-8."""
    return len(json.dumps(value, ensure_ascii=False).encode("utf-8", "replace"))


def _drag_data(data) -> dict:
    """A drag's data without its ``files``: names of files on this computer,
    which a page made up and Chrome would hand to the page it lands on."""
    data = data if isinstance(data, dict) else {}
    return {"items": data.get("items") if isinstance(data.get("items"), list) else [],
            "dragOperationsMask": data.get("dragOperationsMask") if isinstance(data.get("dragOperationsMask"), int) else 1}


def _guards_port(port: int) -> bool:
    """May every address on ``port`` be refused? Not on the web's own two."""
    return bool(port) and port not in (80, 443)


def is_apps_port(url, port: int) -> bool:
    """Does ``url`` go to the app's own port? WHATEVER ITS HOST: a site can
    point a name of its own at this machine (DNS rebinding). An app served on
    80 or 443 is told by its loopback names alone."""
    try:
        parts = urlsplit(url or "")
        scheme = parts.scheme.lower()
        if scheme not in ("http", "https", "ws", "wss"):
            return False
        if (parts.port or (443 if scheme in ("https", "wss") else 80)) != port:
            return False
        if _guards_port(port):
            return True
        host = (parts.hostname or "").rstrip(".")
        if host.endswith("localhost"):
            return True
        ip = ipaddress.ip_address(host)
        return (getattr(ip, "ipv4_mapped", None) or ip).is_loopback or ip.is_unspecified
    except ValueError:
        return False


# ---- one profile's Chrome -----------------------------------------------------------------

class ProfileChrome:
    """The Chrome of one browser profile, for every window's tabs in it."""

    def __init__(self, host: "Host", profile_id: str, proc: TabsProcess) -> None:
        self.host, self.profile_id, self.proc = host, profile_id, proc
        self.cdp: Cdp | None = None
        self.stopped = False
        self.pages: set[Page] = set()
        self.sessions: dict[str, Page] = {}
        self.downloads: dict[str, tuple[Page, str]] = {}
        self.granted: set = set()  # (origin, kind) this Chrome was told yes for
        self._queue: list = []
        self._starting = False
        self._creating: dict[str, Page] = {}
        self._unclaimed: dict[str, str] = {}
        self._blank: str | None = None
        self._reading = False

    def run(self, fn) -> None:
        """``fn`` once Chrome is up (now, if it is)."""
        if self.cdp is not None:
            fn()
            return
        self._queue.append(fn)
        if not self._starting:
            self._starting = True
            self.proc.scale = min(MAX_SCALE, max(1.0, self.host.scale))
            self.proc.app_port = self.host.port
            threading.Thread(target=self._boot, name="chrome-tabs-start", daemon=True).start()

    def _boot(self) -> None:
        why = NOT_STARTED
        try:
            # `stop_chrome` says `stopped` and then waits for this lock: a start
            # it is too late for is seen by it, one it is not never happens.
            with self.proc.lock:
                if self.stopped:
                    raise RuntimeError("stopped meanwhile")
                if not bots_browser.found_chrome():
                    why = NO_CHROME
                    raise RuntimeError(why)
                if not self.proc.quit():  # left by a server that was killed
                    why = STILL_HELD
                    raise RuntimeError("another Chrome still holds this profile")
                sess = self.proc.start()
            url = bots_browser._http(sess["port"], "/json/version")["webSocketDebuggerUrl"]
            cdp = Cdp(url, self.host.loop, self._event, self._frame, self._lost)
        except Exception as e:  # noqa: BLE001
            logger.warning("browser tabs: Chrome did not start: %s", e)
            self.host.loop.post(lambda: self._failed(why))
            return
        self.host.loop.post(lambda: self._up(cdp))

    def _up(self, cdp: Cdp) -> None:
        self._starting = False
        if self.stopped:
            cdp.close()
            threading.Thread(target=self.proc.quit, name="chrome-tabs-stop", daemon=True).start()
            return
        self.cdp = cdp
        logger.info("browser tabs: Chrome is up for %s", self.profile_id)
        folder = os.path.join(self.proc.cache_dir, "downloads")
        shutil.rmtree(folder, ignore_errors=True)
        cdp.call("Target.setDiscoverTargets", {"discover": True, "filter": [{"type": "page"}]})
        cdp.call("Target.setAutoAttach", {"autoAttach": True, "waitForDebuggerOnStart": True, "flatten": True,
                                          "filter": [{"type": "page"}]})
        cdp.call("Browser.setDownloadBehavior", {"behavior": "allowAndName", "downloadPath": folder, "eventsEnabled": True})
        for name in PERMISSIONS:
            cdp.call("Browser.setPermission", {"permission": {"name": name}, "setting": "prompt"})
        todo, self._queue = self._queue, []
        for fn in todo:
            fn()

    def _failed(self, why: str) -> None:
        """No Chrome came up: every tab that waits for it says why."""
        self._starting = False
        self._queue = []
        for page in list(self.pages):
            page.loading = page.creating = False
            page.crashed = True
            page.tabs.view_failed(page.vid, -2, page.url, why)
            page.tabs.view_changed(page.vid)

    def _lost(self) -> None:
        """Chrome went away under its tabs (or we stopped it)."""
        self.cdp = None
        self.sessions.clear()
        self._creating.clear()
        self._unclaimed.clear()
        self.downloads.clear()
        self.granted.clear()
        if self.stopped:
            return
        for page in list(self.pages):
            page.target = page.session = None
            page.loading = page.casting = page.creating = False
            page.crashed = True
            page.tabs.view_crashed(page.vid)

    def create(self, page: Page) -> None:
        def made(result, error) -> None:
            tid = (result or {}).get("targetId")
            if error or not tid:
                page.creating = False
                page.crashed = True
                page.tabs.view_crashed(page.vid)
                return
            if page.gone:
                self.cdp.call("Target.closeTarget", {"targetId": tid})
                return
            page.target = tid
            sid = self._unclaimed.pop(tid, None)
            if sid is not None:
                self._settle(page, tid, sid)
            else:
                self._creating[tid] = page

        # Never made on its address: Chrome sends a new target's first request
        # before the session's `Fetch.enable` counts (measured, Chrome 159: 15
        # of 15), so the app's own port would load and a sign-in go unasked.
        self.cdp.call("Target.createTarget", {"url": "about:blank", "newWindow": True}, None, made)

    def _settle(self, page: Page, tid: str, sid: str) -> None:
        page.adopt(tid, sid)
        if self._blank:  # the page Chrome came up on is nobody's
            self.cdp.call("Target.closeTarget", {"targetId": self._blank})
            self._blank = None
        if not self._reading:
            self._titles()

    def forget(self, page: Page) -> None:
        self.pages.discard(page)
        for sid in [s for s, p in self.sessions.items() if p is page]:
            self.sessions.pop(sid)
        if not self.pages:
            self.host.loop.after(IDLE_STOP_S, self._idle)

    def _idle(self) -> None:
        if not self.pages and not self.stopped:
            logger.info("browser tabs: no tab left in %s, Chrome stops", self.profile_id)
            self.host.stop_chrome(self.profile_id)

    def _frame(self, session, params) -> None:
        page = self.sessions.get(session)
        if page is not None:
            page.frame(params)

    def _event(self, method: str, p: dict, session: str | None) -> None:
        if self.cdp is None:
            return
        if session is not None:
            page = self.sessions.get(session)
            if page is not None:
                page.event(method, p, session)
                self.host.heard(page, method, p)
            return
        if method == "Target.attachedToTarget":
            self._came(p)
        elif method == "Target.targetDestroyed":
            page = next((x for x in self.pages if x.target == p.get("targetId")), None)
            if page is not None and not page.gone:
                page.target = page.session = None
                page.tabs.view_wants_close(page.vid)
        elif method == "Browser.downloadProgress":
            self._progress(p)

    def _titles(self) -> None:
        """A page that renames itself ("(3) Inbox") sends no event (measured,
        Chrome 159): every page's title is read once a second, in one call."""
        if self.cdp is None or not self.pages:
            self._reading = False
            return
        self._reading = True

        def got(result, _error) -> None:
            names = {t.get("targetId"): t.get("title") for t in (result or {}).get("targetInfos") or []}
            for page in list(self.pages):
                title = names.get(page.target)
                if title and title != page.title and not (page.failed or page.loading or page.crashed):
                    page.title = str(title)
                    page.tabs.view_changed(page.vid)
            self.host.loop.after(TITLES_S, self._titles)

        self.cdp.call("Target.getTargets", {"filter": [{"type": "page"}]}, None, got)

    def _came(self, p: dict) -> None:
        info, sid = p.get("targetInfo") or {}, p.get("sessionId")
        tid = info.get("targetId")
        page = self._creating.pop(tid, None)
        if page is not None:
            self._settle(page, tid, sid)
            return
        if not p.get("waitingForDebugger"):
            self._blank = tid
            return
        by = info.get("openerId")
        opener = next((x for x in self.pages if by and (x.target == by or by in x.frames)), None)
        if opener is None:
            self._unclaimed[tid] = sid  # ours, its `createTarget` not answered yet

            def stray() -> None:
                if self._unclaimed.pop(tid, None) is not None and self.cdp is not None:
                    self.cdp.call("Target.closeTarget", {"targetId": tid})

            self.host.loop.after(UNCLAIMED_S, stray)
            return
        # A popup: Chrome made it, the controller says whether it may be.
        url, opener.opening = opener.opening, None
        if opener.tabs.backend.adopt_popup(opener, url, tid, sid) is None:
            self.cdp.call("Target.closeTarget", {"targetId": tid})

    def _progress(self, p: dict) -> None:
        state = p.get("state")
        entry = self.downloads.get(str(p.get("guid"))) if state in ("completed", "canceled") else None
        if entry is None:
            return
        self.downloads.pop(str(p["guid"]), None)
        page, name = entry
        got = p.get("filePath") or os.path.join(self.proc.cache_dir, "downloads", str(p["guid"]))
        if state == "canceled":
            page.tell({"t": "download", "name": name, "ok": False})
            return
        threading.Thread(target=_save, args=(page, got, name), name="chrome-tabs-save", daemon=True).start()


def _save(page: Page, got: str, name: str) -> None:
    dest = None
    try:
        folder = downloads_dir()
        os.makedirs(folder, exist_ok=True)
        dest = window_policy.download_destination(folder, name)
        shutil.move(got, dest)
        page.tell({"t": "download", "name": os.path.basename(dest), "ok": True})
    except OSError:
        logger.warning("browser tabs: a download could not be saved", exc_info=True)
        page.tell({"t": "download", "name": name, "ok": False})
    finally:
        window_policy.release_download_destination(dest)


def downloads_dir() -> str:
    # The variable is for tests: a QA run must not write in the person's folder.
    return os.environ.get("FUSED_RENDER_BROWSER_DOWNLOADS") or os.path.expanduser("~/Downloads")


# ---- the controller over it ----------------------------------------------------------------

class ChromeTabs(ClaudeSide, MediaSide, BrowserTabs):
    """One window's tabs: the Linux host's controller, its events going to
    the window's socket."""

    def __init__(self, host: "Host", token: str, send) -> None:
        self.host = host
        super().__init__(ChromeBackend(host, self), port=host.port, allowed=available)
        self.token, self.send, self.dpr = token, send, 1.0
        self._fresh = False
        self._counted: dict[str, tuple[int, str]] = {}
        self.mics: dict = {}                # listening tab -> its `ShellMic`
        #: Pages of the window this one came in place of, by their view id
        #: there, waiting for their tab to be drawn here (`_adopt`).
        self.left: dict[str, object] = {}

    @property
    def _popup_seq(self) -> int:
        """The controller's count of popups, which names them (`p<n>`): ONE for
        every window of this server (`Host.popups`), so that no two pages alive
        anywhere, shown, parked or left, ever bear one name."""
        return self.host.popups

    @_popup_seq.setter
    def _popup_seq(self, n: int) -> None:
        if n > self.host.popups:
            self.host.popups = n

    def ref(self, vid: str) -> WindowRef:
        return WindowRef(self.host, vid)

    # -- a reload of the window (BT-38): the pages are kept, and drawn again

    def park(self) -> None:
        self.window_gone()
        for entry in self._views.values():
            entry.shown = False
            entry.handle.freeze()
            if entry.handle.lone_since is None:
                entry.handle.lone_since = self._now()

    def _adopt(self, msg: dict) -> None:
        """``from``: the token of the window this one replaces, whose pages are
        now this one's. ``views``: {a view of this window: the view it was
        there}. Only who knows that token, 128 bits of the old document's, can
        ask; a view that is not among them is made anew by the next sync."""
        old = msg.get("from")
        gone = self.host.parked.pop(old, None) if isinstance(old, str) else None
        if gone is not None and gone is not self:
            for was, entry in (*gone.left.items(), *gone._views.items()):
                twice = self.left.pop(was, None)
                if twice is not None:  # never two of one name; were there, neither is lost sight of
                    twice.handle.close()
                entry.handle.tabs = self
                self.left[was] = entry
            gone.left, gone._views = {}, {}
            self._expire_left()
        views = msg.get("views")
        for vid, was in list(views.items())[:bp.MAX_VIEWS] if isinstance(views, dict) else ():
            if not bp._ID.match(vid) or vid in self._views or not isinstance(was, str):
                continue
            entry = self.left.pop(was, None)
            if entry is None:
                continue
            page = entry.handle
            page.thaw()
            page.lone_since = None
            entry.id = page.vid = vid
            entry.deadline = self._now() + ADOPT_TTL_S  # the next sync shows it, and is told all about it
            self._views[vid] = entry
            self._counted[vid] = (page.docs, page.url)
            if bp.is_native_id(vid):
                self._popup_seq = max(self._popup_seq, int(vid[1:]))
            self.view_moved(was, vid)

    def _drop(self, msg: dict) -> None:
        """``views``: pages left whose tab was closed before it was drawn."""
        views = msg.get("views")
        for was in views if isinstance(views, list) else ():
            entry = self.left.pop(was, None) if isinstance(was, str) else None
            if entry is not None:
                entry.handle.close()

    def _expire_left(self) -> None:
        now = self._now()
        ends = {was: (e.handle.lone_since if e.handle.lone_since is not None else now) + LEFT_S for was, e in self.left.items()}
        self._drop({"views": [was for was, end in ends.items() if end <= now]})
        if self.left:
            self.host.loop.after(max(0.5, min(end for was, end in ends.items() if was in self.left) - now), self._expire_left)

    def drop_left(self) -> None:
        left, self.left = self.left, {}
        for entry in left.values():
            entry.handle.close()

    def close_all(self) -> None:
        super().close_all()
        self.drop_left()

    def tell_again(self, vid: str) -> None:
        """The next `state` of ``vid`` goes out even if it says what the last
        one did: the page's own bar has moved on meanwhile."""
        entry = self._views.get(vid)
        if entry is not None:
            entry.last_state = None

    def view_icon(self, vid: str, href: str) -> None:
        if not is_apps_port(href, self.port):  # the shell GETs it as itself
            super().view_icon(vid, href)

    def _flush_state(self, vid: str) -> None:
        """The dialogs counted, "no more dialogs" and the one download nobody
        pressed for are per DOCUMENT here: a page that only moves its own
        address (`pushState`, a hash) starts none of them over."""
        entry = self._views.get(vid)
        if entry is None:
            return
        kept = (entry.free_download, entry.dialogs, entry.muted, entry.icon, entry.icon_budget)
        super()._flush_state(vid)
        page = entry.handle
        docs, url = self._counted.get(vid, (0, ""))
        if page.docs != docs and page.url != url:
            self._counted[vid] = (page.docs, page.url)
            entry.free_download, entry.dialogs, entry.muted = True, 0, False
            entry.icon, entry.icon_budget = None, ICON_REPORTS
        else:
            entry.free_download, entry.dialogs, entry.muted, entry.icon, entry.icon_budget = kept

    def _close(self, vid: str) -> None:
        self._counted.pop(vid, None)
        super()._close(vid)

    def message(self, body) -> None:
        if isinstance(body, str) and '"front"' in body[:16]:
            self._told_front(body)
            return
        if isinstance(body, str) and '"mic"' in body[:16]:
            self.mic_told(body)
            return
        if isinstance(body, str) and body.startswith('{"op":"adopt"') and len(body) <= bp.MAX_BODY:
            if self.enabled:
                self._adopt(json.loads(body))
            return
        if isinstance(body, str) and body.startswith('{"op":"drop"') and len(body) <= bp.MAX_BODY:
            self._drop(json.loads(body))
            return
        super().message(body)
        if isinstance(body, str) and '"hello"' in body[:40]:
            self._fresh = self.enabled

    def _told_front(self, body: str) -> None:
        """The shell document says whether the person is in it: which window
        a chat's new tab goes to, and which tab is "on screen"."""
        try:
            msg = json.loads(body)
        except ValueError:
            return
        self.fronted(msg.get("on") is True, msg.get("visible") is not False)

    def _emit(self, detail: dict) -> bool:
        if detail.get("type") == "hello":
            detail["caps"] = capabilities()  # the controller's own words are its toolkit's
        self.send(detail)
        return True

    def _sync(self, msg: dict) -> None:
        self.dpr = min(5.0, max(0.5, msg["dpr"] or 1.0))
        if self._fresh:
            # The first state after a hello: a window whose socket dropped
            # comes back with all its tabs, those that were popups too. Their
            # pages went with the socket, so they are made again, not adopted
            # (the controller would close them).
            self._fresh = False
            for spec in msg["views"]:
                if bp.is_native_id(spec["id"]) and spec["url"] and spec["id"] not in self._views:
                    self._popup_seq = max(self._popup_seq, int(spec["id"][1:]))
                    self._create(spec["id"], spec["url"], spec.get("profile"))
        super()._sync(msg)


class ChromeBackend:
    """What `BrowserTabs` asks of a toolkit, asked of Chrome. A view's handle
    is its `Page`."""

    profiles = True
    can_pick = True

    def __init__(self, host: "Host", tabs: ChromeTabs) -> None:
        self.host, self.tabs = host, tabs
        self._adopting: tuple[str, str] | None = None

    def metrics(self):
        # The rect is the slot's own, whole: nothing is cut to a window here.
        return (1e6, 1e6, self.tabs.dpr)

    def after(self, delay_s: float, fn) -> None:
        self.host.loop.after(delay_s, fn)

    def make_view(self, vid: str, profile, related):
        self.host.scale = max(self.host.scale, self.tabs.dpr)
        chrome = related.chrome if related is not None else self.host.chrome_of(profile)
        if chrome is None:
            return None
        page = Page(self.host, self.tabs, vid, chrome)
        chrome.pages.add(page)
        if self._adopting is not None:
            (tid, sid), self._adopting = self._adopting, None
            page.loading = True
            page.adopt(tid, sid)
        else:
            # After the address `load` gives it in this same turn.
            self.host.loop.after(0, lambda: page.gone or page.creating or page.session or page.open(None))
        return page

    def adopt_popup(self, opener: Page, url, tid: str, sid: str):
        self._adopting = (tid, sid)
        try:
            return self.tabs.popup(opener.vid, url)
        finally:
            self._adopting = None

    def destroy(self, page: Page) -> None:
        page.close()

    def load(self, page: Page, url: str) -> None:
        page.open(url)

    def nav(self, page: Page, do: str) -> None:
        page.nav(do)

    def zoom(self, page: Page, step: int) -> bool:
        return page.set_zoom(step)

    def url_of(self, page: Page):
        return page.url

    def state_of(self, page: Page) -> dict:
        return {"url": page.url or "about:blank", "title": page.title, "loading": page.loading,
                "back": page.back, "forward": page.forward}

    def place(self, page: Page, frame, _holes, _block, _dim) -> None:
        page.place(frame[2], frame[3])

    def hide(self, page: Page) -> None:
        page.hide()

    # The keyboard is the shell's own document's: the tab's page forwards it.
    def focus_view(self, _page) -> None: ...
    def focus_shell(self) -> None: ...
    def holds_keyboard(self, _page) -> bool:
        return False

    def default_key(self, _combo) -> None: ...
    def open_external(self, _url) -> None: ...  # the shell opens it itself (browser-chrome.ts)
    def inspector(self, _page) -> None: ...

    def run_script(self, page: Page, source: str) -> None:
        """A script written for the native hosts' page handler: what it posts
        is this expression's value, read as they read it — as untrusted."""
        expr = ("(()=>{let out=null;const window={webkit:{messageHandlers:{%s:{postMessage:(m)=>{out=m}}}}};%s;return out})()"
                % (bp.HANDLER_NAME, source))

        def done(result, _error) -> None:
            href = bp.web_page_message(bp.devtools_value(json.dumps(result)) if result else None)
            if href and not page.gone:
                self.tabs.view_icon(page.vid, href)

        page.call("Runtime.evaluate", {"expression": expr, "returnByValue": True}, done)

    def evaluate(self, page: Page, source: str, done) -> None:
        page.evaluate(source, lambda v: done(bp.devtools_value(json.dumps({"result": v})) if v else None))

    def snapshot(self, page: Page, done) -> None:
        page.call("Page.captureScreenshot", {"format": "png"},
                  lambda r, _e: done(base64.b64decode(r["data"]) if r and r.get("data") else None))

    def ask_permission(self, _question: str, done) -> None:
        done(False)


# ---- windows, viewers, the whole ---------------------------------------------------------------

class Viewer:
    """One tab page's socket, seen from here: ``send`` takes a dict or a
    frame's bytes and may be called from any thread."""

    def __init__(self, send) -> None:
        self.send = send


class Host:
    """Every window, viewer and Chrome of this server."""

    def __init__(self) -> None:
        self.loop = Loop()
        self.port = 0
        self.scale = 1.0
        self.windows: dict[str, ChromeTabs] = {}
        self.closers: dict[str, object] = {}
        self.dropped: dict[str, float] = {}  # view closed with its window (it held a camera) -> when
        self.parked: dict[str, ChromeTabs] = {}  # windows just gone (`PARK_S`)
        #: The last popup's number, for every window (`ChromeTabs._popup_seq`).
        #: From the clock, so that a new server does not start on the names a
        #: window kept from the last one.
        self.popups = int(time.time())
        self.viewers: dict[tuple[str, str], tuple[Viewer, ...]] = {}
        self.chromes: dict[str, ProfileChrome] = {}
        self._procs: dict[str, TabsProcess] = {}
        self._listeners: list = []
        self._watching = False
        self._swept = False

    # -- for part B

    def page_of(self, vid: str, token: str | None = None) -> Page | None:
        """The page of tab view ``vid``. Read it from any thread; change it
        only through `Page.call`. (Ids are per window: ``token`` tells two
        windows' popups `p1` apart.)"""
        for tok, tabs in list(self.windows.items()):
            entry = tabs._views.get(vid) if token in (None, tok) else None
            if entry is not None:
                return entry.handle
        return None

    def add_listener(self, fn) -> None:
        """``fn(page, method, params)`` for every DevTools event of a page,
        on the loop: it must return at once."""
        self._listeners.append(fn)

    def heard(self, page: Page, method: str, params: dict) -> None:
        for fn in self._listeners:
            fn(page, method, params)

    # -- windows (their sockets call these from the server's thread)

    def open_window(self, token: str, port: int, send, close) -> bool:
        if token in self.windows:
            return False
        self.port = port
        self.closers[token] = close
        self.windows[token] = ChromeTabs(self, token, send)
        self.loop.post(self._watch_on)
        return True

    def window_message(self, token: str, body: str) -> None:
        tabs = self.windows.get(token)
        if tabs is not None:
            self.loop.post(lambda: tabs.message(body))

    def window_pcm(self, token: str, pcm: bytes) -> None:
        """The person's microphone, from their own browser, while a tab of
        that window listens; nothing otherwise. Never kept, never logged."""
        tabs = self.windows.get(token)
        if tabs is not None:
            for mic in list(tabs.mics.values()):
                mic.hear(pcm)

    def close_window(self, token: str) -> None:
        self.closers.pop(token, None)
        if token in self.windows:
            self.parked[token] = self.windows[token]  # never in neither: a chat's tab is not lost in between
        tabs = self.windows.pop(token, None)
        if tabs is not None:
            self.loop.post(lambda: self._park(token, tabs))

    def _park(self, token: str, tabs: ChromeTabs) -> None:
        tabs.park()
        self.parked[token] = tabs
        self.loop.after(PARK_S, lambda: self._let_go(token))

    def _let_go(self, token: str) -> None:
        tabs = self.parked.pop(token, None)
        if tabs is not None:
            tabs.host_gone()

    # -- viewers

    def viewer_came(self, token: str, vid: str, viewer: Viewer) -> None:
        def add() -> None:
            key = (token, vid)
            self.viewers[key] = (*self.viewers.get(key, ()), viewer)
            page = self.page_of(vid, token)
            if page is not None:
                page.viewer_came(viewer)

        self.loop.post(add)

    def viewer_left(self, token: str, vid: str, viewer: Viewer) -> None:
        def drop() -> None:
            key = (token, vid)
            left = tuple(v for v in self.viewers.get(key, ()) if v is not viewer)
            if left:
                self.viewers[key] = left
            else:
                self.viewers.pop(key, None)

        self.loop.post(drop)

    def viewer_message(self, token: str, vid: str, viewer: Viewer, msg: dict) -> None:
        def run() -> None:
            page = self.page_of(vid, token)
            if page is not None:
                page.viewer_message(viewer, msg)

        self.loop.post(run)

    def files_chosen(self, token: str, vid: str, key: str, folder: str, paths: list[str]) -> bool:
        box: queue.SimpleQueue = queue.SimpleQueue()

        def run() -> None:
            page = self.page_of(vid, token)
            box.put(page is not None and page.files_chosen(key, folder, paths))

        self.loop.post(run)
        try:
            return box.get(timeout=5)
        except queue.Empty:
            return False

    # -- the Chromes

    def chrome_of(self, profile) -> ProfileChrome | None:
        row = profiles.resolve(profile) or profiles.ensure_default()
        if row is None:
            return None
        pid = row["id"]
        self._sweep()
        chrome = self.chromes.get(pid)
        if chrome is None or chrome.stopped:
            chrome = self.chromes[pid] = ProfileChrome(self, pid, self._proc(pid))
        return chrome

    def _proc(self, pid: str) -> TabsProcess:
        # One object per profile for good: its lock is what makes a start
        # wait for the stop before it.
        return self._procs.setdefault(pid, TabsProcess(store_dir(pid)))

    def startup(self) -> None:
        """The server starts: what a killed one left goes (`_sweep`), with the
        switch off too. Nothing at all where no such tab was ever opened."""
        if not os.path.isdir(root_dir()):
            return
        held = _OWNER["fh"] is not None
        if _owner():
            self._sweep()
            if not held and not available():
                _disown()

    def _sweep(self) -> None:
        """Once: the Chromes a killed server left running quit, the files it
        was given for a page and the stores of profiles deleted here go. The
        stores' owner only."""
        if self._swept or _OWNER["fh"] is None:
            return
        self._swept = True
        shutil.rmtree(uploads_dir(), ignore_errors=True)
        deleted = {k for k, v in profiles._read_registry()["profiles"].items() if v.get("deleted")}
        for name in self._left():
            proc = self._proc(name)
            with proc.lock:
                # Ending one takes seconds: a tab may have opened in the next
                # meanwhile, and its Chrome starts under this same lock.
                if name not in self.chromes and proc.quit() and name in deleted:
                    shutil.rmtree(store_dir(name), ignore_errors=True)

    def _left(self) -> list[str]:
        """The profiles with a store here and no Chrome of this server's."""
        return [n for n in profiles._listdir(root_dir()) if profiles.valid_id(n) and n not in self.chromes]

    def stop_chrome(self, pid: str, wait: bool = False, sure: bool = False) -> bool:
        """End profile ``pid``'s Chrome. Waited for: True only when nothing
        runs on it any more."""
        chrome = self.chromes.pop(pid, None)
        if chrome is not None:
            chrome.stopped = True
            if chrome.cdp is not None:
                chrome.cdp.close()
        done: list[bool] = []
        t = threading.Thread(target=lambda: done.append(self._proc(pid).quit(sure)), name="chrome-tabs-stop", daemon=True)
        t.start()
        if wait:
            t.join(STOP_WAIT_S)
        return done == [True]

    def forget_profile(self, pid: str) -> bool:
        """A profile deleted, or its sign-ins cleared: its Chrome quits,
        whoever started it, and its user-data-dir goes. True only when nothing
        of it is left, on disk or running: never while another server has it."""
        if not self.may_forget(pid):
            return False
        if not os.path.isdir(store_dir(pid)):
            return True
        if not self.stop_chrome(pid, wait=True, sure=True):
            return False
        shutil.rmtree(store_dir(pid), ignore_errors=True)
        return not os.path.exists(store_dir(pid))

    def end_profile(self, pid: str) -> bool:
        """Its Chrome quits; its store stays. True when nothing runs on it."""
        if not self.may_forget(pid):
            return False
        return not os.path.isdir(store_dir(pid)) or self.stop_chrome(pid, wait=True, sure=True)

    def may_forget(self, pid: str) -> bool:
        return not os.path.isdir(store_dir(pid)) or _owner()

    def stop_all(self) -> None:
        """The switch went off, or the server is ending: every window's tabs,
        every Chrome. Waits for the Chromes. Any thread but the loop."""
        for token, close in list(self.closers.items()):
            self.close_window(token)
            try:
                close()
            except Exception:  # noqa: BLE001 — its loop is gone with the server
                pass
        self.loop.post(lambda: [self._let_go(token) for token in list(self.parked)])
        threads = [threading.Thread(target=self.stop_chrome, args=(pid, True), daemon=True) for pid in list(self.chromes)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(12)
        if _OWNER["fh"] is not None:
            for name in self._left():
                proc = self._proc(name)
                with proc.lock:
                    if name not in self.chromes:
                        proc.quit()
            shutil.rmtree(uploads_dir(), ignore_errors=True)
        self._swept = False
        _disown()

    def _watch_on(self) -> None:
        if not self._watching:
            self._watching = True
            self._watch()

    def _watch(self) -> None:
        if not self.windows and not self.chromes:
            self._watching = False
            return
        if not prefs.browser_enabled():
            self._watching = False
            threading.Thread(target=self.stop_all, name="chrome-tabs-off", daemon=True).start()
            return
        self.loop.after(WATCH_S, self._watch)


HOST = Host()


# ---- the tabs, for Claude's features (`browser_engine`) ----------------------------------------

def run_on_main(fn, timeout: float = 5.0):
    """``fn()`` on the tabs' thread, its value; its exception is raised here,
    TimeoutError when the thread does not get to it. At once when already there."""
    if HOST.loop.on_loop():
        return fn()
    box: queue.SimpleQueue = queue.SimpleQueue()

    def call() -> None:
        try:
            box.put((fn(), None))
        except Exception as exc:  # noqa: BLE001 — raised on the caller's thread
            box.put((None, exc))

    HOST.loop.post(call)
    try:
        value, exc = box.get(timeout=timeout)
    except queue.Empty:
        raise TimeoutError("the browser tabs did not answer in %.0f s" % timeout) from None
    if exc is not None:
        raise exc
    return value


def owners() -> list:
    """Every window with browser tabs, the one the person was in last first."""
    return sorted((t for t in list(HOST.windows.values()) if t.enabled), key=lambda t: -t.seen)


def front_window():
    """The window a new browser tab goes to: the one the person was in last,
    one they can see before one behind another tab of their browser."""
    return next(iter(sorted(owners(), key=lambda t: not t.visible)), None)


def on_screen_tab():
    """``(owner, view id)`` of the browser tab on screen, or None: a window
    behind another tab of the person's browser shows nothing."""
    for tabs in owners():
        vid = tabs.shown_id() if tabs.visible else None
        if vid is not None:
            return tabs, vid
    return None


def chat_tab(chat: str):
    """``(owner, view id)`` of the tab that carries ``chat``, or None."""
    if chat:
        for tabs in owners():
            for entry in tabs._views.values():
                if entry.chat == chat and entry.deadline is None:
                    return tabs, entry.id
    return None


def stop_if_disabled() -> None:
    if not prefs.browser_enabled():
        HOST.stop_all()


def startup() -> None:
    HOST.startup()


def shutdown() -> None:
    HOST.stop_all()
