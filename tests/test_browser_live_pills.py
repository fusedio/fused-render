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
    """The question store as the triage job sees it."""

    def __init__(self):
        self.shown, self.mentions, self.items, self.retracted, self.purged = [], [], [], [], 0
        self.level_ = "normal"

    def surface(self, vid, site, who, tri, decision, t=None, heard=""):
        self.shown.append({"vid": vid, "who": who, "tri": tri, "d": decision, "t": t, "heard": heard})
        return "q%d" % len(self.shown)

    def mention(self, vid, who, text):
        self.mentions.append((who, text))

    def note_item(self, vid, item):
        self.items.append(item)

    def retract(self, qid, why=""):
        self.retracted.append(qid)

    def purge(self):
        self.purged += 1

    def level(self, vid):
        return self.level_

    def surfaced(self, vid):
        return [{"kind": "question", "text": "When is the launch?", "state": "answered"}]


def _j(**kw):
    import json

    t = {"kind": "question", "addressed_to": "me", "confidence": 0.9, "needs": "my_knowledge",
         "restated": "How many PRs did you open today?", "quick_take": None, "best_source": "github",
         "alternatives": [{"source": "code", "label": "Check the code instead"}], "self_resolved": False}
    t.update(kw)
    return json.dumps(t)


class _Rig:
    """A job with every outside effect in the test's hands."""

    def __init__(self, on=True, gate=True):
        self.clock = _Clock()
        self.prompts, self.timers = [], []
        self.on, self.gate = on, gate
        self.sink = _Sink()
        self.answer = _j()
        self.wake = True
        self.job = lp.Job(call=self._call, clock=self.clock, spawn=lambda fn: fn(),
                          later=lambda d, fn: self.timers.append((d, fn)),
                          gate=lambda vid: self.gate, on=lambda: self.on,
                          sink=lambda: self.sink, names=["akshil"], work=lambda: ["Upload retries PR"],
                          facts=lambda vid: {"people": ["Isaac", "Sina"]}, dismissed=lambda: ["Is it raining?"],
                          wake_on=lambda: self.wake)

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


def test_thinking_aloud_time_math_raises_nothing():
    # The live case: Isaac working out a time out loud was raised as a
    # question for the person and sent to their files (D1800).
    rig = _Rig()
    rig.answer = _j(addressed_to="thinking_aloud", needs="instant_fact", confidence=0.8,
                    restated="Is it 2:30 PM his time?", best_source="instant")
    rig.say("Is it, uh, 2:30 PM my time, I believe? so that would have been about, um, what is that, "
            "that's like 10:30 pm", speaker="Isaac")
    assert len(rig.prompts) == 1 and rig.sink.shown == [] and rig.sink.mentions == []


def test_a_direct_question_is_triaged_with_context_and_shown():
    rig = _Rig()
    rig.say("Morning everyone, quick sync today.", speaker="Sina")
    rig.clock.t += 5
    rig.say("Akshil, how many PRs did you open today?", speaker="Surya")
    (p,) = rig.prompts
    for needle in ('"Surya"', "Akshil, how many PRs", '"name": "Akshil"', "Isaac", "When is the launch?",
                   "Upload retries PR", "Is it raining?", '"sensitivity": "normal"'):
        assert needle in p, needle
    (s,) = rig.sink.shown
    assert s["who"] == "Surya" and s["d"]["action"] == "show" and s["d"]["mode"] == "lookup"
    assert s["heard"] == "Akshil, how many PRs did you open today?"
    assert [d for d, _fn in rig.timers] == [lp.RESOLVE_S]


def test_the_audio_clock_falling_behind_never_empties_the_window():
    rig = _Rig()
    rig.job.on_event({"type": "segment", "tab": "w1", "site": "meet.google.com",
                      "segment": {"t": rig.clock.t - 900, "who": "Others", "text": "Akshil, what were the Q3 numbers?",
                                  "final": True}})
    assert len(rig.prompts) == 1 and "Q3 numbers" in rig.prompts[0] and rig.sink.shown[0]["t"] == rig.clock.t


def test_a_partial_line_or_plain_talk_never_asks():
    rig = _Rig()
    rig.say("What were the", final=False)
    rig.say("The numbers went up last quarter.")
    assert rig.prompts == [] and rig.sink.shown == []


def test_one_call_at_a_time_and_the_newest_turn_wins():
    rig = _Rig()
    held = []
    rig.job.spawn = held.append
    rig.say("When is the launch?")
    rig.clock.t += 2
    rig.say("Who owns the rollout?")
    rig.clock.t += 1
    rig.say("Akshil, can you send the deck?")
    assert len(held) == 1
    held.pop()()
    assert len(held) == 1                                   # the newest, not the middle one
    held.pop()()
    assert len(rig.prompts) == 2 and "send the deck" in rig.prompts[1].split("```")[-2].splitlines()[-1] \
        or "send the deck" in rig.prompts[1]


def test_the_hourly_cap_leaves_the_local_triage_deciding():
    rig = _Rig()
    for i in range(lp.TRIAGE_PER_HOUR + 3):
        rig.say("Any update on the numbers %d?" % i)
        rig.clock.t += lp.TRIAGE_GAP_S + 0.1
    assert len(rig.prompts) == lp.TRIAGE_PER_HOUR
    before = len(rig.sink.shown)
    rig.say("Akshil, can you check the build?")             # capped: the local triage names the person
    assert len(rig.prompts) == lp.TRIAGE_PER_HOUR and len(rig.sink.shown) == before + 1


def test_privacy_nothing_is_sent_while_the_switch_is_off():
    rig = _Rig(gate=False)
    rig.say("Akshil, what were the Q3 numbers?")
    assert rig.prompts == [] and rig.sink.shown == []


