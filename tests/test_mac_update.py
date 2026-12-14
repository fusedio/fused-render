"""macOS in-app updater (fused_render/update/mac.py) and its API surface.

The signed-manifest crypto path lives in update/common.py; these tests cover
what's specific to mac:
the brew/dmg method decision, the manager's state machine (including that a
brew-managed bundle installs down the same DMG path and carries no terminal
command at all), and the /api/update endpoints' guards.
"""
import os
import subprocess
import sys
import threading
import time
import types

import pytest
from fastapi.testclient import TestClient

from fused_render import jobs
from fused_render.server.app import create_app
from fused_render.update import common, mac


# ---- detect_method -----------------------------------------------------------


def _run_stub(returncode: int, stdout: str = ""):
    def run(cmd, **kwargs):
        return types.SimpleNamespace(returncode=returncode, stdout=stdout, stderr="")

    return run


def test_detect_method_none_when_unbundled():
    assert mac.detect_method(None) == "none"


def test_detect_method_dmg_when_brew_probe_missing(monkeypatch):
    monkeypatch.setattr(mac, "find_brew", lambda: None)
    assert mac.detect_method("/Applications/FusedRender.app") == "dmg"


def test_detect_method_dmg_when_cask_not_installed():
    method = mac.detect_method("/Applications/FusedRender.app", brew="/fake/brew",
                               run=_run_stub(1))
    assert method == "dmg"


def test_detect_method_brew_when_listed_artifact_matches(tmp_path):
    bundle = tmp_path / "FusedRender.app"
    bundle.mkdir()
    method = mac.detect_method(str(bundle), brew="/fake/brew",
                               run=_run_stub(0, f"==> App\n{bundle}\n"))
    assert method == "brew"


def test_detect_method_dmg_when_listed_artifact_elsewhere(tmp_path):
    bundle = tmp_path / "FusedRender.app"
    bundle.mkdir()
    other = tmp_path / "Other.app"
    other.mkdir()
    method = mac.detect_method(str(bundle), brew="/fake/brew",
                               run=_run_stub(0, f"{other}\n"))
    assert method == "dmg"


def test_detect_method_dmg_when_brew_errors(tmp_path):
    def run(cmd, **kwargs):
        raise subprocess.TimeoutExpired(cmd, 30)

    bundle = tmp_path / "FusedRender.app"
    bundle.mkdir()
    assert mac.detect_method(str(bundle), brew="/fake/brew", run=run) == "dmg"


# ---- UpdateManager state machine ----------------------------------------------


def _manager(monkeypatch, *, method="dmg", available=None, current="0.4.10"):
    # A bundle path that exists on no machine: _disk_version() must read None
    # so these tests never see the developer's real /Applications install.
    manager = mac.UpdateManager(bundle="/nonexistent/FusedRender.app", method=method)
    monkeypatch.setattr(mac, "__version__", current)
    if available is not None:
        manifest = {"schema": 1, "version": available, "url": "https://x/y.dmg",
                    "sha256": "s", "signature": "g"}
        monkeypatch.setattr(common, "fetch_manifest",
                            lambda url, **kwargs: dict(manifest))
    return manager


def test_check_finds_newer(monkeypatch):
    manager = _manager(monkeypatch, available="9.9.9")
    status = manager.check()
    assert status["state"] == "available"
    assert status["latest_version"] == "9.9.9"


def test_check_up_to_date(monkeypatch):
    manager = _manager(monkeypatch, available="0.0.1")
    status = manager.check()
    assert status["state"] == "idle"
    assert status["latest_version"] is None


def test_check_failure_keeps_available(monkeypatch):
    manager = _manager(monkeypatch, available="9.9.9")
    assert manager.check()["state"] == "available"

    def boom(url, **kwargs):
        raise OSError("offline")

    monkeypatch.setattr(common, "fetch_manifest", boom)
    status = manager.check(force=True)
    assert status["state"] == "available"
    assert status["latest_version"] == "9.9.9"


def test_check_failure_without_prior_update_is_idle(monkeypatch):
    manager = _manager(monkeypatch)

    def boom(url, **kwargs):
        raise OSError("offline")

    monkeypatch.setattr(common, "fetch_manifest", boom)
    assert manager.check()["state"] == "idle"


def test_install_requires_available_state(monkeypatch):
    manager = _manager(monkeypatch)
    assert manager.install()["state"] == "idle"


def test_install_runs_method_and_lands_installed(monkeypatch):
    manager = _manager(monkeypatch, available="9.9.9")
    manager.check()
    done = []
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: done.append(manifest))
    manager.install()
    manager._install_thread.join(timeout=5)
    assert done and done[0]["version"] == "9.9.9"
    assert manager.status()["state"] == "installed"


def test_install_failure_surfaces_error(monkeypatch):
    manager = _manager(monkeypatch, available="9.9.9")
    manager.check()

    def boom(manifest):
        raise RuntimeError("disk full")

    monkeypatch.setattr(manager, "_install_dmg", boom)
    manager.install()
    manager._install_thread.join(timeout=5)
    status = manager.status()
    assert status["state"] == "error"
    assert "disk full" in status["error"]


def test_install_retry_allowed_from_error(monkeypatch):
    manager = _manager(monkeypatch, available="9.9.9")
    manager.check()
    monkeypatch.setattr(manager, "_install_dmg",
                        lambda manifest: (_ for _ in ()).throw(RuntimeError("x")))
    manager.install()
    manager._install_thread.join(timeout=5)
    assert manager.status()["state"] == "error"
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: None)
    manager.install()
    manager._install_thread.join(timeout=5)
    assert manager.status()["state"] == "installed"


def test_install_takes_a_newer_version_found_by_the_recheck(monkeypatch):
    """`_latest` is set by whichever periodic check last ran and can be up to
    CHECK_INTERVAL_S (5 min) stale. If a newer release was published in that
    window, install() must fetch THAT one rather than the version that was
    on screen when Install was clicked (Akshil, 2026-09-19: "before
    downloading the version we show, check if there is new version available
    and then download the newer version instead"). `expected_version` is what
    the caller (the client) had on screen — here, "9.9.9", the version found
    by the check() below — and the reply names the version that actually
    went, so the client's next paint says v9.9.10."""
    manager = mac.UpdateManager(bundle="/nonexistent/FusedRender.app", method="dmg")
    monkeypatch.setattr(mac, "__version__", "0.4.10")
    versions = iter(["9.9.9", "9.9.10", "9.9.10"])

    def fetch(url, **kwargs):
        return {"schema": 1, "version": next(versions), "url": "https://x/y.dmg",
                "sha256": "s", "signature": "g"}

    monkeypatch.setattr(common, "fetch_manifest", fetch)
    manager.check()
    assert manager.status()["latest_version"] == "9.9.9"

    done = []
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: done.append(manifest))
    status = manager.install(expected_version="9.9.9")
    # The stubbed swap can finish before install() returns, so either half
    # of "it went" is fine — what matters is that it is not "available".
    assert status["state"] in ("installing", "installed")
    assert status["latest_version"] == "9.9.10"
    manager._install_thread.join(timeout=5)
    assert done and done[0]["version"] == "9.9.10"


def test_install_rechecks_even_when_the_next_auto_tick_is_long_overdue(monkeypatch):
    """The app can sit open with nothing happening for a while (backgrounded,
    machine asleep) between one check finding an update and the user actually
    clicking Install — long enough that the 5-minute auto loop should have
    ticked again but, for whatever reason, hasn't. install()'s recheck must
    not depend on that next tick ever landing: it forces its own fetch, which
    ignores both the "only recheck from idle" rule and the MIN_CHECK_GAP_S
    throttle that a plain check() would respect."""
    manager = mac.UpdateManager(bundle="/nonexistent/FusedRender.app", method="dmg")
    monkeypatch.setattr(mac, "__version__", "0.4.10")
    versions = iter(["9.9.9", "9.9.10"])

    def fetch(url, **kwargs):
        return {"schema": 1, "version": next(versions), "url": "https://x/y.dmg",
                "sha256": "s", "signature": "g"}

    monkeypatch.setattr(common, "fetch_manifest", fetch)
    manager.check()
    assert manager.status()["latest_version"] == "9.9.9"
    # No auto-tick has actually happened since — back-date the throttle clock
    # well past both gaps so a non-forced check would have refused to fetch.
    manager._last_check_at = time.monotonic() - 10 * common.CHECK_INTERVAL_S

    done = []
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: done.append(manifest))
    status = manager.install(expected_version="9.9.9")
    # The overdue recheck still ran, found a newer version, and that is what
    # goes — same rule as the test above.
    assert status["latest_version"] == "9.9.10"
    manager._install_thread.join(timeout=5)
    assert done and done[0]["version"] == "9.9.10"


def test_install_takes_the_newer_version_the_background_loop_already_found(monkeypatch):
    """The background loop force-checks on its own five-minute cadence,
    independent of any click. If it already advanced `_latest` to a newer
    version before the client's last poll caught up, the screen the user
    clicked on still names the OLD version — and install()'s own recheck
    finds nothing new, because the server had already moved before this
    call even started. The newer version is still what gets installed: the
    comparison is against what the CLIENT says it saw (`expected_version`),
    and `_latest` is newer than that."""
    manager = mac.UpdateManager(bundle="/nonexistent/FusedRender.app", method="dmg")
    monkeypatch.setattr(mac, "__version__", "0.4.10")
    manifest_version = {"v": "9.9.9"}

    def fetch(url, **kwargs):
        return {"schema": 1, "version": manifest_version["v"], "url": "https://x/y.dmg",
                "sha256": "s", "signature": "g"}

    monkeypatch.setattr(common, "fetch_manifest", fetch)
    manager.check()
    assert manager.status()["latest_version"] == "9.9.9"

    # The background loop ticks on its own, finds a newer release. The
    # client hasn't polled again yet, so its screen still says "9.9.9".
    manifest_version["v"] = "9.9.10"
    manager.check(force=True)
    assert manager.status()["latest_version"] == "9.9.10"

    done = []
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: done.append(manifest))
    status = manager.install(expected_version="9.9.9")  # what the client's screen said
    # The stubbed swap can finish before install() returns, so either half
    # of "it went" is fine — what matters is that it is not "available".
    assert status["state"] in ("installing", "installed")
    assert status["latest_version"] == "9.9.10"
    manager._install_thread.join(timeout=5)
    assert done and done[0]["version"] == "9.9.10"


def test_install_defers_when_the_manifest_moved_to_something_not_newer(monkeypatch):
    """The one case that still waits for a second click: the recheck finds a
    version that is NOT newer than the one on screen (a manifest rolled back,
    or pointing somewhere unrelated). Installing that under a button that
    said "Update to v9.9.10" would be a downgrade nobody asked for, so the
    state is left "available" with the refreshed version and nothing runs."""
    manager = mac.UpdateManager(bundle="/nonexistent/FusedRender.app", method="dmg")
    monkeypatch.setattr(mac, "__version__", "0.4.10")
    versions = iter(["9.9.10", "9.9.9", "9.9.9"])

    def fetch(url, **kwargs):
        return {"schema": 1, "version": next(versions), "url": "https://x/y.dmg",
                "sha256": "s", "signature": "g"}

    monkeypatch.setattr(common, "fetch_manifest", fetch)
    manager.check()
    assert manager.status()["latest_version"] == "9.9.10"

    done = []
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: done.append(manifest))
    status = manager.install(expected_version="9.9.10")
    assert manager._install_thread is None
    assert done == []
    assert status["state"] == "available"
    assert status["latest_version"] == "9.9.9"


