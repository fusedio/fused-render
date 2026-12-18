"""Windows in-app updater: `fused_render/update/windows.py` (the manager) and
`fused_render/update/_windows_stage.py` (payload detection, the staged
installer, running Setup at relaunch).

Runs everywhere. Nothing here needs Windows: every OS fact is an argument
(`executable`, `env`, `popen`, the path module), which is the point — the
state machine and the staging rules are proven on Linux, and what only a real
Windows machine can prove (Setup actually replacing the payload) is the
`windows-desktop` CI job's install/uninstall smoke.

Mirrors tests/test_linux_update.py's shape; the shared state machine itself is
covered by tests/test_mac_update.py.
"""
import hashlib
import ntpath
import os
import subprocess
import sys

import pytest

from fused_render import _flavor, _platform, capabilities, installed, jobs, update
from fused_render.update import _windows_stage as stage
from fused_render.update import common, windows


@pytest.fixture(autouse=True)
def _reset_jobs():
    jobs.reset()
    yield
    jobs.reset()


def _payload(tmp_path, version="0.4.10"):
    """An installed payload directory, in the shape Setup lays down."""
    payload = tmp_path / "Programs" / "FusedRenderPy" / "payload"
    (payload / "python").mkdir(parents=True)
    (payload / stage.LAUNCHER_NAME).write_bytes(b"MZ")
    (payload / "python" / "python.exe").write_bytes(b"MZ")
    # Exactly what PowerShell's `Set-Content -Encoding Ascii` writes.
    (payload / stage.VERSION_FILE).write_bytes(version.encode("ascii") + b"\r\n")
    return payload


def _stage_installer(updates, version="9.9.9", content=b"setup-bytes", **fields):
    os.makedirs(updates, exist_ok=True)
    path = os.path.join(updates, stage.installer_name(version))
    with open(path, "wb") as handle:
        handle.write(content)
    staged = stage.Staged(version=version, path=path,
                          sha256=hashlib.sha256(content).hexdigest(),
                          size=len(content), **fields)
    stage.write_staged(str(updates), staged)
    return staged


# ---- where things are -------------------------------------------------------


def test_payload_dir_is_recognised_by_its_shape_with_windows_paths():
    payload = r"C:\Users\me\AppData\Local\Programs\FusedRenderPy\payload"
    present = {payload + "\\" + stage.LAUNCHER_NAME, payload + "\\" + stage.VERSION_FILE}
    found = stage.payload_dir(payload + r"\python\pythonw.exe",
                              isfile=present.__contains__, path=ntpath)
    assert found == payload
    assert stage.app_dir(found, path=ntpath) == ntpath.dirname(payload)


@pytest.mark.parametrize("executable", [
    r"C:\Python312\python.exe",                       # a pip install
    r"C:\proj\.venv\Scripts\python.exe",              # a venv
    r"C:\somewhere\python\python.exe",                # right folder name, no launcher
    "",
])
def test_payload_dir_is_none_outside_the_installed_app(executable):
    assert stage.payload_dir(executable, isfile=lambda p: False, path=ntpath) is None


def test_payload_dir_and_version_on_a_real_tree(tmp_path):
    payload = _payload(tmp_path, "1.2.3")
    found = stage.payload_dir(str(payload / "python" / "python.exe"))
    assert found == str(payload)
    assert stage.payload_version(found) == "1.2.3"


def test_payload_version_rejects_anything_that_is_not_a_version(tmp_path):
    payload = _payload(tmp_path)
    (payload / stage.VERSION_FILE).write_text("not a version\n", encoding="utf-8")
    assert stage.payload_version(str(payload)) is None
    assert stage.payload_version(None) is None
    assert stage.payload_version(str(tmp_path / "missing")) is None


def test_app_support_base_is_localappdata_on_windows_only():
    base = _flavor.app_support_base(windows=True, env={"LOCALAPPDATA": "L"})
    assert base == os.path.join("L", "fused-render")
    fallback = _flavor.app_support_base(windows=True, env={})
    assert fallback == os.path.join(os.path.expanduser("~"), "AppData", "Local",
                                    "fused-render")
    # Unchanged everywhere else.
    assert _flavor.app_support_base(windows=False) == os.path.expanduser(
        "~/Library/Application Support/fused-render")
    # The stage module is Windows-only, so it always asks for the Windows base.
    assert stage.updates_dir({"LOCALAPPDATA": "L"}) == os.path.join(
        "L", "fused-render", "updates")


