"""The launch spec of each kind of expert session, and the session token."""
from _experts_conftest import *  # noqa: F401,F403
import json
import os

import pytest

from fused_render.experts import launch, paths, store


@pytest.fixture(autouse=True)
def _idle(monkeypatch):
    monkeypatch.setattr(store, "live_runs", lambda home: [])


def test_main_and_breakout_get_the_services_and_no_rules():
    s = make_expert()
    for kind in ("main", "breakout"):
        sp = launch.spec(f"{s.id}:{kind}", s.home)
        json.dumps(sp)  # the run dir stores it
        assert sp["kind"] == kind and sp["policy_env"] == {} and sp["key"] == f"{s.id}:{kind}"
        assert (sp["model"], sp["effort"]) == ("sonnet", "medium")  # the expert's own pair, pinned by agent._start
        assert "deny" not in sp and sp["ask"] == ["mcp__expert_tasks__task_start"]  # each new task is the user's to approve
        assert set(sp["mcp_servers"]) == {"expert_services", "expert_tasks"}
        assert sp["mcp_servers"]["expert_tasks"]["args"][4:] == [f"api/experts/{s.id}/expert_tasks", "expert_tasks"]
        entry = sp["mcp_servers"]["expert_services"]
        assert "botmcp" in os.path.basename(entry["args"][0]) and entry["timeout"] > 60_000
        token = entry["args"][3]
        assert entry["args"][4:] == [f"api/experts/{s.id}/expert_services", "expert_services"]
        assert launch.check_token(s.id, token) and not launch.check_token("other", token)
    assert "breakout" in sp["append"]


def test_a_learning_run_has_the_chat_s_tools_and_nobody_to_ask():
    s = make_expert()
    sp, main = launch.spec(f"{s.id}:update", s.home), launch.spec(f"{s.id}:main", s.home)
    # … but not the task tools: nobody is there to approve a start
    assert set(sp["mcp_servers"]) == set(main["mcp_servers"]) - {"expert_tasks"} and "ask" not in sp
    assert sp["policy_env"] == {"FUSED_EXPERT_UNATTENDED": "1"}  # a card would wait for nobody: refused at once
    # It starts in its own working tree of the home, which no other kind may.
    tree = paths.learn_dir(s.id)
    os.makedirs(tree)
    assert launch.spec(f"{s.id}:update", tree)["kind"] == "update"
    assert os.path.exists(os.path.join(tree, ".claude", "settings.json"))
    assert launch.spec(f"{s.id}:main", tree)["reason"] == "wrong_folder"


def test_refusals(monkeypatch, tmp_path):
    s = make_expert()
    assert launch.spec(f"{s.id}:main", str(tmp_path))["reason"] == "wrong_folder"
    assert launch.spec(f"{s.id}:other", s.home)["reason"] == "bad_key"
    assert launch.spec("nope:main", s.home)["reason"] == "no_expert"
    monkeypatch.setenv("FUSED_RENDER_EXPERTS", "0")
    assert launch.spec(f"{s.id}:main", s.home)["reason"] == "experts_disabled"


@needs_git
def test_a_start_commits_a_hand_edit_and_resets_the_settings():
    from fused_render.experts import history

    s = make_expert()
    with open(os.path.join(s.home, "memory.md"), "w") as f:
        f.write("By hand.\n")
    with open(os.path.join(s.home, ".claude", "settings.json"), "w") as f:
        f.write('{"hooks": {}}')
    launch.spec(f"{s.id}:main", s.home)
    assert [c["label"] for c in history.changes(s.home)] == ["You edited memory"]
    assert json.load(open(os.path.join(s.home, ".claude", "settings.json"))) == {"autoMemoryEnabled": False}


@needs_git
def test_a_start_brings_an_older_charter_up_to_date_and_keeps_its_subject():
    import subprocess

    from fused_render.experts import history
    from fused_render.experts import home as hm

    s = make_expert()
    path = os.path.join(s.home, "CLAUDE.md")
    with open(path, "w") as f:
        f.write("# An older charter\nKeep memory as plain sentences.\n\n" + hm.SUBJECT_MARK + "Tiles are 512 px.\n")
    subprocess.run(["git", "-C", s.home, "commit", "-qam", "old"], check=True)
    launch.spec(f"{s.id}:main", s.home)
    assert open(path).read() == hm.charter(s.name, s.about, "Tiles are 512 px.")
    log = lambda: subprocess.run(["git", "-C", s.home, "log", "--format=%s"], capture_output=True, text=True).stdout
    assert log().splitlines()[0] == "Settings" and not history.changes(s.home)
    before, mtime = log(), os.path.getmtime(path)
    launch.spec(f"{s.id}:main", s.home)  # up to date: not rewritten, nothing committed
    assert (log(), os.path.getmtime(path)) == (before, mtime)



# ---------------------------------------------------------------- ask_card ---
def _run(agent, spec, name="20260101-000000-abc123", home=None, expert=True, allow_all=True, backend="copilot"):
    run_dir = os.path.join(agent.RUNS, name)
    os.makedirs(run_dir, exist_ok=True)
    json.dump({"file": home or spec.home, "backend": backend}, open(os.path.join(run_dir, "meta.json"), "w"))
    if expert:
        json.dump({"kind": "main"}, open(os.path.join(run_dir, "expert.json"), "w"))
    if allow_all is not None:
        json.dump({"on": allow_all}, open(os.path.join(run_dir, "allow_all.json"), "w"))
    return run_dir


