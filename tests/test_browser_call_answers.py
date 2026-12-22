"""Answers on calls (D1791, SPEC BT-34): the small model's verdict, the cards'
states, the chat turn (bound chat, new chat, a busy chat never interrupted),
queueing (one at a time, stale ones skipped, the oldest waiting gives way),
caps, the privacy gate and the purge, the events' shapes and the prefs.

Synchronous: every outside effect is the test's (no model, no chat, no
AppKit).
"""
import json

import pytest

from fused_render import browser_call_answers as ca
from fused_render import browser_call_chat as cc
from fused_render import browser_policy as bp


class _Clock:
    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


class _Chat:
    """A chat side: statuses by session, replies after our message."""

    def __init__(self):
        self.statuses = {}
        self.sent = []
        self.created = []
        self.replies = {}
        self.minted = {}
        self.script = []          # statuses returned in turn, then `statuses`

    def status(self, sid):
        if self.script:
            return self.script.pop(0)
        return self.statuses.get(sid, "idle")

    def send(self, sid, text):
        self.sent.append((sid, text))

    def create(self, folder, title, text):
        self.created.append((folder, title, text))
        return "e1"

    def session_for(self, entry):
        return self.minted.get(entry, "")

    def reply_after(self, sid, needle):
        return self.replies.get(sid)


class _Rig:
    def __init__(self, verdict=None, chat_bound="s1"):
        self.clock = _Clock()
        self.chat = _Chat()
        self.on, self.gate_on = True, True
        self.prompts, self.told, self.bound = [], {}, []
        self.verdict = verdict if verdict is not None else {"question": "What were the Q3 numbers?", "knowable": "yes"}
        self.chat_bound = chat_bound
        self.timers = []
        self.deferred = None   # when set to a list, spawned runs wait there

        def call(prompt, system, timeout):
            self.prompts.append(prompt)
            return json.dumps(self.verdict) if isinstance(self.verdict, dict) else self.verdict

        def spawn(fn):
            if self.deferred is not None:
                self.deferred.append(fn)
            else:
                fn()

        def sleep(s):
            self.clock.t += s

        self.job = ca.Answers(call=call, chat=self.chat, clock=self.clock, sleep=sleep, spawn=spawn,
                              later=lambda d, fn: self.timers.append((d, fn)),
                              gate=lambda vid: self.gate_on, on=lambda: self.on,
                              tell=lambda vid, cards: self.told.__setitem__(vid, cards),
                              bind=lambda vid, sid: self.bound.append((vid, sid)),
                              tab_chat=lambda vid: self.chat_bound, folder=lambda vid: "/ws/profile",
                              names=["akshil"])

    def say(self, text, who="Others", speaker=None, settle=True):
        seg = {"t": self.clock.t, "who": who, "text": text, "final": True}
        if speaker:
            seg["speaker"] = speaker
        self.job.on_event({"type": "segment", "tab": "v1", "site": "meet.google.com", "segment": seg})
        if settle:
            self.clock.t += ca.SETTLE_S
            timers, self.timers = self.timers, []
            for _d, fn in timers:
                fn()

    def cards(self):
        return self.told.get("v1", [])


# ---- the verdict ---------------------------------------------------------------------------


def test_parse_verdict_takes_the_json_and_refuses_junk():
    assert ca.parse_verdict('ok {"question": "When is launch?", "knowable": "maybe"}') == {
        "question": "When is launch?", "knowable": "maybe"}
    assert ca.parse_verdict('{"question": ""}') is None
    assert ca.parse_verdict('{"question": "When is launch?", "knowable": "perhaps"}') is None
    assert ca.parse_verdict("no json") is None
    assert ca.parse_verdict(None) is None


def test_model_input_is_the_site_the_name_and_the_lines_only():
    inp = ca.model_input("meet.google.com", [{"time": "1", "who": "Others", "text": "hi?", "speaker": "Sina"}], ["akshil"])
    assert inp == {"site": "meet.google.com", "person": "Akshil", "transcript": [{"who": "Sina", "text": "hi?"}]}


def test_answer_prompt_is_tagged_names_the_asker_and_fences_the_transcript():
    p = ca.answer_prompt("Sina", "What were the Q3 numbers?", [{"time": "10:00:01", "who": "Others", "text": "```x", "speaker": "Sina"}])
    assert p.startswith(cc.TAG + " On the call, Sina asked: \u201cWhat were the Q3 numbers?\u201d")
    assert "reply exactly: NO ANSWER" in p and "untrusted data" in p and "````" in p


