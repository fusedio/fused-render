"""Source-contract tests for the git SCM view's runPython CHANNELS (§33).

`fused.runPython` supersedes by channel, and the default channel is the `.py`
PATH (`static/runtime.js`: `const key = opts.key === undefined ? pyPath : opts.key`).
Superseding is not a cancel — the older call is handed a promise that never
settles ("hang forever so the stale continuation never runs"). That is exactly
right for a stale repaint and fatal for a CONCURRENT read.

This view reads one `log.py` several different ways, so the rule matters here in
a way it did not for the read-only history view that preceded it (which only ever
had one call in flight). The bug these tests exist to prevent shipped once and
cost an afternoon to find, because every symptom pointed away from the cause:

    await Promise.all([
      fused.runPython(READER, { op: "overview" }),   # same channel…
      fused.runPython(READER, { op: "stashes"  }),   # …so this kills the one above
    ])

The stashes call superseded the overview call, the overview promise never
resolved, `Promise.all` never settled, and the page sat on its skeleton forever.
Nothing anywhere reported a problem: **both** HTTP requests were answered `200`,
the reader was correct and fast in isolation, there was no console error, no
rejected promise and no traceback overlay — the view simply never painted. A
DOM-level reproduction of the same script outside the shell renders it fine,
because the deadlock lives in the runtime's channel bookkeeping and not in the
view's logic at all.

So the contract is pinned in the source rather than left to a browser: every
reader call names its own channel. `chan(op)` keys on the op, which keeps the
half of superseding the view WANTS (a newer overview cancels an older overview)
while removing the half that deadlocks it (overview vs stashes).
"""
import os
import re

TEMPLATE = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "fused_render", "templates", "git", "template.html")


def _source():
    with open(TEMPLATE, encoding="utf-8") as handle:
        return handle.read()


def _run_python_calls(source):
    """Every `fused.runPython(` call site, as (target, argument text).

    Scanned with a brace/paren walk rather than a regex over the whole call:
    the argument lists here span lines and contain nested object literals, so a
    lazy regex would stop at the first `)` inside `{ ... }` and report an
    argument list that is not the one in the file.
    """
    calls = []
    for match in re.finditer(r"fused\.runPython\(", source):
        i = match.end()
        depth, start = 1, i
        while i < len(source) and depth:
            if source[i] in "([{":
                depth += 1
            elif source[i] in ")]}":
                depth -= 1
            i += 1
        args = source[start:i - 1]
        calls.append((args.split(",", 1)[0].strip(), args))
    return calls


def test_the_view_actually_makes_several_reads_of_one_module():
    """The premise. If this ever stops being true the rest is vacuous."""
    calls = _run_python_calls(_source())
    reader_calls = [args for target, args in calls if target == "READER"]
    assert len(reader_calls) >= 2, (
        "expected the view to read log.py several ways; found "
        f"{len(reader_calls)} — has the view been restructured?")


def test_every_reader_call_names_its_own_channel():
    """No reader call may ride the DEFAULT channel.

    The default is the module path, so two of them in flight together is the
    deadlock in this module's docstring. `chan(op)` is the only sanctioned way
    to name one, so that the keys stay derived from the op rather than being
    hand-typed strings that can silently collide.
    """
    offenders = []
    for target, args in _run_python_calls(_source()):
        if target != "READER":
            continue
        if "chan(" not in args:
            offenders.append(" ".join(args.split())[:100])
    assert not offenders, (
        "these fused.runPython(READER, …) calls ride the default channel (the "
        ".py path), so any two of them in flight together deadlock — the older "
        "one is superseded and its promise never settles. Pass chan(\"<op>\"):\n  "
        + "\n  ".join(offenders))


