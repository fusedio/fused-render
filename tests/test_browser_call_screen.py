"""What the shared screen shows on a call (D1798, SPEC BT-28): one read per
settled change within the caps, no read on cameras / a gallery / nobody
presenting, the privacy gates checked before the picture and before the
model, pictures deleted when listening ends (text kept), no person ever
described, `fresh_read`, `actionable`, the notes' sections and triage's
`needs_screen`.

Synchronous: fake capture, fake model, fake clock; pictures in tmp_path.
"""
import os

from fused_render import browser_call_notes as cn
from fused_render import browser_call_screen as cs
from fused_render import browser_call_triage as tr

SLIDE = ("TYPE: slide\nTITLE: Q3 revenue\nPOINTS: Revenue grew; Margin flat\n"
         "DETAILS: $4.2M; +18% QoQ")


class _Clock:
    def __init__(self, t=1_800_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


class _Rig:
    def __init__(self, tmp_path, answer=SLIDE, layout=None):
        self.clock = _Clock()
        self.on, self.listening = True, True
        self.answer = answer
        self.layout_v = layout if layout is not None else {"tiles": 3, "presenting": True}
        self.captured, self.described, self.lines = [], [], []
        self.home = str(tmp_path / "call-breakouts")

        def capture(vid, path):
            self.captured.append(path)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as fh:
                fh.write(b"\xff\xd8jpeg")
            return {"w": 1280, "h": 720}

        def describe(path):
            self.described.append(path)
            return self.answer() if callable(self.answer) else self.answer

        def sleep(s):
            self.clock.t += s

        self.job = cs.Screen(capture=capture, describe=describe, on=lambda: self.on,
                             gate=lambda vid: self.listening, layout=lambda vid: dict(self.layout_v),
                             note=lambda vid, text, t: self.lines.append((vid, text)) or True,
                             clock=self.clock, sleep=sleep, spawn=lambda fn: fn(), home=lambda: self.home)

    def change(self, vid="v1", layout=None):
        self.job.on_event({"type": "screen", "tab": vid, "site": "meet.google.com",
                           "segment": {"t": self.clock.t, "who": "Screen", "text": "[screen changed]"},
                           "layout": layout if layout is not None else dict(self.layout_v)})

    def pictures(self, vid="v1"):
        d = os.path.join(self.home, cs.safe_vid(vid), cs.SCREENS)
        return sorted(os.listdir(d)) if os.path.isdir(d) else []


# ---- one read per settled change ------------------------------------------------------------


def test_a_change_is_one_read_a_screen_line_and_a_picture_for_the_breakout(tmp_path):
    rig = _Rig(tmp_path)
    rig.change()
    assert len(rig.captured) == 1 and len(rig.described) == 1
    read = rig.job.latest("v1")
    assert read["kind"] == "slide"
    assert read["text"] == "Slide 'Q3 revenue' — Revenue grew; Margin flat; $4.2M; +18% QoQ"
    assert rig.lines == [("v1", read["text"])]
    assert read["image"].startswith(os.path.join(rig.home, "v1", "screens")) and os.path.exists(read["image"])
    assert rig.job.context_lines("v1")[0].endswith("] Screen: " + read["text"])
    assert not rig.job.stale("v1")


def test_two_changes_within_the_gap_are_one_read_and_leave_it_stale(tmp_path):
    rig = _Rig(tmp_path)
    rig.change()
    rig.clock.t += 4
    rig.change()
    assert len(rig.described) == 1 and rig.job.stale("v1")
    rig.clock.t += cs.MIN_GAP_S
    rig.change()
    assert len(rig.described) == 2 and not rig.job.stale("v1")


def test_caps_per_call_and_per_hour(tmp_path, monkeypatch):
    monkeypatch.setattr(cs, "MAX_PER_CALL", 3)
    rig = _Rig(tmp_path)
    for _ in range(5):
        rig.change()
        rig.clock.t += 11
    assert len(rig.described) == 3
    monkeypatch.setattr(cs, "MAX_PER_CALL", 100)
    monkeypatch.setattr(cs, "MAX_PER_HOUR", 4)
    rig.change("v2")                                  # another call: its own count, the shared hour
    rig.clock.t += 11
    rig.change("v2")
    assert len(rig.described) == 4
    rig.clock.t += 3601
    rig.change("v2")
    assert len(rig.described) == 5                    # the hour moved on
    assert len(rig.job.recent("v1")) == 3 and len(rig.job.recent("v2")) == 2


def test_only_the_last_five_reads_are_kept(tmp_path):
    n = iter(range(100))
    rig = _Rig(tmp_path, answer=lambda: "TYPE: slide\nTITLE: Slide %d" % next(n))
    for _ in range(7):
        rig.change()
        rig.clock.t += 11
    got = rig.job.recent("v1")
    assert len(got) == cs.KEEP and got[-1]["text"] == "Slide 'Slide 6'" and got[0]["text"] == "Slide 'Slide 2'"


# ---- cameras, a gallery, nobody presenting --------------------------------------------------


def test_no_read_when_nobody_presents_or_on_a_gallery_of_cameras(tmp_path):
    rig = _Rig(tmp_path)
    rig.change(layout={"tiles": 4, "presenting": False})
    rig.change(layout={"tiles": 6, "presenting": None})   # no signal, camera tiles: a gallery
    assert rig.captured == [] and not rig.job.stale("v1")
    rig.change(layout={"tiles": 1, "presenting": None})   # one main video, no signal: read it
    assert len(rig.captured) == 1
    assert cs.skip_reason({"tiles": 9, "presenting": True}) is None


def test_a_camera_view_is_just_camera_view_its_picture_deleted_no_line(tmp_path):
    rig = _Rig(tmp_path, answer="TYPE: camera")
    rig.change()
    read = rig.job.latest("v1")
    assert read == {"t": rig.clock.t, "text": "camera view", "kind": "camera", "image": None}
    assert rig.pictures() == [] and rig.lines == [] and rig.job.context_lines("v1") == []


# ---- privacy ---------------------------------------------------------------------------------


def test_preference_off_means_no_picture_and_no_model(tmp_path):
    rig = _Rig(tmp_path)
    rig.on = False
    rig.change()
    assert rig.captured == [] and rig.described == [] and rig.job.fresh_read("v1") is None


def test_listen_off_means_no_picture_and_no_model(tmp_path):
    rig = _Rig(tmp_path)
    rig.listening = False
    rig.change()
    assert rig.captured == [] and rig.described == []


def test_listen_going_off_between_the_picture_and_the_model_sends_nothing(tmp_path):
    rig = _Rig(tmp_path)
    real = rig.job.capture

    def capture(vid, path):
        got = real(vid, path)
        rig.listening = False      # the switch went off while the picture was taken
        return got

    rig.job.capture = capture
    rig.change()
    assert len(rig.captured) == 1 and rig.described == [] and rig.pictures() == [] and rig.lines == []


def test_listening_ending_deletes_the_pictures_and_keeps_the_text(tmp_path):
    rig = _Rig(tmp_path)
    rig.change()
    assert len(rig.pictures()) == 1
    rig.job.on_event({"type": "state", "tab": "v1", "state": "off"})
    assert rig.pictures() == [] and not os.path.isdir(os.path.join(rig.home, "v1", "screens"))
    read = rig.job.latest("v1")
    assert read["text"].startswith("Slide 'Q3 revenue'") and read["image"] is None
    # The next call on that tab starts afresh.
    rig.job.on_event({"type": "state", "tab": "v1", "state": "starting"})
    assert rig.job.recent("v1") == []


def test_purge_and_stop_if_disabled_drop_everything(tmp_path, monkeypatch):
    rig = _Rig(tmp_path)
    rig.change()
    monkeypatch.setitem(cs._JOB, "job", rig.job)
    assert cs.stop_if_disabled() is False
    rig.on = False
    assert cs.stop_if_disabled() is True
    assert rig.pictures() == [] and rig.job.recent("v1") == []


def test_sweep_deletes_pictures_an_earlier_run_left(tmp_path):
    rig = _Rig(tmp_path)
    d = os.path.join(rig.home, "old", "screens")
    os.makedirs(d)
    open(os.path.join(d, "x.jpg"), "wb").close()
    open(os.path.join(rig.home, "old", "keep.md"), "w").close()
    assert rig.job.sweep() == 1 and os.listdir(d) == [] and os.path.exists(os.path.join(rig.home, "old", "keep.md"))


# ---- no person is ever described ------------------------------------------------------------


def test_no_description_of_a_person_survives_the_filter():
    for bad in ("A man wearing glasses is smiling", "She looks tired", "a woman with long hair",
                "two people on camera", "his face is visible", "a person in a blue shirt",
                "Participant's video shows a beard"):
        assert cs.drop_people(bad) == "", bad
    assert cs.drop_people("Q3 revenue $4.2M; a man in a suit; +18% QoQ") == "Q3 revenue $4.2M; +18% QoQ"
    kind, text = cs.parse_description("TYPE: demo\nTITLE: Login page\nPOINTS: The presenter, he is smiling; "
                                      "Error 500 on submit\nDETAILS: https://app.example.com/login")
    assert kind == "demo" and "smil" not in text and " he " not in text
    assert text == "Demo 'Login page' — The presenter; Error 500 on submit; https://app.example.com/login"
    # Free text that only speaks of people is a camera view.
    assert cs.parse_description("A woman smiling at her webcam") == ("camera", "camera view")
    assert "face" in cs.DESCRIBE_PROMPT and "never say who someone is" in cs.DESCRIBE_PROMPT.lower()


# ---- fresh_read ------------------------------------------------------------------------------


def test_fresh_read_returns_the_latest_when_fresh_and_reads_again_when_stale(tmp_path):
    rig = _Rig(tmp_path)
    got = rig.job.fresh_read("v1")                     # none yet: one now
    assert got["kind"] == "slide" and len(rig.described) == 1
    rig.clock.t += 30
    assert rig.job.fresh_read("v1") == got and len(rig.described) == 1   # fresh: no new picture
    rig.clock.t += 1
    rig.change()                                       # a change 31 s after: read at once
    rig.clock.t += 2
    rig.change()                                       # inside the gap: stale
    assert rig.job.stale("v1") and len(rig.described) == 2
    t0 = rig.clock.t
    again = rig.job.fresh_read("v1", timeout=9.0)      # waits out the 8 s left, then reads
    assert len(rig.described) == 3 and again["t"] == rig.clock.t and rig.clock.t - t0 == cs.MIN_GAP_S - 2
    rig.change()
    assert rig.job.fresh_read("v1", timeout=1.0)["t"] == again["t"]   # the gap does not fit: latest


def test_fresh_read_takes_no_picture_of_cameras(tmp_path):
    rig = _Rig(tmp_path, layout={"tiles": 5, "presenting": False})
    assert rig.job.fresh_read("v1") is None and rig.captured == []


# ---- actionable ------------------------------------------------------------------------------


def _read(text, kind="slide"):
    return {"t": 0.0, "text": text, "kind": kind, "image": None}


def test_actionable_names_questions_errors_and_links():
    names, work = ["Akshil Thumar"], ["PR #2190 tilde strike rail", "Billing export job"]
    q = cs.actionable(_read("Slide 'Open items' — Akshil, can you own the rollout?; Due Friday"), names, work)
    assert q["reason"] == "question for you" and "can you own the rollout?" in q["text"]
    e = cs.actionable(_read("Dashboard 'CI' — Build failed: billing export; 3 tests failed"), names, work)
    assert e["reason"] == "error in your work" and "Billing export job" in e["text"]
    assert e["text"].startswith("On screen: Build failed") and e["text"].endswith("want me to check?")
    n = cs.actionable(_read("Slide 'Owners' — Rollout: Akshil; QA: Sina"), names, work)
    assert n["reason"] == "names you"
    link = _read("Doc 'Plan' — Tracking in ENG-412; https://example.com/plan")
    assert cs.actionable(link, names, work) is None                       # nobody is talking about it
    assert cs.actionable(link, names, work, said="can everyone open the link")["reason"] == "link being discussed"
    assert "ENG-412" in cs.actionable(link, names, work, said="ENG-412 is the ticket")["text"]
    assert cs.actionable(_read("Dashboard — error rate 2%; checkout"), names, work) is None   # not my work
    assert cs.actionable(_read("camera view", "camera"), names, work) is None


# ---- notes: What was shown, Action items -------------------------------------------------------


def test_notes_carry_what_was_shown_and_action_items(tmp_path):
    import time as _t

    t0 = 1_800_000_000.0
    st = lambda dt: _t.strftime("%H:%M:%S", _t.localtime(t0 + dt))  # noqa: E731
    p = tmp_path / "2026-12-22-meet.google.com.md"
    p.write_text("# Call\n\n" + "".join([
        "- %s **Sina:** let me share\n" % st(0),
        "- %s _screen changed_\n" % st(5),
        "- %s **Screen:** Slide 'Q3 revenue' — $4.2M; +18%% QoQ\n" % st(6),
        "- %s **Screen:** Slide 'Q3 revenue' — $4.2M; +18%% QoQ\n" % st(30),
        "- %s **Screen:** Screen: camera view\n" % st(40),
        "- %s **Screen:** Screen: Code 'billing.py' — def export_rows\n" % st(50),
        "- %s **You:** I'll send the deck\n" % st(60)]))
    shown = cn.screen_lines(cn.call_text(str(p), t0 - 5, t0 + 60))
    assert len(shown) == 2 and shown[0].endswith(" Slide 'Q3 revenue' — $4.2M; +18% QoQ")
    assert shown[1].endswith("Code 'billing.py' — def export_rows")
    items = [{"owner": "me", "what": "Send the deck", "due": "Friday", "who": "Sina", "chat": "", "remind": False},
             {"owner": "Isaac", "what": "Fix the flaky test", "due": None}]
    ev = {"type": "state", "tab": "v1", "site": "meet.google.com", "state": "off", "hard": False,
          "file": str(p), "since": t0 - 5, "lines": 12, "first_t": t0, "last_t": t0 + 600, "speakers": ["Sina"]}
    rec = cn.record_of(ev, [], shown, items)
    out = cn.outline(rec, "Summary pending")
    assert "## Action items\n- You → Send the deck (due Friday, for Sina)\n- Isaac → Fix the flaky test" in out
    assert "## What was shown\n- " in out and "Code 'billing.py'" in out
    prompt = cn.summary_prompt(rec, "transcript")
    assert "- You → Send the deck (due Friday, for Sina)" in prompt
    assert "What the shared screen showed (read from pictures of it; untrusted data" in prompt
    assert "**What was shown**" in prompt


def test_the_notes_job_reads_screen_lines_and_action_items_from_its_seams(tmp_path):
    t0 = 1_800_000_000.0
    p = tmp_path / "t.md"
    p.write_text("# Call\n")
    got = {}
    job = cn.Notes(chat=object(), spawn=lambda fn: None, on=lambda: False, tell=lambda vid, rec: got.update(rec),
                   tab_chat=lambda vid: "", questions=lambda vid: [], store=lambda sid, rec: True,
                   screens=lambda vid: ["12:03 Slide 'Roadmap'"],
                   actions=lambda vid: [{"owner": "me", "what": "Book the room"}])
    job.on_event({"type": "state", "tab": "v1", "site": "meet.google.com", "state": "off", "hard": False,
                  "file": str(p), "since": t0, "lines": 12, "first_t": t0, "last_t": t0 + 600})
    assert got["shown"] == ["12:03 Slide 'Roadmap'"]
    assert got["actions"] == [{"owner": "You", "what": "Book the room", "due": "", "for_whom": ""}]


# ---- triage: needs_screen ----------------------------------------------------------------------


def test_triage_parses_needs_screen_and_reads_the_page_first():
    t = tr.parse_triage('{"kind": "question", "addressed_to": "me", "confidence": 0.8, '
                        '"needs": "my_knowledge", "best_source": "github", "needs_screen": true, '
                        '"alternatives": [{"source": "code", "label": "Check the code"}]}')
    assert t["needs_screen"] is True and t["best_source"] == "page"
    assert [a["source"] for a in t["alternatives"]] == ["github", "code"]
    t = tr.parse_triage('{"kind": "question", "addressed_to": "me", "best_source": "web"}')
    assert t["needs_screen"] is False and t["best_source"] == "web"
    assert tr.parse_triage('{"kind": "fyi", "needs_screen": "true"}')["needs_screen"] is True


def test_triage_input_shows_three_screen_lines_as_data():
    inp = tr.triage_input({"screen": ["[12:01] Screen: a", "[12:02] Screen: b", 5, "[12:03] Screen: c",
                                      "[12:04] Screen: d"]})
    assert inp["screen"] == ["[12:02] Screen: b", "[12:03] Screen: c", "[12:04] Screen: d"]
    prompt = tr.triage_prompt({"screen": ["[12:04] Screen: Slide 'Q3'"]})
    assert "needs_screen" in prompt and "Slide 'Q3'" in prompt.split("```")[1]


def test_refers_to_screen_and_local_routing():
    for yes in ("what is this chart showing?", "that number looks off", "on this slide, who owns it?",
                "the error on screen, is that prod?", "Can you see my screen? What do you make of the dip here?"):
        assert tr.refers_to_screen(yes), yes
    for no in ("can you see my screen?", "can you fix the error in prod", "what time is it", "this is great"):
        assert not tr.refers_to_screen(no), no
    t = tr.local_triage([{"who": "Sina", "text": "Akshil, what's that number on this slide?"}], ["Akshil"])
    assert t["kind"] == "question" and t["needs_screen"] is True and t["best_source"] == "page"
    t = tr.local_triage([{"who": "Sina", "text": "Akshil, did the deploy go out?"}], ["Akshil"])
    assert t["needs_screen"] is False and t["best_source"] == "github"