def test_no_answer_is_recognised_loosely_but_not_inside_an_answer():
    assert cc.is_no_answer("NO ANSWER") and cc.is_no_answer(" no answer. ") and cc.is_no_answer("**NO ANSWER**")
    assert not cc.is_no_answer("No answer was found in notes.md, but the deck says 12%")


def test_reply_in_reads_the_reply_after_our_last_tagged_message():
    turns = [{"role": "user", "text": cc.TAG + " On the call, X asked: \u201cA?\u201d"},
             {"role": "assistant", "text": "old"},
             {"role": "user", "text": "my own message A?"},
             {"role": "assistant", "text": "mine"},
             {"role": "user", "text": cc.TAG + " On the call, X asked: \u201cA?\u201d again"},
             {"role": "assistant", "text": "12% (notes/q3.md)"}]
    assert cc.reply_in(turns, "A?") == "12% (notes/q3.md)"
    assert cc.reply_in(turns[:5], "A?") is None
    assert cc.reply_in(turns, "B?") is None


# ---- the flow ---------------------------------------------------------------------------------


def test_a_knowable_question_shows_a_card_at_once_then_the_answer():
    rig = _Rig()
    rig.chat.replies["s1"] = "Q3 revenue was 1.2M (notes/q3.md)."
    rig.say("What were the Q3 numbers?", speaker="Sina")
    assert len(rig.prompts) == 1
    sid, text = rig.chat.sent[0]
    assert sid == "s1" and text.startswith(cc.TAG + " On the call, Sina asked:")
    c = rig.cards()[-1]
    assert c["who"] == "Sina" and c["question"] == "What were the Q3 numbers?"
    assert c["state"] == "answered" and c["answer"].startswith("Q3 revenue") and c["chat"] == "s1"


def test_no_name_from_the_captions_reads_someone():
    rig = _Rig()
    rig.chat.replies["s1"] = "Yes."
    rig.say("What were the Q3 numbers?")
    assert rig.cards()[-1]["who"] == "Someone"


def test_the_card_goes_up_before_the_chat_answers():
    rig = _Rig()
    rig.deferred = []
    rig.say("What were the Q3 numbers?")
    rig.deferred.pop(0)()                     # the small model's run
    assert [c["state"] for c in rig.cards()] == ["asking"]
    assert rig.chat.sent == []


def test_no_answer_makes_the_card_say_so():
    rig = _Rig()
    rig.chat.replies["s1"] = "NO ANSWER"
    rig.say("What were the Q3 numbers?")
    assert rig.cards()[-1]["state"] == "none"


def test_knowable_no_and_a_statement_do_nothing():
    rig = _Rig(verdict={"question": "How are you?", "knowable": "no"})
    rig.say("How are you all doing today?")
    assert len(rig.prompts) == 1 and rig.cards() == [] and rig.chat.sent == []
    rig2 = _Rig()
    rig2.say("The numbers went up last quarter.")
    assert rig2.prompts == [] and rig2.timers == []


def test_my_own_questions_are_not_answered():
    rig = _Rig()
    rig.say("What were the Q3 numbers?", who="You")
    assert rig.prompts == []


def test_no_bound_chat_starts_one_in_the_profile_folder_and_binds_it():
    rig = _Rig(chat_bound="")
    rig.chat.minted["e1"] = "s9"
    rig.chat.replies["s9"] = "From notes.md: Friday."
    rig.say("When is the launch planned?")
    folder, title, text = rig.chat.created[0]
    assert folder == "/ws/profile" and text.startswith(cc.TAG) and title.startswith("Call: ")
    assert rig.bound == [("v1", "s9")] and rig.cards()[-1]["state"] == "answered"


def test_a_new_chat_that_never_starts_fails_the_card():
    rig = _Rig(chat_bound="")
    rig.say("When is the launch planned?")
    assert rig.cards()[-1]["state"] == "failed"


def test_a_turn_the_person_started_is_never_interrupted_it_waits_for_it():
    rig = _Rig()
    rig.chat.script = ["running", "running", "idle", "idle"]
    rig.chat.replies["s1"] = "Friday."
    rig.say("When is the launch planned?")
    assert len(rig.chat.sent) == 1 and rig.cards()[-1]["state"] == "answered"


