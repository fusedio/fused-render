"""Source-contract tests for the annotate template's anchor strategies (§17).

The template picks a strategy per framed view — code-editor views anchor on a
LINE NUMBER, everything else on element paths and quoted text — and picking the
wrong one is silent: the gesture handlers `preventDefault()` first and bail on an
unresolvable anchor, so a mis-detected view swallows every click and drops every
selection with no error anywhere. That is exactly what happened to the markdown
notes view, a CodeMirror editor whose lineNumbers gutter is present but
**hidden**, so these pin the detection rule and the container rule that keep it
working.

It also covers what is left of the **Send to Claude** leg (§17). The handoff
itself is gone — both halves, see the note further down where their tests used
to be — and `annotate` is bound to no registry key. What stays is the `sent`
stamp a stored review may still carry: how its card reads, and how the URL
budget evicts it. That pins annotate's own source, which still holds the review
model worth keeping.

The comment store those tests also covered is gone outright (D359): comments
live in the URL and nowhere else, so annotate.py's behavioural tests are the
revert ones next door (tests/test_annotate_revert.py).
"""
import json
import os
import re
import shutil
import subprocess

import pytest

TEMPLATE = os.path.join(
    os.path.dirname(__file__), "..", "fused_render", "templates", "annotate",
    "template.html")
@pytest.fixture(scope="module")
def source():
    with open(TEMPLATE, encoding="utf-8") as handle:
        return handle.read()


def _block(src, start, end):
    """The shipping source from `start` up to and including `end`, verbatim."""
    i = src.index(start)
    j = src.index(end, i) + len(end)
    return src[i:j]


def _card_opacity(src, classes, reverse_order=False):
    """Resolve the real CSS cascade for a card carrying `classes`.

    Class-chain rules only (`.card.resolved` …), which is all the card styling
    is. Winner = highest specificity (class count), then declaration order —
    `reverse_order` flips that tie-break to prove a result does NOT depend on it.
    """
    style = src[src.index("<style>"):src.index("</style>")]
    style = re.sub(r"/\*.*?\*/", "", style, flags=re.S)
    best = None
    for order, m in enumerate(re.finditer(r"([^{}]+)\{([^{}]*)\}", style)):
        sel = m.group(1).strip()
        hit = re.search(r"(?:^|;)\s*opacity\s*:\s*([0-9.]+)", m.group(2))
        if not hit or not re.fullmatch(r"(?:\.[A-Za-z0-9_-]+)+", sel):
            continue
        need = set(sel.split(".")[1:])
        if not need <= set(classes):
            continue
        key = (len(need), -order if reverse_order else order)
        if best is None or key > best[0]:
            best = (key, float(hit.group(1)))
    return None if best is None else best[1]


def _node(script, tmp_path):
    node = shutil.which("node")
    if not node:  # pragma: no cover - node is preinstalled on the CI runners
        pytest.skip("node is required to drive the template's own JS")
    harness = tmp_path / "harness.mjs"
    harness.write_text(script, encoding="utf-8")
    out = subprocess.run([node, str(harness)], capture_output=True, text=True)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def test_the_line_strategy_needs_a_gutter_that_is_actually_laid_out(source):
    # `.cm-editor` alone was the probe, and the markdown notes view matched it:
    # cmVisibleLines() was then always empty, so clicks were swallowed by the
    # `!hit` bail after preventDefault, selections dropped, and stored comments
    # never painted. Testing for `.cm-lineNumbers` is NOT enough either — that
    # view ships basicSetup, so the gutter element EXISTS; it is `display:none`
    # (prose, MD-18a), which is exactly why cmVisibleLines pairs only gutter
    # elements with real height. The probe has to make the same measurement, or
    # it disagrees with the code that consumes it.
    body = source[source.index("const isCmDoc = (doc) => {"):]
    body = body[:body.index("\n    };")]
    assert '.cm-editor' in body
    assert '.cm-lineNumbers' in body
    assert "getBoundingClientRect().height > 0" in body
    # And the gutter query the strategy itself reads is the same one, filtered
    # the same way.
    assert '.cm-lineNumbers .cm-gutterElement' in source
    assert "gr.height > 0" in source


def test_a_quote_in_a_gutterless_editor_anchors_on_the_stable_content_element(
        source):
    # A gutterless editor falls through to element/quote anchors, where the
    # natural container is a `.cm-line` div — whose nth-of-type index shifts as
    # lines mount and unmount on scroll, so the path drifts onto another line.
    # `.cm-content` is structurally stable; the quote and its occurrence index do
    # the locating inside it.
    body = source[source.index('doc.addEventListener("mouseup"'):]
    body = body[:body.index('doc.addEventListener("click"')]
    assert 'cont.closest(".cm-content")' in body
    assert "if (content) cont = content;" in body


# --- a stored review's `sent` stamps (left by the removed handoff) ----------


