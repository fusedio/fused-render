"""The OS-side wake stub for scheduled messages (fused_render/schedule_wake.py).

It never sends anything — it asks the platform to have the app RUNNING when
something is due, and the app's own first tick does the rest. On macOS that is a
LaunchAgent, on Windows a Task Scheduler task (the second half of this file);
on Linux it is deliberately nothing (the supervisor's existing start-at-login
toggle is the only mechanism it gets).

`plist_xml` is pure, so most of this reads the file it would install without
installing one. The two tests that do go through `sync` stub `launchctl`.
"""
import os
from datetime import datetime, timedelta, timezone

import pytest

from fused_render import schedule_wake


@pytest.fixture(autouse=True)
def no_launchctl(monkeypatch):
    """launchctl calls, recorded rather than run."""
    calls = []
    monkeypatch.setattr(schedule_wake, "_launchctl",
                        lambda *args: calls.append(args))
    return calls


@pytest.fixture()
def fake_darwin(monkeypatch, tmp_path):
    """Pretend to be macOS with a real app bundle, writing into tmp_path."""
    monkeypatch.setattr(schedule_wake, "_is_darwin", lambda: True)
    monkeypatch.setattr(schedule_wake._platform, "IS_WINDOWS", False)
    # sync()/remove() build the launchd domain target with os.getuid().
    monkeypatch.setattr(schedule_wake.os, "getuid", lambda: 501)
    bundle = tmp_path / "FusedRender.app"
    bundle.mkdir()
    monkeypatch.setattr(schedule_wake, "app_bundle_path", lambda: str(bundle))
    plist = tmp_path / "LaunchAgents" / f"{schedule_wake.LABEL}.plist"
    monkeypatch.setattr(schedule_wake, "agent_plist_path", lambda: str(plist))
    return plist


def _utc(*args) -> datetime:
    return datetime(*args, tzinfo=timezone.utc)


# ----------------------------------------------------------- the plist itself

def test_plist_launches_the_bundle_without_stealing_focus():
    xml = schedule_wake.plist_xml("/Applications/FusedRender.app", [_utc(2030, 6, 1, 12)])

    assert "<string>/usr/bin/open</string>" in xml
    assert "<string>-g</string>" in xml  # a 3am wake must not take the foreground
    assert "<string>/Applications/FusedRender.app</string>" in xml
    assert schedule_wake.LABEL in xml
    # this file launches an app; it does not supervise one, and it does not own
    # the start-at-login decision
    assert "KeepAlive" not in xml
    assert "RunAtLoad" not in xml


def test_calendar_intervals_are_in_local_time_not_utc(monkeypatch):
    """StartCalendarInterval is evaluated against the user's own clock. Handing
    launchd a UTC hour would fire the app at the wrong time of day for everyone
    not on UTC."""
    due = _utc(2030, 6, 1, 23, 30)
    local = due.astimezone()

    xml = schedule_wake.plist_xml("/x.app", [due])

    assert f"<key>Hour</key>\n\t\t\t<integer>{local.hour}</integer>" in xml
    assert f"<key>Minute</key>\n\t\t\t<integer>{local.minute}</integer>" in xml
    assert f"<key>Day</key>\n\t\t\t<integer>{local.day}</integer>" in xml


def test_duplicate_times_collapse_and_the_list_is_bounded():
    same = [_utc(2030, 6, 1, 9, 0)] * 5
    assert schedule_wake.plist_xml("/x.app", same).count("<key>Hour</key>") == 1

    many = [_utc(2030, 6, 1) + timedelta(hours=i) for i in range(60)]
    xml = schedule_wake.plist_xml("/x.app", many)
    assert xml.count("<key>Hour</key>") == schedule_wake.MAX_INTERVALS


def test_the_soonest_times_are_the_ones_that_survive_the_cap():
    """The plist is a wake-up list, not the schedule: any launch fires the whole
    overdue set, so the nearest times are the ones that matter.

    Asserted against `_calendar_intervals` rather than the rendered XML — day and
    month depend on the runner's timezone, and comparing the two conversions
    against each other is the only form of this that is true in every zone."""
    times = [_utc(2030, 6, 1) + timedelta(days=i) for i in range(40)]

    # shuffled input: "soonest" is the sort's job, not the caller's
    got = schedule_wake._calendar_intervals(list(reversed(times)))

    assert got == schedule_wake._calendar_intervals(
        times[:schedule_wake.MAX_INTERVALS])
    assert len(got) == schedule_wake.MAX_INTERVALS


