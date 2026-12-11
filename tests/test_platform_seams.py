"""OS-specific code stays behind the platform seam.

fused-render runs on macOS, Linux and Windows. Feature code must not reach for
a POSIX-only primitive, or branch on the OS inline: it calls the seam
(`fused_render/_platform.py`, which re-exports
`templates/shared/platutil.py`), or it lives in a per-OS module behind a
dispatcher. Inline branches are what rotted last time (D1359): nothing forces
anyone to keep the third arm working.

This guard runs on Linux and needs no Windows machine. It counts the banned
patterns per file and compares them with `platform_seams_baseline.json`, the
debt that existed when the guard landed. The baseline may only shrink; see
`_source_ratchet.py` for the rules and for how to lower it.

AST-based, like test_subprocess_encoding.py: prose in docstrings and comments
never counts.
"""
from __future__ import annotations

import ast
import functools
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _source_ratchet as ratchet  # noqa: E402

BASELINE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "platform_seams_baseline.json")
UPDATE_CMD = "python tests/test_platform_seams.py --update"

# rule -> what to do instead. The message a contributor (or an agent) reads
# when the guard fails, so it names the replacement, not just the offence.
ADVICE = {
    "posix-import": "fcntl/pty/termios/tty/pwd/grp/resource do not exist on Windows. "
                    "Use _platform (flock, euid, ...) or put the code in a per-OS module.",
    "posix-process": "os.killpg/setsid/getpgid/fork, start_new_session=, preexec_fn= and "
                     "SIGKILL/SIGHUP are POSIX-only. Use _platform.kill_tree / detach_kwargs / probe_pid.",
    "os-kill": "os.kill(pid, 0) sends CTRL_C_EVENT on Windows instead of probing, and no signal "
               "but SIGTERM works there. Use _platform.probe_pid / kill_tree.",
    "unix-socket": "AF_UNIX is not portable here. Use loopback HTTP, or a per-OS transport module.",
    "shell": "No shell=True and no sh/bash -c: there is no /bin/sh on Windows. "
             "Pass an argv list; run Python helpers as [sys.executable, script].",
    "os-check": "Do not branch on win32/nt inline. Use _platform.IS_WINDOWS for a one-line "
                "degrade, or a per-OS module for anything larger.",
    "bare-replace": "os.replace / os.rename raise PermissionError on Windows while a reader, the "
                    "indexer or antivirus holds the target. Use _platform.replace / _platform.rename "
                    "(a bounded retry there, plain os.replace elsewhere). A script that cannot import "
                    "fused_render loads templates/shared/platutil.py by path.",
}

# Modules that ARE the seam, or are one OS's implementation of something behind
# a dispatcher. OS-specific code is their job. Adding a file here is the
# reviewed act; say which OS it implements and what dispatches to it.
SEAM_FILES = {
    "fused_render/templates/shared/platutil.py": "the seam itself",
    "fused_render/_platform.py": "the server's handle on the seam",
    "fused_render/_wsl.py": "WSL detection and the Windows-side helpers",
    "fused_render/_pty_exec_helper.py": "POSIX pty child bootstrap, spawned only by the POSIX PtySession",
    "fused_render/pty_session.py": "holds the POSIX and ConPTY terminal backends side by side",
}
# A path component (directory, or file stem) that marks a per-OS implementation.
_OS_PARTS = ("_linux", "_darwin", "_win32", "_mac", "_macos", "_windows")
_OS_STEMS = {"linux", "mac", "macos", "darwin", "windows", "win32"}

_POSIX_MODULES = {"fcntl", "pty", "termios", "tty", "pwd", "grp", "resource"}
_OS_ATTRS = {"killpg", "setsid", "getpgid", "getpgrp", "setpgid", "setpgrp", "fork", "forkpty"}
_SIGNALS = {"SIGKILL", "SIGHUP"}
_SPAWN_KWARGS = {"start_new_session", "preexec_fn"}
_SHELLS = {"sh", "bash", "zsh", "/bin/sh", "/bin/bash", "/bin/zsh", "/usr/bin/env"}