def test_install_defers_on_a_malformed_expected_version(monkeypatch):
    """`expected_version` is client input. A string `is_newer` cannot parse
    must not blow up the endpoint — it is treated as "not newer": nothing is
    installed and the reply names the version that is really current."""
    manager = mac.UpdateManager(bundle="/nonexistent/FusedRender.app", method="dmg")
    monkeypatch.setattr(mac, "__version__", "0.4.10")

    def fetch(url, **kwargs):
        return {"schema": 1, "version": "9.9.9", "url": "https://x/y.dmg",
                "sha256": "s", "signature": "g"}

    monkeypatch.setattr(common, "fetch_manifest", fetch)
    manager.check()
    done = []
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: done.append(manifest))
    status = manager.install(expected_version="9.9.9-beta")
    assert manager._install_thread is None
    assert done == []
    assert status["state"] == "available"
    assert status["latest_version"] == "9.9.9"


def test_install_does_not_hit_the_network_when_there_is_nothing_to_install(monkeypatch):
    """The re-check in install() is only worth it when an install might
    actually proceed — an idle manager (no known update) must not fetch."""
    manager = _manager(monkeypatch)  # no `available`: common.fetch_manifest is left unpatched
    assert manager.install()["state"] == "idle"


# ---- brew path: one install path, and never a brew command anywhere ----------


def test_brew_available_has_no_manual_command_either(monkeypatch):
    """The method is informational only (D767): a brew-managed bundle gets the
    same status shape as a dmg one, `manual_command` included — the app never
    offers a brew command because it never runs brew on itself."""
    manager = _manager(monkeypatch, method="brew", available="9.9.9")
    status = manager.check()
    assert status["state"] == "available"
    assert status["method"] == "brew"
    assert status["manual_command"] is None


def test_dmg_available_has_no_manual_command(monkeypatch):
    manager = _manager(monkeypatch, available="9.9.9")
    status = manager.check()
    assert status["state"] == "available"
    assert status["manual_command"] is None


