"""A throttled "has origin moved?" check for the folder an app was just
opened in, plus (below) the opt-in update/switch mutations the activity
card's repo rows offer (SPEC §33 / §36).

WHEN THIS RUNS. `note_app_opened` has two callers, both "an app is being
opened": GET /render's D301 block (server/routers/render.py), right beside
`record_app_open`, inside the same `_preview != "1" and not
_referred_by_preview(referer)` guard; and GET /api/apps/entry with the
explicit `opened=1` the explorer's Listing sends when it opens a folder (the
listing never renders the entry page, and its companion panes are `_noopen=1`,
so without this a folder visit never pulled). The folder trigger does NOT
record recency. Other /api/apps/entry callers (thumbnails, menus, probes)
omit `opened` and trigger nothing. It is deliberately NOT triggered from
/api/fs/list: that is the hook `fused_render.index.freshness.note_folder_opened`
uses, gated on the file index's own `indexing_enabled()` pref
(server/routers/index.py), and it fires once per directory LISTING rather
than once per app open. Borrowing that hook would put git notifications
behind an unrelated switch and make the throttle — not the trigger — carry
all the load of a page that lists a folder every second.

AN OPEN IS NEVER DROPPED. If the process-wide slot is busy the path is parked
(`_pending`, deduped, bounded) and the next release of the slot runs it,
chained one at a time; the per-root throttle still applies when it runs.

WHY A NEW MODULE, MIRRORING RATHER THAN IMPORTING `templates/git/ops.py`.
`ops.py` is reached only as `fused.runPython("./ops.py")` from inside the
git companion's iframe (template.html) — the React activity card has no
route to it, and it is exec'd standalone with no `fused_render` import
allowed (SPEC PY-15), so a server-side caller cannot import it either. This
is the same shape `server/routers/git_snapshot.py` and `server/routers/
git_repos.py` already use for the same reason: the non-interactive git
environment and the repo-root resolution below are
DUPLICATED from `ops.py`/`log.py` on purpose, each noting its twin. Keep them
in step.

THE THROTTLE. Keyed on the repo ROOT, not the app folder, so several apps
inside one repo share one entry — opening app after app in a monorepo must
not fetch once per app. One check per repo per CHECK_TTL_S, and one
background slot for the whole process (its own semaphore, distinct from
`server/routers/index.py`'s `_freshness_slot`, so a git fetch and an index
freshness check never contend for the same slot). The check always returns
immediately; the real work — if any — runs off the request thread.

SILENCE ON FAILURE IS DELIBERATE. An unreachable remote, a repo with no
`origin`, a repo git itself refuses to talk to — all of these record
nothing and raise nothing. A background check that nagged about a
misconfigured remote would be worse than one that says nothing; the git
companion is where a fetch error is visible.

AUTO-SYNC (the "auto-sync" section below, on by default; the
`git_auto_sync_enabled` pref turns it off, restoring everything above
exactly). The background check now fast-forwards the default branch itself,
and `schedule_sync` pushes after app-made commits. Still silent: offline,
no remote, HEAD not on the default branch. NOT silent, because nothing was
changed and the user must decide: a dirty tree, a divergence, a rejected
push, an auth failure. Those are recorded as one standing failure per repo
(`sync_failures`, served by GET /api/git-upstream) until dismissed or a
later sync succeeds. It only ever fast-forwards: never merge, rebase or force.

"""
import contextlib
import logging
import os
import re
import subprocess
import threading
import time

logger = logging.getLogger(__name__)


# ------------------------------------------------------------------ git plumbing
#
# Mirrors templates/git/ops.py's `_git_bin`/`_ENV`/`_popen_kwargs`/`_run`
# (not imported — see the module docstring). The env is the fetch/pull subset
# of ops.py's: non-interactive, no GUI credential prompt, no LFS smudge for a
# ref we are only counting commits on. `GIT_OPTIONAL_LOCKS=0` is deliberately
# ABSENT here too, for ops.py's own reason: a fetch takes the lock it needs
# regardless, and the flag would only misstate what this does.

_GIT_BIN = None


def _git_bin():
    # One resolver for the whole process — see app_git._git_bin.
    from fused_render.shell import git_tools
    return git_tools.git_bin()


_ENV = {
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_ASKPASS": "",
    "SSH_ASKPASS": "",
    "GCM_INTERACTIVE": "Never",
    "GIT_LFS_SKIP_SMUDGE": "1",
    "GIT_EDITOR": "false",
    "GIT_SEQUENCE_EDITOR": "false",
}

# A network call (fetch) gets more headroom than a purely local one (rev-list,
# symbolic-ref, status) — both use this one bound for simplicity; a check that
# hangs past it is exactly the "unreachable remote" case this stays silent
# about.
TIMEOUT_S = 20.0

# How long a repo's last check is trusted before another app open in it is
# worth a fresh fetch. A few minutes: short enough that reopening an app
# notices a just-pushed change soon, long enough that opening several apps in
# one repo (or the same app repeatedly) costs one fetch, not one per open.
CHECK_TTL_S = 300.0

# How long `force_check` (an explicit Doctor-modal open, not routine render
# traffic) will block the calling thread waiting for a fresh fetch before
# giving up and handing back whatever's cached. Short enough that a slow or
# hung remote can never make the modal feel stuck; the fetch itself keeps
# running past this budget under its own TIMEOUT_S, and `repo_state_for`
# picks up the answer once it lands (see `force_check`'s docstring).
DOCTOR_TIMEOUT_S = 3.0


def _popen_kwargs():
    return {
        "env": {**os.environ, **_ENV},
        "stdin": subprocess.DEVNULL,
        # Absolute argv[0] (via _git_bin), close_fds=False and no cwd= together
        # are what keep CPython on the posix_spawn path instead of fork() —
        # see the note in templates/git/ops.py above its own _popen_kwargs. A
        # fork with libproj resident in this process dies with SIGSEGV before
        # exec, silently, which is worse here than a normal git failure: it
        # would look exactly like "unreachable remote" and never log.
        "close_fds": False,
    }


# The contribution loop's rule for every fused git call on a contrib repo
# (docs/CONTRIB_LOOP.md §16.12, replay.SAFE_CONFIG's twin): no repo-configured
# fsmonitor command, no hooks — `.git/config` and `.git/hooks` are writable by
# the app and by Claude sessions in the folder. Applied (1) always by the
# read-only plumbing helpers the engine shares (`_run_safe`: no hook runs and
# no fsmonitor is asked for those commands, so a record-less repo sees no
# difference), and (2) to every call inside `contrib_git()` — the sync of a
# recorded copy (`_sync_locked`) and any contrib caller that wraps its work.
# A repo with no record keeps today's plain sync, its own hooks included.
# The user's global attributes file is off too (it could select a filter or
# merge driver for a stranger's files); the repo-local keys `-c` cannot
# switch off are refused by the engine (`replay.config_hazards`).
SAFE_CONFIG = ("-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null",
               "-c", "core.attributesFile=/dev/null")
_contrib_ctx = threading.local()


@contextlib.contextmanager
def contrib_git():
    """Every `_run` on this thread inside the block carries SAFE_CONFIG."""
    prev = getattr(_contrib_ctx, "on", False)
    _contrib_ctx.on = True
    try:
        yield
    finally:
        _contrib_ctx.on = prev


def _run_safe(root, *args, timeout=TIMEOUT_S):
    return _run(root, *SAFE_CONFIG, *args, timeout=timeout)


def _no_git():
    """True when the git `_git_bin()` would run is not a real one — on a Mac
    without the Command Line Tools, the xcode-select shim. Compared, never
    run: running it pops Apple's install dialog, once per call, and this
    module's calls come from every app open. A real git `git_bin()` already
    found answers False with no probe."""
    from fused_render.shell import git_tools
    return _git_bin() in (git_tools.SHIM, "git") and git_tools.missing()


def _run(root, *args, timeout=TIMEOUT_S):
    """One bounded git call; `(returncode, stdout, stderr)`, or None when git
    could not even be run (missing, timed out, OS-level spawn failure). No
    real git is None WITHOUT a spawn (`_no_git`): the silent "could not run"
    every background caller already treats as nothing to do."""
    if _no_git():
        return None
    if getattr(_contrib_ctx, "on", False) and args[:2] != SAFE_CONFIG[:2]:
        args = (*SAFE_CONFIG, *args)
    try:
        proc = subprocess.run(
            [_git_bin(), "-C", root, *args],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            timeout=timeout, **_popen_kwargs(),
        )
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError):
        return None
    return proc.returncode, proc.stdout, proc.stderr


def _out(result):
    return result[1].decode("utf-8", "replace").strip() if result else ""


def _ok(result):
    return result is not None and result[0] == 0


# ------------------------------------------------------------------------ locate


