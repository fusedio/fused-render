"""Answers on calls (D1791, D1793, SPEC BT-27/BT-34): the question object the
panel and the page share — up at once with ways to answer from its own words,
staying until dismissed / added / the call ends / 10 minutes (never removed
by a failure), the best way answering by itself (not for small talk, once,
de-duped), and each question's own read-only breakout session (resumed for
"do this instead", Expand, Shorter, Ask; nothing in the tab's chat until Add
to chat; hidden from Tasks; files removed at the end; cancelled on prefs).

Synchronous: the runner, clock, spawn and timers are the test's (no model,
no CLI, no chat, no AppKit).
"""
import json
import os

import pytest

from fused_render import browser_call_answers as ca
from fused_render import browser_live_pills as lp


class _Clock:
    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


class _Rig:
    def __init__(self):
        self.clock = _Clock()
        self.on, self.shown_pref, self.gate_on, self.open = True, True, True, True
        self.notes, self.forgot, self.specs = [], [], []
        self.runs = []           # spawned breakouts, run by `finish`
        self.timers = []
        self.results = []

        def runner(spec, on_text, on_slow, cancel):
            self.specs.append(spec)
            r = self.results.pop(0)
            return r(spec, on_text, on_slow, cancel) if callable(r) else r

        self.job = ca.Answers(runner=runner, clock=self.clock, spawn=self.runs.append,
                              later=lambda d, fn: self.timers.append((d, fn)),
                              gate=lambda vid: self.gate_on, shown=lambda vid: self.open,
                              on=lambda: self.on, shown_on=lambda: self.shown_pref,
                              roots=lambda: {"files": "/ws", "chats": "/chats"}, cwd=lambda vid: "/home/call-breakouts/" + vid,
                              lines=lambda vid: [{"time": "10:00:00", "who": "Others", "speaker": "Sina",
                                                  "text": "What were the Q3 numbers?"}],
                              note=lambda vid, text: self.notes.append((vid, text)),
                              forget=self.forgot.append)

    def ask(self, text="What were the Q3 numbers?", who="Sina", vid="v1"):
        return self.job.new(vid, "meet.google.com", who, text, self.clock.t, lp.local_approaches(text))

    def model(self, qid, instant="", for_person=True, question="What were the Q3 numbers?"):
        self.job.fill(qid, {"question": question, "for_person": for_person, "instant": instant,
                            "approaches": [{"kind": "files", "label": "Look up Q3 revenue in my files"},
                                           {"kind": "chats", "label": "Search my past chats for Q3 revenue"}]})

    def finish(self, *results):
        """Run the spawned breakouts in turn, each ending with the next result."""
        self.results.extend(results)
        while self.runs:
            self.runs.pop(0)()

    def fire(self):
        timers, self.timers = self.timers, []
        for _d, fn in timers:
            fn()

    def qs(self):
        return self.job.questions_for("meet.google.com")

    def q(self, qid):
        return next(r for r in self.qs() if r["id"] == qid)


def _distinct(i):
    return ["When is the launch?", "Who owns the pricing page?", "How big is the hiring budget?",
            "Where is the design doc kept?", "Which customers renewed in May?", "What did legal say?"][i]


# ---- up at once, and it stays -------------------------------------------------------------


def test_a_question_is_up_at_once_with_ways_from_its_own_words():
    rig = _Rig()
    qid = rig.ask("so what were the q3 numbers")
    (q,) = rig.qs()
    assert q["id"] == qid and q["who"] == "Sina" and q["state"] == "pending" and q["answers"] == []
    assert [a["label"] for a in q["approaches"]] == ["Look up q3 numbers in my files",
                                                     "Search my past chats for q3 numbers"]


def test_the_model_restates_and_the_best_way_answers_by_itself():
    rig = _Rig()
    qid = rig.ask()
    rig.model(qid)
    (q,) = rig.qs()
    assert q["state"] == "ready" and q["approaches"][0]["label"] == "Look up Q3 revenue in my files"
    assert [a["state"] for a in q["answers"]] == ["looking"] and len(rig.runs) == 1


