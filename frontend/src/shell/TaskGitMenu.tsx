// THE TASK HEAD'S GIT MENU (Akshil, 2026-12-02: "for PR and worktree we have a
// git icon on the top left corner next to the folder name tag. Clicking it
// opens a dropdown menu that shows the current branch / worktree and the PRs
// listed below, and a way to open the git panel … universal header changes
// reflected everywhere").
//
// ONE ICON, THREE TAGS' WORTH. It replaces, in every task head (shell/TaskHead
// `git`), the worktree tag and its menu (apps/claude `ui/WorktreeMenu`), the
// worktree hint chip (`ui/WorktreeHintChip`), the PR tag with its "+N"
// (platform/ui TaskPrChip) and the place's git glyph door (claude-rail
// PlaceTags, D1551). Their information lives in the menu, top to bottom:
//
//   1. the worktree hint, when the model moved its work into another
//      checkout — an ALERT, so it also marks the icon with a dot (title);
//   2. the branch the chat is on, then — for an agent with worktrees
//      (`agentCaps.worktrees`) — the worktree switcher itself: every
//      checkout, New worktree…, Remove (the same rows, actions and gating as
//      the old menu, `useWorktreeMenu`);
//   3. the task's pull requests, one row each (repo #number, its GitHub
//      state once known), each opening the PR on GitHub as the tag did;
//   4. "Open Git": the folder's Git view — a tab in a workspace (the door's
//      own rule, §56 WS-25), else the Git side pane (`?_side=git`).
//
// NO ICON AT ALL for a chat in no repository with no PRs and no worktree
// hint. The icon keeps the door's push / pull dot (`placeGitFace`, D1551)
// while no hint outranks it.
//
// A POPOVER, NOT A MENU ROLE: the worktree section holds a text field (New
// worktree…), and a menu's typeahead would eat its keystrokes — the reason
// the old worktree menu was a popover too. The rows are buttons and links in
// the tab order, and ↑ / ↓ walk them. Its trigger wears `aria-expanded`, so
// an open menu holds the head as the reader left it (task-head.css, the open
// menu hold, PR #2324).
//
// LIVES IN shell (it reads the explorer's Git gate, the rail's git read and
// the shell's glyph), opened to apps/claude by name in
// scripts/check-boundaries.mjs: the chat draws it in its own head and portals
// it into a host's (ChatMount `headGitHost`).
import { useCallback, useState, type KeyboardEvent } from "react";
import { GitBranch, GitPullRequest } from "lucide-react";
import type { Task } from "@platform/lib/api";
import { navigateUrl, urlForFsPath, viewUrlForFsPath } from "@platform/lib/router";
import { workspaceHost } from "@platform/lib/workspace-bridge";
import { peekPrTitle, usePrStatuses } from "@platform/lib/prStatus";
import { prKey, prRefsOf, prUrl, type PrRef } from "@platform/lib/task-prs";
import { Popover, PopoverContent, PopoverTrigger } from "@platform/shadcn/ui/popover";
import { useDirMode } from "@apps/explorer/lib/dir-mode";
import {
  WorktreeMenuBody,
  useWorktreeMenu,
  type WorktreeMenuBodyProps,
  type WorktreeMenuProps,
} from "@apps/claude/ui/WorktreeMenu";
import { useDismissOnWindow } from "@apps/claude/ui/useDismissOnWindow";
import { worktreeHintWords } from "@apps/claude/ui/WorktreeHintChip";
import type { WorktreeHint } from "@apps/claude/protocol/types";
import type { WorktreeList } from "@apps/claude/protocol/worktrees";
import "@platform/ui/task-pr-dot.css";
import { GIT_ICON } from "./nav-icons";
import { useRailGit } from "./claude-rail/rail-git";
import { placeGitFace } from "./claude-rail/PlaceTags";

export interface TaskGitMenuProps {
  /** The task whose pull requests the menu lists (null: none known yet). */
  task: Task | null;
  /** The folder the chat works in: the repository's place, the branch's and
   *  "Open Git"'s. Null: no folder (no repo rows, no Open Git). */
  dir: string | null;
  /** The worktree switcher, for an agent that has worktrees: the old
   *  worktree menu's own props (the chat's file, its switch, `/worktree`'s
   *  request, a live turn, the repo answer, a removal's landing). */
  worktree?: WorktreeMenuProps | null;
  /** The worktree hint the chat would have shown (`shownWorktreeHint`):
   *  the work moved into another checkout. */
  hint?: WorktreeHint | null;
}

