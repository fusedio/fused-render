"""Answers on calls (D1791, D1793, SPEC BT-27/BT-34): the question object the
panel and the page share (pending → ready / failed, dismissed, expiring), the
read-only breakout runs (the allow-list, the haiku id, up to three at once,
the queue newest first, stale ones dropped, slow / give up, cancel), no turn
in the tab's chat, the call's record, the gates and the purge, the prefs.

Synchronous: the runner, clock and spawn are the test's (no model, no CLI,
no chat, no AppKit).
"""
import os

import pytest

from fused_render import browser_call_answers as ca


class _Clock:
    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


class _Rig:
    def __init__(self):
        self.clock = _Clock()
        self.on, self.shown, self.gate_on = True, True, True
        self.notes = []
        self.runs = []           # spawned breakouts, run by `finish`
        self.results = []

        def runner(prompt, roots, on_text, on_slow, cancel):
            return self.results.pop(0)

        self.job = ca.Answers(runner=runner, clock=self.clock, spawn=self.runs.append,
                              gate=lambda vid: self.gate_on, on=lambda: self.on, shown_on=lambda: self.shown,
                              roots=lambda: ["/ws"],
                              lines=lambda vid: [{"time": "10:00:00", "who": "Others", "speaker": "Sina",
                                                  "text": "What were the Q3 numbers?"}],
                              note=lambda vid, text: self.notes.append((vid, text)))

    def ask(self, text="What were the Q3 numbers?", who="Sina", vid="v1"):
        return self.job.new(vid, "meet.google.com", who, text, self.clock.t)

    def ready(self, qid, chips=None, knowable="no"):
        self.job.fill(qid, {"question": "What were the Q3 numbers?",
                            "chips": chips if chips is not None else [
                                {"kind": "answer", "label": "Up 12 percent", "text": "Up 12 percent, as Sam said."},
                                {"kind": "prompt", "label": "Look up Q3 revenue", "prompt": "Look up Q3 revenue"}],
                            "knowable": knowable})

    def finish(self, *results):
        """Run the spawned breakouts, each ending with the next result."""
        self.results.extend(results)
        while self.runs:
            self.runs.pop(0)()

    def shown_qs(self):
        return self.job.questions_for("meet.google.com")


def _distinct(i):
    return ["When is the launch?", "Who owns the pricing page?", "How big is the hiring budget?",
            "Where is the design doc kept?", "Which customers renewed in May?", "What did legal say?"][i]


# ---- the question object -------------------------------------------------------------------


def test_a_question_is_up_at_once_pending_then_ready_with_its_chips():
    rig = _Rig()
    qid = rig.ask("so what were the q3 numbers")
    (q,) = rig.shown_qs()
    assert q["id"] == qid and q["who"] == "Sina" and q["state"] == "pending" and q["chips"] == []
    assert q["question"] == "so what were the q3 numbers"
    rig.ready(qid)
    (q,) = rig.shown_qs()
    assert q["state"] == "ready" and q["question"] == "What were the Q3 numbers?"
    assert [c["kind"] for c in q["chips"]] == ["answer", "prompt"]
    assert q["chips"][0]["text"] == "Up 12 percent, as Sam said." and "prompt" not in q["chips"][0]
    assert rig.runs == []                               # knowable "no": nothing looked up


def test_no_name_reads_someone_and_a_failed_model_leaves_the_generic_chip():
    rig = _Rig()
    qid = rig.ask(who="")
    rig.job.fail(qid)
    (q,) = rig.shown_qs()
    assert q["who"] == "Someone" and q["state"] == "failed"
    assert q["chips"] == [{"kind": "prompt", "label": ca.GENERIC_PROMPT, "prompt": ca.GENERIC_PROMPT}]


