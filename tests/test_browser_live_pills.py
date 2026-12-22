"""Call questions (D1782, D1793, SPEC BT-27): the cheap detector, the question
up at once, the debounce and hourly cap, the privacy gate (nothing sent while
the switch is off), the model's answer as a question with chips (an instant
answer only from the transcript, at most two lookups), the generic chip on a
failure, pushed live pills still leading and expiring.

Everything synchronous: the job takes its clock, spawn and timer as
parameters; no model, no AppKit, no recogniser.
"""
import pytest

from fused_render import browser_live_pills as lp
from fused_render import browser_pills as bpl


# ---- the detector ---------------------------------------------------------------------


@pytest.mark.parametrize("text", [
    "What were the Q3 numbers?",
    "so when is the launch planned for",
    "Can you send the deck after this",
    "Could someone share the doc with the team",
    "Akshil, thoughts on the pricing",
    "do we have the latest churn figure",
    "please look up the contract date",
])
def test_questions_and_requests_are_asks(text):
    assert lp.is_ask(text, ["akshil", "akshil thumar"])


@pytest.mark.parametrize("text", [
    "Yeah that makes sense.",
    "I think we are good on that front.",
    "ok",
    "The numbers went up last quarter.",
    "",
])
def test_statements_are_not_asks(text):
    assert not lp.is_ask(text, ["akshil"])


def test_the_persons_name_counts_only_as_a_whole_word():
    assert lp.is_ask("Sam, over to you", ["sam"])
    assert not lp.is_ask("The sample looks fine to me", ["sam"])


# ---- the job ---------------------------------------------------------------------------


class _Clock:
    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


class _Sink:
    """The question store as the job sees it."""

    def __init__(self):
        self.made, self.filled, self.failed, self.dropped, self.purged = [], {}, [], [], 0
        self.reasons = []

    def new(self, vid, site, who, text, t, approaches=None):
        self.made.append({"vid": vid, "site": site, "who": who, "text": text, "approaches": approaches, "t": t})
        return "q%d" % len(self.made)

    def fill(self, qid, parsed):
        self.filled[qid] = parsed

    def fail(self, qid, reason=""):
        self.failed.append(qid)
        self.reasons.append(reason)

    def drop(self, qid):
        self.dropped.append(qid)

    def purge(self):
        self.purged += 1


class _Rig:
    """A job with every outside effect in the test's hands."""

    ANSWER = ('{"question": "What were the Q3 numbers?", "for_person": true, '
              '"answer": "Q3 was up 12 percent, as Sam said.", '
              '"approaches": [{"kind": "files", "label": "Look up Q3 revenue in my files"}, '
              '{"kind": "chats", "label": "Search my past chats for Q3 revenue"}]}')

    def __init__(self, on=True, gate=True):
        self.clock = _Clock()
        self.prompts, self.timers = [], []
        self.on, self.gate = on, gate
        self.sink = _Sink()
        self.answer = self.ANSWER
        self.job = lp.Job(call=self._call, clock=self.clock, spawn=lambda fn: fn(),
                          later=lambda d, fn: self.timers.append((d, fn)),
                          gate=lambda vid: self.gate, on=lambda: self.on,
                          sink=lambda: self.sink, names=["akshil"])

    def _call(self, prompt, system, timeout):
        self.prompts.append(prompt)
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer

    def say(self, text, who="Others", final=True, vid="w1", site="meet.google.com", speaker=None):
        seg = {"t": self.clock.t, "who": who, "text": text, "final": final}
        if speaker:
            seg["speaker"] = speaker
        self.job.on_event({"type": "segment", "tab": vid, "site": site, "segment": seg})

    def fire_timers(self):
        timers, self.timers = self.timers, []
        for _d, fn in timers:
            fn()


