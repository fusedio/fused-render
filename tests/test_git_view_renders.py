"""The git view must actually PAINT — asserted by running its real script.

This closes the last hole this branch went through. Everything else the suite has
looked at the template's SOURCE: the channel contract, the DESTRUCTIVE mirror, the
single `op: "resolve"` call site. All of that passes on a template that renders a
blank page, and one really did: while the "Resolve with AI" work was mid-edit the
working tree briefly carried two `let streamed` declarations, and because
templates are served LIVE from the working tree (FUSED_RENDER_CORE_TEMPLATES) the
full-page git view was a blank document for anyone who loaded it in that window.
The call log recorded it exactly once:

    kind=page-error  SyntaxError: Cannot declare a let variable twice: 'streamed'

Nothing else could see it:

  * `node --check` on the extracted script — passes. It is a REDECLARATION across
    the script's top-level lexical scope, which V8 reports at evaluation, and in
    any case the tree was fixed before it was ever committed, so a source check
    on HEAD proves nothing about what the server was serving.
  * `window.onerror` — silent for the OTHER shape of this failure. `draw()` is
    async, so a throw inside `render()` becomes an unhandled REJECTION, which the
    page-error hook does not observe: the page calls Python, gets good data,
    records no error, and paints nothing.
  * the source-contract tests — all green, because the source reads correctly.

So the only thing that catches "renders blank" is rendering it. The probe
(`_git_view_probe.mjs`) runs the template's own `<script>` verbatim against a DOM
stub — the `_DOM_STUB` pattern from test_annotate_revert.py, sized up — with a
`fused` stub that answers `runPython` from a REAL log.py payload. No copy of the
view's logic lives in the harness; if the script throws, or finishes without
filling `#view`, the test fails and says so.

Both states are covered, because the conflicted one is the whole point of the
feature and it takes a different path through `changeLine`/`resolveButton`.
"""
import importlib.util
import json
import os
import re
import shutil
import subprocess

import pytest

from _git_repo import git, git_available

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEMPLATE = os.path.join(ROOT, "fused_render", "templates", "git", "template.html")
READER = os.path.join(ROOT, "fused_render", "templates", "git", "log.py")
PROBE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_git_view_probe.mjs")

pytestmark = pytest.mark.skipif(not git_available(), reason="git binary not installed")


@pytest.fixture(scope="module")
def reader():
    spec = importlib.util.spec_from_file_location("git_log_render", READER)
    # Asserted rather than ignored or cast: a None spec/loader means log.py did
    # not load, and every payload below would then be built from a module that
    # was never executed — the unverifiable-reads-as-fine shape this whole file
    # exists to prevent. Same guard as test_git_reader.py's loader.
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _put(root, rel, text):
    full = os.path.join(root, *rel.split("/"))
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, "w") as fh:
        fh.write(text)


def clean_repo(root):
    os.makedirs(root, exist_ok=True)
    git(root, "init", "-q", root)
    _put(root, "README.md", "# hi\n")
    _put(root, "pkg/mod.py", "one\n")
    git(root, "add", "-A")
    git(root, "commit", "-qm", "first")
    _put(root, "pkg/mod.py", "one\ntwo\n")       # an unstaged change to list
    _put(root, "extra.txt", "untracked\n")       # and an untracked one
    return root


def scoped_repo(root):
    """A repo whose changes exercise three shapes at once, scoped to
    `openindex/`: a plain change INSIDE the scope, a rename that crosses the
    scope's boundary (one side in, one side out), and a SIBLING folder that
    merely shares the scope's name as a plain string prefix (`openindex-old`
    beside `openindex`) — the case a bare `startsWith` would mangle into
    `-old/sibling.py`."""
    os.makedirs(root, exist_ok=True)
    git(root, "init", "-q", root)
    _put(root, "openindex/index.html", "one\n")
    _put(root, "openindex/moved.py", "one\n")
    _put(root, "openindex-old/sibling.py", "one\n")
    git(root, "add", "-A")
    git(root, "commit", "-qm", "base")
    _put(root, "openindex/index.html", "one\ntwo\n")             # in scope
    os.makedirs(os.path.join(root, "elsewhere"), exist_ok=True)
    git(root, "mv", "openindex/moved.py", "elsewhere/moved.py")  # crosses OUT
    _put(root, "openindex-old/sibling.py", "one\ntwo\n")         # sibling, not scope
    return root


def empty_repo(root):
    """Initialized, but nobody has committed here yet — the "no commits"
    prerequisite `publishModal` shows AHEAD of the ready state, because
    `gh repo create --source --push` has nothing to push otherwise."""
    os.makedirs(root, exist_ok=True)
    git(root, "init", "-q", root)
    return root


def two_commit_repo(root):
    """Two commits with distinct subjects, so a test can select/preview one
    and then the other and tell which row a click actually landed on."""
    os.makedirs(root, exist_ok=True)
    git(root, "init", "-q", root)
    _put(root, "f.txt", "one\n")
    git(root, "add", "-A")
    git(root, "commit", "-qm", "first commit")
    _put(root, "f.txt", "one\ntwo\n")
    git(root, "add", "-A")
    git(root, "commit", "-qm", "second commit")
    return root


def conflicted_repo(root):
    os.makedirs(root, exist_ok=True)
    git(root, "init", "-q", root)
    _put(root, "mod.py", "one\ntwo\nthree\n")
    git(root, "add", "-A")
    git(root, "commit", "-qm", "base")
    git(root, "branch", "other")
    _put(root, "mod.py", "one\nOURS\nthree\n")
    git(root, "add", "-A")
    git(root, "commit", "-qm", "ours")
    git(root, "checkout", "-q", "other")
    _put(root, "mod.py", "one\nTHEIRS\nthree\n")
    git(root, "add", "-A")
    git(root, "commit", "-qm", "theirs")
    git(root, "checkout", "-q", "-")
    git(root, "merge", "other", check=False)      # conflicts on purpose
    return root