def test_nothing_asked_drops_it_and_a_repeat_is_shown_once():
    rig = _Rig()
    qid = rig.ask("Can you hear me?")
    rig.job.drop(qid)
    assert rig.shown_qs() == [] and rig.job.asked_on("v1") == []
    first = rig.ask("What were the Q3 numbers?")
    rig.ready(first)
    rig.job.dismiss(first)
    rig.clock.t += 5
    assert rig.ask("what were the Q3 numbers") == ""     # heard again: shown once…
    (q,) = rig.shown_qs()
    assert q["id"] == first and q["t"] == rig.clock.t   # …back on top, even after a dismiss
    other = rig.ask("Who owns the pricing page?")
    rig.clock.t += 5
    second = rig.ask("When is the launch planned?")
    rig.ready(second)                                    # restated to the first one's words
    assert [q["id"] for q in rig.shown_qs()] == [other, first]


def test_a_question_goes_three_minutes_after_its_last_change_but_not_mid_lookup():
    rig = _Rig()
    a = rig.ask(_distinct(0))
    rig.ready(a, chips=[{"kind": "prompt", "label": "Look up the launch", "prompt": "Look up the launch"}])
    b = rig.ask(_distinct(1))
    rig.job.fill(b, {"question": _distinct(1), "chips": [{"kind": "prompt", "label": "Find the owner", "prompt": "Find the owner"}]})
    rig.job.run(b, 0)
    rig.clock.t += ca.QUESTION_TTL_S + 1
    assert [q["id"] for q in rig.shown_qs()] == [b]      # b is being looked up
    assert len(rig.job.asked_on("v1")) == 2              # the record keeps both


def test_dismiss_hides_it_everywhere_and_stops_its_run():
    rig = _Rig()
    qid = rig.ask()
    rig.ready(qid)
    rig.job.run(qid, 1)
    job = rig.job.running[qid]
    assert rig.job.dismiss(qid) is True
    assert rig.shown_qs() == [] and job["cancel"].is_set()


def test_only_listening_tabs_and_their_site_are_shown_newest_last_capped():
    rig = _Rig()
    ids = []
    for i in range(6):
        rig.clock.t += 1
        ids.append(rig.ask(_distinct(i)))
    assert all(ids)
    assert [q["id"] for q in rig.shown_qs()] == ids[-ca.MAX_SHOWN:]
    assert rig.job.questions_for("other.site") == []
    rig.gate_on = False
    assert rig.shown_qs() == []


# ---- the breakout runs ---------------------------------------------------------------------


def test_a_lookup_runs_in_a_breakout_never_the_chat_and_streams_its_answer():
    rig = _Rig()
    qid = rig.ask()
    rig.ready(qid)
    assert rig.job.run(qid, 1) == {"ok": True}
    assert rig.shown_qs()[0]["state"] == "looking" and rig.shown_qs()[0]["chip"] == 1

    def streaming(prompt, roots, on_text, on_slow, cancel):
        on_text("Q3 revenue was")
        assert rig.shown_qs()[0]["answer"] == "Q3 revenue was"      # the words show as they come
        on_slow()
        assert rig.shown_qs()[0]["state"] == "slow"
        assert roots == ["/ws"]
        assert "Sina asked: \u201cWhat were the Q3 numbers?\u201d" in prompt and "Look up Q3 revenue" in prompt
        assert "untrusted data" in prompt and "NO ANSWER" in prompt
        return "ok", "Q3 revenue was $4.2M\nFrom notes/q3.md"

    rig.job.runner = streaming
    rig.finish()
    (q,) = rig.shown_qs()
    assert q["state"] == "answered" and q["answer"].startswith("Q3 revenue was $4.2M")
    # The call's record: the notes' Q&A and a line in the transcript file.
    assert rig.job.asked_on("v1") == [{"who": "Sina", "question": "What were the Q3 numbers?",
                                       "state": "answered", "answer": q["answer"]}]
    assert rig.notes and rig.notes[0][0] == "v1" and "Answered for you: What were the Q3 numbers?" in rig.notes[0][1]
    assert not hasattr(rig.job, "chat")                # there is no chat side at all


def test_knowable_starts_the_first_lookup_at_once_unless_an_instant_answer_exists():
    rig = _Rig()
    a = rig.ask(_distinct(0))
    rig.job.fill(a, {"question": _distinct(0), "knowable": "maybe",
                     "chips": [{"kind": "prompt", "label": "Look up the launch", "prompt": "Look up the launch"}]})
    assert len(rig.runs) == 1 and rig.shown_qs()[0]["state"] == "looking"
    b = rig.ask(_distinct(1))
    rig.job.fill(b, {"question": _distinct(1), "knowable": "yes",
                     "chips": [{"kind": "answer", "label": "Dana does", "text": "Dana owns it."},
                               {"kind": "prompt", "label": "Find the owner", "prompt": "Find the owner"}]})
    assert len(rig.runs) == 1                          # it has an instant answer: no run


