"""Single instance + forwarded opens on Windows: a named mutex elects the
primary, a message-mode named pipe carries `protocol` frames to it.

Both objects are per-user (the name ends in the user's SID) and carry a DACL
that admits only that user and SYSTEM. The names are part of the upgrade
contract (docs/DESKTOP_SUPERVISOR.md): a newly installed supervisor must be
able to stop an older running one, so they never change within a major line.

`wait_for_exit` also sweeps the installed payload directory clear of any
process still running from it, so the installer can replace `payload\\` during
`--shutdown-for-upgrade` without hitting a file lock.
"""
from __future__ import annotations

import os
import queue
import struct
import sys
import threading
import time
from dataclasses import dataclass

from fused_render.supervisor import protocol
from fused_render.supervisor._win32 import _api

_PIPE_BUFFER_SIZE = 65_548  # 12-byte header + 32,767 UTF-16 units, rounded up
_REPLY_SIZE = 4

# CreateNamedPipe retry (same resilience rule as tray.py's retry loop, at
# pipe scale: the handle-close race resolves in milliseconds, not seconds).
_RETRY_START = 0.05
_RETRY_CAP = 2.0
_GIVE_UP_AFTER_ATTEMPTS = 10

_CLIENT_READ_DEADLINE_S = 5.0  # a slow or hung client is dropped, not awaited
_REQUEST_ANSWER_TIMEOUT_S = 20.0


@dataclass(frozen=True)
class InstanceNames:
    mutex: str
    pipe: str
    sid: str

    @classmethod
    def current_user(cls) -> "InstanceNames":
        return cls.with_suffix("v1")

    @classmethod
    def with_suffix(cls, suffix: str, sid: str | None = None) -> "InstanceNames":
        """`sid` is injectable so the naming is testable off Windows."""
        if sid is None:
            sid = _api.current_user_sid()
        return cls(
            mutex=rf"Local\FusedRender.Supervisor.{suffix}.{sid}",
            pipe=rf"\\.\pipe\FusedRender.Supervisor.{suffix}.{sid}",
            sid=sid,
        )


@dataclass
class Request:
    command: protocol.Command
    # Handler calls .put(status) where status is 0 (ok) or 1 (rejected).
    response: "queue.Queue[int]"


class CommandRejected(OSError):
    """The primary supervisor received our command and answered with a
    non-zero status (e.g. a forwarded Open failed) — distinct from a
    communication/timeout failure. A healthy primary IS running in this
    case; only the specific command failed, so callers must not report it
    the same way as "the app could not start"."""


class SecondaryInstance:
    def __init__(self, names: InstanceNames):
        self.names = names

    def send(self, command: protocol.Command, timeout: float) -> None:
        frame = protocol.encode(command)
        deadline = time.monotonic() + timeout
        while True:
            try:
                data = _api.call_pipe(self.names.pipe, frame, _REPLY_SIZE, 250)
            except OSError:
                data = b""  # no pipe yet, busy, or the primary is going away: retry
            if len(data) == _REPLY_SIZE:
                (status,) = struct.unpack("<I", data)
                if status == 0:
                    return
                raise CommandRejected("supervisor rejected the command")
            if time.monotonic() >= deadline:
                raise TimeoutError("supervisor did not respond")
            time.sleep(0.05)

    def wait_for_exit(self, timeout: float) -> None:
        deadline = time.monotonic() + timeout
        mutex = _api.open_mutex(self.names.mutex)
        if mutex is None:
            _wait_payload_gone(deadline)  # primary gone; its process tree may not be
            return
        try:
            result = _api.wait(mutex, int(timeout * 1000))
            # Abandoned is normal here: the primary's upgrade teardown exits
            # without release(), so Windows marks the mutex abandoned.
            if result in (_api.WAIT_OBJECT_0, _api.WAIT_ABANDONED):
                _api.release_mutex(mutex)
                _wait_payload_gone(deadline)
                return
            raise TimeoutError("supervisor did not exit")
        finally:
            _api.close_handle(mutex)


class PrimaryInstance:
    def __init__(self, mutex, names: InstanceNames):
        self._mutex = mutex
        self.names = names
        self._stop = threading.Event()

    def serve(self, requests: "queue.Queue[Request]", log=None) -> threading.Thread:
        thread = threading.Thread(
            target=_serve_pipe,
            args=(self.names, requests, self._stop, log),
            daemon=True,
            name="fused-render-pipe",
        )
        thread.start()
        return thread

    def stop_serving(self) -> None:
        """Idempotent stop for the pipe thread: set the stop flag, then poke
        the pipe with a single non-protocol byte to unblock a parked
        ConnectNamedPipe. Deliberately not a ShutdownForUpgrade frame, so a
        real installer request stays distinguishable from this self-unblock
        (the poke is answered status 1 and never reaches the queue)."""
        self._stop.set()
        try:
            _api.call_pipe(self.names.pipe, b"\x00", _REPLY_SIZE, 250)
        except OSError:
            pass

    def release(self) -> None:
        """Give up the election: release the mutex AND close our handle. The
        close matters as much as the release: a named mutex exists for as long
        as any handle to it does, so a successor started while this process is
        still unwinding (the relaunch path) would find it and demote itself to
        a secondary of a primary that no longer serves. Idempotent. Must run on
        the thread that called `acquire` (a mutex is owned by a thread)."""
        mutex, self._mutex = self._mutex, None
        if mutex:
            _api.release_mutex(mutex)
            _api.close_handle(mutex)


