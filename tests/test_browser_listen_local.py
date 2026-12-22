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


REAL_ON_DISK = host.helper_on_disk

# ---- which engine ----------------------------------------------------------------------


@pytest.fixture
def machine(monkeypatch):
    from fused_render import envinstall

    monkeypatch.delenv(bl.ENGINE_ENV, raising=False)
    monkeypatch.setattr(envinstall, "uv_bin", lambda: "/bin/uv")
    monkeypatch.setattr(host, "helper_on_disk", lambda: "/helper")
    monkeypatch.setattr(bl, "_HELPER", {"missing": False})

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


def test_the_test_override_forces_the_local_engine(machine, monkeypatch):
    machine("Darwin", "arm64", "26.1")
    monkeypatch.setenv(bl.ENGINE_ENV, "local")
    assert bl._recognizer_class() is local.LocalRecognizer


class _Engine:
    problem = staticmethod(lambda: None)

    def __init__(self, *args):
        self.on_state, self.started = args[1], False

    def start(self):
        self.started = True


@pytest.mark.parametrize("built", [True, False])
def test_a_mac_without_the_helper_builds_it_at_start_or_falls_back_and_says_so_once(machine, monkeypatch, built):
    machine("Darwin", "arm64", "26.1")
    monkeypatch.setattr(host, "helper_on_disk", lambda: None)
    builds, told = [], []
    monkeypatch.setattr(host, "helper_path", lambda problems=None: builds.append(1) or ("/helper" if built else None))
    apple, ours = type("Apple", (_Engine,), {}), type("Ours", (_Engine,), {})
    monkeypatch.setattr(local, "LocalRecognizer", ours)
    assert bl.FACTORIES["recognizer"].problem() is None and not builds
    made = [bl.FACTORIES["recognizer"](lambda *a: None, lambda st, d: told.append((st, d))) for _ in range(2)]
    monkeypatch.setattr(bl, "AppleRecognizer", apple)
    for rec in made:
        rec.start()
    assert all(type(rec._rec) is (apple if built else ours) and rec._rec.started for rec in made)
    assert told == ([] if built else [("installing", bl.FALLBACK_LINE)])
    if not built:
        assert len(builds) == 1   # tried once a run


def test_a_checkout_that_can_only_build_apples_helper_may_listen_until_it_failed_to(machine, monkeypatch):
    from fused_render import envinstall

    machine("Darwin", "arm64", "26.1")
    monkeypatch.setattr(host, "helper_on_disk", lambda: None)
    monkeypatch.setattr(envinstall, "uv_bin", lambda: None)
    monkeypatch.setattr(envinstall, "venv_dir_for", lambda folder: "/nowhere")
    swiftc = {"path": "/usr/bin/swiftc"}
    monkeypatch.setattr(host.shutil, "which", lambda name: swiftc["path"])
    monkeypatch.delenv(host.HELPER_ENV, raising=False)
    assert bl.FACTORIES["recognizer"].problem() is None
    monkeypatch.setattr(host, "helper_path", lambda problems=None: None)
    told = []
    bl.FACTORIES["recognizer"](lambda *a: None, lambda *a: told.append(a)).start()
    assert told == [("error", local.problem())]
    assert "cannot be installed" in bl.FACTORIES["recognizer"].problem()
    monkeypatch.setattr(bl, "_HELPER", {"missing": False})
    swiftc["path"] = None
    assert "cannot be installed" in bl.FACTORIES["recognizer"].problem()


