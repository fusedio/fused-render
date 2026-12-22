"""Chrome-backed browser tabs (SPEC §58 BT-38, D1812) FOR REAL: this app's
server in a process of its own, the Chrome it finds on this machine, a web page
on loopback, and the two sockets the shell uses. No page UI.

Skipped unless FUSED_RENDER_LIVE_CHROME=1 AND a Chrome is found: the suite
never starts a browser. CI sets it in the minimal-install job, on every OS
that job runs on. Headless and muted; everything it writes is under tmp_path."""
from __future__ import annotations

import http.server
import json
import os
import queue
import re
import signal
import socket
import subprocess
import sys
import threading
import time
import uuid

import pytest

from fused_render import _platform
from fused_render.bots import browser as bots_browser

if os.environ.get("FUSED_RENDER_LIVE_CHROME") != "1":
    pytest.skip("needs FUSED_RENDER_LIVE_CHROME=1", allow_module_level=True)
if not bots_browser.found_chrome():
    pytest.skip("no Chrome found", allow_module_level=True)

# websockets 17 says so of every `connect()` not used in a `with`.
pytestmark = pytest.mark.filterwarnings("ignore:connect.. must be used:DeprecationWarning")

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# A cold Chrome on a hosted Windows runner has taken over 10 s to come up.
WAIT_S = 45.0
SERVER = """
import sys, uvicorn
from fused_render.server import create_app
from fused_render.shell import prefs
prefs.write_pref(prefs.BROWSER_KEY, True)
uvicorn.run(create_app(start_dir=sys.argv[2], lean=True), host="127.0.0.1", port=int(sys.argv[1]),
            ws_per_message_deflate=False)
"""

# Everything the page can be asked to do has a fixed place to click, and tells
# what happened in its title: the one thing a tab reports of it.
PAGE = b"""<!doctype html><title>Live one</title><style>body{margin:0;background:#fc0}
*{position:absolute;left:0;width:200px;height:30px;box-sizing:border-box}body,html{width:auto;height:auto}head,head *{display:none}</style>
<button style="top:0" onclick="document.title='clicked:'+event.isTrusted">click</button>
<input style="top:40px" oninput="document.title='typed:'+this.value">
<button style="top:80px" onclick="window.open('/pop')">popup</button>
<a style="top:120px" href="/file.bin" download="live.bin">download</a>
<input style="top:160px" type="file" onchange="document.title='file:'+this.files[0].name+':'+this.files[0].size">
<a style="top:200px" href="/pop?blank" target="_blank">new tab</a>
"""
SPOT = {"click": 15, "input": 55, "popup": 95, "download": 135, "file": 175, "blank": 215}
COOKIE = b"<!doctype html><title>-</title><script>%s;document.title='cookie:'+document.cookie</script>"


class _Site(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        path, _, query = self.path.partition("?")
        body, kind = {"/": (PAGE, "text/html"), "/pop": (b"<title>Popped</title>pop", "text/html"),
                      "/file.bin": (b"x" * 5000, "application/octet-stream")}.get(path, (b"", "text/plain"))
        if path == "/cookie":
            body, kind = COOKIE % (b"document.cookie='who=%s;max-age=9999'" % query.encode() if query else b""), "text/html"
        self.send_response(200 if body else 404)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_a):
        pass


@pytest.fixture(scope="module")
def site():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Site)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_port}"
    srv.shutdown()
    srv.server_close()


# ---- the machine's processes ----------------------------------------------------------

def processes() -> dict[int, tuple[int, str]]:
    """pid -> (parent, command line) of everything running."""
    if sys.platform == "win32":
        out = subprocess.run(
            ["powershell", "-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8;"
             "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress"],
            capture_output=True, encoding="utf-8", errors="replace", timeout=60).stdout
        return {r["ProcessId"]: (r["ParentProcessId"], r["CommandLine"] or "") for r in json.loads(out)}
    out = subprocess.run(["ps", "axww", "-o", "pid=,ppid=,stat=,command="], capture_output=True, encoding="utf-8",
                         errors="replace", timeout=60).stdout
    rows = [line.split(None, 3) for line in out.splitlines()]
    return {int(r[0]): (int(r[1]), r[3]) for r in rows if len(r) == 4 and not r[2].startswith("Z")}


