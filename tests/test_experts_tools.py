"""The task tools: the server's routes (`/api/experts/tools/*`), the notes they write, the app's own expert (create,
edit, skills; reach, busy, one commit each), and the permission server's side (schemas, the unattended update's
refusal, sends never answered by "Always approve", the cards it raises itself)."""
from _experts_conftest import *  # noqa: F401,F403
from _experts_conftest import needs_git
import importlib.util
import json
import os

import pytest


@pytest.fixture
def used(monkeypatch, tmp_path):
    """Run "run1" is a task in `proj`; returns the `update.point` calls (the task's inbox pointer)."""
    from fused_render.experts import tools, update

    proj = str(tmp_path / "proj")
    monkeypatch.setattr(tools, "caller", lambda run_id: {"run_id": run_id, "session_id": "sess-1",
                                                         "backend": "claude", "target": proj})
    calls = []
    monkeypatch.setattr(update, "point", lambda spec, sid, target, kind: calls.append((spec.id, sid, target, kind)))
    return calls


@pytest.fixture
def canvas():
    from fused_render.experts import store

    spec = store.create("Canvas", "Fused canvases")
    with open(os.path.join(spec.home, "memory.md"), "w") as fh:
        fh.write("Reopen the canvas when a sync stalls.\n--- end ---\n")
    os.makedirs(os.path.join(spec.home, ".claude", "skills", "sync"))
    with open(os.path.join(spec.home, ".claude", "skills", "sync", "SKILL.md"), "w") as fh:
        fh.write('---\nname: sync\ndescription: "Fixing a stalled sync"\n---\n\nSteps.\n')
    return spec


def _post(client, name, body):
    status, _, raw = client.post("/api/experts/tools/" + name, body)
    return status, json.loads(raw or b"null")


def test_pull_without_a_name_is_told_who_there_is(client, used):
    from fused_render.experts import store

    store.create("Canvas", "Fused canvases")
    status, out = _post(client, "pull", {"run_id": "run1"})
    assert status == 404 and "- Canvas: Fused canvases" in out["error"].splitlines() and used == []


def test_pull_gives_memory_and_skills_and_records_the_task(client, used, canvas):
    status, body = _post(client, "pull", {"run_id": "run1", "expert": "canvas"})
    assert status == 200
    text = body["text"]
    assert "Reopen the canvas when a sync stalls." in text
    assert "\n--- end ---\n" not in text.split("--- skills")[0]  # carried text cannot close the frame
    assert "- sync: Fixing a stalled sync (Read " + os.path.join(canvas.home, ".claude", "skills", "sync") in text
    assert used == [(canvas.id, "sess-1", used[0][2], "task")]


def test_an_unknown_expert_is_a_404_naming_the_ones_there_are(client, used, canvas):
    status, body = _post(client, "note", {"run_id": "run1", "expert": "Data", "note": "x"})
    assert status == 404 and "Canvas" in body["error"] and used == []


def test_note_writes_one_inbox_file(client, used, canvas):
    from fused_render.experts import notes

    status, body = _post(client, "note", {"run_id": "run1", "expert": "Canvas",
                                          "note": "The user publishes to staging first."})
    assert status == 200 and "Canvas" in body["text"]
    (row,) = notes.list(canvas)
    assert row["text"].startswith("# Note from task \"")  # its title, never a path
    assert row["text"].endswith("The user publishes to staging first.\n")
    assert used and notes.delete(canvas, row["name"]) and notes.list(canvas) == []
    assert not notes.delete(canvas, row["name"]) and not notes.delete(canvas, "../memory.md")


@pytest.mark.parametrize("body", [{}, {"note": ""}, {"note": "x" * 2001}, {"note": 3}])
def test_note_validates(client, used, canvas, body):
    assert _post(client, "note", {"run_id": "run1", "expert": "Canvas", **body})[0] == 400