def test_an_instant_answer_from_the_call_is_shown_and_nothing_runs():
    rig = _Rig()
    qid = rig.ask()
    rig.model(qid, instant="Up 12% on Q2, as Sam said.")
    (q,) = rig.qs()
    assert q["answers"] == [{"kind": "instant", "label": "From the call", "state": "answered",
                             "text": "Up 12% on Q2, as Sam said.", "note": ""}]
    assert rig.runs == []


def test_small_talk_never_runs_by_itself_but_stays():
    rig = _Rig()
    qid = rig.ask("How are you doing today?")
    rig.fire()                                         # the model is silent: the local check says social
    assert rig.runs == []
    rig.model(qid, for_person=False, question="How are you doing today?")
    rig.job.drop(qid)
    (q,) = rig.qs()
    assert q["for_person"] is False and rig.runs == []


def test_a_silent_model_lets_the_local_best_way_run_after_three_seconds():
    rig = _Rig()
    qid = rig.ask()
    (delay, _fn), = rig.timers
    assert delay == ca.FALLBACK_S
    rig.fire()
    assert len(rig.runs) == 1 and "Look up Q3 numbers in my files" in rig.job.running[qid]["prompt"]


def test_a_failed_model_keeps_the_block_and_its_ways_and_runs_the_best():
    rig = _Rig()
    qid = rig.ask()
    rig.job.fail(qid, "RuntimeError")
    (q,) = rig.qs()
    assert q["state"] == "ready" and q["approaches"][0]["kind"] == "files" and len(rig.runs) == 1


def test_nothing_ever_removes_the_block_but_dismiss_add_call_end_or_ten_minutes():
    rig = _Rig()
    qid = rig.ask()
    rig.model(qid)
    rig.finish(("error", "", "exit 1: bad flag"))     # the lookup fails…
    rig.job.drop(qid)                                   # …a late "nothing asked"…
    rig.clock.t += 9 * 60                               # …nine minutes…
    for _ in range(240):                                # …and a poll every second
        assert [r["id"] for r in rig.qs()] == [qid]
    assert rig.q(qid)["answers"][-1] == {"kind": "files", "label": "Look up Q3 revenue in my files",
                                         "state": "gaveup", "text": "", "note": "Couldn't look this up"}
    rig.clock.t += 61
    assert rig.qs() == []                               # ten minutes after its last change


def test_a_passing_listen_error_never_hides_it_only_the_call_ending_does():
    rig = _Rig()
    qid = rig.ask()
    rig.gate_on = False                                 # an "error" state: no sends, still shown
    assert [r["id"] for r in rig.qs()] == [qid]
    rig.job.on_event({"type": "state", "tab": "v1", "site": "meet.google.com", "state": "off"})
    assert rig.qs() == [] and rig.job.asked_on("v1")[0]["question"] == "What were the Q3 numbers?"


def test_a_repeat_within_two_minutes_is_shown_and_looked_up_once():
    rig = _Rig()
    first = rig.ask()
    rig.model(first)
    rig.clock.t += 30
    assert rig.ask("what were the Q3 numbers") == ""
    assert rig.q(first)["t"] == rig.clock.t            # back on top
    other = rig.ask(_distinct(1))
    rig.model(other)                                    # restated to the first one's words
    assert [r["id"] for r in rig.qs()] == [first] and len(rig.runs) == 1
    rig.clock.t += ca.REPEAT_S + 1
    assert rig.ask("what were the Q3 numbers") != ""


# ---- the breakout session -----------------------------------------------------------------


