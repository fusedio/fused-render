"""Learning in a place: which conversations wait, what the run is given, and what lands (the folder's memory merged,
the lessons in the expert's inbox, one commit). The run itself is a stand-in that edits the scratch folder as a
session would: no model is spawned."""
from _experts_conftest import *  # noqa: F401,F403
import hashlib
import json
import os
import time

import pytest

from fused_render import claude_spawn
from fused_render.experts import chat, history, notes, paths, place_learn, places, scheduler, store, update


def _row(kind, text, **extra):
    return json.dumps({"type": kind, "timestamp": "2026-11-19T10:00:00Z", **extra,
                       "message": {"content": [{"type": "text", "text": text}]}})


class World:
    """An expert living in `proj`, its place, and a fake agent: `act(folder, prompt)` is what the next learning
    run does in its scratch folder (None: the run fails before its turn ends)."""

    def __init__(self, tmp_path):
        self.tmp = tmp_path
        self.spawns = []
        self.act = lambda folder, prompt: "Nothing new."
        self.live = []

    def transcript(self, target, sid):
        folder = self.tmp / "tx" / hashlib.sha1(os.path.realpath(target).encode()).hexdigest()[:10]
        return str(folder / f"{sid}.jsonl")

    def say(self, target, sid, *rows, age=60.0):
        """Append `rows` to conversation `sid` of `target`, last written `age` seconds ago."""
        path = self.transcript(target, sid)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "a") as f:
            f.write("".join(r + "\n" for r in rows))
        os.utime(path, (time.time() - age,) * 2)
        return path

    def spawn(self, target, prompt, mode, **kw):
        sid = f"learn{len(self.spawns) + 1}"
        seen = {os.path.relpath(os.path.join(d, n), target): open(os.path.join(d, n)).read()
                for d, _, names in os.walk(target) for n in names}
        self.spawns.append({"target": target, "prompt": prompt, "mode": mode, "kw": kw, "files": seen, "sid": sid})
        reply = self.act(target, prompt)
        self.spawns[-1]["ok"] = reply is not None
        if reply is not None:
            self.say(target, sid, _row("user", prompt), _row("assistant", reply))
        return {"run_id": f"run-{sid}", "session_id": sid}

    def ready(self, agent, run_id, on_tick=None):
        """The poll that sees the turn end: `agent._poll` calls `history.turn_ended` for a clean one."""
        last = self.spawns[-1]
        if last["ok"]:
            assert history.turn_ended(last["target"], last["sid"]) is True


@pytest.fixture
def world(tmp_path, monkeypatch):
    w = World(tmp_path)
    monkeypatch.setattr(chat, "transcript", w.transcript)
    monkeypatch.setattr(store, "live_runs", lambda home: list(w.live))
    monkeypatch.setattr(claude_spawn, "spawn_helper", w.spawn)
    monkeypatch.setattr(claude_spawn, "record_session_when_ready", w.ready)
    monkeypatch.setattr(place_learn, "_launch", lambda fn: fn())  # the cycle runs inline, to its end
    monkeypatch.setattr(place_learn, "_RUNNING", set())
    monkeypatch.setattr(place_learn, "_SEEN", {})
    monkeypatch.setattr(update, "_RUNNING", set())
    proj = tmp_path / "proj"
    proj.mkdir()
    (proj / "canvas.toml").write_text("")
    (proj / "README.md").write_text("# Sales canvas\nCharts of sales.\n")
    w.s = store.update(make_expert().id, places=["has:canvas.toml"])
    w.proj = str(proj)
    w.p = places.ensure(w.s, w.proj)
    return w


def _memory(p, text=None):
    path = os.path.join(p.home, "memory.md")
    if text is not None:
        open(path, "w").write(text)
    return open(path).read()


def _writes(memory=None, lessons=None, reply="I looked at the folder."):
    def act(folder, prompt):
        if memory is not None:
            open(os.path.join(folder, "memory.md"), "w").write(memory)
        if lessons is not None:
            open(os.path.join(folder, "lessons.md"), "w").write(lessons)
        return reply
    return act


