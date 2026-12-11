"""The Win32 calls the supervisor backend makes, as small Python functions.

ctypes over kernel32 / advapi32 / ntdll. Every failure is raised as an
`OSError` carrying `.winerror`, so callers handle one exception family and the
run loop needs no backend-specific exception type.

Import-safe everywhere: a DLL is opened on first call, never at import
(`ctypes.WinDLL` does not exist off Windows). The structures use fixed-width
ctypes types rather than `ctypes.wintypes` (whose DWORD is 8 bytes on Linux),
so their layout is the Win64 one on any 64-bit host and a Linux test can check
it.
"""
from __future__ import annotations

import contextlib
import ctypes
import functools
from ctypes import POINTER, Structure, byref, c_int32, c_int64, c_size_t, c_uint32, c_uint64, c_void_p, c_wchar_p

BOOL = c_int32
DWORD = c_uint32
HANDLE = c_void_p

INVALID_HANDLE_VALUE = c_void_p(-1).value

ERROR_ACCESS_DENIED = 5
ERROR_ALREADY_EXISTS = 183
ERROR_NO_DATA = 232
ERROR_PIPE_CONNECTED = 535

WAIT_OBJECT_0 = 0x0
WAIT_ABANDONED = 0x80
WAIT_TIMEOUT = 0x102

SYNCHRONIZE = 0x0010_0000
MUTEX_MODIFY_STATE = 0x0001
TOKEN_QUERY = 0x0008
_TOKEN_USER = 1  # TOKEN_INFORMATION_CLASS.TokenUser
_SDDL_REVISION_1 = 1

PIPE_ACCESS_DUPLEX = 0x3
FILE_FLAG_FIRST_PIPE_INSTANCE = 0x0008_0000
PIPE_TYPE_MESSAGE = 0x4
PIPE_READMODE_MESSAGE = 0x2
PIPE_NOWAIT = 0x1
PIPE_REJECT_REMOTE_CLIENTS = 0x8

JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x0800
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
_JOB_EXTENDED_LIMIT_INFORMATION = 9  # JOBOBJECTINFOCLASS

PROCESS_TERMINATE = 0x0001
PROCESS_SET_QUOTA = 0x0100
PROCESS_SUSPEND_RESUME = 0x0800
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000


class SECURITY_ATTRIBUTES(Structure):
    _fields_ = [
        ("nLength", DWORD),
        ("lpSecurityDescriptor", c_void_p),
        ("bInheritHandle", BOOL),
    ]


class IO_COUNTERS(Structure):
    _fields_ = [
        ("ReadOperationCount", c_uint64),
        ("WriteOperationCount", c_uint64),
        ("OtherOperationCount", c_uint64),
        ("ReadTransferCount", c_uint64),
        ("WriteTransferCount", c_uint64),
        ("OtherTransferCount", c_uint64),
    ]


class JOBOBJECT_BASIC_LIMIT_INFORMATION(Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", c_int64),
        ("PerJobUserTimeLimit", c_int64),
        ("LimitFlags", DWORD),
        ("MinimumWorkingSetSize", c_size_t),
        ("MaximumWorkingSetSize", c_size_t),
        ("ActiveProcessLimit", DWORD),
        ("Affinity", c_size_t),
        ("PriorityClass", DWORD),
        ("SchedulingClass", DWORD),
    ]


class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(Structure):
    _fields_ = [
        ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ("IoInfo", IO_COUNTERS),
        ("ProcessMemoryLimit", c_size_t),
        ("JobMemoryLimit", c_size_t),
        ("PeakProcessMemoryUsed", c_size_t),
        ("PeakJobMemoryUsed", c_size_t),
    ]


def _bind(dll, name, restype, *argtypes):
    fn = getattr(dll, name)
    fn.restype = restype
    fn.argtypes = argtypes


