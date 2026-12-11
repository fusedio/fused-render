// Tasks page — every task on this machine, in one place, three ways.
//
// A TASK IS A CLAUDE SESSION. Same thing, one name. A task owns a THREAD, and
// the thread's MESSAGES are every prompt sent into it — typed in a chat, typed
// in the template's chat, or fired by the scheduler. The three sources differ
// only in how the message arrived; the thread does not care. That is the whole
// model, and it is why this page no longer merges two feeds client-side the way
// it used to: `GET /api/tasks` returns the merge, already titled, already
// counted, already ordered. See
// SPEC.md's SCH section and DECISIONS.md D322.
//
// List and Board show tasks. So does the Calendar — the chip IS a task, not a
// message. What the time axis adds is placement, not a different unit: one chip
// per task per day, anchored at that task's earliest message that day, the rest
// nested behind a `+N`. All three views therefore answer the same question with
// the same noun, which is the point.
//
// Their markup lives in shell/ScheduleTaskViews.tsx (List and Board) and
// shell/ScheduleCalendar.tsx; this file owns the page: the poll, the toggle,
// the filters, the modal.
//
// Scheduling happens in two places, deliberately: the chat composer's Send now
// pill (apps/claude's composer) when a chat is already open — it knows
// the folder and holds the message — and this page's New task modal when the
// starting point is the calendar ("what should run Monday 9am?"), where no chat
// exists yet to borrow from. A calendar slot click opens the modal with that
// time filled in.
//
// The composer also has a THIRD affordance that lands here: its Schedule button
// links to `/tasks?new=1&target=…`, for the case the pill cannot serve — a
// task that wants a title, a description or a repeat rule. It is a handoff, not
// a second form: the chat sends the folder it is bound to and nothing else, and
// the effect below opens the modal on it.
//
// Backend: fused_render/schedule.py (the store and the loop that fires it),
// fused_render/tasks_store.py + server/routers/tasks.py (task identity, titles,
// unread), server/routers/schedule.py (this page's calls). The app does the
// sending itself rather than handing the job to cron, so a scheduled turn runs
// with the same environment, credentials and file-access consent as one the
// user typed — see that module's docstring for why that matters more than it
// sounds.
//
// The honest cost of that choice is the one thing this page must never hide:
// **nothing fires while the app is closed.** Work that came due meanwhile is
// not lost — it QUEUES and runs when the app next opens. The queue lives in the
// dock, bottom right, which shows what is running and what is past due and
// waiting, and is where either can be cancelled before it goes. It deliberately
// does NOT show work scheduled for later: "queued" means about to run, and a
// list that also held next Tuesday would answer a different question.
//
// Section layout and per-action busy/error state follow shell/Mounts.tsx.
import { openPlusDoor } from "@shell/claude-rail/plus-card-store";
import {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  getConfig,
  getPrefsShared,
  getSchedule,
  getScheduleQueue,
  putTasksViewTabs,
} from "@platform/lib/api";
import { getUiLayout, patchUiLayout } from "@platform/lib/ui-layout";
import type {
  ScheduledMessage,
  ScheduleResult,
  Task,
} from "@platform/lib/api";
import { useRefreshOnReturn } from "@platform/lib/hooks";
import { draftChatUrl } from "@apps/claude";
import { announceSearchCleared } from "@platform/lib/msg-anchor";
import {
  chatKeySession,
  fetchDrafts,
} from "@platform/lib/drafts";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { SkeletonLines } from "@platform/ui/Skeleton";
import ScheduleCalendar, {
  ICON_CLOCK,
  ICON_FOLDER,
  ICON_PLUS,
  ICON_VIEW_BOARD,
  ICON_VIEW_CALENDAR,
  ICON_VIEW_CARDS,
  ICON_VIEW_LIST,
} from "./ScheduleCalendar";
import NewJobModal, { chatHopSeed, reopenTime, seededDraftForm } from "./NewJobModal";
// Moved beside the card so the canvas rail can open a draft on it the same
// way (apps may import NewJobModal, never this page); re-exported for readers
// who learnt them here.
export { chatHopSeed, reopenTime } from "./NewJobModal";
import type { DraftSeed } from "./NewJobModal";
import {
  EMPTY_FILTERS,
  TaskBoard,
  TaskFilterControls,
  TaskList,
  filterTasks,
  filtersForView,
  projectOptions,
} from "./ScheduleTaskViews";
import type { TaskFilters } from "./ScheduleTaskViews";
import {
  readListing,
  readTasksRows,
  refreshListing,
  subscribeListing,
  TASKS_POKE_EVENT,
  useTasksFeeder,
} from "./tasksPulse";
import {
  DEFAULT_VIEW_TABS,
  TASK_VIEWS,
  VIEW_LABELS,
  normalizeView,
  applyQueueOverrides,
  emptyTasksLabel,
  groupOfView,
  parseViewTabs,
  expireQueueOverrides,
  isChatDraftTask,
  NO_QUEUE_OVERRIDES,
  provisionalTasks,
  skipLine,
  viewFromSearch,
  viewUrl,
  defaultViewFacets,
  parseViewFilters,
  VIEW_FILTERS_KEY,
  readTaskSort,
  writeTaskSort,
} from "./tasks-lib";
import type { QueueOverride, QueueOverrides, TaskSortBy, TaskView, ViewFacets } from "./tasks-lib";
import { TaskCards } from "./TaskCards";
import { TaskWorkspace } from "./TaskWorkspace";
import { TasksSkeleton } from "./TasksSkeleton";
import { missingFolders } from "./useMissingFolders";
import {
  matchRank,
  SearchRankContext,
  TranscriptContext,
  TranscriptStore,
  transcriptPending,
  transcriptTokens,
  useDelayedFlag,
  useTranscriptSearch,
} from "./task-transcript-search";
import { SearchQueryContext } from "./search-highlight";
import { EMPTY_QUERY, parseSearch, queryKey } from "@platform/lib/search-query";
import { useTaskSearchEnabled } from "./task-search-pref";
import { TOOLBAR_MERGE_LEVEL, useToolbarFit } from "./row-fit";
import { TaskPeek, useTaskPeekHost, useTaskPeekLayout } from "./TaskPeek";
import { TaskPeekFrame, useTaskPeekSlot } from "./TaskPeekFrame";
import {
  CardPeekContext,
  openPeek,
  peekSearch,
  readPeekParam,
  registerTabPeekDoor,
  resolvePeekKey,
  type CardPeek,
} from "./task-peek-store";
import { isUnderDir } from "./current-apps-lib";
import { taskChatDoor, taskHref } from "./tasks-lib";
import { dialogCannotOpen, tasksLinkOpen, type TasksFormOpen } from "./tasks-tab-lib";
import { askHostDialog, IN_WS_TAB, refocus, type HostDialog } from "./tasks-tab";
import { navigateUrl } from "@platform/lib/router";
import { openInWorkspace, usePanelChat } from "@platform/lib/workspace-bridge";
import { chatHoldKey } from "./workspace/workspace-lib";

/** The app page's Tasks tab (shell/AppPage.tsx, D488) mounts this SAME page
 *  narrowed to one folder: every task whose project is `project` or sits inside
 *  it. The scope is applied before the toolbar filters, so those still work
 *  within it; nothing else about the page changes — same views, same modal,
 *  same poll. The unscoped `/tasks` route passes nothing. */
export interface TasksScope {
  /** The app folder, canonical forward-slash — the value `Task.project` carries. */
  project: string;
  /** That folder's entry page when it has one, already resolved by the app page
   *  (AppPage asks `getAppEntry` to frame the Overview). PREFILLS a new task's
   *  target and nothing else — never the filter, which stays on `project` so
   *  the tab keeps listing every task in the folder. */
  entry?: string | null;
  /** No host frame around this page (`/tasks?project=…`, the framed Tasks view
   *  an app page embeds): draw the peek's own frame as unscoped `/tasks` does,
   *  instead of waiting for a slot nobody provides. AppPage leaves it unset. */
  ownFrame?: boolean;
}

// How often the page re-reads the SCHEDULE and the QUEUE. A `pending` message
// becomes `sent` on the server's own tick (30s), so anything much slower than
// this shows a message as still-waiting for a while after it went out.
//
// The TASKS feed is no longer on this clock: it moved to the shared listing feed
// (`tasksPulse.subscribeListing`), whose floor refresh is this same 20s — one
// `/api/tasks` for the document rather than one per surface that wants the rows.
const POLL_MS = 20000;

// Which view is up, remembered across visits — a person who plans on the
// calendar plans on the calendar every time. List is the default now (Akshil,
// 2026-08-17): the page's first question turned out to be "what is running",
// not "when", and the calendar is the drill-down for the scheduled subset.
//
// SECOND to the URL, since 2026-08-18. `?view=` (tasks-lib.viewFromSearch) is
// what a link carries and therefore what wins; the remembered view is the
// fallback for a bare `/tasks`, which is how the page is opened from the
// sidebar. Both are kept in step, so switching the view in one tab still greets
// the next visit the same way.
//
// Remembered in the layout document's `tasks.view` (platform/lib/ui-layout.ts,
// D1386). It was the localStorage key `fused-render:scheduled-view` until the
// desktop app's port walk (a new origin, so empty storage, on most relaunches)
// was found resetting it; ui-layout.ts imports that key once.
//
// Shared with the app page's Tasks tab (AppPage.tsx, D488), which mounts this
// same component scoped to one folder: picking Board there is remembered here
// too. One page, one memory — a per-app key would make the same control forget
// on every other app.

// THE SWITCHER'S TABS are a PREFERENCE, prefs.py `tasks_view_tabs` (D1386),
// not layout: which views a reader keeps a click away is a choice about how
// they work, and Preferences-shaped. Read through `getPrefsShared` on every
// mount (another window may have edited the row), with the last answer kept
// here so a remount paints the reader's row rather than flashing the defaults
// while the read is out.
let knownViewTabs: TaskView[] | null = null;

/** import-only (D1386) — where the switcher's chosen tabs USED to live (a JSON
 *  array of view names, per browser), until the desktop app's port walk was
 *  found handing most relaunches a new origin with empty storage. Read once by
 *  `readViewTabs`, pushed to prefs, removed. Here rather than in tasks-lib so
 *  the literal sits beside its `removeItem` (tests/test_browser_storage_allowlist.py). */
const VIEW_TABS_KEY = "fused-render:scheduled-view-tabs";

// ONE WRITER AT A TIME for the tab row. `/api/prefs` serialises its own
// read-modify-write but takes whatever value arrives last, and two writes can
// be in flight here: the one-shot import above and an edit the reader saves
// before that import's PUT has landed. Unqueued, the older imported row could
// land AFTER the edit and overwrite it. Every write goes through this chain, so
// the edit is always persisted last; a failed link never blocks the next.
let viewTabsWrite: Promise<void> = Promise.resolve();
// Set the moment the reader saves a row in this document. `readViewTabs` checks
// it AFTER its prefs GET: an edit queued while that GET was out would otherwise
// be followed by the import's PUT, which lands last and then removes the old
// key — the server keeping the imported row with no retry left for the edit.
// Once the reader has spoken, the old row is only ever removed, never pushed.
let viewTabsEditedHere = false;
function enqueueViewTabsWrite(tabs: TaskView[]): Promise<void> {
  const write = viewTabsWrite.then(() => putTasksViewTabs(tabs).then(() => undefined));
  viewTabsWrite = write.catch(() => {});
  return write;
}

/**
 * The tabs, from prefs — and, once, the old per-browser localStorage row
 * (`VIEW_TABS_KEY`): pushed to prefs when prefs have none yet, then removed
 * either way. Only an EMPTY preference is filled, the same rule ui-layout.ts
 * applies to its imports: a second origin (yesterday's port) still holding an
 * old row must not overwrite the one the reader has saved since. A failed push
 * keeps the old key for the next visit.
 */
async function readViewTabs(): Promise<TaskView[]> {
  let legacy: string | null = null;
  try {
    legacy = localStorage.getItem(VIEW_TABS_KEY);
  } catch {
    legacy = null; // blocked storage: nothing to import
  }
  const stored = (await getPrefsShared()).tasks_view_tabs;
  if (legacy === null) return parseViewTabs(stored);
  if (!stored?.length && !viewTabsEditedHere) {
    // The old row shows at once (the other D1386 importers apply the local
    // value first too); the push is not awaited, so a failed PUT cannot cost
    // this visit its tabs — the key stays and the next visit re-decides.
    const tabs = parseViewTabs(legacy);
    void enqueueViewTabsWrite(tabs).then(
      () => {
        try {
          localStorage.removeItem(VIEW_TABS_KEY);
        } catch {
          // unreachable in practice: the read above succeeded
        }
      },
      () => {},
    );
    return tabs;
  }
  try {
    localStorage.removeItem(VIEW_TABS_KEY);
  } catch {
    // as above
  }
  return parseViewTabs(stored);
}