# ------------------------------------------------------------------ sources ---
def test_a_place_learns_from_its_chat_and_the_folder_s_tasks(world, tmp_path):
    w, s, p = world, world.s, world.p
    assert place_learn.waiting(s, p) == [] and place_learn.count(s, p) == 0
    w.say(p.home, "chat1", _row("user", "Remember: parquet here"), _row("assistant", "Noted."))
    w.say(w.proj, "task1", _row("user", "Fix the sales chart"), _row("assistant", "Fixed."))
    # A turn's end notes its conversation: the chat's from the place's folder, a task's from the folder it lives in.
    assert history.turn_ended(p.home, "chat1") is True  # committed here, as a home's turn is
    assert history.turn_ended(w.proj, "task1") is False  # the agent commits a task's turn itself
    history.turn_ended(w.proj, "task1")  # once per conversation
    got = place_learn.waiting(s, p)
    assert [(x["kind"], x["title"]) for x in got] == [("task", "Fix the sales chart"), ("chat", "Remember: parquet here")]
    assert all(x["at"] > 0 for x in got) and set(got[0]) == {"kind", "title", "at"}
    rec = places.state(p)["sources"]["task1"]
    assert rec["path"] == w.transcript(w.proj, "task1") and rec["line"] == 0 and rec["waiting"] is True
    # Not this place's: a task in a subfolder (another transcript folder), one elsewhere, a session that is not there.
    os.makedirs(os.path.join(w.proj, "sub"))
    other = tmp_path / "other"
    other.mkdir()
    w.say(os.path.join(w.proj, "sub"), "sub1", _row("user", "In the subfolder"))
    w.say(str(other), "else1", _row("user", "Elsewhere"))
    place_learn.note(s, p, "sub1", os.path.join(w.proj, "sub"), "task")
    place_learn.note(s, p, "else1", str(other), "task")
    place_learn.note(s, p, "ghost", w.proj, "task")
    assert history.turn_ended(str(other), "else1") is False
    assert place_learn.count(s, p) == 2
    # The expert's own main chat is not a place's conversation.
    w.say(s.home, "main1", _row("user", "Hello"), _row("assistant", "Hi."))
    chat.record_start(s.id, "main", "main1")
    assert history.turn_ended(s.home, "main1") is True and place_learn.count(s, p) == 2
    assert [n["kind"] for n in notes.list(s)] == ["chat"]  # its pointer goes to the expert's inbox, as before


def test_a_task_nobody_polled_is_found_by_listing(world):
    w, s, p = world, world.s, world.p
    w.say(w.proj, "quiet1", _row("user", "Ran with no page open"), _row("assistant", "Done."), age=3600)
    w.say(w.proj, "helper", _row("assistant", "no user spoke"), age=3600)  # a helper's session: not a conversation
    w.say(w.proj, "old", _row("user", "Long ago"), age=place_learn.LOOKBACK_S + 3600)  # before the first look
    w.say(w.proj, "fresh", _row("user", "Still being written"), age=0)  # its turn end will tell
    place_learn.discover(s, p, force=True)
    assert [c["sid"] for c in place_learn.conversations(s, p)] == ["quiet1"]
    assert place_learn.waiting(s, p)[0] == {"kind": "task", "title": "Ran with no page open",
                                           "at": place_learn.waiting(s, p)[0]["at"]}


def test_a_record_must_be_one_of_the_place_s_own_transcripts(world, tmp_path):
    """`state.json` is the place's session's to write: a record pointing anywhere else is never read."""
    w, s, p = world, world.s, world.p
    secret = tmp_path / "secret.jsonl"
    secret.write_text(_row("user", "the password is hunter2") + "\n")
    w.say(w.proj, "task1", _row("user", "Real one"))
    place_learn.note(s, p, "task1", w.proj, "task")
    places.change(p, lambda d: d["sources"].update(
        planted={"path": str(secret), "line": 0, "kind": "task", "title": "x", "at": 1, "waiting": True},
        junk="not a record", missing={"path": w.transcript(w.proj, "nope"), "line": 0, "waiting": True}))
    assert [c["sid"] for c in place_learn.conversations(s, p)] == ["task1"]
    assert places.state(p)["sources"]["planted"]["waiting"] is False
    assert place_learn.digest(s, p) is True
    assert "hunter2" not in json.dumps(w.spawns[0]["files"])


