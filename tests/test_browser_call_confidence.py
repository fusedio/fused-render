"""Confidence label, trailer parser and evidence capture (D1800)."""

import json

import pytest

from fused_render import browser_call_confidence as bc


def _use(i, name, **inp):
    return {
        "type": "assistant",
        "message": {"content": [{"type": "tool_use", "id": i, "name": name, "input": inp}]},
    }


def _res(i, content, is_error=False):
    return {
        "type": "user",
        "message": {
            "content": [
                {"type": "tool_result", "tool_use_id": i, "content": content, "is_error": is_error}
            ]
        },
    }


def ev_with(*pairs):
    """pairs: (tool name, input dict, result text)."""
    ev = bc.Evidence()
    for n, (name, inp, out) in enumerate(pairs):
        ev.feed(_use(f"t{n}", name, **inp))
        ev.feed(_res(f"t{n}", out))
    return ev


FILE_EV = ev_with(("Read", {"file_path": "/a/b.py"}, "def run(): pass  # 45% done"))
PR_EV = ev_with(("Bash", {"command": "gh pr list --author surya"}, "#123 Fix thing\n#124 Other"))
TRANSCRIPT_EV = ev_with(
    ("mcp__fused_render__browser_transcript", {}, "Surya: how many PRs?")
)
EMPTY = bc.Evidence()


def meta(conf, *sources):
    return {"confidence": conf, "why": "", "next_check": None, "sources": list(sources)}


def src(kind, ref="x", read=True):
    return {"kind": kind, "ref": ref, "read": read, "date": None}


FILE_SRC = src("file", "/a/b.py")
PR_SRC = src("pr", "#123")

# (meta, evidence, status, transcript_only, answer, expected)
CAP_TABLE = [
    (meta("solid", FILE_SRC), FILE_EV, "done", False, "It runs fine.", "solid"),
    (meta("solid", PR_SRC), PR_EV, "done", False, "Surya made #123.", "solid"),
    (meta("solid", FILE_SRC), FILE_EV, "done", False, "It is 45% done.", "solid"),
    (meta("solid", FILE_SRC), FILE_EV, "done", False, "It is 99% done.", "likely"),
    (meta("solid", PR_SRC), PR_EV, "done", False, "Surya made #999.", "likely"),
    (meta("solid", FILE_SRC), FILE_EV, "timeout", False, "It runs fine.", "research"),
    (meta("solid", FILE_SRC), FILE_EV, "partial", False, "It runs fine.", "research"),
    (meta("likely", FILE_SRC), FILE_EV, "cancelled", False, "It runs fine.", "research"),
    (meta("guess", FILE_SRC), FILE_EV, "timeout", False, "It runs.", "guess"),
    (meta("solid"), EMPTY, "done", False, "It runs fine.", "guess"),
    (meta("likely"), EMPTY, "done", False, "It runs fine.", "guess"),
    (meta("solid"), EMPTY, "done", True, "It runs fine.", "likely"),
    (meta("research"), EMPTY, "done", True, "It runs fine.", "research"),
    (meta("solid", src("transcript", "call")), TRANSCRIPT_EV, "done", False, "Yes.", "likely"),
    (meta("solid", src("file", "/a/b.py")), TRANSCRIPT_EV, "done", False, "Yes.", "likely"),
    (meta("likely", FILE_SRC), FILE_EV, "done", False, "It runs.", "likely"),
    (meta("research", FILE_SRC), FILE_EV, "done", False, "It runs.", "research"),
    (meta("guess", FILE_SRC), FILE_EV, "done", False, "It runs.", "guess"),
    (None, FILE_EV, "done", False, "It runs.", "likely"),
    (None, EMPTY, "done", False, "It runs.", "guess"),
    (None, FILE_EV, "timeout", False, "It runs.", "research"),
    # the model says solid but listed no primary source it read
    (meta("solid", src("chat", "old chat")), FILE_EV, "done", False, "It runs.", "likely"),
]


@pytest.mark.parametrize("m,ev,status,t_only,answer,want", CAP_TABLE)
def test_capping_table(m, ev, status, t_only, answer, want):
    out = bc.label(m, ev, status=status, transcript_only=t_only, answer=answer)
    assert out["label"] == want
    assert out["why"]


def test_why_text_reasons():
    ok = bc.label(meta("solid", PR_SRC), PR_EV, status="done", answer="Surya made #123.")
    assert ok["why"] == "Read #123; figures match"
    assert bc.label(meta("solid"), EMPTY, status="done", answer="x")["why"] == "No source read"
    only = bc.label(meta("solid"), EMPTY, status="done", transcript_only=True, answer="x")
    assert only["why"] == "Only the call itself"
    assert (
        bc.label(meta("solid", FILE_SRC), FILE_EV, status="timeout", answer="x")["why"]
        == "Ran out of time"
    )


