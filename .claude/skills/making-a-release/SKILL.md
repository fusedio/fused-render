---
name: making-a-release
description: Cut a fused-render beta (vX.Y.Z), promote a tested build to stable (stable-vX.Y.Z), or recover a failed release workflow.
---

# Making a Release

**Beta** runs the test gate, builds the signed desktop packages and wheel, creates a GitHub prerelease and advances the three beta feeds. The wheel stays on the prerelease: pip installs that opt into beta are told to install it from there (`update/pypi.py` reads the Linux `beta.json`), so it must be uploaded before `publish-feeds`. Use steps 1–9 for a new version.

**Stable** reuses a completed beta. If the user asks to promote an existing version, go straight to [Promote to stable](#promote-to-stable). Only promotion updates the public download page, installer alias, stable feeds, rollback history, GitHub Latest, Homebrew and PyPI.

For the first rollout, publish a beta with the new workflow, verify it, then promote that same version. Existing installs get the switch through their usual stable update. Older tags lack the promotion workflow and build record.

**`main` is a protected branch.** Direct pushes are rejected (`GH006: Changes must be made through a pull request`), so the bump PR is not optional — it is the only path. Do not try `git push origin main` first.

**Single source of truth:** the version lives ONLY in `fused_render/__init__.py`. `pyproject.toml` derives it dynamically (`[tool.hatch.version]`) — never edit a version into `pyproject.toml`.

**The invariant that matters:** the git tag name must equal `__version__`. Tag `v0.3.5` ⟺ `__version__ = "0.3.5"`. A mismatch ships the wrong version silently.

## Cut a beta

1. **Start clean and on the latest `main`.** Always pull first — tagging a stale
   commit ships an old build. Use `--ff-only` so a diverged local branch errors
   out loudly instead of creating a merge commit:
   ```bash
   git switch main
   git pull --ff-only origin main   # REQUIRED: get the latest before releasing
   git status --porcelain
   ```
   If `git pull --ff-only` fails, your local `main` has diverged — reconcile it
   before continuing. If `git status --porcelain` prints anything, stop and
   resolve it first.

2. **Pick the new version.** Read the current value and the latest tag; choose the next semver:
   ```bash
   grep __version__ fused_render/__init__.py
   git tag -l 'v[0-9]*' --sort=-v:refname | head -1
   ```

3. **Branch, then bump.** Work on a branch from the start — `main` is protected:
   ```bash
   git switch -c bump-X.Y.Z
   ```
   Bump `__version__` in `fused_render/__init__.py` (Edit tool). This is the only
   file to change.

4. **Commit** (message matches the repo's history convention exactly):
   ```bash
   git commit -am "Bump version to X.Y.Z"
   ```

5. **Open the bump PR** and let it merge. Push the branch and open the PR with the
   `creating-pull-requests` skill (title `Bump version to X.Y.Z`), then enable
   auto-merge so it lands as soon as checks go green:
   ```bash
   git push -u origin HEAD
   gh pr create --title "Bump version to X.Y.Z" --body-file <body.md>
   gh pr merge <N> --squash --auto
   ```
   Poll until it actually reports `MERGED` — do NOT tag before then:
   ```bash
   gh pr view <N> --json state,mergeStateStatus,mergeCommit
   ```

6. **Return to `main` and pull the merged bump.** The squash merge creates a NEW
   commit, so the tag must point at that commit, not your local branch commit:
   ```bash
   git switch main
   git pull --ff-only origin main
   grep __version__ fused_render/__init__.py   # confirm it reads X.Y.Z
   ```

7. **Tag** — annotated, name is `v` + the exact version:
   ```bash
   git tag -a vX.Y.Z -m "vX.Y.Z"
   ```

8. **Push the tag.** This is the release trigger:
   ```bash
   git push origin vX.Y.Z
   ```

9. **Verify** the release workflow started, then clean up the branch:
   ```bash
   gh run list --workflow=release.yml --limit 3
   git branch -d bump-X.Y.Z && git push origin --delete bump-X.Y.Z
   ```
   Verify that `publish-feeds` succeeded and `gh release view vX.Y.Z --json isPrerelease` returns true. The prerelease is created before builds finish, so its existence alone is insufficient.

## Promote to stable

Use the requested, tested beta even if a newer one exists. Verify its beta run succeeded, then tag its exact commit from any checkout. Replace X.Y.Z throughout.

```bash
git fetch origin tag vX.Y.Z
git tag -a stable-vX.Y.Z 'vX.Y.Z^{commit}' -m "Promote vX.Y.Z to stable"
git push origin stable-vX.Y.Z
gh run list --workflow=release.yml --limit 3
```

Wait for the stable run. Builds and the beta test gate are skipped. Check `publish-feeds`, `publish-download-page`, `publish-pypi` and `bump-homebrew`. The original GitHub release becomes Latest. Check `gh release view vX.Y.Z --json isPrerelease` returns false and verify the PyPI version.

- A broken beta needs no cleanup. Skip it and promote a later fix.
- CI rejects missing assets, mismatched commits, changed bytes and older stable versions. For a transient promotion failure, rerun the full promotion using `gh run rerun <run-id>` to repeat the checks. Never move either tag.
- An already published bad stable needs a higher patch version. Cut and promote the fix.

## Slack

The release workflow posts to `#fused-render-releases` through the
`SLACK_RELEASES_WEBHOOK_URL` secret (an incoming webhook). A failed job is
posted as soon as it ends, with its failed step, the error from its log and a
link to the job; a release where every job succeeded or was skipped gets one
"released" message. The `notify-*` jobs run `scripts/release_slack.py`; to try
a change against a past run without posting:
`GITHUB_TOKEN=$(gh auth token) RELEASE_TAG=vX.Y.Z python3 scripts/release_slack.py failure --dry-run --run-id <id> --jobs verify`.

## When the test gate fails

The beta gate in `release.yml`, `verify`, runs the full test workflow on the
tagged commit; nothing is built or published until it passes. When it fails the
run stops there and nothing has shipped yet. Work down this list:

1. **Read the failure.** `gh run view <run-id> --log-failed`. A test that fails
   once and passes on rerun is a flake: `gh run rerun <run-id> --failed`. That
   needs no override.
2. **A real failure: fix forward.** Fix it in a PR, then cut the next patch
   version (steps 1–9). The default answer.
3. **Ship anyway: only when the user explicitly asks.** This publishes a beta
   despite failing tests. Name the failures and confirm the override. A stable
   promotion is a separate action and will reuse the same build.
   Then dispatch the release workflow **from the tag** with the override on:
   ```bash
   gh workflow run release.yml --ref vX.Y.Z \
     -f tag=vX.Y.Z -f platforms=all -f ignore_test_failures=true
   gh run list --workflow=release.yml --limit 1   # watch this new run
   ```
   - `--ref vX.Y.Z` is required. `prepare-release` refuses a run whose commit
     isn't the tag's commit, and from `main` it would be a different commit.
   - With the box ticked, `verify` is skipped and `verify-nonblocking` runs the
     same tests alongside the builds. The release doesn't wait for it, but its
     result stays on the run, and the run summary carries a warning.
   - GitHub reads the workflow file from the tag. Tags cut before the override
     landed (v0.8.80 and earlier) have no `ignore_test_failures` input, and `gh`
     rejects it as an unexpected input. For those, the only choices are the
     rerun in step 1 or a new patch version.
   - Rerun failed jobs for a transient build failure. A platform-only dispatch can fill missing assets, but publication needs all platforms. If a partial upload left conflicting files, cut a fresh patch version.

## Quick Reference

| Thing | Value |
|-------|-------|
| Version source | `fused_render/__init__.py` → `__version__` |
| Tag format | `vX.Y.Z` (must match `__version__`) |
| Release trigger | `vX.Y.Z` for beta, `stable-vX.Y.Z` for promotion via `.github/workflows/release.yml` |
| PyPI | `publish-pypi` job on promotion; wheel only, trusted publishing, environment `pypi` |
| Commit message | `Bump version to X.Y.Z` |
| How the bump lands | bump PR into protected `main`, squash-merged (never a direct push) |
| What gets tagged | the squash-merge commit on `main`, after `git pull` |
| Do NOT edit | `pyproject.toml` version (dynamic via hatchling) |
| Test gate failed | flake → `gh run rerun <id> --failed`; ship anyway (user asked) → `gh workflow run release.yml --ref vX.Y.Z -f tag=vX.Y.Z -f platforms=all -f ignore_test_failures=true` |

## Common Mistakes

- **Editing the version in `pyproject.toml`.** It's dynamic; the value there is ignored/derived. Edit `__init__.py` only.
- **Tag name ≠ `__version__`.** e.g. tagging `v0.3.5` while `__version__` is still `0.3.4`. Bump and commit *before* tagging.
- **Committing the bump straight onto local `main`.** The push will be rejected by
  branch protection and you'll have to move the commit to a branch anyway
  (`git branch bump-X.Y.Z && git reset --hard origin/main`). Branch first (step 3).
- **Tagging your local bump commit instead of the merged one.** The squash merge
  produces a different SHA; tagging the pre-merge commit points the release at a
  commit that is not on `main`. Pull `main` first (step 6), then tag.
- **Tagging before the PR is actually merged.** "Auto-merge enabled" is not merged —
  wait for `state: MERGED`.
- **Forgetting the tag push.** No tag push = no release, even once the bump is on `main`.
- **Reusing an existing tag.** Tags are immutable releases; pick an unused version. Check `git tag` first.
  PyPI is stricter still: once a version is uploaded it can never be uploaded
  again, even after deleting it there. A broken release ships as the next patch version.
- **Skipping `git pull`.** Tagging a stale local `main` builds and ships an old
  commit. Always pull (steps 1 and 6) so the tag points at the true latest.
