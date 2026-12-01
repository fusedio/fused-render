"""Tests for the Preferences backend (SPEC §20): GET/PUT /api/prefs
(shell/prefs.py — the persisted engine/reader/call-log preferences), the
per-request engine dispatch it drives in /api/run, and the merged
extension→templates registry view (GET /api/templates/registry).

FUSED_RENDER_HOME is redirected to a tmp dir and FUSED_RENDER_ENGINE cleared
so no test reads the real prefs or a developer's env override.
"""
import json
import os

from fastapi.testclient import TestClient

import pytest

import fused_render.shell.prefs as prefs_mod
from fused_render.ai import registry as ai_registry
from fused_render.server import create_app
from _hardware_probe_helpers import force_no_accelerators

# Taken at import, before conftest's autouse fixture patches it to True.
_REAL_IS_DESKTOP_APP = prefs_mod.is_desktop_app


FUSED = {"X-Fused": "1"}  # D3 guard header required on writes


def _client(tmp_path, monkeypatch):
    home = tmp_path / "home"
    monkeypatch.setenv("FUSED_RENDER_HOME", str(home))
    monkeypatch.delenv("FUSED_RENDER_ENGINE", raising=False)
    app = create_app(start_dir=str(tmp_path))
    return TestClient(app), home


# -- /api/prefs -----------------------------------------------------------------


def test_defaults_to_fused_when_available_unforced(tmp_path, monkeypatch):
    """D204 flipped the unset-pref default from builtin to fused-when-available.
    `fused_available` is stubbed rather than left to the test environment: the
    default's whole point is that it depends on the environment, so a test that
    let the environment answer would assert nothing on the machine that lacks the
    package."""
    client, _ = _client(tmp_path, monkeypatch)
    monkeypatch.setattr(prefs_mod, "fused_engine_available", lambda: True)
    body = client.get("/api/prefs").json()
    assert body["engine"]["selected"] == "fused"
    assert body["engine"]["effective"] == "fused"
    assert body["engine"]["forced_by"] is None
    assert body["engine"]["fused_available"] is True
    # The app's own log left this payload with its Preferences section
    # (PF-5): absence asserted so it cannot quietly come back.
    assert "log" not in body


def test_an_unset_pref_still_runs_builtin_while_fused_is_missing(tmp_path,
                                                                monkeypatch):
    """The half of D204 that makes it safe: `effective_engine` ANDs the selection
    with live availability, so "fused by default" cannot mean "broken by default"
    on a machine without the package. Pinned separately from the flip because it is
    the property that must survive it."""
    client, _ = _client(tmp_path, monkeypatch)
    monkeypatch.setattr(prefs_mod, "fused_engine_available", lambda: False)
    body = client.get("/api/prefs").json()
    assert body["engine"]["selected"] == "fused"      # nothing stored
    assert body["engine"]["effective"] == "builtin"   # ...but nothing to run it
    assert body["engine"]["fused_available"] is False
    # The page reads exactly this pair to show "Currently running: Local
    # (built-in) — falling back while the fused package is unavailable".
    assert client.get("/api/config").json()["engine"] == "builtin"


def test_a_stored_builtin_still_pins_builtin(tmp_path, monkeypatch):
    """The flip is to the DEFAULT only. A user who chose builtin chose it, and an
    available fused package must not quietly override that — which is the exact
    surprise D70 was about."""
    client, home = _client(tmp_path, monkeypatch)
    monkeypatch.setattr(prefs_mod, "fused_engine_available", lambda: True)
    body = client.put("/api/prefs", json={"engine": "builtin"}, headers=FUSED).json()
    assert json.loads((home / "prefs.json").read_text(encoding="utf-8"))["engine"] \
        == "builtin"
    assert body["engine"]["selected"] == "builtin"
    assert body["engine"]["effective"] == "builtin"
    assert client.get("/api/prefs").json()["engine"]["effective"] == "builtin"


