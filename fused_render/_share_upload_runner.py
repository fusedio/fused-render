"""Run one command and leave its outcome in marker files.

    python _share_upload_runner.py <result> <log> <done> <command> [args...]

The command's stdout goes to <result>, its stderr to <log>, and when it exits
its exit code is written to <done>. `share_file._spawn_upload` runs the upload
worker through this so the upload's state machine reads `done` from disk and
survives a server restart mid-transfer.

This replaces a `sh -c "cmd > result 2> log; echo $? > done"` wrapper: there
is no `/bin/sh` on Windows. Like that wrapper, it writes `done` only when the
command EXITS; killed together with the command (a cancel signals the whole
process group / tree) it writes nothing, which the reader reports as
`cancelled`.

A plain script, stdlib only, never importing `fused_render`: it runs under the
same environment the command needs and must start instantly.
"""
import os
import subprocess
import sys
import time


def main(argv):
    if len(argv) < 4:
        sys.stderr.write("usage: _share_upload_runner.py <result> <log> <done> <command> [args...]\n")
        return 2
    result, log, done = argv[:3]
    command = argv[3:]
    with open(result, "wb") as out, open(log, "wb") as err:
        try:
            code = subprocess.call(command, stdin=subprocess.DEVNULL, stdout=out, stderr=err)
        except OSError as exc:
            # What `sh` reports for a command it cannot start: 127, and why.
            err.write(f"{command[0]}: {exc}\n".encode("utf-8", "replace"))
            code = 127
    if code < 0:
        code = 128 - code  # killed by a signal: the shell's 128+N spelling
    # Beside and renamed over, so a poll never reads a half-written code.
    tmp = done + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(f"{code}\n")
    # Windows refuses the rename while a poll has the old file open; that
    # lasts milliseconds (platutil.replace, restated: this script imports
    # nothing of ours).
    for attempt in range(100):
        try:
            os.replace(tmp, done)
            break
        except PermissionError:
            if attempt == 99:
                raise
            time.sleep(0.02)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
