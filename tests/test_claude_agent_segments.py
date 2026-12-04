"""The chat template's SEGMENTED transcript: `_segments_from_rows`, and the two
callers that must not disagree about it.

The page used to receive one flat string per turn, so everything that was not
prose — thinking, a tool call, what the tool answered — either vanished or was
concatenated into the reply as if Claude had typed it. Segments are the ordered
record instead: text / thinking / tool, in the order they happened, with each
`tool_result` joined back to the `tool_use` that asked for it.

Three properties are worth pinning here, and none of them is visible in a test
of anything else:

* **`data["text"]` did not move.** The segment list is additive. `_poll`'s text
  accumulation is byte-for-byte what it was, separators included, and the text
  segments joined back together reproduce it — asserted against a SECOND,
  independent copy of the old accumulation rule (`_old_text` below) rather than
  against a golden string, because a golden string would have to be regenerated
  by the very code it is supposed to be checking.
* **One reader, two row sources.** `_poll` reads the live `out.jsonl` (which
  carries `stream_event` rows, so text arrives as deltas) and `_history` reads
  the persisted session transcript (no stream rows, so text arrives as finalized
  blocks). Both go through `_segments_from_rows`, so both are exercised here.
* **The wire is messier than the happy path.** A `tool_result`'s `content` is a
  plain string for most tools and a list of typed blocks for the ones returning
  images; a run can die with half a line written; a result can name a
  `tool_use_id` nothing matches. Each of those has a test below because each of
  them is on the real wire, not because it is a hypothetical.
"""
import importlib.util
import json
import os

import pytest

AGENT_DIR = os.path.join("fused_render", "claude_agent")


def _load(name):
    path = os.path.join(AGENT_DIR, name + ".py")
    spec = importlib.util.spec_from_file_location("claude_seg_" + name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def agent(tmp_path):
    mod = _load("agent")
    # The learned model→window map lives beside the real runs tree; a test
    # must neither read the box's nor write into it.
    mod.MODEL_WINDOWS = str(tmp_path / "model-windows.json")
    return mod


def _poll_rows(agent, tmp_path, rows, tail=""):
    """`_poll` over a run whose `out.jsonl` is exactly `rows` (+ raw `tail`).

    `_alive` is forced True because these fixtures write no pid file and a run
    with no `result` row would otherwise be reported as a crash — which is a
    different test's subject.
    """
    run_dir = tmp_path / "run"
    os.makedirs(run_dir / "perm", exist_ok=True)
    with open(run_dir / "out.jsonl", "w", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row) + "\n")
        fh.write(tail)
    agent.RUNS = str(tmp_path)
    agent._alive = lambda _run_dir: True
    return agent._poll("run")


def _delta(kind, value):
    return {"type": "stream_event",
            "event": {"type": "content_block_delta",
                      "delta": {"type": kind, kind.split("_")[0]: value}}}


_STOP = {"type": "stream_event", "event": {"type": "message_stop"}}


def _rows():
    """One tool-using turn, in the shapes the CLI actually emits: thinking and
    text as deltas, the tool call only on the FINALIZED `assistant` row, and its
    result on a `user` row."""
    return [
        {"type": "system", "session_id": "s1"},
        _delta("thinking_delta", "hmm"),
        _delta("text_delta", "Let me edit."),
        {"type": "assistant", "message": {"content": [
            {"type": "text", "text": "Let me edit."},
            {"type": "tool_use", "id": "tu1", "name": "Edit",
             "input": {"file_path": "/a.py", "old_string": "x=1",
                       "new_string": "x=2"}}]}},
        {"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "tu1",
             "content": [{"type": "text", "text": "ok"}]}]}},
        _STOP,
        {"type": "result", "result": "Let me edit.", "session_id": "s1"},
    ]


# ------------------------------------------------------------ when, and how long


def test_segments_carry_the_clock_of_the_row_that_opened_them(agent):
    """Akshil, 2026-10-04: "I am trying to get a sense of how long the job
    took, which is very hard". The persisted transcript stamps every row, so
    a segment says WHEN it began (`ts`, epoch seconds) and a tool says when
    its result landed (`ended`); the page draws the pair on `show more`."""
    rows = [
        {"type": "assistant", "timestamp": "2026-10-04T10:00:00.000Z",
         "message": {"content": [
             {"type": "text", "text": "Let me look."},
             {"type": "tool_use", "id": "tu1", "name": "Bash",
              "input": {"command": "ls"}}]}},
        {"type": "user", "timestamp": "2026-10-04T10:02:10.000Z",
         "message": {"content": [
             {"type": "tool_result", "tool_use_id": "tu1", "content": "ok"}]}},
    ]
    segs = agent._segments_from_rows(rows)
    assert [s["kind"] for s in segs] == ["text", "tool"]
    assert segs[0]["ts"] == 1791108000.0
    assert segs[1]["ts"] == 1791108000.0
    assert segs[1]["ended"] == 1791108130.0


def test_a_row_with_no_clock_leaves_the_keys_absent(agent, tmp_path):
    """The live stream's delta rows carry no `timestamp`, and `0` would be a
    real instant (1970): the key is simply not there."""
    segs = _poll_rows(agent, tmp_path, _rows())["segments"]
    assert segs and all("ts" not in s and "ended" not in s for s in segs)


def test_a_result_that_lands_before_its_tool_use_still_carries_ended(agent):
    rows = [
        {"type": "user", "timestamp": "2026-10-04T10:00:05.000Z",
         "message": {"content": [
             {"type": "tool_result", "tool_use_id": "tu1", "content": "ok"}]}},
        {"type": "assistant", "timestamp": "2026-10-04T10:00:00.000Z",
         "message": {"content": [
             {"type": "tool_use", "id": "tu1", "name": "Bash",
              "input": {"command": "ls"}}]}},
    ]
    seg = agent._segments_from_rows(rows)[0]
    assert (seg["status"], seg["ts"], seg["ended"]) == ("ok", 1791108000.0, 1791108005.0)


# ------------------------------------------------------------ order and joins

def test_segments_order_and_tool_join(agent, tmp_path):
    data = _poll_rows(agent, tmp_path, _rows())
    assert [s["kind"] for s in data["segments"]] == ["thinking", "text", "tool"]
    assert data["segments"][0]["text"] == "hmm"
    assert data["segments"][1]["text"] == "Let me edit."
    tool = data["segments"][2]
    assert tool["id"] == "tu1" and tool["name"] == "Edit"
    assert tool["status"] == "ok" and tool["output"] == "ok"
    assert tool["images"] == []
    # The input rides through verbatim: the page renders a diff from it, so a
    # normalised or re-serialised copy is a rendering bug waiting to happen.
    assert tool["input"] == {"file_path": "/a.py", "old_string": "x=1",
                             "new_string": "x=2"}


def test_a_tool_still_waiting_for_its_result_is_running(agent, tmp_path):
    rows = [r for r in _rows() if r.get("type") != "user"]
    data = _poll_rows(agent, tmp_path, rows)
    tool = data["segments"][2]
    assert tool["status"] == "running"
    assert tool["output"] is None, "an absent result must not read as empty output"


def test_the_finalized_assistant_row_is_the_only_source_of_a_tool_call(agent, tmp_path):
    """The streamed `content_block_start` for the same call arrives with
    `input: {}` and its arguments only as `input_json_delta` fragments, so the
    finalized row is read and that one is ignored — otherwise every tool call is
    reported twice, once of them blank."""
    rows = _rows()
    rows.insert(3, {"type": "stream_event", "event": {
        "type": "content_block_start",
        "content_block": {"type": "tool_use", "id": "tu1", "name": "Edit",
                          "input": {}}}})
    data = _poll_rows(agent, tmp_path, rows)
    tools = [s for s in data["segments"] if s["kind"] == "tool"]
    assert len(tools) == 1 and tools[0]["input"]["new_string"] == "x=2"


def test_a_replayed_assistant_row_does_not_report_the_tool_twice(agent, tmp_path):
    rows = _rows()
    rows.insert(4, rows[3])  # the same finalized message, written twice
    data = _poll_rows(agent, tmp_path, rows)
    assert [s["kind"] for s in data["segments"]] == ["thinking", "text", "tool"]


