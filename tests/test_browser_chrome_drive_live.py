"""Claude's side of Chrome-backed tabs (SPEC §58 BT-39, D1813) FOR REAL: the
chat's tool route, listening and a page's camera question, on this machine's
Chrome, over the harness of `test_browser_chrome_live` (and skipped with it).

Not a real recogniser: the server's is a stand-in that writes a line when the
sound it is given is loud, so what is proved is everything up to it (the tap in
the page, the pull, the person's PCM on the window's socket, the transcript).
The camera is Chrome's fake one."""
from __future__ import annotations

import http.server
import threading
import time

import pytest

live = pytest.importorskip("test_browser_chrome_live")

pytestmark = live.pytestmark

SERVER = """
import os
os.environ["FUSED_RENDER_BROWSER_FAKE_MEDIA"] = "1"
from fused_render import browser_listen as bl
class Loud:
    # Each side its own words: a "You" line saying what "Others" just said is the
    # speakers heard by the microphone, and is dropped (`browser_listen._echo`).
    words = ["a steady tone from the page", "my own voice"]
    problem = staticmethod(lambda: None)
    def __init__(self, on_segment, on_state, locale=None):
        self.on_segment, self.on_state, self.at, self.said = on_segment, on_state, 0.0, False
        self.text = Loud.words.pop(0)   # the tab's recogniser is made first
    def start(self): self.on_state("ready", None)
    def write(self, pcm):
        self.at += len(pcm) / 32000
        if not self.said and bl.rms(pcm) > 0.05:
            self.said = True
            self.on_segment(max(0.0, self.at - 0.2), self.at, self.text, True)
    def close(self): pass
    kill = close
bl.FACTORIES["recognizer"] = Loud
""" + live.SERVER

PAGE = b"""<!doctype html><title>Drive me</title>
<button onclick="document.title='pressed:'+event.isTrusted">Press</button><input placeholder="Name" oninput="document.title='name:'+this.value">
<input type="password" placeholder="Secret"><a href="/next">Next</a>
<button onclick="const c=window.c=new AudioContext(),o=c.createOscillator();c.onerror=()=>window.cerr=1;o.connect(c.destination);o.start();document.title='playing'">Play</button>
<button onclick="navigator.mediaDevices.getUserMedia({audio:true,video:true}).then(s=>document.title='got '+s.getTracks().length,e=>document.title=e.name)">Camera</button>
"""