def test_brew_install_takes_the_dmg_path(monkeypatch, tmp_path):
    """A brew-managed install used to be a no-op on POST /install (the user ran
    the brew command). It now installs exactly like a DMG one — one install
    path for every install type (D767) — and carries no command with it."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    manager._method = "brew"
    manager.check(force=True)
    assert manager.status()["manual_command"] is None

    # Recorded, not real: `_install_dmg` would otherwise download the manifest's
    # URL. The assertion is that it RAN — a brew install used to be refused
    # before it got here.
    ran = []
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: ran.append(manifest))

    manager.install()
    assert manager._install_thread is not None
    manager._install_thread.join(timeout=5)
    # The recorder returns instantly, so `install()`'s own return may already
    # say "installed" — the state to assert on is the settled one.
    assert len(ran) == 1
    assert ran[0]["version"] == "9.9.9"
    assert manager.status()["state"] == "installed"


def test_a_failed_brew_install_has_no_terminal_command(monkeypatch, tmp_path):
    """A failed install on a brew-managed bundle offers no way out but "Try
    again": the app will not hand the user a brew command it would not run
    itself (the cask's `uninstall quit:` would quit the app mid-upgrade)."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    manager._method = "brew"
    manager.check(force=True)
    monkeypatch.setattr(manager, "_install_dmg",
                        lambda manifest: (_ for _ in ()).throw(RuntimeError("boom")))
    manager.install()
    manager._install_thread.join(timeout=5)
    status = manager.status()
    assert status["state"] == "error"
    assert status["manual_command"] is None


def test_a_failed_dmg_install_has_no_terminal_command(monkeypatch, tmp_path):
    """Same failure on a dmg-managed bundle: the badge shows the raw error and
    a "Try again", with no command of any kind."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    monkeypatch.setattr(manager, "_install_dmg",
                        lambda manifest: (_ for _ in ()).throw(RuntimeError("boom")))
    manager.install()
    manager._install_thread.join(timeout=5)
    status = manager.status()
    assert status["state"] == "error"
    assert status["manual_command"] is None


def test_status_notices_external_upgrade_without_a_check(monkeypatch):
    """The badge polls status() every minute; a terminal `brew upgrade` must
    flip it to "installed" then, not after the next hourly check tick."""
    manager = _manager(monkeypatch, method="brew", available="9.9.9")
    assert manager.check()["state"] == "available"
    monkeypatch.setattr(manager, "_disk_version", lambda: "9.9.9")
    status = manager.status()
    assert status["state"] == "installed"
    assert status["manual_command"] is None


def test_brew_external_upgrade_flips_check_to_installed(monkeypatch):
    """The user runs brew in a terminal; the next check() sees the new bundle
    on disk and lands on "installed"."""
    manager = _manager(monkeypatch, method="brew", available="9.9.9")
    assert manager.check()["state"] == "available"
    monkeypatch.setattr(manager, "_disk_version", lambda: "9.9.9")
    status = manager.check(force=True)
    assert status["state"] == "installed"
    assert status["manual_command"] is None


def test_failed_check_keeps_installed_when_disk_is_current(monkeypatch):
    """A network blip after a completed install must not resurface the install
    button — the error path re-derives state from the bundle on disk."""
    manager = _manager(monkeypatch, available="9.9.9")
    monkeypatch.setattr(manager, "_disk_version", lambda: "9.9.9")
    assert manager.check()["state"] == "installed"

    def boom(url, **kwargs):
        raise OSError("offline")

    monkeypatch.setattr(common, "fetch_manifest", boom)
    assert manager.check(force=True)["state"] == "installed"


def test_check_reports_installed_once_disk_has_the_update(monkeypatch):
    """After a swap (ours or a manual brew upgrade) the running __version__ is
    still old; a later auto-check must land on "installed", not flip back to
    "available" with a live install button."""
    manager = _manager(monkeypatch, available="9.9.9")
    monkeypatch.setattr(manager, "_disk_version", lambda: "9.9.9")
    status = manager.check()
    assert status["state"] == "installed"
    assert status["latest_version"] == "9.9.9"


# ---- the check throttle ------------------------------------------------------
#
# The client checks when the app comes back to the front (update-status.ts), so
# POST /api/update/check is now driven by a window event rather than only by a
# button. MIN_CHECK_GAP_S is the server-side backstop under that: the client's
# own 30-minute gap lives in one tab's module state and any reload resets it.


def _counting_manager(monkeypatch, *, available="9.9.9", current="0.4.10"):
    manager = mac.UpdateManager(bundle="/nonexistent/FusedRender.app", method="dmg")
    monkeypatch.setattr(mac, "__version__", current)
    manifest = {"schema": 1, "version": available, "url": "https://x/y.dmg",
                "sha256": "s", "signature": "g"}
    calls = []

    def fetch(url, **kwargs):
        calls.append(url)
        return dict(manifest)

    monkeypatch.setattr(common, "fetch_manifest", fetch)
    return manager, calls


def test_a_second_check_inside_the_gap_does_not_touch_the_network(monkeypatch):
    manager, calls = _counting_manager(monkeypatch)
    assert manager.check()["state"] == "available"
    assert len(calls) == 1
    # Same state back, but nothing fetched: the answer is the last check's.
    assert manager.check()["state"] == "available"
    assert len(calls) == 1


def test_force_always_fetches_however_recent_the_last_check(monkeypatch):
    manager, calls = _counting_manager(monkeypatch)
    manager.check()
    manager.check(force=True)
    manager.check(force=True)
    assert len(calls) == 3


def test_a_check_past_the_gap_fetches_again(monkeypatch):
    manager, calls = _counting_manager(monkeypatch)
    manager.check()
    assert len(calls) == 1
    # Age the recorded timestamp rather than the clock: MIN_CHECK_GAP_S is
    # read against real time.monotonic(), which nothing here should redefine.
    manager._last_check_at -= mac.MIN_CHECK_GAP_S + 1
    # …and from "idle" — a non-forced check only ever looks from there (the
    # first check found a version, which by itself is a reason not to re-ask).
    manager._state = "idle"
    manager.check()
    assert len(calls) == 2


def test_a_throttled_check_still_notices_an_external_upgrade(monkeypatch):
    """The throttle returns status(), which re-reads the bundle on disk — so a
    `brew upgrade` in a terminal is still noticed by a throttled call."""
    manager, calls = _counting_manager(monkeypatch)
    assert manager.check()["state"] == "available"
    monkeypatch.setattr(manager, "_disk_version", lambda: "9.9.9")
    assert manager.check()["state"] == "installed"
    assert len(calls) == 1


def test_a_non_forced_check_never_re_asks_once_an_update_is_known(monkeypatch):
    """The check-on-return must not flip an "available" (or installed, or
    failed) manager back through "checking" — install() refuses in that state
    and the badge hides (bugbot, PR #1078). Only "idle" is worth a fresh look."""
    manager = _manager(monkeypatch, available="9.9.9")
    manager.check(force=True)
    assert manager.status()["state"] == "available"
    fetched = []
    monkeypatch.setattr(common, "fetch_manifest",
                        lambda url: fetched.append(url) or {"version": "9.9.9"})
    manager._last_check_at = None  # not the gap throttle — the state one
    status = manager.check()
    assert status["state"] == "available"
    assert fetched == []
    for state in ("installed", "error"):
        manager._state = state
        assert manager.check()["state"] == state
    assert fetched == []
    # …and from idle it does look.
    manager._state = "idle"
    manager.check()
    assert len(fetched) == 1


def test_the_auto_loop_forces_its_tick(monkeypatch):
    """The hourly tick is the cadence itself: it must not be swallowed because
    a focus flip fetched a minute earlier."""
    manager = mac.UpdateManager(bundle="/nonexistent/FusedRender.app", method="dmg")
    monkeypatch.delenv("FUSED_RENDER_NO_AUTO_UPDATE", raising=False)
    monkeypatch.setattr(mac, "MAC_STARTUP_DELAY_S", 0.0)
    monkeypatch.setattr(manager, "_sweep_stale_downloads", lambda: None)
    forced = []

    def check(force=False):
        forced.append(force)
        return manager.status()

    monkeypatch.setattr(manager, "check", check)
    # Review finding: the loop's own `time.sleep(common.CHECK_INTERVAL_S)`
    # (300s, real) after this one tick was left UNPATCHED — daemon or not,
    # that is 300 real seconds of a background thread alive in the pytest
    # WORKER PROCESS, easily outliving the rest of a slower CI
    # run, and an interpreter shutdown with a thread still parked mid-sleep
    # is exactly the kind of leak `conftest.py`'s `_no_schedule_loop_thread`/
    # `_no_tasks_watch_thread`/`_no_ai_idle_reaper_thread`/etc. exist to
    # prevent for every OTHER background loop this app starts — this one
    # just wasn't one of them. Same fix as the sibling test just above
    # (`test_the_check_only_manager_never_sweeps_the_shared_updates_dir`):
    # patch `time.sleep` itself so the SAME call that reports the tick also
    # ends the loop, and drain the thread before returning rather than
    # trusting "it's a daemon" to make it harmless.
    done = threading.Event()
    real_sleep = time.sleep  # `mac.time` IS the `time` module: patching mac.time.sleep
    # patches time.sleep globally, so this test's own polling below must use a
    # captured reference rather than calling time.sleep() directly, or it would
    # hit `one_tick` too and raise SystemExit in the main thread.

    def one_tick(seconds):
        if not forced:
            return  # the startup-delay sleep, before the first tick: let it pass
        done.set()
        raise SystemExit  # ends the daemon loop after this one check

    monkeypatch.setattr(mac.time, "sleep", one_tick)
    manager.start_auto_checks()
    for _ in range(200):
        if forced:
            break
        real_sleep(0.01)
    assert forced == [True]
    assert done.wait(2.0), "the auto-check loop's thread never reached its sleep"


# ---- dmg helpers ---------------------------------------------------------------


def test_find_app(tmp_path):
    (tmp_path / "FusedRender.app").mkdir()
    manager = mac.UpdateManager(bundle="/x.app", method="dmg")
    assert manager._find_app(str(tmp_path)).endswith("FusedRender.app")
    with pytest.raises(RuntimeError):
        manager._find_app(str(tmp_path / "FusedRender.app"))  # empty dir: no .app


def test_verify_app_version(tmp_path):
    import plistlib

    from fused_render import _flavor

    app = tmp_path / "FusedRender.app"
    (app / "Contents").mkdir(parents=True)
    with open(app / "Contents" / "Info.plist", "wb") as f:
        plistlib.dump({"CFBundleShortVersionString": "1.2.3",
                       "CFBundleIdentifier": _flavor.bundle_id()}, f)
    manager = mac.UpdateManager(bundle="/x.app", method="dmg")
    manager._verify_app_version(str(app), "1.2.3")
    with pytest.raises(RuntimeError):
        manager._verify_app_version(str(app), "9.9.9")


def test_verify_app_version_rejects_another_apps_bundle_id(tmp_path):
    """An image carrying another app's identity (the retired FusedBot's,
    whose manifests the same key signed) under a FusedRender version must not
    be accepted — the version check alone cannot catch a swapped file."""
    import plistlib

    app = tmp_path / "FusedRender.app"
    (app / "Contents").mkdir(parents=True)
    with open(app / "Contents" / "Info.plist", "wb") as f:
        plistlib.dump({"CFBundleShortVersionString": "1.2.3",
                       "CFBundleIdentifier": "io.fused.bot"}, f)
    manager = mac.UpdateManager(bundle="/x.app", method="dmg")
    with pytest.raises(RuntimeError, match="update image is io.fused.bot"):
        manager._verify_app_version(str(app), "1.2.3")


# ---- API surface ---------------------------------------------------------------


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app(start_dir=str(tmp_path)))


def test_config_omits_update_without_manager(client):
    assert mac.manager() is None
    assert "update" not in client.get("/api/config").json()


def test_update_endpoints_404_without_manager(client):
    assert client.post("/api/update/check", headers={"X-Fused": "1"}).status_code == 404
    assert client.post("/api/update/install", headers={"X-Fused": "1"}).status_code == 404


def test_update_endpoints_require_x_fused(client, monkeypatch):
    monkeypatch.setattr(mac, "_manager",
                        mac.UpdateManager(bundle="/x.app", method="dmg"))
    assert client.post("/api/update/check").status_code == 403
    assert client.post("/api/update/install").status_code == 403


def test_config_carries_update_with_manager(client, monkeypatch):
    monkeypatch.setattr(mac, "_manager",
                        mac.UpdateManager(bundle="/x.app", method="dmg"))
    body = client.get("/api/config").json()
    assert body["update"]["state"] == "idle"
    assert body["update"]["method"] == "dmg"


def test_install_endpoint_passes_expected_version_through(client, monkeypatch):
    """The router forwards the request body's `expected_version` straight to
    UpdateManager.install() — the whole point of the endpoint change: the
    client tells the server what it had on screen. A request with no body
    at all (an older client, or a direct caller) must still be valid,
    falling back to None."""
    manager = mac.UpdateManager(bundle="/x.app", method="dmg")
    monkeypatch.setattr(mac, "_manager", manager)
    recorded: dict = {}

    def fake_install(expected_version=None):
        recorded["expected_version"] = expected_version
        return {"state": "idle"}

    monkeypatch.setattr(manager, "install", fake_install)

    resp = client.post("/api/update/install", headers={"X-Fused": "1"},
                       json={"expected_version": "9.9.9"})
    assert resp.status_code == 200
    assert recorded["expected_version"] == "9.9.9"

    recorded.clear()
    resp = client.post("/api/update/install", headers={"X-Fused": "1"})
    assert resp.status_code == 200
    assert recorded["expected_version"] is None


def test_start_noop_when_unbundled(monkeypatch):
    monkeypatch.setattr(mac, "_manager", None)
    monkeypatch.setattr(mac, "bundle_path", lambda: None)
    monkeypatch.delenv(mac.DEV_MANAGER_ENV, raising=False)
    assert mac.start() is None
    assert mac.manager() is None


def test_start_noop_when_cryptography_is_unavailable(monkeypatch, caplog):
    # A lean/wheel-only install (no [bundled]/[fused]) has no `cryptography`
    # (verified 2026-09-23: a bare `pip install fused-render` crashed at
    # startup on `ModuleNotFoundError: No module named 'cryptography'`,
    # imported unconditionally by update/common.py). The fix: start() no-ops
    # the same way it does for "nothing to swap", rather than crashing.
    monkeypatch.setattr(mac, "_manager", None)
    monkeypatch.setattr(common, "CRYPTO_AVAILABLE", False)
    monkeypatch.setattr(mac, "bundle_path", lambda: "/Applications/FusedRender.app")
    monkeypatch.setenv(mac.DEV_MANAGER_ENV, "1")
    with caplog.at_level("WARNING", logger="fused_render.update"):
        assert mac.start() is None
    assert mac.manager() is None
    assert "cryptography" in caplog.text


# ---- the check-only manager of a dev run (DEV_MANAGER_ENV) ---------------------


def test_a_dev_run_gets_a_check_only_manager_when_asked(monkeypatch):
    monkeypatch.setattr(mac, "_manager", None)
    monkeypatch.setattr(mac, "bundle_path", lambda: None)
    monkeypatch.setenv(mac.DEV_MANAGER_ENV, "1")
    # No loop thread in a unit test.
    monkeypatch.setattr(mac.UpdateManager, "start_auto_checks", lambda self: None)
    manager = mac.start()
    assert manager is not None and mac.manager() is manager
    status = manager.status()
    assert status["state"] == "idle"
    assert status["check_only"] is True
    # No bundle → no brew probe: the method is pinned rather than detected.
    assert status["method"] == "none"


def test_the_check_only_manager_never_sweeps_the_shared_updates_dir(monkeypatch):
    # review, PR #1097: one machine-wide dir, shared with the packaged app.
    manager = mac.UpdateManager(bundle=None, method="none", check_only=True)
    swept = []
    monkeypatch.setattr(manager, "_sweep_stale_downloads", lambda: swept.append(1))
    monkeypatch.setattr(manager, "check", lambda force=False: None)
    # The loop's pref read (lazy `shell.prefs` import) is slow on some lanes and
    # irrelevant here; stub it so the daemon reaches its sleeps promptly.
    monkeypatch.setattr(manager, "maybe_auto_install", lambda: None)
    monkeypatch.setattr(mac, "MAC_STARTUP_DELAY_S", 0.0)
    ticks = []
    done = threading.Event()
    # `mac.time` IS the `time` module: patching mac.time.sleep patches it
    # globally, so the main thread must wait on an Event, never time.sleep(),
    # or its own polling would consume the loop's tick budget.
    main_thread = threading.current_thread()

    def one_tick(seconds):
        if threading.current_thread() is main_thread:
            return  # never raise into the test's own thread
        ticks.append(seconds)
        if len(ticks) >= 2:
            done.set()
            raise SystemExit  # ends the daemon loop after one check
    monkeypatch.setattr(mac.time, "sleep", one_tick)
    monkeypatch.delenv("FUSED_RENDER_NO_AUTO_UPDATE", raising=False)
    manager.start_auto_checks()
    assert done.wait(5.0), "the auto-check loop never reached its second sleep"
    assert swept == []


def test_a_packaged_app_never_reads_the_dev_env(monkeypatch):
    monkeypatch.setattr(mac, "_manager", None)
    monkeypatch.setattr(mac, "bundle_path", lambda: "/Applications/FusedRender.app")
    monkeypatch.setenv(mac.DEV_MANAGER_ENV, "1")
    monkeypatch.setattr(mac.UpdateManager, "start_auto_checks", lambda self: None)
    status = mac.start().status()
    assert status["check_only"] is False


def test_a_check_only_manager_finds_updates_but_refuses_to_install(monkeypatch):
    manager = mac.UpdateManager(bundle=None, method="none", check_only=True)
    monkeypatch.setattr(common, "fetch_manifest", lambda url, **kw: {
        "version": "9.9.9", "url": "https://x/y.dmg", "sha256": "0" * 64, "signature": ""})
    assert manager.check()["state"] == "available"
    assert manager.check(force=True)["latest_version"] == "9.9.9"
    # Refused before any thread starts: the state is still the honest one.
    status = manager.install()
    assert status["state"] == "available"
    assert status["check_only"] is True
    assert manager._install_thread is None


def test_a_real_manager_reports_check_only_false(monkeypatch):
    manager = _manager(monkeypatch)
    assert manager.status()["check_only"] is False


def test_a_forced_recheck_keeps_the_update_on_the_wire_and_installable(monkeypatch):
    # bugbot, PR #1097: the five-minute tick re-checks from "available"; for the
    # seconds the fetch is out the badge must still say so, and Update must work.
    manager = _manager(monkeypatch, available="9.9.9")
    assert manager.check()["state"] == "available"
    seen = {}

    def slow_fetch(url, **kw):
        seen["mid"] = manager.status()["state"]
        # An install begins while the fetch is out — install() is allowed to,
        # now that the state is not "checking".
        with manager._lock:
            manager._state = "installing"
        return {"version": "9.9.9", "url": "https://x/y.dmg", "sha256": "0" * 64, "signature": ""}

    monkeypatch.setattr(common, "fetch_manifest", slow_fetch)
    status = manager.check(force=True)
    assert seen["mid"] == "available"
    # The tail left the install alone.
    assert status["state"] == "installing"
    assert manager._latest["version"] == "9.9.9"


def test_a_check_landing_mid_fetch_does_not_start_a_second_fetch(monkeypatch):
    # bugbot, PR #1097: two fetches of one manifest, and the one that landed
    # second found the state moved and dropped its answer. Now the fetch in
    # flight owns the answer; a forced tick arriving meanwhile is a no-op.
    import threading
    manager = mac.UpdateManager(bundle="/nonexistent/FusedRender.app", method="dmg")
    monkeypatch.setattr(mac, "__version__", "0.4.10")
    gate = threading.Event()
    calls = []

    def slow(url, **kw):
        calls.append(url)
        gate.wait(5)
        return {"version": "9.9.9", "url": "https://x/y.dmg", "sha256": "0" * 64, "signature": ""}

    monkeypatch.setattr(common, "fetch_manifest", slow)
    results = {}
    first = threading.Thread(target=lambda: results.__setitem__("first", manager.check()))
    first.start()
    for _ in range(100):
        if calls:
            break
        time.sleep(0.01)
    assert manager.status()["state"] == "checking"
    # The tick, forced, while the press's fetch is out: no second fetch.
    tick = manager.check(force=True)
    assert tick["state"] == "checking"
    assert len(calls) == 1
    gate.set()
    first.join(5)
    assert results["first"]["state"] == "available"
    assert results["first"]["latest_version"] == "9.9.9"
    assert len(calls) == 1


def test_only_an_idle_manager_says_checking(monkeypatch):
    manager = _manager(monkeypatch, available="9.9.9")
    seen = []

    def peek(url, **kw):
        seen.append(manager.status()["state"])
        return {"version": "9.9.9", "url": "https://x/y.dmg", "sha256": "0" * 64, "signature": ""}

    monkeypatch.setattr(common, "fetch_manifest", peek)
    manager.check()               # from idle: "checking" while the fetch is out
    manager.check(force=True)     # from available: still "available"
    assert seen == ["checking", "available"]


def test_a_failed_check_does_not_start_the_throttle_clock(monkeypatch):
    # bugbot, PR #1097: the gap guards the CDN against a run of fetches; a fetch
    # that failed is not that load, and a person who just came back online must
    # be able to press the row again and get a real retry.
    manager = mac.UpdateManager(bundle="/nonexistent/FusedRender.app", method="dmg")
    calls = []

    def flaky(url, **kw):
        calls.append(url)
        if len(calls) == 1:
            raise OSError("no route to host")
        return {"version": "0.0.1", "url": "https://x/y.dmg", "sha256": "0" * 64, "signature": ""}

    monkeypatch.setattr(common, "fetch_manifest", flaky)
    clock = [1000.0]
    monkeypatch.setattr(mac.time, "monotonic", lambda: clock[0])
    assert manager.check()["check_error"] == "no route to host"
    # Inside the short floor: answered from memory (bounds a focus storm while
    # offline to one fetch at a time).
    assert manager.check()["check_error"] == "no route to host"
    assert len(calls) == 1
    # Past it — well inside the full minute — fetched again.
    clock[0] += mac.FAILED_CHECK_GAP_S + 0.1
    status = manager.check()
    assert len(calls) == 2
    assert status["check_error"] is None
    # ...and a SUCCESSFUL check arms the full minute.
    clock[0] += mac.FAILED_CHECK_GAP_S + 0.1
    manager.check()
    assert len(calls) == 2


def test_a_failed_check_names_its_failure_and_a_good_one_clears_it(monkeypatch):
    # Without this, "offline" and "up to date" were the same wire status, and
    # the sidebar's manual check would have said the wrong one.
    manager = mac.UpdateManager(bundle="/nonexistent/FusedRender.app", method="dmg")

    def boom(url, **kw):
        raise OSError("no route to host")

    monkeypatch.setattr(common, "fetch_manifest", boom)
    status = manager.check()
    assert status["state"] == "idle"
    assert status["check_error"] == "no route to host"
    monkeypatch.setattr(common, "fetch_manifest", lambda url, **kw: {
        "version": "0.0.1", "url": "https://x/y.dmg", "sha256": "0" * 64, "signature": ""})
    status = manager.check(force=True)
    assert status["state"] == "idle"
    assert status["check_error"] is None


# ---- the Activity row (sys:update:<version>) ----------------------------------
#
# The install mirrors itself into the job registry the same way an index rescan
# does (`server/routers/index.py::_mirror_one_run_job`), so the dock — not the
# sidebar badge's own panel — is where the bytes, the phase and the ✕ live. The
# tests below are the contract that row makes: one id per version, bytes while
# downloading, indeterminate and uncancellable once the swap starts, and a
# cancel that puts the manager back exactly where the ✕ was pressed from.


@pytest.fixture(autouse=True)
def _reset_jobs():
    jobs.reset()
    yield
    jobs.reset()


def _plist(bundle, version):
    import plistlib

    (bundle / "Contents").mkdir(parents=True, exist_ok=True)
    with open(bundle / "Contents" / "Info.plist", "wb") as f:
        plistlib.dump({"CFBundleShortVersionString": version}, f)


def _dmg_manager(monkeypatch, tmp_path, *, available="9.9.9", current="0.4.10"):
    """A dmg-method manager whose bundle, updates dir and disk check are all
    inside tmp_path — so `_install_dmg` can be run for real without touching
    the developer's own /Applications install or ~/Library."""
    bundle = tmp_path / "FusedRender.app"
    _plist(bundle, current)  # a readable installed version: staging fails closed without one
    updates = tmp_path / "updates"
    updates.mkdir()
    manager = mac.UpdateManager(bundle=str(bundle), method="dmg")
    monkeypatch.setattr(mac, "__version__", current)
    manifest = {"schema": 1, "version": available,
                "url": "https://example.invalid/FusedRender.dmg",
                "sha256": "s", "signature": "g"}
    monkeypatch.setattr(common, "fetch_manifest", lambda url, **kwargs: dict(manifest))
    monkeypatch.setattr(manager, "_updates_dir", lambda: str(updates))
    monkeypatch.setattr(manager, "_check_disk_space", lambda updates: None)
    manager.check()
    assert manager.status()["state"] == "available"
    return manager


def _row():
    rows = jobs.list_jobs()
    assert len(rows) == 1, rows
    return rows[0]


def test_install_opens_a_cancellable_download_row_for_the_version(monkeypatch, tmp_path):
    import threading

    manager = _dmg_manager(monkeypatch, tmp_path)
    gate = threading.Event()
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: gate.wait(5))
    manager.install()
    row = _row()
    assert row["id"] == "sys:update:9.9.9"
    assert row["title"] == "Update to v9.9.9"
    assert row["owner"] == "server"
    assert row["kind"] == "download"
    assert row["unit"] == "bytes"
    assert row["state"] == "running"
    # The phase word lives in `detail`, not `message`: `jobTypeLabel` (the
    # dock/StatusBar chip) reads its leading verb off `detail` and the title
    # ("Update to v9.9.9") has no verb in it, while `jobStatusLine` joins
    # `message` and `detail` for a running row — the same word in both would
    # render as "Downloading · Downloading".
    assert row["detail"] == "Downloading"
    assert row["message"] == ""
    assert row["cancellable"] is True
    # No dedicated update page or Preferences tab exists to point at — the
    # update surface (UpdateBadge.tsx, ServerStatusBanner.tsx) is sidebar
    # chrome on every route, so /preferences is the fallback.
    assert row["page"] == "/preferences"
    gate.set()
    manager._install_thread.join(timeout=5)


