"""The `git` template's write ops (`fused_render/templates/git/ops.py`, SPEC §33).

Driven against REAL throwaway repositories (tests/_git_repo.py) and a REAL bare
remote, never a mocked `subprocess` — same reason as the reader's suite: the
module's whole job is to hand git the right bounded argv and turn the answer into
JSON, so a fake git would test our fiction of git instead of git.

What this file is really for is the security posture. A mutating module reached
from a URL is a different animal from a reader, and every one of these is a way
it could go wrong:

* **Scope.** Stage / unstage / discard / stash are restricted to the opened path
  (GT-13). A path outside it is refused even when it is a perfectly ordinary file
  inside the repository.
* **Containment.** An absolute path, a `..` segment and a symlink resolving out
  of the work tree are each refused BEFORE the path can become an argv entry.
* **`discard` never touches ignored files** — `git clean` is run without `-x`,
  which is the difference between "throw away the edit I just made" and "throw
  away my `.env` and my virtualenv".
* **Honesty.** An empty commit message and a nothing-staged commit are this
  module's own refusals with readable text, not raw git errors; a
  non-fast-forward pull is a refusal that points at a terminal rather than an
  automatic merge.
* **No history rewriting**, except the one op that exists precisely to do it.
  `-D`, `--force`, `--amend` and `rebase` never appear in an argv this module
  builds; `reset --hard` appears in exactly one place (`reset`, D745) and
  nowhere else, gated behind `_require_clean` like `revert`/`app_restore`.
* **The mount refusal is the module's** (MD-11 / GT-4), for the write path too: a
  hand-written `?_mode=git` URL must never reach a MUTATING git call across an
  rclone/NFS mount.
"""
import importlib.util
import os
import shutil
import subprocess

import pytest

from _git_repo import git, git_available, with_remote, write

OPS = os.path.join(
    os.path.dirname(__file__), "..", "fused_render", "templates", "git", "ops.py")
READER = os.path.join(
    os.path.dirname(__file__), "..", "fused_render", "templates", "git", "log.py")

pytestmark = pytest.mark.skipif(not git_available(), reason="git binary not installed")


def _load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="module")
def ops():
    return _load(OPS, "git_ops_module")


@pytest.fixture(scope="module")
def reader():
    return _load(READER, "git_log_reader_for_ops")


def _seed(root):
    """A repo with an identity of its OWN, one commit, and a `pkg/` subtree.

    The identity is written into `.git/config` rather than passed per command:
    `ops.py` deliberately does NOT inject one (it is the user's repository, and
    inventing an author for their commits would be a lie), so the fixture has to
    supply what a real user's machine would.
    """
    os.makedirs(root, exist_ok=True)
    git(root, "init", "-q")
    git(root, "config", "user.name", "Fixture Author")
    git(root, "config", "user.email", "fixture@example.com")
    git(root, "config", "commit.gpgsign", "false")
    write(root, "pkg/mod.py", "one\n")
    write(root, "pkg/keep.py", "keep\n")
    write(root, "top.txt", "top\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "seed", when="2026-10-01T10:00:00+00:00")
    return root


@pytest.fixture()
def repo(tmp_path):
    return _seed(str(tmp_path / "ops-repo"))


def status(root):
    """`{path: XY}` from git itself — the ops' effect is asserted against git."""
    out = git(root, "status", "--porcelain")
    return {line[3:]: line[:2] for line in out.split("\n") if line.strip()}


# ------------------------------------------------------------ stage / unstage


def test_stage_then_unstage_round_trips_a_tracked_file(ops, repo):
    write(repo, "pkg/mod.py", "two\n")
    assert status(repo)["pkg/mod.py"] == " M"

    staged = ops.main(os.path.join(repo, "pkg"), op="stage", paths=["pkg/mod.py"])
    assert staged["ok"] is True and staged["op"] == "stage"
    assert staged["detail"]
    assert status(repo)["pkg/mod.py"] == "M "

    back = ops.main(os.path.join(repo, "pkg"), op="unstage", paths=["pkg/mod.py"])
    assert back["ok"] is True
    assert status(repo)["pkg/mod.py"] == " M"


def test_stage_covers_an_untracked_file(ops, repo):
    # `git add` is deliberately the one verb for both: the UI's "+" means "make
    # this part of the next commit", and a user does not think of a new file as a
    # different operation from an edited one.
    #
    # Raw bytes here: pure `\n` bytes keep the staged blob and the worktree
    # byte-identical, so the exact status code below is unambiguous.
    with open(os.path.join(repo, "pkg", "fresh.txt"), "wb") as handle:
        handle.write(b"new\n")
    assert ops.main(os.path.join(repo, "pkg"), op="stage",
                    paths=["pkg/fresh.txt"])["ok"] is True
    assert status(repo)["pkg/fresh.txt"] == "A "


def test_stage_covers_a_deletion(ops, repo):
    os.remove(os.path.join(repo, "pkg", "keep.py"))
    assert ops.main(os.path.join(repo, "pkg"), op="stage",
                    paths=["pkg/keep.py"])["ok"] is True
    assert status(repo)["pkg/keep.py"] == "D "


def test_unstage_works_before_the_first_commit(ops, tmp_path):
    # The unborn-HEAD case: `git restore --staged` and `git reset -- <path>` both
    # need a HEAD to restore FROM, and there is none, so they exit 128. Removing
    # the entry from the index is what "unstage" means when the index has no
    # baseline to fall back to.
    root = str(tmp_path / "unborn")
    os.makedirs(root)
    git(root, "init", "-q")
    write(root, "draft.md", "hello\n")
    git(root, "add", "-A")
    assert status(root)["draft.md"] == "A "

    got = ops.main(root, op="unstage", paths=["draft.md"])
    assert got["ok"] is True, got
    assert status(root)["draft.md"] == "??"


def test_stage_all_and_unstage_all_use_the_scope(ops, repo):
    write(repo, "pkg/mod.py", "two\n")
    write(repo, "top.txt", "changed\n")

    assert ops.main(os.path.join(repo, "pkg"), op="stage_all")["ok"] is True
    after = status(repo)
    assert after["pkg/mod.py"] == "M ", "in scope: staged"
    assert after["top.txt"] == " M", "out of scope: untouched"

    assert ops.main(os.path.join(repo, "pkg"), op="unstage_all")["ok"] is True
    assert status(repo)["pkg/mod.py"] == " M"


def test_unstage_all_before_the_first_commit(ops, tmp_path):
    # The unborn-HEAD path meets the `:/` scope pathspec here, and `git rm
    # --cached` treats a pathspec matching nothing as exit 128 — so this is the
    # one combination where the two correct-in-isolation pieces fail together.
    root = str(tmp_path / "unborn-all")
    os.makedirs(root)
    git(root, "init", "-q")
    write(root, "draft.md", "hello\n")
    git(root, "add", "-A")
    assert ops.main(root, op="unstage_all")["ok"] is True
    assert status(root)["draft.md"] == "??"
    # …and again, with nothing left in the index: "already how you asked for it"
    # is not a failure.
    assert ops.main(root, op="unstage_all")["ok"] is True


def test_discard_all_where_git_tracks_nothing_yet(ops, tmp_path):
    # `git restore --worktree` calls a pathspec matching nothing tracked an ERROR
    # (exit 1), which is wrong for a scope holding only untracked files — there
    # the `clean` half is the entire operation.
    root = str(tmp_path / "untracked-only")
    os.makedirs(root)
    git(root, "init", "-q")
    write(root, "loose.txt", "junk\n")
    got = ops.main(root, op="discard_all")
    assert got["ok"] is True, got
    assert not os.path.exists(os.path.join(root, "loose.txt"))


def test_a_git_without_switch_falls_back_to_checkout(ops, repo, monkeypatch):
    # `switch` needs git >= 2.23. The fallback is detected from the attempt's own
    # answer rather than by parsing `git --version` — a version string is one
    # more format to get wrong, and "did this git understand the verb" is the
    # question that matters.
    git(repo, "branch", "legacy-target")
    real_run = ops._run
    seen = []

    def old_git(root, *args):
        seen.append(list(args))
        if args and args[0] == "switch":
            return 1, b"", "git: 'switch' is not a git command. See 'git --help'."
        return real_run(root, *args)

    monkeypatch.setattr(ops, "_run", old_git)
    got = ops.main(repo, op="branch_checkout", name="legacy-target")
    assert got["ok"] is True, got
    assert git(repo, "symbolic-ref", "--short", "HEAD").strip() == "legacy-target"
    assert any(a and a[0] == "switch" for a in seen), "switch is tried first"


def test_the_legacy_fallback_spells_branch_creation_with_b_not_c(ops, repo, monkeypatch):
    # `-c` is `switch`'s flag; `checkout`'s is `-b`. Translating it is the only
    # difference between the two spellings for the calls this module makes.
    real_run = ops._run
    seen = []

    def old_git(root, *args):
        if args and args[0] == "switch":
            return 1, b"", "git: 'switch' is not a git command."
        seen.append(list(args))
        return real_run(root, *args)

    monkeypatch.setattr(ops, "_run", old_git)
    assert ops.main(repo, op="branch_create", name="legacy-new",
                    checkout=True)["ok"] is True
    checkouts = [a for a in seen if a and a[0] == "checkout"]
    assert checkouts, seen
    assert "-b" in checkouts[0] and "-c" not in checkouts[0]
    assert git(repo, "symbolic-ref", "--short", "HEAD").strip() == "legacy-new"


def test_stage_all_at_the_repository_root_stages_everything(ops, repo):
    write(repo, "pkg/mod.py", "two\n")
    write(repo, "top.txt", "changed\n")
    assert ops.main(repo, op="stage_all")["ok"] is True
    after = status(repo)
    assert after["pkg/mod.py"] == "M " and after["top.txt"] == "M "


# ------------------------------------------------------------------- discard


def test_discard_reverts_a_tracked_file(ops, repo):
    write(repo, "pkg/mod.py", "wrecked\n")
    got = ops.main(os.path.join(repo, "pkg"), op="discard", paths=["pkg/mod.py"])
    assert got["ok"] is True
    assert "pkg/mod.py" not in status(repo)
    with open(os.path.join(repo, "pkg", "mod.py"), encoding="utf-8") as handle:
        assert handle.read() == "one\n"


def test_discard_removes_an_untracked_file(ops, repo):
    write(repo, "pkg/fresh.txt", "new\n")
    got = ops.main(os.path.join(repo, "pkg"), op="discard", paths=["pkg/fresh.txt"])
    assert got["ok"] is True
    assert not os.path.exists(os.path.join(repo, "pkg", "fresh.txt"))


def test_discard_removes_an_untracked_directory(ops, repo):
    # `--untracked-files=normal` collapses a wholly untracked directory to one
    # `dir/` row, so the row the user clicks IS a directory — `clean -fd`, not
    # `-f` alone, which silently does nothing for a directory.
    write(repo, "pkg/scratch/a.txt", "a\n")
    write(repo, "pkg/scratch/deep/b.txt", "b\n")
    got = ops.main(os.path.join(repo, "pkg"), op="discard", paths=["pkg/scratch/"])
    assert got["ok"] is True, got
    assert not os.path.exists(os.path.join(repo, "pkg", "scratch"))


def test_discard_handles_a_mixed_batch_of_tracked_and_untracked(ops, repo):
    write(repo, "pkg/mod.py", "wrecked\n")
    write(repo, "pkg/fresh.txt", "new\n")
    got = ops.main(os.path.join(repo, "pkg"), op="discard",
                   paths=["pkg/mod.py", "pkg/fresh.txt"])
    assert got["ok"] is True
    assert status(repo) == {}


def test_discard_never_touches_an_ignored_file(ops, repo):
    # `git clean -x` is what would delete these, and it is FORBIDDEN here: a
    # `.env`, a `node_modules` or a virtualenv is exactly what people keep in an
    # ignored path, and "discard my edit" must never be able to mean that.
    write(repo, ".gitignore", "secrets.env\nbuild/\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "ignore", when="2026-10-02T10:00:00+00:00")
    write(repo, "secrets.env", "TOKEN=hunter2\n")
    write(repo, "build/artifact.bin", "junk\n")
    write(repo, "loose.txt", "untracked\n")

    got = ops.main(repo, op="discard_all")
    assert got["ok"] is True
    assert not os.path.exists(os.path.join(repo, "loose.txt")), "untracked went"
    assert os.path.exists(os.path.join(repo, "secrets.env")), "ignored file kept"
    assert os.path.exists(os.path.join(repo, "build", "artifact.bin"))


def test_no_op_ever_passes_the_x_flag_to_clean(ops, repo, monkeypatch):
    seen = []
    real_run = subprocess.run

    def spy_run(argv, **kwargs):
        seen.append(list(argv))
        return real_run(argv, **kwargs)

    monkeypatch.setattr(subprocess, "run", spy_run)
    write(repo, "loose.txt", "x\n")
    write(repo, "pkg/mod.py", "y\n")
    assert ops.main(repo, op="discard_all")["ok"] is True
    cleans = [argv for argv in seen if "clean" in argv]
    assert cleans, "the untracked half must actually run clean"
    for argv in cleans:
        assert "-x" not in argv and "-X" not in argv
        assert not any(a.startswith("-") and "x" in a.lstrip("-") for a in argv)


def test_discard_all_is_scoped(ops, repo):
    write(repo, "pkg/mod.py", "wrecked\n")
    write(repo, "top.txt", "also wrecked\n")
    assert ops.main(os.path.join(repo, "pkg"), op="discard_all")["ok"] is True
    remaining = status(repo)
    assert "pkg/mod.py" not in remaining
    assert remaining["top.txt"] == " M", "out of scope survives"


# ------------------------------------------------------- scope and containment


def test_a_path_outside_the_open_scope_is_refused(ops, repo):
    # `top.txt` is a perfectly ordinary file inside the repository — it is out of
    # SCOPE, which is a different and stricter rule (GT-13). Mutations are
    # restricted to what the view is actually showing.
    write(repo, "top.txt", "changed\n")
    for op in ("stage", "unstage", "discard"):
        got = ops.main(os.path.join(repo, "pkg"), op=op, paths=["top.txt"])
        assert got["ok"] is False, op
        assert got["reason"] == "outside-scope", (op, got)
    assert status(repo)["top.txt"] == " M", "and nothing happened"


def test_an_absolute_path_is_refused_before_git_runs(ops, repo, monkeypatch):
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: (_ for _ in ()).throw(
        AssertionError("git invoked with an unvalidated path")))
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **k: (_ for _ in ()).throw(
        AssertionError("git invoked with an unvalidated path")))
    got = ops.main(repo, op="stage", paths=[os.path.join(repo, "top.txt")])
    assert got["ok"] is False and got["reason"] == "outside-repo"