def test_privacy_nothing_is_kept_or_sent_while_the_preference_is_off():
    rig = _Rig(on=False)
    rig.say("Akshil, what were the Q3 numbers?")
    assert rig.prompts == [] and rig.job.tabs == {} and rig.sink.shown == [] and rig.sink.purged == 1


def test_a_switch_going_off_mid_call_shows_nothing():
    rig = _Rig()

    def call(prompt, system, timeout):
        rig.gate = False
        return _j()

    rig.job.call = call
    rig.say("Akshil, what were the Q3 numbers?")
    assert rig.sink.shown == []
    rig.job.on_event({"type": "state", "tab": "w1", "site": "meet.google.com", "state": "off"})
    assert rig.job.tabs == {}


def test_a_failed_model_falls_back_to_the_conservative_local_triage():
    rig = _Rig()
    rig.answer = RuntimeError("offline")
    rig.say("What were the Q3 numbers?")                    # not named: nothing
    assert rig.sink.shown == []
    rig.clock.t += 5
    rig.answer = "not json"
    rig.say("Akshil, what were the Q3 numbers?")            # named and a question: shown
    assert len(rig.sink.shown) == 1 and rig.sink.shown[0]["d"]["action"] == "show"


def test_the_gray_band_waits_one_more_turn_then_decides_once():
    rig = _Rig()
    rig.answer = _j(confidence=0.5)                          # just under "me" 0.55
    rig.say("Akshil, the numbers?")
    assert rig.sink.shown == [] and [d for d, _ in rig.timers] == [lp.WAIT_S]
    rig.answer = _j(confidence=0.5)
    rig.clock.t += lp.WAIT_S
    rig.fire_timers()
    assert len(rig.prompts) == 2 and rig.sink.shown == [] and rig.timers == []   # never a second wait


def test_my_question_to_someone_waits_then_shows_quietly_only_if_unanswered():
    rig = _Rig()
    rig.answer = _j(addressed_to="someone_else:Sina", needs="public_fact", confidence=0.9,
                    restated="When did Python 3.12 come out?")
    rig.say("Sina, when did Python 3.12 come out?", who="You")
    assert rig.sink.shown == [] and len(rig.timers) == 1
    rig.clock.t += 8
    rig.fire_timers()                                        # nobody answered
    assert len(rig.sink.shown) == 1 and rig.sink.shown[0]["who"] == "You" and rig.sink.shown[0]["d"]["quiet"]
    rig.say("Sina, when is the deploy?", who="You")
    rig.clock.t += 2
    rig.say("It is Friday afternoon.", speaker="Sina")
    rig.fire_timers()
    assert len(rig.sink.shown) == 1                          # answered on the call


def test_a_mention_and_a_commitment_never_raise_a_block():
    rig = _Rig()
    rig.answer = _j(kind="fyi", addressed_to="group", confidence=0.8, needs="nothing",
                    mention="Akshil will handle the deploy", restated="Akshil will handle the deploy")
    rig.say("Akshil will handle the deploy, right", speaker="Sina")
    assert rig.sink.mentions == [("Sina", "Akshil will handle the deploy")] and rig.sink.shown == []
    rig.clock.t += 5
    rig.answer = ('{"kind": "commitment_by_me", "addressed_to": "group", "confidence": 0.9, "needs": "nothing", '
                  '"restated": "Send the notes tonight", "task": {"what": "Send the notes", "due": "tonight"}}')
    rig.say("I'll send the notes tonight.", who="You")
    assert rig.sink.items and rig.sink.items[0]["what"] == "Send the notes" and rig.sink.shown == []


def test_a_question_the_speaker_answers_fades():
    rig = _Rig()
    rig.answer = _j(restated="What's the date today?", needs="instant_fact")
    rig.say("Akshil, what's the date today?", speaker="Sina")
    assert len(rig.sink.shown) == 1
    rig.clock.t += 3
    rig.say("oh it's the 22nd", speaker="Sina")
    resolve = [fn for d, fn in rig.timers if d == lp.RESOLVE_S]
    resolve[0]()
    assert rig.sink.retracted == ["q1"]


def test_the_wake_word_is_ignored_when_its_setting_is_off():
    rig = _Rig()
    rig.answer = _j(addressed_to="assistant", confidence=0.95)
    rig.say("Claude, how many PRs did I merge this week?", who="You")
    assert len(rig.sink.shown) == 1
    rig.wake = False
    rig.clock.t += 5
    rig.say("Claude, what time is it in Berlin?", who="You")
    assert len(rig.sink.shown) == 1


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
    rig.say("Akshil, what were the Q3 numbers?")
    assert rig.sink.shown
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
    rig.say("Akshil, what were the Q3 numbers?")
    assert rig.sink.shown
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


def test_a_turn_about_the_screen_takes_a_fresh_read_and_the_triage_sees_recent_reads():
    rig = _Rig()
    rig.job.screen = lambda vid: ["[12:03] Screen: Slide 'Q3 revenue' — $4.2M"]
    rig.job.fresh_screen = lambda vid: {"text": "Slide 'Q3 revenue' — $4.2M", "image": "/x/a.jpg"}
    rig.answer = _j(needs_screen=True, best_source="page", restated="What does this chart show?")
    rig.say("Akshil, what does this chart show?", speaker="Sina")
    assert "Slide 'Q3 revenue'" in rig.prompts[0]
    assert rig.sink.shown[0]["tri"]["screen"] == {"text": "Slide 'Q3 revenue' — $4.2M", "image": "/x/a.jpg"}
