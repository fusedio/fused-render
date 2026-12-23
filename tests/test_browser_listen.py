"""Claude listens to a browser tab's call (D1781, SPEC BT-26): the switch,
the transcript the chat reads, its privacy rules, and the listen tools on the
per-run permission server.

No AppKit, no microphone, no recogniser: a stub recogniser and stub sources
stand in (`browser_listen.FACTORIES`). The real engine path (the in-page
capture on a WebRTC page, playback untouched) is the native harness's.
"""
import json
import os
import sys
import time

import pytest

from fused_render import browser_listen as bl
from fused_render import browser_policy as bp


class _Rec:
    """A recogniser that is ready at once and says what the test tells it."""

    made: list = []

    def __init__(self, on_segment, on_state):
        self.on_segment, self.on_state = on_segment, on_state
        self.bytes = 0
        self.closed = False
        _Rec.made.append(self)

    @staticmethod
    def problem():
        return None

    def start(self):
        self.on_state("ready", None)

    def write(self, pcm):
        self.bytes += len(pcm)

    def close(self):
        self.closed = True

    def kill(self):
        self.killed = self.closed = True


class _Src:
    made: list = []

    def __init__(self, *args):
        # The tab's source: (owner, vid, site, feed, left, info); the mic's: (feed,).
        self.feed = args[3] if len(args) > 3 else args[0]
        self.info = args[5] if len(args) > 5 else None
        self.started = self.stopped = False
        _Src.made.append(self)

    def start(self):
        self.started = True

    def stop(self):
        self.stopped = True


class _Owner:
    enabled = True

    def __init__(self, url="https://meet.google.com/abc-defg-hij"):
        self.url = url
        self._views = {"w1": type("E", (), {"profile": None})()}
        self.emitted = []

    def view_state(self, vid):
        return {"url": self.url, "chat": None} if vid in self._views else None

    def has_view(self, vid):
        return vid in self._views

    def _emit(self, event):
        self.emitted.append(event)
        return True


@pytest.fixture
def listen(monkeypatch, tmp_path):
    _Rec.made.clear()
    _Src.made.clear()
    monkeypatch.setattr(bl, "FACTORIES", {"recognizer": _Rec, "tab": _Src, "mic": _Src})
    monkeypatch.setattr(bl, "enabled", lambda: True)
    monkeypatch.setattr(bl, "END_SPAWN", lambda fn: fn())
    monkeypatch.setattr(bl.Session, "_file_path", lambda self: str(tmp_path / "calls" / ("call-%s.md" % self.site)))
    bl._SESSIONS.clear()
    yield tmp_path
    bl._SESSIONS.clear()


def test_off_by_default_and_nothing_starts_while_the_preference_is_off(monkeypatch):
    from fused_render.shell import prefs

    # The one Browser switch carries listening (D1801).
    monkeypatch.setattr(prefs, "read_prefs", lambda: {})
    assert prefs.browser_listen_enabled() is False
    assert bl.enabled() is False
    monkeypatch.setattr(bl, "FACTORIES", {"recognizer": _Rec, "tab": _Src, "mic": _Src})
    out = bl.start(_Owner(), "w1")
    assert out == {"error": bl.NOT_ENABLED} and not bl._SESSIONS
    monkeypatch.setattr(prefs, "read_prefs", lambda: {"browser_enabled": True})
    assert bl.enabled() is True
    monkeypatch.setattr(prefs, "read_prefs", lambda: {"browser_enabled": False})
    assert bl.enabled() is False


def test_the_transcript_is_refused_while_the_switch_is_off(listen):
    owner = _Owner()
    assert bl.transcript(owner, "w1") == {"error": bl.OFF_NOTE}
    bl.start(owner, "w1")
    bl.stop(owner, "w1")
    assert bl.transcript(owner, "w1") == {"error": bl.OFF_NOTE}


def test_a_page_with_no_web_address_cannot_listen(listen):
    assert bl.start(_Owner("about:blank"), "w1") == {"error": bl.NO_PAGE}
    assert bl.start(_Owner(), "gone") == {"error": bl.NO_TAB}


def test_tab_and_microphone_lines_reach_the_transcript_and_the_file(listen):
    owner = _Owner()
    seen = []
    unsubscribe = bl.subscribe(seen.append)
    try:
        out = bl.start(owner, "w1")
        assert out["state"] == bl.LISTENING and out["site"] == "meet.google.com"
        tab_rec, mic_rec = _Rec.made
        tab_src, mic_src = _Src.made
        assert tab_src.started and mic_src.started
        tab_src.feed(b"\x00\x01" * 1600)
        mic_src.feed(b"\x00\x01" * 800)
        assert tab_rec.bytes == 3200 and mic_rec.bytes == 1600   # each source to its own recogniser
        tab_rec.on_segment(0.5, 1.2, "can you send the", False)
        got = bl.transcript(owner, "w1")
        assert got["lines"] == [] and got["hearing_now"][0]["text"] == "can you send the"
        tab_rec.on_segment(0.5, 2.0, "Can you send the report by Friday?", True)
        mic_rec.on_segment(2.5, 3.0, "Sure, I will.", True)
        got = bl.transcript(owner, "w1")
        assert [(s["who"], s["text"]) for s in got["lines"]] == [
            ("Others", "Can you send the report by Friday?"), ("You", "Sure, I will.")]
        assert got["hearing_now"] == [] and got["next_since"] == 2
        assert bl.transcript(owner, "w1", since=1)["lines"][0]["text"] == "Sure, I will."
        text = open(bl.session_of(owner, "w1").file, encoding="utf-8").read()
        assert text.startswith("# Call on meet.google.com")
        assert "**Others:** Can you send the report by Friday?" in text and "**You:** Sure, I will." in text
        assert any(e["type"] == "segment" and e["segment"]["final"] for e in seen)
    finally:
        unsubscribe()


