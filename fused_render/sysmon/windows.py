"""Windows backend: the Toolhelp snapshot for who exists and who started whom,
`GetProcessTimes` / `GetProcessMemoryInfo` for CPU and memory, ntdll for a
process's command line, iphlpapi for listening ports. ctypes only, no new
dependency (psutil is not one of ours).

Same functions as macos.py and linux.py. Memory: `footprint` is the private
commit (Task Manager's "Commit size", the closest thing to macOS's footprint),
`rss` the working set. A process this user may not open (another user's, a
protected system process) is still listed by the snapshot but has no sample,
exactly as on the other two.

Import-safe everywhere: nothing touches `ctypes.windll` until a function is
called. The byte-level parsing (`filetime_*`, `split_command_line`,
`parse_tcp_listeners`, `tree`) is pure and tested on Linux; the calls
themselves are exercised by the Windows CI job.
"""
from __future__ import annotations

import struct
import threading
import time

from fused_render.sysmon.common import ProcIdent, ProcSample, walk_descendants

# 100 ns ticks between 1601-01-01 (FILETIME's zero) and 1970-01-01.
_EPOCH_DELTA_100NS = 116_444_736_000_000_000
_QUERY_LIMITED = 0x1000          # PROCESS_QUERY_LIMITED_INFORMATION
_STILL_ACTIVE = 259
_ACCESS_DENIED = 5
_TH32CS_SNAPPROCESS = 0x2
_CMDLINE_INFO = 60               # ProcessCommandLineInformation (Windows 8.1+)
_CMDLINE_BUF = 66_000            # UNICODE_STRING + the longest command line (32767 WCHARs)
_SNAPSHOT_TTL_S = 0.5
_MAX_PATH = 260


# ------------------------------------------------------------------- pure ---
def filetime_to_epoch(ft: int) -> float:
    """A FILETIME (100 ns since 1601) as epoch seconds."""
    return (ft - _EPOCH_DELTA_100NS) / 1e7


def filetime_to_ns(ft: int) -> int:
    """A FILETIME duration (kernel / user time) in nanoseconds."""
    return ft * 100