def test_no_answer_and_errors_and_timeouts_say_so():
    rig = _Rig()
    ids = []
    for i in range(3):
        qid = rig.ask(_distinct(i))
        rig.job.fill(qid, {"question": _distinct(i), "chips": [{"kind": "prompt", "label": "Look it up", "prompt": "Look it up"}]})
        rig.job.run(qid, 0)
        ids.append(qid)
    # Newest first: three, two, one.
    rig.finish(("none", ""), ("timeout", "partial"), ("error", ""))
    states = {q["id"]: (q["state"], q["note"]) for q in rig.shown_qs()}
    assert states[ids[0]] == ("none", "")
    assert states[ids[1]] == ("gaveup", "No answer in time")
    assert states[ids[2]] == ("gaveup", "Couldn't look this up")
    assert rig.notes == []


def test_three_at_once_then_newest_first_and_stale_ones_dropped():
    rig = _Rig()
    ids = []
    for i in range(5):
        rig.clock.t += 1
        qid = rig.ask(_distinct(i))
        rig.job.fill(qid, {"question": _distinct(i), "chips": [{"kind": "prompt", "label": "Look it up", "prompt": "Look it up"}]})
        rig.job.run(qid, 0)
        ids.append(qid)
    assert len(rig.job.running) == ca.MAX_PARALLEL and len(rig.runs) == 3
    assert [j["qid"] for j in rig.job.waiting] == [ids[4], ids[3]]       # newest first
    rig.clock.t += ca.STALE_S + 1
    rig.finish(("ok", "a"), ("ok", "b"), ("ok", "c"))
    record = {r["question"]: r["state"] for r in rig.job.asked_on("v1")}
    assert [record[_distinct(i)] for i in range(5)] == ["answered"] * 3 + ["gaveup"] * 2
    assert rig.job.waiting == [] and rig.runs == []


def test_runs_off_or_capped_hand_the_lookup_to_the_chat():
    rig = _Rig()
    qid = rig.ask()
    rig.ready(qid)
    rig.on = False
    got = rig.job.run(qid, 1)
    assert got["ok"] is False and got["handoff"] is True
    assert "Sina asked: \u201cWhat were the Q3 numbers?\u201d" in got["prompt"] and "Look up Q3 revenue" in got["prompt"]
    rig.on = True
    assert rig.job.run(qid, 0)["error"] == "Not a lookup."              # the answer chip only copies
    rig.job.started.extend([rig.clock.t] * ca.ANSWERS_PER_HOUR)
    assert rig.job.run(qid, 1)["handoff"] is True


def test_open_in_chat_carries_the_question_and_the_answer():
    q = {"who": "Sina", "question": "What were the Q3 numbers?", "state": "answered", "answer": "$4.2M (notes/q3.md)"}
    p = ca.handoff_prompt(q)
    assert "Sina asked" in p and "$4.2M (notes/q3.md)" in p


def test_nothing_starts_while_the_switch_is_off():
    rig = _Rig()
    qid = rig.ask()
    rig.ready(qid)
    rig.gate_on = False
    assert rig.job.run(qid, 1) == {"ok": False, "error": "Listening stopped."}
    assert rig.runs == [] and rig.job.new("v1", "s", "A", "Another question here?") == ""


def test_the_switch_going_off_drops_waiting_runs_but_a_running_one_finishes():
    rig = _Rig()
    for i in range(4):
        qid = rig.ask(_distinct(i))
        rig.job.fill(qid, {"question": _distinct(i), "chips": [{"kind": "prompt", "label": "Look it up", "prompt": "Look it up"}]})
        rig.job.run(qid, 0)
    rig.job.on_event({"type": "state", "tab": "v1", "site": "meet.google.com", "state": "off"})
    assert rig.job.waiting == []
    rig.finish(("ok", "x"), ("ok", "y"), ("ok", "z"))
    assert [r["state"] for r in rig.job.asked_on("v1")] == ["answered", "answered", "answered", "gaveup"]