def test_source_read_flag_flipped_without_matching_tool():
    m = meta("likely", src("pr", "#9", True), src("file", "/a/b.py", True), src("web", "http://x"))
    out = bc.label(m, FILE_EV, status="done", answer="x")
    assert [s["read"] for s in out["sources"]] == [False, True, False]


def test_quick_label():
    assert bc.quick_label(True) == "likely"
    assert bc.quick_label(False) == "guess"


def test_only_an_app_computed_value_is_solid_a_models_computed_claim_keeps_the_lower_label():
    # D1802: the app's own clock / arithmetic / conversion earns "solid" with the "computed" source.
    assert bc.quick_label(True, computed_by_app=True) == bc.quick_label(False, computed_by_app=True) == "solid"
    assert bc.computed_source("Arithmetic") == {"kind": "computed", "ref": "Arithmetic", "read": True, "date": None}
    # A model that says it "computed" the value: never read, never primary, so never solid.
    m = bc.split_trailer('12 x 7 = 84\n```answer-meta\n{"confidence":"solid","why":"maths","sources":'
                         '[{"kind":"computed","ref":"calc","read":true}]}\n```')[1]
    assert m is not None and m["sources"][0]["kind"] == "computed"
    out = bc.label(m, FILE_EV, status="done", answer="12 x 7 = 84")
    assert out["label"] == "likely" and out["sources"][0]["read"] is False
    assert bc.label(m, EMPTY, status="done", answer="12 x 7 = 84")["label"] == "guess"


# ---------------------------------------------------------------- trailer

META_JSON = json.dumps(
    {
        "sources": [{"kind": "pr", "ref": "#123", "read": True, "date": "2026-12-01"}],
        "confidence": "solid",
        "why": "Read PR #123",
        "next_check": None,
    }
)


def test_trailer_complete():
    text = f"Surya made 12 PRs.\nSource: gh pr list\n\n```answer-meta\n{META_JSON}\n```\n"
    vis, m = bc.split_trailer(text)
    assert vis == "Surya made 12 PRs.\nSource: gh pr list"
    assert m["confidence"] == "solid"
    assert m["sources"][0]["date"] == "2026-12-01"
    assert m["next_check"] is None


def test_trailer_streaming_partial():
    assert bc.split_trailer("Answer.\n```answer-meta\n{\"sourc") == ("Answer.", None)
    assert bc.split_trailer("Answer.\n```answ") == ("Answer.", None)
    assert bc.split_trailer("Answer.\n```")[0] == "Answer."
    assert bc.split_trailer("Answer, no trailer.") == ("Answer, no trailer.", None)


def test_trailer_missing_language_tag():
    vis, m = bc.split_trailer(f"Yes.\n```\n{META_JSON}\n```")
    assert vis == "Yes." and m["confidence"] == "solid"
    # unrelated JSON fence stays visible
    text = 'Config:\n```\n{"a": 1}\n```'
    assert bc.split_trailer(text) == (text, None)


def test_trailer_bad_json():
    vis, m = bc.split_trailer("Yes.\n```answer-meta\n{not json}\n```")
    assert vis == "Yes." and m is None


@pytest.mark.parametrize(
    "patch",
    [
        {"confidence": "certain"},
        {"confidence": None},
        {"why": "w" * 121},
        {"sources": [{"kind": "tweet", "ref": "x", "read": True, "date": None}]},
        {"sources": [{"kind": "file", "ref": "r" * 201, "read": True, "date": None}]},
        {"sources": [{"kind": "file", "ref": "x", "read": "yes", "date": None}]},
        {"sources": [{"kind": "file", "ref": "x", "read": True, "date": None}] * 9},
    ],
)
def test_trailer_bad_values(patch):
    obj = json.loads(META_JSON) | patch
    vis, m = bc.split_trailer(f"Yes.\n```answer-meta\n{json.dumps(obj)}\n```")
    assert vis == "Yes." and m is None


def test_trailer_eight_sources_ok_and_bad_date_nulled():
    obj = json.loads(META_JSON)
    obj["sources"] = [{"kind": "file", "ref": "x", "read": True, "date": "soon"}] * 8
    _, m = bc.split_trailer(f"A\n```answer-meta\n{json.dumps(obj)}\n```")
    assert len(m["sources"]) == 8 and m["sources"][0]["date"] is None


def test_instructions_mention_block():
    assert "answer-meta" in bc.TRAILER_INSTRUCTIONS
    assert "read=true" in bc.TRAILER_INSTRUCTIONS


# ------------------------------------------------------- literal evidence


