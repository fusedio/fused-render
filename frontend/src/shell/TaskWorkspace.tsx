// The Workspace view: every task that is not closed, newest first, each one a
// card saying what it is doing and what keeps it open (workspace-lib.ts), with a
// close button, an Undo toast and a keyboard map. Its rules live in
// workspace-lib; this file draws them and runs the two polls the rows need
// (ports and holds), asked for the visible rows only.
import { Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  archiveTask,
  fetchTaskHolds,
  fetchTaskPorts,
  dropSharedPrefsRead,
  getPrefsShared,
  putPinnedTasks,
  unarchiveTask,
} from "@platform/lib/api";
import type { Task, TaskHold } from "@platform/lib/api";
import { notify } from "@platform/lib/notifications";
import { peekPrHead, usePrStatuses } from "@platform/lib/prStatus";
import { navigateUrl } from "@platform/lib/router";
import { prKey, prRefsOf, type PrRef } from "@platform/lib/task-prs";
import { Popover, PopoverContent, PopoverTrigger } from "@platform/shadcn/ui/popover";
import { PrPopList } from "@platform/ui/TaskPrChip";
import { TaskStar } from "@platform/ui/TaskStar";
import { WorkspaceSearch } from "@shell/WorkspaceSearch";
import { useArchiveConfirm } from "@shell/archive-confirm";
import { selectableTask } from "@shell/task-selection";
import { closedToastText } from "@shell/teardown-notice";
import { BulkBar, GroupCheck, RowCheck, useBulkArchive, type BulkSelect } from "@shell/TaskBulk";
import { closePeek, openPeek, peekItemProps, PEEK_OPEN_CLASS, usePeekedKey, workspaceOwnsKey } from "@shell/task-peek-store";
import { useNow } from "@platform/lib/clock";
import { FileAct, IdChip, IdentityChip, PrNumChip, RingSeat, StatusIcon } from "@shell/ScheduleTaskViews";
import { Highlight, useSearchQuery } from "./search-highlight";
import { queryKey } from "@platform/lib/search-query";
import { SearchSnippet, searchLanding, TranscriptContext } from "./task-transcript-search";
import { MESSAGE_ANCHOR_PARAM, type SearchField } from "./tasks-lib";

/** What a Detailed card prints beyond its title, id and folder. Not `reply`:
 *  the card's second line is the preview or the waiting caption. */
const WS_PRINTS: readonly SearchField[] = ["preview", "branch", "pr"];
import {
  type FilingIntent,
  basename,
  filingIntent,
  isDraftTask,
  liveJobRow,
  needsYouCaption,
  openThreadIntent,
  peekOpenable,
  ringFailed,
  spansProjects,
  taskColumn,
  taskWhenFor,
  tildePath,
} from "@shell/tasks-lib";
import {
  bgJobBadge,
  groupCollapsed,
  groupTasks,
  orderPrs,
  messagePreview,
  blockingReasons,
  holdReasons,
  moveSelection,
  needsYou,
  nextNeedingYou,
  pickBranch,
  portBadges,
  visibleGroupTasks,
  visibleReasons,
  workspaceKeyAction,
  workspaceTasks,
  type WorkspaceFacts,
  type WorkspaceGroupKey,
  CHECKING_REASON,
  DIRTY_REASON,
  PR_UNKNOWN_REASON,
  dirtyBadge,
  dirtyTitle,
} from "@shell/workspace-lib";

/** How long the Undo toast stays up after a close. */
export const UNDO_MS = 8000;
// ONE PIN LIST ACROSS WORKSPACES (CodeRabbit, 2026-11-08): the page's
// Workspace and the rail's Tasks card's can both stand in Detailed view, and
// each sends the WHOLE `pinned_tasks` list on a write. Left to their own
// copies, a pin in one and then a pin in the other would send the second's
// stale copy and drop the first. So every change a Workspace makes is told
// to the others (`tellPins` — each adopts it as the stored list), and the
// writes of all of them queue on one chain, so the last PUT carries every
// toggle, whichever side made it.
const pinEars = new Set<(pins: string[], from: object) => void>();
let pinQueue: Promise<void> = Promise.resolve();

function tellPins(pins: string[], from: object): void {
  for (const ear of [...pinEars]) ear(pins, from);
}

const POLL_MS = 15000;
/** The server answers at most this many ids per read. */
const MAX_IDS = 100;
const COLLAPSED_KEY = "fused.tasks.workspace.collapsed";
/** No search folds yet: every group holding a result is open. */
const NO_FOLDS: Readonly<Record<string, boolean>> = {};

/** Group headers the reader folded (true) or unfolded (false); absent = default. */
function readCollapsed(): Record<string, boolean> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v).filter(([, b]) => typeof b === "boolean")) as Record<string, boolean>;
    }
  } catch {
    // no storage, or not JSON
  }
  return {};
}

