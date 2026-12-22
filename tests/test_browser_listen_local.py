"""The second recogniser of "Claude listens" (D1811, SPEC §58 BT-37): which
engine a machine gets, the worker's lines, and the app's side against a stub
worker. sherpa-onnx itself is not here: its environment is built on demand."""
import json
import os
import platform
import struct
import sys
import threading
import time

import pytest

from fused_render import browser_listen as bl
from fused_render import browser_listen_local as local
from fused_render.ai.apple import host

RUNNERS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "fused_render", "ai", "runners")


# ---- which engine ----------------------------------------------------------------------


@pytest.fixture
def machine(monkeypatch):
    from fused_render import envinstall

    monkeypatch.delenv(bl.ENGINE_ENV, raising=False)
    monkeypatch.setattr(envinstall, "uv_bin", lambda: "/bin/uv")
    monkeypatch.setattr(host, "helper_path", lambda problems=None: "/helper")

    def be(system, arch, macos=None):
        monkeypatch.setattr(sys, "platform", {"Darwin": "darwin", "Linux": "linux", "Windows": "win32"}.get(system, system))
        monkeypatch.setattr(platform, "system", lambda: system)
        monkeypatch.setattr(platform, "machine", lambda: arch)
        monkeypatch.setattr(platform, "mac_ver", lambda: (macos or "", ("", "", ""), arch))

    return be


@pytest.mark.parametrize("system, arch, macos, engine", [
    ("Darwin", "arm64", "26.1", bl.AppleRecognizer),
    ("Darwin", "arm64", "15.5", local.LocalRecognizer),
    ("Darwin", "arm64", "12.0", local.LocalRecognizer),
    ("Darwin", "x86_64", "26.0", local.LocalRecognizer),
    ("Darwin", "x86_64", "13.6", local.LocalRecognizer),
    ("Linux", "x86_64", None, local.LocalRecognizer),
    ("Linux", "aarch64", None, local.LocalRecognizer),
    ("Windows", "AMD64", None, local.LocalRecognizer),
])
def test_each_machine_gets_a_recogniser(machine, system, arch, macos, engine):
    machine(system, arch, macos)
    assert bl.FACTORIES["recognizer"].problem() is None
    made = bl.FACTORIES["recognizer"](lambda *a: None, lambda *a: None)
    assert type(made) is engine


@pytest.mark.parametrize("system, arch, macos, says", [
    ("Darwin", "arm64", "11.7", "needs macOS 12"),
    ("Linux", "riscv64", None, "processor"),
    ("freebsd14", "amd64", None, "this system"),
])
def test_a_machine_no_engine_runs_on_says_why(machine, system, arch, macos, says):
    machine(system, arch, macos)
    assert says in bl.FACTORIES["recognizer"].problem()


def test_no_installer_and_no_environment_is_a_reason(machine, monkeypatch, tmp_path):
    from fused_render import envinstall

    machine("Linux", "x86_64")
    monkeypatch.setattr(envinstall, "uv_bin", lambda: None)
    monkeypatch.setattr(envinstall, "venv_dir_for", lambda folder: str(tmp_path / "none"))
    assert "cannot be installed" in local.problem()
    monkeypatch.setattr(envinstall, "venv_dir_for", lambda folder: str(tmp_path))
    assert local.problem() is None


def test_a_mac_without_the_helper_uses_the_local_engine_and_so_does_the_test_override(machine, monkeypatch):
    machine("Darwin", "arm64", "26.1")
    monkeypatch.setenv(bl.ENGINE_ENV, "local")
    assert bl._recognizer_class() is local.LocalRecognizer
    monkeypatch.delenv(bl.ENGINE_ENV)
    monkeypatch.setattr(host, "helper_path", lambda problems=None: None)
    assert bl._recognizer_class() is local.LocalRecognizer