@functools.lru_cache(maxsize=None)
def _kernel32():
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    sa = POINTER(SECURITY_ATTRIBUTES)
    pdword = POINTER(DWORD)
    _bind(k, "CloseHandle", BOOL, HANDLE)
    _bind(k, "LocalFree", c_void_p, c_void_p)
    _bind(k, "GetCurrentProcess", HANDLE)
    _bind(k, "CreateMutexW", HANDLE, sa, BOOL, c_wchar_p)
    _bind(k, "OpenMutexW", HANDLE, DWORD, BOOL, c_wchar_p)
    _bind(k, "ReleaseMutex", BOOL, HANDLE)
    _bind(k, "WaitForSingleObject", DWORD, HANDLE, DWORD)
    _bind(k, "CreateNamedPipeW", HANDLE, c_wchar_p, DWORD, DWORD, DWORD, DWORD, DWORD, DWORD, sa)
    _bind(k, "ConnectNamedPipe", BOOL, HANDLE, c_void_p)
    _bind(k, "DisconnectNamedPipe", BOOL, HANDLE)
    _bind(k, "SetNamedPipeHandleState", BOOL, HANDLE, pdword, pdword, pdword)
    _bind(k, "WaitNamedPipeW", BOOL, c_wchar_p, DWORD)
    _bind(k, "CallNamedPipeW", BOOL, c_wchar_p, c_void_p, DWORD, c_void_p, DWORD, pdword, DWORD)
    _bind(k, "ReadFile", BOOL, HANDLE, c_void_p, DWORD, pdword, c_void_p)
    _bind(k, "WriteFile", BOOL, HANDLE, c_void_p, DWORD, pdword, c_void_p)
    _bind(k, "CreateJobObjectW", HANDLE, sa, c_wchar_p)
    _bind(k, "SetInformationJobObject", BOOL, HANDLE, c_int32, c_void_p, DWORD)
    _bind(k, "QueryInformationJobObject", BOOL, HANDLE, c_int32, c_void_p, DWORD, pdword)
    _bind(k, "AssignProcessToJobObject", BOOL, HANDLE, HANDLE)
    _bind(k, "TerminateJobObject", BOOL, HANDLE, DWORD)
    _bind(k, "IsProcessInJob", BOOL, HANDLE, HANDLE, POINTER(BOOL))
    _bind(k, "OpenProcess", HANDLE, DWORD, BOOL, DWORD)
    _bind(k, "TerminateProcess", BOOL, HANDLE, DWORD)
    _bind(k, "QueryFullProcessImageNameW", BOOL, HANDLE, DWORD, c_wchar_p, pdword)
    _bind(k, "K32EnumProcesses", BOOL, c_void_p, DWORD, pdword)
    return k


@functools.lru_cache(maxsize=None)
def _advapi32():
    a = ctypes.WinDLL("advapi32", use_last_error=True)
    _bind(a, "OpenProcessToken", BOOL, HANDLE, DWORD, POINTER(HANDLE))
    _bind(a, "GetTokenInformation", BOOL, HANDLE, c_int32, c_void_p, DWORD, POINTER(DWORD))
    _bind(a, "ConvertSidToStringSidW", BOOL, c_void_p, POINTER(c_void_p))
    _bind(a, "ConvertStringSecurityDescriptorToSecurityDescriptorW",
          BOOL, c_wchar_p, DWORD, POINTER(c_void_p), POINTER(DWORD))
    return a


@functools.lru_cache(maxsize=None)
def _ntdll():
    n = ctypes.WinDLL("ntdll")
    _bind(n, "NtResumeProcess", c_int32, HANDLE)
    return n


def error(what: str, code: int | None = None) -> OSError:
    """The OSError for a failed Win32 call: `code`, or the calling thread's
    last error. Built by `ctypes.WinError` on Windows, so it is the right
    OSError subclass (PermissionError for 5, FileNotFoundError for 2)."""
    if code is None:
        code = ctypes.get_last_error()
    make = getattr(ctypes, "WinError", None)
    if make is not None:
        exc = make(code)
        exc.strerror = f"{what}: {exc.strerror}"
        return exc
    exc = OSError(code, f"{what}: Win32 error {code}")
    exc.winerror = code  # type: ignore[attr-defined]
    return exc


def close_handle(handle) -> None:
    if handle:
        _kernel32().CloseHandle(handle)


# ------------------------------------------------------------------ security