def render(reader, repo, tmp_path, params=None, github=None, repo_patch=None,
           preview_capable=False, git_app_folder=None, actions=None,
           commit_sha=None, extra_payloads=None, sequences=None,
           top_frame=None):
    """Run the template's script against `repo`'s real reader payloads.

    `repo_patch` overrides fields on the `overview` payload's `repo` dict
    AFTER it comes back from the real reader — the only way to pin
    `identity`/`has_commits` to a value a test actually wants rather than
    whatever this machine's own `~/.gitconfig` happens to answer (`_identity`
    in log.py deliberately falls through to global config, since that is
    what `git commit` would really use). `github` overrides one entry at a
    time in the probe's `/api/github/*` fixture table, the same convention
    `_git_view_probe.mjs` already documents for it.

    `preview_capable` opts into the probe's marked ancestor frame AND a
    confirmed app folder — both halves of `canPreview` (D742) — so the
    Preview/Checkout/Revert controls actually render; every other test leaves
    it `False` and gets today's capability-off DOM, unchanged.
    `git_app_folder` overrides the app-folder half alone (e.g. a marked pane
    with NO app folder), the probe's other documented override.

    `actions` is an ordered list of clicks the probe performs against the
    ALREADY-RENDERED view (`{"titleIncludes": ...}` or `{"ariaLabel": ...}`,
    see `_git_view_probe.mjs`) — the only way to drive `selection`/`previewed`
    into a real state, since neither is ever a URL param. `commit_sha`, when a
    test's `actions` select a commit row, supplies the `op: "commit"` payload
    every such selection reads (the stub's `runPython` keys purely by `op`, so
    one payload answers for whichever commit was actually clicked — fine here
    since these tests assert on the confirm bar, not the diff body).
    """
    node = shutil.which("node")
    if not node:  # pragma: no cover - node is present on CI runners
        pytest.skip("node is required to run the git view")
    payloads = {
        "overview": reader.main(file=repo, op="overview"),
        "stashes": reader.main(file=repo, op="stashes"),
        "conflicts": reader.main(file=repo, op="conflicts"),
        "worktrees": reader.main(file=repo, op="worktrees"),
    }
    payloads.update(extra_payloads or {})
    assert payloads["overview"]["ok"] is True, payloads["overview"]
    if repo_patch:
        payloads["overview"]["repo"].update(repo_patch)
    if commit_sha:
        payloads["commit"] = reader.main(file=repo, op="commit", sha=commit_sha)
    fixture = tmp_path / "fixture.json"
    fixture_obj = {
        "params": dict({"_file": repo}, **(params or {})),
        "payloads": payloads,
        "github": github or {},
        "previewCapable": preview_capable,
        "actions": actions or [],
        "sequences": sequences or {},
    }
    if top_frame is not None:
        fixture_obj["topFrame"] = {"pathname": top_frame}
    if git_app_folder is not None:
        fixture_obj["gitAppFolder"] = git_app_folder
    fixture.write_text(json.dumps(fixture_obj))
    # `encoding="utf-8"` is explicit here, not implied by `text=True`: the
    # confirm-modal question text carries a real em dash, and `text=True`
    # alone decodes with the locale's preferred encoding.
    proc = subprocess.run([node, PROBE, TEMPLATE, str(fixture)],
                          capture_output=True, text=True, encoding="utf-8",
                          timeout=90)
    assert proc.returncode == 0, f"probe crashed:\n{proc.stderr[-3000:]}"
    return json.loads(proc.stdout)


def _assert_painted(out, what):
    assert out["error"] is None, f"{what}: the template's script threw:\n{out['error']}"
    assert not out["unhandled"], (
        f"{what}: an unhandled promise rejection — this is the shape "
        f"window.onerror never sees:\n" + "\n".join(out["unhandled"]))
    assert out["painted"], (
        f"{what}: the script ran without error and left #view EMPTY — a blank "
        f"page. calls={out['calls']}")


def test_the_preview_control_is_a_labelled_button_drawn_at_rest(reader, tmp_path):
    """D744: the eye is drawn AT REST, not revealed only by the row's hover —
    the probe applies no CSS at all, so this can only assert on what the DOM
    ITSELF is: a labelled control present in the markup, always, whenever
    `canPreview` is true — never conditioned on a synthetic ":hover" the
    probe has no way to simulate anyway."""
    out = render(reader, clean_repo(str(tmp_path / "preview-rest")), tmp_path,
                 preview_capable=True)
    _assert_painted(out, "preview-capable clean repo")
    assert "Preview" in out["viewText"], out["viewText"]
    assert re.search(r'aria-label="Preview the files as of \w+"', out["viewHTML"]), \
        out["viewHTML"]


def test_a_clean_repo_paints(reader, tmp_path):
    out = render(reader, clean_repo(str(tmp_path / "clean")), tmp_path)
    _assert_painted(out, "clean repo")
    # Not just "some node" — the things the view exists to show.
    text = out["viewText"]
    assert "Commit" in text or "Changes" in text, text
    assert out["skeletonHidden"] is True, "the loading skeleton was never hidden"


def test_a_conflicted_repo_paints(reader, tmp_path):
    """The feature's own state. `changeLine` takes the `change.conflicted` branch
    here and builds `resolveButton`, which the clean case never reaches."""
    out = render(reader, conflicted_repo(str(tmp_path / "conflicted")), tmp_path)
    _assert_painted(out, "conflicted repo")
    assert "mod.py" in out["viewText"], out["viewText"]


