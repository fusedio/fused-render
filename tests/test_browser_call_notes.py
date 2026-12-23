"""Meeting notes when a call ends (D1792, SPEC BT-35): what counts as a call's
end, the summary turn in the tab's chat, the notes file the APP writes from
the reply (front line linking the transcript), the failure path (outline +
"Summary pending" + Summarise now), and the OFF event's facts.

Synchronous: no chat, no AppKit; files in tmp_path.
"""
import os

import pytest

from fused_render import browser_call_chat as cc
from fused_render import browser_call_notes as cn


class _Clock:
    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


class _Chat:
    def __init__(self):
        self.statuses, self.sent, self.created, self.replies, self.minted = {}, [], [], {}, {}
        self.script = []
        self.fail_send = False

    def status(self, sid):
        return self.script.pop(0) if self.script else self.statuses.get(sid, "idle")

    def send(self, sid, text):
        if self.fail_send:
            raise RuntimeError("Fused Render is not reachable")
        self.sent.append((sid, text))

    def create(self, folder, title, text):
        self.created.append((folder, title, text))
        return "e1"

    def session_for(self, entry):
        return self.minted.get(entry, "")

    def reply_after(self, sid, needle):
        return self.replies.get(sid)


SUMMARY = ("Weekly sync · 2026-12-22 · 20 min · You, Sina\n\n**Summary**\n- Launch moves to Friday\n\n"
           "**Action items**\n- Sina → send the deck")


def _transcript(tmp_path, lines=3):
    d = tmp_path / "calls"
    d.mkdir(exist_ok=True)
    p = d / "2026-12-22-meet.google.com.md"
    import time as _t

    t0 = 1_800_000_000.0     # the calls' first line (`_off`)
    body = "# Call on meet.google.com, 2026-12-22 10:00\n\n" + "".join(
        "- %s **Others · Sina:** line %d\n" % (_t.strftime("%H:%M:%S", _t.localtime(t0 + i * 10)), i)
        for i in range(lines))
    p.write_text(body)
    return str(p)


def _off(path, span=600.0, hard=False, lines=12, speakers=("Sina",)):
    t0 = 1_800_000_000.0
    return {"type": "state", "tab": "v1", "site": "meet.google.com", "state": "off", "reason": "off",
            "hard": hard, "file": path, "since": t0 - 5, "profile": None, "lines": lines,
            "first_t": t0, "last_t": t0 + span, "speakers": list(speakers)}


class _Rig:
    def __init__(self, bound="s1", on=True, questions=None):
        self.clock = _Clock()
        self.chat = _Chat()
        self.on = on
        self.states, self.bound = [], []
        self.spawned = []
        self.stored = []   # (sid, state) the chat's ended-call record went through

        def sleep(s):
            self.clock.t += s

        self.job = cn.Notes(chat=self.chat, clock=self.clock, sleep=sleep, spawn=lambda fn: fn(),
                            on=lambda: self.on, tell=lambda vid, rec: self.states.append(rec["state"]),
                            bind=lambda vid, sid: self.bound.append((vid, sid)),
                            tab_chat=lambda vid: bound, folder=lambda rec: "/ws/profile",
                            questions=lambda vid: questions or [],
                            store=lambda sid, rec: self.stored.append((sid, rec["state"])) or True)


# ---- what ends a call ----------------------------------------------------------------------


def test_only_an_off_after_45_s_and_3_lines_is_a_call_worth_a_summary(tmp_path):
    p = _transcript(tmp_path)
    assert cn.is_call(_off(p)) and cn.is_call(_off(p, span=45, lines=3))
    assert not cn.is_call(_off(p, span=44))                    # too short
    assert not cn.is_call(_off(p, lines=2))
    assert not cn.is_call(_off(p, hard=True))                  # a preference went off: purge, no notes
    assert not cn.is_call(_off(None))                          # no transcript file
    assert not cn.is_call(_off(p, lines=1))
    assert not cn.is_call({**_off(p), "state": "listening"})