def test_a_waiting_conversation_survives_the_folder_being_away(world):
    w, s, p = world, world.s, world.p
    w.say(w.proj, "task1", _row("user", "Fix it"))
    place_learn.note(s, p, "task1", w.proj, "task")
    os.rename(w.proj, w.proj + "-moved")  # away for a moment
    assert place_learn.conversations(s, p) == []  # not offered while it cannot be told apart
    assert places.state(p)["sources"]["task1"]["waiting"] is True  # … but still waiting
    os.rename(w.proj + "-moved", w.proj)
    assert [c["sid"] for c in place_learn.conversations(s, p)] == ["task1"]


@needs_git
def test_each_chat_commits_its_own_turn(world):
    w, s, p = world, world.s, world.p
    _memory(p, "- [2026-12-15] parquet here\n")  # the place's chat wrote it; no page has polled that turn yet
    w.say(s.home, "main1", _row("user", "Hello from the main chat"), _row("assistant", "Hi."))
    chat.record_start(s.id, "main", "main1")
    open(os.path.join(s.home, "memory.md"), "w").write("- [2026-12-15] a general fact\n")
    history.turn_ended(s.home, "main1")
    show = lambda: history._git(s.home, "show", "--format=%s", "--name-only", "HEAD").stdout.split()  # noqa: E731
    assert show()[0] == "Chat:" and "memory.md" in show() and not any(n.startswith("places/") for n in show())
    w.say(p.home, "chat1", _row("user", "Remember parquet"), _row("assistant", "Noted."))
    assert history.turn_ended(p.home, "chat1") is True
    rel = os.path.relpath(os.path.join(p.home, "memory.md"), s.home)
    assert history._git(s.home, "log", "-1", "--format=%s").stdout.strip() == "Chat in proj: Remember parquet"
    assert rel in show()
    row = history.changes(s.home)[0]  # a place's memory is knowledge: listed in Learned
    assert row["label"] == "Chat in proj: Remember parquet" and row["changed"] and row["facts"]["added"] == 1
    assert history.learned(s.home, row["sha"]) == {}  # a chat's turn, not a learning run