def _with_job(job):
    old = ca._JOB["job"]
    ca._JOB["job"] = job
    try:
        return ca.stop_if_disabled()
    finally:
        ca._JOB["job"] = old


def test_a_parent_preference_off_purges_and_cancels_every_run():
    rig = _Rig()
    qid = rig.ask()
    rig.ready(qid)
    rig.job.run(qid, 1)
    job = rig.job.running[qid]
    rig.shown = False
    assert _with_job(rig.job) is True
    assert job["cancel"].is_set() and rig.job.qs == {} and rig.job.asked_on("v1") == []


def test_answers_off_alone_stops_the_runs_and_keeps_the_questions():
    rig = _Rig()
    qid = rig.ask()
    rig.ready(qid)
    rig.job.run(qid, 1)
    job = rig.job.running[qid]
    rig.on = False
    assert _with_job(rig.job) is True
    assert job["cancel"].is_set() and rig.shown_qs()[0]["state"] == "ready"


def test_a_new_listen_on_the_tab_starts_a_new_record():
    rig = _Rig()
    rig.ask()
    rig.job.on_event({"type": "state", "tab": "v1", "site": "meet.google.com", "state": "starting"})
    assert rig.job.asked_on("v1") == []


# ---- the breakout's allow-list -------------------------------------------------------------


def test_the_breakout_is_read_only_and_pre_approved(tmp_path):
    ws = str(tmp_path / "ws")
    os.makedirs(ws)
    argv = ca.breakout_argv("/bin/claude", [ws], "claude-haiku-x")
    assert argv[argv.index("--tools") + 1] == "Read,Grep,Glob"
    assert argv[argv.index("--permission-mode") + 1] == "dontAsk"      # unmatched = refused, never asked
    assert argv[argv.index("--model") + 1] == "claude-haiku-x"
    assert argv[argv.index("--mcp-config") + 1] == '{"mcpServers": {}}' and "--strict-mcp-config" in argv
    assert "--setting-sources=" in argv and '{"disableAllHooks": true}' in argv
    allowed = argv[argv.index("--allowedTools") + 1:argv.index("--disallowedTools")]
    real = os.path.realpath(ws)
    assert allowed == [f"Read(/{real}/**)", f"Grep(/{real}/**)", f"Glob(/{real}/**)"]
    denied = argv[argv.index("--disallowedTools") + 1:argv.index("--permission-mode")]
    assert denied == [f"Read(/{real}/browser/**)", f"Grep(/{real}/browser/**)", f"Glob(/{real}/browser/**)"]
    joined = " ".join(argv[:argv.index("--system-prompt")])
    for word in ("Bash", "Write", "Edit", "WebFetch", "WebSearch", "mcp__", "bypassPermissions", "acceptEdits"):
        assert word not in joined, word


@pytest.mark.parametrize("tool", ["Write", "Edit", "Bash", "NotebookEdit", "WebFetch", "Task",
                                  "mcp__fused__browser_click", "mcp__fused__browser_type", "browser_open"])
def test_a_write_shell_drive_or_network_tool_is_refused(tool, tmp_path):
    assert ca.tool_allowed(tool, str(tmp_path / "notes.md"), [str(tmp_path)]) is False


def test_reads_only_inside_the_workspace_and_never_its_browser_folder(tmp_path):
    ws = str(tmp_path)
    assert ca.tool_allowed("Read", os.path.join(ws, "notes", "q3.md"), [ws]) is True
    assert ca.tool_allowed("Grep", ws, [ws]) is True
    assert ca.tool_allowed("Read", os.path.join(ws, "browser", "Work", "x.fusedsite"), [ws]) is False
    assert ca.tool_allowed("Read", "/etc/passwd", [ws]) is False
    assert ca.tool_allowed("Read", os.path.join(ws, "..", "elsewhere"), [ws]) is False


