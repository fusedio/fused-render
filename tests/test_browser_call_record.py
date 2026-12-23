"""The ended call kept with the tab's chat (D1792/D1794, SPEC BT-35): the
store (paths and facts only), the chat's app-written line with clickable
Transcript / Notes links for every case, the local outline when no model
summary is there, its place in the history, and `calls_list`.

Files in tmp_path only; no server, no chat."""
import json
import os
import time

import pytest

from fused_render import browser_call_record as rec_mod


def _transcript(folder, name="2026-12-22-meet.google.com.md", lines=None):
    os.makedirs(folder, exist_ok=True)
    p = os.path.join(folder, name)
    t0 = 1_800_000_000.0
    lines = lines or [("Sina", "Hello all"), ("You", "Hi"), ("Sina", "When does it launch?"),
                      ("You", "Friday works for the launch")]
    body = "# Call on meet.google.com\n\n" + "".join(
        "- %s **%s:** %s\n" % (time.strftime("%H:%M:%S", time.localtime(t0 + i * 10)), w, t)
        for i, (w, t) in enumerate(lines))
    with open(p, "w", encoding="utf-8") as fh:
        fh.write(body)
    return p


def _rec(file, state="saved", notes=None, **kw):
    t0 = 1_800_000_000.0
    base = {"id": (notes or file[:-3] + "-notes.md"), "site": "meet.google.com", "file": file,
            "notes": notes if notes is not None else file[:-3] + "-notes.md", "started": t0 - 5,
            "ended": t0 + 125, "first_t": t0, "last_t": t0 + 30, "people": ["Sina"], "reason": "off",
            "state": state, "questions": [{"who": "Sina", "question": "When does it launch?"}]}
    base.update(kw)
    return base


# ---- the store ---------------------------------------------------------------------------


def test_the_store_keeps_paths_and_facts_per_chat_and_bumps_its_revision(tmp_path):
    store = str(tmp_path / ".calls-ended.json")
    f = _transcript(str(tmp_path / "Personal" / "calls"))
    assert rec_mod.put("s1", _rec(f, "summarising"), store)
    assert rec_mod.put("s1", _rec(f, "saved"), store)          # the same call again: replaced
    calls, rev = rec_mod.for_session("s1", store)
    assert len(calls) == 1 and calls[0]["state"] == "saved" and rev == 2
    raw = open(store).read()
    # Never transcript text: the questions are a count, not words.
    assert "When does it launch" not in raw and json.loads(raw)["sessions"]["s1"]["calls"][0]["questions"] == 1
    assert rec_mod.for_session("nope", store) == ([], 0)
    assert not rec_mod.put("bad id!", _rec(f), store) and not rec_mod.put("s2", _rec(""), store)


# ---- the chat's line ---------------------------------------------------------------------


def test_the_line_links_the_files_with_absolute_paths_never_backticks(tmp_path):
    f = _transcript(str(tmp_path / "Work Profile" / "calls"))
    line = rec_mod.line(_rec(f, "saved"))
    assert line.startswith("Call on meet.google.com · 2 min · [Transcript](")
    href = line.split("[Transcript](")[1].split(")")[0]
    assert href.startswith("/") and "%20" in href and " " not in href and "`" not in line
    assert "[Notes](" in line and "\n" not in line                    # saved: one line, the summary follows