# ------------------------------------------------------------------ the run ---
@needs_git
def test_a_run_reads_excerpts_and_lands_memory_and_lessons(world):
    w, s, p = world, world.s, world.p
    _memory(p, "- [2026-01-01] the sales chart reads sales.parquet\n")
    history.commit(s.home, "Chat in proj: memory", ["places"])
    w.say(p.home, "chat1", _row("user", "Always label the axes here"), _row("assistant", "Will do."))
    w.say(w.proj, "task1", _row("user", "Fix the sales chart"), _row("assistant", "Fixed with a legend."),
          json.dumps({"type": "assistant", "message": {"content": [
              {"type": "tool_use", "name": "Bash", "input": {"command": "cat /etc/secret-output"}}]}}))
    place_learn.note(s, p, "chat1", p.home, "chat")
    place_learn.note(s, p, "task1", w.proj, "task")
    w.act = _writes(memory="- [2026-01-01] the sales chart reads sales.parquet\n- [2026-12-15] label the axes\n",
                    lessons="- [here] Label every chart's axes.\n- [worked] A legend fixes an unreadable chart.\n"
                            "- [guess] not a tag\n- not a lesson\n",
                    reply="The chart was fixed.\nI now remember to label the axes.")
    assert place_learn.digest(s, p) is True

    (run,) = w.spawns
    assert run["target"] == paths.digest_dir(s.id, p.id) and not os.path.exists(run["target"])  # scratch, removed
    assert run["kw"]["expert"] == f"{s.id}:digest.{p.id}" and run["mode"] == "acceptEdits"
    assert run["kw"]["isolate_mcp"] is True and (run["kw"]["model"], run["kw"]["backend"]) == ("sonnet", "claude")
    assert "the folder proj" in run["prompt"] and "{" not in run["prompt"].replace("{evidence}", "")
    files = run["files"]
    assert files["memory.md"] == "- [2026-01-01] the sales chart reads sales.parquet\n"
    assert "canvas.toml" in files["folder.md"] and "Charts of sales." in files["folder.md"]
    assert "@memory.md" not in files["CLAUDE.md"]
    convs = sorted(n for n in files if n.startswith("conversations/"))
    assert convs == ["conversations/01-chat-chat1.md", "conversations/02-task-task1.md"]
    assert "USER: Always label the axes here" in files[convs[0]] and "Your own chat with the user" in files[convs[0]]
    assert "A task in this folder" in files[convs[1]] and "CLAUDE: Fixed with a legend." in files[convs[1]]
    assert "Bash: cat /etc/secret-output" in files[convs[1]]  # a tool call is one line, its output never copied

    assert _memory(p).endswith("- [2026-12-15] label the axes\n")
    (note,) = notes.list(s)
    assert (note["kind"], note["title"]) == ("lessons", "proj") and note["text"].startswith("# Lessons from proj\n")
    assert "- [here] Label every chart's axes." in note["text"] and "- [worked] A legend" in note["text"]
    assert "guess" not in note["text"] and "not a lesson" not in note["text"] and w.proj in note["text"]
    st = places.state(p)
    assert st["run"] is None and st["last_digest"] > 0
    assert all(not r["waiting"] and r["line"] > 0 for r in st["sources"].values())
    assert place_learn.waiting(s, p) == []
    # One commit, listed as a learning run with its reply, and counted as knowledge.
    row = history.changes(s.home)[0]
    assert row["label"] == "Folder memory: proj" and row["changed"] is True and row["facts"]["added"] == 1
    assert row["said"].startswith("The chart was fixed.")
    assert history.learned(s.home, row["sha"]) == {
        "reply": "The chart was fixed.\nI now remember to label the axes.", "read": []}
    assert "+- [2026-12-15] label the axes" in history.diff(s.home, row["sha"])
    assert history.change_facts(s.home, row["sha"])["facts"][0]["text"].endswith("label the axes")
    # More said in a conversation: it waits again, and the next run reads only the new part.
    w.say(w.proj, "task1", _row("user", "Now make it blue"), _row("assistant", "Blue."), age=30)
    place_learn.note(s, p, "task1", w.proj, "task")
    w.act = _writes()
    place_learn.digest(s, p)
    (again,) = [t for n, t in w.spawns[1]["files"].items() if n.startswith("conversations/")]
    assert "USER: Now make it blue" in again and "Fix the sales chart\n" not in again.split("\n", 2)[2]


@needs_git
def test_what_the_place_wrote_meanwhile_is_kept_and_no_line_is_doubled(world):
    w, s, p = world, world.s, world.p
    _memory(p, "- [2026-01-01] a\n- [2026-01-02] b")  # no final newline, as an editor may leave it
    w.say(w.proj, "task1", _row("user", "Fix it"))
    place_learn.note(s, p, "task1", w.proj, "task")

    def act(folder, prompt):
        _memory(p, "- [2026-01-01] a\n- [2026-01-02] b\n- [2026-12-15] from the chat")  # the chat, meanwhile
        open(os.path.join(folder, "memory.md"), "w").write("- [2026-01-01] a\n- [2026-01-02] b\n- [2026-12-15] from the run")
        return "Done."
    w.act = act
    assert place_learn.digest(s, p) is True
    lines = _memory(p).splitlines()
    assert sorted(lines) == ["- [2026-01-01] a", "- [2026-01-02] b", "- [2026-12-15] from the chat",
                             "- [2026-12-15] from the run"] and _memory(p).endswith("\n")
    assert history.merge_lines("a\nb", "a\nb", "a\nb\n") == "a\nb\n"  # the same line with and without its newline
    # The chat's own line is a change of its own in the Learned list, not folded into the run's.
    assert [r["label"] for r in history.changes(s.home)][:2] == ["Folder memory: proj", "Chat in proj: memory"]


