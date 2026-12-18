// THE TASK HEAD'S GIT MENU (Akshil, 2026-12-02: "for PR and worktree we have a
// git icon on the top left corner next to the folder name tag. Clicking it
// opens a dropdown menu that shows the current branch / worktree and the PRs
// listed below, and a way to open the git panel … universal header changes
// reflected everywhere").
//
// THREE BUTTONS, THREE TAGS' WORTH. They replace, in every task head
// (shell/TaskHead `git`), the worktree tag and its menu (apps/claude
// `ui/WorktreeMenu`), the worktree hint chip (`ui/WorktreeHintChip`), the PR
// tag with its "+N" (platform/ui TaskPrChip) and the place's git glyph door
// (claude-rail PlaceTags, D1551). Akshil, 2026-12-03:
//
//   - THE GIT ICON opens the folder's Git view (`?_mode=git`): a new tab in a
//     workspace (the door's own rule, §56 WS-25), else this window's page. It
//     wears the door's push / pull dot, or the worktree hint's (an alert: the
//     work moved into another checkout), which outranks it.
//   - THE CHEVRON beside it opens the worktree switcher — the old tag's
//     popover: every checkout (current first in bold, a capped, scrolling
//     list), New worktree…, Remove. Only for an agent with worktrees
//     (`agentCaps.worktrees`); a bare `/worktree` opens it.
//   - THE PR BUTTON after them: the newest PR's glyph and #number; pressing
//     it lists every PR the task opened (#number never truncated, then
//     repo · title, its GitHub state), each opening the PR on GitHub.
//
// NOTHING AT ALL for a chat in no repository with no PRs and no hint.
//
// POPOVERS, NOT MENU ROLES: the switcher holds a text field (New
// worktree…), and a menu's typeahead would eat its keystrokes — the reason
// the old worktree menu was a popover too. The rows are buttons and links in
// the tab order, and ↑ / ↓ walk them. The triggers wear `aria-expanded`, so
// an open popover holds the head as the reader left it (task-head.css, the
// open menu hold, PR #2324).
//
// LIVES IN shell (it reads the explorer's Git gate, the rail's git read and
// the shell's glyph), opened to apps/claude by name in
// scripts/check-boundaries.mjs: the chat draws it in its own head and portals
// it into a host's (ChatMount `headGitHost`).
import { useCallback, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { ChevronDown } from "lucide-react";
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

/** THE WORKTREE CHEVRON beside the git icon (Akshil, 2026-12-03: hidden for
 *  a while, then "add back the chevron to change the worktree, bring that
 *  functionality as is back"). Off, the switcher stays mounted behind it, so
 *  a bare `/worktree` still opens it under the git icon. */
export const SHOW_WORKTREE_CHEVRON = true;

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

/** "Open Git": the folder in its Git mode — a tab by the workspace's open
 *  rules (§56 WS-25); in a window that is no workspace's frame (a chat in an
 *  embed window) that window goes there, as the repo-updates dock's row. */
export function openGitFor(dir: string): void {
  const ws = workspaceHost();
  if (ws) {
    ws.openPage(viewUrlForFsPath(dir, "?_mode=git"), { newTab: true });
    return;
  }
  void navigateUrl(urlForFsPath(dir, "?_mode=git"), { isDir: true });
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
export function TaskPrRows({ refs }: { refs: PrRef[] }) {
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
            {/* The state dot leads, then the number, as on the PR button
                (Akshil, 2026-12-03: "follow status and PR number, remove the
                icon"). Grey until GitHub answers. */}
            <span className="task-pr-dot" data-status={state ?? undefined} title={state ?? undefined} aria-hidden="true" />
            <span className="chat-worktree-name">#{r.number}</span>
            <span className="chat-worktree-branch">
              {r.repo}
              {title ? ` · ${title}` : ""}
            </span>
          </a>
        );
      })}
    </>
  );
}

