# Stable & beta releases

**Build once, promote when ready.** Keep the usual version bump and tag. Beta users get each build. Everyone else gets only the versions you promote.

## A week of releases

Suppose everyone starts on 0.9.9. Monday’s beta looks good, but Tuesday’s breaks sign-in.

| Day | You push | Beta | Stable |
|---|---|---|---|
| Mon | `v0.9.10` | 0.9.10 | 0.9.9 |
| Tue | `v0.9.11` | 0.9.11 | 0.9.9 |
| Wed | `stable-v0.9.10` | 0.9.11 | **0.9.10** |
| Thu | `v0.9.12` with the fix | 0.9.12 | 0.9.10 |
| Fri | `stable-v0.9.12` | 0.9.12 | **0.9.12** |

**Stable skips 0.9.11.** You don’t need to delete or mark it as bad. Beta users already on 0.9.12 have nothing to download on Friday.

### Wednesday’s promotion

With Monday’s tag available locally, run these commands from any checkout.

```sh
git tag stable-v0.9.10 'v0.9.10^{commit}'
git push origin stable-v0.9.10
```

The second tag points to Monday’s commit. CI looks up the signed installers saved for 0.9.10 and updates the stable download links. No rebuild, branch merge or second version bump.

## User preference

**Settings → General → Windows & updates**

☐ **Include beta releases** · Get new builds before they reach stable.

- **Off by default.** Existing users stay on stable.
- **Turn on Thursday.** The app checks immediately and offers 0.9.12, respecting the automatic download setting.
- **Turn off Tuesday after installing 0.9.11.** The app clears pending beta updates. You keep 0.9.11 through Wednesday and get the stable fix on Friday. No forced downgrade.

## Ranked by day-to-day effort

| Rank | Approach | Upside | Cost |
|---|---|---|---|
| **1** | **Tag a tested beta as stable** | One extra tag per stable. Exact build users tested. | CI must retain and validate each build’s files. |
| **2** | **Click “Promote” in GitHub Actions** and select a version | Same build, no extra tag. | Requires opening Actions. Stable history is less visible in Git. |
| **3** | **Choose at tag time** with `beta-v…` or `v…` for stable | One tag per release. Keeps today’s stable workflow. | Must decide upfront or run another build. |
| **4** | **Auto-promote after 7 days** unless paused | No routine promotion step. | A missed pause ships a bad beta. |
| **5** | **Maintain a stable branch** and tag releases there | Easy to isolate hotfixes. | Ongoing merges, backports and branch drift. |

## First rollout

Build the first beta and promote it once verified. Existing users get the switch with that stable update. Packaged macOS and Linux builds update in place. A pip, uv or pipx install (`fused-render serve`) can opt in too, but it cannot install updates. Its notice reads the beta feed and prints the command that installs the beta's wheel from its GitHub prerelease. PyPI only receives stable releases. A download can be cancelled until installation starts. An already staged update still requires a restart.

Each platform keeps its existing stable feed and adds a signed beta feed. Stable promotion also updates rollback history, the download page, GitHub Latest, Homebrew and PyPI. CI checks the commit and file hashes against the completed beta and rejects older stable versions.

[Release steps and recovery](../.claude/skills/making-a-release/SKILL.md)