def test_notes_path_sits_beside_the_transcript():
    assert cn.notes_path("/a/calls/2026-12-22-meet.google.com.md") == "/a/calls/2026-12-22-meet.google.com-notes.md"


def test_a_second_call_that_day_never_overwrites_the_first_calls_notes():
    import time as _t

    started = _t.mktime((2026, 12, 22, 14, 30, 0, 0, 0, -1))
    taken = {"/a/c/d-s-notes.md"}
    assert cn.notes_path("/a/c/d-s.md", started, exists=taken.__contains__) == "/a/c/d-s-notes-1430.md"
    taken.add("/a/c/d-s-notes-1430.md")
    assert cn.notes_path("/a/c/d-s.md", started, exists=taken.__contains__) == "/a/c/d-s-notes-1430-2.md"


def test_only_this_calls_lines_go_into_the_summary(tmp_path):
    import time as _t

    p = tmp_path / "t.md"
    p.write_text("# Call\n\n- 09:00:00 **Others:** the morning call\n- 10:00:05 **Others:** this call\n"
                 "- 10:02:00 **You:** still this call\n- 10:02:40 **Others:** the next call\n")
    first = _t.mktime((2026, 12, 22, 10, 0, 5, 0, 0, -1))
    text = cn.read_transcript(str(p), first, first + 115, first + 120)
    assert "this call" in text and "still this call" in text and "morning" not in text
    # A later call on the same site within a minute of this one's end is not this call's.
    assert "next call" not in text
    assert "next call" not in cn.call_text(str(p), first, first + 115, first + 120)


# ---- the summary --------------------------------------------------------------------------------