// The switcher's glyphs, one per view — the four the page always had
// (ScheduleCalendar) and the three grouped lists' (lucide `clock`, `folder`,
// `git-pull-request`), at the same 14px.
const svg = (paths: React.ReactNode) => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
       strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {paths}
  </svg>
);
const ICON_PR = svg(
  <><circle cx="18" cy="18" r="3" /><circle cx="6" cy="6" r="3" />
    <path d="M13 6h3a2 2 0 0 1 2 2v7" /><line x1="6" y1="9" x2="6" y2="21" /></>,
);
// lucide `settings` (the cog): the tab editor's door, beside the switcher.
// Hover-only (Akshil, 2026-10-16) — schedule.css fades it in with the toolbar.
const ICON_TUNE = svg(
  <><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
    <circle cx="12" cy="12" r="3" /></>,
);
const ICON_VIEW_WORKSPACE = svg(
  <><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18" /><path d="M8 14h8" /><path d="M8 17.5h5" /></>,
);
const ICON_X = svg(<><path d="M18 6 6 18" /><path d="m6 6 12 12" /></>);
// lucide `arrow-up-down`: the tab editor's Sort menu (Akshil, 2026-11-02).
const ICON_SORT = svg(
  <><path d="m21 16-4 4-4-4" /><path d="M17 20V4" /><path d="m3 8 4-4 4 4" /><path d="M7 4v16" /></>,
);
const ICON_CHECK = svg(<path d="M20 6 9 17l-5-5" />);
const SORT_OPTIONS: ReadonlyArray<readonly [TaskSortBy, string]> = [["changed", "Last change"], ["created", "Created"]];
const VIEW_ICONS: Record<TaskView, React.ReactNode> = {
  list: ICON_VIEW_LIST,
  board: ICON_VIEW_BOARD,
  cards: ICON_VIEW_CARDS,
  calendar: ICON_VIEW_CALENDAR,
  detailed: ICON_VIEW_WORKSPACE,
  time: ICON_CLOCK,
  project: ICON_FOLDER,
  pr: ICON_PR,
};
/** What the `+` menu says a grouped view does, under its name. */
const VIEW_HINTS: Partial<Record<TaskView, string>> = {
  time: "List grouped by when it last moved",
  project: "List grouped by folder",
  pr: "List grouped by pull request",
};

/** The toolbar's `…` (Unit 7). Hidden by the stylesheet until the fit ladder
 *  folds the cog; its one item is "Edit views". */
