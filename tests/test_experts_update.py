"""Learning: due from the inbox alone; a conversation's inbox entry is a pointer written once; a run is a fresh
session in its own working tree, given exactly its entries; sessions in the home go on beside it; a clean end lands
on what the home holds by then and moves the start lines on; a failed one changes nothing."""
from _experts_conftest import *  # noqa: F401,F403
import json
import os
from types import SimpleNamespace

import pytest

from fused_render import claude_spawn
from fused_render.claude_agent import agent_module
from fused_render.experts import chat, history, notes, paths, store, update

WATCH = update._watch  # the world fixture stubs it


def _row(kind, text):
    return json.dumps({"type": kind, "timestamp": "2026-11-19T10:00:00Z",
                       "message": {"content": [{"type": "text", "text": text}]}})


@pytest.fixture
def world(tmp_path, monkeypatch):
    """Transcripts by session id (`files[sid] = [rows]`), no live run, and a recorded spawn."""
    files, spawns = {}, []

    def transcript(target, sid):
        path = tmp_path / f"{sid}.jsonl"
        path.write_text("".join(r + "\n" for r in files.get(sid, [])))
        return str(path)

    def spawn(target, prompt, mode, **kw):
        spawns.append((target, prompt, mode, kw))
        return {"run_id": "run1", "session_id": "learn1"}

    monkeypatch.setattr(chat, "transcript", transcript)
    monkeypatch.setattr(store, "live_runs", lambda home: [])
    monkeypatch.setattr(claude_spawn, "spawn_helper", spawn)
    monkeypatch.setattr(claude_spawn, "record_session_when_ready", lambda agent, run_id: None)
    monkeypatch.setattr(update, "_watch", lambda spec, run_id: None)  # tested on its own below
    monkeypatch.setattr(update, "LAND_WAIT_S", 0)
    monkeypatch.setattr(update, "_RUNNING", set())
    # What the chat's pills open on for a session: the run uses it.
    agent = SimpleNamespace(_defaults=lambda file, sid: {"model": "haiku" if sid else "", "effort": "low" if sid else ""})
    monkeypatch.setattr(claude_spawn, "load_agent", lambda: agent)
    return files, spawns


def test_due_only_with_something_in_the_inbox(world):
    _, spawns = world
    s = make_expert()
    assert not update.due(s, 10 ** 10)
    assert update.start(s) is False and spawns == []
    notes.add(s, "t", 'Note from task "x"', "x")
    assert update.due(s, 10 ** 10)
    update.start(s)
    assert not update.due(s, 10 ** 10)  # running


def test_conversations_get_one_pointer_each(world, tmp_path):
    files, _ = world
    s = make_expert()
    chat.record_start(s.id, "main", "main1")
    files["main1"] = [_row("user", "<terminal-hint>{}</terminal-hint>\nRemember parquet"), _row("assistant", "Done.")]
    files["brk1"] = [_row("user", 'From 2 messages of their main chat titled "Fix the canvas". Why parquet?'),
                     _row("assistant", "Columnar.")]
    assert history.turn_ended(s.home, "main1") is True and history.turn_ended(s.home, "brk1") is True
    history.turn_ended(s.home, "brk1")  # one pointer per conversation
    by_kind = {n["kind"]: n for n in notes.list(s)}
    assert set(by_kind) == {"chat", "breakout"}
    assert by_kind["chat"]["title"] == "Remember parquet"  # the app's own blocks are not the user's words
    assert by_kind["breakout"]["title"] == "Fix the canvas"
    assert by_kind["breakout"]["text"].endswith(f"Transcript: {tmp_path / 'brk1.jsonl'}\nFrom line: 1\n")
    assert "Columnar" not in by_kind["breakout"]["text"]  # a pointer, not a copy

    files["task1"] = [_row("user", "Fix the canvas")]
    assert history.turn_ended(str(tmp_path), "task1") is False  # not one that used the expert: nothing
    update.point(s, "task1", str(tmp_path), "task")  # its first tool call
    assert history.turn_ended(str(tmp_path), "task1") is False  # the agent commits a task's turn itself
    assert sorted(n["kind"] for n in notes.list(s)) == ["breakout", "chat", "task"]