/** THE TASK'S PULL REQUESTS, beside the git button (Akshil, 2026-12-03):
 *  the newest PR's GitHub state (the list's own dot, where the PR glyph
 *  stood: "show the PR stats instead of the PR icon") and its number, then
 *  the count of the others in a small pill (his pick over a bare "+N", which
 *  read as stray text), so the button reads as one that opens something.
 *  Pressing it lists every PR the task opened, each a link to GitHub. No
 *  PR: nothing. */
export function TaskPrButton({ prs, anchor }: { prs: PrRef[]; anchor?: RefObject<HTMLElement | null> }) {
  const [open, setOpen] = useState(false);
  const closeMenu = useCallback(() => setOpen(false), []);
  useDismissOnWindow(open, closeMenu);
  const head = prs[0];
  const headKey = head ? prKey(head) : null;
  const state = usePrStatuses(headKey ? [headKey] : [])[headKey ?? ""] ?? null;
  if (!head) return null;
  const more = prs.length - 1;
  const words =
    `Pull request ${head.repo} #${head.number}` +
    (state ? ` (${state})` : "") +
    (more > 0 ? ` and ${more} more` : "");
  // ONE PULL REQUEST IS A LINK, NOT A LIST (Akshil, 2026-12-11: "one pr
  // shouldn't open dropdown … directly the link, if it is more than one then
  // we do this"): no count pill and no menu — the press opens it on GitHub.
  if (more === 0) {
    const href = prUrl(head) ?? undefined;
    return (
      <a
        className="task-head-btn task-git-prbtn"
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Open ${words} on GitHub`}
        data-hint={href ?? words}
      >
        <span className="task-pr-dot" data-status={state ?? undefined} aria-hidden="true" />
        <span className="task-git-prnum">#{head.number}</span>
      </a>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<button type="button" className="task-head-btn task-git-prbtn" aria-label={words} data-hint={words} />}
      >
        <span className="task-pr-dot" data-status={state ?? undefined} aria-hidden="true" />
        <span className="task-git-prnum">#{head.number}</span>
        {more > 0 ? <span className="task-git-prmore">{more}</span> : null}
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        {...(anchor ? { anchor } : {})}
        aria-label="Pull requests"
        className="c-overlay chat-worktree-pop task-git-pop w-auto gap-0 rounded-[10px] bg-[var(--c-panel)] p-1 text-[var(--c-fg)] shadow-none ring-0"
      >
        <div className="task-git-list" onKeyDown={walkRows}>
          <div className="task-git-prs" role="group" aria-label="Pull requests">
            <TaskPrRows refs={prs} />
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function TaskGitMenu({ task, dir, worktree, hint }: TaskGitMenuProps) {
  const [open, setOpen] = useState(false);
  // IS THIS A REPOSITORY: the explorer's Git gate (the door's own question),
  // or the worktree listing's answer.
  const gate = useDirMode(dir, "git");
  const repo = !!dir && !gate.pending && !!gate.entry;
  // Has the worktree listing answered yet (either way)? Until it has, the
  // chevron's seat is held, so it does not push the PR button when it lands.
  const [listed, setListed] = useState(false);
  const onReadyOuter = worktree?.onReady;
  const onReady = useCallback(
    (isRepo: boolean) => {
      setListed(true);
      onReadyOuter?.(isRepo);
    },
    [onReadyOuter],
  );
  const wt = useWorktreeMenu(
    worktree ? { ...worktree, onReady } : { file: "", onSwitch: NO_SWITCH },
    open,
    setOpen,
    worktree ? undefined : NO_LIST,
  );
  // The rail's read (branch, push / pull counts) only once the gate said yes.
  const rail = useRailGit(repo ? dir : null, HEAD_GIT_COMMITS).repo;
  const splitRef = useRef<HTMLSpanElement | null>(null);
  const closeMenu = useCallback(() => setOpen(false), []);
  useDismissOnWindow(open, closeMenu);
  const prs = task ? prRefsOf(task).filter((r) => r.repo) : [];
  const shownHint = hint ?? null;
  // THE SEATS ARE HELD while their answers are out (review, PR #2616): the
  // icon's while the gate is still asking about a folder that may be a
  // repository, the chevron's while the worktree listing has not answered —
  // the same boxes, unseen and inert, so row 1 (and the PR button after
  // them) does not shift when an answer lands. A "no" gives the seat back.
  const iconHeld = !!dir && gate.pending;
  const chevHeld = SHOW_WORKTREE_CHEVRON && !!worktree && !wt.list && !listed && (iconHeld || repo);
  const held = (cls: string, child: ReactNode) => (
    <button type="button" className={"task-head-btn " + cls} style={{ visibility: "hidden" }} disabled tabIndex={-1} aria-hidden="true">
      {child}
    </button>
  );
  if (!taskGitShown({ repo, worktrees: !!wt.list, prs: prs.length, hint: !!shownHint })) {
    return iconHeld ? (
      <span className="task-git-split" aria-hidden="true">
        {held("task-git-btn", GIT_ICON)}
        {chevHeld ? held("task-git-chev", <ChevronDown size={12} />) : null}
      </span>
    ) : null;
  }
  const door = placeGitFace(rail);
  const face = taskGitFace({ hint: shownHint, repoTitle: repo || wt.list ? door.title : "Git", repoDot: door.dot });
  const hintWords = shownHint ? worktreeHintWords(shownHint) : null;
  // NOT A REPOSITORY, BUT THE WORK MOVED INTO ONE (Akshil, 2026-12-03: "I
  // cannot open the git tab even when I click the git icon"): a chat opened on
  // a plain folder whose agent works in a worktree elsewhere wears the hint,
  // and the icon opens THAT checkout's Git. A hint about a removed worktree
  // (`via: "exit"`) has no checkout left to open.
  const hintDir = shownHint && shownHint.via !== "exit" && shownHint.path ? shownHint.path : null;
  const gitDir = repo ? dir : hintDir;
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
  // THE ICON OPENS GIT (Akshil, 2026-12-03): the folder's Git view in a new
  // tab, as the place's git door did. No repository: no Git page, so the
  // glyph is only the worktree hint's mark (when there is one).
  const icon = gitDir ? (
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
  ) : shownHint ? (
    <span className="task-head-btn task-git-btn" role="img" aria-label={face.title} data-hint={face.title}>
      {glyph}
    </span>
  ) : iconHeld ? (
    held("task-git-btn", GIT_ICON)
  ) : null;
  // THE CHEVRON IS THE WORKTREE SWITCHER (Akshil, 2026-12-03: the PRs moved
  // to their own button, so the chevron holds the branch and the worktrees
  // only — the old worktree tag's popover, current checkout first). An agent
  // without worktrees has nothing to switch: no chevron.
  const label = wt.list ? triggerLabel(wt.list) : "";
  return (
    <>
      {icon || wt.list || chevHeld ? (
        <span className="task-git-split" ref={splitRef}>
          {icon}
          {chevHeld ? held("task-git-chev", <ChevronDown size={12} />) : null}
          {wt.list ? (
            <Popover open={open} onOpenChange={wt.onOpenChange}>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    className={"task-head-btn task-git-chev" + (icon ? "" : " is-alone")}
                    hidden={!SHOW_WORKTREE_CHEVRON}
                    aria-label={"Worktree: " + label}
                    data-hint={"Worktree: " + label}
                  />
                }
              >
                <ChevronDown size={12} aria-hidden="true" />
              </PopoverTrigger>
              <PopoverContent
                side="bottom"
                align="start"
                sideOffset={6}
                anchor={splitRef}
                aria-label="Worktrees"
                className="c-overlay chat-worktree-pop task-git-pop w-auto gap-0 rounded-[10px] bg-[var(--c-panel)] p-1 text-[var(--c-fg)] shadow-none ring-0"
              >
                <div className="task-git-list" onKeyDown={walkRows}>
                  <WorktreeMenuBody {...wt.body} />
                </div>
              </PopoverContent>
            </Popover>
          ) : null}
        </span>
      ) : null}
      {/* Its list opens under the git group, as the switcher's does, so it
          stays in the panel instead of hanging off the PR button's end. */}
      <TaskPrButton prs={prs} {...(icon || wt.list || chevHeld ? { anchor: splitRef } : {})} />
    </>
  );
}

export default TaskGitMenu;