def test_resolved_outranks_sent_on_a_card_that_is_both(source):
    # The two flags are independent, so a card can carry both. `.card.resolved`
    # and `.card.sent` are equal specificity, so the tie went to whichever was
    # written second — `.sent` was, so a RESOLVED card rendered at the weaker 0.8
    # and read as prominent as an open one. Resolved is the terminal state and
    # takes the stronger dim; the point of this test is that the precedence holds
    # on SPECIFICITY, so reordering the stylesheet cannot silently flip it.
    both = {"card", "resolved", "sent"}
    assert _card_opacity(source, {"card", "resolved"}) == 0.6
    assert _card_opacity(source, {"card", "sent"}) == 0.8
    assert _card_opacity(source, both) == 0.6
    # Same answer with the declaration-order tie-break inverted.
    assert _card_opacity(source, both, reverse_order=True) == 0.6
    # An open card is undimmed by any of these rules.
    assert _card_opacity(source, {"card"}) is None


def test_a_resolved_card_does_not_also_claim_to_be_sent(source):
    # One state, one signal: resolved is the terminal state (and owns the dim),
    # so the "sent ↗" chip would be a second, weaker one stacked on it. Reopen
    # clears `sent`, so the chip can never reappear stale on a reopened card.
    assert 'const sentTag = c.sent && !c.resolved ? chip("sent ↗") : "";' in source


def test_reopen_clears_sent(source):
    # A reopened comment is an open one again: it loses the stamp, and with it
    # its place in the budget's sent tier.
    body = _block(source, "card.querySelector('[data-a=\"resolve\"]').onclick",
                  "save(comments);")
    assert "c.resolved = !c.resolved;" in body
    assert "if (!c.resolved) delete c.sent;" in body


def test_a_sent_card_says_so(source):
    assert 'chip("sent ↗")' in source
    assert '(c.sent ? " sent" : "")' in source
    assert ".card.sent {" in source


# --- URL budget eviction order ---------------------------------------------


def test_eviction_drops_resolved_before_sent_and_never_an_open_comment(
        source, tmp_path):
    fn = _block(source, "function evictTarget(arr) {", "\n    }")
    pool = json.dumps([
        {"id": "open-oldest", "createdAt": 1},
        {"id": "sent-old", "createdAt": 2, "sent": 1},
        {"id": "resolved-new", "createdAt": 9, "resolved": True},
        {"id": "sent-new", "createdAt": 10, "sent": 1},
        {"id": "resolved-old", "createdAt": 3, "resolved": True},
    ])
    # Drain the pool the way save() does and record the eviction order.
    got = _node(
        fn.strip() + "\nlet arr = " + pool + ";\nconst order = [];\n"
        "for (;;) { const t = evictTarget(arr); if (!t) break;"
        " order.push(t.id); arr = arr.filter((c) => c.id !== t.id); }\n"
        "console.log(JSON.stringify({ order, left: arr.map((c) => c.id) }));\n",
        tmp_path)
    # Resolved tier first (oldest within it), then the sent tier — and the open,
    # unsent comment survives even though it is the oldest thing in the list.
    assert got["order"] == ["resolved-old", "resolved-new", "sent-old", "sent-new"]
    assert got["left"] == ["open-oldest"]


def test_the_budget_loop_uses_that_order_and_still_stops(source):
    body = _block(source, "function save(arr) {", "URL size limit")
    assert "const oldest = evictTarget(arr);" in body
    assert "if (!oldest) break;" in body  # an all-open list must not spin forever
    assert "resolved/sent" in body  # the bar note names both tiers now


# --- the return trip (annotate → claude → annotate) -------------------------
#
# GONE. Six tests lived here. They extracted HANDOFF_PARAMS,
# clearTopClaudeComments, returnToMode, composeAndSend, pollLoop, sendMessage and
# resumeRun from the deleted plain chat template's `template.html` and ran them
# under node — the
# RECEIVING half of the handoff, whose contract was annotate's. That template is
# deleted, so there is no shipping code left for them to execute. Deleted rather
# than retargeted at the surviving `claude` template: it never grew the receiving
# half either, and retargeting a test whose subject does not exist in the new
# module means writing an assertion against nothing.
#
# The SENDING half is gone too: annotate's "Send to Claude" rewrote the shell
# URL (`window.top.location`) to `_mode=claude` with the comments attached, a
# write no surface ever received. Pinned so it does not come back half-built.


def test_annotate_no_longer_hands_off_to_the_chat_by_url(source):
    assert 'id="toclaude"' not in source
    assert "window.top.location" not in source
    assert 'params.set("_mode"' not in source
    assert "claudeComments" not in source and "claudeReturn" not in source


# ---------------------------------------------------- the binding that is not

def test_annotate_is_bound_to_no_registry_key():
    """D235 deregistered `annotate` from every core key, including the universal
    `/` directory key — its tools live in the chat's own left pane now, and a
    second, staler way in was not worth keeping (PT-14's rejected list).

    Pinned as a test rather than left to the diff because re-linking it is a
    ONE-WORD edit to a JSON list, and the mode would open and render as a second
    way to annotate beside the chat's own.

    The template folder itself is deliberately NOT deleted (that is a separate
    call the owner has not made) and stays reachable by an explicit
    `/render?path=…/annotate/template.html`. This test is only about what the
    registry OFFERS.
    """
    with open(os.path.join("fused_render", "templates", "registry.json"),
              encoding="utf-8") as fh:
        registry = json.load(fh)
    bound = {key: names for key, names in registry.items()
             if isinstance(names, list) and "annotate" in names}
    assert bound == {}, bound
    # And no other value shape smuggles it in (a `null` binding disables a key,
    # CT-2 — it can never introduce a mode).
    assert all(isinstance(v, list) or v is None for v in registry.values())
