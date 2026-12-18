"""The Windows native-window host: one WinForms + WebView2 process that shows
the app's windows, the twin of `supervisor/_linux/window_host.py`.

Run as ``python -I -X utf8 -m fused_render.supervisor._win32.window_host
--port N --socket PATH --state DIR`` by the supervisor (`windows.py`). It
answers the same `window_host_ipc` commands (over a named pipe here) through
the same `Host`, so which window an ``open`` reuses, the preference switch and
the frame memory are the Linux host's logic, unchanged. If it cannot start
(no pythonnet, no WebView2 SDK files, no WebView2 Runtime, .NET refusing) it
exits with `EXIT_UNAVAILABLE` and a one-line reason on stderr, and the
supervisor falls back to browser tabs for the session.

WebView2 is driven through pythonnet and its WinForms control: the SDK's
assemblies come with the installer (`windows.WEBVIEW2_DIR`), the runtime
(Microsoft Edge's Chromium) with Windows. WinForms runs on its own STA thread
(`System.Threading.Thread`), never Python's main thread, which waits for it;
every window call is marshalled onto that thread through a hidden control.

Differences from the GTK host, by design:
* WebView2 reports main-frame navigations on their own (`NavigationStarting`;
  sub-frames raise a different event), so the policy is asked directly
  instead of through `map_navigation`'s guess from WebKit's navigation type.
* Downloads keep WebView2's own flow and flyout; only the file name is
  chosen here (`window_policy.download_destination`).
* Reload, back and forward are WebView2's own browser keys (F5, Ctrl+R,
  Alt+Left/Right). There is no Ctrl+W.
"""
from __future__ import annotations

import argparse
import ctypes
import os
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit

#: Process-relative clock for the startup log: everything below this line is
#: the import cost the supervisor's start budget also pays for.
_T0 = time.monotonic()

from fused_render import window_host_ipc, window_policy  # noqa: E402
from fused_render.supervisor._linux.window_host import (  # noqa: E402
    EXIT_UNAVAILABLE,
    FrameStore,
    Host,
    ToolkitUnavailable,
    map_new_window,
)

_DEFAULT_SIZE = (1200, 800)  # at 96 DPI; scaled to the system DPI
_TITLE = "Fused Render"

# How long `run_on_main` waits for the UI thread: strictly below
# window_host_ipc.CALLER_TIMEOUT_S, as on Linux.
_MAIN_DEADLINE_S = 3.0
# The UI thread beats every _HEARTBEAT_MS; an `open` is refused once the last
# beat is older than _MAIN_STALL_S.
_HEARTBEAT_MS = 500
_MAIN_STALL_S = 30.0
# How long the UI thread may take to come up before the host gives up.
_UI_START_S = 30.0

# SetProcessDpiAwarenessContext's DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2.
_PER_MONITOR_AWARE_V2 = -4


def load_toolkit() -> SimpleNamespace:
    """Start .NET Framework through pythonnet, load WinForms and the WebView2
    SDK, and check the WebView2 Runtime answers, or say exactly why not."""
    from fused_render.supervisor._win32 import windows  # noqa: PLC0415

    missing = [name for name in windows.WEBVIEW2_FILES
               if not (windows.WEBVIEW2_DIR / name).is_file()]
    if missing:
        raise ToolkitUnavailable(f"the WebView2 SDK files are missing ({', '.join(missing)})")
    try:
        import pythonnet  # noqa: PLC0415

        # Named explicitly: the host runs -I, so PYTHONNET_RUNTIME is ignored.
        pythonnet.load("netfx")
        import clr  # noqa: PLC0415
    except Exception as error:  # noqa: BLE001 - any failure here means "no host"
        raise ToolkitUnavailable(f"could not start .NET through pythonnet: {error}") from error
    try:
        # Loaded by full path first: the Core assembly then finds it by name
        # already in the process, whatever the DLL search order.
        ctypes.WinDLL(str(windows.WEBVIEW2_DIR / "WebView2Loader.dll"))
        clr.AddReference("System.Windows.Forms")
        clr.AddReference("System.Drawing")
        clr.AddReference(str(windows.WEBVIEW2_DIR / "Microsoft.Web.WebView2.Core.dll"))
        clr.AddReference(str(windows.WEBVIEW2_DIR / "Microsoft.Web.WebView2.WinForms.dll"))
        import System  # noqa: PLC0415
        import System.Drawing as Drawing  # noqa: PLC0415
        import System.Threading as Threading  # noqa: PLC0415
        import System.Windows.Forms as Forms  # noqa: PLC0415
        from Microsoft.Web.WebView2 import Core, WinForms  # noqa: PLC0415
    except Exception as error:  # noqa: BLE001
        raise ToolkitUnavailable(f"could not load WinForms / the WebView2 SDK: {error}") from error
    try:
        runtime = str(Core.CoreWebView2Environment.GetAvailableBrowserVersionString())
    except Exception as error:  # noqa: BLE001 - WebView2RuntimeNotFoundException and kin
        raise ToolkitUnavailable(
            "the Microsoft Edge WebView2 Runtime is not installed "
            f"(https://developer.microsoft.com/microsoft-edge/webview2/): {error}") from error
    return SimpleNamespace(System=System, Drawing=Drawing, Threading=Threading, Forms=Forms,
                           Core=Core, WinForms=WinForms, runtime=runtime)