def family(root: int) -> dict[int, str]:
    """``root`` and everything it started: pid -> command line."""
    procs, out = processes(), {}
    todo = [root]
    while todo:
        pid = todo.pop()
        if pid in procs and pid not in out:
            out[pid] = procs[pid][1]
            todo += [p for p, (parent, _c) in procs.items() if parent == pid]
    return out


def left_of(before: dict[int, str]) -> dict[int, str]:
    now = processes()
    return {pid: cmd for pid, cmd in before.items() if pid in now and now[pid][1] == cmd}


def until(what: str, fn, timeout: float = WAIT_S):
    end = time.monotonic() + timeout
    while True:
        got = fn()
        if got:
            return got
        assert time.monotonic() < end, f"never: {what} (last: {got!r})"
        time.sleep(0.1)


# ---- the server and the shell's two sockets -----------------------------------------------

class Server:
    """One Fused Render on ``home``, as a person runs it: a process of its own."""

    def __init__(self, home) -> None:
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        self.home = str(home)
        self.origin = f"http://127.0.0.1:{self.port}"
        for name in ("home", "ws", "claude", "downloads"):
            os.makedirs(os.path.join(self.home, name), exist_ok=True)
        env = {k: v for k, v in os.environ.items() if not k.startswith("FUSED_RENDER_") or k == bots_browser.CHROME_ENV}
        env.update(FUSED_RENDER_HOME=os.path.join(self.home, "home"), FUSED_RENDER_DIR=os.path.join(self.home, "ws"),
                   FUSED_RENDER_LOG_DIR=os.path.join(self.home, "logs"), CLAUDE_CONFIG_DIR=os.path.join(self.home, "claude"),
                   FUSED_RENDER_BROWSER_DOWNLOADS=os.path.join(self.home, "downloads"), FUSED_RENDER_ENGINE="builtin",
                   FUSED_RENDER_NO_LOGIN_PATH="1", PYTHONIOENCODING="utf-8")
        self.log = os.path.join(self.home, f"server-{self.port}.log")
        with open(self.log, "wb") as log:
            self.proc = subprocess.Popen([sys.executable, "-c", SERVER, str(self.port), self.home], cwd=ROOT, env=env,
                                         stdin=subprocess.DEVNULL, stdout=log, stderr=log, **_platform.detach_kwargs())
        self.windows: list[Window] = []
        try:
            until("the server answers", self._up)
        except BaseException:
            self.proc.kill()
            raise

    def _up(self) -> bool:
        assert self.proc.poll() is None, self.tail()
        try:
            return self.request("GET", "/api/desktop/ready").status_code == 200
        except OSError:
            return False

    def tail(self) -> str:
        with open(self.log, encoding="utf-8", errors="replace") as f:
            return f.read()[-4000:]

    def request(self, method: str, path: str, **kw):
        import httpx

        try:
            return httpx.request(method, self.origin + path, timeout=60, trust_env=False,
                                 headers={"X-Fused": "1", "Origin": self.origin, **kw.pop("headers", {})}, **kw)
        except httpx.TransportError as e:
            raise OSError(str(e)) from e

    def get(self, path: str) -> dict:
        return self.request("GET", path).json()

    def window(self) -> "Window":
        self.windows.append(Window(self))
        return self.windows[-1]

    def chrome(self, profile: str) -> dict:
        """The session its host keeps of that profile's Chrome: port and pid."""
        with open(os.path.join(self.store(profile), "run", "session.json"), encoding="utf-8") as f:
            return json.load(f)

    def store(self, profile: str) -> str:
        return os.path.join(self.home, "home", "browser_chrome", profile)

    def running(self) -> list[str]:
        root = os.path.join(self.home, "home", "browser_chrome")
        return [n for n in os.listdir(root) if os.path.exists(os.path.join(root, n, "run", "session.json"))]

    def lock_free(self) -> bool:
        with open(os.path.join(self.home, "home", "browser_chrome", ".lock"), "a+", encoding="utf-8") as fh:
            return _platform.flock(fh, blocking=False)

    def stop(self) -> None:
        """Ctrl+C in its terminal (Windows: Ctrl+Break, the one a parent can send)."""
        if self.proc.poll() is None:
            self.proc.send_signal(signal.CTRL_BREAK_EVENT if sys.platform == "win32" else signal.SIGINT)
            self.proc.wait(60)

    def die(self) -> None:
        self.proc.kill()
        self.proc.wait(30)

    def clean(self) -> None:
        for w in self.windows:
            w.close()
        try:
            self.stop()
        except Exception:  # noqa: BLE001 — a server that hangs fails its own test, and is ended here
            self.die()
        for name in (self.running() if os.path.isdir(os.path.join(self.home, "home", "browser_chrome")) else []):
            _platform.kill_tree(self.chrome(name)["pid"])