def _write(folder, rel, text, mode="w"):
    os.makedirs(os.path.dirname(os.path.join(folder, rel)), exist_ok=True)
    with open(os.path.join(folder, rel), mode) as f:
        f.write(text)


def _read(folder, rel):
    with open(os.path.join(folder, rel)) as f:
        return f.read()


def _run(s, files, reply="I added that parquet wins."):
    """Start a run on what waits; answer its tree. `_end` is its clean end."""
    assert update.start(s) is True
    files["learn1"] = [_row("user", update.PROMPT), _row("assistant", reply)]
    return chat.load(s.home)["update"]["dir"]


def _end(s, tree):
    assert history.turn_ended(tree, "learn1") is True  # its clean end: marked only
    WATCH(s, "run1")


@needs_git
def test_a_run_is_a_fresh_session_given_exactly_its_entries(world, tmp_path):
    files, spawns = world
    s = make_expert()
    chat.record_start(s.id, "main", "main1")
    files["task1"] = [_row("user", "Fix it"), _row("assistant", "Fixed.")]
    update.point(s, "task1", str(tmp_path), "task")
    tree = _run(s, files)
    ((target, prompt, mode, kw),) = spawns
    (entry,) = notes.list(s)
    # In its own working tree of the home, which holds the entries.
    assert (target, mode) == (paths.learn_dir(s.id), "auto") == (tree, "auto") and f"- inbox/{entry['name']}" in prompt
    assert os.path.exists(os.path.join(tree, "inbox", entry["name"])) and paths.spec_of_learn(tree) == s.id
    assert kw == {"model": "haiku", "effort": "low", "backend": "claude", "expert": f"{s.id}:update"}
    assert update.READERS["claude"] in prompt  # Claude Code reads the transcripts with subagents
    assert chat.load(s.home)["update"] == {"session": "learn1", "files": [entry["name"]], "lines": {"task1": 2},
                                           "dir": tree}
    with pytest.raises(update.Busy):
        update.start(s)  # one run at a time

    _write(tree, "memory.md", "- [1 · 2026-11-30] Parquet wins.\n")
    assert _read(s.home, "memory.md") == ""  # the home is untouched while it runs
    _end(s, tree)
    st = chat.load(s.home)
    assert notes.list(s) == [] and st["update"] is None and not update.learning(s.home)
    assert _read(s.home, "memory.md") == "- [1 · 2026-11-30] Parquet wins.\n" and not os.path.exists(tree)
    assert st["sources"]["task1"] == {"path": str(tmp_path / "task1.jsonl"), "line": 2, "file": ""}
    assert "learn1" not in st["sources"] and st["main"] == "main1"  # never a conversation of its own
    (row,) = history.changes(s.home)
    assert (row["label"], row["read"], row["changed"]) == ("Update", 1, True)
    assert history.learned(s.home, row["sha"])["reply"] == "I added that parquet wins."

    files["task1"].append(_row("user", "One more thing"))
    history.turn_ended(str(tmp_path), "task1")
    (again,) = notes.list(s)
    assert again["text"].endswith("From line: 3\n")


@needs_git
def test_a_conversation_that_went_on_during_the_run_waits_again(world, tmp_path):
    files, _ = world
    s = make_expert()
    files["task1"] = [_row("user", "Fix it")]
    update.point(s, "task1", str(tmp_path), "task")
    tree = _run(s, files)
    files["task1"].append(_row("assistant", "Fixed, after the run began."))
    chat.transcript("", "task1")  # the world writes a transcript when it is asked for
    _end(s, tree)
    (again,) = notes.list(s)
    assert again["kind"] == "task" and again["text"].endswith("From line: 2\n")


