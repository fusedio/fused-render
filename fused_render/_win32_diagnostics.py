"""The Windows sections of a diagnostics bundle (`diagnostics.py`): memory and
the app's own processes, read through the System Monitor's Windows backend
(`sysmon/windows.py`) instead of `ps` / `vm_stat`, which do not exist there.

Each function takes the backend as an argument, so the text is tested on Linux
with a stand-in; on Windows the default is the real one.
"""
from __future__ import annotations

import time


def _backend(backend=None):
    if backend is not None:
        return backend
    from fused_render.sysmon import windows

    return windows


def ram_bytes(backend=None) -> int | None:
    try:
        mem = _backend(backend).host_memory()
    except Exception:  # noqa: BLE001 - evidence, never a reason to fail the bundle
        return None
    return int(mem["total"]) if mem else None


def memory_text(backend=None) -> str | None:
    """`os/memory.txt`: physical memory in use, or None when it cannot be read."""
    try:
        mem = _backend(backend).host_memory()
    except Exception as e:  # noqa: BLE001
        return f"GlobalMemoryStatusEx failed: {e}\n"
    if not mem:
        return None
    total, used = int(mem["total"]), int(mem["used"])
    return ("GlobalMemoryStatusEx\n"
            f"total_bytes: {total}\n"
            f"used_bytes: {used}\n"
            f"available_bytes: {total - used}\n"
            f"used_percent: {used * 100 / total:.1f}\n")


def ps_text(needles, backend=None, redact=None) -> str | None:
    """`os/ps-tree.txt`: the processes whose name or command line mentions the
    app (`needles`), one per line, like the `ps` section elsewhere. `redact`,
    when given, cleans each argv before it is written."""
    b = _backend(backend)
    try:
        procs = b.list_procs()
    except Exception as e:  # noqa: BLE001
        return f"process snapshot failed: {e}\n"
    if not procs:
        return "process snapshot was empty\n"
    lines = ["PID\tPPID\tCPU_S\tRSS\tSTARTED\tCOMMAND"]
    for ident in sorted(procs, key=lambda p: p.pid):
        try:
            args = b.proc_args(ident.pid) or []
        except Exception:  # noqa: BLE001
            args = []
        if redact is not None and args:
            args = redact(args)
        command = " ".join(args) if args else ident.name
        if not any(n and n in command for n in needles) and not any(n and n in ident.name for n in needles):
            continue
        try:
            sample = b.proc_sample(ident.pid)
        except Exception:  # noqa: BLE001
            sample = None
        cpu = f"{sample.cpu_ns / 1e9:.1f}" if sample else "-"
        rss = str(sample.rss) if sample else "-"
        started = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ident.start)) if ident.start else "-"
        lines.append(f"{ident.pid}\t{ident.ppid}\t{cpu}\t{rss}\t{started}\t{command}")
    return "\n".join(lines) + "\n"


def reveal_argv(path: str) -> list[str]:
    """Explorer with the saved bundle selected (Finder's `open -R`)."""
    return ["explorer.exe", "/select," + path]