def test_an_app_path_with_xml_special_characters_is_escaped():
    xml = schedule_wake.plist_xml("/Apps/Fused & Render.app", [_utc(2030, 1, 1)])
    assert "Fused &amp; Render.app" in xml


# ------------------------------------------------------------------- syncing

def test_sync_writes_and_reloads_the_agent(fake_darwin, no_launchctl):
    installed = schedule_wake.sync(["2030-06-01T09:00:00+00:00"])

    assert installed is True
    assert os.path.exists(fake_darwin)
    assert schedule_wake.LABEL in open(fake_darwin, encoding="utf-8").read()
    # bootout BEFORE bootstrap: bootstrapping an already-loaded label is a no-op
    # that would leave the old intervals live
    assert [c[0] for c in no_launchctl] == ["bootout", "bootstrap"]


def test_sync_accepts_the_stored_iso_strings_and_drops_unreadable_ones(fake_darwin):
    schedule_wake.sync(["2030-06-01T09:00:00+00:00", "not a time",
                        datetime(2030, 6, 2, 9, tzinfo=timezone.utc)])

    # one malformed row must not cost the others their wake
    assert open(fake_darwin, encoding="utf-8").read().count("<key>Hour</key>") == 2


def test_nothing_pending_removes_the_agent(fake_darwin, no_launchctl):
    schedule_wake.sync(["2030-06-01T09:00:00+00:00"])
    assert os.path.exists(fake_darwin)

    assert schedule_wake.sync([]) is False
    assert not os.path.exists(fake_darwin)  # a wake with nothing to fire is waste


def test_no_app_bundle_means_no_agent(monkeypatch, fake_darwin):
    """A dev-from-source run or a plain wheel has nothing to relaunch. That is an
    ordinary state, not an error — and it must not leave a stale plist behind."""
    schedule_wake.sync(["2030-06-01T09:00:00+00:00"])
    monkeypatch.setattr(schedule_wake, "app_bundle_path", lambda: None)

    assert schedule_wake.sync(["2030-06-01T09:00:00+00:00"]) is False
    assert not os.path.exists(fake_darwin)


def test_off_darwin_it_is_a_no_op(monkeypatch, tmp_path):
    monkeypatch.setattr(schedule_wake._platform, "IS_WINDOWS", False)  # Linux: nothing, by choice
    monkeypatch.setattr(schedule_wake, "_is_darwin", lambda: False)
    assert schedule_wake.sync(["2030-06-01T09:00:00+00:00"]) is False
    assert schedule_wake.remove() is False


def test_app_bundle_path_walks_up_to_the_dot_app(monkeypatch, tmp_path):
    bundle = tmp_path / "FusedRender.app"
    exe = bundle / "Contents" / "MacOS" / "python"
    exe.parent.mkdir(parents=True)
    exe.write_text("#!/bin/sh\n")
    monkeypatch.setattr(schedule_wake.sys, "executable", str(exe))

    assert schedule_wake.app_bundle_path() == str(bundle)


def test_app_bundle_path_is_none_outside_a_bundle(monkeypatch, tmp_path):
    exe = tmp_path / "venv" / "bin" / "python"
    exe.parent.mkdir(parents=True)
    exe.write_text("#!/bin/sh\n")
    monkeypatch.setattr(schedule_wake.sys, "executable", str(exe))

    assert schedule_wake.app_bundle_path() is None


# ------------------------------------------------- Windows: Task Scheduler ---
import ntpath  # noqa: E402
import subprocess  # noqa: E402
import sys  # noqa: E402
from xml.etree import ElementTree  # noqa: E402

from fused_render import _win32_schedule_wake as win  # noqa: E402

NS = {"t": "http://schemas.microsoft.com/windows/2004/02/mit/task"}


def test_launcher_is_the_one_exe_above_the_bundled_python():
    # abspath: on Windows a rooted path gains the current drive, and
    # `launcher_exe` answers with the absolute path.
    exe = os.path.abspath(os.path.join(os.sep, "apps", "Fused", "python", "pythonw.exe"))
    payload = os.path.abspath(os.path.join(os.sep, "apps", "Fused"))
    assert win.launcher_exe(exe, lambda d: ["Fused Render.exe", "python", "unins000.dat"]) == \
        os.path.join(payload, "Fused Render.exe")
    # Not the packaged layout: never guess a program to schedule.
    assert win.launcher_exe(exe, lambda d: ["a.exe", "b.exe"]) is None
    assert win.launcher_exe(exe, lambda d: []) is None
    assert win.launcher_exe(os.path.join(os.sep, "proj", ".venv", "Scripts", "python.exe"), lambda d: ["one.exe"]) is None

    def gone(_d):
        raise FileNotFoundError

    assert win.launcher_exe(exe, gone) is None