@needs_git
def test_the_chat_goes_on_while_it_learns(world, monkeypatch, client):
    """Nothing in the home waits for a run, and a run does not wait for the home: both add a line to memory, and
    both lines are there afterwards."""
    files, _ = world
    s = make_expert()
    notes.add(s, "t", 'Note from task "x"', "x")
    monkeypatch.setattr(store, "live_runs", lambda home: [{"run_id": "chat"}] if home == s.home else [])
    status, _, body = client.post(f"/api/experts/{s.id}/update", {})  # a session open in the home: it starts
    assert status == 202 and json.loads(body) == {"started": True}
    status, _, _ = client.post(f"/api/experts/{s.id}/update", {})
    assert status == 409  # already learning
    tree = chat.load(s.home)["update"]["dir"]
    files["learn1"] = [_row("user", update.PROMPT), _row("assistant", "Added one.")]

    _write(s.home, "memory.md", "- [1 · 2026-11-30] The chat's line.\n")
    files["main1"] = [_row("user", "Remember this"), _row("assistant", "Done.")]
    assert history.turn_ended(s.home, "main1") is True  # the chat's turn commits in the home, mid-run
    _write(tree, "memory.md", "- [1 · 2026-11-30] The run's line.\n")
    _write(s.home, ".claude/skills/x/SKILL.md", "by hand, mid-run\n")  # a hand edit of a file the run left alone
    _end(s, tree)
    assert sorted(_read(s.home, "memory.md").splitlines()) == ["- [1 · 2026-11-30] The chat's line.",
                                                              "- [1 · 2026-11-30] The run's line."]
    assert _read(s.home, ".claude/skills/x/SKILL.md") == "by hand, mid-run\n"
    assert [n["text"].split("/")[-1] for n in notes.list(s)] == ["main1.jsonl\nFrom line: 1\n"]  # the chat's own turn waits
    assert [r["label"] for r in history.changes(s.home)][0] == "Update"


@needs_git
def test_an_open_turn_s_uncommitted_edit_is_waited_for(world, monkeypatch):
    files, _ = world
    s = make_expert()
    note = notes.add(s, "t", 'Note from task "x"', "x")
    tree = _run(s, files)
    _write(tree, "memory.md", "The run's line.\n")
    _write(s.home, "memory.md", "The chat's line, its turn still open.\n")
    agent = agent_module()
    monkeypatch.setattr(agent, "_live_runs_in", lambda folder, idle=False: iter([{"run_id": "chat"}]))
    tries = []

    def turn_ends(_s):  # between two tries the chat's turn ends and is committed
        tries.append(1)
        history.commit(s.home, "Chat: remember", (".", ":(exclude)inbox"))
    monkeypatch.setattr(update, "_wait", turn_ends)
    _end(s, tree)
    assert tries == [1] and notes.list(s) == []
    assert sorted(_read(s.home, "memory.md").splitlines()) == ["The chat's line, its turn still open.",
                                                              "The run's line."]

    note = notes.add(s, "t", 'Note from task "y"', "y")  # and one whose turn never ends in time
    tree = _run(s, files)
    _write(tree, "memory.md", "Another.\n", "a")
    _write(s.home, "memory.md", "Still typing.\n", "a")
    monkeypatch.setattr(update, "LAND_TRIES", 2)
    monkeypatch.setattr(update, "_wait", lambda _s: None)
    _end(s, tree)
    assert _read(s.home, "memory.md").endswith("Still typing.\n") and "Another." not in _read(s.home, "memory.md")
    assert [n["name"] for n in notes.list(s)] == [note] and not os.path.exists(tree)
    st = chat.load(s.home)  # tried afresh within the hour, not a day later
    assert st["update"] is None and update.DAY_S - update.RETRY_S - 60 < update.time.time() - st["last_update"] < update.DAY_S


@needs_git
def test_a_run_that_cannot_be_put_together_with_the_home_is_dropped(world):
    files, _ = world
    s = make_expert()
    note = notes.add(s, "t", 'Note from task "x"', "x")
    tree = _run(s, files)
    _write(tree, ".claude/skills/x/SKILL.md", "the run's text\n")
    _write(s.home, ".claude/skills/x/SKILL.md", "the user's text\n")
    history.commit(s.home, "You edited the skill x", (".claude/skills/x",))
    assert notes.delete(s, note)
    notes.add(s, "t", 'Note from task "z"', "z")
    _end(s, tree)
    assert _read(s.home, ".claude/skills/x/SKILL.md") == "the user's text\n" and not os.path.exists(tree)
    assert [n["title"] for n in notes.list(s)] == ["z"] and chat.load(s.home)["update"] is None