def test_several_tool_calls_in_one_message_keep_their_own_results(agent, tmp_path):
    data = _poll_rows(agent, tmp_path, [
        {"type": "assistant", "message": {"content": [
            {"type": "tool_use", "id": "a", "name": "Read", "input": {"file_path": "/1"}},
            {"type": "tool_use", "id": "b", "name": "Read", "input": {"file_path": "/2"}}]}},
        # Answered out of call order, which parallel tools do routinely.
        {"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "b", "content": "two"}]}},
        {"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "a", "content": "one"}]}},
    ])
    assert [(s["id"], s["output"]) for s in data["segments"]] == [
        ("a", "one"), ("b", "two")]


# ------------------------------------------------------- the result's payload

def test_a_string_content_tool_result_is_read_too(agent, tmp_path):
    """Most tools return `content` as a plain STRING; only the image-returning
    ones use the block list. Reading one shape reports the other as empty."""
    rows = _rows()
    rows[4]["message"]["content"][0]["content"] = "plain string output"
    data = _poll_rows(agent, tmp_path, rows)
    assert data["segments"][2]["output"] == "plain string output"


def test_an_errored_tool_result_says_so(agent, tmp_path):
    rows = _rows()
    rows[4]["message"]["content"][0].update(
        {"is_error": True, "content": "File does not exist."})
    data = _poll_rows(agent, tmp_path, rows)
    tool = data["segments"][2]
    assert tool["status"] == "error" and tool["output"] == "File does not exist."


def test_image_blocks_in_a_tool_result_are_captured(agent, tmp_path):
    rows = _rows()
    rows[4]["message"]["content"][0]["content"] = [
        {"type": "text", "text": "shot taken"},
        {"type": "image", "source": {"type": "base64", "media_type": "image/png",
                                     "data": "AAAA"}}]
    tool = _poll_rows(agent, tmp_path, rows)["segments"][2]
    assert tool["output"] == "shot taken"
    assert tool["images"] == [{"media_type": "image/png", "data": "AAAA"}]


def test_an_oversized_image_is_dropped_and_the_output_says_it_was(agent, tmp_path):
    """Every poll re-sends the whole segment list, so a multi-megabyte base64
    blob would be re-encoded and re-parsed for the rest of the turn. Dropped
    SILENTLY it would look like a tool that returned nothing, hence the note."""
    rows = _rows()
    big = "A" * (agent.SEGMENT_IMAGE_CAP + 1)
    rows[4]["message"]["content"][0]["content"] = [
        {"type": "image", "source": {"type": "base64", "media_type": "image/png",
                                     "data": big}}]
    tool = _poll_rows(agent, tmp_path, rows)["segments"][2]
    assert tool["images"] == []
    assert "image dropped" in tool["output"]
    assert big not in tool["output"], "the blob came back through the note"


def test_output_is_capped_with_a_tail_saying_how_much_is_missing(agent, tmp_path):
    rows = _rows()
    rows[4]["message"]["content"][0]["content"] = "x" * 4500
    tool = _poll_rows(agent, tmp_path, rows)["segments"][2]
    assert tool["output"] == "x" * 4000 + "… (+500 chars)"
    assert agent.SEGMENT_OUTPUT_CAP == 4000


def test_output_exactly_at_the_cap_keeps_no_tail(agent, tmp_path):
    rows = _rows()
    rows[4]["message"]["content"][0]["content"] = "x" * 4000
    assert _poll_rows(agent, tmp_path, rows)["segments"][2]["output"] == "x" * 4000


def test_a_result_naming_an_unknown_tool_use_id_is_ignored(agent, tmp_path):
    rows = _rows()
    rows[4]["message"]["content"][0]["tool_use_id"] = "nope"
    data = _poll_rows(agent, tmp_path, rows)
    tool = data["segments"][2]
    assert tool["status"] == "running" and tool["output"] is None
    assert len([s for s in data["segments"] if s["kind"] == "tool"]) == 1, (
        "an unmatched result invented a segment of its own")


def test_a_result_that_lands_before_its_tool_use_still_joins(agent, tmp_path):
    """Rows are read in file order, and nothing guarantees the result cannot be
    flushed first. Dropping it would leave a finished tool stuck on "running"
    for the rest of the session."""
    rows = _rows()
    result_row = rows.pop(4)
    rows.insert(3, result_row)
    tool = _poll_rows(agent, tmp_path, rows)["segments"][2]
    assert tool["status"] == "ok" and tool["output"] == "ok"


# -------------------------------------------------------------- what is shown

def test_the_app_state_plumbing_tool_is_not_a_segment(agent, tmp_path):
    """`app_state` is this template's own bridge asking the page what it is
    showing — nobody asked for it and it has no output worth reading. Only that
    EXACT tool is stripped: every other MCP tool is a real call the user is
    entitled to see."""
    plumbing = "mcp__%s__%s" % (agent.PERMISSION_SERVER, agent.APP_STATE_TOOL)
    assert plumbing == "mcp__fused_render__app_state"
    data = _poll_rows(agent, tmp_path, [
        {"type": "assistant", "message": {"content": [
            {"type": "tool_use", "id": "p1", "name": plumbing, "input": {}},
            {"type": "tool_use", "id": "o1", "name": "mcp__other__thing",
             "input": {"q": 1}}]}},
        {"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "p1", "content": "{...}"},
            {"type": "tool_result", "tool_use_id": "o1", "content": "answer"}]}},
    ])
    assert [(s["name"], s["output"]) for s in data["segments"]] == [
        ("mcp__other__thing", "answer")]


def test_a_transcript_from_before_the_rename_still_hides_app_state(agent, tmp_path):
    """The server was `fused_approvals` before it carried more than approvals.
    A chat restored from a transcript written then still names the old tool,
    and its `app_state` reads must stay out of the history all the same."""
    assert agent.LEGACY_PERMISSION_SERVER == "fused_approvals"
    data = _poll_rows(agent, tmp_path, [
        {"type": "assistant", "message": {"content": [
            {"type": "tool_use", "id": "p1",
             "name": "mcp__fused_approvals__app_state", "input": {}}]}},
        {"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "p1", "content": "{...}"}]}},
    ])
    assert data["segments"] == []


def test_meta_and_sidechain_rows_are_skipped(agent, tmp_path):
    """Synthetic rows (`isMeta`) and subagent rows (`isSidechain`) are not this
    conversation — the same guard `_history` has always applied to turns."""
    segments = agent._segments_from_rows([
        {"type": "assistant", "isMeta": True, "message": {"content": [
            {"type": "text", "text": "injected"}]}},
        {"type": "assistant", "isSidechain": True, "message": {"content": [
            {"type": "tool_use", "id": "s1", "name": "Bash", "input": {}}]}},
        {"type": "assistant", "message": {"content": [
            {"type": "text", "text": "mine"}]}},
    ])
    assert [(s["kind"], s["text"]) for s in segments] == [("text", "mine")]


# ------------------------------------------------------------------- thinking
# The live page showed a "Thought for a moment" disclosure that unfolded to
# NOTHING. The rows below are copied from real `out.jsonl` files this very
# template wrote during live runs (CLI 2.1.226): the wire key IS `thinking` (as
# the original fixture assumed), but whether it holds anything is
# MODEL-DEPENDENT.
#
#   claude-sonnet-5    every delta is `{"type": "thinking_delta",
#                      "thinking": "", "estimated_tokens": 50}` and the
#                      finalized block is `{"type": "thinking", "thinking": "",
#                      "signature": "Es…"}` — the trace is REDACTED, and only
#                      its token estimate (a `system/thinking_tokens` row)
#                      survives.
#   claude-haiku-4-5   the real trace, in both places.
#
# Measured over 20 run dirs: the two surfaces always agree inside a run
# (all-empty or all-real, never one of each), so where it is redacted there is
# nothing to recover — the only honest rendering is no block at all.


def _redacted_thinking_rows():
    """A sonnet-5 turn, verbatim shapes: a thinking block whose text was
    redacted, then a reply."""
    return [
        {"type": "stream_event", "event": {
            "type": "content_block_start", "index": 0,
            "content_block": {"type": "thinking", "thinking": "",
                              "signature": ""}}},
        {"type": "system", "subtype": "thinking_tokens",
         "estimated_tokens": 50, "estimated_tokens_delta": 50},
        {"type": "stream_event", "event": {
            "type": "content_block_delta", "index": 0,
            "delta": {"type": "thinking_delta", "thinking": "",
                      "estimated_tokens": 50}}},
        {"type": "stream_event", "event": {
            "type": "content_block_delta", "index": 0,
            "delta": {"type": "thinking_delta", "thinking": "",
                      "estimated_tokens": None}}},
        {"type": "assistant", "message": {"model": "claude-sonnet-5", "content": [
            {"type": "thinking", "thinking": "", "signature": "EsoDCokBCBAYAipA"}]}},
        _delta("text_delta", "Done."),
        {"type": "assistant", "message": {"model": "claude-sonnet-5", "content": [
            {"type": "text", "text": "Done."}]}},
    ]


def test_a_redacted_thinking_trace_produces_no_segment_at_all(agent, tmp_path):
    """The reported bug. An empty-bodied disclosure is worse than none: it is a
    control that promises something to read and has nothing."""
    data = _poll_rows(agent, tmp_path, _redacted_thinking_rows())
    assert [s["kind"] for s in data["segments"]] == ["text"]
    assert data["segments"][0]["text"] == "Done."


def test_a_thinking_segment_always_has_a_body(agent, tmp_path):
    """The invariant the page renders against, including a trace that is pure
    whitespace — which the per-chunk guard alone would let through."""
    rows = _redacted_thinking_rows()
    rows.insert(4, _delta("thinking_delta", "   \n  "))
    for seg in agent._segments_from_rows(rows):
        if seg["kind"] == "thinking":
            assert seg["text"].strip(), "an empty thinking segment reached the page"
    assert [s["kind"] for s in _poll_rows(agent, tmp_path, rows)["segments"]] == ["text"]


def test_a_streamed_thinking_trace_is_read_once_not_twice(agent, tmp_path):
    """The haiku-4-5 shape: the finalized `assistant` row repeats verbatim the
    trace its deltas already delivered, so reading both says it twice."""
    data = _poll_rows(agent, tmp_path, [
        _delta("thinking_delta", "The user is asking "),
        _delta("thinking_delta", "for the goal of life."),
        {"type": "assistant", "message": {"model": "claude-haiku-4-5-20251001",
                                          "content": [
            {"type": "thinking",
             "thinking": "The user is asking for the goal of life.",
             "signature": "EqICCokBCBAYAipA"}]}},
        _delta("text_delta", "42."),
    ])
    assert [(s["kind"], s["text"]) for s in data["segments"]] == [
        ("thinking", "The user is asking for the goal of life."),
        ("text", "42.")]


def test_thinking_is_read_from_the_finalized_row_when_nothing_streamed(
        agent, tmp_path):
    """A row set with no thinking DELTA at all — which is every transcript
    `_history` reads (there are no `stream_event` rows there), so the reasoning
    of a restored turn had no source and never appeared."""
    data = _poll_rows(agent, tmp_path, [
        {"type": "assistant", "message": {"content": [
            {"type": "thinking", "thinking": "Read it first.", "signature": "EqIC"},
            {"type": "tool_use", "id": "tu1", "name": "Read",
             "input": {"file_path": "/a.py"}}]}},
        {"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "tu1", "content": "x=1"}]}},
        {"type": "assistant", "message": {"content": [
            {"type": "text", "text": "It sets x."}]}},
    ])
    assert [(s["kind"], s.get("name") or s["text"]) for s in data["segments"]] == [
        ("thinking", "Read it first."), ("tool", "Read"), ("text", "It sets x.")]


def test_the_thinking_gate_is_separate_from_the_text_gate(agent, tmp_path):
    """Two different questions: text streamed here, thinking did not. One shared
    gate would have let a run's PROSE decide where its reasoning is read from."""
    rows = _redacted_thinking_rows()
    # ...the same run, except the finalized block DID carry the trace.
    rows[4] = {"type": "assistant", "message": {"content": [
        {"type": "thinking", "thinking": "Weighing it up.", "signature": "Es"}]}}
    data = _poll_rows(agent, tmp_path, rows)
    assert [(s["kind"], s["text"]) for s in data["segments"]] == [
        ("thinking", "Weighing it up."), ("text", "Done.")]
    assert data["text"] == "Done.", "the flat field is untouched by any of this"


def test_a_progress_update_is_its_own_prose_kind_not_folded_thinking(
        agent, tmp_path, monkeypatch):
    live = [dict(_delta("thinking_delta", "Loading."), thinking_display="updates"),
            _delta("text_delta", "Done.")]
    assert [(s["kind"], s["text"]) for s in agent._segments_from_rows(live)] == [
        ("update", "Loading."), ("text", "Done.")]
    saved = dict(_t_assistant([{"type": "thinking", "thinking": "Loading."}]),
                 thinkingDisplay="updates")
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("go"), saved, _t_assistant([{"type": "thinking", "thinking": "Hmm."}])])
    assert [s["kind"] for s in turns[-1]["segments"]] == ["update", "thinking"]
    assert agent._segments_from_rows([saved], _nested=True)[0]["kind"] == "thinking"