def exempt(relpath):
    if relpath in SEAM_FILES:
        return True
    parts = relpath[:-3].split("/")
    return any(p.startswith(_OS_PARTS) or p in _OS_STEMS for p in parts)


def _is_attr(node, base, names):
    return (isinstance(node, ast.Attribute) and node.attr in names
            and isinstance(node.value, ast.Name) and node.value.id == base)


def _const_str(node):
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def _windows_literal(node):
    s = _const_str(node)
    return s is not None and (s == "nt" or s.startswith("win"))


def find(tree):
    """Yield `(rule, lineno)` for every banned pattern in `tree`."""
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.split(".")[0] in _POSIX_MODULES:
                    yield "posix-import", node.lineno
        elif isinstance(node, ast.ImportFrom):
            if node.level == 0 and (node.module or "").split(".")[0] in _POSIX_MODULES:
                yield "posix-import", node.lineno
        elif isinstance(node, ast.Attribute):
            if _is_attr(node, "os", _OS_ATTRS) or _is_attr(node, "signal", _SIGNALS):
                yield "posix-process", node.lineno
            elif node.attr == "AF_UNIX":
                yield "unix-socket", node.lineno
        elif isinstance(node, ast.keyword):
            if node.arg in _SPAWN_KWARGS:
                yield "posix-process", node.value.lineno
            elif (node.arg == "shell" and isinstance(node.value, ast.Constant)
                  and node.value.value is True):
                yield "shell", node.value.lineno
        elif isinstance(node, (ast.List, ast.Tuple)):
            # ["sh", "-c", ...] / ["/bin/bash", "-lc", ...]
            elts = node.elts
            if (len(elts) >= 2 and _const_str(elts[0]) in _SHELLS
                    and (_const_str(elts[1]) or "").startswith("-") and "c" in (_const_str(elts[1]) or "")):
                yield "shell", node.lineno
        elif isinstance(node, ast.Compare):
            # sys.platform == "win32", os.name != "nt", sys.platform in ("win32", "cygwin")
            sides = [node.left, *node.comparators]
            names_os = any(_is_attr(s, "sys", {"platform"}) or _is_attr(s, "os", {"name"}) for s in sides)
            windows = any(_windows_literal(s) or (isinstance(s, (ast.Tuple, ast.List, ast.Set))
                                                  and any(_windows_literal(e) for e in s.elts))
                          for s in sides)
            if names_os and windows:
                yield "os-check", node.lineno
        elif isinstance(node, ast.Call):
            fn = node.func
            if _is_attr(fn, "os", {"kill"}):
                yield "os-kill", node.lineno
            if _is_attr(fn, "os", {"replace", "rename"}):
                yield "bare-replace", node.lineno
            # sys.platform.startswith("win")
            if (isinstance(fn, ast.Attribute) and fn.attr == "startswith"
                    and _is_attr(fn.value, "sys", {"platform"})
                    and node.args and _windows_literal(node.args[0])):
                yield "os-check", node.lineno


@functools.lru_cache(maxsize=None)
def _found():
    return ratchet.scan(find, exempt)


def _find_src(src):
    return sorted(find(ast.parse(src)))


def test_no_new_os_specific_code_outside_the_seam():
    added, _ = ratchet.compare(_found(), ratchet.load(BASELINE), ADVICE, UPDATE_CMD)
    assert added == [], "\n" + "\n".join(added)


def test_the_baseline_is_not_stale():
    _, stale = ratchet.compare(_found(), ratchet.load(BASELINE), ADVICE, UPDATE_CMD)
    assert stale == [], "\n" + "\n".join(stale)


def test_the_walk_reads_the_tree():
    # A guard that silently walked zero files would pass forever.
    assert sum(1 for _ in ratchet.py_files()) > 200
    assert not exempt("fused_render/server/app.py")
    for path in SEAM_FILES:
        assert os.path.exists(os.path.join(ratchet.REPO_ROOT, path)), path