@needs_git
def test_a_note_deleted_during_the_run_does_not_stop_it_landing(world):
    files, _ = world
    s = make_expert()
    note = notes.add(s, "t", 'Note from task "x"', "x")
    tree = _run(s, files)
    _write(tree, "memory.md", "Learned.\n")
    assert notes.delete(s, note)
    _end(s, tree)
    assert _read(s.home, "memory.md") == "Learned.\n" and notes.list(s) == []


@needs_git
def test_a_failed_run_changes_nothing(world):
    files, _ = world
    s = make_expert()
    note = notes.add(s, "t", 'Note from task "x"', "x")
    tree = _run(s, files)
    _write(tree, "memory.md", "Half done.\n")
    WATCH(s, "run1")  # the turn ended without its clean end
    assert _read(s.home, "memory.md") == "" and [n["name"] for n in notes.list(s)] == [note]
    st = chat.load(s.home)
    assert st["update"] is None and st["last_update"] > 0 and not update.learning(s.home)
    assert not os.path.exists(tree) and update.start(s) is True  # and the next run starts clean


def test_a_turn_the_watch_gave_up_on_is_stopped_before_it_is_dropped(world, monkeypatch):
    s = make_expert()
    tree = paths.learn_dir(s.id)
    chat.change(s.home, lambda d: d.update(update={"session": "learn1", "files": ["n.md"], "lines": {}, "dir": tree}))
    events = []
    agent = claude_spawn.load_agent()
    monkeypatch.setattr(agent, "_cancel_run", lambda run_id, interrupt_first=True: events.append(("stop", run_id)),
                        raising=False)
    # Still going after the hour, in its own tree.
    monkeypatch.setattr(store, "live_runs", lambda folder: [{"run_id": "run1"}] if folder == tree else [])
    monkeypatch.setattr(history, "drop", lambda home, where: events.append(("drop", where)))
    WATCH(s, "run1")
    assert events == [("stop", "run1"), ("drop", tree)]


@needs_git
def test_a_run_the_server_lost_is_settled(world, monkeypatch):
    files, _ = world
    s = make_expert()
    note = notes.add(s, "t", 'Note from task "x"', "x")
    tree = _run(s, files)
    _write(tree, "memory.md", "Half done.\n")
    update._RUNNING.clear()  # the server restarted under it
    monkeypatch.setattr(store, "live_runs", lambda folder: [{"run_id": "run1"}] if folder == tree else [])
    update.settle(s)  # still going: left alone
    assert chat.load(s.home)["update"] is not None and os.path.exists(tree)
    monkeypatch.setattr(store, "live_runs", lambda folder: [])
    update.settle(s)  # gone: as a failed run
    assert _read(s.home, "memory.md") == "" and [n["name"] for n in notes.list(s)] == [note]
    assert chat.load(s.home)["update"] is None and not os.path.exists(tree)

    tree = _run(s, files)  # one that had ended cleanly when the server went is landed
    _write(tree, "memory.md", "Done.\n")
    assert history.turn_ended(tree, "learn1") is True
    update._RUNNING.clear()
    update.settle(s)
    assert _read(s.home, "memory.md") == "Done.\n" and notes.list(s) == []


def test_without_git_a_run_works_in_the_home(world, monkeypatch):
    files, spawns = world
    monkeypatch.setattr(history, "available", lambda: False)
    s = make_expert()
    notes.add(s, "t", 'Note from task "x"', "x")
    tree = _run(s, files)
    assert tree == s.home == spawns[0][0]
    _end(s, tree)
    assert notes.list(s) == [] and os.listdir(os.path.join(s.home, "inbox-archive")) and os.path.isdir(s.home)