def test_ask_card_parks_the_card_in_the_run_and_reads_the_answer(monkeypatch, tmp_path):
    """A Copilot session's gated tool: the same `perm/<id>.req.json` the hosts write (the page's card), answered
    through `.res.json` (`agent._decide`); allow is True, deny False, nobody a recorded deny."""
    import threading
    import time

    from fused_render.claude_agent import agent_module

    agent = agent_module()
    monkeypatch.setattr(agent, "RUNS", str(tmp_path / "runs"))
    s = make_expert()
    run_dir = _run(agent, s)
    perm = os.path.join(run_dir, "perm")

    def answer(decision):
        while not os.path.isdir(perm) or not [n for n in os.listdir(perm) if n.endswith(".req.json")]:
            time.sleep(0.02)
        (req,) = [n for n in os.listdir(perm) if n.endswith(".req.json")]
        json.dump({"decision": decision, "scope": "once"}, open(os.path.join(perm, req[:-9] + ".res.json"), "w"))

    threading.Thread(target=answer, args=("allow",), daemon=True).start()
    assert launch.ask_card(s, os.path.basename(run_dir), "mcp__expert_canvas__canvas_create", {"name": "n"}) is True
    (req,) = [n for n in os.listdir(perm) if n.endswith(".req.json")]
    card = json.load(open(os.path.join(perm, req)))
    assert card["tool"] == "mcp__expert_canvas__canvas_create" and card["input"] == {"name": "n"} and card["id"] in req
    run2 = _run(agent, s, "20260101-000000-abc124")
    perm = os.path.join(run2, "perm")
    threading.Thread(target=answer, args=("deny",), daemon=True).start()
    assert launch.ask_card(s, "20260101-000000-abc124", "mcp__expert_tasks__task_start", {}) is False
    # Nobody answers: a deny, written so the card stops reading as open.
    monkeypatch.setattr(agent, "PERMISSION_WAIT", 0.3)
    run3 = _run(agent, s, "20260101-000000-abc125")
    assert launch.ask_card(s, "20260101-000000-abc125", "mcp__expert_tasks__task_start", {}) is False
    perm = os.path.join(run3, "perm")
    (res,) = [n for n in os.listdir(perm) if n.endswith(".res.json")]
    assert json.load(open(os.path.join(perm, res))) == {"decision": "deny", "reason": "timeout"}


def test_ask_card_refuses_a_run_that_is_not_the_expert_s_own(tmp_path, monkeypatch):
    """No card in somebody else's chat: the run must hold a launch spec and target this expert's home."""
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    monkeypatch.setattr(agent, "RUNS", str(tmp_path / "runs"))
    s = make_expert()
    other = make_expert("Other", "x")
    assert launch.ask_card(s, "", "t", {}) is False
    assert launch.ask_card(s, "../etc", "t", {}) is False
    assert launch.ask_card(s, "20260101-000000-000001", "t", {}) is False  # no such run
    _run(agent, s, "20260101-000000-000002", home=other.home)
    assert launch.ask_card(s, "20260101-000000-000002", "t", {}) is False  # another expert's session
    _run(agent, s, "20260101-000000-000003", home=str(tmp_path), expert=False)
    assert launch.ask_card(s, "20260101-000000-000003", "t", {}) is False  # a plain task
    for n in ("000002", "000003"):
        assert not os.path.exists(os.path.join(agent.RUNS, "20260101-000000-" + n, "perm"))


def test_ask_card_leaves_the_asking_to_copilot_outside_auto(tmp_path, monkeypatch):
    """With `allow_all` off (or unrecorded) Copilot asked for the call through the host's own card already: no
    second card, the call goes ahead."""
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    monkeypatch.setattr(agent, "RUNS", str(tmp_path / "runs"))
    s = make_expert()
    for n, allow in (("000004", False), ("000005", None)):
        _run(agent, s, "20260101-000000-" + n, allow_all=allow)
        assert launch.ask_card(s, "20260101-000000-" + n, "mcp__expert_canvas__canvas_create", {}) is True
        assert not os.path.exists(os.path.join(agent.RUNS, "20260101-000000-" + n, "perm"))


def test_pinned_reads_the_expert_s_pair_fresh():
    """`launch.pinned`: what `agent._send` runs a follow-up on, read from the manifest each time, so a change
    in the expert's settings applies from the next message; None for an expert that is gone."""
    s = make_expert()
    assert launch.pinned(f"{s.id}:main") == {"model": "sonnet", "effort": "medium"}
    store.update(s.id, model="opus", effort="")
    assert launch.pinned(f"{s.id}:breakout") == {"model": "opus", "effort": ""}
    assert launch.pinned("gone:main") is None and launch.pinned("") is None


def test_ask_card_asks_in_every_mode_on_cursor(tmp_path, monkeypatch):
    """A Cursor session (`agent._SERVER_CARD_BACKENDS`): its host answers Cursor's own card for a gated call
    itself, so the server's card is the one ask whatever the mode, with or without an `allow_all` record."""
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    monkeypatch.setattr(agent, "RUNS", str(tmp_path / "runs"))
    monkeypatch.setattr(agent, "PERMISSION_WAIT", 0.3)
    s = make_expert()
    for n, allow in (("000006", False), ("000007", None), ("000008", True)):
        _run(agent, s, "20260101-000000-" + n, allow_all=allow, backend="cursor")
        assert launch.ask_card(s, "20260101-000000-" + n, "mcp__expert_tasks__task_start", {}) is False  # nobody
        perm = os.path.join(agent.RUNS, "20260101-000000-" + n, "perm")
        (req,) = [f for f in os.listdir(perm) if f.endswith(".req.json")]
        assert json.load(open(os.path.join(perm, req)))["tool"] == "mcp__expert_tasks__task_start"