@pytest.mark.parametrize("system, arch, macos", [
    ("Darwin", "arm64", "26.1"), ("Darwin", "arm64", "14.0"), ("Darwin", "x86_64", "13.0"),
    ("Linux", "x86_64", None), ("Windows", "AMD64", None), ("Linux", "riscv64", None),
])
@pytest.mark.parametrize("uv", ["/bin/uv", None])
def test_asking_whether_a_machine_can_transcribe_does_nothing_else(machine, monkeypatch, system, arch, macos, uv):
    """No process, build, install or write, with the real helper lookup of a
    checkout that has never built it (on main this ran `swiftc`)."""
    import builtins
    import subprocess

    from fused_render import envinstall

    on_disk = host.__dict__["helper_on_disk"]
    machine(system, arch, macos)
    monkeypatch.setattr(host, "helper_on_disk", REAL_ON_DISK)
    assert on_disk is not REAL_ON_DISK
    monkeypatch.setattr(host, "CHECKOUT_BIN", "/nowhere/helper")
    monkeypatch.delenv(host.HELPER_ENV, raising=False)
    monkeypatch.setattr(envinstall, "uv_bin", lambda: uv)

    def never(*a, **k):
        raise AssertionError("not pure")

    real_open = builtins.open
    monkeypatch.setattr(builtins, "open", lambda f, mode="r", *a, **k: never() if set(mode) & set("wax+") else real_open(f, mode, *a, **k))
    for name in ("Popen", "run", "check_output"):
        monkeypatch.setattr(subprocess, name, never)
    for name in ("makedirs", "mkdir", "open", "unlink", "rename", "replace"):
        monkeypatch.setattr(os, name, never)
    monkeypatch.setattr(envinstall, "start", never)
    monkeypatch.setattr(envinstall, "is_installed", never)
    monkeypatch.setattr(host, "_dev_build", never)
    monkeypatch.setattr(host.shutil, "which", lambda name: None)
    said = [bl.FACTORIES["recognizer"].problem() for _ in range(2)]
    monkeypatch.undo()
    assert said[0] == said[1] and (said[0] is None) is (uv is not None and arch != "riscv64")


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
if mode == "deaf":   # ready, then hung: reads nothing, ends for nothing
    out(type="ready"); out(type="segment", start=0, end=1, text="before", final=True)
    time.sleep(60)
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
    if mode == "late":   # goes on talking whatever happens to its input
        i = 0
        while True:
            i += 1; time.sleep(0.1)
            out(type="segment", start=i, end=i + 1, text="line %%d" %% i, final=True)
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

    yield make
    for rec in list(local._LIVE):
        rec.kill()
    assert _until(lambda: not _threads()), _threads()   # no thread outlives its recogniser


def _threads():
    return [t.name for t in threading.enumerate() if t.name.startswith("listen-stt")]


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
    assert _until(lambda: rec.segs and rec.segs[-1][1] == 0.2)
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
    session._closed, session.state, session.detail = False, bl.STARTING, None
    session._set = lambda state, detail, starting: told.append((state, detail))
    session._rec_state(bl.WHO_TAB, "installing", "English speech model: 40% of 71 MB")
    session._rec_state(bl.WHO_TAB, "installing", None)
    assert "40%" in told[0][1] and "Apple" in told[1][1]


def test_the_frame_header_is_the_same_on_both_sides(worker):
    assert worker.FRAME.format == local.FRAME.format and worker.RATE == local.RATE == bl.RATE
    assert struct.calcsize("<qI") == 12


@pytest.mark.parametrize("mode", ["deaf", "late"])
def test_a_hung_worker_is_killed_after_close_and_its_sound_dropped_at_once(stub, monkeypatch, mode):
    monkeypatch.setattr(local, "CLOSE_S", 0.5)
    rec = stub(mode)
    rec.start()
    for _ in range(40):   # more than a pipe holds: the feeding thread is stuck in a write
        rec.write(b"\x01\x00" * 8000)
    assert _until(lambda: rec.segs)
    proc = rec._proc
    rec.close()
    assert not rec._waiting and rec._bytes == 0
    rec.wait(5)
    assert proc.poll() is not None and not rec._thread.is_alive()
    said = len(rec.segs)
    time.sleep(0.4)
    assert len(rec.segs) == said
    assert [st for st, _ in rec.states if st == "error"] == []


def test_a_dead_worker_leaves_no_thread_behind(stub):
    rec = stub("dies")
    rec.start()
    rec.wait(10)
    assert _until(lambda: not _threads())   # while nobody closed it