function writeCollapsed(v: Record<string, boolean>): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify(v));
  } catch {
    // no storage
  }
}

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== "string") return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable === true;
}

/** `keys` in runs of at most `size`, the server's per-read cap. */
function chunked(keys: string[], size: number): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < keys.length; i += size) out.push(keys.slice(i, i + size));
  return out;
}

/** Holds for EVERY key, read in chunks of MAX_IDS one after another and merged
 *  as each lands. A chunk that fails marks only its own keys failed. */
function useRowHolds(keys: string[]): {
  holds: Record<string, TaskHold[]>;
  covered: ReadonlySet<string>;
  failed: ReadonlySet<string>;
} {
  const [holds, setHolds] = useState<Record<string, TaskHold[]>>({});
  const [covered, setCovered] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const joined = keys.join("\n");
  useEffect(() => {
    const ids = joined ? joined.split("\n") : [];
    if (ids.length === 0) return;
    let dead = false;
    let busy = false;
    const tick = async (): Promise<void> => {
      if (busy || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
      busy = true;
      try {
        for (const chunk of chunked(ids, MAX_IDS)) {
          if (dead) return;
          try {
            const h = await fetchTaskHolds(chunk);
            if (dead) return;
            setHolds((prev) => {
              const next = { ...prev };
              for (const k of chunk) delete next[k];
              return Object.assign(next, h);
            });
            setCovered((prev) => new Set([...prev, ...chunk]));
            setFailed((prev) => (chunk.some((k) => prev.has(k)) ? new Set([...prev].filter((k) => !chunk.includes(k))) : prev));
          } catch {
            if (!dead) setFailed((prev) => new Set([...prev, ...chunk]));
          }
        }
      } finally {
        busy = false;
      }
    };
    void tick();
    const id = window.setInterval(() => void tick(), POLL_MS);
    return () => {
      dead = true;
      window.clearInterval(id);
    };
  }, [joined]);
  return { holds, covered, failed };
}

/** Ports for the cards on screen only (at most MAX_IDS), on a timer. */
function useRowPorts(keys: string[]): Record<string, number[]> {
  const [ports, setPorts] = useState<Record<string, number[]>>({});
  const joined = keys.slice(0, MAX_IDS).join("\n");
  useEffect(() => {
    const ids = joined ? joined.split("\n") : [];
    if (ids.length === 0) return;
    let dead = false;
    const tick = (): void => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      fetchTaskPorts(ids)
        .then((p) => {
          if (!dead) setPorts(p);
        })
        .catch(() => {});
    };
    tick();
    const id = window.setInterval(tick, POLL_MS);
    return () => {
      dead = true;
      window.clearInterval(id);
    };
  }, [joined]);
  return ports;
}

/** The "+N" button and its popover (the chat header's PrPopList: the PRs as
 *  links with their GitHub status). Clicks stop here so they never reach the
 *  card's open/peek handler (the popover renders in a portal, but React still
 *  bubbles its events through this tree). */
function PrMore({ refs, trigger }: { refs: PrRef[]; trigger: string }) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={trigger}
            aria-label={`${refs.length} more pull requests`}
            onClick={(e) => e.stopPropagation()}
          />
        }
      >
        +{refs.length}
      </PopoverTrigger>
      <PopoverContent className="task-pr-pop" align="start" onClick={(e) => e.stopPropagation()}>
        <PrPopList refs={refs} />
      </PopoverContent>
    </Popover>
  );
}

function PrChips({ task, states }: { task: Task; states: ReturnType<typeof usePrStatuses> }) {
  const refs = prRefsOf(task).filter((r) => r.repo);
  if (refs.length === 0) return null;
  // Chips are the first two live (open or draft) PRs, in orderPrs order; the
  // second only when the card is wide (`.ws-pr-extra` hides under the card's
  // narrow container query). With no live PR the card still shows the newest
  // one chip. Everything else rides in the "+N" popover. The second chip's
  // hidden form needs its own count, so a narrow "+N" (which also lists the
  // second PR) swaps in for the wide one under the same query.
  const ordered = orderPrs(refs, states);
  const live = ordered.filter((r) => states[prKey(r)] === "open" || states[prKey(r)] === "draft");
  const shown = live.length > 0 ? live.slice(0, 2) : ordered.slice(0, 1);
  const rest = ordered.filter((r) => !shown.includes(r));
  const extra = shown[1];
  return (
    <span className="ws-prs">
      {shown.map((r, i) => {
        const state = states[prKey(r)];
        return (
          <span
            key={prKey(r)}
            className={i === 1 ? "ws-pr ws-pr-extra" : "ws-pr"}
            title={state === null ? "status unknown" : state}
          >
            <PrNumChip prRef={r} status={state ?? ""} />
          </span>
        );
      })}
      {extra ? (
        <>
          {rest.length > 0 && <PrMore refs={rest} trigger="task-pr-more ws-more-wide" />}
          <PrMore refs={[extra, ...rest]} trigger="task-pr-more ws-more-narrow" />
        </>
      ) : (
        rest.length > 0 && <PrMore refs={rest} trigger="task-pr-more" />
      )}
    </span>
  );
}

