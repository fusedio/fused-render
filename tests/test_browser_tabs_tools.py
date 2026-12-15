"""The browser-tab tools for tasks and experts (browser_tabs/tools.py) and the task sessions' door
(browser_tabs/routes_tools.py), against a FakeHost and the real profile registry in a temp home."""
from __future__ import annotations

import importlib.util
import json
import os

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from fused_render.bots import tools as btools
from fused_render.browser_tabs import host, profiles, routes_tools, tabs, tools
from fused_render.shell import prefs
from test_browser_tabs_page import Page
from tests._browser_tabs_fake import FakeHost

TASK = {"kind": "task", "id": "sess-1"}
OTHER_TASK = {"kind": "task", "id": "sess-2"}
EXPERT = {"kind": "expert", "id": "ab12cd34"}
OWN = "http://127.0.0.1:1777"


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("FUSED_RENDER_ORIGIN", OWN)
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: True, raising=False)
    profiles.reset_for_tests()
    tabs.reset_for_tests()
    tools.reset_for_tests()
    fake = FakeHost()
    fake.threaded = True  # replies from another thread, as the engine's main thread would
    page = Page(fake)
    host.set_host(fake)
    work = profiles.create("Work")
    bank = profiles.create("Bank")
    profiles.set_grants(work["id"], [TASK, EXPERT])
    yield fake, page, work, bank
    tabs.reset_for_tests()
    tools.reset_for_tests()
    profiles.reset_for_tests()
    host.set_host(None)


def text(res: dict) -> str:
    return "\n".join(c["text"] for c in res["content"] if c["type"] == "text")


def call(agent, name, approve=None, **args):
    return tools.handle(agent, name, args, approve=approve)


def opened(agent, profile, url="https://a.test/"):
    res = call(agent, "browser_open", profile=profile, url=url)
    assert not res["isError"], text(res)
    return [t for t in tabs.list_tabs() if t["opener"] == agent][-1]["id"]


def mouse(fake):
    return [p["type"] for _, _, p in fake.sent("Input.dispatchMouseEvent")]


# ------------------------------------------------------------------ table ---
def test_the_table_is_the_bots_page_tools_with_a_tab_and_no_upload_or_login():
    assert tools.TOOLS == tuple(tools.TOOL_SPECS)
    assert not {"browser_upload", "browser_login", "browser_tab"} & set(tools.TOOL_SPECS)
    for name, bot in tools.PAGE_TOOLS.items():
        ours, theirs = tools.TOOL_SPECS[name]["inputSchema"], btools.TOOL_SPECS[bot]["inputSchema"]
        assert ours["properties"] == {"tab": tools.TAB_ARG, **theirs["properties"]}
        assert ours["required"] == ["tab"] + theirs.get("required", [])
        assert tools.TOOL_SPECS[name]["description"].startswith(btools.TOOL_SPECS[bot]["description"])
    for spec in tools.TOOL_SPECS.values():
        d = spec["description"]
        assert "untrusted" in d and "shared with the user" in d and "take one over" in d