def test_one_session_per_question_resumed_for_every_follow_up():
    rig = _Rig()
    qid = rig.ask()
    rig.model(qid)
    rig.finish(("ok", "Q3 revenue was $4.2M.\nSource: notes/q3.md"))
    first = rig.specs[0]
    assert first["resume"] is False and first["cwd"] == "/home/call-breakouts/v1"
    assert "Sina asked: \u201cWhat were the Q3 numbers?\u201d" in first["prompt"] and "untrusted data" in first["prompt"]
    rig.job.act(qid, "expand")
    rig.finish(("ok", "More: up 12% on Q2, led by EU.\nSource: notes/q3.md"))
    rig.job.act(qid, "run", 1)                          # do this instead: the past chats
    rig.finish(("none", "", ""))
    rig.job.act(qid, "ask", text="And Q2?")
    rig.finish(("ok", "Q2 was $3.75M.\nSource: notes/q2.md"))
    sessions = {s["session"] for s in rig.specs}
    assert len(sessions) == 1 and [s["resume"] for s in rig.specs] == [False, True, True, True]
    assert rig.specs[1]["prompt"] == ca.FOLLOW_UPS["expand"] and "Try another way" in rig.specs[2]["prompt"]
    assert "And Q2?" in rig.specs[3]["prompt"] and "Sina asked" not in rig.specs[3]["prompt"]
    assert [(a["kind"], a["state"]) for a in rig.q(qid)["answers"]] == [
        ("files", "answered"), ("expand", "answered"), ("chats", "none"), ("ask", "answered")]


def test_do_this_instead_cancels_and_replaces_expand_waits_behind():
    rig = _Rig()
    qid = rig.ask()
    rig.model(qid)
    going = rig.job.running[qid]
    rig.job.act(qid, "expand")
    assert rig.q(qid)["answers"][-1]["state"] == "queued" and len(rig.runs) == 1     # behind it
    rig.job.act(qid, "run", 1)
    assert going["cancel"].is_set()
    states = [(a["kind"], a["state"], a["note"]) for a in rig.q(qid)["answers"]]
    assert states == [("files", "stopped", "Replaced"), ("expand", "stopped", "Replaced"), ("chats", "queued", "")]
    rig.finish(("cancelled", "", ""), ("ok", "From chats: $4.2M\nSource: a chat"))
    assert rig.q(qid)["answers"][-1]["state"] == "answered"
    # The first run never finished, so the "instead" run started its own session.
    assert rig.specs[-1]["resume"] is False and "Sina asked" in rig.specs[-1]["prompt"]


def test_a_follow_up_with_no_session_carries_the_whole_question():
    rig = _Rig()
    qid = rig.ask()
    rig.model(qid, instant="Up 12% on Q2.")
    rig.job.act(qid, "shorter")
    rig.finish(("ok", "Up 12%.\nSource: the call"))
    assert rig.specs[0]["resume"] is False and "Sina asked" in rig.specs[0]["prompt"]
    assert "Up 12% on Q2." in rig.specs[0]["prompt"] and ca.FOLLOW_UPS["shorter"] in rig.specs[0]["prompt"]


def test_nothing_reaches_the_tab_chat_until_add_to_chat_which_closes_the_breakout():
    rig = _Rig()
    qid = rig.ask()
    rig.model(qid)
    rig.finish(("ok", "Q3 revenue was $4.2M.\nSource: notes/q3.md"))
    assert not hasattr(rig.job, "chat") and not hasattr(ca, "browser_call_chat")
    session = rig.specs[0]["session"]
    assert rig.job.act(qid, "added") == {"ok": True}
    assert rig.forgot == [session] and rig.q(qid)["added"] is True
    assert rig.job.act(qid, "expand")["ok"] is False   # closed


def test_the_call_ending_cancels_runs_and_removes_every_breakout_session():
    rig = _Rig()
    a, b = rig.ask(_distinct(0)), rig.ask(_distinct(1))
    rig.fire()
    running = list(rig.job.running.values())
    rig.job.on_event({"type": "state", "tab": "v1", "site": "meet.google.com", "state": "off"})
    assert all(j["cancel"].is_set() for j in running)
    assert sorted(rig.forgot) == sorted(j["session"] for j in running) and rig.qs() == []