@pytest.mark.usefixtures("browser_switch_on")
def test_every_state_still_has_the_line_and_the_short_or_failed_ones_an_outline(tmp_path):
    f = _transcript(str(tmp_path / "P" / "calls"))
    short = rec_mod.line(_rec(f, "short", notes=""))
    assert "[Transcript](" in short and "[Notes](" not in short and "Too short to summarise" in short
    assert "- " in short and "Sina" in short and "Last words: “Friday works for the launch”" in short
    assert "Asked: Sina: When does it launch?" in short
    failed = rec_mod.line(_rec(f, "pending"))
    assert "[Notes](" in failed and "Summary pending" in failed and "Last words" in failed
    assert "Writing notes…" in rec_mod.line(_rec(f, "summarising"))
    off = rec_mod.line(_rec(f, "off", notes=""))
    # A preference went off: facts only, no words from the call.
    assert "listening was turned off" in off and "Last words" not in off and "Asked" not in off
    assert "meeting notes are off" in rec_mod.line(_rec(f, "notes-off", notes=""))
    assert rec_mod.span_text(20) == "20 s" and rec_mod.span_text(3700) == "1 h 02 min"


def test_the_line_sits_before_the_first_turn_after_the_call(tmp_path):
    f = _transcript(str(tmp_path / "P" / "calls"))
    r = _rec(f, "summarising")
    turns = [{"role": "user", "text": "before", "ts": r["ended"] - 50},
             {"role": "assistant", "text": "ok", "at": r["ended"] - 40},
             {"role": "user", "text": "[From the call] The call…", "ts": r["ended"] + 2},
             {"role": "assistant", "text": "notes", "at": r["ended"] + 3}]
    out = rec_mod.merge(turns, [r])
    assert [t["role"] for t in out] == ["user", "assistant", "call", "user", "assistant"]
    assert out[2]["uuid"] == "call:" + r["id"] and out[2]["at"] == r["ended"]
    # No turn after it yet: at the end.
    assert rec_mod.merge(turns[:2], [r])[-1]["role"] == "call"


def test_history_lines_reads_the_store_and_a_broken_store_changes_nothing(tmp_path, monkeypatch):
    store = str(tmp_path / ".calls-ended.json")
    f = _transcript(str(tmp_path / "P" / "calls"))
    rec_mod.put("s1", _rec(f), store)
    monkeypatch.setattr(rec_mod, "store_path", lambda: store)
    turns, rev = rec_mod.history_lines("s1", [])
    assert rev == 1 and turns[0]["role"] == "call"
    open(store, "w").write("{not json")
    assert rec_mod.history_lines("s1", [{"role": "user", "text": "x"}]) == ([{"role": "user", "text": "x"}], 0)


# ---- calls_list ----------------------------------------------------------------------------


def test_calls_list_spans_profiles_marks_the_live_one_and_never_carries_text(tmp_path):
    bdir = str(tmp_path / "browser")
    a = _transcript(os.path.join(bdir, "Personal", "calls"))
    b = _transcript(os.path.join(bdir, "Work", "calls"), "2026-12-21-zoom.us.md")
    with open(b[:-3] + "-notes.md", "w") as fh:
        fh.write("Transcript: [x](x) · zoom.us\n\n# Weekly sync, 21 Dec\n\n**Summary**\n- secret plan\n")
    rec_mod.put("s1", _rec(a, people=["Sina"]), os.path.join(bdir, rec_mod.STORE_NAME))
    got = rec_mod.list_calls(10, "", browser_dir=bdir, live=[{"file": b, "tab": "v2", "chat": "s2"}])
    by = {c["profile"]: c for c in got["calls"]}
    assert set(by) == {"Personal", "Work"} and got["total"] == 2
    assert by["Personal"]["people"] == ["Sina"] and by["Personal"]["chat"] == "s1" and not by["Personal"]["live"]
    assert by["Work"]["live"] and by["Work"]["live_tab"] == "v2" and by["Work"]["chat"] == "s2"
    assert by["Work"]["title"] == "Weekly sync, 21 Dec" and by["Work"]["notes"] == [b[:-3] + "-notes.md"]
    blob = json.dumps(got)
    assert "Hello all" not in blob and "Friday" not in blob and "secret plan" not in blob
    assert [c["profile"] for c in rec_mod.list_calls(10, "zoom", browser_dir=bdir)["calls"]] == ["Work"]
    assert len(rec_mod.list_calls(1, "", browser_dir=bdir)["calls"]) == 1