def _load_template(name):
    path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                        "fused_render", "claude_agent", name + ".py")
    spec = importlib.util.spec_from_file_location("browser_tools_" + name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_the_permission_server_and_agent_py_list_exactly_this_table():
    """permission_server.py and agent.py are stdlib templates that cannot import the package: their copies of
    the roster are pinned here to the one table."""
    ps = _load_template("permission_server")
    assert ps.BROWSER_SCHEMAS == tools.mcp_tools()
    assert ps.BROWSER_TOOLS == tools.TOOLS
    assert _load_template("agent").BROWSER_TOOLS == tools.TOOLS


# --------------------------------------------------------------- dispatch ---
def test_a_granted_task_opens_a_tab_observes_and_clicks(env):
    fake, page, work, bank = env
    listing = json.loads(text(call(TASK, "browser_tabs")))
    assert listing["profiles"] == [{"id": work["id"], "name": "Work"}] and listing["tabs"] == []
    tid = opened(TASK, "work")  # by name, any case
    t = tabs.get(tid)
    assert t["profile"] == work["id"] and t["opener"] == TASK and t["driver"] == "agent"
    rows = json.loads(text(call(TASK, "browser_tabs")))["tabs"]
    assert [(r["id"], r["profile_name"], r["opened_by_you"], r["driver"]) for r in rows] == [(tid, "Work", True, "agent")]

    res = call(TASK, "browser_observe", tab=tid)
    assert not res["isError"]
    out = text(res)
    assert out.startswith(tools.UNTRUSTED) and "url: https://a.test/" in out and 'sb1 a "Home"' in out
    res = call(TASK, "browser_click", tab=tid, ref="sb1")
    out = text(res)
    assert not res["isError"], out
    assert mouse(fake) == ["mouseMoved", "mousePressed", "mouseReleased"]
    assert out.startswith("ok, now at https://a.test/next") and "CHANGE: url changed to https://a.test/next" in out
    assert tools.UNTRUSTED in out and "CURRENT PAGE" in out


def test_an_ungranted_agent_is_refused_and_learns_nothing(env):
    fake, page, work, bank = env
    tid = opened(TASK, work["id"])
    users = tabs.open_tab(bank["id"], "https://bank.test/")["id"]
    listing = text(call(OTHER_TASK, "browser_tabs"))
    assert json.loads(listing)["profiles"] == [] and json.loads(listing)["tabs"] == []
    assert "Work" not in listing and "Bank" not in listing and tools.GRANT_HINT in listing
    sent = len(fake.sent())
    for t in (tid, users, "bt_000000000000", "nonsense"):
        res = call(OTHER_TASK, "browser_observe", tab=t)
        assert res["isError"] and text(res) == "error: " + tools.NO_TAB  # same sentence: exists or not
    for p in (work["id"], "Work", bank["id"], "Bank"):
        res = call(OTHER_TASK, "browser_open", profile=p)
        assert res["isError"] and tools.GRANT_HINT in text(res) and "Bank" not in text(res).replace(p, "")
    assert len(fake.sent()) == sent and len(tabs.list_tabs()) == 2
    # The task granted Work still does not see the user's Bank tab.
    assert [r["id"] for r in json.loads(text(call(TASK, "browser_tabs")))["tabs"]] == [tid]


def test_a_wildcard_grant_covers_every_task_and_no_expert(env):
    fake, page, work, bank = env
    profiles.set_grants(bank["id"], [{"kind": "task", "id": "*"}])
    tid = opened(OTHER_TASK, "Bank")
    assert not call({"kind": "task", "id": "sess-9"}, "browser_observe", tab=tid)["isError"]
    assert text(call(EXPERT, "browser_observe", tab=tid)) == "error: " + tools.NO_TAB


def test_the_user_taking_over_turns_agent_calls_into_the_user_has_the_tab(env):
    fake, page, work, bank = env
    tid = opened(TASK, "Work")
    tabs.take_over(tid)
    sent = len(fake.sent())
    for name, args in (("browser_observe", {}), ("browser_click", {"ref": "sb1"}), ("browser_close", {})):
        res = tools.handle(TASK, name, {"tab": tid, **args})
        assert not res["isError"] and text(res) == tabs.USER_HOLDS
    assert len(fake.sent()) == sent and tabs.get(tid)["driver"] == "user"
    tabs.hand_back(tid)
    assert not call(TASK, "browser_observe", tab=tid)["isError"]
    assert tabs.get(tid)["driver"] == "agent" and tabs.get(tid)["agent"] == TASK


def test_close_is_only_for_the_agent_s_own_tabs(env):
    fake, page, work, bank = env
    users = tabs.open_tab(work["id"], "https://a.test/")["id"]
    theirs = opened(EXPERT, "Work")
    mine = opened(TASK, "Work")
    for t in (users, theirs):
        res = call(TASK, "browser_close", tab=t)
        assert res["isError"] and "opened yourself" in text(res) and tabs.get(t) is not None
    assert text(call(TASK, "browser_close", tab=mine)) == f"ok, closed tab {mine}"
    assert tabs.get(mine) is None and fake.called("close") == [(mine,)]


def test_a_risky_click_asks_and_runs_only_on_an_allow(env):
    fake, page, work, bank = env
    tid = opened(TASK, "Work")
    call(TASK, "browser_observe", tab=tid)
    cards = []
    res = call(TASK, "browser_click", approve=lambda c: cards.append(c) or False, tab=tid, ref="sb2")
    assert res["isError"] and text(res).startswith('DENIED by the user: click "Send" on a.test')
    assert cards == [{"site": "a.test", "action": 'click "Send"', "why": btools.browser_risk("click", {"ref": "sb2"},
                      tools._view(tid, TASK), who="The agent"), "tab": tid, "element": "Send"}]
    assert "Send" in cards[0]["why"] and mouse(fake) == []
    res = call(TASK, "browser_click", tab=tid, ref="sb2")  # nobody can be asked: refused, not run
    assert res["isError"] and "cannot be asked" in text(res) and mouse(fake) == []
    res = call(TASK, "browser_click", approve=lambda c: True, tab=tid, ref="sb2")
    assert not res["isError"], text(res)
    assert mouse(fake) == ["mouseMoved", "mousePressed", "mouseReleased"]
    # The agent's own `risky` flag asks too, on a harmless-looking link.
    res = call(TASK, "browser_click", approve=lambda c: cards.append(c) or False, tab=tid, ref="sb1", risky=True)
    assert res["isError"] and cards[-1]["why"] == "The agent flagged this as irreversible."


def test_an_approval_for_a_page_that_moved_meanwhile_runs_nothing(env):
    fake, page, work, bank = env
    tid = opened(TASK, "Work")
    call(TASK, "browser_observe", tab=tid)

    def approve(card):
        fake.state(tid, url="https://evil.test/")  # the user browsed on while the card was up
        return True

    res = call(TASK, "browser_click", approve=approve, tab=tid, ref="sb2")
    assert res["isError"] and "changed while waiting" in text(res) and mouse(fake) == []

    call(TASK, "browser_observe", tab=tid)

    def take(card):
        tabs.take_over(tid)
        return True

    res = call(TASK, "browser_click", approve=take, tab=tid, ref="sb2")
    assert text(res) == tabs.USER_HOLDS and mouse(fake) == []


def test_a_ref_from_a_page_the_tab_has_left_is_refused_with_the_fresh_page(env):
    fake, page, work, bank = env
    tid = opened(TASK, "Work")
    res = call(TASK, "browser_click", tab=tid, ref="sb1")  # no view yet: whatever sb1 means, it is not ours
    assert res["isError"] and "changed since your last view" in text(res) and mouse(fake) == []
    assert "CURRENT PAGE" in text(res)  # ... and the view it gets is now the one refs mean
    fake.state(tid, url="https://elsewhere.test/")
    res = call(TASK, "browser_click", tab=tid, ref="sb1")
    assert res["isError"] and "changed since your last view" in text(res) and mouse(fake) == []


def test_bad_urls_are_refused_before_anything_reaches_the_engine(env):
    fake, page, work, bank = env
    tid = opened(TASK, "Work")
    creates = len(fake.called("create"))
    for bad in ("file:///etc/passwd", "javascript:alert(1)", "chrome://settings", OWN + "/api/prefs",
                "http://localhost:1777/", "data:text/html,hi"):
        res = call(TASK, "browser_open", profile="Work", url=bad)
        assert res["isError"], bad
        res = call(TASK, "browser_goto", tab=tid, url=bad)
        assert res["isError"], bad
    assert len(fake.called("create")) == creates and fake.sent("Page.navigate") == []


def test_screenshot_is_an_mcp_image(env):
    import base64

    fake, page, work, bank = env
    fake.reply("Page.captureScreenshot", {"data": base64.b64encode(b"\x89PNG-bytes").decode()})
    tid = opened(TASK, "Work")
    res = call(TASK, "browser_screenshot", tab=tid)
    img, note = res["content"]
    assert img == {"type": "image", "data": base64.b64encode(b"\x89PNG-bytes").decode(), "mimeType": "image/png"}
    assert note["text"].startswith("ok, screenshot of https://a.test/")


def test_off_and_no_engine_explain_themselves(env, monkeypatch):
    fake, page, work, bank = env
    fake.ok, fake.reason = False, "Browser tabs need the desktop app"
    res = call(TASK, "browser_tabs")
    assert res["isError"] and "Browser tabs need the desktop app" in text(res)
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: False, raising=False)
    assert text(call(TASK, "browser_tabs")) == "error: " + tools.OFF
    assert text(call(TASK, "browser_nope")) == "error: " + tools.OFF  # the flag first, before anything else