def test_stopping_closes_the_sources_and_recognisers_and_their_last_lines_land(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    tab_rec = _Rec.made[0]

    # The recogniser finalizes after its input closed: the line goes to the
    # person's file, never to the model (the switch is off).
    def last(timeout):
        assert tab_rec.closed and bl.transcript(owner, "w1") == {"error": bl.OFF_NOTE}
        tab_rec.on_segment(0.0, 1.0, "last words", True)
        tab_rec.on_segment(0.0, 1.0, "half a wor", False)

    tab_rec.wait = last
    assert bl.stop(owner, "w1") is True
    assert all(s.stopped for s in _Src.made) and all(r.closed for r in _Rec.made)
    tab_rec.on_segment(1.0, 2.0, "after the end", True)   # the end is complete: too late (D1811)
    assert bl.transcript(owner, "w1") == {"error": bl.OFF_NOTE}
    files = list((listen / "calls").glob("*.md"))
    assert files and "last words" in files[0].read_text() and "half a wor" not in files[0].read_text()
    assert "after the end" not in files[0].read_text()
    assert bl.stop(owner, "w1") is False


def test_closing_the_tab_turns_listening_off(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    bl.view_closed(owner, "w1")
    assert bl.session_of(owner, "w1") is None


def test_the_speakers_heard_by_the_microphone_are_not_you(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    tab_rec, mic_rec = _Rec.made
    tab_rec.on_segment(1.0, 3.0, "The quarterly numbers look good.", True)
    mic_rec.on_segment(1.3, 3.2, "the quarterly numbers look good", True)
    mic_rec.on_segment(4.0, 5.0, "Thanks, that helps.", True)
    whos = [(s["who"], s["text"]) for s in bl.transcript(owner, "w1")["lines"]]
    assert whos == [("Others", "The quarterly numbers look good."), ("You", "Thanks, that helps.")]


def test_text_from_the_call_is_cleaned_and_capped(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    rec = _Rec.made[0]
    rec.on_segment(0, 1, "hi\u202e there\x07", True)
    assert bl.transcript(owner, "w1")["lines"][0]["text"] == "hi there"
    for i in range(400):
        rec.on_segment(i, i + 1, "x" * 100, True)
    got = bl.transcript(owner, "w1")
    assert sum(len(s["text"]) for s in got["lines"]) <= bl.MAX_ANSWER_CHARS and "cut" in got


def test_no_speech_engine_is_an_error_line_with_the_fix(listen, monkeypatch):
    class _NoRec(_Rec):
        @staticmethod
        def problem():
            return "Transcribing on this Mac needs macOS 26 on Apple silicon."

    monkeypatch.setitem(bl.FACTORIES, "recognizer", _NoRec)
    out = bl.start(_Owner(), "w1")
    assert out["state"] == bl.ERROR and "macOS 26" in out["detail"]


def test_a_notice_to_the_others_is_one_named_hook_that_does_nothing(listen, monkeypatch):
    calls = []
    monkeypatch.setattr(bl, "tell_others_on_call", lambda s: calls.append(s.site))
    bl.start(_Owner(), "w1")
    assert calls == ["meet.google.com"]


def test_the_transcript_file_lives_beside_the_profiles_site_files(monkeypatch, tmp_path):
    from fused_render.shell import browser_profiles

    monkeypatch.setattr(browser_profiles, "enabled", lambda: True)
    monkeypatch.setattr(browser_profiles, "resolve", lambda pid: {"path": str(tmp_path / "browser" / "Work")})
    s = bl.Session(_Owner(), "w1", "https://meet.google.com/x", "bp_000000000000", "person")
    path = s._file_path()
    assert path.startswith(str(tmp_path / "browser" / "Work" / "calls"))
    assert path.endswith("-meet.google.com.md")


# ---- the bar's switch and its event --------------------------------------------------------


def test_the_listen_message_and_event_are_checked():
    assert bp.parse_message(json.dumps({"op": "listen", "id": "w1", "on": True})) == {"op": "listen", "id": "w1", "on": True}
    assert bp.parse_message(json.dumps({"op": "listen", "id": "w1", "on": "yes"}))["on"] is False
    assert bp.parse_message(json.dumps({"op": "listen", "id": "../x", "on": True})) is None
    e = bp.listen_event("w1", "listening", None, "meet.google.com")
    assert e == {"type": "listen", "id": "w1", "state": "listening", "detail": None, "site": "meet.google.com"}
    assert bp.listen_event("w1", "bogus")["state"] == "off"


# ---- the chat's tools ---------------------------------------------------------------------


def test_the_tool_needs_the_preference(monkeypatch):
    monkeypatch.setattr(bl, "enabled", lambda: False)
    with pytest.raises(bl.Refused) as exc:
        bl.tool({"op": "transcript"}, main=lambda fn: fn())
    assert exc.value.status == 403
    with pytest.raises(bl.Refused):
        bl.tool({"op": "speak"}, main=lambda fn: fn())


def test_the_tool_reads_only_a_listening_tab(listen, monkeypatch):
    owner = _Owner()
    tab = type("T", (), {"owner": owner, "vid": "w1"})()
    monkeypatch.setattr(bl, "_candidate_tabs", lambda main, chat: [tab])
    with pytest.raises(bl.Refused) as exc:
        bl.tool({"op": "transcript"}, main=lambda fn: fn())
    assert exc.value.status == 409 and "Listen" in str(exc.value)
    from fused_render import browser_drive as drive

    monkeypatch.setattr(drive, "_bind", lambda chat, t: None)
    out = bl.tool({"op": "on", "chat": "sess-1"}, main=lambda fn: fn())
    assert out["listening"] is True and "browser_transcript" in out["note"]
    _Rec.made[0].on_segment(0, 1, "hello", True)
    assert bl.tool({"op": "transcript"}, main=lambda fn: fn())["lines"][0]["text"] == "hello"
    assert bl.tool({"op": "off"}, main=lambda fn: fn())["listening"] is False
    with pytest.raises(bl.Refused):
        bl.tool({"op": "transcript"}, main=lambda fn: fn())


def _ps_server(tmp_path, env):
    from test_claude_terminal_tools import _server

    return _server(tmp_path, env)


def test_listen_tools_are_offered_only_with_their_stamp(tmp_path):
    from test_browser_drive import _Stub
    from test_claude_terminal_tools import _call

    stub = _Stub(body={"listening": True, "lines": []})
    s = _ps_server(tmp_path, {"FUSED_RENDER_BROWSER_ORIGIN": stub.origin, "FUSED_RENDER_BROWSER_LISTEN": "",
                              "FUSED_RENDER_BROWSER_CHAT": "sess-1"})
    try:
        names = [t["name"] for t in s.call("tools/list")["result"]["tools"]]
        assert "browser_listen" not in names and "browser_transcript" not in names
    finally:
        s.close()
    s = _ps_server(tmp_path, {"FUSED_RENDER_BROWSER_ORIGIN": stub.origin, "FUSED_RENDER_BROWSER_LISTEN": "1",
                              "FUSED_RENDER_BROWSER_CHAT": "sess-1"})
    try:
        tools = {t["name"]: t for t in s.call("tools/list")["result"]["tools"]}
        assert "browser_listen" in tools and "browser_transcript" in tools
        assert "never speak" in tools["browser_listen"]["description"]
        # Part of "sit in on this call" (D1786): one short line, the live view, words over screenshots.
        assert "join" in tools["browser_listen"]["description"] and "one short line" in tools["browser_listen"]["description"]
        assert "not from screenshots" in tools["browser_transcript"]["description"]
        _call(s, "browser_transcript", {"since": 3})
        assert stub.requests[-1][0] == "/api/browser/listen"
        assert stub.requests[-1][2] == {"op": "transcript", "since": 3, "chat": "sess-1"}
        _call(s, "browser_listen", {"on": False})
        assert stub.requests[-1][2] == {"op": "off", "chat": "sess-1"}
    finally:
        s.close()
        stub.close()


def test_only_the_transcript_is_pre_allowed_and_only_with_the_preference(monkeypatch, tmp_path):
    from test_browser_drive import _agent
    from test_claude_app_state import _spawn

    agent = _agent()
    monkeypatch.setattr(agent, "_browser_tools_supported", lambda: True)
    for on in (False, True):
        monkeypatch.setattr(agent, "_listen_tools_supported", lambda on=on: on)
        target = tmp_path / ("notes-%s" % on)
        target.mkdir()
        argv, _ = _spawn(agent, monkeypatch, target)
        allowed = argv[argv.index("--allowed-tools") + 1] if "--allowed-tools" in argv else ""
        assert ("mcp__fused_render__browser_transcript" in allowed) is on
        assert "browser_listen" not in allowed
        prompt = argv[argv.index("--append-system-prompt") + 1]
        assert ("browser_listen" in prompt) is on
        assert ("one short line" in prompt and "screenshot only when they ask" in prompt) is on


@pytest.mark.skipif(sys.platform != "darwin", reason="AVFoundation")
def test_a_microphone_buffer_becomes_16k_mono_16_bit():
    import math

    import AVFoundation as av

    src = av.AVAudioFormat.alloc().initStandardFormatWithSampleRate_channels_(48000.0, 1)
    dst = av.AVAudioFormat.alloc().initWithCommonFormat_sampleRate_channels_interleaved_(
        av.AVAudioPCMFormatInt16, 16000.0, 1, True)
    conv = av.AVAudioConverter.alloc().initFromFormat_toFormat_(src, dst)
    buf = av.AVAudioPCMBuffer.alloc().initWithPCMFormat_frameCapacity_(src, 4800)
    buf.setFrameLength_(4800)
    ch = buf.floatChannelData()[0]
    for i in range(4800):
        ch[i] = 0.5 * math.sin(2 * math.pi * 440 * i / 48000)
    pcm = bl.convert_buffer(conv, buf, src, dst)
    assert 2400 <= len(pcm) <= 3300            # ~1600 frames of 2 bytes, less the resampler's priming
    import struct

    vals = struct.unpack("<%dh" % (len(pcm) // 2), pcm)
    assert max(vals) > 10000                   # the tone came through at about half scale


def test_privacy_nothing_is_logged_or_written_but_final_text(listen, caplog):
    owner = _Owner()
    with caplog.at_level("DEBUG"):
        bl.start(owner, "w1")
        rec = _Rec.made[0]
        _Src.made[0].feed(b"\x11\x22" * 4000)
        rec.on_segment(0, 1, "secret plan", True)
        bl.stop(owner, "w1")
    assert "secret plan" not in caplog.text and "\x11\x22" not in caplog.text
    written = [p for p in listen.rglob("*") if p.is_file()]
    assert len(written) == 1 and written[0].suffix == ".md"
    assert os.path.getsize(written[0]) < 200
    assert time.time() > 0


def test_the_apple_recogniser_speaks_the_helpers_listen_protocol(tmp_path, monkeypatch):
    """A stand-in `fused-apple-ai listen` (same frames as helper/main.swift):
    PCM in on stdin, ready / segment / done out; closing the input finalizes."""
    import threading

    from fused_render.ai.apple import host

    fake = tmp_path / "fake-helper"
    fake.write_text(
        "#!%s\n"
        "import json, sys\n"
        "assert sys.argv[1] == 'listen' and json.loads(sys.argv[2]) == {'locale': 'en-US'}\n"
        "out = lambda o: (sys.stdout.write(json.dumps(o) + '\\n'), sys.stdout.flush())\n"
        "out({'type': 'ready', 'locale': 'en-US'})\n"
        "n = 0\n"
        "while True:\n"
        "    b = sys.stdin.buffer.read(3200)\n"
        "    if not b: break\n"
        "    n += len(b)\n"
        "    out({'type': 'segment', 'start': 0, 'end': n / 32000, 'text': 'hello wor', 'final': False})\n"
        "out({'type': 'segment', 'start': 0, 'end': n / 32000, 'text': 'hello world', 'final': True})\n"
        "out({'type': 'done', 'ok': True})\n" % sys.executable)
    fake.chmod(0o755)
    monkeypatch.setattr(host, "_binary", lambda: str(fake))
    segs, states, done = [], [], threading.Event()

    def on_state(st, detail):
        states.append(st)
        if st == "done":
            done.set()

    rec = bl.AppleRecognizer(lambda s, e, t, f: segs.append((t, f)), on_state, locale="en-US")
    rec.start()
    rec.write(b"\x00" * 6400)
    rec.close()
    assert done.wait(10)
    assert states[0] == "ready" and states[-1] == "done"
    assert segs[-1] == ("hello world", True) and ("hello wor", False) in segs


def test_a_failed_microphone_recogniser_leaves_the_call_side_listening(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    tab_rec, mic_rec = _Rec.made
    mic_rec.on_state("error", None)
    snap = bl.session_of(owner, "w1").snapshot()
    assert snap["state"] == bl.LISTENING and "Your microphone is off" in snap["detail"] and _Src.made[1].stopped
    tab_rec.on_state("error", None)
    snap = bl.session_of(owner, "w1").snapshot()
    assert snap["state"] == bl.ERROR and "Turn Listen off and on" in snap["detail"]


def test_a_helper_that_dies_without_a_word_is_an_error(tmp_path, monkeypatch):
    import threading

    from fused_render.ai.apple import host

    fake = tmp_path / "dying-helper"
    fake.write_text("#!/bin/sh\nexit 9\n")
    fake.chmod(0o755)
    monkeypatch.setattr(host, "_binary", lambda: str(fake))
    states, got = [], threading.Event()
    rec = bl.AppleRecognizer(lambda *a: None, lambda st, d: (states.append((st, d)), got.set()))
    rec.start()
    assert got.wait(10) and states == [("error", "The speech engine quit unexpectedly (code 9).")]


@pytest.mark.parametrize("script, says", [
    # Killed with no last word (how macOS ends a refused privacy access).
    ("kill -9 $$", "allow Speech Recognition and the Microphone"),
    # The helper's own last word, by its error type.
    ("""echo '{"type":"done","ok":false,"error":{"type":"model_loading","message":"x"}}'""",
     "still downloading"),
    ("""echo '{"type":"done","ok":false,"error":{"type":"unavailable","message":"the speech model is not supported on this Mac or macOS version"}}'""",
     "The speech model is not supported on this Mac or macOS version."),
    ("""echo '{"type":"done","ok":false,"error":{"type":"ai_error","message":"boom"}}'""",
     "The speech engine failed: boom."),
])
def test_the_cant_listen_line_says_why_the_engine_stopped(tmp_path, monkeypatch, script, says):
    import threading

    from fused_render.ai.apple import host

    fake = tmp_path / "helper"
    fake.write_text("#!/bin/sh\n%s\n" % script)
    fake.chmod(0o755)
    monkeypatch.setattr(host, "_binary", lambda: str(fake))
    got, states = threading.Event(), []
    rec = bl.AppleRecognizer(lambda *a: None, lambda st, d: (states.append((st, d)), got.set()))
    rec.start()
    assert got.wait(10)
    assert states[0][0] == "error" and says in states[0][1]


def test_the_sessions_error_line_carries_the_reason(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    tab_rec, _mic = _Rec.made
    tab_rec.on_state("error", bl.why_stopped("model_loading"))
    snap = bl.session_of(owner, "w1").snapshot()
    assert snap["state"] == bl.ERROR
    assert snap["detail"].startswith("Apple's speech model is still downloading") and "Turn Listen off and on" in snap["detail"]


def test_a_killed_recogniser_reports_no_error(tmp_path, monkeypatch):
    import threading

    from fused_render.ai.apple import host

    fake = tmp_path / "helper"
    fake.write_text("#!/bin/sh\nsleep 30\n")
    fake.chmod(0o755)
    monkeypatch.setattr(host, "_binary", lambda: str(fake))
    states = []
    rec = bl.AppleRecognizer(lambda *a: None, lambda st, d: states.append(st))
    rec.start()
    proc = rec._proc
    rec.kill()
    proc.wait(10)
    time.sleep(0.2)
    assert proc.returncode is not None and states == []


# ---- turning the preference (or Browser tabs) off mid-call (SPEC BT-26) -------


def test_the_preference_going_off_ends_every_session_at_once(listen, monkeypatch):
    on = {"v": True}
    monkeypatch.setattr(bl, "enabled", lambda: on["v"])
    a, b = _Owner(), _Owner("https://zoom.us/j/1")
    bl.start(a, "w1")
    bl.start(b, "w1")
    tab_rec = _Rec.made[0]
    tab_rec.on_segment(0.0, 1.0, "before", True)
    assert bl.stop_if_disabled() == 0 and len(bl._SESSIONS) == 2
    on["v"] = False
    assert bl.stop_if_disabled() == 2
    assert not bl._SESSIONS
    assert all(s.stopped for s in _Src.made)
    assert all(getattr(r, "killed", False) for r in _Rec.made)   # ended, not finalized
    # Nothing more is kept: a last word the helper still prints goes nowhere.
    tab_rec.on_segment(0.0, 2.0, "after the switch", True)
    text = "".join(f.read_text() for f in (listen / "calls").glob("*.md"))
    assert "before" in text and "after the switch" not in text
    assert bl.transcript(a, "w1") == {"error": bl.NOT_ENABLED}


def test_the_transcript_is_refused_and_the_session_ended_when_the_preference_is_off(listen, monkeypatch):
    on = {"v": True}
    monkeypatch.setattr(bl, "enabled", lambda: on["v"])
    owner = _Owner()
    bl.start(owner, "w1")
    _Rec.made[0].on_segment(0.0, 1.0, "said while on", True)
    assert bl.transcript(owner, "w1")["lines"]
    on["v"] = False
    assert bl.transcript(owner, "w1") == {"error": bl.NOT_ENABLED}
    assert bl.session_of(owner, "w1") is None


def test_the_watchdog_ends_listening_when_the_preferences_change_elsewhere(listen, monkeypatch):
    on = {"v": True}
    monkeypatch.setattr(bl, "enabled", lambda: on["v"])
    monkeypatch.setattr(bl, "WATCH_S", 0.05)
    owner = _Owner()
    bl.start(owner, "w1")
    on["v"] = False
    end = time.time() + 3
    while bl._SESSIONS and time.time() < end:
        time.sleep(0.02)
    assert not bl._SESSIONS and _Rec.made[0].killed


@pytest.mark.parametrize("key", ["browser_enabled", "browser_tabs_enabled"])
def test_a_preference_write_turning_browser_off_stops_listening(listen, monkeypatch, tmp_path, key):
    from fastapi.testclient import TestClient

    from fused_render.server import create_app
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(bl, "enabled", lambda: prefs.browser_tabs_enabled() and prefs.browser_listen_enabled())
    monkeypatch.setattr(bl, "WATCH_S", 3600)   # the write itself must stop it
    prefs.write_pref("browser_enabled", True)
    owner = _Owner()
    bl.start(owner, "w1")
    assert bl.session_of(owner, "w1") is not None
    client = TestClient(create_app(start_dir=str(tmp_path)))
    r = client.put("/api/prefs", headers={"X-Fused": "1"}, json={key: False})
    assert r.status_code == 200
    assert bl.session_of(owner, "w1") is None and _Rec.made[0].killed


def test_the_browser_switch_alone_turns_listening_on_and_off(monkeypatch, tmp_path):
    # A PUT carrying only the Browser key reaches the disk and carries Listen (D1801).
    from fastapi.testclient import TestClient

    from fused_render.server import create_app
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    client = TestClient(create_app(start_dir=str(tmp_path)))
    for value in (True, False, True):
        assert client.put("/api/prefs", json={"browser_enabled": value}, headers={"X-Fused": "1"}).status_code == 200
        assert prefs.read_prefs().get("browser_enabled") is value
        assert prefs.browser_listen_enabled() is value and bl.enabled() is value


def test_the_helper_gathers_at_least_4096_frames_per_chunk():
    """SpeechAnalyzer's start(inputSequence:) is reported to fail on macOS
    26.3 with chunks under 4096 frames (Apple forum thread 818005): the
    helper gathers its 100 ms reads before yielding, and flushes at EOF."""
    import re

    src = open(os.path.join(os.path.dirname(bl.__file__), "ai", "apple", "helper", "main.swift"), encoding="utf-8").read()
    body = src[src.index("func listen("):src.index("func argvRequest(")]
    m = re.search(r"let chunkFrames = (\d+)", body)
    assert m and int(m.group(1)) >= 4096
    assert "pending.count >= chunkFrames * 2" in body and "builder.finish()" in body


# ---- the call capture in the page (D1786) ------------------------------------------------


class _DevOwner(_Owner):
    """An owner whose DevTools answers like a page with the capture running."""

    def __init__(self, url="https://meet.google.com/abc-defg-hij", take=None):
        super().__init__(url)
        self.calls = []
        self.take = take or {"pcm": "", "taps": 1, "remote": 1, "els": 0, "ctx": "running", "sending": 1, "sending_live": 1}

    def devtools_batch(self, vid, calls, timeout=10.0):
        self.calls.extend(calls)
        return [{"identifier": "7"} if m == "Page.addScriptToEvaluateOnNewDocument" else {} for m, _ in calls]

    def devtools(self, vid, method, params=None, timeout=10.0):
        self.calls.append((method, params))
        expr = (params or {}).get("expression", "")
        if method == "Runtime.evaluate" and ".take()" in expr:
            return {"result": {"value": dict(self.take)}}
        return {"result": {"value": {}}}


def test_the_capture_runs_in_the_pages_main_world_and_hooks_webrtc():
    js = bl.HOOK_JS
    assert bl.NAME in js and "%NAME%" not in js and bl.NAME.startswith("__fr")
    # every remote WebRTC track, however the page plays it; the element mixer too
    for part in ("RTCPeerConnection", "getReceivers", "getStats", "new Proxy", "captureStream",
                 "shadowRoot", "contentDocument", "enumerable: false", "createMediaStreamDestination"):
        assert part in js, part
    # never the page's own microphone, never an output device
    assert "local.has(t)" in js and "isDevice" in js and "ctx.destination" not in js
    # …and the capture's own context opens no speaker either (D1789)
    assert 'sinkId: {type: "none"}' in js
    # the audio capture is never in an isolated world (only the speaker adapter is, D1787)
    assert "createIsolatedWorld" not in js


def test_the_tab_source_injects_into_the_main_world_and_pulls(monkeypatch):
    monkeypatch.setattr(bl, "_main", lambda fn: fn())
    monkeypatch.setattr(bl, "enabled", lambda: True)
    monkeypatch.setattr(bl, "_PRIMED", {})
    import base64 as b64
    pcm = (b"\x10\x27" * 4096)
    owner = _DevOwner(take={"pcm": b64.b64encode(pcm).decode(), "taps": 2, "remote": 2, "els": 0, "ctx": "running",
                            "sending": 1, "sending_live": 0})
    fed, infos, left = [], [], []
    src = bl.TabSource(owner, "w1", "meet.google.com", fed.append, left.append, infos.append)
    monkeypatch.setattr(bl, "PULL_S", 0.01)
    src.start()
    deadline = time.time() + 3
    while not fed and time.time() < deadline:
        time.sleep(0.02)
    src.stop()
    src._thread.join(2)
    evals = [p.get("expression", "") for m, p in owner.calls if m == "Runtime.evaluate"]
    assert evals[0] == bl.HOOK_JS and ".start()" in evals[1]
    assert all("contextId" not in p for m, p in owner.calls if m == "Runtime.evaluate")   # main world
    assert fed and fed[0] == pcm and infos[0]["taps"] == 2 and not left
    assert any(".stop()" in e for e in evals)
    # the view got the hook at document start, with Page enabled first
    deadline = time.time() + 2
    while not any(m == "Page.addScriptToEvaluateOnNewDocument" for m, _ in owner.calls) and time.time() < deadline:
        time.sleep(0.02)
    methods = [m for m, _ in owner.calls]
    assert methods.index("Page.enable") < methods.index("Page.addScriptToEvaluateOnNewDocument")


def test_the_tab_source_leaves_when_the_page_moves_to_another_site(monkeypatch):
    monkeypatch.setattr(bl, "_main", lambda fn: fn())
    monkeypatch.setattr(bl, "enabled", lambda: False)
    owner = _DevOwner(url="https://example.com/")
    left = []
    src = bl.TabSource(owner, "w1", "meet.google.com", lambda pcm: None, left.append)
    src._run()
    assert left == ["moved"] and not [m for m, _ in owner.calls if m == "Runtime.evaluate"]


def test_priming_is_once_per_view_and_only_while_offered(monkeypatch):
    monkeypatch.setattr(bl, "_PRIMED", {})
    owner = _DevOwner()
    monkeypatch.setattr(bl, "enabled", lambda: False)
    bl.prime(owner, "w1")
    assert bl._PRIMED == {}
    monkeypatch.setattr(bl, "enabled", lambda: True)
    bl.prime(owner, "w1")
    bl.prime(owner, "w1")
    deadline = time.time() + 2
    while bl._PRIMED.get((id(owner), "w1")) is None and time.time() < deadline:
        time.sleep(0.02)
    assert bl._PRIMED[(id(owner), "w1")] == "7"
    assert [m for m, _ in owner.calls].count("Page.addScriptToEvaluateOnNewDocument") == 1
    bl.forget_view(owner, "w1")
    assert bl._PRIMED == {}


def test_levels_meter_and_rms():
    import array
    import math

    tone = array.array("h", (int(3276 * math.sin(i / 5)) for i in range(4096))).tobytes()
    assert 0.06 < bl.rms(tone) < 0.08 and bl.rms(b"\x00" * 800) == 0.0 and bl.rms(b"") == 0.0
    assert bl.meter(0) == 0.0 and bl.meter(0.001) == 0.0 and bl.meter(1.0) == 1.0
    assert 0.3 < bl.meter(0.01) < 0.5


def test_the_two_channels_are_independent_and_the_live_picture_shows_both(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    s = bl.session_of(owner, "w1")
    tab_src, mic_src = _Src.made
    loud = b"\x00\x20" * 2048
    tab_src.feed(loud)
    pic = s.live()
    assert pic["others"] > 0.5 and pic["you"] == 0.0 and pic["heard_others"] and not pic["heard_you"]
    assert s.live()["others"] == 0.0   # loudest since the last look, then reset
    mic_src.feed(loud)
    pic = s.live()
    assert pic["you"] > 0.5 and pic["you_on"] is True
    _Rec.made[0].on_segment(0, 1, "Are we on track?", True)
    _Rec.made[1].on_segment(1, 2, "I think s", False)
    lines = s.live()["lines"]
    assert lines == [{"who": "Others", "text": "Are we on track?", "final": True},
                     {"who": "You", "text": "I think s", "final": False}]


def test_muted_in_the_call_the_microphone_is_not_heard(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    s = bl.session_of(owner, "w1")
    tab_src, mic_src = _Src.made
    mic_rec = _Rec.made[1]
    tab_src.info({"taps": 1, "remote": 1, "els": 0, "ctx": "running", "sending": 1, "sending_live": 0})
    mic_src.feed(b"\x00\x20" * 2048)
    assert mic_rec.bytes == 0 and s.live()["you_muted"] is True and s.live()["you"] == 0.0
    tab_src.feed(b"\x00\x20" * 2048)                     # the others still are
    assert _Rec.made[0].bytes == 4096
    tab_src.info({"taps": 1, "sending": 1, "sending_live": 1})   # unmuted
    mic_src.feed(b"\x00\x20" * 2048)
    assert mic_rec.bytes == 4096
    tab_src.info({"taps": 0, "sending": 0, "sending_live": 0})   # no call: never "muted"
    assert s.you_muted is False


def test_no_microphone_leaves_the_others_and_no_others_leaves_you(listen, monkeypatch):
    class _NoMic(_Src):
        def start(self):
            raise RuntimeError("denied")

    monkeypatch.setitem(bl.FACTORIES, "mic", _NoMic)
    owner = _Owner()
    out = bl.start(owner, "w1")
    s = bl.session_of(owner, "w1")
    assert out["state"] == bl.LISTENING and "microphone" in (s.detail or "") and s.live()["you_on"] is False
    _Src.made[0].feed(b"\x00\x20" * 2048)
    _Rec.made[0].on_segment(0, 1, "Hello from the call", True)
    assert bl.transcript(owner, "w1")["lines"][0]["who"] == "Others"
    bl.stop(owner, "w1")
    monkeypatch.setitem(bl.FACTORIES, "mic", _Src)
    _Rec.made.clear()
    _Src.made.clear()
    bl.start(owner, "w1")
    _Rec.made[1].on_segment(0, 1, "Just me here", True)
    got = bl.transcript(owner, "w1")
    assert [l["who"] for l in got["lines"]] == ["You"] and bl.session_of(owner, "w1").live()["heard_others"] is False


def test_the_live_event_is_checked_and_capped():
    e = bp.listen_live_event("w1", {"others": 3, "you": -1, "heard_others": True, "sources": True, "since": 5,
                                     "lines": [{"who": "Others", "text": "x" * 500, "final": True},
                                               {"who": "Bot", "text": "no"}, "junk"]})
    assert e["type"] == "listen-live" and e["others"] == 1.0 and e["you"] == 0.0 and e["sources"] == 0
    assert e["heard_others"] is True and e["heard_you"] is False and e["you_on"] is True
    assert len(e["lines"]) == 1 and len(e["lines"][0]["text"]) <= 200


def test_words_before_ready_tell_the_bar_it_listens_and_a_late_side_never_regresses_it(listen, monkeypatch):
    class _Late(_Rec):
        def start(self):
            self.on_state("installing", None)

    monkeypatch.setitem(bl.FACTORIES, "recognizer", _Late)
    owner = _Owner()
    states = []
    monkeypatch.setattr(bl.Session, "_tell", lambda self: states.append(self.state))
    bl.start(owner, "w1")
    s = bl.session_of(owner, "w1")
    assert s.state == bl.STARTING and "speech model" in s.detail
    _Rec.made[0].on_segment(0, 1, "hello", False)
    assert s.state == bl.LISTENING and states[-1] == bl.LISTENING   # told, not switched silently
    _Rec.made[1].on_state("installing", None)                        # the mic side still getting ready
    assert s.state == bl.LISTENING


# ---- the call's own captions and the capture's diagnostics (D1787) ------------------------


def test_captions_are_the_transcript_while_the_audio_is_silent(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    s = bl.session_of(owner, "w1")
    tab_src = _Src.made[0]
    tab_src.info({"taps": 4, "remote": 4, "cap": "lines", "caps": [
        {"k": 1, "who": "Ada Lovelace", "text": "Shall we start", "final": False}]})
    pic = s.live()
    assert pic["captions"] == "used" and pic["lines"][-1] == {"who": "Others", "text": "Shall we start", "final": False,
                                                             "speaker": "Ada Lovelace"}
    tab_src.info({"taps": 4, "cap": "lines", "caps": [{"k": 1, "who": "Ada Lovelace", "text": "Shall we start?", "final": True}]})
    got = bl.transcript(owner, "w1")
    assert got["lines"][0]["text"] == "Shall we start?" and got["lines"][0]["speaker"] == "Ada Lovelace"
    assert got["lines"][0]["source"] == "captions" and got["lines"][0]["who"] == "Others" and not got["hearing_now"]
    text = open(s.file, encoding="utf-8").read()
    assert "**Ada Lovelace:** Shall we start?" in text


def test_audio_words_win_and_captions_only_name_the_speaker(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    s = bl.session_of(owner, "w1")
    tab_src = _Src.made[0]
    _Rec.made[0].on_segment(0, 1, "hello all", True)          # the audio gives words
    tab_src.info({"taps": 1, "cap": "lines", "caps": [{"k": 2, "who": "Grace", "text": "hello all", "final": True}]})
    _Rec.made[0].on_segment(1, 2, "next item", True)
    got = bl.transcript(owner, "w1")
    assert [l["text"] for l in got["lines"]] == ["hello all", "next item"]
    assert "source" not in got["lines"][1] and got["lines"][1]["speaker"] == "Grace"
    assert s.live()["captions"] == "lines"


def test_captions_never_reach_a_closed_session_and_junk_is_ignored(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    s = bl.session_of(owner, "w1")
    tab_src = _Src.made[0]
    tab_src.info({"taps": 0, "caps": ["junk", {"text": ""}, {"text": "\u202eok\x00", "final": True}]})
    assert [l["text"] for l in bl.transcript(owner, "w1")["lines"]] == ["ok"]
    bl.stop(owner, "w1")
    s._captions([{"text": "late", "final": True}])
    assert [l["text"] for l in s.segments] == ["ok"]


def test_the_diagnostics_say_sound_arrives_but_the_tap_is_silent():
    state = {"taps": 4, "remote": 4, "els": 0, "ctx": "running", "rate": 16000, "cap": "off", "ek": {"a": 3, "v": 1},
             "tl": [{"way": "clone", "src": "rtc", "rs": "live", "m": 0, "e": 1, "rms": 0.0, "pps": 50, "lv": 0.21, "eps": 0.0012},
                    {"way": "clone", "src": "rtc", "rs": "live", "m": 1, "e": 1, "rms": 0.0, "pps": 0, "lv": None, "eps": None}]}
    assert bl.summary(state) == {"streams": 4, "arriving": True, "captured": False, "way": "clone"}
    line = bl.diag_line(state)
    assert line.startswith("listen: tab taps=4 outs=- using=- remote=4 elements=0 (audio 3, video 1) ctx=running@16000 "
                           "captions=off arriving=yes captured=no | clone/rtc live m0 e1 rms=0.0000 pps=50 lv=0.210 eps=0.001200")
    # Meet's shape: the tracks silent, the page's own output heard (D1786)
    meet = dict(state, outs=1, using="out", tl=state["tl"] + [{"way": "out", "src": "ctx", "rs": "running", "rate": 24000, "rms": 0.37}])
    assert bl.summary(meet) == {"streams": 5, "arriving": True, "captured": True, "way": "out"}
    assert "outs=1 using=out" in bl.diag_line(meet) and bl.diag_line(meet).endswith("; out/ctx running@24000 rms=0.3700")
    assert bl.summary({"taps": 1, "tl": [{"way": "clone", "rms": 0.01}]}) == {
        "streams": 1, "arriving": None, "captured": True, "way": "clone"}
    assert bl.diag_line({}).startswith("listen: tab taps=- outs=- using=- remote=-")


def test_the_tab_info_feeds_the_live_views_details(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    s = bl.session_of(owner, "w1")
    _Src.made[0].info({"taps": 2, "cap": "off", "tl": [{"way": "clone", "rms": 0, "pps": 40}]})
    pic = s.live()
    assert pic["captions"] == "off" and pic["diag"] == {"streams": 2, "arriving": True, "captured": False, "way": "clone",
                                                        "voices": 0}
    e = bp.listen_live_event("w1", pic)
    assert e["captions"] == "off" and e["diag"]["arriving"] is True


def test_the_live_event_checks_captions_diag_and_speaker():
    e = bp.listen_live_event("w1", {"captions": "loud", "diag": {"streams": -3, "arriving": "yes", "captured": 1, "way": 5},
                                     "lines": [{"who": "Others", "text": "hi", "speaker": "x" * 99}]})
    assert e["captions"] == "none" and e["diag"] == {"streams": 0, "arriving": None, "captured": False, "way": "",
                                                     "voices": 0}
    assert len(e["lines"][0]["speaker"]) == 60


def test_the_captions_reader_is_a_per_site_table_and_never_clicks():
    assert "meet.google.com" in bl.CAPTION_SITES and bl.CAPTION_SITES["meet.google.com"]["region"][0].startswith('[role="region"]')
    js = bl.build_hook({"localhost": {"region": ["#cc"], "you": ["You"]}})
    assert '"localhost"' in js and "MutationObserver" in js and bl.NAME in js
    assert ".click(" not in bl.HOOK_JS and "dispatchEvent" not in bl.HOOK_JS
    # the diagnostics read the receivers' own numbers
    for part in ("inbound-rtp", "totalAudioEnergy", "getSynchronizationSources", "createAnalyser", '"srcObject"',
                 "AudioDestinationNode", "AN.prototype.connect = new Proxy", "OfflineAudioContext", "mute.gain.value = 0"):
        assert part in bl.HOOK_JS, part


# ---- who is speaking, from the page (D1787) --------------------------------------------------


def test_the_dominant_speaker_of_a_window():
    tl = [(100.0, ["Ada"]), (102.0, ["Ada", "Grace"]), (103.0, ["Grace"]), (106.0, [])]
    assert bl.dominant(tl, 100.5, 102.5) == "Ada"
    assert bl.dominant(tl, 103.0, 105.5) == "Grace"
    assert bl.dominant(tl, 101.5, 104.5) == "Grace"       # overlap: each counts its own time
    assert bl.dominant(tl, 107.0, 109.0) is None and bl.dominant([], 1, 2) is None


def _spk_session(owner_url="https://meet.google.com/abc-defg-hij"):
    owner = _Owner(owner_url)
    bl.start(owner, "w1")
    return owner, bl.session_of(owner, "w1"), _Src.made[0]


def test_others_lines_carry_the_name_the_page_marked_speaking(listen):
    owner, s, tab_src = _spk_session()
    import time as _t
    t0 = _t.time() - 7.0   # the audio clock started 7 s ago: the lines are in the past
    tab_src.info({"taps": 1, "spk": {"tl": [[t0 + 0.0, ["Sina Kashuk"], ["ring"]], [t0 + 3.0, ["Grace"], ["captions"]],
                                            [t0 + 6.0, [], []]],
                                     "now": ["Grace"], "me": "Akshil", "joined": [], "left": []}})
    s._clock0[bl.WHO_TAB] = t0
    _Rec.made[0].on_segment(0.2, 2.5, "first point", True)
    _Rec.made[0].on_segment(3.2, 5.5, "second point", True)
    lines = bl.transcript(owner, "w1")["lines"]
    assert [(l["speaker"], l["text"]) for l in lines] == [("Sina Kashuk", "first point"), ("Grace", "second point")]
    pic = s.live()
    assert pic["speaking"] == "Grace" and pic["lines"][-1]["speaker"] == "Grace"
    assert bp.listen_live_event("w1", pic)["speaking"] == "Grace"
    assert "**Grace:** second point" in open(s.file, encoding="utf-8").read()


def test_no_one_marked_is_someone_on_a_site_that_tells_and_nothing_elsewhere(listen):
    owner, s, tab_src = _spk_session()
    _Rec.made[0].on_segment(0, 1, "before the page named anyone", True)
    assert "speaker" not in bl.transcript(owner, "w1")["lines"][0]
    tab_src.info({"spk": {"tl": [[1.0, ["Ada"], ["ring"]], [2.0, [], []]], "now": []}})
    _Rec.made[0].on_segment(0, 1, "who said that", True)
    assert bl.transcript(owner, "w1")["lines"][1]["speaker"] == bl.SOMEONE
    bl.stop(owner, "w1")
    _Rec.made.clear()
    _Src.made.clear()
    owner, s, tab_src = _spk_session("https://example.com/call")
    _Rec.made[0].on_segment(0, 1, "plain line", True)
    assert "speaker" not in bl.transcript(owner, "w1")["lines"][0]


def test_joins_and_leaves_are_call_lines_in_the_transcript_not_the_live_view(listen):
    owner, s, tab_src = _spk_session()
    import time as _t
    now = _t.time()
    tab_src.info({"taps": 0, "spk": {"tl": [], "now": [], "me": "", "joined": [[now, "Sina Kashuk"]], "left": [[now + 1, "Bob"]]}})
    lines = bl.transcript(owner, "w1")["lines"]
    assert [(l["who"], l["text"], l["event"]) for l in lines] == [("Call", "Sina Kashuk joined", "joined"), ("Call", "Bob left", "left")]
    assert s.live()["lines"] == []
    assert "_Sina Kashuk joined_" in open(s.file, encoding="utf-8").read()


def test_the_speaker_adapter_runs_in_an_isolated_world_and_is_made_again(monkeypatch):
    class _World(_DevOwner):
        def __init__(self):
            super().__init__()
            self.worlds = 0

        def devtools(self, vid, method, params=None, timeout=10.0):
            self.calls.append((method, params))
            if method == "Page.getFrameTree":
                return {"frameTree": {"frame": {"id": "F1"}}}
            if method == "Page.createIsolatedWorld":
                self.worlds += 1
                return {"executionContextId": 40 + self.worlds}
            if method == "Runtime.evaluate" and (params or {}).get("contextId"):
                if self.worlds == 1 and "__frspk.take" in params["expression"]:
                    raise RuntimeError("Cannot find context")   # a navigation
                return {"result": {"value": {"tl": [], "now": ["Ada"], "me": "", "joined": [], "left": []}}}
            return super().devtools(vid, method, params, timeout)

    owner = _World()
    src = bl.TabSource(owner, "w1", "meet.google.com", lambda pcm: None, lambda why: None)
    assert src._speakers()["now"] == ["Ada"] and owner.worlds == 1
    assert src._speakers() is None and src._spk_ctx is None      # gone: made again, not at once
    src._spk_next = 0
    assert src._speakers()["now"] == ["Ada"] and owner.worlds == 2
    first = [p for m, p in owner.calls if m == "Runtime.evaluate"][0]
    assert first["contextId"] == 41 and "__frspk" in first["expression"] and "data-participant-id" in first["expression"]
    assert bl.TabSource(owner, "w1", "example.com", lambda pcm: None, lambda why: None)._speakers() is None
    for part in ("MutationObserver", "getComputedStyle", "joined", "(you|du"):
        assert part in bl.speaker_js("meet.google.com"), part


# ---- the one end path (D1792/D1794) -------------------------------------------------------------


def _offs(seen):
    return [e for e in seen if e.get("type") == "state" and e.get("state") == "off"]


@pytest.mark.parametrize("end, reason, hard", [
    (lambda o: bl.stop(o, "w1", "off"), "off", False),                                  # Stop / the chat's tool
    (lambda o: bl.view_closed(o, "w1"), "closed", False),                               # the tab closed
    (lambda o: bl.session_of(o, "w1")._left("closed"), "closed", False),                # the page went away
    (lambda o: bl.session_of(o, "w1")._left("moved"), "left the page", False),          # another site
    (lambda o: bl.session_of(o, "w1")._left("call"), "left the call", False),           # not the call page
    (lambda o: bl.session_of(o, "w1")._left("ended"), "call ended", False),             # the call ended on its page
    (lambda o: bl.stop_all("preference off", hard=True), "preference off", True),       # a preference went off
])
def test_every_way_listening_ends_goes_through_one_end_with_the_calls_facts(listen, monkeypatch, end, reason, hard):
    monkeypatch.setattr(bl, "_main", lambda fn: fn())
    owner = _Owner()
    owner.view_state = lambda vid: {"url": owner.url, "chat": "s42"} if vid in owner._views else None
    seen = []
    unsubscribe = bl.subscribe(seen.append)
    try:
        bl.start(owner, "w1")
        _Rec.made[0].on_segment(0.0, 1.0, "Hello there", True)
        end(owner)
        offs = _offs(seen)
        assert len(offs) == 1 and offs[0]["reason"] == reason and offs[0]["hard"] is hard
        assert offs[0]["chat"] == "s42" and offs[0]["lines"] == 1 and offs[0]["file"].endswith(".md")
        assert isinstance(offs[0]["ended"], float)
        assert bl.session_of(owner, "w1") is None
        end_again = bl.stop(owner, "w1")
        assert end_again is False and len(_offs(seen)) == 1                     # once
    finally:
        unsubscribe()


def test_stopping_writes_the_words_still_being_heard_before_the_end(listen):
    owner = _Owner()
    at_end = []

    def on_event(e):
        if e.get("type") == "state" and e.get("state") == "off":
            at_end.append((e, open(e["file"], encoding="utf-8").read()))

    unsubscribe = bl.subscribe(on_event)
    try:
        bl.start(owner, "w1")
        tab_rec, mic_rec = _Rec.made
        tab_rec.on_segment(0.0, 1.0, "First line.", True)
        mic_rec.on_segment(2.0, 3.0, "and the last thing I was say", False)
        bl.stop(owner, "w1")
    finally:
        unsubscribe()
    (ev, text), = at_end
    # The file is complete BEFORE the end is told (the notes read it then).
    assert "**Others:** First line." in text and "**You:** and the last thing I was say" in text
    assert ev["lines"] == 2


def test_after_the_ends_last_lines_no_late_final_or_echo_is_kept(listen):
    owner = _Owner()
    ends = []
    unsubscribe = bl.subscribe(lambda e: ends.append(e) if e.get("state") == "off" and e.get("type") == "state" else None)
    try:
        bl.start(owner, "w1")
        tab_rec, mic_rec = _Rec.made
        tab_rec.on_segment(5.0, 6.0, "The quarterly numbers look good.", True)
        mic_rec.on_segment(5.2, 6.2, "the quarterly numbers look good", False)   # an echo, never final
        tab_rec.on_segment(7.0, 8.0, "and one more thin", False)
        mic_rec.on_segment(1.0, 2.0, "an early word of min", False)              # began before the others' line
        bl.stop(owner, "w1")
        tab_rec.on_segment(7.0, 8.5, "and one more thing", True)                 # too late: already written
    finally:
        unsubscribe()
    text = list((listen / "calls").glob("*.md"))[0].read_text()
    assert text.count("**You:**") == 1 and "the quarterly numbers look good" not in text
    assert "and one more thin" in text and "and one more thing" not in text
    (ev,) = ends
    assert ev["first_t"] < ev["last_t"] and ev["last_t"] - ev["first_t"] >= 6.0       # earliest to latest


def test_the_end_waits_for_the_recognisers_last_lines(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    tab_rec = _Rec.made[0]
    waited = []

    def wait(timeout):
        waited.append(timeout)
        tab_rec.on_segment(0.0, 1.0, "final words from the helper", True)

    tab_rec.wait = wait
    seen = []
    unsubscribe = bl.subscribe(seen.append)
    try:
        bl.stop(owner, "w1")
    finally:
        unsubscribe()
    assert waited and 0 < waited[0] <= bl.FLUSH_S
    assert _offs(seen)[0]["lines"] == 1
    assert "final words from the helper" in list((listen / "calls").glob("*.md"))[0].read_text()


def test_a_preference_off_drops_the_words_being_heard(listen):
    owner = _Owner()
    bl.start(owner, "w1")
    _Rec.made[0].on_segment(0.0, 1.0, "kept", True)
    _Rec.made[1].on_segment(0.0, 1.0, "half a sentence", False)
    bl.stop_all("preference off", hard=True)
    text = list((listen / "calls").glob("*.md"))[0].read_text()
    assert "kept" in text and "half a sentence" not in text


def test_a_preference_going_off_during_the_flush_is_hard(listen, monkeypatch):
    owner = _Owner()
    seen = []
    unsubscribe = bl.subscribe(seen.append)
    try:
        bl.start(owner, "w1")
        _Rec.made[0].on_segment(0.0, 1.0, "kept", True)
        _Rec.made[1].on_segment(0.0, 1.0, "half", False)
        _Rec.made[0].wait = lambda t: monkeypatch.setattr(bl, "enabled", lambda: False)
        bl.stop(owner, "w1")
    finally:
        unsubscribe()
    assert _offs(seen)[0]["hard"] is True
    assert "half" not in list((listen / "calls").glob("*.md"))[0].read_text()


def test_page_left_names_why_the_tab_is_not_the_call_any_more():
    meet = "https://meet.google.com/abc-defg-hij"
    assert bl.page_left(meet, None, "meet.google.com") == "closed"
    assert bl.page_left(meet, "https://example.com/", "meet.google.com") == "moved"
    assert bl.page_left(meet, "about:blank", "meet.google.com") == "moved"
    assert bl.page_left(meet, "https://meet.google.com/", "meet.google.com") == "call"
    assert bl.page_left(meet, "https://meet.google.com/xyz-abcd-efg", "meet.google.com") == "call"
    assert bl.page_left(meet, meet + "?authuser=0", "meet.google.com") is None
    # Not started on a call page, or a site with no call pages: only the site counts.
    assert bl.page_left("https://meet.google.com/", "https://meet.google.com/landing", "meet.google.com") is None
    assert bl.page_left("https://zoom.us/j/1", "https://zoom.us/other", "zoom.us") is None


def test_the_call_ends_on_its_page_only_after_people_were_there_and_audio_stopped():
    p = bl.CallPresence(gone_s=8)
    assert not p.step(0, 0, 0, 0)                     # never saw anyone: a changed layout never ends it
    assert not p.step(1, 3, 1, 1)
    assert not p.step(2, 0, 1, 0)                     # tiles gone but audio still arriving
    assert not p.step(3, 0, 0, 0) and not p.step(10, 0, 0, 0)
    assert p.step(11.5, 0, 0, 0)                      # 8 s empty and silent
    assert not p.step(12, "x", 0, 0)
    assert not p.step(13, 2, 0, 0) and not p.step(14, 0, 0, 0)   # back in a call: the clock restarts


def test_the_adapters_word_that_the_call_ended_stops_listening(listen, monkeypatch):
    owner = _Owner()
    seen = []
    unsubscribe = bl.subscribe(seen.append)
    try:
        bl.start(owner, "w1")
        s = bl.session_of(owner, "w1")
        s._presence = bl.CallPresence(gone_s=0)
        s._on_tab_info({"spk": {"tiles": 2}, "remote": 1, "sending": 1})
        assert bl.session_of(owner, "w1") is s
        s._on_tab_info({"spk": {"tiles": 0}, "remote": 0, "sending": 0})
        assert bl.session_of(owner, "w1") is None and _offs(seen)[0]["reason"] == "call ended"
    finally:
        unsubscribe()


def test_the_speaker_adapter_reports_its_tile_count():
    js = bl.speaker_js("meet.google.com")
    assert "tiles: nTiles" in js and "nTiles = ts.length" in js


def test_the_tab_source_ends_when_the_page_leaves_the_call(monkeypatch):
    monkeypatch.setattr(bl, "_main", lambda fn: fn())
    owner = _DevOwner(url="https://meet.google.com/abc-defg-hij")
    left = []
    src = bl.TabSource(owner, "w1", "meet.google.com", lambda pcm: None, left.append)
    src._start_url = "https://meet.google.com/abc-defg-hij"
    assert src._page_check() is True
    owner.url = "https://meet.google.com/"
    src._page_next = 0
    assert src._page_check() is False and left == ["call"]


# ---- control labels are never names (D1793) ----

@pytest.mark.parametrize("label", ["Mute", "mute", "Unmute", "More options", "mic_off", "more_vert", "Presentation",
                                   "MacBook Pro Microphone (Built-in)", "You", "You (You)", "Pin", "Raise hand",
                                   "Turn off camera", "Default - AirPods", "Leave call", "keep"])
def test_control_labels_are_not_names(label):
    assert bl.is_control_label(label)
    assert bl.clean_speaker_name(label) == ""


@pytest.mark.parametrize("name", ["Surya", "Akshil Thumar", "Dr. Ana López", "Jo", "Surya (You)", "Muted Mike"])
def test_real_names_are_kept(name):
    assert not bl.is_control_label(name)
    assert bl.clean_speaker_name(name) == name


def test_page_scripts_carry_the_filter():
    assert bl.CONTROL_LABEL in json.loads(json.dumps(bl.CONTROL_LABEL))
    js = bl.speaker_js("meet.google.com")
    assert js and "%CTRL%" not in js and "isCtrl" in js
    assert "%CTRL%" not in bl.HOOK_JS


# No DOM harness exists in tests/ for SPEAKER_TEMPLATE, so the tile-with-a-Mute-button case is unproven here.


# ---- voice signatures in a call (D1798, SPEC BT-33) ----------------------------------------


def _voice(*args):
    sys.path.insert(0, os.path.dirname(__file__))
    from test_browser_voices import voice

    return voice(*args)


ADA = [(700, 90), (1200, 110), (2600, 160)]
BO = [(320, 60), (2300, 120), (3100, 170)]


@pytest.fixture
def voices(listen, monkeypatch):
    from fused_render import browser_voices as bv

    state = {"on": True}
    monkeypatch.setattr(bv, "enabled", lambda: state["on"])
    path = str(listen / "calls" / bv.FILE)
    monkeypatch.setattr(bl.Session, "_voices_path", lambda self: path)
    yield state, path
    bv._HOOKS.clear()


def _say(s, tab_src, pcm, text):
    """Feed one line of the others' audio and have the recogniser hear it."""
    start = s._ring_n / bl.RATE
    for i in range(0, len(pcm), 8000):
        tab_src.feed(pcm[i:i + 8000])
    _Rec.made[0].on_segment(start, s._ring_n / bl.RATE, text, True)


def _named_call(names, url="https://meet.google.com/abc-defg-hij"):
    owner, s, tab_src = _spk_session(url)
    if names is not None:
        tab_src.info({"spk": {"tl": [[time.time() - 60, names, ["ring"]]], "now": names, "me": "Akshil"}})
    return owner, s, tab_src


def test_a_named_speaker_is_learnt_and_names_them_later_on_a_page_with_no_names(voices):
    state, path = voices
    owner, s, tab = _named_call(["Ada"])
    _say(s, tab, _voice(110, ADA, 24, 1), "a long answer from Ada")
    assert json.load(open(path))["voices"]["Ada"]["seconds"] >= 20
    assert s.live()["diag"]["voices"] == 1
    assert bp.listen_live_event("w1", s.live())["diag"]["voices"] == 1
    bl.stop(owner, "w1")
    _Rec.made.clear()
    _Src.made.clear()
    owner2, s2, tab2 = _named_call(None, "https://example.com/room")    # no speaker adapter here
    _say(s2, tab2, _voice(116, ADA, 3, 7), "a line")
    _say(s2, tab2, _voice(210, BO, 3, 8), "another line")
    _say(s2, tab2, _voice(214, BO, 3, 9), "more")
    lines = bl.transcript(owner2, "w1")["lines"]
    assert [l.get("speaker") for l in lines] == ["Ada (by voice)", "Speaker 1", "Speaker 1"]
    assert "**Ada (by voice):** a line" in open(s2.file, encoding="utf-8").read()
    assert s2.ended_facts("off", False)["speakers"] == ["Ada"]      # names only, no "Speaker N"


def test_page_and_voice_disagree_the_page_wins_and_teaches_nothing(voices):
    state, path = voices
    owner, s, tab = _named_call(["Ada"])
    _say(s, tab, _voice(110, ADA, 24, 1), "Ada speaks")
    tab.info({"spk": {"tl": [[time.time() - 30, ["Bo"], ["ring"]]], "now": ["Bo"]}})
    _say(s, tab, _voice(114, ADA, 24, 5), "the page says Bo")
    assert bl.transcript(owner, "w1")["lines"][-1]["speaker"] == "Bo"
    assert set(json.load(open(path))["voices"]) == {"Ada"}


def test_overlap_and_the_person_are_never_learnt(voices):
    state, path = voices
    owner, s, tab = _named_call(["Ada", "Bo"])                      # two marked at once: overlap
    _say(s, tab, _voice(110, ADA, 24, 1), "both talk")
    tab.info({"spk": {"tl": [[time.time() - 30, ["Akshil"], ["ring"]]], "now": ["Akshil"], "me": "Akshil"}})
    _say(s, tab, _voice(110, ADA, 24, 2), "the page names the person")
    _Src.made[1].feed(_voice(110, ADA, 24, 3))                      # the microphone: "You"
    assert not os.path.exists(path) and s._voices.known() == 0
    assert all(len(pcm) != 0 for _, _, pcm in s._ring) and s._ring_n == 48 * bl.RATE   # only the others' audio


def test_with_remembering_off_nothing_is_written_and_the_call_forgets_at_its_end(voices):
    state, path = voices
    state["on"] = False
    owner, s, tab = _named_call(["Ada"])
    _say(s, tab, _voice(110, ADA, 24, 1), "Ada speaks")
    assert s.live()["diag"]["voices"] == 1                          # known in this call's memory
    tab.info({"spk": {"tl": [[time.time() - 30, [], []]], "now": []}})
    _say(s, tab, _voice(116, ADA, 3, 7), "unmarked")
    assert bl.transcript(owner, "w1")["lines"][-1]["speaker"] == "Ada (by voice)"
    assert not os.path.exists(path)
    v = s._voices
    bl.stop(owner, "w1")
    assert v.known() == 0 and not s._ring


def test_signatures_never_reach_the_transcript_notes_events_or_logs(voices, caplog):
    from fused_render import browser_voices as bv

    state, path = voices
    seen = []
    unsubscribe = bl.subscribe(seen.append)
    try:
        with caplog.at_level("DEBUG"):
            owner, s, tab = _named_call(["Ada"])
            _say(s, tab, _voice(110, ADA, 24, 1), "Ada speaks")
            tab.info({"spk": {"tl": [[time.time() - 30, [], []]], "now": []}})
            _say(s, tab, _voice(116, ADA, 3, 7), "unmarked")
            pic = s.live()
            facts = s.ended_facts("off", False)
            out = bl.transcript(owner, "w1")
            bl.stop(owner, "w1")
    finally:
        unsubscribe()
    vec = json.load(open(path))["voices"]["Ada"]["vector"]
    needles = ["vector"] + [repr(x) for x in vec[:6] if abs(x) > 1e-3]
    blobs = {"transcript file": open(s.file, encoding="utf-8").read(), "transcript": json.dumps(out),
             "live": json.dumps(pic), "event": json.dumps(bp.listen_live_event("w1", pic)),
             "published": json.dumps(seen, default=str), "facts": json.dumps(facts), "logs": caplog.text,
             "settings list": json.dumps(bv.listing())}
    for where, text in blobs.items():
        assert not [n for n in needles if n in text], where


@pytest.mark.usefixtures("browser_switch_on")
def test_the_voices_switch_alone_is_saved_default_off_and_its_routes(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    from fused_render import browser_voices as bv
    from fused_render.server import create_app
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    client = TestClient(create_app(start_dir=str(tmp_path)))
    H = {"X-Fused": "1"}
    assert client.get("/api/prefs").json()["browser_listen_voices"] == {"enabled": False, "stored": False}
    for value in (True, False, True):
        assert client.put("/api/prefs", json={"browser_listen_voices_enabled": value}, headers=H).status_code == 200
        assert prefs.read_prefs().get("browser_listen_voices_enabled") is value
        assert client.get("/api/prefs").json()["browser_listen_voices"] == {"enabled": value, "stored": False}
    assert client.put("/api/prefs", json={"browser_listen_voices_enabled": "yes"}, headers=H).status_code == 400
    monkeypatch.setattr(bv, "listing", lambda: [{"profile": "bp_a", "profile_name": "P", "name": "Ada", "last": 1, "site": "x"}])
    assert client.get("/api/browser/listen/voices").json() == {"voices": bv.listing()}
    monkeypatch.setattr(bv, "forget_all", lambda: 2)
    monkeypatch.setattr(bv, "forget", lambda p, n: (p, n) == ("bp_a", "Ada"))
    assert client.post("/api/browser/listen/voices/forget", json={}).status_code == 403
    assert client.post("/api/browser/listen/voices/forget", json={}, headers=H).json() == {"forgotten": 2}
    assert client.post("/api/browser/listen/voices/forget", json={"profile": "bp_a", "name": "Ada"},
                       headers=H).json() == {"forgotten": 1}
    assert client.post("/api/browser/listen/voices/forget", json={"profile": "bp_a"}, headers=H).status_code == 400


def test_after_the_call_closes_no_voices_are_made_and_no_audio_is_kept(voices):
    state, path = voices
    owner, s, tab = _named_call(["Ada"])
    bl.stop(owner, "w1")
    s._keep(b"\x01\x00" * 1600)                                     # a feed already under way
    assert not s._ring and s._voices_of() is None and s._voices is None
    assert s._by_voice(0.0, 1.0, "Ada") == "Ada"


from fused_render import browser_drive as _drive  # noqa: E402

_REAL_CHAT_TAB = _drive._chat_tab


def _chats_tabs(monkeypatch, on_screen, listening):
    """Tabs w1 (chat A's), w2 (chat B's) and mail (nobody's); `listening` are heard. -> started, tool(op, chat)"""
    from fused_render import browser_drive as drive

    class _Own:
        def has_view(self, vid):
            return vid in views

        def view_state(self, vid):
            return {"chat": {"w2": "chat-bb"}.get(vid, "")}

    views, owner, started = {"w1", "w2", "mail"}, _Own(), []
    main = lambda fn: fn()  # noqa: E731
    for name in ("_BOUND", "_LOST", "_TAKEN", "_GIVEN"):
        monkeypatch.setattr(drive, name, type(getattr(drive, name))())
    monkeypatch.setattr(drive, "_chat_tab", lambda m, chat: None)
    monkeypatch.setattr(drive, "_find_tab", lambda m: drive._Tab(owner, on_screen, m))
    monkeypatch.setattr(bl, "enabled", lambda: True)
    monkeypatch.setattr(bl, "session_of", lambda o, vid: object() if vid in listening else None)
    monkeypatch.setattr(bl, "transcript", lambda o, vid, since: {"lines": [vid]})
    monkeypatch.setattr(bl, "start", lambda o, vid, by="": started.append(vid) or {"state": bl.LISTENING})
    drive._bind("chat-aa", drive._Tab(owner, "w1", main))
    drive._bind("chat-bb", drive._Tab(owner, "w2", main))
    return views, started, lambda op, chat: bl.tool({"op": op, "chat": chat}, main=main), drive


@pytest.mark.parametrize("how", ["closed", "taken"])
def test_a_chat_that_lost_its_tab_neither_starts_nor_reads(monkeypatch, how):
    views, started, tool, drive = _chats_tabs(monkeypatch, "mail", {"mail", "w2"})
    if how == "closed":
        views.discard("w1")
    else:
        drive._BOUND.pop("chat-aa")
        drive._TAKEN.add("chat-aa")
    for op in ("on", "transcript", "on", "transcript"):      # a retry is refused as the first was
        with pytest.raises(bl.Refused) as exc:
            tool(op, "chat-aa")
        assert exc.value.status == 409 and "tab" in str(exc.value)
    assert started == [] and "chat-aa" in drive._LOST        # still lost: listening never binds it to another
    views.add("new")
    drive._bind("chat-aa", drive._Tab(drive._find_tab(None).owner, "new", lambda fn: fn()))
    assert tool("on", "chat-aa")["listening"] and started == ["new"]


def test_a_chat_never_hears_or_starts_on_another_chats_tab(monkeypatch):
    _views, started, tool, _drive = _chats_tabs(monkeypatch, "w2", {"w2"})
    for chat in ("chat-aa", "chat-cc"):
        with pytest.raises(bl.Refused):
            tool("transcript", chat)
    with pytest.raises(bl.Refused):
        tool("on", "chat-cc")                                # no tab of its own, another's in front
    assert started == [] and tool("transcript", "chat-bb")["lines"] == ["w2"]


def test_a_tab_the_person_switched_on_is_still_read(monkeypatch):
    _views, _started, tool, _drive = _chats_tabs(monkeypatch, "mail", {"mail"})
    assert tool("transcript", "chat-aa")["lines"] == ["mail"] and tool("transcript", "chat-cc")["lines"] == ["mail"]


def test_a_chat_can_always_stop_what_it_started(monkeypatch):
    """Its tab taken since, it may not start or read, but the listening it began is its to end."""
    from types import SimpleNamespace

    views, _started, tool, drive = _chats_tabs(monkeypatch, "mail", set())
    owner, sessions, stopped = drive._BOUND["chat-aa"][0](), {}, []

    def start(o, vid, by=""):
        sessions[(id(o), vid)] = SimpleNamespace(owner=o, vid=vid)
        return {"state": bl.LISTENING}

    monkeypatch.setattr(bl, "_SESSIONS", sessions)
    monkeypatch.setattr(bl, "session_of", lambda o, vid: sessions.get((id(o), vid)))
    monkeypatch.setattr(bl, "start", start)
    monkeypatch.setattr(bl, "stop", lambda o, vid, why: stopped.append(vid) or sessions.pop((id(o), vid)))
    tool("on", "chat-aa")
    drive._BOUND.pop("chat-aa")
    drive._TAKEN.add("chat-aa")
    with pytest.raises(bl.Refused):
        tool("transcript", "chat-aa")
    drive._LOST.add("chat-cc")
    with pytest.raises(bl.Refused):
        tool("off", "chat-cc")                               # not its own, and it lost its tab
    assert tool("off", "chat-aa") == {"listening": False, "state": bl.OFF} and stopped == ["w1"]
    # One the person's ear started is not the chat's, even when the chat asked for it again.
    sessions[(id(owner), "w2")] = SimpleNamespace(owner=owner, vid="w2")
    tool("on", "chat-bb")
    assert getattr(sessions[(id(owner), "w2")], "chat", "") == ""


def test_a_new_chat_on_a_tab_an_earlier_chat_drove_reads_it(monkeypatch):
    """The person opens a new chat on the tab and presses the ear. The tab's address names the new chat from its
    start (`attachWebChat`); the earlier one is still bound to the tab, and both may read it."""
    import sys
    from types import SimpleNamespace

    import fused_render

    views, _started, tool, drive = _chats_tabs(monkeypatch, "w1", {"w1"})
    owner = drive._BOUND["chat-aa"][0]()
    # A stand-in for the native module, which needs PyObjC.
    native = SimpleNamespace(chat_tab=lambda chat: (owner, "w1") if chat == "chat-nn" else None)
    monkeypatch.setitem(sys.modules, "fused_render.browser_views", native)
    monkeypatch.setattr(fused_render, "browser_views", native, raising=False)
    monkeypatch.setattr(drive, "_chat_tab", _REAL_CHAT_TAB)
    assert tool("transcript", "chat-nn")["lines"] == ["w1"] and tool("transcript", "chat-aa")["lines"] == ["w1"]
    with pytest.raises(bl.Refused):
        tool("transcript", "chat-cc")                        # a chat that is not on that tab


def test_a_call_heard_on_another_chats_tab_says_how_to_reach_it(monkeypatch):
    """The person pressed the ear on the tab in front, which still names an older chat: "off" would be false."""
    _views, _started, tool, drive = _chats_tabs(monkeypatch, "w2", {"w2"})
    for chat in ("chat-cc", "chat-aa"):
        with pytest.raises(bl.Refused) as exc:
            tool("transcript", chat)
        assert str(exc.value) == bl.OTHER_CHATS_CALL and "browser_use_tab" in str(exc.value)
    drive._bind("chat-cc", drive._Tab(drive._BOUND["chat-bb"][0](), "w2", lambda fn: fn()))    # as browser_use_tab does
    assert tool("transcript", "chat-cc")["lines"] == ["w2"]
    _views, _started, tool, _drive = _chats_tabs(monkeypatch, "w2", set())
    with pytest.raises(bl.Refused) as exc:
        tool("transcript", "chat-cc")
    assert str(exc.value) == bl.OFF_NOTE