def test_the_model_follows_the_language_and_english_is_the_rest(monkeypatch):
    from fused_render.ai.runners import formats

    assert [local.language(x) for x in ("de_AT.UTF-8", "fr-CA", "es", "en-GB", "ja-JP", "C")] == \
        ["de", "fr", "es", "en", "en", "en"]
    monkeypatch.setattr(local, "_system_language", lambda: "de-DE")
    assert local.language() == "de"
    assert set(local.LANGUAGE_NAMES) == set(formats.LISTEN_MODELS)


# ---- the worker's lines ----------------------------------------------------------------


@pytest.fixture(scope="module")
def worker():
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "sherpa_listen_worker", os.path.join(RUNNERS, "sherpa_listen", "worker.py"))
    module = importlib.util.module_from_spec(spec)
    before = list(sys.path)
    try:
        spec.loader.exec_module(module)
    finally:
        sys.path[:] = before
    return module


def _spoken(text, step=0.3):
    """Word tokens (as the model spells them, a leading space each, the
    sentence mark a token of its own) and their times."""
    tokens = []
    for word in text.split():
        mark = word[-1] if word[-1] in ".?!" else ""
        tokens.append(" " + word.rstrip(".?!"))
        if mark:
            tokens.append(mark)
    return tokens, [step * i for i in range(len(tokens))]


def test_a_sentence_is_final_once_the_next_one_starts(worker):
    lines = worker.Lines()
    tokens, times = _spoken("We can fix both of them before Friday. Then")
    finals, rest = lines.take(tokens[:-1], times[:-1])
    assert finals == [] and rest[2] == "We can fix both of them before Friday."
    finals, rest = lines.take(tokens, times)
    assert [f[2] for f in finals] == ["We can fix both of them before Friday."] and rest[2] == "Then"
    assert finals[0][1] <= times[-1]   # a line never reaches into the next one's words
    assert lines.take(tokens, times)[0] == []   # said once


def test_a_question_never_waits_and_a_short_sentence_joins_the_next(worker):
    tokens, times = _spoken("Ready? Okay. Let us start with the first point now. Good")
    finals, rest = worker.Lines().take(tokens, times)
    assert [f[2] for f in finals] == ["Ready?", "Okay. Let us start with the first point now."]
    assert rest[2] == "Good"


def test_a_line_without_a_sentence_end_is_cut_at_a_word(worker):
    tokens, times = _spoken(" ".join(["word"] * 80))
    tokens.append("ing")   # the last word is still being said
    times.append(times[-1] + 0.1)
    finals, rest = worker.Lines().take(tokens, times)
    assert finals[0][2].endswith("word") and rest[2] == "wording"


