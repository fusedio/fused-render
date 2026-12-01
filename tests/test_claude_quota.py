"""The plan window the CLI reports beside every reply, and what `_poll` makes of it.

Claude Code writes one `rate_limit_event` row after EVERY API response (CLI
2.1.267/268, verified over 390 real `out.jsonl` files): the status of the plan
window that gated the request, the epoch second it resets, which window it is,
and the utilization of every window. The page used to drop the row and, on a
limit hit, regex the reset time back out of the failure TEXT — so these pin the
row's translation into `quota`, the one field the comeback is scheduled on.
"""
import importlib.util
import json
import time
import os

import pytest

AGENT_DIR = os.path.join("fused_render", "claude_agent")


def _load(name):
    path = os.path.join(AGENT_DIR, name + ".py")
    spec = importlib.util.spec_from_file_location("claude_quota_" + name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def agent():
    return _load("agent")


@pytest.fixture
def run_dir(tmp_path):
    d = tmp_path / "runs" / "run"
    (d / "perm").mkdir(parents=True)
    (d / "appstate").mkdir(parents=True)
    return d


def _poll(agent, run_dir, rows, alive=True):
    agent.RUNS = str(run_dir.parent)
    agent._alive = lambda _run_dir: alive
    body = "".join(json.dumps(r) + "\n" for r in rows)
    (run_dir / "out.jsonl").write_text(body, encoding="utf-8")
    return agent._poll("run")


def _event(status="allowed", resets_at=1789066800, kind="five_hour", **extra):
    """A `rate_limit_event` as CLI 2.1.267 writes it (captured verbatim, ids
    trimmed)."""
    info = {"status": status, "resetsAt": resets_at, "rateLimitType": kind,
            "overageStatus": "rejected",
            "overageDisabledReason": "member_zero_credit_limit",
            "isUsingOverage": False,
            "unifiedWindows": {
                "five_hour": {"utilization": 0.17, "resetsAt": resets_at},
                "seven_day": {"utilization": 0.06, "resetsAt": 1789614000}}}
    info.update(extra)
    return {"type": "rate_limit_event", "rate_limit_info": info,
            "uuid": "u", "session_id": "s"}


SESSION_LIMIT = "You've hit your session limit · resets 12:30am (Asia/Calcutta)"


def _limit_hit(resets_at=1789066800, text=SESSION_LIMIT):
    """The three rows a headless run writes when the plan window is spent
    (captured from run 20260910-195317-f9d26d)."""
    return [
        _event("rejected", resets_at,
               unifiedWindows={"five_hour": {"utilization": 1,
                                             "resetsAt": resets_at},
                               "seven_day": {"utilization": 0.83,
                                             "resetsAt": 1789376400}}),
        {"type": "assistant", "session_id": "s", "is_api_error_message": True,
         "error": "rate_limit",
         "message": {"role": "assistant", "content": [
             {"type": "text", "text": text}]}},
        {"type": "result", "subtype": "success", "is_error": True,
         "result": text, "session_id": "s"},
    ]


def test_no_event_means_no_quota(agent, run_dir):
    data = _poll(agent, run_dir, [{"type": "system", "subtype": "init",
                                   "session_id": "s"}])
    assert data["quota"] is None


def test_the_event_is_translated_to_snake_case(agent, run_dir):
    data = _poll(agent, run_dir, [_event()])
    assert data["quota"] == {
        "status": "allowed", "type": "five_hour", "resets_at": 1789066800,
        "utilization": None,
        "windows": {"five_hour": {"utilization": 0.17,
                                  "resets_at": 1789066800},
                    "seven_day": {"utilization": 0.06,
                                  "resets_at": 1789614000}}}


def test_a_warning_carries_its_utilization(agent, run_dir):
    """`allowed_warning` is the CLI's own threshold signal — the row grows a
    top-level `utilization` and the page shows a pill off it."""
    data = _poll(agent, run_dir, [_event("allowed_warning", utilization=0.93,
                                         surpassedThreshold=0.9)])
    assert data["quota"]["status"] == "allowed_warning"
    assert data["quota"]["utilization"] == 0.93


def test_the_latest_event_wins(agent, run_dir):
    data = _poll(agent, run_dir, [_event("allowed", resets_at=1),
                                  _event("allowed_warning", resets_at=2)])
    assert data["quota"]["status"] == "allowed_warning"
    assert data["quota"]["resets_at"] == 2


def test_a_limit_hit_reports_rejected_beside_the_error(agent, run_dir):
    """THE case the field exists for: the turn ends with the CLI's own limit
    text as `error` (rewritten by `_account_error`, same as before) AND
    `quota.status == rejected` with the epoch the window reopens — which is
    what the page schedules the comeback on."""
    data = _poll(agent, run_dir, _limit_hit(), alive=False)
    assert data["done"] is True
    assert "usage limit was reached" in data["error"]
    assert "resets 12:30am" in data["error"]
    assert data["quota"]["status"] == "rejected"
    assert data["quota"]["resets_at"] == 1789066800
    assert data["quota"]["windows"]["five_hour"]["utilization"] == 1


@pytest.mark.parametrize("text", [
    # CLI 2.1.322, verbatim: the window is named, and "session" became "5-hour".
    "You've hit your 5-hour limit · resets 8:30pm (America/New_York)",
    "You've hit your weekly limit · resets Tue 3:11pm",
    # A per-model window: the name carries a period.
    "You've hit your Sonnet 4.5 limit · resets 3pm",
])
def test_the_limit_is_the_limit_whatever_window_the_cli_names(agent, run_dir, text):
    """The two old names alone left the new sentence unrewritten, and every
    reader downstream filed it under "Something went wrong"."""
    data = _poll(agent, run_dir, _limit_hit(text=text), alive=False)
    assert "usage limit was reached" in data["error"]
    assert text in data["error"]
    assert agent._is_limit_error(text)
    assert not agent._is_limit_error("API Error: 429 rate limit exceeded")


def _reply_row(text, **extra):
    return {"type": "assistant", "session_id": "s", "parent_tool_use_id": None,
            "message": {"role": "assistant", "model": "claude-fable-5-2",
                        "content": [{"type": "text", "text": text}]}, **extra}


def test_a_reply_after_the_failed_result_ends_the_failure(agent, run_dir):
    """A background job wakes the model once the window reopens. The wake has
    no user echo, so one poll window holds the turn the limit ended AND the
    woken reply: `error` used to stay set to the end of it, and the page
    dropped the reply and printed the limit a second time."""
    rows = _limit_hit() + [
        _reply_row("The data is complete."),
        {"type": "result", "subtype": "success", "is_error": False,
         "result": "The data is complete.", "session_id": "s"}]
    data = _poll(agent, run_dir, rows)
    assert data["done"] is True
    assert data["error"] == ""
    # …and the CLI's own failure sentence is not part of the reply.
    said = " ".join(seg.get("text", "") for seg in data["segments"])
    assert "The data is complete." in said
    assert "session limit" not in said


def test_a_main_thread_reply_with_an_empty_parent_ends_the_failure_too(agent, run_dir):
    """`""` is the main thread as much as `None` is (the stream writes both)."""
    rows = _limit_hit() + [
        _reply_row("The data is complete.", parent_tool_use_id=""),
        {"type": "result", "subtype": "success", "is_error": False,
         "result": "The data is complete.", "session_id": "s"}]
    assert _poll(agent, run_dir, rows)["error"] == ""


def test_a_woken_reply_that_dies_is_not_a_clean_turn(agent, run_dir):
    """The reply after the failed result has no `result` of its own yet: a
    process gone before writing one is an abnormal exit, and the FAILED result
    above it must not close the turn as if it had finished."""
    data = _poll(agent, run_dir, _limit_hit() + [_reply_row("The data is")],
                 alive=False)
    assert data["done"] is True
    assert "exited" in data["error"]
    assert "usage limit" not in data["error"]


@pytest.mark.parametrize("after", [
    # An empty wake: the CLI closes a turn in which nothing was asked.
    [{"type": "result", "subtype": "success", "is_error": False, "result": "",
      "session_id": "s"}],
    # A subagent's row is not this conversation answering.
    [_reply_row("still going", parent_tool_use_id="toolu_1")],
    # The limit again: the CLI's sentence is not a reply.
    [_reply_row(SESSION_LIMIT, is_api_error_message=True)],
])
def test_only_a_real_reply_ends_the_failure(agent, run_dir, after):
    data = _poll(agent, run_dir, _limit_hit() + after)
    assert "usage limit was reached" in data["error"]


def test_an_unreadable_event_is_ignored(agent, run_dir):
    data = _poll(agent, run_dir, [
        {"type": "rate_limit_event", "rate_limit_info": "nope"},
        {"type": "rate_limit_event", "rate_limit_info": {"resetsAt": "soon"}},
    ])
    assert data["quota"] is None


def test_history_carries_the_transcripts_quota_on_the_error_turn(agent, tmp_path,
                                                                  monkeypatch):
    """The persisted transcript spells the same facts `quotaLimits`, camelCase,
    on the failed assistant row — a restored limit card gets the reset time
    from there."""
    file = tmp_path / "proj" / "index.html"
    file.parent.mkdir()
    file.write_text("<html></html>")
    projects = tmp_path / "projects"
    monkeypatch.setattr(agent, "PROJECTS", str(projects))
    pdir = projects / agent._munge(agent._workdir(str(file)))
    pdir.mkdir(parents=True)
    reset = int(time.time()) + 3600
    rows = [
        {"type": "user", "uuid": "u1",
         "message": {"role": "user", "content": "go"}},
        {"type": "assistant", "uuid": "a1", "isApiErrorMessage": True,
         "apiErrorStatus": 429, "error": "rate_limit",
         # In the future: a reset that has PASSED is dropped from history
         # (`_drop_stale_limit_errors`), and this test is about the copy.
         "quotaLimits": {"status": "rejected", "resetsAt": reset,
                         "rateLimitType": "five_hour"},
         "message": {"role": "assistant", "content": [
             {"type": "text",
              "text": "You've hit your session limit · resets 12:30am"}]}},
    ]
    (pdir / "sess.jsonl").write_text(
        "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
    data = agent._history(str(file), "sess")
    err = [t for t in data["turns"] if t["role"] == "error"]
    assert len(err) == 1
    assert err[0]["quota"]["status"] == "rejected"
    assert err[0]["quota"]["resets_at"] == reset
    assert err[0]["quota"]["windows"] == {}
