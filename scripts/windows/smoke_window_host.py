"""Smoke test of the installed app's native-window host (WebView2), run by
scripts/windows/smoke_installer.ps1 with the BUNDLED interpreter while the
packaged app is up:

    python.exe -I -X utf8 smoke_window_host.py --port 1777

The supervisor starts the host itself at launch when this machine can run one
(supervisor/_win32/windows.py `launchable`). This waits for that host to answer
on its named pipe, asks it to open the app's Home in a window, and waits until
WebView2 reports the navigation as completed. Exit 0 on success; non-zero with
the reason, the host's log and the supervisor's native-window lines otherwise.
Stdlib plus the installed fused_render only.
"""
from __future__ import annotations

import argparse
import sys
import time

from fused_render import window_host_ipc as ipc
from fused_render.supervisor._win32 import windows
from fused_render.supervisor.paths import DesktopPaths


def _tail(path, lines: int = 40) -> str:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError as error:
        return f"({path}: {error})"
    return "\n".join(text.splitlines()[-lines:])


def _fail(message: str, paths: DesktopPaths) -> int:
    print(f"SMOKE FAILED: {message}", flush=True)
    print(f"--- {paths.logs / 'window-host.log'}")
    print(_tail(paths.logs / "window-host.log"))
    supervisor = paths.logs / "supervisor.log"
    try:
        native = [line for line in supervisor.read_text(encoding="utf-8", errors="replace").splitlines()
                  if "native window" in line or "window host" in line]
    except OSError:
        native = []
    print(f"--- native-window lines in {supervisor}")
    print("\n".join(native[-20:]) or "(none)")
    return 1


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--timeout", type=float, default=90.0)
    args = parser.parse_args()
    paths = DesktopPaths.discover()

    reason = windows.unavailable_reason()
    print(f"WebView2 Runtime: {windows.runtime_version()}; unavailable reason: {reason}", flush=True)
    if reason is not None:
        return _fail(f"this machine cannot run the window host: {reason}", paths)

    sock = ipc.socket_path(paths.runtime)
    deadline = time.monotonic() + args.timeout
    while not ipc.ping(sock, timeout=1.0):
        if time.monotonic() > deadline:
            return _fail(f"the window host never answered on {ipc.pipe_name(sock)}", paths)
        time.sleep(1.0)
    print(f"ok: the window host answers on {ipc.pipe_name(sock)}", flush=True)

    url = f"http://127.0.0.1:{args.port}/"
    reply = ipc.request(sock, {"cmd": "open", "url": url}, timeout=ipc.CALLER_TIMEOUT_S)
    if not reply.get("ok"):
        return _fail(f"the host refused open: {reply}", paths)
    print(f"ok: open {url} accepted", flush=True)

    last = None
    while time.monotonic() < deadline:
        try:
            last = ipc.request(sock, {"cmd": "windows"}, timeout=ipc.CALLER_TIMEOUT_S)
        except ipc.HostUnavailable as error:
            last = {"error": str(error)}
        shown = [w for w in last.get("windows", []) if w.get("loaded") and w.get("visible")
                 and str(w.get("url", "")).startswith(url)]
        if shown:
            print(f"ok: a native window shows {shown[0]['url']} ({shown[0]['title']!r})", flush=True)
            return 0
        time.sleep(1.0)
    return _fail(f"no window finished loading {url}; last answer {last}", paths)


if __name__ == "__main__":
    sys.exit(main())