def test_the_server_going_ends_workers_and_the_install(stub, monkeypatch):
    from fused_render import envinstall
    from fused_render.ai import supervisor

    hearing = stub("deaf")
    hearing.start()
    assert _until(lambda: hearing.segs)
    proc = hearing._proc
    cancelled = []
    monkeypatch.setattr(envinstall, "is_installed", lambda folder: False)
    monkeypatch.setattr(envinstall, "start", lambda folder, **k: {"key": "k", "claimed": True})
    monkeypatch.setattr(envinstall, "progress", lambda key: {"done": False})
    monkeypatch.setattr(envinstall, "cancel", lambda key: cancelled.append(key) or True)
    installing = stub()
    installing.start()
    assert _until(lambda: local._installing == "k")
    supervisor.unload_all()
    assert "k" in cancelled
    assert _until(lambda: proc.poll() is not None and not local._LIVE and local._installing is None)


def test_a_quit_while_the_install_is_being_started_still_ends_it(stub, monkeypatch):
    from fused_render import envinstall

    starting, cancelled = threading.Event(), []

    def start(folder, **k):
        starting.set()
        time.sleep(0.5)
        return {"key": "k", "claimed": True}

    monkeypatch.setattr(envinstall, "is_installed", lambda folder: False)
    monkeypatch.setattr(envinstall, "start", start)
    monkeypatch.setattr(envinstall, "progress", lambda key: {"done": False})
    monkeypatch.setattr(envinstall, "cancel", lambda key: cancelled.append(key) or True)
    stub().start()
    assert starting.wait(5)
    local.shutdown()
    assert cancelled   # before `shutdown` returns: the process may be gone next


def _claimed_by(monkeypatch, pid, alive=True):
    from fused_render import envinstall

    monkeypatch.setattr(envinstall, "_claim_token", lambda key: None if pid is None else b"%d 1.0\n" % pid)
    monkeypatch.setattr(envinstall, "_pid_alive", lambda p: alive)
    return envinstall


def test_whose_install_it_is(monkeypatch):
    other = os.getpid() + 1
    env = _claimed_by(monkeypatch, other, alive=False)
    assert local._ours(env, "k", False)                # left by a killed server: ours now
    assert local._ours(_claimed_by(monkeypatch, os.getpid()), "k", False)
    assert not local._ours(_claimed_by(monkeypatch, other), "k", False)   # another running app's
    env = _claimed_by(monkeypatch, os.getpid())
    assert not local._ours(env, env.PYTHON_BOOTSTRAP_KEY, False)          # a page here may wait for it
    assert local._ours(env, env.PYTHON_BOOTSTRAP_KEY, True)
    assert not local._ours(_claimed_by(monkeypatch, None), "k", False)


# ---- a whole session on the engine ------------------------------------------------------


class _Source:
    made: list = []

    def __init__(self, *args):
        self.feed, self.stopped = (args[3] if len(args) > 3 else args[0]), False
        _Source.made.append(self)

    def start(self):
        pass

    def stop(self):
        self.stopped = True


class _Window:
    enabled = True
    _views: dict = {}

    def view_state(self, vid):
        return {"url": "https://meet.google.com/abc", "chat": None}

    def has_view(self, vid):
        return True

    def _emit(self, event):
        return True


@pytest.fixture
def session(stub, monkeypatch, tmp_path):
    """`go(mode)` -> (the session on stub workers, its events)."""
    on, events = {"v": True}, []
    _Source.made.clear()
    monkeypatch.setattr(bl, "FACTORIES", {"recognizer": local.LocalRecognizer, "tab": _Source, "mic": _Source})
    monkeypatch.setattr(local, "language", lambda locale=None: "en")
    monkeypatch.setattr(bl, "enabled", lambda: on["v"])
    monkeypatch.setattr(bl.Session, "_file_path", lambda self: str(tmp_path / "calls" / "call.md"))
    monkeypatch.setattr(bl, "_SESSIONS", {})
    monkeypatch.setattr(bl, "_ENDING", [])
    # The call's helpers ask the window's main thread, which no test runs.
    from fused_render import browser_call_answers, browser_call_notes, browser_call_screen, browser_live_pills

    for helper in (browser_call_answers, browser_call_notes, browser_call_screen, browser_live_pills):
        monkeypatch.setattr(helper, "ensure", lambda: None)
    monkeypatch.setattr(bl, "_SUBSCRIBERS", [events.append])
    owner = _Window()

    def go(mode):
        stub(mode)
        assert "error" not in bl.start(owner, "w1")
        s = bl.session_of(owner, "w1")
        s.test_stop = lambda: bl.stop(owner, "w1")
        s.test_on = on
        s.test_text = lambda: (tmp_path / "calls" / "call.md").read_text() if (tmp_path / "calls" / "call.md").exists() else ""
        return s, events

    yield go
    bl.stop_all(hard=True)


