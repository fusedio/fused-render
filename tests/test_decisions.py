"""DECISIONS.md stays a short, linked record of *why*, never a changelog again.

The log grew to 3.9 MB because nothing stopped an entry from carrying its whole
implementation, test list and review rounds. It was condensed on 2026-12-08 to one
Decision + Why per entry. These checks keep it that way and keep it reachable:

* every entry has the fixed shape and a Why, within a word budget;
* a `Supersedes`/`Amends` link names a real entry and the target carries the
  reverse `Superseded by`/`Amended by` line, so a reader who lands on an old
  entry is sent to the current rule instead of quoting a dead one;
* every `D<n>` cited in code resolves to an entry;
* a D-number is claimed by one entry (merges pick the same next number silently);
* a decision added after the condensation is cited by a comment in the code it
  protects. In the 2026-12 ablation (scripts/decision_eval) agents found a
  decision only when a grep for the code they were about to change reached it;
  a root note telling them to look did not change that. A `D<n>` beside the code
  is the path that works.
"""
import re
import subprocess
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DECISIONS = ROOT / "DECISIONS.md"

HEAD_RE = re.compile(r"^## (?:(D\d+): )?(.+) \((\d{4}-\d{2}-\d{2}|undated)\)$")
_ITEM = r"D\d+(?: \([^()]*\))?"  # a target, optionally qualified: "D230 (in part)"
REL_RE = re.compile(rf"^(Supersedes|Amends|Narrows|Extends|Reverts|Superseded by|Amended by) ({_ITEM}(?:, {_ITEM})*)\.$")
REVERSE = {"Supersedes": "Superseded by", "Reverts": "Superseded by", "Amends": "Amended by",
           "Narrows": "Amended by", "Extends": "Amended by"}
MAX_WORDS = 200
LAST_CONDENSED = 1606  # entries after this one must be cited in code  # the budget is 110; a handful of condensed legacy entries run longer

# D-numbers claimed by two unrelated decisions before any check existed, heavily
# cross-cited, so never renumbered. Only ever shrinks.
KNOWN_DUPLICATE_IDS = {
    "D72": 2, "D73": 2, "D78": 2, "D97": 2, "D98": 2, "D99": 2, "D100": 2, "D105": 2, "D110": 2, "D114": 2,
    "D116": 2, "D120": 2, "D133": 2, "D153": 2, "D154": 2, "D155": 2, "D156": 2, "D157": 2, "D158": 2, "D159":
    2, "D184": 2, "D185": 3, "D297": 2, "D888": 2, "D889": 2, "D890": 2, "D1413": 2, "D1414": 2, "D1415": 2,
}

# `D<n>` tokens in code that are not decision citations, or cite a number the log
# never defined. Only ever shrinks.
KNOWN_UNRESOLVED_CITATIONS = {"D949"}  # RepoUpdatesDock dismiss rule; never logged

# Lines whose `D<n>` belongs to another document's own numbering, e.g.
# "docs/OPENCODE_BACKEND.md D5", or is not a decision at all (hex, regex classes).
_FOREIGN = re.compile(r"[\w/-]+\.md\b|0x[0-9A-Fa-f]*D\d|\\D\d|[0-9A-F]{4,}D\d")
_CITE = re.compile(r"(?<![\w\\-])(D\d{1,4})\b")
_CODE_DIRS = ("fused_render", "frontend/src", "scripts", "tests", "ios", ".github")
_SKIP = re.compile(r"(^scripts/decision_eval/|\.min\.js|/vendor/|/static/vendor|\.(md|png|jpe?g|gif|webm|mp4|lock|svg|ico|woff2?|ttf|parquet|zip)$)")


def _entries():
    text = re.sub(r"(?ms)^```.*?^```", "", DECISIONS.read_text(encoding="utf-8"))  # the header's template
    blocks = re.split(r"(?m)^(?=## )", text)[1:]
    out = []
    for b in blocks:
        lines = b.rstrip("\n").split("\n")
        rels = []
        i = 1
        while i < len(lines) and REL_RE.match(lines[i]):
            rels.append(lines[i])
            i += 1
        out.append((lines[0], rels, "\n".join(lines[i:]).strip()))
    return out