class Socket:
    def __init__(self, server: Server, path: str, token: str) -> None:
        from websockets.sync.client import connect

        self.ws = connect(f"ws://127.0.0.1:{server.port}{path}", subprotocols=["fused." + token], origin=server.origin,
                          max_size=None, proxy=None, open_timeout=30)
        self.got: queue.SimpleQueue = queue.SimpleQueue()
        self.seen: list = []
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self) -> None:
        try:
            for m in self.ws:
                self.got.put(m if isinstance(m, bytes) else json.loads(m))
        except Exception:  # noqa: BLE001 — closed under us
            pass

    def send(self, **msg) -> None:
        self.ws.send(json.dumps(msg))

    def wait(self, what: str, match, timeout: float = WAIT_S):
        """The first message not read before that ``match`` takes."""
        end = time.monotonic() + timeout
        while True:
            try:
                m = self.got.get(timeout=max(0.01, end - time.monotonic()))
            except queue.Empty:
                raise AssertionError(f"never: {what}; heard {self.seen[-12:]}") from None
            self.seen.append(m if isinstance(m, dict) else len(m))
            if match(m):
                return m


class Window(Socket):
    """A window of the shell: its views, and what its host says of them."""

    def __init__(self, server: Server) -> None:
        self.server, self.token = server, uuid.uuid4().hex
        super().__init__(server, "/api/browser/chrome/host", self.token)
        self.views: list[dict] = []
        self.send(op="hello", v=1, keys=[])
        self.wait("hello", lambda e: e["type"] == "hello")

    def show(self, vid: str, url: str | None, profile: str | None = None) -> None:
        """Open tab ``vid`` (or take the popup of that id), beside those open."""
        self.views.append({"id": vid, "url": url, "rect": [0, 0, 800, 600], "profile": profile})
        self.send(op="sync", dpr=1, views=self.views)

    def shut(self, vid: str) -> None:
        self.views = [v for v in self.views if v["id"] != vid]
        self.send(op="sync", dpr=1, views=self.views)

    def titled(self, vid: str, title: str) -> dict:
        return self.wait(f"{vid} titled {title!r}", lambda e: e["type"] == "state" and e["id"] == vid
                         and e["title"] == title and not e["loading"])

    def close(self) -> None:
        self.ws.close()


class View(Socket):
    """One tab's page as its tab draws it: the frames, and the person's input."""

    def __init__(self, window: Window, vid: str) -> None:
        super().__init__(window.server, "/api/browser/chrome/view?v=" + vid, window.token)

    def frame(self) -> tuple[dict, bytes]:
        m = self.wait("a frame", lambda m: isinstance(m, bytes))
        n = int.from_bytes(m[:2], "big")
        head = json.loads(m[2:2 + n])
        self.send(t="ack", s=head["s"])
        return head, m[2 + n:]

    def cdp(self, method: str, **params) -> None:
        self.send(t="cdp", m=method, p=params)

    def click(self, spot: str) -> None:
        for kind, buttons in (("mouseMoved", 0), ("mousePressed", 1), ("mouseReleased", 0)):
            self.cdp("Input.dispatchMouseEvent", type=kind, x=100, y=SPOT[spot], button="left" if kind != "mouseMoved" else "none",
                     buttons=buttons, clickCount=0 if kind == "mouseMoved" else 1)

    def key(self, char: str) -> None:
        vk = ord(char.upper())
        self.cdp("Input.dispatchKeyEvent", type="keyDown", key=char, code="Key" + char.upper(), windowsVirtualKeyCode=vk, text=char)
        self.cdp("Input.dispatchKeyEvent", type="keyUp", key=char, code="Key" + char.upper(), windowsVirtualKeyCode=vk)