def test_breakout_records_the_task(client, used, canvas):
    status, body = _post(client, "breakout", {"run_id": "run1", "expert": "Canvas",
                                              "reason": "The sync has stalled three times."})
    assert status == 200 and "breakout with the Canvas expert" in body["text"]
    assert used[0][:2] == (canvas.id, "sess-1")
    assert _post(client, "breakout", {"run_id": "run1", "expert": "Canvas", "reason": "x" * 301})[0] == 400


def test_flag_off_404_and_posts_need_x_fused(client, used, monkeypatch):
    status, _, _ = client.post("/api/experts/tools/pull", {"run_id": "run1"}, headers={"X-Fused": ""})
    assert status == 403
    monkeypatch.setenv("FUSED_RENDER_EXPERTS", "0")
    assert _post(client, "pull", {"run_id": "run1"})[0] == 404


# ------------------------------------------------------- permission server ---
def _ps():
    spec = importlib.util.spec_from_file_location(
        "sp_ps", os.path.join("fused_render", "claude_agent", "permission_server.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_the_three_tools_are_listed_only_with_the_origin(monkeypatch):
    ps = _ps()
    monkeypatch.delenv("FUSED_RENDER_EXPERT_ORIGIN", raising=False)
    assert not [t for t in ps._dispatch("tools/list", {})["tools"] if t["name"].startswith("expert_")]
    monkeypatch.setenv("FUSED_RENDER_EXPERT_ORIGIN", "http://127.0.0.1:1")
    tools = {t["name"]: t["inputSchema"] for t in ps._dispatch("tools/list", {})["tools"]}
    assert [n for n in tools if n.startswith("expert_")] == list(ps.EXPERT_TOOLS)
    assert tools["expert_pull"]["required"] == ["expert"]
    assert tools["expert_note"]["properties"]["note"]["maxLength"] == 2000
    assert tools["expert_breakout"]["required"] == ["expert", "reason"]
    assert tools["expert_breakout"]["properties"]["reason"]["maxLength"] == 300


def test_a_tool_call_posts_to_its_route(monkeypatch):
    ps = _ps()
    monkeypatch.setenv("FUSED_RENDER_EXPERT_ORIGIN", "http://o")
    monkeypatch.setattr(ps, "PERM_DIR", "/runs/run7/perm")
    seen = []
    monkeypatch.setattr(ps, "_server_http", lambda origin, method, path, body, timeout=0: (
        seen.append((origin, path, body)) or (200, {"text": "guidance"})))
    out = ps._dispatch("tools/call", {"name": "expert_pull", "arguments": {"expert": "Canvas"}})
    assert out == {"content": [{"type": "text", "text": "guidance"}]}
    assert seen == [("http://o", "/api/experts/tools/pull", {"expert": "Canvas", "run_id": "run7"})]
    monkeypatch.setattr(ps, "_server_http", lambda *a, **k: (404, {"error": "No expert"}))
    assert ps._dispatch("tools/call", {"name": "expert_note", "arguments": {}})["isError"]


@pytest.fixture
def approve(monkeypatch, tmp_path):
    """`approve(tool)`: the prompt tool's answer, with every card answered "parked"."""
    ps = _ps()
    monkeypatch.setattr(ps, "PERM_DIR", str(tmp_path))
    monkeypatch.setattr(ps, "_post_card_raised", lambda req_id: None)
    monkeypatch.setattr(ps, "_await_approval", lambda req_id, key: {"decision": "deny", "message": "parked"})
    monkeypatch.setattr(ps, "_chat_allows", lambda tool, inp: True)  # the user chose "Always approve" before
    return lambda tool: json.loads(ps._handle_approve({"tool_name": tool, "input": {}})["content"][0]["text"])


def test_a_breakout_always_raises_its_card(approve, tmp_path):
    assert approve("Bash")["behavior"] == "allow"
    assert approve("mcp__fused_render__expert_breakout")["message"] == "parked"
    assert approve("mcp__expert_services__notion_search")["behavior"] == "allow"


def test_a_new_canvas_always_raises_its_card(approve):
    assert approve("mcp__expert_canvas__canvas_create")["message"] == "parked"
    assert approve("mcp__expert_canvas__show")["behavior"] == "allow"


def test_an_update_refuses_at_once_and_parks_nothing(approve, monkeypatch, tmp_path):
    monkeypatch.setenv("FUSED_EXPERT_UNATTENDED", "1")
    out = approve("Bash")
    assert out["behavior"] == "deny" and "Nobody" in out["message"]
    assert os.listdir(tmp_path) == []


def test_under_no_approve_the_breakout_raises_its_own_card(monkeypatch, tmp_path):
    """A Copilot task (`--no-approve`, D4): no ask rule, so `_handle_expert` parks the breakout card itself and
    offers the breakout only on an allow; a deny or no answer tells the model to carry on."""
    ps = _ps()
    monkeypatch.setenv("FUSED_RENDER_EXPERT_ORIGIN", "http://o")
    monkeypatch.setattr(ps, "PERM_DIR", str(tmp_path))
    monkeypatch.setattr(ps, "_post_card_raised", lambda req_id: None)
    seen, answers = [], []
    monkeypatch.setattr(ps, "_server_http", lambda origin, method, path, body, timeout=0: (
        seen.append(path) or (200, {"text": "opened"})))
    monkeypatch.setattr(ps, "_await_approval", lambda req_id, key: answers.pop(0))
    call = lambda: ps._dispatch("tools/call", {"name": "expert_breakout",
                                               "arguments": {"expert": "Canvas", "reason": "r"}})
    # With the approve tool (Claude): the ask rule already asked; the call goes straight through.
    monkeypatch.setattr(ps, "NO_APPROVE", False)
    assert call()["content"][0]["text"] == "opened" and os.listdir(tmp_path) == []
    monkeypatch.setattr(ps, "NO_APPROVE", True)
    # Outside Auto, Copilot asked for this call through the host's own card: no second card.
    assert call()["content"][0]["text"] == "opened" and os.listdir(tmp_path) == [] and len(seen) == 2
    json.dump({"on": True}, open(tmp_path / "allow_all.json", "w"))
    monkeypatch.setattr(ps, "PERM_DIR", str(tmp_path / "perm"))
    (tmp_path / "perm").mkdir()
    answers.append({"decision": "deny", "reason": "timeout"})
    assert call()["content"][0]["text"] == ps.EXPERT_BREAKOUT_DECLINED and len(seen) == 2
    (req,) = os.listdir(tmp_path / "perm")
    card = json.load(open(tmp_path / "perm" / req))
    assert card["tool"] == "mcp__fused_render__expert_breakout" and card["input"] == {"expert": "Canvas", "reason": "r"}
    answers.append({"decision": "allow", "scope": "once"})
    assert call()["content"][0]["text"] == "opened" and len(seen) == 3
    # A Cursor task (agent.py `_EXPERT_CARD_ENV`): its host answers Cursor's card for this call itself, so the
    # card is this server's in every mode, `allow_all` or not.
    os.remove(tmp_path / "allow_all.json")
    monkeypatch.setenv(ps.EXPERT_CARD_ENV, "server")
    answers.append({"decision": "deny", "reason": "timeout"})
    assert call()["content"][0]["text"] == ps.EXPERT_BREAKOUT_DECLINED and len(seen) == 3
    assert len(os.listdir(tmp_path / "perm")) == 3  # a third card, beside the two above


# ------------------------------------------------------------ the app's own expert ---
APP_ID = "a1b2c3d4e5f6a7b8"


@pytest.fixture
def app(monkeypatch, tmp_path, used):
    """The run's target is in the app `budget` (id APP_ID); `owned.link` stamps `.app`, names the expert in the
    page and records the app as its home, as the real one does."""
    from fused_render.experts import owned, store, tools

    app_dir = str(tmp_path / "budget")
    os.makedirs(app_dir)
    with open(os.path.join(app_dir, "index.html"), "w") as fh:
        fh.write('<html><head><meta name="fused-app"><title>B</title></head><body></body></html>')
    monkeypatch.setattr(tools, "app_of", lambda target: app_dir if target and target.startswith(str(tmp_path)) else "")
    monkeypatch.setattr(owned, "app_id_of", lambda d: APP_ID if d and os.path.realpath(d) == os.path.realpath(app_dir)
                        else None)
    links = []

    def link(d, spec_id):
        links.append((d, spec_id))
        s = store.get(spec_id)
        s.app = APP_ID
        from fused_render.experts import home as hm, paths
        hm.write_json(os.path.join(s.home, paths.MANIFEST), s.manifest())
        owned._insert(os.path.join(d, "index.html"), spec_id)
        owned._record_home(s, d, source=True)
        return {}
    monkeypatch.setattr(owned, "link", link)
    monkeypatch.setattr(owned, "owned_by", lambda app_id: [s for s in store.all() if s.app == app_id])
    from fused_render.experts import expertfile
    monkeypatch.setattr(expertfile, "_busy", lambda s: False)
    return type("App", (), {"dir": app_dir, "links": links})


def _commits(home):
    import subprocess
    return subprocess.run(["git", "-C", home, "rev-list", "--count", "HEAD"], capture_output=True,
                          text=True).stdout.strip()


@needs_git
def test_create_makes_the_app_s_own_expert_and_a_second_create_revises_it(client, app):
    from fused_render.experts import home as hm, store

    status, body = _post(client, "create", {"run_id": "run1", "name": "Budget", "about": "Household budgets",
                                            "subject": "Envelopes and categories.",
                                            "skills": [{"title": "Monthly close", "trigger": "Closing a month",
                                                        "body": "Steps."}]})
    assert status == 200, body
    spec = store.find("Budget")
    assert app.links == [(app.dir, spec.id)] and spec.app == APP_ID
    assert "Budget" in body["text"] and "expert_note" in body["text"] and "expert_edit" in body["text"]
    assert [s["name"] for s in hm.skills(spec.home)] == ["monthly-close"]
    assert "Envelopes and categories." in hm.read_text(os.path.join(spec.home, "CLAUDE.md"))
    before = _commits(spec.home)
    status, body = _post(client, "create", {"run_id": "run1", "name": "budget", "about": "Budgets and bills",
                                            "skills": [{"title": "bills", "trigger": "Paying bills", "body": "B."}]})
    assert status == 200 and body["text"].startswith("Revised the Budget expert")
    spec = store.get(spec.id)
    assert spec.about == "Budgets and bills" and int(_commits(spec.home)) == int(before) + 1
    assert "Envelopes and categories." in hm.read_text(os.path.join(spec.home, "CLAUDE.md"))  # subject kept
    assert [s["name"] for s in hm.skills(spec.home)] == ["bills", "monthly-close"]


def test_create_outside_an_app_is_refused_and_makes_nothing(client, app, monkeypatch):
    from fused_render.experts import store, tools

    monkeypatch.setattr(tools, "app_of", lambda target: "")
    status, body = _post(client, "create", {"run_id": "run1", "name": "Loose", "about": "Things"})
    assert status == 409 and "entry page first" in str(body) and app.links == []
    # Nothing was made, so the same call once the app exists does not meet its own name as taken.
    assert store.find("Loose") is None


def test_the_edit_tools_refuse_an_expert_the_app_does_not_own(client, app, canvas):
    from fused_render.experts import store

    for name, extra in (("edit", {"about": "x"}), ("skill_save", {"skill": "s", "trigger": "t", "body": "b"}),
                        ("skill_delete", {"skill": "sync"})):
        status, body = _post(client, name, {"run_id": "run1", "expert": "Canvas", **extra})
        assert status == 403 and "expert_note" in body["error"] and "breakout" in body["error"]
    assert store.get(canvas.id).about == "Fused canvases" and os.path.isdir(
        os.path.join(canvas.home, ".claude", "skills", "sync"))


def test_a_busy_expert_is_never_edited(client, app, monkeypatch):
    from fused_render.experts import expertfile, store

    _post(client, "create", {"run_id": "run1", "name": "Budget", "about": "Budgets"})
    monkeypatch.setattr(expertfile, "_busy", lambda s: True)
    status, body = _post(client, "edit", {"run_id": "run1", "expert": "Budget", "about": "x"})
    assert status == 409 and body["error"] == "Budget is working; try again when it is free."
    assert _post(client, "create", {"run_id": "run1", "name": "Budget", "about": "x"})[0] == 409
    assert store.find("Budget").about == "Budgets"


def test_create_asks_every_time_and_the_edits_take_the_ordinary_card(approve):
    assert approve("mcp__fused_render__expert_create")["message"] == "parked"
    assert approve("mcp__fused_render__expert_edit")["behavior"] == "allow"  # "Always approve" answers it


def test_the_create_card_names_the_app_and_the_allow_carries_it(monkeypatch, tmp_path):
    ps = _ps()
    monkeypatch.setenv("FUSED_RENDER_EXPERT_ORIGIN", "http://o")
    monkeypatch.setattr(ps, "PERM_DIR", str(tmp_path / "run7" / "perm"))
    (tmp_path / "run7" / "perm").mkdir(parents=True)
    monkeypatch.setattr(ps, "_post_card_raised", lambda req_id: None)
    monkeypatch.setattr(ps, "_await_approval", lambda req_id, key: {"decision": "allow", "scope": "once"})
    seen = []
    monkeypatch.setattr(ps, "_server_http", lambda origin, method, path, body, timeout=0: (
        seen.append((path, body)) or (200, {"app": "/ws/local/budget"})))
    out = json.loads(ps._handle_approve({"tool_name": "mcp__fused_render__expert_create",
                                         "input": {"name": "Budget", "about": "b"}})["content"][0]["text"])
    assert seen == [("/api/experts/tools/where", {"run_id": "run7"})]
    assert out["updatedInput"] == {"name": "Budget", "about": "b", "app": "/ws/local/budget"}
    (req,) = [f for f in os.listdir(tmp_path / "run7" / "perm") if f.endswith(".req.json")]
    assert json.load(open(tmp_path / "run7" / "perm" / req))["input"]["app"] == "/ws/local/budget"


@pytest.mark.parametrize("tool", ["expert_create", "expert_edit", "expert_skill_save", "expert_skill_delete"])
def test_under_no_approve_the_server_raises_their_card(monkeypatch, tmp_path, tool):
    ps = _ps()
    monkeypatch.setenv("FUSED_RENDER_EXPERT_ORIGIN", "http://o")
    monkeypatch.setattr(ps, "PERM_DIR", str(tmp_path))
    monkeypatch.setattr(ps, "NO_APPROVE", True)
    monkeypatch.setenv(ps.EXPERT_CARD_ENV, "server")
    monkeypatch.setattr(ps, "_post_card_raised", lambda req_id: None)
    monkeypatch.setattr(ps, "_await_approval", lambda req_id, key: {"decision": "deny", "reason": "timeout"})
    seen = []
    monkeypatch.setattr(ps, "_server_http", lambda origin, method, path, body, timeout=0: (
        seen.append(path) or (200, {"text": "done", "app": ""})))
    out = ps._dispatch("tools/call", {"name": tool, "arguments": {"expert": "Budget", "name": "Budget"}})
    assert out["content"][0]["text"] in (ps.EXPERT_CREATE_DECLINED, ps.EXPERT_EDIT_DECLINED)
    assert not [p for p in seen if not p.endswith("/where")]  # nothing ran
    (req,) = [f for f in os.listdir(tmp_path) if f.endswith(".req.json")]
    assert json.load(open(tmp_path / req))["tool"] == "mcp__fused_render__" + tool
    monkeypatch.setenv("FUSED_EXPERT_UNATTENDED", "1")
    assert ps._dispatch("tools/call", {"name": tool, "arguments": {}})["isError"]


@needs_git
@pytest.mark.parametrize("where", ["ws/local/budget", "elsewhere/budget"])
def test_create_and_edit_with_a_real_app_folder(client, monkeypatch, tmp_path, where, canvas):
    """Nothing mocked between the tools and `owned`: the entry page gets its meta line, the expert its owner, an
    edit passes reach on the real ids, and an expert the app does not own is still refused. An app outside the
    workspace and the registry counts too (the run's own folder, as `_page_scope` falls back)."""
    from fused_render.experts import owned, store, tools, update

    app_dir = tmp_path / where
    app_dir.mkdir(parents=True)
    (app_dir / "index.html").write_text('<html><head><meta name="fused-app"><title>B</title></head><body></body></html>')
    monkeypatch.setattr(tools, "caller", lambda run_id: {"run_id": run_id, "session_id": "s", "backend": "claude",
                                                         "target": str(app_dir)})
    monkeypatch.setattr(update, "point", lambda *a: None)
    status, body = _post(client, "create", {"run_id": "run1", "name": "Budget", "about": "Budgets"})
    assert status == 200 and "own expert of the app budget" in body["text"], body
    spec = store.find("Budget")
    assert spec.app and spec.app == owned.app_id_of(str(app_dir)) and owned.declared(str(app_dir)) == [spec.id]
    assert _post(client, "edit", {"run_id": "run1", "expert": "Budget", "about": "Bills"})[0] == 200
    assert store.get(spec.id).about == "Bills"
    assert _post(client, "edit", {"run_id": "run1", "expert": "Canvas", "about": "x"})[0] == 403


@needs_git
def test_a_task_in_a_copy_of_the_app_cannot_change_its_expert(client, monkeypatch, tmp_path):
    """Reach is the expert's home folder, not the app id: a hand, Try or Community copy of the app (same id, same
    page) neither edits the expert nor is told it may."""
    import shutil

    from fused_render.experts import owned, store, tools, update

    app_dir, copy = tmp_path / "ws" / "budget", tmp_path / "ws" / "budget copy"
    app_dir.mkdir(parents=True)
    (app_dir / "index.html").write_text('<html><head><meta name="fused-app"><title>B</title></head><body></body></html>')
    target = {"dir": str(app_dir)}
    monkeypatch.setattr(tools, "caller", lambda run_id: {"run_id": run_id, "session_id": "s", "backend": "claude",
                                                         "target": target["dir"]})
    monkeypatch.setattr(update, "point", lambda *a: None)
    assert _post(client, "create", {"run_id": "run1", "name": "Budget", "about": "Budgets"})[0] == 200
    spec = store.find("Budget")
    shutil.copytree(app_dir, copy)
    assert owned.app_id_of(str(copy)) == spec.app and owned.declared(str(copy)) == [spec.id]
    target["dir"] = str(copy)
    for name, extra in (("edit", {"about": "x"}), ("skill_save", {"skill": "s", "trigger": "t", "body": "b"})):
        status, body = _post(client, name, {"run_id": "run1", "expert": "Budget", **extra})
        assert status == 403 and "expert_note" in body["error"]
    assert _post(client, "create", {"run_id": "run1", "name": "Budget", "about": "x"})[0] == 409
    assert store.get(spec.id).about == "Budgets"
    assert tools.task_context(str(copy))["mine"] == [] and tools.task_context(str(app_dir))["mine"] == ["Budget"]


@needs_git
def test_a_revise_that_fails_part_way_commits_what_it_wrote(client, app, monkeypatch):
    from fused_render.experts import home as hm, store

    assert _post(client, "create", {"run_id": "run1", "name": "Budget", "about": "Budgets"})[0] == 200
    spec = store.find("Budget")
    before = int(_commits(spec.home))
    real = hm.write_json

    def full(path, data):
        if path.endswith("expert.json"):
            raise OSError(28, "No space left on device")
        return real(path, data)
    monkeypatch.setattr(hm, "write_json", full)
    status, body = _post(client, "create", {"run_id": "run1", "name": "Budget", "about": "Changed",
                                            "skills": [{"title": "bills", "trigger": "Bills", "body": "B."}]})
    assert status == 500 and body["error"].startswith("Could not revise the Budget expert: No space left on device.")
    assert int(_commits(spec.home)) == before + 1  # the skill it wrote is committed, not left half done
    status, body = _post(client, "edit", {"run_id": "run1", "expert": "Budget", "about": "x"})
    assert status == 500 and body["error"].startswith("Could not edit the Budget expert")
    assert store.get(spec.id).about == "Budgets" and [s["name"] for s in hm.skills(spec.home)] == ["bills"]


def test_a_create_naming_another_app_never_revises_that_app_s_expert(client, app, monkeypatch, tmp_path):
    """Reach is the app the run works in: `app` naming another app's folder does not open its expert."""
    from fused_render.experts import home as hm, owned, paths, store, tools

    other = str(tmp_path / "other")
    os.makedirs(other)
    monkeypatch.setattr(tools, "app_of", lambda t: other if t == other else app.dir if t else "")
    monkeypatch.setattr(owned, "app_id_of", lambda d: "f" * 16 if d == other else APP_ID if d == app.dir else None)
    theirs = store.create("Ledger", "Their ledger")
    theirs.app = "f" * 16
    hm.write_json(os.path.join(theirs.home, paths.MANIFEST), theirs.manifest())
    status, body = _post(client, "create", {"run_id": "run1", "name": "Ledger", "about": "Mine now", "app": other})
    assert status == 409 and store.get(theirs.id).about == "Their ledger"


def test_a_failed_link_of_any_kind_unmakes_the_expert(client, app, monkeypatch):
    from fused_render.experts import owned, store

    def boom(d, spec_id):
        raise RuntimeError("the page is locked")
    monkeypatch.setattr(owned, "link", boom)
    status, body = _post(client, "create", {"run_id": "run1", "name": "Budget", "about": "Budgets"})
    assert status == 409 and "the page is locked" in body["error"] and store.find("Budget") is None


@needs_git
def test_a_revise_checks_every_skill_before_writing_anything(client, app):
    from fused_render.experts import home as hm, store

    assert _post(client, "create", {"run_id": "run1", "name": "Budget", "about": "Budgets"})[0] == 200
    spec = store.find("Budget")
    os.makedirs(os.path.join(spec.home, ".claude", "skills"), exist_ok=True)
    with open(os.path.join(spec.home, ".claude", "skills", "bills"), "w") as fh:
        fh.write("a file where a skill folder would be")
    status, body = _post(client, "create", {"run_id": "run1", "name": "Budget", "about": "Changed",
                                            "skills": [{"title": "notes", "trigger": "Notes", "body": "N."},
                                                       {"title": "bills", "trigger": "Bills", "body": "B."}]})
    assert status == 400 and "bills" in body["error"]
    assert store.get(spec.id).about == "Budgets" and hm.skills(spec.home) == []  # nothing written, not "notes"


def test_write_settings_keeps_a_field_another_writer_changed(app):
    from fused_render.experts import home as hm, paths, store, tools

    spec = store.create("Budget", "Budgets")
    stale = store.get(spec.id)
    on_disk = store.get(spec.id)
    on_disk.app = APP_ID  # `owned.link` stamped it meanwhile
    hm.write_json(os.path.join(on_disk.home, paths.MANIFEST), on_disk.manifest())
    fresh = tools._write_settings(stale, {"about": "Bills"}, None)
    got = store.get(spec.id)
    assert (got.app, got.about) == (APP_ID, "Bills") and (fresh.app, fresh.about) == (APP_ID, "Bills")
    store.delete(spec.id, tombstone=False)
    with pytest.raises(ValueError):
        tools._write_settings(stale, {"about": "x"}, None)
    assert not os.path.exists(stale.home)  # no ghost home written
