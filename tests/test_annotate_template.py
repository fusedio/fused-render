"""The annotate template's stored-review model: how a card's `resolved` /
`sent` stamps dim it (the real CSS cascade), how the URL budget evicts
comments (the template's own `evictTarget`, run under node), and that the mode
is bound to no registry key.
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