def test_put_persists_and_degrades_while_fused_unavailable(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    monkeypatch.setattr(prefs_mod, "fused_engine_available", lambda: False)
    body = client.put("/api/prefs", json={"engine": "fused"}, headers=FUSED).json()
    # Persisted...
    saved = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert saved["engine"] == "fused"
    assert body["engine"]["selected"] == "fused"
    # ...but effective degrades to builtin until the package is importable.
    assert body["engine"]["effective"] == "builtin"

    monkeypatch.setattr(prefs_mod, "fused_engine_available", lambda: True)
    assert client.get("/api/prefs").json()["engine"]["effective"] == "fused"


def test_put_rejects_unknown_engine_and_missing_header(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    assert client.put("/api/prefs", json={"engine": "warp"}, headers=FUSED).status_code == 400
    assert client.put("/api/prefs", json={"engine": "fused"}).status_code == 403
    assert not (home / "prefs.json").exists()


def test_reader_enabled_defaults_off_and_toggles(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    # Default off (accessibility opt-in), so the reader gate denies the mode.
    assert client.get("/api/prefs").json()["reader"]["enabled"] is False
    # Turn it on — persisted and reflected in the response and a fresh GET.
    body = client.put("/api/prefs", json={"reader_enabled": True}, headers=FUSED).json()
    assert body["reader"]["enabled"] is True
    assert json.loads((home / "prefs.json").read_text(encoding="utf-8"))["reader_enabled"] is True
    assert client.get("/api/prefs").json()["reader"]["enabled"] is True
    # And back off.
    assert client.put("/api/prefs", json={"reader_enabled": False}, headers=FUSED).json()[
        "reader"
    ]["enabled"] is False


def test_reader_enabled_toggle_is_independent_of_other_prefs(tmp_path, monkeypatch):
    # A partial PUT touching only reader_enabled must not disturb the others.
    client, _ = _client(tmp_path, monkeypatch)
    monkeypatch.setattr(prefs_mod, "fused_engine_available", lambda: True)
    client.put("/api/prefs", json={"engine": "fused"}, headers=FUSED)
    body = client.put("/api/prefs", json={"reader_enabled": True}, headers=FUSED).json()
    assert body["engine"]["selected"] == "fused"
    assert body["reader"]["enabled"] is True


def test_put_rejects_bad_reader_enabled(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    # Non-boolean reader_enabled is rejected without a write.
    assert (
        client.put("/api/prefs", json={"reader_enabled": "yes"}, headers=FUSED).status_code == 400
    )
    assert not (home / "prefs.json").exists()


def test_canvases_enabled_defaults_off_and_toggles(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    # Default off (D427): an existing install — signed in or not — has to opt in
    # before the shell offers Canvases anywhere.
    assert client.get("/api/prefs").json()["canvases"]["enabled"] is False
    body = client.put("/api/prefs", json={"canvases_enabled": True}, headers=FUSED).json()
    assert body["canvases"]["enabled"] is True
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["canvases_enabled"] is True
    assert client.get("/api/prefs").json()["canvases"]["enabled"] is True
    # And back off.
    assert client.put("/api/prefs", json={"canvases_enabled": False}, headers=FUSED).json()[
        "canvases"
    ]["enabled"] is False


def test_canvases_enabled_reads_a_hand_edited_junk_value_as_off(tmp_path, monkeypatch):
    # prefs.json is a plain file someone may edit; only `true` is on, same as
    # reader_enabled. A truthy string must not turn a feature on.
    client, home = _client(tmp_path, monkeypatch)
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps({"canvases_enabled": "yes"}), encoding="utf-8")
    assert client.get("/api/prefs").json()["canvases"]["enabled"] is False
    assert prefs_mod.canvases_enabled() is False


def test_canvases_enabled_toggle_is_independent_of_other_prefs(tmp_path, monkeypatch):
    # A partial PUT touching only canvases_enabled must not disturb the others.
    client, _ = _client(tmp_path, monkeypatch)
    client.put("/api/prefs", json={"reader_enabled": True}, headers=FUSED)
    body = client.put("/api/prefs", json={"canvases_enabled": True}, headers=FUSED).json()
    assert body["reader"]["enabled"] is True
    assert body["canvases"]["enabled"] is True


def test_put_rejects_bad_canvases_enabled(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    # Non-boolean canvases_enabled is rejected without a write.
    assert (
        client.put("/api/prefs", json={"canvases_enabled": "yes"}, headers=FUSED).status_code
        == 400
    )
    assert not (home / "prefs.json").exists()


def _fused_settings(tmp_path, monkeypatch, text):
    from fused_render import canvases

    path = tmp_path / "settings.toml"
    path.write_text(text, encoding="utf-8")
    monkeypatch.setattr(canvases, "_FUSED_SETTINGS_FILES", (str(path),))


def test_canvases_embed_proxy_follows_the_switch_when_the_settings_file_is_silent(tmp_path, monkeypatch):
    client, _ = _client(tmp_path, monkeypatch)
    _fused_settings(tmp_path, monkeypatch, 'base_url = "https://acme.fused.io/server/v1"\n')
    body = client.get("/api/prefs").json()["canvases"]
    assert body["embed_proxy"] is False and body["embed_proxy_locked"] is False
    body = client.put("/api/prefs", json={"canvases_embed_proxy": True}, headers=FUSED).json()
    assert body["canvases"]["embed_proxy"] is True
    assert prefs_mod.canvases_embed_proxy_enabled() is True


def test_canvases_embed_proxy_settings_file_wins_both_ways(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    client.put("/api/prefs", json={"canvases_embed_proxy": True}, headers=FUSED)
    _fused_settings(tmp_path, monkeypatch, "[render]\ncanvases_embed_proxy_enabled = false\n")
    body = client.get("/api/prefs").json()["canvases"]
    assert body["embed_proxy"] is False and body["embed_proxy_locked"] is True
    assert prefs_mod.canvases_embed_proxy_enabled() is False
    _fused_settings(tmp_path, monkeypatch, "[render]\ncanvases_embed_proxy_enabled = true\n")
    assert prefs_mod.canvases_embed_proxy_enabled() is True
    # The switch cannot change a pinned value, and the stored pref is left alone.
    r = client.put("/api/prefs", json={"canvases_embed_proxy": False}, headers=FUSED)
    assert r.status_code == 423 and "canvases_embed_proxy_enabled" in r.json()["error"]
    assert json.loads((home / "prefs.json").read_text(encoding="utf-8"))["canvases_embed_proxy"] is True


def test_canvases_embed_proxy_ignores_a_non_boolean_settings_value(tmp_path, monkeypatch):
    client, _ = _client(tmp_path, monkeypatch)
    _fused_settings(tmp_path, monkeypatch, '[render]\ncanvases_embed_proxy_enabled = "yes"\n')
    body = client.get("/api/prefs").json()["canvases"]
    assert body["embed_proxy"] is False and body["embed_proxy_locked"] is False
    assert client.put("/api/prefs", json={"canvases_embed_proxy": True},
                      headers=FUSED).status_code == 200


def test_monitor_enabled_defaults_off_and_toggles(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    # Default off: the System chip and /monitor page are opt-in.
    assert client.get("/api/prefs").json()["monitor"]["enabled"] is False
    body = client.put("/api/prefs", json={"monitor_enabled": True}, headers=FUSED).json()
    assert body["monitor"]["enabled"] is True
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["monitor_enabled"] is True
    assert client.get("/api/prefs").json()["monitor"]["enabled"] is True
    assert client.put("/api/prefs", json={"monitor_enabled": False}, headers=FUSED).json()[
        "monitor"
    ]["enabled"] is False


def test_monitor_enabled_reads_a_hand_edited_junk_value_as_off(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps({"monitor_enabled": "yes"}), encoding="utf-8")
    assert client.get("/api/prefs").json()["monitor"]["enabled"] is False
    assert prefs_mod.monitor_enabled() is False


def test_put_rejects_bad_monitor_enabled(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    assert (
        client.put("/api/prefs", json={"monitor_enabled": "yes"}, headers=FUSED).status_code
        == 400
    )
    assert not (home / "prefs.json").exists()


def test_marketplace_and_contrib_are_always_on(tmp_path, monkeypatch):
    """The Community and the contribution loop stopped being switches on
    2026-10-29: the payload says on, a stored key is ignored, and a PUT of
    the old keys is no known preference."""
    client, home = _client(tmp_path, monkeypatch)
    got = client.get("/api/prefs").json()
    assert got["marketplace"]["enabled"] is True and got["contrib"]["enabled"] is True
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps({"marketplace_enabled": False, "contrib_enabled": False}),
                                     encoding="utf-8")
    assert prefs_mod.marketplace_enabled() is True and prefs_mod.contrib_enabled() is True
    assert client.get("/api/prefs").json()["marketplace"]["enabled"] is True
    for key in ("marketplace_enabled", "contrib_enabled"):
        assert client.put("/api/prefs", json={key: True}, headers=FUSED).status_code == 400
    # Remix keeps its switch.
    assert client.put("/api/prefs", json={"contrib_remix_enabled": True}, headers=FUSED).json()[
        "contrib"
    ]["remix"] is True


def test_removed_always_on_prefs_are_not_in_the_payload(tmp_path, monkeypatch):
    client, _home = _client(tmp_path, monkeypatch)
    body = client.get("/api/prefs").json()
    assert "bot_terminals" not in body and "chat_headsup" not in body


def test_put_rejects_empty_body(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    # A PUT naming no known preference is rejected without a write.
    assert client.put("/api/prefs", json={"nope": 1}, headers=FUSED).status_code == 400


# -- native_windows_enabled -------------------------------------------------------


def test_native_windows_enabled_saves_with_no_hook_installed(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    body = client.put("/api/prefs", json={"native_windows_enabled": False}, headers=FUSED).json()
    assert body["native_windows"]["enabled"] is False
    assert json.loads((home / "prefs.json").read_text())["native_windows_enabled"] is False


def test_native_windows_enabled_rejects_the_put_when_the_host_refuses(tmp_path, monkeypatch):
    """`apply` reachable and explicitly refusing the value (e.g. the host is
    mid-shutdown) must not be recorded as a clean switch — the live state and
    prefs.json would then disagree for as long as that host keeps running —
    so the PUT fails and the value written just before `apply` ran is written
    back out (here: the key is removed again, since it was never set)."""
    client, home = _client(tmp_path, monkeypatch)
    from fused_render import window_policy

    window_policy.native_hooks["apply"] = lambda on: False
    try:
        resp = client.put("/api/prefs", json={"native_windows_enabled": False}, headers=FUSED)
        assert resp.status_code == 409
        assert "native_windows_enabled" not in json.loads((home / "prefs.json").read_text())
    finally:
        window_policy.native_hooks.clear()


def test_native_windows_enabled_rejects_the_put_and_restores_the_previous_value(
        tmp_path, monkeypatch):
    """A refusal when a value was already stored writes that prior value back
    out, rather than leaving the key absent or stuck on the rejected one."""
    client, home = _client(tmp_path, monkeypatch)
    from fused_render import window_policy

    window_policy.native_hooks["apply"] = lambda on: True
    try:
        resp = client.put("/api/prefs", json={"native_windows_enabled": True}, headers=FUSED)
        assert resp.status_code == 200
    finally:
        window_policy.native_hooks.clear()

    window_policy.native_hooks["apply"] = lambda on: False
    try:
        resp = client.put("/api/prefs", json={"native_windows_enabled": False}, headers=FUSED)
        assert resp.status_code == 409
        assert json.loads((home / "prefs.json").read_text())["native_windows_enabled"] is True
    finally:
        window_policy.native_hooks.clear()


def test_native_windows_enabled_write_lands_before_apply_is_called(tmp_path, monkeypatch):
    """The host reads prefs.json once it is listening, so a PUT that races its
    startup must already be on disk by the time `apply` runs (whether or not
    `apply` can reach it)."""
    client, home = _client(tmp_path, monkeypatch)
    from fused_render import window_policy

    seen = {}

    def apply(on):
        seen["on_disk"] = json.loads((home / "prefs.json").read_text()).get(
            "native_windows_enabled")
        return True

    window_policy.native_hooks["apply"] = apply
    try:
        resp = client.put("/api/prefs", json={"native_windows_enabled": False}, headers=FUSED)
        assert resp.status_code == 200
        assert seen["on_disk"] is False
    finally:
        window_policy.native_hooks.clear()


def test_native_windows_enabled_saves_when_the_hook_returns_none(tmp_path, monkeypatch):
    """macOS's `apply` hops to the main thread via `AppHelper.callAfter`,
    which returns None no matter what the applied callback does. None is not
    a refusal, so the toggle must still save."""
    client, home = _client(tmp_path, monkeypatch)
    from fused_render import window_policy

    window_policy.native_hooks["apply"] = lambda on: None
    try:
        resp = client.put("/api/prefs", json={"native_windows_enabled": False}, headers=FUSED)
        assert resp.status_code == 200
        assert json.loads((home / "prefs.json").read_text())["native_windows_enabled"] is False
    finally:
        window_policy.native_hooks.clear()


def test_native_windows_enabled_saves_when_the_host_is_unreachable(tmp_path, monkeypatch):
    """A host that isn't reachable at all (not started yet, lazy-start
    design) is not a failure — it reads this same preference for itself at
    its own startup, so the write still lands."""
    client, home = _client(tmp_path, monkeypatch)
    from fused_render import window_policy

    window_policy.native_hooks["apply"] = lambda on: True
    try:
        resp = client.put("/api/prefs", json={"native_windows_enabled": False}, headers=FUSED)
        assert resp.status_code == 200
        assert json.loads((home / "prefs.json").read_text())["native_windows_enabled"] is False
    finally:
        window_policy.native_hooks.clear()


# -- indexing_enabled -------------------------------------------------------------


def test_indexing_enabled_defaults_on_and_toggles(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    # Default ON (absent key => enabled) — the opposite polarity from reader.
    assert client.get("/api/prefs").json()["indexing"]["enabled"] is True
    body = client.put("/api/prefs", json={"indexing_enabled": False}, headers=FUSED).json()
    assert body["indexing"]["enabled"] is False
    assert json.loads((home / "prefs.json").read_text(encoding="utf-8"))[
        "indexing_enabled"
    ] is False
    assert client.get("/api/prefs").json()["indexing"]["enabled"] is False
    assert client.put("/api/prefs", json={"indexing_enabled": True}, headers=FUSED).json()[
        "indexing"
    ]["enabled"] is True


def _indexing_env(tmp_path, monkeypatch, *, desktop, stored=None, dev=False, env=None):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path))
    monkeypatch.delenv(prefs_mod.INDEXING_ENV, raising=False)
    monkeypatch.delenv("FUSED_RENDER_DEV", raising=False)
    if dev:
        monkeypatch.setenv("FUSED_RENDER_DEV", "1")
    if env is not None:
        monkeypatch.setenv(prefs_mod.INDEXING_ENV, env)
    monkeypatch.setattr(prefs_mod, "is_desktop_app", lambda: desktop)
    if stored is not None:
        (tmp_path / "prefs.json").write_text(
            json.dumps({"indexing_enabled": stored}), encoding="utf-8")


def test_indexing_default_off_outside_desktop(tmp_path, monkeypatch):
    _indexing_env(tmp_path, monkeypatch, desktop=False)
    assert prefs_mod.indexing_enabled() is False


def test_indexing_default_on_in_desktop(tmp_path, monkeypatch):
    _indexing_env(tmp_path, monkeypatch, desktop=True)
    assert prefs_mod.indexing_enabled() is True


def test_indexing_stored_true_wins_outside_desktop(tmp_path, monkeypatch):
    _indexing_env(tmp_path, monkeypatch, desktop=False, stored=True)
    assert prefs_mod.indexing_enabled() is True


def test_indexing_stored_false_wins_in_desktop(tmp_path, monkeypatch):
    _indexing_env(tmp_path, monkeypatch, desktop=True, stored=False)
    assert prefs_mod.indexing_enabled() is False


def test_indexing_env_override_wins_outside_desktop(tmp_path, monkeypatch):
    _indexing_env(tmp_path, monkeypatch, desktop=False, env="1")
    assert prefs_mod.indexing_enabled() is True


def test_indexing_dev_run_stays_off_even_in_desktop(tmp_path, monkeypatch):
    _indexing_env(tmp_path, monkeypatch, desktop=True, dev=True)
    assert prefs_mod.indexing_enabled() is False


def test_is_desktop_app_reads_the_instance_env(monkeypatch):
    ident = "FUSED_RENDER_DESKTOP_INSTANCE_ID"
    token = "FUSED_RENDER_DESKTOP_INSTANCE_TOKEN"
    monkeypatch.delenv(ident, raising=False)
    monkeypatch.delenv(token, raising=False)
    assert _REAL_IS_DESKTOP_APP() is False
    monkeypatch.setenv(ident, "abc")
    assert _REAL_IS_DESKTOP_APP() is False  # half-set pair is not the app
    monkeypatch.delenv(ident)
    monkeypatch.setenv(token, "tok")
    assert _REAL_IS_DESKTOP_APP() is False
    monkeypatch.setenv(ident, "abc")
    assert _REAL_IS_DESKTOP_APP() is True


def test_put_rejects_bad_indexing_enabled(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    assert (
        client.put("/api/prefs", json={"indexing_enabled": "yes"}, headers=FUSED).status_code
        == 400
    )
    assert not (home / "prefs.json").exists()


def test_indexing_enabled_toggle_is_independent_of_other_prefs(tmp_path, monkeypatch):
    client, _ = _client(tmp_path, monkeypatch)
    client.put("/api/prefs", json={"reader_enabled": True}, headers=FUSED)
    body = client.put("/api/prefs", json={"indexing_enabled": False}, headers=FUSED).json()
    assert body["reader"]["enabled"] is True
    assert body["indexing"]["enabled"] is False


def test_git_auto_sync_defaults_on_and_toggles(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["git"]["auto_sync"] is True
    body = client.put("/api/prefs", json={"git_auto_sync_enabled": False}, headers=FUSED).json()
    assert body["git"]["auto_sync"] is False
    assert json.loads((home / "prefs.json").read_text(encoding="utf-8"))[
        "git_auto_sync_enabled"
    ] is False
    assert client.put("/api/prefs", json={"git_auto_sync_enabled": True}, headers=FUSED).json()[
        "git"
    ]["auto_sync"] is True


def test_put_rejects_bad_git_auto_sync(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    assert client.put(
        "/api/prefs", json={"git_auto_sync_enabled": "yes"}, headers=FUSED
    ).status_code == 400
    assert not (home / "prefs.json").exists()


def test_turning_indexing_off_cancels_a_live_scan(tmp_path, monkeypatch):
    """The behavior contract: a scan running at the moment of toggle-off is
    cancelled outright, using the same `cancel` sentinel `runner.cancel`
    writes — not merely refused for the future."""
    client, home = _client(tmp_path, monkeypatch)
    from fused_render.index import runner
    from fused_render.index.config import load_config

    cfg = load_config()
    root = str(tmp_path / "proj")
    os.makedirs(root, exist_ok=True)
    started = runner.start(cfg, root)
    run_id = started["run_id"]
    run_dir = os.path.join(cfg.runs_dir, run_id)
    assert not os.path.exists(os.path.join(run_dir, "cancel"))

    client.put("/api/prefs", json={"indexing_enabled": False}, headers=FUSED)

    assert os.path.exists(os.path.join(run_dir, "cancel"))


def test_a_live_scan_is_cancelled_even_with_the_run_listing_already_cached(
        tmp_path, monkeypatch):
    """The test above only catches this by luck, and on CI it stopped doing so.

    `cancel_all_scans` enumerates live runs; the obvious way to do that is
    `_live_runs`, the helper the ranking route uses. But that one is a 1.0s
    PROCESS-WIDE cache, not a request-scoped one — so a listing taken before
    the scan started answers the toggle, the running scan is not in it, and
    nothing is cancelled. `/api/index/rank` fires on every keystroke in two
    search boxes, so in the real app that cache is essentially always warm:
    this was the common case, not the rare one.

    Priming the cache first is what makes the failure deterministic rather
    than a matter of which test ran a moment earlier in the same worker.
    """
    client, home = _client(tmp_path, monkeypatch)
    from fused_render.index import runner
    from fused_render.index.config import load_config
    from fused_render.server.routers import index as index_routes

    cfg = load_config()
    index_routes._forget_runs()
    index_routes._live_runs(cfg)  # …as any earlier ranked request would have
    root = str(tmp_path / "proj")
    os.makedirs(root, exist_ok=True)
    run_id = runner.start(cfg, root)["run_id"]
    run_dir = os.path.join(cfg.runs_dir, run_id)
    assert not os.path.exists(os.path.join(run_dir, "cancel"))

    client.put("/api/prefs", json={"indexing_enabled": False}, headers=FUSED)

    assert os.path.exists(os.path.join(run_dir, "cancel"))


# -- ranked_search_enabled --------------------------------------------------


def test_ranked_search_enabled_defaults_on_and_toggles(tmp_path, monkeypatch):
    """Sibling of `indexing_enabled` (D720): stored alongside it in prefs.json,
    NOT in IndexConfig/config.json — a query-time display preference must
    never be able to trigger a reindex the way a config change can."""
    client, home = _client(tmp_path, monkeypatch)
    # Default ON (absent key => ranked), same polarity as indexing_enabled.
    assert client.get("/api/prefs").json()["indexing"]["ranked"] is True
    body = client.put(
        "/api/prefs", json={"ranked_search_enabled": False}, headers=FUSED).json()
    assert body["indexing"]["ranked"] is False
    assert json.loads((home / "prefs.json").read_text(encoding="utf-8"))[
        "ranked_search_enabled"
    ] is False
    assert client.get("/api/prefs").json()["indexing"]["ranked"] is False
    assert client.put(
        "/api/prefs", json={"ranked_search_enabled": True}, headers=FUSED,
    ).json()["indexing"]["ranked"] is True


def test_put_rejects_bad_ranked_search_enabled(tmp_path, monkeypatch):
    """`status_code == 400` alone does not discriminate: `put_prefs` also
    answers 400, with a generic "no known preference" message, for a KEY it
    does not recognize at all — which is exactly what a request carries once
    it reaches this branch if the type-validation block above were deleted.
    Pinning the exact per-field message is what proves the validation itself
    ran and rejected the value, rather than the key never being matched."""
    client, home = _client(tmp_path, monkeypatch)
    resp = client.put(
        "/api/prefs", json={"ranked_search_enabled": "yes"}, headers=FUSED,
    )
    assert resp.status_code == 400
    assert resp.json()["error"] == "'ranked_search_enabled' must be a boolean"
    assert not (home / "prefs.json").exists()


def test_a_prefs_file_missing_the_key_reads_as_ranked(tmp_path, monkeypatch):
    """A prefs.json written before this setting existed — every install on
    upgrade — has no `ranked_search_enabled` key at all; that must read as
    ranked (on), not as unranked."""
    client, home = _client(tmp_path, monkeypatch)
    os.makedirs(home, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps({"reader_enabled": True}),
                                     encoding="utf-8")
    assert client.get("/api/prefs").json()["indexing"]["ranked"] is True


def test_ranked_search_enabled_toggle_is_independent_of_other_prefs(
    tmp_path, monkeypatch,
):
    client, _ = _client(tmp_path, monkeypatch)
    client.put("/api/prefs", json={"indexing_enabled": False}, headers=FUSED)
    body = client.put(
        "/api/prefs", json={"ranked_search_enabled": False}, headers=FUSED).json()
    assert body["indexing"]["enabled"] is False
    assert body["indexing"]["ranked"] is False


def test_the_default_model_pref_is_retired(tmp_path, monkeypatch):
    # The global Claude model in ~/.claude/settings.json (Claude Config ›
    # Model) is the one default every surface reads; fused-render's own
    # `default_model` pref and its Preferences control are gone. The GET no
    # longer reports it, a PUT naming only it changes nothing, and a value an
    # older build stored is ignored rather than read by anyone.
    client, home = _client(tmp_path, monkeypatch)
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps({"default_model": "opus"}), encoding="utf-8")
    assert "model" not in client.get("/api/prefs").json()
    assert client.put("/api/prefs", json={"default_model": "haiku"}, headers=FUSED).status_code == 400
    assert not hasattr(prefs_mod, "default_model")


def test_the_menubar_pin_pref_is_retired(tmp_path, monkeypatch):
    # The pinned-file popover is no longer a choice: the Dock is the status
    # item's only surface, so the GET stops describing a `menubar` and the PUT
    # stops accepting the switch.
    client, home = _client(tmp_path, monkeypatch)
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps({"menubar_pin_enabled": True}), encoding="utf-8")
    assert "menubar" not in client.get("/api/prefs").json()
    assert client.put("/api/prefs", json={"menubar_pin_enabled": True}, headers=FUSED).status_code == 400
    assert not hasattr(prefs_mod, "menubar_pin_enabled")


def test_env_var_reports_as_forcing(tmp_path, monkeypatch):
    client, _ = _client(tmp_path, monkeypatch)
    monkeypatch.setenv("FUSED_RENDER_ENGINE", "builtin")
    monkeypatch.setattr(prefs_mod, "fused_engine_available", lambda: True)
    # The pref still persists (applies once the override is removed), but the
    # reported state says who is in charge right now.
    body = client.put("/api/prefs", json={"engine": "fused"}, headers=FUSED).json()
    assert body["engine"]["forced_by"] == "builtin"
    assert body["engine"]["effective"] == "builtin"


def test_forced_auto_reports_match_dispatch_after_midsession_install(tmp_path, monkeypatch):
    # FUSED_RENDER_ENGINE=auto with fused absent at startup. The engine must be
    # resolved LIVE, so a mid-session install of the `fused` package flips
    # BOTH the reported state and actual dispatch together — the page never
    # claims a different running engine than /api/run uses.
    # (Built here, not via _client, since _client clears FUSED_RENDER_ENGINE
    # and create_app must see =auto at startup.)
    available = {"v": False}
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("FUSED_RENDER_ENGINE", "auto")
    monkeypatch.setattr(prefs_mod, "fused_engine_available", lambda: available["v"])
    client = TestClient(create_app(start_dir=str(tmp_path)))  # validates =auto (no raise)

    assert client.get("/api/config").json()["engine"] == "builtin"
    assert client.get("/api/prefs").json()["engine"]["effective"] == "builtin"

    available["v"] = True  # installed mid-session
    assert client.get("/api/config").json()["engine"] == "fused"
    assert client.get("/api/prefs").json()["engine"]["effective"] == "fused"


# -- per-request engine dispatch (server /api/run + /api/config) -----------------


async def _fake_fused_run(path, params):
    return {"ok": True, "result": {"engine": "fused-stub"}, "stdout": ""}


def test_engine_switch_applies_without_restart(tmp_path, monkeypatch):
    client, _ = _client(tmp_path, monkeypatch)
    (tmp_path / "one.py").write_text("def main():\n    return {'engine': 'builtin-real'}\n", encoding="utf-8")

    monkeypatch.setattr(prefs_mod, "fused_engine_available", lambda: True)
    monkeypatch.setattr("fused_render.engine.run_python", _fake_fused_run, raising=False)

    # Default pref, with the package importable: the fused engine (D204).
    assert client.get("/api/config").json()["engine"] == "fused"
    run = client.post(
        "/api/run", json={"py": str(tmp_path / "one.py"), "params": {}}, headers=FUSED
    ).json()
    assert run["result"] == {"engine": "fused-stub"}

    # Flip the pref — the SAME app instance dispatches the next run to the
    # built-in executor (no restart), and /api/config reports it.
    client.put("/api/prefs", json={"engine": "builtin"}, headers=FUSED)
    assert client.get("/api/config").json()["engine"] == "builtin"
    run = client.post(
        "/api/run", json={"py": str(tmp_path / "one.py"), "params": {}}, headers=FUSED
    ).json()
    assert run["result"] == {"engine": "builtin-real"}

    # And back.
    client.put("/api/prefs", json={"engine": "fused"}, headers=FUSED)
    run = client.post(
        "/api/run", json={"py": str(tmp_path / "one.py"), "params": {}}, headers=FUSED
    ).json()
    assert run["result"] == {"engine": "fused-stub"}


def test_forced_env_var_beats_the_pref(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_ENGINE", "builtin")
    home = tmp_path / "home"
    monkeypatch.setenv("FUSED_RENDER_HOME", str(home))
    client = TestClient(create_app(start_dir=str(tmp_path)))
    monkeypatch.setattr(prefs_mod, "fused_engine_available", lambda: True)
    client.put("/api/prefs", json={"engine": "fused"}, headers=FUSED)
    # The process override pins the engine regardless of the pref.
    assert client.get("/api/config").json()["engine"] == "builtin"


# -- /api/templates/registry ------------------------------------------------------


def _point_user_registry_at(tmp_path, monkeypatch):
    # USER_REGISTRY/USER_TEMPLATES_DIR are module constants resolved at import
    # (same seam test_templates.py patches).
    from fused_render.server import templates as _server_templates

    udir = tmp_path / "user-templates"
    udir.mkdir()
    monkeypatch.setattr(_server_templates, "USER_TEMPLATES_DIR", str(udir))
    monkeypatch.setattr(_server_templates, "USER_REGISTRY", str(udir / "registry.json"))
    return udir


def _names(entry):
    # The effective ordered template names for an entry (§2.2 templates are now
    # {name, source, exists, hasIcon} objects, not bare strings).
    return [t["name"] for t in entry["templates"]]


def test_registry_view_lists_builtin_bindings(tmp_path, monkeypatch):
    client, _ = _client(tmp_path, monkeypatch)
    _point_user_registry_at(tmp_path, monkeypatch)
    body = client.get("/api/templates/registry").json()
    # The sources block is modelled for extensibility (§1) — core + user today.
    assert {s["id"] for s in body["sources"]} == {"core", "user"}
    by_key = {e["key"]: e for e in body["entries"]}
    html = by_key[".html"]
    # Pin the contract, not the whole shipped list: rendered-first default.
    # `canvas_widget` (a canvas node template, SPEC §53.2 NT-1) rides second:
    # it is conditional, so the default stays the rendered page.
    assert _names(html)[:3] == ["_render", "canvas_widget", "code"]
    assert html["resolvedSource"] == "core"
    assert html["overridesCore"] is False
    assert html["keyKind"] == "simple"
    parquet = by_key[".parquet"]
    assert _names(parquet)[0] == "duckdb"
    # Per-template objects carry the resolved source + icon presence.
    first = parquet["templates"][0]
    assert first["source"] == "core" and first["exists"] is True and first["hasIcon"] is True
    # Directory keys sort after file keys and keep their trailing slash.
    assert body["entries"][-1]["key"].endswith("/")
    assert by_key[".zarr/"]["keyKind"] == "directory"
    assert body["error"] is None


def test_registry_view_shows_user_bindings_and_overrides(tmp_path, monkeypatch):
    client, _ = _client(tmp_path, monkeypatch)
    udir = _point_user_registry_at(tmp_path, monkeypatch)
    (udir / "registry.json").write_text(
        json.dumps(
            {
                ".html": ["code"],  # override: drop the rendered mode
                ".xyz": ["tree"],  # new user-only binding
                ".log": None,  # disabled: no preview at all
            }
        ),
        encoding="utf-8",
    )
    body = client.get("/api/templates/registry").json()
    by_key = {e["key"]: e for e in body["entries"]}

    html = by_key[".html"]
    assert html["resolvedSource"] == "user"
    assert html["overridesCore"] is True
    assert _names(html) == ["code"]
    assert html["userValue"] == ["code"]
    assert html["coreTemplates"][:3] == ["_render", "canvas_widget", "code"]  # what a reset restores

    xyz = by_key[".xyz"]
    assert xyz["resolvedSource"] == "user"
    assert xyz["overridesCore"] is True  # the user registry defines this key
    assert _names(xyz) == ["tree"]
    assert xyz["coreTemplates"] is None  # builtin has no .xyz key

    log = by_key[".log"]
    assert log["disabled"] is True
    assert log["templates"] == []
    assert log["userValue"] is None
    # One row per key: the built-in .html entry is replaced, not doubled.
    assert sum(1 for e in body["entries"] if e["key"] == ".html") == 1


def test_registry_view_splice_token_is_dangling(tmp_path, monkeypatch):
    # Splice removed: "..." is an ordinary name kept as broken (exists:false)
    # in the row, not expanded to the built-in list.
    client, _ = _client(tmp_path, monkeypatch)
    udir = _point_user_registry_at(tmp_path, monkeypatch)
    (udir / "registry.json").write_text(
        json.dumps({".html": ["...", "tree"]}), encoding="utf-8"
    )
    body = client.get("/api/templates/registry").json()
    by_key = {e["key"]: e for e in body["entries"]}
    tmpl = {t["name"]: t for t in by_key[".html"]["templates"]}
    assert "..." in tmpl and tmpl["..."]["exists"] is False
    assert _names(by_key[".html"]) == ["...", "tree"]  # verbatim, unexpanded
    assert by_key[".html"]["error"] is None  # dangling name is not a shape error


def test_registry_view_override_is_case_insensitive(tmp_path, monkeypatch):
    # Resolution matches keys case-insensitively (_key_segments lowercases), so
    # a user ".CSV" key OVERRIDES the built-in ".csv" — the view must show ONE
    # row sourced user, not two rows (a case-sensitive `in` check would
    # double-list the key and mis-source both).
    client, _ = _client(tmp_path, monkeypatch)
    udir = _point_user_registry_at(tmp_path, monkeypatch)
    (udir / "registry.json").write_text(json.dumps({".CSV": ["code"]}), encoding="utf-8")
    entries = client.get("/api/templates/registry").json()["entries"]
    csv_rows = [e for e in entries if e["key"].lower() == ".csv"]
    assert len(csv_rows) == 1
    assert csv_rows[0]["key"] == ".CSV"
    assert csv_rows[0]["resolvedSource"] == "user"
    assert csv_rows[0]["overridesCore"] is True
    assert _names(csv_rows[0]) == ["code"]


# -- the call store's existence (Bugbot #283 review, D148) ----------------------


def test_calls_dir_exists_is_false_before_the_first_record(tmp_path, monkeypatch):
    """The `Browse call logs` affordance is gated on this flag.

    The writer creates the store on its first append, so between "capture on"
    and "a page actually called something" `dir` names a path that is not
    there. Reported rather than created here: this is a GET, and a read that
    provisions storage puts the side effect in the wrong place.
    """
    client, _ = _client(tmp_path, monkeypatch)
    calls = client.get("/api/prefs").json()["calls"]

    assert calls["dir_exists"] is False
    assert not os.path.exists(calls["dir"]), "a GET of the prefs must not create the store"


def test_calls_dir_exists_flips_once_a_record_lands(tmp_path, monkeypatch):
    from fused_render import calls as call_log

    client, _ = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["calls"]["dir_exists"] is False

    call_log._append([{"version": 1, "call_id": "c1", "kind": "call",
                       "occurred_at": call_log._now_iso(), "page": "/app/p.html"}])

    body = client.get("/api/prefs").json()["calls"]
    assert body["dir_exists"] is True
    assert os.path.isdir(body["dir"])


# -- env overrides are surfaced, not hidden (Bugbot #283 review, D149) ---------


def test_calls_effective_state_matches_the_stored_prefs_when_unforced(tmp_path, monkeypatch):
    """The common case: nothing forced, so `effective_*` echoes the stored prefs
    and `*_forced_by` is null. Asserted so a future change can't quietly make
    the effective pair diverge from the writer when no override is present."""
    monkeypatch.delenv("FUSED_RENDER_CALLS", raising=False)
    monkeypatch.delenv("FUSED_RENDER_CALLS_RETENTION_DAYS", raising=False)
    # `calls._prefs_cache` is a module-global with a TTL, so deleting the env vars
    # above is not enough: a warm entry a test earlier in this xdist worker left
    # behind (populated WHILE an override was set — and `store`'s monkeypatched
    # reset restores the pre-test value on teardown, so it can even be
    # resurrected) answers here from the old verdict and `effective_enabled`
    # diverges from the stored pref. The sibling test below already invalidates
    # for exactly this reason; this one did not, which made it fail only on
    # whichever worker happened to schedule a calls test before it. Found while
    # merging — it is an order-dependent flake in the suite, not a merge defect.
    from fused_render import calls as call_log
    call_log.invalidate_prefs_cache()
    client, _ = _client(tmp_path, monkeypatch)

    calls = client.get("/api/prefs").json()["calls"]
    assert calls["effective_enabled"] == calls["enabled"]
    assert calls["effective_retention_days"] == calls["retention_days"]
    assert calls["enabled_forced_by"] is None
    assert calls["retention_forced_by"] is None


def test_calls_env_overrides_are_reported_against_the_stored_prefs(tmp_path, monkeypatch):
    """The bug: the page showed capture on and 90-day retention while the
    process had capture off and a 1-day window.

    Both halves are asserted — the stored prefs still say what the user chose
    (a PUT must round-trip, and the choice applies once the var is removed),
    and `effective_*` says what is actually happening.
    """
    from fused_render import calls as call_log

    client, _ = _client(tmp_path, monkeypatch)
    client.put("/api/prefs", json={"calls_enabled": True}, headers=FUSED)
    client.put("/api/prefs", json={"calls_retention_days": 90}, headers=FUSED)

    monkeypatch.setenv("FUSED_RENDER_CALLS", "0")
    monkeypatch.setenv("FUSED_RENDER_CALLS_RETENTION_DAYS", "1")
    call_log.invalidate_prefs_cache()

    calls = client.get("/api/prefs").json()["calls"]
    assert calls["enabled"] is True and calls["retention_days"] == 90, "the stored choice stands"
    assert calls["effective_enabled"] is False
    assert calls["effective_retention_days"] == 1
    assert calls["enabled_forced_by"] == "0"
    assert calls["retention_forced_by"] == "1"


def test_calls_effective_state_comes_from_the_writers_own_resolvers(tmp_path, monkeypatch):
    """Pins the effective pair to `calls.enabled()`/`calls.retention_days()` —
    the functions the writer itself calls — rather than to a second copy of the
    precedence rule in the prefs layer, which is how the two would drift.

    The env var here is deliberately a spelling only the real resolver accepts
    (`enabled()` treats any non-false-ish value as on, so "off" is off but
    "anything" is on); a reimplementation checking `== "0"` would disagree.
    """
    from fused_render import calls as call_log

    client, _ = _client(tmp_path, monkeypatch)
    for raw in ("off", "no", "false", "0"):
        monkeypatch.setenv("FUSED_RENDER_CALLS", raw)
        call_log.invalidate_prefs_cache()
        body = client.get("/api/prefs").json()["calls"]
        assert body["effective_enabled"] is call_log.enabled(), raw
        assert body["effective_enabled"] is False, raw

    monkeypatch.setenv("FUSED_RENDER_CALLS", "1")
    call_log.invalidate_prefs_cache()
    body = client.get("/api/prefs").json()["calls"]
    assert body["effective_enabled"] is call_log.enabled() is True


def test_calls_params_mode_gets_no_forced_by_pair(tmp_path, monkeypatch):
    """Only capture and retention have env overrides. The param mode gets no
    pair rather than an always-null one that would imply an override exists."""
    client, _ = _client(tmp_path, monkeypatch)
    calls = client.get("/api/prefs").json()["calls"]

    assert "params" in calls
    assert "params_forced_by" not in calls
    assert "effective_params" not in calls


# -- forced_by means "in force", not "set" (Bugbot #283 review, D150) ----------


def test_retention_forced_by_is_null_when_the_env_value_is_not_honoured(tmp_path, monkeypatch):
    """The bug: any *set* FUSED_RENDER_CALLS_RETENTION_DAYS was reported as
    forcing, but `retention_days()` honours only a non-empty integer.

    An empty or non-numeric value left the writer on the stored pref while the
    page disabled the retention control and blamed the variable — a control the
    user then could not change from the page, and a variable whose value was
    never in force. `forced_by` must answer "is this in force", not "is this
    set", so each spelling below reports null and the stored window stands.
    """
    from fused_render import calls as call_log

    client, _ = _client(tmp_path, monkeypatch)
    client.put("/api/prefs", json={"calls_retention_days": 30}, headers=FUSED)

    for raw in ("", "abc", "-", "3.5", "  "):
        monkeypatch.setenv("FUSED_RENDER_CALLS_RETENTION_DAYS", raw)
        call_log.invalidate_prefs_cache()
        calls = client.get("/api/prefs").json()["calls"]
        assert calls["retention_forced_by"] is None, raw
        assert calls["effective_retention_days"] == call_log.retention_days() == 30, raw


def test_retention_forced_by_is_reported_when_the_env_value_wins(tmp_path, monkeypatch):
    """The other side of the same rule: a value the resolver does honour — `0`
    included, which is a real override (it disables age pruning) and must not be
    mistaken for the falsy empty string — is reported and does lock the UI."""
    from fused_render import calls as call_log

    client, _ = _client(tmp_path, monkeypatch)
    client.put("/api/prefs", json={"calls_retention_days": 30}, headers=FUSED)

    for raw, expected in (("7", 7), ("0", 0), ("-5", 0)):
        monkeypatch.setenv("FUSED_RENDER_CALLS_RETENTION_DAYS", raw)
        call_log.invalidate_prefs_cache()
        calls = client.get("/api/prefs").json()["calls"]
        assert calls["retention_forced_by"] == raw
        assert calls["effective_retention_days"] == call_log.retention_days() == expected
        assert calls["retention_days"] == 30, "the stored choice stands"


def test_forced_by_flags_track_the_writers_override_resolvers(tmp_path, monkeypatch):
    """Pins both `*_forced_by` flags to `calls.*_override()` — the same
    ask-the-writer discipline the `effective_*` values follow (D149).

    Presence and force coincide for capture (every set value decides something)
    but not for retention, so a presence check would look right on one control
    and be wrong on the other. Asserting against the resolvers keeps the two in
    step whichever way a future rule change moves.
    """
    from fused_render import calls as call_log

    client, _ = _client(tmp_path, monkeypatch)
    for capture, retention in (("0", "7"), ("", "abc"), ("1", ""), ("no", "0")):
        monkeypatch.setenv("FUSED_RENDER_CALLS", capture)
        monkeypatch.setenv("FUSED_RENDER_CALLS_RETENTION_DAYS", retention)
        call_log.invalidate_prefs_cache()
        calls = client.get("/api/prefs").json()["calls"]

        expected_capture = capture if call_log.enabled_override() is not None else None
        expected_retention = retention if call_log.retention_days_override() is not None else None
        assert calls["enabled_forced_by"] == expected_capture, (capture, retention)
        assert calls["retention_forced_by"] == expected_retention, (capture, retention)


# -- the AI idle-unload window (AI-13) ------------------------------------------
#
# `ai_idle_unload_minutes` in the shape of `calls_retention_days` — a stored
# int, a range, an env override that mirrors `_calls_effective()`'s two
# questions ("is it set" vs "is it in force"). No cache to invalidate here:
# unlike calls.py, prefs.py's own reads carry no TTL.


def test_ai_idle_unload_minutes_defaults_to_five(tmp_path, monkeypatch):
    client, _ = _client(tmp_path, monkeypatch)
    ai_idle = client.get("/api/prefs").json()["ai_idle"]
    assert ai_idle["minutes"] == 5
    assert ai_idle["effective_minutes"] == 5
    assert ai_idle["forced_by"] is None


def test_ai_idle_unload_minutes_zero_means_never(tmp_path, monkeypatch):
    client, _ = _client(tmp_path, monkeypatch)
    body = client.put("/api/prefs", json={"ai_idle_unload_minutes": 0}, headers=FUSED).json()
    assert body["ai_idle"]["minutes"] == 0
    assert body["ai_idle"]["effective_minutes"] == 0


def test_ai_idle_unload_minutes_round_trips(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    body = client.put("/api/prefs", json={"ai_idle_unload_minutes": 45}, headers=FUSED).json()
    assert body["ai_idle"]["minutes"] == 45
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["ai_idle_unload_minutes"] == 45


def test_put_rejects_an_out_of_range_or_non_int_ai_idle_minutes(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    for bad in (-1, 1441, 5.5, "10", True):
        resp = client.put("/api/prefs", json={"ai_idle_unload_minutes": bad}, headers=FUSED)
        assert resp.status_code == 400, bad
    assert not (home / "prefs.json").exists()


def test_a_hand_edited_out_of_range_ai_idle_minutes_falls_back_to_the_default(
    tmp_path, monkeypatch
):
    client, home = _client(tmp_path, monkeypatch)
    home.mkdir(parents=True)
    (home / "prefs.json").write_text(json.dumps({"ai_idle_unload_minutes": 99999}))
    assert client.get("/api/prefs").json()["ai_idle"]["minutes"] == 5

    (home / "prefs.json").write_text(json.dumps({"ai_idle_unload_minutes": "soon"}))
    assert client.get("/api/prefs").json()["ai_idle"]["minutes"] == 5


def test_ai_idle_env_override_wins_but_leaves_the_stored_value_intact(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    client.put("/api/prefs", json={"ai_idle_unload_minutes": 30}, headers=FUSED)

    monkeypatch.setenv("FUSED_RENDER_AI_IDLE_MINUTES", "2")
    ai_idle = client.get("/api/prefs").json()["ai_idle"]
    assert ai_idle["minutes"] == 30, "the stored choice stands"
    assert ai_idle["effective_minutes"] == 2
    assert ai_idle["forced_by"] == "2"

    # An unhonoured spelling reports no force and leaves the stored pref deciding.
    monkeypatch.setenv("FUSED_RENDER_AI_IDLE_MINUTES", "not-a-number")
    ai_idle = client.get("/api/prefs").json()["ai_idle"]
    assert ai_idle["effective_minutes"] == 30
    assert ai_idle["forced_by"] is None


def test_the_no_known_preference_message_names_ai_idle_unload_minutes(tmp_path, monkeypatch):
    client, _ = _client(tmp_path, monkeypatch)
    resp = client.put("/api/prefs", json={"nope": 1}, headers=FUSED)
    assert resp.status_code == 400
    assert "ai_idle_unload_minutes" in resp.json()["error"]


# -- the inference engine preference (D302) -------------------------------------
#
# Driven through the ENDPOINT, because what is under test here is the STORE: what
# a PUT accepts, what it refuses, what a GET reports back, and what a stored
# value does to a resident model. WHICH runner a preference resolves to, and what
# happens to one this machine cannot honour, is `tests/test_ai_runtime.py`'s.


def test_the_engines_payload_starts_at_auto_for_every_capability(tmp_path, monkeypatch):
    """The default is "the registry decides", which is exactly today's
    behaviour — the feature has to be invisible until somebody uses it."""
    from fused_render.ai import registry

    client, _ = _client(tmp_path, monkeypatch)
    engines = client.get("/api/prefs").json()["engines"]

    assert engines["auto"] == "auto"
    rows = {row["capability"]: row for row in engines["capabilities"]}
    assert set(rows) == set(registry.capabilities())
    assert all(row["selected"] == "auto" for row in rows.values())
    # Every capability carries its own choices, each with the availability
    # reason a disabled control shows — the page writes none of this copy.
    for row in rows.values():
        assert row["choices"], row
        assert all("available" in choice for choice in row["choices"])


def test_the_auto_literal_agrees_with_the_registrys():
    """Spelled in both modules rather than imported (prefs is on `calls.py`'s
    hot path and must not drag the AI registry in behind it). A drift would read
    as a preference for a runner named "auto" and be dropped as unknown."""
    from fused_render.ai import registry

    assert prefs_mod.AUTO_ENGINE == registry.AUTO


def test_an_engine_choice_round_trips_and_persists(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    body = client.put(
        "/api/prefs",
        json={"engines": {"automatic-speech-recognition": "faster-whisper"}},
        headers=FUSED).json()

    rows = {row["capability"]: row for row in body["engines"]["capabilities"]}
    assert rows["automatic-speech-recognition"]["selected"] == "faster-whisper"
    stored = json.loads((home / "prefs.json").read_text())
    assert stored["engines"] == {"automatic-speech-recognition": "faster-whisper"}
    # The PUT's reply is the new state, so the page re-renders from it rather
    # than re-fetching — the two must be the same answer.
    assert (client.get("/api/prefs").json()["engines"]["capabilities"]
            == body["engines"]["capabilities"])


def test_setting_one_capabilitys_engine_leaves_the_others_alone(tmp_path, monkeypatch):
    """The partial-update rule this handler follows everywhere else, applied one
    level down: the page changes one capability and must not have to echo the
    rest, or two open tabs would each undo the other."""
    client, home = _client(tmp_path, monkeypatch)
    client.put("/api/prefs", json={"engines": {"text-generation": "llamacpp-text"}},
               headers=FUSED)
    client.put("/api/prefs",
               json={"engines": {"automatic-speech-recognition": "mlx-whisper"}},
               headers=FUSED)

    stored = json.loads((home / "prefs.json").read_text())
    assert stored["engines"] == {"text-generation": "llamacpp-text",
                                 "automatic-speech-recognition": "mlx-whisper"}


def test_a_prefs_file_naming_a_WITHDRAWN_engine_still_serves_the_capability(
        tmp_path, monkeypatch):
    """A prefs.json holding `transformers-text` after D416 removed it.

    Written to disk directly rather than through the endpoint, because the
    endpoint would now REFUSE it (`_valid_engine_choice` rejects an unknown
    code) — which is correct for a write and says nothing about the file that is
    already there. That file is how this actually reaches a user: the three
    `transformers-text*` codes were offered in the picker and stored by people
    who chose them, and prefs.json travels — synced, copied between machines,
    restored from a backup — so an upgrade is not the only route.

    What is asserted is that the READ path degrades rather than breaking: the
    value comes back verbatim (never silently rewritten, so the user can see and
    undo it), and `/api/prefs` still reports a live effective engine with a
    reason. `registry.resolve()` is where that happens and
    `test_a_removed_engine_code_in_prefs_degrades_to_the_ordering` pins it at
    that level; this is the end-to-end half, over a real file.

    **The platform is PINNED, and on this branch that is load-bearing rather
    than tidiness.** "A live effective engine" is not true everywhere any more:
    since D416 the only local text engines are `mlx-text` (Apple Silicon) and
    `llamacpp-text` (whose wheel index publishes no macOS x86_64 build and only
    three Linux architectures), so `effective is None` is the CORRECT answer on
    Intel macOS and a Linux machine outside x86_64/aarch64/riscv64 — and this
    test would fail there on right behaviour.
    Linux/x86_64 is the same pin its registry-level sibling uses, and for the
    same reason. What is under test here is the DEGRADATION, not the coverage;
    the coverage invariant is
    `test_ai_runtime.test_every_shipped_platform_keeps_a_local_text_engine`.

    Accelerators forced off (`force_no_accelerators`) so `effective` is the
    fallthrough `llamacpp-text` regardless of whether the machine running the
    suite has a real Vulkan GPU — the degradation this test pins is about the
    ORDERING taking over, not about which row the ordering lands on.
    """
    monkeypatch.setattr(ai_registry.platform, "system", lambda: "Linux")
    monkeypatch.setattr(ai_registry.platform, "machine", lambda: "x86_64")
    force_no_accelerators(monkeypatch, tmp_path)
    client, home = _client(tmp_path, monkeypatch)
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(
        json.dumps({"engines": {"text-generation": "transformers-text"}}))

    body = client.get("/api/prefs").json()
    row = next(r for r in body["engines"]["capabilities"]
               if r["capability"] == "text-generation")
    assert row["selected"] == "transformers-text"
    assert row["effective"] == "llamacpp-text"
    assert "not a runner this build knows" in row["ignoredReason"]
    # The stranded value is absent from `choices`, which is what sends the page
    # down `engines.strandedSelection` — asserted here so the frontend fixture
    # in `engines.test.ts` cannot drift away from what the server really sends.
    assert "transformers-text" not in {c["code"] for c in row["choices"]}
    # …and the file is untouched by having been read.
    assert json.loads((home / "prefs.json").read_text())["engines"] == {
        "text-generation": "transformers-text"}


def test_a_prefs_file_naming_ANOTHER_capabilitys_engine_degrades_the_same_way(
        tmp_path, monkeypatch):
    """The second value that strands the Engines picker, and it is not withdrawn.

    `resolve()` documents this branch separately from the unknown-code one — "the
    runner does not serve this capability (a stale prefs.json, or one
    hand-edited)" — and `_valid_engine_choice` refuses it on write while saying
    nothing about a file already on disk, exactly as with a withdrawn code. So it
    reaches the page the same way and, because `describe_engines` filters
    `choices` by capability, it goes missing from the list the same way too.

    It is pinned here because the two are NOT interchangeable to a reader:
    `mlx-whisper` is registered and, on a Mac, available — so copy claiming the
    stored engine is gone or unavailable would be false of this row. That is the
    overclaim `AiModelsEngines.tsx` was carrying, and this is the server-side
    half of its fix; `engines.test.ts` covers the rendering half.

    Accelerators forced off (`force_no_accelerators`), same reason as this
    test's `transformers-text` sibling above: `effective` must be the CPU
    fallthrough regardless of the suite's own host hardware.
    """
    monkeypatch.setattr(ai_registry.platform, "system", lambda: "Linux")
    monkeypatch.setattr(ai_registry.platform, "machine", lambda: "x86_64")
    force_no_accelerators(monkeypatch, tmp_path)
    client, home = _client(tmp_path, monkeypatch)
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(
        json.dumps({"engines": {"text-generation": "mlx-whisper"}}))

    # The premise: a code this build DOES know, just not for this capability.
    assert ai_registry.by_code("mlx-whisper") is not None

    body = client.get("/api/prefs").json()
    row = next(r for r in body["engines"]["capabilities"]
               if r["capability"] == "text-generation")
    assert row["selected"] == "mlx-whisper"
    assert row["effective"] == "llamacpp-text"
    assert "does not do text-generation" in row["ignoredReason"]
    assert "mlx-whisper" not in {c["code"] for c in row["choices"]}


def test_a_prefs_file_naming_a_WITHDRAWN_EMBEDDING_engine_falls_back_to_the_ordering(
        tmp_path, monkeypatch):
    """A prefs.json holding `transformers-embed` after the ONNX swap removed it.

    The sibling of the `transformers-text` case above, and it needs its own test
    for the reason that one gives about how a stranded value actually reaches a
    user: the three `transformers-embed*` codes were offered in this very picker
    and stored by people who chose them, and prefs.json travels — synced, copied
    between machines, restored from a backup — so an upgrade is not the only
    route.

    **A CLEAN BREAK, and that is the decision this pins.** There is no aliasing
    of the old code onto `onnx-embed`, even though the two engines serve the same
    capability and produce vectors in the same space: a preference is a record of
    what somebody chose, and silently rewriting it to a different engine would
    make the picker lie about its own state. So the value comes back verbatim
    (visible, and undoable), `effective` is whatever the ORDERING resolves, and
    `ignoredReason` says the code is unknown — which is true, and is what sends
    the page down `engines.strandedSelection`.

    Platform PINNED for the same reason its text sibling pins it: what is under
    test is the degradation, not the coverage.

    Accelerators forced off (`force_no_accelerators`): `onnx-embed` is the
    fallthrough this test pins, and `onnx-embed-cuda`/`-rocm` read the real
    `/dev/nvidia*`/`/dev/kfd` on whatever machine runs the suite.
    """
    monkeypatch.setattr(ai_registry.platform, "system", lambda: "Linux")
    monkeypatch.setattr(ai_registry.platform, "machine", lambda: "x86_64")
    force_no_accelerators(monkeypatch, tmp_path)
    client, home = _client(tmp_path, monkeypatch)
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(
        json.dumps({"engines": {"embeddings": "transformers-embed"}}))

    # The premise: this build really has never heard of the code.
    assert ai_registry.by_code("transformers-embed") is None

    body = client.get("/api/prefs").json()
    row = next(r for r in body["engines"]["capabilities"]
               if r["capability"] == "embeddings")
    assert row["selected"] == "transformers-embed"
    assert row["effective"] == "onnx-embed"
    assert "not a runner this build knows" in row["ignoredReason"]
    assert "transformers-embed" not in {c["code"] for c in row["choices"]}
    # …and the file is untouched by having been read, so the user can see the
    # stale value and change it rather than having it rewritten under them.
    assert json.loads((home / "prefs.json").read_text())["engines"] == {
        "embeddings": "transformers-embed"}


def test_the_accelerated_embedding_codes_are_stranded_the_same_way(
        tmp_path, monkeypatch):
    """All three went together, so all three have to degrade together — a fix
    that special-cased the CPU code would leave the two rows nobody thinks about
    raising instead of falling back.

    Accelerators forced off (`force_no_accelerators`), for the same reason as
    this test's siblings above: the fallthrough asserted (`onnx-embed`) must
    not depend on the suite's own host hardware.
    """
    monkeypatch.setattr(ai_registry.platform, "system", lambda: "Linux")
    monkeypatch.setattr(ai_registry.platform, "machine", lambda: "x86_64")
    force_no_accelerators(monkeypatch, tmp_path)
    for code in ("transformers-embed-cuda", "transformers-embed-rocm"):
        client, home = _client(tmp_path / code, monkeypatch)
        home.mkdir(parents=True, exist_ok=True)
        (home / "prefs.json").write_text(
            json.dumps({"engines": {"embeddings": code}}))
        row = next(r for r in client.get("/api/prefs").json()["engines"]["capabilities"]
                   if r["capability"] == "embeddings")
        assert row["selected"] == code
        assert row["effective"] == "onnx-embed"


def test_auto_is_a_value_you_can_write_BACK(tmp_path, monkeypatch):
    """Undo has to be reachable. "Auto" is a choice the control offers, so it
    has to be a choice the endpoint accepts — not merely the absence of a key,
    which the page has no way to send."""
    client, _ = _client(tmp_path, monkeypatch)
    client.put("/api/prefs",
               json={"engines": {"automatic-speech-recognition": "mlx-whisper"}},
               headers=FUSED)
    body = client.put("/api/prefs",
                      json={"engines": {"automatic-speech-recognition": "auto"}},
                      headers=FUSED).json()
    rows = {row["capability"]: row for row in body["engines"]["capabilities"]}
    assert rows["automatic-speech-recognition"]["selected"] == "auto"


def test_a_preference_this_MACHINE_cannot_honour_is_still_stored(tmp_path, monkeypatch):
    """Legal is a weaker claim than usable, deliberately.

    A user with a Mac and a Linux box shares one prefs.json through a synced
    home directory. Refusing to STORE a choice the current machine cannot run
    would make the file un-shareable, and rewriting it on read would make the
    choice un-restorable. The resolution is what drops it, per machine, with the
    reason shown — so this asserts the trio: stored as chosen, not in force, and
    said out loud.
    """
    from fused_render.ai import registry

    monkeypatch.setattr(registry.platform, "system", lambda: "Linux")
    monkeypatch.setattr(registry.platform, "machine", lambda: "x86_64")
    client, _ = _client(tmp_path, monkeypatch)

    body = client.put(
        "/api/prefs",
        json={"engines": {"automatic-speech-recognition": "mlx-whisper"}},
        headers=FUSED).json()
    speech = {row["capability"]: row
              for row in body["engines"]["capabilities"]}["automatic-speech-recognition"]
    assert speech["selected"] == "mlx-whisper"
    assert speech["effective"] == "faster-whisper"
    assert "Apple Silicon" in speech["ignoredReason"]


def test_a_MEANINGLESS_engine_choice_is_refused(tmp_path, monkeypatch):
    """What can never be honoured on ANY machine is refused at the door: an
    unknown capability, an unknown runner, or a runner paired with a capability
    it does not serve. Those are not choices with a story to tell — there is
    nothing for a page to explain about them, and nothing a different machine
    would make true."""
    client, home = _client(tmp_path, monkeypatch)
    for payload in ({"automatic-speech-recognition": "whisper-9000"},
                    {"speech-to-text": "faster-whisper"},
                    {"text-generation": "faster-whisper"},
                    {"automatic-speech-recognition": 7},
                    "faster-whisper"):
        response = client.put("/api/prefs", json={"engines": payload}, headers=FUSED)
        assert response.status_code == 400, payload
    assert not (home / "prefs.json").exists(), "a refused PUT wrote nothing"


def test_changing_an_engine_EVICTS_the_resident_model_for_that_capability(
        tmp_path, monkeypatch):
    """One capability holds one resident model, and it belongs to the backend
    that loaded it — a Whisper model resident in the CTranslate2 worker is not
    usable by the MLX one. Left alone it would hold gigabytes for a runner
    nothing routes to again, show as that capability's resident model, and have
    the next transcription start a second worker beside it."""
    from fused_render.ai import registry, supervisor

    monkeypatch.setattr(registry.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(registry.platform, "machine", lambda: "arm64")
    client, _ = _client(tmp_path, monkeypatch)

    stopped = []
    monkeypatch.setattr(supervisor, "_terminate", lambda worker: stopped.append(worker))
    worker = supervisor.Worker(model="mlx-community/whisper-large-v3-turbo",
                               capability=registry.SPEECH_TO_TEXT,
                               runner_code="mlx-whisper", state="ready")
    supervisor._workers[registry.SPEECH_TO_TEXT] = worker
    try:
        body = client.put(
            "/api/prefs",
            json={"engines": {"automatic-speech-recognition": "faster-whisper"}},
            headers=FUSED).json()
        assert [w.model for w in stopped] == [worker.model]
        assert registry.SPEECH_TO_TEXT not in supervisor._workers
        # …and the reply SAYS which, because the page claims an unload happened
        # and has no other way to know whether one did.
        assert body["engines"]["unloaded"] == [worker.model]
    finally:
        supervisor.reset()


def test_a_switch_that_unloaded_NOTHING_reports_an_empty_list(tmp_path, monkeypatch):
    """The common case, and the one the page used to lie about: nothing is
    resident until a first transcription, so a fresh app switching engines
    evicts nothing at all. An empty list is a different answer from an absent
    key — it is the server saying it looked."""
    from fused_render.ai import registry

    monkeypatch.setattr(registry.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(registry.platform, "machine", lambda: "arm64")
    client, _ = _client(tmp_path, monkeypatch)

    body = client.put(
        "/api/prefs",
        json={"engines": {"automatic-speech-recognition": "faster-whisper"}},
        headers=FUSED).json()

    assert body["engines"]["unloaded"] == []


def test_only_an_ENGINE_put_reports_unloads(tmp_path, monkeypatch):
    """A GET, and a PUT about something else, describe state; `unloaded` is a
    record of what THIS request did. Reporting `[]` on a read would invite the
    page to render "nothing was unloaded" about a request that never could."""
    client, _ = _client(tmp_path, monkeypatch)

    assert "unloaded" not in client.get("/api/prefs").json()["engines"]
    body = client.put("/api/prefs", json={"reader_enabled": True}, headers=FUSED).json()
    assert "unloaded" not in body["engines"]


def test_a_resident_model_the_switch_does_not_affect_is_LEFT_ALONE(
        tmp_path, monkeypatch):
    """Eviction is a reconciliation, not a blanket unload: changing the speech
    engine must not throw away the chat model somebody is mid-conversation
    with."""
    from fused_render.ai import registry, supervisor

    monkeypatch.setattr(registry.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(registry.platform, "machine", lambda: "arm64")
    client, _ = _client(tmp_path, monkeypatch)

    stopped = []
    monkeypatch.setattr(supervisor, "_terminate", lambda worker: stopped.append(worker))
    text = supervisor.Worker(model="mlx-community/Qwen3-8B-4bit",
                             capability=registry.TEXT_GENERATION,
                             runner_code="mlx-text", state="ready")
    supervisor._workers[registry.TEXT_GENERATION] = text
    try:
        client.put("/api/prefs",
                   json={"engines": {"automatic-speech-recognition": "faster-whisper"}},
                   headers=FUSED)
        assert stopped == []
        assert supervisor._workers[registry.TEXT_GENERATION] is text
    finally:
        supervisor.reset()


# -- native chat flag (default ON since 2026-09-17) ----------------------------


# -- task side peek: always on since 2026-09-20 ------------------------------


def test_task_peek_is_always_on_and_ignores_a_stored_false(tmp_path, monkeypatch):
    # The switch is gone from Preferences. A prefs.json an older build wrote
    # with the peek OFF must not strand the reader on the navigate-away path.
    client, home = _client(tmp_path, monkeypatch)
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps({"task_peek_enabled": False}), encoding="utf-8")
    assert client.get("/api/prefs").json()["task_peek"]["enabled"] is True
    assert prefs_mod.task_peek_enabled() is True


def test_put_no_longer_accepts_the_removed_task_switches(tmp_path, monkeypatch):
    # `task_peek_enabled` and `task_card_last_message` were both Preferences
    # switches until 2026-09-20; a PUT naming only one of them is a PUT naming
    # no known preference, and the payload never grows a `task_cards` key.
    client, home = _client(tmp_path, monkeypatch)
    assert client.put(
        "/api/prefs", json={"task_peek_enabled": False}, headers=FUSED).status_code == 400
    assert client.put(
        "/api/prefs", json={"task_card_last_message": True}, headers=FUSED).status_code == 400
    assert not (home / "prefs.json").exists()
    assert "task_cards" not in client.get("/api/prefs").json()


def test_the_native_chat_switch_is_gone(tmp_path, monkeypatch):
    # `native_chat_enabled` (and its FUSED_RENDER_NATIVE_CHAT override) chose
    # between the React chat and the legacy iframe page until that page was
    # retired; with one chat there is nothing to choose, so the PUT names no
    # known preference and the env var decides nothing.
    monkeypatch.setenv("FUSED_RENDER_NATIVE_CHAT", "0")
    client, home = _client(tmp_path, monkeypatch)
    assert client.put(
        "/api/prefs", json={"native_chat_enabled": False}, headers=FUSED).status_code == 400
    assert not (home / "prefs.json").exists()
    assert "chat" not in client.get("/api/prefs").json()


# -- project (app page) task peek: always on -------------------------------------


def test_project_peek_is_always_on_and_the_put_no_longer_takes_it(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["task_peek"] == {"enabled": True, "project": True}
    # A stored value from the flagged build is ignored…
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps({"project_peek_enabled": False}), encoding="utf-8")
    assert client.get("/api/prefs").json()["task_peek"]["project"] is True
    assert prefs_mod.project_peek_enabled() is True
    # …and the key is no longer a preference the PUT knows.
    assert client.put(
        "/api/prefs", json={"project_peek_enabled": False}, headers=FUSED,
    ).status_code == 400


# -- task notify terminal sessions flag ----------------------------------------


def test_task_notify_terminal_sessions_defaults_off_and_toggles(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    # Default off: a plain interactive-terminal session raises no finished-task
    # notice until someone opts in — the reported bug was exactly the opposite
    # of this default.
    assert client.get("/api/prefs").json()["task_notify"]["terminal_sessions"] is False
    body = client.put(
        "/api/prefs", json={"task_notify_terminal_sessions": True}, headers=FUSED).json()
    assert body["task_notify"]["terminal_sessions"] is True
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["task_notify_terminal_sessions"] is True
    assert client.put(
        "/api/prefs", json={"task_notify_terminal_sessions": False}, headers=FUSED,
    ).json()["task_notify"]["terminal_sessions"] is False


def test_task_notify_terminal_sessions_junk_value_reads_as_off(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(
        json.dumps({"task_notify_terminal_sessions": "yes"}), encoding="utf-8")
    assert client.get("/api/prefs").json()["task_notify"]["terminal_sessions"] is False
    assert prefs_mod.notify_terminal_sessions_enabled() is False


def test_put_rejects_bad_task_notify_terminal_sessions(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    assert client.put(
        "/api/prefs", json={"task_notify_terminal_sessions": "yes"}, headers=FUSED,
    ).status_code == 400
    assert not (home / "prefs.json").exists()


# -- project queue (beta) flag -------------------------------------------------


def test_project_queue_defaults_off_and_toggles(tmp_path, monkeypatch):
    """Off is what makes the whole feature a no-op: with this unset a chat send
    spawns, run-now runs, and the scheduler holds per session exactly as it did
    before the queue existed."""
    client, home = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["queue"]["enabled"] is False
    body = client.put("/api/prefs", json={"project_queue_enabled": True},
                      headers=FUSED).json()
    assert body["queue"]["enabled"] is True
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["project_queue_enabled"] is True
    assert client.put("/api/prefs", json={"project_queue_enabled": False},
                      headers=FUSED).json()["queue"]["enabled"] is False


def test_project_queue_junk_value_reads_as_off(tmp_path, monkeypatch):
    """Same opt-in idiom as `canvases_enabled`: only a stored `true` is on, so a
    hand-edited or legacy prefs.json cannot quietly start serialising tasks.
    There is no env override to beat it either — see `project_queue_enabled`."""
    client, home = _client(tmp_path, monkeypatch)
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps({"project_queue_enabled": "yes"}),
                                     encoding="utf-8")
    assert client.get("/api/prefs").json()["queue"]["enabled"] is False
    assert prefs_mod.project_queue_enabled() is False


# -- chat recap flag ----------------------------------------------------------


def test_chat_recap_defaults_on_toggles_and_rejects_junk(tmp_path, monkeypatch):
    """Default ON: only a stored `false` is off; the PUT takes booleans only; the
    old `task_recap_titles_enabled` key is ignored."""
    client, home = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["chat_recap"] == {"enabled": True}
    assert prefs_mod.chat_recap_enabled() is True
    body = client.put("/api/prefs", json={"chat_recap_enabled": False},
                      headers=FUSED).json()
    assert body["chat_recap"]["enabled"] is False
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["chat_recap_enabled"] is False
    assert prefs_mod.chat_recap_enabled() is False
    bad = client.put("/api/prefs", json={"chat_recap_enabled": "yes"},
                     headers=FUSED)
    assert bad.status_code == 400
    assert "chat_recap_enabled" in bad.json()["error"]
    (home / "prefs.json").write_text(json.dumps({"chat_recap_enabled": 0}),
                                     encoding="utf-8")
    assert prefs_mod.chat_recap_enabled() is True
    (home / "prefs.json").write_text(
        json.dumps({"task_recap_titles_enabled": True}), encoding="utf-8")
    assert prefs_mod.chat_recap_enabled() is True
    (home / "prefs.json").write_text(
        json.dumps({"task_recap_titles_enabled": False}), encoding="utf-8")
    assert prefs_mod.chat_recap_enabled() is True


def test_breakout_defaults_off_toggles_and_rejects_junk(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["breakout"] == {"enabled": False}
    body = client.put("/api/prefs", json={"breakout_enabled": True},
                      headers=FUSED).json()
    assert body["breakout"]["enabled"] is True
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["breakout_enabled"] is True
    assert prefs_mod.breakout_enabled() is True
    bad = client.put("/api/prefs", json={"breakout_enabled": "yes"},
                     headers=FUSED)
    assert bad.status_code == 400
    assert "breakout_enabled" in bad.json()["error"]


def test_canvas_shot_slow_fallback_defaults_off_toggles_and_rejects_junk(tmp_path, monkeypatch):
    """The slow in-canvas screenshot fallback (Settings › Canvas screenshots):
    same opt-in idiom — only a stored `true` is on, the PUT takes booleans."""
    client, home = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["canvas_shot"] == {"slow_fallback": False}
    body = client.put("/api/prefs", json={"canvas_shot_slow_fallback_enabled": True},
                      headers=FUSED).json()
    assert body["canvas_shot"]["slow_fallback"] is True
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["canvas_shot_slow_fallback_enabled"] is True
    assert prefs_mod.canvas_shot_slow_fallback_enabled() is True
    bad = client.put("/api/prefs", json={"canvas_shot_slow_fallback_enabled": "yes"},
                     headers=FUSED)
    assert bad.status_code == 400
    assert "canvas_shot_slow_fallback_enabled" in bad.json()["error"]
    (home / "prefs.json").write_text(json.dumps({"canvas_shot_slow_fallback_enabled": 1}),
                                     encoding="utf-8")
    assert prefs_mod.canvas_shot_slow_fallback_enabled() is False


def test_rail_extras_defaults_off_toggles_and_rejects_junk(tmp_path, monkeypatch):
    """The rail's extras (mode doors, free pins): one
    switch, same opt-in idiom — only a stored `true` is on."""
    client, home = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["rail_extras"] == {"enabled": False}
    body = client.put("/api/prefs", json={"rail_extras_enabled": True},
                      headers=FUSED).json()
    assert body["rail_extras"]["enabled"] is True
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["rail_extras_enabled"] is True
    assert prefs_mod.rail_extras_enabled() is True
    bad = client.put("/api/prefs", json={"rail_extras_enabled": "yes"},
                     headers=FUSED)
    assert bad.status_code == 400
    assert "rail_extras_enabled" in bad.json()["error"]
    (home / "prefs.json").write_text(json.dumps({"rail_extras_enabled": 1}),
                                     encoding="utf-8")
    assert prefs_mod.rail_extras_enabled() is False


def test_s3_index_flag_defaults_off_toggles_and_needs_workbench(tmp_path, monkeypatch):
    """The "Fused Workbench S3 index" experimental flag: same opt-in idiom
    (only a stored `true` is on), GET reports it as stored, and the gate
    (`s3_index_enabled`) is it AND Fused Workbench. Turning on the second of
    the two starts the bucket sync; turning one on while the other is off
    starts nothing. The prefs router alone, on a bare app (no built shell)."""
    from fastapi import FastAPI
    from fused_render import remote_index

    home = tmp_path / "home"
    monkeypatch.setenv("FUSED_RENDER_HOME", str(home))
    app = FastAPI()
    app.include_router(prefs_mod.router)
    client = TestClient(app)
    started = []
    monkeypatch.setattr(remote_index, "start_background",
                        lambda reason: started.append(reason) or True)

    assert client.get("/api/prefs").json()["s3_index"] == {"enabled": False}
    assert prefs_mod.s3_index_enabled() is False
    body = client.put("/api/prefs", json={"s3_index_enabled": True}, headers=FUSED).json()
    assert body["s3_index"]["enabled"] is True
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["s3_index_enabled"] is True
    assert prefs_mod.s3_index_flag() is True
    # Workbench is still off: the feature is too, and nothing started.
    assert prefs_mod.s3_index_enabled() is False and started == []
    assert "Fused Workbench" in prefs_mod.s3_index_disabled_message()
    client.put("/api/prefs", json={"canvases_enabled": True}, headers=FUSED)
    assert prefs_mod.s3_index_enabled() is True and started == ["s3-index-enabled"]
    client.put("/api/prefs", json={"s3_index_enabled": False}, headers=FUSED)
    assert prefs_mod.s3_index_enabled() is False and len(started) == 1
    assert "S3 index" in prefs_mod.s3_index_disabled_message()
    client.put("/api/prefs", json={"s3_index_enabled": True}, headers=FUSED)
    assert prefs_mod.s3_index_enabled() is True and len(started) == 2
    bad = client.put("/api/prefs", json={"s3_index_enabled": "yes"}, headers=FUSED)
    assert bad.status_code == 400
    assert "s3_index_enabled" in bad.json()["error"]
    unknown = client.put("/api/prefs", json={"nope": 1}, headers=FUSED)
    assert unknown.status_code == 400 and "'s3_index_enabled'" in unknown.json()["error"]
    (home / "prefs.json").write_text(json.dumps({"canvases_enabled": True, "s3_index_enabled": 1}),
                                     encoding="utf-8")
    assert prefs_mod.s3_index_enabled() is False


def test_left_rail_peek_is_off_for_everybody(tmp_path, monkeypatch):
    """Left sidebar preview is turned off and hidden (owner, 2026-11-30): a
    stored `true` — left from when it was a switch — is ignored, and the
    payload says off. The PUT key is kept (still type-checked) but cannot
    turn it on."""
    client, home = _client(tmp_path, monkeypatch)
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps({"left_rail_peek_enabled": True}),
                                     encoding="utf-8")
    assert prefs_mod.left_rail_peek_enabled() is False
    assert client.get("/api/prefs").json()["left_rail_peek"] == {"enabled": False}
    body = client.put("/api/prefs", json={"left_rail_peek_enabled": True},
                      headers=FUSED).json()
    assert body["left_rail_peek"]["enabled"] is False
    bad = client.put("/api/prefs", json={"left_rail_peek_enabled": "yes"},
                     headers=FUSED)
    assert bad.status_code == 400
    assert "left_rail_peek_enabled" in bad.json()["error"]


def test_workspace_tabs_defaults_off_toggles_and_rejects_junk(tmp_path, monkeypatch):
    """Tabs and side panel (D1514): only a stored `true` is on, in /api/prefs
    and in /api/config (the shell reads it there, before its first render)."""
    client, home = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["workspace_tabs"] == {"enabled": False}
    assert client.get("/api/config").json()["workspace_tabs_enabled"] is False
    body = client.put("/api/prefs", json={"workspace_tabs_enabled": True},
                      headers=FUSED).json()
    assert body["workspace_tabs"]["enabled"] is True
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["workspace_tabs_enabled"] is True
    assert prefs_mod.workspace_tabs_enabled() is True
    assert client.get("/api/config").json()["workspace_tabs_enabled"] is True
    off = client.put("/api/prefs", json={"workspace_tabs_enabled": False},
                     headers=FUSED).json()
    assert off["workspace_tabs"]["enabled"] is False
    bad = client.put("/api/prefs", json={"workspace_tabs_enabled": "yes"},
                     headers=FUSED)
    assert bad.status_code == 400
    assert "workspace_tabs_enabled" in bad.json()["error"]
    (home / "prefs.json").write_text(json.dumps({"workspace_tabs_enabled": 1}),
                                     encoding="utf-8")
    assert prefs_mod.workspace_tabs_enabled() is False
    assert client.get("/api/config").json()["workspace_tabs_enabled"] is False


def test_rail_section_cap_defaults_off_toggles_and_rejects_junk(tmp_path, monkeypatch):
    """A workspace rail's three slots a section: same opt-in idiom — only a
    stored `true` is on — and /api/config carries it with the tabs flag."""
    client, home = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["rail_section_cap"] == {"enabled": False}
    body = client.put("/api/prefs", json={"rail_section_cap_enabled": True},
                      headers=FUSED).json()
    assert body["rail_section_cap"]["enabled"] is True
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["rail_section_cap_enabled"] is True
    assert prefs_mod.rail_section_cap_enabled() is True
    assert client.get("/api/config").json()["rail_section_cap_enabled"] is True
    bad = client.put("/api/prefs", json={"rail_section_cap_enabled": "yes"},
                     headers=FUSED)
    assert bad.status_code == 400
    assert "rail_section_cap_enabled" in bad.json()["error"]
    (home / "prefs.json").write_text(json.dumps({"rail_section_cap_enabled": 1}),
                                     encoding="utf-8")
    assert prefs_mod.rail_section_cap_enabled() is False


def test_retired_rail_extras_and_task_icons_switches_are_ignored(tmp_path, monkeypatch):
    """Task icons are always on, and the three rail switches folded into
    `rail_extras_enabled` (no migration): their old keys left in prefs.json
    are ignored — even `true` does not turn Rail extras on — the payload no
    longer names them, and a PUT of one alone names nothing known."""
    client, home = _client(tmp_path, monkeypatch)
    retired = {"rail_mode_doors_enabled": True, "rail_expand_enabled": True,
               "rail_free_pins_enabled": True, "task_icons_enabled": False}
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps(retired), encoding="utf-8")
    got = client.get("/api/prefs")
    assert got.status_code == 200
    for name in ("rail_mode_doors", "rail_expand", "rail_free_pins", "task_icons"):
        assert name not in got.json()
    assert got.json()["rail_extras"] == {"enabled": False}
    for key in retired:
        assert client.put("/api/prefs", json={key: True}, headers=FUSED).status_code == 400


def test_retired_rail_and_task_head_switches_are_ignored(tmp_path, monkeypatch):
    """The rail preview card, favourite chats and the unified task header are
    always on now: their old keys left in prefs.json are ignored, the payload
    no longer names them, and a PUT of one alone names nothing known."""
    client, home = _client(tmp_path, monkeypatch)
    retired = {"canvas_rail_peek_enabled": False, "canvas_rail_peek_trigger": "hover",
               "task_favourites_enabled": True, "task_head_unified_enabled": "junk"}
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(json.dumps(retired), encoding="utf-8")
    got = client.get("/api/prefs")
    assert got.status_code == 200
    for name in ("canvas_rail_peek", "task_favourites", "task_head_unified"):
        assert name not in got.json()
    for key in retired:
        assert client.put("/api/prefs", json={key: True}, headers=FUSED).status_code == 400


def test_task_summary_titles_defaults_off_toggles_and_rejects_junk(tmp_path, monkeypatch):
    """Same opt-in idiom as `project_queue_enabled`: only a stored `true` is on."""
    client, home = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["task_summary_titles"] == {"enabled": False}
    body = client.put("/api/prefs", json={"task_summary_titles_enabled": True},
                      headers=FUSED).json()
    assert body["task_summary_titles"]["enabled"] is True
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["task_summary_titles_enabled"] is True
    assert prefs_mod.task_summary_titles_enabled() is True
    bad = client.put("/api/prefs", json={"task_summary_titles_enabled": "yes"},
                     headers=FUSED)
    assert bad.status_code == 400
    assert "task_summary_titles_enabled" in bad.json()["error"]
    (home / "prefs.json").write_text(json.dumps({"task_summary_titles_enabled": 1}),
                                     encoding="utf-8")
    assert prefs_mod.task_summary_titles_enabled() is False


def test_task_summary_titles_solo_put_saves_and_turns_off(tmp_path, monkeypatch):
    """Regression: the handler set the pref but never marked the write changed,
    so a PUT carrying ONLY this key came back 400 "no known preference"."""
    client, _home = _client(tmp_path, monkeypatch)
    on = client.put("/api/prefs", json={"task_summary_titles_enabled": True}, headers=FUSED)
    assert on.status_code == 200
    assert client.get("/api/prefs").json()["task_summary_titles"] == {"enabled": True}
    off = client.put("/api/prefs", json={"task_summary_titles_enabled": False}, headers=FUSED)
    assert off.status_code == 200
    assert client.get("/api/prefs").json()["task_summary_titles"] == {"enabled": False}


def test_claude_strict_mcp_defaults_off_toggles_and_rejects_junk(tmp_path, monkeypatch):
    """Lean sessions are opt-in: only a stored `true` turns them on."""
    client, home = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["claude_strict_mcp"] == {"enabled": False}
    assert prefs_mod.claude_strict_mcp_enabled() is False
    body = client.put("/api/prefs", json={"claude_strict_mcp_enabled": True},
                      headers=FUSED).json()
    assert body["claude_strict_mcp"]["enabled"] is True
    stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
    assert stored["claude_strict_mcp_enabled"] is True
    assert prefs_mod.claude_strict_mcp_enabled() is True
    bad = client.put("/api/prefs", json={"claude_strict_mcp_enabled": "yes"},
                     headers=FUSED)
    assert bad.status_code == 400
    assert "claude_strict_mcp_enabled" in bad.json()["error"]
    (home / "prefs.json").write_text(json.dumps({"claude_strict_mcp_enabled": 1}),
                                     encoding="utf-8")
    assert prefs_mod.claude_strict_mcp_enabled() is False


def test_put_rejects_bad_project_queue_enabled(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    assert (
        client.put("/api/prefs", json={"project_queue_enabled": "yes"},
                   headers=FUSED).status_code
        == 400
    )
    assert not (home / "prefs.json").exists()


def test_auto_download_updates_defaults_off_and_toggles(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["update"]["auto_download"] is False
    body = client.put("/api/prefs", json={"auto_download_updates": True}, headers=FUSED).json()
    assert body["update"]["auto_download"] is True
    assert json.loads((home / "prefs.json").read_text(encoding="utf-8"))[
        "auto_download_updates"
    ] is True
    assert client.put("/api/prefs", json={"auto_download_updates": False}, headers=FUSED).json()[
        "update"
    ]["auto_download"] is False


def test_put_rejects_bad_auto_download_updates(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    assert client.put(
        "/api/prefs", json={"auto_download_updates": "yes"}, headers=FUSED
    ).status_code == 400
    assert not (home / "prefs.json").exists()


def test_low_impact_toggle_runs_the_owner_hook_after_the_write(tmp_path, monkeypatch):
    """`index_low_impact_enabled` flips the watcher ownership (server/
    index_owner.py) after prefs.json is written, with the stored value; other
    prefs never call it."""
    from fused_render.server import index_owner

    client, home = _client(tmp_path, monkeypatch)
    seen = []

    def hook(enabled):
        stored = json.loads((home / "prefs.json").read_text(encoding="utf-8"))
        seen.append((enabled, stored["index_low_impact_enabled"]))

    monkeypatch.setattr(index_owner, "on_flag_changed", hook)
    client.put("/api/prefs", json={"index_low_impact_enabled": True}, headers=FUSED)
    client.put("/api/prefs", json={"index_low_impact_enabled": False}, headers=FUSED)
    client.put("/api/prefs", json={"indexing_enabled": True}, headers=FUSED)
    assert seen == [(True, True), (False, False)]


def test_low_impact_toggle_on_a_test_app_starts_nothing(tmp_path, monkeypatch):
    """No lifespan ran, so no watcher and no waiter: the real hook is a no-op."""
    from fused_render.server import index_owner

    client, _home = _client(tmp_path, monkeypatch)
    assert client.put("/api/prefs", json={"index_low_impact_enabled": True},
                      headers=FUSED).status_code == 200
    assert not index_owner.waiter_running()
    client.put("/api/prefs", json={"index_low_impact_enabled": False}, headers=FUSED)


# -- dev runs default indexing OFF (2026-10-16) ----------------------------------

def test_a_dev_run_defaults_indexing_off_until_opted_in(tmp_path, monkeypatch):
    monkeypatch.delenv(prefs_mod.INDEXING_ENV, raising=False)
    client, home = _client(tmp_path, monkeypatch)
    monkeypatch.setenv("FUSED_RENDER_DEV", "1")
    assert prefs_mod.is_dev_run() is True
    # No stored preference: a dev.sh server does not index the home dir.
    assert client.get("/api/prefs").json()["indexing"]["enabled"] is False
    # Opting in through Preferences stores the key, which outranks the dev default.
    assert client.put("/api/prefs", json={"indexing_enabled": True}, headers=FUSED).json()[
        "indexing"
    ]["enabled"] is True
    assert client.get("/api/prefs").json()["indexing"]["enabled"] is True
    # And off stays off, dev or not.
    assert client.put("/api/prefs", json={"indexing_enabled": False}, headers=FUSED).json()[
        "indexing"
    ]["enabled"] is False


def test_a_packaged_run_is_unaffected_by_the_dev_default(tmp_path, monkeypatch):
    monkeypatch.delenv(prefs_mod.INDEXING_ENV, raising=False)
    monkeypatch.delenv("FUSED_RENDER_DEV", raising=False)
    client, _home = _client(tmp_path, monkeypatch)
    assert prefs_mod.is_dev_run() is False
    assert client.get("/api/prefs").json()["indexing"]["enabled"] is True


@pytest.mark.parametrize("raw,expect", [("1", True), ("yes", True), ("", True),
                                        ("0", False), ("off", False), ("False", False)])
def test_fused_render_indexing_env_overrides_both_the_pref_and_the_dev_default(
        tmp_path, monkeypatch, raw, expect):
    client, _home = _client(tmp_path, monkeypatch)
    monkeypatch.setenv("FUSED_RENDER_DEV", "1")
    monkeypatch.setenv(prefs_mod.INDEXING_ENV, raw)
    assert prefs_mod.indexing_override() is expect
    assert client.get("/api/prefs").json()["indexing"]["enabled"] is expect
    # A stored preference does not beat the process-level switch.
    client.put("/api/prefs", json={"indexing_enabled": not expect}, headers=FUSED)
    assert prefs_mod.indexing_enabled() is expect


# -- per-model engine pins (D1456) ----------------------------------------------
#
# The sibling of the per-capability preference above: `model_engines` maps a
# cached repo id to a runner code. Same store/validate/degrade rules; what a pin
# does to RESOLUTION is `tests/test_ai_runtime.py`'s.


def _fake_cache(monkeypatch, models):
    """`models`: {repo_id: capability}. Patches the two readers prefs uses."""
    from fused_render.ai import hub_cache

    def reading(repo_id):
        cap = models.get(repo_id)
        if cap is None:
            return hub_cache.CacheReading(False, None, None)
        return hub_cache.CacheReading(True, cap, None)

    monkeypatch.setattr(hub_cache, "cached_capability", reading)
    monkeypatch.setattr(
        hub_cache, "cached_models",
        lambda: [hub_cache.CachedModel(i, c, 1) for i, c in models.items()])


def test_a_model_engine_pin_round_trips_and_persists(tmp_path, monkeypatch):
    _fake_cache(monkeypatch, {"acme/chat": "text-generation"})
    client, home = _client(tmp_path, monkeypatch)
    body = client.put("/api/prefs",
                      json={"model_engines": {"acme/chat": "llamacpp-text"}},
                      headers=FUSED).json()

    rows = {m["id"]: m for m in body["engines"]["models"]}
    assert rows["acme/chat"]["selected"] == "llamacpp-text"
    assert rows["acme/chat"]["capability"] == "text-generation"
    assert json.loads((home / "prefs.json").read_text())["model_engines"] == {
        "acme/chat": "llamacpp-text"}
    # Per-capability engines are untouched by a model pin.
    assert "engines" not in json.loads((home / "prefs.json").read_text())


def test_a_model_pin_set_back_to_auto_is_removed(tmp_path, monkeypatch):
    _fake_cache(monkeypatch, {"acme/chat": "text-generation"})
    client, home = _client(tmp_path, monkeypatch)
    client.put("/api/prefs", json={"model_engines": {"acme/chat": "llamacpp-text"}},
               headers=FUSED)
    body = client.put("/api/prefs", json={"model_engines": {"acme/chat": "auto"}},
                      headers=FUSED).json()

    assert json.loads((home / "prefs.json").read_text())["model_engines"] == {}
    assert body["engines"]["models"][0]["selected"] == "auto"


def test_a_model_pin_for_an_uncached_or_mismatched_model_is_refused(tmp_path, monkeypatch):
    _fake_cache(monkeypatch, {"acme/chat": "text-generation"})
    client, home = _client(tmp_path, monkeypatch)

    gone = client.put("/api/prefs", json={"model_engines": {"acme/gone": "llamacpp-text"}},
                      headers=FUSED)
    assert gone.status_code == 400
    assert "not downloaded" in gone.json()["error"]

    wrong = client.put("/api/prefs", json={"model_engines": {"acme/chat": "mlx-whisper"}},
                       headers=FUSED)
    assert wrong.status_code == 400
    assert "does not serve" in wrong.json()["error"]

    notmap = client.put("/api/prefs", json={"model_engines": ["acme/chat"]}, headers=FUSED)
    assert notmap.status_code == 400
    assert not (home / "prefs.json").exists() or "model_engines" not in json.loads(
        (home / "prefs.json").read_text())


def test_a_model_pin_naming_a_withdrawn_engine_still_reports_with_a_reason(
        tmp_path, monkeypatch):
    """Written to disk directly (the endpoint would refuse it), like the
    per-capability sibling: the READ path degrades, never rewrites."""
    _fake_cache(monkeypatch, {"acme/chat": "text-generation"})
    client, home = _client(tmp_path, monkeypatch)
    home.mkdir(parents=True, exist_ok=True)
    (home / "prefs.json").write_text(
        json.dumps({"model_engines": {"acme/chat": "transformers-text"}}))

    row = client.get("/api/prefs").json()["engines"]["models"][0]
    assert row["selected"] == "transformers-text"
    assert "not a runner this build knows" in row["ignoredReason"]
    assert json.loads((home / "prefs.json").read_text())["model_engines"] == {
        "acme/chat": "transformers-text"}


def test_the_models_block_lists_every_cached_model_with_a_capability(tmp_path, monkeypatch):
    _fake_cache(monkeypatch, {"acme/chat": "text-generation", "acme/none": None})
    client, _ = _client(tmp_path, monkeypatch)
    rows = client.get("/api/prefs").json()["engines"]["models"]
    assert [r["id"] for r in rows] == ["acme/chat"]
    assert rows[0]["selected"] == "auto"
    assert rows[0]["choices"], "the same choices the capability row carries"
def test_claude_default_permission_defaults_auto_and_validates(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs").json()["claude_default_permission"] == "auto"
    assert prefs_mod.claude_default_permission() == "auto"
    body = client.put("/api/prefs", json={"claude_default_permission": "prompt"},
                      headers=FUSED).json()
    assert body["claude_default_permission"] == "prompt"
    assert prefs_mod.claude_default_permission() == "prompt"
    bad = client.put("/api/prefs", json={"claude_default_permission": "yolo"},
                     headers=FUSED)
    assert bad.status_code == 400
    assert "claude_default_permission" in bad.json()["error"]
    (home / "prefs.json").write_text(json.dumps({"claude_default_permission": 3}),
                                     encoding="utf-8")
    assert prefs_mod.claude_default_permission() == "auto"


# -- chromium_windows_enabled -------------------------------------------------------


def _chromium_fakes(monkeypatch, state="ready"):
    """`fused_render.chromium` with no engine on disk: a canned status."""
    from fused_render import chromium

    monkeypatch.setattr(chromium, "status", lambda *a, **k: {
        "state": state, "cef_version": "x" if state == "ready" else None, "path": "/p"})


def test_chromium_windows_defaults_on_and_unavailable_without_native_windows(tmp_path, monkeypatch):
    """Default on (D1415: the app ships the engine); `available` needs the
    native-window hook (the macOS app) AND a platform that can host CEF."""
    _chromium_fakes(monkeypatch)
    client, _ = _client(tmp_path, monkeypatch)
    body = client.get("/api/prefs").json()["chromium_windows"]
    assert body["enabled"] is True
    assert body["available"] is False
    assert body["engine"]["state"] == "ready"
    assert prefs_mod.chromium_windows_enabled() is True


def test_chromium_windows_available_only_with_hook_and_supported_platform(tmp_path, monkeypatch):
    from fused_render import window_policy

    _chromium_fakes(monkeypatch)
    client, _ = _client(tmp_path, monkeypatch)
    window_policy.native_hooks["apply"] = lambda on: None
    try:
        assert client.get("/api/prefs").json()["chromium_windows"]["available"] is True
        _chromium_fakes(monkeypatch, state="unsupported")
        assert client.get("/api/prefs").json()["chromium_windows"]["available"] is False
    finally:
        window_policy.native_hooks.clear()


def test_chromium_windows_enabled_put_saves(tmp_path, monkeypatch):
    _chromium_fakes(monkeypatch)
    client, home = _client(tmp_path, monkeypatch)
    body = client.put("/api/prefs", json={"chromium_windows_enabled": False}, headers=FUSED).json()
    assert body["chromium_windows"]["enabled"] is False
    assert json.loads((home / "prefs.json").read_text())["chromium_windows_enabled"] is False
    assert prefs_mod.chromium_windows_enabled() is False
    body = client.put("/api/prefs", json={"chromium_windows_enabled": True}, headers=FUSED).json()
    assert body["chromium_windows"]["enabled"] is True
    assert client.put("/api/prefs", json={"chromium_windows_enabled": "yes"}, headers=FUSED).status_code == 400


def test_chromium_engine_routes(tmp_path, monkeypatch):
    _chromium_fakes(monkeypatch)
    client, _ = _client(tmp_path, monkeypatch)
    assert client.get("/api/prefs/chromium").json()["engine"]["state"] == "ready"
    # the download-era routes are gone (D1415: nothing to install or remove)
    assert client.post("/api/prefs/chromium/install", headers=FUSED).status_code == 404
    assert client.post("/api/prefs/chromium/remove", headers=FUSED).status_code == 404
    # reopen needs the X-Fused header (D3) and a window host
    assert client.post("/api/prefs/chromium/reopen-windows").status_code == 403
    assert client.post("/api/prefs/chromium/reopen-windows", headers=FUSED).status_code == 409


# -- warm_run_enabled (SPEC PY-20) --------------------------------------------


def test_warm_run_defaults_on_toggles_and_reports_forced(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    monkeypatch.delenv("FUSED_RENDER_WARM_RUN", raising=False)
    monkeypatch.setattr(os, "name", "posix")
    assert client.get("/api/prefs").json()["warm_run"] == {"enabled": True, "forced": False}
    body = client.put("/api/prefs", json={"warm_run_enabled": False}, headers=FUSED).json()
    assert body["warm_run"]["enabled"] is False
    assert json.loads((home / "prefs.json").read_text(encoding="utf-8"))[
        "warm_run_enabled"] is False
    assert client.put("/api/prefs", json={"warm_run_enabled": True},
                      headers=FUSED).json()["warm_run"]["enabled"] is True


def test_put_rejects_bad_warm_run_enabled(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    resp = client.put("/api/prefs", json={"warm_run_enabled": "yes"}, headers=FUSED)
    assert resp.status_code == 400
    assert resp.json()["error"] == "'warm_run_enabled' must be a boolean"
    assert not (home / "prefs.json").exists()


def test_warm_run_env_beats_the_pref_and_windows_is_always_off(tmp_path, monkeypatch):
    client, home = _client(tmp_path, monkeypatch)
    monkeypatch.setattr(os, "name", "posix")
    client.put("/api/prefs", json={"warm_run_enabled": True}, headers=FUSED)
    monkeypatch.setenv("FUSED_RENDER_WARM_RUN", "0")
    assert prefs_mod.warm_run_enabled() is False
    assert client.get("/api/prefs").json()["warm_run"] == {"enabled": False, "forced": True}
    client.put("/api/prefs", json={"warm_run_enabled": False}, headers=FUSED)
    monkeypatch.setenv("FUSED_RENDER_WARM_RUN", "1")
    assert prefs_mod.warm_run_enabled() is True
    monkeypatch.setattr(os, "name", "nt")
    assert prefs_mod.warm_run_enabled() is False


# -- unavailable features --------------------------------------------------------


@pytest.fixture
def everything_present(monkeypatch):
    """Every probe says "available", so a test forces one feature missing."""
    from fused_render import _platform, extras, pty_session, update

    monkeypatch.setattr(extras, "available", lambda extra: True)
    monkeypatch.setattr(_platform, "IS_WINDOWS", False)
    monkeypatch.setattr(update, "manager", lambda: object())
    monkeypatch.setattr(prefs_mod, "_native_windows_state",
                        lambda: {"enabled": True, "available": True})
    monkeypatch.setattr(pty_session, "terminal_available", lambda: True)


def test_nothing_is_unavailable_when_everything_is_present(everything_present):
    assert prefs_mod._unavailable_features() == {}


@pytest.mark.parametrize("extra", ["index", "hf", "fused"])
def test_a_missing_extra_is_reported_with_its_install_line(everything_present,
                                                           monkeypatch, extra):
    from fused_render import extras

    monkeypatch.setattr(extras, "available", lambda e: e != extra)
    assert prefs_mod._unavailable_features() == {
        extra: f"Needs pip install 'fused-render[{extra}]'"}


def test_update_unavailable_off_windows_names_pip(everything_present, monkeypatch):
    from fused_render import update

    monkeypatch.setattr(update, "manager", lambda: None)
    monkeypatch.setattr(update, "supported", lambda: False)
    reason = prefs_mod._unavailable_features()["update"]
    assert "pip install -U fused-render" in reason


def test_update_unavailable_with_check_only_pypi_manager(everything_present,
                                                         monkeypatch):
    from fused_render import update
    from fused_render.update import pypi

    from fused_render.update import linux, mac

    inst = pypi.PyPIUpdateManager()
    monkeypatch.setattr(pypi, "_manager", inst)
    monkeypatch.setattr(mac, "manager", lambda: None)
    monkeypatch.setattr(linux, "manager", lambda: None)
    monkeypatch.setattr(update, "manager", lambda: pypi.manager())
    monkeypatch.setattr(update, "supported", lambda: False)
    assert update.manager() is inst
    reason = prefs_mod._unavailable_features()["update"]
    assert "pip install -U fused-render" in reason


def test_update_is_available_when_supported_but_not_started(everything_present,
                                                            monkeypatch):
    from fused_render import update

    monkeypatch.setattr(update, "manager", lambda: None)
    monkeypatch.setattr(update, "supported", lambda: True)
    assert "update" not in prefs_mod._unavailable_features()


def test_windows_reasons(everything_present, monkeypatch):
    from fused_render import _platform, update

    monkeypatch.setattr(_platform, "IS_WINDOWS", True)
    monkeypatch.setattr(update, "manager", lambda: None)
    monkeypatch.setattr(update, "supported", lambda: False)
    monkeypatch.setattr(prefs_mod, "_native_windows_state",
                        lambda: {"enabled": True, "available": False})
    out = prefs_mod._unavailable_features()
    assert out["update"] == "Not available on Windows"
    assert out["native_windows"] == "Not available on Windows"


def test_native_windows_off_a_desktop_app(everything_present, monkeypatch):
    monkeypatch.setattr(prefs_mod, "_native_windows_state",
                        lambda: {"enabled": True, "available": False})
    assert prefs_mod._unavailable_features() == {"native_windows": "Only in the desktop app"}


def test_terminal_unavailable_names_the_cli_extra(everything_present, monkeypatch):
    from fused_render import pty_session

    monkeypatch.setattr(pty_session, "terminal_available", lambda: False)
    assert prefs_mod._unavailable_features() == {
        "terminal": "Needs pip install 'fused-render[cli]'"}


def test_a_failing_probe_reports_nothing(everything_present, monkeypatch):
    from fused_render import extras

    def boom(extra):
        raise RuntimeError("probe broke")

    monkeypatch.setattr(extras, "available", boom)
    assert prefs_mod._unavailable_features() == {}


def test_prefs_response_carries_the_unavailable_map(tmp_path, monkeypatch,
                                                    everything_present):
    from fused_render import extras

    monkeypatch.setattr(extras, "available", lambda e: e != "index")
    client, _ = _client(tmp_path, monkeypatch)
    body = client.get("/api/prefs").json()
    assert body["unavailable"] == {"index": "Needs pip install 'fused-render[index]'"}


def test_update_supported_follows_start_rules(monkeypatch):
    from fused_render import update
    from fused_render.update import common, mac

    monkeypatch.setattr("sys.platform", "win32")
    assert update.supported() is False
    monkeypatch.setattr("sys.platform", "darwin")
    monkeypatch.setattr(common, "CRYPTO_AVAILABLE", True)
    monkeypatch.setattr(mac, "bundle_path", lambda: "/Applications/X.app")
    assert update.supported() is True
    monkeypatch.setattr(common, "CRYPTO_AVAILABLE", False)
    assert update.supported() is False
    monkeypatch.setattr(common, "CRYPTO_AVAILABLE", True)
    monkeypatch.setattr(mac, "bundle_path", lambda: None)
    monkeypatch.delenv("FUSED_RENDER_DEV_UPDATE_MANAGER", raising=False)
    from fused_render.update._manager import DEV_MANAGER_ENV
    monkeypatch.delenv(DEV_MANAGER_ENV, raising=False)
    assert update.supported() is False
    monkeypatch.setenv(DEV_MANAGER_ENV, "1")
    assert update.supported() is True