def current_user_sid() -> str:
    """The string SID (S-1-5-21-...) of the user this process runs as."""
    k, a = _kernel32(), _advapi32()
    token = HANDLE()
    if not a.OpenProcessToken(k.GetCurrentProcess(), TOKEN_QUERY, byref(token)):
        raise error("OpenProcessToken")
    try:
        # TOKEN_USER is one SID_AND_ATTRIBUTES whose first member points at the
        # SID stored later in the same buffer. A SID is at most 68 bytes.
        buf = ctypes.create_string_buffer(256)
        needed = DWORD()
        if not a.GetTokenInformation(token, _TOKEN_USER, buf, len(buf), byref(needed)):
            raise error("GetTokenInformation")
        psid = ctypes.cast(buf, POINTER(c_void_p))[0]
        text = c_void_p()
        if not a.ConvertSidToStringSidW(psid, byref(text)):
            raise error("ConvertSidToStringSid")
        try:
            return ctypes.wstring_at(text.value)
        finally:
            k.LocalFree(text)
    finally:
        k.CloseHandle(token)


def sddl_for(sid: str) -> str:
    """Protected DACL granting full access to SYSTEM and to `sid` only: another
    user on the machine can neither open the mutex nor connect to the pipe."""
    return f"D:P(A;;GA;;;SY)(A;;GA;;;{sid})"


@contextlib.contextmanager
def security_attributes(sid: str):
    """A SECURITY_ATTRIBUTES pointer carrying `sddl_for(sid)`, valid inside the
    `with` (the kernel copies the descriptor when the object is created)."""
    descriptor = c_void_p()
    if not _advapi32().ConvertStringSecurityDescriptorToSecurityDescriptorW(
        sddl_for(sid), _SDDL_REVISION_1, byref(descriptor), None
    ):
        raise error("ConvertStringSecurityDescriptorToSecurityDescriptor")
    try:
        attributes = SECURITY_ATTRIBUTES(
            ctypes.sizeof(SECURITY_ATTRIBUTES), descriptor.value, False
        )
        yield byref(attributes)
    finally:
        _kernel32().LocalFree(descriptor)


# --------------------------------------------------------------------- mutex

def create_mutex(name: str, attributes) -> tuple[int, bool]:
    """Create-or-open the named mutex, asking for initial ownership. Returns
    `(handle, already_existed)`; ownership is granted only when it did not."""
    ctypes.set_last_error(0)
    handle = _kernel32().CreateMutexW(attributes, True, name)
    code = ctypes.get_last_error()
    if not handle:
        raise error("CreateMutex", code)
    return handle, code == ERROR_ALREADY_EXISTS


def open_mutex(name: str) -> int | None:
    """A handle to an existing named mutex that can wait on it and release it
    (ReleaseMutex needs MUTEX_MODIFY_STATE), or None if the mutex is gone."""
    return _kernel32().OpenMutexW(SYNCHRONIZE | MUTEX_MODIFY_STATE, False, name) or None


def release_mutex(handle) -> bool:
    return bool(_kernel32().ReleaseMutex(handle))


def wait(handle, timeout_ms: int) -> int:
    """WaitForSingleObject: WAIT_OBJECT_0, WAIT_ABANDONED or WAIT_TIMEOUT."""
    return _kernel32().WaitForSingleObject(handle, max(0, int(timeout_ms)))


# ---------------------------------------------------------------- named pipe

def create_pipe(name: str, attributes, in_buffer: int, out_buffer: int) -> int:
    """One message-mode, local-only, single-instance server end of `name`."""
    handle = _kernel32().CreateNamedPipeW(
        name,
        PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_REJECT_REMOTE_CLIENTS,
        1,
        out_buffer,
        in_buffer,
        0,
        attributes,
    )
    if not handle or handle == INVALID_HANDLE_VALUE:
        raise error("CreateNamedPipe")
    return handle


def connect_pipe(handle) -> None:
    """Block until a client connects (one that connected first is fine)."""
    if not _kernel32().ConnectNamedPipe(handle, None):
        code = ctypes.get_last_error()
        if code != ERROR_PIPE_CONNECTED:
            raise error("ConnectNamedPipe", code)


def set_pipe_nowait(handle) -> None:
    mode = DWORD(PIPE_READMODE_MESSAGE | PIPE_NOWAIT)
    if not _kernel32().SetNamedPipeHandleState(handle, byref(mode), None, None):
        raise error("SetNamedPipeHandleState")


def read_pipe(handle, size: int) -> bytes | None:
    """One message from a NOWAIT pipe; None while the client has not written
    yet. Any other failure (client gone, oversized message) raises."""
    buf = ctypes.create_string_buffer(size)
    got = DWORD()
    if _kernel32().ReadFile(handle, buf, size, byref(got), None):
        return buf.raw[: got.value]
    code = ctypes.get_last_error()
    if code == ERROR_NO_DATA:
        return None
    raise error("ReadFile", code)