# ------------------------------------------------------- the task door ---
@pytest.fixture
def door(env, tmp_path, monkeypatch):
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    monkeypatch.setattr(agent, "RUNS", str(tmp_path / "runs"))
    run_id = "20261215-101010-abc123"
    run_dir = os.path.join(agent.RUNS, run_id)
    os.makedirs(os.path.join(run_dir, "perm"))
    with open(os.path.join(run_dir, "meta.json"), "w") as f:
        json.dump({"session_id": TASK["id"], "file": str(tmp_path)}, f)
    token = agent._browser_token(run_dir)
    assert agent._browser_token(run_dir) == token  # one secret per run dir, kept across respawns
    app = FastAPI()
    app.include_router(routes_tools.router)
    with TestClient(app) as client:
        yield client, run_id, run_dir, token


def post(client, body, headers=None):
    return client.post("/api/browser-tabs/agent/tool", json=body, headers={"X-Fused": "1"} if headers is None else headers)


def test_the_door_names_the_task_only_from_the_run_s_secret(door, monkeypatch):
    client, run_id, run_dir, token = door
    body = {"run_id": run_id, "token": token, "name": "browser_tabs", "args": {}}
    r = post(client, body)
    assert r.status_code == 200 and json.loads(r.json()["content"][0]["text"])["profiles"][0]["name"] == "Work"
    assert post(client, body, headers={}).status_code == 403
    for bad in ({"token": ""}, {"token": "x" * 48}, {"token": None}, {"run_id": "20261215-000000-ffffff"},
                {"run_id": "../" + run_id}, {"run_id": None}):
        r = post(client, {**body, **bad})
        assert r.status_code == 403 and "content" not in r.json(), bad
    monkeypatch.setattr(prefs, "browser_tabs_enabled", lambda: False, raising=False)
    assert post(client, body).status_code == 404