def test_the_summary_turn_goes_to_the_bound_chat_and_the_app_writes_the_notes(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig(questions=[{"who": "Sina", "question": "When is launch?", "state": "answered",
                           "answer": "Friday (plan.md)"}])
    rig.chat.replies["s1"] = SUMMARY
    rig.job.on_event(_off(p))
    sid, text = rig.chat.sent[0]
    assert sid == "s1" and text.startswith(cc.TAG + " The call on meet.google.com has ended")
    for part in ("**Summary**", "**Decisions**", "**Action items**", "**Open questions**", "**Q&A**",
                 "Sina asked: When is launch? → answered: Friday", "line 2", "Do not write any file"):
        assert part in text, part
    notes = open(cn.notes_path(p)).read()
    first = notes.splitlines()[0]
    assert first.startswith("Transcript: [2026-12-22-meet.google.com.md](2026-12-22-meet.google.com.md)")
    assert "10 min" in first and "Launch moves to Friday" in notes and "Sina → send the deck" in notes
    assert rig.states == ["summarising", "summarising", "saved"]


def test_with_no_chat_bound_a_new_one_starts_and_is_bound(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig(bound="")
    rig.chat.minted["e1"] = "s7"
    rig.chat.replies["s7"] = SUMMARY
    rig.job.on_event(_off(p))
    assert rig.chat.created[0][0] == "/ws/profile" and rig.chat.created[0][1] == "Notes: call on meet.google.com"
    assert rig.bound == [("v1", "s7")] and rig.states[-1] == "saved"


def test_a_busy_chat_is_waited_for_not_interrupted(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig()
    rig.chat.script = ["running", "running", "idle"]
    rig.chat.replies["s1"] = SUMMARY
    rig.job.on_event(_off(p))
    assert len(rig.chat.sent) == 1 and rig.states[-1] == "saved"


def test_a_failed_summary_still_saves_the_outline_as_pending(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig(questions=[{"who": "Sina", "question": "When is launch?", "state": "none", "answer": ""}])
    rig.chat.fail_send = True
    rig.job.on_event(_off(p))
    notes = open(cn.notes_path(p)).read()
    assert notes.splitlines()[0].startswith("Transcript: [")
    assert "Summary pending" in notes and "Summarise now" in notes
    assert "- Duration: 10 min" in notes and "Who was there: You, Sina" in notes
    assert "Sina asked: When is launch? — nothing in your files" in notes
    assert rig.states[-1] == "pending"


def test_switched_off_during_a_summary_the_notes_name_no_hidden_button(tmp_path):
    """D1815: "Summarise now" is not there while Assisted calls and suggested actions is off."""
    p = _transcript(tmp_path)
    rig = _Rig()

    def off_then_fail(sid, text):
        rig.on = False
        raise RuntimeError("stopped")

    rig.chat.send = off_then_fail
    rig.job.on_event(_off(p))
    notes = open(cn.notes_path(p)).read()
    assert ("Summary pending: it was not finished because Assisted calls and suggested actions "
            "were switched off.") in notes
    assert "Summarise now" not in notes and "- Duration: 10 min" in notes


def test_no_reply_in_time_is_pending_and_summarise_now_retries(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig()
    rig.job.on_event(_off(p))                     # the chat never replies
    assert rig.states[-1] == "pending" and "Summary pending" in open(cn.notes_path(p)).read()
    rig.chat.replies["s1"] = SUMMARY
    assert rig.job.retry(cn.notes_path(p)) is True
    assert rig.states[-1] == "saved" and "Launch moves" in open(cn.notes_path(p)).read()
    assert rig.job.retry("/nowhere-notes.md") is False


def test_a_chat_busy_too_long_is_pending(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig()
    rig.chat.statuses["s1"] = "running"
    rig.job.on_event(_off(p))
    assert rig.chat.sent == [] and rig.states[-1] == "pending"


def test_the_outline_is_written_before_the_turn(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig()
    seen = []
    rig.chat.send = lambda sid, text: seen.append(open(cn.notes_path(p)).read())
    rig.chat.replies["s1"] = SUMMARY
    rig.job.on_event(_off(p))
    assert "Claude is writing it" in seen[0]


def test_notes_off_does_nothing(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig(on=False)
    rig.job.on_event(_off(p))
    assert rig.chat.sent == [] and not os.path.exists(cn.notes_path(p))


def test_unknown_names_say_so(tmp_path):
    p = _transcript(tmp_path)
    rec = cn.record_of(_off(p, speakers=()))
    assert cn.who_was_there(rec) == "You, others (names not known)"


def test_a_long_transcript_keeps_start_and_end_and_names_the_file(tmp_path, monkeypatch):
    monkeypatch.setattr(cn, "MAX_TRANSCRIPT_CHARS", 400)
    monkeypatch.setattr(cn, "HEAD_CHARS", 100)
    p = _transcript(tmp_path, lines=60)
    text = cn.read_transcript(p)
    assert "line 0" in text and "line 59" in text and p in text and len(text) < 400 + len(p) + 80


def test_notes_follow_calls_and_suggestions(monkeypatch):
    # One switch under Browser carries notes at call end (D1815).
    from fused_render.shell import prefs

    monkeypatch.setattr(prefs, "read_prefs", lambda: {"browser_enabled": True, "browser_assist_enabled": True})
    assert cn.enabled() is True
    monkeypatch.setattr(prefs, "read_prefs", lambda: {"browser_enabled": True})
    assert cn.enabled() is False


def test_valid_path_accepts_only_notes_files():
    assert cn.valid_path("/a/calls/2026-12-22-meet.google.com-notes.md")
    assert not cn.valid_path("/etc/passwd") and not cn.valid_path(None)


# ---- the OFF event's facts (browser_listen) ------------------------------------------------------


def test_the_off_event_carries_the_calls_facts(monkeypatch):
    from fused_render import browser_listen as bl

    got = []
    monkeypatch.setattr(bl, "_SUBSCRIBERS", [got.append])
    s = bl.Session.__new__(bl.Session)
    import threading
    from collections import deque

    s._lock = threading.RLock()
    s.segments = deque([{"t": 10.0, "who": "Others", "text": "a", "speaker": "Sina", "final": True},
                        {"t": 20.0, "who": "Screen", "text": "[screen changed]", "kind": "screen", "final": True},
                        {"t": 200.0, "who": "You", "text": "b", "final": True}])
    s.file, s.started, s.profile = "/x.md", 5.0, "p1"
    s.ended_at, s.chat = 300.0, "s9"
    facts = s.ended_facts("closed", False)
    assert facts == {"reason": "closed", "hard": False, "file": "/x.md", "since": 5.0, "profile": "p1",
                     "ended": 300.0, "chat": "s9",
                     "lines": 2, "first_t": 10.0, "last_t": 200.0, "speakers": ["Sina"]}
    # Who joined counts as there; "Someone", who left and the person do not.
    s.segments.extend([{"t": 210.0, "who": "Call", "text": "Ana joined", "event": "joined", "speaker": "Ana", "final": True},
                       {"t": 220.0, "who": "Call", "text": "Bo left", "event": "left", "speaker": "Bo", "final": True},
                       {"t": 230.0, "who": "Others", "text": "c", "speaker": "Someone", "final": True}])
    s._me = "Akshil"
    facts = s.ended_facts("off", False)
    assert facts["speakers"] == ["Sina", "Ana"] and facts["lines"] == 3 and facts["last_t"] == 230.0


@pytest.mark.usefixtures("browser_switch_on")
def test_summarise_now_route_refuses_unknown_calls(monkeypatch, tmp_path):
    from fastapi.testclient import TestClient

    from fused_render.server import create_app

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    client = TestClient(create_app(start_dir=str(tmp_path)))
    h = {"X-Fused": "1"}
    assert client.post("/api/browser/listen/notes", json={"path": "/etc/passwd"}, headers=h).status_code == 400
    assert client.post("/api/browser/listen/notes", json={"path": "/a/x-notes.md"}, headers=h).status_code == 409
    rig = _Rig()
    monkeypatch.setitem(cn._JOB, "job", rig.job)
    p = _transcript(tmp_path)
    rig.job.on_event(_off(p))
    rig.chat.replies["s1"] = SUMMARY
    r = client.post("/api/browser/listen/notes", json={"path": cn.notes_path(p)}, headers=h)
    assert r.status_code == 200 and rig.states[-1] == "saved"


@pytest.mark.parametrize("hard", [True, False])
def test_stop_all_hard_is_no_call(hard, tmp_path):
    p = _transcript(tmp_path)
    assert cn.is_call(_off(p, hard=hard)) is (not hard)


# ---- every end gets the chat's line (D1794) ------------------------------------------------------


def test_a_short_call_gets_the_line_and_no_model_turn(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig()
    rig.job.on_event(_off(p, span=30, lines=2))
    assert rig.chat.sent == [] and rig.chat.created == []
    assert rig.stored == [("s1", "short")] and rig.states == ["short"]
    assert not os.path.exists(cn.notes_path(p))                # no notes file for a short call


def test_two_short_calls_there_that_day_keep_their_own_ids(tmp_path):
    p = _transcript(tmp_path)
    ids = []
    rig = _Rig()
    rig.job.store = lambda sid, rec: ids.append(rec["id"]) or True
    first = _off(p, span=30, lines=2)
    second = dict(_off(p, span=30, lines=2), since=first["since"] + 3600)
    rig.job.on_event(first)
    rig.job.on_event(second)
    assert len(ids) == 2 and ids[0] != ids[1]                   # the second never replaces the first


def test_a_preference_going_off_gets_the_line_and_sends_nothing(tmp_path):
    p = _transcript(tmp_path)
    asked = []
    rig = _Rig()
    rig.job.questions = lambda vid: asked.append(vid) or []
    rig.job.on_event(_off(p, hard=True))
    assert rig.chat.sent == [] and rig.stored == [("s1", "off")] and asked == []


def test_notes_off_gets_the_line_and_sends_nothing(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig(on=False)
    rig.job.on_event(_off(p))
    assert rig.chat.sent == [] and rig.stored == [("s1", "notes-off")]


def test_no_chat_bound_and_too_short_is_told_to_the_live_view_only(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig(bound="")
    rig.job.on_event(_off(p, span=10, lines=1))
    assert rig.stored == [] and rig.states == ["short"] and rig.chat.created == []


def test_the_chat_bound_when_listening_ended_wins_over_a_gone_tab(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig(bound="")
    rig.job.on_event({**_off(p, span=10, lines=1), "chat": "s5"})
    assert rig.stored == [("s5", "short")]


def test_a_long_call_records_summarising_then_saved_with_its_chat(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig()
    rig.chat.replies["s1"] = SUMMARY
    rig.job.on_event(_off(p))
    assert rig.stored[0] == ("s1", "summarising") and rig.stored[-1] == ("s1", "saved")
    text = rig.chat.sent[0][1]
    # The model sees where the files are (it can read them again later).
    assert "transcript " + p in text and "notes " + cn.notes_path(p) in text


def test_a_failed_summary_still_records_the_line_as_pending(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig()
    rig.job.on_event(_off(p))                                  # never replies
    assert rig.stored[-1] == ("s1", "pending")


def test_a_new_chat_for_the_summary_gets_the_line(tmp_path):
    p = _transcript(tmp_path)
    rig = _Rig(bound="")
    rig.chat.minted["e1"] = "s7"
    rig.chat.replies["s7"] = SUMMARY
    rig.job.on_event(_off(p))
    assert ("s7", "summarising") in rig.stored and rig.stored[-1] == ("s7", "saved")


# ---- a long call: parts, then the merge ---------------------------------------------------------


def test_split_parts_cuts_at_lines_and_caps_what_is_sent(monkeypatch):
    monkeypatch.setattr(cn, "MAX_TRANSCRIPT_CHARS", 100)
    monkeypatch.setattr(cn, "PART_CHARS", 120)
    monkeypatch.setattr(cn, "MAX_SEND_CHARS", 400)
    text = "\n".join("- 10:00:%02d **Sina:** line %02d" % (i % 60, i) for i in range(40))
    parts = cn.split_parts(text, "/c/t.md")
    assert len(parts) > 1 and all(len(x) <= 120 for x in parts)
    assert sum(len(x) for x in parts) < 400 + 120
    joined = "\n".join(parts)
    assert "line 00" in joined and "line 39" in joined and "/c/t.md" in joined and "line 20" not in joined
    assert cn.split_parts("short", "/c/t.md") == ["short"] and cn.split_parts("", "/c") == []


def test_a_long_call_is_summarised_in_parts_then_merged(tmp_path, monkeypatch):
    monkeypatch.setattr(cn, "MAX_TRANSCRIPT_CHARS", 120)
    monkeypatch.setattr(cn, "PART_CHARS", 100)
    p = _transcript(tmp_path, lines=12)
    rig = _Rig()
    rig.chat.reply_after = lambda sid, needle: ("- points of " + needle) if "Part" in needle else SUMMARY
    rig.job.on_event(_off(p))
    sent = [t for _s, t in rig.chat.sent]
    n = len(sent) - 1
    assert n >= 2 and all("Part %d of %d" % (i + 1, n) in sent[i] for i in range(n))
    assert "line 0" in sent[0] and "line 11" in sent[n - 1]
    final = sent[-1]
    assert "has ended" in final and "**Action items**" in final and "**Q&A**" in final
    assert "Part 1:" in final and "points of Part 1 of" in final and "line 3" not in final
    assert rig.states[-1] == "saved"


def test_no_part_is_sent_once_a_preference_goes_off(tmp_path, monkeypatch):
    monkeypatch.setattr(cn, "MAX_TRANSCRIPT_CHARS", 120)
    monkeypatch.setattr(cn, "PART_CHARS", 100)
    p = _transcript(tmp_path, lines=12)
    rig = _Rig()

    def reply(sid, needle):
        rig.on = False                                          # off after the first part
        return "- some points here for the part"

    rig.chat.reply_after = reply
    rig.job.on_event(_off(p))
    assert len(rig.chat.sent) == 1 and rig.states[-1] == "pending"