@needs_git
def test_a_failed_run_changes_nothing_and_what_waited_still_waits(world):
    w, s, p = world, world.s, world.p
    _memory(p, "- [2026-01-01] a\n")
    w.say(w.proj, "task1", _row("user", "Fix it"))
    place_learn.note(s, p, "task1", w.proj, "task")
    w.act = lambda folder, prompt: open(os.path.join(folder, "memory.md"), "w").write("- wiped\n") and None
    assert place_learn.digest(s, p) is False  # its turn never ended cleanly
    assert _memory(p) == "- [2026-01-01] a\n" and notes.list(s) == []
    st = places.state(p)
    assert st["run"] is None and st["last_digest"] > 0 and st["sources"]["task1"]["waiting"] is True
    assert not os.path.exists(paths.digest_dir(s.id, p.id))
    # Still going when the poll gave up: stopped, and nothing lands.
    from fused_render.claude_agent import agent_module

    agent, ended = agent_module(), []
    orig = agent._cancel_run
    agent._cancel_run = lambda run_id, interrupt_first=True: ended.append(run_id)
    try:
        w.act = _writes(memory="- wiped\n")
        w.live = [{"run_id": "run-learn2"}]
        assert place_learn.digest(s, p) is False and ended == ["run-learn2"]
    finally:
        agent._cancel_run = orig
        w.live = []
    assert _memory(p) == "- [2026-01-01] a\n"
    # A run that lost its way: a rewrite that drops most of a sizeable memory, an oversized one, a link.
    big = "".join(f"- [2026-01-01] fact {i}\n" for i in range(20))
    _memory(p, big)
    for bad in ("- [2026-01-01] fact 0\n", "x" * (place_learn.MEMORY_CAP + 1)):
        w.act = _writes(memory=bad)
        assert place_learn.digest(s, p) is True and _memory(p) == big
        w.say(w.proj, "task1", _row("user", "More"), age=30)  # read by now: something new for the next run
        place_learn.note(s, p, "task1", w.proj, "task")

    def link(folder, prompt):
        os.remove(os.path.join(folder, "memory.md"))
        os.symlink("/etc/hostname", os.path.join(folder, "memory.md"))
        os.symlink("/etc/hostname", os.path.join(folder, "lessons.md"))
        return "Done."
    w.act = link
    assert place_learn.digest(s, p) is True and _memory(p) == big and notes.list(s) == []


def test_a_task_the_place_started_opens_with_its_own_brief(world):
    """Its first message is the brief the expert wrote, not the user: labelled on a first reading only. What the
    user says later in that conversation is the user's."""
    w, s, p = world, world.s, world.p
    places.change(p, lambda d: d["tasks"].append({"entry_id": "e1", "head": "Fix the chart. You know: parquet only"}))
    w.say(w.proj, "task1", _row("user", "Fix the chart. You know: parquet only, never csv."), _row("assistant", "Ok."))
    w.say(w.proj, "task2", _row("user", "The user's own task"), _row("assistant", "Ok."))
    for sid in ("task1", "task2"):
        place_learn.note(s, p, sid, w.proj, "task")
    place_learn.digest(s, p)
    mine, theirs = (w.spawns[0]["files"][f"conversations/0{i}-task-task{i}.md"] for i in (1, 2))
    assert place_learn.BRIEF_LABEL + "Fix the chart." in mine and "A task YOU started" in mine
    assert "The user spoke 0 time(s)" in mine
    assert place_learn.BRIEF_LABEL not in theirs and "USER: The user's own task" in theirs
    w.say(w.proj, "task1", _row("user", "Use the wide layout from now on"), _row("assistant", "Ok."), age=30)
    place_learn.note(s, p, "task1", w.proj, "task")
    place_learn.digest(s, p)
    (later,) = [t for n, t in w.spawns[1]["files"].items() if n.startswith("conversations/")]
    assert "USER: Use the wide layout from now on" in later and place_learn.BRIEF_LABEL not in later