def test_a_successful_install_leaves_no_row_behind(monkeypatch, tmp_path):
    """NO TERMINAL ROW ON SUCCESS (Akshil, 2026-09-19). The row used to end on
    "Installed — restart to finish" — the same sentence the blocking restart
    dialog already carries, on a card whose only click navigated to
    `/preferences`, a lazy chunk the swap had just deleted from disk. The
    registry is empty instead: not a `done` row on a quiet tier (any stored
    row is a row some surface can decide to draw), the record itself gone."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: None)
    manager.install()
    manager._install_thread.join(timeout=5)
    assert manager.status()["state"] == "installed"
    assert jobs.list_jobs() == []
    # And it is REMOVED, not merely hidden: nothing is left in the registry
    # under the update's id for a later reader to find.
    with jobs._lock:
        assert "sys:update:9.9.9" not in jobs._jobs


def test_a_failed_install_fails_the_row_with_the_error_text(monkeypatch, tmp_path):
    manager = _dmg_manager(monkeypatch, tmp_path)

    def boom(manifest):
        raise RuntimeError("disk full")

    monkeypatch.setattr(manager, "_install_dmg", boom)
    manager.install()
    manager._install_thread.join(timeout=5)
    assert manager.status()["state"] == "error"
    row = _row()
    assert row["state"] == "error"
    assert row["message"] == "disk full"
    assert row["cancellable"] is False


def test_the_row_mirrors_bytes_then_flips_to_an_uncancellable_installing_phase(
        monkeypatch, tmp_path):
    manager = _dmg_manager(monkeypatch, tmp_path)
    seen = {}

    def fake_download(manifest, *, dir, prefix, suffix, progress, should_abort):
        progress(1024 * 1024, 4 * 1024 * 1024)
        seen["downloading"] = _row()
        return os.path.join(dir, "FusedRender.dmg")

    monkeypatch.setattr(mac.common, "download_verified", fake_download)
    # The installing row has to be read from INSIDE the swap — by the time the
    # install thread is joinable the row is terminal and says "Cancelled" or an
    # error, which is not the phase this test is about. `_attach` is the first
    # thing the swap does, so it is the seam: capture there, then stop (mounting
    # a DMG that was never downloaded is not what this test is about either).
    def no_mount(dmg):
        seen["installing"] = _row()
        raise RuntimeError("stop after the phase flip")

    monkeypatch.setattr(manager, "_attach", no_mount)
    manager.install()
    manager._install_thread.join(timeout=5)

    downloading = seen["downloading"]
    assert downloading["done"] == float(1024 * 1024)
    assert downloading["total"] == float(4 * 1024 * 1024)
    assert downloading["unit"] == "bytes"
    assert downloading["detail"] == mac.PHASE_DOWNLOADING
    assert downloading["cancellable"] is True
    # The row during the swap: the phase in `detail` (so the chip reads
    # "Installing", not the download verb it would infer from `kind`), no
    # honest total for a copy-and-swap, and no ✕ either — there is no safe
    # point to stop at once the bundle is moving.
    installing = seen["installing"]
    assert installing["state"] == "running"
    assert installing["detail"] == mac.PHASE_INSTALLING
    assert installing["message"] == ""
    assert installing["done"] is None
    assert installing["total"] is None
    assert installing["cancellable"] is False
    row = _row()
    assert row["state"] == "error"
    assert row["cancellable"] is False


class _ChunkedResponse:
    """A response that streams several chunks, with a hook fired after the
    first one — the seam a "the user pressed ✕ mid-download" test needs."""

    def __init__(self, chunk: bytes, count: int, on_first_chunk=None):
        self._chunk = chunk
        self._left = count
        self._on_first_chunk = on_first_chunk
        self._served = 0

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, size=-1):
        if self._left <= 0:
            return b""
        self._left -= 1
        self._served += 1
        if self._served == 1 and self._on_first_chunk is not None:
            self._on_first_chunk()
        return self._chunk

    def getheader(self, name, default=None):
        return default


def test_cancelling_mid_download_reverts_to_available_and_discards_the_partial(
        monkeypatch, tmp_path):
    """End to end through the REAL download loop: the ✕ sets the registry's
    flag, the manager learns it from the reply to its next byte tick, and
    `download_verified` aborts on the following chunk."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    updates = tmp_path / "updates"

    def press_cancel():
        assert jobs.request_cancel("sys:update:9.9.9") is not None

    monkeypatch.setattr(
        common, "urlopen",
        lambda url, timeout: _ChunkedResponse(b"x" * 8, 50, press_cancel))
    monkeypatch.setattr(manager, "_attach",
                        lambda dmg: pytest.fail("cancelled download must not mount"))
    manager.install()
    manager._install_thread.join(timeout=5)

    status = manager.status()
    # Back exactly where the ✕ was pressed from: the update is still there to
    # install, so this is "available", not "error".
    assert status["state"] == "available"
    assert status["latest_version"] == "9.9.9"
    assert status["progress"] is None
    assert status["progress_total"] is None
    assert status["error"] is None
    row = _row()
    assert row["state"] == "cancelled"
    assert row["detail"] == "Cancelled"
    assert row["cancellable"] is False
    # The half-written DMG is gone — nothing is left to resume or sweep.
    assert os.listdir(updates) == []


