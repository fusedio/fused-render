"""Text files are opened with an explicit encoding.

`open(path)`, `Path.read_text()` and `Path.write_text()` with no `encoding=`
use the locale's encoding. On Windows that is a legacy code page (cp1252 on a
US/Western install), so the first em dash, curly quote or non-Latin file name
in a user's file raises UnicodeDecodeError, or worse, is written as bytes
that every other platform then misreads. A GUI-launched macOS process with no
LANG has the same problem with ASCII.

The sibling of test_subprocess_encoding.py (text-mode subprocess pipes), for
files. It counts the unpinned calls per file against
`text_encoding_baseline.json`, the debt that existed when the guard landed; the
baseline may only shrink (see `_source_ratchet.py`).

What the finder cannot see, it trusts: a non-literal `mode` argument, and a
`**kwargs` spread.
"""
from __future__ import annotations

import ast
import functools
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _source_ratchet as ratchet  # noqa: E402

BASELINE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "text_encoding_baseline.json")
UPDATE_CMD = "python tests/test_text_encoding.py --update"

ADVICE = {
    "open": 'Pass encoding="utf-8" (or open in binary mode).',
    "read_text": 'Pass encoding="utf-8".',
    "write_text": 'Pass encoding="utf-8".',
}

# Positional index of `encoding` in each call's signature.
_ENCODING_POS = {"open": 3, "read_text": 0, "write_text": 1}


def exempt(relpath):
    return False


def _unpinned(node, name):
    if any(kw.arg is None or kw.arg == "encoding" for kw in node.keywords):
        return False
    return len(node.args) <= _ENCODING_POS[name]


def find(tree):
    """Yield `(rule, lineno)` for every text-mode open with no encoding."""
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        fn = node.func
        if isinstance(fn, ast.Name) and fn.id == "open":
            mode = node.args[1] if len(node.args) > 1 else next(
                (kw.value for kw in node.keywords if kw.arg == "mode"), None)
            if mode is None:
                text = True
            elif isinstance(mode, ast.Constant) and isinstance(mode.value, str):
                text = "b" not in mode.value
            else:
                text = False  # computed mode: trusted
            if text and _unpinned(node, "open"):
                yield "open", node.lineno
        elif isinstance(fn, ast.Attribute) and fn.attr in ("read_text", "write_text"):
            if _unpinned(node, fn.attr):
                yield fn.attr, node.lineno


@functools.lru_cache(maxsize=None)
def _found():
    return ratchet.scan(find, exempt)


def _find_src(src):
    return sorted(find(ast.parse(src)))


def test_no_new_text_open_without_an_encoding():
    added, _ = ratchet.compare(_found(), ratchet.load(BASELINE), ADVICE, UPDATE_CMD)
    assert added == [], "\n" + "\n".join(added)


def test_the_baseline_is_not_stale():
    _, stale = ratchet.compare(_found(), ratchet.load(BASELINE), ADVICE, UPDATE_CMD)
    assert stale == [], "\n" + "\n".join(stale)


def test_the_finder_sees_unpinned_opens():
    assert _find_src("open(p)\n") == [("open", 1)]
    assert _find_src("open(p, 'w')\n") == [("open", 1)]
    assert _find_src("open(p, mode='a+')\n") == [("open", 1)]
    assert _find_src("p.read_text()\n") == [("read_text", 1)]
    assert _find_src("p.write_text(s)\n") == [("write_text", 1)]


def test_the_finder_leaves_pinned_and_binary_opens_alone():
    assert _find_src("open(p, encoding='utf-8')\n") == []
    assert _find_src("open(p, 'rb')\n") == []
    assert _find_src("open(p, mode='wb')\n") == []
    assert _find_src("open(p, 'r', -1, 'utf-8')\n") == []
    assert _find_src("open(p, mode)\n") == []
    assert _find_src("open(p, **kw)\n") == []
    assert _find_src("p.read_text(encoding='utf-8')\n") == []
    assert _find_src("p.read_text('utf-8')\n") == []
    assert _find_src("p.write_text(s, 'utf-8')\n") == []
    assert _find_src("os.open(p, os.O_RDONLY)\nf.open()\n") == []


if __name__ == "__main__":
    sys.exit(ratchet.main(find, exempt, BASELINE))