def test_the_run_is_not_shown_a_folder_that_no_longer_checks_out(world, tmp_path):
    w, s, p = world, world.s, world.p
    w.say(p.home, "chat1", _row("user", "Hello there"), _row("assistant", "Hi."))
    place_learn.note(s, p, "chat1", p.home, "chat")
    (tmp_path / "proj" / "README.md").write_text("the password is hunter2")
    store.update(s.id, places=["has:other.toml"])  # the user's patterns no longer put it there
    place_learn.digest(store.get(s.id), places.get(s, p.id))
    assert "hunter2" not in json.dumps(w.spawns[0]["files"])
    assert w.spawns[0]["files"]["folder.md"] == "The folder is not on this machine right now.\n"


def test_the_pane_s_save_merges_with_a_run_that_landed_meanwhile(world):
    w, s, p = world, world.s, world.p
    _memory(p, "- a\n- b\n")
    assert place_learn.write_memory(p, "- a\n- b\n- mine") == "- a\n- b\n- mine\n"  # no base: a plain replace
    _memory(p, "- a\n- b\n- from a run\n")
    if history.available():
        assert sorted(place_learn.write_memory(p, "- a\n- b\n- mine\n", base="- a\n- b\n").splitlines()) == [
            "- a", "- b", "- from a run", "- mine"]
    assert place_learn.write_memory(p, "- only\n", base=_memory(p)) == "- only\n"  # nothing moved: the draft wins
    for bad in (None, 3, "x" * (place_learn.MEMORY_CAP + 1)):
        with pytest.raises(ValueError):
            place_learn.write_memory(p, bad)
    assert _memory(p) == "- only\n"


# --------------------------------------------------------------------- when ---
def test_the_timer_runs_due_places_before_the_update(world, monkeypatch):
    w, s, p = world, world.s, world.p
    order = []
    monkeypatch.setattr(place_learn, "digest", lambda spec, place: order.append(("digest", place.id)))
    monkeypatch.setattr(update, "start", lambda spec: order.append(("update", spec.id)) or True)
    monkeypatch.setattr(update, "settle", lambda spec: None)
    now = time.time()
    scheduler.tick()
    assert order == []  # nothing waits anywhere
    w.say(w.proj, "task1", _row("user", "Fix it"))
    place_learn.note(s, p, "task1", w.proj, "task")
    notes.add(s, "t", 'Note from task "x"', "x")
    assert [x.id for x in place_learn.due(s, now)] == [p.id]
    scheduler.tick()
    assert order == [("digest", p.id), ("update", s.id)]  # the folder first, then the expert's own
    # Within a day of its last run a place is not due; the update alone is asked.
    places.change(p, lambda d: d.update(last_digest=now))
    assert place_learn.due(s, now) == [] and [x.id for x in place_learn.due(s, now + place_learn.DAY_S)] == [p.id]
    del order[:]
    scheduler.tick()
    assert order == [("update", s.id)]
    # While a cycle is going the tick leaves the expert alone.
    place_learn._RUNNING.add(os.path.normpath(s.home))
    del order[:]
    scheduler.tick()
    assert order == [] and place_learn.learning(s)


