// A repository's words and dots, pure — the task head's git menu and the
// place tags say them (shell/TaskGitMenu, claude-rail PlaceTags), said once
// here so they cannot drift.
import type { RailGitRepo } from "@platform/lib/api";

/** THE CHECK'S DOT, always on while it has something to say (owner,
 *  2026-11-07: "the green dot, yellow dot and red dot we have for git should
 *  still pop up no matter what"). Red > yellow > green:
 *    attention (red)   the last check did not reach the remote;
 *    running (yellow)  a check is out;
 *    unread (green)    the remote's default branch has commits this one lacks.
 *  A re-check after a failed one stays red until it answers (the card's
 *  button says "Checking…" meanwhile).
 *  Null: nothing to say. */
export function gitChipDot(s: {
  checking: boolean;
  checked: boolean | null;
  behind: number | null | undefined;
}): "attention" | "running" | "unread" | null {
  if (s.checked === false) return "attention";
  if (s.checking) return "running";
  if ((s.behind ?? 0) > 0) return "unread";
  return null;
}

/** WHAT A PUSH WOULD MOVE (owner, 2026-11-10): the branch's commits its
 *  upstream lacks — or, on a branch with no upstream yet (never pushed) that
 *  is not the default branch, its commits ahead of the default branch. */
export function gitPushCount(r: RailGitRepo): number {
  if (r.upstream) return r.upstream.ahead;
  if (r.branch === null || r.branch === r.default_branch) return 0;
  return r.ahead ?? 0;
}

/** WHAT A PULL WOULD BRING: the upstream's commits this branch lacks, else
 *  the default branch's (the old green, "behind main"). */
export function gitPullCount(r: RailGitRepo): number {
  return Math.max(r.upstream?.behind ?? 0, r.behind ?? 0);
}

/** The push / pull counts in words, for the door's tooltip and label: what
 *  the upstream says ("2 to push", "1 to pull"), or an unpublished branch's
 *  "3 not pushed yet". The default branch's own counts are `gitCounts`'. */
export function gitSyncWords(r: RailGitRepo): string[] {
  const out: string[] = [];
  const push = gitPushCount(r);
  if (push > 0) out.push(r.upstream ? `${push} to push` : `${push} not pushed yet`);
  // The green dot's own count (`gitPullCount`): never a dot without words.
  const pull = gitPullCount(r);
  if (pull > 0) out.push(`${pull} to pull`);
  return out;
}

/** "N ahead · M behind main" / "No remote" / the unknown default branch. */
export function gitCounts(r: RailGitRepo): string {
  if (!r.has_remote) return "No remote";
  if (r.default_branch === null) return "Default branch not known yet — check to find out";
  return `${r.ahead ?? 0} ahead · ${r.behind ?? 0} behind ${r.default_branch}`;
}

export function gitBranch(r: RailGitRepo): string {
  return r.branch ?? "detached HEAD";
}

/** THE DOOR'S TOOLTIP (owner, 2026-11-10): `Git — on <branch> · <counts>`,
 *  then the push / pull words. */
export function gitDoorTitle(r: RailGitRepo): string {
  return [`Git — on ${gitBranch(r)}`, gitCounts(r), ...gitSyncWords(r)].join(" · ");
}

/** THE EXPLORER GIT MODE'S DOT (owner, 2026-12-08): one dot on the `git`
 *  entry of the view-mode control, highest first —
 *    red     git could not read the status, or a merge conflict;
 *    yellow  something to pull (`gitPullCount`);
 *    green   something to push (`gitPushCount`) or files staged.
 *  `label` is the dot's words (its title / aria-label). Null when clean, not
 *  a repository, not read yet, or its status read timed out. */
export interface GitModeDot {
  dot: "red" | "yellow" | "green";
  label: string;
}

export function gitModeDot(r: RailGitRepo | null | undefined): GitModeDot | null {
  if (!r) return null;
  // A status read that timed out (a huge or busy repository) says nothing —
  // not red: nothing failed, it just was not read in time.
  if (r.index && "unknown" in r.index) return null;
  // `undefined` is an older server that sends no index: no claim either way.
  if (r.index === null) return { dot: "red", label: "Git: error reading status" };
  const conflicts = r.index?.conflicts ?? 0;
  if (conflicts > 0) {
    return { dot: "red", label: conflicts === 1 ? "Git: conflict" : `Git: ${conflicts} conflicts` };
  }
  const pull = gitPullCount(r);
  if (pull > 0) return { dot: "yellow", label: `Git: ${pull} to pull` };
  const words: string[] = [];
  const push = gitPushCount(r);
  if (push > 0) words.push(`${push} to push`);
  const staged = r.index?.staged ?? 0;
  if (staged > 0) words.push(`${staged} staged`);
  return words.length ? { dot: "green", label: "Git: " + words.join(", ") } : null;
}
