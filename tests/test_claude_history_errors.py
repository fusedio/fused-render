"""A FAILED turn survives a reload as a failure (feedback R2-3 / R2-14).

Wi-Fi off, a 429, an exhausted plan limit: the live run shows the failure in
red off `_poll`'s `error` field, and QA confirmed that part works. Reload the
chat and the same turn came back as ordinary assistant prose — "API Error:
Can't reach the API server" set in normal type as though it were the model's
considered answer — because Claude Code records an API failure as a
`type: "assistant"` transcript row carrying the message as text, and
`_history` folded any assistant row's text into the assistant turn.

`isApiErrorMessage` is the one field that tells them apart, and ORDINARY rows
carry it as `false` on a current CLI, which is why the check is `is True`.
"""
import importlib.util
import json
import os
import time

import pytest

AGENT_DIR = os.path.join("fused_render", "claude_agent")


@pytest.fixture
def agent():
    path = os.path.join(AGENT_DIR, "agent.py")
    spec = importlib.util.spec_from_file_location("claude_agent_hist", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


SESSION = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"


def _user(text):
    return {"type": "user",
            "message": {"role": "user",
                        "content": [{"type": "text", "text": text}]}}


def _assistant(text, **extra):
    row = {"type": "assistant",
           "message": {"role": "assistant",
                       "content": [{"type": "text", "text": text}]}}
    row.update(extra)
    return row


@pytest.fixture
def transcript(agent, tmp_path, monkeypatch):
    """Returns a writer for the session transcript `_history` will read."""
    target = tmp_path / "proj"
    target.mkdir()
    projects = tmp_path / "projects"
    monkeypatch.setattr(agent, "PROJECTS", str(projects))
    monkeypatch.setattr(agent, "RUNS", str(tmp_path / "runs"))
    proj_dir = projects / agent._munge(str(target))
    proj_dir.mkdir(parents=True)

    def write(rows):
        (proj_dir / (SESSION + ".jsonl")).write_text(
            "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
        return agent._history(str(target), SESSION)["turns"]

    return write


# ------------------------------------------------------------- the detector

def test_only_a_true_flag_is_an_api_error(agent):
    """`isApiErrorMessage: false` rides on EVERY assistant row of a current
    CLI, so a truthiness-or-presence test would paint the whole conversation
    red."""
    assert agent._is_api_error_row({"isApiErrorMessage": True}) is True
    assert agent._is_api_error_row({"isApiErrorMessage": False}) is False
    assert agent._is_api_error_row({}) is False
    assert agent._is_api_error_row({"apiErrorStatus": 429}) is False, (
        "the network cases carry no status at all, so the status is not the "
        "signal — the flag is")


# --------------------------------------------------------- the restored turn

def test_a_network_failure_restores_as_an_error_turn(agent, transcript):
    turns = transcript([
        _user("build it"),
        _assistant("API Error: Can't reach the API server — check your "
                   "internet or DNS (ENOTFOUND)", isApiErrorMessage=True),
    ])
    assert [t["role"] for t in turns] == ["user", "error"]
    assert "ENOTFOUND" in turns[-1]["text"]


def test_a_usage_limit_restores_with_the_SAME_copy_the_live_run_showed(
        agent, transcript):
    """`_poll` runs its `error` through `_account_error`; a restore that did
    not would show the raw CLI sentence for the live run's helpful one."""
    turns = transcript([
        _user("go"),
        _assistant("Claude usage limit reached", isApiErrorMessage=True,
                   apiErrorStatus=429),
    ])
    assert turns[-1]["role"] == "error"
    assert turns[-1]["text"] == agent._account_error("Claude usage limit reached")
    assert "usage limit" in turns[-1]["text"]


def test_the_reply_that_failed_keeps_its_own_prose(agent, transcript):
    """The failure is its own turn, so half an answer that did stream stays an
    assistant turn above it rather than being swallowed into the red line."""
    turns = transcript([
        _user("go"),
        _assistant("Here is half an ans"),
        _assistant("API Error: overloaded", isApiErrorMessage=True),
    ])
    assert [t["role"] for t in turns] == ["user", "assistant", "error"]
    assert turns[1]["text"] == "Here is half an ans"


def test_an_ordinary_reply_is_still_an_assistant_turn(agent, transcript):
    turns = transcript([
        _user("go"),
        _assistant("All done.", isApiErrorMessage=False),
    ])
    assert [t["role"] for t in turns] == ["user", "assistant"]
    assert turns[-1]["text"] == "All done."


def test_the_error_text_is_not_printed_twice(agent, transcript):
    """The row is kept out of the segment `stretch` on purpose:
    `_segments_from_rows` would turn its text into a text segment, so the
    failure would render once as a segment and once as the red line."""
    turns = transcript([
        _user("go"),
        _assistant("API Error: overloaded", isApiErrorMessage=True),
    ])
    assert all("segments" not in t for t in turns)


def test_a_turn_that_recovered_after_an_error_shows_only_the_answer(
        agent, transcript):
    """A retry that then succeeded: the failure is RESOLVED, and a red row
    above the answer that followed would read as something still wrong
    (Akshil, 2026-10-16: no error card sticks once its issue is over)."""
    turns = transcript([
        _user("go"),
        _assistant("API Error: overloaded", isApiErrorMessage=True),
        _assistant("Second attempt worked."),
    ])
    assert [t["role"] for t in turns] == ["user", "assistant"]
    assert turns[-1]["text"] == "Second attempt worked."


def test_the_last_failure_always_stays(agent, transcript):
    turns = transcript([
        _user("go"),
        _assistant("API Error: overloaded", isApiErrorMessage=True),
    ])
    assert [t["role"] for t in turns] == ["user", "error"]


def test_a_failure_with_a_later_send_below_it_goes(agent, transcript):
    """D1715: a warning lives only at the tail. The retry below the first
    failure takes it away; the newest failure, at the tail, stays."""
    turns = transcript([
        _user("go"),
        _assistant("API Error: overloaded", isApiErrorMessage=True),
        _user("go on"),
        _assistant("API Error: Can't reach the API server", isApiErrorMessage=True),
    ])
    assert [t["role"] for t in turns] == ["user", "user", "error"]
    assert "reach the API" in turns[-1]["text"]


def test_failures_together_at_the_tail_all_stay(agent):
    """D1715: several warnings in a row at the tail sit together."""
    user = {"role": "user", "text": "go"}
    a = {"role": "error", "text": "API Error: overloaded"}
    b = {"role": "error", "text": "API Error: 500"}
    assert agent._drop_resolved_errors([user, a, b]) == [user, a, b]


# ------------------------------------------------ a limit row that is over

LIMIT = "You've hit your session limit \u00b7 resets 4:50pm (Asia/Calcutta)"


def _limit_row(resets_at=None):
    extra = {"isApiErrorMessage": True, "apiErrorStatus": 429}
    if resets_at is not None:
        extra["quotaLimits"] = {"status": "rejected", "resetsAt": resets_at,
                                "rateLimitType": "five_hour"}
    return _assistant(LIMIT, **extra)


def test_a_limit_the_chat_moved_past_is_not_restored(agent, transcript):
    """The reader retried (or the comeback fired) and the next turn ran:
    whatever lifted the limit — the reset, another account — the card's
    "wait, then try again" is over, and above a reply it reads as a scar."""
    turns = transcript([
        _user("any regressions?"),
        _limit_row(),
        _user("any regressions?"),
        _assistant("None found."),
    ])
    # …and the resend it made is the same message, one bubble (D1707).
    assert [t["role"] for t in turns] == ["user", "assistant"]


def test_a_limit_the_chat_moved_past_under_new_words_keeps_both(agent,
                                                                transcript):
    turns = transcript([
        _user("any regressions?"),
        _limit_row(),
        _user("and the tests?"),
        _assistant("None found."),
    ])
    assert [t["role"] for t in turns] == ["user", "user", "assistant"]


def test_a_limit_whose_reset_passed_is_not_restored(agent, transcript):
    turns = transcript([
        _user("go"),
        _limit_row(resets_at=int(time.time()) - 60),
    ])
    assert [t["role"] for t in turns] == ["user"]


def test_a_limit_still_binding_is_restored(agent, transcript):
    """Nothing after it and the window not yet open: still true, still red."""
    turns = transcript([
        _user("go"),
        _limit_row(resets_at=int(time.time()) + 3600),
    ])
    assert [t["role"] for t in turns] == ["user", "error"]
    assert turns[-1]["quota"]["status"] == "rejected"


def test_a_limit_with_only_a_retry_after_it_is_not_restored(agent, transcript):
    """D1715: the retry below it is a turn landing under the warning, so the
    row goes — and the resend is the same message, one bubble (D1707)."""
    turns = transcript([
        _user("go"),
        _limit_row(resets_at=int(time.time()) + 3600),
        _user("go"),
    ])
    assert [t["role"] for t in turns] == ["user"]


def test_a_limit_without_a_reset_and_nothing_after_is_restored(agent, transcript):
    """No `quotaLimits` (an older CLI) and no later turn: nothing says it is
    over, so it is not dropped on a guess."""
    turns = transcript([_user("go"), _limit_row()])
    assert [t["role"] for t in turns] == ["user", "error"]


def test_the_reset_rule_is_the_limits_alone(agent):
    """`_drop_resolved_errors`: a reply resolves ANY failure, but only the
    plan's limit is resolved by a clock — a network error with nothing after
    it stays however old it is."""
    old_limit = {"role": "error", "text": "Claude usage limit reached",
                 "quota": {"status": "rejected", "resets_at": 100}}
    old_break = {"role": "error", "text": "API Error: overloaded",
                 "quota": {"status": "allowed", "resets_at": 100}}
    user = {"role": "user", "text": "go"}
    assert agent._drop_resolved_errors([user, old_limit], now=200) == [user]
    assert agent._drop_resolved_errors([user, old_break], now=200) == [user, old_break]


def test_a_limit_followed_by_another_kind_of_failure_shows_the_newest(agent, transcript):
    """D1715: the retry under the limit row takes it away; the network
    failure the retry died on is the tail, and stays."""
    turns = transcript([
        _user("go"),
        _limit_row(resets_at=int(time.time()) + 3600),
        _user("go"),
        _assistant("API Error: Can't reach the API server", isApiErrorMessage=True),
    ])
    assert [t["role"] for t in turns] == ["user", "error"]
    assert "reach the API" in turns[-1]["text"]


def test_a_newer_limit_row_retires_the_older_one(agent, transcript):
    turns = transcript([
        _user("go"),
        _limit_row(resets_at=int(time.time()) + 3600),
        _user("go"),
        _limit_row(resets_at=int(time.time()) + 3600),
    ])
    # The resend is the same message, one bubble, under the newer card (D1707).
    assert [t["role"] for t in turns] == ["user", "error"]


def test_a_bare_429_with_a_rejected_window_is_the_limit_too(agent, transcript):
    """The CLI sometimes says only "API Error: 429" and leaves the plan window
    on `quotaLimits`; the rejected status is the limit, so it retires."""
    turns = transcript([
        _user("go"),
        _assistant("API Error: 429", isApiErrorMessage=True, apiErrorStatus=429,
                   quotaLimits={"status": "rejected", "resetsAt": int(time.time()) + 3600,
                                "rateLimitType": "five_hour"}),
        _assistant("Back on it."),
    ])
    assert [t["role"] for t in turns] == ["user", "assistant"]


def test_a_bare_429_without_a_window_is_a_break_not_a_clock(agent, transcript):
    """No rejected window: not the limit, so a passed-looking time on it means
    nothing and only a reply resolves it. Alone at the tail it stays."""
    turns = transcript([
        _user("go"),
        _assistant("API Error: 429", isApiErrorMessage=True, apiErrorStatus=429),
    ])
    assert [t["role"] for t in turns] == ["user", "error"]
    assert "quota" not in turns[-1]


def test_a_limit_followed_by_a_tool_only_reply_is_not_restored(agent, transcript):
    """The retry ran a tool and is still at it (or died before saying a
    word): the API served that call, so the plan window is open and the
    card's "wait, then try again" is over — even with the reset still ahead
    (Akshil, 2026-10-18)."""
    tool_row = {"type": "assistant",
                "message": {"role": "assistant", "content": [
                    {"type": "tool_use", "id": "t1", "name": "Bash",
                     "input": {"command": "ls"}}]}}
    turns = transcript([
        _user("go"),
        _limit_row(resets_at=int(time.time()) + 3600),
        _user("try again"),
        tool_row,
    ])
    assert [t["role"] for t in turns] == ["user", "user", "assistant"]


def test_a_tool_only_turn_between_two_failures_takes_the_first(agent, transcript):
    """D1715: words or not, a turn below a failure takes it away; only the
    failure at the tail stays."""
    tool_row = {"type": "assistant",
                "message": {"role": "assistant", "content": [
                    {"type": "tool_use", "id": "t1", "name": "Read",
                     "input": {"file_path": "/x"}}]}}
    turns = transcript([
        _user("go"),
        _assistant("API Error: overloaded", isApiErrorMessage=True),
        _user("go on"),
        tool_row,
        _assistant("API Error: overloaded again", isApiErrorMessage=True),
    ])
    roles = [t["role"] for t in turns]
    assert roles == ["user", "user", "assistant", "error"]
    assert "overloaded again" in turns[-1]["text"]


# ------------------------------------------------ a turn whose process died
# The host killed with the app, a `kill -9`: the transcript ends on a tool
# call with no result and nothing ever writes an error row. Rendered from the
# transcript alone that was a chip spinning for ever under a Done ring (Sina,
# 2026-10-31). The run dir says the process is gone with the turn open, and
# `_history` turns that into the same red `error` turn an API failure gets.


def _tool_call(tool_id="t1"):
    return {"type": "assistant",
            "message": {"role": "assistant",
                        "content": [{"type": "tool_use", "id": tool_id,
                                     "name": "Bash",
                                     "input": {"command": "make"}}]}}


def _dead_pid():
    import subprocess
    proc = subprocess.Popen(["true"])
    proc.wait()
    return proc.pid


def _stage_run(agent, tmp_path, rows, pid=None, cancelled=False):
    """A run dir for SESSION as its process leaves it: `out.jsonl` holding
    `rows`, the CLI's pid in `pid` (dead unless given), the Stop marker when
    `cancelled`."""
    d = tmp_path / "runs" / "20260101-000000-abcdef"
    d.mkdir(parents=True, exist_ok=True)
    (d / "meta.json").write_text(json.dumps(
        {"file": str(tmp_path / "proj"), "resumed_from": "", "message": "go"}))
    (d / "session").write_text(SESSION)
    (d / "out.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    (d / "pid").write_text(str(_dead_pid() if pid is None else pid))
    if cancelled:
        (d / "cancelled").write_text("")
    return d


_OUT_OPEN = [{"type": "system", "subtype": "init", "session_id": SESSION},
             {"type": "user", "message": {"role": "user", "content": [
                 {"type": "text", "text": "build it"}]}},
             {"type": "assistant", "message": {"role": "assistant", "content": [
                 {"type": "tool_use", "id": "t1", "name": "Bash",
                  "input": {"command": "make"}}]}}]


def test_a_run_that_died_mid_turn_restores_as_a_failure(agent, tmp_path,
                                                        transcript):
    _stage_run(agent, tmp_path, _OUT_OPEN)
    turns = transcript([_user("build it"), _tool_call()])
    assert [t["role"] for t in turns] == ["user", "assistant", "error"]
    assert "stopped unexpectedly" in turns[-1]["text"]
    assert "Send your message again" in turns[-1]["text"]
    # The chip the reader was watching stops spinning and says why.
    tool = [s for s in turns[1]["segments"] if s.get("kind") == "tool"][0]
    assert tool["status"] == "error"
    assert tool["output"] == turns[-1]["text"]


def test_a_prompt_nothing_answered_restores_as_a_failure(agent, tmp_path,
                                                         transcript):
    """Died before the first reply row: the prompt is the last word."""
    _stage_run(agent, tmp_path, _OUT_OPEN[:2])
    turns = transcript([_user("build it")])
    assert [t["role"] for t in turns] == ["user", "error"]


def test_a_finished_run_whose_process_left_later_is_not_a_failure(
        agent, tmp_path, transcript):
    """The ordinary end of every chat: `result` closed the turn, the host was
    reaped later. The trailing bookkeeping row changes nothing."""
    _stage_run(agent, tmp_path, _OUT_OPEN + [
        {"type": "result", "subtype": "success"},
        {"type": "command_lifecycle"}])
    turns = transcript([_user("build it"), _assistant("Built.")])
    assert [t["role"] for t in turns] == ["user", "assistant"]


def test_a_stopped_run_is_not_a_failure(agent, tmp_path, transcript):
    _stage_run(agent, tmp_path, _OUT_OPEN, cancelled=True)
    turns = transcript([_user("build it"), _tool_call()])
    assert [t["role"] for t in turns] == ["user", "assistant"]
    tool = [s for s in turns[1]["segments"] if s.get("kind") == "tool"][0]
    assert tool["status"] == "running"


def test_a_live_run_is_not_a_failure(agent, tmp_path, transcript):
    _stage_run(agent, tmp_path, _OUT_OPEN, pid=os.getpid())
    turns = transcript([_user("build it"), _tool_call()])
    assert [t["role"] for t in turns] == ["user", "assistant"]


def test_a_failure_already_on_file_is_not_doubled(agent, tmp_path, transcript):
    """An API error row is its own `error` turn; the dead run dir adds no
    second one under it."""
    _stage_run(agent, tmp_path, _OUT_OPEN)
    turns = transcript([_user("build it"),
                        _assistant("API Error: no network",
                                   isApiErrorMessage=True)])
    assert [t["role"] for t in turns] == ["user", "error"]


def test_a_dead_run_the_session_went_on_past_adds_no_failure(
        agent, tmp_path, transcript):
    """D1715: the run died, then the session went on in a terminal — the
    transcript's last rows were written after the run's log stopped. The
    crash line would sit under a good answer for good."""
    d = _stage_run(agent, tmp_path, _OUT_OPEN)
    old = time.time() - 3600
    os.utime(d / "out.jsonl", (old, old))
    later = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 60))
    turns = transcript([_user("build it"), _tool_call(),
                        {**_user("carry on"), "timestamp": later},
                        {**_tool_call("t2"), "timestamp": later}])
    assert [t["role"] for t in turns] == ["user", "assistant", "user", "assistant"]


def test_a_terminal_that_went_on_inside_the_slack_adds_no_failure(
        agent, tmp_path, transcript):
    """CodeRabbit #3062: the run died and a terminal answered seconds later —
    inside the clock's slack. The run's log names its own last row by uuid;
    a message after it in the transcript was somebody else's."""
    _stage_run(agent, tmp_path, [
        *_OUT_OPEN[:2], {**_OUT_OPEN[2], "uuid": "run-own"}])
    turns = transcript([_user("build it"), {**_tool_call(), "uuid": "run-own"},
                        {**_user("carry on"), "uuid": "term-1"},
                        {**_assistant("Done."), "uuid": "term-2"}])
    assert [t["role"] for t in turns] == ["user", "assistant", "user", "assistant"]
    # …while a transcript that ends on the run's own row still says it died.
    turns = transcript([_user("build it"), {**_tool_call(), "uuid": "run-own"}])
    assert [t["role"] for t in turns] == ["user", "assistant", "error"]


def test_a_stop_older_than_the_slack_is_still_a_stop_not_a_crash(
        agent, tmp_path, transcript):
    """Bugbot (PR #2063): `_died_mid_turn` vouches for a Stop marker only
    within five seconds of the log's last write, but `_stopped_last` reads the
    marker the way the live path does and has the last word — a reply it
    stamps `stopped` never also wears the red crash line."""
    d = _stage_run(agent, tmp_path, _OUT_OPEN, cancelled=True)
    old = time.time() - 120
    os.utime(d / "cancelled", (old, old))
    turns = transcript([_user("build it"), _tool_call()])
    assert [t["role"] for t in turns] == ["user", "assistant"]
    assert turns[-1].get("stopped") is True


def test_a_limit_row_right_after_an_unanswered_question_is_its_own_error_turn(transcript):
    """The incident shape: AskUserQuestion, the permission server's timeout deny
    as its tool_result, then the next API call fails on the session limit. The
    question's tool segment keeps the marker the chat draws its notice from, and
    the limit is a separate `error` turn, not text folded into the reply."""
    denied = ("No answer from the Fused Render chat window after 60 minutes — "
              "treating this as denied. [fused:unanswered reason=timeout minutes=60]")
    turns = transcript([
        _user("go"),
        {"type": "assistant", "message": {"role": "assistant", "id": "m1", "content": [
            {"type": "tool_use", "id": "q1", "name": "AskUserQuestion",
             "input": {"questions": [{"question": "Ship it?"}]}}]}},
        {"type": "user", "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "q1", "is_error": True,
             "content": denied}]}},
        _assistant("You've hit your session limit · resets 3am (Asia/Kolkata)",
                   isApiErrorMessage=True, apiErrorStatus=429),
    ])
    assert [t["role"] for t in turns] == ["user", "assistant", "error"]
    seg = turns[1]["segments"][0]
    assert seg["name"] == "AskUserQuestion"
    assert "[fused:unanswered reason=timeout minutes=60]" in seg["output"]
    assert "session limit" in turns[2]["text"]