function ToolbarOverflow({ onEditViews }: { onEditViews: () => void }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  return (
    <div className="schedule-view-more" ref={wrap}>
      <button
        type="button"
        className="btn btn-secondary schedule-view-more-btn"
        title="More"
        aria-label="More"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setPos({ top: r.bottom + 4, left: r.left });
          setOpen((v) => !v);
        }}
      >
        …
      </button>
      {open && (
        <div className="schedule-tv-pop tasks-pop" role="menu" aria-label="More"
             style={{ position: "fixed", top: pos.top, left: pos.left, right: "auto", bottom: "auto" }}>
          <button
            type="button"
            role="menuitem"
            className="schedule-tv-pop-item"
            onClick={() => {
              setOpen(false);
              onEditViews();
            }}
          >
            <span>Edit views</span>
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * THE TAB EDITOR (Akshil, 2026-10-16): the switcher's row, taken over. Every
 * current tab as a chip with its own remove, a `+` that offers every view not
 * yet on the row (the three grouped lists, and any of the four a person took
 * off), and Cancel / Done right after the +. Edits land in `tabs` (the page's
 * draft) and only Done writes them anywhere.
 */
function ViewTabsEditor({ tabs, active, onPick, onChange, onCancel, onDone, sortBy, onSortBy }: {
  tabs: TaskView[];
  /** The view the page is showing — a chip's press previews its view below
   *  (Akshil, 2026-10-16), so the row keeps saying which one is up. */
  active: TaskView;
  onPick: (view: TaskView) => void;
  onChange: (tabs: TaskView[]) => void;
  onCancel: () => void;
  onDone: () => void;
  /** The page's "Sort by". Unlike the tabs it applies at once and is not
   *  staged behind Done: Cancel does not revert it. */
  sortBy: TaskSortBy;
  onSortBy: (v: TaskSortBy) => void;
}) {
  const [adding, setAdding] = useState(false);
  const available = TASK_VIEWS.filter((v) => !tabs.includes(v));
  const addRef = useRef<HTMLDivElement>(null);
  // SORT AS A MENU (Akshil, 2026-11-02): an icon button beside the + with the
  // two orders in a dropdown, not a labelled segmented control — the label and
  // second pill row read as a stray form field in a strip of chips.
  const [sorting, setSorting] = useState(false);
  const sortRef = useRef<HTMLDivElement>(null);
  const sortBtnRef = useRef<HTMLButtonElement>(null);
  // Closing from inside the menu (a pick, or Escape on an item) unmounts the
  // focused item; focus goes back to the button, not the body, so Tab carries
  // on from the strip (CodeRabbit, #2055).
  const closeSort = () => {
    setSorting(false);
    sortBtnRef.current?.focus();
  };
  const sortLabel = SORT_OPTIONS.find(([v]) => v === sortBy)?.[1] ?? "";
  const stripRef = useRef<HTMLDivElement>(null);
  // DRAG TO REORDER (Akshil, 2026-10-16): native HTML5 drag on the chips. The
  // chip being carried and the one under the pointer; the drop splices the
  // first in at the second's place.
  const [dragging, setDragging] = useState<TaskView | null>(null);
  const [over, setOver] = useState<TaskView | null>(null);
  const dropOn = (target: TaskView) => {
    if (!dragging || dragging === target) return;
    // Lands on the TARGET's slot either way: carried rightward it goes after
    // the target, leftward before it — removing first and inserting before the
    // target made a move right onto the next chip a no-op and the last slot
    // unreachable (Bugbot, #1704).
    const to = tabs.indexOf(target);
    const next = tabs.filter((t) => t !== dragging);
    next.splice(to, 0, dragging);
    onChange(next);
  };
  // KEYBOARD REORDER (CodeRabbit, #1704; Akshil chose shortcut over visible
  // move buttons, 2026-10-16): Alt+←/→ on a focused chip moves it one slot,
  // clamped at the ends, and focus follows the chip to its new place.
  const nudge = (view: TaskView, by: -1 | 1) => {
    const from = tabs.indexOf(view);
    const to = Math.min(tabs.length - 1, Math.max(0, from + by));
    if (from < 0 || to === from) return;
    const next = tabs.filter((t) => t !== view);
    next.splice(to, 0, view);
    onChange(next);
    requestAnimationFrame(() => {
      stripRef.current
        ?.querySelector<HTMLElement>(`.schedule-view-chip[data-view="${view}"] .schedule-view-chip-pick`)
        ?.focus();
    });
  };
  // Focus lands on the first chip when the strip opens: the cog that opened it
  // is gone from the page, and focus falling to the body meant Tab restarted
  // from the top of the document.
  useEffect(() => {
    stripRef.current?.querySelector<HTMLElement>(".schedule-view-chip-pick")?.focus();
  }, []);
  // The + menu closes on a press anywhere outside it — pointerdown, not blur:
  // WebKit does not focus a button on click, so a blur-based close fired on the
  // mousedown and unmounted the item before its click could land.
  useEffect(() => {
    if (!adding && !sorting) return;
    const onDown = (e: PointerEvent) => {
      if (!addRef.current?.contains(e.target as Node)) setAdding(false);
      if (!sortRef.current?.contains(e.target as Node)) setSorting(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [adding, sorting]);
  // Escape = Cancel (or close the + menu first), wherever focus is: a removed
  // chip takes the focus with it, so a listener on the strip alone missed the
  // key right after the most natural edit.
  // …but not from an editor put away with the rail's Tasks card, or under
  // its chat: that editor is inert, which a window listener cannot see, and
  // the key is someone else's then — the page's own menu's, say (CodeRabbit,
  // 2026-11-08: a closed card's editor cancelling its draft and eating the
  // Escape meant for the More menu).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (stripRef.current?.closest("[inert]")) return;
      e.stopPropagation();
      if (adding) setAdding(false);
      else if (sorting) closeSort();
      else onCancel();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [adding, sorting, onCancel]);
  return (
    <div className="schedule-view-editor" role="group" aria-label="Edit views" ref={stripRef}>
      <div className="schedule-view-editor-tabs">
        {tabs.map((v) => (
          <span
            key={v}
            className={
              "schedule-view-chip"
              + (active === v ? " is-active" : "")
              + (dragging === v ? " is-dragging" : "")
              + (over === v && dragging !== v ? " is-over" : "")
            }
            data-view={v}
            draggable
            title="Drag or Alt+←/→ to reorder"
            onDragStart={(e) => {
              setDragging(v);
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", v);
            }}
            onDragEnd={() => {
              setDragging(null);
              setOver(null);
            }}
            onDragOver={(e) => {
              if (!dragging) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (over !== v) setOver(v);
            }}
            onDragLeave={() => {
              if (over === v) setOver(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              dropOn(v);
              setDragging(null);
              setOver(null);
            }}
          >
            {/* The chip's face is a press: it shows that view below while the
                row is being edited, and Done keeps whatever is up. */}
            <button
              type="button"
              className="schedule-view-chip-pick"
              aria-pressed={active === v}
              title={`Show ${VIEW_LABELS[v]}`}
              aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
              onClick={() => onPick(v)}
              onKeyDown={(e) => {
                if (!e.altKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
                e.preventDefault();
                nudge(v, e.key === "ArrowLeft" ? -1 : 1);
              }}
            >
              {VIEW_ICONS[v]}
              <span className="schedule-view-chip-lbl">{VIEW_LABELS[v]}</span>
            </button>
            <button
              type="button"
              className="schedule-view-chip-x"
              aria-label={`Remove ${VIEW_LABELS[v]}`}
              title={tabs.length <= 1 ? "Keep at least one view" : "Remove"}
              disabled={tabs.length <= 1}
              onClick={(e) => {
                // Hand focus to the next chip before this one unmounts.
                const chip = e.currentTarget.closest(".schedule-view-chip");
                const next = (chip?.nextElementSibling ?? chip?.previousElementSibling) as HTMLElement | null;
                next?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
                onChange(tabs.filter((t) => t !== v));
              }}
            >
              {ICON_X}
            </button>
          </span>
        ))}
        <div className="schedule-view-add" ref={addRef}>
          <button
            type="button"
            className="btn btn-secondary schedule-view-add-btn"
            aria-label="Add view"
            aria-expanded={adding}
            disabled={!available.length}
            title={available.length ? "Add view" : "Every view is on the row"}
            onClick={() => {
              setSorting(false);
              setAdding((a) => !a);
            }}
          >
            {ICON_PLUS}
          </button>
          {adding && available.length > 0 && (
            // `data-hint-stop`: the menu hangs over the task list, and the
            // hint layer pierces to whatever row title sits under the pointer
            // (platform/lib/hints.ts hintAt) unless told this surface owns it.
            <div className="schedule-view-add-menu" role="group" aria-label="Add view" data-hint-stop>
              {available.map((v) => (
                <button
                  key={v}
                  type="button"
                  className="schedule-view-add-item"
                  data-view={v}
                  onClick={() => {
                    onChange([...tabs, v]);
                    setAdding(false);
                  }}
                >
                  {VIEW_ICONS[v]}
                  <span className="schedule-view-add-name">{VIEW_LABELS[v]}</span>
                  {VIEW_HINTS[v] && <span className="schedule-view-add-hint">{VIEW_HINTS[v]}</span>}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="schedule-view-add schedule-view-sort" ref={sortRef}>
          <button
            type="button"
            className="btn btn-secondary schedule-view-add-btn"
            aria-label={`Sort by: ${sortLabel}`}
            aria-haspopup="menu"
            aria-expanded={sorting}
            title={`Sort by: ${sortLabel}`}
            ref={sortBtnRef}
            // One menu open at a time: a keyboard press never reaches the
            // pointerdown close, so opening one shuts the other here.
            onClick={() => {
              setAdding(false);
              setSorting((o) => !o);
            }}
          >
            {ICON_SORT}
          </button>
          {sorting && (
            <div className="schedule-view-add-menu schedule-view-sort-menu" role="menu" aria-label="Sort by" data-hint-stop>
              <div className="schedule-view-menu-head" aria-hidden="true">Sort by</div>
              {SORT_OPTIONS.map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  role="menuitemradio"
                  aria-checked={sortBy === v}
                  className="schedule-view-add-item"
                  data-sort={v}
                  onClick={() => {
                    onSortBy(v);
                    closeSort();
                  }}
                >
                  <span className="schedule-view-add-name">{label}</span>
                  {sortBy === v && <span className="schedule-view-sort-check">{ICON_CHECK}</span>}
                </button>
              ))}
            </div>
          )}
        </div>
        {/* Right after the +, not at the far end (Akshil, 2026-10-19): the
            three controls that finish the edit sit together. */}
        <div className="schedule-view-editor-end">
          <button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={onDone}>Done</button>
        </div>
      </div>
    </div>
  );
}

// How far ahead a deep link's prefilled time lands. The form's own default is
// +1h, which is a planning answer; a link says "I want to set this up now", so
// the time it opens on should be near-now and only then adjusted. Two minutes
// rather than one because the when-field is minute-precision, and a value
// inside the CURRENT minute opens the form on a time already behind the clock.
const NEW_LINK_LEAD_MS = 120_000;

/**
 * WHAT A DEEP LINK HANDED THIS ONE OPENING — the chat composer's Schedule
 * button, and nothing else on the page.
 *
 * ONE OBJECT, SEEDED BY `openForm`, because the bug was that it used to be six
 * loose `useState`s cleared one at a time in the modal's `onClose` — and
 * `attachments` was never on that list (Akshil, 2026-09-12). A composer hop
 * carrying an image therefore left the chips standing in page state, and the
 * NEXT "+ New task" — and every one after it, for the life of the page — opened
 * holding a picture from a chat the reader had walked away from. A
 * clear-on-close is a list somebody has to keep in step with the fields; a
 * seed-on-open cannot fall out of step, because there is no second place that
 * says what a hop is made of.
 */
interface ChatHop {
  /** The chat record this card is EDITING — a session id, or `new:<file>`.
   *  `""` for every opening that did not come out of a chat. */
  key: string;
  /** Where "Back to chat" lands, verbatim from the hop's `?from=`. */
  from: string;
}

/** The opening that came from nowhere: every way into the form but the hop.
 *  A module constant so `openForm`'s default argument is one stable value. */
const NO_HOP: ChatHop = { key: "", from: "" };

/** A seeded page's own state (Scheduled `seed`): the folders it was opened
 *  on (`key`, newline-joined), the tab it shows and each tab's facets as
 *  changed under it. In memory only. */
interface SeedView {
  key: string;
  view: TaskView;
  facets: Partial<Record<TaskView, ViewFacets>>;
  /** The search and the Draft chip typed under the seed: its own too, so
   *  the page the reader left is untouched when the seed goes. */
  shared: TaskFilters;
}

/** THE PAGE AS THE WORKSPACE HOST'S DIALOG (SPEC §56 WS-49): one opening
 *  of the form, asked for by the Tasks page in a tab (`TasksFormOpen`);
 *  whether that page is planning (on the calendar); and what the host hears
 *  back — the form saved something, the form went. */
export interface ScheduledDialog {
  open: TasksFormOpen;
  planning: boolean;
  onChanged: () => void;
  onClosed: () => void;
}

/** THE TASKS PAGE IN THE RAIL'S CARD (owner, 2026-11-07; shell/claude-rail
 *  TasksPeek, `inCard`): the same page, less what belongs to a page — no
 *  "Tasks" heading (the card's head says it), no side peek of its own (a press
 *  opens the chat in the card: task-peek-store `CardPeekContext`), and no URL
 *  read or written (the view is the remembered one; `?edit=`, `?new=1` and
 *  `?draft=` are the page's to spend). The toolbar's fit ladder is always on:
 *  the card is window A's width.
 *
 *  IN A WORKSPACE TAB (SPEC §56 WS-49; owner, 2026-12-01) the page is the
 *  Tasks tab: no side peek of its own — a task's press opens its chat in the
 *  window's right panel (task-peek-store `registerTabPeekDoor`), and the row
 *  whose chat the panel shows is the selected one — and its New task form,
 *  in every opening, is drawn by the host over the whole window (`dialog`,
 *  below, is that host's copy of this page). */
export default function Scheduled({
  scope,
  inCard = false,
  seed = null,
  dialog = null,
}: {
  scope?: TasksScope;
  inCard?: boolean;
  /** OPENED ON THE PROJECT VIEW, FILTERED TO THESE FOLDERS — FOR NOW (owner,
   *  2026-11-30; a workspace rail's count item, tasks-peek-store
   *  `TasksSeed`): the card or the seeded Tasks tab (`/tasks?seed=…`) shows
   *  that view while the seed stands, and NOTHING of it is saved — not the
   *  view, not the filter. A change made under it (another view, another
   *  filter) is the seed's own and goes with it; with the seed gone the page
   *  is as the reader left it. */
  seed?: { projects: readonly string[] } | null;
  /** THE HOST'S DIALOG MODE (`ScheduledDialog`): nothing but the form, opened
   *  once on mount the way `dialog.open` says, through this page's own
   *  doors. No URL read or written, no peek. */
  dialog?: ScheduledDialog | null;
} = {}) {
  // THE TASKS TAB (header): a Tasks page in a workspace tab's document — not
  // the rail's card, not the host's dialog copy.
  const wsTab = IN_WS_TAB && !inCard && !dialog;
  // The page's own URL is its to read and spend everywhere but the card and
  // the host's dialog copy (whose document's URL is another page's).
  const ownsUrl = !inCard && !dialog;
  // THIS PAGE IS THE POLLER while it is open. The sidebar's Tasks entry reads the
  // same rows (shell/tasksPulse) and would otherwise run a timer of its own
  // alongside this one — two calls to /api/tasks for one answer, at two
  // cadences. Holding a feeder for the page's lifetime says "take my answers,
  // make no calls", so the shared store stands down until this unmounts.
  useTasksFeeder();
  const [state, setState] = useState<ScheduleResult | null>(null);
  // NOT `[]`, because this page remounts on every navigation and /api/tasks is
  // 2.9s on the first call of a server process — so a bare `[]` meant List →
  // Home → List went back to a skeleton over a listing this session had already
  // read, and a cold first visit showed nothing while the sidebar beside it
  // already knew every task's name (see .claude-design/tasks-cold-load.md).
  //
  // Two seeds, best first: the last full listing of this JS session, else rows
  // upcast from the pulse store the sidebar has been filling all along. Both
  // are replaced whole by the poll below — this is what the page paints WHILE
  // that call is in the air, not a cache it trusts.
  const [tasks, setTasks] = useState<Task[]>(
    () => readListing() ?? provisionalTasks(readTasksRows()),
  );
  const [tasksFailed, setTasksFailed] = useState(false);
  // Has ANY listing been on this page yet — a seed above, a poll's answer, or a
  // poll's failure? Until one has, `tasks` being `[]` means "not asked yet",
  // not "none", and the view below must not say "No tasks yet" over it: a
  // reload straight onto /tasks (or the app launching onto it) showed that
  // empty state for the whole cold listing — up to seconds after a server
  // start — then filled in, which reads as the page having lost the tasks and
  // found them again (Akshil, 2026-09-09). A skeleton is the honest state.
  //
  // A remembered listing counts even when it is EMPTY: a machine with no tasks
  // asked once and got `[]`, and a remount must show the empty state it earned,
  // not a skeleton over it (Bugbot, #1079). Provisional rows count only when
  // there are some — an empty pulse store is exactly "not asked yet".
  const [tasksLoaded, setTasksLoaded] = useState(
    () => readListing() !== null || tasks.length > 0,
  );
  // THE CLAIMS A QUEUE VERB MAKES, until the server speaks about the same key
  // (tasks-lib.applyQueueOverrides). They live on the PAGE and not in the view
  // that raised them for one reason: a claim exists to outrun the poll, and a
  // view is remounted by every navigation — a store inside one would be undone
  // by the answer it was written to beat. They are retired by the listing feed's
  // subscription below, which is the one place the server's answer arrives.
  const [queueOverrides, setQueueOverrides] = useState<QueueOverrides>(NO_QUEUE_OVERRIDES);
  // …AND A CLAIM IS ABOUT A LINE, NOT A ROW (Akshil, 2026-09-18). A press on ⤒
  // used to promote its own row and leave every other row in the folder saying
  // what it said before, so for the 0.3-0.6 s before the listing landed the
  // pressed row and the row it went past BOTH read "1st in line".
  // `skipLine` turns the one answer into the folder's whole new order, read off
  // the rows AS PAINTED (a second press before the listing lands supersedes the
  // first), and it is folded in as one update, so no paint ever shows half of it.
  //
  // THE ROWS THROUGH A REF: the callback's identity is handed to every row as
  // `onQueued`, and a new one on every listing would be a new prop on every row
  // a second. What the press needs is the latest listing, and that is what a ref
  // read at press time is.
  // Written on COMMIT, not during render (Bugbot, #1384): the listing lands as
  // a transition now, and a transition render can be thrown away before it
  // commits — a ref written mid-render would then hold rows the page never
  // painted, and a Skip pressed in that window would reorder a line nobody
  // was looking at. The layout effect runs on every commit, before any event
  // can fire, so a press always reads the rows AS PAINTED.
  const tasksRef = useRef(tasks);
  useLayoutEffect(() => {
    tasksRef.current = tasks;
  }, [tasks]);
  const noteQueued = useCallback((override: QueueOverride) => {
    setQueueOverrides((cur) => skipLine(cur, tasksRef.current, override));
  }, []);
  const [queued, setQueued] = useState<ScheduledMessage[]>([]);
  const [running, setRunning] = useState<ScheduledMessage[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savedView, setView] = useState<TaskView>(() => {
    let saved: TaskView = "list";
    const stored = normalizeView(getUiLayout().tasks?.view);
    // Against TASK_VIEWS rather than a hand-written list of the non-default
    // ones: this store is untrusted input (an older build wrote it, the one-shot
    // import of an old localStorage value, a hand-edited file), and the one
    // place that decides what a view NAME is has to be the same place `?view=`
    // reads (tasks-lib.TASK_VIEWS).
    if (stored && (TASK_VIEWS as string[]).includes(stored)) saved = stored as TaskView;
    // The URL outranks the memory, and the memory is what a bare `/tasks`
    // falls back to. Read once, in the initialiser: the page remounts on every
    // navigation (App.tsx keys it on the nav epoch), so a back button onto
    // `?view=board` comes through here rather than needing a subscription.
    // In the rail's card the URL is the page's, not the card's (header).
    return ownsUrl ? viewFromSearch(location.search, saved) : saved;
  });
  // THE SEED'S OWN VIEW AND FILTERS (the `seed` prop): held here, in memory,
  // keyed by the folders it names — a new seed starts over on the Project
  // view, no seed drops it. Set during render (React's derived-state form),
  // so the first paint under a seed is already the seeded one.
  const seedKey = seed?.projects.length ? seed.projects.join("\n") : "";
  const seedView = (): SeedView | null => (seedKey ? { key: seedKey, view: "project", facets: {}, shared: EMPTY_FILTERS } : null);
  const [temp, setTemp] = useState<SeedView | null>(seedView);
  if ((temp?.key ?? "") !== seedKey) setTemp(seedView());
  const view: TaskView = temp ? temp.view : savedView;
  const tempRef = useRef(temp);
  tempRef.current = temp;
  // Back/Forward onto a URL whose `?view=` differs from the one on screen: the
  // shell remounts this page per navigation (App.tsx keys it on the nav epoch)
  // so the initialiser above reads it there; the phone page (lan/main.tsx)
  // keeps it mounted across the peek's own history entries, so it is read here.
  useEffect(() => {
    if (!ownsUrl) return;
    const on = () => setView((v) => viewFromSearch(location.search, v));
    window.addEventListener("popstate", on);
    return () => window.removeEventListener("popstate", on);
  }, [ownsUrl]);
  // WHICH TABS THE SWITCHER SHOWS (Akshil, 2026-10-16) — the reader's own
  // row, a preference since D1386 (see `readViewTabs`); the defaults until
  // they edit it, and until the first read of this document lands.
  const [tabs, setTabs] = useState<TaskView[]>(() => knownViewTabs ?? DEFAULT_VIEW_TABS);
  // An edit made while the read is still out outranks the read.
  const tabsEdited = useRef(false);
  useEffect(() => {
    let live = true;
    readViewTabs().then(
      (next) => {
        if (tabsEdited.current) return;
        knownViewTabs = next;
        if (live) setTabs(next);
      },
      (e) => console.warn("[fused] could not read the Tasks view tabs:", e)
    );
    return () => {
      live = false;
    };
  }, []);
  // The editor's draft: null while the row is a switcher, the tabs-in-progress
  // while it is being edited. Cancel drops it; Done makes it `tabs`.
  const [tabsDraft, setTabsDraft] = useState<TaskView[] | null>(null);
  // "Sort by" (List / Time / Project / PR; Board, Cards and Calendar ignore
  // it). Lives under the cog, applies at once, remembered across sittings.
  const [sortBy, setSortBy] = useState<TaskSortBy>(readTaskSort);
  const changeSort = (v: TaskSortBy) => {
    setSortBy(v);
    writeTaskSort(v);
  };
  // The view that was up when the editor opened: chips PREVIEW their view
  // while editing (Akshil, 2026-10-16), Done keeps what is showing, Cancel
  // puts this one back.
  const viewBeforeEdit = useRef<TaskView>(view);
  const openTabs = () => {
    viewBeforeEdit.current = view;
    setTabsDraft(tabs);
  };
  // Focus back on the cog once the strip is gone, so Tab carries on from
  // where the reader was rather than from the top of the document.
  // This page's own cog: the page and the rail's card may both be mounted.
  const pageRef = useRef<HTMLDivElement | null>(null);
  const refocusCog = () => {
    requestAnimationFrame(() => {
      (pageRef.current ?? document).querySelector<HTMLElement>(".schedule-view-edit")?.focus();
    });
  };
  const cancelTabs = () => {
    setTabsDraft(null);
    if (view !== viewBeforeEdit.current) pickView(viewBeforeEdit.current);
    refocusCog();
  };
  const finishTabs = () => {
    if (!tabsDraft) return;
    viewTabsEditedHere = true;
    setTabs(tabsDraft);
    tabsEdited.current = true;
    knownViewTabs = tabsDraft;
    // A failed write forgets the row; the edit itself still lands.
    enqueueViewTabsWrite(tabsDraft).catch((e) => console.warn("[fused] could not save the Tasks view tabs:", e));
    setTabsDraft(null);
    // The view that was up was just taken OFF the row: land on the first tab
    // left rather than keep showing a view no button names. Only when it was
    // on the row to begin with — a view reached by URL alone (`?view=pr`) was
    // never in the draft, and Done with nothing changed must not move it
    // (review, 2026-10-16). Asked of the view the editor OPENED on, not of
    // the saved row: a chip press previews any draft view, so add PR, preview
    // it, remove it, Done must not keep a PR view no button names (CodeRabbit,
    // #1704).
    const reachedByUrlOnly = view === viewBeforeEdit.current && !tabs.includes(view);
    if (!tabsDraft.includes(view) && !reachedByUrlOnly) pickView(tabsDraft[0]);
    refocusCog();
  };
  // null = closed; a Date = open, prefilled (from a calendar slot click);
  // "blank" = open from the New task button, prefilled with "in an hour".
  const [creating, setCreating] = useState<Date | "blank" | null>(null);
  // A task being changed reopens the same modal prefilled. Editing an
  // OCCURRENCE means editing its rule: the template is what gets edited, and
  // the resolver below is what makes a click on any run land there.
  const [editing, setEditing] = useState<ScheduledMessage | null>(null);
  // WHICH OPENING THIS IS. Bumped every time the form is opened, and part of the
  // modal's `key` below, so no two openings can ever share a React identity.
  //
  // The form reads `editing` in `useState` initialisers — they run ONCE, on
  // mount — so an opening that reuses the previous one's mount inherits every
  // value the user left behind. The key was `editing ? "edit:<id>" : "new"`,
  // which is not an identity but a MODE: two different new-task openings, and
  // two clicks on two different calendar slots, are the same string. That is how
  // a fresh card came up with Repeat ticked on "Weekly on Monday, 5 times" and a
  // date in three weeks — settings from a form the user had opened earlier and
  // never chosen here (QA, 2026-08-18). A stale recurrence is not a cosmetic
  // slip: pressing Save on it schedules a repeating task nobody asked for.
  //
  // A counter rather than more fields in the key, because the bug is not about
  // WHAT the openings differ in — it is that "this is a new opening" was never
  // stated at all, and any key built out of the form's inputs collides again the
  // moment two openings happen to share them.
  // WHICH CHAT RECORD THIS OPENING IS EDITING, and where it came from — see
  // `ChatHop` above. Set by `openForm` and by nothing else, which is what keeps
  // one chat's handoff from seeding the next card the reader opens.
  const [hop, setHop] = useState<ChatHop>(NO_HOP);
  const [openSeq, setOpenSeq] = useState(0);
  // The single door into the form, so "clean slate" is one rule in one place: a
  // new opening is a new mount, and opening a NEW task drops whatever was being
  // edited (leaving it set kept the card in Edit mode under a "+ New task"
  // press).
  //
  // …and it is where the deep link's values are SPENT: every opening states its
  // own hop, and the ones that had none say so by saying nothing (`NO_HOP`, the
  // default). That is the whole of fix for the attachments that used to follow
  // the reader from one New task card to the next — see `ChatHop` (Akshil,
  // 2026-09-12).
  const openForm = (
    at: Date | "blank" | null,
    entry: ScheduledMessage | null,
    seed: ChatHop = NO_HOP,
    draft: DraftSeed | null = null,
    // The folder a Project section's + names (Akshil, 2026-10-19): the card
    // opens with it as the target. Null on every other door.
    target: string | null = null,
  ) => {
    setFolderSeed(target);
    // Every opening ABANDONS any chat-draft fetch still in flight (Bugbot on
    // PR #1126, 2026-09-12): a press that lands here through any door — New
    // task, a calendar slot, an Edit, a draft row, or a resolved hop — is the
    // opening the reader meant, and an older `openChatDraft` answer arriving
    // afterwards must not paint over it. See `chatDraftGen` below.
    chatDraftGen.current++;
    setOpenSeq((n) => n + 1);
    setHop(seed);
    setEditing(entry);
    setDraftSeed(draft);
    setCreating(at);
  };
  // An unfinished New task form this card already saved, re-opened: its id and
  // the stored form, which is everything `NewJobModal` needs to come up on it
  // and to go on autosaving under the SAME id.
  //
  // TWO DOORS REACH IT, and they hand it over the same way. A draft ROW carries
  // the form on the row itself (`/api/tasks` emits it), so `openDraft` seeds
  // from the row with no second fetch. And a SESSION-BOUND draft has no row at
  // all — the conversation's row wears the chip instead (routers/tasks.py
  // `_bound_chips`) — so the composer's own Schedule hop is the way back to it,
  // and the effect below looks it up by session before opening (Akshil,
  // 2026-09-12).
  const [draftSeed, setDraftSeed] = useState<DraftSeed | null>(null);
  /** The folder a Project section's + handed the card, or null. */
  const [folderSeed, setFolderSeed] = useState<string | null>(null);
  /** THE GENERATION OF THE PRESS THAT OWNS THE MODAL. Two openings still fetch
   *  before they can seed — the `?new=1&draft=` hop and the Draft chip's press —
   *  and an answer whose number is no longer current is dropped rather than
   *  painted over a card the reader has since opened another way (Bugbot on
   *  PR #1126). Every door through `openForm` takes a number, so this is the
   *  whole rule and not a per-arm one. */
  const chatDraftGen = useRef(0);
  /**
   * THE CARD, OPENED ON ONE CHAT RECORD — the only way this page ever opens one
   * (Akshil, 2026-09-16).
   *
   * Three doors reach it and they hand over the same three things: the KEY, the
   * route "Back to chat" lands on, and the FOLDER the card falls back to when
   * the record names no target. The `?new=1&draft=` hop states all three in its
   * URL; a draft row and a bound-form line read them off the row. One read, one
   * seeding rule (`chatHopSeed`), no merge to get wrong — and, since every door
   * lands here rather than one of them navigating to a composer, pressing a
   * draft row on THIS page does not throw the page's filters and scroll away to
   * open a card that was always going to be drawn over it.
   *
   * A FAILED LOOKUP IS "UNKNOWN", NOT "NONE" (`fetchDrafts` answers null for a
   * blip). The card opens anyway, on the key it was given — it is the SAME
   * record either way, so an uninformed card costs a moment of empty fields and
   * never a second draft.
   *
   * A SECOND PRESS IS THE SAME PRESS: nothing is minted, and the generation
   * below drops the answer to an opening the reader has since replaced.
   */
  const openChatRecord = (key: string, from: string, at: string) => {
    const hopTo: ChatHop = { key, from };
    const lead = new Date(Date.now() + NEW_LINK_LEAD_MS);
    const gen = ++chatDraftGen.current;
    void fetchDrafts().then((all) => {
      if (gen !== chatDraftGen.current) return;
      // THE FOUND FORM'S OWN TIME, and no time at all when it had none — see
      // `reopenTime`. The lead date belongs only to the fallthrough, where the
      // lookup found nothing and the card is being opened fresh.
      const found = all && chatHopSeed(key, all.chat[key] ?? null, at);
      openForm(found ? reopenTime(found) : lead, null, hopTo, found);
    }, () => {
      if (gen !== chatDraftGen.current) return;
      openForm(lead, null, hopTo);
    });
  };
  const openChatDraft = (task: Task) => {
    askForm({ kind: "chat", key: task.key, from: draftChatUrl(task), at: task.project || task.file || "" });
  };
  /**
   * A DRAFT ROW'S PRESS, ON THIS PAGE — THE NEW TASK CARD, BOTH KINDS (Akshil,
   * 2026-09-16).
   *
   * The ROW still decides which record, because the two kinds are filed
   * differently — a chat draft under its own key, a task draft under an id —
   * but they now open the same card, which is what makes a draft row one thing
   * to learn instead of two. Neither mints anything; a task draft carries its
   * stored form on the row, so that arm reads nothing at all.
   */
  const openDraft = (task: Task) => {
    if (isChatDraftTask(task)) {
      openChatDraft(task);
      return;
    }
    if (!task.draft_id) return;
    // A reopened draft carries its own everything (the row's stored `form`), so
    // whatever a deep link said earlier in this page's life is not about it —
    // `NO_HOP`, through the same door every other opening takes.
    //
    // …AND NO TIME, which is `reopenTime`'s rule stated the short way (Bugbot,
    // PR #1126, 2026-09-12): the card reads its own `when` out of the stored
    // form, and a form that stored none is an immediate task that must stay one.
    askForm({ kind: "draft", id: task.draft_id, form: task.form ?? null });
  };
  /**
   * THE BOUND FORM, OPENED FROM THE THREAD LINE THAT QUOTES IT (Bugbot, PR
   * #1126, 2026-09-12).
   *
   * The leading line of an expanded thread prints `task.draft.preview`, which is
   * this conversation's unsent words — and since the bound form arrived, those
   * words are sometimes in a New task card instead of in the composer. Pressing
   * it went to the chat either way, and after a hop the chat holds nothing: the
   * reader pressed their own sentence and landed somewhere it was not. The
   * server says which (`draft.kind`), and this is the other press.
   *
   * IT IS THE HOP DOOR, not a second way in — and now that is literally true:
   * a session-bound form IS the session's chat record (contract §1, "one record,
   * two doors"), so this opens the card on `chat[<session>]` through exactly the
   * function the Schedule hop seeds from. One lookup, one seeding rule, one
   * card, and no second draft to reconcile with the first.
   *
   * Same generation guard as every other opening that fetches first, and the
   * same fallthrough: a lookup that fails opens the card anyway rather than
   * dying under the cursor.
   */
  const openBoundDraft = (task: Task) => {
    const session = (task.session_id ?? "").trim();
    if (!session) return;
    askForm({ kind: "chat", key: session, from: draftChatUrl(task), at: task.project || task.file || "" });
  };
  /**
   * EVERY OPENING OF THE FORM, AS DATA (tasks-tab-lib `TasksFormOpen`), run
   * through the doors above — the one switch from "which opening" to "which
   * door", so the page, the deep links and the workspace host's copy of this
   * page (`dialog`) cannot open the card two ways.
   */
  const runOpen = (open: TasksFormOpen) => {
    switch (open.kind) {
      case "new":
        openForm(
          open.at === null ? "blank" : new Date(open.at),
          null,
          open.from ? { key: "", from: open.from } : NO_HOP,
          // `id: ""` IS "NO DRAFT" (see the `?new=1` arm below): the seed
          // carries the folder a link named and nothing else.
          open.target ? { id: "", form: { target: open.target } } : null,
          open.folder ?? null,
        );
        return;
      case "edit":
        // Resolved once the schedule is here (the `editId` effect below).
        setEditId(open.entry);
        return;
      case "draft":
        // A reopened draft carries its own everything (the row's stored
        // `form`), so whatever a deep link said earlier in this page's life
        // is not about it — `NO_HOP` — AND NO TIME, which is `reopenTime`'s
        // rule stated the short way (Bugbot, PR #1126, 2026-09-12): the card
        // reads its own `when` out of the stored form, and a form that stored
        // none is an immediate task that must stay one.
        openForm(null, null, NO_HOP, { id: open.id, form: open.form });
        return;
      case "draftLink":
        openDraftLink(open.id, open.from, open.hop);
        return;
      case "chat":
        openChatRecord(open.key, open.from, open.at);
        return;
    }
  };
  /**
   * …AND WHERE IT IS DRAWN. In a workspace TAB the host draws the form over
   * the whole window (SPEC §56 WS-49; owner, 2026-12-01: a modal in the tab's
   * frame covers only the tab): the opening goes to the host as data, the
   * host's copy of this page runs it (`dialog`), and this page re-reads what
   * the form changed and takes the keyboard back when it goes. No host to
   * take it: this page's own form, as everywhere else.
   */
  const hostForm = useRef<HostDialog | null>(null);
  const askForm = (open: TasksFormOpen) => {
    if (wsTab) {
      const back = typeof document === "undefined" ? null : document.activeElement;
      const prev = hostForm.current;
      hostForm.current = null;
      const asked: HostDialog | null = askHostDialog(
        {
          kind: "form",
          open,
          planning: view === "calendar",
          scope: scope ? { project: scope.project, entry: scope.entry ?? null } : null,
        },
        (answer) => {
          if (answer === "changed") {
            reload();
            return;
          }
          if (hostForm.current === asked) hostForm.current = null;
          if (answer !== "left") refocus(back);
        },
      );
      if (asked) {
        // The host put the earlier form away for this one: not ours to hear.
        prev?.stop();
        hostForm.current = asked;
        return;
      }
      // Refused: the earlier host form goes before this page draws its own —
      // never two forms.
      prev?.close();
    }
    runOpen(open);
  };
  // A page that goes (a hop in the tab) stops listening; the form it asked
  // for stays up — the reader's words are in it, and its autosave keeps them.
  useEffect(() => () => hostForm.current?.stop(), []);
  // Search and the Draft chip, client-side only — nothing here is worth a URL
  // or a localStorage row: a filter is how you read the page this minute.
  const [shared, setShared] = useState<TaskFilters>(EMPTY_FILTERS);
  // STATUS AND PROJECT ARE EACH TAB'S OWN (Akshil, 2026-10-19) — remembered
  // per view for as long as the window is open (tasks-lib.parseViewFilters).
  // Read once; a blocked store just means every tab starts unfiltered.
  const [facets, setFacets] = useState<Partial<Record<TaskView, ViewFacets>>>(() => {
    try {
      return parseViewFilters(sessionStorage.getItem(VIEW_FILTERS_KEY));
    } catch {
      return {};
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(VIEW_FILTERS_KEY, JSON.stringify(facets));
    } catch {
      // A blocked store forgets the facets on reload; they still apply now.
    }
  }, [facets]);
  // The one `TaskFilters` every control below reads and writes: the shared
  // facets plus the current tab's own. A write splits the same way, so the
  // controls never learn there are two stores.
  // Under a seed the tab's facets are the seed's (`temp`): its folders on
  // every tab until the reader changes that tab's filter, the tab's own
  // default statuses — and none of it reaches the stores above.
  const filters = useMemo<TaskFilters>(
    () => ({
      ...(temp ? temp.shared : shared),
      ...(temp
        ? (temp.facets[view] ?? { ...defaultViewFacets(view), projects: temp.key.split("\n") })
        : (facets[view] ?? defaultViewFacets(view))),
    }),
    [shared, facets, view, temp],
  );
  // What the bulk selection is about: when any filter or the search changes, it empties.
  const selectionKey = useMemo(() => JSON.stringify(filters), [filters]);
  const setFilters = useCallback(
    (update: TaskFilters | ((f: TaskFilters) => TaskFilters)) => {
      const next = typeof update === "function" ? update(filtersRef.current) : update;
      // Written back at once, so two updates in one tick compose instead of
      // the second reading the snapshot the first already replaced (review).
      filtersRef.current = next;
      const all = { ...next, statuses: [], projects: [] };
      const own = { statuses: next.statuses, projects: next.projects };
      if (tempRef.current) {
        setTemp((cur) => (cur ? { ...cur, shared: all, facets: { ...cur.facets, [viewRef.current]: own } } : cur));
        return;
      }
      setShared(all);
      setFacets((cur) => ({ ...cur, [viewRef.current]: own }));
    },
    [],
  );
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const viewRef = useRef(view);
  viewRef.current = view;
  // Only so a folder chip's tooltip can say "~/Desktop/fused" rather than the
  // full /Users/... path. Missing home just means untouched paths.
  const [home, setHome] = useState("");
  useEffect(() => {
    getConfig().then((c) => setHome(c.home), () => {});
  }, []);

  // `?new=1&draft=<chat key>&target=<folder>&from=<route>` — the hop
  // (`apps/claude/sched/scheduled.schedulerUrl`), pressed by the chat
  // composer's Schedule button AND by every draft row anywhere. The whole
  // handoff is those three values: WHICH record to open, WHICH folder it is
  // about, and where to go back to. The words, the tray and the session used to
  // ride the URL as `?message=`, `?attachments=` and `?session_id=`, which is
  // three copies of a thing the server already holds — see design "one record",
  // §1. `target` is not a fourth copy: it is the one fact a session KEY cannot
  // state, and without it the card opened on the reader's home folder.
  //
  // The params are CONSUMED, not just read: cleared with replaceState so a
  // reload (or Back to here from wherever the user went next) is the plain
  // Tasks page rather than a modal that reopens forever. replaceState, not
  // push, for the same reason — the deep-linked URL is not a place worth
  // keeping in the history.
  //
  // `?edit=<entry id>` — the chat's blocked-composer banner sends the user here
  // to reschedule or stop the message that is blocking it. It cannot be handled
  // in the effect below, because the entry it names lives in a fetch that has
  // not answered yet on first render; it is held here and resolved once the
  // schedule lands.
  const [editId, setEditId] = useState<string | null>(null);
  // THE LINKS, SPENT ONCE ON ARRIVAL (tasks-tab-lib `tasksLinkOpen` reads
  // them): the opening they name goes through `askForm` — this page's form,
  // or in a workspace tab the host's — and the params leave the URL at once.
  // The page's params to spend, never the rail card's (header).
  useEffect(() => {
    if (!ownsUrl) return;
    const { open, search } = tasksLinkOpen(location.search);
    if (search === null) return;
    history.replaceState(history.state, "", location.pathname + search);
    if (open) askForm(open);
  }, [ownsUrl]);

  /**
   * `?draft=<id>` — AN UNFINISHED NEW TASK FORM, PRESSED SOMEWHERE ELSE
   * (Akshil, 2026-09-14).
   *
   * This is how a TASK draft opens from anywhere — its own row on this page,
   * and the chat landing's Recent list, whose press builds exactly this URL
   * (`apps/claude/ui/list-rows.draftHref`).
   *
   * `?new=1` OWNS THE `draft` PARAM WHEN IT IS THERE, and this arm stands down
   * for it: the hop's `?new=1&draft=<chat key>` names a CHAT record, the two
   * keys are both bare strings, and a card cannot be opened as both. One arm
   * per shape, decided by `new` (`tasksLinkOpen`).
   *
   * IT IS `openDraft`'S OWN ARM, reached by a param rather than by a row — same
   * id, same stored form, same `NO_HOP` and the same "no time" rule
   * (`reopenTime`: a reopened draft reads its `when` out of the form it stored,
   * and an immediate task must stay one) — EXCEPT when the press came out of a
   * composer, which says so with `&hop=1` and opens on the lead date like every
   * other hop (see below). The form comes off `GET /api/drafts`
   * rather than off a row, because the listing has not answered on first render
   * and this opening must not wait for 800 rows to decide which card to be.
   *
   * A lookup that fails opens the card on the id anyway: the server folds a
   * write naming an existing id into that draft (`drafts.py put_task`), so an
   * uninformed card costs a moment of stale fields and never a second draft.
   * Same generation as every other door that fetches first, so a second press
   * through any of them owns the modal.
   *
   * `from` — THE WAY BACK, WHEN THERE IS ONE (Akshil, 2026-09-16). A draft
   * ROW presses this URL bare: it was opened from a list, and there is no
   * conversation behind it to return to. The chat composer's Schedule now
   * presses it too — a never-sent chat mints a TASK draft per press rather
   * than one chat record per folder (`apps/claude/sched/scheduled.taskDraftUrl`)
   * — and that press DID come out of a chat, so it names the route home and
   * the card draws "Back to chat" for it. No `key`: this card is editing a
   * task draft, not a chat record.
   *
   * `hop` — A PRESS OUT OF A COMPOSER, NOT A ROW (Bugbot 4028344051). A draft
   * row is a REOPEN and takes the time the draft stored, which for an
   * immediate draft is none (`reopenTime`). A Schedule press is the same
   * gesture the session hop's `?new=1` makes and must land the same way: on
   * now+2m, with the card planning, so the when-row is open and the Schedule
   * button is labelled for a scheduled run. Without it the card opened with no
   * lead time and folded, and its confirm named a time the task would not
   * wait for — it ran at once. A RECORD THAT ALREADY CARRIES A TIME STILL
   * OUTRANKS THE LEAD, exactly as `openChatRecord` has it: a hop the reader
   * made, went back from and made again opens on the time they picked.
   */
  const openDraftLink = (id: string, from: string, hopped: boolean) => {
    const hopTo: ChatHop = from ? { key: "", from } : NO_HOP;
    const lead = new Date(Date.now() + NEW_LINK_LEAD_MS);
    const openAt = (seed: DraftSeed | null): Date | null =>
      hopped ? reopenTime(seed) ?? lead : null;
    const gen = ++chatDraftGen.current;
    void fetchDrafts().then(
      (all) => {
        if (gen !== chatDraftGen.current) return;
        // Spread rather than handed over: `TaskDraft` is an interface and
        // `DraftSeed.form` is an index-signature bag, and only a fresh object
        // literal crosses that gap.
        const stored = all?.task[id];
        const seed: DraftSeed = { id, form: stored ? { ...stored } : null };
        openForm(openAt(seed), null, hopTo, seed);
      },
      () => {
        if (gen !== chatDraftGen.current) return;
        openForm(openAt(null), null, hopTo, { id, form: null });
      },
    );
  };

  // THE HOST'S DIALOG COPY (`dialog`): its one opening, once, on mount.
  useEffect(() => {
    if (dialog) runOpen(dialog.open);
  }, []);
  // …and a schedule that NEVER loaded leaves it no form to draw (the form
  // needs its permission modes): the dialog goes rather than stand unseen. A
  // later failed poll leaves the form up (tasks-tab-lib `dialogCannotOpen`).
  useEffect(() => {
    if (dialog && dialogCannotOpen({ loadError, loaded: state !== null })) dialog.onClosed();
  }, [loadError, state]);

  // Three feeds, one poll, INDEPENDENT failures — each is allowed to fail
  // without taking the others down, because each answers a different question
  // and two thirds of an answer beats an error page.
  //
  // The schedule is the only one whose failure is worth a banner: it carries
  // the permission modes the form needs, so without it the page cannot even
  // offer to create anything. Tasks failing costs the rows (a quiet line says
  // so). The queue failing costs the Queued strip, and says nothing at all —
  // an empty queue and an unreadable one look the same to a user, and the
  // common case by far is that there is simply nothing waiting.
  //
  // TWO OF THEM HERE NOW, not three: the ROWS moved to the shared listing feed
  // (`tasksPulse.subscribeListing`, subscribed below), which runs one
  // `/api/tasks` and one change long-poll for the whole document — so this page
  // and every chat card on it read the same listing off the same socket, and the
  // sidebar's dot, which that feed publishes, cannot disagree with the rows under
  // it. This pair keeps its own clock because it is its own pair of endpoints.
  // WRITTEN ONLY WHEN THE ANSWER CHANGED (2026-10-09, Tasks latency design
  // D7). Both endpoints answer every 20 s and on every poke, and a fresh
  // object per answer was a full re-render of this page — rows, peek, toolbar
  // — at default priority, for a schedule that had not moved. The last answer
  // is kept as text; the same text is the same state.
  const feedSeen = useRef<{ schedule: string; queue: string }>({ schedule: "", queue: "" });
  const reloadFeeds = () => {
    getSchedule().then(
      (r) => {
        const text = JSON.stringify(r);
        if (text !== feedSeen.current.schedule) {
          feedSeen.current.schedule = text;
          setState(r);
        }
        setLoadError((cur) => (cur === null ? cur : null));
      },
      (e: Error) => setLoadError(e.message),
    );
    getScheduleQueue().then(
      (r) => {
        const text = JSON.stringify([r.queued ?? [], r.running ?? []]);
        if (text === feedSeen.current.queue) return;
        feedSeen.current.queue = text;
        setQueued(r.queued ?? []);
        setRunning(r.running ?? []);
      },
      () => {
        if (feedSeen.current.queue === "[[],[]]") return;
        feedSeen.current.queue = "[[],[]]";
        setQueued([]);
        setRunning([]);
      },
    );
  };
  /** "Re-read everything on this page NOW" — what a created task, a returned-to
   *  tab or a finished run asks for. The rows answer through the feed's own
   *  refresh, which is collapsed to one read for the document. */
  const reload = () => {
    reloadFeeds();
    refreshListing();
  };
  useEffect(reloadFeeds, []);
  useRefreshOnReturn(reload);
  useEffect(() => {
    // The ROWS are deliberately not on this timer: the feed carries the same 20s
    // floor (LISTING_FLOOR_MS), and asking here as well would be two full listing
    // reads every twenty seconds for one answer.
    // A hidden window skips the tick; useRefreshOnReturn(reload) catches it up.
    const id = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      reloadFeeds();
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, []);
  // The corner card knows a run ended about a second after it does; this page's
  // own clock is 20s. pokeTasks forwards that knowledge here as a window event —
  // it has already refreshed the listing itself, so what this answers for is the
  // schedule and the queue, and the row flips the moment the popover does rather
  // than up to a poll later.
  useEffect(() => {
    window.addEventListener(TASKS_POKE_EVENT, reloadFeeds);
    return () => window.removeEventListener(TASKS_POKE_EVENT, reloadFeeds);
  }, []);
  // THE ROWS, LIVE — one feed for the document (`tasksPulse.subscribeListing`).
  //
  // The fast lane is still `/api/tasks/changes`, long-polling the server's change
  // watcher (tasks_watch.py) so a `claude` typed into a terminal in some folder is
  // a row here within a second rather than up to a poll later; only the rows that
  // moved come back and are folded into place, and a 20s floor read stays as the
  // truth underneath. What changed is WHOSE loop it is: this page used to run one
  // and every ClaudeChat mount on it ran another, so the cards wall with twelve
  // chats open held thirteen sockets on a 25-second wait against a browser cap of
  // six, and every other request on the page queued behind them. The feed also
  // publishes to the sidebar and remembers the listing for the next mount, which
  // is what this effect used to do by hand.
  useEffect(
    () =>
      subscribeListing((ev) => {
        // A TRANSITION, the whole listing at once (2026-10-03, macOS 14 native
        // windows). Every publish — the 20 s floor read, every change-feed
        // delta — hands this page a fresh `rows` array, and the rows are not
        // memoised, so each one re-renders the entire list. That is fine at
        // 40 ms in Chromium; on Safari 17's engine with 700 rows it is a
        // 60–80 ms pause on fast hardware and several hundred on a 2017 Mac,
        // landing every twenty seconds under the pointer. Marked as a
        // transition, React renders it in slices and lets hover, scroll and
        // typing through between them. The four writes travel together so the
        // skeleton, the failure line and the queue claims never disagree with
        // the rows for a frame.
        startTransition(() => {
          setTasks(ev.rows);
          setTasksFailed(ev.failed);
          setTasksLoaded(true);
          // THE SERVER HAS SPOKEN about every key it named, so every claim about
          // one of them is over — right or wrong (tasks-lib.expireQueueOverrides).
          // A full listing speaks about every key it holds; a delta about exactly
          // the rows and `gone` keys it carries — which is the fast half of the
          // same rule, since every queue verb rings the watcher and the delta it
          // rings usually lands within milliseconds of the press that made the
          // claim. A FAILED read has said nothing, and retires nothing.
          if (ev.failed) return;
          const spoken = ev.delta
            ? [...ev.delta.rows.map((t) => t.key), ...ev.delta.gone]
            : ev.rows.map((t) => t.key);
          setQueueOverrides((cur) => expireQueueOverrides(cur, spoken));
        });
      }),
    [],
  );

  // A folder chip pressed on a row or a card: filter the page to that
  // project, pressing the pinned one again clears it. It REPLACES the project
  // selection rather than adding to it — the gesture means "show me this
  // folder", and a press that quietly widened an existing selection would be
  // the opposite of what it looks like. Everything else about the filters is
  // left alone, so a status or a search already on stays on. A TOGGLE, because
  // the chip stays on screen wearing the state: pressing the folder you are
  // already filtered to is the obvious way to let it go. ONE handler for the
  // List and the Cards wall (Akshil, 2026-09-05: the card's chip must filter
  // like the List's), so the two cannot drift.
  const pickProject = (project: string) =>
    setFilters((f) => ({
      ...f,
      // IN OR OUT OF THE SET (Akshil, 2026-10-19: the facet is multi-select):
      // a chip press adds its folder, a press on a pinned one lets it go.
      projects: f.projects.includes(project)
        ? f.projects.filter((p) => p !== project)
        : [...f.projects, project],
    }));

  // The Draft chip pressed on a row or a card: keep only the rows carrying
  // unsent words, and press it again to let them all back (design.md, Round 2).
  // A plain toggle of one boolean, unlike the folder's replace-not-widen rule,
  // because there is only one of it — and everything else about the filters is
  // left alone for the same reason: a search or a project already on stays on,
  // and this narrows what they left. ONE handler for the List and the Board,
  // exactly like `pickProject`, so the two views cannot drift.
  const pickDraft = () => setFilters((f) => ({ ...f, draft: !f.draft }));

  const pickView = (v: TaskView) => {
    // Under a seed the pick is the seed's: shown, never saved.
    if (tempRef.current) {
      setTemp((cur) => (cur ? { ...cur, view: v } : cur));
      return;
    }
    setView(v);
    // Into the URL, so the view is a thing you can link to and reload onto.
    // replaceState, not push: see tasks-lib.viewUrl — the toggle is a way of
    // reading this page, not a place to come back to. The path is taken from
    // `location` rather than hardcoded so this cannot be the thing that has to
    // be remembered on the next rename. Never from the rail's card: the URL is
    // whatever page the card stands over (header).
    if (!inCard) {
      try {
        history.replaceState(history.state, "", viewUrl(location.pathname, location.search, v));
      } catch {
        // Some embeddings refuse history writes; the switch itself still happens.
      }
    }
    patchUiLayout((d) => (d.tasks?.view === v ? d : { ...d, tasks: { ...d.tasks, view: v } }));
  };

  const entries = state?.entries ?? [];

  // Every folder that has a task, for the project filter. Derived from the
  // tasks themselves rather than from a separate call: the set of projects IS
  // "the folders these tasks are in", and any other source could disagree.
  // The app page's scope, applied FIRST: `tasks` above stays the whole machine
  // (it is what publishTasks hands the sidebar), and everything the page shows
  // or offers to filter is derived from this narrowed set instead.
  // The server's rows with the standing queue claims painted over them. FIRST,
  // ahead of the scope and the filters, so a row a claim moves into Queued is
  // filtered and counted as queued by everything downstream — the Status facet
  // included. `publishTasks` above deliberately hands the sidebar the UNPAINTED
  // rows: a claim is this page's optimism about a press made on this page, and
  // the rail is not the place to carry it.
  const painted = useMemo(
    () => applyQueueOverrides(tasks, queueOverrides),
    [tasks, queueOverrides],
  );
  const inScope = useMemo(
    () => (scope ? painted.filter((t) => isUnderDir(t.project, scope.project)) : painted),
    [painted, scope],
  );
  const projects = useMemo(() => projectOptions(inScope), [inScope]);
  // The Archive facet does not apply on the Calendar (see
  // tasks-lib.filtersForView): a hidden selection must never silently filter
  // that view's grid to nothing, so the query it runs drops "archived" from
  // the status list while the STORED `filters` — and therefore the popover's
  // tick and the badge on List/Board — stay exactly as the user left them.
  // THE SEARCH (2026-12-09, platform/lib/search-query): the box parsed once
  // into tokens — every one must match somewhere a view prints, or in the
  // conversation — and the same tokens handed to every view's marks
  // (`SearchQueryContext`). Memoised on the query's MEANING (`queryKey`), so a
  // trailing space re-renders nothing; while the conversations are asked the
  // marks stay on the held rows' query (below), so a keystroke re-marks
  // nothing. The transcript half is the server's index of every conversation
  // (task-transcript-search.tsx). The facets still apply.
  //
  // THE GATE (`task_search_enabled`, default off; task-search-pref.ts): off,
  // the query is EMPTY for everything below — no transcript request, no
  // marks, no rank, no match lines — and the filter is the plain substring
  // test it was before D1608, over the box's raw words.
  const searchV2 = useTaskSearchEnabled();
  const searchKey = searchV2 ? queryKey(parseSearch(filters.search)) : filters.search;
  const searchQuery = useMemo(() => (searchV2 ? parseSearch(searchKey) : EMPTY_QUERY), [searchV2, searchKey]);
  const transcript = useTranscriptSearch(searchQuery);
  const { statuses, projects: pickedProjects, draft: draftOnly } = filters;
  const computed = useMemo(
    () => filterTasks(
      inScope,
      filtersForView({ statuses, projects: pickedProjects, draft: draftOnly, search: searchKey }, view),
      searchV2 ? transcriptTokens(transcript) : null,
      searchV2,
    ),
    [inScope, statuses, pickedProjects, draftOnly, searchKey, view, transcript, searchV2],
  );
  // NO FALSE EMPTY WHILE THE CONVERSATIONS ARE STILL BEING ASKED: until the
  // server answers these tokens, a token the rows lack may yet be in a
  // conversation — so the page keeps the list it last showed (and its count)
  // instead of flashing "No tasks match" or a blank list, and switches the
  // moment the answer lands.
  //
  // ONE RENDER, ONE LIST: the held list and the answer's are swapped in the
  // same commit the answer lands in. And never an EMPTY held list — typing
  // through a prefix that found nothing ("PyO" on the way to "PyObjC") would
  // otherwise hold "No tasks match" up while the real answer is coming; the
  // empty sentence itself waits for the answer (`emptyLabel` below).
  const pending = transcriptPending(searchQuery, transcript);
  const lastShown = useRef<Task[]>(computed);
  // …AND THE QUERY THEY WERE FOUND WITH: a held row's marks, chips and
  // preview are that query's (its answer is the one the store still holds),
  // never the new tokens' over the old answer — a card showing only "Reply"
  // and no reason was that half-state. Swapped in the same commit as the
  // rows, so the marks are not deferred either.
  const lastQuery = useRef(searchQuery);
  if (!pending) {
    lastShown.current = computed;
    lastQuery.current = searchQuery;
  }
  const holding = pending && lastShown.current.length > 0;
  // …THE HELD ROWS ARE CANDIDATES, NOT A FROZEN LIST (review, PR #2797): the
  // current facets still apply to them (a project ticked while the answer is
  // coming narrows them now), and each is the listing's CURRENT row for its
  // key, so an update landing meanwhile is not drawn stale.
  const heldRows = lastShown.current;
  const held = useMemo(() => {
    if (!holding) return computed;
    const keep = new Set(heldRows.map((t) => t.key));
    return filterTasks(
      inScope.filter((t) => keep.has(t.key)),
      filtersForView({ statuses, projects: pickedProjects, draft: draftOnly, search: "" }, view),
      null,
      searchV2,
    );
  }, [holding, heldRows, computed, inScope, statuses, pickedProjects, draftOnly, view, searchV2]);
  const markQuery = holding ? lastQuery.current : searchQuery;
  // BEST MATCH FIRST, while searching only (D1608): a token in the id or title
  // before one in another printed field, before the conversation alone; the
  // existing order breaks ties (a stable sort). The List re-applies it after
  // its own sort (`SearchRankContext`).
  const searchRank = useMemo(() => {
    if (markQuery.tokens.length === 0) return null;
    return new Map(held.map((t) => [t.key, matchRank(t, markQuery)]));
  }, [held, markQuery]);
  const shown = useMemo(
    () => (searchRank ? [...held].sort((a, b) => searchRank.get(a.key)! - searchRank.get(b.key)!) : held),
    [held, searchRank],
  );
  // "42 tasks · 118 messages": the messages the conversations answered with,
  // over the tasks on screen.
  const searchMessages = useMemo(() => {
    if (!transcript.hits) return 0;
    let n = 0;
    for (const t of shown) n += Math.max(0, transcript.hits.get(t.key)?.count ?? 0);
    return n;
  }, [shown, transcript]);
  // One store for the server's answers; every row subscribes to its own, so
  // an answer never re-renders the list.
  const [transcriptStore] = useState(() => new TranscriptStore());
  useLayoutEffect(() => {
    transcriptStore.set(transcript.hits);
  }, [transcriptStore, transcript]);
  // The field's spinner: a request on the wire (or the index's first build)
  // for longer than 300 ms, then held 400 ms (`useDelayedFlag`). Not a
  // background refresh: over a live history one is nearly always running.
  const searching = useDelayedFlag(transcript.inFlight || transcript.building);
  const searchOn = searchQuery.tokens.length > 0;
  // The box emptied: every chat drops the marks it drew for the search
  // (apps/claude/ui/search-marks.ts), here and in the window's panel.
  const wasSearching = useRef(false);
  useEffect(() => {
    if (wasSearching.current && !searchOn) announceSearchCleared();
    wasSearching.current = searchOn;
  }, [searchOn]);
  // Which of the shown tasks' folders the disk no longer has, so a row can say
  // "Folder missing" instead of opening an Explorer that can only answer with
  // a stat error. READ OFF THE ROWS (2026-10-09): the server stats every
  // target while it builds the listing and now says so (`folder_missing`);
  // this page used to ask `/api/fs/stat` once per distinct folder — 516
  // requests per window on the owner's machine — for the same answer.
  const missing = useMemo(() => missingFolders(shown), [shown]);
  // THE SIDE PEEK, and it belongs to THIS page only: `useTaskPeekHost` is what
  // arms `openPeek` for the four views, adopts a `?peek=` deep link and follows
  // Back. Scoped (the app page's Tasks tab) it stays disarmed, so every press
  // there navigates exactly as it did — the same rule that leaves the sidebar's
  // task list and the notifications alone
  // (.claude-design/task-side-peek/design.md).
  // IN THE RAIL'S CARD (header) the card is the peek host — its views stamp
  // their items, fit their rows and send presses through `openPeek`, which
  // the card answers — and this page hosts none of its own.
  // …AND IN A WORKSPACE TAB (header) the window's right panel is the peek:
  // the views stamp their items and send their presses to it.
  // The toolbar folds its words before it clips them (shell/row-fit.ts).
  // Keyed on whether the field holds words: then it stays on the row at every
  // rung, and the ladder re-measures so other controls fold around it.
  const [toolbar, toolbarRef] = useToolbarFit(searchV2 && filters.search ? "search-on" : undefined);
  // SCOPED OR NOT, THE SAME PEEK (2026-09-20). Until then the app page's Tasks
  // tab stayed disarmed and every press there navigated; now that tab hosts
  // the very same panel, portalled into the frame the app page draws around
  // itself (TaskPeekFrame.tsx `useTaskPeekSlot`). The sidebar's task list and
  // the notifications are still outside any frame and still navigate.
  const peekable = !inCard && !wsTab && !dialog;
  useTaskPeekHost(peekable);
  const peek = useTaskPeekLayout(peekable);
  // Where a Scheduled mounted inside SOMEONE ELSE'S frame puts its panel: the
  // app page draws the row (header, tab strip and all) and this page only
  // supplies the panel. Null on `/tasks`, where the frame is this page's own.
  const slot = useTaskPeekSlot();
  // SCROLL, DON'T FOLD (Akshil, 2026-09-15). `data-floored` used to switch on
  // at the middle pane's floor only, and the row ladder folded marks on the way
  // down to it. With the floor at a flat 500 that meant hiding meta across the
  // whole 1094→500 range — so the switch is now `tight` (frame narrower than
  // the column): under it the list's content is held at the widest row's need
  // and the pane scrolls sideways. Floored is a subset of tight (500 < any
  // baseline), so nothing the floor did is lost.
  // The page's peek layout is the page's: the rail's card reads none of it.
  const scrolls = peekable && peek.open && peek.tight;
  // ONE sentence for "there is nothing here", handed to every view, so a
  // reader flipping List → Board → Cards → Calendar over the same empty set
  // reads the same words in the same place (Akshil, 2026-09-09). Which sentence
  // is the page's call, not a view's — tasks-lib.emptyTasksLabel knows whether
  // the set is empty because the machine has no tasks, this app has none, the
  // filters matched none, or a grouped view is hiding an all-archived scope.
  // A SEARCH THAT FOUND NOTHING says so, with the words, and offers the one
  // press that undoes it — the other facets keep the stock sentence.
  const typed = filters.search.trim();
  // "with the current filters" only when the reader narrowed something: a
  // tab's own starting lanes (`defaultViewFacets`) are not a filter they set.
  const startLanes = defaultViewFacets(view).statuses;
  const lanesMoved =
    filters.statuses.length !== startLanes.length || startLanes.some((l) => !filters.statuses.includes(l));
  const facetsOn = lanesMoved || filters.projects.length > 0 || filters.draft;
  const emptyLabel: React.ReactNode =
    searchOn && pending ? (
      // Not "no match" yet: the conversations have not answered.
      "Searching conversations…"
    ) : searchOn && inScope.length > 0 ? (
      <>
        No tasks match “{typed.length > 40 ? typed.slice(0, 40) + "…" : typed}”
        {facetsOn ? " with the current filters" : ""}.{" "}
        <button
          type="button"
          className="schedule-tv-empty-clear"
          onClick={() => setFilters((f) => ({ ...f, search: "" }))}
        >
          Clear search
        </button>
      </>
    ) : (
      emptyTasksLabel(view, filters, inScope.length, scope != null)
    );

  // PUT THE CARD AWAY — the modal's ✕, and the source chip's press, which opens
  // the task it names and cannot do that under an open card. One function, so
  // "closing keeps the draft" (design.md, Decisions) has one meaning: the
  // modal's own autosave has already flushed on unmount either way.
  const closeCard = () => {
    setCreating(null);
    setEditing(null);
    setDraftSeed(null);
    // The host's dialog copy: the form is gone, and so is the dialog.
    dialog?.onClosed();
  };

  /**
   * WHICH TASK THE OPEN CARD CAME OUT OF (design.md B, Option 1) — null for
   * every other opening.
   *
   * Nothing stores a "source task": scheduling from a task travels as its
   * SESSION, either on the hop (`?new=1&session_id=…`, the composer's Schedule
   * button) or on the draft that hop saved (`session_id` in the stored form,
   * which is what survives closing and reopening the card). Both name the same
   * conversation, and the listing this page already holds is what turns it back
   * into a row — no second fetch, and nothing new on the wire.
   *
   * `tasks` and not `inScope`: the source is a fact about this card, not about
   * what the app page is filtered to, and a chip that vanished inside an app
   * would be saying the task does not exist.
   */
  const sourceTask = useMemo(() => {
    if (editing) return null;
    // The hop's key IS the session when the chat has one (`new:<file>` is the
    // shape that has none), and the seed restates it for a card reopened from a
    // stored record.
    const session = chatKeySession(hop.key)
      || seededDraftForm(draftSeed).sessionId || "";
    if (!session) return null;
    return tasks.find((t) => t.session_id === session) ?? null;
  }, [editing, hop.key, draftSeed, tasks]);

  /**
   * …and where its chip goes: THE SIDE PEEK, which is the one door this page
   * owns — the rail card's chat in the card, the workspace's panel from a
   * Tasks tab (`openPeek`'s doors). This handler does not navigate —
   * deliberately (new-task-form.test.ts pins it) — so where there is no peek
   * to open, the chip stays a statement rather than becoming a dead control:
   * the modal draws a button only for a card that hands it an `onOpen`. Only
   * the host's dialog copy, which has no page under it, hops to the chat
   * (`openSourceChat`).
   *
   * The card goes away first. The peek slides in BESIDE this page, which is
   * currently behind a modal, so opening one under the card would look like the
   * press did nothing. The draft survives that (`closeCard`), and its row is
   * one press away.
   */
  const openSourceTask = (task: Task) => {
    closeCard();
    openPeek(task.key);
  };
  // …and from the workspace host's dialog copy (`dialog`), the panel: the
  // task's chat, as the Tasks tab's own press opens it.
  // The hop goes FIRST: the host takes a hop made while its form is up as
  // the form leaving (no keyboard back to the tab — it follows the chat), and
  // the close after it then finds nothing left to close.
  const openSourceChat = (task: Task) => {
    const href = taskChatDoor(task) ?? taskHref(task);
    if (href) void navigateUrl(href);
    closeCard();
  };

  // THE TASKS TAB'S PRESSES GO TO THE PANEL (header; task-peek-store
  // `registerTabPeekDoor`): a task's chat door, opened by the host's rules —
  // the panel opens if it was closed, a chat there with unsent words asks
  // first. A task with no conversation answers false, and its press does
  // what it does anywhere.
  const tabToken = useRef({});
  useEffect(() => {
    if (!wsTab) return;
    return registerTabPeekDoor(tabToken.current, (key, anchor) => {
      const task = tasksRef.current.find((t) => t.key === key);
      const href = task ? taskChatDoor(task, anchor) : null;
      return !!href && openInWorkspace(href);
    });
  }, [wsTab]);
  // THE SELECTED ROW IS THE PANEL'S CHAT (WS-49): the row the host's panel
  // shows, as the views read a peeked key (`CardPeekContext`, the rail
  // card's own seam).
  const panelChat = usePanelChat(wsTab);
  const tabKey = wsTab ? chatHoldKey(panelChat?.sessionId ?? null, panelChat?.queued ?? null, tasks) : null;
  const tabPeek = useMemo<CardPeek>(() => ({ key: tabKey }), [tabKey]);
  // "OPEN IN TASKS" (`/tasks?peek=<key>`): the Tasks tab shows that row and
  // the panel its chat — never a peek in the tab. The param is spent at once
  // (a reload or a Back is the host URL's `_right` to restore, never this
  // tab's), and the chat opens once the listing names the task; a key no
  // full listing names is let go.
  const deepPeek = useRef<string | null>(null);
  useEffect(() => {
    if (!wsTab) return;
    const key = readPeekParam(location.search);
    if (!key) return;
    deepPeek.current = key;
    history.replaceState(history.state, "", location.pathname + peekSearch(location.search, null));
  }, [wsTab]);
  useEffect(() => {
    const key = deepPeek.current;
    if (!key || !tasksLoaded) return;
    const resolved = resolvePeekKey(key, tasks);
    const task = resolved ? tasks.find((t) => t.key === resolved) : undefined;
    if (task && taskChatDoor(task)) {
      deepPeek.current = null;
      openPeek(task.key);
    } else if (readListing() !== null) deepPeek.current = null;
  }, [tasks, tasksLoaded]);

  // Editing is addressed by ENTRY id, not by task: a task is a thread, and a
  // thread has nothing to edit — only a message that has not gone out yet does.
  // An occurrence resolves to its template, because changing "tomorrow's run"
  // of a repeating task means changing the rule.
  // A ROW'S EDIT GOES THROUGH THE `editId` EFFECT BELOW, deliberately (SPEC
  // §56 WS-49): it is the one road an `edit` opening takes, here and in the
  // workspace host's copy of this page, which has to wait for its own
  // schedule. On the page it costs one extra render before the card is up.
  const editEntry = (entryId: string) => {
    if (!entries.some((e) => e.id === entryId)) return;
    askForm({ kind: "edit", entry: entryId });
  };

  // Resolve `?edit=<entry id>` once the schedule has actually arrived. The chat
  // sends the user here from its blocked-composer banner, and it names the very
  // message that is blocking them — so landing on a prefilled NEW task form
  // instead of that message would quietly create a second one and leave the
  // block in place.
  //
  // Resolved inline rather than through `editEntry` so the effect can depend on
  // exactly what it reads. Cleared either way: an id that no longer resolves —
  // the run fired, or was cancelled elsewhere while the page loaded — drops back
  // to the plain page rather than retrying for ever.
  useEffect(() => {
    if (!editId) return;
    const all = state?.entries;
    if (!all) return;
    const entry = all.find((e) => e.id === editId);
    const template = entry?.template_id
      ? all.find((e) => e.id === entry.template_id)
      : null;
    if (entry) {
      openForm(null, template ?? entry);
    } else {
      // The host's dialog copy opened on nothing: the dialog goes.
      dialog?.onClosed();
    }
    setEditId(null);
  }, [editId, state]);

  // THE FORM, wherever this page draws it: the page, the card — and alone,
  // as the workspace host's dialog copy (`dialog`).
  const modal = (creating !== null || editing || draftSeed) && state && (
        <NewJobModal
          // Keyed on WHICH OPENING this is, and on what is being edited, because
          // the form reads `editing` in `useState` initialisers — they run once,
          // on mount.
          //
          // The entry half is what the `?edit=<id>` deep link needs: it cannot
          // avoid arriving in two steps — it opens the modal immediately and can
          // only resolve the entry once the schedule fetch answers — so without
          // it the card mounted on `editing = null` and then sat there with both
          // fields blank under an "Edit task" heading.
          //
          // `openSeq` is the other half and the one that makes this an IDENTITY
          // rather than a mode: `"new"` was the same string for every new-task
          // opening and for every calendar slot, so React reused the mount and
          // the card came up wearing the last form's answers — a Repeat rule the
          // user never chose, one Save away from a real repeating task. See
          // `openSeq` above.
          // …and a DRAFT is a third identity, for the same reason: its fields are
          // read in `useState` initialisers, so re-opening one over a card that
          // was showing another must be a fresh mount.
          key={`${
            hop.key
              ? `chat:${hop.key}`
              : draftSeed
                ? `draft:${draftSeed.id}`
                : editing
                  ? `edit:${editing.id}`
                  : "new"
          }#${openSeq}`}
          initialTime={creating instanceof Date ? creating : null}
          // Scoped, a new task is a task FOR THIS APP: the entry page is
          // prefilled so the modal opens ready to type, because a task made
          // from inside an app is nearly always about the page, not the folder
          // around it. The folder is the fallback when the app has no entry.
          // Prefill only — the field shows exactly what will be saved, and
          // deleting the filename back to the folder is the user's to make. A
          // deep link's own target still wins: it named a path on purpose.
          // A SECTION'S + NAMES ITS FOLDER ON PURPOSE, so it outranks the
          // scope's own prefill (Bugbot, #1756): on an app-scoped tab the
          // Project view's folder is the app's anyway, and the card must open
          // on the folder the reader pressed, not the app's entry page.
          initialTarget={folderSeed ?? scope?.entry ?? scope?.project ?? null}
          // The stored record, handed back whole — a task draft's own form, or
          // a chat record turned into one by `chatHopSeed`. Null on every
          // opening that had nothing stored behind it.
          initialDraft={draftSeed}
          // THE CHAT RECORD THIS CARD IS EDITING (design "one record", §1).
          // Not a key to supersede and delete: the card autosaves back onto this
          // very record, so the hop and the composer are two doors onto one
          // stored thing. `""` on every opening that did not come from a chat.
          chatKey={hop.key}
          chatBack={hop.from}
          // SCOPED, THE PATH IS NOT A QUESTION (design.md §2): a task made from
          // inside an app runs against that app, so the field states the target
          // instead of asking for it. The unscoped `/tasks` page is untouched —
          // there the folder is the first thing the card has to ask.
          lockTarget={!!scope}
          // WHICH TASK THIS CARD CAME OUT OF, and the way to it — see
          // `sourceTask` above. The modal draws the chip; where a task opens
          // stays this page's answer, because it is the one holding the peek.
          sourceTask={
            sourceTask
              ? {
                taskId: sourceTask.task_id,
                // Pressable only where there is a peek to open — see
                // `openSourceTask`.
                // …or the rail's card, which opens it in itself, or the
                // workspace's panel (the Tasks tab, the host's dialog copy).
                onOpen: dialog
                  ? () => openSourceChat(sourceTask)
                  : peekable || inCard || wsTab
                    ? () => openSourceTask(sourceTask)
                    : null,
              }
              : null
          }
          editing={editing}
          // IS THIS CARD BEING USED TO PLAN? Three ways it is: the reader is on
          // the calendar (where "when" is the question the view itself asks),
          // the opening carried a time (a slot click), or an existing task is
          // being changed. From the List or the Board it is not, and the
          // when-row folds into More options — a task typed there is one to run
          // now, and the row was what everybody skipped past (Akshil,
          // 2026-08-23).
          // The host's dialog copy plans as the Tasks tab that asked does.
          planning={(dialog ? dialog.planning : view === "calendar") || creating instanceof Date || !!editing}
          permissionModes={state.permission_modes}
          // Newest-first fallback recents: past entries arrive newest first,
          // and the modal dedupes against the folders it already remembers.
          recentTargets={entries.map((e) => e.target)}
          // THE SAME FOLDERS THE PROJECT FILTER OFFERS (Akshil, 2026-09-19:
          // "when I clear the path and search, it should search from projects —
          // the same project options I have in the filter beside the New task
          // button"). One array, computed once above and handed to both
          // controls, so the two lists can never drift apart: a folder the
          // toolbar can filter by is a folder this card can be pointed at.
          projects={projects}
          // NOTHING TO CLEAR HERE ANY MORE, and that is the fix rather than an
          // omission (Akshil, 2026-09-12). The hop used to be six values undone
          // one by one on close — with `attachments` missing from the list, so a
          // composer handoff's picture rode into every New task card opened
          // afterwards. The opening states its own hop now (`openForm`), so a
          // close has nothing to forget and no list to keep in step.
          // CLOSING A DRAFT KEEPS IT (design.md, Decisions): the card is put
          // away, the draft stays — as its own row, or as the `Draft` chip on
          // the conversation it is bound to — and the modal's own autosave has
          // already flushed on unmount. See `closeCard`, which the source chip
          // takes too.
          onClose={closeCard}
          onCreated={() => {
            reload();
            dialog?.onChanged();
          }}
        />
      );

  // THE FRAME, and only a name for it while the peek is off: the page is
  // exactly what it was, and the flex row below is added only on `/tasks`.
  const page = (
    // `schedule-page` is not decoration: it is what lets the card sections opt
    // out of the 760px content column `.prefs-page > *` imposes, while the prose
    // inside them stays at that measure. See styles/schedule.css.
    <div ref={pageRef} className="prefs-page schedule-page">
      {/* Title only — no description, no mechanics paragraph: the page says
          what it is by shape, and the line under it was buying nothing but
          vertical space the views wanted. The app-must-be-running caveat lives
          where a person meets its consequence — the Queued strip. */}
      {/* Scoped, the app page's own header names the app and the tab already
          says "Tasks"; a second heading would be the page saying its name twice. */}
      {!scope && !inCard && (
        <header className="schedule-header">
          <h1>Tasks</h1>
        </header>
      )}

      {loadError && <ErrorBanner>Failed to load tasks: {loadError}</ErrorBanner>}
      {!state && !loadError && <SkeletonLines rows={2} label="Loading tasks" />}

      {state && (
        <section className="prefs-section schedule-main">
          {/* `data-fit` — how many of the toolbar's labels have had to fold for
              the row to fit the width it has. Measured, never a breakpoint
              (shell/row-fit.ts). */}
          <div
            className="schedule-toolbar"
            // The view, for the stylesheet's per-view seats (the Cards wall's
            // fuller toolbar gives the search a higher floor).
            data-view={searchV2 ? view : undefined}
            ref={toolbarRef}
            data-fit={toolbar.level}
          >
            {/* The view toggle leads, at the far left of every view — it is the
                one control that must never change address, and anchoring it to
                the start of the row is what guarantees that regardless of what
                sits beside it. List first and default: the page's question is
                "what is running", and the calendar is the drill-down for the
                scheduled subset of it. */}
            {/* Icon + label on each half, added 2026-08-18. The three words are
                short and near-identical in weight, so the row read as a block of
                text you had to actually read; a list, a set of columns and a
                calendar are shapes you recognise before you read anything. The
                labels stay — an icon-only switcher for a control this central
                would be recognition traded for guessing (design-principles §4)
                — and the marks are lucide's, at the same 14px every other glyph
                on this page uses (ScheduleCalendar's `icon`). */}
            {/* `schedule-view-seg` and the per-button `data-view` are the Tasks
                tour's anchors (platform/lib/tours/tasks.ts): three other
                controls in the app wear `.schedule-form-seg` (the calendar's
                range, the modal's Ends), so the shared class cannot name this
                one. Styling still hangs off `.schedule-form-seg`. */}
            {tabsDraft ? (
              <ViewTabsEditor
                tabs={tabsDraft}
                active={view}
                onPick={pickView}
                onChange={setTabsDraft}
                onCancel={cancelTabs}
                onDone={finishTabs}
                sortBy={sortBy}
                onSortBy={changeSort}
              />
            ) : (<>
            <div className="schedule-form-seg schedule-view-seg" role="radiogroup" aria-label="View">
              {/* The row is the reader's own (`tabs`); a view reached by URL that
                  is not on it is drawn at the end for as long as it is up, so
                  the active state always has a button to sit on. */}
              {(tabs.includes(view) ? tabs : [...tabs, view]).map((v) => (
                <button type="button"
                        key={v}
                        data-view={v}
                        title={VIEW_LABELS[v]}
                        className={"btn btn-secondary schedule-view-btn" + (view === v ? " is-active" : "")}
                        aria-pressed={view === v}
                        onClick={() => pickView(v)}>
                  {VIEW_ICONS[v]}
                  <span className="schedule-fit-lbl">
                    {VIEW_LABELS[v]}
                    {v === "calendar" && (
                      <span className="sidebar-count-chip sidebar-beta-chip schedule-beta-tag">Beta</span>
                    )}
                  </span>
                </button>
              ))}
            </div>
            {/* The tab editor's door: right beside the row it edits. */}
            <button type="button"
                    className="btn btn-secondary schedule-view-edit"
                    title="Edit views"
                    aria-label="Edit views"
                    onClick={openTabs}>
              {ICON_TUNE}
            </button>
            {/* THE OVERFLOW (Unit 7): drawn only once the ladder has taken the
                cog off the row (schedule.css rung 3), and it holds what the cog
                did. */}
            <ToolbarOverflow onEditViews={openTabs} />
            {/* Search, Status and Project, on ALL THREE views (2026-08-18). They
                used to be hidden on the calendar, on the argument that it
                answers "when" and a week with tasks filtered out of it is a week
                that lies. That reading did not survive contact: the filters are
                not a claim about what exists, they are how you read the page
                this minute — the same three lenses, and a person who has just
                narrowed the List to one project and switched to Calendar meant
                to keep looking at that project, not to be handed everything
                back. Views are lenses on one dataset (design-principles §1), and
                a control that vanishes when you change lens makes them read as
                three different pages.

                They sit AFTER the toggle, which owns the row's only auto margin,
                so nothing here can move either end of the bar. */}
            <TaskFilterControls
              filters={filters}
              projects={projects}
              home={home}
              onChange={setFilters}
              // The search's own status, inside the field: how many tasks the
              // words found (while there are words), and the spinner while
              // the conversations are still being searched.
              searchV2={searchV2}
              searchCount={searchOn ? shown.length : null}
              searchMessages={searchOn ? searchMessages : 0}
              searching={searchOn && searching}
              hideArchiveStatus={view === "calendar"}
              hideUpcomingStatus={view === "cards"}
              // The ladder's Project rung: one trigger instead of two, same rows
              // inside it, each under its own heading (shell/row-fit.ts
              // TOOLBAR_DROPS). Project loses its own control here and stays
              // REACHABLE, which is the difference between folding a filter and
              // taking it away.
              merged={toolbar.level >= TOOLBAR_MERGE_LEVEL}
            />
            {/* IN THE RAIL'S TASKS CARD TOO (owner, 2026-12-01: "add + new
                button in window A, new task popup window; let's not hide it" —
                it was left out there from 2026-11-08, when a + inside the
                card opened the modal over it). There it is the rail's own +
                door: the New task card as window A's popover (plus-card-store
                `openPlusDoor`). With no rail to open it, and on the page, the
                form is this page's — the host's, over the window, in a
                workspace tab (`askForm`). */}
            <button type="button" className="btn btn-primary schedule-new" aria-label="New task"
                    onClick={() => {
                      if (inCard && openPlusDoor()) return;
                      askForm({ kind: "new", at: null });
                    }}>
              +<span className="schedule-fit-lbl"> New task</span>
            </button>
            </>)}
          </div>

          {/* No chip row under the toolbar: each filter menu already carries its
              own count on its trigger (Status ①, Project ①), so a second row
              restating the same thing was duplication, not reassurance — and it
              only ever appeared for one of the two filters, which made the page
              look like it had lost the other. Clearing is where setting is: in
              the menu. */}
          {tasksFailed && (
            // One quiet line, not a banner: the form still works and only the
            // tasks are missing. Shown on the calendar too since 2026-08-18 —
            // its chips come from the same feed, so an empty week and an
            // unreadable one looked identical there.
            <p className="schedule-tv-note">Tasks could not be loaded.</p>
          )}

          <SearchQueryContext.Provider value={markQuery}>
            <TranscriptContext.Provider value={transcriptStore}>
              <SearchRankContext.Provider value={searchRank}>
                {!tasksLoaded ? (
                  // The view's own ghost, under the toolbar the schedule already let
                  // us draw: the page has its final shape from the first paint, and
                  // the reader can tell which view they are on before a row lands.
                  <TasksSkeleton view={view} />
                ) : view === "calendar" ? (
                  <ScheduleCalendar
                    emptyLabel={emptyLabel}
                    // The FILTERED set, same as the other two views get: the toolbar's
                    // three controls are live here now, and a filter that is shown but
                    // does nothing is worse than one that is hidden.
                    tasks={shown}
                    entries={entries}
                    queued={queued}
                    running={running}
                    onReload={reload}
                    onCreateAt={(t) => askForm({ kind: "new", at: t.getTime() })}
                    onEditEntry={editEntry}
                  />
                ) : view === "board" ? (
                  <TaskBoard
                    tasks={shown}
                    bulkSelect
                    selectionResetKey={selectionKey}
                    home={home}
                    onReload={reload}
                    onQueued={noteQueued}
                    // A draft card's press re-opens the form it was saved from —
                    // the same gesture, and the same callback, as the List row's.
                    onOpenDraft={openDraft}
                    // …and the Draft chip as a TAG here too: the filter is the List's
                    // and the Board's, on the one shared `TaskFilters`, so switching
                    // view keeps it and keeps the chip that turns it off.
                    onPickDraft={pickDraft}
                    draftOn={filters.draft}
                    missing={missing}
                    emptyLabel={emptyLabel}
                  />
                ) : view === "detailed" ? (
                  <TaskWorkspace
                    tasks={shown}
                    resetKey={selectionKey}
                    allTasks={inScope}
                    emptyLabel={emptyLabel}
                    home={home}
                    onReload={reload}
                    onNewTask={() => askForm({ kind: "new", at: null })}
                    onOpenDraft={openDraft}
                  />
                ) : view === "cards" ? (
                  <TaskCards
                    emptyLabel={emptyLabel}
                    // The FILTERED set, like every other view: Cards only ORDERS it
                    // (tasks-lib.cardsForTasks — every lane, Archive last), and a
                    // Project, Status or Search the reader set on another view is a
                    // lens they meant to keep — the same argument that put the
                    // toolbar on the calendar.
                    tasks={shown}
                    bulkSelect
                    selectionResetKey={selectionKey}
                    home={home}
                    onReload={reload}
                    // The folder chip in a card's head is the List row's filter tag
                    // (Akshil, 2026-09-05): same handler, same pinned state.
                    onPickProject={pickProject}
                    pinnedProjects={filters.projects}
                    // …and the Draft chip is a TAG here too (Akshil, 2026-09-12), the
                    // same handler and the same shared `TaskFilters` the List and the
                    // Board press: three views, one filter, one gesture to set it and
                    // one to let it go.
                    onPickDraft={pickDraft}
                    draftOn={filters.draft}
                    missing={missing}
                  />
                ) : (
                  <TaskList
                    // One instance PER VIEW (Bugbot, #1704): List, Time, Project and
                    // PR order the rows differently, so a shared instance carried the
                    // scroll offset, the reveal band and the list memory across a
                    // switch and landed mid-list on the wrong tasks. Each view keeps
                    // its own memory (tasks-lib.listMemoryKey).
                    key={view}
                    tasks={shown}
                    bulkSelect
                    selectionResetKey={selectionKey}
                    // Time / Project / PR are this List cut into sections.
                    groupBy={groupOfView(view)}
                    sortBy={sortBy}
                    onNewTaskIn={(folder) => askForm({ kind: "new", at: null, folder })}
                    home={home}
                    missing={missing}
                    // The rows NEVER fold their marks while the panel is up
                    // (Akshil, 2026-09-15): the moment the frame is narrower than the
                    // column, the list scrolls sideways to whatever the widest row
                    // needs instead of hiding anything. The same switch the frame
                    // writes as `data-floored` below, so the stylesheet and the fit
                    // ladder can never disagree.
                    floored={scrolls}
                    // A failed poll empties `tasks` too, and the List cannot tell that
                    // apart from a filter that matched nothing — but it must, because
                    // one is a reason to forget where the reader was and the other is
                    // a reason to hold onto it. See `stale` in TaskList.
                    stale={tasksFailed}
                    onEditEntry={editEntry}
                    // …and the draft row's press, which opens the same card on the
                    // form the row is carrying rather than on a stored entry.
                    onOpenDraft={openDraft}
                    // …and the thread's leading draft line, when the words it is
                    // quoting are in the form bound to that conversation rather than
                    // in its composer — the chat holds nothing of those, so that
                    // press has to reopen the card instead (Bugbot, PR #1126).
                    onOpenBoundDraft={openBoundDraft}
                    // The folder chip as a TAG: pressing one narrows the page to that
                    // project, pressing the pinned one again clears it. It REPLACES
                    // the project selection rather than adding to it — the gesture
                    // means "show me this folder", and a press that quietly widened
                    // an existing selection would be the opposite of what it looks
                    // like. Everything else about the filters is left alone, so a
                    // status or a search already on stays on.
                    onPickProject={pickProject}
                    // Which project the page is pinned to — so the chip survives the
                    // filter that makes every row agree, and shows that it is on.
                    pinnedProjects={filters.projects}
                    // The Draft chip, the same way: pressing one keeps only the rows
                    // carrying unsent words, pressing it again lets them all back.
                    onPickDraft={pickDraft}
                    draftOn={filters.draft}
                    // Cancelling a message changes server state. The 20s poll would
                    // catch it anyway, so this is about the row not looking stuck for
                    // twenty seconds, not about correctness.
                    onReload={reload}
                    // A Skip pressed on a row paints the row before the poll agrees —
                    // the same claim the Board's drag makes, held by the page so it
                    // survives the view the press was made in (see `queueOverrides`).
                    onQueued={noteQueued}
                    emptyLabel={emptyLabel}
                  />
                )}
              </SearchRankContext.Provider>
            </TranscriptContext.Provider>
          </SearchQueryContext.Provider>
        </section>
      )}

      {modal}
    </div>
  );

  // THE HOST'S DIALOG COPY draws the form and nothing else.
  if (dialog) return <>{modal}</>;
  // THE TASKS TAB: its views read the panel's chat as the peeked row.
  if (wsTab) return <CardPeekContext.Provider value={tabPeek}>{page}</CardPeekContext.Provider>;
  if (!peekable) return page;

  /* THE UNFILTERED SET, not `shown`: a filter is a lens on the page, not a
     statement about which conversation may be open, and narrowing the list
     under an open panel must not close it (or, worse, make its task look
     deleted to `settlePeek`). `loaded` is what turns "no such task" from a
     wait into an answer. */
  const panel = (
    <TaskPeek
      tasks={inScope}
      loaded={tasksLoaded}
      home={home}
      missing={missing}
      onReload={reload}
    />
  );

  // INSIDE ANOTHER FRAME (the app page's Tasks tab): the page is drawn bare and
  // the panel goes to the row the app page holds, as the frame's sibling — the
  // same DOM shape `/tasks` builds below, arrived at from the other side.
  //
  // KEYED ON THE SCOPE, NOT ON THE SLOT. The row element reaches this page
  // through a ref-fed state one commit after the app page first draws it, so
  // on that first render the slot is still null — and a page that drew its
  // own frame whenever the slot was missing would mount a second
  // `.tasks-frame` INSIDE the app page's for one commit (two baselines
  // measured, two observers) before tearing it down. Scoped, this page never
  // draws a frame: a missing slot is a panel that waits one paint, nothing
  // more.
  //
  // ONE ROOT SHAPE, slot or no slot: a bare `page` on the first commit and a
  // fragment around it on the next is a root-type change React answers with a
  // remount of the whole tasks tree (Bugbot). The fragment is always there;
  // only the portal inside it comes and goes.
  if (scope && !scope.ownFrame) {
    return (
      <>
        {page}
        {slot ? createPortal(panel, slot) : null}
      </>
    );
  }

  // THE PAIR (design.md, Layout model): one flex row holding the frame and the
  // peek as DOM siblings — TaskPeekFrame.tsx has the arithmetic.
  return (
    <TaskPeekFrame peekable peek={panel}>
      {page}
    </TaskPeekFrame>
  );
}