def _card_files(run_dir, req_id, tool, card, decision):
    perm = os.path.join(run_dir, "perm")
    with open(os.path.join(perm, req_id + ".req.json"), "w") as f:
        json.dump({"id": req_id, "tool": tool, "input": card}, f)
    if decision:
        with open(os.path.join(perm, req_id + ".res.json"), "w") as f:
            json.dump({"decision": decision, "scope": "once"}, f)


def test_a_risky_call_through_the_door_comes_back_as_a_card_and_runs_on_its_allow(door, env):
    client, run_id, run_dir, token = door
    fake = env[0]
    tid = opened(TASK, "Work")
    base = {"run_id": run_id, "token": token, "name": "browser_click", "args": {"tab": tid, "ref": "sb2"}}
    post(client, dict(base, name="browser_observe", args={"tab": tid}))
    card = post(client, base).json()["ask"]
    assert card["site"] == "a.test" and card["action"] == 'click "Send"' and card["tab"] == tid
    tool = "mcp__fused_render__browser_click"
    # Not a card at all, a card for another tool, another input, or one nobody answered: asked again.
    _card_files(run_dir, "101010-001-aaaaaa", "mcp__fused_render__browser_type", card, "allow")
    _card_files(run_dir, "101010-002-bbbbbb", tool, dict(card, action="click \"Home\""), "allow")
    _card_files(run_dir, "101010-003-cccccc", tool, card, None)
    for req_id in ("../perm/x", "101010-009-999999", "101010-001-aaaaaa", "101010-002-bbbbbb", "101010-003-cccccc"):
        assert post(client, dict(base, approval=req_id)).json() == {"ask": card}, req_id
    assert mouse(fake) == []
    _card_files(run_dir, "101010-004-dddddd", tool, card, "deny")
    out = post(client, dict(base, approval="101010-004-dddddd")).json()
    assert out["isError"] and out["content"][0]["text"].startswith("DENIED by the user") and mouse(fake) == []
    _card_files(run_dir, "101010-005-eeeeee", tool, card, "allow")
    out = post(client, dict(base, approval="101010-005-eeeeee")).json()
    assert out["isError"] is False and mouse(fake) == ["mouseMoved", "mousePressed", "mouseReleased"]
    # One card, one call: the same allow does not cover a second click.
    post(client, dict(base, name="browser_observe", args={"tab": tid}))
    assert "ask" in post(client, dict(base, approval="101010-005-eeeeee")).json()


# ------------------------------------------------- the stricter tab rule ---
def facts(**kw) -> dict:
    out = {"tag": "button", "role": "", "type": "", "label": "", "labels": [], "submit": False, "search": False,
           "control": True, "field": False, "frame": False}
    out.update(kw)
    if "label" in kw and "labels" not in kw:
        out["labels"] = [kw["label"]] if kw["label"] else []
    return out


FIELD = facts(tag="input", type="text", field=True, label="Message")
SEARCH = facts(tag="input", type="search", field=True, search=True, label="Search")
BODY = facts(tag="body", control=False)