class _Site(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        body = b"<!doctype html><title>Next page</title>next" if self.path.startswith("/next") else PAGE
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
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


@pytest.fixture(scope="module")
def server(tmp_path_factory):
    with pytest.MonkeyPatch.context() as m:
        m.setattr(live, "SERVER", SERVER)
        s = live.Server(tmp_path_factory.mktemp("drive"))
    yield s
    s.clean()


@pytest.fixture
def window(server):
    w = server.window()
    yield w
    w.close()
    print(server.tail())


# A view id is never used twice, as the shell makes them: a chat is bound by it.

def drive(server, op, chat="live", **args) -> dict:
    return server.request("POST", "/api/browser/drive", json={"op": op, "chat": chat, **args}).json()


def ref(snapshot: dict, text: str) -> str:
    return next(line.split()[0] for line in snapshot["elements"] if text in line)


def test_a_chat_opens_reads_clicks_types_and_looks(server, window, site):
    caps = server.get("/api/config")["browser_caps"]
    assert caps == {"drive": True, "listen": True, "perm": True, "media": True, "share": False}
    got: list = []
    t = threading.Thread(target=lambda: got.append(drive(server, "open", url=site + "/")))
    t.start()
    asked = window.wait("the chat's own tab is asked for", lambda e: e["type"] == "open")
    window.show("w1", asked["url"])
    t.join(60)
    page = got[0]
    assert (page.get("title"), page.get("tab")) == ("Drive me", "new"), page
    window.wait("the driven mark", lambda e: e["type"] == "drive" and e["on"])
    assert drive(server, "click", ref=ref(page, "Press"))["title"] == "pressed:true"
    assert drive(server, "type", ref=ref(page, "Name"), text="ad\u00e9")["title"] == "name:ad\u00e9"
    assert "password" in drive(server, "type", ref=ref(page, "Secret"), text="x")["error"]
    shot = drive(server, "screenshot")
    assert shot["image"].startswith("/9j/") and "800" in shot["image_note"], shot.get("error")
    window.send(op="sync", dpr=1, views=[{**v, "rect": None} for v in window.views])   # off screen now
    assert drive(server, "click", text="Press")["title"] == "pressed:true"
    assert drive(server, "click", text="Next")["title"] == "Next page"
    assert drive(server, "back")["url"] == site + "/"
    window.shut("w1")
    live.until("its tab is gone", lambda: "gone" in drive(server, "read").get("error", ""))


def _sound_facts(server, window) -> str:
    """What a machine where nothing was heard says of its sound: the
    transcript, the live view's numbers and the page's audio clocks."""
    view = live.View(window, "w2")

    def ask(js):
        view.send(t="eval", n=1, js=js, main=True)
        return view.wait("the page's answer", lambda m: isinstance(m, dict) and m["t"] == "reply")["r"]

    ask("navigator.mediaDevices.enumerateDevices().then(d=>window.dev=d.map(x=>x.kind).join());"
        "window.c2=new AudioContext({sinkId:{type:'none'}});window.t0=[c.currentTime,c2.currentTime];1")
    time.sleep(1.5)
    page = ask("JSON.stringify({playing:[c.state,t0[0],c.currentTime,c.sampleRate,c.baseLatency,window.cerr],none:[c2.state,t0[1],c2.currentTime],dev:window.dev})")
    said = server.request("POST", "/api/browser/listen", json={"op": "transcript", "chat": "ear"}).json()
    while not window.got.empty():
        window.seen.append(window.got.get())
    pics = [e for e in window.seen if isinstance(e, dict) and e.get("type") in ("listen-live", "listen")]
    return "\n".join(map(str, ("transcript:", said, "live:", pics[-2:], "page:", page)))


def test_both_sides_of_a_call_are_heard_until_stop(server, window, site):
    window.show("w2", site + "/")
    window.titled("w2", "Drive me")
    assert drive(server, "click", chat="ear", text="Play")["title"] == "playing"
    window.send(op="listen", id="w2", on=True)
    window.wait("the shell is asked for the microphone", lambda e: e["type"] == "mic" and e["on"])
    window.send(op="mic", on=True)
    loud = (b"\x00\x40" * 40 + b"\x00\xc0" * 40) * 20

    def lines(mic=True) -> set:
        if mic:
            window.ws.send(loud)
        said = server.request("POST", "/api/browser/listen", json={"op": "transcript", "chat": "ear"}).json()
        return {row["who"] for row in said.get("lines", [])}

    try:
        # The tab first: the order in which one side could be taken for the other's echo.
        live.until("the tab's side", lambda: "Others" in lines(mic=False))
        live.until("both sides", lambda: lines() >= {"Others", "You"})
    except AssertionError as e:
        raise AssertionError(f"{e}\n{_sound_facts(server, window)}") from None
    window.send(op="listen", id="w2", on=False)
    window.wait("the microphone is let go", lambda e: e["type"] == "mic" and not e["on"])
    said = server.request("POST", "/api/browser/listen", json={"op": "transcript", "chat": "ear"}).json()
    assert "Listening is off" in said["error"]


def test_a_page_has_the_camera_only_after_a_yes(server, window, site):
    window.show("w3", site + "/next")
    window.titled("w3", "Next page")
    second = drive(server, "open", chat="cam", url=site + "/")   # a second document
    assert second.get("title") == "Drive me", second
    view = live.View(window, "w3")
    drive(server, "click", chat="cam", text="Camera", accept=True)

    def ask(m) -> bool:
        return isinstance(m, dict) and m["t"] == "ask"

    question = view.wait("the question", ask)
    assert question["kind"] == "permission" and "camera and microphone" in question["title"]
    time.sleep(0.5)
    waiting = drive(server, "read", chat="cam")   # the page waits
    assert waiting.get("title") == "Drive me", waiting
    view.send(t="answer", key=question["key"], ok=True)
    seen: set = set()

    def told(e) -> bool:   # the mark and the title come in either order
        seen.add(e["type"] if e["type"] != "state" else e["title"])
        return {"capture", "got 2"} <= seen

    window.wait("the camera on, and its mark", told)
    live.until("the mark is right", lambda: [e for e in window.seen if isinstance(e, dict) and e["type"] == "capture"][-1]["camera"])