def acquire(names: InstanceNames) -> PrimaryInstance | SecondaryInstance:
    with _api.security_attributes(names.sid) as attributes:
        mutex, already_exists = _api.create_mutex(names.mutex, attributes)
    if already_exists:
        # Close explicitly: the named mutex lives as long as any handle does,
        # so a lingering secondary handle would keep it alive past the
        # primary's exit and make a later launch a secondary too.
        _api.close_handle(mutex)
        return SecondaryInstance(names)
    return PrimaryInstance(mutex, names)


def _answer(
    frame: bytes,
    requests: "queue.Queue[Request]",
    answer_timeout: float = _REQUEST_ANSWER_TIMEOUT_S,
) -> tuple[int, bool]:
    """Turn one received frame into `(status, stop_serving)`. A frame that
    does not decode is answered 1 and never reaches the run loop; a decoded
    command is queued and its status awaited. Pure (no Win32), so the wire
    contract is tested on every platform."""
    if not frame:
        return 1, False
    try:
        command = protocol.decode(frame)
    except protocol.ProtocolError:
        return 1, False
    response: "queue.Queue[int]" = queue.Queue(maxsize=1)
    requests.put(Request(command, response))
    try:
        status = response.get(timeout=answer_timeout)
    except queue.Empty:
        status = 1
    return status, isinstance(command, protocol.ShutdownForUpgrade)


def _read_frame(handle) -> bytes:
    """The client's one message, or b"" if it sent none inside the deadline.
    NOWAIT + poll (not a blocking ReadFile) bounds a slow or hung client
    instead of stalling the accept loop."""
    _api.set_pipe_nowait(handle)
    deadline = time.monotonic() + _CLIENT_READ_DEADLINE_S
    while True:
        try:
            frame = _api.read_pipe(handle, _PIPE_BUFFER_SIZE)
        except OSError:
            return b""
        if frame is not None:
            return frame
        if time.monotonic() >= deadline:
            return b""
        time.sleep(0.025)


def _serve_pipe(
    names: InstanceNames,
    requests: "queue.Queue[Request]",
    stop: threading.Event,
    log=None,
) -> None:
    delay = _RETRY_START
    failures = 0
    while not stop.is_set():
        try:
            with _api.security_attributes(names.sid) as attributes:
                handle = _api.create_pipe(names.pipe, attributes, _PIPE_BUFFER_SIZE, _REPLY_SIZE)
        except OSError as error:
            # FIRST_PIPE_INSTANCE races a just-disconnected client that still
            # holds its handle (transient ERROR_ACCESS_DENIED). Retry with
            # backoff; give up loudly only if it never clears.
            failures += 1
            if failures >= _GIVE_UP_AFTER_ATTEMPTS:
                if log is not None:
                    log(f"pipe server giving up after {failures} CreateNamedPipe failures: {error}")
                return
            if log is not None and failures == 1:
                log(f"CreateNamedPipe failed, retrying: {error}")
            if stop.wait(delay):
                return
            delay = min(delay * 2, _RETRY_CAP)
            continue
        failures = 0
        delay = _RETRY_START
        try:
            try:
                _api.connect_pipe(handle)
                status, should_stop = _answer(_read_frame(handle), requests)
                try:
                    _api.write_pipe(handle, struct.pack("<I", status))
                except OSError:
                    pass
                _api.disconnect_pipe(handle)
                if should_stop:
                    stop.set()
                    return
            except Exception as error:  # noqa: BLE001 - one broken client must not kill IPC
                # No caller to re-raise to: an uncaught exception here would
                # silently kill IPC for the rest of the session.
                if log is not None:
                    log(f"pipe client handling failed: {error}")
        finally:
            _api.close_handle(handle)


def reap_payload_processes(timeout: float) -> None:
    """--shutdown-for-upgrade sweep for when no primary is running: detached
    workers (template daemons) outlive the app by design and would hold
    payload\\ locked against the installer's rename."""
    _wait_payload_gone(time.monotonic() + timeout)


def _fold(path: str) -> str:
    """Case- and separator-insensitive form for comparing Windows paths
    (`os.path.normcase`, but also off Windows, where the tests run)."""
    return path.replace("/", "\\").lower()


def _wait_payload_gone(
    deadline: float,
    payload: str | None = None,
    *,
    processes=None,
    terminate=None,
    keep=None,
) -> None:
    """Block until no process whose image lives under the installed payload
    directory survives — except this helper and the launcher that spawned it —
    or raise TimeoutError at `deadline`. The mutex wait only proves the
    primary's owning thread ended; its process, the Job-killed server still
    holding the port, and any worker can keep handles open under payload\\ that
    would fail the installer's rename. Gated on the payload.complete marker so a
    developer running --shutdown-for-upgrade from a venv never sweeps it.

    The parent (the launcher in payload\\) is spared: it execs this helper and
    waits on it under the installer's ewWaitUntilTerminated Exec, so killing it
    would make that Exec report a failed shutdown.

    `processes` (-> [(pid, image)]), `terminate` (pid -> None) and `keep` are
    injectable so the sweep's decisions are tested without Win32."""
    if payload is None:
        payload = os.path.dirname(os.path.dirname(sys.executable))
    if not os.path.isfile(os.path.join(payload, "payload.complete")):
        return
    if processes is None:
        processes = _api.process_images
    if terminate is None:
        terminate = _api.terminate_pid
    if keep is None:
        keep = {os.getpid(), os.getppid()}
    prefix = _fold(payload).rstrip("\\") + "\\"
    while True:
        remaining = 0
        for pid, image in processes():
            if pid in keep or not _fold(image).startswith(prefix):
                continue
            remaining += 1
            terminate(pid)  # already exiting or lost the race: re-enumeration decides
        if remaining == 0:
            return
        if time.monotonic() >= deadline:
            raise TimeoutError("processes under the installed payload did not stop")
        time.sleep(0.1)