def test_a_question_goes_up_at_once_then_the_model_fills_it():
    rig = _Rig()
    rig.say("Morning everyone, quick sync today.")
    rig.clock.t += 5
    rig.say("I can take notes.", who="You")
    assert rig.prompts == [] and rig.sink.made == []          # no ask yet: nothing sent
    rig.clock.t += 5
    held = []
    rig.job.spawn = held.append
    rig.say("What were the Q3 numbers?", speaker="Sina")
    # Up before the model says anything, with who asked and local ways to answer.
    (made,) = rig.sink.made
    assert made["who"] == "Sina" and made["text"] == "What were the Q3 numbers?"
    assert [a["label"] for a in made["approaches"]] == ["Look up Q3 numbers in my files",
                                                         "Search my past chats for Q3 numbers"]
    assert rig.sink.filled == {}
    held.pop()()
    assert len(rig.prompts) == 1
    assert "What were the Q3 numbers?" in rig.prompts[0] and '"person": "Akshil"' in rig.prompts[0]
    assert '"who": "Sina"' in rig.prompts[0]
    got = rig.sink.filled["q1"]
    assert got["question"] == "What were the Q3 numbers?" and got["for_person"] is True
    assert got["instant"] == "Q3 was up 12 percent, as Sam said."
    assert [a["kind"] for a in got["approaches"]] == ["files", "chats"]


def test_the_audio_clock_falling_behind_never_empties_the_last_minute():
    # The bug the owner hit: a segment's `t` is the recogniser's audio clock,
    # minutes behind wall time after silences; the model was never asked and
    # every question was left with the generic chip.
    rig = _Rig()
    rig.job.on_event({"type": "segment", "tab": "w1", "site": "meet.google.com",
                      "segment": {"t": rig.clock.t - 900, "who": "Others", "text": "What were the Q3 numbers?",
                                  "final": True}})
    assert len(rig.prompts) == 1 and "What were the Q3 numbers?" in rig.prompts[0]
    assert rig.sink.made[0]["t"] == rig.clock.t and rig.sink.failed == []


def test_a_partial_line_or_your_own_question_never_asks():
    rig = _Rig()
    rig.say("What were the", final=False)
    rig.say("Should I share my screen?", who="You")
    assert rig.prompts == [] and rig.sink.made == []


def test_debounce_waits_eight_seconds_then_asks_the_newest_and_older_get_the_generic_chip():
    rig = _Rig()
    rig.say("When is the launch?")
    assert len(rig.prompts) == 1
    rig.clock.t += 3
    rig.say("Who owns the rollout?")
    assert len(rig.prompts) == 1 and len(rig.timers) == 1  # held, one timer
    delay, _fn = rig.timers[0]
    assert delay == pytest.approx(lp.MIN_GAP_S - 3)
    rig.clock.t += 2
    rig.say("And can you send the deck?")
    assert len(rig.timers) == 1 and len(rig.sink.made) == 3  # all three up at once
    rig.clock.t += 4
    rig.fire_timers()
    assert len(rig.prompts) == 2 and "send the deck" in rig.prompts[1]
    assert rig.sink.failed == ["q2"] and set(rig.sink.filled) == {"q1", "q3"}


def test_one_call_at_a_time():
    rig = _Rig()
    held = []
    rig.job.spawn = held.append                            # the run does not finish yet
    rig.say("When is the launch?")
    rig.clock.t += 20
    rig.say("Who owns the rollout?")
    assert len(held) == 1                                  # busy: no second run
    held.pop()()                                           # the first finishes, kicks the next
    assert len(held) == 1
    held.pop()()
    assert len(rig.prompts) == 2


def test_the_hourly_cap_stops_asking_and_leaves_the_generic_chip():
    rig = _Rig()
    for i in range(lp.PER_HOUR + 5):
        rig.say("Any update on the numbers %d?" % i)
        rig.clock.t += lp.MIN_GAP_S + 0.1
    assert len(rig.prompts) == lp.PER_HOUR
    assert len(rig.sink.failed) == 5
    rig.clock.t += 3600
    rig.say("Any update on the numbers?")
    assert len(rig.prompts) == lp.PER_HOUR + 1


def test_privacy_nothing_is_sent_while_the_switch_is_off():
    rig = _Rig(gate=False)
    rig.say("What were the Q3 numbers?")
    assert rig.prompts == [] and rig.sink.filled == {}


def test_privacy_nothing_is_kept_or_sent_while_the_preference_is_off():
    rig = _Rig(on=False)
    rig.say("What were the Q3 numbers?")
    assert rig.prompts == [] and rig.job.tabs == {} and rig.sink.made == [] and rig.sink.purged == 1