def test_a_cancel_after_the_last_byte_tick_still_stops_before_the_swap(
        monkeypatch, tmp_path):
    """`should_abort` runs BEFORE each chunk and a cancel only ever arrives on
    the reply to a tick — so a ✕ pressed AFTER the final tick (during the
    sha256 compare, seconds on a large DMG) has neither left to ride on
    (bugbot, PR #1058). The manager refreshes the flag with an id-only report
    once the download returns — the bundle is still untouched there — and
    cancels, discarding the finished DMG."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    updates = tmp_path / "updates"

    def fake_download(manifest, *, dir, prefix, suffix, progress, should_abort):
        assert not should_abort()
        progress(4, 8)
        progress(8, 8)
        os.makedirs(dir, exist_ok=True)
        path = os.path.join(dir, prefix + "done" + suffix)
        with open(path, "wb") as f:
            f.write(b"x" * 8)
        # The ✕ lands after the last tick was reported and after the loop's
        # last `should_abort` — nothing is left to carry it back except the
        # manager's own re-read.
        jobs.request_cancel("sys:update:9.9.9")
        return path

    monkeypatch.setattr(common, "download_verified", fake_download)
    monkeypatch.setattr(manager, "_attach",
                        lambda dmg: pytest.fail("a cancelled update must not mount"))
    manager.install()
    manager._install_thread.join(timeout=5)

    status = manager.status()
    assert status["state"] == "available"
    assert status["error"] is None
    row = _row()
    assert row["state"] == "cancelled"
    assert row["cancellable"] is False
    assert os.listdir(updates) == []


def test_a_retry_after_a_cancel_starts_from_a_clean_flag(monkeypatch, tmp_path):
    """The row id is per-version, so a retry reuses the row the previous ✕ was
    pressed on — and the manager's own abort flag survives in memory. Both have
    to be clean before the second attempt reads them, or it aborts on its own
    first chunk."""
    import threading

    manager = _dmg_manager(monkeypatch, tmp_path)

    def cancelled_install(manifest):
        # The ✕, and then the byte tick that carries the flag back — the exact
        # two steps the real download loop takes.
        jobs.request_cancel("sys:update:9.9.9")
        manager._job_report(done=1.0, total=None, detail=mac.PHASE_DOWNLOADING)
        assert manager._cancel_requested() is True
        raise common.UpdateCancelled("cancelled")

    monkeypatch.setattr(manager, "_install_dmg", cancelled_install)
    manager.install()
    manager._install_thread.join(timeout=5)
    assert manager.status()["state"] == "available"
    assert _row()["state"] == "cancelled"

    gate = threading.Event()
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: gate.wait(5))
    manager.install()
    row = _row()
    assert row["state"] == "running"
    assert row["cancel_requested"] is False
    assert manager._cancel_requested() is False
    gate.set()
    manager._install_thread.join(timeout=5)


def test_the_swap_keeps_reporting_so_the_row_is_never_dropped_as_stale(
        monkeypatch, tmp_path):
    """`jobs.is_stalled` shows a running row as "No longer reporting" 30s after
    its last report and `_forget` drops it entirely after ten minutes — after
    which the final `done` upsert lands on a dismissed id and the "Installed —
    restart to finish" line is never drawn at all. The swap has no progress to
    report, so a watchdog re-sends the phase while it runs."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    monkeypatch.setattr(mac, "INSTALL_HEARTBEAT_S", 0.02)
    installing = []
    real_upsert = jobs.upsert

    def spy(body, **kwargs):
        if body.get("detail") == mac.PHASE_INSTALLING:
            installing.append(dict(body))
        return real_upsert(body, **kwargs)

    monkeypatch.setattr(jobs, "upsert", spy)

    def fake_download(manifest, *, dir, prefix, suffix, progress, should_abort):
        os.makedirs(dir, exist_ok=True)
        path = os.path.join(dir, prefix + "done" + suffix)
        with open(path, "wb") as f:
            f.write(b"x" * 8)
        return path

    monkeypatch.setattr(common, "download_verified", fake_download)

    def slow_attach(dmg):
        time.sleep(0.3)  # a `ditto` of a whole .app bundle, in miniature
        raise RuntimeError("stop after the phase flip")

    monkeypatch.setattr(manager, "_attach", slow_attach)
    manager.install()
    manager._install_thread.join(timeout=10)

    # The flip itself, plus at least one beat from the watchdog while `_attach`
    # was busy — the row's clock moved without its content changing.
    assert len(installing) >= 2, installing
    assert all(body.get("cancellable") is False for body in installing)
    assert manager.status()["state"] == "error"


def test_a_row_that_cannot_be_opened_warns_once_and_the_install_carries_on(
        monkeypatch, tmp_path, caplog):
    """Reporting is never load-bearing: an install whose row cannot be drawn
    still installs. And it says so ONCE — there is a report per megabyte behind
    the first one, so an unlatched failure would print the same traceback
    hundreds of times per download."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    calls = []

    def broken_upsert(body, **kwargs):
        calls.append(dict(body))
        raise RuntimeError("registry is wedged")

    monkeypatch.setattr(jobs, "upsert", broken_upsert)

    def fake_install(manifest):
        for done in range(5):
            manager._job_report(done=float(done), total=4.0,
                                detail=mac.PHASE_DOWNLOADING, cancellable=True)

    monkeypatch.setattr(manager, "_install_dmg", fake_install)
    with caplog.at_level("WARNING", logger="fused_render.update"):
        manager.install()
        manager._install_thread.join(timeout=5)

    assert manager.status()["state"] == "installed"
    # Exactly one attempt (the opening report) and exactly one log line: every
    # later report is a no-op behind the latch.
    assert len(calls) == 1, calls
    records = [r for r in caplog.records if "could not report update job" in r.message]
    assert len(records) == 1, [r.message for r in caplog.records]


def test_the_heartbeat_never_overwrites_the_finished_row(monkeypatch, tmp_path):
    """The beat is joined before the terminal row is written and re-checks its
    stop flag after every wait (bugbot, PR #1058): with a beat firing every
    millisecond through a slow swap, no beat report is ever written AFTER the
    terminal one, so the row ends on the line the install wrote."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    monkeypatch.setattr(mac, "INSTALL_HEARTBEAT_S", 0.001)
    reports = []
    real_upsert = jobs.upsert

    def spy(body, **kwargs):
        reports.append(dict(body))
        return real_upsert(body, **kwargs)

    monkeypatch.setattr(jobs, "upsert", spy)

    def fake_download(manifest, *, dir, prefix, suffix, progress, should_abort):
        os.makedirs(dir, exist_ok=True)
        path = os.path.join(dir, prefix + "done" + suffix)
        with open(path, "wb") as f:
            f.write(b"x" * 8)
        return path

    monkeypatch.setattr(common, "download_verified", fake_download)

    def slow_attach(dmg):
        time.sleep(0.05)
        raise RuntimeError("swap ended")

    monkeypatch.setattr(manager, "_attach", slow_attach)
    manager.install()
    manager._install_thread.join(timeout=10)
    time.sleep(0.05)  # any beat still alive gets its chance to misfire

    terminal = [i for i, b in enumerate(reports) if b.get("state") == "error"]
    assert terminal, reports
    beats_after = [b for b in reports[terminal[0] + 1:] if b.get("detail") == mac.PHASE_INSTALLING]
    assert beats_after == [], beats_after
    row = _row()
    assert row["state"] == "error" and "swap ended" in row["message"], row


def test_status_says_which_half_of_the_install_is_running(monkeypatch, tmp_path):
    """The badge's one word comes from `phase`: "downloading" from the click,
    "installing" once the DMG is mounted, None outside an install."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    assert manager.status()["phase"] is None
    seen = []

    def fake_download(manifest, *, dir, prefix, suffix, progress, should_abort):
        seen.append(manager.status()["phase"])
        os.makedirs(dir, exist_ok=True)
        path = os.path.join(dir, prefix + "done" + suffix)
        with open(path, "wb") as f:
            f.write(b"x" * 8)
        return path

    monkeypatch.setattr(common, "download_verified", fake_download)

    def attach(dmg):
        seen.append(manager.status()["phase"])
        raise RuntimeError("stop here")

    monkeypatch.setattr(manager, "_attach", attach)
    manager.install()
    manager._install_thread.join(timeout=5)
    assert seen == ["downloading", "installing"]
    assert manager.status()["phase"] is None


def _record(job_id):
    """The stored `jobs.Job`, not the wire dict: `effective_tier` is DERIVED and
    never serialised, so the only way to ask it is to hold the record."""
    with jobs._lock:
        return jobs._jobs[job_id]


def test_a_removed_row_cannot_be_resurrected_by_a_late_tick(monkeypatch, tmp_path):
    """Removal goes through the same `_forget` a dismiss does, so the id is
    remembered: a straggling report from a beat that woke at the wrong moment
    is answered without re-creating the record. A genuinely FRESH attempt on
    the same per-version id still gets its row — an opening report states
    `state: "running"` outright, which is the one thing that clears a
    dismissal (`jobs.upsert`)."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: None)
    manager.install()
    manager._install_thread.join(timeout=5)
    assert jobs.list_jobs() == []

    # A late tick — no `state`, exactly what `_beat_installing` sends.
    jobs.upsert({"id": "sys:update:9.9.9", "detail": mac.PHASE_INSTALLING},
                page="/preferences", server=True)
    assert jobs.list_jobs() == []

    # A new attempt on the same id opens the row again.
    jobs.upsert({"id": "sys:update:9.9.9", "title": "Update to v9.9.9",
                 "state": "running"}, page="/preferences", server=True)
    assert [row["id"] for row in jobs.list_jobs()] == ["sys:update:9.9.9"]


def test_a_failed_install_is_as_loud_as_it_ever_was(monkeypatch, tmp_path):
    """Silence is a property of SUCCESS only. The failure path never restates
    the tier, so the row keeps the default `trail` it was created with — and
    `effective_tier` promotes an errored row to `attention` regardless — so a
    failed update still pops and still keeps its row."""
    manager = _dmg_manager(monkeypatch, tmp_path)

    def boom(manifest):
        raise RuntimeError("no disk")

    monkeypatch.setattr(manager, "_install_dmg", boom)
    manager.install()
    manager._install_thread.join(timeout=5)

    row = _row()
    assert row["state"] == "error"
    assert row["tier"] == jobs.TRAIL
    assert jobs.effective_tier(_record(row["id"])) == jobs.ATTENTION


def test_the_running_download_row_is_untouched_by_the_removal(monkeypatch, tmp_path):
    """What disappears is only the line AFTER the last one. While the update
    runs, the row that shows the bytes, the phase and the ✕ is exactly the
    `trail` row it has always been — the removal happens once the swap is
    done."""
    import threading

    manager = _dmg_manager(monkeypatch, tmp_path)
    gate = threading.Event()
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: gate.wait(5))
    manager.install()
    running = _row()
    assert running["state"] == "running"
    assert running["tier"] == jobs.TRAIL
    assert running["cancellable"] is True
    gate.set()
    manager._install_thread.join(timeout=5)
    assert jobs.list_jobs() == []


# ---- auto-download setting ------------------------------------------------------


def _auto_download(monkeypatch, enabled: bool):
    import fused_render.shell.prefs as prefs_mod

    monkeypatch.setattr(prefs_mod, "auto_download_updates_enabled", lambda: enabled)


def test_auto_install_downloads_a_found_update_when_the_setting_is_on(monkeypatch):
    _auto_download(monkeypatch, True)
    manager = _manager(monkeypatch, available="9.9.9")
    done = []
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: done.append(manifest))
    manager.check()
    manager.maybe_auto_install()
    manager._install_thread.join(timeout=5)
    assert done and done[0]["version"] == "9.9.9"
    assert manager.status()["state"] == "installed"


def test_auto_install_does_nothing_when_the_setting_is_off(monkeypatch):
    _auto_download(monkeypatch, False)
    manager = _manager(monkeypatch, available="9.9.9")
    done = []
    monkeypatch.setattr(manager, "_install_dmg", lambda manifest: done.append(manifest))
    manager.check()
    manager.maybe_auto_install()
    assert not done
    assert manager.status()["state"] == "available"


def test_auto_install_never_retries_a_failed_install(monkeypatch):
    # "error" is user-retry territory: an unattended loop re-downloading
    # hundreds of MB every five minutes against a broken artifact would run away.
    _auto_download(monkeypatch, True)
    manager = _manager(monkeypatch, available="9.9.9")
    calls = []

    def boom(manifest):
        calls.append(1)
        raise RuntimeError("nope")

    monkeypatch.setattr(manager, "_install_dmg", boom)
    manager.check()
    manager.maybe_auto_install()
    manager._install_thread.join(timeout=5)
    assert manager.status()["state"] == "error"
    manager.maybe_auto_install()
    assert calls == [1]


# ---- the swapped-away bundle outlives the process that swapped it ------------


# The real sweep, captured before the autouse fixture below replaces the
# module attribute `start()` goes through — the direct tests call this.
_sweep_old_bundles = mac.sweep_old_bundles


@pytest.fixture(autouse=True)
def _never_sweep_the_real_applications(monkeypatch):
    """`mac.start()` sweeps the parent of whatever `bundle_path()` returns.
    Tests that patch it to a real /Applications path (and call the real
    `start()`) must not delete anything on the developer's machine — a test
    that wants the sweep patches it back in explicitly."""
    monkeypatch.setattr(mac, "sweep_old_bundles", lambda parent, **kw: [])


def _sweep(parent, **kw):
    """The real sweep with `ps` faked empty unless the test says otherwise."""
    kw.setdefault("executables", lambda: ["/bin/ps", "/usr/bin/zsh"])
    return _sweep_old_bundles(str(parent), **kw)


def _old_bundles(parent):
    """Names in `parent` that look like a swap's hidden sibling."""
    return sorted(d for d in os.listdir(parent) if mac._old_bundle_re().match(d))