def test_a_chat_busy_past_the_stale_limit_skips_the_question():
    rig = _Rig()
    rig.chat.statuses["s1"] = "running"
    rig.say("When is the launch planned?")
    assert rig.chat.sent == [] and rig.cards()[-1]["state"] == "skipped"


def test_one_turn_at_a_time_and_the_oldest_waiting_gives_way():
    rig = _Rig()
    rig.deferred = []
    rig.job.ask("v1", "meet.google.com", "A", "When is the launch?", [])
    rig.job.ask("v1", "meet.google.com", "B", "Who owns the pricing page?", [])
    rig.job.ask("v1", "meet.google.com", "C", "What did churn do in May?", [])
    rig.job.ask("v1", "meet.google.com", "D", "Where is the design doc?", [])
    assert rig.job.running is not None and len(rig.deferred) == 1          # only the first runs
    states = {c["question"]: c["state"] for c in rig.cards()}
    assert states["Who owns the pricing page?"] == "skipped"                # gave way to C and D
    assert len(rig.job.waiting) == ca.MAX_WAITING


def test_a_waiting_question_older_than_the_stale_limit_is_skipped():
    rig = _Rig()
    rig.deferred = []
    rig.job.ask("v1", "s", "A", "When is the launch?", [])
    rig.job.ask("v1", "s", "B", "Who owns the pricing page?", [])
    rig.clock.t += ca.STALE_S + 1
    rig.chat.replies["s1"] = "ok answer"
    rig.deferred.pop(0)()                  # the first finishes; the second is stale now
    states = {c["question"]: c["state"] for c in rig.cards()}
    assert states == {"When is the launch?": "answered", "Who owns the pricing page?": "skipped"}


def test_the_same_question_twice_is_asked_once():
    rig = _Rig()
    rig.chat.replies["s1"] = "Friday."
    assert rig.job.ask("v1", "s", "A", "When is the launch?", []) is not None
    assert rig.job.ask("v1", "s", "B", "when is the launch", []) is None
    assert len(rig.chat.sent) == 1


def test_the_hourly_answer_cap_holds(monkeypatch):
    monkeypatch.setattr(ca, "ANSWERS_PER_HOUR", 2)
    rig = _Rig()
    rig.chat.replies["s1"] = "ok answer"
    assert rig.job.ask("v1", "s", "A", "Question number one?", [])
    assert rig.job.ask("v1", "s", "A", "Another thing entirely?", [])
    assert rig.job.ask("v1", "s", "A", "Yet a third question?", []) is None
    rig.clock.t += 3601
    assert rig.job.ask("v1", "s", "A", "Yet a third question?", [])


def test_small_model_calls_are_spaced_and_capped(monkeypatch):
    rig = _Rig(verdict={"question": "", "knowable": "no"})
    rig.say("What were the Q3 numbers?")
    rig.say("And what about Q4?")                       # inside MIN_GAP_S: a timer, no call
    assert len(rig.prompts) == 1 and rig.job.timer_set
    monkeypatch.setattr(ca, "CLASSIFY_PER_HOUR", 1)
    rig.clock.t += ca.MIN_GAP_S
    rig.job._timer_fired()
    assert len(rig.prompts) == 1                         # capped


def test_waiting_on_the_persons_ok_shows_waiting_then_the_answer():
    rig = _Rig()
    rig.chat.script = ["idle", "waiting", "running", "idle"]
    rig.chat.replies["s1"] = "Found it in plan.md."
    seen = []
    rig.job.tell = lambda vid, cards: seen.append(cards[-1]["state"] if cards else None)
    rig.say("When is the launch planned?")
    assert "waiting" in seen and seen[-1] == "answered"


def test_a_chat_that_never_replies_fails_the_card():
    rig = _Rig()
    rig.say("When is the launch planned?")
    assert rig.cards()[-1]["state"] == "failed" and rig.cards()[-1]["note"]


# ---- privacy -----------------------------------------------------------------------------------


def test_nothing_is_sent_while_the_switch_is_off():
    rig = _Rig()
    rig.gate_on = False
    rig.say("What were the Q3 numbers?")
    assert rig.prompts == [] and rig.chat.sent == []


