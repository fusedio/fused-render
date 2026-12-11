"""The Windows sections of a diagnostics bundle (fused_render/_win32_diagnostics.py):
memory and the app's own processes, read through sysmon's Windows backend."""
import os
import sys

import pytest

from fused_render import _platform, _win32_diagnostics as wd, diagnostics
from fused_render.sysmon.common import ProcIdent, ProcSample


class Backend:
    """sysmon/windows.py's shape, with three processes."""
    procs = [ProcIdent(4, 0, None, 0.0, "System", False),
             ProcIdent(4321, 800, None, 1_700_000_000.0, "pythonw.exe", False),
             ProcIdent(5000, 4321, None, 1_700_000_100.0, "chrome.exe", False)]
    args = {4321: [r"C:\App\python\pythonw.exe", "-m", "fused_render", "serve", "--token=SECRET"],
            5000: [r"C:\Program Files\Google\Chrome\Application\chrome.exe", "--headless=new"]}

    def host_memory(self):
        return {"total": 16 * 2**30, "used": 4 * 2**30, "app": 4 * 2**30, "wired": None, "compressed": None}

    def list_procs(self):
        return list(self.procs)

    def proc_args(self, pid, limit=None):
        return self.args.get(pid)

    def proc_sample(self, pid):
        return ProcSample(pid, 2_500_000_000, 0, 123456, 1) if pid == 4321 else None


def test_memory_text_and_ram():
    text = wd.memory_text(Backend())
    assert f"total_bytes: {16 * 2**30}" in text and "used_percent: 25.0" in text
    assert wd.ram_bytes(Backend()) == 16 * 2**30

    class Broken:
        def host_memory(self):
            raise OSError("no")

    assert wd.ram_bytes(Broken()) is None
    assert "failed" in wd.memory_text(Broken())   # described, never raised


def test_ps_text_keeps_only_the_apps_processes():
    text = wd.ps_text(("fused_render",), Backend())
    lines = text.strip().splitlines()
    assert lines[0].startswith("PID\tPPID")
    assert len(lines) == 2 and lines[1].startswith("4321\t800\t2.5\t123456\t")
    assert "chrome.exe" not in text and "System" not in text
    # A process matched by name alone (its command line is another user's to read).
    assert "System" in wd.ps_text(("System",), Backend())
    redacted = wd.ps_text(("fused_render",), Backend(), redact=lambda argv: [a.split("=")[0] for a in argv])
    assert "SECRET" not in redacted and "--token" in redacted


def test_reveal_selects_the_file_in_explorer():
    assert wd.reveal_argv(r"C:\Users\me\Desktop\bundle.zip") == ["explorer.exe", r"/select,C:\Users\me\Desktop\bundle.zip"]


def test_diagnostics_asks_the_windows_module_on_windows(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setattr(wd, "ps_text", lambda needles: "PS " + ",".join(needles[:1]))
    monkeypatch.setattr(wd, "memory_text", lambda: "MEM")
    monkeypatch.setattr(wd, "ram_bytes", lambda: 42)
    assert diagnostics._ps_text().startswith("PS ")
    if not sys.platform.startswith(("linux", "darwin")):
        assert diagnostics._memory_text() == "MEM"
        assert diagnostics._machine()["ram_bytes"] == 42


@pytest.mark.skipif(sys.platform != "win32", reason="reads the real process table")
def test_real_windows_sections():
    assert "total_bytes:" in diagnostics._memory_text()
    assert diagnostics._machine()["ram_bytes"] > 2**28
    text = wd.ps_text(("python",))
    assert str(os.getpid()) in [ln.split("\t")[0] for ln in text.splitlines()[1:]]