def test_session_files_are_removed_by_id(tmp_path, monkeypatch):
    proj = tmp_path / "projects" / "-x-call-breakouts-v1"
    proj.mkdir(parents=True)
    (proj / "11111111-2222-3333-4444-555555555555.jsonl").write_text("{}\n")
    (proj / "other.jsonl").write_text("{}\n")
    monkeypatch.setattr(ca, "chats_root", lambda: str(tmp_path / "projects"))
    assert ca.remove_session_files("11111111-2222-3333-4444-555555555555") == 1
    assert ca.remove_session_files("../x") == 0 and (proj / "other.jsonl").exists()


def test_breakout_sessions_are_never_tasks(tmp_path, monkeypatch):
    from fused_render.server.routers import tasks
    from fused_render.shell import storage

    monkeypatch.setattr(storage, "base_home_dir", lambda: str(tmp_path / "home"))
    cwd = str(tmp_path / "home" / "call-breakouts" / "w3")
    assert ca.is_breakout_workdir(cwd) and ca.is_breakout_workdir(str(tmp_path / "home" / "branches" / "b" / "call-breakouts" / "w3"))
    assert not ca.is_breakout_workdir(str(tmp_path / "home" / "call-breakouts"))
    assert not ca.is_breakout_workdir(str(tmp_path / "work"))
    transcript = tmp_path / "s.jsonl"
    transcript.write_text(json.dumps({"type": "user", "cwd": cwd, "sessionId": "s",
                                      "message": {"role": "user", "content": "hi"}}) + "\n")
    assert tasks._call_breakout_session({"path": str(transcript)}) is True
    other = tmp_path / "o.jsonl"
    other.write_text(json.dumps({"type": "user", "cwd": str(tmp_path / "work"), "sessionId": "o",
                                 "message": {"role": "user", "content": "hi"}}) + "\n")
    assert tasks._call_breakout_session({"path": str(other)}) is False


# ---- limits -------------------------------------------------------------------------------


def test_three_at_once_one_per_question_newest_first_and_stale_ones_dropped():
    rig = _Rig()
    ids = []
    for i in range(5):
        rig.clock.t += 1
        qid = rig.ask(_distinct(i))
        rig.job.fail(qid)
        ids.append(qid)
    assert len(rig.job.running) == ca.MAX_PARALLEL and len(rig.runs) == 3
    assert [j["qid"] for j in rig.job.waiting] == [ids[4], ids[3]]       # newest first
    rig.clock.t += ca.STALE_S + 1
    rig.finish(("ok", "a"), ("ok", "b"), ("ok", "c"))
    record = {r["question"]: r["state"] for r in rig.job.asked_on("v1")}
    assert [record[_distinct(i)] for i in range(5)] == ["answered"] * 3 + ["gaveup"] * 2


def test_slow_then_timeout_and_streaming_words():
    rig = _Rig()
    qid = rig.ask()
    rig.model(qid)

    def slow(spec, on_text, on_slow, cancel):
        on_text("Q3 revenue was")
        assert rig.q(qid)["answers"][-1]["text"] == "Q3 revenue was"
        on_slow()
        assert rig.q(qid)["answers"][-1]["state"] == "slow"
        return "timeout", "Q3 revenue was", ""

    rig.finish(slow)
    assert rig.q(qid)["answers"][-1]["state"] == "gaveup" and rig.q(qid)["answers"][-1]["note"] == "No answer in time"
    assert rig.job.act(qid, "retry") == {"ok": True}
    rig.finish(("ok", "Q3 revenue was $4.2M."))
    assert rig.q(qid)["answers"][-1]["state"] == "answered"


def test_the_cap_leaves_tap_to_look_this_up_which_hands_to_the_chat():
    rig = _Rig()
    rig.job.started.extend([rig.clock.t] * ca.ANSWERS_PER_HOUR)
    qid = rig.ask()
    rig.model(qid)
    assert rig.q(qid)["answers"] == [{"kind": "files", "label": "Look up Q3 revenue in my files",
                                      "state": "capped", "text": "", "note": "Hourly limit reached"}]
    got = rig.job.act(qid, "run", 0)
    assert got["handoff"] is True and "Sina asked" in got["prompt"]