/** One commit is the least the rail read takes: the icon draws counts. */
const HEAD_GIT_COMMITS = 1;

/** A listing that says "no repository" without asking (no worktree seat). */
const NO_LIST = (): Promise<{ error: string }> => Promise.resolve({ error: "no worktrees" });
const NO_SWITCH = () => {};

/** What the icon is named and marked with: the hint first (an alert), else
 *  the door's push / pull dot and sentence. Pure. */
export function taskGitFace(o: {
  hint: WorktreeHint | null | undefined;
  repoTitle: string;
  repoDot: "push" | "unread" | null;
}): { dot: "hint" | "push" | "unread" | null; title: string } {
  if (o.hint) {
    const { name } = worktreeHintWords(o.hint);
    return { dot: "hint", title: `Work moved into worktree ${name || "elsewhere"} · ${o.repoTitle}` };
  }
  return { dot: o.repoDot, title: o.repoTitle };
}

/** Is there anything to put in the menu? No repository, no worktree list, no
 *  pull request and no hint: no icon at all. */
export function taskGitShown(o: { repo: boolean; worktrees: boolean; prs: number; hint: boolean }): boolean {
  return o.repo || o.worktrees || o.prs > 0 || o.hint;
}

/** The branch the menu names: the worktree listing's (it knows which
 *  checkout the chat is in), else the rail's read. */
export function taskGitBranch(list: WorktreeList | null, railBranch: string | null | undefined): string {
  return (list?.branch_current || railBranch || "").trim();
}

/** "Open Git": the folder's Git view — a tab by the workspace's open rules
 *  (§56 WS-25), else the Git side pane, as the repo-updates dock opens it. */
export function openGitFor(dir: string): void {
  const ws = workspaceHost();
  if (ws) {
    ws.openPage(viewUrlForFsPath(dir, "?_mode=git"), { newTab: true });
    return;
  }
  void navigateUrl(urlForFsPath(dir, "?_side=git"), { isDir: true });
}

/** ↑ / ↓ walk the rows (buttons and links); a text field keeps its arrows. */
function walkRows(e: KeyboardEvent<HTMLDivElement>) {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const at = e.target as HTMLElement | null;
  if (at?.tagName === "INPUT") return;
  const rows = Array.from(
    e.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), a[href]"),
  );
  if (!rows.length) return;
  e.preventDefault();
  const i = at ? rows.indexOf(at) : -1;
  const next = e.key === "ArrowDown" ? (i + 1) % rows.length : (i <= 0 ? rows.length : i) - 1;
  rows[next]?.focus();
}

/** The pull requests, one row each. Mounted only while the menu is open, so
 *  GitHub is asked about their state only when somebody looks (PrPopList's
 *  rule). */
function PrRows({ refs }: { refs: PrRef[] }) {
  const statuses = usePrStatuses(refs.map(prKey));
  return (
    <>
      {refs.map((r) => {
        const state = statuses[prKey(r)];
        // Its title once GitHub has named it (the +N list's, TaskPrChip).
        const title = peekPrTitle(prKey(r));
        const href = prUrl(r) ?? undefined;
        return (
          <a
            key={prKey(r)}
            className="chat-worktree-row task-git-pr"
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            title={title ? `${title}\n${href ?? ""}` : href}
            aria-label={`Open pull request ${r.repo} #${r.number} on GitHub` + (state ? ` (${state})` : "")}
          >
            <GitPullRequest className="task-git-glyph" size={13} aria-hidden="true" />
            <span className="chat-worktree-name">#{r.number}</span>
            <span className="chat-worktree-branch">
              {r.repo}
              {title ? ` · ${title}` : ""}
            </span>
            {state ? <span className="task-pr-dot" data-status={state} title={state} /> : null}
          </a>
        );
      })}
    </>
  );
}

export interface TaskGitMenuBodyProps {
  hint: WorktreeHint | null;
  /** The branch the chat is on ("" when not known). */
  branch: string;
  /** Its caption: the checkout's path. */
  branchTitle: string;
  /** The worktree switcher's rows and actions, or null (no worktrees). */
  worktree: WorktreeMenuBodyProps | null;
  prs: PrRef[];
  /** The repository's folder, or null: no Open Git. */
  gitDir: string | null;
  onOpenGit(dir: string): void;
}

/** THE MENU'S ROWS, without the popover around them — so they can be drawn
 *  and pressed in a test (`WorktreeMenuBody`'s reason). */
