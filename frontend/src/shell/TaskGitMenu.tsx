// THE TASK HEAD'S GIT MENU (Akshil, 2026-12-02: "for PR and worktree we have a
// git icon on the top left corner next to the folder name tag. Clicking it
// opens a dropdown menu that shows the current branch / worktree and the PRs
// listed below, and a way to open the git panel … universal header changes
// reflected everywhere").
//
// ONE SPLIT BUTTON, THREE TAGS' WORTH. It replaces, in every task head
// (shell/TaskHead `git`), the worktree tag and its menu (apps/claude
// `ui/WorktreeMenu`), the worktree hint chip (`ui/WorktreeHintChip`), the PR
// tag with its "+N" (platform/ui TaskPrChip) and the place's git glyph door
// (claude-rail PlaceTags, D1551). Akshil, 2026-12-03: "an icon button +
// chevron — on icon click we go to the git page, on chevron click we open the
// dropdown … only the PR number, which is the essential part":
//
//   - THE ICON opens the folder's Git view: a new tab in a workspace (the
//     door's own rule, §56 WS-25), else the Git side pane (`?_side=git`).
//     No repository (PRs alone): no Git page, so icon and chevron are one
//     trigger.
//   - THE CHEVRON opens the menu: the branch / worktree row first (the old
//     tag's glyph and label), then the task's PRs (#number never truncated,
//     then repo · title; each opens the PR on GitHub). For an agent with
//     worktrees (`agentCaps.worktrees`) the branch row is a button: it shows
//     the old tag's switcher — every checkout (a capped, scrolling list), New
//     worktree…, Remove — in the same popover. A bare `/worktree` opens
//     straight onto the switcher, as it opened the tag's popover.
//
// The worktree hint is the icon's dot and caption (an alert: the work moved
// into another checkout), over the door's push / pull dot. NO BUTTON AT ALL
// for a chat in no repository with no PRs and no worktree hint.
//
// A POPOVER, NOT A MENU ROLE: the switcher holds a text field (New
// worktree…), and a menu's typeahead would eat its keystrokes — the reason
// the old worktree menu was a popover too. The rows are buttons and links in
// the tab order, and ↑ / ↓ walk them. The chevron wears `aria-expanded`, so
// an open menu holds the head as the reader left it (task-head.css, the open
// menu hold, PR #2324).
//
// LIVES IN shell (it reads the explorer's Git gate, the rail's git read and
// the shell's glyph), opened to apps/claude by name in
// scripts/check-boundaries.mjs: the chat draws it in its own head and portals
// it into a host's (ChatMount `headGitHost`).
import { useCallback, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, ChevronRight, GitBranch, GitPullRequest } from "lucide-react";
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
import { triggerLabel, type WorktreeList } from "@apps/claude/protocol/worktrees";
import "@platform/ui/task-pr-dot.css";
import { GIT_ICON } from "./nav-icons";
import { useRailGit } from "./claude-rail/rail-git";
import { placeGitFace } from "./claude-rail/PlaceTags";

