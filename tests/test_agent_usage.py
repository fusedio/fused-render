"""agent_usage: each harness's limits in one shape, read only for switched-on
harnesses, and a harness with nothing to show left out."""
from fused_render import agent_usage


def test_copilot_reads_capped_monthly_quotas_only():
    out = agent_usage.copilot_limits({
        "login": "octo",
        "quota_reset_date_utc": "2027-01-01T00:00:00.000Z",
        "quota_snapshots": {
            "premium_interactions": {"unlimited": False, "entitlement": 0, "percent_remaining": 0},
            "chat": {"unlimited": False, "entitlement": 200, "percent_remaining": 99.5,
                     "quota_reset_at": 0},
            "completions": {"unlimited": True, "entitlement": 0, "percent_remaining": 100},
        },
    })
    assert [(l["key"], l["window"], round(l["percent"], 1)) for l in out["limits"]] == [
        ("chat", "long", 0.5)]
    assert out["limits"][0]["resets_at"] > 0
    assert out["account"]["name"] == "octo"


def test_codex_splits_short_and_long_windows():
    out = agent_usage.codex_limits({"rate_limit": {
        "primary_window": {"used_percent": 12, "limit_window_seconds": 18000,
                           "reset_after_seconds": 60},
        "secondary_window": {"used_percent": 91, "limit_window_seconds": 604800,
                             "reset_at": 2000},
    }}, now=1000)
    assert [(l["window"], l["percent"], l["resets_at"]) for l in out["limits"]] == [
        ("short", 12.0, 1060), ("long", 91.0, 2000.0)]


def test_codex_unknown_shape_reads_as_nothing():
    assert agent_usage.codex_limits({"something": "else"})["limits"] == []


def test_only_switched_on_harnesses_with_limits_are_listed(monkeypatch):
    from fused_render.agent_backends import registry
    monkeypatch.setattr(registry, "enabled_ids", lambda: ["claude", "copilot", "gemini"])
    monkeypatch.setattr(registry, "default_id", lambda: "claude")
    monkeypatch.setattr(agent_usage, "_claude", lambda force: {
        "state": "ok", "limits": [{"key": "session", "window": "short", "percent": 5}]})

    class Empty:
        def read(self, force=False):
            return {"state": "ok", "limits": []}

    reads = []

    class Never:
        def read(self, force=False):
            reads.append("codex")
            return {"state": "ok", "limits": [{"key": "x", "window": "long", "percent": 1}]}

    monkeypatch.setattr(agent_usage, "_READERS", {"copilot": Empty(), "codex": Never()})
    out = agent_usage.usage()
    assert reads == []  # switched off: never read
    assert [h["id"] for h in out["harnesses"]] == ["claude"]
    assert out["harnesses"][0]["label"] == "Claude"
    assert out["default"] == "claude"


def test_held_reader_asks_once_per_hold(monkeypatch):
    calls = []
    held = agent_usage._Held(lambda: "tok", lambda t: calls.append(t) or {
        "limits": [{"key": "chat", "window": "long", "percent": 1}]})
    assert held.read()["state"] == "ok"
    assert held.read()["state"] == "ok"
    assert held.read(force=True)["state"] == "ok"  # inside the force floor
    assert len(calls) == 1


def test_a_refused_credential_is_not_asked_again():
    import urllib.error
    calls = []

    def fetch(token):
        calls.append(token)
        raise urllib.error.HTTPError("u", 403, "x", {}, None)

    held = agent_usage._Held(lambda: "tok", fetch)
    assert held.read() is None
    held.cred = (0.0, None)  # past the hold: the credential is read again
    assert held.read(force=True) is None
    assert len(calls) == 1