def _id(head):
    m = HEAD_RE.match(head)
    return m.group(1) if m else None


def test_every_entry_has_the_shape_and_a_reason():
    bad = []
    for head, _rels, body in _entries():
        if not HEAD_RE.match(head):
            bad.append(f"heading: {head[:100]}")
            continue
        if "**Decision.**" not in body or "**Why.**" not in body:
            bad.append(f"needs a **Decision.** and a **Why.** bullet: {head[:100]}")
        words = len(body.split())
        if words > MAX_WORDS:
            bad.append(f"{words} words (max {MAX_WORDS}; aim for 110): {head[:100]}")
    assert not bad, "DECISIONS.md entries off the format in its header:\n" + "\n".join(bad[:40])


def test_links_resolve_and_point_both_ways():
    entries = _entries()
    ids = {_id(h) for h, _, _ in entries} - {None}
    links = {}
    for head, rels, _ in entries:
        me = _id(head)
        for r in rels:
            verb, targets = REL_RE.match(r).groups()
            for t in re.findall(r"(?:^|, )(D\d+)", targets):
                links.setdefault(me, set()).add((verb, t))
    problems = []
    for me, ls in links.items():
        for verb, t in ls:
            if t not in ids:
                problems.append(f"{me}: '{verb} {t}' names no entry")
            elif verb in REVERSE and me and not ({(REVERSE[verb], me), ("Superseded by", me)} & links.get(t, set())):
                problems.append(f"{t} needs the line '{REVERSE[verb]} {me}.' under its heading ({me} says '{verb} {t}')")
    assert not problems, "\n".join(problems[:40])


def test_no_new_duplicate_ids():
    counts = Counter(_id(h) for h, _, _ in _entries() if _id(h))
    over = {d: n for d, n in counts.items() if n > KNOWN_DUPLICATE_IDS.get(d, 1)}
    assert not over, (f"D-numbers claimed by more than one entry: {over}. Two branches took the same next "
                      "number; renumber the newer entry and its citations.")
    stale = {d: (n, counts.get(d, 0)) for d, n in KNOWN_DUPLICATE_IDS.items() if counts.get(d, 0) < n}
    assert not stale, f"KNOWN_DUPLICATE_IDS is stale (baseline, actual): {stale}; lower it."


def _cited_ids():
    files = subprocess.run(["git", "ls-files", *_CODE_DIRS], cwd=ROOT, capture_output=True, text=True,
                           check=True).stdout.split()
    cited = Counter()
    for f in files:
        if _SKIP.search(f) or f == "tests/test_decisions.py":
            continue
        try:
            text = (ROOT / f).read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        for line in text.splitlines():
            if len(line) > 400:  # minified or generated
                continue
            if _FOREIGN.search(line):
                continue
            for d in _CITE.findall(line):
                cited[d] += 1
    return cited


def test_every_decision_cited_in_code_exists():
    ids = {_id(h) for h, _, _ in _entries()}
    missing = sorted(set(_cited_ids()) - ids - KNOWN_UNRESOLVED_CITATIONS, key=lambda d: int(d[1:]))
    assert not missing, (f"Code cites decisions DECISIONS.md does not have: {missing}. Add the entry, or fix the "
                         "citation.")
    resolved = sorted(KNOWN_UNRESOLVED_CITATIONS & ids, key=lambda d: int(d[1:]))
    assert not resolved, f"Now resolved; drop them from KNOWN_UNRESOLVED_CITATIONS: {resolved}"


def test_new_decisions_are_cited_where_they_apply():
    cited = _cited_ids()
    new = sorted({d for d in (_id(h) for h, _, _ in _entries()) if d and int(d[1:]) > LAST_CONDENSED} - set(cited),
                 key=lambda d: int(d[1:]))
    assert not new, (f"{new}: cite each in a comment beside the code it protects, e.g. `# ... (D{LAST_CONDENSED + 1})`. "
                     "Agents find a decision by grepping the code they are changing, not by reading the log.")
