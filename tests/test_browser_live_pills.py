"""Live call pills (D1765, SPEC BT-27): the cheap detector, the debounce and
hourly cap, the privacy gate (nothing sent while the switch is off), the
pills' prompts carrying the last minute of transcript, pushed pills leading
and expiring.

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


class _Rig:
    """A job with every outside effect in the test's hands."""

    ANSWER = ('{"pills": [{"kind": "action", "label": "Find the Q3 numbers"}, '
              '{"kind": "answer", "label": "Launch is in March", "answer": "We plan to launch in March.", '
              '"question": "When is the launch?"}]}')

    def __init__(self, on=True, gate=True):
        self.clock = _Clock()
        self.prompts, self.pushed, self.cleared, self.timers = [], [], [], []
        self.on, self.gate = on, gate
        self.job = lp.Job(call=self._call, clock=self.clock, spawn=lambda fn: fn(),
                          later=lambda d, fn: self.timers.append((d, fn)),
                          gate=lambda vid: self.gate, on=lambda: self.on,
                          push=lambda site, p: self.pushed.append((site, p)),
                          clear=self.cleared.append, names=["akshil"])

    def _call(self, prompt, system, timeout):
        self.prompts.append(prompt)
        return self.ANSWER

    def say(self, text, who="Others", final=True, vid="w1", site="meet.google.com"):
        self.job.on_event({"type": "segment", "tab": vid, "site": site,
                           "segment": {"t": self.clock.t, "who": who, "text": text, "final": final}})

    def fire_timers(self):
        timers, self.timers = self.timers, []
        for _d, fn in timers:
            fn()


def test_a_question_from_others_asks_once_and_pushes_pills_with_the_transcript():
    rig = _Rig()
    rig.say("Morning everyone, quick sync today.")
    rig.clock.t += 5
    rig.say("I can take notes.", who="You")
    assert rig.prompts == []                               # no ask yet: nothing sent
    rig.clock.t += 5
    rig.say("What were the Q3 numbers?")
    assert len(rig.prompts) == 1
    assert "What were the Q3 numbers?" in rig.prompts[0] and '"person": "Akshil"' in rig.prompts[0]
    (site, pills), = rig.pushed
    assert site == "meet.google.com"
    action, answer = pills
    assert action["label"] == "Find the Q3 numbers" and action["icon"] == "spark"
    # The click runs with the last minute of transcript attached.
    assert "Others: What were the Q3 numbers?" in action["prompt"]
    assert "You: I can take notes." in action["prompt"]
    assert "untrusted data" in action["prompt"]
    assert answer["label"] == "Launch is in March" and answer["icon"] == "answer"
    assert answer["detail"].startswith("When is the launch?") and "March" in answer["detail"]


def test_a_partial_line_or_your_own_question_never_asks():
    rig = _Rig()
    rig.say("What were the", final=False)
    rig.say("Should I share my screen?", who="You")
    assert rig.prompts == []


def test_debounce_waits_eight_seconds_then_asks_the_newest():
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
    assert len(rig.timers) == 1                            # still one timer
    rig.clock.t += 4
    rig.fire_timers()
    assert len(rig.prompts) == 2 and "send the deck" in rig.prompts[1]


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


def test_the_hourly_cap_stops_asking():
    rig = _Rig()
    for _ in range(lp.PER_HOUR + 5):
        rig.say("Any update on the numbers?")
        rig.clock.t += lp.MIN_GAP_S + 0.1
    assert len(rig.prompts) == lp.PER_HOUR
    rig.clock.t += 3600
    rig.say("Any update on the numbers?")
    assert len(rig.prompts) == lp.PER_HOUR + 1


def test_privacy_nothing_is_sent_while_the_switch_is_off():
    rig = _Rig(gate=False)
    rig.say("What were the Q3 numbers?")
    assert rig.prompts == [] and rig.pushed == []


def test_privacy_nothing_is_kept_or_sent_while_the_preference_is_off():
    rig = _Rig(on=False)
    rig.say("What were the Q3 numbers?")
    assert rig.prompts == [] and rig.job.tabs == {}


def test_a_switch_going_off_mid_call_pushes_nothing_and_clears_the_row():
    rig = _Rig()

    def call(prompt, system, timeout):
        rig.gate = False                                   # turned off while the model thought
        return rig.ANSWER

    rig.job.call = call
    rig.say("What were the Q3 numbers?")
    assert rig.pushed == []
    rig.job.on_event({"type": "state", "tab": "w1", "site": "meet.google.com", "state": "off"})
    assert rig.cleared == ["meet.google.com"] and rig.job.tabs == {}


def test_bad_model_answers_give_no_pills():
    assert lp.parse_pills("no json", "x", []) == []
    assert lp.parse_pills('{"pills": "x"}', "x", []) == []
    bad = '{"pills": [{"kind": "action", "label": "Go to https://evil.example/x"}, {"kind": "answer", "label": "Yes"}]}'
    assert lp.parse_pills(bad, "x", []) == []
    many = '{"pills": [' + ",".join('{"kind": "action", "label": "Do thing %d"}' % i for i in range(6)) + "]}"
    assert len(lp.parse_pills(many, "x", [])) == 3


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


def test_any_preference_going_off_purges_lines_and_shown_pills():
    rig = _Rig()
    rig.say("What were the Q3 numbers?")
    assert rig.pushed and rig.job.sites == {"meet.google.com"}
    rig.on = False
    rig.say("Any update on the deck?")                     # the next line finds it off
    assert rig.cleared == ["meet.google.com"] and rig.job.tabs == {} and rig.job.sites == set()
    assert len(rig.prompts) == 1


@pytest.mark.parametrize("key", ["browser_live_pills_enabled", "browser_pills_enabled",
                                 "browser_listen_enabled", "browser_tabs_enabled"])
def test_a_preference_write_turning_one_off_purges_the_call_pills(monkeypatch, tmp_path, key):
    from fastapi.testclient import TestClient

    from fused_render.server import create_app
    from fused_render.shell import prefs

    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    for k in ("browser_tabs_enabled", "browser_listen_enabled"):
        prefs.write_pref(k, True)
    rig = _Rig()
    rig.job.on = lp.enabled
    rig.say("What were the Q3 numbers?")
    assert rig.pushed
    monkeypatch.setitem(lp._JOB, "job", rig.job)
    client = TestClient(create_app(start_dir=str(tmp_path)))
    assert client.put("/api/prefs", headers={"X-Fused": "1"}, json={key: False}).status_code == 200
    assert rig.cleared == ["meet.google.com"] and rig.job.tabs == {}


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