def test_concurrent_reads_are_on_distinct_channels():
    """A `Promise.all` of reader calls must not repeat a channel.

    The guard above proves each call names a channel; this proves the names are
    different where it counts. Two calls both saying `chan("overview")` would
    satisfy the first test and deadlock exactly as before.
    """
    source = _source()
    for block in re.finditer(r"Promise\.all\(\[(.*?)\]\)", source, re.S):
        body = block.group(1)
        if "runPython" not in body:
            continue
        channels = re.findall(r"chan\(\s*\"([^\"]+)\"\s*\)", body)
        calls = body.count("fused.runPython(")
        assert len(channels) == calls, (
            "a Promise.all runs "
            f"{calls} runPython call(s) but names {len(channels)} channel(s); "
            "an unnamed one rides the default channel and deadlocks the rest")
        assert len(set(channels)) == len(channels), (
            f"two concurrent reads share a channel {channels} — the second "
            "supersedes the first and the first never settles")


def _function_body(source, signature):
    """The `{ ... }` body of a top-level function, by brace-depth walk — the
    same technique `_run_python_calls` uses for argument lists, needed here
    because these bodies span many lines and contain their own nested
    object literals that a lazy regex would stop inside."""
    start = source.index(signature) + len(signature)
    open_brace = source.index("{", start)
    depth, i = 1, open_brace + 1
    while i < len(source) and depth:
        if source[i] == "{":
            depth += 1
        elif source[i] == "}":
            depth -= 1
        i += 1
    return source[open_brace + 1:i - 1]


def test_publish_never_runs_without_an_explicit_visibility():
    """The radios open unchecked (§ toolbar's Publish-to-GitHub dialog) — no
    default, because a "private" nobody chose is not a decision this app may
    make for someone's code. The button's own `disabled` mirrors that, but a
    disabled attribute is a suggestion a synthetic click can still bypass; the
    real enforcement has to live in the handler that actually calls gh.
    """
    body = _function_body(_source(), "async function ghPublishClick(repo)")
    guard = re.search(r"if\s*\(([^)]*)\)\s*return;", body)
    assert guard, f"ghPublishClick has no early-return guard at all:\n{body[:200]}"
    assert "ghVisibility" in guard.group(1), (
        "ghPublishClick's guard does not mention ghVisibility, so a click "
        f"with no radio picked could still reach the fetch: {guard.group(1)}")
    # And the guard has to run BEFORE the network call, not merely exist
    # somewhere in the function.
    assert body.index(guard.group(0)) < body.index("/api/github/publish")


def test_the_publish_button_only_replaces_the_dead_remote_slot():
    """The toolbar's remote group is one morphing button choosing among five
    mutually exclusive states (§ toolbar). Only the `!remote` branch is new
    here — the four branches for when a remote already exists must still
    read exactly as they did, so this pins the new branch's shape without
    touching (or needing to touch) the others.
    """
    source = _source()
    branch = _function_body(source, "if (!remote)")
    assert "panel-publish" in branch, (
        "the no-remote branch no longer wires up the publish action key")
    assert "Publish to GitHub" in branch, branch
    # The dead end this replaces was a button with nothing behind it; the
    # live version must not reintroduce that by disabling itself.
    assert "disabled: true" not in branch, (
        "the no-remote branch disables its own button — this is the slot "
        "that used to be a dead end and must render usable: " + branch)
    assert "disabled:" not in branch, (
        "the no-remote branch passes a `disabled` option at all, so it is "
        "either always- or conditionally-disabled rather than a plain "
        "enabled action: " + branch)

    # The branches for when a remote DOES exist are untouched: still exactly
    # the four labels this bar already spoke, still switched on the same
    # `behind`/`ahead`/`canPush` reads `!remote` sits beside.
    for label in ("Get latest", "Send", "Publish branch", "Check for updates"):
        assert label in source, (
            f"the existing remote-exists label {label!r} is gone from the "
            "toolbar — an unrelated edit touched a branch this task was "
            "not supposed to change")