def targets(server: Server, profile: str) -> list[str]:
    return sorted(t["url"] for t in bots_browser._http(server.chrome(profile)["port"], "/json/list") if t["type"] == "page")


# ---- one server, its tabs ---------------------------------------------------------------------

@pytest.fixture(scope="module")
def server(tmp_path_factory):
    s = Server(tmp_path_factory.mktemp("live"))
    yield s
    s.clean()


@pytest.fixture
def window(server):
    w = server.window()
    yield w
    w.close()
    print(server.tail())  # shown with a test that failed


def test_the_server_offers_chrome_tabs(server):
    assert server.get("/api/config")["browser_tabs_host"] == "chrome"


def test_a_page_loads_draws_and_takes_input(server, window, site):
    window.show("w1", site + "/")
    assert window.titled("w1", "Live one")["back"] is False
    view = View(window, "w1")
    head, jpeg = view.frame()
    assert (head["w"], head["h"]) == (800, 600)
    assert jpeg[:3] == b"\xff\xd8\xff" and len(jpeg) > 1000
    view.click("click")
    window.titled("w1", "clicked:true")
    view.click("input")
    for c in "hey":
        view.key(c)
    window.titled("w1", "typed:hey")
    view.cdp("Input.insertText", text=" caf\u00e9")
    window.titled("w1", "typed:hey caf\u00e9")


def test_a_site_sees_a_plain_chrome(server, window, site):
    window.show("w1", site + "/")
    window.titled("w1", "Live one")
    view = View(window, "w1")
    view.send(t="cdp", m="Runtime.evaluate", n=1, p={"expression": "navigator.userAgent+'|'+navigator.webdriver", "returnByValue": True})
    said = view.wait("the user agent", lambda m: isinstance(m, dict) and m["t"] == "reply")["r"]["result"]["value"]
    agent, webdriver = said.split("|")
    assert webdriver == "false" and "Headless" not in agent
    # Its own version, not the count a Chrome nobody could ask gets.
    product = bots_browser._http(server.chrome(server.running()[0])["port"], "/json/version")["Browser"]
    assert re.search(r"Chrome/(\d+)", agent)[1] == re.search(r"/(\d+)", product)[1]


def test_a_second_tab_a_popup_and_closing_them(server, window, site):
    window.show("w1", site + "/")
    window.titled("w1", "Live one")
    window.show("w2", site + "/cookie")
    window.titled("w2", "cookie:")
    profile = server.running()[0]
    until("two targets", lambda: targets(server, profile) == [site + "/", site + "/cookie"])
    view = View(window, "w1")
    view.click("blank")  # a link to a new tab has no opener: it is one all the same
    opened = window.wait("the link asks for a tab", lambda e: e["type"] == "open")
    assert opened["from"] == "w1" and opened["url"] == site + "/pop?blank"
    window.show(opened["view"], None)
    window.titled(opened["view"], "Popped")
    window.shut(opened["view"])
    view.click("popup")
    opened = window.wait("the popup asks for a tab", lambda e: e["type"] == "open")
    assert opened["from"] == "w1" and opened["url"] == site + "/pop"
    window.show(opened["view"], None)
    window.titled(opened["view"], "Popped")
    window.shut("w2")
    until("its target closed", lambda: targets(server, profile) == [site + "/", site + "/pop"])
    window.shut(opened["view"])
    until("the popup's target closed", lambda: targets(server, profile) == [site + "/"])