export function TaskGitMenuBody({ hint, branch, branchTitle, worktree, prs, gitDir, onOpenGit }: TaskGitMenuBodyProps) {
  const hintWords = hint ? worktreeHintWords(hint) : null;
  return (
    <div className="task-git-list" onKeyDown={walkRows}>
      {hintWords ? (
        // THE ALERT FIRST: the work is in another checkout.
        <div className="chat-worktree-note task-git-hint" role="note" title={hintWords.title}>
          <GitBranch size={12} aria-hidden="true" />
          <span>
            Work moved into worktree <b>{hintWords.name || "elsewhere"}</b>
          </span>
        </div>
      ) : null}
      {branch ? (
        <div className="chat-worktree-note task-git-branch" title={branchTitle || undefined}>
          <GitBranch size={12} aria-hidden="true" />
          <span>
            On <b>{branch}</b>
          </span>
        </div>
      ) : null}
      {worktree ? <WorktreeMenuBody {...worktree} /> : null}
      {prs.length ? (
        <>
          {hintWords || branch || worktree ? <div className="chat-worktree-sep" /> : null}
          <div className="chat-worktree-note task-git-cap">Pull requests</div>
          <PrRows refs={prs} />
        </>
      ) : null}
      {gitDir ? (
        <>
          <div className="chat-worktree-sep" />
          <button type="button" className="chat-worktree-row task-git-open" onClick={() => onOpenGit(gitDir)}>
            <span className="task-git-glyph" aria-hidden="true">
              {GIT_ICON}
            </span>
            Open Git
          </button>
        </>
      ) : null}
    </div>
  );
}

export function TaskGitMenu({ task, dir, worktree, hint }: TaskGitMenuProps) {
  const [open, setOpen] = useState(false);
  // IS THIS A REPOSITORY: the explorer's Git gate (the door's own question),
  // or the worktree listing's answer.
  const gate = useDirMode(dir, "git");
  const repo = !!dir && !gate.pending && !!gate.entry;
  const wt = useWorktreeMenu(
    worktree ?? { file: "", onSwitch: NO_SWITCH },
    open,
    setOpen,
    worktree ? undefined : NO_LIST,
  );
  // The rail's read (branch, push / pull counts) only once the gate said yes.
  const rail = useRailGit(repo ? dir : null, HEAD_GIT_COMMITS).repo;
  const closeMenu = useCallback(() => setOpen(false), []);
  useDismissOnWindow(open, closeMenu);
  const prs = task ? prRefsOf(task).filter((r) => r.repo) : [];
  const shownHint = hint ?? null;
  if (!taskGitShown({ repo, worktrees: !!wt.list, prs: prs.length, hint: !!shownHint })) {
    // THE SEAT IS HELD while the gate is still asking about a folder that may
    // be a repository (review, PR #2616): the same box, unseen and inert, so
    // row 1 does not shift when the answer lands. A "no" gives it back.
    return dir && gate.pending ? (
      <button
        type="button"
        className="task-head-btn task-git-btn"
        style={{ visibility: "hidden" }}
        disabled
        tabIndex={-1}
        aria-hidden="true"
      >
        {GIT_ICON}
      </button>
    ) : null;
  }
  const door = placeGitFace(rail);
  const face = taskGitFace({ hint: shownHint, repoTitle: repo || wt.list ? door.title : "Git", repoDot: door.dot });
  const branch = taskGitBranch(wt.list, rail?.branch);
  const hintWords = shownHint ? worktreeHintWords(shownHint) : null;
  const gitDir = repo ? dir : null;
  return (
    <Popover open={open} onOpenChange={wt.onOpenChange}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="task-head-btn task-git-btn"
            aria-label={face.title}
            data-hint={face.title}
          />
        }
      >
        {GIT_ICON}
        {face.dot ? (
          <span
            className={`sidebar-rail-dot is-${face.dot}`}
            {...(face.dot === "hint" && hintWords ? { title: hintWords.title } : { "aria-hidden": true })}
          />
        ) : null}
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        aria-label="Git"
        className="c-overlay chat-worktree-pop task-git-pop w-auto gap-0 rounded-[10px] bg-[var(--c-panel)] p-1 text-[var(--c-fg)] shadow-none ring-0"
      >
        <TaskGitMenuBody
          hint={shownHint}
          branch={branch}
          branchTitle={wt.list?.current || dir || ""}
          worktree={wt.list ? wt.body : null}
          prs={prs}
          gitDir={gitDir}
          onOpenGit={(at) => {
            // Through `onOpenChange`, so a Remove confirmation is forgotten
            // too when the door is refused and the chat stays.
            wt.onOpenChange(false);
            openGitFor(at);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

export default TaskGitMenu;