# ---------------------------------------------------------- text did not move

def _old_text(rows):
    """The text accumulation EXACTLY as `_poll` did it before segments existed.

    A second implementation on purpose (D146): asserting the new payload against
    a value produced by the new code would pass for any accumulation at all.
    """
    text_parts, pending_sep = [], False
    for row in rows:
        if row.get("type") != "stream_event":
            continue
        ev = row.get("event", {})
        if ev.get("type") == "content_block_delta":
            if ev.get("delta", {}).get("type") == "text_delta":
                if pending_sep:
                    text_parts.append("\n\n")
                    pending_sep = False
                text_parts.append(ev["delta"].get("text", ""))
        elif ev.get("type") == "message_stop":
            pending_sep = bool(text_parts)
    return "".join(text_parts)


def _multi_message_rows():
    """A tool-using turn: TWO assistant messages, which is what makes the
    separator matter — without it their texts concatenate mid-word."""
    return [
        {"type": "system", "session_id": "s1"},
        _delta("thinking_delta", "plan it"),
        _delta("text_delta", "First."),
        {"type": "assistant", "message": {"content": [
            {"type": "text", "text": "First."},
            {"type": "tool_use", "id": "tu1", "name": "Bash",
             "input": {"command": "ls"}}]}},
        _STOP,
        {"type": "user", "message": {"content": [
            {"type": "tool_result", "tool_use_id": "tu1", "content": "a\nb"}]}},
        _delta("text_delta", "Done."),
        _STOP,
        {"type": "result", "result": "Done.", "session_id": "s1"},
    ]


def test_text_is_byte_identical_to_the_pre_segments_accumulation(agent, tmp_path):
    rows = _multi_message_rows()
    data = _poll_rows(agent, tmp_path, rows)
    assert data["text"] == _old_text(rows) == "First.\n\nDone."


def test_the_text_segments_join_back_into_the_text_field(agent, tmp_path):
    """Two copies of one rule (the accumulator and the segment builder) need a
    test that they agree, not a comment saying they should. The message
    separator therefore lives INSIDE the segment that follows it."""
    rows = _multi_message_rows()
    data = _poll_rows(agent, tmp_path, rows)
    joined = "".join(s["text"] for s in data["segments"] if s["kind"] == "text")
    assert joined == data["text"]
    assert [s["kind"] for s in data["segments"]] == [
        "thinking", "text", "tool", "text"]


def test_a_streamed_message_does_not_also_adopt_its_finalized_text(agent, tmp_path):
    """The finalized `assistant` row repeats the text that already streamed as
    deltas. Reading both says everything twice."""
    data = _poll_rows(agent, tmp_path, _rows())
    assert [s["text"] for s in data["segments"] if s["kind"] == "text"] == [
        "Let me edit."]


def test_the_finalized_row_landing_after_message_stop_still_says_it_once(
        agent, tmp_path):
    """The de-duplication must not hinge on where the `assistant` row sits
    relative to its own `message_stop` — nothing in the format pins that, and a
    per-message flag reset at the stop would double every reply the moment the
    CLI reordered the two."""
    data = _poll_rows(agent, tmp_path, [
        _delta("text_delta", "Once."),
        _STOP,
        {"type": "assistant", "message": {"content": [
            {"type": "text", "text": "Once."}]}},
        {"type": "result", "result": "Once.", "session_id": "s1"},
    ])
    assert [(s["kind"], s["text"]) for s in data["segments"]] == [("text", "Once.")]
    assert data["text"] == "Once."


def test_on_a_delta_less_run_text_is_a_subset_of_the_segments(agent, tmp_path):
    """The documented asymmetry, pinned rather than "fixed".

    With no `stream_event` rows (a CLI without `--include-partial-messages`) the
    finalized blocks are the only text there is, so segments carry EVERY message
    — while `text` takes its own long-standing fallback, the `result` row, which
    holds the LAST assistant message only. So the two disagree here, in one
    direction only: `text` is a strict subset, never a superset and never a
    different turn. `text`'s byte identity is the harder constraint, so this is
    the documented contract (`_segments_from_rows`' docstring states it) and the
    reason anything rendering a turn renders segments when it has them.
    """
    data = _poll_rows(agent, tmp_path, [
        {"type": "assistant", "message": {"content": [
            {"type": "text", "text": "one"}]}},
        {"type": "assistant", "message": {"content": [
            {"type": "text", "text": "two"}]}},
        {"type": "result", "result": "two", "session_id": "s1"},
    ])
    assert data["text"] == "two"  # the pre-existing fallback, unchanged
    assert [(s["kind"], s["text"]) for s in data["segments"]] == [
        ("text", "one\n\ntwo")]
    assert data["text"] in data["segments"][0]["text"], (
        "the flat field must stay a subset of the transcript, not a variant")


def test_a_long_turn_still_returns_plain_strings_and_the_whole_text(agent):
    """Segments accumulate their text as a parts LIST and join once, because
    `+=` on a str re-copies the turn per delta on a path that re-runs every
    400 ms. The list is an implementation detail, so this pins both halves of
    the finalize step at a size where the old shape was measurably slow: the
    schema still says `text: str`, and nothing was lost in the join.

    The cost itself is not asserted — a wall-clock threshold under `-n auto` is
    a flaky test, not a guarantee — but a leaked list is exactly what a botched
    finalize looks like, and that is caught here.
    """
    rows = [_delta("thinking_delta", "t")] * 5000
    rows += [_delta("text_delta", "x")] * 20000
    segments = agent._segments_from_rows(rows)
    assert [s["kind"] for s in segments] == ["thinking", "text"]
    for seg in segments:
        assert isinstance(seg["text"], str), "the parts list leaked into the payload"
    assert segments[0]["text"] == "t" * 5000
    assert segments[1]["text"] == "x" * 20000


def test_a_half_written_last_line_is_skipped(agent, tmp_path):
    """A run killed mid-write leaves a partial line. The existing loop skips it
    and the next poll gets it; the accumulator must not be the thing that turns
    that into a traceback."""
    data = _poll_rows(agent, tmp_path, _rows()[:4],
                      tail='{"type": "user", "message": {"cont')
    assert [s["kind"] for s in data["segments"]] == ["thinking", "text", "tool"]
    assert data["segments"][2]["status"] == "running"


def test_segments_do_not_disturb_the_rest_of_the_poll_payload(agent, tmp_path):
    """Additive means additive: every other field is what it was."""
    rows = _multi_message_rows()
    rows.insert(1, {"type": "stream_event", "event": {
        "type": "message_delta", "usage": {"output_tokens": 7}}})
    rows.insert(2, {"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": "sk", "name": "Skill",
         "input": {"skill": "brainstorming"}}]}})
    data = _poll_rows(agent, tmp_path, rows)
    assert data["done"] and data["session_id"] == "s1" and not data["error"]
    assert data["tokens"] == 7 and data["phase"] == "composing"
    assert data["skills"] == [{"id": "sk", "skill": "brainstorming"}]
    assert data["retry"] is None and data["retry_total"] == 0
    assert data["permissions"] == [] and data["app_state"] == []


def test_an_empty_run_has_an_empty_segment_list(agent, tmp_path):
    data = _poll_rows(agent, tmp_path, [])
    assert data["segments"] == []
    # ...and so does the unknown-run refusal, so the page never has to guard.
    agent.RUNS = str(tmp_path)
    assert agent._poll("nope")["segments"] == []


# ------------------------------------------------------------------- history

def _history(agent, tmp_path, monkeypatch, rows):
    """`_history` over a persisted transcript whose rows are `rows`.

    The transcript's row shape differs from `out.jsonl`: the API message nests
    under `message` WITH its `role`, and there are no `stream_event` rows.
    """
    target = tmp_path / "proj" / "page.html"
    os.makedirs(target.parent, exist_ok=True)
    target.write_text("<html></html>")
    projects = tmp_path / "projects"
    monkeypatch.setattr(agent, "PROJECTS", str(projects))
    d = projects / agent._munge(str(target.parent))
    os.makedirs(d, exist_ok=True)
    with open(d / "sess1.jsonl", "w", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row) + "\n")
    return agent._history(str(target), "sess1")["turns"]


def _t_user(text):
    return {"type": "user", "message": {"role": "user", "content": text}}


def _t_assistant(content):
    return {"type": "assistant", "message": {"role": "assistant",
                                             "content": content}}


def _t_result(tool_use_id, content):
    return {"type": "user", "message": {"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": tool_use_id, "content": content}]}}