def _offs(events):
    return [e for e in events if e["type"] == "state" and e["state"] == bl.OFF]


def test_no_line_is_taken_once_the_session_ended_whatever_the_worker_does(session, monkeypatch):
    monkeypatch.setattr(local, "CLOSE_S", 0.5)
    s, events = session("late")
    assert _until(lambda: s.state == bl.LISTENING)
    for src in _Source.made:
        src.feed(b"\x01\x00" * 1600)
    assert _until(lambda: "line 2" in s.test_text())
    recs = list(s._recs.values())
    s.test_stop()
    assert _until(lambda: _offs(events), 5)
    assert all(not r._thread.is_alive() for r in recs) and not bl._ENDING
    text = s.test_text()
    s._segment(bl.WHO_TAB, 90.0, 91.0, "far too late", True)
    time.sleep(0.4)
    assert s.test_text() == text


def test_the_preference_going_off_reaches_a_session_that_is_still_ending(session):
    s, events = session("late")
    assert _until(lambda: s.state == bl.LISTENING)
    _Source.made[0].feed(b"\x01\x00" * 1600)
    assert _until(lambda: "line 2" in s.test_text())
    procs = [r._proc for r in s._recs.values()]
    s.test_stop()                       # five seconds of last lines may follow…
    assert bl._ENDING == [s]
    s.test_on["v"] = False
    bl.stop_if_disabled()               # …not after this
    text = s.test_text()
    assert _until(lambda: _offs(events), 3) and all(p.poll() is not None for p in procs)
    assert _offs(events)[-1]["hard"] is True and s.test_text() == text


@pytest.mark.parametrize("hard", [True, False])
def test_the_preference_going_off_reaches_a_session_in_the_middle_of_closing(session, hard):
    """`close` can wait seconds for the main thread: the session is not out of
    reach meanwhile."""
    s, events = session("late")
    assert _until(lambda: s.state == bl.LISTENING)
    _Source.made[0].feed(b"\x01\x00" * 1600)
    assert _until(lambda: "line 2" in s.test_text())
    procs = [r._proc for r in s._recs.values()]
    inside, go_on = threading.Event(), threading.Event()
    _Source.made[0].stop = lambda: (inside.set(), go_on.wait(10))   # close() is stuck here
    closing = threading.Thread(target=s.test_stop)
    closing.start()
    try:
        assert inside.wait(5)
        s.test_on["v"] = not hard
        bl.stop_if_disabled()
        if hard:
            text = s.test_text()
            assert _until(lambda: all(p.poll() is not None for p in procs), 2)
            assert s.test_text() == text
        else:
            assert procs[0].poll() is None
    finally:
        go_on.set()
        closing.join(10)
    assert _until(lambda: _offs(events), 8) and _offs(events)[-1]["hard"] is hard and not bl._ENDING


def test_cant_listen_writes_the_words_being_heard_and_then_nothing(session):
    s, events = session("ok")
    assert _until(lambda: s.state == bl.LISTENING)
    _Source.made[0].feed(b"\x01\x00" * 1600)
    assert _until(lambda: "hello wor" in str(s.partial))
    s._rec_state(bl.WHO_TAB, "error", "The speech engine quit.")
    text = s.test_text()
    assert s.state == bl.ERROR and text.count("hello wor") == 1
    s._audio_text_at = 0.0   # the audio has been silent for long: captions would be the transcript
    s._captions([{"who": "Ada", "text": "a caption", "final": True}, {"who": "Ada", "text": "half", "final": False}])
    s._on_speakers({"joined": [[time.time(), "Ada"]], "left": [], "tl": []})
    s.screen_changed(time.time())
    assert s.screen_read("a slide") is None
    bl.note_line("w1", "Answered for you")
    s._segment(bl.WHO_TAB, 5.0, 6.0, "more", True)
    assert s.test_text() == text and not s.partial and s._captions_at == 0.0
    s.test_stop()
    assert _until(lambda: _offs(events)) and s.test_text() == text