def _stage_through_fakes(monkeypatch, manager, tmp_path, *, spawn_refusal=None):
    """Drive `_install_dmg` for real with the DMG, the mount and `ditto`
    faked: the "image" is a directory holding a 9.9.9 bundle, `ditto` is a
    copytree, `hdiutil detach` a no-op, and the staged python's spawn check
    answers `spawn_refusal` (None: it spawns). Returns the `shutil.rmtree`
    calls the install made."""
    import plistlib
    import shutil

    def fake_download(manifest, *, dir, prefix, suffix, progress, should_abort):
        """A finished 8-byte "DMG" in the updates dir, no network."""
        os.makedirs(dir, exist_ok=True)
        path = os.path.join(dir, prefix + "done" + suffix)
        with open(path, "wb") as f:
            f.write(b"x" * 8)
        return path

    mount = tmp_path / "mount"
    (mount / "FusedRender.app" / "Contents").mkdir(parents=True)
    with open(mount / "FusedRender.app" / "Contents" / "Info.plist", "wb") as f:
        plistlib.dump({"CFBundleShortVersionString": "9.9.9",
                       "CFBundleIdentifier": mac._flavor.bundle_id()}, f)

    staged = tmp_path / ".FusedRender-update.app"

    def fake_run(argv, **kwargs):
        """`ditto` is a copytree, `hdiutil detach` a no-op, anything else fails the test."""
        if argv[0] == "/usr/bin/ditto":
            # NEVER straight into the staged name: `Info.plist` lands early
            # in a long copy and every reader of the staged path trusts it,
            # so a quit mid-ditto would apply a half-written app.
            assert argv[2] == str(staged) + ".partial", argv
            shutil.copytree(argv[1], argv[2])
        elif argv[0] == "/usr/bin/hdiutil":
            pass
        else:
            pytest.fail(f"unexpected subprocess during install: {argv}")
        return subprocess.CompletedProcess(argv, 0, b"", b"")

    removed = []
    real_rmtree = shutil.rmtree

    def recording_rmtree(path, *args, **kwargs):
        """The real rmtree, with every target recorded."""
        removed.append(str(path))
        return real_rmtree(path, *args, **kwargs)

    monkeypatch.setattr(common, "download_verified", fake_download)
    monkeypatch.setattr(manager, "_attach", lambda dmg: str(mount))
    monkeypatch.setattr(mac.subprocess, "run", fake_run)
    monkeypatch.setattr(mac.shutil, "rmtree", recording_rmtree)
    spawn_checked = []

    def fake_ensure_spawnable(contents, *, what):
        """The copy's verdict, recorded so a test can see it was asked — of
        the partial copy, before anything carries the staged name."""
        spawn_checked.append(contents)
        assert not staged.exists() or (staged / "Contents" / "marker").exists(), \
            "the staged name must not exist until the copy is complete and probed"
        return spawn_refusal

    monkeypatch.setattr(mac.bundle_exec, "ensure_spawnable", fake_ensure_spawnable)
    manager.install()
    manager._install_thread.join(timeout=5)
    assert spawn_checked == [str(staged) + ".partial/Contents"]
    assert not (tmp_path / ".FusedRender-update.app.partial").exists()
    return removed


def test_an_install_stages_beside_the_bundle_and_moves_nothing(monkeypatch, tmp_path):
    """The install's whole effect on disk is the hidden staged sibling. The
    running bundle is not renamed, not deleted, not rewritten: every window
    open through the install keeps fetching its lazily loaded chunks from
    the bundle it loaded from (the 2026-11-03 "This page didn't load" on
    every release was the old swap-at-install moving them away), and no
    rmtree of any kind is aimed at it."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    bundle = tmp_path / "FusedRender.app"
    (bundle / "Contents").mkdir(exist_ok=True)
    (bundle / "Contents" / "marker").write_text("the running bundle")

    removed = _stage_through_fakes(monkeypatch, manager, tmp_path)

    assert manager.status()["state"] == "installed", manager.status()
    assert (bundle / "Contents" / "marker").read_text() == "the running bundle"
    assert _old_bundles(tmp_path) == []
    assert str(bundle) not in removed
    staged = tmp_path / ".FusedRender-update.app"
    assert staged.is_dir()
    assert mac.staged_version(str(bundle)) == "9.9.9"
    assert manager._disk_version() == "9.9.9"  # what launches next


def test_a_later_install_replaces_the_staged_copy(monkeypatch, tmp_path):
    """A newer manifest while an older download sits staged: the manager
    goes back to "available" (the staged copy is no longer what the manifest
    offers) and the next install supersedes it — one staged sibling, the
    newest, and still nothing moved."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    bundle = tmp_path / "FusedRender.app"
    (bundle / "Contents").mkdir(exist_ok=True)
    (bundle / "Contents" / "marker").write_text("the running bundle")
    _stage_through_fakes(monkeypatch, manager, tmp_path)
    assert manager.status()["state"] == "installed"
    (tmp_path / ".FusedRender-update.app" / "Contents" / "marker").write_text("first")

    newer = dict(manager._latest, version="9.9.10")
    monkeypatch.setattr(common, "fetch_manifest", lambda url, **kwargs: dict(newer))
    manager.check(force=True)
    assert manager.status()["state"] == "available", manager.status()
    import shutil
    shutil.rmtree(tmp_path / "mount")
    monkeypatch.setattr(manager, "_verify_app_version", lambda app, version: None)
    removed = _stage_through_fakes(monkeypatch, manager, tmp_path)

    assert (bundle / "Contents" / "marker").read_text() == "the running bundle"
    assert _old_bundles(tmp_path) == []
    assert not (tmp_path / ".FusedRender-update.app" / "Contents" / "marker").exists()
    assert manager._disk_version() == "9.9.9"  # the fake image is always 9.9.9
    # The older copy was moved aside and deleted THERE — never rmtree'd under
    # the staged name, which a concurrent quit's apply reads (bugbot, PR #2088).
    assert str(tmp_path / ".FusedRender-update.app") not in removed
    assert str(tmp_path / ".FusedRender-update.app.superseded") in removed
    assert not (tmp_path / ".FusedRender-update.app.superseded").exists()


def test_apply_renames_the_staged_copy_into_place_and_parks_the_old_bundle(
        monkeypatch, tmp_path):
    """The quit's rung: two renames. The bundle comes to hold the staged
    version, the previous bundle is parked under the pid-named hidden
    sibling (never deleted — TCC, and the rollback, see `sweep_old_bundles`),
    and nothing is left staged."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    bundle = tmp_path / "FusedRender.app"
    (bundle / "Contents").mkdir(exist_ok=True)
    (bundle / "Contents" / "marker").write_text("the running bundle")
    _stage_through_fakes(monkeypatch, manager, tmp_path)

    assert mac.apply_staged(str(bundle)) == "9.9.9"

    assert mac._flavor is not None
    from fused_render import installed
    assert installed.bundle_version(str(bundle)) == "9.9.9"
    assert not (bundle / "Contents" / "marker").exists()
    olds = _old_bundles(tmp_path)
    assert len(olds) == 1 and olds[0].startswith(f".{mac._BUNDLE_NAME}-old-{os.getpid()}-")
    assert (tmp_path / olds[0] / "Contents" / "marker").read_text() == "the running bundle"
    assert not (tmp_path / ".FusedRender-update.app").exists()
    assert mac.staged_version(str(bundle)) is None
    assert mac.apply_staged(str(bundle)) is None  # nothing left to apply


def test_apply_moves_a_legacy_named_bundle_to_the_current_name(monkeypatch, tmp_path):
    """`rename_legacy=True` (a DMG install the app manages): the update lands
    in `FusedRender.app`, which then becomes `Fused Render.app`."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    legacy = tmp_path / "FusedRender.app"
    _stage_through_fakes(monkeypatch, manager, tmp_path)

    assert mac.apply_staged(str(legacy), rename_legacy=True) == "9.9.9"

    from fused_render import installed
    current = tmp_path / f"{mac._BUNDLE_NAME}.app"
    assert not legacy.exists()
    assert installed.bundle_version(str(current)) == "9.9.9"
    assert len(_old_bundles(tmp_path)) == 1  # the previous bundle, parked


def test_apply_keeps_the_legacy_name_unless_asked(monkeypatch, tmp_path):
    """The default (Homebrew, or a method not known yet): the update applies
    in place and the folder keeps the name brew's receipt names."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    legacy = tmp_path / "FusedRender.app"
    _stage_through_fakes(monkeypatch, manager, tmp_path)

    assert mac.apply_staged(str(legacy)) == "9.9.9"

    assert legacy.is_dir()
    assert not (tmp_path / f"{mac._BUNDLE_NAME}.app").exists()


def test_apply_never_renames_over_an_existing_bundle(monkeypatch, tmp_path):
    """Something already at `Fused Render.app` (a DMG drag): the legacy copy
    keeps its name rather than replace it."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    legacy = tmp_path / "FusedRender.app"
    other = tmp_path / f"{mac._BUNDLE_NAME}.app"
    _plist(other, "10.0.0")
    _stage_through_fakes(monkeypatch, manager, tmp_path)

    assert mac.apply_staged(str(legacy), rename_legacy=True) == "9.9.9"

    from fused_render import installed
    assert installed.bundle_version(str(legacy)) == "9.9.9"
    assert installed.bundle_version(str(other)) == "10.0.0"


def test_renamed_bundle_path_only_for_legacy_names():
    assert mac.renamed_bundle_path("/Applications/FusedRender.app") == \
        f"/Applications/{mac._BUNDLE_NAME}.app"
    assert mac.renamed_bundle_path(f"/Applications/{mac._BUNDLE_NAME}.app") is None
    assert mac.renamed_bundle_path("/Applications/Something.app") is None


def test_detect_method_knows_both_bundle_names(monkeypatch):
    """A cask install is conventionally at /Applications/<name>.app, under
    either name while installs migrate."""
    listed = subprocess.CompletedProcess([], 0, stdout="", stderr="")
    for name in (mac._BUNDLE_NAME, "FusedRender"):
        monkeypatch.setattr(mac.os.path, "realpath", lambda p: p)
        assert mac.detect_method(f"/Applications/{name}.app", brew="/fake/brew",
                                 run=lambda *a, **k: listed) == "brew"


def _identified(bundle, version, bundle_id="io.fused.render"):
    import plistlib

    (bundle / "Contents").mkdir(parents=True, exist_ok=True)
    with open(bundle / "Contents" / "Info.plist", "wb") as f:
        plistlib.dump({"CFBundleShortVersionString": version,
                       "CFBundleIdentifier": bundle_id}, f)


def test_retire_removes_an_older_legacy_copy_beside_the_new_bundle(tmp_path):
    """A DMG drag of `Fused Render.app` next to an old `FusedRender.app`:
    the old copy goes, so there is one app with this bundle id."""
    own = tmp_path / f"{mac._BUNDLE_NAME}.app"
    legacy = tmp_path / "FusedRender.app"
    _identified(own, "1.0.1")
    _identified(legacy, "1.0.0")

    removed = mac.retire_legacy_siblings(str(own), executables=lambda: ["/bin/ps"])

    assert removed == [str(legacy)]
    assert not legacy.exists() and own.is_dir()
    assert _old_bundles(tmp_path) == []


def test_retire_keeps_what_it_cannot_prove_is_an_older_idle_copy(tmp_path):
    """Kept: a newer legacy copy, another app's bundle, one that is running,
    and everything when `ps` says nothing. Never from a legacy-named bundle."""
    own = tmp_path / f"{mac._BUNDLE_NAME}.app"
    legacy = tmp_path / "FusedRender.app"
    _identified(own, "1.0.1")

    _identified(legacy, "2.0.0")
    assert mac.retire_legacy_siblings(str(own), executables=lambda: ["/bin/ps"]) == []
    _identified(legacy, "1.0.0", bundle_id="io.fused.bot")
    assert mac.retire_legacy_siblings(str(own), executables=lambda: ["/bin/ps"]) == []
    _identified(legacy, "1.0.0")
    running = [str(legacy / "Contents" / "MacOS" / "FusedRender")]
    assert mac.retire_legacy_siblings(str(own), executables=lambda: running) == []
    assert mac.retire_legacy_siblings(str(own), executables=lambda: []) == []
    assert mac.retire_legacy_siblings(str(legacy), executables=lambda: ["/bin/ps"]) == []
    assert legacy.is_dir()