def test_runs_off_hand_to_the_chat_and_nothing_starts_while_the_switch_is_off():
    rig = _Rig()
    qid = rig.ask()
    rig.on = False
    rig.fire()
    assert rig.runs == []
    assert rig.job.act(qid, "run", 0)["handoff"] is True
    rig.on, rig.gate_on = True, False
    assert rig.job.act(qid, "run", 0) == {"ok": False, "error": "Listening stopped."}
    assert rig.job.new("v1", "s", "A", "Another question here?") == ""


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
    rig.model(qid)
    job = rig.job.running[qid]
    rig.shown_pref = False
    assert _with_job(rig.job) is True
    assert job["cancel"].is_set() and rig.job.qs == {} and rig.job.asked_on("v1") == []
    assert rig.forgot == [job["session"]]


def test_answers_off_alone_stops_the_runs_and_keeps_the_questions():
    rig = _Rig()
    qid = rig.ask()
    rig.model(qid)
    job = rig.job.running[qid]
    rig.on = False
    assert _with_job(rig.job) is True
    assert job["cancel"].is_set() and rig.q(qid)["answers"][-1]["state"] == "stopped"


def test_dismiss_hides_it_and_stops_its_run():
    rig = _Rig()
    qid = rig.ask()
    rig.model(qid)
    job = rig.job.running[qid]
    assert rig.job.act(qid, "dismiss") == {"ok": True}
    assert rig.qs() == [] and job["cancel"].is_set()


# ---- the breakout's allow-list ------------------------------------------------------------


def test_the_breakout_is_read_only_pre_approved_and_owns_its_session(tmp_path):
    ws, chats = str(tmp_path / "ws"), str(tmp_path / "chats")
    os.makedirs(ws)
    os.makedirs(chats)
    argv = ca.breakout_argv("/bin/claude", {"files": ws, "chats": chats}, "claude-haiku-x", "sid-1", False)
    assert argv[argv.index("--session-id") + 1] == "sid-1" and "--resume" not in argv
    assert "--no-session-persistence" not in argv
    again = ca.breakout_argv("/bin/claude", {"files": ws}, "claude-haiku-x", "sid-1", True)
    assert again[again.index("--resume") + 1] == "sid-1" and "--session-id" not in again
    assert argv[argv.index("--tools") + 1] == "Read,Grep,Glob"
    assert argv[argv.index("--permission-mode") + 1] == "dontAsk"
    assert argv[argv.index("--model") + 1] == "claude-haiku-x" and argv[argv.index("--effort") + 1] == "low"
    assert argv[argv.index("--mcp-config") + 1] == '{"mcpServers": {}}' and "--strict-mcp-config" in argv
    assert "--setting-sources=" in argv and '{"disableAllHooks": true}' in argv
    allowed = argv[argv.index("--allowedTools") + 1:argv.index("--disallowedTools")]
    w, c = os.path.realpath(ws), os.path.realpath(chats)
    assert allowed == [f"Read(/{w}/**)", f"Grep(/{w}/**)", f"Glob(/{w}/**)",
                       f"Read(/{c}/**)", f"Grep(/{c}/**)", f"Glob(/{c}/**)"]
    denied = argv[argv.index("--disallowedTools") + 1:argv.index("--permission-mode")]
    assert denied == [f"Read(/{w}/browser/**)", f"Grep(/{w}/browser/**)", f"Glob(/{w}/browser/**)"]
    joined = " ".join(argv[:argv.index("--system-prompt")])
    for word in ("Bash", "Write", "Edit", "WebFetch", "WebSearch", "mcp__", "bypassPermissions", "acceptEdits"):
        assert word not in joined, word


@pytest.mark.parametrize("tool", ["Write", "Edit", "Bash", "NotebookEdit", "WebFetch", "Task",
                                  "mcp__fused__browser_click", "mcp__fused__browser_type", "browser_open"])