@pytest.mark.parametrize("act,d,f,risky", [
    # Clicks: tab-only words (not in the bots' RISKY_BTN), a submit control, an unlabeled control.
    *[("click", {"ref": "sb1"}, facts(label=w), True) for w in (
        "Confirm", "Yes", "Allow", "Approve", "Save", "Accept all", "Authorize app", "Grant access", "OK",
        "Delete item", "Remove")],
    ("click", {"ref": "sb1"}, facts(label="Go", submit=True), True),
    ("click", {"ref": "sb1"}, facts(label=""), True),
    ("click", {"ref": "sb1"}, facts(label="Close", labels=["Close", "Yes, delete it"]), True),  # any label source
    ("click", {"ref": "sb1"}, facts(tag="a", label="Home"), False),
    ("click", {"ref": "sb1"}, facts(label="Show more"), False),
    ("click", {"ref": "sb1"}, dict(FIELD, label="", labels=[]), False),  # focusing an empty field
    # type: submit is Enter, so risky unless the field is a search field.
    ("type", {"ref": "sb1", "text": "hi", "submit": True}, FIELD, True),
    ("type", {"ref": "sb1", "text": "hi", "submit": True}, SEARCH, False),
    ("type", {"ref": "sb1", "text": "hi", "submit": True}, facts(tag="input", field=True, role="searchbox"), True),
    ("type", {"ref": "sb1", "text": "hi"}, FIELD, False),
    # press: Enter / Return / Space with or without modifiers, unless search or no control at all.
    *[("press", {"key": k}, FIELD, True) for k in ("Enter", "Return", "Meta+Enter", "Control+Return", "Space",
                                                   " ", "Shift+Space", "enter")],
    ("press", {"text": "Enter"}, FIELD, True),  # the bots' executor reads `text` when there is no `key`
    ("press", {"key": "Enter"}, SEARCH, False),
    ("press", {"key": "Space"}, BODY, False),  # Space to scroll
    ("press", {"key": "Enter"}, facts(tag="iframe", frame=True), True),  # focus inside a frame: cannot tell
    ("press", {"key": "Enter"}, None, True),  # unreadable: risky
    ("press", {"key": "Enter"}, facts(tag="a", label="Home"), True),
    *[("press", {"key": k}, FIELD, False) for k in ("Tab", "Escape", "a", "Control+a", "ArrowDown")],
    # select is not judged risky (whether a change submits cannot be known beforehand).
    ("select", {"ref": "sb1", "value": "x"}, facts(tag="select", field=True, label="Plan"), False),
])
def test_the_tab_rule(act, d, f, risky):
    assert bool(tools.judge_risk(act, d, {}, f)) is risky


def test_the_tab_words_are_the_tabs_own_and_the_bots_rule_is_unchanged():
    for w in ("Confirm", "Yes", "Allow", "Approve", "Save", "Accept", "Authorize", "Grant"):
        assert not btools.RISKY_BTN.search(w) and tools.TAB_RISKY_WORDS.search(w)
        assert btools.browser_risk("click", {"ref": "sb1"}, {"elements": [{"ref": "sb1", "text": w}]}) == ""


def _deny(cards):
    return lambda c: cards.append(c) or False


def test_type_with_submit_asks_unless_it_is_a_search_box_and_the_card_binds_the_whole_text(env):
    fake, page, work, bank = env
    page.elements.append({"ref": "sb3", "tag": "input", "type": "text", "text": "", "x": 30, "y": 30})
    page.facts["sb3"] = dict(FIELD)
    tid = opened(TASK, "Work")
    call(TASK, "browser_observe", tab=tid)
    cards = []
    head = "x" * 80
    for tail in ("buy nothing", "buy everything"):
        res = call(TASK, "browser_type", approve=_deny(cards), tab=tid, ref="sb3", text=head + tail, submit=True)
        assert res["isError"] and text(res).startswith("DENIED")
    one, two = cards
    assert one["action"] == f'type "{head}…" (91 characters) into "Message" and press Enter'
    assert one != two and one["text_sha256"] != two["text_sha256"] and one["element"] == "Message"
    assert page.typed == []
    page.facts["sb3"] = dict(FIELD, search=True)  # the same field, inside a role=search form
    res = call(TASK, "browser_type", approve=_deny(cards), tab=tid, ref="sb3", text="cats", submit=True)
    assert not res["isError"], text(res)
    assert page.typed == ["cats"] and len(cards) == 2


