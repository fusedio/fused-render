"""A fake CLI a test can put on PATH on every OS.

A `#!/bin/sh` file is not executable on Windows, so a fake `codex` / `gh` /
`claude` dropped on PATH that way fails there before the test starts. This
writes the body as a Python script and gives it the launcher each OS can run:

  * POSIX: `<dir>/<name>`, an executable file with a shebang naming this
    interpreter.
  * Windows: `<dir>/<name>.py` plus `<dir>/<name>.cmd`, laid out the way npm's
    `cmd-shim` lays out a real CLI's launcher (`"%_prog%" "%dp0%\\<script>"
    %*`), so product code that resolves npm launchers resolves this one too.

`make_shim` returns the path `shutil.which(name, path=dir)` finds.
"""
from __future__ import annotations

import os
import stat
import sys
import textwrap

#: npm's cmd-shim layout (cmd-shim 6+), with the interpreter spelled out
#: instead of `node`. `{prog}` and `{script}` are filled in by `make_shim`.
NPM_CMD_TEMPLATE = (
    "@ECHO off\r\n"
    "GOTO start\r\n"
    ":find_dp0\r\n"
    "SET dp0=%~dp0\r\n"
    "EXIT /b\r\n"
    ":start\r\n"
    "SETLOCAL\r\n"
    "CALL :find_dp0\r\n"
    "\r\n"
    'SET "_prog={prog}"\r\n'
    "\r\n"
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  '
    '"%dp0%\\{script}" %*\r\n'
)


def make_shim(directory, name: str, py_body: str, windows: bool | None = None) -> str:
    """Write a fake CLI called `name` into `directory` whose behaviour is the
    Python source `py_body` (dedented; `sys.argv[1:]` are its arguments).
    Returns the launcher's path. `windows` forces a layout for a test of the
    layout itself; by default it follows the OS."""
    directory = str(directory)
    os.makedirs(directory, exist_ok=True)
    body = textwrap.dedent(py_body).lstrip("\n")
    if windows is None:
        windows = sys.platform == "win32"
    if windows:
        script = os.path.join(directory, name + ".py")
        with open(script, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(body)
        launcher = os.path.join(directory, name + ".cmd")
        with open(launcher, "w", encoding="utf-8", newline="") as fh:
            fh.write(NPM_CMD_TEMPLATE.format(prog=sys.executable,
                                             script=name + ".py"))
        return launcher
    launcher = os.path.join(directory, name)
    with open(launcher, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("#!" + sys.executable + "\n" + body)
    os.chmod(launcher, os.stat(launcher).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return launcher