def test_trigger_times_are_local_bounded_and_unique():
    base = _utc(2030, 6, 1, 12, 30, 45)
    due = [base + timedelta(hours=h) for h in (5, 1, 1, 3)] + [base + timedelta(hours=1, seconds=10)]
    times = win.trigger_times(due, 10)
    want = [(base + timedelta(hours=h)).astimezone().strftime("%Y-%m-%dT%H:%M:00") for h in (1, 3, 5)]
    assert times == want                      # sorted, to the minute, no repeats, in LOCAL time
    assert win.trigger_times(due, 2) == want[:2]  # the soonest survive the cap
    assert win.trigger_times([], 5) == []


def test_task_xml_is_a_valid_per_user_task_that_runs_the_launcher():
    launcher = r"C:\Users\A & B\AppData\Local\Programs\Fused <Render>\Fused Render.exe"
    xml = win.task_xml(launcher, ["2030-06-01T09:00:00", "2030-06-02T18:30:00"], "wakes & such")
    root = ElementTree.fromstring(xml.split("?>", 1)[1])  # the declared UTF-16 is the FILE's encoding
    assert [e.text for e in root.findall("t:Triggers/t:TimeTrigger/t:StartBoundary", NS)] == \
        ["2030-06-01T09:00:00", "2030-06-02T18:30:00"]
    assert root.findtext("t:Actions/t:Exec/t:Command", namespaces=NS) == launcher  # escaped, round-trips
    assert root.findtext("t:Actions/t:Exec/t:Arguments", namespaces=NS) == "--startup"
    assert root.findtext("t:RegistrationInfo/t:Description", namespaces=NS) == "wakes & such"
    # The signed-in user's own session, never elevated, no stored password.
    assert root.findtext("t:Principals/t:Principal/t:LogonType", namespaces=NS) == "InteractiveToken"
    assert root.findtext("t:Principals/t:Principal/t:RunLevel", namespaces=NS) == "LeastPrivilege"
    # A missed trigger runs at wake; Task Scheduler never ends the app it started.
    assert root.findtext("t:Settings/t:StartWhenAvailable", namespaces=NS) == "true"
    assert root.findtext("t:Settings/t:ExecutionTimeLimit", namespaces=NS) == "PT0S"
    assert root.findtext("t:Settings/t:DisallowStartIfOnBatteries", namespaces=NS) == "false"


def test_schtasks_commands_use_the_systems_own_binary_and_no_shell():
    env = {"SystemRoot": r"C:\Windows"}
    exe = r"C:\Windows\System32\schtasks.exe"
    assert win.create_argv("io.fused.wake", r"C:\t\w.xml", env) == [exe, "/Create", "/TN", "io.fused.wake", "/XML", r"C:\t\w.xml", "/F"]
    assert win.delete_argv("io.fused.wake", env) == [exe, "/Delete", "/TN", "io.fused.wake", "/F"]
    assert win.query_argv("io.fused.wake", env) == [exe, "/Query", "/TN", "io.fused.wake"]
    assert ntpath.isabs(win.schtasks_exe({}))


def test_install_hands_schtasks_a_utf16_definition_and_cleans_up():
    seen = {}

    def run(argv):
        seen["argv"] = argv
        with open(argv[argv.index("/XML") + 1], "rb") as f:
            seen["raw"] = f.read()
        return True

    assert win.install("io.fused.wake", "launcher.exe", ["2030-06-01T09:00:00"], run=run) is True
    assert seen["raw"][:2] in (b"\xff\xfe", b"\xfe\xff")           # a BOM: schtasks reads UTF-16
    assert "<StartBoundary>2030-06-01T09:00:00</StartBoundary>" in seen["raw"].decode("utf-16")
    assert not os.path.exists(seen["argv"][seen["argv"].index("/XML") + 1])  # the temp file is gone
    assert win.install("x", "l.exe", ["2030-06-01T09:00:00"], run=lambda argv: False) is False


