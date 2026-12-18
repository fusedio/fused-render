"""The Windows single-instance serve loop, on every OS.

`supervisor/_win32/instance.py` reaches Win32 only through `_api`. Here `_api`
is replaced by an in-memory stand-in for the mutex and the pipe, so `acquire`,
`_serve_pipe` and `SecondaryInstance.send` run unchanged and what they do with
a client (retry, reject, stop, survive a broken one) is checked without
Windows. The real kernel objects are covered in `test_supervisor_win32.py`.
"""
import contextlib
import queue
import threading
import time

import pytest

from fused_render.supervisor import protocol
from fused_render.supervisor._win32 import instance

SID = "S-1-5-21-1-2-3-1001"


class _FakePipes:
    """`_api`'s mutex and pipe functions over plain Python objects: one server
    end per name, and a client that fails while no server is waiting."""

    def __init__(self):
        self.lock = threading.Lock()
        self.mutexes = {}       # name -> open handle count
        self.pipes = {}         # name -> server end
        self.create_failures = 0

    def security_attributes(self, sid):
        return contextlib.nullcontext(object())

    def create_mutex(self, name, attributes):
        with self.lock:
            existed = self.mutexes.get(name, 0) > 0
            self.mutexes[name] = self.mutexes.get(name, 0) + 1
        return ("mutex", name), existed

    def release_mutex(self, handle):
        return True

    def close_handle(self, handle):
        with self.lock:
            if handle[0] == "mutex":
                self.mutexes[handle[1]] -= 1
            elif self.pipes.get(handle[1]) is handle[2]:
                del self.pipes[handle[1]]

    def create_pipe(self, name, attributes, in_buffer, out_buffer):
        with self.lock:
            if self.create_failures:
                self.create_failures -= 1
                raise PermissionError(13, "CreateNamedPipe: Access is denied")
            end = {"request": queue.Queue(maxsize=1), "reply": queue.Queue(maxsize=1)}
            self.pipes[name] = end
        return ("pipe", name, end)

    def connect_pipe(self, handle):
        handle[2]["frame"] = handle[2]["request"].get(timeout=30)

    def set_pipe_nowait(self, handle):
        pass

    def read_pipe(self, handle, size):
        return handle[2]["frame"]

    def write_pipe(self, handle, data):
        handle[2]["reply"].put(data)

    def disconnect_pipe(self, handle):
        pass

    def take(self, name):
        """Claim the waiting server end as a client would, or raise."""
        with self.lock:
            end = self.pipes.get(name)
            if end is None or end.get("taken"):
                raise FileNotFoundError(2, "CallNamedPipe: no server is waiting")
            end["taken"] = True
        return end

    def call_pipe(self, name, message, reply_size, timeout_ms):
        end = self.take(name)
        end["request"].put(message)
        return end["reply"].get(timeout=30)


@pytest.fixture
def pipes(monkeypatch):
    fake = _FakePipes()
    monkeypatch.setattr(instance, "_api", fake)
    return fake


def _names():
    return instance.InstanceNames.with_suffix("t", sid=SID)


def _serve(names, logs=None):
    """Elect a primary and serve, with a stand-in run loop that answers 0."""
    primary = instance.acquire(names)
    requests = queue.Queue()
    thread = primary.serve(requests, None if logs is None else logs.append)
    seen = []
    done = threading.Event()

    def run_loop():
        while not done.is_set():
            try:
                request = requests.get(timeout=0.02)
            except queue.Empty:
                continue
            seen.append(request.command)
            request.response.put(0)

    answerer = threading.Thread(target=run_loop, daemon=True)
    answerer.start()

    def stop():
        deadline = time.monotonic() + 30
        while thread.is_alive() and time.monotonic() < deadline:
            primary.stop_serving()
            thread.join(0.05)
        done.set()
        answerer.join(30)
        assert not thread.is_alive()

    return primary, thread, seen, stop


def test_the_second_acquire_is_a_secondary_until_the_primary_releases(pipes):
    names = _names()
    first = instance.acquire(names)
    assert isinstance(first, instance.PrimaryInstance)
    assert isinstance(instance.acquire(names), instance.SecondaryInstance)
    first.release()
    first.release()  # idempotent: the handle is closed once
    assert pipes.mutexes[names.mutex] == 0  # nothing keeps the name alive
    assert isinstance(instance.acquire(names), instance.PrimaryInstance)


def test_a_command_sent_by_a_secondary_reaches_the_run_loop(pipes):
    names = _names()
    _primary, thread, seen, stop = _serve(names)
    try:
        secondary = instance.acquire(names)
        secondary.send(protocol.Open(r"C:\a b.csv"), 30)
        secondary.send(protocol.OpenHome(), 30)  # the pipe is recreated per client
        assert seen == [protocol.Open(r"C:\a b.csv"), protocol.OpenHome()]
        assert thread.is_alive()
    finally:
        stop()


def test_stop_serving_ends_the_thread_without_reaching_the_run_loop(pipes):
    _primary, _thread, seen, stop = _serve(_names())
    stop()
    assert seen == []


def test_shutdown_for_upgrade_is_the_last_thing_the_pipe_serves(pipes):
    names = _names()
    _primary, thread, seen, stop = _serve(names)
    try:
        instance.SecondaryInstance(names).send(protocol.ShutdownForUpgrade(), 30)
        thread.join(30)
        assert not thread.is_alive()
        assert seen == [protocol.ShutdownForUpgrade()]
    finally:
        stop()


def test_one_broken_client_is_logged_and_the_next_is_served(pipes, monkeypatch):
    names = _names()
    real_decode = protocol.decode

    def decode(frame):
        if frame == b"BOOM":
            raise RuntimeError("boom")
        return real_decode(frame)

    monkeypatch.setattr(protocol, "decode", decode)
    logs = []
    _primary, thread, seen, stop = _serve(names, logs)
    try:
        # The handler blows up before it writes a reply, so this client is sent
        # by hand: it gets no answer and must not wait for one.
        deadline = time.monotonic() + 30
        while True:
            try:
                end = pipes.take(names.pipe)
                break
            except FileNotFoundError:
                assert time.monotonic() < deadline
                time.sleep(0.005)
        end["request"].put(b"BOOM")
        instance.SecondaryInstance(names).send(protocol.OpenHome(), 30)
        assert seen == [protocol.OpenHome()]
        assert logs == ["pipe client handling failed: boom"]
        assert thread.is_alive()
    finally:
        stop()


def test_a_pipe_that_cannot_be_created_is_retried_then_given_up_loudly(pipes, monkeypatch):
    monkeypatch.setattr(instance, "_RETRY_START", 0.0)
    monkeypatch.setattr(instance, "_RETRY_CAP", 0.0)
    names = _names()
    logs = []

    pipes.create_failures = 3  # a transient race: clears, then serves
    _primary, _thread, seen, stop = _serve(names, logs)
    try:
        instance.SecondaryInstance(names).send(protocol.OpenHome(), 30)
        assert seen == [protocol.OpenHome()]
        assert len(logs) == 1 and logs[0].startswith("CreateNamedPipe failed, retrying")
    finally:
        stop()

    pipes.create_failures = 10**6  # never clears
    logs.clear()
    thread = instance.PrimaryInstance(None, names).serve(queue.Queue(), logs.append)
    thread.join(30)
    assert not thread.is_alive()
    assert logs[-1].startswith("pipe server giving up after 10 CreateNamedPipe failures")