def split_command_line(cmd: str) -> list[str]:
    """A Windows command line as argv, by the C runtime's rules
    (`CommandLineToArgvW`): spaces separate, double quotes group, backslashes
    are literal except before a quote (2n -> n backslashes, 2n+1 -> n and a
    literal quote)."""
    out: list[str] = []
    cur: list[str] = []
    in_quotes = False
    have = False
    i, n = 0, len(cmd)
    while i < n:
        ch = cmd[i]
        if ch == "\\":
            j = i
            while j < n and cmd[j] == "\\":
                j += 1
            slashes = j - i
            if j < n and cmd[j] == '"':
                cur.append("\\" * (slashes // 2))
                if slashes % 2:
                    cur.append('"')
                    i = j + 1
                else:
                    i = j
            else:
                cur.append("\\" * slashes)
                i = j
            have = True
            continue
        if ch == '"':
            if in_quotes and i + 1 < n and cmd[i + 1] == '"':
                cur.append('"')  # "" inside quotes is one literal quote
                i += 2
                continue
            in_quotes = not in_quotes
            have = True
        elif ch in " \t" and not in_quotes:
            if have:
                out.append("".join(cur))
                cur, have = [], False
        else:
            cur.append(ch)
            have = True
        i += 1
    if have:
        out.append("".join(cur))
    return out


def tree(rows, root: int, started=None) -> dict[int, int]:
    """pid -> ppid for every descendant of `root`, from snapshot rows
    `(pid, ppid, name)`. Windows never clears a dead parent's pid from its
    children and reuses pids quickly, so a "child" older than its parent is
    someone else's orphan: with `started(pid) -> stamp or None` given, such a
    row is left out."""
    children: dict[int, list[int]] = {}
    for pid, ppid, _name in rows:
        if pid and pid != ppid:
            children.setdefault(ppid, []).append(pid)

    def kids(parent: int):
        found = children.get(parent, [])
        if started is None:
            return found
        born = started(parent)
        if born is None:
            return found
        out = []
        for pid in found:
            t = started(pid)
            if t is None or t >= born:
                out.append(pid)
        return out

    return walk_descendants(root, kids)


def parse_tcp_listeners(buf: bytes, v6: bool = False) -> list[tuple[int, int]]:
    """`(pid, port)` for every row of a `GetExtendedTcpTable` listener table
    (MIB_TCPTABLE_OWNER_PID, or MIB_TCP6TABLE_OWNER_PID with `v6`). Ports are
    stored in network byte order in the low 16 bits of a DWORD."""
    if len(buf) < 4:
        return []
    (count,) = struct.unpack_from("<I", buf, 0)
    size = 56 if v6 else 24
    out = []
    for i in range(count):
        off = 4 + i * size
        if off + size > len(buf):
            break
        if v6:  # ucLocalAddr[16] dwLocalScopeId dwLocalPort ucRemoteAddr[16] dwRemoteScopeId dwRemotePort dwState dwOwningPid
            port_raw, = struct.unpack_from("<I", buf, off + 20)
            pid, = struct.unpack_from("<I", buf, off + 52)
        else:   # dwState dwLocalAddr dwLocalPort dwRemoteAddr dwRemotePort dwOwningPid
            port_raw, = struct.unpack_from("<I", buf, off + 8)
            pid, = struct.unpack_from("<I", buf, off + 20)
        port = ((port_raw & 0xFF) << 8) | ((port_raw >> 8) & 0xFF)
        out.append((pid, port))
    return out


# ----------------------------------------------------------------- win32 ---
_api = None
_api_lock = threading.Lock()


class _Api:
    """The DLLs with their prototypes declared once (64-bit handles are
    truncated by ctypes' default `int` return type otherwise)."""

    def __init__(self):
        import ctypes
        from ctypes import wintypes

        self.ctypes = ctypes
        self.wintypes = wintypes
        k = self.k32 = ctypes.WinDLL("kernel32", use_last_error=True)

        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
                        ("th32ProcessID", wintypes.DWORD), ("th32DefaultHeapID", ctypes.c_size_t),
                        ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                        ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", wintypes.LONG),
                        ("dwFlags", wintypes.DWORD), ("szExeFile", wintypes.WCHAR * _MAX_PATH)]

        class PROCESS_MEMORY_COUNTERS_EX(ctypes.Structure):
            _fields_ = [("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD),
                        ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
                        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
                        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                        ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t),
                        ("PrivateUsage", ctypes.c_size_t)]

        class MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [("dwLength", wintypes.DWORD), ("dwMemoryLoad", wintypes.DWORD),
                        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

        class UNICODE_STRING(ctypes.Structure):
            _fields_ = [("Length", wintypes.USHORT), ("MaximumLength", wintypes.USHORT),
                        ("Buffer", ctypes.c_void_p)]

        self.PROCESSENTRY32W = PROCESSENTRY32W
        self.PROCESS_MEMORY_COUNTERS_EX = PROCESS_MEMORY_COUNTERS_EX
        self.MEMORYSTATUSEX = MEMORYSTATUSEX
        self.UNICODE_STRING = UNICODE_STRING
        FT = wintypes.FILETIME
        P = ctypes.POINTER

        k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k.OpenProcess.restype = wintypes.HANDLE
        k.CloseHandle.argtypes = [wintypes.HANDLE]
        k.CloseHandle.restype = wintypes.BOOL
        k.GetExitCodeProcess.argtypes = [wintypes.HANDLE, P(wintypes.DWORD)]
        k.GetExitCodeProcess.restype = wintypes.BOOL
        k.GetProcessTimes.argtypes = [wintypes.HANDLE, P(FT), P(FT), P(FT), P(FT)]
        k.GetProcessTimes.restype = wintypes.BOOL
        k.GetSystemTimes.argtypes = [P(FT), P(FT), P(FT)]
        k.GetSystemTimes.restype = wintypes.BOOL
        k.GlobalMemoryStatusEx.argtypes = [P(MEMORYSTATUSEX)]
        k.GlobalMemoryStatusEx.restype = wintypes.BOOL
        k.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
        k.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        k.Process32FirstW.argtypes = [wintypes.HANDLE, P(PROCESSENTRY32W)]
        k.Process32FirstW.restype = wintypes.BOOL
        k.Process32NextW.argtypes = [wintypes.HANDLE, P(PROCESSENTRY32W)]
        k.Process32NextW.restype = wintypes.BOOL
        # K32GetProcessMemoryInfo lives in kernel32 since Windows 7 (psapi forwards to it).
        k.K32GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, P(PROCESS_MEMORY_COUNTERS_EX), wintypes.DWORD]
        k.K32GetProcessMemoryInfo.restype = wintypes.BOOL

        n = self.ntdll = ctypes.WinDLL("ntdll")
        n.NtQueryInformationProcess.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p,
                                                wintypes.ULONG, P(wintypes.ULONG)]
        n.NtQueryInformationProcess.restype = ctypes.c_long

        ip = self.iphlpapi = ctypes.WinDLL("iphlpapi")
        ip.GetExtendedTcpTable.argtypes = [ctypes.c_void_p, P(wintypes.DWORD), wintypes.BOOL,
                                           wintypes.ULONG, ctypes.c_int, wintypes.ULONG]
        ip.GetExtendedTcpTable.restype = wintypes.DWORD

    def ft(self, value) -> int:
        return (value.dwHighDateTime << 32) | value.dwLowDateTime