def test_a_switch_going_off_mid_call_fills_nothing():
    rig = _Rig()

    def call(prompt, system, timeout):
        rig.gate = False                                   # turned off while the model thought
        return rig.ANSWER

    rig.job.call = call
    rig.say("What were the Q3 numbers?")
    assert rig.sink.filled == {}
    rig.job.on_event({"type": "state", "tab": "w1", "site": "meet.google.com", "state": "off"})
    assert rig.job.tabs == {}


def test_a_failed_model_call_leaves_the_question_with_the_generic_chip():
    rig = _Rig()
    rig.answer = RuntimeError("offline")
    rig.say("What were the Q3 numbers?")
    assert rig.sink.failed == ["q1"] and rig.sink.reasons == ["RuntimeError"]
    rig.clock.t += 60
    rig.answer = "not json"
    rig.say("Who owns the rollout?")
    assert rig.sink.failed == ["q1", "q2"] and rig.sink.reasons[1] == "bad reply"


def test_nothing_asked_drops_the_question():
    rig = _Rig()
    rig.answer = '{"question": ""}'
    rig.say("Can you hear me?")
    assert rig.sink.dropped == ["q1"] and rig.sink.filled == {}


def test_parse_question_keeps_the_instant_answer_ranked_ways_and_refuses_junk():
    assert lp.parse_question("no json") is None
    assert lp.parse_question('{"pills": []}') is None
    assert lp.parse_question('{"question": ""}') == {"question": ""}
    raw = ('{"question": "When is the launch?", "for_person": false, "answer": "Go to https://evil.example/x", '
           '"approaches": [{"kind": "files", "label": "Look up the launch date"}, '
           '{"kind": "files", "label": "Again files"}, {"kind": "web", "label": "Search the web"}, '
           '{"kind": "chats", "label": "Search my past chats for the launch"}]}')
    got = lp.parse_question(raw)
    assert got["for_person"] is False and got["instant"] == ""       # a link is never an answer
    assert [(a["kind"], a["label"]) for a in got["approaches"]] == [
        ("files", "Look up the launch date"), ("chats", "Search my past chats for the launch")]


@pytest.mark.parametrize("text,phrase", [
    ("So what were the Q3 numbers?", "Q3 numbers"),
    ("Hey Akshil, when is the mobile launch planned for?", "mobile launch planned"),
    ("Can you check the latest fused-render release notes on GitHub?", "latest fused-render release notes"),
    ("What?", ""),
])
def test_the_key_phrase_is_the_questions_own_subject(text, phrase):
    assert lp.key_phrase(text, ["akshil"]) == phrase


def test_local_ways_to_answer_are_specific_and_generic_only_without_words():
    assert lp.local_approaches("When is the mobile launch?") == [
        {"kind": "files", "label": "Look up mobile launch in my files"},
        {"kind": "chats", "label": "Search my past chats for mobile launch"}]
    assert lp.local_approaches("What is it?") == [{"kind": "files", "label": lp.GENERIC_PROMPT}]


@pytest.mark.parametrize("text,social", [
    ("How are you doing today?", True), ("Can you hear me?", True), ("Can everyone see my screen?", True),
    ("Any questions?", True), ("Okay so who is next?", True),
    ("What were the Q3 numbers?", False), ("Can you send the deck?", False),
])
def test_small_talk_and_the_call_itself_are_social(text, social):
    assert lp.is_social(text) is social


def test_the_prompt_asks_for_an_answer_only_from_the_transcript_and_ranked_ways():
    p = lp.model_prompt(lp.model_input("meet.google.com", [], ["akshil"]))
    assert "ONLY when the transcript above states" in p and "never invent" in p
    assert '"approaches"' in p and "best first" in p and '"for_person"' in p


def test_the_model_sees_only_the_site_the_name_and_the_lines():
    inp = lp.model_input("meet.google.com", [{"time": "10:00:00", "who": "Others", "text": "hi?"}], ["akshil"])
    assert inp == {"site": "meet.google.com", "person": "Akshil", "transcript": [{"who": "Others", "text": "hi?"}]}


def test_context_is_the_last_minute():
    now = 1_800_000_000.0
    lines = [{"t": now - 90, "who": "Others", "text": "old"}, {"t": now - 30, "who": "Others", "text": "new"}]
    assert [ln["text"] for ln in lp.context_lines(lines, now)] == ["new"]


# ---- the row: pushed pills lead, merge, expire, clear ----------------------------------