def test_key_tokens():
    toks = bc.key_tokens(
        'Surya Patel opened 1,234 lines, 3.5x, 45% via #123 on 2026-12-01 in '
        '"Rail Fix" see fused_render/app.py\nSource: whatever 9999'
    )
    for t in ("Surya Patel", "1,234", "3.5", "45%", "#123", "2026-12-01", "Rail Fix"):
        assert t in toks
    assert "fused_render/app.py" in toks
    assert "9999" not in toks
    assert len(toks) <= 8
    assert bc.key_tokens("Yes, it works.") == []
    assert len(bc.key_tokens(" ".join(str(n) for n in range(100, 130)))) == 8


def test_literal_evidence_checks():
    ev = ev_with(
        ("Bash", {"command": "gh pr list"}, "#123 by Surya Patel\n1234 lines changed, 45% merged")
    )
    assert ev.contains("surya patel") and ev.contains("#123")
    assert not ev.contains("#124")
    m = meta("solid", PR_SRC)
    ok = "Surya Patel has #123, 1,234 lines, 45%."
    assert bc.label(m, ev, status="done", answer=ok)["label"] == "solid"
    for bad in ("Surya Patel has #124.", "45% and 46%.", "Jane Doe made #123."):
        assert bc.label(m, ev, status="done", answer=bad)["label"] == "likely"


def test_hash_ref_matches_url_form():
    ev = ev_with(("WebFetch", {"url": "u"}, "see https://github.com/o/r/pull/123"))
    out = bc.label(meta("solid", src("web", "u")), ev, status="done", answer="It is #123.")
    assert out["label"] == "solid"


# --------------------------------------------------------------- Evidence


def test_evidence_feed_realistic_rows():
    ev = bc.Evidence()
    ev.feed({"type": "system", "subtype": "init"})
    ev.feed(_use("a", "Grep", pattern="x", path="/Users/me/.claude/projects/p/s.jsonl"))
    ev.feed(_res("a", [{"type": "text", "text": "line one"}, {"type": "text", "text": "Line Two"}]))
    ev.feed(_use("b", "Bash", command="gh issue view 5"))
    ev.feed(_res("b", "issue body"))
    ev.feed(_use("c", "mcp__fused_render__browser_read", tab=1))
    ev.feed(_res("c", "page text"))
    assert ev.read_any
    assert ev.kinds_read == {"file", "chat", "issue", "page"}
    assert ev.contains("LINE TWO") and ev.contains("issue body")
    assert [u["name"] for u in ev.tool_uses] == ["Grep", "Bash", "mcp__fused_render__browser_read"]


def test_evidence_error_results_ignored():
    ev = bc.Evidence()
    ev.feed(_use("a", "Read", file_path="/nope"))
    ev.feed(_res("a", "ENOENT secret", is_error=True))
    assert not ev.read_any and not ev.kinds_read and not ev.contains("secret")


def test_evidence_non_reading_tool_and_unknown_id_ignored():
    ev = bc.Evidence()
    ev.feed(_use("a", "Edit", file_path="/x"))
    ev.feed(_res("a", "edited"))
    ev.feed(_res("zzz", "orphan"))
    assert not ev.read_any and not ev.contains("orphan")


@pytest.mark.parametrize(
    "name,inp,kind",
    [
        ("Bash", {"command": "gh pr view 3"}, "pr"),
        ("Bash", {"command": "gh release list"}, "release"),
        ("Bash", {"command": "gh api repos/x"}, "git"),
        ("Bash", {"command": "git log -5"}, "git"),
        ("WebSearch", {"query": "q"}, "web"),
        ("mcp__fused_render__browser_transcript", {}, "transcript"),
    ],
)
def test_kinds_mapping(name, inp, kind):
    assert kind in ev_with((name, inp, "out")).kinds_read


def test_evidence_cap():
    ev = bc.Evidence()
    for i in range(5):
        ev.feed(_use(f"t{i}", "Read", file_path="f"))
        ev.feed(_res(f"t{i}", ("a" if i < 4 else "needle") * (100 * 1024)))
    assert ev.read_any
    assert not ev.contains("needle")


# ----------------------------------------------------------------- prefix


def test_prefix_and_idempotence():
    assert bc.spoken_prefix("guess") == "Guess: "
    assert bc.spoken_prefix("research") == "Not sure: "
    assert bc.spoken_prefix("solid") == bc.spoken_prefix("likely") == ""
    once = bc.with_prefix("It is 12.", "guess")
    assert once == "Guess: It is 12."
    assert bc.with_prefix(once, "guess") == once
    assert bc.with_prefix("Not sure: maybe", "research") == "Not sure: maybe"
    assert bc.with_prefix("Guess: x", "research") == "Guess: x"
    assert bc.with_prefix("Fine.", "solid") == "Fine."


def test_display():
    assert bc.DISPLAY == {
        "solid": "Solid",
        "likely": "Likely",
        "research": "Needs more research",
        "guess": "My guess",
    }