def repo_root(path):
    """The work-tree root containing `path`, or None — not inside a repo, git
    unavailable."""
    if not path:
        return None
    cwd = path if os.path.isdir(path) else os.path.dirname(path)
    if not cwd or not os.path.isdir(cwd):
        return None
    result = _run(cwd, "rev-parse", "--show-toplevel")
    if not _ok(result):
        return None
    top = _out(result)
    return os.path.realpath(top) if top else None


def _default_branch(root, *, ask=True):
    """The remote's default branch name, off the `refs/remotes/origin/HEAD`
    symref a clone records, with a `remote set-head --auto` re-ask
    fallback for a clone (or a hand-init'd repo) missing that symref. None
    when there is no `origin` remote, or git cannot resolve it — either way,
    nothing to compare HEAD against. `ask=False` skips the re-ask — a
    network call — for a read that must stay local (the Claude rail's GET,
    routers/git_rail.py), answering None where the symref is missing."""
    result = _run_safe(root, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")
    if not _ok(result):
        if not ask:
            return None
        fixed = _run_safe(root, "remote", "set-head", "origin", "--auto")
        if not _ok(fixed):
            return None
        result = _run_safe(root, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")
        if not _ok(result):
            return None
    short = _out(result)
    return short.split("/", 1)[1] if "/" in short else None


def _current_branch(root):
    result = _run_safe(root, "symbolic-ref", "--quiet", "--short", "HEAD")
    return _out(result) or None if _ok(result) else None


def _fetch_one_ref(root, ref):
    """Fetch exactly one ref off `origin` — never `--all`, never every branch
    a repo happens to carry, for a check that runs on every app open."""
    return _ok(_run(root, "fetch", "--", "origin", ref, timeout=TIMEOUT_S))


def _ahead_behind_counts(root, default_branch):
    """`(ahead, behind)` — how many commits HEAD has that
    `origin/<default_branch>` does not, and vice versa. `--left-right
    --count` on the three-dot range prints "<ahead>\t<behind>" in one call
    — the reference is `templates/git/log.py:770-777`, whose own comment
    explains the three dots: two would give one combined total and lose the
    direction. Both sides are wanted here (not just `behind`, the original
    narrower call this replaced): `ahead` is what the "Fix with Claude"
    prompt (repo-updates-lib.ts's `repoFixPrompt`) needs to describe a
    refusal honestly, whatever mutation triggered it."""
    result = _run_safe(root, "rev-list", "--left-right", "--count",
                  f"HEAD...origin/{default_branch}")
    if not _ok(result):
        return None, None
    parts = _out(result).split()
    if len(parts) != 2 or not all(p.isdigit() for p in parts):
        return None, None
    return int(parts[0]), int(parts[1])


def check_repo(root):
    """One upstream check for `root`: fetch the default branch, count how far
    ahead/behind it HEAD is. Returns a result dict, or None when the remote
    couldn't be reached / resolved — silence is deliberate (module
    docstring)."""
    default_branch = _default_branch(root)
    if not default_branch:
        return None
    if not _fetch_one_ref(root, default_branch):
        return None
    _last_fetch_ok(root)
    ahead, behind = _ahead_behind_counts(root, default_branch)
    if behind is None:
        return None
    branch = _current_branch(root)
    return {
        "root": root,
        "branch": branch,
        "default_branch": default_branch,
        "on_default": branch is not None and branch == default_branch,
        "ahead": ahead or 0,
        "behind": behind,
        "checked_at": time.time(),
    }


# --------------------------------------------------------------- the mutations
#
# The two actions the repo-updates card's rows offer (SPEC §36, D555): Update
# (an --ff-only pull, primary, on the default branch); and Switch (a plain
# checkout of the default branch, primary everywhere else — offered exactly
# where Update would refuse to fast-forward, and never touching a single
# commit of the user's own). A Rebase secondary action was offered
# alongside Switch for one release and then removed (too dangerous to offer
# from a passive notice, user call — D555 amendment) rather than left as the
# card's only work-losing button. Update mirrors templates/git/ops.py's own
# `_pull` (ops.py:1096-1121, the explicit remote-and-refspec argument) and
# `_require_remote` (ops.py:827-836, the no-remote refusal) — mirrored, not
# imported, for the reason the module docstring gives. `switch_repo` has no
# such twin in ops.py — see its own docstring.


def _brief(result):
    """The lines of git's stderr worth quoting back into a refusal — same
    "pick the diagnosis, not the first N lines" idea as ops.py's `_brief`."""
    if not result:
        return ""
    text = result[2].decode("utf-8", "replace")
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    diagnostic = [line for line in lines
                  if line.lower().startswith(("fatal:", "error:", "warning:"))]
    return " ".join((diagnostic or lines)[:3])


def _refuse(reason, message, **extra):
    # `extra` carries `command` + `output` (git's COMPLETE text) for a failed
    # mutation, so Fix with Claude can quote what git really said.
    return {"ok": False, "reason": reason, "message": message, **extra}


def _is_clean(root, *, include_untracked=True):
    """Whether `root`'s working tree is clean enough to mutate.

    `include_untracked` is NOT one bound tightened for its own sake: an
    `--ff-only` pull only ever touches TRACKED refs and the index, so a
    `.venv/`, build output, or a scratch file sitting untracked in the tree
    can never conflict with it — `update_repo`/`switch_repo` both pass
    `include_untracked=False` so a repo that would otherwise never be able
    to update or switch from this card (an ordinary repo with an ordinary
    gitignored build dir) isn't refused over files neither mutation will
    ever touch. The stricter, untracked-inclusive default here exists for a
    mutation that replays commits by checking out each one in turn, where an
    untracked file colliding with a path one of those commits touches is a
    real way to lose it — worth refusing up front rather than discovering it
    mid-operation, should this module ever grow one.
    """
    args = ["status", "--porcelain"]
    if not include_untracked:
        args.append("--untracked-files=no")
    result = _run(root, *args)
    if not _ok(result):
        return False  # unknown status — never mutate a repo we cannot read
    return not _out(result)


def _real_gitdir(root):
    """The actual git directory for `root` — a plain subdirectory for an
    ordinary checkout, but a DIFFERENT, shared directory for a LINKED
    WORKTREE, where `root/.git` is a FILE (`gitdir: /path/to/real/gitdir`),
    not a directory. `os.path.isdir(root, ".git")` is blind to that shape —
    it answers False for every linked worktree, silently — which is exactly
    how a conflicted rebase inside one went undetected by
    `_operation_in_flight` below. `git rev-parse --absolute-git-dir` asks
    git itself, which already resolves this correctly for both shapes, so
    nothing here has to special-case `.git`-as-file by hand. None on any
    failure (git missing, `root` not a repo) — the same silent-on-uncertainty
    posture the rest of this preflight uses, never a raise."""
    result = _run_safe(root, "rev-parse", "--absolute-git-dir")
    if not _ok(result):
        return None
    return _out(result) or None


def _operation_in_flight(root):
    """Which multi-step git operation `root` is already mid-way through, if
    any. Mirrors `templates/git/log.py`'s `_operation_in_flight` in every
    other respect (that module's own twin of this) — `rebase-merge`/
    `rebase-apply` are checked FIRST because a conflicted rebase step also
    writes `MERGE_HEAD`, and asking about single refs first would misreport
    the step's PARENT operation as a plain merge. Every name log.py's
    version reports is kept here, not just `rebase`: a rebase left in
    flight — by a terminal, the git companion, anything — is still
    something this module must notice and name accurately, same as a
    merge/cherry-pick/revert started some OTHER way, rather than folding
    any of them into the generic "dirty" refusal. UNLIKE log.py's twin,
    this one resolves the
    real gitdir via `_real_gitdir` rather than assuming `root/".git"` is a
    directory, so it (and only it, for now — log.py's copy has the same
    blind spot, pre-existing on main and out of scope here) still finds
    these markers inside a linked worktree."""
    gitdir = _real_gitdir(root)
    if gitdir is None:
        return None
    for sub in ("rebase-merge", "rebase-apply"):
        if os.path.isdir(os.path.join(gitdir, sub)):
            return "rebase"
    for marker, name in (("MERGE_HEAD", "merge"),
                         ("CHERRY_PICK_HEAD", "cherry-pick"),
                         ("REVERT_HEAD", "revert")):
        if os.path.exists(os.path.join(gitdir, marker)):
            return name
    return None


def _mutation_preflight(root, *, include_untracked=True, allow_detached=False):
    """Every check both mutations need before touching anything: the repo
    still exists, isn't already mid an
    operation left in flight — a rebase may be in progress for any reason,
    not only one this module started — has a clean working tree, an
    attached branch (unless `allow_detached`), and a
    resolvable `origin` with a default branch. Returns `(branch,
    default_branch, refusal)` — the third is None on success; `branch` is
    also None on success exactly when `allow_detached=True` was passed AND
    HEAD is detached — the one case a None `branch` is not itself a
    refusal.

    `allow_detached` exists ONLY for `switch_repo` (task 9, code review
    2026-08-27): `check_repo` reports a detached HEAD as `on_default:
    False`, which makes Switch the row's PRIMARY action — and a `switch_repo`
    that then refused with "detached" would make that primary button a
    guaranteed dead end, since a checkout of the default branch is exactly
    what RESOLVES a detached HEAD, not something it needs to be attached
    already to do. `update_repo` acts ON the current branch (a pull
    fast-forwards it), so "there is nothing to update" stays the right
    refusal for it — only `switch_repo` passes `allow_detached=True`."""
    if not os.path.isdir(root):
        return None, None, _refuse("missing", f"{root} no longer exists.")
    operation = _operation_in_flight(root)
    if operation is not None:
        # Checked BEFORE the dirty check on purpose: a mid-rebase tree
        # normally has unmerged paths of its own, which `_is_clean` would
        # otherwise report as ordinary "uncommitted changes" — the wrong
        # diagnosis (this isn't an edit to commit or discard) and the wrong
        # instruction (there is no tree state the dirty refusal's own
        # wording can be resolved into; the only way out is finishing or
        # aborting the operation already in progress).
        return None, None, _refuse(
            "in-progress",
            f"This repository is already in the middle of a {operation} — "
            "resolve it (the git panel's conflict view, or a terminal) "
            "before trying again.")
    if not _is_clean(root, include_untracked=include_untracked):
        return None, None, _refuse(
            "dirty", "This repository has uncommitted changes — commit, "
            "stash, or discard them first.")
    branch = _current_branch(root)
    if not branch and not allow_detached:
        return None, None, _refuse(
            "detached", "HEAD is detached, so there is nothing to update. "
            "Check out a branch first.")
    if not _ok(_run(root, "remote", "get-url", "origin")):
        return None, None, _refuse(
            "no-remote", "This repository has no origin remote to talk to.")
    default_branch = _default_branch(root)
    if not default_branch:
        return None, None, _refuse(
            "no-remote",
            "origin has no default branch this app could resolve.")
    return branch, default_branch, None


def _kind_of(root):
    """The contribution loop's recorded kind of `root` (`classify.kind_of`:
    a store read, no network, whatever the flags) — `"github"`, `"own"`,
    `"scratch"` or None. None on any error (no record: today's behaviour)."""
    try:
        from fused_render.contrib import classify
        return classify.kind_of(root)
    except Exception:  # noqa: BLE001
        return None


def _is_github(root):
    """Whether `root` is a GitHub-link copy (docs/CONTRIB_LOOP.md §16.0 P1):
    the contribution engine keeps it on its author's latest, so it is never
    this module's to update, switch, fetch or push — the plain `--ff-only`
    pull would fail against the user's own commits on top, or move the
    branch behind the engine's back, and a plain push would send them to
    the author. A `marketplace` copy (§18.4) is the same: the engine keeps
    it on its approved commit. So is a folder with NO record that carries
    fused's copy marker (`fused.kind`, `classify.is_marked`) — a Finder
    duplicate whose record `classify.claim_marked` refuses to build (M4): a
    plain Switch or pull there would land the author's unreviewed tip."""
    kind = _kind_of(root)
    if kind in ("github", "marketplace"):
        return True
    return kind is None and _is_marked(root)


def _is_marked(root):
    """`classify.is_marked` (one repo-local config read); False on any error."""
    try:
        from fused_render.contrib import classify
        return classify.is_marked(root)
    except Exception:  # noqa: BLE001
        return False


_FOLLOWS_REFUSAL = ("Fused keeps this app up to date with its author's latest "
                    "version by itself — there is nothing to do here.")


def _record(result):
    if result is not None:
        if _card_hidden(result["root"], result):
            # No Update/Switch card (known_repos) for a copy the engine keeps.
            with _state_lock:
                _state.pop(result["root"], None)
            return
        with _state_lock:
            _state[result["root"]] = result


def _refresh_after_mutation(root, *, keep_on_failure=False, known_update=None):
    """Re-check `root` right after a successful `update`/`switch`, so its
    row clears (or updates) without waiting out CHECK_TTL_S. On SUCCESS the
    row is always replaced wholesale with `check_repo`'s fresh result, for
    both mutations alike.

    On FAILURE the two diverge (Bugbot finding, code review 2026-08-27).
    `update_repo` (default, `keep_on_failure=False`) drops the entry
    outright: it only succeeds by fast-forwarding onto `origin/<default>`,
    so once it has actually succeeded a stale `behind > 0` row with an
    Update button standing is a LIE — the very commits it claims are still
    missing already landed — and that lie is worse than the row briefly
    vanishing until the next background check restores it correctly.

    `switch_repo` passes `keep_on_failure=True` because that lie does not
    apply to it: a checkout never claims to have caught the branch up, and
    landing on the default branch is EXPECTED to still be behind — that is
    the very reason the row offered Switch in the first place. Dropping the
    row here doesn't correct a lie, it just makes the follow-up "you're on
    the default branch now, and it's still behind — Update" row silently
    fail to appear after a transient network blip on an already-successful
    switch. So the row survives, patched with `known_update` — fields the
    CALLER already knows locally, from the checkout that just succeeded,
    without needing the network round trip that just failed (`switch_repo`
    passes `branch`/`on_default`, since it just changed HEAD itself). Ahead/
    behind/checked_at are deliberately left at their pre-mutation values:
    no fresher numbers exist yet, and guessing would be its own kind of lie.
    Silently does nothing if the root had no prior entry (nothing to patch)."""
    result = check_repo(root)
    if result is not None:
        _record(result)
        return
    # THE THROTTLE STAMP GOES WITH THE STATE (finding 6, code review
    # 2026-08-27). `_checked[root]` was left standing here while `_state`
    # was dropped below, so nothing could re-populate the entry until
    # `CHECK_TTL_S` (five minutes) elapsed — and in the meantime
    # `is_known_repo` was False, so every POST for a repo the card had just
    # shown was refused `unknown-repo`. Clearing the stamp makes the next
    # check DUE immediately, which is the honest state after a re-check that
    # failed: we no longer know this repo's position.
    with _checked_lock:
        _checked.pop(root, None)
    if keep_on_failure:
        with _state_lock:
            existing = _state.get(root)
            if existing is not None and known_update:
                _state[root] = {**existing, **known_update}
        return
    with _state_lock:
        _state.pop(root, None)


@contextlib.contextmanager
def _mutation_slot():
    """Hold the process-wide check slot for the duration of a mutation
    (finding 5, code review 2026-08-27). `note_app_opened` starts a
    `git fetch` that can run for up to `TIMEOUT_S`, and a mutation firing
    inside that window used to race it: two git processes in one repo, with
    the loser dying on "Unable to create '.../FETCH_HEAD.lock': File exists"
    and surfacing as an opaque `git-failed` the user can do nothing with.

    A BOUNDED WAIT, then an honest refusal — never an unbounded block, which
    would hang the request thread behind someone else's fetch, and never a
    non-blocking `acquire` like `note_app_opened`'s, which would refuse a
    click that only needed to wait a moment. The budget is the fetch's own
    timeout plus a small margin, so the only way to reach the refusal is a
    check that is itself already overdue to be killed.

    Yields whether the slot was acquired; releases it only if so, exactly
    once, on every exit path."""
    acquired = _check_slot.acquire(timeout=TIMEOUT_S + 5.0)
    try:
        yield acquired
    finally:
        if acquired:
            _release_check_slot()
            _drain_pending()


# The contrib engine gives a held slot up mid-sync and takes it back with a
# bound (contrib/replay.py `slot_released`). When that re-acquire times out,
# this thread no longer holds the lock — someone else does — so its holder's
# `finally` must not release it. Per thread, set only by that path.
_slot_lost = threading.local()


def _mark_slot_lost():
    _slot_lost.lost = True


def _release_check_slot():
    """Release the slot this thread took — unless the engine already lost
    it while this thread held it (`_mark_slot_lost`)."""
    if getattr(_slot_lost, "lost", False):
        _slot_lost.lost = False
        return
    _check_slot.release()


_BUSY_REFUSAL = (
    "This repository is busy with an update check — try again in a moment.")


def update_repo(root):
    """--ff-only pull of `origin/<default>` — the card's primary action, on
    the default branch. Refuses on a dirty tree, a detached HEAD, a missing
    or unresolvable remote; a non-fast-forward pull
    (should not happen for the default branch under normal use, but the tree
    may have moved between the check and the click) is reported in git's own
    words, exactly like ops.py's `_pull`."""
    if _is_github(root):
        return _refuse("contrib", _FOLLOWS_REFUSAL)
    with _mutation_slot() as slot:
        if not slot:
            return _refuse("busy", _BUSY_REFUSAL)
        branch, default_branch, refusal = _mutation_preflight(
            root, include_untracked=False)
        if refusal is not None:
            return refusal
        # HEAD MUST ACTUALLY BE ON THE DEFAULT BRANCH (finding 4, code review
        # 2026-08-27) — the most serious defect this review found, and a
        # direct contradiction of the feature's own goal ("allow users to
        # actually work on the git repos and not override their changes").
        #
        # The endpoint accepts `action: "update"` for any known root, while
        # the CARD only offers Update when `on_default` was true AT CHECK
        # TIME. Those are not the same claim. If the user checks out a
        # feature branch after the row appeared — or acts on a stale
        # snapshot — then `git pull --ff-only origin <default>` fast-forwards
        # THE BRANCH THEY ARE ON. With no local commits it does not even
        # conflict: it SUCCEEDS, silently moving the feature branch to the
        # default's tip and erasing it as a distinct point, and the old
        # success message ("Updated to origin/main") gave no hint that the
        # wrong branch had moved. `switch_repo` is the off-default action and
        # is unaffected; this refusal is `update_repo`'s alone, which is why
        # it lives here rather than in the shared preflight.
        if branch != default_branch:
            return _refuse(
                "not-default",
                f"HEAD is on {branch}, not {default_branch}. Update "
                f"fast-forwards the branch you are on, so it would move "
                f"{branch} onto origin/{default_branch} — switch to "
                f"{default_branch} first.")
        result = _run(root, "pull", "--ff-only", "--", "origin",
                      default_branch, timeout=TIMEOUT_S)
        if not _ok(result):
            return _refuse("git-failed", _brief(result) or "git pull failed.",
                           command=f"git pull --ff-only -- origin {default_branch}",
                           output=_text(result))
        _refresh_after_mutation(root)
        return {"ok": True, "op": "update", "root": root,
                "message": f"Updated to origin/{default_branch}."}


_WORKTREE_BRANCH_RE = re.compile(r"already used by worktree at '([^']+)'")


def _worktree_holding_branch(brief):
    """The path of the OTHER worktree already holding a branch a `checkout`
    just refused to switch to, parsed out of git's own "'<branch>' is
    already used by worktree at '<path>'" — or None when `brief` doesn't
    say that (`switch_repo`'s own caller). Used ONLY to name the worktree in
    a refusal, never to decide what to do about it — the refusal always
    still refuses (task 10).

    `os.path.normpath` before returning (code review, 2026-08-27): this is
    the one place in the module a path parsed out of git's OWN text reaches
    an app-authored, user-facing sentence (`_brief`'s raw-quote refusals are
    git's own words, not ours, so they are not touched here); normalizing
    at the source, rather than in every caller, is what keeps that true as
    this function grows callers."""
    match = _WORKTREE_BRANCH_RE.search(brief or "")
    return os.path.normpath(match.group(1)) if match else None


def switch_repo(root):
    """Check out the default branch — the card's PRIMARY action off the
    default branch (decision D, SPEC §36). A rebase-onto-default secondary
    action was offered alongside this for one release and then removed as
    too dangerous to offer (D555 amendment); Switch stays the only
    off-default action, and is preferred over rebasing the current branch
    onto the default for the same reason that removal gave: it never
    rewrites or replays a single commit of the user's work, so it can never
    conflict and never needs the git panel's conflict view afterward — a
    plain `git checkout` either succeeds outright or refuses, in git's own
    words, exactly the way `_brief` already surfaces for `update_repo`.
    Same preflight as `update_repo` (`include_untracked=False`): an
    ordinary checkout only ever touches tracked paths and HEAD, so an
    untracked scratch file no more blocks this than it blocks a pull.

    `allow_detached=True` too (task 9, code review 2026-08-27):
    `check_repo` reports a detached HEAD as `on_default: False`, which
    makes Switch the row's PRIMARY action for exactly that repo — and
    this is the one mutation a detached HEAD must not refuse, since
    checking out the default branch IS the resolution for it, not
    something that needs a branch already attached to run. Without this
    the row's only button was a guaranteed dead end.

    After a successful switch the repo is very likely BEHIND (that is the
    whole reason the row offered Switch), so `_refresh_after_mutation`
    finding it behind and the row reappearing with Update is intended, not
    a bug — the user is now on the default branch and Update runs from
    there.

    THE ARGUMENT ORDER (task 10, code review 2026-08-27): `default_branch`
    comes BEFORE `--`, never after. `git checkout -- <branch>` — `--`
    FIRST — makes git read `<branch>` as a PATHSPEC ("restore this path
    from the index"), not a branch to switch to, and fails with
    "pathspec '<branch>' did not match any file(s)" (this was the mistake
    in the original task handoff for this function). `git checkout
    <branch> --` — `--` LAST, saying "no pathspecs follow" — switches
    branches exactly as intended, with the same disambiguation `--` gives
    `update_repo`'s own revision argument.

    A LINKED WORKTREE (task 10) fails this deterministically, not
    occasionally: whenever `default_branch` is already checked out in
    ANOTHER worktree of the same repo — the normal state for a
    worktree-per-branch flow, including this repo's own — git refuses
    with "already used by worktree at <path>", and every off-default row
    in such a worktree would otherwise get a primary button that always
    fails. Detected here (`_worktree_holding_branch`) rather than left as
    raw git text, and refused (never silently taking some other action on
    the user's behalf; the fix is a terminal, the same as every other
    refusal this module surfaces)."""
    if _is_github(root):
        if _sources_on():
            return _refuse("contrib", _FOLLOWS_REFUSAL)
        # A GitHub-link copy's usual version is its own branch, never the
        # author's (a fetch-only mirror, §17.1 I3/I4): the engine's Go back.
        from fused_render.contrib import engine as _contrib
        out = _contrib.go_back_main(root)
        if not out.get("ok"):
            return _refuse(out.get("reason") or "failed", out.get("message") or "")
        with _state_lock:
            _state.pop(root, None)
        return {"ok": True, "op": "switch", "root": root, "message": out.get("message")}
    with _mutation_slot() as slot:
        if not slot:
            return _refuse("busy", _BUSY_REFUSAL)
        return _switch_repo_locked(root)


def _switch_repo_locked(root):
    """`switch_repo`'s body, with the mutation slot already held — split out
    only to keep that function's own docstring adjacent to its contract
    rather than buried under an indent."""
    _branch, default_branch, refusal = _mutation_preflight(
        root, include_untracked=False, allow_detached=True)
    if refusal is not None:
        return refusal
    result = _run(root, "checkout", default_branch, "--", timeout=TIMEOUT_S)
    if not _ok(result):
        brief = _brief(result)
        worktree = _worktree_holding_branch(brief)
        if worktree:
            # Plain ASCII (code review, 2026-08-27): an em-dash here can
            # render as a mojibake replacement character in a non-UTF-8 log
            # (encoding this message as ASCII raises `UnicodeEncodeError`
            # before this fix). This module's other app-authored refusal strings (the
            # "in-progress"/"dirty" messages above) carry the same em-dash
            # and are latent instances of the identical risk, left AS-IS
            # here: scoped to the one message this review flagged, not a
            # sweep of the whole module.
            return _refuse(
                "checked-out-elsewhere",
                f"{default_branch} is already checked out in another "
                f"worktree of this repository ({worktree}) - git will not "
                "check out the same branch twice.")
        return _refuse("git-failed", brief or "git checkout failed.",
                       command=f"git checkout {default_branch} --",
                       output=_text(result))
    # `keep_on_failure=True` + `known_update`: see `_refresh_after_mutation`'s
    # own docstring for why switch alone survives a failed re-check, and why
    # these two fields (not ahead/behind) are what it patches in that case —
    # they're known locally the instant the checkout above succeeds.
    _refresh_after_mutation(
        root, keep_on_failure=True,
        known_update={"branch": default_branch, "on_default": True})
    return {"ok": True, "op": "switch", "root": root,
            "message": f"Switched to {default_branch}."}


# --------------------------------------------------------------------- auto-sync
#
# The app's own commits (a Claude-turn sweep, an app create/delete/move) are
# pushed, and a behind repo is fast-forwarded when an app opens. Both go through
# `_sync_locked`. Rules, all from SPEC-git-auto-sync.md:
#   * the DEFAULT branch only: no remote, or HEAD on another branch, is a
#     silent skip;
#   * `pull --ff-only` and a plain `push`, never a merge, rebase, stash or
#     force. A dirty tree (only when a pull is actually needed), a divergence,
#     a rejected push or an auth failure changes NOTHING locally and records a
#     persistent failure (`sync_failures()`, keyed repo+reason so a repeat
#     updates in place) that the shell turns into a notification with Retry and
#     Fix with Claude;
#   * offline / unreachable (including a timeout) is silent and retried at the
#     next trigger.
# A successful pull is recorded as a transient event (`recent_pulls()`); a
# successful push says nothing.

_OFFLINE_MARKERS = (
    "could not resolve host", "could not resolve hostname",
    "temporary failure in name resolution", "name or service not known",
    "network is unreachable", "network is down", "no route to host",
    "connection timed out", "operation timed out", "connection refused",
    "connection reset", "failed to connect", "could not connect",
    "unable to connect", "tls connection", "ssl_connect",
)
_AUTH_MARKERS = (
    "authentication failed", "permission denied", "could not read username",
    "could not read password", "terminal prompts disabled",
    "invalid username", "access denied", "returned error: 401",
    "returned error: 403", "http 401", "http 403", "repository not found",
    "publickey",
)
_REJECTED_MARKERS = (
    "[rejected]", "non-fast-forward", "fetch first", "stale info",
    "updates were rejected",
)

_FAILURE_TITLES = {
    "dirty": "uncommitted changes block the update",
    "diverged": "local and remote have both changed",
    "rejected": "the push was rejected",
    "auth": "git could not authenticate",
    "git-failed": "git reported an error",
    "no-git": "git isn't installed",
}

# A GitHub-link copy's rows (the engine records today's `dirty`/`diverged`/
# `git-failed` rows for it with A1 off — §16.12) must not invite a push: a
# plain title, no git command, and a Fix-with-Claude `prompt` that says what
# the copy is (`_follow_row`).
_FOLLOW_TITLES = {
    "dirty": "edits you haven't saved are in the way of the author's latest",
    "diverged": "your changes and the author's latest both changed this app",
}
_FOLLOW_TITLE = "the author's latest couldn't be brought in"

_sync_lock = threading.Lock()
_sync_failures: dict = {}  # (root, reason) -> failure record
_pulled_events: list = []  # newest last, capped
_PULLED_KEEP_S = 600.0
_last_fetch: dict = {}  # root -> epoch of the last successful origin fetch


def auto_sync_enabled():
    """The `git_auto_sync_enabled` pref (default ON). Imported lazily: the prefs
    module is part of the shell and must not be a module-scope dependency of
    this one."""
    try:
        from fused_render.shell import prefs
        return prefs.git_auto_sync_enabled()
    except Exception:  # noqa: BLE001 — an unreadable pref reads as the default
        return True


def _text(result):
    """Everything git printed, stderr first — the COMPLETE output, because the
    Fix with Claude prompt needs the hints ("rejected ... fetch first") and not
    only git's last line."""
    if not result:
        return ""
    return (result[2].decode("utf-8", "replace")
            + result[1].decode("utf-8", "replace")).strip()


def _classify(result, *, push=False):
    """`offline` | `auth` | `rejected` | `git-failed` for a failed git call.
    `result is None` (git could not run, or timed out) is `offline`: a hung
    remote is exactly the silent case."""
    if result is None:
        return "offline"
    low = _text(result).lower()
    if any(m in low for m in _OFFLINE_MARKERS):
        return "offline"
    if any(m in low for m in _AUTH_MARKERS):
        return "auth"
    if push and any(m in low for m in _REJECTED_MARKERS):
        return "rejected"
    return "git-failed"


def _skipped(why, **extra):
    return {"ok": True, "status": "skipped", "why": why, **extra}


def _record_failure(root, reason, *, action, command, output, push):
    """Persist one failure, replacing whatever the repo had before — the repo's
    latest outcome is the only one worth a row. Same (root, reason) = same row
    updated in place (`id` is stable)."""
    record = {
        "id": f"{root}::{reason}",
        "root": root,
        "name": os.path.basename(root.rstrip("/\\")) or root,
        "reason": reason,
        "title": _FAILURE_TITLES.get(reason, "git reported an error"),
        "action": action,
        "command": command,
        "output": output,
        "push": bool(push),
        "at": time.time(),
    }
    _follow_row(root, record)
    fix = _failure_fix(root, reason)
    if fix:
        # The row's button (fused_render/fixes.py). A follow row keeps the
        # plain no-git title: "the author's latest couldn't be brought in"
        # hides the one cause the button fixes.
        record["fix"] = fix
        if reason == "no-git":
            record["title"] = _FAILURE_TITLES["no-git"]
    with _sync_lock:
        for key in [k for k in _sync_failures if k[0] == root]:
            del _sync_failures[key]
        _sync_failures[(root, reason)] = record
    return record


def _failure_fix(root, reason):
    """The `fix` a failure row names (fused_render/fixes.py), or None. `auth`
    only for a GitHub origin with gh KNOWN missing or signed out
    (`github_setup.access_fix`): an ssh key GitHub refused, or a GitLab
    remote, is not fixed by signing in to GitHub."""
    from fused_render import fixes
    if reason == "no-git":
        return fixes.GIT
    if reason != "auth":
        return None
    try:
        origin = _out(_run(root, "remote", "get-url", "origin")).lower()
        if "github.com" not in origin:
            return None
        from fused_render import github_setup
        return github_setup.access_fix()
    except Exception:  # noqa: BLE001 — a row without a button, never no row
        return None


def _follow_row(root, record):
    """A GitHub-link copy's row, rewritten so nothing on it invites a push
    (round 2, R6): plain title, no git command, `push` False, `follows`
    naming the repo, and the Fix-with-Claude `prompt` the shell sends
    instead of building one from the command."""
    try:
        if not _is_github(root):
            return
        from fused_render.contrib import store
        rec = store.get(root) or {}
    except Exception:  # noqa: BLE001 — today's row
        return
    repo = rec.get("repo") or "its author's repository"
    branch = rec.get("branch") or "main"
    record.update({
        "title": _FOLLOW_TITLES.get(record["reason"], _FOLLOW_TITLE),
        "command": "",
        "push": False,
        "follows": repo,
        "prompt": (
            f"This app folder ({root}) is a copy of {repo} on GitHub that follows its "
            f"author's version. It must NEVER be pushed anywhere — not to origin, not "
            f"by URL, not to a fork — and its remote settings must not be changed. "
            f"Bring the author's latest version (the {branch} branch of "
            f"https://github.com/{repo}) into this copy while keeping my local changes: "
            f"fetch it, merge it into the current branch, resolve any conflicts so both "
            f"sides' intent survives, and commit. Then tell me in plain words what "
            f"changed. What fused saw: {record.get('output') or record['title']}"),
    })


def _clear_failures(root):
    with _sync_lock:
        for key in [k for k in _sync_failures if k[0] == root]:
            del _sync_failures[key]


def sync_failures():
    """The standing auto-sync failures, for GET /api/git-upstream."""
    with _sync_lock:
        return [dict(v) for v in _sync_failures.values()]


def dismiss_sync_failure(root, reason):
    with _sync_lock:
        return _sync_failures.pop((root, reason), None) is not None


def recent_pulls():
    """Auto-pulls that brought in commits, newest last — the transient
    "Updated <app> with N changes" popup. The shell dedups by `id`."""
    cutoff = time.time() - _PULLED_KEEP_S
    with _sync_lock:
        return [dict(e) for e in _pulled_events if e["at"] >= cutoff]


def _record_pull(root, count):
    now = time.time()
    with _sync_lock:
        _pulled_events.append({
            "id": f"{root}:{int(now * 1000)}",
            "root": root,
            "name": os.path.basename(root.rstrip("/\\")) or root,
            "count": count,
            "at": now,
        })
        del _pulled_events[:-20]


def _sync_locked(root, *, action, push):
    """One sync of `root`; the caller holds the process-wide slot. Returns a
    dict: `status` is `synced` | `skipped` | `offline` | `failed`, plus
    `pulled` (commits fast-forwarded in), `pushed`, and on `failed` the
    recorded failure. A `state` key (a `check_repo`-shaped dict) is included
    whenever the fetch succeeded, so the caller can refresh `_state`.

    Never raises for a git problem; the background callers wrap it anyway.

    THE CONTRIB INTERCEPT (docs/CONTRIB_LOOP.md §16.0 P1/P2, §16.8). The
    recorded KIND decides, whatever the feature flags (`classify.kind_of`, a
    store read): a `github` copy (a GitHub-link install, or a clone whose
    owner is unknown) is synced by `contrib.engine.sync` and NEVER by the
    plain body below — an engine error is a silent `skipped`, never a fall
    through to a plain push of someone else's repo; an `own` copy gets the
    plain body, whose diverged case goes to `contrib.ownsync.resolve`; a
    `scratch` copy (a Try) is never synced. Before either, the recorded
    copy's guards are settled (`classify.settle_locked`: the v1→v2 record
    conversion, `.fused/` skip-worktree, a `github` copy's origin pointed
    back at its record and its push guard). A root with no record — every
    app made here, a developer's own checkout — gets the plain body exactly
    as before."""
    try:
        from fused_render.contrib import classify as _cls
        kind = _cls.kind_of(root, kick=True, strict=True)
    except Exception:  # noqa: BLE001 — unknown kind is never "no record" (a push)
        logger.exception("contrib kind check failed for %s", root)
        return _skipped("contrib-error")
    if kind is None:
        # A folder fused marked as a GitHub-link copy but with no record (a
        # Finder duplicate, a lost record): recorded as one now, never
        # plain-synced; if no record can be built, skipped (round 2, R4).
        try:
            if _cls.is_marked(root):
                claimed = _cls.claim_marked(root)
                if claimed is None:
                    return _skipped("contrib-unrecorded")
                kind = claimed.get("kind") or "github"
        except Exception:  # noqa: BLE001 — a marked folder never gets a push
            logger.exception("contrib marker check failed for %s", root)
            return _skipped("contrib-error")
    if _cls.is_github_like(kind):
        # A GitHub-link copy, or a marketplace copy (§18.4): one engine,
        # which keeps the second on its approved commit.
        try:
            with contrib_git():
                _cls.settle_locked(root, kind)
                from fused_render.contrib import engine as _contrib
                return _with_off_default_state(root, _contrib.sync(root, action=action, push=push))
        except Exception:  # noqa: BLE001 — a broken engine must not break auto-sync
            logger.exception("contrib sync failed for %s", root)
            return _skipped("contrib-error")
    if kind == "scratch":
        return _skipped("scratch")
    if kind == "own":
        # The author's own repo: fused's private reads are hook-free
        # (`settle_locked`), but the plain fetch/pull/push below are today's,
        # running the author's own hooks (a secret scanner) — §16.0 P5.
        try:
            with contrib_git():
                _cls.settle_locked(root, "own")
        except Exception:  # noqa: BLE001 — a guard failure never costs a sync
            logger.exception("contrib settle failed for %s", root)
        return _sync_plain(root, action=action, push=push, kind=kind)
    return _sync_plain(root, action=action, push=push, kind=kind)


def _sources_on():
    try:
        from fused_render.contrib import flags
        return flags.sources()
    except Exception:  # noqa: BLE001 — unreadable reads as off (today)
        return False


def _with_off_default_state(root, result):
    """A GitHub-link copy on another version with A1 OFF keeps today's
    Switch card (round 2, R5: the app page's Go back exists only with A1
    on): the engine's result gets a `check_repo`-shaped state saying so,
    from the tracking ref its fetch refreshed. "Default" for such a copy is
    its own branch `fused/mine` (§17.6); `default_branch` names the
    author's."""
    if _sources_on() or result.get("why") != "not-default":
        return result
    from fused_render.contrib import classify as _cls
    default_branch = _default_branch(root)
    branch = _current_branch(root)
    if not default_branch or branch == _cls.HOME_BRANCH:
        return result
    ahead, behind = _ahead_behind_counts(root, default_branch)
    if behind is None:
        return result
    return {**result, "state": {
        "root": root, "branch": branch, "default_branch": default_branch,
        "on_default": False, "ahead": ahead or 0, "behind": behind,
        "checked_at": time.time()}}


def _card_hidden(root, row):
    """The old Update/Switch card is never shown for a GitHub-link copy —
    except its Switch row while A1 is off (R5)."""
    if not _is_github(root):
        return False
    return _sources_on() or bool(row.get("on_default"))


def _last_fetch_ok(root):
    with _sync_lock:
        _last_fetch[root] = time.time()


def last_checked(root):
    """When this module last fetched `root`'s origin successfully (epoch
    seconds), or None — the Source panel's "checked 3 min ago" for an own
    copy (docs/CONTRIB_LOOP.md §16.9; the engine records its own for a
    GitHub-link copy)."""
    with _sync_lock:
        return _last_fetch.get(root)


def _timeline_pulled(root, before, branch):
    """An own copy took GitHub's newer commits (§16.16): who changed what."""
    try:
        from fused_render.contrib import timeline
        timeline.pulled(root, before, _out(_run(root, "rev-parse", "HEAD")))
    except Exception:  # noqa: BLE001
        logger.exception("contrib timeline: pulled line failed for %s", root)


def _timeline_published(root, before, branch):
    """An own copy's push went through (§16.16): what it published,
    `before..<b>` (`before`: origin's tip as this copy saw it first)."""
    try:
        from fused_render.contrib import timeline
        timeline.published(root, before or None, _out(_run(root, "rev-parse", branch)))
    except Exception:  # noqa: BLE001
        logger.exception("contrib timeline: published line failed for %s", root)


def _own_resolve(root, *, action, push):
    """An own copy's diverged default branch (§16.7): `contrib.ownsync`
    settles it (slot held). None = not handled (its flag off, the module
    missing, an error) — the caller records today's failure row."""
    try:
        from fused_render.contrib import ownsync
        res = ownsync.resolve(root, action=action, push=push)
    except Exception:  # noqa: BLE001 — never worse than today's failure row
        logger.exception("contrib own-copy resolve failed for %s", root)
        return None
    if not isinstance(res, dict):
        return None
    if res.get("status") != "failed":
        _clear_failures(root)
    return res


def _sync_plain(root, *, action, push, kind=None):
    """`_sync_locked`'s body for every root that is not a GitHub-link copy —
    the auto-sync rules of the section comment above, unchanged except one
    case: an own copy (`kind == "own"`) whose branch has diverged from
    origin goes to `_own_resolve` before a failure is recorded, and one HELD
    after a sign-in upgrade (§16.12) never pushes until Publish now."""
    if not os.path.isdir(root):
        return _skipped("unavailable")
    # A held copy's automatic syncs never push (§16.12). `_own_resolve` gets
    # the push asked for and applies the hold itself; this module's own
    # plain push (the loop off: resolve answers None) checks `held`.
    held = False
    if kind == "own" and push:
        try:
            from fused_render.contrib import classify
            if classify.is_held(root):
                if action == PUBLISH_NOW:
                    classify.release_hold(root)
                else:
                    held = True
            else:
                # A1 off since the hold was set: the push below publishes
                # the held edits — one activity line says so first.
                classify.settle_stale_hold(root)
        except Exception:  # noqa: BLE001 — unknown hold reads as held
            logger.exception("contrib hold check failed for %s", root)
            held = True
    if not _ok(_run(root, "remote", "get-url", "origin")):
        return _skipped("no-remote")
    default_branch = _default_branch(root)
    if not default_branch:
        return _skipped("no-remote")
    branch = _current_branch(root)
    if branch != default_branch:
        return _skipped("not-default")
    if _operation_in_flight(root) is not None:
        return _skipped("in-progress")

    fetch_cmd = f"git fetch -- origin {default_branch}"
    fetched = _run(root, "fetch", "--", "origin", default_branch)
    if not _ok(fetched):
        reason = _classify(fetched)
        if reason == "offline":
            return {"ok": True, "status": "offline"}
        failure = _record_failure(root, reason, action=action, command=fetch_cmd,
                                  output=_text(fetched), push=push)
        return {"ok": False, "status": "failed", "failure": failure}
    _last_fetch_ok(root)

    ahead, behind = _ahead_behind_counts(root, default_branch)
    if behind is None:
        return _skipped("unreadable")
    if kind == "own" and ahead and behind:
        # Diverged: no fast-forward can land, dirty tree or not (§16.7).
        res = _own_resolve(root, action=action, push=push)
        if res is not None:
            return res

    def state():
        a, b = _ahead_behind_counts(root, default_branch)
        return {"root": root, "branch": default_branch,
                "default_branch": default_branch, "on_default": True,
                "ahead": a or 0, "behind": b or 0, "checked_at": time.time()}

    pulled = 0
    pull_cmd = f"git pull --ff-only -- origin {default_branch}"
    before_pull = _out(_run(root, "rev-parse", "HEAD")) if kind == "own" and behind > 0 else None
    if behind > 0:
        if not _is_clean(root, include_untracked=False):
            if kind == "own":
                # The author's own copy with unsaved edits (§16.7): edits
                # beside the newer version ride along (`reset --keep`);
                # one on a file it changes is the `edits` state with "Save
                # my edits and continue" — not today's dirty row, which
                # left her copy behind after she accepted a proposal.
                res = _own_resolve(root, action=action, push=push)
                if res is not None:
                    return res
            failure = _record_failure(
                root, "dirty", action=action, command=pull_cmd,
                output=("Not run: the working tree has uncommitted changes to "
                        "tracked files, and origin/%s is %d commit(s) ahead."
                        % (default_branch, behind)),
                push=push)
            return {"ok": False, "status": "failed", "failure": failure,
                    "state": state()}
        result = _run(root, "pull", "--ff-only", "--", "origin", default_branch)
        if not _ok(result):
            # Ahead AND behind means the ff-only pull refused because the two
            # histories diverged; git's own output is quoted either way.
            reason = _classify(result)
            if reason == "git-failed" and ahead:
                reason = "diverged"
            if reason == "offline":
                return {"ok": True, "status": "offline"}
            failure = _record_failure(root, reason, action=action,
                                      command=pull_cmd, output=_text(result),
                                      push=push)
            return {"ok": False, "status": "failed", "failure": failure,
                    "state": state()}
        pulled = behind
        _record_pull(root, pulled)
        if kind == "own":
            _timeline_pulled(root, before_pull, default_branch)

    pushed = False
    if kind == "own" and ahead and not behind:
        # Only ahead: a plain push would re-publish commits GitHub may have
        # had removed (a rewind) — ownsync checks, then pushes as today
        # (§16.7). Without `push` (an app open) it only checks, so a rewind
        # is named on the page at once, with its fixes, instead of "edits
        # ready to publish" that Publish now would then refuse. Ahead AND
        # behind went to the diverged call above.
        res = _own_resolve(root, action=action, push=push)
        if res is not None:
            return res
    if push and not held and (ahead or 0) > 0:
        published_from = _out(_run(root, "rev-parse", "-q", "--verify",
                                   f"refs/remotes/origin/{default_branch}")) \
            if kind == "own" else None
        push_cmd = f"git push -- origin {default_branch}"
        result = _run(root, "push", "--", "origin", default_branch)
        if not _ok(result):
            reason = _classify(result, push=True)
            if reason == "offline":
                return {"ok": True, "status": "offline", "pulled": pulled}
            failure = _record_failure(root, reason, action=action,
                                      command=push_cmd, output=_text(result),
                                      push=push)
            return {"ok": False, "status": "failed", "failure": failure,
                    "pulled": pulled, "state": state()}
        pushed = True
        if kind == "own":
            _timeline_published(root, published_from, default_branch)

    _clear_failures(root)
    if kind == "own":
        _note_seen(root)
    out = {"ok": True, "status": "synced", "pulled": pulled, "pushed": pushed,
           "state": state()}
    if held:
        out["held"] = True
    return out


def _check_noting(root):
    """`check_repo` (a fetch of origin), and for an own copy the tip it saw
    noted (`_note_seen`)."""
    result = check_repo(root)
    if result is not None and _kind_of(root) == "own":
        _note_seen(root)
    return result


def _note_seen(root):
    """An own copy's successful fetch NOT through `_own_resolve` (which
    notes its own): ownsync remembers the GitHub tip it saw (§16.12, R)."""
    try:
        from fused_render.contrib import ownsync
        ownsync.note_seen(root)
    except Exception:  # noqa: BLE001 — memory only; never costs a sync
        logger.exception("contrib note_seen failed for %s", root)


#: The `action` of the own copy's Publish now button (contrib/ownsync.py):
#: the one sync that releases a held copy (§16.12).
PUBLISH_NOW = "Publish now"


def record_sync_failure(root, reason, *, action, push, message, command=""):
    """Today's standing failure row, for the contribution engine's flag-off
    path (§16.12 gating: rows 5, 6 and an overlapping update with
    `sources` off are recorded exactly as a plain sync would). `reason` is
    one of git_upstream's: `dirty` | `diverged` | `git-failed` | …;
    `message` is the plain sentence the row carries as its output. Answers
    `_sync_locked`'s failed shape."""
    failure = _record_failure(root, reason, action=action, command=command,
                              output=message, push=push)
    return {"ok": False, "status": "failed", "failure": failure}


def sync_repo(root, *, action, push):
    """Sync `root` under the process-wide slot (a bounded wait, never an
    unbounded block behind someone else's fetch). Safe from any thread.

    No real git is its own failure (`no-git`, fix "git"), recorded before
    anything spawns: every caller here is a click (Check now, Retry, Publish
    now, Accept), and without this the click's first git call ran the
    xcode-select shim and came back a silent skip — nothing happened, and
    Apple's dialog opened again. App-open checks never get here without a
    repo root, which needs git, so they stay silent."""
    if _no_git():
        from fused_render.shell import git_tools
        failure = _record_failure(root, "no-git", action=action, command="",
                                  output=git_tools.missing_message(), push=push)
        return {"ok": False, "status": "failed", "failure": failure,
                "message": git_tools.missing_message()}
    with _mutation_slot() as slot:
        if not slot:
            return {"ok": True, "status": "offline", "busy": True}
        result = _sync_locked(root, action=action, push=push)
        if result.get("state"):
            _record(result["state"])
        return result


def retry_sync(root, reason):
    """Retry button: re-run the sync with the same action and push scope the
    failure was recorded under. A failure that is no longer standing retries as
    a plain pull."""
    with _sync_lock:
        old = _sync_failures.get((root, reason))
    action = old["action"] if old else "Retry"
    push = old["push"] if old else False
    return sync_repo(root, action=action, push=push)


def schedule_sync(path, action, *, push=True, _runner=None):
    """Fire-and-forget sync for the repo containing `path`, off the caller's
    thread — the hook the app-made commit sites use. No-op with the setting
    off. Never raises, never blocks the caller."""
    if not auto_sync_enabled():
        return False

    def run():
        try:
            root = repo_root(path)
            if root is not None:
                sync_repo(root, action=action, push=push)
        except Exception:  # noqa: BLE001 — best-effort housekeeping
            logger.exception("git auto-sync failed for %s", path)

    runner = _runner or (lambda fn: threading.Thread(
        target=fn, daemon=True, name="git-auto-sync").start())
    try:
        runner(run)
    except RuntimeError:  # interpreter shutting down
        return False
    return True


# ------------------------------------------------------------------- the throttle

_checked_lock = threading.Lock()
_checked: dict = {}  # repo root -> last-checked epoch seconds

# One fetch at a time for the whole process, in its own slot — distinct from
# server/routers/index.py's _freshness_slot (the module docstring's "never
# block each other").
_check_slot = threading.Lock()

# Opens that found the slot busy, parked until it frees (insertion-ordered,
# deduped by path; bounded so a pathological caller cannot grow it). Without
# this a folder open that landed mid-check was simply lost, and nothing
# retried it. `_due` still dedupes by repo root when each is finally run.
_PENDING_MAX = 32
_pending_lock = threading.Lock()
_pending: dict = {}  # path -> None, oldest first

_state_lock = threading.Lock()
_state: dict = {}  # repo root -> last known check_repo() result


def _due(root, now):
    with _checked_lock:
        last = _checked.get(root)
        if last is not None and (now - last) < CHECK_TTL_S:
            return False
        _checked[root] = now
        return True


def _park(path):
    with _pending_lock:
        if path not in _pending and len(_pending) >= _PENDING_MAX:
            return
        _pending[path] = None


def _drain_pending(runner=None):
    """The slot was just released: run the oldest parked open, if any. One
    at a time and chained — each finished check starts the next — so a burst
    of busy-slot opens is a queue, never a thread per request. Cheap and safe
    to call from anywhere that releases `_check_slot`."""
    with _pending_lock:
        if not _pending:
            return
    if not _check_slot.acquire(blocking=False):
        return  # the holder's own release drains
    with _pending_lock:
        path = next(iter(_pending), None)
        if path is not None:
            del _pending[path]
    if path is None:
        _check_slot.release()
        return
    _dispatch(path, runner)


def _dispatch(path, runner=None):
    """Run `_background_check(path)` on `runner` (default: a daemon thread).
    The slot must already be held; it is released here only if the runner
    cannot start (interpreter shutting down)."""
    run = runner or (lambda fn: threading.Thread(
        target=fn, daemon=True, name="git-upstream-check").start())
    try:
        run(lambda: _background_check(path, runner))
    except RuntimeError:
        _check_slot.release()
        return False
    return True


def _refresh_block_list(root):
    """docs/CONTRIB_LOOP.md §18.4 B4: an opened copy of someone else's app
    asks for the Marketplace block list (`contrib.blocks.refresh`, network,
    bounded by the list's own TTL) — queued on the contrib background lane
    (`refresh._submit`, deduped, never under this slot: §0.9), whatever the
    switches say (§18.8). The engine's sync that follows enforces the list
    on disk: a list newer than the last one this machine saw is enforced on
    the NEXT open (or the 30-minute sweep, or Check). Never raises."""
    if not _is_github(root):
        return
    try:
        from fused_render.contrib import blocks, refresh

        refresh._submit(refresh._P_OPEN, "blocklist", "",
                        lambda: blocks.refresh(force=False))
    except Exception:  # noqa: BLE001 — the last list applies
        logger.exception("block list refresh failed for %s", root)


def _background_check(path, runner=None):
    """Everything a note_app_opened dispatch does, entirely off the request
    thread: resolve `path` to a repo root (a `git rev-parse` subprocess),
    decide whether that root is due, and run the check if so. Never raises:
    a render must not fail, or slow down, because a git housekeeping check
    did. Releases the process-wide check slot exactly once, on every exit
    path — `note_app_opened` acquires it before dispatching this, and this
    is the only place it is released.

    Splitting `repo_root` resolution OUT of `note_app_opened` and into here
    is what makes the module docstring's "the check always returns
    immediately; the real work runs off the request thread" true: resolving
    a path to a repo root is itself a git subprocess, and running it synchronously in `note_app_opened` — as an
    earlier version of this function did — meant EVERY non-preview
    `/render` of an app paid that spawn on the request thread, whether or
    not the app was even in a git repo."""
    try:
        root = repo_root(path)
        if root is not None and _due(root, time.time()):
            _refresh_block_list(root)
            if auto_sync_enabled():
                # Auto-update on open: fast-forward the default branch
                # ourselves. The slot is already held by note_app_opened.
                result = _sync_locked(root, action="Auto-update on app open",
                                      push=False)
                if result.get("state"):
                    _record(result["state"])
                elif result["status"] == "skipped" and not _is_github(root):
                    # No remote / other branch / unreadable: the plain check
                    # still feeds the Switch card and App Doctor. Never for
                    # a GitHub-link copy, whatever the engine skipped for
                    # (busy, Claude working, mid-operation): it is fetched
                    # by its record's URL only (§16.0 P3).
                    _record(_check_noting(root))
            elif _is_github(root):
                # Auto-sync off: the engine only fetches (the author's latest,
                # by the record's URL) for the page's status — no tree move,
                # and no Update card for a GitHub-link copy (`_record`; its
                # Switch row stays while A1 is off — R5).
                result = _sync_locked(root, action="Check on app open", push=False)
                if result.get("state"):
                    _record(result["state"])
                else:
                    with _state_lock:
                        _state.pop(root, None)  # one recorded before it was recorded
            else:
                _record(_check_noting(root))
    except Exception:  # noqa: BLE001 — best-effort housekeeping
        logger.exception("git-upstream check failed for %s", path)
    finally:
        _release_check_slot()
        _drain_pending(runner)


def note_app_opened(path, *, _runner=None):
    """An app rooted under `path` was just opened. Throttled per repo root,
    off the request path, best-effort — see the module docstring for the
    trigger, the throttle, and the silence-on-failure rules.

    Does NO synchronous git work of its own: the process-wide check slot is
    acquired here (a plain, non-blocking `Lock.acquire` — never a
    subprocess), and everything that touches git — resolving `path` to a
    repo root, deciding whether it is due, fetching if so — happens in
    `_background_check`, dispatched below. Acquiring the slot BEFORE that
    resolution, rather than after (an earlier version of this function did
    it the other way around), is also what fixes the throttle's own
    cross-repo bug: stamping `_checked[root]` only ever happens once the
    slot is already held, so a repo B opened while repo A's check is still
    running is never marked "just checked" by a dispatch that the busy slot
    is about to refuse — it gets a real check on the next open instead of
    silently waiting out the rest of CHECK_TTL_S for nothing.

    `_runner` is a test seam: given a callable, it receives the zero-arg
    background-check function instead of a background thread being started
    for it, so a test can run the check synchronously and inspect
    `known_repos()` immediately. Production callers never pass it.

    If the slot is busy the open is parked and run when the slot frees (see
    `_drain_pending`); the return is then False — not dispatched NOW.

    Returns whether a background attempt was DISPATCHED — for tests; real
    callers ignore it. Matches `index.note_folder_opened`'s own return
    convention exactly: that function also returns True as soon as its
    thread starts, before its own equivalent of `repo_root`/`_due`
    (`enclosing_root`/`_freshness_due`) has run at all, off-thread, inside
    the dispatched call. True here means "a check may run"; it does not
    mean `path` is confirmed to be in a repo, or that this root is due —
    both are resolved off the request thread, by design, and are not
    knowable synchronously any more.
    """
    if not _check_slot.acquire(blocking=False):
        # Busy: park the open rather than dropping it, then re-try once in
        # case the holder released between the failed acquire and the park
        # (its drain would have found the queue empty).
        _park(path)
        _drain_pending(_runner)
        return False
    return _dispatch(path, _runner)


def force_check(path, *, _runner=None):
    """A Doctor-modal open's explicit ask for a fresh behind-origin fact —
    unlike `note_app_opened` this BYPASSES `_due`'s five-minute throttle (an
    explicit user action is not routine render traffic), but it is bounded:
    the calling thread blocks for at most `DOCTOR_TIMEOUT_S` waiting for a
    fetch to land, never longer, so a slow or unreachable remote can never
    hang the modal. If nothing lands inside the budget, this returns
    immediately with whatever `repo_state_for` already has (fresh, stale, or
    None) and the fetch keeps running in the background exactly like
    `note_app_opened`'s own dispatch — a later read of `repo_state_for` (the
    next Doctor GET, or the panel's own single delayed retry —
    `AppDoctorModal.tsx`'s `gitRowFetchPending` effect) sees the fresh answer
    once it resolves, without this call itself blocking any longer to
    deliver it.

    Never raises. Degrades to `repo_state_for(root)` — i.e. the existing
    SKIP-with-reason behaviour once `_repo_health_check` reads it — on every
    failure mode: `path` not in a readable repo (`root is None`), no `origin`
    remote or it can't be resolved, the fetch timing out past `TIMEOUT_S`,
    offline, or an auth failure. All of those are exactly what `check_repo`
    already reports as `None` (silence-on-failure, this module's docstring);
    this function adds only the bounded wait on top.

    If the process-wide check slot is already held (another root's
    background check, or a concurrent Doctor open) this does not queue a
    second `git fetch` behind it — see `_mutation_slot`'s docstring for why
    piling on a second fetch in one repo is the thing to avoid — it just
    reads whatever cache already exists and returns."""
    root = repo_root(path)
    if root is None:
        return None
    if not _check_slot.acquire(blocking=False):
        return repo_state_for(root)
    done = threading.Event()

    def run():
        try:
            with _checked_lock:
                _checked[root] = time.time()
            if not _is_github(root):
                # A GitHub-link copy is fetched by the engine only (its
                # Doctor row reads the engine's state, not this cache).
                _record(_check_noting(root))
        except Exception:  # noqa: BLE001 — best-effort, exactly like note_app_opened
            logger.exception("git-upstream forced check failed for %s", path)
        finally:
            _check_slot.release()
            done.set()
            _drain_pending()

    runner = _runner or (lambda fn: threading.Thread(
        target=fn, daemon=True, name="git-upstream-doctor-check").start())
    try:
        runner(run)
    except RuntimeError:  # interpreter shutting down
        _check_slot.release()
        return repo_state_for(root)
    done.wait(DOCTOR_TIMEOUT_S)
    return repo_state_for(root)


def known_repos():
    """Every repo with a recorded, non-zero behind count — what
    GET /api/git-upstream reports. A repo that is up to date (or was never
    successfully checked) produces no row."""
    auto = auto_sync_enabled()
    with _state_lock:
        # With auto-sync on, the "Update" card is replaced by the automatic
        # fast-forward (a failure of it is a sync failure notification), so
        # only the off-default Switch rows remain.
        rows = [dict(v) for v in _state.values()
                if v.get("behind", 0) > 0 and not (auto and v.get("on_default"))]
    # A state recorded before the contribution loop took the copy over:
    # still never a card (`_record` stops new ones).
    return [r for r in rows if not _card_hidden(r["root"], r)]


def repo_state_for(root):
    """The last known `check_repo()` result for `root`, or None when this
    module has never successfully checked it — never yet asked, still
    checking in the background, or every attempt so far failed (offline, no
    remote, expired auth: the module docstring's silence-on-failure rule).
    Read-only, no subprocess, and never blocks — for a caller (App Doctor)
    that wants to SHOW cached upstream state without itself triggering or
    waiting on a fetch. Unlike `known_repos()` this is not filtered to
    `behind > 0`: a caller here needs to tell "confirmed up to date" apart
    from "unknown", which a `None`-vs-`{"behind": 0, ...}` return does and a
    filtered list cannot."""
    with _state_lock:
        v = _state.get(root)
        return dict(v) if v is not None else None


def is_known_repo(root):
    """Whether `root` is a repo THIS module's own background check has
    recorded state for — the allowlist `POST /api/git-upstream` (server/
    routers/git_upstream.py) checks a client-supplied `root` against before
    running `update_repo`/`switch_repo`. Membership in `_state`, not
    `known_repos()`'s filtered (behind > 0) view: a repo the check just
    brought up to date (behind == 0) is still a repo THIS server checked,
    and a card race (poll says behind, click lands after a concurrent
    check already zeroed it) must not turn into a 403 for an otherwise
    legitimate root. What this refuses is a root the check has never even
    heard of — an arbitrary path handed in from an open page's POST body."""
    with _state_lock:
        if root in _state:
            return True
    with _sync_lock:
        return any(k[0] == root for k in _sync_failures)