def test_a_dot_dot_path_is_refused_before_git_runs(ops, repo, monkeypatch):
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: (_ for _ in ()).throw(
        AssertionError("git invoked with an unvalidated path")))
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **k: (_ for _ in ()).throw(
        AssertionError("git invoked with an unvalidated path")))
    for bad in ("../elsewhere.txt", "pkg/../../nope", ".."):
        got = ops.main(repo, op="discard", paths=[bad])
        assert got["ok"] is False, bad
        assert got["reason"] == "outside-repo", bad


def test_an_option_shaped_path_is_refused(ops, repo):
    # `--` guards the pathspec, so this cannot become an option — but a name
    # starting with `-` is refused anyway, because nothing legitimate in this UI
    # produces one and defence in depth is free here.
    got = ops.main(repo, op="stage", paths=["--force"])
    assert got["ok"] is False and got["reason"] in ("outside-repo", "bad-path")


def test_a_symlink_escaping_the_repository_is_refused(ops, repo, tmp_path):
    # The string checks pass — every segment is repo-relative — but the
    # consumers of that name RESOLVE it, so a link is how a repo-relative-looking
    # name reaches outside the work tree.
    outside = tmp_path / "secret.txt"
    outside.write_text("SENSITIVE\n", encoding="utf-8")
    os.symlink(str(outside), os.path.join(repo, "leak.txt"))
    got = ops.main(repo, op="discard", paths=["leak.txt"])
    assert got["ok"] is False and got["reason"] == "outside-repo"
    assert outside.read_text(encoding="utf-8") == "SENSITIVE\n"


def test_a_file_scope_restricts_operations_to_that_one_file(ops, repo):
    write(repo, "pkg/mod.py", "two\n")
    write(repo, "pkg/keep.py", "changed\n")
    scope = os.path.join(repo, "pkg", "mod.py")
    assert ops.main(scope, op="stage", paths=["pkg/mod.py"])["ok"] is True
    sibling = ops.main(scope, op="stage", paths=["pkg/keep.py"])
    assert sibling["ok"] is False and sibling["reason"] == "outside-scope"


def test_the_number_of_paths_in_one_call_is_bounded(ops, repo, monkeypatch):
    monkeypatch.setattr(ops, "MAX_PATHS", 2)
    got = ops.main(repo, op="stage", paths=["a", "b", "c"])
    assert got["ok"] is False and got["reason"] == "too-many-paths"


# -------------------------------------------------------------------- commit


def test_an_empty_commit_message_is_our_own_refusal(ops, repo):
    write(repo, "pkg/mod.py", "two\n")
    ops.main(repo, op="stage", paths=["pkg/mod.py"])
    for blank in ("", "   ", "\n\t "):
        got = ops.main(repo, op="commit", message=blank)
        assert got["ok"] is False, repr(blank)
        assert got["reason"] == "empty-message", repr(blank)
        assert "message" in got["message"].lower()


def test_committing_with_nothing_staged_is_refused_cleanly(ops, repo):
    write(repo, "pkg/mod.py", "two\n")  # dirty, but NOT staged
    got = ops.main(repo, op="commit", message="nothing here")
    assert got["ok"] is False and got["reason"] == "nothing-staged"
    assert git(repo, "rev-list", "--count", "HEAD").strip() == "1"


def test_a_commit_lands_and_returns_its_short_sha_and_subject(ops, repo):
    write(repo, "pkg/mod.py", "two\n")
    ops.main(os.path.join(repo, "pkg"), op="stage", paths=["pkg/mod.py"])
    got = ops.main(os.path.join(repo, "pkg"), op="commit", message="a real commit")
    assert got["ok"] is True, got
    assert got["subject"] == "a real commit"
    assert got["short"] and len(got["short"]) >= 4
    assert git(repo, "rev-parse", "--short", "HEAD").strip() == got["short"]
    assert git(repo, "rev-list", "--count", "HEAD").strip() == "2"


def test_a_commit_is_index_based_and_carries_out_of_scope_staged_work(ops, repo):
    # This is the honesty rule's OTHER half (GT-14): the commit really does take
    # the whole index, which is why the reader reports `staged_outside` and the
    # view warns. `git commit -- <paths>` is what we refuse to do, because it
    # commits the WORKING TREE for those paths and bypasses the index — a silent
    # data surprise, and not what the word "commit" means.
    write(repo, "pkg/mod.py", "two\n")
    write(repo, "top.txt", "changed\n")
    git(repo, "add", "-A")
    assert ops.main(os.path.join(repo, "pkg"), op="commit",
                    message="everything staged")["ok"] is True
    touched = git(repo, "show", "--name-only", "--format=", "HEAD").split()
    assert sorted(touched) == ["pkg/mod.py", "top.txt"]


def test_a_multiline_commit_message_survives_verbatim(ops, repo):
    # The message is ONE argv element to `-m`. It may hold newlines, quotes,
    # backticks, a `$(...)` — none of it is ever interpreted, because there is no
    # shell anywhere in this module.
    body = "subject line\n\nbody with $(touch /tmp/pwned) and `backticks` and 'quotes'"
    write(repo, "pkg/mod.py", "two\n")
    ops.main(repo, op="stage", paths=["pkg/mod.py"])
    assert ops.main(repo, op="commit", message=body)["ok"] is True
    assert git(repo, "log", "-1", "--format=%B").rstrip("\n") == body
    assert not os.path.exists("/tmp/pwned")


# ------------------------------------------------------------------ branches


def test_branch_create_with_checkout_switches_to_it(ops, repo):
    got = ops.main(repo, op="branch_create", name="feature/x", checkout=True)
    assert got["ok"] is True, got
    assert git(repo, "symbolic-ref", "--short", "HEAD").strip() == "feature/x"


def test_branch_create_without_checkout_leaves_head_alone(ops, repo):
    assert ops.main(repo, op="branch_create", name="later",
                    checkout=False)["ok"] is True
    assert git(repo, "symbolic-ref", "--short", "HEAD").strip() == "main"
    assert "later" in git(repo, "for-each-ref", "--format=%(refname:short)",
                          "refs/heads/")


def test_branch_checkout_moves_head(ops, repo):
    git(repo, "branch", "other")
    got = ops.main(repo, op="branch_checkout", name="other")
    assert got["ok"] is True, got
    assert git(repo, "symbolic-ref", "--short", "HEAD").strip() == "other"


def test_branch_checkout_is_repo_wide_even_from_a_scoped_view(ops, repo):
    # A branch IS a repository concept — there is no such thing as checking one
    # out "just for pkg/". Deliberate and documented (GT-13).
    git(repo, "branch", "other")
    assert ops.main(os.path.join(repo, "pkg"), op="branch_checkout",
                    name="other")["ok"] is True
    assert git(repo, "symbolic-ref", "--short", "HEAD").strip() == "other"