def test_installer_name_refuses_a_version_that_could_leave_the_directory():
    assert stage.installer_name("1.2.3") == "FusedRenderPy-1.2.3-setup.exe"
    for bad in ("../evil", "1.2.3\\x", "", "v1", "1..2"):
        with pytest.raises(ValueError):
            stage.installer_name(bad)


# ---- the stamp ---------------------------------------------------------------


def test_stamp_round_trip_and_staged_version(tmp_path):
    payload = _payload(tmp_path, "0.4.10")
    updates = str(tmp_path / "updates")
    written = _stage_installer(updates, "9.9.9")
    assert stage.read_staged(updates) == written
    assert stage.staged_version(str(payload), updates) == "9.9.9"
    assert stage.installed_version(payload=str(payload), updates=updates) == "9.9.9"


def test_nothing_staged_reports_the_payload_version(tmp_path):
    payload = _payload(tmp_path, "0.4.10")
    updates = str(tmp_path / "updates")
    assert stage.read_staged(updates) is None
    assert stage.installed_version(payload=str(payload), updates=updates) == "0.4.10"
    # ...and nothing at all outside the installed app.
    assert stage.installed_version(executable=str(tmp_path / "bin" / "python")) is None


def test_a_stamp_whose_file_is_gone_or_changed_size_is_not_staged(tmp_path):
    updates = str(tmp_path / "updates")
    staged = _stage_installer(updates, "9.9.9")
    with open(staged.path, "ab") as handle:
        handle.write(b"extra")
    assert stage.read_staged(updates) is None
    os.unlink(staged.path)
    assert stage.read_staged(updates) is None


def test_a_stamp_cannot_point_outside_the_updates_dir(tmp_path):
    updates = tmp_path / "updates"
    _stage_installer(str(updates), "9.9.9")
    stamp = updates / stage.STAMP_NAME
    text = stamp.read_text(encoding="utf-8")
    stamp.write_text(text.replace("FusedRenderPy-9.9.9-setup.exe", "..\\\\evil.exe"),
                     encoding="utf-8")
    assert stage.read_staged(str(updates)) is None


def test_a_staged_version_that_is_not_newer_is_ignored_and_swept(tmp_path):
    payload = _payload(tmp_path, "9.9.9")
    updates = str(tmp_path / "updates")
    staged = _stage_installer(updates, "9.9.9")
    assert stage.staged_version(str(payload), updates) is None
    assert stage.installed_version(payload=str(payload), updates=updates) == "9.9.9"
    assert stage.discard_stale(str(payload), updates) is True
    assert not os.path.exists(staged.path)
    assert not os.path.exists(os.path.join(updates, stage.STAMP_NAME))
    assert stage.discard_stale(str(payload), updates) is False


def test_an_installer_that_was_tried_and_did_not_install_is_dropped(tmp_path):
    """Setup ran and the payload is still old: it failed. The next boot must
    offer the update again, not a restart card whose restart changes nothing."""
    payload = _payload(tmp_path, "0.4.10")
    updates = str(tmp_path / "updates")
    staged = _stage_installer(updates, "9.9.9", attempted=True)
    assert stage.staged_version(str(payload), updates) is None
    assert stage.discard_stale(str(payload), updates) is True
    assert not os.path.exists(staged.path)


def test_a_fresh_newer_installer_survives_the_boot_sweep(tmp_path):
    payload = _payload(tmp_path, "0.4.10")
    updates = str(tmp_path / "updates")
    staged = _stage_installer(updates, "9.9.9")
    assert stage.discard_stale(str(payload), updates) is False
    assert os.path.exists(staged.path)


# ---- running Setup ------------------------------------------------------------


class _Popen:
    def __init__(self, refuse_breakaway=False):
        self.calls = []
        self.refuse_breakaway = refuse_breakaway

    def __call__(self, command, **kwargs):
        self.calls.append((command, kwargs))
        if self.refuse_breakaway and kwargs["creationflags"] & stage.CREATE_BREAKAWAY_FROM_JOB:
            raise PermissionError(13, "Access is denied")
        return object()