def _exchange_available(tmp_path) -> bool:
    """Can this volume exchange two paths (APFS/HFS+ on macOS; ext4/xfs/
    btrfs/tmpfs with glibc >= 2.28 on Linux)? Probed once per test on the
    tmp volume, so a CI runner whose tmp cannot skips rather than fails."""
    a, b = tmp_path / "_xa", tmp_path / "_xb"
    a.mkdir(); b.mkdir()
    try:
        mac._swap_paths(str(a), str(b))
    except OSError:
        return False
    finally:
        a.rmdir(); b.rmdir()
    return True


def test_the_apply_is_one_atomic_exchange(monkeypatch, tmp_path):
    """The bundle and the staged copy trade names in ONE call: `os.rename`
    is never asked to move the bundle itself, so there is no instant with
    nothing at the app's path for the quit watchdog's `os._exit` to land
    in (CodeRabbit, PR #2088). The same primitive on both platforms —
    `renameatx_np` on macOS, `renameat2` on Linux — so this runs in CI."""
    if not _exchange_available(tmp_path):
        pytest.skip("this volume cannot exchange two paths")
    bundle = tmp_path / "FusedRender.app"
    _plist(bundle, "0.4.10")
    (bundle / "Contents" / "marker").write_text("the running bundle")
    staged = tmp_path / ".FusedRender-update.app"
    _plist(staged, "9.9.9")
    renamed = []
    real_rename = os.rename

    def recording_rename(src, dst):
        renamed.append((src, dst))
        return real_rename(src, dst)

    monkeypatch.setattr(mac.os, "rename", recording_rename)

    assert mac.apply_staged(str(bundle)) == "9.9.9"

    assert all(src != str(bundle) for src, _ in renamed), renamed
    from fused_render import installed
    assert installed.bundle_version(str(bundle)) == "9.9.9"
    olds = _old_bundles(tmp_path)
    assert len(olds) == 1
    assert (tmp_path / olds[0] / "Contents" / "marker").read_text() == "the running bundle"
    assert not staged.exists()


def test_an_external_install_that_outran_the_staged_copy_is_kept(monkeypatch, tmp_path):
    """A DMG drag or brew landing between the newer-check and the exchange
    leaves a bundle NEWER than the staged copy: the apply notices after the
    swap and puts it straight back (CodeRabbit, PR #2088)."""
    if not _exchange_available(tmp_path):
        pytest.skip("this volume cannot exchange two paths")
    bundle = tmp_path / "FusedRender.app"
    _plist(bundle, "9.9.10")
    (bundle / "Contents" / "marker").write_text("dragged in by hand")
    staged = tmp_path / ".FusedRender-update.app"
    _plist(staged, "9.9.9")
    # The check passed a moment ago, before the drag landed.
    monkeypatch.setattr(mac.installed, "staged_version", lambda real: "9.9.9")

    assert mac.apply_staged(str(bundle)) is None

    assert (bundle / "Contents" / "marker").read_text() == "dragged in by hand"
    assert _old_bundles(tmp_path) == []
    assert staged.is_dir()


@pytest.mark.parametrize("code", ["EPERM", "ENOTSUP", "EXDEV"])
def test_an_apply_that_cannot_exchange_leaves_the_bundle_and_discards_the_copy(
        monkeypatch, tmp_path, code):
    """No exchange, no apply — never a park-then-promote with an empty
    instant between (CodeRabbit, PR #2088). A volume that refuses today
    refuses the next quit the same way, and `installed_version()` would
    otherwise keep raising a restart card whose restart changes nothing:
    the copy goes, the next check offers the update again."""
    import errno

    bundle = tmp_path / "FusedRender.app"
    _plist(bundle, "0.4.10")
    (bundle / "Contents" / "marker").write_text("the running bundle")
    staged = tmp_path / ".FusedRender-update.app"
    _plist(staged, "9.9.9")
    renamed = []
    real_rename = os.rename

    def recording_rename(src, dst):
        renamed.append((src, dst))
        return real_rename(src, dst)

    def refused(a, b):
        raise OSError(getattr(errno, code), code, a, None, b)

    monkeypatch.setattr(mac, "_swap_paths", refused)
    monkeypatch.setattr(mac.os, "rename", recording_rename)

    assert mac.apply_staged(str(bundle)) is None
    assert renamed == []  # nothing moved, least of all the bundle
    assert (bundle / "Contents" / "marker").read_text() == "the running bundle"
    assert _old_bundles(tmp_path) == []
    from fused_render import installed
    assert installed.bundle_version(str(bundle)) == "0.4.10"
    assert not staged.exists()


def test_an_apply_that_finds_the_staged_name_gone_discards_nothing(monkeypatch, tmp_path):
    """ENOENT from the exchange means an install is mid-publish (older copy
    moved to `.superseded`, new copy about to take the staged name): the
    apply must not rmtree a name the publish is about to fill."""
    import errno

    bundle = tmp_path / "FusedRender.app"
    _plist(bundle, "0.4.10")
    staged = tmp_path / ".FusedRender-update.app"
    _plist(staged, "9.9.9")
    rmtrees = []

    def vanished(a, b):
        raise OSError(errno.ENOENT, "No such file or directory", a, None, b)

    monkeypatch.setattr(mac, "_swap_paths", vanished)
    monkeypatch.setattr(mac.shutil, "rmtree", lambda *a, **k: rmtrees.append(a))

    assert mac.apply_staged(str(bundle)) is None
    assert rmtrees == []
    assert staged.is_dir()


def test_an_unreadable_installed_plist_neither_applies_nor_sweeps(monkeypatch, tmp_path):
    """"Newer" cannot be answered without the installed version: the apply
    fails closed (nothing moves) and the boot sweep keeps the copy rather
    than judging it (CodeRabbit, PR #2088)."""
    bundle = tmp_path / "FusedRender.app"
    (bundle / "Contents").mkdir(parents=True)
    (bundle / "Contents" / "marker").write_text("unreadable")
    staged = tmp_path / ".FusedRender-update.app"
    _plist(staged, "9.9.9")

    assert mac.staged_version(str(bundle)) is None
    assert mac.apply_staged(str(bundle)) is None
    assert (bundle / "Contents" / "marker").read_text() == "unreadable"
    assert mac.discard_stale_staged(str(bundle)) is False
    assert staged.is_dir()


def test_a_staged_copy_that_is_not_newer_is_never_applied(monkeypatch, tmp_path):
    """The user dragged a newer DMG over the app while an older download sat
    staged (or the apply already happened and the process died before its
    exit): the staged copy is not what launches next, the apply refuses it,
    and the boot-time sweep removes it."""
    bundle = tmp_path / "FusedRender.app"
    _plist(bundle, "9.9.9")
    (bundle / "Contents" / "marker").write_text("the newer bundle")
    staged = tmp_path / ".FusedRender-update.app"
    _plist(staged, "9.9.0")

    assert mac.staged_version(str(bundle)) is None
    assert mac.apply_staged(str(bundle)) is None
    assert (bundle / "Contents" / "marker").read_text() == "the newer bundle"
    assert _old_bundles(tmp_path) == []
    assert staged.is_dir()

    assert mac.discard_stale_staged(str(bundle)) is True
    assert not staged.exists()
    assert mac.discard_stale_staged(str(bundle)) is False  # nothing left


def test_a_staged_copy_that_is_newer_survives_the_boot_sweep(tmp_path):
    bundle = tmp_path / "FusedRender.app"
    _plist(bundle, "0.4.10")
    staged = tmp_path / ".FusedRender-update.app"
    _plist(staged, "9.9.9")
    assert mac.discard_stale_staged(str(bundle)) is False
    assert staged.is_dir()


def test_a_failed_publish_gives_the_older_staged_copy_its_name_back(
        monkeypatch, tmp_path):
    """Between "older copy moved to `.superseded`" and "new copy renamed to
    the staged name" the only complete copy has the wrong name; when the
    second rename fails it goes back, so a quit can still apply SOMETHING
    (CodeRabbit, PR #2088)."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    bundle = tmp_path / "FusedRender.app"
    _stage_through_fakes(monkeypatch, manager, tmp_path)
    staged = tmp_path / ".FusedRender-update.app"
    (staged / "Contents" / "marker").write_text("first")

    newer = dict(manager._latest, version="9.9.10")
    monkeypatch.setattr(common, "fetch_manifest", lambda url, **kwargs: dict(newer))
    manager.check(force=True)
    import shutil
    shutil.rmtree(tmp_path / "mount")
    monkeypatch.setattr(manager, "_verify_app_version", lambda app, version: None)
    real_rename = os.rename

    def failing_publish(src, dst):
        if src.endswith(".partial") and dst == str(staged):
            raise OSError("simulated: publish rename failed")
        return real_rename(src, dst)

    monkeypatch.setattr(mac.os, "rename", failing_publish)
    _stage_through_fakes(monkeypatch, manager, tmp_path)

    assert manager.status()["state"] == "error"
    assert (staged / "Contents" / "marker").read_text() == "first"
    assert not (tmp_path / ".FusedRender-update.app.superseded").exists()
    assert mac.staged_version(str(bundle)) == "9.9.9"


def test_the_boot_sweep_restores_a_copy_left_under_the_superseded_name(tmp_path):
    bundle = tmp_path / "FusedRender.app"
    _plist(bundle, "0.4.10")
    superseded = tmp_path / ".FusedRender-update.app.superseded"
    _plist(superseded, "9.9.9")
    assert mac.discard_stale_staged(str(bundle)) is False
    assert not superseded.exists()
    assert mac.staged_version(str(bundle)) == "9.9.9"


def test_the_boot_sweep_removes_a_half_written_copy(tmp_path):
    """A process that died mid-ditto leaves the `.partial` copy, one that
    died mid-supersede the `.superseded` one; neither is a candidate for
    anything and both go on the next boot."""
    bundle = tmp_path / "FusedRender.app"
    _plist(bundle, "0.4.10")
    partial = tmp_path / ".FusedRender-update.app.partial"
    _plist(partial, "9.9.9")
    superseded = tmp_path / ".FusedRender-update.app.superseded"
    _plist(superseded, "9.9.8")
    assert mac.staged_version(str(bundle)) is None
    assert mac.discard_stale_staged(str(bundle)) is True
    assert not partial.exists()
    assert not superseded.exists()


def test_a_staged_python_that_will_not_spawn_is_never_staged(monkeypatch, tmp_path):
    """The staged bundle's python must spawn before it is left for the quit
    to swap in: when it will not, the install errors, the running bundle
    stays exactly where it was, and the copy is removed — nothing waits to
    be applied."""
    manager = _dmg_manager(monkeypatch, tmp_path)
    (tmp_path / "FusedRender.app" / "Contents").mkdir(exist_ok=True)
    (tmp_path / "FusedRender.app" / "Contents" / "marker").write_text("the running bundle")

    _stage_through_fakes(monkeypatch, manager, tmp_path,
                         spawn_refusal="PermissionError: [Errno 13] Permission denied")

    status = manager.status()
    assert status["state"] == "error"
    assert "cannot be run on this Mac" in status["error"], status
    assert (tmp_path / "FusedRender.app" / "Contents" / "marker").read_text() == "the running bundle"
    assert _old_bundles(tmp_path) == []
    assert not (tmp_path / ".FusedRender-update.app").exists()
    assert manager._disk_version() == "0.4.10"  # nothing staged: the bundle's own


def test_sweep_removes_only_dead_pids_leftovers_of_this_app(tmp_path):
    """Everything that is not exactly a dead-pid sibling of THIS app stays:
    live pids, our own pid, FusedBot's, a branch build's, the real bundle,
    the staged copy, an unparseable name, a symlink wearing the name."""
    parent = tmp_path / "Applications"
    parent.mkdir()

    def app(name):
        """A minimal bundle-shaped directory under `parent`."""
        d = parent / name
        (d / "Contents").mkdir(parents=True)
        return d

    live = app(".FusedRender-old-111.app")
    dead = app(".FusedRender-old-222.app")
    dead_stamped = app(".FusedRender-old-333-1760000000000000000.app")
    mine = app(f".FusedRender-old-{os.getpid()}.app")
    other_app = app(".FusedBot-old-222.app")
    branch_build = app(".FusedRender-feature-old-222.app")
    current = app("FusedRender.app")
    staged = app(".FusedRender-update.app")
    not_a_pid = app(".FusedRender-old-abc.app")
    link = parent / ".FusedRender-old-444.app"
    link.symlink_to(current)

    removed = _sweep(parent, alive=lambda pid: pid == 111)

    assert sorted(removed) == sorted([str(dead), str(dead_stamped)])
    assert not dead.exists() and not dead_stamped.exists()
    for kept in (live, mine, other_app, branch_build, current, staged, not_a_pid):
        assert kept.is_dir(), kept
    assert link.is_symlink() and current.is_dir()


def test_sweep_scopes_to_the_branch_suffixed_bundle_name(monkeypatch, tmp_path):
    """A branch build (`Fused Render-feature.app`) sweeps its own leftovers,
    under its current and its legacy name, only — the main build's are
    another install's."""
    monkeypatch.setattr(mac, "_BUNDLE_NAME", "Fused Render-feature")
    monkeypatch.setattr(mac, "_LEGACY_BUNDLE_NAMES", ("FusedRender-feature",))
    (tmp_path / ".Fused Render-feature-old-111.app").mkdir()
    (tmp_path / ".FusedRender-feature-old-222.app").mkdir()
    (tmp_path / ".Fused Render-old-222.app").mkdir()
    (tmp_path / ".FusedRender-old-222.app").mkdir()

    removed = _sweep(tmp_path, alive=lambda pid: False)

    assert sorted(removed) == sorted([str(tmp_path / ".Fused Render-feature-old-111.app"),
                                      str(tmp_path / ".FusedRender-feature-old-222.app")])
    assert (tmp_path / ".Fused Render-old-222.app").is_dir()  # main build's, not ours
    assert (tmp_path / ".FusedRender-old-222.app").is_dir()