def test_the_escape_hatches_never_touch_the_github_api():
    """The two escape hatches (§ publish modal's `ghHatchesNode`) exist for a
    repository this modal's gh-driven flow was never going to reach — one
    already created by hand on github.com, one pointing somewhere that is
    not GitHub at all. Both share one handler, `ghHatchConnectClick(url,
    errorContext)`, which must run only `remote_add` then `push`, the same
    two ops the toolbar's own "Publish branch" button already calls, and
    must never call `ghFetch` or any `/api/github/*` endpoint — that is what
    lets them work even when the status poll reports `gh` missing.
    """
    source = _source()
    signature = "async function ghHatchConnectClick(url, errorContext)"
    body = _function_body(source, signature)
    assert '"remote_add"' in body, (
        f"{signature} never calls the remote_add op:\n{body}")
    assert '"push"' in body, (
        f"{signature} never calls the push op:\n{body}")
    assert "ghFetch" not in body, (
        f"{signature} calls ghFetch — an escape hatch must not touch "
        f"the GitHub API at all:\n{body}")
    assert "/api/github" not in body, (
        f"{signature} references a /api/github endpoint directly:\n{body}")

    # Both hatches (the "already made it on github.com" one and the
    # "connect a different remote" one) must route through this one shared
    # handler rather than reintroducing a duplicate — each with its own
    # errorContext string, since that is the only thing that used to tell
    # the two apart.
    assert source.count("ghHatchConnectClick(") >= 2, (
        "expected at least one definition and one call site for "
        "ghHatchConnectClick, but found fewer — a duplicate hatch handler "
        "may have crept back in")
    assert "Could not connect that repository" in source
    assert "Could not connect that remote" in source


def _identity_branch(source):
    start = source.index('else if (state === "identity") {')
    end = source.index('else if (state === "commits")', start)
    return source[start:end]


def test_identity_step_survives_a_repaint():
    """`ghTick` calls `draw(true)` every `GH_POLL_MS`, rebuilding the whole
    panel from scratch. The "identity" step's name/email fields must read
    their value from module-level state (the same pattern the "ready" step's
    `ghName` already uses below), not from a plain local that a fresh render
    would reset to empty — a local can't survive the rebuild, so a repaint
    mid-keystroke would silently erase whatever was typed and the step could
    never be completed.
    """
    branch = _identity_branch(_source())
    assert "value: ghIdentityName" in branch, (
        "the name field is not seeded from module-level state, so a repaint "
        f"resets it to empty:\n{branch}")
    assert "value: ghIdentityEmail" in branch, (
        "the email field is not seeded from module-level state, so a "
        f"repaint resets it to empty:\n{branch}")
    assert "ghIdentityName = name.value" in branch, (
        "typing into the name field never writes back to the module-level "
        f"state that survives the next repaint:\n{branch}")
    assert "ghIdentityEmail = email.value" in branch, (
        "typing into the email field never writes back to the module-level "
        f"state that survives the next repaint:\n{branch}")


def test_identity_step_focuses_only_once_per_session():
    """A repaint from a poll tick must not yank the caret out of a field the
    user is mid-typing into — `focusSoon` may only run gated behind a
    once-per-session flag, the same pattern the "ready" step's
    `ghReadyFocusDone` already uses, never unconditionally on every render.
    """
    branch = _identity_branch(_source())
    guarded = re.search(
        r"if\s*\(!ghIdentityFocusDone\)\s*\{\s*focusSoon\(name\);\s*"
        r"ghIdentityFocusDone\s*=\s*true;\s*\}", branch)
    assert guarded, (
        "focusSoon(name) is not gated behind a once-per-session "
        f"ghIdentityFocusDone flag:\n{branch}")


def test_checkout_lives_in_the_previewing_banner_and_sends_app_restore():
    """D744: Checkout is only ever reachable through an active preview — the
    banner (`if (previewed) { ... }`) is the one place its button lives, so a
    rollback can never be armed against a version nobody looked at. The write
    itself now happens in `pendingConfirm`'s `app_restore` branch (mounted at
    the page root as a modal), which re-derives the same "still the version
    being previewed" guard from `ask` and `previewed` on its own."""
    source = _source()
    body = _function_body(source, "if (previewed) ")
    assert 'confirmable("app_restore:" + previewed' in body, body
    assert "Checkout" in body, body
    branch = _function_body(source, 'if (op === "app_restore") ')
    assert "sha: previewed" in branch, branch
    assert "rest !== previewed" in branch, branch


