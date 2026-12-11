"""sysmon's Windows backend (fused_render/sysmon/windows.py).

The parsing is pure and runs everywhere; the Win32 calls are exercised for
real on the Windows CI job (skipped elsewhere)."""
import os
import socket
import struct
import subprocess
import sys
import time

import pytest

from fused_render import capabilities
from fused_render.sysmon import detail, windows

WINDOWS_ONLY = pytest.mark.skipif(sys.platform != "win32", reason="calls the real Win32 process APIs")


def test_the_module_imports_and_the_row_is_on():
    assert capabilities.supported("system_monitor", "win32") is True
    for name in ("proc_sample", "parent_pid", "is_zombie", "descendants", "proc_args", "host_memory",
                 "host_cpu_ticks", "list_procs", "list_pids", "proc_ident", "start_time"):
        assert callable(getattr(windows, name)), name


def test_filetime_conversions():
    # 2020-01-01T00:00:00Z as a FILETIME.
    assert windows.filetime_to_epoch(132_223_104_000_000_000) == 1_577_836_800.0
    assert windows.filetime_to_ns(10_000_000) == 1_000_000_000  # 1 s of CPU


@pytest.mark.parametrize("cmd, want", [
    (r'"C:\Program Files\Python\python.exe" -m fused_render serve', [r"C:\Program Files\Python\python.exe", "-m", "fused_render", "serve"]),
    (r'node.exe "C:\a b\cli.js" --flag="x y"', ["node.exe", r"C:\a b\cli.js", "--flag=x y"]),
    (r'app.exe "a\\" b', ["app.exe", "a\\", "b"]),            # 2n backslashes before a quote -> n, quote closes
    (r'app.exe "a\"b" c', ["app.exe", 'a"b', "c"]),           # 2n+1 -> n and a literal quote
    (r'app.exe a\\b c\d', ["app.exe", r"a\\b", r"c\d"]),      # backslashes not before a quote are literal
    ('app.exe ""  x', ["app.exe", "", "x"]),                  # an empty quoted argument survives
    ('app.exe "a""b"', ["app.exe", 'a"b']),
    ("  spaced\t out  ", ["spaced", "out"]),
    ("", []),
])
def test_split_command_line_follows_the_c_runtime(cmd, want):
    assert windows.split_command_line(cmd) == want


def test_tree_walks_children_and_ignores_reused_parent_pids():
    rows = [(0, 0, "[System Process]"), (4, 0, "System"), (100, 4, "server"), (200, 100, "claude"),
            (300, 200, "botmcp"), (400, 100, "chrome"), (500, 999, "other"),
            (600, 100, "stale")]  # started BEFORE pid 100: its real parent died and 100 was reused
    assert windows.tree(rows, 100) == {200: 100, 300: 200, 400: 100, 600: 100}
    born = {100: 50, 200: 60, 300: 61, 400: 70, 600: 10}
    assert windows.tree(rows, 100, born.get) == {200: 100, 300: 200, 400: 100}
    # A process whose start cannot be read (another user's) is kept: better listed than lost.
    assert windows.tree(rows, 100, {100: 50, 200: 60}.get) == {200: 100, 300: 200, 400: 100, 600: 100}
    assert windows.tree(rows, 0) == {4: 0, 100: 4, 200: 100, 300: 200, 400: 100, 600: 100}  # pid 0 is not its own child
    assert windows.tree(rows, 12345) == {}


def _row4(pid, port):
    return struct.pack("<II", 2, 0) + struct.pack("!H", port) + b"\0\0" + struct.pack("<III", 0, 0, pid)


def _row6(pid, port):
    return bytes(16) + struct.pack("<I", 0) + struct.pack("!H", port) + b"\0\0" + bytes(16) + struct.pack("<IIII", 0, 0, 2, pid)


def test_parse_tcp_listeners_reads_network_order_ports():
    v4 = struct.pack("<I", 2) + _row4(1234, 8765) + _row4(77, 80)
    assert windows.parse_tcp_listeners(v4) == [(1234, 8765), (77, 80)]
    v6 = struct.pack("<I", 1) + _row6(1234, 443)
    assert windows.parse_tcp_listeners(v6, v6=True) == [(1234, 443)]
    assert windows.parse_tcp_listeners(b"") == []
    assert windows.parse_tcp_listeners(struct.pack("<I", 5) + _row4(1, 2)) == [(1, 2)]  # a short buffer stops, never raises


def test_detail_uses_the_backends_own_port_reader_when_it_has_one(monkeypatch):
    from fused_render import sysmon

    class Backend:
        @staticmethod
        def listening_ports(pids):
            return [9000] if pids == [5, 7] else []

    monkeypatch.setattr(sysmon, "backend", Backend)
    monkeypatch.setattr(detail.subprocess, "run", lambda *a, **k: pytest.fail("ran lsof"))
    assert detail.lsof_ports([7, 5, 5]) == [9000]


def test_venv_of_knows_the_windows_layout():
    exe = os.path.join(os.sep, "proj", ".venv", "Scripts", "python.exe")
    assert detail._venv_of([exe]) == os.path.join(os.sep, "proj", ".venv")


# ------------------------------------------------------------ real Windows ---
@WINDOWS_ONLY
def test_backend_is_loaded_on_windows():
    from fused_render import sysmon
    assert sysmon.backend is windows and sysmon.SUPPORTED


@WINDOWS_ONLY
def test_lists_this_process_and_a_child():
    me = os.getpid()
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)", "marker arg"])
    try:
        assert me in windows.list_pids() and child.pid in windows.list_pids()
        ident = windows.proc_ident(child.pid)
        assert ident is not None and ident.ppid == me and "python" in ident.name.lower()
        assert abs(ident.start - time.time()) < 300
        assert windows.parent_pid(child.pid) == me
        assert windows.descendants(me).get(child.pid) == me
        assert not windows.is_zombie(child.pid)
        s = windows.proc_sample(child.pid)
        assert s is not None and s.rss > 1_000_000 and s.footprint > 0 and s.cpu_ns >= 0
        assert s.start == windows.proc_sample(child.pid).start  # the recycled-pid stamp is stable
        args = windows.proc_args(child.pid)
        assert args and args[-1] == "marker arg" and "-c" in args
        mine = windows.proc_sample(me)
        assert mine is not None and mine.cpu_ns > 0
    finally:
        child.kill()
        child.wait(timeout=30)
    deadline = time.monotonic() + 30
    while not windows.is_zombie(child.pid) and time.monotonic() < deadline:
        time.sleep(0.1)
    assert windows.is_zombie(child.pid)
    assert windows.proc_sample(2 ** 30) is None and windows.is_zombie(2 ** 30)


@WINDOWS_ONLY
def test_host_figures():
    mem = windows.host_memory()
    assert mem and 0 < mem["used"] < mem["total"]
    a = windows.host_cpu_ticks()
    assert a and a[2] > 0 and a[0] >= 0 and a[1] >= 0


@WINDOWS_ONLY
def test_listening_ports_finds_our_own_listener():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as srv:
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        port = srv.getsockname()[1]
        assert port in windows.listening_ports([os.getpid()])
        assert port in detail.lsof_ports([os.getpid()])
    assert windows.listening_ports([]) == []


@WINDOWS_ONLY
def test_the_sampler_reports_this_process():
    from fused_render.sysmon.sampler import Sampler
    s = Sampler(root_pid=os.getpid())
    assert s.supported
    s.sample()
    rows = s.payload()["procs"]
    assert any(r["pid"] == os.getpid() for r in rows)
