"""The browser's background model calls for a person without Claude (D1814).

No model and no CLI is ever run: the shared small-call client is replaced and
its request is what the tests read.
"""
import pytest

from fused_render import browser_call_answers as ca
from fused_render import browser_call_notes as notes
from fused_render import browser_call_triage as tr
from fused_render import browser_live_pills as lp
from fused_render import browser_pills, permission_risk
from fused_render.agent_backends import registry
from fused_render.agent_backends.claude import CLAUDE
from fused_render.shell import prefs


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    _health(monkeypatch, None)


def _health(monkeypatch, value):
    object.__setattr__(CLAUDE, "health_cached", lambda: value)


@pytest.fixture(autouse=True)
def _restore():
    before = CLAUDE.health_cached
    yield
    object.__setattr__(CLAUDE, "health_cached", before)


def _agents(default, **on):
    for backend, value in on.items():
        prefs.write_pref(backend + "_enabled", value)
    prefs.write_pref("default_backend", default)


@pytest.fixture()
def asked(monkeypatch):
    calls = []

    class _Client:
        @staticmethod
        def text(prompt, **kw):
            calls.append({"prompt": prompt, **kw})
            return "{}"

    monkeypatch.setattr(permission_risk, "_fused_ai", lambda: _Client)
    return calls


def test_claude_keeps_its_own_call_whatever_the_default_is(asked):
    for default in ("claude", "codex"):
        _agents(default, codex=True)
        browser_pills._default_call("p", "s", 25.0)
        lp._default_call("p", "s", 12.0)
        assert asked == [
            {"prompt": "p", "model": "haiku", "effort": "low", "system_prompt": "s", "timeout": 25.0},
            {"prompt": "p", "model": "haiku", "effort": "low", "system_prompt": "s", "timeout": 12.0}]
        asked.clear()


@pytest.mark.parametrize("backend", ["copilot", "codex", "gemini", "opencode", "cursor"])
def test_without_claude_the_call_goes_to_the_persons_own_agent(asked, backend):
    _agents(backend, claude=False, **{backend: True})
    assert browser_pills.refine_enabled()
    browser_pills._default_call("p", "s", 25.0)
    lp._default_call("p", "s", 12.0)
    want = {"prompt": "p", "provider": backend, "effort": "low", "system_prompt": "s",
            "timeout": browser_pills.CLI_CALL_TIMEOUT_S}
    assert asked == [want, want]          # no model named: that agent's own default, never "haiku"


@pytest.mark.parametrize("health,gone", [(None, False), ({"found": True, "signed_in": True}, False),
                                         ({"found": True, "signed_in": None}, False),
                                         ({"found": False, "signed_in": None}, True),
                                         ({"found": True, "signed_in": False}, True)])
def test_a_claude_that_is_on_but_known_missing_gives_way_to_another_agent(monkeypatch, health, gone):
    _health(monkeypatch, health)
    assert registry.helper_id() == "claude"          # nothing else is on
    _agents("claude", gemini=True)
    assert registry.helper_id() == ("gemini" if gone else "claude")
    _agents("codex", codex=True)
    assert registry.helper_id() == ("codex" if gone else "claude")


def _browser_on():
    prefs.write_pref("browser_enabled", True)


def test_lookups_run_only_with_claude_and_are_handed_to_the_chat_without(monkeypatch):
    _browser_on()
    assert ca.enabled()
    _agents("codex", claude=False, codex=True)
    assert lp.enabled() and not ca.enabled()          # questions still show
    ran = []
    job = ca.Answers(runner=lambda *a, **k: ran.append(a), spawn=lambda fn: fn(), later=lambda d, fn: None,
                     gate=lambda vid: True, shown=lambda vid: True, roots=dict, cwd=lambda vid: "/tmp",
                     lines=lambda vid: [], forget=lambda s: None)
    got = job.ask_own("meet.google.com", "which PRs are open?", vid="v1")
    q = job.questions_for("meet.google.com")[0]
    assert got["ok"] and q["answers"] == [] and q["approaches"] and q["breakout"] is None and ran == []
    tapped = job.act(q["id"], "run", 0)
    assert tapped["handoff"] and "which PRs are open?" in tapped["prompt"] and ran == []


def test_the_watchdog_stops_runs_once_not_every_tick(monkeypatch):
    _browser_on()
    _agents("codex", claude=False, codex=True)
    job = ca.Answers(runner=lambda *a, **k: None, spawn=lambda fn: fn(), later=lambda d, fn: None)
    stopped = []
    monkeypatch.setattr(job, "stop_runs", lambda: stopped.append(1))
    monkeypatch.setitem(ca._JOB, "job", job)
    assert ca.stop_if_disabled() and stopped == []
    job.waiting.append({"qid": "q1"})
    assert ca.stop_if_disabled() and stopped == [1]


def test_the_lookup_setting_says_whether_a_lookup_can_run():
    assert prefs._call_lookups_available()
    _agents("codex", claude=False, codex=True)
    assert not prefs._call_lookups_available()


def test_the_assistant_answers_to_the_default_agents_name():
    assert tr.agent_word() == "Claude" and tr.triage_prompt({}).endswith(tr._CUES)
    assert tr.wake("Codex, how many PRs are open?") is None
    _agents("codex", codex=True)
    assert tr.wake("Hey Codex, how many PRs are open?") == "how many PRs are open?"
    assert tr.wake("Claude, how many PRs are open?") == "how many PRs are open?"
    assert "Claude" not in tr.triage_prompt({}) and '"Codex, …"' in tr.triage_prompt({})


def test_the_notes_file_names_the_chats_own_agent():
    class _Chat:
        def row(self, sid):
            return {"backend": "gemini"} if sid == "s1" else None

    _agents("codex", claude=False, codex=True, gemini=True)
    job = notes.Notes(chat=_Chat())
    job.tab_chat = lambda vid: "s1" if vid == "v1" else ""
    assert job._writer({"vid": "v1"}) == "Gemini" and job._writer({"vid": "v2"}) == "Codex"