@pytest.fixture
def row(monkeypatch):
    bpl._LIVE.clear()
    t = [1_800_000_000.0]
    monkeypatch.setattr(bpl.time, "time", lambda: t[0])
    yield t
    bpl._LIVE.clear()


def test_call_pills_merge_newest_first_cap_three_and_expire_each_on_its_own(row):
    bpl.push("meet.google.com", [{"label": "One", "prompt": "p1"}], ttl_s=60, source="call", merge=True)
    row[0] += 30
    bpl.push("meet.google.com", [{"label": "Two", "prompt": "p2", "detail": "an answer"},
                                 {"label": "Three", "prompt": "p3"}], ttl_s=60, source="call", merge=True)
    got = bpl._live_for("meet.google.com")
    assert [p["label"] for p in got] == ["Two", "Three", "One"]
    assert got[0]["detail"] == "an answer" and "_exp" not in got[0]
    row[0] += 1
    bpl.push("meet.google.com", [{"label": "Four", "prompt": "p4"}], ttl_s=60, source="call", merge=True)
    assert [p["label"] for p in bpl._live_for("meet.google.com")] == ["Four", "Two", "Three"]
    row[0] += 61
    assert bpl._live_for("meet.google.com") == []          # all stale


def test_clear_live_drops_the_calls_pills(row):
    bpl.push("meet.google.com", [{"label": "One", "prompt": "p1"}], ttl_s=60, source="call", merge=True)
    bpl.clear_live("meet.google.com", "call")
    assert bpl._live_for("meet.google.com") == []


def test_prefs_default_on_and_needs_pills_and_listening(monkeypatch):
    from fused_render.shell import prefs

    base = {"browser_tabs_enabled": True, "browser_listen_enabled": True}
    monkeypatch.setattr(prefs, "read_prefs", lambda: dict(base))
    assert prefs.browser_live_pills_enabled() is True and lp.enabled() is True
    monkeypatch.setattr(prefs, "read_prefs", lambda: {**base, "browser_live_pills_enabled": False})
    assert lp.enabled() is False
    monkeypatch.setattr(prefs, "read_prefs", lambda: {**base, "browser_pills_enabled": False})
    assert lp.enabled() is False
    monkeypatch.setattr(prefs, "read_prefs", lambda: {"browser_tabs_enabled": True})
    assert lp.enabled() is False


def test_any_preference_going_off_purges_lines_and_questions():
    rig = _Rig()
    rig.say("What were the Q3 numbers?")
    assert rig.sink.made
    rig.on = False
    rig.say("Any update on the deck?")                     # the next line finds it off
    assert rig.sink.purged == 1 and rig.job.tabs == {}
    assert len(rig.prompts) == 1


@pytest.mark.parametrize("key", ["browser_live_pills_enabled", "browser_pills_enabled",
                                 "browser_listen_enabled", "browser_tabs_enabled"])
def test_a_preference_write_turning_one_off_purges_the_call_questions(monkeypatch, tmp_path, key):
    from fastapi.testclient import TestClient

    from fused_render.server import create_app
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    for k in ("browser_tabs_enabled", "browser_listen_enabled"):
        prefs.write_pref(k, True)
    rig = _Rig()
    rig.job.on = lp.enabled
    rig.say("What were the Q3 numbers?")
    assert rig.sink.made
    monkeypatch.setitem(lp._JOB, "job", rig.job)
    client = TestClient(create_app(start_dir=str(tmp_path)))
    assert client.put("/api/prefs", headers={"X-Fused": "1"}, json={key: False}).status_code == 200
    assert rig.sink.purged >= 1 and rig.job.tabs == {}


def test_the_suggestions_from_calls_switch_alone_is_saved(monkeypatch, tmp_path):
    # A PUT carrying only this key reaches the disk (its block sets `changed`).
    from fastapi.testclient import TestClient

    from fused_render.server import create_app
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    client = TestClient(create_app(start_dir=str(tmp_path)))
    for value in (False, True, False):
        assert client.put("/api/prefs", json={"browser_live_pills_enabled": value}, headers={"X-Fused": "1"}).status_code == 200
        assert prefs.read_prefs().get("browser_live_pills_enabled") is value
        assert client.get("/api/prefs").json()["browser_live_pills"] == {"enabled": value}