def write_pipe(handle, data: bytes) -> None:
    written = DWORD()
    if not _kernel32().WriteFile(handle, data, len(data), byref(written), None):
        raise error("WriteFile")


def disconnect_pipe(handle) -> None:
    _kernel32().DisconnectNamedPipe(handle)


def wait_pipe(name: str, timeout_ms: int) -> bool:
    """True once a server instance of `name` exists and is free to connect."""
    return bool(_kernel32().WaitNamedPipeW(name, timeout_ms))


def call_pipe(name: str, message: bytes, reply_size: int, timeout_ms: int) -> bytes:
    """Connect, write one message, read one reply, close (CallNamedPipe)."""
    reply = ctypes.create_string_buffer(reply_size)
    got = DWORD()
    if not _kernel32().CallNamedPipeW(
        name, message, len(message), reply, reply_size, byref(got), timeout_ms
    ):
        raise error("CallNamedPipe")
    return reply.raw[: got.value]


# ----------------------------------------------------------------- job object

def create_job(limit_flags: int) -> int:
    """An anonymous (private, non-inheritable) Job Object with `limit_flags`."""
    k = _kernel32()
    handle = k.CreateJobObjectW(None, None)
    if not handle:
        raise error("CreateJobObject")
    info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
    info.BasicLimitInformation.LimitFlags = limit_flags
    if not k.SetInformationJobObject(
        handle, _JOB_EXTENDED_LIMIT_INFORMATION, byref(info), ctypes.sizeof(info)
    ):
        code = ctypes.get_last_error()
        k.CloseHandle(handle)
        raise error("SetInformationJobObject", code)
    return handle


def job_limit_flags(handle) -> int:
    info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
    if not _kernel32().QueryInformationJobObject(
        handle, _JOB_EXTENDED_LIMIT_INFORMATION, byref(info), ctypes.sizeof(info), None
    ):
        raise error("QueryInformationJobObject")
    return info.BasicLimitInformation.LimitFlags


def assign_to_job(job, process) -> None:
    if not _kernel32().AssignProcessToJobObject(job, process):
        raise error("AssignProcessToJobObject")


def terminate_job(job) -> None:
    _kernel32().TerminateJobObject(job, 1)


def process_in_job(process, job) -> bool:
    """Whether `process` (a handle with query access) runs inside `job`."""
    result = BOOL()
    if not _kernel32().IsProcessInJob(process, job, byref(result)):
        raise error("IsProcessInJob")
    return bool(result.value)


# ------------------------------------------------------------------ processes

def open_process(pid: int, access: int) -> int:
    handle = _kernel32().OpenProcess(access, False, pid)
    if not handle:
        raise error("OpenProcess")
    return handle


def resume_process(process) -> None:
    """Resume every thread of a process created with CREATE_SUSPENDED. The
    handle needs PROCESS_SUSPEND_RESUME."""
    status = _ntdll().NtResumeProcess(process)
    if status < 0:
        raise OSError(f"NtResumeProcess failed (NTSTATUS {status & 0xFFFFFFFF:#010x})")


def terminate_pid(pid: int) -> bool:
    """Best-effort TerminateProcess by pid; False when it could not be opened
    or was already exiting."""
    k = _kernel32()
    handle = k.OpenProcess(PROCESS_TERMINATE, False, pid)
    if not handle:
        return False
    try:
        return bool(k.TerminateProcess(handle, 1))
    finally:
        k.CloseHandle(handle)


def process_images() -> list[tuple[int, str]]:
    """`(pid, image path)` for every process this user may query. A process
    that cannot be opened (another user's, a protected one) is left out."""
    k = _kernel32()
    count = 4096
    while True:
        pids = (DWORD * count)()
        used = DWORD()
        if not k.K32EnumProcesses(pids, ctypes.sizeof(pids), byref(used)):
            raise error("EnumProcesses")
        if used.value < ctypes.sizeof(pids):
            break
        count *= 2
    found = []
    for pid in pids[: used.value // ctypes.sizeof(DWORD)]:
        handle = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            continue
        try:
            buf = ctypes.create_unicode_buffer(32768)
            size = DWORD(len(buf))
            if k.QueryFullProcessImageNameW(handle, 0, buf, byref(size)):
                found.append((pid, buf.value))
        finally:
            k.CloseHandle(handle)
    return found