function WorkspaceCard({
  task,
  selected,
  peeked,
  ports,
  reasons,
  holdRows,
  group,
  states,
  showProject,
  home,
  now,
  onSelect,
  onOpen,
  onFile,
  pinned,
  onPin,
  bulk,
}: {
  task: Task;
  /** The section the card sits in: only Safe to archive says "safe to archive". */
  group: WorkspaceGroupKey;
  bulk: BulkSelect;
  selected: boolean;
  peeked: boolean;
  ports: number[];
  /** The full hold list; the card prints the visible part and "clear" on none. */
  reasons: string[];
  holdRows: TaskHold[];
  states: ReturnType<typeof usePrStatuses>;
  /** More than one project on the page: the preview wears the folder chip. */
  showProject: boolean;
  home: string;
  now: number;
  onSelect: () => void;
  onOpen: () => void;
  /** The ring-slot button: archive (with Undo) or unarchive, the `x` key's own path. */
  onFile: (intent: FilingIntent) => void;
  /** Whether the card is pinned, and the pin button's press (the `p` key's own path). */
  pinned: boolean;
  onPin: () => void;
}) {
  const file = filingIntent(task);
  // THE A/B CARD (owner, 2026-11-16: "detailed view doesn't have archive button
  // on task id and status thing, so fix that as well"): the List's a/b row's
  // two — Archive over the id (`.tasks-idslot`), and the ring as the icon
  // picker's button — in place of the mark slot's ring/Archive swap.
  const bg = bgJobBadge(task);
  // The worktree counts collapse to one word badge (dirtyBadge); the exact counts
  // ride in its tooltip. "unknown" and the rest stay as text.
  const reasonList = visibleReasons(reasons, group);
  const dirty = dirtyBadge(reasonList);
  // A worktree or PR status still being asked renders as a shimmer pill in the
  // badge slot, never as text.
  const checking = reasonList.some((r) => CHECKING_REASON.test(r));
  // A PR GitHub gave no status for says so on its own chip's tooltip; the hold
  // reason adds nothing.
  const text = reasonList
    .filter((r) => !DIRTY_REASON.test(r) && !CHECKING_REASON.test(r) && !PR_UNKNOWN_REASON.test(r))
    .join(" · ");
  const clear = group === "clear";
  const hasPrs = prRefsOf(task).some((r) => r.repo);
  const hasBg = bg !== null;
  // Why the task needs you, in the preview's seat: a stopped or waiting task's
  // last message is not what the reader needs to see first. Only the Needs-you
  // group says it; a queued task carrying a limit reason keeps its preview.
  const ask = needsYou(task) ? needsYouCaption(task) : "";
  const preview = ask ? "" : messagePreview(task);
  const showChip = showProject && task.project !== "";
  const hasContext = preview !== "" || ask !== "" || showChip;
  const when = taskWhenFor(task, now);
  const branch = pickBranch(
    holdRows,
    prRefsOf(task).filter((r) => r.repo).map((r) => peekPrHead(prKey(r))),
  );
  // Line 2 exists for a preview/project chip or for real facts. "clear" alone
  // never opens it: it rides line 1's right edge instead.
  const realFacts = hasPrs || hasBg || ports.length > 0 || dirty !== null || text !== "" || checking || branch !== null;
  const hasLine2 = hasContext || realFacts;
  const clearTag = clear ? <span className="ws-badge ws-clear" title="Nothing holds this task open, so it is safe to archive">safe to archive</span> : null;
  return (
    <li
      className={
        "ws-card ws-card--ab" + (selected ? " is-selected" : "") + (peeked ? ` ${PEEK_OPEN_CLASS}` : "")
      }
      data-key={task.key}
      data-checked={bulk.selection.has(task.key) ? "1" : undefined}
      data-selecting={bulk.selection.size > 0 ? "1" : undefined}
      data-status={task.status}
      data-needs-you={needsYou(task) ? "1" : undefined}
      data-unread={task.unread > 0 ? "1" : undefined}
      aria-selected={selected}
      {...peekItemProps(task.key, peekOpenable(task))}
      onClick={(e) => {
        // A PRESS FROM A PORTAL IS NOT THE CARD'S (Bugbot, PR #2300): the a/b
        // ring's icon picker is portalled to the body and React bubbles its
        // clicks up the component tree — a pick must neither select nor open.
        if (!e.currentTarget.contains(e.target as Node)) return;
        onSelect();
        onOpen();
      }}
    >
      <div className="ws-card-head">
        {/* The selection checkbox lives in the left gutter (task-workspace.css),
            out of flow, shown on hover, focus or while anything is selected. */}
        <RowCheck select={bulk} task={task} className="ws-check" />
        {/* THE MARK SLOT, same as the List row's: the ring at rest, the
            Archive (or Unarchive) button in the same box on hover or keyboard
            focus. Classes and filingIntent are the List's; the press goes
            through the Workspace's own archive path (Undo toast, rollback).
            THE A/B CARD swaps nothing here: Archive stands over the id
            (`.tasks-idslot` below), and the ring is the icon picker's button
            (RingSeat → TaskIconPick), whose press stops there — it neither
            selects nor opens the card. */}
        <span className="tasks-rowmark ws-mark">
          <RingSeat task={task}>
            <StatusIcon
              status={taskColumn(task)}
              failed={ringFailed(task)}
              unread={task.unread > 0}
              count={task.unread}
              background={liveJobRow(task)}
              icon={task.icon_slot}
            />
          </RingSeat>
        </span>
        <TaskStar task={task} />
        <span className="tasks-idslot">
          <IdChip id={task.task_id} kind="task" />
          {file ? <FileAct file={file} onPress={() => onFile(file)} /> : null}
        </span>
        <span className={"ws-title" + (task.unread > 0 ? " is-unread" : "")}><Highlight text={task.title || "(untitled)"} /></span>
        {task.status !== "archived" && !isDraftTask(task) && (
          <button
            type="button"
            className={"ws-pin" + (pinned ? " is-pinned" : "")}
            data-hint={pinned ? "Unpin" : "Pin to top"}
            aria-label={pinned ? "Unpin" : "Pin to top"}
            aria-pressed={pinned}
            onClick={(e) => {
              e.stopPropagation();
              onPin();
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill={pinned ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 17v5" /><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
            </svg>
          </button>
        )}
        {when.kind !== "none" && (
          <span className="ws-time" title={when.title}>
            {when.text}
          </span>
        )}
        {!hasLine2 && clearTag}
      </div>
      {hasLine2 && (
        <div className="ws-card-line2">
      {hasContext && (
        <div className="ws-card-ctx">
          {showChip && <IdentityChip name={basename(task.project)} title={tildePath(task.project, home)} />}
          {preview && <span className="ws-preview"><Highlight text={preview} /></span>}
          {ask && (
            <span className="ws-preview ws-ask" title={ask}>
              <Highlight text={ask} />
            </span>
          )}
        </div>
      )}
      {(realFacts || clear) && (
        <div className="ws-card-facts" aria-busy={checking ? "true" : undefined}>
          {branch && (
            <span className="ws-badge ws-branch" title={branch.also.length > 0 ? `${branch.name}\nalso: ${branch.also.join(", ")}` : branch.name}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <line x1="6" y1="3" x2="6" y2="15" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M18 9a9 9 0 0 1-9 9" />
              </svg>
              <span className="ws-branch-name"><Highlight text={branch.name} /></span>
            </span>
          )}
          <PrChips task={task} states={states} />
          {bg && (
            <span className="ws-badge ws-bg" title={bg.title}>
              {bg.label}
            </span>
          )}
          {portBadges(ports).map((b) =>
            b.port !== undefined ? (
              <a
                key={b.label}
                className="ws-badge ws-port"
                href={`http://localhost:${b.port}`}
                target="_blank"
                rel="noopener noreferrer"
                title={b.title}
                onClick={(e) => e.stopPropagation()}
              >
                {b.label}
              </a>
            ) : (
              <span key={b.label} className="ws-badge ws-port" title={b.title}>
                {b.label}
              </span>
            ),
          )}
          {dirty && (
            <span className="ws-badge ws-marker ws-dirty" title={dirtyTitle(reasonList)}>
              {dirty}
            </span>
          )}
          {text && (
            <span className="ws-badge ws-marker" data-unknown={reasons.includes("unknown") ? "1" : undefined}>
              {text}
            </span>
          )}
          {checking && (
            <>
              <span className="skel-bar ws-skel" aria-hidden="true" />
              <span className="sr-only">Checking status</span>
            </>
          )}
          {clearTag}
        </div>
      )}
        </div>
      )}
      {/* Why the card matched, when its title does not say so (D1608): the
          conversation's best message, or a field it does not print. */}
      <SearchSnippet task={task} title={task.title || ""} className="ws-why" also={WS_PRINTS} more={[preview, ask]} />
    </li>
  );
}

export function TaskWorkspace({
  tasks: tasksIn,
  resetKey = "",
  allTasks,
  emptyLabel,
  onReload,
  onNewTask,
  onOpenDraft,
  home = "",
}: {
  home?: string;
  /** Changes when the page's filters or search do: the selection empties. */
  resetKey?: string;
  /** The page's filtered set (Search and Project still narrow it). */
  tasks: Task[];
  /** Every task, archived included: the palette's corpus. */
  allTasks: Task[];
  emptyLabel: React.ReactNode;
  onReload: () => void;
  onNewTask: () => void;
  /** A draft row's press: reopens the New task form it was saved from (the
   *  Board's and the List's `onOpenDraft`). */
  onOpenDraft?: (task: Task) => void;
}) {
  const peekedKey = usePeekedKey();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(readCollapsed);
  // WHILE THE PAGE SEARCHES, EVERY GROUP HOLDING A MATCH IS OPEN (D1608): a
  // folded "Archived" hid most of a search's answers. The reader's folds in
  // the meantime live here, never in the stored ones, for THIS query (D1646: a new
  // query opens everything again), so clearing the search brings their own
  // layout back exactly.
  const pageQuery = useSearchQuery();
  const pageSearch = pageQuery.tokens.length > 0;
  const pageKey = queryKey(pageQuery);
  const transcripts = useContext(TranscriptContext);
  const [searchFoldsAt, setSearchFoldsAt] = useState<{ query: string; folds: Readonly<Record<string, boolean>> }>(
    () => ({ query: "", folds: {} }),
  );
  const searchFolds = searchFoldsAt.query === pageKey ? searchFoldsAt.folds : NO_FOLDS;
  // Dropped at every query change, clearing included (review, #2924): the
  // same query typed again opens every group again.
  useEffect(() => {
    setSearchFoldsAt((cur) => (cur.query === pageKey && Object.keys(cur.folds).length === 0
      ? cur
      : { query: pageKey, folds: NO_FOLDS }));
  }, [pageKey]);
  const pageKeyRef = useRef(pageKey);
  pageKeyRef.current = pageKey;
  const setSearchFolds = useCallback((edit: (f: Readonly<Record<string, boolean>>) => Record<string, boolean>) => {
    setSearchFoldsAt((cur) => {
      const q = pageKeyRef.current;
      return { query: q, folds: edit(cur.query === q ? cur.folds : NO_FOLDS) };
    });
  }, []);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [undo, setUndo] = useState<{ key: string; text: string } | null>(null);
  const undoTimer = useRef<number | null>(null);
  // Pinned task keys (the `pinned_tasks` pref). `pinsRef` is the current list
  // (what a write sends); state mirrors it for rendering. `loaded` says the
  // stored list has been read: a toggle before that reads it first, so a failed
  // load never makes a one-item PUT that wipes the stored pins.
  const [pinnedKeys, setPinnedKeys] = useState<readonly string[]>([]);
  const pinsRef = useRef<string[]>([]);
  const pinsLoaded = useRef(false);
  const archivedKnown = useRef<ReadonlySet<string>>(new Set());
  archivedKnown.current = useMemo(
    () => new Set(allTasks.filter((t) => t.status === "archived").map((t) => t.key)),
    [allTasks],
  );
  const dropPinsRef = useRef<(keys: readonly string[]) => void>(() => undefined);
  const setPins = useCallback((next: string[]): void => {
    pinsRef.current = next;
    setPinnedKeys(next);
  }, []);
  // A change of this Workspace's own: kept here and told to the others
  // (module header). What another tells is adopted as the stored list — it
  // had read that list before it could write.
  const pinSelf = useRef({});
  const sharePins = useCallback(
    (next: string[]): void => {
      setPins(next);
      tellPins(next, pinSelf.current);
    },
    [setPins],
  );
  useEffect(() => {
    const ear = (pins: string[], from: object) => {
      if (from === pinSelf.current) return;
      pinsLoaded.current = true;
      setPins(pins);
    };
    pinEars.add(ear);
    return () => {
      pinEars.delete(ear);
    };
  }, [setPins]);
  const readPins = useCallback(async (fresh: boolean): Promise<void> => {
    if (fresh) dropSharedPrefsRead();
    const p = await getPrefsShared();
    if (pinsLoaded.current) return;
    pinsLoaded.current = true;
    if (Array.isArray(p.pinned_tasks)) setPins([...p.pinned_tasks]);
  }, [setPins]);
  useEffect(() => {
    let alive = true;
    void getPrefsShared()
      .then((p) => {
        if (!alive || pinsLoaded.current) return;
        pinsLoaded.current = true;
        if (Array.isArray(p.pinned_tasks)) setPins([...p.pinned_tasks]);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [setPins]);
  const pinnedSet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);

  const { tasks, selection, archiveSelected, node: bulkNode, bulk } = useBulkArchive({
    tasks: tasksIn,
    selectable: selectableTask,
    resetKey,
    onReload,
    onArchived: (keys) => dropPinsRef.current(keys),
  });
  const base = useMemo(() => workspaceTasks(tasks).filter((t) => !hidden.has(t.key)), [tasks, hidden]);
  const keys = useMemo(() => base.filter((t) => t.status !== "archived").map((t) => t.key), [base]);
  const { holds, covered, failed } = useRowHolds(keys);
  const prKeys = useMemo(
    () => base.flatMap((t) => prRefsOf(t).filter((r) => r.repo).map(prKey)),
    [base],
  );
  const prStatesRaw = usePrStatuses(prKeys);
  // A new object every call: keep the identity until a status itself changes, so
  // factsFor and the grouping do not recompute on every render.
  // String() keeps "not asked yet" (undefined) apart from "no answer" (null).
  const prSig = prKeys.map((k) => `${k}=${String(prStatesRaw[k])}`).join("\n");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const prStates = useMemo(() => prStatesRaw, [prSig]);
  const factsFor = useCallback(
    (t: Task): WorkspaceFacts => ({ holds, holdsReady: covered.has(t.key), holdsFailed: failed.has(t.key), prStates }),
    [holds, covered, failed, prStates],
  );
  // Grouped by state; the flat list below is what j/k/n walk, so the keyboard
  // order is the order on screen. Hidden (just-closed) rows never count.
  const groups = useMemo(() => groupTasks(base, factsFor, Date.now() / 1000, pinnedSet), [base, factsFor, pinnedSet]);
  // Only the cards on screen: a folded group has none, a capped one its first 8.
  // j/k/n walk this list, so they never land on a card that is not drawn.
  const shownGroups = useMemo(
    () =>
      groups.map((g) => {
        const { shown, more } = visibleGroupTasks(g.tasks, expanded.has(g.key));
        const folded = pageSearch ? !!searchFolds[g.key] : groupCollapsed(g.key, collapsed);
        return { ...g, folded, shown: folded ? [] : shown, more: folded ? 0 : more };
      }),
    [groups, expanded, collapsed, pageSearch, searchFolds],
  );
  const rows = useMemo(() => shownGroups.flatMap((g) => g.shown), [shownGroups]);
  const ports = useRowPorts(useMemo(() => rows.map((t) => t.key), [rows]));
  const now = useNow();
  const showProject = useMemo(() => spansProjects(rows), [rows]);

  // What the key handler reads, kept current without re-binding it.
  const live = useRef({ rows, groups, collapsed, selected, peekedKey, searching, selection, archiveSelected, pageSearch });
  live.current = { rows, groups, collapsed, selected, peekedKey, searching, selection, archiveSelected, pageSearch };

  // Writes run one at a time (across every Workspace — module header) and
  // each sends the list as it is when it starts, so the last PUT always
  // carries every toggle. Keys of tasks known to be archived are pruned from
  // every write (an archived card has no pin button).
  const writePins = useCallback(
    (onFail?: () => void): void => {
      pinQueue = pinQueue.then(async () => {
        const kept = pinsRef.current.filter((k) => !archivedKnown.current.has(k));
        if (kept.length !== pinsRef.current.length) sharePins(kept);
        try {
          await putPinnedTasks([...pinsRef.current]);
        } catch (e) {
          onFail?.();
          notify({ title: (e as Error).message || "Could not update the pin", tone: "error" });
        }
      });
    },
    [sharePins],
  );
  const applyToggle = useCallback(
    (key: string): void => {
      const was = pinsRef.current.includes(key);
      sharePins(was ? pinsRef.current.filter((k) => k !== key) : [...pinsRef.current, key]);
      // A failure undoes only this key, against whatever the list is by then.
      writePins(() => {
        const has = pinsRef.current.includes(key);
        if (was && !has) sharePins([...pinsRef.current, key]);
        else if (!was && has) sharePins(pinsRef.current.filter((k) => k !== key));
      });
    },
    [sharePins, writePins],
  );
  const togglePin = useCallback(
    (key: string): void => {
      if (pinsLoaded.current) return applyToggle(key);
      readPins(true).then(
        () => applyToggle(key),
        (e: Error) => notify({ title: e.message || "Could not read the pinned tasks", tone: "error" }),
      );
    },
    [applyToggle, readPins],
  );
  /** A task archived from this view loses its pin (nothing else could remove it). */
  const dropPins = useCallback(
    (gone: readonly string[]): void => {
      if (!pinsLoaded.current || !gone.some((k) => pinsRef.current.includes(k))) return;
      sharePins(pinsRef.current.filter((k) => !gone.includes(k)));
      writePins();
    },
    [sharePins, writePins],
  );

  dropPinsRef.current = dropPins;

  const toggleGroup = useCallback((key: WorkspaceGroupKey): void => {
    if (live.current.pageSearch) {
      setSearchFolds((f) => ({ ...f, [key]: !f[key] }));
      return;
    }
    const next = { ...live.current.collapsed, [key]: !groupCollapsed(key, live.current.collapsed) };
    writeCollapsed(next);
    setCollapsed(next);
  }, [setSearchFolds]);

  useEffect(
    () => () => {
      if (undoTimer.current !== null) window.clearTimeout(undoTimer.current);
    },
    [],
  );
  // A close is hidden at once, and forgotten once the data agrees (the task now
  // reads archived, or is gone), so a task that comes back (a reply, an Undo
  // from elsewhere) is not held hidden for ever.
  useEffect(() => {
    setHidden((h) => {
      if (h.size === 0) return h;
      const live = new Set(tasks.filter((t) => t.status !== "archived").map((t) => t.key));
      const keep = [...h].filter((k) => live.has(k));
      return keep.length === h.size ? h : new Set(keep);
    });
  }, [tasks]);

  const open = useCallback((task: Task): void => {
    // A draft has no conversation to open: its press is the form it was saved
    // from, in every view.
    if (isDraftTask(task)) {
      onOpenDraft?.(task);
      return;
    }
    if (!peekOpenable(task)) return;
    // A search result opens on its best match, the words marked (D1608).
    const anchor = searchLanding(transcripts, task.key, pageQuery);
    if (openPeek(task.key, anchor ? { anchor } : undefined)) return;
    const intent = openThreadIntent(task);
    if (intent) navigateUrl(anchor ? `${intent.href}&${MESSAGE_ANCHOR_PARAM}=${encodeURIComponent(anchor)}` : intent.href);
  }, [onOpenDraft, transcripts, pageQuery]);

  const archiveAsk = useArchiveConfirm();
  const doClose = useCallback(
    (task: Task): void => {
      const { rows: now, peekedKey: peeked } = live.current;
      const at = now.findIndex((t) => t.key === task.key);
      const after = now[at + 1] ?? now[at - 1] ?? null;
      setHidden((h) => new Set([...h, task.key]));
      setSelected(after ? after.key : null);
      if (peeked === task.key) closePeek();
      archiveTask(task.key)
        .then((res) => {
          dropPins([task.key]);
          setUndo({ key: task.key, text: closedToastText(`Closed \u201c${task.title}\u201d`, [res.teardown]) });
          if (undoTimer.current !== null) window.clearTimeout(undoTimer.current);
          undoTimer.current = window.setTimeout(() => setUndo(null), UNDO_MS);
          onReload();
        })
        .catch((e: Error) => {
          setHidden((h) => {
            const n = new Set(h);
            n.delete(task.key);
            return n;
          });
          notify({ title: e.message || "Could not close the task", tone: "error" });
        });
    },
    [onReload, dropPins],
  );
  // The `x` key and the ring-slot button both land here: a running task asks first.
  const close = useCallback(
    (task: Task): void => archiveAsk.guard(task, () => doClose(task)),
    [archiveAsk.guard, doClose],
  );

  const reopen = useCallback(
    (key: string, thenOpen: boolean): void => {
      unarchiveTask(key)
        .then(() => {
          setHidden((h) => {
            const n = new Set(h);
            n.delete(key);
            return n;
          });
          setUndo((u) => (u && u.key === key ? null : u));
          onReload();
          if (thenOpen) {
            setSelected(key);
            openPeek(key);
          }
        })
        .catch((e: Error) => notify({ title: e.message || "Could not reopen the task", tone: "error" }));
    },
    [onReload],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;
      // TWO WORKSPACES MAY BE MOUNTED — the page's and the rail's Tasks card's
      // (owner, 2026-11-07): each answers only the keys typed on its side.
      if (!workspaceOwnsKey(rootRef.current, e.target)) return;
      // Keys inside the PR overflow popover (a portal) are the popover's own:
      // Space/Enter on a link must not select or archive the card behind it.
      if ((e.target as HTMLElement | null)?.closest?.(".task-pr-pop")) return;
      const st = live.current;
      const modal =
        typeof document !== "undefined" &&
        document.querySelector("[aria-modal='true'], dialog[open]") !== null;
      const action = workspaceKeyAction(e, {
        typing: isTyping(e.target),
        paletteOpen: st.searching || modal,
      });
      if (!action) return;
      const sel = st.rows.find((t) => t.key === st.selected) ?? null;
      switch (action) {
        case "next":
        case "prev": {
          e.preventDefault();
          const to = moveSelection(st.rows, st.selected, action === "next" ? 1 : -1);
          setSelected(to);
          if (to && st.peekedKey !== null) openPeek(to);
          return;
        }
        case "open":
          // A focused button or link keeps its own Enter.
          if (sel && !/^(BUTTON|A)$/.test((e.target as HTMLElement | null)?.tagName ?? "")) {
            e.preventDefault();
            open(sel);
          }
          return;
        case "check":
          // A focused button or link keeps its own space.
          if (sel && selectableTask(sel) && !/^(BUTTON|A)$/.test((e.target as HTMLElement | null)?.tagName ?? "")) {
            e.preventDefault();
            st.selection.toggle(sel.key);
          }
          return;
        case "close":
          if (st.selection.size > 0) {
            e.preventDefault();
            st.archiveSelected();
          } else if (sel && !isDraftTask(sel)) {
            e.preventDefault();
            close(sel);
          }
          return;
        case "pin":
          if (sel && sel.status !== "archived" && !isDraftTask(sel)) {
            e.preventDefault();
            togglePin(sel.key);
          }
          return;
        case "new":
          e.preventDefault();
          onNewTask();
          return;
        case "search":
          e.preventDefault();
          setSearching(true);
          return;
        case "needs": {
          let to = nextNeedingYou(st.rows, st.selected);
          if (!to) {
            // Every drawn card is checked first; a folded or capped group may
            // hold one that is not drawn. A pinned task that needs you lives in
            // "Pinned", which is drawn before "Needs you", so it is checked first.
            for (const key of ["pinned", "needs"] as const) {
              const hit = st.groups.find((x) => x.key === key)?.tasks.find(needsYou);
              if (!hit) continue;
              to = hit.key;
              if (st.pageSearch) setSearchFolds((f) => ({ ...f, [key]: false }));
              else if (groupCollapsed(key, st.collapsed)) {
                const next = { ...st.collapsed, [key]: false };
                writeCollapsed(next);
                setCollapsed(next);
              }
              setExpanded((x) => new Set([...x, key]));
              break;
            }
          }
          if (to) {
            e.preventDefault();
            setSelected(to);
          }
          return;
        }
        case "escape":
          // The peek closes itself on this key first; only a press with no
          // peek up clears the selection.
          if (st.peekedKey === null && st.selected !== null) {
            e.preventDefault();
            setSelected(null);
          }
          return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close, onNewTask, togglePin, setSearchFolds]);

  useEffect(() => {
    if (!selected) return;
    for (const el of Array.from((rootRef.current ?? document).querySelectorAll<HTMLElement>(".ws-card"))) {
      if (el.dataset.key === selected) el.scrollIntoView?.({ block: "nearest" });
    }
  }, [selected]);

  return (
    <div ref={rootRef} className="ws-root" data-workspace>
      <BulkBar count={selection.size} onArchive={archiveSelected} onClear={selection.clear} />
      {groups.length === 0 ? (
        <p className="schedule-tv-empty">{emptyLabel}</p>
      ) : (
        <ul className="ws-list" role="listbox" aria-label="Open tasks">
          {shownGroups.map((g, gi) => {
            const groupKeys = g.tasks.filter(selectableTask).map((t) => t.key);
            return (
            <Fragment key={g.key}>
              <li
                role="presentation"
                className="tasks-group-head ws-group-head"
                data-group={g.key}
                data-first={gi === 0 ? "1" : undefined}
                data-collapsed={g.folded ? "1" : "0"}
                data-selecting={bulk.selection.size > 0 ? "1" : undefined}
              >
                <button type="button" className="tasks-group-toggle ws-group-toggle" aria-expanded={!g.folded} onClick={() => toggleGroup(g.key)}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m9 18 6-6-6-6" />
                  </svg>
                  <span className="tasks-group-name">{g.label}</span>
                  <span className="tasks-group-count">{g.tasks.length}</span>
                </button>
                {groupKeys.length > 0 && (
                  <label className="ws-group-select">
                    <GroupCheck select={bulk} keys={groupKeys} name={g.label} />
                    <span>Select all</span>
                  </label>
                )}
              </li>
              {g.shown.map((t) => {
                // A closed task wears no hold markers: its status word is enough.
                const reasons = t.status === "archived" ? [] : blockingReasons(holdReasons(t, factsFor(t)));
                return (
                  <WorkspaceCard
                    key={t.key}
                    task={t}
                    selected={selected === t.key}
                    peeked={peekedKey === t.key}
                    ports={ports[t.key] ?? []}
                    reasons={reasons}
                    holdRows={holds[t.key] ?? []}
                    group={g.key}
                    states={prStates}
                    showProject={showProject}
                    home={home}
                    now={now}
                    onSelect={() => setSelected(t.key)}
                    onOpen={() => open(t)}
                    onFile={(f) => (f.kind === "archive" ? close(t) : reopen(t.key, false))}
                    pinned={pinnedSet.has(t.key)}
                    onPin={() => togglePin(t.key)}
                    bulk={bulk}
                  />
                );
              })}
              {g.more > 0 && (
                <li role="presentation" className="ws-more-row">
                  <button
                    type="button"
                    className="schedule-tv-more ws-more"
                    onClick={() => setExpanded((x) => new Set([...x, g.key]))}
                  >
                    Show {g.more} more
                  </button>
                </li>
              )}
            </Fragment>
            );
          })}
        </ul>
      )}
      {undo && (
        <div className="ws-undo" role="status">
          <span className="ws-undo-text">{undo.text}</span>
          <button type="button" className="ws-undo-btn" onClick={() => reopen(undo.key, false)}>
            Undo
          </button>
        </div>
      )}
      {bulkNode}
      {archiveAsk.node}
      {searching && (
        <WorkspaceSearch
          tasks={allTasks}
          onClose={() => setSearching(false)}
          onPick={(t) => {
            setSearching(false);
            if (t.status === "archived") reopen(t.key, true);
            else {
              setSelected(t.key);
              open(t);
            }
          }}
        />
      )}
    </div>
  );
}