def test_a_file_comes_down_and_one_goes_up(server, window, site):
    window.show("w1", site + "/")
    window.titled("w1", "Live one")
    view = View(window, "w1")
    view.click("download")
    told = view.wait("the download", lambda m: isinstance(m, dict) and m["t"] == "download")
    assert told == {"t": "download", "name": "live.bin", "ok": True}
    assert os.path.getsize(os.path.join(server.home, "downloads", "live.bin")) == 5000
    view.click("file")
    ask = view.wait("the page asks for a file", lambda m: isinstance(m, dict) and m["t"] == "ask")
    sent = server.request("POST", f"/api/browser/chrome/files?v=w1&key={ask['key']}", files={"file": ("caf\u00e9 1.txt", b"hello")},
                          headers={"X-Fused-Window": window.token})
    assert sent.status_code == 200, sent.text
    window.titled("w1", "file:caf\u00e9 1.txt:5")


def test_the_apps_own_page_is_refused(server, window):
    window.show("w1", server.origin + "/api/config")
    told = window.wait("the refusal", lambda e: e["type"] == "fail")
    assert "own pages" in told["text"]


def test_two_profiles_keep_their_cookies_apart_and_one_is_cleared(server, window, site):
    other = server.request("POST", "/api/browser/profiles", json={"name": "Second"}).json()["id"]
    window.show("w1", site + "/cookie?first")
    window.titled("w1", "cookie:who=first")
    window.show("w2", site + "/cookie", other)
    window.titled("w2", "cookie:")
    window.shut("w2")
    window.show("w3", site + "/cookie?second", other)
    window.titled("w3", "cookie:who=second")
    window.show("w4", site + "/cookie")
    window.titled("w4", "cookie:who=first")
    assert len({server.chrome(p)["pid"] for p in server.running()}) == 2
    # "Clear site data": that Chrome quits and its files go, held open or not.
    window.shut("w3")
    pids = family(server.chrome(other)["pid"])
    cleared = server.request("POST", f"/api/browser/profiles/{other}/reset-store")
    assert cleared.status_code == 200, cleared.text
    assert not os.path.exists(server.store(other))
    until("its Chrome is gone", lambda: not left_of(pids), 10)
    window.show("w5", site + "/cookie", other)
    window.titled("w5", "cookie:")


# ---- starting and stopping ----------------------------------------------------------------------

@pytest.fixture
def servers(tmp_path):
    made: list[Server] = []

    def start() -> Server:
        made.append(Server(tmp_path))
        return made[-1]

    yield start
    for s in made:
        s.clean()
        print(s.tail())


def test_a_stop_leaves_no_chrome_and_a_start_has_the_sign_ins(servers, site):
    one = servers()
    w = one.window()
    w.show("w1", site + "/cookie?kept")
    w.titled("w1", "cookie:who=kept")
    profile = one.running()[0]
    chrome = family(one.chrome(profile)["pid"])
    assert len(chrome) > 1 and not one.lock_free()
    # A second Fused Render on this home leaves the first one's stores alone.
    two = servers()
    assert two.get("/api/config")["browser_tabs_host"] is None
    two.stop()
    one.stop()
    until("every Chrome process gone", lambda: not left_of(chrome), 10)
    assert one.running() == [] and one.lock_free()
    three = servers()
    w = three.window()
    w.show("w1", site + "/cookie")
    w.titled("w1", "cookie:who=kept")


def test_chrome_dying_is_told_and_reload_brings_the_page_back(servers, site):
    s = servers()
    w = s.window()
    w.show("w1", site + "/")
    w.titled("w1", "Live one")
    old = s.chrome(s.running()[0])["pid"]
    _platform.kill_tree(old)
    w.wait("the crash", lambda e: e["type"] == "crash")
    w.send(op="nav", id="w1", do="reload")
    w.titled("w1", "Live one")
    assert s.chrome(s.running()[0])["pid"] != old


def test_a_killed_servers_chrome_is_taken_over(servers, site):
    one = servers()
    w = one.window()
    w.show("w1", site + "/")
    w.titled("w1", "Live one")
    profile = one.running()[0]
    chrome = family(one.chrome(profile)["pid"])
    one.die()
    assert one.lock_free()
    two = servers()
    w = two.window()
    w.show("w1", site + "/")
    w.titled("w1", "Live one")
    until("the old Chrome gone", lambda: not left_of(chrome), 10)
    two.stop()
    assert two.running() == [] and two.lock_free()