def test_branch_delete_is_safe_only_and_surfaces_gits_refusal(ops, repo):
    git(repo, "checkout", "-q", "-b", "unmerged")
    write(repo, "pkg/mod.py", "divergent\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "divergent", when="2026-10-03T10:00:00+00:00")
    git(repo, "checkout", "-q", "main")

    got = ops.main(repo, op="branch_delete", name="unmerged")
    assert got["ok"] is False, got
    assert "not fully merged" in got["message"].lower()
    # And the branch is still there — `-D` is never reachable from this module.
    assert "unmerged" in git(repo, "for-each-ref", "--format=%(refname:short)",
                             "refs/heads/")


def test_branch_delete_removes_a_merged_branch(ops, repo):
    git(repo, "branch", "merged")
    assert ops.main(repo, op="branch_delete", name="merged")["ok"] is True
    assert "merged" not in git(repo, "for-each-ref", "--format=%(refname:short)",
                               "refs/heads/").split()


def test_a_malformed_branch_name_is_refused_by_git_not_by_a_regex(ops, repo):
    # `git check-ref-format --branch` is the authority: hand-rolling the rules
    # (no `..`, no `~^:?*[`, no trailing `.lock`, no leading/trailing slash, no
    # control characters, no "@{") is how a name that git accepts gets rejected
    # and, worse, one it rejects gets through.
    for bad in ("bad name", "with..dots", "tail.lock", "has~tilde", "trailing/",
                "", "   ", "ctrl\x01char"):
        got = ops.main(repo, op="branch_create", name=bad)
        assert got["ok"] is False, repr(bad)
        assert got["reason"] == "bad-branch", (bad, got)


def test_a_branch_name_starting_with_a_dash_is_refused_before_git_sees_it(
        ops, repo):
    # `check-ref-format` has no `--` terminator, so a leading `-` would be read
    # as one of ITS options. This is the one rule that cannot be delegated.
    for bad in ("-f", "--force", "-"):
        got = ops.main(repo, op="branch_create", name=bad)
        assert got["ok"] is False, bad
        assert got["reason"] == "bad-branch", bad


def test_a_branch_op_never_forces_anything(ops, repo, monkeypatch):
    seen = []
    real_run = subprocess.run

    def spy_run(argv, **kwargs):
        seen.append(list(argv))
        return real_run(argv, **kwargs)

    monkeypatch.setattr(subprocess, "run", spy_run)
    git(repo, "branch", "gone")
    ops.main(repo, op="branch_create", name="fresh", checkout=True)
    ops.main(repo, op="branch_checkout", name="main")
    ops.main(repo, op="branch_delete", name="gone")
    for argv in seen:
        assert "-D" not in argv
        assert "--force" not in argv and "-f" not in argv
        assert "--amend" not in argv and "rebase" not in argv
        assert "--hard" not in argv


# -------------------------------------------------------------------- stashes


def test_stash_push_is_scoped_and_apply_brings_it_back(ops, reader, repo):
    write(repo, "pkg/mod.py", "stashable\n")
    write(repo, "top.txt", "not stashable from here\n")

    pushed = ops.main(os.path.join(repo, "pkg"), op="stash_push",
                      message="scoped work")
    assert pushed["ok"] is True, pushed
    after = status(repo)
    assert "pkg/mod.py" not in after, "the in-scope change was stashed"
    assert after["top.txt"] == " M", "the out-of-scope change stayed put"

    listed = reader.main(repo, op="stashes")
    assert listed["stashes"][0]["message"] == "scoped work"

    applied = ops.main(os.path.join(repo, "pkg"), op="stash_apply", index=0,
                       sha=listed["stashes"][0]["sha"])
    assert applied["ok"] is True
    assert status(repo)["pkg/mod.py"] == " M"
    # apply KEEPS the entry; that is the difference from pop.
    assert len(reader.main(repo, op="stashes")["stashes"]) == 1


def test_stash_push_can_include_untracked_files(ops, repo):
    write(repo, "pkg/fresh.txt", "new\n")
    assert ops.main(os.path.join(repo, "pkg"), op="stash_push",
                    include_untracked=True)["ok"] is True
    assert not os.path.exists(os.path.join(repo, "pkg", "fresh.txt"))


def test_stash_push_with_nothing_to_stash_is_a_clean_refusal(ops, repo):
    got = ops.main(os.path.join(repo, "pkg"), op="stash_push")
    assert got["ok"] is False and got["reason"] == "nothing-to-stash"


def test_stash_pop_restores_and_removes_the_entry(ops, reader, repo):
    write(repo, "pkg/mod.py", "stashable\n")
    ops.main(repo, op="stash_push", message="popme")
    sha = reader.main(repo, op="stashes")["stashes"][0]["sha"]
    got = ops.main(repo, op="stash_pop", index=0, sha=sha)
    assert got["ok"] is True, got
    assert status(repo)["pkg/mod.py"] == " M"
    assert reader.main(repo, op="stashes")["stashes"] == []


def test_stash_drop_removes_the_entry_without_restoring_it(ops, reader, repo):
    write(repo, "pkg/mod.py", "stashable\n")
    ops.main(repo, op="stash_push", message="dropme")
    sha = reader.main(repo, op="stashes")["stashes"][0]["sha"]
    got = ops.main(repo, op="stash_drop", index=0, sha=sha)
    assert got["ok"] is True, got
    assert status(repo) == {}, "dropped, not restored"
    assert reader.main(repo, op="stashes")["stashes"] == []


def test_a_negative_or_absurd_stash_index_is_refused(ops, repo):
    for bad in (-1, -99):
        got = ops.main(repo, op="stash_drop", index=bad, sha="0" * 40)
        assert got["ok"] is False and got["reason"] == "bad-index", bad
    missing = ops.main(repo, op="stash_apply", index=7, sha="0" * 40)
    assert missing["ok"] is False and missing["reason"] == "no-such-stash"


def test_a_stash_op_without_an_entry_id_is_refused(ops, repo):
    # A bare index is a POSITION, and a position is not an identity. Refusing the
    # id-less call is what makes the identity check unskippable.
    write(repo, "pkg/mod.py", "stashable\n")
    ops.main(repo, op="stash_push", message="anon")
    for op in ("stash_apply", "stash_pop", "stash_drop"):
        got = ops.main(repo, op=op, index=0)
        assert got["ok"] is False, op
        assert got["reason"] == "bad-stash-id", (op, got)


def test_a_stash_that_shifted_under_the_request_is_refused_not_dropped(
        ops, reader, repo):
    # THE bug this guards. `stash@{0}` means "the newest entry right now", so a
    # `stash push` from anywhere — this view, another tab, a terminal — renumbers
    # every entry. A confirmation can sit in the URL indefinitely, so a
    # bounds-checked index alone would drop whatever happens to be at position 0
    # when the user finally clicks Yes: a different, still-wanted stash, gone for
    # good.
    write(repo, "pkg/mod.py", "first\n")
    ops.main(repo, op="stash_push", message="the one the user looked at")
    seen = reader.main(repo, op="stashes")["stashes"][0]
    assert seen["index"] == 0

    # …and now something else is stashed, so index 0 is a DIFFERENT entry.
    write(repo, "pkg/keep.py", "second\n")
    ops.main(repo, op="stash_push", message="an unrelated, newer stash")
    shifted = reader.main(repo, op="stashes")
    assert shifted["stashes"][0]["message"] == "an unrelated, newer stash"
    assert shifted["stashes"][1]["sha"] == seen["sha"], "it moved to index 1"

    got = ops.main(repo, op="stash_drop", index=0, sha=seen["sha"])
    assert got["ok"] is False, got
    assert got["reason"] == "stash-moved"
    # Both entries survive: the one the user meant AND the one they did not.
    after = reader.main(repo, op="stashes")["stashes"]
    assert len(after) == 2
    assert {s["sha"] for s in after} == {seen["sha"], shifted["stashes"][0]["sha"]}


def test_a_stash_id_that_is_not_an_object_name_never_reaches_git(ops, repo):
    write(repo, "pkg/mod.py", "stashable\n")
    ops.main(repo, op="stash_push", message="x")
    for bad in ("--upload-pack=touch /tmp/x", "stash@{0}", "zzzz", "HEAD"):
        got = ops.main(repo, op="stash_drop", index=0, sha=bad)
        assert got["ok"] is False, bad
        assert got["reason"] == "bad-stash-id", (bad, got)


# -------------------------------------------------------------- fetch / pull / push


@pytest.fixture()
def wired(tmp_path):
    """A repo with a real bare `origin`, and a second clone to move it from."""
    root = _seed(str(tmp_path / "local"))
    remote = with_remote(root, str(tmp_path / "origin.git"))
    other = str(tmp_path / "other")
    git(str(tmp_path), "clone", "-q", remote, other)
    git(other, "config", "user.name", "Other Author")
    git(other, "config", "user.email", "other@example.com")
    git(other, "config", "commit.gpgsign", "false")
    return root, remote, other


def test_push_publishes_local_commits(ops, wired):
    root, remote, _ = wired
    write(root, "pkg/mod.py", "pushed\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "to push", when="2026-10-04T10:00:00+00:00")
    got = ops.main(root, op="push")
    assert got["ok"] is True, got
    assert git(remote, "log", "-1", "--format=%s").strip() == "to push"


def test_push_is_refused_in_plain_words_for_a_guarded_copy(ops, reader, wired, tmp_path,
                                                           monkeypatch):
    # A copy of someone else's GitHub app (docs/CONTRIB_LOOP.md §16.0 P2)
    # carries `no-push://fused` on origin: the view says so instead of Push
    # (`repo.push_blocked`), the op answers with the same plain sentence, not
    # git's "remote helper" error, and nothing reaches the remote. The
    # sentence points at the app page, which always has the panel (§16.12).
    root, remote, _ = wired
    home = tmp_path / "apphome"
    home.mkdir()
    monkeypatch.setenv("FUSED_RENDER_HOME_DIR", str(home))
    before = git(remote, "rev-parse", "HEAD").strip()
    assert reader.main(root)["repo"]["push_blocked"] is None
    git(root, "config", "remote.origin.url", "https://github.com/alice/x.git")
    git(root, "config", "remote.origin.pushurl", "no-push://fused")
    blocked = reader.main(root)["repo"]["push_blocked"]
    assert blocked == "This app follows alice/x. Send your changes from its app page."
    write(root, "pkg/mod.py", "kept here\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "local only", when="2026-10-04T10:00:00+00:00")
    got = ops.main(root, op="push")
    assert got["ok"] is False and got["reason"] == "follows-author"
    assert got["message"] == blocked
    assert git(remote, "rev-parse", "HEAD").strip() == before


def test_push_publishes_a_branch_that_has_no_upstream_yet(ops, wired):
    # The decision this pins: a push from a branch with no upstream SETS one
    # (`--set-upstream <remote> <branch>`) rather than failing with git's
    # "has no upstream branch" advice, which no button in a GUI can act on.
    # It is still never a force: it can only create a ref that does not exist.
    root, remote, _ = wired
    git(root, "checkout", "-q", "-b", "published")
    write(root, "pkg/mod.py", "on a new branch\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "new branch work",
        when="2026-10-05T10:00:00+00:00")
    got = ops.main(root, op="push")
    assert got["ok"] is True, got
    assert "published" in git(remote, "for-each-ref", "--format=%(refname:short)",
                              "refs/heads/").split()
    assert git(root, "rev-parse", "--abbrev-ref",
               "published@{upstream}").strip() == "origin/published"


def test_fetch_updates_the_remote_tracking_ref_without_touching_the_worktree(
        ops, reader, wired):
    root, _, other = wired
    write(other, "pkg/mod.py", "from elsewhere\n")
    git(other, "add", "-A")
    git(other, "commit", "-q", "-m", "elsewhere", when="2026-10-06T10:00:00+00:00")
    git(other, "push", "-q")

    assert reader.main(root)["repo"]["behind"] == 0, "not fetched yet"
    got = ops.main(root, op="fetch")
    assert got["ok"] is True, got
    assert reader.main(root)["repo"]["behind"] == 1
    assert git(root, "log", "-1", "--format=%s").strip() == "seed", "HEAD unmoved"


def test_pull_fast_forwards(ops, reader, wired):
    root, _, other = wired
    write(other, "pkg/mod.py", "from elsewhere\n")
    git(other, "add", "-A")
    git(other, "commit", "-q", "-m", "elsewhere", when="2026-10-07T10:00:00+00:00")
    git(other, "push", "-q")

    got = ops.main(root, op="pull")
    assert got["ok"] is True, got
    assert git(root, "log", "-1", "--format=%s").strip() == "elsewhere"


def test_pull_refuses_a_non_fast_forward_instead_of_merging(ops, wired):
    # Diverged histories are a decision only a human can make, and both automatic
    # answers (merge, rebase) rewrite or complicate history behind their back.
    # `--ff-only` turns that into a refusal, and the refusal names a terminal.
    root, _, other = wired
    write(other, "pkg/mod.py", "theirs\n")
    git(other, "add", "-A")
    git(other, "commit", "-q", "-m", "theirs", when="2026-10-08T10:00:00+00:00")
    git(other, "push", "-q")
    write(root, "pkg/mod.py", "mine\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "mine", when="2026-10-09T10:00:00+00:00")

    got = ops.main(root, op="pull")
    assert got["ok"] is False, got
    assert got["reason"] == "not-fast-forward"
    assert "terminal" in got["message"].lower()
    # Nothing was merged, nothing was rebased.
    assert git(root, "log", "-1", "--format=%s").strip() == "mine"
    assert git(root, "rev-list", "--count", "HEAD").strip() == "2"
    # The refusal also carries the command and git's COMPLETE output, which the
    # "Fix with AI" prompt quotes (the toast sentence above is only a summary).
    assert got["command"].startswith("git pull --ff-only")
    assert "fast-forward" in got["output"].lower()


def test_a_repository_with_no_remote_refuses_the_network_ops(ops, repo):
    for op in ("fetch", "pull", "push"):
        got = ops.main(repo, op=op)
        assert got["ok"] is False, op
        assert got["reason"] == "no-remote", (op, got)


def test_several_remotes_with_no_origin_and_no_upstream_is_refused(ops, repo, tmp_path):
    # This branch decides whether fetch/pull/push are offered at all, and there
    # is no defensible guess here — picking one for the user is how work lands on
    # the wrong server. The refusal names the situation instead.
    for name in ("upstream", "fork"):
        git(repo, "remote", "add", name, str(tmp_path / (name + ".git")))
    for op in ("fetch", "pull", "push"):
        got = ops.main(repo, op=op)
        assert got["ok"] is False, op
        assert got["reason"] == "no-remote", (op, got)
        assert "several" in got["message"].lower(), got


def test_a_sole_remote_that_is_not_called_origin_is_used(ops, repo, tmp_path):
    # The other side of the same rule: one remote is not a guess.
    remote = str(tmp_path / "elsewhere.git")
    from _git_repo import bare_repo

    bare_repo(remote)
    git(repo, "remote", "add", "elsewhere", remote)
    got = ops.main(repo, op="push")
    assert got["ok"] is True, got
    assert "elsewhere" in got["detail"]


# --------------------------------------------------------- identity / remote
#
# The two local prerequisites for "Publish to GitHub": a committer identity
# (without one `commit` fails with git's own "Please tell me who you are") and
# an `origin` remote to push the first commit to. Neither is a destructive op —
# `set_identity` writes one repo-local config file, `remote_add` refuses
# outright rather than overwrite anything — so both live in `_SAFE_OPS`.


def test_set_identity_round_trips_through_git_config(ops, repo):
    got = ops.main(repo, op="set_identity", name="Jane Doe", email="jane@example.com")
    assert got["ok"] is True, got
    assert git(repo, "config", "--local", "--get", "user.name").strip() == "Jane Doe"
    assert git(repo, "config", "--local", "--get", "user.email").strip() == "jane@example.com"


def test_set_identity_is_repo_local_not_global(ops, repo):
    # `--local` is not a courtesy: this module must never write to a user's own
    # `~/.gitconfig`, which is exactly what a bare `git config` (no scope flag)
    # would do when no local value exists yet.
    seen = []
    real_run = subprocess.run

    def spy_run(argv, **kwargs):
        seen.append(list(argv))
        return real_run(argv, **kwargs)

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(subprocess, "run", spy_run)
        assert ops.main(repo, op="set_identity", name="Jane Doe",
                        email="jane@example.com")["ok"] is True
    configs = [argv for argv in seen if "config" in argv]
    assert configs, seen
    for argv in configs:
        assert "--local" in argv, argv
        assert "--global" not in argv and "--system" not in argv


def test_set_identity_refuses_a_blank_name_or_email(ops, repo):
    for name, email in (("", "a@b.com"), ("   ", "a@b.com"),
                        ("Jane", ""), ("Jane", "   ")):
        got = ops.main(repo, op="set_identity", name=name, email=email)
        assert got["ok"] is False, (name, email)
        assert got["reason"] == "bad-identity", (name, email, got)


def test_set_identity_refuses_a_leading_dash_name_or_email(ops, repo):
    # Neither value has a `--` terminator ahead of it in `git config <key>
    # <value>`, so a dash-leading value is the one thing that cannot be left to
    # git to reject — same rule, same reason, as a branch name.
    for name, email in (("--evil", "a@b.com"), ("Jane", "--evil")):
        got = ops.main(repo, op="set_identity", name=name, email=email)
        assert got["ok"] is False, (name, email)
        assert got["reason"] == "bad-identity", (name, email, got)


def test_remote_add_creates_the_named_remote(ops, repo):
    got = ops.main(repo, op="remote_add", name="origin",
                   url="https://example.com/octo/cat.git")
    assert got["ok"] is True, got
    assert git(repo, "remote", "get-url", "origin").strip() == (
        "https://example.com/octo/cat.git")


def test_remote_add_defaults_the_name_to_origin(ops, repo):
    got = ops.main(repo, op="remote_add", url="https://example.com/octo/cat.git")
    assert got["ok"] is True, got
    assert "origin" in git(repo, "remote").split()


def test_remote_add_refuses_a_blank_url(ops, repo):
    for bad in ("", "   "):
        got = ops.main(repo, op="remote_add", url=bad)
        assert got["ok"] is False, repr(bad)
        assert got["reason"] == "bad-remote", (bad, got)


def test_remote_add_refuses_a_leading_dash_url_or_name(ops, repo):
    got = ops.main(repo, op="remote_add", url="--upload-pack=touch /tmp/pwned")
    assert got["ok"] is False and got["reason"] == "bad-remote", got
    got = ops.main(repo, op="remote_add", name="--evil",
                   url="https://example.com/x.git")
    assert got["ok"] is False and got["reason"] == "bad-remote", got
    assert "origin" not in git(repo, "remote").split()


def test_remote_add_refuses_when_a_remote_already_exists(ops, repo, tmp_path):
    with_remote(repo, str(tmp_path / "origin.git"))
    got = ops.main(repo, op="remote_add", name="upstream",
                   url="https://example.com/octo/cat.git")
    assert got["ok"] is False, got
    assert got["reason"] == "remote-exists", got
    assert git(repo, "remote").split() == ["origin"], "nothing new was added"


# --------------------------------------------------- dirty-tree guard / app dir


def test_require_clean_passes_on_a_clean_repo(ops, repo):
    assert ops._require_clean(repo) is None


def test_require_clean_refuses_an_unstaged_edit(ops, repo):
    write(repo, "top.txt", "changed\n")
    with pytest.raises(ops._Refused) as exc:
        ops._require_clean(repo)
    assert exc.value.payload["reason"] == "dirty"


def test_require_clean_refuses_a_staged_uncommitted_change(ops, repo):
    write(repo, "top.txt", "changed\n")
    git(repo, "add", "top.txt")
    with pytest.raises(ops._Refused) as exc:
        ops._require_clean(repo)
    assert exc.value.payload["reason"] == "dirty"


def test_require_clean_refuses_an_untracked_file(ops, repo):
    write(repo, "fresh.txt", "new\n")
    with pytest.raises(ops._Refused) as exc:
        ops._require_clean(repo)
    assert exc.value.payload["reason"] == "dirty"


def test_require_app_dir_resolves_a_file_inside_an_app_folder(ops, repo):
    write(repo, "app/index.html", '<meta name="fused-app">\n')
    write(repo, "app/main.py", "x = 1\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "add app")
    rel = ops._require_app_dir(repo, os.path.join(repo, "app", "main.py"))
    assert rel == "app"


def test_require_app_dir_resolves_the_folder_itself(ops, repo):
    write(repo, "app/index.html", '<meta name="fused-app">\n')
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "add app")
    rel = ops._require_app_dir(repo, os.path.join(repo, "app"))
    assert rel == "app"


def test_require_app_dir_refuses_a_plain_repo_file(ops, repo):
    with pytest.raises(ops._Refused) as exc:
        ops._require_app_dir(repo, os.path.join(repo, "top.txt"))
    assert exc.value.payload["reason"] == "no-app-dir"


def test_require_app_dir_refuses_an_html_with_no_fused_app_meta(ops, repo):
    write(repo, "plain/index.html", "<html></html>\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "add plain html")
    with pytest.raises(ops._Refused) as exc:
        ops._require_app_dir(repo, os.path.join(repo, "plain", "index.html"))
    assert exc.value.payload["reason"] == "no-app-dir"


# ------------------------------------------------------------------ app_restore


def _app_repo(root):
    """A repo with an app folder and a file outside it, two commits apiece —
    so a restore of the app folder to the OLDER commit has both a real diff
    inside the app folder to prove, and a real file outside it to prove
    untouched.
    """
    os.makedirs(root, exist_ok=True)
    git(root, "init", "-q")
    git(root, "config", "user.name", "Fixture Author")
    git(root, "config", "user.email", "fixture@example.com")
    git(root, "config", "commit.gpgsign", "false")
    write(root, "app/index.html", '<meta name="fused-app">\n')
    write(root, "app/main.py", "VERSION = 1\n")
    write(root, "outside.txt", "outside v1\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "v1", when="2026-10-01T10:00:00+00:00")
    old_sha = git(root, "rev-parse", "HEAD").strip()

    write(root, "app/main.py", "VERSION = 2\n")
    write(root, "outside.txt", "outside v2\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "v2", when="2026-10-02T10:00:00+00:00")
    return root, old_sha


@pytest.fixture()
def app_repo(tmp_path):
    return _app_repo(str(tmp_path / "app-repo"))


def _app_file(root):
    return os.path.join(root, "app", "main.py")


def test_app_restore_commits_the_app_folder_back_to_an_older_version(ops, app_repo):
    root, old_sha = app_repo
    before_branch = git(root, "symbolic-ref", "--short", "HEAD").strip()
    before_log = len(git(root, "log", "--oneline").strip().split("\n"))
    # What `write()` actually put in `old_sha`'s blob.
    old_content = git(root, "show", f"{old_sha}:app/main.py")

    got = ops.main(_app_file(root), op="app_restore", sha=old_sha)

    assert got["ok"] is True, got
    assert got["op"] == "app_restore"
    assert git(root, "show", "HEAD:app/main.py") == old_content
    # HEAD stays on the branch — not detached.
    assert git(root, "symbolic-ref", "--short", "HEAD").strip() == before_branch
    after_log = len(git(root, "log", "--oneline").strip().split("\n"))
    assert after_log == before_log + 1, "exactly one new commit"
    # No history rewriting: the original v1 commit is untouched and still
    # reachable, and the v2 commit this restore is based on is too.
    assert git(root, "cat-file", "-t", old_sha).strip() == "commit"
    assert old_sha in git(root, "log", "--format=%H").strip().split("\n")


def _tree(root, sha, rel):
    """`git ls-tree -r <sha> -- <rel>`, as `{path: blob_sha}` — the whole
    tree's identity, not a couple of files picked by hand."""
    out = git(root, "ls-tree", "-r", sha, "--", rel)
    entries = {}
    for line in out.strip().split("\n"):
        if not line:
            continue
        meta, path = line.split("\t", 1)
        entries[path] = meta.split()[2]  # mode, type, blob-sha, path
    return entries


def test_app_restore_makes_the_app_folder_BYTE_IDENTICAL_to_sha(ops, app_repo):
    """FINDING 1: `git checkout <sha> -- <scope>` only overwrites paths
    PRESENT at `sha` — a file ADDED after `sha` survives the restore, so the
    resulting tree is neither version. `_app_repo`'s v2 commit adds
    `app/helper.py`; restoring to v1 must remove it, not merely rewrite
    `main.py` back to v1's content."""
    root, old_sha = app_repo
    write(root, "app/helper.py", "I did not exist at old_sha\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "v3 adds helper.py",
        when="2026-10-03T10:00:00+00:00")
    assert os.path.exists(os.path.join(root, "app", "helper.py"))

    got = ops.main(_app_file(root), op="app_restore", sha=old_sha)
    assert got["ok"] is True, got

    assert not os.path.exists(os.path.join(root, "app", "helper.py")), (
        "helper.py was added after old_sha and must be gone after the restore")
    # THE non-skippable assertion: the whole app-folder tree matches sha's own,
    # not just the couple of files a narrower check might happen to look at.
    assert _tree(root, "HEAD", "app") == _tree(root, old_sha, "app")


def test_app_restore_leaves_files_outside_the_app_folder_byte_identical(
        ops, app_repo):
    # THE non-skippable assertion: a pathspec bug here would make this a
    # repo-wide rollback wearing an app-scoped label.
    root, old_sha = app_repo
    outside_path = os.path.join(root, "outside.txt")
    with open(outside_path, "rb") as fh:
        before = fh.read()
    index_before = git(root, "show", "HEAD:outside.txt")

    got = ops.main(_app_file(root), op="app_restore", sha=old_sha)
    assert got["ok"] is True, got

    with open(outside_path, "rb") as fh:
        after = fh.read()
    # Byte-identical means the restore didn't touch this file at all — so the
    # honest check is the working-tree bytes before vs. after, and the index
    # blob before vs. after.
    assert after == before
    assert git(root, "show", "HEAD:outside.txt") == index_before


def test_app_restore_refuses_on_a_dirty_repo_and_leaves_no_commit(ops, app_repo):
    root, old_sha = app_repo
    write(root, "outside.txt", "dirty\n")
    before_log = git(root, "log", "--oneline").strip()

    got = ops.main(_app_file(root), op="app_restore", sha=old_sha)

    assert got["ok"] is False and got["reason"] == "dirty", got
    assert git(root, "log", "--oneline").strip() == before_log
    with open(os.path.join(root, "outside.txt"), encoding="utf-8") as fh:
        assert fh.read() == "dirty\n"


def test_app_restore_refuses_when_already_at_that_version(ops, app_repo):
    root, old_sha = app_repo
    head_sha = git(root, "rev-parse", "HEAD").strip()

    got = ops.main(_app_file(root), op="app_restore", sha=head_sha)

    assert got["ok"] is False and got["reason"] == "no-op-restore", got


def _install_rejecting_hook(root, name):
    """A `pre-commit` (or `commit-msg`) hook that always exits 1 — the
    cleanest deterministic way to make `git commit` fail without touching
    anything about the commit's own content."""
    hooks = os.path.join(root, ".git", "hooks")
    os.makedirs(hooks, exist_ok=True)
    path = os.path.join(hooks, name)
    with open(path, "w") as fh:
        fh.write("#!/bin/sh\necho 'refused by hook' >&2\nexit 1\n")
    os.chmod(path, 0o755)


def test_app_restore_undoes_the_checkout_when_the_commit_itself_fails(
        ops, app_repo):
    """FINDING 2: `checkout <sha> -- <scope>` updates the index AND the
    working tree; if the commit that is meant to follow it then fails (a
    rejecting `pre-commit` hook here — a missing `user.email` or a gpg
    failure are the same shape in practice), the repo must NOT be left
    straddling the two versions. `_require_clean` would otherwise refuse
    every later op on this repo forever, on a tree the user never touched."""
    root, old_sha = app_repo
    head_sha = git(root, "rev-parse", "HEAD").strip()
    before_status = git(root, "status", "--porcelain").strip()
    with open(_app_file(root), encoding="utf-8") as fh:
        before_main = fh.read()
    _install_rejecting_hook(root, "pre-commit")

    got = ops.main(_app_file(root), op="app_restore", sha=old_sha)

    assert got["ok"] is False, got
    assert got["reason"] != "no-op-restore", got
    # No commit happened — HEAD did not move.
    assert git(root, "rev-parse", "HEAD").strip() == head_sha
    # THE non-skippable assertion: the working tree and index are back to
    # exactly what they were before this op touched anything, not merely
    # "some content restored somewhere".
    assert git(root, "status", "--porcelain").strip() == before_status
    with open(_app_file(root), encoding="utf-8") as fh:
        assert fh.read() == before_main == "VERSION = 2\n"


def _app_repo_gitignored(root):
    """The app folder is tracked at `old_sha`, then gitignored — `git rm
    --cached` untracks it (keeping the files on disk) and a later commit
    adds `.gitignore`. `_require_clean` sees a clean tree (ignored files
    never show in `status --porcelain`) even though the app folder exists,
    from HEAD's own tree's point of view, only at `old_sha`."""
    os.makedirs(root, exist_ok=True)
    git(root, "init", "-q")
    git(root, "config", "user.name", "Fixture Author")
    git(root, "config", "user.email", "fixture@example.com")
    git(root, "config", "commit.gpgsign", "false")
    write(root, "app/index.html", '<meta name="fused-app">\n')
    write(root, "app/main.py", "VERSION = 1\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "v1 tracks app/", when="2026-10-01T10:00:00+00:00")
    old_sha = git(root, "rev-parse", "HEAD").strip()

    write(root, ".gitignore", "app/\n")
    git(root, "rm", "-r", "-q", "--cached", "app")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "v2 gitignores app/",
        when="2026-10-02T10:00:00+00:00")
    return root, old_sha


@pytest.fixture()
def app_repo_gitignored(tmp_path):
    return _app_repo_gitignored(str(tmp_path / "app-repo-gitignored"))


def test_app_restore_recovery_removes_a_gitignored_app_folder_HEAD_never_tracked(
        ops, app_repo_gitignored):
    """ITEM 1's LOW (round 4): the recovery from a failed commit restores
    to `HEAD` by re-entering `_restore_scope_from`, which used to refuse
    with "no-such-version" whenever `HEAD`'s own tree holds nothing under
    the scope — exactly this case, where the app folder is gitignored so
    `HEAD` never tracks it at all. That refusal fired BEFORE the removal
    that undoes the checkout, so the content the failed restore staged
    stayed staged forever, and every later op on this repo would be
    blocked by `_require_clean` on a tree the user never touched. Only
    the removal is needed here — no checkout — so the recovery must allow
    an empty target instead of refusing."""
    root, old_sha = app_repo_gitignored
    head_sha = git(root, "rev-parse", "HEAD").strip()
    assert git(root, "status", "--porcelain").strip() == ""
    _install_rejecting_hook(root, "pre-commit")

    got = ops.main(_app_file(root), op="app_restore", sha=old_sha)

    assert got["ok"] is False, got
    assert git(root, "rev-parse", "HEAD").strip() == head_sha
    # THE non-skippable assertion: the recovery actually ran the removal
    # instead of refusing outright — nothing from the failed restore is
    # left staged, and the scope is back to matching HEAD (nothing tracked
    # there), not straddling `old_sha` and HEAD forever.
    assert git(root, "status", "--porcelain").strip() == "", (
        "the recovery must undo the staged checkout, not refuse and leave "
        "it sitting in the index")
    assert git(root, "ls-files", "app").strip() == ""


def test_app_restore_recovery_never_deletes_a_gitignored_app_folder_from_disk(
        ops, app_repo_gitignored):
    """ROUND 5, ITEM C: the test above (`..._removes_a_gitignored_app_folder_
    HEAD_never_tracked`) only checks the INDEX (`ls-files`) and `status
    --porcelain` — both of which read the same whether the recovery
    untracked the app folder or deleted it outright, because ignored files
    never show up in either. It is blind to what actually happened on DISK.

    `allow_empty_target=True` (round 4) makes the recovery skip the refusal
    and fall straight through to `git rm -r -f` of every extra path — and
    since `HEAD` holds nothing under a gitignored scope, EVERY currently
    tracked path (the checkout of `old_sha` staged, right before the commit
    that was rejected) is an "extra". `-f` with no `--cached` removes the
    WORKING TREE copy too: the app folder is deleted from disk, not merely
    untracked. Before round 4 this same failure left the checked-out
    content sitting there uncommitted (recoverable by hand); round 4 turned
    that into an unrecoverable delete — the exact destructive class it was
    trying to close, just moved to a different trigger.

    The fix: a removal with no replacement being checked out (`sha_paths`
    empty) must only ever untrack (`--cached`), never touch the working
    tree — `_require_clean` still sees a clean repo afterward (ignored
    files don't show in `status --porcelain` either way), but the user's
    files survive.
    """
    root, old_sha = app_repo_gitignored
    _install_rejecting_hook(root, "pre-commit")
    assert os.path.exists(_app_file(root))
    with open(_app_file(root), encoding="utf-8") as fh:
        before = fh.read()

    got = ops.main(_app_file(root), op="app_restore", sha=old_sha)

    assert got["ok"] is False, got
    # THE non-skippable assertion: the app folder's files are still on disk
    # afterward — a failed restore/recovery must never make the folder
    # DISAPPEAR, whatever it does to git's own bookkeeping of it.
    assert os.path.exists(os.path.join(root, "app")), (
        "the app folder must survive a failed restore's recovery, even "
        "when HEAD's own tree holds nothing under it")
    assert os.path.exists(_app_file(root)), (
        "app/main.py must survive — it must never be deleted from disk "
        "just because there is no HEAD version to check out in its place")
    with open(_app_file(root), encoding="utf-8") as fh:
        assert fh.read() == before


def _app_repo_with_gap(root):
    """A history where the app folder EXISTS, then is DELETED, then is
    RE-ADDED — so a scoped `git log` on the app folder shows all three
    commits (the folder "has history" there) while the MIDDLE one's own
    tree has nothing under it. FINDING 1: `probeAppFolder` is sha-less, so
    Checkout/`app_restore` is armed for this middle commit exactly as it
    would be for any other row, and `git checkout <sha> -- ':(literal)app'`
    against it exits 1 with "did not match any file(s) known to git".
    """
    os.makedirs(root, exist_ok=True)
    git(root, "init", "-q")
    git(root, "config", "user.name", "Fixture Author")
    git(root, "config", "user.email", "fixture@example.com")
    git(root, "config", "commit.gpgsign", "false")
    write(root, "app/index.html", '<meta name="fused-app">\n')
    write(root, "app/main.py", "VERSION = 1\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "v1 has app/", when="2026-10-01T10:00:00+00:00")

    git(root, "rm", "-r", "-q", "app")
    git(root, "commit", "-q", "-m", "v2 deletes app/", when="2026-10-02T10:00:00+00:00")
    gap_sha = git(root, "rev-parse", "HEAD").strip()

    write(root, "app/index.html", '<meta name="fused-app">\n')
    write(root, "app/main.py", "VERSION = 3\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "v3 re-adds app/", when="2026-10-03T10:00:00+00:00")
    return root, gap_sha


@pytest.fixture()
def app_repo_with_gap(tmp_path):
    return _app_repo_with_gap(str(tmp_path / "app-repo-gap"))


def test_app_restore_refuses_when_the_app_folder_is_absent_at_that_sha(
        ops, app_repo_with_gap):
    """FINDING 1 (a): the reviewer's repro. `gap_sha` is a real commit that
    shows up in the app folder's own scoped log, yet its OWN tree has
    nothing under `app/` — `_restore_scope_from` must probe and refuse
    BEFORE it deletes, not delete-then-discover the checkout has nothing to
    bring back."""
    root, gap_sha = app_repo_with_gap
    head_sha = git(root, "rev-parse", "HEAD").strip()
    before_status = git(root, "status", "--porcelain").strip()
    with open(_app_file(root), encoding="utf-8") as fh:
        before_main = fh.read()

    got = ops.main(_app_file(root), op="app_restore", sha=gap_sha)

    assert got["ok"] is False, got
    assert got["reason"] not in ("git-failed",), (
        "a raw git failure, not a clean refusal", got)
    # Nothing was touched: no commit, no staged deletion, no missing file.
    assert git(root, "rev-parse", "HEAD").strip() == head_sha
    assert git(root, "status", "--porcelain").strip() == before_status == ""
    with open(_app_file(root), encoding="utf-8") as fh:
        assert fh.read() == before_main == "VERSION = 3\n"
    assert os.path.exists(_app_file(root))


def test_app_restore_recovers_when_the_checkout_itself_fails_after_the_rm(
        ops, app_repo, monkeypatch):
    """FINDING 1 (b): a checkout that fails AFTER the `rm` has already
    succeeded (a TIMEOUT_S expiry mid-checkout, a permission error, a
    collision with an existing ignored directory) must not leave the app
    folder wiped — `_restore_scope_from` has to restore from HEAD before
    propagating the checkout's own failure."""
    root, old_sha = app_repo
    head_sha = git(root, "rev-parse", "HEAD").strip()
    before_status = git(root, "status", "--porcelain").strip()
    with open(_app_file(root), encoding="utf-8") as fh:
        before_main = fh.read()
    real_run = subprocess.run

    def fake_run(argv, *args, **kwargs):
        if "checkout" in argv and old_sha in argv:
            return subprocess.CompletedProcess(
                argv, 1, b"", b"fatal: fake checkout failure\n")
        return real_run(argv, *args, **kwargs)

    monkeypatch.setattr(ops.subprocess, "run", fake_run)

    got = ops.main(_app_file(root), op="app_restore", sha=old_sha)

    assert got["ok"] is False, got
    assert git(root, "rev-parse", "HEAD").strip() == head_sha
    # THE non-skippable assertion: the working tree and index are back to
    # what they were before this op touched anything, not left wiped.
    assert git(root, "status", "--porcelain").strip() == before_status == ""
    with open(_app_file(root), encoding="utf-8") as fh:
        assert fh.read() == before_main == "VERSION = 2\n"


def test_app_restore_survives_a_persistent_checkout_failure(
        ops, app_repo, monkeypatch):
    """ITEM 1 (round 4): a checkout that fails for a PERSISTENT reason — a
    leftover `index.lock`, a permission error, a hung hook that will time
    out again on retry — fails identically on the recovery's own
    `checkout HEAD -- spec`. Before this fix, `_restore_scope_from` did
    `rm -r -f` of the whole scope BEFORE ever attempting a checkout, so
    when BOTH the `sha` checkout and the recovery's `HEAD` checkout fail,
    the `rm` had already succeeded and nothing brought the folder back —
    it stayed deleted from the working tree AND the index. The fix orders
    the checkout before any removal, so no failure of EITHER checkout can
    ever have deleted anything."""
    root, old_sha = app_repo
    head_sha = git(root, "rev-parse", "HEAD").strip()
    before_status = git(root, "status", "--porcelain").strip()
    real_run = subprocess.run

    def fake_run(argv, *args, **kwargs):
        if "checkout" in argv and (old_sha in argv or "HEAD" in argv):
            return subprocess.CompletedProcess(
                argv, 1, b"", b"fatal: fake persistent checkout failure\n")
        return real_run(argv, *args, **kwargs)

    monkeypatch.setattr(ops.subprocess, "run", fake_run)

    got = ops.main(_app_file(root), op="app_restore", sha=old_sha)

    assert got["ok"] is False, got
    # THE non-skippable assertion: neither checkout ever succeeded, so
    # nothing should ever have been removed — the folder must still be here.
    assert os.path.exists(_app_file(root)), (
        "a persistent checkout failure must not leave the app folder "
        "deleted")
    assert os.path.exists(os.path.join(root, "app", "index.html"))
    assert git(root, "rev-parse", "HEAD").strip() == head_sha
    assert git(root, "status", "--porcelain").strip() == before_status == ""
    with open(_app_file(root), encoding="utf-8") as fh:
        assert fh.read() == "VERSION = 2\n"


def test_app_restore_recovery_undoes_a_PARTIALLY_applied_checkout(
        ops, tmp_path, monkeypatch):
    """FINDING 4 (round 3): the existing recovery test above fakes a
    checkout that writes NOTHING before failing, so it cannot see this bug.
    A `TIMEOUT_S` expiry (the docstring's own example) can fire AFTER the
    child process has already written and staged some paths — here, a
    restore TARGET (`fwd_sha`) that holds `app/helper.py`, a path absent
    from HEAD. A bare `checkout HEAD -- spec` recovery only restores paths
    HEAD itself knows about; it does nothing about a path that exists at
    the target sha and not at HEAD, so `helper.py` stays added in the index
    and working tree — the scope is left dirty, and the next `_app_restore`
    is blocked by `_require_clean` on a tree the user never touched. The
    fix recurses into `_restore_scope_from(root, spec, "HEAD")`, which does
    the `rm` first and so removes `helper.py` too.
    """
    root = str(tmp_path / "app-repo-fwd")
    os.makedirs(root, exist_ok=True)
    git(root, "init", "-q")
    git(root, "config", "user.name", "Fixture Author")
    git(root, "config", "user.email", "fixture@example.com")
    git(root, "config", "commit.gpgsign", "false")
    write(root, "app/index.html", '<meta name="fused-app">\n')
    write(root, "app/main.py", "VERSION = 1\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "v1", when="2026-10-01T10:00:00+00:00")
    head_sha = git(root, "rev-parse", "HEAD").strip()

    # A sibling commit (a branch this app folder never actually moved onto)
    # that adds `helper.py` on top of v1 — the restore TARGET, not HEAD.
    git(root, "checkout", "-q", "-b", "fwd")
    write(root, "app/helper.py", "I do not exist at HEAD\n")
    write(root, "app/main.py", "VERSION = 2\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "fwd adds helper.py",
        when="2026-10-02T10:00:00+00:00")
    fwd_sha = git(root, "rev-parse", "HEAD").strip()
    git(root, "checkout", "-q", "main")
    assert git(root, "rev-parse", "HEAD").strip() == head_sha

    before_status = git(root, "status", "--porcelain").strip()
    real_run = subprocess.run

    def fake_run(argv, *args, **kwargs):
        if "checkout" in argv and fwd_sha in argv:
            # Simulate a checkout that actually wrote to disk (staged
            # `helper.py` and rewrote `main.py`) before the TIMEOUT_S
            # expiry the docstring calls out — the process already did its
            # work; only the report of it comes back late and as a failure.
            real_run(argv, *args, **kwargs)
            return subprocess.CompletedProcess(
                argv, 1, b"", b"fatal: fake late-arriving checkout failure\n")
        return real_run(argv, *args, **kwargs)

    monkeypatch.setattr(ops.subprocess, "run", fake_run)

    got = ops.main(_app_file(root), op="app_restore", sha=fwd_sha)

    assert got["ok"] is False, got
    assert git(root, "rev-parse", "HEAD").strip() == head_sha
    # THE non-skippable assertion: `helper.py` (present at fwd_sha, absent
    # from HEAD) must not survive the recovery — the scope must be back to
    # exactly what it was before this op touched anything, not "HEAD's own
    # paths overwritten, everything else left as the failed checkout put it".
    assert not os.path.exists(os.path.join(root, "app", "helper.py")), (
        "a bare `checkout HEAD -- spec` recovery cannot remove a path HEAD "
        "does not know about — this must come back deleted")
    with open(_app_file(root), encoding="utf-8") as fh:
        assert fh.read() == "VERSION = 1\n"
    assert git(root, "status", "--porcelain").strip() == before_status == ""


def test_app_restore_names_the_original_cause_when_recovery_ALSO_fails(
        ops, app_repo, monkeypatch):
    """FINDING 2: `_restore_scope_from(root, spec, "HEAD")` runs inside
    `except _Refused:` to undo a failed commit. If IT raises too, the
    surfaced message must still name the ORIGINAL refusal (the rejecting
    hook here), not the recovery's own git-failed/timeout — with a note
    that the undo also failed."""
    root, old_sha = app_repo
    _install_rejecting_hook(root, "pre-commit")
    real_run = subprocess.run

    def fake_run(argv, *args, **kwargs):
        if "checkout" in argv and "HEAD" in argv:
            return subprocess.CompletedProcess(
                argv, 1, b"", b"fatal: fake recovery failure\n")
        return real_run(argv, *args, **kwargs)

    monkeypatch.setattr(ops.subprocess, "run", fake_run)

    got = ops.main(_app_file(root), op="app_restore", sha=old_sha)

    assert got["ok"] is False, got
    assert "refused by hook" in got["message"], (
        "the ORIGINAL cause (the hook) must still be named", got)
    assert "also failed" in got["message"].lower() or \
        "manual" in got["message"].lower(), (
        "must say the undo also failed", got)


# ---------------------------------------------------------------------- revert


def _revert_repo(root):
    """A history shaped so reverting the MIDDLE commit conflicts: c1 adds a
    file, c2 (the revert target) appends a line, c3 edits that same line —
    reverting c2 tries to remove a line that no longer reads what c2 left."""
    os.makedirs(root, exist_ok=True)
    git(root, "init", "-q")
    git(root, "config", "user.name", "Fixture Author")
    git(root, "config", "user.email", "fixture@example.com")
    git(root, "config", "commit.gpgsign", "false")
    write(root, "f.txt", "line1\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "c1", when="2026-10-01T10:00:00+00:00")

    write(root, "f.txt", "line1\nline2\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "c2 add line2", when="2026-10-02T10:00:00+00:00")
    target_sha = git(root, "rev-parse", "HEAD").strip()

    write(root, "f.txt", "line1\nline2 edited\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "c3 edit line2", when="2026-10-03T10:00:00+00:00")
    return root, target_sha


@pytest.fixture()
def revert_repo(tmp_path):
    return _revert_repo(str(tmp_path / "revert-repo"))


def test_revert_undoes_the_tip_commit_and_adds_a_new_one(ops, repo):
    tip = git(repo, "rev-parse", "HEAD").strip()
    before_count = int(git(repo, "rev-list", "--count", "HEAD").strip())

    got = ops.main(repo, op="revert", sha=tip)

    assert got["ok"] is True, got
    after_count = int(git(repo, "rev-list", "--count", "HEAD").strip())
    assert after_count == before_count + 1, "history GREW, nothing rewritten"
    # The reverted commit is still present and reachable.
    assert git(repo, "cat-file", "-t", tip).strip() == "commit"
    assert tip in git(repo, "log", "--format=%H").strip().split("\n")
    # The seed commit added top.txt; reverting it removes the file again.
    assert not os.path.exists(os.path.join(repo, "top.txt"))


def test_revert_refuses_on_a_dirty_repo(ops, repo):
    tip = git(repo, "rev-parse", "HEAD").strip()
    write(repo, "top.txt", "dirty\n")

    got = ops.main(repo, op="revert", sha=tip)

    assert got["ok"] is False and got["reason"] == "dirty", got


# --------------------------------------------------------------------- reset


def test_reset_moves_head_and_drops_later_commits(ops, repo):
    seed_sha = git(repo, "rev-parse", "HEAD").strip()
    seed_top_txt = git(repo, "show", f"{seed_sha}:top.txt")

    write(repo, "top.txt", "second commit\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "second", when="2026-10-01T11:00:00+00:00")
    second_sha = git(repo, "rev-parse", "HEAD").strip()
    assert second_sha != seed_sha

    got = ops.main(repo, op="reset", sha=seed_sha)

    assert got["ok"] is True, got
    assert git(repo, "rev-parse", "HEAD").strip() == seed_sha
    # The tree is exactly what the seed commit held — read back through git
    # itself rather than a re-typed literal, so a line-ending quirk in how
    # `write()` wrote it can never disagree with what this asserts.
    with open(os.path.join(repo, "top.txt"), "rb") as handle:
        after_top_txt = handle.read()
    assert after_top_txt == seed_top_txt.encode("utf-8")
    assert git(repo, "status", "--porcelain").strip() == ""
    # The second commit is no longer reachable from any ref.
    reachable = git(repo, "log", "--format=%H").strip().split("\n")
    assert second_sha not in reachable
    assert seed_sha in reachable


def test_reset_refuses_on_a_dirty_repo_and_leaves_it_untouched(ops, repo):
    seed_sha = git(repo, "rev-parse", "HEAD").strip()
    write(repo, "top.txt", "dirty\n")
    status_before = git(repo, "status", "--porcelain")

    got = ops.main(repo, op="reset", sha=seed_sha)

    assert got["ok"] is False and got["reason"] == "dirty", got
    assert git(repo, "rev-parse", "HEAD").strip() == seed_sha
    assert git(repo, "status", "--porcelain") == status_before


def test_reset_refuses_an_unknown_sha_and_leaves_head_untouched(ops, repo):
    seed_sha = git(repo, "rev-parse", "HEAD").strip()

    got = ops.main(repo, op="reset", sha="deadbeefdead")

    assert got["ok"] is False, got
    assert git(repo, "rev-parse", "HEAD").strip() == seed_sha
    assert git(repo, "status", "--porcelain").strip() == ""


def test_reset_refuses_a_malformed_sha_before_touching_git(ops, repo):
    seed_sha = git(repo, "rev-parse", "HEAD").strip()

    got = ops.main(repo, op="reset", sha="not a sha!")

    assert got["ok"] is False and got["reason"] == "bad-sha", got
    assert git(repo, "rev-parse", "HEAD").strip() == seed_sha


def test_a_conflicting_revert_aborts_cleanly_and_leaves_no_in_progress_revert(
        ops, revert_repo):
    root, target_sha = revert_repo

    got = ops.main(root, op="revert", sha=target_sha)

    assert got["ok"] is False, got
    assert got["reason"] != "bad-op", got
    # THE non-skippable assertion: git must never be left mid-operation.
    assert not os.path.exists(os.path.join(root, ".git", "REVERT_HEAD"))
    assert git(root, "status", "--porcelain").strip() == ""


def test_a_timed_out_revert_still_aborts_cleanly(ops, revert_repo, monkeypatch):
    """FINDING 3: `_run` raises `_Refused` itself on `TimeoutExpired` (and on
    `OSError`), so control never reached the `revert --abort` that only ran
    after a NON-ZERO RETURN CODE — the abort was unreachable on exactly the
    path the module's own docstring calls out (a slow hook, or a large
    revert). A conflicting revert that genuinely times out leaves
    `.git/REVERT_HEAD` and conflict markers behind, same as an unaborted
    conflict.

    Driven by letting the REAL `git revert` run to completion (so the
    conflict and `.git/REVERT_HEAD` land on disk exactly as they would for a
    slow one) while `subprocess.run` is patched to report it to `_run` as a
    timeout — the real, deterministic shape of "the process finished after
    Python gave up waiting on it", without depending on wall-clock racing
    against a real timeout window.
    """
    root, target_sha = revert_repo
    real_run = subprocess.run

    def fake_run(argv, *args, **kwargs):
        if "revert" in argv and "--no-edit" in argv:
            real_run(argv, *args, **kwargs)  # produces the real conflict + REVERT_HEAD
            raise subprocess.TimeoutExpired(cmd=argv, timeout=kwargs.get("timeout", 0))
        return real_run(argv, *args, **kwargs)

    monkeypatch.setattr(ops.subprocess, "run", fake_run)

    got = ops.main(root, op="revert", sha=target_sha)

    assert got["ok"] is False, got
    assert got["reason"] == "timeout", got
    # THE non-skippable assertion: a timeout must abort exactly like a
    # conflict does — git must never be left mid-operation.
    assert not os.path.exists(os.path.join(root, ".git", "REVERT_HEAD"))
    assert git(root, "status", "--porcelain").strip() == ""


def test_a_conflicting_revert_whose_abort_ALSO_fails_warns_the_user(
        ops, revert_repo, monkeypatch):
    """FINDING 3: on a real timeout, `subprocess.run` SIGKILLs the child
    git, which typically leaves `.git/index.lock`; `revert --abort` then
    fails ("Unable to create index.lock"), and `_safe_abort` silently
    swallowed that — the user was told only "conflicts" with no hint the
    repository is ALSO still mid-revert. `_safe_abort` must report whether
    it actually succeeded, and the refusal must say so and name what to
    run.
    """
    root, target_sha = revert_repo
    real_run = subprocess.run

    def fake_run(argv, *args, **kwargs):
        if "revert" in argv and "--abort" in argv:
            return subprocess.CompletedProcess(
                argv, 128, b"",
                b"fatal: Unable to create '.git/index.lock': File exists.\n")
        return real_run(argv, *args, **kwargs)

    monkeypatch.setattr(ops.subprocess, "run", fake_run)

    got = ops.main(root, op="revert", sha=target_sha)

    assert got["ok"] is False, got
    # THE non-skippable assertion: the abort was never actually run (it was
    # faked to fail), so the repository is genuinely still mid-revert.
    assert os.path.exists(os.path.join(root, ".git", "REVERT_HEAD"))
    assert "abort" in got["message"].lower(), got
    assert "revert --abort" in got["message"] or \
        "mid-revert" in got["message"].lower(), got


def test_reverting_a_merge_commit_refuses_without_a_bogus_mid_revert_warning(
        ops, tmp_path):
    """FINDING 1 (round 3): `git revert <merge-sha>` (no `-m`) refuses BEFORE
    any revert is ever started ("commit ... is a merge but no -m option was
    given", exit 1) — `.git/REVERT_HEAD` is never written. The abort that
    follows every revert failure then hits `revert --abort` with nothing in
    progress, which itself exits 128 ("no cherry-pick or revert in
    progress"). `_safe_abort` must read that as "there was nothing to abort"
    (success), not as "the abort failed" — the caller must not tack on "this
    repository may still be mid-revert" when it plainly is not.
    """
    root = str(tmp_path / "merge-repo")
    os.makedirs(root)
    git(root, "init", "-q")
    git(root, "config", "user.name", "Fixture Author")
    git(root, "config", "user.email", "fixture@example.com")
    git(root, "config", "commit.gpgsign", "false")
    write(root, "base.txt", "base\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "c1", when="2026-10-01T10:00:00+00:00")
    git(root, "branch", "feature")

    write(root, "main.txt", "main\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "c2 on main", when="2026-10-02T10:00:00+00:00")

    git(root, "checkout", "-q", "feature")
    write(root, "feature.txt", "feature\n")
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", "c3 on feature", when="2026-10-03T10:00:00+00:00")

    git(root, "checkout", "-q", "main")
    git(root, "merge", "-q", "--no-ff", "-m", "merge feature", "feature",
        when="2026-10-04T10:00:00+00:00")
    merge_sha = git(root, "rev-parse", "HEAD").strip()
    assert len(git(root, "rev-parse", f"{merge_sha}^@").strip().split("\n")) == 2

    got = ops.main(root, op="revert", sha=merge_sha)

    assert got["ok"] is False, got
    # Never started, so must never be reported as maybe-still-in-progress.
    assert not os.path.exists(os.path.join(root, ".git", "REVERT_HEAD"))
    assert "mid-revert" not in got["message"].lower(), got
    assert "revert --abort" not in got["message"], got


def test_reverting_a_nonexistent_sha_refuses_without_a_bogus_mid_revert_warning(
        ops, repo):
    """Same shape as the merge-commit case: a well-formed but nonexistent sha
    makes `git revert` fail with "bad object" before anything is started, so
    the follow-up abort's "nothing in progress" must read as success too.
    """
    bogus = "abc123d" * 5 + "0"  # 40 hex chars, not an object in this repo

    got = ops.main(repo, op="revert", sha=bogus)

    assert got["ok"] is False, got
    assert not os.path.exists(os.path.join(repo, ".git", "REVERT_HEAD"))
    assert "mid-revert" not in got["message"].lower(), got
    assert "revert --abort" not in got["message"], got


# ------------------------------------------------------------------ refusals


def test_a_non_repository_is_refused(ops, tmp_path):
    plain = tmp_path / "plain"
    plain.mkdir()
    (plain / "a.py").write_text("x = 1\n", encoding="utf-8")
    got = ops.main(str(plain), op="stage_all")
    assert got["ok"] is False and got["reason"] == "not-a-repo"


def test_an_unknown_op_is_reported_not_raised(ops, repo):
    got = ops.main(repo, op="rewrite_history")
    assert got["ok"] is False and got["reason"] == "bad-op"


def test_an_empty_op_is_refused_rather_than_defaulting_to_something(ops, repo):
    # There is no safe default for a mutation, so the parameter has no default
    # behaviour at all — an omitted `op` is a bug in the caller, not a request.
    got = ops.main(repo)
    assert got["ok"] is False and got["reason"] == "bad-op"


def test_a_missing_git_binary_is_a_calm_refusal(ops, repo, monkeypatch):
    def no_git(*args, **kwargs):
        raise FileNotFoundError(2, "No such file or directory: 'git'")

    monkeypatch.setattr(subprocess, "run", no_git)
    got = ops.main(repo, op="stage_all")
    assert got["ok"] is False and got["reason"] == "no-git"


# ------------------------------------------------------------------ hardening


def test_every_mutating_invocation_is_pinned_hardened_and_bounded(
        ops, repo, monkeypatch):
    seen = []
    real_run = subprocess.run

    def spy_run(argv, **kwargs):
        seen.append((list(argv), kwargs))
        return real_run(argv, **kwargs)

    monkeypatch.setattr(subprocess, "run", spy_run)
    write(repo, "pkg/mod.py", "two\n")
    write(repo, "pkg/fresh.txt", "new\n")
    assert ops.main(os.path.join(repo, "pkg"), op="stage_all")["ok"] is True
    assert ops.main(os.path.join(repo, "pkg"), op="commit",
                    message="hardened")["ok"] is True
    assert ops.main(repo, op="branch_create", name="hardening")["ok"] is True

    assert seen, "no git invocation was observed"
    root = os.path.realpath(repo)
    for argv, kwargs in seen:
        assert isinstance(argv, list), "argv list only — never a shell string"
        assert kwargs.get("shell") in (None, False)
        # argv[0] is the ABSOLUTE path to git, not the bare name, and the
        # absoluteness is required rather than cosmetic: CPython only reaches
        # posix_spawn when os.path.dirname(executable) is truthy, and a fork in a
        # process with libproj resident dies with SIGSEGV before exec (see
        # tests/test_git_posix_spawn.py). Still exactly one basename, still a list,
        # still no shell — which is what this assertion is really about.
        assert os.path.isabs(argv[0])
        assert os.path.basename(argv[0]) == "git"
        assert "--no-pager" in argv
        # Exactly one invocation is pinned to the TARGET rather than the root:
        # the `--show-toplevel` bootstrap that discovers the root in the first
        # place. Everything that MUTATES is pinned to the resolved root.
        if "--show-toplevel" not in argv:
            assert argv[argv.index("-C") + 1] == root, argv
        env = kwargs.get("env") or {}
        assert env.get("GIT_TERMINAL_PROMPT") == "0"
        # A pathspec never appears before `--`.
        if "--" in argv:
            head = argv[: argv.index("--")]
            assert not any(a.startswith(":(literal)") for a in head)
        assert 0 < kwargs.get("timeout", 0) <= 30


def test_optional_locks_are_not_disabled_for_a_mutating_command(ops, repo, monkeypatch):
    # `GIT_OPTIONAL_LOCKS=0` is a READ-side nicety: it tells git not to take the
    # index lock merely to refresh stat information while answering a question.
    # A mutating command takes the lock it needs regardless, so carrying the
    # variable here would state a promise this module cannot keep — and would
    # suppress the opportunistic index refresh that makes the very next `git
    # status` accurate. It is dropped, deliberately.
    seen = []
    real_run = subprocess.run

    def spy_run(argv, **kwargs):
        seen.append(kwargs.get("env") or {})
        return real_run(argv, **kwargs)

    monkeypatch.setattr(subprocess, "run", spy_run)
    write(repo, "pkg/mod.py", "two\n")
    assert ops.main(repo, op="stage_all")["ok"] is True
    assert seen
    for env in seen:
        assert env.get("GIT_OPTIONAL_LOCKS") != "0"


# ------------------------------------------- argument injection from the REPO
#
# The rule that user-typed names may not start with a dash has to apply just as
# hard to names GIT hands back, because git echoes them verbatim out of files
# inside `.git`, and those files are content. Neither shape below is reachable
# through git's own porcelain (`git branch` and `git remote add` both reject
# them), so a repository carrying one arrived some other way — a tarball, a zip,
# a shared drive; `git clone` does not copy config. That is a malformed or
# hostile repository, and the right answer is to stop.


def test_a_dash_leading_branch_name_from_git_head_is_refused(ops, repo):
    # `git symbolic-ref --short HEAD` prints whatever `.git/HEAD` names, so a
    # hand-written ref yields the string `-evil` — which, in the argv position
    # `push` puts a branch in, is an option.
    # No space in the payload: a refname may not contain one, so git would refuse
    # to resolve HEAD at all and the interesting case would never be reached. An
    # option-shaped name without a space resolves fine, which is the point.
    with open(os.path.join(repo, ".git", "HEAD"), "w", encoding="utf-8") as handle:
        handle.write("ref: refs/heads/--upload-pack=cmd\n")
    for op in ("fetch", "pull", "push"):
        got = ops.main(repo, op=op)
        assert got["ok"] is False, op
        assert got["reason"] == "unsafe-name", (op, got)
        assert "--upload-pack=cmd" in got["message"]


def test_a_dash_leading_remote_name_from_git_config_is_refused(ops, repo):
    # `git remote` prints the config SECTION names verbatim, so a hand-written
    # `[remote "--receive-pack=<cmd>"]` is a name this list can contain. Without
    # the guard, one click of Push runs that command locally and the view reports
    # success.
    with open(os.path.join(repo, ".git", "config"), "a", encoding="utf-8") as handle:
        handle.write('[remote "--receive-pack=cmd"]\n'
                     "\turl = /tmp/nowhere\n"
                     "\tfetch = +refs/heads/*:refs/remotes/x/*\n")
    for op in ("fetch", "pull", "push"):
        got = ops.main(repo, op=op)
        assert got["ok"] is False, op
        assert got["reason"] == "unsafe-name", (op, got)
        assert "--receive-pack=cmd" in got["message"]


def test_a_hostile_remote_name_refuses_the_whole_repository_not_just_that_remote(
        ops, repo, tmp_path):
    # Filtering the bad name out and quietly using the good remote would hide
    # the fact that the repository is malformed — and would make the guard
    # depend on which remote happened to be picked.
    with_remote(repo, str(tmp_path / "good.git"))
    with open(os.path.join(repo, ".git", "config"), "a", encoding="utf-8") as handle:
        handle.write('[remote "--upload-pack=cmd"]\n\turl = /tmp/nowhere\n')
    got = ops.main(repo, op="fetch")
    assert got["ok"] is False and got["reason"] == "unsafe-name", got


def test_every_repo_derived_name_reaching_argv_is_preceded_by_a_terminator(
        ops, wired, monkeypatch):
    # The other half of the same guarantee. `_repo_name` refuses an option-shaped
    # value; `--` means an ordinary one can never be read as an option either.
    # Depending on only one of them is how a single missing terminator turns a
    # hostile repository into local command execution, so both are pinned.
    root, _, _ = wired
    seen = []
    real_run = subprocess.run

    def spy_run(argv, **kwargs):
        seen.append(list(argv))
        return real_run(argv, **kwargs)

    monkeypatch.setattr(subprocess, "run", spy_run)
    ops.main(root, op="fetch")
    ops.main(root, op="pull")
    ops.main(root, op="push")
    network = [argv for argv in seen
               if {"fetch", "pull", "push"} & set(argv[:6] + argv[-6:])]
    assert network, "no network command was observed"
    for argv in network:
        verb = next(a for a in argv if a in ("fetch", "pull", "push"))
        tail = argv[argv.index(verb) + 1:]
        # Every positional (remote / refspec) sits after `--`. A command with no
        # positionals at all is fine; one with positionals and no `--` is not.
        positional = [a for a in tail if not a.startswith("-")]
        if positional:
            assert "--" in tail, argv
            assert all(a in tail[tail.index("--") + 1:] for a in positional), argv


def test_no_network_command_lets_config_decide_what_it_does(ops, wired, monkeypatch):
    # A bare `git push` means whatever `push.default` / `remote.pushDefault` say,
    # which can be "every matching branch" or "a different remote than the
    # success message names". Every network command here names its remote and its
    # refspec instead.
    root, _, _ = wired
    seen = []
    real_run = subprocess.run

    def spy_run(argv, **kwargs):
        seen.append(list(argv))
        return real_run(argv, **kwargs)

    monkeypatch.setattr(subprocess, "run", spy_run)
    assert ops.main(root, op="push")["ok"] is True
    pushes = [argv for argv in seen if "push" in argv]
    assert pushes
    for argv in pushes:
        tail = argv[argv.index("push") + 1:]
        assert "origin" in tail, argv
        assert any(a.startswith("HEAD:refs/heads/") for a in tail), argv


def test_no_op_can_reach_a_history_rewriting_verb(ops):
    # A grep is a blunt instrument, and that is the point: these strings must not
    # be constructible from this module at all, so the file itself must not name
    # them. If a future change needs one, this test is the conversation.
    #
    # `"--hard"` is the one exception (D745): `reset` is now a deliberate,
    # gated, history-rewriting op (`DESTRUCTIVE_OPS`, `_require_clean`), so the
    # flag that makes it one has to appear SOMEWHERE in the file. What this
    # test still guards is that it appears NOWHERE ELSE — no other op may ever
    # reach `--hard` by accident. `"reset"` itself is no longer on the
    # forbidden list: it is a legitimate op name now (`_OPS`, the dispatch
    # `if op == "reset":`, the sha-format check), not a git verb this test can
    # meaningfully forbid as a bare string any more — `"--hard"` is the actual
    # destructive ingredient, and that stays pinned to one function below.
    with open(OPS, encoding="utf-8") as handle:
        lines = [line.split("#", 1)[0] for line in handle]
    body = "\n".join(lines)
    # `"--force"` is the second exception: `git worktree remove --force` (the
    # confirmed "Remove anyway") is the one place it may appear, and it rewrites
    # no history. It is pinned to `_worktree_remove` below, like `"--hard"`.
    for forbidden in ('"--amend"', '"rebase"', '"-D"',
                      '"--force-with-lease"', '"filter-branch"'):
        assert forbidden not in body, forbidden
    wstart = body.index("\ndef _worktree_remove(root, path, force):")
    wend = body.index("\ndef ", wstart + 1)
    assert '"--force"' in body[wstart:wend], "the op meant to hold it does not"
    assert '"--force"' not in body[:wstart] + body[wend:], "found outside _worktree_remove"

    start = body.index("\ndef _reset(root, sha):")
    end = body.index("\ndef ", start + 1)
    reset_fn = body[start:end]
    rest_of_file = body[:start] + body[end:]
    assert '"--hard"' in reset_fn, "the op meant to hold it does not"
    assert '"--hard"' not in rest_of_file, "found outside _reset"


def test_refusal_output_is_per_call_not_shared_across_threads(ops, repo):
    """A concurrent op in the same process must not donate its git command and
    output to this thread's refusal (Fix with AI would quote the wrong git call)."""
    import threading
    other_ran, may_finish = threading.Event(), threading.Event()

    def other():
        ops._run(repo, "status")
        other_ran.set()
        may_finish.wait(5)

    ops._run(repo, "rev-parse", "HEAD")
    t = threading.Thread(target=other)
    t.start()
    other_ran.wait(5)
    try:
        refusal = ops._Refused("x", "boom", with_output=True)
        assert refusal.payload["command"] == "git rev-parse HEAD"
    finally:
        may_finish.set()
        t.join()


# ------------------------------------- the contribution loop's guard (§17.8)
#
# A copy of someone else's GitHub app (docs/CONTRIB_LOOP.md §17) carries
# `no-push://fused` on origin and works on its own branch, `fused/mine`,
# tracking the author's `origin/<b>`. The Git panel's writer refuses with
# `templates/shared/contrib_guard.py`'s sentences: Push always; a plain pull
# only once the copy has commits of its own (then the panel's button posts
# the loop's Bring in instead); reset-to-commit anywhere but `fused/mine`.


def _guarded(root, *, home_branch=True):
    """Make `root` a guarded copy: the push guard on origin and, by default,
    HEAD on `fused/mine` tracking the author's branch (§17.6)."""
    git(root, "config", "remote.origin.pushurl", "no-push://fused")
    if home_branch:
        b = git(root, "symbolic-ref", "--short", "HEAD").strip()
        git(root, "switch", "-q", "-c", "fused/mine")
        git(root, "config", "branch.fused/mine.remote", "origin")
        git(root, "config", "branch.fused/mine.merge", f"refs/heads/{b}")
    return root


def _author_publishes(other, text, when="2026-10-10T10:00:00+00:00"):
    write(other, "pkg/mod.py", text)
    git(other, "add", "-A")
    git(other, "commit", "-q", "-m", text.strip(), when=when)
    git(other, "push", "-q")


def _mine(root, path, text, when="2026-10-11T10:00:00+00:00"):
    write(root, path, text)
    git(root, "add", "-A")
    git(root, "commit", "-q", "-m", f"mine: {path}", when=when)


def test_a_guarded_copy_with_nothing_of_its_own_pulls_plainly(ops, reader, wired):
    root, _, other = wired
    _guarded(root)
    _author_publishes(other, "alice's latest\n")
    git(root, "fetch", "-q", "origin")
    repo = reader.main(root)["repo"]
    assert repo["behind"] == 1 and repo["ahead"] == 0
    got = ops.main(root, op="pull")
    assert got["ok"] is True, got
    assert git(root, "log", "-1", "--format=%s").strip() == "alice's latest"
    assert git(root, "symbolic-ref", "--short", "HEAD").strip() == "fused/mine"


def test_a_guarded_copy_with_changes_of_its_own_refuses_the_plain_pull(ops, reader, wired):
    root, _, other = wired
    _guarded(root)
    _mine(root, "top.txt", "my edit\n")
    _author_publishes(other, "alice's latest\n")
    git(root, "fetch", "-q", "origin")
    before = git(root, "rev-parse", "HEAD").strip()
    repo = reader.main(root)["repo"]
    assert repo["behind"] == 1 and repo["ahead"] == 1
    # The view's button posts get-latest instead (template.html); a pull
    # that still arrives answers in plain words, never "a terminal".
    got = ops.main(root, op="pull")
    assert got["ok"] is False and got["reason"] == "follows-author", got
    assert "Bring in the latest" in got["message"]
    assert "terminal" not in got["message"].lower()
    assert git(root, "rev-parse", "HEAD").strip() == before


def test_a_bring_in_merge_alone_still_answers_with_the_guard_sentence(ops, wired):
    """`ahead` counts no merges (§17.2): a copy whose only commit the author
    lacks is a bring-in merge passes the count, then can't fast-forward —
    the refusal is still the loop's, not git's divergence advice."""
    root, _, other = wired
    _guarded(root)
    _author_publishes(other, "first\n")
    git(root, "fetch", "-q", "origin")
    git(root, "merge", "-q", "--no-ff", "-m", "Bring in", "@{upstream}",
        when="2026-10-10T11:00:00+00:00")
    _author_publishes(other, "second\n", when="2026-10-10T12:00:00+00:00")
    git(root, "fetch", "-q", "origin")
    got = ops.main(root, op="pull")
    assert got["ok"] is False and got["reason"] == "follows-author", got
    assert "terminal" not in got["message"].lower()


def test_a_guarded_copy_without_an_upstream_refuses_the_pull(ops, wired):
    """Nothing to measure `ahead` against: refused, never a guess."""
    root, _, _ = wired
    _guarded(root)
    git(root, "branch", "-q", "--unset-upstream")
    got = ops.main(root, op="pull")
    assert got["ok"] is False and got["reason"] == "follows-author", got


def test_reset_is_the_users_own_on_fused_mine(ops, wired):
    root, _, _ = wired
    _guarded(root)
    first = git(root, "rev-parse", "HEAD").strip()
    _mine(root, "top.txt", "my edit\n")
    got = ops.main(root, op="reset", sha=first)
    assert got["ok"] is True, got
    assert git(root, "rev-parse", "HEAD").strip() == first


def test_reset_is_refused_off_fused_mine(ops, wired, tmp_path, monkeypatch):
    """The author's branch is a mirror only the fetch writes (§17.1 I3), so
    reset there is refused in plain words (no branch name) naming the app
    page's real button (the author's login, as `actions.py` labels it)."""
    root, _, _ = wired
    home = tmp_path / "apphome"
    home.mkdir()
    monkeypatch.setenv("FUSED_RENDER_HOME_DIR", str(home))
    git(root, "config", "remote.origin.url", "https://github.com/alice/x.git")
    _guarded(root, home_branch=False)
    first = git(root, "rev-parse", "HEAD").strip()
    _mine(root, "top.txt", "on the author's branch\n")
    got = ops.main(root, op="reset", sha=first)
    assert got["ok"] is False and got["reason"] == "follows-author", got
    assert "fused/mine" not in got["message"]  # §0.1: no branch names
    assert got["message"] == (
        "This app follows alice/x. Only your own version can be reset here: go back to it "
        "first. To go back to their version exactly, use “Use alice's version” on "
        "its app page.")
    assert git(root, "rev-parse", "HEAD").strip() != first


def test_push_stays_refused_on_fused_mine(ops, wired):
    root, remote, _ = wired
    _guarded(root)
    before = git(remote, "rev-parse", "HEAD").strip()
    _mine(root, "top.txt", "my edit\n")
    got = ops.main(root, op="push")
    assert got["ok"] is False and got["reason"] == "follows-author", got
    assert git(remote, "rev-parse", "HEAD").strip() == before


def test_the_reader_names_the_home_branch_and_the_bring_in_label(reader, wired):
    root, _, _ = wired
    plain = reader.main(root)["repo"]
    assert (plain["home_branch"], plain["follows"], plain["bring_in_label"]) == (None,) * 3
    git(root, "config", "remote.origin.url", "https://github.com/alice/x.git")
    _guarded(root)
    repo = reader.main(root)["repo"]
    assert repo["home_branch"] == "fused/mine"
    assert repo["follows"] == "alice"
    assert repo["bring_in_label"] == "Bring in alice's latest"
    assert repo["push_blocked"]


def test_unguarded_repos_keep_every_op(ops, wired):
    """No guard, no refusal: a plain repo pulls, resets and pushes as before."""
    root, _, other = wired
    first = git(root, "rev-parse", "HEAD").strip()
    _mine(root, "top.txt", "x\n")
    assert ops.main(root, op="reset", sha=first)["ok"] is True
    _author_publishes(other, "theirs\n")
    assert ops.main(root, op="pull")["ok"] is True


# ------------------------------------------------------------------ worktrees


def _wt(repo, tmp_path, name, branch):
    path = str(tmp_path / name)
    git(repo, "worktree", "add", "-q", "-b", branch, path)
    return os.path.realpath(path)


def _remote_for(repo, tmp_path):
    with_remote(repo, str(tmp_path / "wt-remote.git"))


def test_worktree_ops_classification(ops):
    assert "worktree_remove" in ops.DESTRUCTIVE_OPS
    assert "worktree_remove_force" in ops.DESTRUCTIVE_OPS
    assert "worktree_prune" in ops._SAFE_OPS


def test_worktree_remove_clean_succeeds_keeps_branch_and_deletes_ignored(
        ops, repo, tmp_path):
    _remote_for(repo, tmp_path)
    wt = _wt(repo, tmp_path, "wt-clean", "keepme")
    write(repo, ".git/info/exclude", "node_modules/\n")  # shared by worktrees
    write(wt, "node_modules/x.js", "x\n")
    got = ops.main(repo, op="worktree_remove", name=wt)
    assert got["ok"] is True and got["op"] == "worktree_remove", got
    assert "wt-clean" in got["detail"] and "keepme" in got["detail"]
    assert not os.path.exists(wt)
    assert "keepme" in git(repo, "branch", "--list", "keepme")


def test_worktree_remove_refuses_unknown_main_self_and_bad_strings(
        ops, repo, tmp_path):
    wt = _wt(repo, tmp_path, "wt-a", "a")
    for bad in ("", "relative/path", "/abs/with\nnewline", "/abs/with\0nul"):
        got = ops.main(repo, op="worktree_remove", name=bad)
        assert got["ok"] is False and got["reason"] == "bad-worktree"
    got = ops.main(repo, op="worktree_remove", name=str(tmp_path / "nope"))
    assert got["reason"] == "no-such-worktree"
    got = ops.main(wt, op="worktree_remove", name=os.path.realpath(repo))
    assert got["reason"] == "main-worktree"
    got = ops.main(wt, op="worktree_remove_force", name=os.path.realpath(repo))
    assert got["reason"] == "main-worktree"
    got = ops.main(wt, op="worktree_remove", name=wt)
    assert got["reason"] == "current-worktree"
    got = ops.main(wt, op="worktree_remove_force", name=wt)
    assert got["reason"] == "current-worktree"
    assert os.path.isdir(wt)


def test_worktree_remove_refuses_locked_even_with_force(ops, repo, tmp_path):
    wt = _wt(repo, tmp_path, "wt-lock", "lock")
    git(repo, "worktree", "lock", wt)
    for op in ("worktree_remove", "worktree_remove_force"):
        got = ops.main(repo, op=op, name=wt)
        assert got["ok"] is False and got["reason"] == "worktree-locked"
    assert os.path.isdir(wt)


def test_worktree_remove_refuses_dirty_naming_the_count(ops, repo, tmp_path):
    _remote_for(repo, tmp_path)
    wt = _wt(repo, tmp_path, "wt-dirty", "dirty")
    write(wt, "a.txt", "1\n")
    write(wt, "b.txt", "2\n")
    write(wt, "c.txt", "3\n")
    got = ops.main(repo, op="worktree_remove", name=wt)
    assert got["ok"] is False and got["reason"] == "worktree-not-clean"
    assert "3 uncommitted files" in got["message"]
    assert os.path.isdir(wt)


def test_worktree_remove_refuses_unpushed_naming_the_count(ops, repo, tmp_path):
    _remote_for(repo, tmp_path)
    wt = _wt(repo, tmp_path, "wt-ahead", "ahead")
    for i in range(2):
        write(wt, f"n{i}.txt", "n\n")
        git(wt, "add", "-A")
        git(wt, "commit", "-q", "-m", f"c{i}", when="2026-10-02T10:00:00+00:00")
    got = ops.main(repo, op="worktree_remove", name=wt)
    assert got["ok"] is False and got["reason"] == "worktree-not-clean"
    assert "2 commits not on any remote" in got["message"]
    assert os.path.isdir(wt)


def test_worktree_remove_without_any_remote_counts_local_commits_as_unpushed(
        ops, repo, tmp_path):
    wt = _wt(repo, tmp_path, "wt-noremote", "nr")
    got = ops.main(repo, op="worktree_remove", name=wt)
    assert got["ok"] is False and "not on any remote" in got["message"]


def test_worktree_remove_force_discards_dirty_and_unpushed(ops, repo, tmp_path):
    _remote_for(repo, tmp_path)
    wt = _wt(repo, tmp_path, "wt-force", "force")
    write(wt, "dirty.txt", "d\n")
    got = ops.main(repo, op="worktree_remove_force", name=wt)
    assert got["ok"] is True and got["op"] == "worktree_remove_force", got
    assert not os.path.exists(wt)
    assert "force" in git(repo, "branch", "--list", "force")


def test_worktree_remove_of_a_missing_folder_points_at_prune(ops, repo, tmp_path):
    import shutil
    wt = _wt(repo, tmp_path, "wt-gone", "gone")
    shutil.rmtree(wt)
    got = ops.main(repo, op="worktree_remove", name=wt)
    assert got["ok"] is False and got["reason"] == "worktree-missing"


def test_worktree_prune_drops_only_missing_folders(ops, repo, tmp_path):
    import shutil
    gone = _wt(repo, tmp_path, "wt-gone", "gone")
    live = _wt(repo, tmp_path, "wt-live", "live")
    shutil.rmtree(gone)
    got = ops.main(repo, op="worktree_prune")
    assert got["ok"] is True and got["op"] == "worktree_prune"
    listed = git(repo, "worktree", "list", "--porcelain")
    assert "wt-gone" not in listed and "wt-live" in listed
    assert os.path.isdir(live)


# ------------------------------------------------------- worktree_remove_clean


def test_worktree_remove_clean_is_destructive(ops):
    assert "worktree_remove_clean" in ops.DESTRUCTIVE_OPS


def test_worktree_remove_clean_removes_clean_and_keeps_the_rest_with_reasons(
        ops, repo, tmp_path):
    import shutil
    _remote_for(repo, tmp_path)
    clean1 = _wt(repo, tmp_path, "wt-c1", "c1")
    clean2 = _wt(repo, tmp_path, "wt-c2", "c2")
    dirty = _wt(repo, tmp_path, "wt-dirty", "dirty")
    ahead = _wt(repo, tmp_path, "wt-ahead", "ahead")
    locked = _wt(repo, tmp_path, "wt-lock", "lock")
    gone = _wt(repo, tmp_path, "wt-gone", "gone")
    write(dirty, "a.txt", "1\n")
    write(dirty, "b.txt", "2\n")
    write(ahead, "n.txt", "n\n")
    git(ahead, "add", "-A")
    git(ahead, "commit", "-q", "-m", "c", when="2026-10-02T10:00:00+00:00")
    git(repo, "worktree", "lock", locked)
    shutil.rmtree(gone)
    main_root = os.path.realpath(repo)
    paths = [clean1, dirty, ahead, locked, gone, main_root,
             str(tmp_path / "nope"), clean2]
    got = ops.main(clean2, op="worktree_remove_clean", paths=paths)
    # clean2 is the view's own root: kept too
    assert got["ok"] is True and got["op"] == "worktree_remove_clean", got
    assert got["removed"] == [clean1]
    assert not os.path.exists(clean1) and os.path.isdir(clean2)
    for p in (dirty, ahead, locked):
        assert os.path.isdir(p)
    kept = {k["path"]: k["reason"] for k in got["kept"]}
    assert set(kept) == set(paths) - {clean1}
    assert "2 uncommitted files" in kept[dirty]
    assert "not on any remote" in kept[ahead]
    assert "locked" in kept[locked]
    assert "main worktree" in kept[main_root]
    assert "this view is open in" in kept[clean2]
    assert got["detail"].startswith("Removed 1 worktree.")
    assert "Kept 7:" in got["detail"] and "wt-dirty has 2 uncommitted files" in got["detail"]
    assert "c1" in git(repo, "branch", "--list", "c1")


def test_worktree_remove_clean_many(ops, repo, tmp_path):
    _remote_for(repo, tmp_path)
    wts = [_wt(repo, tmp_path, f"wt-{i}", f"b{i}") for i in range(3)]
    got = ops.main(repo, op="worktree_remove_clean", paths=wts)
    assert got["ok"] is True and sorted(got["removed"]) == sorted(wts)
    assert got["kept"] == [] and got["detail"] == "Removed 3 worktrees."
    assert not any(os.path.exists(w) for w in wts)


def test_worktree_remove_clean_treats_unknown_as_not_clean(
        ops, repo, tmp_path, monkeypatch):
    _remote_for(repo, tmp_path)
    wt = _wt(repo, tmp_path, "wt-unk", "unk")
    monkeypatch.setattr(ops, "_worktree_holds", lambda path, merged: (None, 0))
    got = ops.main(repo, op="worktree_remove_clean", paths=[wt])
    assert got["ok"] is False and got["reason"] == "nothing-removable"
    assert "could not say" in got["message"] and os.path.isdir(wt)


def test_worktree_remove_clean_refuses_when_nothing_is_removable(
        ops, repo, tmp_path):
    _remote_for(repo, tmp_path)
    wt = _wt(repo, tmp_path, "wt-d", "d")
    write(wt, "x.txt", "x\n")
    got = ops.main(repo, op="worktree_remove_clean", paths=[wt])
    assert got["ok"] is False and got["reason"] == "nothing-removable"
    assert "wt-d has 1 uncommitted file" in got["message"] and os.path.isdir(wt)


def test_worktree_remove_clean_rejects_bad_paths(ops, repo, tmp_path):
    wt = _wt(repo, tmp_path, "wt-a", "a")
    for bad in (None, [], "/abs", ["relative/p"], [""], ["/a\nb"], ["/a\0b"],
                [5], ["/ok", "rel"], ["/x"] * 101):
        got = ops.main(repo, op="worktree_remove_clean", paths=bad)
        assert got["ok"] is False, bad
        assert got["reason"] in ("missing", "bad-worktree", "too-many-paths"), got
    assert os.path.isdir(wt)


def test_worktree_remove_clean_never_forces(ops, repo, tmp_path, monkeypatch):
    _remote_for(repo, tmp_path)
    wt = _wt(repo, tmp_path, "wt-nf", "nf")
    argvs = []
    real = ops._git_ok

    def spy(root, *args, **kw):
        argvs.append(args)
        return real(root, *args, **kw)
    monkeypatch.setattr(ops, "_git_ok", spy)
    assert ops.main(repo, op="worktree_remove_clean", paths=[wt])["ok"] is True
    removes = [a for a in argvs if a[:2] == ("worktree", "remove")]
    assert removes == [("worktree", "remove", "--", wt)]
    assert not any("--force" in a or "-f" in a for a in argvs)


def _fake_gh(tmp_path, monkeypatch, mod, body, exit_code=0):
    """A `gh` on PATH printing `body`; every call is appended to calls.log."""
    d = tmp_path / "ghbin"
    d.mkdir(exist_ok=True)
    log = d / "calls.log"
    gh = d / "gh"
    gh.write_text("#!/bin/sh\necho call >> '%s'\ncat <<'EOF'\n%s\nEOF\nexit %d\n"
                  % (log, body, exit_code))
    gh.chmod(0o755)
    monkeypatch.setenv("PATH", str(d) + os.pathsep + os.environ["PATH"])
    monkeypatch.setattr(mod, "_GH_FALLBACKS", ())
    return lambda: len(log.read_text().splitlines()) if log.exists() else 0


def _unpushed_wt(repo, tmp_path, name):
    _remote_for(repo, tmp_path)
    wt = _wt(repo, tmp_path, name, name)
    write(wt, "real.txt", "real\n")
    git(wt, "add", "-A")
    git(wt, "commit", "-q", "-m", "real", when="2026-10-02T10:00:00+00:00")
    return wt


def test_worktree_remove_clean_removes_a_worktree_at_a_merged_pr_head(ops, repo, tmp_path, monkeypatch):
    wt = _unpushed_wt(repo, tmp_path, "wt-merged")
    sha = git(wt, "rev-parse", "HEAD").strip()
    calls = _fake_gh(tmp_path, monkeypatch, ops, '[{"headRefOid": "%s"}]' % sha)
    got = ops.main(repo, op="worktree_remove_clean", paths=[wt])
    assert got["ok"] is True, got
    assert not os.path.exists(wt)
    assert calls() == 1


def test_worktree_remove_clean_gh_is_asked_once_for_a_batch(ops, repo, tmp_path, monkeypatch):
    wt1 = _unpushed_wt(repo, tmp_path, "wt-b1")
    wt2 = _wt(repo, tmp_path, "wt-b2", "wt-b2")
    write(wt2, "two.txt", "two\n")
    git(wt2, "add", "-A")
    git(wt2, "commit", "-q", "-m", "two", when="2026-10-02T10:00:00+00:00")
    sha = git(wt1, "rev-parse", "HEAD").strip()
    calls = _fake_gh(tmp_path, monkeypatch, ops, '[{"headRefOid": "%s"}]' % sha)
    got = ops.main(repo, op="worktree_remove_clean", paths=[wt1, wt2])
    assert got["ok"] is True and not os.path.exists(wt1) and os.path.isdir(wt2), got
    assert calls() == 1


def test_worktree_remove_refuses_a_commit_made_after_the_merged_head(ops, repo, tmp_path, monkeypatch):
    wt = _unpushed_wt(repo, tmp_path, "wt-after")
    sha = git(wt, "rev-parse", "HEAD").strip()
    write(wt, "more.txt", "more\n")
    git(wt, "add", "-A")
    git(wt, "commit", "-q", "-m", "more", when="2026-10-03T10:00:00+00:00")
    _fake_gh(tmp_path, monkeypatch, ops, '[{"headRefOid": "%s"}]' % sha)
    got = ops.main(repo, op="worktree_remove", name=wt)
    assert got["ok"] is False and os.path.isdir(wt), got


def test_worktree_remove_clean_refuses_when_gh_fails(ops, repo, tmp_path, monkeypatch):
    wt = _unpushed_wt(repo, tmp_path, "wt-ghfail")
    sha = git(wt, "rev-parse", "HEAD").strip()
    _fake_gh(tmp_path, monkeypatch, ops, '[{"headRefOid": "%s"}]' % sha, exit_code=1)
    got = ops.main(repo, op="worktree_remove_clean", paths=[wt])
    assert got["ok"] is False and os.path.isdir(wt), got


def test_worktree_remove_clean_refuses_when_there_is_no_gh(ops, repo, tmp_path, monkeypatch):
    wt = _unpushed_wt(repo, tmp_path, "wt-nogh")
    d = tmp_path / "emptybin"
    d.mkdir()
    monkeypatch.setenv("PATH", str(d) + os.pathsep + os.path.dirname(shutil.which("git")))
    monkeypatch.setattr(ops, "_GH_FALLBACKS", ())
    got = ops.main(repo, op="worktree_remove_clean", paths=[wt])
    assert got["ok"] is False and os.path.isdir(wt), got


def test_worktree_remove_clean_still_refuses_real_unmerged_commits(ops, repo, tmp_path):
    _remote_for(repo, tmp_path)
    wt = _wt(repo, tmp_path, "wt-real", "real")
    write(wt, "real.txt", "real\n")
    git(wt, "add", "-A")
    git(wt, "commit", "-q", "-m", "real", when="2026-10-02T10:00:00+00:00")
    got = ops.main(repo, op="worktree_remove_clean", paths=[wt])
    assert got["ok"] is False, got
    assert os.path.isdir(wt)