def _win() -> _Api:
    global _api
    if _api is None:
        with _api_lock:
            if _api is None:
                _api = _Api()
    return _api


class _Handle:
    """`OpenProcess` as a context manager; `.h` is None when the process is
    gone or not ours to open, `.denied` tells the two apart."""

    def __init__(self, pid: int):
        a = _win()
        self.a = a
        self.h = a.k32.OpenProcess(_QUERY_LIMITED, False, int(pid)) or None
        self.denied = self.h is None and a.ctypes.get_last_error() == _ACCESS_DENIED

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        if self.h is not None:
            self.a.k32.CloseHandle(self.h)


def _times(a: _Api, h) -> tuple[int, int, int] | None:
    """(creation FILETIME, kernel 100ns, user 100ns) for an open process."""
    FT = a.wintypes.FILETIME
    created, exited, kernel, user = FT(), FT(), FT(), FT()
    byref = a.ctypes.byref
    if not a.k32.GetProcessTimes(h, byref(created), byref(exited), byref(kernel), byref(user)):
        return None
    return a.ft(created), a.ft(kernel), a.ft(user)


def proc_sample(pid: int) -> ProcSample | None:
    with _Handle(pid) as p:
        if p.h is None:
            return None
        a = p.a
        t = _times(a, p.h)
        if t is None:
            return None
        mem = a.PROCESS_MEMORY_COUNTERS_EX()
        mem.cb = a.ctypes.sizeof(mem)
        if not a.k32.K32GetProcessMemoryInfo(p.h, a.ctypes.byref(mem), mem.cb):
            return None
        created, kernel, user = t
        return ProcSample(int(pid), filetime_to_ns(kernel + user), int(mem.PrivateUsage),
                          int(mem.WorkingSetSize), created)


def _created(pid: int) -> int | None:
    with _Handle(pid) as p:
        if p.h is None:
            return None
        t = _times(p.a, p.h)
        return t[0] if t else None


def start_time(pid: int) -> float | None:
    created = _created(pid)
    return filetime_to_epoch(created) if created else None


def is_zombie(pid: int) -> bool:
    """Gone, or exited with a handle still open somewhere (Windows' zombie)."""
    with _Handle(pid) as p:
        if p.h is None:
            return not p.denied  # denied = alive, someone else's
        code = p.a.wintypes.DWORD()
        if not p.a.k32.GetExitCodeProcess(p.h, p.a.ctypes.byref(code)):
            return False
        return code.value != _STILL_ACTIVE


_snap: tuple[float, list] = (0.0, [])
_snap_lock = threading.Lock()


def snapshot(max_age_s: float = _SNAPSHOT_TTL_S) -> list[tuple[int, int, str]]:
    """`(pid, ppid, exe name)` for every process on the machine. Kept for
    `max_age_s`: one sampler pass asks for parents and trees many times."""
    global _snap
    now = time.monotonic()
    with _snap_lock:
        if max_age_s and now - _snap[0] < max_age_s and _snap[1]:
            return _snap[1]
    a = _win()
    rows: list[tuple[int, int, str]] = []
    handle = a.k32.CreateToolhelp32Snapshot(_TH32CS_SNAPPROCESS, 0)
    if not handle or handle == a.wintypes.HANDLE(-1).value:
        return rows
    try:
        entry = a.PROCESSENTRY32W()
        entry.dwSize = a.ctypes.sizeof(entry)
        ok = a.k32.Process32FirstW(handle, a.ctypes.byref(entry))
        while ok:
            rows.append((int(entry.th32ProcessID), int(entry.th32ParentProcessID), entry.szExeFile))
            ok = a.k32.Process32NextW(handle, a.ctypes.byref(entry))
    finally:
        a.k32.CloseHandle(handle)
    with _snap_lock:
        _snap = (now, rows)
    return rows