def test_per_os_modules_are_exempt():
    assert exempt("fused_render/supervisor/_linux/tree.py")
    assert exempt("fused_render/supervisor/_win32/job.py")
    assert exempt("fused_render/shell/pasteboard/_darwin.py")
    assert exempt("fused_render/update/linux.py")
    assert exempt("fused_render/sysmon/macos.py")
    # A name that merely mentions an OS is not a per-OS module.
    assert not exempt("fused_render/linux_windows.py")
    assert not exempt("fused_render/relaunch_windows.py")


def test_the_finder_sees_each_rule():
    assert _find_src("import fcntl\nfrom pty import openpty\n") == [("posix-import", 1), ("posix-import", 2)]
    assert _find_src("import os\nos.killpg(1, 9)\n") == [("posix-process", 2)]
    assert _find_src("import signal\nx = signal.SIGKILL\n") == [("posix-process", 2)]
    assert _find_src("p = Popen(a, start_new_session=True)\n") == [("posix-process", 1)]
    assert _find_src("import os\nos.kill(pid, 0)\n") == [("os-kill", 2)]
    assert _find_src("import os\nos.replace(a, b)\nos.rename(a, b)\n") == [("bare-replace", 2), ("bare-replace", 3)]
    assert _find_src("import socket\ns = socket.AF_UNIX\n") == [("unix-socket", 2)]
    assert _find_src("run(c, shell=True)\n") == [("shell", 1)]
    assert _find_src("run(['sh', '-c', c])\n") == [("shell", 1)]
    assert _find_src("run(['/bin/bash', '-lc', c])\n") == [("shell", 1)]
    assert _find_src("import sys\nif sys.platform == 'win32': pass\n") == [("os-check", 2)]
    assert _find_src("import os\nif os.name != 'nt': pass\n") == [("os-check", 2)]
    assert _find_src("import sys\nif sys.platform.startswith('win'): pass\n") == [("os-check", 2)]
    assert _find_src("import sys\nif sys.platform in ('win32', 'cygwin'): pass\n") == [("os-check", 2)]


def test_the_finder_leaves_portable_code_alone():
    assert _find_src("import sys\nif sys.platform == 'darwin': pass\n") == []
    assert _find_src("import signal\nx = signal.SIGTERM\n") == []
    assert _find_src("run(c, shell=False)\n") == []
    assert _find_src("run(['git', '-c', 'x=y', 'status'])\n") == []
    assert _find_src("'''import fcntl; shell=True; sys.platform == \"win32\"'''\n") == []
    assert _find_src("from . import pty\n") == []
    assert _find_src("_platform.replace(a, b)\ns.replace('a', 'b')\np.rename(q)\n") == []


def test_update_refuses_to_raise_a_count(tmp_path):
    path = str(tmp_path / "b.json")
    assert ratchet.update({"a.py": {"shell": [1]}}, path) == []
    assert ratchet.update({"a.py": {"shell": [1, 2]}}, path) == ["a.py: shell 1 -> 2"]
    assert ratchet.load(path) == {"a.py": {"shell": 1}}
    assert ratchet.update({}, path) == []
    assert ratchet.load(path) == {}


def test_compare_reports_both_directions():
    added, stale = ratchet.compare({"a.py": {"shell": [3, 9]}, "b.py": {}},
                                   {"a.py": {"shell": 1}, "b.py": {"shell": 2}}, ADVICE, UPDATE_CMD)
    assert len(added) == 1 and added[0].startswith("a.py: shell x2 (baseline 1) at line(s) 3, 9")
    assert stale == ["b.py: shell is now 0, baseline says 2", "Lower the baseline: " + UPDATE_CMD]


if __name__ == "__main__":
    sys.exit(ratchet.main(find, exempt, BASELINE))