def test_history_turns_carry_segments(agent, tmp_path, monkeypatch):
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("fix the title"),
        _t_assistant([{"type": "text", "text": "Editing now."},
                      {"type": "tool_use", "id": "tu1", "name": "Edit",
                       "input": {"file_path": "/page.html"}}]),
        _t_result("tu1", "applied"),
        _t_assistant([{"type": "text", "text": "Done."}]),
    ])
    assert [t["role"] for t in turns] == ["user", "assistant"]
    # The text turn is untouched — consecutive assistant rows still merge.
    assert turns[1]["text"] == "Editing now.\n\nDone."
    kinds = [(s["kind"], s.get("name") or s.get("text")) for s in turns[1]["segments"]]
    assert kinds == [("text", "Editing now."), ("tool", "Edit"), ("text", "Done.")]
    tool = turns[1]["segments"][1]
    assert tool["status"] == "ok" and tool["output"] == "applied"


def test_a_restored_reply_carries_the_record_that_opened_it(
        agent, tmp_path, monkeypatch):
    """An assistant turn's `uuid` — the only identity a reply keeps.

    The page remembers which replies the reader folded, and it used to remember
    them by POSITION in this payload: a re-read that shifted the rows moved every
    fold one turn down the log, so the reply they had opened folded itself and
    its neighbour opened instead (`ui/Transcript.foldKey`).

    THE RECORD THAT OPENED THE REPLY, never a later one it merged. Consecutive
    assistant rows are one turn, and naming it after the newest row would give
    the same turn a different id every time another chunk landed — which is the
    bug again, one row further on.
    """
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("fix the title"),
        dict(_t_assistant([{"type": "text", "text": "Editing."}]), uuid="a1"),
        dict(_t_assistant([{"type": "text", "text": "Done."}]), uuid="a2"),
        _t_user("and the tests"),
        dict(_t_assistant([{"type": "tool_use", "id": "tu1", "name": "Bash",
                            "input": {"command": "pytest"}}]), uuid="a3"),
        dict(_t_result("tu1", "1 passed"), uuid="r1"),
    ])
    assert [t["role"] for t in turns] == ["user", "assistant", "user", "assistant"]
    assert turns[1]["text"] == "Editing.\n\nDone."
    assert turns[1]["uuid"] == "a1"
    # …and a reply that opened no TEXT turn at all — one that only called tools
    # — is named by the first row of the stretch its segments came from.
    assert turns[3]["text"] == "" and turns[3]["uuid"] == "a3"


def test_a_reply_with_no_record_id_carries_no_uuid_key(agent, tmp_path, monkeypatch):
    """Absent, not "" — the page falls back to the position key exactly as it
    did before, and an older transcript is unaffected."""
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("hi"),
        _t_assistant([{"type": "text", "text": "hello"}]),
    ])
    assert "uuid" not in turns[1]


def test_history_restores_a_turns_thinking_block(agent, tmp_path, monkeypatch):
    """The transcript has no `stream_event` rows at all, so its finalized
    `thinking` block is the only source there is — a restored turn used to lose
    its reasoning entirely, and a REDACTED one still (correctly) shows none."""
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("what does it do?"),
        _t_assistant([{"type": "thinking", "thinking": "Read the file first.",
                       "signature": "EqIC"},
                      {"type": "text", "text": "It sets the title."}]),
        _t_user("and now?"),
        _t_assistant([{"type": "thinking", "thinking": "", "signature": "EsoD"},
                      {"type": "text", "text": "Nothing."}]),
    ])
    assert [(s["kind"], s["text"]) for s in turns[1]["segments"]] == [
        ("thinking", "Read the file first."), ("text", "It sets the title.")]
    assert [(s["kind"], s["text"]) for s in turns[3]["segments"]] == [
        ("text", "Nothing.")]
    # The flat field is prose only, exactly as before.
    assert turns[1]["text"] == "It sets the title."


def test_history_keeps_a_stretch_that_only_called_tools(agent, tmp_path, monkeypatch):
    """An assistant message with no prose used to leave no turn at all, so the
    restored conversation silently lost the work it did."""
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("run the tests"),
        _t_assistant([{"type": "tool_use", "id": "tu1", "name": "Bash",
                       "input": {"command": "pytest"}}]),
        _t_result("tu1", "1 passed"),
    ])
    assert [t["role"] for t in turns] == ["user", "assistant"]
    assert turns[1]["text"] == ""
    assert [(s["kind"], s["name"]) for s in turns[1]["segments"]] == [("tool", "Bash")]


def test_history_does_not_leak_one_turns_segments_into_the_next(
        agent, tmp_path, monkeypatch):
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("one"),
        _t_assistant([{"type": "text", "text": "A"},
                      {"type": "tool_use", "id": "t1", "name": "Read", "input": {}}]),
        _t_result("t1", "r1"),
        _t_user("two"),
        _t_assistant([{"type": "text", "text": "B"},
                      {"type": "tool_use", "id": "t2", "name": "Glob", "input": {}}]),
        _t_result("t2", "r2"),
    ])
    assert [t["role"] for t in turns] == ["user", "assistant", "user", "assistant"]
    assert [s.get("name") for s in turns[1]["segments"]] == [None, "Read"]
    assert [s.get("name") for s in turns[3]["segments"]] == [None, "Glob"]
    assert turns[3]["segments"][1]["output"] == "r2"


def test_history_skips_meta_and_sidechain_rows(agent, tmp_path, monkeypatch):
    meta = _t_assistant([{"type": "tool_use", "id": "m", "name": "Bash", "input": {}}])
    meta["isMeta"] = True
    side = _t_assistant([{"type": "tool_use", "id": "s", "name": "Task", "input": {}}])
    side["isSidechain"] = True
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("go"), meta, side,
        _t_assistant([{"type": "text", "text": "hi"}]),
    ])
    assert [t["role"] for t in turns] == ["user", "assistant"]
    assert [s["kind"] for s in turns[1]["segments"]] == ["text"]


def test_history_still_hides_the_pushed_app_state_block(agent, tmp_path, monkeypatch):
    """The transcript holds what claude was SENT. Segments must not become a
    second route for the block the user never typed and never saw."""
    tag = agent.APP_STATE_TAG
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("<%s>{\"console\": []}</%s>\nfix it" % (tag, tag)),
        _t_assistant([{"type": "text", "text": "ok"}]),
    ])
    assert turns[0]["text"] == "fix it"
    assert tag not in json.dumps(turns)


def test_history_of_an_unknown_session_is_still_empty(agent, tmp_path, monkeypatch):
    monkeypatch.setattr(agent, "PROJECTS", str(tmp_path / "projects"))
    target = tmp_path / "page.html"
    target.write_text("x")
    # `transcript` rides on every history payload now (D415's watermark); the
    # rule this test owns is that neither of these renders a turn.
    assert agent._history(str(target), "missing")["turns"] == []
    assert agent._history(str(target), "../escape")["turns"] == []


# ------------------------------------------- the background-task wake (D415)

def _wake_row(summary="Background command \"pytest -q\" completed (exit code 0)",
              status="completed"):
    """The `out.jsonl` shape: a `system` row the CLI writes when the harness
    wakes the run because a background shell finished."""
    return {"type": "system", "subtype": "task_notification",
            "status": status, "summary": summary}


def test_a_task_notification_becomes_a_notice_segment(agent, tmp_path):
    data = _poll_rows(agent, tmp_path, [
        _delta("text_delta", "Started the tests."),
        {"type": "result", "result": "Started the tests.", "session_id": "s1"},
        _wake_row(),
        _delta("text_delta", "They passed."),
    ])
    kinds = [s["kind"] for s in data["segments"]]
    assert kinds == ["text", "notice", "text"]
    assert data["segments"][1]["text"].startswith("Background command")
    assert data["segments"][1]["status"] == "completed"
    # The prose either side stays two segments, so the woken turn does not glue
    # itself onto the sentence that ended the previous one.
    assert data["segments"][2]["text"] == "They passed."


def test_a_wake_does_not_erase_the_reply_on_the_poll_after_it_arrives(
        agent, tmp_path):
    """B1 regression: `agent.py:3571`'s cursor used to advance past ANY
    `result` that had bytes after it, wake continuations included. Sequence:
    the turn ends with `result`, and by the time anyone polls, the CLI has
    already woken itself and written its notice row too — so the FIRST poll
    sees `[text, result, notice]` all at once and (with the bug) advances the
    cursor past `result`. The SECOND poll then starts reading from there and
    sees only `[notice]` — the reply the first poll already rendered is gone
    from what the page has to show, even though nothing ever asked for a new
    turn to begin."""
    run_dir = tmp_path / "run"
    os.makedirs(run_dir / "perm", exist_ok=True)
    out_path = run_dir / "out.jsonl"
    agent.RUNS = str(tmp_path)
    agent._alive = lambda _run_dir: True

    with open(out_path, "w", encoding="utf-8") as fh:
        for row in [
            _delta("text_delta", "Started the tests."),
            {"type": "result", "result": "Started the tests.",
             "session_id": "s1"},
            _wake_row(),
        ]:
            fh.write(json.dumps(row) + "\n")

    first = agent._poll("run")
    assert [s["kind"] for s in first["segments"]] == ["text", "notice"]

    second = agent._poll("run")
    kinds = [s["kind"] for s in second["segments"]]
    assert kinds == ["text", "notice"], (
        "the reply from the first poll must still be on screen alongside "
        "the wake, not dropped because the cursor skipped past it")
    assert second["segments"][0]["text"] == "Started the tests."


def test_a_task_notification_with_no_summary_still_says_something(agent, tmp_path):
    data = _poll_rows(agent, tmp_path, [_wake_row(summary="")])
    assert data["segments"] == []  # nothing to say = nothing drawn


def test_history_renders_a_task_notification_as_a_notice_not_a_bubble(
        agent, tmp_path, monkeypatch):
    """The persisted transcript records the wake as a synthetic `user` record of
    raw XML. It used to render as a message bubble the user never typed."""
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("run the tests in the background"),
        _t_assistant([{"type": "text", "text": "Started."}]),
        _t_user("<task-notification>\n<task-id>b1</task-id>\n"
                "<tool-use-id>toolu_9</tool-use-id>\n"
                "<status>completed</status>\n"
                "<summary>Background command \"pytest -q\" completed"
                "</summary>\n</task-notification>"),
        _t_assistant([{"type": "text", "text": "They passed."}]),
    ])
    assert [t["role"] for t in turns] == ["user", "assistant"]
    assert "task-notification" not in json.dumps(turns)
    assert [s["kind"] for s in turns[1]["segments"]] == ["text", "notice", "text"]
    assert turns[1]["segments"][1]["text"] == \
        'Background command "pytest -q" completed'
    notice = turns[1]["segments"][1]
    assert (notice["task_id"], notice["tool_use_id"], notice["source"]) == \
        ("b1", "toolu_9", "task")