def test_no_screen_line_lands_after_stop_returned(session, monkeypatch):
    s, _events = session("ok")
    assert _until(lambda: s.state == bl.LISTENING)
    write, writing, go_on = s._write, threading.Event(), threading.Event()

    def slow(seg):
        writing.set()
        go_on.wait(0.5)
        write(seg)

    s._write = slow
    line = threading.Thread(target=lambda: s.screen_read("a slide"))
    line.start()
    assert writing.wait(5)
    s.test_stop()   # waits for the line under way, and lets no other in
    assert "a slide" in s.test_text()   # already, not a moment later
    line.join(5)
    s.screen_changed(time.time())
    assert s.screen_read("another") is None
    assert "another" not in s.test_text() and "screen changed" not in s.test_text()


def test_a_microphone_whose_engine_dies_is_let_go(session):
    s, _events = session("ok")
    _Source.made[1].feed(b"\x01\x00" * 1600)
    assert _until(lambda: s.state == bl.LISTENING and bl.WHO_MIC in s.partial)
    s._recs[bl.WHO_MIC]._proc.kill()
    assert _until(lambda: _Source.made[1].stopped)
    assert _until(lambda: s.detail and s.detail.startswith("Your microphone is off: The speech engine quit")), (s.state, s.detail)
    assert s.state == bl.LISTENING and not _Source.made[0].stopped and s.live()["you_on"] is False


@pytest.mark.parametrize("first", ["tab", "mic"])
def test_a_failed_setup_is_never_painted_over_by_the_other_channel(session, monkeypatch, first):
    """The tab's download fails, the microphone's then works (or the other
    way round): the pill must not say Listening over a dead channel."""
    fetched = []

    def fetch(self, python):
        fetched.append(self)
        self._say("English speech model: 0% of 71 MB")
        if len(fetched) == 1:
            time.sleep(0.4)   # the other channel waits its turn meanwhile
            raise local._Failed(local.NO_MODEL)

    monkeypatch.setattr(local.LocalRecognizer, "_fetch", fetch)
    if first == "mic":   # the microphone's recogniser gets to set up first
        start = local.LocalRecognizer.start
        made = []

        def later(self):
            made.append(self)
            if len(made) == 2:
                start(self)
                assert _until(lambda: fetched)
                start(made[0])

        monkeypatch.setattr(local.LocalRecognizer, "start", later)
    s, events = session("ok")
    recs = list(s._recs.values())
    assert _until(lambda: s.state == bl.ERROR)
    assert _until(lambda: not _threads())
    assert s.state == bl.ERROR and s.detail.startswith(local.NO_MODEL)
    after = [e["state"] for e in events if e["type"] == "state"]
    assert bl.LISTENING not in after and after[-1] == bl.ERROR
    assert all(r._proc is None for r in recs) and _Source.made[1].stopped and not _Source.made[0].stopped
    # Late words of any kind change nothing either.
    s._rec_state(bl.WHO_MIC, "installing", "again")
    s._rec_state(bl.WHO_MIC, "ready", None)
    s._set(bl.STARTING, "Allow the microphone")
    s._note("Your microphone is not heard")
    assert s.state == bl.ERROR and s.detail.startswith(local.NO_MODEL)


# ---- privacy -----------------------------------------------------------------------------