def parent_pid(pid: int) -> int | None:
    for p, ppid, _name in snapshot():
        if p == pid:
            return ppid
    return None


def descendants(root: int) -> dict[int, int]:
    stamps: dict[int, int | None] = {}

    def started(pid: int):
        if pid not in stamps:
            stamps[pid] = _created(pid)
        return stamps[pid]

    return tree(snapshot(0), int(root), started)


def _ident(pid: int, ppid: int, name: str) -> ProcIdent:
    created = _created(pid) if pid else None
    # No uid on Windows: None, which the Monitor shows as an empty User cell.
    return ProcIdent(pid, ppid, None, filetime_to_epoch(created) if created else 0.0, name, False)  # type: ignore[arg-type]


def proc_ident(pid: int) -> ProcIdent | None:
    for p, ppid, name in snapshot():
        if p == pid:
            return _ident(p, ppid, name)
    return None


def list_procs() -> list[ProcIdent]:
    return [_ident(pid, ppid, name) for pid, ppid, name in snapshot(0)]


def list_pids() -> list[int]:
    return [pid for pid, _ppid, _name in snapshot(0)]


def command_line(pid: int) -> str | None:
    """The process's command line as one string, or None (gone, not ours)."""
    with _Handle(pid) as p:
        if p.h is None:
            return None
        a = p.a
        buf = a.ctypes.create_string_buffer(_CMDLINE_BUF)
        got = a.wintypes.ULONG(0)
        status = a.ntdll.NtQueryInformationProcess(p.h, _CMDLINE_INFO, buf, _CMDLINE_BUF, a.ctypes.byref(got))
        if status != 0:
            return None
        us = a.UNICODE_STRING.from_buffer(buf)
        if not us.Buffer or not us.Length:
            return None
        return a.ctypes.wstring_at(us.Buffer, us.Length // 2)


def proc_args(pid: int, limit: int | None = None) -> list[str] | None:
    cmd = command_line(pid)
    if not cmd:
        return None
    if limit:
        cmd = cmd[:limit]
    return split_command_line(cmd) or None


def host_memory() -> dict | None:
    a = _win()
    st = a.MEMORYSTATUSEX()
    st.dwLength = a.ctypes.sizeof(st)
    if not a.k32.GlobalMemoryStatusEx(a.ctypes.byref(st)):
        return None
    total = int(st.ullTotalPhys)
    if not total:
        return None
    used = total - int(st.ullAvailPhys)
    return {"total": total, "used": used, "app": used, "wired": None, "compressed": None}


def host_cpu_ticks() -> tuple[int, int, int] | None:
    """(user, system, total) in 100 ns units. Windows counts idle time inside
    kernel time, so system = kernel - idle and total = kernel + user."""
    a = _win()
    FT = a.wintypes.FILETIME
    idle, kernel, user = FT(), FT(), FT()
    byref = a.ctypes.byref
    if not a.k32.GetSystemTimes(byref(idle), byref(kernel), byref(user)):
        return None
    i, k, u = a.ft(idle), a.ft(kernel), a.ft(user)
    return u, k - i, k + u


def listening_ports(pids) -> list[int]:
    """TCP ports any of `pids` listens on (what `lsof -iTCP -sTCP:LISTEN`
    answers elsewhere), IPv4 and IPv6."""
    want = {int(p) for p in pids}
    if not want:
        return []
    a = _win()
    found: set[int] = set()
    for family, v6 in ((2, False), (23, True)):   # AF_INET, AF_INET6
        size = a.wintypes.DWORD(0)
        # TCP_TABLE_OWNER_PID_LISTENER = 3. The first call sizes the table.
        a.iphlpapi.GetExtendedTcpTable(None, a.ctypes.byref(size), False, family, 3, 0)
        for _ in range(3):  # the table can grow between the two calls
            buf = a.ctypes.create_string_buffer(size.value or 4)
            rc = a.iphlpapi.GetExtendedTcpTable(buf, a.ctypes.byref(size), False, family, 3, 0)
            if rc == 0:
                found.update(port for pid, port in parse_tcp_listeners(buf.raw, v6) if pid in want)
                break
            if rc != 122:  # ERROR_INSUFFICIENT_BUFFER
                break
    return sorted(found)