def test_calls_list_only_lists_files_inside_a_profiles_calls_folder(tmp_path):
    bdir = tmp_path / "browser"
    outside = tmp_path / "outside"
    _transcript(str(outside))
    (bdir / "Evil").mkdir(parents=True)
    os.symlink(str(outside), str(bdir / "Evil" / "calls"))               # a calls folder pointing out
    (bdir / "P" / "calls").mkdir(parents=True)
    os.symlink(str(outside / "2026-12-22-meet.google.com.md"), str(bdir / "P" / "calls" / "2026-12-20-x.md"))
    _transcript(str(bdir / "P" / "notcalls"))
    assert rec_mod.list_calls(10, "", browser_dir=str(bdir))["calls"] == []
    assert rec_mod.list_calls(10, "", browser_dir=str(tmp_path / "missing"))["calls"] == []


@pytest.mark.usefixtures("browser_switch_on")
def test_the_call_end_line_offers_the_calls_breakouts_and_the_things_agreed(tmp_path):
    """D1800: "3 questions answered · Open" opens the breakouts (ids and
    folders only); "2 things you agreed to" links the notes."""
    from fused_render import browser_call_record as cr

    store = str(tmp_path / "calls.json")
    rec = {"id": "/w/calls/2026-12-22 meet-notes.md", "site": "meet.google.com", "file": "/w/calls/t.md",
           "notes": "/w/calls/2026-12-22 meet-notes.md", "started": 1000.0, "ended": 1600.0, "state": "saved",
           "answered": 3, "todo": 2,
           "breakouts": [{"session": "11111111-2222-3333-4444-555555555555", "file": "/h/call-breakouts/v1"},
                         {"session": "../bad", "file": "/x"}]}
    assert cr.put("chat-1", rec, path=store)
    (row,), _rev = cr.for_session("chat-1", path=store)
    assert row["breakouts"] == [{"session": "11111111-2222-3333-4444-555555555555", "file": "/h/call-breakouts/v1"}]
    text = cr.head(row)
    assert "3 questions answered \u00b7 [Open](fused:call-breakouts/%2Fw%2Fcalls%2F2026-12-22%20meet-notes.md)" in text
    assert "2 things you agreed to" in text
    assert cr.breakouts_of(rec["id"], path=store) == row["breakouts"] and cr.breakouts_of("nope", path=store) == []


def test_the_outline_stops_at_the_calls_end(tmp_path):
    lines = [("Sina", "Hello all"), ("You", "Bye now"), ("Bo", "Next call here?")]
    f = _transcript(str(tmp_path / "P" / "calls"), lines=lines)
    # This call ended right after its second line; the third is a later call's.
    out = rec_mod.line(_rec(f, "short", notes="", last_t=1_800_000_010.0, ended=1_800_000_011.0))
    assert "Last words: “Bye now”" in out and "Next call" not in out


def test_calls_list_title_comes_from_the_shown_calls_notes(tmp_path):
    bdir = str(tmp_path / "browser")
    f = _transcript(os.path.join(bdir, "P", "calls"))
    first, second = f[:-3] + "-notes.md", f[:-3] + "-notes-1430.md"
    with open(first, "w") as fh:
        fh.write("Transcript: [x](x)\n\n# Morning standup\n")
    with open(second, "w") as fh:
        fh.write("Transcript: [x](x)\n\n# Afternoon review\n")
    store = os.path.join(bdir, rec_mod.STORE_NAME)
    rec_mod.put("s1", _rec(f, notes=first, id="a"), store)
    rec_mod.put("s1", _rec(f, notes=second, id="b", started=1_800_003_600.0, ended=1_800_004_000.0), store)
    got = rec_mod.list_calls(10, "", browser_dir=bdir)["calls"][0]
    assert got["title"] == "Afternoon review" and got["calls_that_day"] == 2