def test_live_task_notification_carries_ids_and_source(agent, tmp_path):
    row = _wake_row()
    row.update(task_id="a1", tool_use_id="toolu_7")
    data = _poll_rows(agent, tmp_path, [row])
    seg = data["segments"][0]
    assert (seg["task_id"], seg["tool_use_id"], seg["source"]) == \
        ("a1", "toolu_7", "task")


def test_a_background_subagents_own_jobs_draw_no_notice(agent, tmp_path):
    """A background subagent's shells land top-level in out.jsonl; only their
    `task_started` says `owned_by_subagent`. Each finished one used to draw a
    main-chat notice, dozens of them under one subagent card."""
    owned = _wake_row(summary="Poll runs")
    owned.update(task_id="b1", tool_use_id="toolu_sub")
    mine = _wake_row()
    mine.update(task_id="b2", tool_use_id="toolu_main")
    data = _poll_rows(agent, tmp_path, [
        {"type": "system", "subtype": "task_started", "task_id": "b1",
         "tool_use_id": "toolu_sub", "owned_by_subagent": True},
        owned,
        {"type": "system", "subtype": "task_started", "task_id": "b2",
         "tool_use_id": "toolu_main"},
        mine,
    ])
    assert [s.get("task_id") for s in data["segments"]] == ["b2"]


def test_a_subagent_job_started_before_the_rows_draws_no_notice(agent):
    """The poll window can begin after the job's `task_started`: the run-wide
    owned ids (`_subagent_task_ids`) name it instead."""
    row = _wake_row(summary="Poll runs")
    row.update(task_id="b1")
    assert agent._segments_from_rows([row], sub_jobs=frozenset({"b1"})) == []
    assert [s["kind"] for s in agent._segments_from_rows([row])] == ["notice"]


# ----- run-end wakes: peer messages, scheduled wake-ups, silent wakes, `wake`

_PEER_BODY = "SECRET-PEER-BODY please summarise the findings"


def _peer_row(live=False, **origin):
    row = {"type": "user", "message": {"role": "user", "content": _PEER_BODY},
           "origin": {"kind": "peer", "name": "foo",
                      "handbackToolUseId": "t1", **origin}}
    row.update({"isSynthetic": True, "isReplay": True} if live
               else {"isMeta": True})
    return row


def _wake_a_text(text):
    return {"type": "assistant", "message": {"content": [
        {"type": "text", "text": text}]}}


@pytest.mark.parametrize("live", [False, True])
def test_a_peer_row_is_a_wake_notice_without_its_content(agent, live):
    segs = agent._segments_from_rows([_peer_row(live, senderTaskId="a9")])
    assert segs == [{"kind": "notice", "text": "message from foo", "status": "",
                     "source": "peer", "wake": True, "task_id": "a9",
                     "tool_use_id": "t1"}]
    assert "SECRET-PEER-BODY" not in json.dumps(segs)


def test_a_peer_row_without_a_name_falls_back_to_from_then_generic(agent):
    seg = agent._segments_from_rows([_peer_row(name="", **{"from": "bar"})])[0]
    assert seg["text"] == "message from bar"
    seg = agent._segments_from_rows([_peer_row(name="", **{"from": ""})])[0]
    assert seg["text"] == "message from another session"


@pytest.mark.parametrize("extra", [{"wakeupSource": "schedule_wakeup"},
                                   {"turnOrigin": "scheduled"}])
def test_a_scheduled_wakeup_row_is_a_wake_notice(agent, extra):
    row = {"type": "user", "isMeta": True, "promptSource": "system",
           "message": {"role": "user", "content": "check the build"}, **extra}
    segs = agent._segments_from_rows([row])
    assert segs == [{"kind": "notice", "text": "scheduled wake-up", "status": "",
                     "source": "wake", "wake": True}]


def test_a_plain_meta_string_row_is_still_skipped(agent):
    row = {"type": "user", "isMeta": True,
           "message": {"role": "user", "content": "<local-command-caveat>x"}}
    assert agent._segments_from_rows([row]) == []


def test_history_keeps_a_peer_row_as_a_notice_not_a_user_turn(
        agent, tmp_path, monkeypatch):
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("do the thing"),
        _t_assistant([{"type": "text", "text": "ANSWER"}]),
        _peer_row(),
        _t_assistant([{"type": "text", "text": "after"}]),
    ])
    assert [t["role"] for t in turns] == ["user", "assistant"]
    segs = turns[1]["segments"]
    assert [s["kind"] for s in segs] == ["text", "notice", "text"]
    assert segs[1]["source"] == "peer" and segs[1]["wake"] is True
    assert "SECRET-PEER-BODY" not in json.dumps(turns)


def test_peer_row_is_never_a_new_turn(agent):
    assert agent._starts_new_turn(_peer_row()) is False
    row = _peer_row(live=True)
    row["message"]["content"] = "<command-name>/x</command-name>"
    assert agent._starts_new_turn(row) is False


def test_live_task_notice_after_a_result_is_a_wake(agent):
    segs = agent._segments_from_rows([
        _wake_a_text("answer"), {"type": "result", "result": "answer"}, _wake_row()])
    assert segs[-1]["kind"] == "notice" and segs[-1]["wake"] is True


def test_live_task_notice_mid_run_is_not_a_wake(agent):
    segs = agent._segments_from_rows([
        _wake_a_text("answer"),
        {"type": "assistant", "message": {"content": [
            {"type": "tool_use", "id": "x", "name": "Bash",
             "input": {"command": "ls"}}]}},
        _wake_row()])
    assert segs[-1]["kind"] == "notice" and segs[-1]["wake"] is False


def test_live_notice_after_result_then_tool_is_not_a_wake(agent):
    """`hard_break` would still be True here; `run_ended` is not."""
    segs = agent._segments_from_rows([
        _wake_a_text("answer"), {"type": "result", "result": "answer"},
        {"type": "assistant", "message": {"content": [
            {"type": "tool_use", "id": "x", "name": "Bash",
             "input": {"command": "ls"}}]}},
        _wake_row()])
    assert segs[-1]["wake"] is False


def test_persisted_task_notification_row_is_a_wake(agent):
    segs = agent._segments_from_rows([_t_user(
        "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n"
        "<summary>done</summary>\n</task-notification>")])
    assert segs[0]["source"] == "task" and segs[0]["wake"] is True


def test_live_silent_wake_marks_the_run_ending_text_final(agent):
    segs = agent._segments_from_rows([
        _wake_a_text("A"), {"type": "result", "result": "A"},
        {"type": "system", "subtype": "init"}, _wake_a_text("B")])
    assert [(s["text"].strip(), s.get("final")) for s in segs] == [("A", True), ("B", None)]


def test_final_survives_a_trailing_mid_run_task_notice(agent):
    segs = agent._segments_from_rows([
        _wake_a_text("A"), _wake_row(), {"type": "result", "result": "A"}])
    assert segs[0]["text"].strip() == "A" and segs[0].get("final") is True
    assert segs[-1]["kind"] == "notice" and segs[-1]["wake"] is False


def test_final_plain_text_then_result_still_final(agent):
    segs = agent._segments_from_rows([
        _wake_a_text("A"), {"type": "result", "result": "A"}])
    assert segs[-1].get("final") is True


def test_tool_ending_run_gets_no_final(agent):
    segs = agent._segments_from_rows([
        _wake_a_text("A"),
        {"type": "assistant", "message": {"content": [
            {"type": "tool_use", "id": "x", "name": "Bash",
             "input": {"command": "ls"}}]}},
        {"type": "result", "result": ""}])
    assert not any(s.get("final") for s in segs)


def test_live_compact_boundary_notice_is_sourced_compact(agent, tmp_path):
    data = _poll_rows(agent, tmp_path, [
        {"type": "system", "subtype": "compact_boundary",
         "compact_metadata": {"pre_tokens": 100, "post_tokens": 10,
                              "trigger": "auto"}}])
    assert data["segments"][0]["kind"] == "notice"
    assert data["segments"][0]["source"] == "compact"


_SUMMARY = ("This session is being continued from a previous conversation "
            "that ran out of context.\n\nSummary:\n1. Primary request: fix X")


def _compact_rows(meta):
    return [
        _t_user("fix X"),
        _t_assistant([{"type": "text", "text": "On it."}]),
        {"type": "system", "subtype": "compact_boundary",
         "compactMetadata": meta},
        {**_t_user(_SUMMARY), "isCompactSummary": True, "uuid": "u-sum"},
        _t_assistant([{"type": "text", "text": "Continuing."}]),
    ]


def test_compact_label_rounds_half_up_like_the_frontend(agent):
    # compact.ts uses Math.round (half-up); Python's round() is banker's.
    assert (agent._compact_label(2500, 4500)
            == "Context compacted \u00b7 3k \u2192 5k tokens")


def test_history_renders_a_compaction_summary_as_a_compact_turn(
        agent, tmp_path, monkeypatch):
    turns = _history(agent, tmp_path, monkeypatch, _compact_rows(
        {"trigger": "auto", "preTokens": 167165, "postTokens": 16130}))
    assert [t["role"] for t in turns] == ["user", "assistant", "compact",
                                          "assistant"]
    c = turns[2]
    assert c["text"] == "1. Primary request: fix X"
    assert (c["trigger"], c["pre_tokens"], c["post_tokens"]) == \
        ("auto", 167165, 16130)
    assert c["uuid"] == "u-sum"


def test_history_compact_turn_omits_absent_numbers(
        agent, tmp_path, monkeypatch):
    turns = _history(agent, tmp_path, monkeypatch, _compact_rows(
        {"trigger": "auto", "preTokens": 5000}))
    c = [t for t in turns if t["role"] == "compact"][0]
    assert "post_tokens" not in c and c["pre_tokens"] == 5000