def test_the_view_reads_the_reader_on_distinct_channels(reader, tmp_path):
    """Both reads happen, which is what proves the render got real data rather
    than painting an empty state (see test_git_view.py for the channel rule)."""
    out = render(reader, clean_repo(str(tmp_path / "chan")), tmp_path)
    # `out["calls"]` is no longer uniformly `{py, op}`: boot now also fires
    # `probeAppFolder()` unconditionally (D742/B4's app-folder gate), which
    # goes through the harness's `fetchStub` and lands `{fetch, method}`
    # entries in the SAME array (see `_git_view_probe.mjs`'s `calls.push`
    # call sites — one per stub). Filter to the runPython-shaped entries
    # rather than teaching the probe not to fire at boot: the unconditional
    # probe is the real, intended fix for B4 (fail-closed until an app
    # folder is confirmed), so neutering it here would just re-open the gap
    # this file's sibling test suite (`test_git_scope.py`) exists to guard.
    ops = [c["op"] for c in out["calls"] if "op" in c]
    assert "overview" in ops and "stashes" in ops, ops


_PRESENT_IDENTITY = {"name": "Fixture Author", "email": "fixture@example.com"}


def test_a_repo_with_no_remote_paints_an_enabled_publish_button(reader, tmp_path):
    """The old dead end was a `disabled: true` button with a fetch remote it
    could never reach. `clean_repo` never adds one, so this is the toolbar's
    default state for a brand-new folder — the exact case the button exists
    for — and it must render USABLE, not just present."""
    out = render(reader, clean_repo(str(tmp_path / "nopublish")), tmp_path)
    _assert_painted(out, "no-remote repo")
    html = out["viewHTML"]
    # Bounded to the button's own opening tag through its label, so a
    # `disabled=""` anywhere else in the toolbar (a busy neighbour, say)
    # cannot be mistaken for this button's own state.
    match = re.search(r"<button[^>]*>.*?Publish to GitHub", html)
    assert match, html
    assert "disabled" not in match.group(0), match.group(0)


def test_publish_modal_paints_for_every_prerequisite_state(reader, tmp_path):
    """One state at a time, driven straight through `fixture.github` and
    `repo_patch` rather than clicking through the flow — `ghState` picks the
    step from exactly these inputs (see template.html), so pinning them is
    enough to land on each one directly."""
    open_panel = {"panel": "publish"}

    missing_status = {"found": False, "path": None, "source": None,
                      "version": None, "signed_in": False, "account": None,
                      "checked_at": None}
    out = render(reader, clean_repo(str(tmp_path / "gh-missing")), tmp_path,
                params=open_panel, github={"/api/github/status": missing_status})
    _assert_painted(out, "publish modal: gh missing")
    assert "Install GitHub CLI" in out["viewText"], out["viewText"]

    signed_out_status = {"found": True, "path": "/usr/bin/gh", "source": "path",
                         "version": "2.50.0", "signed_in": False, "account": None,
                         "checked_at": 0}
    out = render(reader, clean_repo(str(tmp_path / "gh-signed-out")), tmp_path,
                params=open_panel, github={"/api/github/status": signed_out_status})
    _assert_painted(out, "publish modal: signed out")
    assert "Sign in" in out["viewText"], out["viewText"]

    out = render(reader, clean_repo(str(tmp_path / "gh-no-identity")), tmp_path,
                params=open_panel,
                repo_patch={"identity": {"name": None, "email": None}})
    _assert_painted(out, "publish modal: no identity")
    assert "name" in out["viewText"].lower(), out["viewText"]

    out = render(reader, empty_repo(str(tmp_path / "gh-no-commits")), tmp_path,
                params=open_panel, repo_patch={"identity": _PRESENT_IDENTITY})
    _assert_painted(out, "publish modal: no commits")
    assert "commit" in out["viewText"].lower(), out["viewText"]

    out = render(reader, clean_repo(str(tmp_path / "gh-ready")), tmp_path,
                params=open_panel, repo_patch={"identity": _PRESENT_IDENTITY})
    _assert_painted(out, "publish modal: ready")
    assert "Publish" in out["viewText"], out["viewText"]


def test_both_escape_hatches_paint_even_with_gh_missing(reader, tmp_path):
    """The two escape hatches (Task 7) sit above `ghState`'s own content, so
    they must render — visible and clickable, not hidden or disabled — on
    the very state that proves they need no `gh` at all: the CLI missing
    entirely. Neither hatch is gated behind any prerequisite this modal's
    gh-driven flow would otherwise demand."""
    missing_status = {"found": False, "path": None, "source": None,
                      "version": None, "signed_in": False, "account": None,
                      "checked_at": None}
    out = render(reader, clean_repo(str(tmp_path / "hatches-gh-missing")), tmp_path,
                params={"panel": "publish"},
                github={"/api/github/status": missing_status})
    _assert_painted(out, "escape hatches: gh missing")
    # `viewHTML` rather than the 400-char-capped `viewText` (see the probe's
    # own `.slice(0, 400)`) — the hatches sit at the END of the panel, after
    # a repo with real pending changes and the whole "gh missing" state's own
    # copy, comfortably past that cap.
    html = out["viewHTML"]
    assert "I already made the repo on GitHub" in html, html
    assert "Connect a different remote" in html, html
    for label in ("I already made the repo on GitHub", "Connect a different remote"):
        # Anchored to the button whose ENTIRE content is this label (`action`
        # wraps a plain string label in its own `<span>`), not merely the
        # first `<button>` anywhere earlier in the document that happens to
        # be followed eventually by this text — a lazy `.*?` across the whole
        # page would cross other buttons' closing tags and match a
        # completely unrelated (and possibly disabled) one instead.
        match = re.search(r"<button([^>]*)><span>" + re.escape(label) + r"</span></button>", html)
        assert match, f"{label!r} is not rendered as its own button:\n{html}"
        assert "disabled" not in match.group(1), (
            f"{label!r} renders disabled even though gh was never found: "
            + match.group(0))