def test_a_copilot_expert_learns_on_copilot_and_reads_the_transcripts_itself(world, tmp_path, monkeypatch):
    """`store.Expert.backend`: the run spawns on the expert's agent; the model is the chat's only when that chat
    ran on the same agent (a model is one agent's), else the agent's own default (Copilot: an empty model);
    and the prompt's reader paragraph fits an agent with no subagent tool."""
    from fused_render.agent_backends import registry
    files, spawns = world
    monkeypatch.setattr(registry, "is_enabled", lambda b: True)
    s = make_expert()
    store.update(s.id, backend="copilot")
    s = store.get(s.id)
    chat.record_start(s.id, "main", "main1")
    files["task1"] = [_row("user", "Fix it"), _row("assistant", "Fixed.")]
    update.point(s, "task1", str(tmp_path), "task")
    tree = _run(s, files)
    ((target, prompt, mode, kw),) = spawns
    assert (target, mode) == (tree, "auto")
    assert kw == {"model": "", "effort": "", "backend": "copilot", "expert": f"{s.id}:update"}
    assert update.READERS["copilot"] in prompt and "Agent with model haiku" not in prompt
    _end(s, tree)
    spawns.clear()
    # The chat itself on Copilot: its model is kept.
    agent = SimpleNamespace(_defaults=lambda file, sid: {"model": "gpt-5.4", "effort": "high", "backend": "copilot"})
    monkeypatch.setattr(claude_spawn, "load_agent", lambda: agent)
    files["task1"].append(_row("user", "More"))
    history.turn_ended(str(tmp_path), "task1")
    _run(s, files)
    assert spawns[0][3]["model"] == "gpt-5.4" and spawns[0][3]["backend"] == "copilot"


def test_a_cursor_expert_learns_on_cursor_and_reads_the_transcripts_itself(world, tmp_path, monkeypatch):
    """Cursor the same way: the expert's own agent, its own default model (empty), and no subagent tool."""
    from fused_render.agent_backends import registry
    files, spawns = world
    monkeypatch.setattr(registry, "is_enabled", lambda b: True)
    s = make_expert()
    store.update(s.id, backend="cursor")
    s = store.get(s.id)
    chat.record_start(s.id, "main", "main1")
    files["task1"] = [_row("user", "Fix it"), _row("assistant", "Fixed.")]
    update.point(s, "task1", str(tmp_path), "task")
    _run(s, files)
    ((_, prompt, mode, kw),) = spawns
    assert mode == "auto" and kw == {"model": "", "effort": "", "backend": "cursor", "expert": f"{s.id}:update"}
    assert update.READERS["copilot"] in prompt and "Agent with model haiku" not in prompt


def test_an_expert_whose_agent_is_off_learns_on_the_next_one_that_is_on(world, monkeypatch):
    """`store.run_backend`: Copilot off, Claude on: the run spawns on Claude with Claude's readers, and the
    manifest says Claude from then on. With neither on it stays the expert's own (the start says it is off)."""
    from fused_render.agent_backends import registry
    files, spawns = world
    monkeypatch.setattr(registry, "is_enabled", lambda b: b == "claude")
    s = make_expert()
    store.update(s.id, backend="copilot")
    s = store.get(s.id)
    notes.add(s, "t", 'Note from task "x"', "x")
    tree = _run(s, files)
    ((_, prompt, _, kw),) = spawns
    assert kw["backend"] == "claude" and kw["model"] == update.DEFAULT_MODEL
    assert update.READERS["claude"] in prompt
    assert store.get(s.id).backend == "claude"
    _end(s, tree)
    assert store.run_backend("claude") == "claude"
    monkeypatch.setattr(registry, "is_enabled", lambda b: b == "copilot")
    assert store.run_backend("claude") == "copilot"
    monkeypatch.setattr(registry, "is_enabled", lambda b: False)
    assert store.run_backend("copilot") == "copilot"


def test_the_prompt_s_grep_patterns_match_compact_and_spaced_transcripts():
    """Claude Code writes compact JSON; the Copilot and Cursor hosts write `json.dumps` rows with spaces after
    the separators. The three patterns the prompt hands out (and carries) match both."""
    import re
    rows = [{"type": "text", "text": "Fix it please"},
            {"name": "Bash", "input": {"command": "ls"}},
            {"type": "tool_result", "content": "a.txt"}]
    for pat, row in zip((update.GREP_TEXT, update.GREP_TOOL, update.GREP_RESULT), rows):
        assert pat in update.PROMPT
        for text in (json.dumps(row), json.dumps(row, separators=(",", ":"))):
            assert re.search(pat, text), (pat, text)
