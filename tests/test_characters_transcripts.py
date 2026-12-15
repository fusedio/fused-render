"""Reading a conversation for a learning run (`characters/transcripts.py`): the excerpt of a hand-written Claude
Code transcript."""
from _characters_conftest import *  # noqa: F401,F403
import json
import os

from fused_render.characters import transcripts
from fused_render.claude_agent import agent_module

ROWS = [
    {"type": "summary", "summary": "Fixing the join", "leafUuid": "x"},                      # 0  bookkeeping
    user("<terminal-hint>{}</terminal-hint>\nFix the   join in the\nroads node"),          # 1
    said("I'll look at the node first."),                                                    # 2
    tool("Read", file_path="/c/alpha/roads.py"),                                             # 3
    result("def roads(): ..."),                                                              # 4  a tool's answer: left out
    tool("Bash", command="fused run roads", description="Run the UDF"),                      # 5
    result("Traceback: KeyError 'id'", error=True),                                          # 6  … unless it failed
    tool("Skill", skill="canvasbot:joining-layers"),                                         # 7
    tool("TodoWrite", todos=[{"content": "fix"}]),                                           # 8
    tool("Ping"),                                                                            # 9
    said("Fixed: the join key was `osm_id`."),                                               # 10
    user("an internal reminder", isMeta=True),                                               # 11 not the user
    said("a helper's words", isSidechain=True),                                              # 12 not this session
    "{not json",                                                                             # 13
    {"type": "last-prompt", "lastPrompt": "Fix the join"},                                   # 14 bookkeeping
    user("Thanks. Always join on osm_id here."),                                             # 15
    said("Noted."),                                                                          # 16
]
LINES = ["USER: Fix the join in the roads node",
         "CLAUDE: I'll look at the node first.",
         "  TOOL Read: /c/alpha/roads.py",
         "  TOOL Bash: fused run roads",
         "  FAILED: Traceback: KeyError 'id'",
         "  TOOL Skill: canvasbot:joining-layers",
         '  TOOL TodoWrite: {"todos": [{"content": "fix"}]}',
         "  TOOL Ping",
         "CLAUDE: Fixed: the join key was `osm_id`.",
         "USER: Thanks. Always join on osm_id here.",
         "CLAUDE: Noted."]


def test_read_gives_the_excerpt_of_a_conversation(tmp_path):
    p = write_lines(str(tmp_path / "s1.jsonl"), ROWS)
    assert transcripts.read(p) == {"lines": LINES, "total": 17, "title": "Fix the join in the roads node",
                                   "skills": ["canvasbot:joining-layers"], "users": 2, "errors": 1,
                                   "first": "Fix the join in the roads node"}
    assert transcripts.line_count(p) == 17


def test_read_from_a_line_on_keeps_the_conversation_s_title_and_skills(tmp_path):
    p = write_lines(str(tmp_path / "s1.jsonl"), ROWS)
    got = transcripts.read(p, 8)  # what was learned from already ends at line 8
    assert got["lines"] == LINES[6:]
    assert (got["total"], got["users"], got["errors"]) == (17, 1, 0)
    assert got["title"] == "Fix the join in the roads node"  # of the whole conversation
    assert got["skills"] == ["canvasbot:joining-layers"]     # opened before the part read: still named
    assert transcripts.read(p, 17) == dict(got, lines=[], users=0)
    assert transcripts.read(p, 10 ** 9)["title"] == "Fix the join in the roads node"


def test_read_of_a_missing_or_empty_transcript(tmp_path):
    blank = {"lines": [], "title": "", "skills": [], "users": 0, "errors": 0, "first": ""}
    assert transcripts.read(str(tmp_path / "nope.jsonl")) == dict(blank, total=0)
    assert transcripts.read(str(tmp_path / "nope.jsonl"), 7) == dict(blank, total=7)  # the watermark is kept
    p = write_lines(str(tmp_path / "empty.jsonl"), [])
    assert transcripts.read(p) == dict(blank, total=0)
    assert transcripts.line_count(str(tmp_path / "nope.jsonl")) == 0


def test_read_clips_what_was_said_and_keeps_the_user_s_words_longer(tmp_path):
    p = write_lines(str(tmp_path / "long.jsonl"), [
        user("u" * 5000), said("c" * 5000), tool("Bash", command="x" * 5000), result("e" * 5000, error=True),
        said("")])  # nothing said: no line
    got = transcripts.read(p)["lines"]
    assert [len(ln) for ln in got] == [len("USER: ") + transcripts.USER_CAP, len("CLAUDE: ") + transcripts.SAID_CAP,
                                       len("  TOOL Bash: ") + transcripts.TOOL_CAP,
                                       len("  FAILED: ") + transcripts.ERROR_CAP]
    assert all(ln.endswith("…") for ln in got)
    assert transcripts.USER_CAP > transcripts.SAID_CAP > transcripts.ERROR_CAP > transcripts.TOOL_CAP