def test_the_probe_fails_on_a_template_that_throws(reader, tmp_path):
    """The harness's own regression test.

    A render check that cannot fail is worth nothing — that is the lesson this
    file exists to encode — so the probe is pointed at a deliberately broken copy
    of the real template and must report the throw instead of a clean paint.
    """
    broken = tmp_path / "broken.html"
    src = open(TEMPLATE, encoding="utf-8").read()
    # The exact failure that shipped: a second top-level `let streamed`.
    src = src.replace("let streamed = \"\";",
                      "let streamed = \"\";\nlet streamed = \"\";", 1)
    # `encoding="utf-8"`, matching the read above: the template carries real
    # non-ASCII text (a U+2212 MINUS SIGN, at least), and `Path.write_text`
    # with no encoding falls back to `locale.getpreferredencoding()`.
    broken.write_text(src, encoding="utf-8")

    payloads = {"overview": reader.main(file=str(tmp_path), op="overview")}
    fixture = tmp_path / "f.json"
    fixture.write_text(json.dumps({"params": {"_file": str(tmp_path)},
                                   "payloads": payloads}))
    node = shutil.which("node")
    if not node:  # pragma: no cover
        pytest.skip("node is required")
    proc = subprocess.run([node, PROBE, str(broken), str(fixture)],
                          capture_output=True, text=True, encoding="utf-8", timeout=90)
    out = json.loads(proc.stdout)
    assert out["error"] is not None, "the probe did not notice a duplicate `let`"
    assert "streamed" in out["error"], out["error"]
    assert out["painted"] is False


def test_the_probe_fails_on_a_template_that_paints_nothing(reader, tmp_path):
    """The insidious shape: no error at all, and an empty page.

    A throw is the easy case. The one that actually reached a reviewer's browser
    on this feature's sibling path is a script that runs clean, calls Python, gets
    good data — and paints nothing, because the failure happened after an `await`
    where nothing is watching. `painted` is the assertion that catches it, so it
    gets its own negative control: suppress the paint, keep everything else, and
    the probe must still object.
    """
    repo = clean_repo(str(tmp_path / "silent"))
    broken = tmp_path / "silent.html"
    src = open(TEMPLATE, encoding="utf-8").read()
    # Neuter the one call that fills #view, leaving the rest of the run intact.
    assert "function render(data, stashes, diff) {" in src
    src = src.replace("function render(data, stashes, diff) {",
                      "function render(data, stashes, diff) {\n  return;", 1)
    # See the twin fixture above for the explicit encoding.
    broken.write_text(src, encoding="utf-8")

    fixture = tmp_path / "f2.json"
    fixture.write_text(json.dumps({
        "params": {"_file": repo},
        "payloads": {"overview": reader.main(file=repo, op="overview"),
                     "stashes": reader.main(file=repo, op="stashes")},
    }))
    node = shutil.which("node")
    if not node:  # pragma: no cover
        pytest.skip("node is required")
    proc = subprocess.run([node, PROBE, str(broken), str(fixture)],
                          capture_output=True, text=True, encoding="utf-8", timeout=90)
    out = json.loads(proc.stdout)
    assert out["error"] is None, "this control is about a SILENT blank"
    assert not out["unhandled"], out["unhandled"]
    assert out["painted"] is False, "the probe called an empty #view 'painted'"
    # And the real assertion helper must reject it.
    with pytest.raises(AssertionError, match="EMPTY"):
        _assert_painted(out, "suppressed render")


# ---------------------------------------------------------- stale-consent keys
#
# Findings 4 and 5 (D744 second review round): `ask=revert` and `ask=app_restore`
# carried no subject of their own, so an ARMED confirmation followed the user to
# a different commit — one click could revert or checkout something they never
# actually confirmed. Neither `selection` (which row's diff is open) nor
# `previewed` (which commit the content pane shows) is ever a URL param — see
# the state header comment above `let previewed` — so the only way to drive
# either into a real, non-default state is a REAL click through the probe's new
# `actions` list, not a hand-assigned fixture field.

# These used to be the button's own tooltip text, rendered verbatim inside the
# inline `.confirm` bar next to the row it was about. The modal that replaced
# the bar (git template: route every destructive confirmation through one
# page-root modal) has no row beside it to supply "which commit", so
# `pendingConfirm` builds a RICHER, subject-enriched question independently of
# the button's tooltip — see `template.html`'s `revert`/`app_restore` branches.
# The two now differ, so the expected text has to be derived the same way the
# template derives it (short sha + two spaces + subject, when a subject is
# known), not hand-copied once and left to drift.


def _revert_question(commit):
    subject = "  " + commit["subject"] if commit.get("subject") else ""
    return ("Revert " + commit["short"] + subject + "? This adds a new commit "
            "undoing it across the whole repository — not just this scope. "
            "This cannot be merged away.")


def _checkout_question(commit):
    subject = "  " + commit["subject"] if commit.get("subject") else ""
    return ("Commit the app folder back to " + commit["short"] + subject
             + "? Other folders in the repository are not touched, and this "
             "makes a new commit you can revert.")


def test_revert_confirm_bar_only_shows_for_the_commit_it_was_armed_on(reader, tmp_path):
    repo = two_commit_repo(str(tmp_path / "revert-arming"))
    overview = reader.main(file=repo, op="overview")
    commits = overview["commits"]
    assert len(commits) == 2, commits
    newer, older = commits[0], commits[1]

    # Positive control first: select the newer commit, arm Revert on it, and
    # confirm the bar actually renders — proving the harness's click plumbing
    # works before the negative case is trusted to mean anything.
    armed = render(reader, repo, tmp_path, preview_capable=True,
                   commit_sha=newer["sha"],
                   actions=[{"titleIncludes": newer["subject"]},
                            {"titleIncludes": "Revert this commit?"}])
    _assert_painted(armed, "revert armed on the selected commit")
    assert _revert_question(newer) in armed["viewHTML"], armed["viewHTML"]

    # The regression: arm Revert on the newer commit, then select the OLDER
    # one. The confirmation must NOT follow — it was never confirmed for this
    # commit.
    retargeted = render(reader, repo, tmp_path, preview_capable=True,
                        commit_sha=newer["sha"],
                        actions=[{"titleIncludes": newer["subject"]},
                                 {"titleIncludes": "Revert this commit?"},
                                 {"titleIncludes": older["subject"]}])
    _assert_painted(retargeted, "revert re-targeted by selecting a different commit")
    assert _revert_question(newer) not in retargeted["viewHTML"], (
        "an armed Revert confirmation followed the user to a commit they "
        f"never confirmed it against:\n{retargeted['viewHTML']}")


