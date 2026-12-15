"""The home's git history: Chat and Update commits, the update's inbox files, hand edits, and Changes."""
from _experts_conftest import *  # noqa: F401,F403
import json
import os
import subprocess

import pytest

from fused_render.experts import chat, history, store, update

pytestmark = needs_git


def _git(home, *args):
    return subprocess.run(["git", "-C", home, *args], capture_output=True, text=True).stdout


def _row(kind, content):
    return json.dumps({"type": kind, "timestamp": "2026-11-19T10:00:00Z", "message": {"content": content}})


@pytest.fixture
def transcript(tmp_path, monkeypatch):
    """`write(rows)` sets the transcript every session reads."""
    path = tmp_path / "t.jsonl"
    monkeypatch.setattr(chat, "transcript", lambda target, sid: str(path))
    monkeypatch.setattr(store, "live_runs", lambda home: [])
    return lambda rows: path.write_text("\n".join(rows) + "\n")


def _edit(home, rel, text):
    os.makedirs(os.path.dirname(os.path.join(home, rel)), exist_ok=True)
    with open(os.path.join(home, rel), "w") as f:
        f.write(text)


def test_a_chat_turn_commits_with_its_first_words(transcript):
    s = make_expert()
    transcript([_row("user", "Remember that " + "we always use parquet files " * 4),
                _row("assistant", [{"type": "text", "text": "Noted."}])])
    _edit(s.home, "memory.md", "We use parquet.\n")
    _edit(s.home, "inbox/brk.md", "# A breakout\n")
    history.after_turn(s.home, "sid")
    subject = _git(s.home, "log", "-1", "--format=%s").strip()
    assert _git(s.home, "status", "--porcelain").strip() == "?? inbox/"  # left for the "Notes waiting" commit
    assert subject.startswith("Chat: Remember that we always") and subject.endswith("…") and len(subject) == 67
    history.after_turn(s.home, "sid")  # nothing changed: no commit
    assert _git(s.home, "rev-list", "--count", "HEAD").strip() == "2"


def test_a_chat_turn_leaves_only_real_place_folders_to_their_own_chats(transcript):
    """A folder under places/ that holds a place.json is committed by that place's chat; anything else an expert
    keeps under places/ is its own file like any other."""
    s = make_expert()
    transcript([_row("user", "Write up Rome"), _row("assistant", [{"type": "text", "text": "Done."}])])
    _edit(s.home, "places/rome.md", "The Colosseum.\n")
    _edit(s.home, "places/proj-0a1b2c3d/place.json", "{}")
    _edit(s.home, "places/proj-0a1b2c3d/memory.md", "- a fact\n")
    history.after_turn(s.home, "sid")
    assert _git(s.home, "status", "--porcelain").strip() == "?? places/proj-0a1b2c3d/"
    assert "places/rome.md" in _git(s.home, "show", "--name-only", "--format=", "HEAD")


def test_a_chat_that_rewrites_a_memory_keeps_the_lines_it_never_read(transcript):
    """A chat rewrote a memory.md from what it remembered: the lines a learning run added, which the conversation
    never named, come back; one it took out with an Edit, and one it reworded itself, stay as it left them."""
    s = make_expert()
    rel = "places/proj-0a1b2c3d/memory.md"
    _edit(s.home, rel, "- [4 · 2026-12-15] Amounts are in US dollars.\n- [3 · 2026-12-15] Tasks here never run commands.\n"
                       "- [2 · 2026-12-15] The old region list is East and West.\n- [1 · 2026-12-15] Regions are only North and South.\n")
    history.commit(s.home, "Folder memory: proj", ["places"])
    transcript([
        _row("user", "Forget the old region list, and remember the rule about dollars."),
        _row("assistant", [{"type": "tool_use", "name": "Edit", "input": {
            "file_path": "memory.md", "old_string": "- [2 · 2026-12-15] The old region list is   East and West.\n", "new_string": ""}}]),
        _row("user", [{"type": "tool_result", "content": [{"type": "text", "text": "ok"}]}]),
        _row("assistant", [{"type": "tool_use", "name": "Bash", "input": {
            "command": "cat > memory.md <<'X'\n- [1 · 2026-12-15] Amounts are in US dollars.\n- [1 · 2026-12-15] The only regions are North and South.\nX"}}]),
        _row("assistant", [{"type": "text", "text": "Done."}])])
    _edit(s.home, rel, "- [1 · 2026-12-15] Amounts are in US dollars.\n- [1 · 2026-12-15] The only regions are North and South.\n")
    from fused_render.experts import transcripts
    handled = transcripts.handled(chat.transcript(s.home, "sid"))
    assert history.keep_unread(s.home, rel, handled) == ["- [3 · 2026-12-15] Tasks here never run commands.",
                                                         "- [1 · 2026-12-15] Regions are only North and South."]
    text = open(os.path.join(s.home, rel)).read()
    assert text.count("\n") == 4 and "East and West" not in text and text.endswith("Regions are only North and South.\n")
    assert history.keep_unread(s.home, rel, handled) == []  # nothing twice
    # A file never committed has nothing to compare with.
    _edit(s.home, "places/new-11112222/memory.md", "- a fact\n")
    assert history.keep_unread(s.home, "places/new-11112222/memory.md", "") == []