class _FakeModel:
    """One token " w<n>." a second of sound; silence (zeros) is silence."""

    def create_stream(self):
        class S:
            def __init__(self):
                self.n, self.heard, self.zeros = 0, 0, 0

            def accept_waveform(self, rate, samples):
                self.n += len(samples)
                self.zeros += 0 if samples[0] else len(samples)
        return S()

    def is_ready(self, s):
        return s.heard < s.n - s.zeros

    def decode_stream(self, s):
        s.heard += 16000

    def tokens(self, s):
        return [" w%d" % i for i in range(s.heard // 16000)]

    def timestamps(self, s):
        return [float(i) for i in range(s.heard // 16000)]

    def start_time(self, s):
        return 0.0

    def is_endpoint(self, s):
        return False


def test_a_gap_ends_the_words_before_it_and_times_stay_right_after(worker):
    np = pytest.importorskip("numpy")
    said = []
    one = np.ones(16000, dtype=np.float32)
    listener = worker.Listener(_FakeModel(), lambda *a: said.append(a))
    listener.hear(0, one)
    listener.hear(16000, one)
    listener.hear(16000 * 60, one)   # 58 s were dropped by the caller
    finals = [s for s in said if s[3]]
    assert [f[2] for f in finals] == ["w0 w1"] and finals[0][1] <= 2.0
    assert said[-1][2:] == ("w0", False) and 59.5 <= said[-1][0] <= 60.0
    listener.flush()
    assert said[-1][3] is True
    listener.flush()   # nothing new: nothing said twice
    assert len([s for s in said if s[3]]) == 2


# ---- the app's side, against a stub worker ---------------------------------------------

STUB = r'''
import json, struct, sys, time
out = lambda **f: (sys.stdout.write(json.dumps(f) + "\n"), sys.stdout.flush())
cmd, mode = sys.argv[1], open(%r).read().strip()
if cmd == "fetch":
    if mode == "offline":
        out(type="done", ok=False, error={"type": "ConnectError", "message": "no route"}); sys.exit(1)
    if mode == "full":
        out(type="done", ok=False, error={"type": "InsufficientDiskSpace", "message": "Not enough disk space"}); sys.exit(1)
    out(type="assets", percent=40)
    if mode == "slow":
        time.sleep(60)
    out(type="done", ok=True); sys.exit(0)
if mode == "dies":
    sys.exit(9)
out(type="ready")
n, first = 0, None
while True:
    head = sys.stdin.buffer.read(12)
    if len(head) < 12: break
    at, size = struct.unpack("<qI", head)
    sys.stdin.buffer.read(size)
    first = at if first is None else first
    n = at + size // 2
    out(type="segment", start=first / 16000, end=n / 16000, text="hello wor", final=False)
out(type="segment", start=(first or 0) / 16000, end=n / 16000, text="hello world", final=True)
out(type="done", ok=True)
'''


@pytest.fixture
def stub(monkeypatch, tmp_path):
    """A recogniser whose environment is this Python and whose worker is STUB."""
    from fused_render import envinstall

    script, mode = tmp_path / "worker.py", tmp_path / "mode"
    script.write_text(STUB % str(mode))
    mode.write_text("ok")
    monkeypatch.setattr(envinstall, "is_installed", lambda folder: True)
    monkeypatch.setattr(envinstall, "venv_python_for", lambda folder: sys.executable)
    monkeypatch.setattr(local, "_command", lambda py, cmd, lang: [py, "-u", str(script), cmd])
    monkeypatch.setattr(local.LocalRecognizer, "_have_model", lambda self: False)

    def make(kind="ok"):
        mode.write_text(kind)
        rec = local.LocalRecognizer(lambda s, e, t, f: rec.segs.append((s, e, t, f)),
                                    lambda st, d: (rec.states.append((st, d)), rec.told.set()), "en")
        rec.segs, rec.states, rec.told = [], [], threading.Event()
        return rec

    return make


def _until(check, timeout=10.0):
    end = time.time() + timeout
    while time.time() < end:
        if check():
            return True
        time.sleep(0.02)
    return False


def test_first_use_gets_the_model_then_hears_and_finalizes(stub):
    rec = stub()
    rec.start()
    rec.write(b"\x01\x00" * 1600)   # said while the model still downloads: kept
    assert _until(lambda: ("ready", None) in rec.states)
    rec.write(b"\x01\x00" * 1600)
    rec.close()
    rec.wait(10)
    lines = [d for st, d in rec.states if st == "installing"]
    assert lines == ["English speech model: %d%% of 71 MB" % n for n in (0, 40)]
    assert rec.states[-1] == ("done", None)
    assert rec.segs[-1] == (0.0, 0.2, "hello world", True)


def test_dropped_sound_keeps_its_time(stub, monkeypatch):
    monkeypatch.setattr(local, "BACKLOG_S", 1.0)
    rec = stub()
    for _ in range(50):   # 5 s before the worker exists: the last second stays
        rec.write(b"\x01\x00" * 1600)
    assert rec._bytes <= 2 * local.RATE
    rec.start()
    assert _until(lambda: rec.segs)
    rec.close()
    rec.wait(10)
    assert rec.segs[-1][:2] == (4.0, 5.0)


@pytest.mark.parametrize("mode, says", [
    ("offline", local.NO_MODEL),
    ("full", "Not enough disk space"),
])
def test_a_failed_download_is_one_plain_line(stub, mode, says):
    rec = stub(mode)
    rec.start()
    rec.wait(10)
    assert rec.states[-1] == ("error", says)


def test_a_failed_install_is_one_plain_line(stub, monkeypatch):
    from fused_render import envinstall

    monkeypatch.setattr(envinstall, "is_installed", lambda folder: False)
    monkeypatch.setattr(envinstall, "start", lambda folder, **k: {"key": "k", "claimed": True})
    monkeypatch.setattr(envinstall, "progress", lambda key: {"done": True, "error": "uv: a wall of text"})
    rec = stub()
    rec.start()
    rec.wait(10)
    assert rec.states == [("installing", local.INSTALLING), ("error", local.NO_INSTALL)]


def test_turning_off_during_the_install_cancels_it(stub, monkeypatch):
    from fused_render import envinstall

    cancelled = []
    monkeypatch.setattr(envinstall, "is_installed", lambda folder: False)
    monkeypatch.setattr(envinstall, "start", lambda folder, **k: {"key": "k", "claimed": True})
    monkeypatch.setattr(envinstall, "progress", lambda key: {"done": False})
    monkeypatch.setattr(envinstall, "cancel", lambda key: cancelled.append(key) or True)
    rec = stub()
    rec.start()
    assert _until(lambda: rec.states)
    rec.kill()
    rec.wait(10)
    assert cancelled == ["k"] and [s for s, _ in rec.states] == ["installing"]


@pytest.mark.parametrize("how", ["kill", "close"])
def test_turning_off_ends_a_download_at_once(stub, how):
    rec = stub("slow")
    rec.start()
    assert _until(lambda: any(d and "40%" in d for _, d in rec.states))
    proc = rec._proc
    getattr(rec, how)()
    rec.wait(10)
    assert not rec._thread.is_alive() and proc.poll() is not None
    assert "error" not in [s for s, _ in rec.states]


def test_kill_ends_the_worker_at_once_and_says_nothing_more(stub):
    rec = stub()
    rec.start()
    rec.write(b"\x01\x00" * 1600)
    assert _until(lambda: rec.segs)
    proc = rec._proc
    rec.kill()
    rec.wait(10)
    assert proc.poll() is not None and not rec._waiting
    assert "hello world" not in [s[2] for s in rec.segs]
    assert [s for s, _ in rec.states if s in ("done", "error")] == []


def test_a_worker_that_dies_is_an_error(stub):
    rec = stub("dies")
    rec.start()
    rec.wait(10)
    assert rec.states[-1] == ("error", "The speech engine quit unexpectedly (code 9).")


def test_the_second_channel_waits_for_the_first_ones_setup(stub):
    a, b = stub("slow"), None
    a.start()
    assert _until(lambda: a.states)
    b = stub("slow")
    b.start()
    assert _until(lambda: b.states)
    assert b._proc is None and b.states[0][1].startswith("English")   # one download, both told
    a.kill()
    assert _until(lambda: b._proc is not None)   # the first went off: the other goes on
    b.kill()
    b.wait(10)


def test_the_tab_shows_the_engines_own_line(monkeypatch):
    told = []
    session = bl.Session.__new__(bl.Session)
    session._closed, session.state = False, bl.STARTING
    session._set = lambda state, detail: told.append((state, detail))
    session._rec_state(bl.WHO_TAB, "installing", "English speech model: 40% of 71 MB")
    session._rec_state(bl.WHO_TAB, "installing", None)
    assert "40%" in told[0][1] and "Apple" in told[1][1]


def test_the_frame_header_is_the_same_on_both_sides(worker):
    assert worker.FRAME.format == local.FRAME.format and worker.RATE == local.RATE == bl.RATE
    assert struct.calcsize("<qI") == 12


def test_no_sound_or_words_reach_a_log(stub, caplog):
    caplog.set_level("DEBUG")
    rec = stub()
    rec.start()
    rec.write(b"\x01\x00" * 1600)
    assert _until(lambda: rec.segs)
    rec.close()
    rec.wait(10)
    assert "hello" not in caplog.text
    assert json.dumps(rec.segs[-1][2]) == '"hello world"'