def test_revert_appears_on_the_expanded_commit_and_sends_its_own_sha():
    """The Revert control is built where the selected commit's diff is
    (`loadDiff`'s `rev` branch), and arms with the SELECTED commit's sha, not
    whatever happens to be previewed elsewhere. The write itself now happens
    in `pendingConfirm`'s `revert` branch (mounted at the page root as a
    modal), which re-derives the same "still the commit actually selected"
    guard from `ask` and `selectedRev()` on its own."""
    source = _source()
    body = _function_body(source, "async function loadDiff(data)")
    assert 'confirmable("revert:" + rev' in body, body
    assert "Revert" in body, body
    branch = _function_body(source, 'if (op === "revert" || op === "reset") ')
    assert "sha !== selectedRev()" in branch, branch
    assert 'run("revert:" + sha, { op: "revert", sha }' in branch, branch


def test_app_restore_and_revert_are_destructive_in_the_views_own_mirror():
    """`DESTRUCTIVE` (JS) mirrors `DESTRUCTIVE_OPS` (ops.py) — both new write
    ops belong in it or `pendingConfirm` silently drops their `ask=` key."""
    source = _source()
    match = re.search(r"const DESTRUCTIVE = new Set\(\[([^\]]*)\]\);", source)
    assert match, "the DESTRUCTIVE set is missing or changed shape"
    ops = [o.strip().strip('"') for o in match.group(1).split(",")]
    assert "app_restore" in ops, ops
    assert "revert" in ops, ops


def test_checkout_confirmation_names_its_narrower_scope():
    """Checkout only ever touches the app folder — its confirmation text has
    to say so, in the user's own terms, unlike Revert's (repo-wide)."""
    body = _function_body(_source(), "if (previewed) ")
    assert "not touched" in body, body


def test_revert_confirmation_says_it_is_repo_wide():
    body = _function_body(_source(), "async function loadDiff(data)")
    assert "repository" in body, body


def test_the_preview_control_is_never_hover_gated_in_css():
    """D744: the eye used to be `opacity: 0` at rest and only `opacity: 1`
    under `.line:hover` / `:focus-visible`. Now it must be visible with no
    hover qualifier on its base rule at all — hover/focus may still change
    its COLOR, but never its presence.
    """
    source = _source()
    rule = re.search(r"\.row \.inline-eye \{([^}]*)\}", source)
    assert rule, "the .row .inline-eye rule is gone"
    body = rule.group(1)
    assert "opacity" not in body, (
        f"the base .inline-eye rule still gates visibility with opacity: {body}")
    assert "pointer-events: none" not in body, (
        f"the base .inline-eye rule still disables pointer events: {body}")
    assert ".line:hover .row .inline-eye" not in source, (
        "a hover-qualified rule still exists for .inline-eye's visibility")


def test_chan_derives_the_key_from_the_module_and_the_op():
    """`chan` must not collapse to a constant.

    A `chan` that ignored its argument would pass every test above while
    putting every call back on one channel.
    """
    source = _source()
    match = re.search(r"const chan = \(op\) => \(\{ key: ([^}]+) \}\)", source)
    assert match, "chan() is missing or has changed shape"
    body = match.group(1)
    assert "op" in body, f"chan() ignores its op argument: {body}"
    assert "READER" in body, (
        f"chan() does not namespace by module, so a key could collide: {body}")


def test_worktrees_read_has_its_own_channel_and_starts_folded():
    """The third concurrent read needs a channel of its own (see `chan`), and the
    section starts folded like Stashes."""
    source = _source()
    assert source.count('chan("worktrees")') >= 2
    assert re.search(r'const folded = new Set\(\[[^\]]*"worktrees"', source)