class FakeWin:
    """`_win32_schedule_wake` with schtasks recorded instead of run."""
    trigger_times = staticmethod(win.trigger_times)

    def __init__(self, launcher="C:\\app\\Fused.exe"):
        self.launcher, self.calls, self.present = launcher, [], False

    def launcher_exe(self):
        return self.launcher

    def exists(self, name):
        return self.present

    def install(self, name, launcher, times, description=""):
        self.calls.append(("install", name, launcher, tuple(times)))
        self.present = True
        return True

    def remove(self, name):
        self.calls.append(("remove", name))
        was, self.present = self.present, False
        return was


@pytest.fixture()
def written(monkeypatch):
    monkeypatch.setitem(schedule_wake._WRITTEN, "intervals", None)


def test_windows_sync_installs_replaces_and_skips_an_unchanged_set(written):
    fake = FakeWin()
    due = [_utc(2030, 6, 1, 12), _utc(2030, 6, 2, 12)]
    assert schedule_wake._sync_windows(due, fake) is True
    assert fake.calls == [("install", schedule_wake.LABEL, fake.launcher, tuple(win.trigger_times(due, 20)))]
    assert schedule_wake._sync_windows(list(due), fake) is True
    assert len(fake.calls) == 1                       # nothing changed: schtasks is not run again
    assert schedule_wake._sync_windows(due[:1], fake) is True
    assert fake.calls[-1][0] == "install" and len(fake.calls) == 2
    fake.present = False                              # the user deleted the task by hand
    assert schedule_wake._sync_windows(due[:1], fake) is True
    assert len(fake.calls) == 3                       # put back


def test_windows_nothing_pending_removes_the_task(written):
    fake = FakeWin()
    assert schedule_wake._sync_windows([_utc(2030, 6, 1, 12)], fake) is True
    assert schedule_wake._sync_windows([], fake) is False
    assert fake.calls[-1] == ("remove", schedule_wake.LABEL) and fake.present is False


def test_windows_without_a_launcher_never_touches_an_installed_apps_task(written):
    fake = FakeWin(launcher=None)
    fake.present = True  # the INSTALLED app's task
    assert schedule_wake._sync_windows([_utc(2030, 6, 1, 12)], fake) is False
    assert fake.calls == [] and fake.present is True


def test_sync_dispatches_to_windows(monkeypatch, written):
    monkeypatch.setattr(schedule_wake, "_is_darwin", lambda: False)
    monkeypatch.setattr(schedule_wake._platform, "IS_WINDOWS", True)
    monkeypatch.setattr(schedule_wake, "_other_share", lambda source: [_utc(2031, 1, 1)])
    got = []
    monkeypatch.setattr(schedule_wake, "_sync_windows", lambda union: got.append(union) or True)
    assert schedule_wake.sync(["2030-06-01T12:00:00+00:00", "nonsense"]) is True
    assert got == [[_utc(2030, 6, 1, 12), _utc(2031, 1, 1)]]  # our share plus the other, unreadable rows dropped


@pytest.mark.skipif(sys.platform != "win32", reason="registers a real Task Scheduler task")
def test_a_real_task_can_be_registered_queried_and_deleted():
    name = f"fused-render-test-wake-{os.getpid()}"
    when = (datetime.now(timezone.utc) + timedelta(days=300))
    # Can this machine register ANY task? A flag-built one settles it, so a refusal of OUR definition
    # below is a failure of the definition, never a skip.
    probe = name + "-probe"
    can = subprocess.run([win.schtasks_exe(), "/Create", "/TN", probe, "/TR", "cmd.exe /c exit", "/SC", "ONCE",
                          "/ST", "23:59", "/F"], capture_output=True, timeout=60).returncode == 0
    win.remove(probe)
    if not can:
        pytest.skip("schtasks cannot register tasks on this machine (policy / no Task Scheduler service)")
    try:
        assert win.install(name, sys.executable, win.trigger_times([when], 5), "fused-render test task; safe to delete")
        assert win.exists(name) is True
        out = subprocess.run([win.schtasks_exe(), "/Query", "/TN", name, "/XML"], capture_output=True, timeout=60)
        text = out.stdout.decode("utf-16", "ignore") + out.stdout.decode("utf-8", "ignore")
        assert when.astimezone().strftime("%Y-%m-%dT%H:%M:00") in text
        assert "--startup" in text
    finally:
        win.remove(name)
    assert win.exists(name) is False
    assert win.remove(name) is False  # already gone: reported, not raised