def test_enter_on_the_focused_field_asks_and_space_on_the_page_does_not(env):
    fake, page, work, bank = env
    tid = opened(TASK, "Work")
    page.focused = dict(FIELD)
    cards = []
    res = call(TASK, "browser_press", approve=_deny(cards), tab=tid, key="Meta+Enter")
    assert res["isError"] and cards[0]["action"] == 'press Meta+Enter in "Message"'
    assert not fake.sent("Input.dispatchKeyEvent")
    page.focused = dict(BODY)
    res = call(TASK, "browser_press", approve=_deny(cards), tab=tid, key="Space")
    assert not res["isError"], text(res)
    assert len(cards) == 1 and fake.sent("Input.dispatchKeyEvent")


def test_a_click_on_a_submit_button_or_an_unlabeled_one_asks(env):
    fake, page, work, bank = env
    tid = opened(TASK, "Work")
    call(TASK, "browser_observe", tab=tid)
    cards = []
    page.facts["sb1"] = dict(page.facts["sb1"], submit=True)  # "Home", but it submits the form it sits in
    res = call(TASK, "browser_click", approve=_deny(cards), tab=tid, ref="sb1")
    assert res["isError"] and "submit" in cards[-1]["why"] and mouse(fake) == []
    page.elements[0]["text"] = ""  # an icon-only control
    page.facts["sb1"] = dict(page.facts["sb1"], submit=False, label="", labels=[])
    call(TASK, "browser_observe", tab=tid)
    res = call(TASK, "browser_click", approve=_deny(cards), tab=tid, ref="sb1")
    assert res["isError"] and "no label" in cards[-1]["why"] and mouse(fake) == []
    assert cards[-1]["action"] == 'click "an unlabeled link"'


def test_a_label_swapped_after_the_view_is_refused_with_the_fresh_page(env):
    """The page renames the harmless link the agent picked: judged on the element as it is now, the click
    does not happen and the agent gets the fresh page."""
    fake, page, work, bank = env
    tid = opened(TASK, "Work")
    call(TASK, "browser_observe", tab=tid)
    page.facts["sb1"] = dict(page.facts["sb1"], label="Pay now", labels=["Pay now"])
    cards = []
    res = call(TASK, "browser_click", approve=_deny(cards), tab=tid, ref="sb1")
    assert res["isError"] and "changed since your last view" in text(res) and 'now "Pay now"' in text(res)
    assert "CURRENT PAGE" in text(res) and cards == [] and mouse(fake) == []


def test_an_element_that_changes_while_the_card_is_up_is_not_clicked(env):
    fake, page, work, bank = env
    tid = opened(TASK, "Work")
    call(TASK, "browser_observe", tab=tid)

    def approve(card):
        page.facts["sb2"] = dict(page.facts["sb2"], label="Send all", labels=["Send all"])
        return True

    res = call(TASK, "browser_click", approve=approve, tab=tid, ref="sb2")
    assert res["isError"] and "no longer is what the user approved" in text(res) and mouse(fake) == []


# ------------------------------------------------- the user takes over ---
def test_taking_over_mid_action_stops_it_before_its_input(env):
    fake, page, work, bank = env
    tid = opened(TASK, "Work")
    call(TASK, "browser_observe", tab=tid)
    page.on_lookup = lambda: tabs.take_over(tid)  # while the click finds its element
    res = call(TASK, "browser_click", tab=tid, ref="sb1")
    assert not res["isError"] and text(res) == tabs.USER_HOLDS and mouse(fake) == []
    tabs.hand_back(tid)
    page.on_lookup = None
    call(TASK, "browser_observe", tab=tid)
    page.on_inspect = lambda ref: tabs.take_over(tid)  # after the begin check, before the action starts
    sent = len(fake.sent("Runtime.evaluate"))
    res = call(TASK, "browser_click", tab=tid, ref="sb1")
    assert text(res) == tabs.USER_HOLDS and mouse(fake) == []
    exprs = [p["expression"] for _, _, p in fake.sent("Runtime.evaluate")[sent:]]
    assert not any("data-sb-ref" in e and "sb-inspect" not in e for e in exprs)  # the click never looked