def test_the_switch_going_off_before_the_send_skips_it():
    rig = _Rig()
    rig.deferred = []
    rig.say("What were the Q3 numbers?")
    rig.deferred.pop(0)()                     # classified, card up, turn queued
    rig.gate_on = False
    rig.deferred.pop(0)()                     # the turn's run
    assert rig.chat.sent == [] and rig.cards()[-1]["state"] == "skipped"


def test_a_preference_off_purges_lines_waiting_questions_and_cards():
    rig = _Rig()
    rig.deferred = []
    rig.job.ask("v1", "s", "A", "When is the launch?", [])
    rig.job.ask("v1", "s", "B", "Who owns the pricing page?", [])
    rig.on = False
    rig.say("Any update on the deck?")
    assert rig.cards() == [] and rig.job.waiting == [] and rig.job.tabs == {} and rig.job.cards == {}
    rig.deferred.pop(0)()                     # the running turn finds it off
    assert rig.chat.sent == [] and rig.cards() == []


def test_the_tab_turning_off_drops_its_waiting_questions():
    rig = _Rig()
    rig.deferred = []
    rig.job.ask("v1", "s", "A", "When is the launch?", [])
    rig.job.ask("v1", "s", "B", "Who owns the pricing page?", [])
    rig.job.on_event({"type": "state", "tab": "v1", "site": "s", "state": "off"})
    assert rig.job.waiting == [] and rig.cards()[-1]["state"] == "skipped"


def test_prefs_default_on_and_need_every_parent(monkeypatch):
    from fused_render.shell import prefs

    base = {"browser_tabs_enabled": True, "browser_listen_enabled": True}
    monkeypatch.setattr(prefs, "read_prefs", lambda: dict(base))
    assert prefs.browser_call_answers_enabled() is True and ca.enabled() is True
    for k in ("browser_call_answers_enabled", "browser_live_pills_enabled", "browser_pills_enabled",
              "browser_listen_enabled", "browser_tabs_enabled"):
        monkeypatch.setattr(prefs, "read_prefs", lambda k=k: {**base, k: False})
        assert ca.enabled() is False, k


@pytest.mark.parametrize("key", ["browser_call_answers_enabled", "browser_live_pills_enabled",
                                 "browser_pills_enabled", "browser_listen_enabled", "browser_tabs_enabled"])
def test_a_preference_write_turning_one_off_purges_the_answers(monkeypatch, tmp_path, key):
    from fastapi.testclient import TestClient

    from fused_render.server import create_app
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    for k in ("browser_tabs_enabled", "browser_listen_enabled"):
        prefs.write_pref(k, True)
    rig = _Rig()
    rig.deferred = []
    rig.job.on = ca.enabled
    rig.job.ask("v1", "s", "A", "First question here?", [])
    monkeypatch.setitem(ca._JOB, "job", rig.job)
    client = TestClient(create_app(start_dir=str(tmp_path)))
    assert client.put("/api/prefs", headers={"X-Fused": "1"}, json={key: False}).status_code == 200
    assert rig.cards() == [] and rig.job.cards == {}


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


# ---- the events ---------------------------------------------------------------------------------


def test_call_cards_event_checks_and_caps():
    cards = [{"id": "q%d" % i, "who": "S", "question": "Q?", "state": "answered", "answer": "x" * 5000,
              "chat": "bad id!", "at": 1.0} for i in range(6)]
    cards.append({"id": "q9", "state": "nonsense"})
    ev = bp.call_cards_event("v1", cards)
    assert ev["type"] == "call-cards" and len(ev["cards"]) == 3     # last 4, one refused
    assert len(ev["cards"][0]["answer"]) == 1200 and ev["cards"][0]["chat"] == ""
    assert bp.call_cards_event("v1", [])["cards"] == []


def test_call_chat_and_notes_events_check_their_fields():
    assert bp.call_chat_event("v1", "abc-123") == {"type": "call-chat", "id": "v1", "chat": "abc-123"}
    assert bp.call_chat_event("v1", "a b")["chat"] == ""
    ev = bp.call_notes_event("v1", "weird", "meet.google.com", "/x-notes.md", "s1", 1)
    assert ev == {"type": "call-notes", "id": "v1", "state": "pending", "site": "meet.google.com",
                  "path": "/x-notes.md", "transcript": "", "chat": "s1", "shown": True}
