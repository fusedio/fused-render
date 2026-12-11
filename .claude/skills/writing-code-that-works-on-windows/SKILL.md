---
name: writing-code-that-works-on-windows
description: Use when writing or changing any Python under fused_render/ or any test under tests/ that touches processes (spawn, kill, signal, detach), file locks, paths, text files, shells or the OS check itself; when adding a feature that will not exist on every OS; and when test_platform_seams, test_text_encoding, test_windows_known_failures or the test-python-windows CI job fails. Covers the platform seam, the capability table, the two Linux-side ratchet guards, and the Windows known-failures list, so Windows keeps working without anyone needing a Windows machine.
---

# Writing Code That Works on Windows

## Overview

fused-render runs on macOS, Linux and Windows (D1615). Windows was removed once
(D1359) because inline `win32` branches rotted and the Windows CI lane went red
on tests nobody could fix from a Mac. Two things prevent a repeat:

- **Product code:** OS-specific code lives behind one seam, enforced on Linux.
- **Tests:** the full suite runs on Windows on every PR, with a list of the
  tests that are known not to pass there yet.

You do not need Windows to follow any of this.

## Rules for product code

### 1. Use the seam, never the POSIX call
`fused_render/_platform.py` re-exports `templates/shared/platutil.py`. Template
backends and `claude_agent` hosts cannot import `fused_render`; they load
`platutil.py` by path (see the `adding-a-shared-template-utility` skill).

| Instead of | Use |
|---|---|
| `fcntl.flock` | `_platform.flock` / `funlock` |
| `os.kill(pid, 0)` to probe | `_platform.probe_pid` (on Windows `os.kill(pid, 0)` SENDS Ctrl-C) |
| `os.killpg`, `signal.SIGKILL` | `_platform.kill_tree` |
| `start_new_session=True`, `os.setsid` | `**_platform.detach_kwargs()` |
| `os.geteuid()` | `_platform.euid()` |
| `<venv>/bin/python` | `_platform.venv_python(venv)` |
| `path.startswith(root + "/")` | `_platform.is_within` / `relpath_within` |
| `sys.platform == "win32"` | `_platform.IS_WINDOWS` |

If the seam lacks what you need, add it to `platutil.py` with both
implementations. Do not write the POSIX half inline and leave Windows for later.

### 2. Anything bigger than one line goes in a per-OS module
Follow the existing shape: a dispatcher plus one module per OS
(`supervisor/_linux/`, `capture/_darwin.py`, `update/linux.py`,
`sysmon/macos.py`). A file or directory named `_linux*`, `_darwin*`, `_win32*`,
`_mac*`, or `linux.py` / `mac.py` / `macos.py` / `windows.py` is exempt from the
seam guard: OS-specific code is its job.

### 3. A feature that is not on every OS adds a row, not a branch
`fused_render/capabilities.py` is the one table of where OS-bound features run.
Shipping something for macOS and Linux only is fine and costs one row:

```python
"my_feature": _UNIX,   # needs <thing>. Not yet on Windows.
```

The server refuses with `capabilities.supported("my_feature")`; the shell reads
`config.capabilities.my_feature` from `/api/config` and hides the entry point.
Never leave "unsupported" implied by a crash or a silent no-op.

### 4. No shell, no shebang
No `shell=True`, no `["sh", "-c", ...]`, no generated `#!/bin/sh` script: there
is no `/bin/sh` on Windows. Pass an argv list. Run a Python helper as
`[sys.executable, script]`.

### 5. Text needs an encoding
`open(p)`, `read_text()` and `write_text()` without `encoding="utf-8"` use a
legacy code page on Windows. Same for `subprocess` with `text=True`
(`tests/test_subprocess_encoding.py`).

### 6. Make the OS an argument
Give an OS-dependent function injectable inputs and it is testable on Linux
with no monkeypatching:

```python
def is_wsl(env=None, release=None, platform=None) -> bool:   # fused_render/_wsl.py
```

Prefer this over `monkeypatch.setattr(sys, "platform", "win32")`, which breaks
the stdlib itself (`shutil.which` then needs `_winapi`).

**Patching trap:** `_platform.IS_WINDOWS` is a copy made at import. Functions
inside `platutil` read their own module global, so to flip *their* behaviour
patch `_platform._mod.IS_WINDOWS`; to flip code that reads
`_platform.IS_WINDOWS`, patch that. Patching the wrong one gives a test that
passes and proves nothing.

## Rules for tests

- **No path literal as an expected value.** `assert got == "/home/me/proj"`
  fails on Windows, where `abspath` adds a drive. Build expectations from
  `tmp_path` or with `os.path.join` / `os.path.abspath`.
- **Fake CLIs are Python, not `#!/bin/sh`.** A shebang file on PATH is not
  executable on Windows.
- **Close files before deleting or replacing them.** Windows refuses to
  unlink or rename a file that is open.
- **Gate what is truly POSIX** (symlinks, mode bits, signals) with
  `pytest.mark.skipif(sys.platform == "win32", reason=...)`.

## When a guard fails

| Failure | Meaning | Fix |
|---|---|---|
| `test_platform_seams::test_no_new_os_specific_code_outside_the_seam` | You added a POSIX-only call or an inline OS check | The message names the replacement. Use it, or move the code to a per-OS module |
| `test_text_encoding::test_no_new_text_open_without_an_encoding` | New text open without `encoding=` | Add `encoding="utf-8"` |
| `...::test_the_baseline_is_not_stale` (either guard) | You REMOVED an occurrence. Good | Run the command in the message: `python tests/test_platform_seams.py --update` (or `test_text_encoding.py`) and commit the JSON |
| `test_windows_known_failures::test_every_checked_in_entry_names_a_real_test` | You renamed or deleted a listed test | Fix or drop its line in `tests/windows_known_failures.txt` |

The baselines only go down. `--update` refuses to raise a count; if a file
really must hold OS-specific code, it belongs in `SEAM_FILES` in
`tests/test_platform_seams.py` with a reason.

## When `test-python-windows` fails on your PR

Open the job's **"Edit for tests/windows_known_failures.txt"** step. It prints
two blocks.

- **"add"**: tests that failed and are not listed. These are yours: your change
  broke them on Windows, or you added a test that assumes POSIX. Fix the code
  or the test. Add a line to the list only when the test cannot pass on Windows
  yet for a reason unrelated to your change, and say why in a `#` comment.
- **"remove: now passing"**: you fixed a listed test. Delete its line.

Kinds: `fail` (runs, expected to fail), `flaky` (either outcome), `skip` (not
run: hangs, kills its worker, or the file cannot be imported). Full rules in
`tests/_known_failures.py`.

Never retry the job to get past a failure, and never add a `fail` line for a
test that passed before your change.