def test_a_compaction_summary_is_not_human_text(agent):
    assert agent._compact_summary_text("no preamble here") == "no preamble here"
    rows = [{"type": "user", "isCompactSummary": True,
             "message": {"content": _SUMMARY}}]
    assert agent._segments_from_rows(rows) == []


def test_live_compact_boundary_is_a_notice_segment(agent):
    segs = agent._segments_from_rows([
        {"type": "system", "subtype": "compact_boundary",
         "compact_metadata": {"trigger": "auto", "pre_tokens": 167165,
                              "post_tokens": 16130}}])
    assert [(s["kind"], s["text"]) for s in segs] == \
        [("notice", "Context compacted \u00b7 167k \u2192 16k tokens")]
    bare = agent._segments_from_rows([
        {"type": "system", "subtype": "compact_boundary"}])
    assert bare[0]["text"] == "Context compacted"


def test_history_drops_the_other_synthetic_user_records_too(
        agent, tmp_path, monkeypatch):
    """Everything in `_MACHINERY_DROP` is Claude Code writing a `user` record on
    the user's behalf — none of them are turns."""
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("<system-reminder>be nice</system-reminder>"),
        _t_user("<bash-input>ls</bash-input>"),
        _t_user("hello"),
        _t_assistant([{"type": "text", "text": "hi"}]),
    ])
    assert [t["text"] for t in turns if t["role"] == "user"] == ["hello"]


def test_a_message_that_merely_mentions_the_tag_is_still_the_users(
        agent, tmp_path, monkeypatch):
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("why does <task-notification> render as XML?"),
    ])
    assert [t["role"] for t in turns] == ["user"]


# ------------------------------- the transcript watermark (D415)

def test_history_hands_back_the_file_it_read(agent, tmp_path, monkeypatch):
    """The page follows the conversation by this: it re-renders when the file
    moves past the watermark its last render came with. The PATH rides along
    because resolving an id to a transcript is `_history`'s job — it is the only
    reader that knows which folder this chat is open on — and the liveness
    endpoint refuses to guess it."""
    import os
    target = tmp_path / "proj" / "page.html"
    os.makedirs(target.parent, exist_ok=True)
    target.write_text("<html></html>")
    projects = tmp_path / "projects"
    monkeypatch.setattr(agent, "PROJECTS", str(projects))
    d = projects / agent._munge(str(target.parent))
    os.makedirs(d, exist_ok=True)
    path = d / "sess1.jsonl"
    path.write_text(json.dumps(_t_user("hello")) + "\n")

    out = agent._history(str(target), "sess1")
    assert out["transcript"]["path"] == str(path)
    assert out["transcript"]["size"] == path.stat().st_size
    assert out["transcript"]["mtime"] == path.stat().st_mtime


def test_a_transcript_that_does_not_exist_yet_still_answers_a_watermark(
        agent, tmp_path, monkeypatch):
    """Zeroes, not a missing key: a chat can be open on a session whose first
    row has not been written, and the first row written moves the watermark."""
    import os
    target = tmp_path / "proj" / "page.html"
    os.makedirs(target.parent, exist_ok=True)
    target.write_text("<html></html>")
    monkeypatch.setattr(agent, "PROJECTS", str(tmp_path / "projects"))
    out = agent._history(str(target), "sess1")
    assert out["turns"] == []
    assert out["transcript"]["mtime"] == 0.0 and out["transcript"]["size"] == 0
    assert out["transcript"]["path"].endswith("sess1.jsonl")
    # ...and a refused id names no file at all rather than one it did not check.
    bad = agent._history(str(target), "../escape")
    assert bad["turns"] == [] and bad["transcript"]["path"] == ""


def test_the_watermark_is_stat_ed_before_the_rows_are_read(agent):
    """Order is the guarantee: a stat taken AFTER the read would describe rows
    the payload does not contain — a turn silently swallowed for good. Taken
    first, a write that lands mid-read costs one redundant re-render."""
    src = open(os.path.join(AGENT_DIR, "agent.py"), encoding="utf-8").read()
    body = src[src.index("def _history(file: str, session_id: str, app_reads: bool = False,"):]
    body = body[:body.index("\ndef ")]
    assert body.index("_transcript_stat(path)") < body.index("for line in open(path")


# ----------------------------------------------- the context-window reading
#
# The parity target is Claude Code's own `d$` filter and `TNe` normalisation,
# written down in `.claude-design/context-meter/claude-code-parity.md` §9. The
# meter this app draws and the meter the reader has in their terminal are over
# the same conversation, so a row the CLI skips has to be a row we skip.


def _history_payload(agent, tmp_path, monkeypatch, rows):
    """`_history`'s WHOLE payload (the helper above keeps only `turns`)."""
    target = tmp_path / "proj" / "page.html"
    os.makedirs(target.parent, exist_ok=True)
    target.write_text("<html></html>")
    projects = tmp_path / "projects"
    monkeypatch.setattr(agent, "PROJECTS", str(projects))
    d = projects / agent._munge(str(target.parent))
    os.makedirs(d, exist_ok=True)
    with open(d / "sess1.jsonl", "w", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row) + "\n")
    return agent._history(str(target), "sess1")


def _t_usage(text, usage, model="claude-sonnet-4-5"):
    return {"type": "assistant", "message": {
        "role": "assistant", "model": model,
        "content": [{"type": "text", "text": text}],
        "usage": usage}}


def _reading(inp=0, creation=0, read=0, out=0, model="claude-sonnet-4-5",
             compacted=False, window=None):
    return {"input_tokens": inp, "cache_creation_input_tokens": creation,
            "cache_read_input_tokens": read, "output_tokens": out,
            "model": model, "window": window, "compacted": compacted}


def test_history_context_carries_the_window_the_cli_taught(
        agent, tmp_path, monkeypatch):
    """The meter's denominator comes from the CLI, not a table. A `result`
    row's `modelUsage.<model>.contextWindow` is learned once (`_learn_windows`)
    and stamped on every later reading of that model — history and poll
    alike — so a CLI release that widens a model's window cannot leave the
    ring reading six times too full (Akshil, 2026-10-15)."""
    agent._learn_windows({"type": "result", "modelUsage": {
        "claude-haiku-5-5": {"contextWindow": 1000000, "inputTokens": 2},
        "claude-sonnet-4-6": {"contextWindow": 200000},
        "junk": {"contextWindow": "1m"},
        "zero": {"contextWindow": 0},
        "boolean": {"contextWindow": True},
    }})
    assert json.load(open(agent.MODEL_WINDOWS)) == {
        "claude-haiku-5-5": 1000000, "claude-sonnet-4-6": 200000}
    out = _history_payload(agent, tmp_path, monkeypatch, [
        _t_user("one"),
        _t_usage("first", {"input_tokens": 5, "output_tokens": 7},
                 model="claude-haiku-5-5"),
    ])
    assert out["context"] == _reading(5, 0, 0, 7, "claude-haiku-5-5",
                                      window=1000000)
    # A model nobody has named yet: None, and the page's table stands in.
    out = _history_payload(agent, tmp_path, monkeypatch, [
        _t_user("one"),
        _t_usage("first", {"input_tokens": 5, "output_tokens": 7},
                 model="claude-new-thing"),
    ])
    assert out["context"]["window"] is None


def test_learned_windows_merge_and_survive_a_bad_file(agent, tmp_path):
    agent._learn_windows({"modelUsage": {"a": {"contextWindow": 10}}})
    agent._learn_windows({"modelUsage": {"b": {"contextWindow": 20}}})
    # Same numbers again: nothing to say, nothing rewritten.
    before = os.stat(agent.MODEL_WINDOWS).st_mtime_ns
    agent._learn_windows({"modelUsage": {"a": {"contextWindow": 10}}})
    assert os.stat(agent.MODEL_WINDOWS).st_mtime_ns == before
    assert agent._known_window("a") == 10 and agent._known_window("b") == 20
    assert agent._known_window("") is None
    # A corrupt file costs the reading, never the payload.
    with open(agent.MODEL_WINDOWS, "w") as fh:
        fh.write("{not json")
    assert agent._known_window("a") is None
    agent._learn_windows({"modelUsage": {"c": {"contextWindow": 30}}})
    assert agent._known_window("c") == 30
    # No file at all, no result row with usage: both quiet.
    os.remove(agent.MODEL_WINDOWS)
    agent._learn_windows({"type": "result"})
    assert not os.path.exists(agent.MODEL_WINDOWS)
    assert agent._known_window("a") is None


def test_poll_stamps_the_window_its_own_result_row_taught(agent, tmp_path):
    """A chat's FIRST turn names its model (the assistant row) and its window
    (the result row) in the same batch, and the reading is built before the
    result row is read — so the poll re-stamps it at the end rather than
    making the first ring of every new chat read off the table."""
    out = _poll_rows(agent, tmp_path, [
        {"type": "assistant", "message": {
            "role": "assistant", "model": "claude-opus-5-5",
            "content": [{"type": "text", "text": "hi"}],
            "usage": {"input_tokens": 4, "output_tokens": 3}}},
        {"type": "result", "result": "hi", "session_id": "s1",
         "modelUsage": {"claude-opus-5-5": {"contextWindow": 1000000}}},
    ])
    assert out["context"]["window"] == 1000000
    assert agent._known_window("claude-opus-5-5") == 1000000


def test_history_reports_the_latest_assistant_usage_as_context(
        agent, tmp_path, monkeypatch):
    """What the composer's context meter draws. The LATEST reply, never a sum:
    each request re-sends the whole conversation, so the newest row's counts
    already describe the whole prompt that went up the wire — adding the older
    rows in would count the same tokens once per turn.

    RAW, not summed, because the page draws two readings off them: the pill's
    percentage is input-only (the statusline's own definition) and the
    auto-compact arithmetic behind the warning line adds the output in."""
    out = _history_payload(agent, tmp_path, monkeypatch, [
        _t_user("one"),
        _t_usage("first", {"input_tokens": 5, "cache_creation_input_tokens": 10,
                           "cache_read_input_tokens": 100, "output_tokens": 7}),
        _t_user("two"),
        _t_usage("second", {"input_tokens": 3, "cache_creation_input_tokens": 20,
                            "cache_read_input_tokens": 2000,
                            "output_tokens": 9},
                 model="claude-opus-5[1m]"),
    ])
    assert out["context"] == _reading(3, 20, 2000, 9, "claude-opus-5[1m]")