export interface TaskGitMenuProps {
  /** The task whose pull requests the menu lists (null: none known yet). */
  task: Task | null;
  /** The folder the chat works in: the repository's place, the branch's and
   *  the icon's Git page. Null: no folder (no branch row, no Git page). */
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

/** Which face the open menu shows: the head row and the PRs, or the
 *  worktree switcher the head row opens (the old worktree tag's popover). */
export type TaskGitView = "main" | "worktrees";

export interface TaskGitMenuBodyProps {
  /** The head row's words: the worktree tag's label (`triggerLabel`), else
   *  the branch ("" when not known: no head row). */
  label: string;
  /** Its caption: the checkout's path. */
  labelTitle: string;
  /** The worktree switcher's rows and actions, or null (no worktrees: the
   *  head row is words only). */
  worktree: WorktreeMenuBodyProps | null;
  view: TaskGitView;
  onView(view: TaskGitView): void;
  prs: PrRef[];
}

/** THE MENU'S ROWS, without the popover around them — so they can be drawn
 *  and pressed in a test (`WorktreeMenuBody`'s reason). Akshil, 2026-12-03:
 *  the branch / worktree first, "with its icon, like the tag, nothing more
 *  fancy", the PRs below it; pressing the branch row does what pressing the
 *  worktree tag did — the switcher, in this same popover. */
export function TaskGitMenuBody({ label, labelTitle, worktree, view, onView, prs }: TaskGitMenuBodyProps) {
  const switcher = view === "worktrees" && worktree;
  const head = label ? (
    worktree ? (
      <button
        type="button"
        className={"chat-worktree-row task-git-head" + (switcher ? " is-open" : "")}
        title={labelTitle || undefined}
        aria-expanded={switcher ? "true" : "false"}
        aria-label={"Worktree: " + label}
        onClick={() => onView(switcher ? "main" : "worktrees")}
      >
        <GitBranch className="task-git-glyph" size={13} aria-hidden="true" />
        <span className="chat-worktree-name">{label}</span>
        <ChevronRight className="task-git-head-chev" size={13} aria-hidden="true" />
      </button>
    ) : (
      <div className="chat-worktree-row task-git-head is-static" title={labelTitle || undefined}>
        <GitBranch className="task-git-glyph" size={13} aria-hidden="true" />
        <span className="chat-worktree-name">{label}</span>
      </div>
    )
  ) : null;
  return (
    <div className="task-git-list" onKeyDown={walkRows}>
      {head}
      {switcher ? (
        <>
          <div className="chat-worktree-sep" />
          <WorktreeMenuBody {...worktree} />
        </>
      ) : prs.length ? (
        <>
          {head ? <div className="chat-worktree-sep" /> : null}
          <div className="task-git-prs" role="group" aria-label="Pull requests">
            <PrRows refs={prs} />
          </div>
        </>
      ) : null}
    </div>
  );
}

export function TaskGitMenu({ task, dir, worktree, hint }: TaskGitMenuProps) {
  const [open, setOpenState] = useState(false);
  const [view, setView] = useState<TaskGitView>("main");
  // A press on the chevron opens the head row's face; the hook opening the
  // menu itself (a bare `/worktree`, or a refusal it must show) opens the
  // switcher, as it opened the old worktree tag's popover.
  const pressed = useRef(false);
  const setOpen = useCallback(
    (next: boolean) => {
      // Chosen on OPEN, not reset on close: the popup fades out for a beat
      // after closing, and swapping its face then would jump it (review).
      if (next) setView(pressed.current || !worktree ? "main" : "worktrees");
      pressed.current = false;
      setOpenState(next);
    },
    [worktree],
  );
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
  const splitRef = useRef<HTMLSpanElement | null>(null);
  const closeMenu = useCallback(() => setOpen(false), [setOpen]);
  useDismissOnWindow(open, closeMenu);
  const prs = task ? prRefsOf(task).filter((r) => r.repo) : [];
  const shownHint = hint ?? null;
  if (!taskGitShown({ repo, worktrees: !!wt.list, prs: prs.length, hint: !!shownHint })) {
    // THE SEAT IS HELD while the gate is still asking about a folder that may
    // be a repository (review, PR #2616): the same box, unseen and inert, so
    // row 1 does not shift when the answer lands. A "no" gives it back.
    return dir && gate.pending ? (
      <span className="task-git-split" style={{ visibility: "hidden" }} aria-hidden="true">
        <button type="button" className="task-head-btn task-git-btn" disabled tabIndex={-1}>
          {GIT_ICON}
        </button>
        <button type="button" className="task-head-btn task-git-chev" disabled tabIndex={-1}>
          <ChevronDown size={12} />
        </button>
      </span>
    ) : null;
  }
  const door = placeGitFace(rail);
  const face = taskGitFace({ hint: shownHint, repoTitle: repo || wt.list ? door.title : "Git", repoDot: door.dot });
  const label = wt.list ? triggerLabel(wt.list) : taskGitBranch(null, rail?.branch);
  const hintWords = shownHint ? worktreeHintWords(shownHint) : null;
  const gitDir = repo ? dir : null;
  const glyph = (
    <>
      {GIT_ICON}
      {face.dot ? (
        <span
          className={`sidebar-rail-dot is-${face.dot}`}
          {...(face.dot === "hint" && hintWords ? { title: hintWords.title } : { "aria-hidden": true })}
        />
      ) : null}
    </>
  );
  const menuWords = prs.length ? "Branch and pull requests" : "Branch and worktrees";
  // NOTHING TO LIST (no branch known yet, or a detached head, and no PR):
  // no chevron, so it never opens an empty popover (review). The icon stays
  // the Git door; with no Git page either it is only the hint's mark.
  if (!label && !prs.length) {
    return gitDir ? (
      <span className="task-git-split">
        <button
          type="button"
          className="task-head-btn task-git-btn"
          aria-label={"Open Git — " + face.title}
          data-hint={face.title}
          onClick={() => openGitFor(gitDir)}
        >
          {glyph}
        </button>
      </span>
    ) : (
      <span className="task-git-split">
        <span className="task-head-btn task-git-btn" role="img" aria-label={face.title} data-hint={face.title}>
          {glyph}
        </span>
      </span>
    );
  }
  return (
    <span className="task-git-split" ref={splitRef}>
      {/* THE ICON OPENS GIT (Akshil, 2026-12-03: "on icon click we go to git
          page"): the folder's Git view in a new tab, as the place's git door
          did. No repository (PRs alone): there is no Git page, so the icon is
          the menu's trigger too. */}
      {gitDir ? (
        <button
          type="button"
          className="task-head-btn task-git-btn"
          aria-label={"Open Git — " + face.title}
          data-hint={face.title}
          onClick={() => {
            setOpen(false);
            openGitFor(gitDir);
          }}
        >
          {glyph}
        </button>
      ) : null}
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next) pressed.current = true;
          wt.onOpenChange(next);
        }}
      >
        <PopoverTrigger
          render={
            <button
              type="button"
              className={"task-head-btn " + (gitDir ? "task-git-chev" : "task-git-btn has-chev")}
              aria-label={gitDir ? menuWords : face.title}
              data-hint={gitDir ? menuWords : face.title}
            />
          }
        >
          {gitDir ? null : glyph}
          <ChevronDown size={12} aria-hidden="true" />
        </PopoverTrigger>
        <PopoverContent
          side="bottom"
          align="start"
          sideOffset={6}
          anchor={splitRef}
          aria-label="Git"
          className="c-overlay chat-worktree-pop task-git-pop w-auto gap-0 rounded-[10px] bg-[var(--c-panel)] p-1 text-[var(--c-fg)] shadow-none ring-0"
        >
          <TaskGitMenuBody
            label={label}
            labelTitle={wt.list?.current || dir || ""}
            worktree={wt.list ? wt.body : null}
            view={view}
            onView={setView}
            prs={prs}
          />
        </PopoverContent>
      </Popover>
    </span>
  );
}

export default TaskGitMenu;