def test_setup_is_started_silent_detached_and_out_of_the_job():
    popen = _Popen()
    stage.launch_installer(os.path.join("U", "setup.exe"), log="L", popen=popen)
    (command, kwargs), = popen.calls
    assert command == [os.path.join("U", "setup.exe"), "/VERYSILENT", "/SUPPRESSMSGBOXES",
                       "/NORESTART", "/NOWARM=1", "/RELAUNCH=1", "/LOG=L"]
    flags = kwargs["creationflags"]
    assert flags & stage.CREATE_BREAKAWAY_FROM_JOB
    assert flags & stage.DETACHED_PROCESS
    assert flags & stage.CREATE_NEW_PROCESS_GROUP
    # Never our own directory: a child whose cwd is payload\ locks the folder
    # Setup has to rename.
    assert kwargs["cwd"] == "U"
    assert kwargs["stdin"] == kwargs["stdout"] == kwargs["stderr"] == subprocess.DEVNULL
    assert "shell" not in kwargs


def test_the_creation_flags_are_the_win32_values():
    # subprocess only defines these on Windows; the numbers are the contract.
    assert stage.CREATE_BREAKAWAY_FROM_JOB == 0x01000000
    assert stage.DETACHED_PROCESS == 0x00000008
    assert stage.CREATE_NEW_PROCESS_GROUP == 0x00000200
    for name in ("CREATE_BREAKAWAY_FROM_JOB", "DETACHED_PROCESS", "CREATE_NEW_PROCESS_GROUP"):
        if hasattr(subprocess, name):  # Windows
            assert getattr(subprocess, name) == getattr(stage, name)


def test_a_refused_breakaway_is_retried_without_it():
    popen = _Popen(refuse_breakaway=True)
    stage.launch_installer(os.path.join("U", "setup.exe"), popen=popen)
    assert len(popen.calls) == 2
    retry_flags = popen.calls[1][1]["creationflags"]
    assert not retry_flags & stage.CREATE_BREAKAWAY_FROM_JOB
    assert retry_flags & stage.DETACHED_PROCESS


def test_apply_runs_the_staged_installer_once(tmp_path):
    payload = _payload(tmp_path, "0.4.10")
    updates = str(tmp_path / "updates")
    staged = _stage_installer(updates, "9.9.9")
    popen, lines = _Popen(), []
    assert stage.apply_staged(lines.append, payload=str(payload), updates=updates,
                              popen=popen) is True
    (command, _kwargs), = popen.calls
    assert command[0] == staged.path
    assert "/RELAUNCH=1" in command
    assert command[-1] == "/LOG=" + os.path.join(updates, stage.LOG_NAME)
    assert any("9.9.9" in line for line in lines)
    # Marked as tried, so a second relaunch does not run it again...
    assert stage.read_staged(updates).attempted is True
    assert stage.apply_staged(payload=str(payload), updates=updates, popen=popen) is False
    assert len(popen.calls) == 1


def test_apply_refuses_a_file_that_no_longer_matches_its_signed_hash(tmp_path):
    payload = _payload(tmp_path, "0.4.10")
    updates = str(tmp_path / "updates")
    staged = _stage_installer(updates, "9.9.9", content=b"good-bytes")
    with open(staged.path, "wb") as handle:
        handle.write(b"evil-bytes")  # same length: the size check passes
    popen = _Popen()
    assert stage.apply_staged(payload=str(payload), updates=updates, popen=popen) is False
    assert popen.calls == []
    assert not os.path.exists(staged.path)


@pytest.mark.parametrize("staged_version", [None, "0.4.10", "0.4.9"])
def test_apply_does_nothing_without_a_newer_staged_installer(tmp_path, staged_version):
    payload = _payload(tmp_path, "0.4.10")
    updates = str(tmp_path / "updates")
    if staged_version is not None:
        _stage_installer(updates, staged_version)
    popen = _Popen()
    assert stage.apply_staged(payload=str(payload), updates=updates, popen=popen) is False
    assert popen.calls == []


def test_apply_never_raises_and_reports_a_spawn_failure(tmp_path):
    payload = _payload(tmp_path, "0.4.10")
    updates = str(tmp_path / "updates")
    _stage_installer(updates, "9.9.9")

    def broken(command, **kwargs):
        raise OSError("no such file")

    lines = []
    assert stage.apply_staged(lines.append, payload=str(payload), updates=updates,
                              popen=broken) is False
    assert lines and "could not start" in lines[-1]
    # Outside the installed app there is nothing to apply at all.
    assert stage.apply_staged(executable=str(tmp_path / "python"), updates=updates) is False