def test_history_context_is_null_when_no_reply_carries_usage(
        agent, tmp_path, monkeypatch):
    """A conversation with no usage on the wire (an older transcript, a chat
    whose first reply has not landed) says so with `None` rather than zeroes:
    the page draws no meter at all rather than an honest-looking 0%."""
    out = _history_payload(agent, tmp_path, monkeypatch, [
        _t_user("hello"),
        _t_assistant([{"type": "text", "text": "hi"}]),
    ])
    assert out["context"] is None
    # ...and so does a transcript that does not exist yet, and a refused id —
    # the key is on every shape of the payload, so the page never branches on
    # its absence.
    monkeypatch.setattr(agent, "PROJECTS", str(tmp_path / "nowhere"))
    target = tmp_path / "proj" / "page.html"
    assert agent._history(str(target), "sess1")["context"] is None
    assert agent._history(str(target), "../escape")["context"] is None


def test_history_context_ignores_junk_usage_without_losing_the_payload(
        agent, tmp_path, monkeypatch):
    """A transcript is somebody else's file format. A row whose `usage` is not
    a dict leaves the last good reading standing, and a missing or non-numeric
    field costs that field alone — never the whole history call."""
    out = _history_payload(agent, tmp_path, monkeypatch, [
        _t_usage("good", {"input_tokens": 100, "cache_read_input_tokens": 400,
                          "output_tokens": 2}),
        _t_usage("junk", "not-a-dict"),
        {"type": "assistant", "message": {"role": "assistant", "content": [
            {"type": "text", "text": "no usage key at all"}]}},
    ])
    assert out["context"] == _reading(100, 0, 400, 2)
    # A partly-numeric usage: only the fields that are numbers count, and a
    # row with no `model` reports "" so the page falls back to the picker.
    # `True` is deliberately not 1 token, which is what `isinstance(x, int)`
    # would have made of it.
    out = _history_payload(agent, tmp_path, monkeypatch, [
        {"type": "assistant", "message": {"role": "assistant", "content": [
            {"type": "text", "text": "odd"}],
            "usage": {"input_tokens": "lots", "cache_read_input_tokens": 12,
                      "cache_creation_input_tokens": None,
                      "output_tokens": True}}},
    ])
    assert out["context"] == _reading(0, 0, 12, 0, "")


def test_history_context_skips_synthetic_and_empty_usage_rows(
        agent, tmp_path, monkeypatch):
    """The rows the CLI writes when there was no API call. A rate-limit or
    api-error record is spelled `"<synthetic>"` and DOES carry a `usage`
    object — all zeros — so it has to be skipped by the model check rather
    than by the absence of one, and a zero usage from anywhere else says
    nothing about the window either. Both leave the last real reading up."""
    out = _history_payload(agent, tmp_path, monkeypatch, [
        _t_usage("real", {"input_tokens": 10, "cache_read_input_tokens": 90,
                          "output_tokens": 4}),
        _t_usage("rate limited", {"input_tokens": 0, "output_tokens": 0,
                                  "cache_creation_input_tokens": 0,
                                  "cache_read_input_tokens": 0},
                 model="<synthetic>"),
        _t_usage("nothing at all", {"input_tokens": 0, "output_tokens": 0}),
    ])
    assert out["context"] == _reading(10, 0, 90, 4)


def test_history_context_skips_the_interrupt_and_refusal_rows(
        agent, tmp_path, monkeypatch):
    """`ERROR_TEXTS` (§9): the texts the CLI writes INSTEAD of a reply. Their
    `usage` is bookkeeping, not the state of the window — and the interrupt
    rows in particular land at the end of a stopped turn, which is exactly
    where the meter would read them."""
    out = _history_payload(agent, tmp_path, monkeypatch, [
        _t_usage("real", {"input_tokens": 1, "cache_read_input_tokens": 1000,
                          "output_tokens": 5}),
        _t_usage("[Request interrupted by user]",
                 {"input_tokens": 999_999, "output_tokens": 1}),
        _t_usage("[Request interrupted by user for tool use]",
                 {"input_tokens": 999_999, "output_tokens": 1}),
        _t_usage("No response requested.",
                 {"input_tokens": 999_999, "output_tokens": 1}),
        # Matched by PREFIX: the refusal spells out what was refused after its
        # first sentence.
        _t_usage("The user doesn't want to take this action right now. "
                 "STOP what you are doing.",
                 {"input_tokens": 999_999, "output_tokens": 1}),
    ])
    assert out["context"] == _reading(1, 0, 1000, 5)


def test_history_context_reads_the_last_real_iteration(
        agent, tmp_path, monkeypatch):
    """`TNe`'s normalisation: when the API reports per-step `iterations`, the
    counts that describe the request are the LAST real step's — an advisor or
    compaction step is a detour inside the turn, not the prompt that went up
    the wire."""
    out = _history_payload(agent, tmp_path, monkeypatch, [
        _t_usage("stepped", {
            "input_tokens": 1, "output_tokens": 1,
            "iterations": [
                {"type": "message", "input_tokens": 5,
                 "cache_read_input_tokens": 50, "output_tokens": 2},
                {"type": "message", "input_tokens": 7,
                 "cache_read_input_tokens": 700, "output_tokens": 3},
                {"type": "advisor_message", "input_tokens": 900_000,
                 "output_tokens": 9},
                {"type": "compaction", "input_tokens": 900_000,
                 "output_tokens": 9},
            ]}),
    ])
    assert out["context"] == _reading(7, 0, 700, 3)


def test_history_context_follows_a_compaction(agent, tmp_path, monkeypatch):
    """A `compact_boundary` NEWER than the last reading replaces it. The rows
    above the boundary counted a conversation the model no longer holds; what
    it holds now is the summary, and only the boundary knows how big that is
    (`postTokens`) — as an ESTIMATE, since the API has not been asked yet."""
    boundary = {"type": "system", "subtype": "compact_boundary",
                "content": "Conversation compacted",
                "compactMetadata": {"trigger": "auto", "preTokens": 172718,
                                    "postTokens": 9876}}
    rows = [
        _t_usage("before", {"input_tokens": 2, "cache_read_input_tokens": 172_000,
                            "output_tokens": 700}),
        boundary,
    ]
    out = _history_payload(agent, tmp_path, monkeypatch, rows)
    assert out["context"] == _reading(9876, 0, 0, 0, "claude-sonnet-4-5",
                                      compacted=True)

    # A REAL READING AFTER THE BOUNDARY WINS, because it is the API's own count
    # of what the summary actually cost — the estimate was only ever a stand-in
    # for the answer this row carries.
    out = _history_payload(agent, tmp_path, monkeypatch, rows + [
        _t_usage("after", {"input_tokens": 3, "cache_read_input_tokens": 10_000,
                           "output_tokens": 40}),
    ])
    assert out["context"] == _reading(3, 0, 10_000, 40)

    # ...and a boundary with no `postTokens` leaves NOTHING to draw, which is
    # what the CLI's own statusline reports here too (`current_usage` is null
    # until the next API call).
    out = _history_payload(agent, tmp_path, monkeypatch, [
        rows[0], {"type": "system", "subtype": "compact_boundary"},
    ])
    assert out["context"] is None


def test_poll_reports_the_context_reading_mid_turn():
    """The CLI updates its statusline after every API RESPONSE, and one turn
    that calls six tools is seven responses — so the poll carries the same
    reading history does, off `message_start` (the earliest the input counts
    exist) and off the finished `assistant` rows.

    A source read rather than a run: `_poll` wants a live run dir and a live
    CLI, and what is worth pinning is that both seats exist and that both go
    through the one filter."""
    src = open(os.path.join(AGENT_DIR, "agent.py"), encoding="utf-8").read()
    body = src[src.index("def _poll(run_id: str"):]
    body = body[:body.index("\ndef ")]
    assert body.count("_context_usage(") == 2
    assert 'ev.get("message")' in body
    assert '"context": context,' in body


def _app_state_rows(agent):
    """A reply that reads the app once, mid-stream: text, the bridge's own
    `app_state` tool call with a reason, its result, more text, `result`."""
    plumbing = "mcp__%s__%s" % (agent.PERMISSION_SERVER, agent.APP_STATE_TOOL)
    return [
        {"type": "assistant", "message": {"role": "assistant", "content": [
            {"type": "text", "text": "Looking."},
            {"type": "tool_use", "id": "t-app", "name": plumbing,
             "input": {"reason": "Checking whether the banner cleared"}},
        ]}},
        {"type": "user", "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "t-app", "content": "{}"},
        ]}},
        {"type": "assistant", "message": {"role": "assistant", "content": [
            {"type": "text", "text": "It cleared."},
        ]}},
        {"type": "result", "subtype": "success", "result": "It cleared."},
    ]


def test_the_app_state_read_is_stripped_for_the_legacy_page(agent):
    """The template writes its own "read app state" line at answer time, so
    the bridge's call is not a segment (the pre-existing contract)."""
    segs = agent._segments_from_rows(_app_state_rows(agent))
    assert [s["kind"] for s in segs] == ["text", "text"] or \
        [s["kind"] for s in segs] == ["text"]
    assert not any(s["kind"] == "notice" for s in segs)
    assert not any(s["kind"] == "tool" for s in segs)


def test_the_app_state_read_is_a_notice_in_place_for_the_native_page(agent):
    """Owner E2E R1 (2026-09-10): the native page's own end-of-log note trailed
    the finished reply like a stuck status and was lost on reload. With
    `app_reads` the read is a notice segment between the prose it interrupted,
    carrying the tool's reason — same in a live poll and a restored history."""
    segs = agent._segments_from_rows(_app_state_rows(agent), app_reads=True)
    kinds = [s["kind"] for s in segs]
    assert "notice" in kinds
    note = segs[kinds.index("notice")]
    assert note["text"] == "read app state — Checking whether the banner cleared"
    assert note["status"] == "app_state"
    # In PLACE: prose before it, prose after it, never a tool chip for it.
    assert kinds.index("notice") > 0
    assert kinds[-1] == "text"
    assert "tool" not in kinds


