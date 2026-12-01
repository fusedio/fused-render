"""The app door (experts/appdoor.py): an app's follow-up into a turn whose host `_send` ended for a settings
change continues the same session on a new host."""
from _experts_conftest import *  # noqa: F401,F403
from types import SimpleNamespace

import pytest

from fused_render import claude_spawn
from fused_render.experts import appdoor


@pytest.fixture
def world(monkeypatch):
    sent, spawns = [], []
    agent = SimpleNamespace(_send=lambda run_id, msg: sent.append((run_id, msg)) or {"respawn": True}, RUNS="/nowhere")
    monkeypatch.setattr(claude_spawn, "load_agent", lambda: agent)
    monkeypatch.setattr(claude_spawn, "spawn_helper",
                        lambda target, prompt, mode, **kw: spawns.append((target, prompt, mode, kw)) or {"run_id": "run2", "session_id": "main1"})
    monkeypatch.setattr(appdoor, "_advance", lambda t: None)
    monkeypatch.setattr(appdoor, "_mode", lambda agent, session: "auto")
    monkeypatch.setattr(appdoor, "_TURNS", {})
    return sent, spawns


def test_a_follow_up_survives_a_settings_respawn(world):
    sent, spawns = world
    s = make_expert()
    t = appdoor.Turn(s.id, s.home, "app:20260101-000000-abc", "run1", "main1", 3)
    appdoor._TURNS[t.addr] = t
    out = appdoor.send(s, "app", "and then?", [], addr=t.addr)
    assert out["started"] is False and sent[0][0] == "run1"
    ((target, prompt, mode, kw),) = spawns
    assert (target, mode, kw["session_id"], kw["expert"]) == (s.home, "auto", "main1", f"{s.id}:main")
    assert (kw["model"], kw["effort"]) == ("sonnet", "medium") and "and then?" in prompt
    assert t.run_id == "run2" and t.line == 3 and [e["role"] for e in t.events] == ["user"]


def test_a_respawn_with_no_session_to_continue_ends_the_turn(world, monkeypatch):
    sent, spawns = world
    s = make_expert()
    t = appdoor.Turn(s.id, s.home, "app:20260101-000000-abd", "run1", "", 0)
    appdoor._TURNS[t.addr] = t
    with pytest.raises(appdoor.Refused):
        appdoor.send(s, "app", "and then?", [], addr=t.addr)
    assert spawns == []