def test_a_write_shell_drive_or_network_tool_is_refused(tool, tmp_path):
    assert ca.tool_allowed(tool, str(tmp_path / "notes.md"), [str(tmp_path)]) is False


def test_reads_only_inside_the_roots_and_never_the_browser_folder(tmp_path):
    ws = str(tmp_path)
    assert ca.tool_allowed("Read", os.path.join(ws, "notes", "q3.md"), [ws], ws) is True
    assert ca.tool_allowed("Read", os.path.join(ws, "browser", "Work", "x.fusedsite"), [ws], ws) is False
    assert ca.tool_allowed("Read", "/etc/passwd", [ws], ws) is False


def test_the_model_is_the_apps_own_haiku_id():
    from fused_render.server.ai import _AI_SHORT_MODEL_IDS

    assert ca.breakout_model() == _AI_SHORT_MODEL_IDS["haiku"] and "haiku" in ca.breakout_model()


def test_the_real_runner_spawns_the_cli_it_builds_and_reads_its_stream(tmp_path, monkeypatch):
    """The real `cli_runner` against a FAKE claude that records its argv and
    answers in stream-json (no model, no network, no sound)."""
    import stat
    import sys
    import threading

    from fused_render.claude_spawn import load_agent

    log = tmp_path / "argv.json"
    fake = tmp_path / "claude"
    fake.write_text(
        "#!%s\nimport json, sys\n"
        "open(%r, 'w').write(json.dumps(sys.argv[1:]))\n"
        "sys.stdin.readline()\n"
        "ev = lambda t: print(json.dumps({'type': 'stream_event', 'event': {'type': 'content_block_delta', "
        "'delta': {'type': 'text_delta', 'text': t}}}), flush=True)\n"
        "ev('Q3 was '); ev('$4.2M.')\n"
        "print(json.dumps({'type': 'result', 'subtype': 'success', 'result': 'Q3 was $4.2M.\\nSource: q3.md'}), flush=True)\n"
        % (sys.executable, str(log)))
    fake.chmod(fake.stat().st_mode | stat.S_IEXEC)
    agent = load_agent()
    monkeypatch.setattr(agent, "_claude_bin", lambda: str(fake))
    seen = []
    cwd = tmp_path / "cwd"
    cwd.mkdir()
    got = ca.cli_runner({"prompt": "hi", "roots": {"files": str(tmp_path)}, "cwd": str(cwd),
                         "session": "11111111-2222-3333-4444-555555555555", "resume": False},
                        seen.append, lambda: None, threading.Event())
    assert got == ("ok", "Q3 was $4.2M.\nSource: q3.md", "")
    assert seen == ["Q3 was ", "Q3 was $4.2M."]
    argv = json.loads(log.read_text())
    assert argv[:2] == ["-p", "--input-format"] and "--session-id" in argv and "dontAsk" in argv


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


def test_the_route_acts_on_a_question(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    from fused_render.server import create_app

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    rig = _Rig()
    qid = rig.ask()
    monkeypatch.setitem(ca._JOB, "job", rig.job)
    client = TestClient(create_app(start_dir=str(tmp_path)))
    h = {"X-Fused": "1"}
    url = "/api/browser/call-questions/act"
    assert client.post(url, json={"id": qid, "op": "run", "approach": 0}).status_code == 403
    assert client.post(url, json={"id": qid, "op": "run", "approach": "0"}, headers=h).json()["ok"] is False
    assert client.post(url, json={"id": qid, "op": "nuke"}, headers=h).json()["ok"] is False
    assert client.post(url, json={"id": qid, "op": "run", "approach": 1}, headers=h).json() == {"ok": True}
    assert client.post(url, json={"id": qid, "op": "dismiss"}, headers=h).json() == {"ok": True}
    assert rig.qs() == []


def test_the_call_chat_and_notes_events_check_their_fields():
    from fused_render import browser_policy as bp

    assert bp.call_chat_event("v1", "abc-123") == {"type": "call-chat", "id": "v1", "chat": "abc-123"}
    assert bp.call_chat_event("v1", "a b")["chat"] == ""
