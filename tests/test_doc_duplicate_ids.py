"""SPEC.md section-number collisions merge silently - catch them in CI instead.

SPEC.md is hand-numbered (`## N. Title`). Two branches independently adding the
next section pick the same number, and a merge that touches disjoint lines
produces no conflict marker. This happened twice. DECISIONS.md's own numbering
is checked in tests/test_decisions.py.
"""
import re
from collections import Counter
from pathlib import Path

_ROOT = Path(__file__).resolve().parent.parent
_SPEC = _ROOT / "SPEC.md"

_SECTION_HEADING_RE = re.compile(r"(?m)^## (\S+)\.\s")

def test_no_duplicate_spec_section_numbers():
    ids = _SECTION_HEADING_RE.findall(_SPEC.read_text(encoding="utf-8"))
    dupes = {sid: n for sid, n in Counter(ids).items() if n > 1}
    assert not dupes, (
        f"SPEC.md has '## N.' section headings reused by more than one section: "
        f"{dupes}. Two sections auto-merged onto the same number with no "
        "conflict marker to catch it - give the newer one the next unused "
        "number and fix any cross-references to it."
    )