def test_checkout_confirm_bar_only_shows_for_the_previewed_commit_it_was_armed_on(
        reader, tmp_path):
    repo = two_commit_repo(str(tmp_path / "checkout-arming"))
    overview = reader.main(file=repo, op="overview")
    commits = overview["commits"]
    assert len(commits) == 2, commits
    newer, older = commits[0], commits[1]

    # Positive control: preview the newer commit, arm Checkout, and confirm
    # the bar renders while nothing has re-targeted it.
    armed = render(reader, repo, tmp_path, preview_capable=True,
                   actions=[{"ariaLabel": "Preview the files as of " + newer["short"]},
                            {"ariaLabel": "Commit the app folder back to this version"}])
    _assert_painted(armed, "checkout armed on the previewed commit")
    assert _checkout_question(newer) in armed["viewHTML"], armed["viewHTML"]

    # The regression: arm Checkout while previewing the newer commit, then
    # preview the OLDER one instead. The confirmation must not follow.
    retargeted = render(reader, repo, tmp_path, preview_capable=True,
                        actions=[{"ariaLabel": "Preview the files as of " + newer["short"]},
                                 {"ariaLabel": "Commit the app folder back to this version"},
                                 {"ariaLabel": "Preview the files as of " + older["short"]}])
    _assert_painted(retargeted, "checkout re-targeted by previewing a different commit")
    assert _checkout_question(newer) not in retargeted["viewHTML"], (
        "an armed Checkout confirmation followed the user to a preview they "
        f"never confirmed it against:\n{retargeted['viewHTML']}")


def test_changed_rows_drop_the_redundant_scope_prefix(reader, tmp_path):
    """A row in a view scoped to `openindex/` already lives under that
    folder — the toolbar says so once — so printing `openindex/` on every
    single row is noise, not information. Only the row's VISIBLE line loses
    it; the row's own tooltip keeps the whole repo-relative form, so the full
    path is never more than a hover away. (`title` is a plain DOM property on
    this probe's stub, never a `setAttribute` — see the probe's own comment —
    so it cannot be asserted from `viewHTML`; the `titleIncludes` action is
    the documented way to prove one is still there: it finds nothing, and
    lands in `unhandled`, unless the full path is still on the row.)"""
    root = scoped_repo(str(tmp_path / "scoped"))
    scope = os.path.join(root, "openindex")
    out = render(reader, scope, tmp_path,
                 actions=[{"titleIncludes": "openindex/index.html"},
                          {"titleIncludes": "openindex/moved.py -> elsewhere/moved.py"}])
    _assert_painted(out, "scoped repo")
    assert out["unhandled"] == [], (
        "a row's tooltip lost the full repo-relative path it must still "
        f"carry:\n{out['unhandled']}")
    html = out["viewHTML"]

    # The plain in-scope change: the visible row drops the "openindex/"
    # prefix...
    assert ">index.html<" in html, html
    assert ">openindex/index.html<" not in html, html

    # The rename crossed OUT of the scope (`openindex/moved.py` ->
    # `elsewhere/moved.py`): its far side is genuinely outside the scope, so
    # it must still read in full, or the row stops explaining where the file
    # went. Only the near side (still under the scope) is shortened.
    assert ">moved.py -> elsewhere/moved.py<" in html, html
    assert ">openindex/moved.py -> elsewhere/moved.py<" not in html, html


