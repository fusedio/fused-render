"""Windows half of `schedule_wake`: a Task Scheduler task that starts the app
at the times something is due.

The LaunchAgent's sibling. One per-user task (no elevation: it runs as the
signed-in user, only while they are signed in, like the app itself) carrying
one time trigger per pending due time. It is registered from an XML definition
rather than `schtasks /SC ONCE` flags because the flags allow one trigger per
task and take the date in the machine's locale format; the XML takes ISO local
times and any number of triggers, and `/Create /F` replaces the whole task in
one step, so a sync never leaves a half-updated set behind.

`StartWhenAvailable`: a trigger missed while the machine slept runs at wake,
which is what `launchd` does for a missed `StartCalendarInterval`.

The task runs the packaged app's launcher (`<payload>\\<launcher>.exe
--startup`, the command the start-at-sign-in Run key uses, so it comes up in
the tray without a window). A run from a checkout or a wheel has no launcher,
and then there is nothing to schedule: `launcher_exe()` is None.

Everything is built by pure functions (`task_xml`, `create_argv`,
`delete_argv`) that the Linux suite reads; only `_run` touches the OS.
"""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from datetime import datetime
from xml.sax.saxutils import escape

#: Passed to the launcher: start in the background (tray), as at sign-in.
LAUNCH_ARGS = "--startup"
_TIMEOUT_S = 30


def launcher_exe(executable: str | None = None, listdir=os.listdir) -> str | None:
    """The packaged app's launcher: the one `*.exe` in the folder above the
    bundled interpreter's own (`payload\\<launcher>.exe`, `payload\\python\\
    pythonw.exe`). Its name differs per product build, so it is found, not
    assumed. None when this is not that layout (a checkout, a venv, a wheel:
    several or no executables there), rather than a guess that would register a
    task launching the wrong program."""
    exe = os.path.abspath(executable or sys.executable or "")
    payload = os.path.dirname(os.path.dirname(exe))
    if not payload or os.path.basename(os.path.dirname(exe)).lower() != "python":
        return None
    try:
        found = [n for n in listdir(payload) if n.lower().endswith(".exe")]
    except OSError:
        return None
    return os.path.join(payload, found[0]) if len(found) == 1 else None


def trigger_times(due: list[datetime], limit: int) -> list[str]:
    """The soonest `limit` due times as Task Scheduler start boundaries: local
    wall-clock ISO strings (no zone suffix means "this machine's local time"),
    to the minute, without repeats."""
    out: list[str] = []
    for when in sorted(due):
        stamp = when.astimezone().replace(second=0, microsecond=0).strftime("%Y-%m-%dT%H:%M:%S")
        if stamp not in out:
            out.append(stamp)
        if len(out) >= limit:
            break
    return out


def task_xml(launcher: str, times: list[str], description: str = "") -> str:
    """The task definition for these start boundaries. Pure: the string that is
    registered is the string the tests read."""
    triggers = "".join(
        "    <TimeTrigger>\n"
        f"      <StartBoundary>{escape(t)}</StartBoundary>\n"
        "      <Enabled>true</Enabled>\n"
        "    </TimeTrigger>\n" for t in times)
    return (
        '<?xml version="1.0" encoding="UTF-16"?>\n'
        '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">\n'
        "  <RegistrationInfo>\n"
        f"    <Description>{escape(description)}</Description>\n"
        "  </RegistrationInfo>\n"
        f"  <Triggers>\n{triggers}  </Triggers>\n"
        "  <Principals>\n"
        '    <Principal id="Author">\n'
        # The signed-in user's own session: no stored password, no elevation, and the app
        # it starts can show its tray icon and reach the user's credentials.
        "      <LogonType>InteractiveToken</LogonType>\n"
        "      <RunLevel>LeastPrivilege</RunLevel>\n"
        "    </Principal>\n"
        "  </Principals>\n"
        "  <Settings>\n"
        # Already running: the launcher's single-instance check would exit anyway.
        "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\n"
        "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\n"
        "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\n"
        "    <StartWhenAvailable>true</StartWhenAvailable>\n"
        # PT0S = no limit. The default (72 h) would have Task Scheduler END the app it started.
        "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\n"
        "    <Enabled>true</Enabled>\n"
        "  </Settings>\n"
        '  <Actions Context="Author">\n'
        "    <Exec>\n"
        f"      <Command>{escape(launcher)}</Command>\n"
        f"      <Arguments>{escape(LAUNCH_ARGS)}</Arguments>\n"
        "    </Exec>\n"
        "  </Actions>\n"
        "</Task>\n"
    )


def schtasks_exe(env=None) -> str:
    """The system's own schtasks.exe by full path (a PATH lookup could find a
    stranger's)."""
    env = os.environ if env is None else env
    root = env.get("SystemRoot") or env.get("SYSTEMROOT") or r"C:\Windows"
    return root.rstrip("\\/") + r"\System32\schtasks.exe"


def create_argv(name: str, xml_path: str, env=None) -> list[str]:
    """Register (or replace: `/F`) the task from an XML file."""
    return [schtasks_exe(env), "/Create", "/TN", name, "/XML", xml_path, "/F"]


def delete_argv(name: str, env=None) -> list[str]:
    return [schtasks_exe(env), "/Delete", "/TN", name, "/F"]


def query_argv(name: str, env=None) -> list[str]:
    return [schtasks_exe(env), "/Query", "/TN", name]


def _run(argv: list[str]) -> bool:
    """One schtasks call; True on exit 0. Never raises: the wake is best-effort."""
    try:
        done = subprocess.run(argv, capture_output=True, timeout=_TIMEOUT_S, check=False,
                              stdin=subprocess.DEVNULL,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.SubprocessError):
        return False
    return done.returncode == 0


def exists(name: str, run=_run) -> bool:
    return run(query_argv(name))


def install(name: str, launcher: str, times: list[str], description: str = "", run=_run) -> bool:
    """Register the task for `times`, replacing whatever it held."""
    # schtasks reads the definition as UTF-16 (the BOM `utf-16` writes tells it the byte order).
    fd, path = tempfile.mkstemp(prefix="fused-wake-", suffix=".xml")
    try:
        with os.fdopen(fd, "w", encoding="utf-16", newline="\r\n") as f:
            f.write(task_xml(launcher, times, description))
        return run(create_argv(name, path))
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def remove(name: str, run=_run) -> bool:
    """Delete the task. True if one was actually removed."""
    return run(delete_argv(name))