def test_the_app_state_read_without_a_reason_is_a_bare_notice(agent):
    rows = _app_state_rows(agent)
    rows[0]["message"]["content"][1]["input"] = {}
    segs = agent._segments_from_rows(rows, app_reads=True)
    note = next(s for s in segs if s["kind"] == "notice")
    assert note["text"] == "read app state"


def test_poll_and_history_pass_app_reads_from_the_native_flag(agent, tmp_path):
    rows = _app_state_rows(agent)
    legacy = _poll_rows(agent, tmp_path, rows)
    assert not any(s["kind"] == "notice" for s in legacy["segments"])
    native = agent._poll("run", app_reads=True)
    assert any(s["kind"] == "notice" for s in native["segments"])


def test_a_twice_written_app_state_call_is_one_notice(agent):
    rows = _app_state_rows(agent)
    rows.insert(1, rows[0])  # the finalized assistant row, written again
    segs = agent._segments_from_rows(rows, app_reads=True)
    assert [s["kind"] for s in segs].count("notice") == 1


def test_a_streamed_text_segment_learns_when_it_ended_from_its_finalized_row(
        agent, tmp_path):
    """The deltas carry no clock; the finalized `assistant` row that repeats
    them is written when the message completes, so its stamp is the END of
    the streamed text — the point the page measures "Worked for" to."""
    rows = [
        _delta("text_delta", "Let me edit."),
        {"type": "assistant", "timestamp": "2026-10-04T10:00:09.000Z",
         "message": {"content": [{"type": "text", "text": "Let me edit."}]}},
        _STOP,
        {"type": "result", "result": "Let me edit.", "session_id": "s1"},
    ]
    segs = _poll_rows(agent, tmp_path, rows)["segments"]
    assert [s["kind"] for s in segs] == ["text"]
    assert "ts" not in segs[0]          # a delta opened it: no start clock
    assert segs[0]["ended"] == 1791108009.0
    assert segs[0]["text"] == "Let me edit."



# ------------------------------------------------- subagent nesting (SPEC T-2)

def _a_tool(tool_id, name, inp=None, parent=None):
    row = {"type": "assistant", "message": {"role": "assistant", "content": [
        {"type": "tool_use", "id": tool_id, "name": name, "input": inp or {}}]}}
    if parent:
        row["parent_tool_use_id"] = parent
    return row


def _a_text(text, parent=None):
    row = {"type": "assistant", "message": {"role": "assistant", "content": [
        {"type": "text", "text": text}]}}
    if parent:
        row["parent_tool_use_id"] = parent
    return row


def _u_result(tool_id, content="ok", parent=None):
    row = {"type": "user", "message": {"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": tool_id, "content": content}]}}
    if parent:
        row["parent_tool_use_id"] = parent
    return row


def test_subagent_rows_nest_under_their_parent_tool(agent):
    rows = [_delta("text_delta", "Delegating."), _STOP,
            _a_tool("toolu_A", "Agent", {"description": "map", "subagent_type": "Explore"}),
            _a_text("child looks around", parent="toolu_A"),
            _a_tool("toolu_c1", "Grep", {"pattern": "x"}, parent="toolu_A"),
            _u_result("toolu_c1", "3 hits", parent="toolu_A"),
            _a_text("child done", parent="toolu_A"),
            _u_result("toolu_A", "summary"),
            _delta("text_delta", "All set.")]
    segs = agent._segments_from_rows(rows)
    assert [s["kind"] for s in segs] == ["text", "tool", "text"]
    parent = segs[1]
    assert parent["name"] == "Agent" and parent["status"] == "ok"
    kids = parent["children"]
    assert [k["kind"] for k in kids] == ["text", "tool", "text"]
    assert kids[0]["text"] == "child looks around"
    assert kids[1]["name"] == "Grep" and kids[1]["output"] == "3 hits"
    # The child's prose never leaks into the parent's reply.
    assert "child" not in "".join(s.get("text", "") for s in segs
                                  if s["kind"] == "text")


def test_an_orphan_subagent_group_gets_a_synthetic_parent_at_the_end(agent):
    rows = [_a_text("child still going", parent="toolu_OLD"),
            _delta("text_delta", "main says hi")]
    segs = agent._segments_from_rows(rows)
    assert [s["kind"] for s in segs] == ["text", "tool"]
    orphan = segs[-1]
    assert orphan["orphan"] is True and orphan["name"] == "Agent"
    assert orphan["id"] == "toolu_OLD" and orphan["detail"] == ""
    assert orphan["children"][0]["text"] == "child still going"


def test_grandchildren_are_flattened_into_their_subagents_group(agent):
    rows = [_a_tool("toolu_A", "Agent", {"description": "outer"}),
            _a_tool("toolu_B", "Agent", {"description": "inner"}, parent="toolu_A"),
            _a_text("grandchild speaks", parent="toolu_B"),
            _u_result("toolu_B", "inner done", parent="toolu_A"),
            _u_result("toolu_A", "outer done")]
    segs = agent._segments_from_rows(rows)
    assert len(segs) == 1, "no orphan for the grandchild's group"
    kids = segs[0]["children"]
    assert [k["kind"] for k in kids] == ["tool", "text"]
    assert kids[0]["id"] == "toolu_B" and "children" not in kids[0]
    assert kids[1]["text"] == "grandchild speaks"


def test_thinking_inside_a_subagent_is_kept(agent):
    rows = [_a_tool("toolu_A", "Agent"),
            {"type": "assistant", "parent_tool_use_id": "toolu_A",
             "message": {"role": "assistant", "content": [
                 {"type": "thinking", "thinking": "child ponders"},
                 {"type": "text", "text": "child answer"}]}}]
    kids = agent._segments_from_rows(rows)[0]["children"]
    assert [k["kind"] for k in kids] == ["thinking", "text"]


def test_task_links_stamp_task_id_on_tool_segments(agent):
    rows = [_a_tool("toolu_A", "Agent"),
            _a_tool("toolu_b", "Bash", {"command": "sleep 9", "run_in_background": True},
                    parent="toolu_A"),
            _a_text("orphan kid", parent="toolu_Z")]
    segs = agent._segments_from_rows(
        rows, task_links={"toolu_A": "a1", "toolu_b": "b1", "toolu_Z": "z1"})
    assert segs[0]["task_id"] == "a1"
    assert segs[0]["children"][0]["task_id"] == "b1"
    assert segs[-1]["orphan"] and segs[-1]["task_id"] == "z1"


def test_poll_nests_subagent_rows_and_links_the_task(agent, tmp_path):
    rows = [_a_tool("toolu_A", "Agent", {"description": "map", "subagent_type": "Explore"}),
            {"type": "system", "subtype": "task_started", "task_id": "t1",
             "tool_use_id": "toolu_A", "description": "map",
             "task_type": "local_agent"},
            _a_text("child here", parent="toolu_A")]
    data = _poll_rows(agent, tmp_path, rows)
    seg = data["segments"][0]
    assert seg["task_id"] == "t1"
    assert seg["children"][0]["text"] == "child here"
    assert data["text"] == ""


def test_a_seam_count_leaves_orphans_out(agent):
    """Orphans sit at the end of the window's list; a seam index into the list
    must count only the replies' own segments."""
    user = {"type": "user", "message": {"role": "user", "content": [
        {"type": "text", "text": "next"}]}}
    rows = [_a_text("child", parent="toolu_OLD"),
            _delta("text_delta", "first reply"), _STOP,
            {"type": "result", "result": "first reply"},
            user,
            _delta("text_delta", "second reply")]
    breaks = agent._absorbed_turn_breaks(rows)
    assert breaks == [{"segments": 1, "text": len("first reply")}]
    segs = agent._segments_from_rows(rows)
    assert [s["kind"] for s in segs] == ["text", "text", "tool"]
    assert segs[0]["text"] == "first reply"


def test_an_orphan_parent_takes_its_result_from_the_window(agent):
    """The Agent call began before the window; its subagent rows and its
    tool_result are in it. The synthetic parent must read as finished."""
    rows = [_a_text("child working", parent="toolu_OLD"),
            _u_result("toolu_OLD", "subagent summary"),
            _delta("text_delta", "Thanks.")]
    segs = agent._segments_from_rows(rows)
    orphan = segs[-1]
    assert orphan["orphan"] is True
    assert orphan["status"] == "ok" and orphan["output"] == "subagent summary"
    assert orphan["children"][0]["text"] == "child working"


# ------------------------------- perm-waits annotation (D1439 follow-up)

def test_annotate_waits_sets_waited_incl_children(agent):
    segs = [{"kind": "tool", "id": "a"},
            {"kind": "tool", "id": "p", "children": [{"kind": "tool", "id": "c"}]},
            {"kind": "text", "text": "x"}]
    agent._annotate_waits(segs, {"a": (100.0, 101.23456), "c": (10.0, 50.0)})
    assert segs[0]["waited"] == [100.0, 101.235]
    assert segs[1]["children"][0]["waited"] == [10.0, 50.0]
    assert "waited" not in segs[1] and "waited" not in segs[2]


def test_history_annotates_waited(agent, tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    p = agent._chat_waits_path("sess1")
    os.makedirs(os.path.dirname(p))
    with open(p, "w") as fh:
        json.dump({"tu1": [1000.0, 3400.0]}, fh)
    turns = _history(agent, tmp_path, monkeypatch, [
        _t_user("go"),
        _t_assistant([{"type": "tool_use", "id": "tu1", "name": "Bash",
                       "input": {"command": "ls"}}]),
        _t_result("tu1", "ok"),
        _t_assistant([{"type": "text", "text": "done"}]),
    ])
    tools = [s for t in turns for s in t.get("segments", []) if s["kind"] == "tool"]
    assert tools and tools[0]["waited"] == [1000.0, 3400.0]