def test_scope_relative_strips_only_a_genuine_boundary():
    """The helper itself, exercised directly rather than through a rendered
    view: a real `git status` scoped to `openindex/` can never hand it a
    sibling row like `openindex-old/sibling.py` in the first place (log.py's
    own `_in_scope` already excludes it), so the boundary discipline that
    guards against mangling one has no path through the rendered DOM to be
    proven from."""
    node = shutil.which("node")
    if not node:
        pytest.skip("node is required to run the git view")
    with open(TEMPLATE, encoding="utf-8") as f:
        source = f.read()
    start = source.index("function scopeRelative(")
    end = source.index("\nfunction ", start + 1)
    fn_src = source[start:end]
    script = fn_src + r"""
const cases = [
  // [rel, path, expected]
  ["openindex", "openindex/index.html", "index.html"],
  // A sibling that merely shares the scope's name as a string prefix must
  // NOT be cut into "-old/sibling.py" by a bare `startsWith`.
  ["openindex", "openindex-old/sibling.py", "openindex-old/sibling.py"],
  // A path genuinely outside the scope stays full.
  ["openindex", "elsewhere/moved.py", "elsewhere/moved.py"],
  // The scope folder's own row (no trailing content after the boundary)
  // must not be stripped down to an empty label.
  ["openindex", "openindex", "openindex"],
  ["openindex", "openindex/", "openindex/"],
  // A nested scope's own ancestor row (the collapsed-`dir/`-is-an-ancestor
  // case `_in_scope` documents) is not under the scope either.
  ["openindex/pkg", "openindex/", "openindex/"],
];
let failures = [];
for (const [rel, path, expected] of cases) {
  const got = scopeRelative({ rel }, path);
  if (got !== expected) {
    failures.push(rel + " + " + path + " -> " + JSON.stringify(got)
      + " (expected " + JSON.stringify(expected) + ")");
  }
}
// An empty/null scope (the view opened on the repo root) changes nothing.
if (scopeRelative({ rel: "" }, "openindex/index.html") !== "openindex/index.html") {
  failures.push("empty rel must change nothing");
}
if (scopeRelative(null, "openindex/index.html") !== "openindex/index.html") {
  failures.push("a missing repo must change nothing, not throw");
}
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("OK");
"""
    proc = subprocess.run([node, "-e", script], capture_output=True, text=True, encoding="utf-8", timeout=30)
    assert proc.returncode == 0 and "OK" in proc.stdout, (
        f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")


# ------------------------------------------------------------------ worktrees


def _linked_worktree_repo(tmp_path, name, *, dirty=False):
    root = clean_repo(str(tmp_path / name))
    wt = str(tmp_path / (name + "-linked"))
    git(root, "worktree", "add", "-q", "-b", "side-branch", wt)
    if dirty:
        _put(wt, "wip.txt", "wip\n")
    return root, os.path.realpath(wt)


def test_worktrees_section_is_hidden_with_only_the_main_worktree(reader, tmp_path):
    out = render(reader, clean_repo(str(tmp_path / "wt-single")), tmp_path)
    _assert_painted(out, "single worktree")
    assert "Worktrees" not in out["viewText"], out["viewText"]
    assert "worktrees" in [c["op"] for c in out["calls"] if "op" in c]


def test_worktrees_section_is_shown_folded_and_unfolds_to_rows(reader, tmp_path):
    root, wt = _linked_worktree_repo(tmp_path, "wt-two")
    folded = render(reader, root, tmp_path)
    _assert_painted(folded, "two worktrees, folded")
    assert "Worktrees" in folded["viewText"], folded["viewText"]
    assert "side-branch" not in folded["viewText"], "section must start folded"

    opened = render(reader, root, tmp_path,
                    actions=[{"titleIncludes": "Expand worktrees"}])
    _assert_painted(opened, "two worktrees, unfolded")
    assert "side-branch" in opened["viewText"], opened["viewText"]
    assert 'aria-label="Remove worktree wt-two-linked"' in opened["viewHTML"]


def test_worktree_remove_asks_before_it_calls(reader, tmp_path):
    root, wt = _linked_worktree_repo(tmp_path, "wt-ask")
    out = render(reader, root, tmp_path, actions=[
        {"titleIncludes": "Expand worktrees"},
        {"ariaLabel": "Remove worktree wt-ask-linked"}])
    _assert_painted(out, "worktree remove armed")
    assert ("Remove worktree wt-ask-linked? Its folder is deleted, including "
            "ignored files (node_modules, .venv, .env). Branch side-branch stays."
            ) in out["viewHTML"], out["viewHTML"]
    assert not any(c.get("op") == "worktree_remove" for c in out["calls"])


def test_dirty_worktree_offers_remove_anyway_with_the_stronger_question(
        reader, tmp_path):
    root, wt = _linked_worktree_repo(tmp_path, "wt-dirty", dirty=True)
    detailed = reader.main(file=root, op="worktrees", details=True)
    assert [w.get("dirty_files") for w in detailed["worktrees"]][1] == 1
    out = render(reader, root, tmp_path,
                 extra_payloads={"worktrees": detailed},
                 actions=[{"titleIncludes": "Expand worktrees"},
                          {"ariaLabel": "Remove worktree wt-dirty-linked anyway"}])
    _assert_painted(out, "dirty worktree remove anyway")
    assert "1 uncommitted" in out["viewText"], out["viewText"]
    assert "1 uncommitted file and 1 unpushed commit will be lost" in out["viewHTML"], out["viewHTML"]


def test_a_failed_worktrees_read_never_fails_the_view(reader, tmp_path):
    out = render(reader, clean_repo(str(tmp_path / "wt-fail")), tmp_path,
                 extra_payloads={"worktrees": {"ok": False, "message": "nope"}})
    _assert_painted(out, "failed worktrees read")
    assert "Worktrees" not in out["viewText"]


def test_prunable_worktree_gets_a_section_prune_action(reader, tmp_path):
    import shutil
    root, wt = _linked_worktree_repo(tmp_path, "wt-gone")
    shutil.rmtree(wt)
    out = render(reader, root, tmp_path,
                 actions=[{"titleIncludes": "Expand worktrees"}])
    _assert_painted(out, "prunable worktree")
    assert "missing folder" in out["viewText"], out["viewText"]
    assert 'aria-label="Prune worktrees whose folder is gone"' in out["viewHTML"]
    assert "Remove worktree wt-gone-linked" not in out["viewHTML"]


def test_a_failed_worktrees_read_while_unfolded_is_retried_not_stuck(reader, tmp_path):
    """The section is unfolded, a full refetch's worktrees read fails once (an
    empty list), and a later details read works: the rows must come back
    instead of the section staying hidden until some other redraw."""
    root, wt = _linked_worktree_repo(tmp_path, "wt-retry")
    plain = reader.main(file=root, op="worktrees")
    detailed = reader.main(file=root, op="worktrees", details=True)
    out = render(reader, root, tmp_path,
                 sequences={"worktrees": [plain, detailed,
                                          {"__reject": "boom"}, detailed]},
                 actions=[{"titleIncludes": "Expand worktrees"},
                          {"setParam": ["pages", "2"]}])
    _assert_painted(out, "failed worktrees read while unfolded")
    assert "side-branch" in out["viewText"], out["viewText"]


# ------------------------------------------------- opening a worktree's git view


def _enc(path):
    from urllib.parse import quote
    return "/".join(quote(seg, safe="!~*'()") for seg in path.strip("/").split("/"))


def _open_worktrees():
    return [{"titleIncludes": "Expand worktrees"}]


def test_worktree_label_is_a_real_link_to_its_git_view(reader, tmp_path):
    root, wt = _linked_worktree_repo(tmp_path, "wt link")  # a space: must be encoded
    out = render(reader, root, tmp_path, actions=_open_worktrees())
    _assert_painted(out, "worktree link")
    assert f'href="/explorer/view/{_enc(wt)}?_mode=git"' in out["viewHTML"], out["viewHTML"]
    assert "%20" in out["viewHTML"]


def test_plain_click_on_the_label_navigates_the_shell(reader, tmp_path):
    root, wt = _linked_worktree_repo(tmp_path, "wt-nav")
    out = render(reader, root, tmp_path, extra_payloads=None,
                 actions=_open_worktrees() + [
                     {"titleIncludes": f"Open {wt} in the git view"}],
                 top_frame="/explorer/view/some/where")
    _assert_painted(out, "worktree navigate")
    url = f"/explorer/view/{_enc(wt)}?_mode=git"
    # lands on the tab's own explorer frame, never the workspace host above it
    assert out["navigations"] == [{"pushState": url}, {"event": "fused:navigate"}]
    assert out["topNavigations"] == []
    assert out["clickResults"][-1] == {"defaultPrevented": True}


def test_label_click_keeps_the_embed_prefix(reader, tmp_path):
    root, wt = _linked_worktree_repo(tmp_path, "wt-embed")
    out = render(reader, root, tmp_path,
                 actions=_open_worktrees() + [
                     {"titleIncludes": f"Open {wt} in the git view"}],
                 top_frame="/explorer/embed/some/where")
    assert out["navigations"][0] == {
        "pushState": f"/explorer/embed/{_enc(wt)}?_mode=git"}
    assert out["topNavigations"] == []


def test_modified_click_is_left_to_the_browser(reader, tmp_path):
    root, wt = _linked_worktree_repo(tmp_path, "wt-mod")
    for init in ({"metaKey": True}, {"ctrlKey": True}, {"shiftKey": True},
                 {"button": 1}):
        out = render(reader, root, tmp_path,
                     actions=_open_worktrees() + [
                         {"titleIncludes": f"Open {wt} in the git view",
                          "eventInit": init}],
                     top_frame="/explorer/view/x")
        _assert_painted(out, f"modified click {init}")
        assert out["navigations"] == [], init
        assert out["clickResults"][-1] == {"defaultPrevented": False}, init


def test_prunable_worktree_label_is_not_a_link(reader, tmp_path):
    import shutil
    root, wt = _linked_worktree_repo(tmp_path, "wt-nolink")
    shutil.rmtree(wt)
    out = render(reader, root, tmp_path, actions=_open_worktrees())
    _assert_painted(out, "prunable no link")
    assert "side-branch" in out["viewText"]
    assert "in the git view" not in out["viewHTML"] and "_mode=git" not in out["viewHTML"]


def test_no_worktrees_section_when_viewing_a_linked_worktree(reader, tmp_path):
    root, wt = _linked_worktree_repo(tmp_path, "wt-back")
    from_main = render(reader, root, tmp_path, actions=_open_worktrees())
    _assert_painted(from_main, "from main")
    assert "Worktrees" in from_main["viewText"]

    from_linked = render(reader, wt, tmp_path)
    _assert_painted(from_linked, "from linked")
    assert "Worktrees" not in from_linked["viewText"], from_linked["viewText"]
    assert "Expand worktrees" not in from_linked["viewHTML"]
    assert "_mode=git" not in from_linked["viewHTML"]


# ------------------------------------------------------------ clear clean


def _three_worktrees(tmp_path, name):
    """A repo with 4 linked worktrees plus a hand-made details payload:
    a (clean), b (clean), c (2 uncommitted), d (clean but locked)."""
    root = clean_repo(str(tmp_path / name))
    paths = {}
    for key in "abcd":
        wt = str(tmp_path / f"{name}-{key}")
        git(root, "worktree", "add", "-q", "-b", f"br-{key}", wt)
        paths[key] = os.path.realpath(wt)
    return root, paths


def _details(reader, root, paths, **overrides):
    import copy
    payload = copy.deepcopy(reader.main(file=root, op="worktrees"))
    state = {"a": (0, 0), "b": (0, 0), "c": (2, 0), "d": (0, 0)}
    state.update(overrides)
    by_path = {v: k for k, v in paths.items()}
    for w in payload["worktrees"]:
        k = by_path.get(w["path"])
        if k:
            w["dirty_files"], w["unpushed"] = state[k]
            if k == "d":
                w["locked"] = True
    return payload


def _clear_actions():
    return [{"titleIncludes": "Expand worktrees"}]


def test_clear_clean_button_counts_only_clean_unlocked_linked_rows(reader, tmp_path):
    root, paths = _three_worktrees(tmp_path, "cc-count")
    out = render(reader, root, tmp_path, actions=_clear_actions(),
                 extra_payloads={"worktrees": _details(reader, root, paths)})
    _assert_painted(out, "clear clean count")
    assert 'aria-label="Clear 2 clean worktrees"' in out["viewHTML"], out["viewHTML"]
    assert "Clear clean (2)" in out["viewText"]


def test_clear_clean_absent_without_details_or_without_clean_rows(reader, tmp_path):
    root, paths = _three_worktrees(tmp_path, "cc-none")
    # details never loaded: the rows carry no counts
    plain = reader.main(file=root, op="worktrees")
    out = render(reader, root, tmp_path, actions=_clear_actions(),
                 extra_payloads={"worktrees": plain})
    _assert_painted(out, "no details")
    assert "Clear clean" not in out["viewText"]
    # details loaded but nothing clean
    dirty = _details(reader, root, paths, a=(1, 0), b=(0, 3))
    out = render(reader, root, tmp_path, actions=_clear_actions(),
                 extra_payloads={"worktrees": dirty})
    _assert_painted(out, "none clean")
    assert "Clear clean" not in out["viewText"]
    # unknown counts are not clean
    unknown = _details(reader, root, paths, a=(None, 0), b=(0, None))
    out = render(reader, root, tmp_path, actions=_clear_actions(),
                 extra_payloads={"worktrees": unknown})
    assert "Clear clean" not in out["viewText"]


def test_clear_clean_asks_first_then_sends_exactly_the_clean_paths(reader, tmp_path):
    root, paths = _three_worktrees(tmp_path, "cc:colon")  # ':' in every path
    details = _details(reader, root, paths)
    armed = render(reader, root, tmp_path,
                   extra_payloads={"worktrees": details},
                   actions=_clear_actions() + [
                       {"ariaLabel": "Clear 2 clean worktrees"}])
    _assert_painted(armed, "clear clean armed")
    assert ("Remove 2 clean worktrees? Their folders are deleted, including "
            "ignored files (node_modules, .venv, .env). Their branches stay."
            ) in armed["viewHTML"], armed["viewHTML"]
    assert not any(c.get("op") == "worktree_remove_clean" for c in armed["calls"])

    done = render(
        reader, root, tmp_path,
        extra_payloads={"worktrees": details,
                        "worktree_remove_clean": {
                            "ok": True, "op": "worktree_remove_clean",
                            "detail": "Removed 2 worktrees.", "removed": [], "kept": []}},
        actions=_clear_actions() + [
            {"ariaLabel": "Clear 2 clean worktrees"},
            {"buttonText": "Clear clean worktrees"}])
    _assert_painted(done, "clear clean confirmed")
    sent = [c for c in done["calls"] if c.get("op") == "worktree_remove_clean"]
    assert len(sent) == 1, done["calls"]
    assert sorted(sent[0]["args"]["paths"]) == sorted([paths["a"], paths["b"]])
    assert sent[0]["args"]["op"] == "worktree_remove_clean"
    # the op's own detail is what the user is told
    assert "Removed 2 worktrees." in done["viewText"], done["viewText"]


# ------------------------------------------------------------ list cap (5 rows)

def _rows(out, kind):
    """Drawn rows, counted by their visible label: stash messages / branch names."""
    return out["viewText"].count("parked " if kind == "stash" else "br-")


def _stash_repo(tmp_path, name, n):
    root = clean_repo(str(tmp_path / name))
    for i in range(n):
        _put(root, "README.md", f"edit {i}\n")
        git(root, "stash", "push", "-q", "-m", f"parked {i}")
    return root


def _n_worktrees(tmp_path, name, n):
    root = clean_repo(str(tmp_path / name))
    for i in range(n):
        git(root, "worktree", "add", "-q", "-b", f"br-{i}", str(tmp_path / f"{name}-{i}"))
    return root


def test_stashes_cap_at_five_with_see_all_toggle(reader, tmp_path):
    root = _stash_repo(tmp_path, "cap-st", 7)
    opened = [{"titleIncludes": "Expand stashes"}]
    out = render(reader, root, tmp_path, actions=opened)
    _assert_painted(out, "7 stashes")
    assert _rows(out, "stash") == 5
    assert "See all 7" in out["viewText"]
    assert "7" in out["viewText"]  # the header count stays the full count

    out = render(reader, root, tmp_path, actions=opened + [{"buttonText": "See all 7"}])
    _assert_painted(out, "7 stashes expanded")
    assert _rows(out, "stash") == 7
    assert "Show less" in out["viewText"] and "See all" not in out["viewText"]


def test_stashes_at_or_under_five_have_no_toggle(reader, tmp_path):
    root = _stash_repo(tmp_path, "cap-st5", 5)
    out = render(reader, root, tmp_path, actions=[{"titleIncludes": "Expand stashes"}])
    _assert_painted(out, "5 stashes")
    assert _rows(out, "stash") == 5
    assert "See all" not in out["viewText"]


def test_worktrees_cap_at_five_with_see_all_toggle(reader, tmp_path):
    root = _n_worktrees(tmp_path, "cap-wt", 7)
    opened = [{"titleIncludes": "Expand worktrees"}]
    out = render(reader, root, tmp_path, actions=opened)
    _assert_painted(out, "7 worktrees")
    assert _rows(out, "wt") == 5
    assert "See all 7" in out["viewText"]

    out = render(reader, root, tmp_path, actions=opened + [{"buttonText": "See all 7"}])
    _assert_painted(out, "7 worktrees expanded")
    assert _rows(out, "wt") == 7
    assert "Show less" in out["viewText"]


def test_worktrees_at_or_under_five_have_no_toggle(reader, tmp_path):
    root = _n_worktrees(tmp_path, "cap-wt5", 5)
    out = render(reader, root, tmp_path, actions=[{"titleIncludes": "Expand worktrees"}])
    _assert_painted(out, "5 worktrees")
    assert _rows(out, "wt") == 5
    assert "See all" not in out["viewText"]


def test_clear_clean_counts_hidden_worktree_rows(reader, tmp_path):
    root = _n_worktrees(tmp_path, "cap-cc", 7)
    payload = reader.main(file=root, op="worktrees")
    for w in payload["worktrees"]:
        if not w.get("main"):
            w["dirty_files"], w["unpushed"] = 0, 0
    out = render(reader, root, tmp_path, actions=[{"titleIncludes": "Expand worktrees"}],
                 extra_payloads={"worktrees": payload})
    _assert_painted(out, "clear clean over hidden rows")
    assert _rows(out, "wt") == 5
    assert "Clear clean (7)" in out["viewText"], out["viewText"]


def test_a_merged_worktree_row_says_merged_not_unpushed(reader, tmp_path):
    root, wt = _linked_worktree_repo(tmp_path, "wt-merged")
    detailed = reader.main(file=root, op="worktrees", details=True)
    for w in detailed["worktrees"]:
        if w["path"] == wt:
            w["unpushed"], w["merged"] = 0, True
    out = render(reader, root, tmp_path,
                 extra_payloads={"worktrees": detailed},
                 actions=[{"titleIncludes": "Expand worktrees"}])
    _assert_painted(out, "merged worktree row")
    assert "merged" in out["viewText"], out["viewText"]
    assert "unpushed" not in out["viewText"], out["viewText"]