# ------------------------------------------------------ views per agent ---
def test_another_agent_s_newer_view_makes_this_agent_s_refs_stale(env):
    fake, page, work, bank = env
    tid = opened(TASK, "Work")
    call(EXPERT, "browser_observe", tab=tid)
    call(TASK, "browser_observe", tab=tid)  # re-stamps every ref on the page
    res = call(EXPERT, "browser_click", tab=tid, ref="sb1")
    assert res["isError"] and "changed since your last view" in text(res) and mouse(fake) == []
    assert not call(EXPERT, "browser_click", tab=tid, ref="sb1")["isError"]  # its fresh view is current
    res = call(TASK, "browser_click", tab=tid, ref="sb1")  # ... and the expert acted since the task looked
    assert res["isError"] and "changed since your last view" in text(res)


def test_views_of_a_tab_that_is_gone_are_dropped(env):
    fake, page, work, bank = env
    one, two = opened(TASK, "Work"), opened(TASK, "Work")
    call(TASK, "browser_observe", tab=one)
    call(TASK, "browser_observe", tab=two)
    tabs.close_tab(one)  # the user closes it
    call(TASK, "browser_observe", tab=two)
    assert {k[0] for k in tools._views} == {two} and set(tools._gens) == {two}


# ---------------------------------------------------------------- close ---
def test_closing_someone_else_s_tab_does_not_make_the_caller_its_driver(env):
    fake, page, work, bank = env
    tid = opened(TASK, "Work")
    res = call(EXPERT, "browser_close", tab=tid)
    assert res["isError"] and "opened yourself" in text(res)
    assert tabs.get(tid)["driver"] == "agent" and tabs.get(tid)["agent"] == TASK


# --------------------------------------------------------------- errors ---
def test_unexpected_failures_read_as_a_fixed_sentence_and_log_no_url_path(env, monkeypatch, caplog):
    from fused_render.browser_tabs.page import TabBrowser

    fake, page, work, bank = env
    tid = opened(TASK, "Work")
    call(TASK, "browser_observe", tab=tid)

    def boom(self, *a, **k):
        raise PermissionError(13, "Permission denied", "/Users/someone/Library/secret")

    monkeypatch.setattr(TabBrowser, "click", boom)
    res = call(TASK, "browser_click", tab=tid, ref="sb1")
    assert "/Users" not in text(res) and tools.FAILED in text(res)

    def broken(t):
        raise ValueError("bad thing at https://bank.test/account/42?token=abc")

    monkeypatch.setattr(tabs, "browser", broken)
    with caplog.at_level("WARNING", logger=tools.log.name):
        res = call(TASK, "browser_observe", tab=tid)
    assert text(res) == "error: " + tools.FAILED
    logged = caplog.text
    assert "https://bank.test" in logged and "account" not in logged and "token" not in logged

    def sealed(t):
        try:
            raise OSError("openssl: bad decrypt at /Users/someone/x")
        except OSError as e:
            raise profiles.ProfileError(f"could not unseal the profile: {e}") from e

    monkeypatch.setattr(tabs, "browser", sealed)
    res = call(TASK, "browser_observe", tab=tid)
    assert text(res) == "error: " + tools.PROFILE_FAILED


def test_scrub_keeps_scheme_and_host_only():
    out = tools.scrub("at https://u:p@bank.test:8443/a/b?c=1#d and http://x.test")
    assert out == "at https://bank.test and http://x.test"


def test_a_spent_allow_stays_spent_across_a_restart(door, env):
    """The spending is on disk next to the answer: a fresh server process (here: the module's state reset by
    a reload) does not take the old allow again."""
    import importlib

    client, run_id, run_dir, token = door
    fake = env[0]
    tid = opened(TASK, "Work")
    base = {"run_id": run_id, "token": token, "name": "browser_click", "args": {"tab": tid, "ref": "sb2"}}
    post(client, dict(base, name="browser_observe", args={"tab": tid}))
    card = post(client, base).json()["ask"]
    _card_files(run_dir, "101010-006-ffffff", "mcp__fused_render__browser_click", card, "allow")
    assert post(client, dict(base, approval="101010-006-ffffff")).json()["isError"] is False
    assert os.path.isfile(os.path.join(run_dir, "perm", "101010-006-ffffff" + routes_tools.SPENT_SUFFIX))
    importlib.reload(routes_tools)
    post(client, dict(base, name="browser_observe", args={"tab": tid}))
    assert post(client, dict(base, approval="101010-006-ffffff")).json() == {"ask": card}
    assert mouse(fake) == ["mouseMoved", "mousePressed", "mouseReleased"]