def test_a_learning_run_removes_only_its_files_and_is_listed_even_when_it_changed_nothing(transcript, tmp_path):
    s = make_expert()
    _edit(s.home, "inbox/a.md", '# Breakout from "Fix the canvas"\n\nTranscript: /t/b.jsonl\nFrom line: 1\n')
    _edit(s.home, "inbox/b.md", '# Note from task "Sync"\n\nUse parquet.\n')
    history.commit(s.home, "Notes waiting", ["inbox"])
    tree = history.branch(s.home, str(tmp_path / "learn" / s.id))
    _edit(s.home, "inbox/late.md", "arrived during the run")
    assert history.land(s.home, tree, ["a.md", "b.md"], "Update\n\nNothing new.") == "landed"
    assert history.land(s.home, tree, ["a.md", "b.md"], "Update\n\nNothing new.") == "landed"  # safe to repeat
    assert sorted(os.listdir(os.path.join(s.home, "inbox"))) == ["late.md"]
    assert sorted(os.listdir(os.path.join(s.home, "inbox-archive"))) == ["a.md", "b.md"]  # kept, not deleted
    (row,) = history.changes(s.home)  # it changed neither memory nor skills, and is listed
    assert (row["label"], row["read"], row["changed"]) == ("Update", 2, False)
    assert history.learned(s.home, row["sha"]) == {"reply": "Nothing new.", "read": [
        {"kind": "breakout", "title": "Fix the canvas"}, {"kind": "note", "title": "Sync"}]}
    assert history.diff(s.home, row["sha"]) == ""
    history.drop(s.home, tree)
    assert not os.path.exists(tree) and _git(s.home, "worktree", "list").count("\n") == 1


def test_a_run_s_tree_whose_git_pointer_was_rewritten_is_not_followed(transcript, tmp_path):
    s = make_expert()
    tree = history.branch(s.home, str(tmp_path / "learn" / s.id))
    _edit(tree, "memory.md", "Learned.\n")
    with open(os.path.join(tree, ".git"), "w") as f:
        f.write("gitdir: /nowhere\n")  # the app names the git dir itself
    assert history.land(s.home, tree, [], "Update") == "landed"
    assert open(os.path.join(s.home, "memory.md")).read() == "Learned.\n"
    history.drop(s.home, s.home)  # never the home
    assert os.path.isdir(s.home)


def test_changes_lists_memory_and_skills_only_and_hand_edits(transcript):
    s = make_expert()
    _edit(s.home, "inbox/n.md", "a note")
    history.commit(s.home, "Notes waiting", ["inbox"])
    _edit(s.home, "memory.md", "By hand.\n")
    _edit(s.home, ".claude/skills/x/SKILL.md", "---\nname: x\n---\n")
    history.commit_edits(s.home)
    (row,) = history.changes(s.home)  # neither "Created" nor the inbox-only commit
    assert row["label"] == "You edited memory" and row["at"] > 0 and row["changed"]
    assert history.learned(s.home, row["sha"]) == {}
    diff = history.diff(s.home, row["sha"])
    # Hunks only, both files, no file headers: the pane renders every line it gets.
    assert "+By hand." in diff and "+name: x" in diff
    assert all(ln.startswith(("@@", " ", "+", "-", "\\")) and not ln.startswith(("+++", "---"))
               for ln in diff.splitlines())
    assert history.diff(s.home, "not-a-sha") is None and history.diff(s.home, "0" * 40) is None


def test_a_hand_edit_waits_while_a_session_is_open(monkeypatch):
    from fused_render.claude_agent import agent_module

    s = make_expert()
    _edit(s.home, "memory.md", "By hand.\n")
    # Open, even between turns: a turn that has ended is committed by its run's next poll, with its own label.
    monkeypatch.setattr(agent_module(), "_live_runs_in", lambda folder, idle=False: iter([{"run_id": "r"}]))
    history.commit_edits(s.home)
    assert history.changes(s.home) == []


def test_planted_repository_config_is_dropped(transcript):
    s = make_expert()
    with open(os.path.join(s.home, ".git", "config"), "a") as f:
        f.write('[filter "x"]\n\tclean = cat\n')
    _edit(s.home, "memory.md", "x\n")
    history.commit_edits(s.home)
    assert "filter" not in open(os.path.join(s.home, ".git", "config")).read()


def test_a_chat_turn_no_page_polled_keeps_its_label_and_a_later_hand_edit_is_yours(transcript):
    s = make_expert()
    chat.record_start(s.id, "main", "sid")
    _edit(s.home, "memory.md", "We use parquet.\n")
    transcript([_row("user", "Remember parquet"), _row("assistant", [{"type": "text", "text": "Noted."}])])
    history.commit_edits(s.home)
    assert _git(s.home, "log", "-1", "--format=%s").strip() == "Chat: Remember parquet"
    os.utime(os.path.join(s.home, "memory.md"))  # a later edit than the transcript
    t = os.path.getmtime(os.path.join(s.home, "memory.md"))
    os.utime(chat.transcript(s.home, "sid"), (t - 60, t - 60))
    _edit(s.home, "memory.md", "We use parquet. Always.\n")
    history.commit_edits(s.home)
    assert _git(s.home, "log", "-1", "--format=%s").strip() == "You edited memory"


def test_git_stays_out_of_a_home_that_is_not_a_repository(tmp_path):
    """A home whose own `.git` is missing may sit inside another repository: nothing there is branched or removed."""
    outer = tmp_path / "outer"
    home = outer / "home"
    home.mkdir(parents=True)
    _git(str(outer), "init", "-q")
    (home / "memory.md").write_text("Untracked in the outer repository.\n")
    assert history.branch(str(home), str(tmp_path / "tree")) == str(home)  # a run works in the home itself
    history.drop(str(home), str(home))
    assert (home / "memory.md").exists() and history.diff(str(home), "abcdef1") is None
