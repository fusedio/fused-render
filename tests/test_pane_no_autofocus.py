"""A preview in the explorer's pane does not take the keyboard.

The pane is a same-origin iframe, so a page that focuses an input on boot pulls
document focus out of the shell — and the listing's arrow keys stand down the
moment focus leaves it, so previewing a file stopped the user browsing file to
file from the keyboard. It surfaced with the claude template, whose composer
autofocused, but nothing about it was claude-specific: any template with an
input would do the same.

So it is a CONTRACT: the shell and runtime.js spell the param the same way,
and runtime.js's reader is run for real under node
(frontend/.../platform/lib/frame-focus.test.ts covers the shell's half).

Repo memory is explicit that a headless probe cannot see focus at all, which is
exactly why these are the decisions being tested and not the behaviour: the
behaviour was verified by hand in a browser, and what is left to protect is that
the decisions keep agreeing with each other.
"""
import json
import os
import re
import shutil
import subprocess

import pytest

RUNTIME = os.path.join("fused_render", "static", "runtime.js")
SHELL = os.path.join("frontend", "src", "platform", "lib", "frame-focus.ts")


def _node(script):
    """Run a JS snippet and return its parsed stdout."""
    if not shutil.which("node"):
        pytest.skip("node is needed to run the page's own functions")
    out = subprocess.run(["node", "-e", script], capture_output=True, text=True)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def _fn(path, opener, end):
    """The source of a function, sliced out of the file that defines it."""
    src = open(path, encoding="utf-8").read()
    a = src.index(opener)
    return src[a : src.index(end, a) + len(end)]


def test_the_shell_and_the_runtime_spell_the_param_the_same_way():
    """A signal only one side recognises is not a signal. Each side's spelling
    is read out of its own source, so this compares the two, not a literal."""
    spelled = []
    for path in (RUNTIME, SHELL):
        m = re.search(r'NO_FOCUS_PARAM = "([^"]+)"', open(path, encoding="utf-8").read())
        assert m, f"{path} no longer names the no-focus param"
        spelled.append(m.group(1))
    assert spelled[0] == spelled[1]


def test_the_runtime_reads_the_signal_the_way_the_shell_writes_it():
    """runtime.js's own reader, run for real. `_nofocus=0` is not a request —
    the value matters, not the mere presence of the key."""
    # From the constant through the end of the reader — the function is about
    # that name, so running it without it would be running something else.
    # The whole reader block: one generic `flagRequested` plus the named wrapper
    # this asks about, which is why the slice runs to the block's own end marker
    # rather than to the first closing brace.
    fn = _fn(RUNTIME, "var NO_FOCUS_PARAM", "// --- end of the flag readers ---")
    cases = ["?path=x&_nofocus=1", "_nofocus=1", "?path=x", "", "_nofocus=0"]
    got = _node(
        fn + "\nconsole.log(JSON.stringify(%s.map((s) => noFocusRequested(s))));" % json.dumps(cases)
    )
    assert got == [True, True, False, False, False]