def _set_dpi_awareness() -> None:
    """Per-monitor DPI awareness before the first window, so text is not
    bitmap-stretched on a scaled display. Cosmetic, so never fatal."""
    try:
        if ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(_PER_MONITOR_AWARE_V2)):
            return
    except (OSError, AttributeError):
        pass
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)  # PROCESS_PER_MONITOR_DPI_AWARE
    except (OSError, AttributeError):
        pass


def _system_scale() -> float:
    try:
        return max(1.0, ctypes.windll.user32.GetDpiForSystem() / 96.0)
    except (OSError, AttributeError):
        return 1.0


def _icon_path() -> Path:
    import fused_render  # noqa: PLC0415

    return Path(fused_render.__file__).resolve().parent / "assets" / "fused-render.ico"


class _Win:
    """One window: the opaque handle `Host` keeps."""

    def __init__(self, form, view, frame_name: str, url: str) -> None:
        self.form, self.view, self.frame_name = form, view, frame_name
        self.pending_url = url
        self.core = None  # the CoreWebView2, once initialisation completed
        self.loaded = False  # the last navigation's outcome, for `describe`


class WebView2Backend:
    """The `Host` backend surface (`run_on_main`, `post_to_main`,
    `main_loop_stalled`, `new_window`, `present`, `load`, `close`,
    `current_url`, `open_external`, `save_frame`, `quit`) on WinForms."""

    def __init__(self, tk, host_getter, state_dir: Path, log) -> None:
        from fused_render import __version__

        self.tk, self._host, self._log = tk, host_getter, log
        self._version = __version__
        self._frames = FrameStore(state_dir / "window-frames.json")
        # Explicit, under the state dir: the default is beside the running
        # exe, inside the install payload the updater swaps.
        self._user_data = str(state_dir / "window-host")
        self._props = None
        self._icon = None
        self._marshal = None
        self._beat: float | None = None
        self._ready = threading.Event()
        self._done = threading.Event()
        self._start_error: BaseException | None = None
        self._thread = None
        self._timer = None

    # -- the UI thread --
    def start_ui(self) -> None:
        """Start WinForms on its own STA thread and wait until it can take
        calls. Raises `ToolkitUnavailable` when it does not come up."""
        tk = self.tk
        self._thread = tk.Threading.Thread(tk.Threading.ThreadStart(self._ui_main))
        self._thread.SetApartmentState(tk.Threading.ApartmentState.STA)
        self._thread.IsBackground = False
        self._thread.Start()
        if not self._ready.wait(_UI_START_S):
            raise ToolkitUnavailable("the WinForms UI thread did not start")
        if self._start_error is not None:
            raise ToolkitUnavailable(f"the WinForms UI thread failed: {self._start_error}")

    def wait_ui(self) -> None:
        """Block until the UI thread's message loop has ended (`quit`)."""
        while not self._done.wait(0.5):
            pass

    def _ui_main(self) -> None:
        Forms = self.tk.Forms
        try:
            Forms.Application.EnableVisualStyles()
            Forms.Application.SetUnhandledExceptionMode(Forms.UnhandledExceptionMode.CatchException)
            Forms.Application.ThreadException += self._guard(
                lambda _s, e: self._log(f"unhandled UI exception: {e.Exception}"))
            props = self.tk.WinForms.CoreWebView2CreationProperties()
            props.UserDataFolder = self._user_data
            self._props = props
            icon = _icon_path()
            if icon.is_file():
                self._icon = self.tk.Drawing.Icon(str(icon))
            marshal = Forms.Control()
            marshal.CreateControl()
            _ = marshal.Handle  # BeginInvoke needs the handle to exist
            self._marshal = marshal
            timer = Forms.Timer()
            timer.Interval = _HEARTBEAT_MS
            timer.Tick += self._guard(lambda _s, _e: self._tick())
            timer.Start()
            self._timer = timer
            self._tick()
        except BaseException as error:  # noqa: BLE001 - reported by start_ui
            self._start_error = error
            self._ready.set()
            self._done.set()
            return
        self._ready.set()
        try:
            Forms.Application.Run()
        except BaseException as error:  # noqa: BLE001
            self._log(f"UI message loop ended with an error: {error}")
        finally:
            self._done.set()

    def _tick(self) -> None:
        self._beat = time.monotonic()

    def _guard(self, fn):
        """An event handler that logs instead of raising: an exception out of
        a Python handler becomes a .NET one, which WinForms would otherwise
        show the user in its own crash dialog."""
        def handler(*args):
            try:
                return fn(*args)
            except Exception as error:  # noqa: BLE001
                self._log(f"window event handler failed: {error!r}")
                return None
        return handler

    # -- threading --
    def main_loop_stalled(self) -> bool:
        beat = self._beat
        return beat is not None and time.monotonic() - beat > _MAIN_STALL_S

    def _on_ui_thread(self) -> bool:
        return self._marshal is not None and not self._marshal.InvokeRequired

    def run_on_main(self, fn):
        if self._on_ui_thread():
            return fn()
        done, box = threading.Event(), {}
        lock = threading.Lock()
        state = {"cancelled": False}

        def run():
            with lock:
                if state["cancelled"]:
                    return  # the caller already gave up and fell back
            try:
                box["value"] = fn()
            except BaseException as error:  # noqa: BLE001 - re-raised on the caller
                box["error"] = error
            done.set()

        self._marshal.BeginInvoke(self.tk.System.Action(run))
        if not done.wait(_MAIN_DEADLINE_S):
            with lock:
                state["cancelled"] = True
            raise TimeoutError("WinForms UI thread did not respond")
        if "error" in box:
            raise box["error"]
        return box.get("value")

    def post_to_main(self, fn) -> None:
        def run():
            try:
                fn()
            except Exception as error:  # noqa: BLE001 - no caller to re-raise to
                self._log(f"queued window call failed: {error!r}")

        self._marshal.BeginInvoke(self.tk.System.Action(run))

    def quit(self) -> None:
        self.tk.Forms.Application.ExitThread()

    # -- windows --
    def new_window(self, url: str, frame_name: str) -> _Win:
        Forms, Drawing = self.tk.Forms, self.tk.Drawing
        form = Forms.Form()
        form.Text = _TITLE
        if self._icon is not None:
            form.Icon = self._icon
        frame = self._frames.get(frame_name)
        scale = _system_scale()
        w, h = ((frame["w"], frame["h"]) if frame
                else (int(_DEFAULT_SIZE[0] * scale), int(_DEFAULT_SIZE[1] * scale)))
        form.Size = Drawing.Size(w, h)
        x, y = (frame.get("x"), frame.get("y")) if frame else (None, None)
        if x is not None and y is not None and self._on_a_screen(x, y, w, h):
            form.StartPosition = Forms.FormStartPosition.Manual
            form.Location = Drawing.Point(x, y)
        else:
            form.StartPosition = Forms.FormStartPosition.WindowsDefaultLocation
        view = self.tk.WinForms.WebView2()
        view.CreationProperties = self._props
        view.Dock = Forms.DockStyle.Fill
        form.Controls.Add(view)
        win = _Win(form, view, frame_name, url)
        view.CoreWebView2InitializationCompleted += self._guard(lambda _s, e: self._on_ready(win, e))
        form.FormClosing += self._guard(lambda _s, _e: self.save_frame(win))
        form.FormClosed += self._guard(lambda _s, _e: self._on_closed(win))
        view.EnsureCoreWebView2Async(None)
        return win

    def _on_a_screen(self, x: int, y: int, w: int, h: int) -> bool:
        """A remembered position only when it still overlaps a display (a
        monitor unplugged since would otherwise open the window off-screen)."""
        rect = self.tk.Drawing.Rectangle(x, y, w, h)
        return any(screen.WorkingArea.IntersectsWith(rect)
                   for screen in self.tk.Forms.Screen.AllScreens)

    def present(self, win: _Win, activation_token: str | None = None) -> None:
        form = win.form
        if form.WindowState == self.tk.Forms.FormWindowState.Minimized:
            form.WindowState = self.tk.Forms.FormWindowState.Normal
        form.Show()
        # Windows only lets the foreground process take focus; a brief
        # TopMost brings the window up even when the click came from the
        # tray or another app.
        form.TopMost = True
        form.TopMost = False
        form.Activate()

    def load(self, win: _Win, url: str) -> None:
        win.pending_url = url
        if win.core is not None:
            win.core.Navigate(url)

    def close(self, win: _Win) -> None:
        self.save_frame(win)
        win.form.Close()

    def current_url(self, win: _Win):
        if win.core is not None:
            return str(win.core.Source)
        return win.pending_url

    def open_external(self, url: str) -> None:
        from fused_render.supervisor._win32 import ui  # noqa: PLC0415

        def worker() -> None:
            try:
                ui.open_url(url)
            except OSError as error:
                self._log(f"could not open external link ({error}): {url}")

        threading.Thread(target=worker, daemon=True,
                         name="fused-render-window-host-open-external").start()

    def save_frame(self, win: _Win) -> bool:
        try:
            form = win.form
            normal = form.WindowState == self.tk.Forms.FormWindowState.Normal
            bounds = form.Bounds if normal else form.RestoreBounds
            self._frames.put(win.frame_name, int(bounds.Width), int(bounds.Height),
                             int(bounds.X), int(bounds.Y))
        except Exception:  # noqa: BLE001 - a lost frame is cosmetic
            pass
        return True

    def describe(self) -> list[dict]:
        """Every window's URL, title and last navigation outcome: the
        ``windows`` command, which the installer smoke test reads."""
        host = self._host()
        return [{"url": self.current_url(w), "title": str(w.form.Text),
                 "loaded": w.loaded, "visible": bool(w.form.Visible)}
                for w in list(host._windows)]

    # -- events --
    def _on_closed(self, win: _Win) -> None:
        self._host().window_closed(win)
        try:
            win.view.Dispose()
        except Exception:  # noqa: BLE001
            pass

    def _on_ready(self, win: _Win, event) -> None:
        if not event.IsSuccess:
            # No web view in this window: show the page in a browser tab
            # rather than leave an empty frame.
            self._log(f"WebView2 failed to start: {event.InitializationException}")
            self.open_external(win.pending_url)
            win.form.Close()
            return
        core = win.view.CoreWebView2
        win.core = core
        settings = core.Settings
        # The marker the shell reads (router.ts IS_NATIVE_WINDOW), as the
        # macOS and Linux windows add it.
        settings.UserAgent = f"{settings.UserAgent} FusedRender/{self._version}"
        settings.AreDevToolsEnabled = True
        core.NavigationStarting += self._guard(lambda _s, e: self._on_navigation(e))
        core.NavigationCompleted += self._guard(lambda _s, e: setattr(win, "loaded", bool(e.IsSuccess)))
        core.NewWindowRequested += self._guard(lambda _s, e: self._on_new_window(e))
        core.DocumentTitleChanged += self._guard(
            lambda _s, _e: setattr(win.form, "Text", str(core.DocumentTitle or "") or _TITLE))
        core.PermissionRequested += self._guard(lambda _s, e: self._on_permission(e))
        core.DownloadStarting += self._guard(lambda _s, e: self._on_download(e))
        core.ProcessFailed += self._guard(lambda _s, e: self._on_process_failed(win, e))
        core.WindowCloseRequested += self._guard(lambda _s, _e: win.form.Close())
        core.Navigate(win.pending_url)

    def _on_navigation(self, event) -> None:
        url = str(event.Uri)
        verdict = window_policy.navigation_action(
            url, self._host().port, is_main_frame=True, has_target_frame=True,
            wants_download=False, new_window_modifier=False)
        if verdict != "allow":
            event.Cancel = True
            self._host().popup(url, verdict)

    def _on_new_window(self, event) -> None:
        # Never hand WebView2 a popup of its own: route it by the same rule.
        event.Handled = True
        url = str(event.Uri)
        verdict = map_new_window(url, self._host().port)
        if verdict != "ignore":
            self._host().popup(url, verdict)

    def _on_permission(self, event) -> None:
        # Camera, microphone, screen capture, notifications, clipboard: the
        # app's own pages get them, a third-party frame does not.
        parts = urlsplit(str(event.Uri))
        try:
            port = parts.port
        except ValueError:
            port = None
        state = self.tk.Core.CoreWebView2PermissionState
        own = window_policy.is_own_origin(parts.hostname, port, self._host().port)
        event.State = state.Allow if own else state.Deny

    def _on_download(self, event) -> None:
        suggested = os.path.basename(str(event.ResultFilePath))
        folder = os.path.dirname(str(event.ResultFilePath)) or os.path.join(
            os.path.expanduser("~"), "Downloads")
        dest = window_policy.download_destination(folder, suggested)
        event.ResultFilePath = dest
        operation = event.DownloadOperation
        in_progress = self.tk.Core.CoreWebView2DownloadState.InProgress

        def on_state(_s, _e):
            if operation.State != in_progress:
                window_policy.release_download_destination(dest)

        operation.StateChanged += self._guard(on_state)

    def _on_process_failed(self, win: _Win, event) -> None:
        kind = str(event.ProcessFailedKind)
        url = self.current_url(win) or win.pending_url
        self._log(f"WebView2 process failed ({kind}) at {url}")
        if "BrowserProcessExited" in kind:
            # The whole web view is gone: open the page again in a fresh one.
            win.form.Close()
            self.post_to_main(lambda: self._host().focus_or_open(url))
        elif "RenderProcessExited" in kind and win.core is not None:
            safe = (url or "").replace("&", "&amp;").replace('"', "&quot;").replace("<", "&lt;")
            win.core.NavigateToString(
                '<body style="font:15px sans-serif;margin:3em"><h3>This page stopped '
                f'unexpectedly</h3><p><a href="{safe}">Reload</a></p></body>')


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def _dispatch(host: Host, backend: WebView2Backend, command: dict) -> dict:
    if command.get("cmd") == "windows":
        return {"ok": True, "windows": backend.run_on_main(backend.describe)}
    return host.dispatch(command)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="window_host")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--socket", required=True)
    parser.add_argument("--state", required=True)
    args = parser.parse_args(argv)

    def log(message: str) -> None:
        print(f"window-host: {message}", file=sys.stderr, flush=True)

    def stage(what: str) -> None:
        # One line per startup step, so a start the supervisor gave up on
        # still says how far it got and how long each step took.
        log(f"{what} at {time.monotonic() - _T0:.1f}s")

    stage("imports done; loading .NET and the WebView2 SDK")
    try:
        tk = load_toolkit()
    except ToolkitUnavailable as error:
        log(str(error))
        return EXIT_UNAVAILABLE
    stage(f"WebView2 Runtime {tk.runtime} loaded")

    from fused_render.supervisor._win32 import ui
    from fused_render.supervisor._win32.windows import preference_enabled

    _set_dpi_awareness()
    ui.set_app_identity()  # the taskbar groups these windows with the app
    state_dir = Path(args.state)
    holder: dict = {}
    backend = WebView2Backend(tk, lambda: holder["host"], state_dir, log)
    try:
        backend.start_ui()
    except ToolkitUnavailable as error:
        log(str(error))
        return EXIT_UNAVAILABLE
    stage("UI thread ready")

    def on_listening() -> None:
        # As on Linux: the preference is read once the pipe exists, so a PUT
        # racing startup is never lost.
        holder["host"] = Host(args.port, backend, enabled=preference_enabled(state_dir))
        stage("listening")

    stop = threading.Event()
    window_host_ipc.serve(args.socket, lambda command: _dispatch(holder["host"], backend, command),
                          stop, log, on_listening=on_listening)
    try:
        backend.wait_ui()
    finally:
        stop.set()
    return 0


if __name__ == "__main__":
    sys.exit(main())
