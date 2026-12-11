"""claude_usage: the usage endpoint's answer in the chip's words, the
account line, and the cache that keeps the throttled endpoint asked rarely."""
import json

from fused_render import claude_usage


def test_normalize_reads_the_limits_list_with_cli_headings():
    out = claude_usage.normalize({
        "limits": [
            {"kind": "session", "percent": 21, "resets_at": "2026-12-11T15:50:00+00:00",
             "severity": "normal", "scope": None},
            {"kind": "weekly_all", "percent": 84, "resets_at": "2026-12-15T05:30:00Z"},
            {"kind": "weekly_scoped", "percent": 40,
             "scope": {"model": {"display_name": "Fable"}}},
            {"kind": "broken", "percent": None},
        ],
    })
    assert [l["label"] for l in out["limits"]] == [
        "Current session", "Current week (all models)", "Current week (Fable)"]
    assert out["limits"][0]["resets_at"] > 0
    assert out["limits"][2]["key"] == "weekly_scoped:Fable"
    assert out["spend"] is None


def test_normalize_falls_back_to_the_window_objects():
    out = claude_usage.normalize({
        "five_hour": {"utilization": 100.0, "resets_at": "2026-10-15T17:30:00+00:00"},
        "seven_day": {"utilization": 19.0, "resets_at": None},
    })
    assert [(l["key"], l["percent"]) for l in out["limits"]] == [
        ("session", 100.0), ("weekly_all", 19.0)]
    assert out["limits"][1]["resets_at"] is None


def test_spend_honours_a_zero_exponent():
    out = claude_usage.normalize({"spend": {
        "enabled": True,
        "used": {"amount_minor": 320, "currency": "JPY", "exponent": 0},
        "limit": {"amount_minor": 5000, "currency": "JPY", "exponent": 0},
    }})
    assert out["spend"] == {"used": 320.0, "limit": 5000.0, "currency": "JPY"}


def test_account_reads_claude_codes_own_record(tmp_path, monkeypatch):
    (tmp_path / ".claude.json").write_text(json.dumps({"oauthAccount": {
        "fullName": "Ada Lovelace", "displayName": "ada",
        "emailAddress": "ada@example.com", "organizationName": "Analytical"}}))
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path))
    assert claude_usage._account() == {
        "name": "Ada Lovelace", "email": "ada@example.com", "org": "Analytical"}


def test_one_read_serves_every_asker_until_the_hold_ends(monkeypatch):
    calls = []
    monkeypatch.setattr(claude_usage, "_credential", lambda: ("tok", None))
    monkeypatch.setattr(claude_usage, "_cred", (0.0, (None, None), 0.0))
    monkeypatch.setattr(claude_usage, "_cache", {})
    monkeypatch.setattr(claude_usage, "_backoff", {})
    monkeypatch.setattr(claude_usage, "_account", lambda: None)

    def fetch(token):
        calls.append(token)
        return {"limits": [{"kind": "session", "percent": 10}]}

    monkeypatch.setattr(claude_usage, "_fetch", fetch)
    first = claude_usage.usage()
    again = claude_usage.usage()
    forced = claude_usage.usage(force=True)  # inside the force floor: still held
    assert first["state"] == again["state"] == forced["state"] == "ok"
    assert len(calls) == 1


def test_no_sign_in_is_signed_out(monkeypatch):
    monkeypatch.setattr(claude_usage, "_credential", lambda: (None, None))
    monkeypatch.setattr(claude_usage, "_cred", (0.0, (None, None), 0.0))
    assert claude_usage.usage()["state"] == "signed_out"


def _fresh(monkeypatch, token="tok"):
    monkeypatch.setattr(claude_usage, "_credential", lambda: (token, None))
    monkeypatch.setattr(claude_usage, "_cred", (0.0, (None, None), 0.0))
    monkeypatch.setattr(claude_usage, "_cache", {})
    monkeypatch.setattr(claude_usage, "_backoff", {})
    monkeypatch.setattr(claude_usage, "_no_plan", set())
    monkeypatch.setattr(claude_usage, "_account", lambda: None)


def _http(code):
    import urllib.error
    return urllib.error.HTTPError(claude_usage.URL, code, "x", {}, None)


def test_a_403_is_no_plan_not_a_renewing_sign_in(monkeypatch):
    _fresh(monkeypatch)

    def fetch(token):
        raise _http(403)

    monkeypatch.setattr(claude_usage, "_fetch", fetch)
    assert claude_usage.usage()["state"] == "signed_out"
    assert claude_usage.usage(force=True)["state"] == "signed_out"


def test_backoff_keeps_the_real_reason(monkeypatch):
    _fresh(monkeypatch)

    def fetch(token):
        raise OSError("down")

    monkeypatch.setattr(claude_usage, "_fetch", fetch)
    assert claude_usage.usage()["error"] == "Couldn't reach Claude"
    assert claude_usage.usage(force=True)["error"] == "Couldn't reach Claude"


def test_custom_config_dir_reads_only_its_own_keychain_item(monkeypatch):
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", "/tmp/other")
    names = claude_usage._keychain_services()
    assert len(names) == 1 and names[0].startswith("Claude Code-credentials-")