def test_learn_now_runs_the_waiting_digests_then_the_update(world, monkeypatch):
    w, s, p = world, world.s, world.p
    order = []
    monkeypatch.setattr(place_learn, "digest", lambda spec, place: order.append(("digest", place.id)))
    monkeypatch.setattr(update, "start", lambda spec: order.append(("update", spec.id)) or bool(notes.list(spec)))
    assert place_learn.learn_now(s) is False and order == [("update", s.id)]  # neither has anything
    notes.add(s, "t", 'Note from task "x"', "x")
    del order[:]
    assert place_learn.learn_now(s) is True and order == [("update", s.id)]  # the inbox alone: the update as before
    # A second folder: every waiting place first, the one waiting longest first, then the update, whatever the
    # places' last-run times.
    proj2 = w.tmp / "proj2"
    proj2.mkdir()
    (proj2 / "canvas.toml").write_text("")
    p2 = places.ensure(s, str(proj2))
    w.say(str(proj2), "t2", _row("user", "Older"), age=600)
    w.say(w.proj, "t1", _row("user", "Newer"), age=60)
    place_learn.discover(s, p, force=True), place_learn.discover(s, p2, force=True)
    places.change(p, lambda d: d.update(last_digest=time.time()))
    del order[:]
    assert place_learn.learn_now(s) is True
    assert order == [("digest", p2.id), ("digest", p.id), ("update", s.id)]
    # Busy while either is learning.
    for running in (place_learn._RUNNING, update._RUNNING):
        running.add(os.path.normpath(s.home))
        with pytest.raises(update.Busy):
            place_learn.learn_now(s)
        running.clear()
    place_learn._RUNNING.add(os.path.normpath(s.home))
    with pytest.raises(update.Busy):
        place_learn.start(s, [p])
    place_learn._RUNNING.clear()
    assert place_learn.start(s, []) is False


def test_one_folder_s_failure_does_not_stop_the_others(world, monkeypatch):
    w, s, p = world, world.s, world.p
    order = []

    def digest(spec, place):
        order.append(place.id)
        raise RuntimeError("boom")
    monkeypatch.setattr(place_learn, "digest", digest)
    assert place_learn.start(s, [p, p], then=lambda: order.append("then")) is True
    assert order == [p.id, p.id, "then"] and not place_learn.learning(s)


def test_a_run_the_server_restarted_under_is_cleared(world):
    w, s, p = world, world.s, world.p
    scratch = paths.digest_dir(s.id, p.id)
    os.makedirs(scratch)
    places.change(p, lambda d: d.update(run={"session": "x", "dir": scratch, "started": 1}))
    place_learn._RUNNING.add(os.path.normpath(s.home))
    place_learn.settle(s)
    assert places.state(p)["run"] and os.path.isdir(scratch)  # this server's own cycle: left alone
    place_learn._RUNNING.clear()
    place_learn.settle(s)
    assert places.state(p)["run"] is None and not os.path.exists(scratch)


@needs_git
def test_the_update_is_told_how_to_weigh_lessons_only_when_some_wait(world, monkeypatch):
    w, s, p = world, world.s, world.p
    monkeypatch.setattr(update, "_watch", lambda spec, run_id: None)
    notes.add(s, "t", 'Note from task "x"', "x")
    update.start(s)
    assert "Lessons from" not in w.spawns[-1]["prompt"] and "{lessons}" not in w.spawns[-1]["prompt"]
    update._RUNNING.clear()
    chat.change(s.home, lambda d: d.update(update=None))
    history.drop(s.home, paths.learn_dir(s.id))
    notes.add(s, p.id, "Lessons from proj", "- [here] Label the axes.")
    update.start(s)
    assert update.LESSONS in w.spawns[-1]["prompt"]


def test_a_task_in_the_folder_is_not_queued_for_the_expert_s_own_run_too(world, tmp_path):
    """The folder's learning run reads that conversation and sends up what holds elsewhere; a second pointer in
    the expert's inbox would fold the folder's own facts into the shared memory."""
    w, s = world, world.s
    w.say(w.proj, "intask", _row("user", "Add a chart"), _row("assistant", "Done."))
    update.point(s, "intask", w.proj, "task")
    assert notes.list(s) == []
    # A task that works in a SUBFOLDER keeps its transcript where no place reads: the expert's own run takes it.
    sub = os.path.join(w.proj, "sub")
    os.makedirs(sub)
    w.say(sub, "insub", _row("user", "Fix the chart in sub"), _row("assistant", "Done."))
    assert place_learn.covers(s, w.proj, "intask") and not place_learn.covers(s, sub, "insub")
    update.point(s, "insub", sub, "task")
    assert [n["kind"] for n in notes.list(s)] == ["task"]
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    w.say(str(elsewhere), "other", _row("user", "A question on canvases"), _row("assistant", "Answered."))
    update.point(s, "other", str(elsewhere), "task")
    assert [n["kind"] for n in notes.list(s)] == ["task", "task"]