def test_a_failed_tool_s_answer_may_be_a_list_of_blocks(tmp_path):
    row = {"type": "user", "message": {"content": [{"type": "tool_result", "is_error": True, "content": [
        {"type": "text", "text": "permission"}, {"type": "text", "text": "denied"}, "junk"]}]}}
    p = write_lines(str(tmp_path / "s.jsonl"), [row])
    assert transcripts.read(p)["lines"] == ["  FAILED: permission denied"]


def test_a_message_of_only_machinery_is_not_something_the_user_said(tmp_path):
    p = write_lines(str(tmp_path / "s.jsonl"), [user("<terminal-hint>{}</terminal-hint>"), said("Hello.")])
    got = transcripts.read(p)
    assert (got["lines"], got["users"], got["title"]) == (["CLAUDE: Hello."], 0, "")


def test_the_title_is_the_first_sixty_characters(tmp_path):
    p = write_lines(str(tmp_path / "s.jsonl"), [user("word " * 40)])
    title = transcripts.read(p)["title"]
    assert len(title) == 60 and title.endswith("…") and title.startswith("word word")


# ------------------------------------------------------------------ excerpt ---
def test_first_is_how_the_conversation_began_whatever_part_is_read(tmp_path):
    opening = "Add a traffic layer. " + "Context you gave me: the user wants parquet. " * 12
    p = write_lines(str(tmp_path / "s.jsonl"), [
        user("<terminal-hint>{}</terminal-hint>"), said("Hello."), user(opening), said("Done."), user("Thanks")])
    got = transcripts.read(p)
    assert len(got["first"]) <= transcripts.FIRST_CAP == 240 and len(got["first"]) > 60 == len(got["title"])
    assert got["first"].startswith("Add a traffic layer. Context you gave me: the user wants parquet.")
    assert got["title"] == got["first"][:59] + "…" or got["first"].startswith(got["title"].rstrip("…."))
    assert transcripts.read(p, 4)["first"] == got["first"]  # of the whole conversation, like the title
    assert transcripts.read(p, 10 ** 9)["first"] == got["first"]


def _uuids(path, ids):
    return write_lines(path, [user(f"message {u}", uuid=u) if u is not None else user("no id") for u in ids])


def test_shared_prefix_counts_the_lines_a_fork_copied_from_its_parent(tmp_path):
    parent = _uuids(str(tmp_path / "parent.jsonl"), ["a", "b", "c", "d"])
    fork = _uuids(str(tmp_path / "fork.jsonl"), ["a", "b", "c", "x", "y"])
    assert transcripts.shared_prefix(fork, parent) == 3 == transcripts.shared_prefix(parent, fork)
    assert transcripts.shared_prefix(parent, parent) == 4
    other = _uuids(str(tmp_path / "other.jsonl"), ["q", "b", "c"])
    assert transcripts.shared_prefix(other, parent) == 0  # the same rows later on are not a prefix
    short = _uuids(str(tmp_path / "short.jsonl"), ["a", "b"])
    assert transcripts.shared_prefix(parent, short) == 2
    assert transcripts.shared_prefix(parent, str(tmp_path / "nope.jsonl")) == 0
    assert transcripts.shared_prefix(str(tmp_path / "nope.jsonl"), parent) == 0


def test_shared_prefix_stops_at_a_row_without_an_id(tmp_path):
    """Two transcripts that both open with rows carrying no `uuid` (bookkeeping, a broken line) share nothing by
    that alone."""
    a = write_lines(str(tmp_path / "a.jsonl"), [{"type": "summary", "summary": "x"}, "{not json", user("hi", uuid="a")])
    b = write_lines(str(tmp_path / "b.jsonl"), [{"type": "summary", "summary": "x"}, "{not json", user("hi", uuid="a")])
    assert transcripts.shared_prefix(a, b) == 0
    c = _uuids(str(tmp_path / "c.jsonl"), ["a", None, "c"])
    d = _uuids(str(tmp_path / "d.jsonl"), ["a", None, "c"])
    assert transcripts.shared_prefix(c, d) == 1


def test_excerpt_puts_the_head_before_the_lines():
    got = {"lines": ["USER: hi", "CLAUDE: hello"]}
    assert transcripts.excerpt(got, "# A task on this canvas: \"hi\"\n\n") == \
        '# A task on this canvas: "hi"\n\nUSER: hi\nCLAUDE: hello\n'
    assert transcripts.excerpt({"lines": []}, "# Head") == "# Head\n\n(nothing was said in this part)\n"