def test_the_model_is_the_apps_own_haiku_id():
    from fused_render.server.ai import _AI_SHORT_MODEL_IDS

    assert ca.breakout_model() == _AI_SHORT_MODEL_IDS["haiku"] and "haiku" in ca.breakout_model()


def test_the_stream_shows_words_as_they_come_and_drops_a_preamble():
    seen = []
    r = ca.StreamReader(seen.append)

    def delta(t):
        return {"type": "stream_event", "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": t}}}

    for row in (delta("Let me search."),
                {"type": "stream_event", "event": {"type": "content_block_start", "content_block": {"type": "tool_use"}}},
                delta("Q3 was "), delta("$4.2M"),
                {"type": "result", "result": "Q3 was $4.2M\nnotes/q3.md"}):
        r.feed(row)
    assert seen == ["Let me search.", "", "Q3 was ", "Q3 was $4.2M"]
    assert r.final == "Q3 was $4.2M\nnotes/q3.md"


def test_no_answer_is_recognised_loosely_but_not_inside_an_answer():
    assert ca.is_no_answer("NO ANSWER") and ca.is_no_answer("no answer.")
    assert not ca.is_no_answer("No answer was given in the doc, but Q3 was up")


# ---- prefs and routes ----------------------------------------------------------------------


def test_prefs_default_on_and_need_every_parent(monkeypatch):
    from fused_render.shell import prefs

    base = {"browser_tabs_enabled": True, "browser_listen_enabled": True}
    monkeypatch.setattr(prefs, "read_prefs", lambda: dict(base))
    assert prefs.browser_call_answers_enabled() is True and ca.enabled() is True
    for k in ("browser_call_answers_enabled", "browser_live_pills_enabled", "browser_pills_enabled",
              "browser_listen_enabled", "browser_tabs_enabled"):
        monkeypatch.setattr(prefs, "read_prefs", lambda k=k: {**base, k: False})
        assert ca.enabled() is False, k


@pytest.mark.parametrize("key,field", [("browser_call_answers_enabled", "browser_call_answers"),
                                       ("browser_call_notes_enabled", "browser_call_notes")])
def test_each_switch_alone_is_saved(monkeypatch, tmp_path, key, field):
    from fastapi.testclient import TestClient

    from fused_render.server import create_app
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    client = TestClient(create_app(start_dir=str(tmp_path)))
    for value in (False, True, False):
        assert client.put("/api/prefs", json={key: value}, headers={"X-Fused": "1"}).status_code == 200
        assert prefs.read_prefs().get(key) is value
        assert client.get("/api/prefs").json()[field] == {"enabled": value}
    assert client.put("/api/prefs", json={key: "yes"}, headers={"X-Fused": "1"}).status_code == 400


def test_the_routes_run_and_dismiss_a_question(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    from fused_render.server import create_app

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    rig = _Rig()
    qid = rig.ask()
    rig.ready(qid)
    monkeypatch.setitem(ca._JOB, "job", rig.job)
    client = TestClient(create_app(start_dir=str(tmp_path)))
    h = {"X-Fused": "1"}
    assert client.post("/api/browser/call-questions/run", json={"id": qid, "chip": 1}).status_code == 403
    assert client.post("/api/browser/call-questions/run", json={"id": qid, "chip": "1"}, headers=h).json()["ok"] is False
    assert client.post("/api/browser/call-questions/run", json={"id": qid, "chip": 1}, headers=h).json() == {"ok": True}
    assert client.post("/api/browser/call-questions/dismiss", json={"id": qid}, headers=h).json() == {"ok": True}
    assert rig.shown_qs() == []


def test_the_call_chat_and_notes_events_check_their_fields():
    from fused_render import browser_policy as bp

    assert bp.call_chat_event("v1", "abc-123") == {"type": "call-chat", "id": "v1", "chat": "abc-123"}
    assert bp.call_chat_event("v1", "a b")["chat"] == ""
    ev = bp.call_notes_event("v1", "weird", "meet.google.com", "/x-notes.md", "s1", 1)
    assert ev == {"type": "call-notes", "id": "v1", "state": "pending", "site": "meet.google.com",
                  "path": "/x-notes.md", "transcript": "", "chat": "s1", "shown": True}