def test_apply_on_relaunch_is_a_no_op_off_windows(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", False)
    called = []
    monkeypatch.setattr(stage, "apply_staged", lambda log=None: called.append(1) or True)
    assert update.apply_on_relaunch() is False
    assert called == []


def test_apply_on_relaunch_hands_over_on_windows_and_never_raises(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setattr(stage, "apply_staged", lambda log=None: True)
    assert update.apply_on_relaunch(print) is True

    def boom(log=None):
        raise RuntimeError("x")

    monkeypatch.setattr(stage, "apply_staged", boom)
    assert update.apply_on_relaunch() is False


# ---- the manager ---------------------------------------------------------------


def _manager(monkeypatch, tmp_path, *, available="9.9.9", current="0.4.10"):
    payload = _payload(tmp_path, current)
    updates = tmp_path / "updates"
    manager = windows.UpdateManager(bundle=str(payload), updates=str(updates))
    monkeypatch.setattr(windows, "__version__", current)
    manifest = {"schema": 1, "version": available,
                "url": "https://example.invalid/FusedRenderPy-setup.exe",
                "sha256": hashlib.sha256(b"new-setup").hexdigest(), "signature": "g"}
    monkeypatch.setattr(common, "fetch_manifest", lambda url, **kwargs: dict(manifest))
    monkeypatch.setattr(manager, "_check_disk_space", lambda updates: None)
    return manager, payload, updates


def _fake_download(content=b"new-setup"):
    def download(manifest, *, dir, prefix, suffix, progress, should_abort):
        assert prefix == "fused-render-download-" and suffix == ".part"
        progress(len(content), len(content))
        path = os.path.join(dir, prefix + "x" + suffix)
        with open(path, "wb") as handle:
            handle.write(content)
        return path
    return download


def test_the_manifest_url_is_the_windows_prefix():
    assert windows.MANIFEST_URL.endswith("/fused-render-windows/latest.json") or \
        os.environ.get("FUSED_RENDER_UPDATE_MANIFEST_URL")


def test_method(tmp_path):
    assert windows.UpdateManager(bundle=None, check_only=True).method() == "none"
    assert windows.UpdateManager(bundle=str(_payload(tmp_path))).method() == "installer"


def test_check_finds_newer_and_up_to_date(monkeypatch, tmp_path):
    manager, _, _ = _manager(monkeypatch, tmp_path)
    status = manager.check()
    assert (status["state"], status["latest_version"], status["method"]) == (
        "available", "9.9.9", "installer")
    manager, _, _ = _manager(monkeypatch, tmp_path / "b", available="0.4.10")
    assert manager.check()["state"] == "idle"


def test_install_stages_the_verified_installer_and_reports_installed(monkeypatch, tmp_path):
    manager, payload, updates = _manager(monkeypatch, tmp_path)
    manager.check()
    monkeypatch.setattr(common, "download_verified", _fake_download())
    manager.install()
    manager._install_thread.join(timeout=5)

    status = manager.status()
    assert status["state"] == "installed", status
    staged = stage.read_staged(str(updates))
    assert staged is not None and staged.version == "9.9.9" and not staged.attempted
    assert staged.sha256 == hashlib.sha256(b"new-setup").hexdigest()
    with open(staged.path, "rb") as handle:
        assert handle.read() == b"new-setup"
    # The partial is gone, and the payload was not touched: nothing can be
    # replaced under a running app on Windows.
    assert sorted(os.listdir(updates)) == sorted(
        [stage.installer_name("9.9.9"), stage.STAMP_NAME])
    assert stage.payload_version(str(payload)) == "0.4.10"
    assert manager._disk_version() == "9.9.9"
    # No row survives a clean install (the shared _manager rule).
    assert jobs.list_jobs() == []
    # ...and that staged file is exactly what a relaunch runs.
    popen = _Popen()
    assert stage.apply_staged(payload=str(payload), updates=str(updates), popen=popen)
    assert popen.calls[0][0][0] == staged.path


def test_a_staged_installer_survives_the_boot_sweep_of_partial_downloads(
        monkeypatch, tmp_path):
    manager, _, updates = _manager(monkeypatch, tmp_path)
    staged = _stage_installer(str(updates), "9.9.9")
    partial = updates / "fused-render-download-abc.part"
    partial.write_bytes(b"half")
    manager._sweep_stale_downloads()
    assert not partial.exists()
    assert os.path.exists(staged.path)
    assert stage.read_staged(str(updates)) is not None


def test_a_newer_release_supersedes_the_one_already_staged(monkeypatch, tmp_path):
    manager, _, updates = _manager(monkeypatch, tmp_path, available="9.9.9")
    old = _stage_installer(str(updates), "5.0.0")
    assert manager.check()["state"] == "available"
    monkeypatch.setattr(common, "download_verified", _fake_download())
    manager.install()
    manager._install_thread.join(timeout=5)
    assert manager.status()["state"] == "installed"
    assert not os.path.exists(old.path)
    assert stage.read_staged(str(updates)).version == "9.9.9"


def test_a_check_after_staging_stays_installed(monkeypatch, tmp_path):
    manager, _, updates = _manager(monkeypatch, tmp_path)
    _stage_installer(str(updates), "9.9.9")
    assert manager.check(force=True)["state"] == "installed"


def test_cancelling_mid_download_reverts_to_available_and_stages_nothing(
        monkeypatch, tmp_path):
    manager, _, updates = _manager(monkeypatch, tmp_path)
    manager.check()

    def cancelled(manifest, *, dir, prefix, suffix, progress, should_abort):
        jobs.request_cancel("sys:update:9.9.9")
        progress(4, 8)
        assert should_abort()
        raise common.UpdateCancelled("cancelled")

    monkeypatch.setattr(common, "download_verified", cancelled)
    manager.install()
    manager._install_thread.join(timeout=5)
    status = manager.status()
    assert (status["state"], status["latest_version"]) == ("available", "9.9.9")
    assert stage.read_staged(str(updates)) is None


def test_a_cancel_on_the_last_tick_discards_the_download(monkeypatch, tmp_path):
    manager, _, updates = _manager(monkeypatch, tmp_path)
    manager.check()

    def download(manifest, *, dir, prefix, suffix, progress, should_abort):
        path = _fake_download()(manifest, dir=dir, prefix=prefix, suffix=suffix,
                                progress=progress, should_abort=should_abort)
        jobs.request_cancel("sys:update:9.9.9")
        return path

    monkeypatch.setattr(common, "download_verified", download)
    manager.install()
    manager._install_thread.join(timeout=5)
    assert manager.status()["state"] == "available"
    assert os.listdir(updates) == []


def test_a_checksum_mismatch_is_an_error_and_stages_nothing(monkeypatch, tmp_path):
    manager, _, updates = _manager(monkeypatch, tmp_path)
    manager.check()

    def bad(manifest, *, dir, prefix, suffix, progress, should_abort):
        raise ValueError("downloaded file does not match the signed manifest")

    monkeypatch.setattr(common, "download_verified", bad)
    manager.install()
    manager._install_thread.join(timeout=5)
    assert manager.status()["state"] == "error"
    assert stage.read_staged(str(updates)) is None


def test_the_real_download_rejects_bytes_that_do_not_match_the_manifest(tmp_path):
    """`common.download_verified` itself, with a fake HTTPS response: the
    Windows manager adds no verification of its own, so this is the check."""
    class _Response:
        def __init__(self, data):
            self._chunks = [data, b""]

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def getheader(self, name):
            return None

        def read(self, size):
            return self._chunks.pop(0)

    manifest = {"version": "9.9.9", "url": "https://example.invalid/s.exe",
                "sha256": hashlib.sha256(b"expected").hexdigest()}
    with pytest.raises(ValueError):
        common.download_verified(manifest, dir=str(tmp_path),
                                 urlopen_fn=lambda url, timeout: _Response(b"other"))
    assert os.listdir(tmp_path) == []
    path = common.download_verified(manifest, dir=str(tmp_path),
                                    urlopen_fn=lambda url, timeout: _Response(b"expected"))
    assert os.path.exists(path)
    with pytest.raises(ValueError):
        common.download_verified({**manifest, "url": "http://example.invalid/s.exe"},
                                 dir=str(tmp_path))


def test_a_check_only_manager_refuses_to_install(monkeypatch, tmp_path):
    manager = windows.UpdateManager(bundle=None, method="none", check_only=True,
                                    updates=str(tmp_path / "u"))
    monkeypatch.setattr(windows, "__version__", "0.4.10")
    monkeypatch.setattr(common, "fetch_manifest", lambda url, **kwargs: {
        "schema": 1, "version": "9.9.9", "url": "https://x/y", "sha256": "s",
        "signature": "g"})
    manager.check()
    assert manager.install()["state"] == "available"


# ---- start() and the platform dispatch ------------------------------------------


def test_start_noop_when_unpackaged(monkeypatch):
    monkeypatch.setattr(windows, "_manager", None)
    monkeypatch.delenv(windows.DEV_MANAGER_ENV, raising=False)
    monkeypatch.setattr(stage, "payload_dir", lambda *a, **k: None)
    assert windows.start() is None
    assert windows.manager() is None


def test_start_noop_when_cryptography_is_unavailable(monkeypatch, caplog, tmp_path):
    payload = _payload(tmp_path)
    monkeypatch.setattr(windows, "_manager", None)
    monkeypatch.setattr(common, "CRYPTO_AVAILABLE", False)
    monkeypatch.setattr(stage, "payload_dir", lambda *a, **k: str(payload))
    with caplog.at_level("WARNING", logger="fused_render.update"):
        assert windows.start() is None
    assert "cryptography" in caplog.text


def test_dev_run_gets_a_check_only_manager_when_asked(monkeypatch):
    monkeypatch.setattr(windows, "_manager", None)
    monkeypatch.setattr(stage, "payload_dir", lambda *a, **k: None)
    monkeypatch.setenv(windows.DEV_MANAGER_ENV, "1")
    monkeypatch.setattr(windows.UpdateManager, "start_auto_checks", lambda self: None)
    manager = windows.start()
    assert manager is not None and windows.manager() is manager
    assert manager.status()["check_only"] is True
    assert manager.status()["method"] == "none"


def test_start_in_the_installed_app_sweeps_a_spent_installer(monkeypatch, tmp_path):
    payload = _payload(tmp_path, "9.9.9")
    updates = tmp_path / "updates"
    spent = _stage_installer(str(updates), "9.9.9")
    monkeypatch.setattr(windows, "_manager", None)
    monkeypatch.setattr(stage, "payload_dir", lambda *a, **k: str(payload))
    monkeypatch.setattr(stage, "updates_dir", lambda env=None: str(updates))
    monkeypatch.setattr(windows.UpdateManager, "start_auto_checks", lambda self: None)
    manager = windows.start()
    assert manager is not None and manager.method() == "installer"
    assert not os.path.exists(spent.path)
    assert update.manager() is manager


def test_the_dispatch_starts_the_windows_manager_on_windows(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    sentinel = object()
    monkeypatch.setattr(windows, "start", lambda: sentinel)
    assert update.start() is sentinel


def test_supported_follows_the_installed_payload_on_windows(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.delenv(windows.DEV_MANAGER_ENV, raising=False)
    monkeypatch.setattr(stage, "payload_dir", lambda *a, **k: "C:\\payload")
    assert update.supported() is True
    monkeypatch.setattr(stage, "payload_dir", lambda *a, **k: None)
    assert update.supported() is False


def test_installed_version_on_windows_is_the_staged_or_payload_version(monkeypatch):
    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setattr(stage, "installed_version", lambda **k: "9.9.9")
    assert installed.installed_version() == "9.9.9"


def test_self_update_is_declared_on_every_desktop_platform():
    for platform in capabilities.PLATFORMS:
        assert capabilities.supported("self_update", platform)


# ---- real Windows only -------------------------------------------------------------
# These run in the `test-python-windows` CI job, the only place the Win32
# process-creation flags can be handed to a real CreateProcess.


@pytest.mark.skipif(sys.platform != "win32", reason="CreateProcess creation flags")
def test_the_detached_spawn_is_accepted_by_windows():
    """`launch_installer` with the real `subprocess.Popen`: Windows must accept
    DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP, with CREATE_BREAKAWAY_FROM_JOB
    or (when a job the runner put us in forbids breakaway) through the retry
    without it. The "installer" is this interpreter, which exits at once
    because /VERYSILENT is not a script it can open."""
    process = stage.launch_installer(sys.executable, relaunch=False)
    try:
        assert process.pid > 0
        assert process.wait(timeout=60) != 0
    finally:
        if process.poll() is None:
            process.kill()


@pytest.mark.skipif(sys.platform != "win32", reason="the real %LOCALAPPDATA%")
def test_the_updates_dir_is_under_localappdata_on_a_real_windows():
    assert _platform.IS_WINDOWS
    base = _flavor.app_support_base()
    assert os.path.normcase(base).startswith(os.path.normcase(os.environ["LOCALAPPDATA"]))
    assert stage.updates_dir() == os.path.join(base, "updates")


def test_this_test_run_is_not_the_installed_app():
    # Whatever the OS: pytest's interpreter is a venv or a system Python.
    assert stage.payload_dir() is None
    assert stage.installed_version() is None