def test_a_long_excerpt_keeps_how_it_began_and_how_it_ended():
    lines = [f"CLAUDE: line {i:05d} " + "x" * 80 for i in range(1000)]  # ~100 KB
    text = transcripts.excerpt({"lines": lines}, "# Head")
    marker = "\n\n[… the middle of this conversation is left out …]\n\n"
    head, mid, tail = text[len("# Head\n\n"):].partition(marker)
    assert mid == marker and text.startswith("# Head\n\n" + lines[0] + "\n") and text.endswith(lines[-1] + "\n")
    kept_head, kept_tail = head.split("\n"), tail.rstrip("\n").split("\n")
    # Whole lines only, in order: the first ones, then the last ones, the middle gone.
    assert kept_head == lines[:len(kept_head)] and kept_tail == lines[-len(kept_tail):]
    assert len(kept_head) + len(kept_tail) < len(lines)
    assert len(head) <= transcripts.HEAD_KEEP and len(tail) <= transcripts.EXCERPT_CAP - transcripts.HEAD_KEEP + 1
    assert len(head) > transcripts.HEAD_KEEP - 200 and len(tail) > transcripts.EXCERPT_CAP - transcripts.HEAD_KEEP - 200
    assert len(text) <= transcripts.EXCERPT_CAP + len(marker) + len("# Head\n\n") + 1


def test_an_excerpt_at_the_cap_is_kept_whole():
    lines = ["CLAUDE: " + "y" * 91] * 360  # 360 * 100 - 1 characters joined: just under the cap
    assert len("\n".join(lines)) < transcripts.EXCERPT_CAP
    assert "left out" not in transcripts.excerpt({"lines": lines}, "# Head")


# --------------------------------------------------------------------- grew ---
def test_grew_means_something_was_said_not_that_the_file_is_longer(tmp_path):
    p = write_lines(str(tmp_path / "s.jsonl"), ROWS)
    assert transcripts.grew(p, 0) and transcripts.grew(p, 15) and transcripts.grew(p, 16)
    assert not transcripts.grew(p, 17) and not transcripts.grew(p, 99)
    # Claude Code appends bookkeeping rows to a conversation nobody continued.
    write_lines(p, [{"type": "summary", "summary": "s"}, {"type": "last-prompt", "lastPrompt": "x"},
                    {"type": "cost-state", "cost": 1}, user("reminder", isMeta=True), "{half a row"], mode="a")
    assert transcripts.line_count(p) == 22 and not transcripts.grew(p, 17)
    write_lines(p, [user("One more thing")], mode="a")
    assert transcripts.grew(p, 17) and transcripts.grew(p, 22) and not transcripts.grew(p, 23)
    assert not transcripts.grew(str(tmp_path / "nope.jsonl"), 0)


def test_a_tool_call_alone_counts_as_growth(tmp_path):
    p = write_lines(str(tmp_path / "s.jsonl"), [user("Go"), tool("Bash", command="ls")])
    assert transcripts.grew(p, 1)


# --------------------------------------------------------------- last reply ---
def test_last_reply_is_the_newest_thing_claude_said(tmp_path):
    p = write_lines(str(tmp_path / "s.jsonl"), [
        user("Hi"), said("First."), dict(said("Second,\n  and more."), timestamp="2026-12-02T08:30:00Z"),
        tool("Bash", command="ls"), said("a helper", isSidechain=True), user("Thanks"), "{broken"])
    got = transcripts.last_reply(p)
    assert got == {"role": "assistant", "text": "Second, and more.", "at": 1796200200.0}
    assert transcripts.last_reply(str(tmp_path / "nope.jsonl")) is None
    assert transcripts.last_reply(write_lines(str(tmp_path / "u.jsonl"), [user("Hi")])) is None
    long = write_lines(str(tmp_path / "l.jsonl"), [said("z" * 900)])
    assert len(transcripts.last_reply(long)["text"]) == 400


def test_last_reply_without_a_timestamp_takes_the_file_s_time(tmp_path):
    p = write_lines(str(tmp_path / "s.jsonl"), [{"type": "assistant", "message": {"content": "Plain text."}}])
    got = transcripts.last_reply(p)
    assert got["text"] == "Plain text." and got["at"] == os.path.getmtime(p)


# --------------------------------------------------------------------- path ---
def test_path_is_where_the_agent_keeps_a_folder_s_sessions(tmp_path):
    agent = agent_module()
    folder = tmp_path / "some.folder"
    folder.mkdir()
    want = os.path.join(agent.PROJECTS, agent._munge(str(folder)), "sess-1.jsonl")
    assert transcripts.path(str(folder), "sess-1") == want
    assert transcripts.path(str(folder / "file.py"), "sess-1") == want  # a file's session lives in its folder
    assert want.startswith(str(tmp_path))  # never the developer's ~/.claude
    assert write_transcript(str(folder), "sess-1", [user("hi")]) == want
    assert json.loads(open(want).readline())["message"]["content"] == "hi"