def test_sweep_keeps_going_past_a_bad_entry(monkeypatch, tmp_path):
    """One entry whose probe blows up costs that entry, not the sweep."""
    (tmp_path / ".FusedRender-old-1.app").mkdir()
    (tmp_path / ".FusedRender-old-2.app").mkdir()

    def alive(pid):
        """A probe that blows up on pid 1 and reports every other pid dead."""
        if pid == 1:
            raise RuntimeError("probe blew up")
        return False

    assert _sweep(tmp_path, alive=alive) == [
        str(tmp_path / ".FusedRender-old-2.app")]
    assert (tmp_path / ".FusedRender-old-1.app").is_dir()


def test_sweep_survives_an_unreadable_parent(tmp_path):
    """A parent that cannot be listed is an empty sweep, not an exception."""
    assert _sweep(tmp_path / "missing") == []


def test_pid_alive_only_trusts_a_real_no_such_process(monkeypatch):
    """Only ESRCH means dead; EPERM, an overflowing pid and pid 0 all read as
    alive, because a wrong "dead" deletes running code."""
    def kill(pid, sig, *, error):
        """An `os.kill` that raises `error`, or nothing."""
        if error is not None:
            raise error

    monkeypatch.setattr(mac.os, "kill", lambda pid, sig: kill(pid, sig, error=None))
    assert mac._pid_alive(1234) is True
    monkeypatch.setattr(mac.os, "kill",
                        lambda pid, sig: kill(pid, sig, error=ProcessLookupError()))
    assert mac._pid_alive(1234) is False
    monkeypatch.setattr(mac.os, "kill",
                        lambda pid, sig: kill(pid, sig, error=PermissionError()))
    assert mac._pid_alive(1234) is True  # someone else's: exists
    monkeypatch.setattr(mac.os, "kill",
                        lambda pid, sig: kill(pid, sig, error=OverflowError()))
    assert mac._pid_alive(10**20) is True  # unparseable as a pid: leave it
    assert mac._pid_alive(0) is True  # a process group, never swept on


def test_sweep_on_a_real_dead_pid(tmp_path):
    """The default liveness probe, against a pid that has really exited."""
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait()
    gone = tmp_path / f".FusedRender-old-{proc.pid}.app"
    (gone / "Contents").mkdir(parents=True)
    alive = tmp_path / f".FusedRender-old-{os.getpid()}.app"
    (alive / "Contents").mkdir(parents=True)

    assert _sweep(tmp_path) == [str(gone)]
    assert alive.is_dir()


def test_start_sweeps_the_resolved_bundle_parent_once(monkeypatch, tmp_path):
    """The sweep looks where the swap lands: the REAL bundle's parent, not a
    symlink's (a /Applications link into a Caskroom artifact dir)."""
    real_parent = tmp_path / "Caskroom" / "fused-render" / "0.6.46"
    real_parent.mkdir(parents=True)
    (real_parent / "FusedRender.app").mkdir()
    link = tmp_path / "Applications" / "FusedRender.app"
    link.parent.mkdir()
    link.symlink_to(real_parent / "FusedRender.app")
    swept = []
    done = threading.Event()

    def record(parent, *, keep):
        """Capture what `start()` asked the sweep to do."""
        swept.append((parent, keep))
        done.set()

    monkeypatch.setattr(mac, "_manager", None)
    monkeypatch.setattr(mac, "bundle_path", lambda: str(link))
    monkeypatch.setattr(mac, "sweep_old_bundles", record)
    monkeypatch.setenv("FUSED_RENDER_NO_AUTO_UPDATE", "1")
    first = mac.start()
    assert first is not None and mac.start() is first
    assert done.wait(5)
    real = os.path.realpath(str(real_parent / "FusedRender.app"))
    assert swept == [(os.path.dirname(real), real)]


def test_a_check_only_manager_never_sweeps_old_bundles(monkeypatch):
    """A dev run (no bundle) has nothing to sweep and no /Applications to
    look in — `start()` must not even try."""
    monkeypatch.setattr(mac, "_manager", None)
    monkeypatch.setattr(mac, "bundle_path", lambda: None)
    monkeypatch.setattr(mac, "sweep_old_bundles",
                        lambda parent: pytest.fail("dev run must not sweep"))
    monkeypatch.setenv(mac.DEV_MANAGER_ENV, "1")
    monkeypatch.setenv("FUSED_RENDER_NO_AUTO_UPDATE", "1")
    assert mac.start() is not None


def test_sweep_never_removes_the_callers_own_bundle(tmp_path):
    """Someone launched the hidden sibling itself (double-click in Finder):
    that app's `start()` sweeps a parent holding a dead-pid name that is the
    very bundle it runs from. `keep` is that bundle, by resolved path."""
    mine = tmp_path / ".FusedRender-old-222.app"
    (mine / "Contents").mkdir(parents=True)
    other = tmp_path / ".FusedRender-old-333.app"
    (other / "Contents").mkdir(parents=True)
    link = tmp_path / "link-to-mine.app"
    link.symlink_to(mine)

    removed = _sweep(tmp_path, keep=str(link), alive=lambda pid: False)

    assert removed == [str(other)]
    assert mine.is_dir()


def test_sweep_keeps_a_bundle_something_still_runs_from(tmp_path):
    """The pid in the name is the process that swapped, not the only thing
    that can execute from the bundle: a worker it spawned may outlive it.
    Any running executable under the bundle keeps it for another boot."""
    orphaned = tmp_path / ".FusedRender-old-222.app"
    (orphaned / "Contents" / "MacOS").mkdir(parents=True)
    free = tmp_path / ".FusedRender-old-333.app"
    (free / "Contents" / "MacOS").mkdir(parents=True)
    ps = [str(orphaned / "Contents" / "MacOS" / "python"), "/usr/bin/zsh"]

    removed = _sweep(tmp_path, alive=lambda pid: False, executables=lambda: ps)

    assert removed == [str(free)]
    assert orphaned.is_dir()


def test_sweep_keeps_everything_when_ps_has_no_answer(tmp_path):
    """No `ps` listing means no second opinion: nothing goes."""
    gone = tmp_path / ".FusedRender-old-222.app"
    (gone / "Contents").mkdir(parents=True)

    assert _sweep(tmp_path, alive=lambda pid: False, executables=lambda: []) == []
    assert gone.is_dir()
    assert mac._running_executables(
        run=lambda *a, **k: (_ for _ in ()).throw(OSError())) == []


def test_running_executables_reads_ps(monkeypatch):
    """`ps -axo comm=` lines, stripped, empty on a non-zero exit."""
    ok = subprocess.CompletedProcess([], 0, "/a/b\n  /c/d  \n\n", "")
    assert mac._running_executables(run=lambda *a, **k: ok) == ["/a/b", "/c/d"]
    bad = subprocess.CompletedProcess([], 1, "", "")
    assert mac._running_executables(run=lambda *a, **k: bad) == []
    assert mac._in_use("/x/.FusedRender-old-1.app",
                       ["/x/.FusedRender-old-1.app/Contents/MacOS/python"])
    assert not mac._in_use("/x/.FusedRender-old-1.app",
                           ["/x/.FusedRender-old-10.app/Contents/MacOS/python"])


def test_switch_track_discards_inflight_beta_even_if_stable_check_fails(monkeypatch):
    from fused_render.shell import prefs

    monkeypatch.setattr(prefs, "beta_updates_enabled", lambda: True)
    manager = _manager(monkeypatch, current="0.9.10")
    started, finish = threading.Event(), threading.Event()

    def fetch(url):
        if url.endswith("/beta.json"):
            started.set()
            assert finish.wait(5)
            return {"version": "0.9.12"}
        assert url == mac.MANIFEST_URL
        raise OSError("offline")

    monkeypatch.setattr(common, "fetch_manifest", fetch)
    monkeypatch.setattr(manager, "_check_new_track", manager.check)
    thread = threading.Thread(target=manager.check)
    thread.start()
    assert started.wait(5)
    monkeypatch.setattr(prefs, "beta_updates_enabled", lambda: False)
    manager.refresh_track()
    finish.set()
    thread.join(5)
    assert not thread.is_alive()
    assert manager.status()["latest_version"] is None
    assert manager.status()["check_error"] == "offline"


def test_switch_track_cancels_beta_download_and_waits_for_newer_stable(monkeypatch):
    from fused_render.shell import prefs

    monkeypatch.setattr(prefs, "beta_updates_enabled", lambda: True)
    manager = _manager(monkeypatch, current="0.9.11")
    stable = "0.9.10"
    monkeypatch.setattr(common, "fetch_manifest", lambda url: {
        "version": "0.9.12" if url.endswith("beta.json") else stable})
    monkeypatch.setattr(manager, "_check_new_track", manager.check)
    started, finish = threading.Event(), threading.Event()

    def download(manifest):
        started.set()
        assert finish.wait(5)
        if manager._cancel_requested():
            raise common.UpdateCancelled()

    monkeypatch.setattr(manager, "_install_dmg", download)
    assert manager.check()["latest_version"] == "0.9.12"
    manager.install()
    assert started.wait(5)
    monkeypatch.setattr(prefs, "beta_updates_enabled", lambda: False)
    manager.refresh_track()
    finish.set()
    manager._install_thread.join(5)
    assert manager.status()["state"] == "idle"
    assert manager.status()["latest_version"] is None
    stable = "0.9.13"
    assert manager.check(force=True)["latest_version"] == stable