def test_no_sound_or_words_reach_a_log_a_process_line_or_a_file(session, monkeypatch, tmp_path, caplog, capfd):
    """Marked sound and marked words through a full run, a failure, a crash
    and a kill, then a whole session: they are nowhere but in the callbacks
    and the person's transcript file."""
    import base64
    import tempfile

    from fused_render import envinstall

    home = tmp_path / "home"
    home.mkdir()
    for name in ("HOME", "FUSED_RENDER_HOME", "FUSED_RENDER_DIR", "HF_HOME"):
        monkeypatch.setenv(name, str(home))
    temp, cwd = tmp_path / "temp", tmp_path / "cwd"
    temp.mkdir()
    cwd.mkdir()
    for name in ("TMPDIR", "TEMP", "TMP"):
        monkeypatch.setenv(name, str(temp))
    monkeypatch.setattr(tempfile, "tempdir", None)
    monkeypatch.chdir(cwd)
    seen = tmp_path / "seen"   # what the worker was started with; outside the home
    script = tmp_path / "worker.py"
    script.write_text('''
import json, os, struct, sys, time
with open(%r, "a") as fh: fh.write(json.dumps([sys.argv, dict(os.environ)]) + "\\n")
out = lambda **f: (sys.stdout.write(json.dumps(f) + "\\n"), sys.stdout.flush())
if sys.argv[1] == "fetch":
    out(type="done", ok=True); sys.exit(0)
out(type="ready")
at, size = struct.unpack("<qI", sys.stdin.buffer.read(12))
pcm = sys.stdin.buffer.read(size)
words = "zebra " + pcm[:8].decode()
sys.stderr.write(words); sys.stderr.flush()
out(type="segment", start=0, end=1, text=words, final=True)
if sys.argv[2] == "fails":
    out(type="done", ok=False, error={"type": "RuntimeError", "message": words}); sys.exit(1)
if sys.argv[2] == "crashes":
    os._exit(7)
sys.stdin.buffer.read()
out(type="done", ok=True)
''' % str(seen))
    mark = b"MARKPCM!"
    monkeypatch.setattr(envinstall, "is_installed", lambda folder: True)
    monkeypatch.setattr(envinstall, "venv_python_for", lambda folder: sys.executable)
    monkeypatch.setattr(local.LocalRecognizer, "_have_model", lambda self: False)
    caplog.set_level("DEBUG")
    for how in ("full", "fails", "crashes", "killed"):
        monkeypatch.setattr(local, "_command", lambda py, cmd, lang, how=how: [py, "-u", str(script), cmd, how])
        got, states = [], []
        rec = local.LocalRecognizer(lambda *a: got.append(a), lambda *a: states.append(a), "en")
        rec.start()
        rec.write(mark * 400)
        assert _until(lambda: got) and got[0][2] == "zebra MARKPCM!"
        (rec.kill if how == "killed" else rec.close)()
        rec.wait(10)
        assert not rec._thread.is_alive() and not rec._waiting
        assert not any("zebra" in str(d) for _st, d in states)
    monkeypatch.setattr(local, "_command", lambda py, cmd, lang: [py, "-u", str(script), cmd, "full"])
    s, events = session("ok")
    assert _until(lambda: s.state == bl.LISTENING)
    for src in _Source.made:
        src.feed(mark * 400)
    assert _until(lambda: "zebra" in s.test_text())   # the one file that is theirs
    s.test_stop()
    assert _until(lambda: _offs(events))
    marks = [b"zebra", mark, mark.hex().encode(), base64.b64encode(mark * 3)[:16], repr(list(mark))[1:-1].encode()]
    logged = "\n".join("%s %r %s" % (r.getMessage(), r.args, r.exc_text) for r in caplog.records)
    printed = capfd.readouterr()
    places = {"log": logged, "stdout": printed.out, "stderr": printed.err, "argv and environment": seen.read_text()}
    assert "listen" in logged   # the failure did log its type
    transcript = tmp_path / "calls" / "call.md"
    for path in tmp_path.rglob("*"):   # home, temp, the working folder and beside them
        if path.is_file() and path not in (transcript, script):
            places[str(path)] = path.read_bytes().decode("latin-1")
    for place, text in places.items():
        assert not [m for m in marks if m in text.encode("latin-1", "replace")], place
