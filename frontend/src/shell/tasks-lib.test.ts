// The Tasks page's rules, without a DOM: the accordion's Show-more state, the
// per-message unread bookkeeping, the board's drag legality, filtering, and the
// one ordering promise the client makes (it keeps the server's).
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Task, TaskMessage, TaskPulseTask } from "@platform/lib/api";
import type { PrState } from "@platform/lib/prStatus";
import {
  BOARD_COLUMNS,
  BOARD_LANES,
  chatPaneUrl,
  laneOf,
} from "./schedule-lib";
import type { BoardColumn } from "./schedule-lib";
import {
  DRAFT_CHIP,
  laneCountLabel,
  laneSplitAt,
  LIST_MEMORY_KEY,
  listMemoryKey,
  LANE_SPLIT_LABEL,
  messageState,
  ALL_MESSAGES,
  attentionRows,
  IMMINENT,
  JUST_NOW,
  EMPTY_FILTERS,
  LANE_SORTS,
  MESSAGE_ANCHOR_PARAM,
  NO_TIME,
  PREVIEW_MESSAGES,
  UNREAD_LABEL,
  filingIntent,
  ERASE_BLOCKED_HINT,
  eraseBlocked,
  basename,
  canCancel,
  CARD_PAGE,
  CARD_LANES,
  cardKey,
  taskChatDoor,
  cardsForTasks,
  BASE_VIEWS,
  DEFAULT_VIEW_TABS,
  GROUP_VIEWS,
  TASK_VIEWS,
  flattenGroups,
  groupOfView,
  groupRows,
  activityAt,
  ACTIVITY_SLACK_SEC,
  defaultViewFacets,
  LANES_BUT_ARCHIVE,
  LANES_BUT_UPCOMING,
  groupFoldKeys,
  openOnFirstVisit,
  parseSeededViews,
  parseViewFilters,
  seedCollapsedGroups,
  sectionsHolding,
  groupSize,
  parseViewTabs,
  flattenGroupRefs,
  prKey,
  prOfTask,
  prRefOf,
  prRefsOf,
  prUrl,
  canRunNow,
  cancelIntent,
  carryMarkToHeld,
  dayLabel,
  draftHeldByPeek,
  draftRing,
  draftTag,
  dropAction,
  dropLanes,
  filterTasks,
  emptyTasksLabel,
  filtersForView,
  firstLine,
  groupByColumn,
  applyQueueOverrides,
  expireQueueOverrides,
  NO_QUEUE_OVERRIDES,
  skipLine,
  skipLineOverrides,
  skippedOverride,
  withQueueOverride,
  withQueueOverrides,
  hasActiveFilters,
  hasDraft,
  isChatDraftTask,
  draftUpdatedAt,
  heldMessages,
  isAllRead,
  isDraggable,
  isExpandable,
  isFailedTask,
  needsAttention,
  attentionCaption,
  needsYouCaption,
  failedCaption,
  usageLimitCaption,
  isMessageRunning,
  isRunningNow,
  isRunningIn,
  taskFile,
  activeMessage,
  hasStarted,
  isPastDue,
  isUnread,
  isUpcomingTask,
  laneCollapsed,
  laneRolledUp,
  laneUnread,
  LIST_ORDER,
  showsRowActions,
  sortForList,
  laneTime,
  lastRunAt,
  markAllRead,
  markObservation,
  markRead,
  markReadIntent,
  messageEditEntry,
  messageHref,
  messageStamp,
  messageTime,
  messageTone,
  threadRunning,
  threadTone,
  messageWhenTitle,
  nextRunChip,
  nextRunRepeats,
  ringFailed,
  nextMessageId,
  nextRunAt,
  openMessageHref,
  openThreadIntent,
  opensElsewhere,
  peekOpenable,
  dayPill,
  popoverPill,
  parseLaneChoices,
  parseListMemory,
  projectMatches,
  chipEntry,
  chipSite,
  heldProjects,
  projectFilterOptions,
  projectName,
  projectOptions,
  taskSite,
  relativeWhen,
  ranOffSchedule,
  scheduledMark,
  readKey,
  settleMarkAllRead,
  resendTarget,
  runNowIntent,
  runNowTarget,
  sendDraftAction,
  soleMessage,
  spansProjects,
  sortLane,
  taskColumn,
  taskHref,
  taskChatTarget,
  taskHomeTarget,
  taskRunIntent,
  rowRunIntent,
  taskUnread,
  taskUnreadLabel,
  taskWhen,
  taskWhenFor,
  createdAt,
  readTaskSort,
  writeTaskSort,
  TASKS_SORT_KEY,
  threadView,
  tildePath,
  toggleExpanded,
  unmarkAllRead,
  unmarkRead,
  unreadMarker,
  upcomingEditEntry,
  viewFromSearch,
  viewUrl,
  mergeTaskChanges,
  taskIdentity,
  taskListKeys,
  provisionalTasks,
  emptyPaneFailed,
  emptyPaneText,
  cardTitleLine,
  BACKGROUND_LABEL,
  inFlight,
  taskMatches,
  taskTextMatches,
  boardLane,
  jobBadge,
  jobCountLabel,
  liveJobRow,
  liveJobs,
  VIEW_LABELS,
  stuckRetryAction,
} from "./tasks-lib";

// 2026-08-16 is a Sunday; 2026-08-10 a Monday.
const NOW = Date.parse("2026-08-16T12:00:00");

function msg(over: Partial<TaskMessage> = {}): TaskMessage {
  return {
    message_id: "MSG-001",
    kind: "scheduled",
    body: "pull today's news",
    at: Math.floor(Date.parse("2026-08-16T09:00:00") / 1000),
    // Ran when it was due — the ordinary case, and the one that prints no note.
    ran_at: Math.floor(Date.parse("2026-08-16T09:00:00") / 1000),
    state: "sent",
    unread: false,
    entry_id: "e1",
    template_id: "",
    turn: "done",
    anchor: "uuid-1",
    ...over,
  };
}

/** A task with `n` messages, MSG-n newest first, as the server sends them. */
function task(over: Partial<Task> = {}, n = 1): Task {
  const messages: TaskMessage[] = [];
  for (let i = n; i >= 1; i--) {
    messages.push(msg({ message_id: `MSG-${String(i).padStart(3, "0")}` }));
  }
  return {
    key: "sess-1",
    task_id: "TASK-002",
    project: "/Users/me/Desktop/fused",
    target: "/Users/me/Desktop/fused",
    session_id: "sess-1",
    title: "Pull today's news",
    title_source: "ai",
    description: "",
    // The run settings a task carries; "" is "chose neither", which is what
    // every fixture here is unless it says otherwise.
    model: "",
    effort: "",
    status: "done",
    failed: false,
    live: false,
    unread: 0,
    last_active: Math.floor(NOW / 1000),
    message_count: n,
    // The server only ever sends the three newest on the listing path.
    messages: messages.slice(0, PREVIEW_MESSAGES),
    ...over,
  };
}

/** What Show more fetches: the WHOLE thread, newest first, ids exactly as the
 * server formats them (`MSG-nnn`) so the listing's copy of a message and the
 * fetch's copy are the same message. */
function thread(n: number, over: Partial<TaskMessage> = {}): TaskMessage[] {
  const messages: TaskMessage[] = [];
  for (let i = n; i >= 1; i--) {
    messages.push(msg({ message_id: `MSG-${String(i).padStart(3, "0")}`, ...over }));
  }
  return messages;
}

// ---- the accordion: 1 / 3 / 12 messages --------------------------------------

describe("threadView", () => {
  it("shows one sub-item and owes no fetch for a one-message task", () => {
    const view = threadView(task({}, 1));
    expect(view.messages.length).toBe(1);
    expect(view.more).toBe(false);
    expect(view.hidden).toBe(0);
  });

  it("shows three and owes no fetch at exactly three", () => {
    const view = threadView(task({}, 3));
    expect(view.messages.map((m) => m.message_id)).toEqual([
      "MSG-003", "MSG-002", "MSG-001",
    ]);
    expect(view.more).toBe(false);
  });

  it("owes a fetch at twelve, and says how many are still missing", () => {
    // `more` used to mean "draw the Show more button" and now means "send for the
    // rest" — same question, same answer, different reader (there is no button
    // since 2026-08-18). `hidden` is what the loading line names while the trip
    // is in flight, so three rows of a twelve-message thread do not read as all
    // of it.
    const view = threadView(task({}, 12));
    expect(view.messages.length).toBe(PREVIEW_MESSAGES);
    expect(view.more).toBe(true);
    expect(view.hidden).toBe(9);
  });

  it("REPLACES the preview with the loaded thread rather than appending", () => {
    const t = task({}, 12);
    const view = threadView(t, thread(12));
    expect(view.messages.length).toBe(12);
    expect(new Set(view.messages.map((m) => m.message_id)).size).toBe(12);
    expect(view.more).toBe(false);
  });

  // The fetched thread is read ONCE and `more` is false afterwards, so nothing
  // ever refetches it — which used to freeze an expanded thread at the instant it
  // was fetched. The listing row is still polled, so it is the fresher of the two
  // about the three it carries, and anything it has that the fetch does not is a
  // message that arrived since.
  it("leads with a message that arrived after the fetch", () => {
    const fetched = thread(12);
    const t: Task = {
      ...task({ message_count: 13 }, 13),
      messages: [
        msg({ message_id: "MSG-013", unread: true }),
        msg({ message_id: "MSG-012" }),
        msg({ message_id: "MSG-011" }),
      ],
    };
    const view = threadView(t, fetched);
    expect(view.messages.map((m) => m.message_id).slice(0, 2))
      .toEqual(["MSG-013", "MSG-012"]);
    expect(view.messages.length).toBe(13);
    expect(new Set(view.messages.map((m) => m.message_id)).size).toBe(13);
  });

  it("takes the LISTING's copy of a message the fetch also holds", () => {
    // The fetch said unread; the poll since has seen it read. Two copies of one
    // message, and the newer answer is the one the row draws.
    const fetched = thread(12).map((m) =>
      m.message_id === "MSG-012" ? { ...m, unread: true } : m,
    );
    const t: Task = {
      ...task({}, 12),
      messages: [
        msg({ message_id: "MSG-012", unread: false }),
        msg({ message_id: "MSG-011" }),
        msg({ message_id: "MSG-010" }),
      ],
    };
    const view = threadView(t, fetched);
    expect(view.messages.length).toBe(12);
    expect(view.messages[0].message_id).toBe("MSG-012");
    expect(view.messages[0].unread).toBe(false);
  });

  it("holds nothing but the window before Show more has run", () => {
    const t = task({}, 12);
    expect(heldMessages(t).map((m) => m.message_id)).toEqual([
      "MSG-012", "MSG-011", "MSG-010",
    ]);
    expect(heldMessages(t, thread(12)).length).toBe(12);
  });

  it("trusts message_count, not the preview length, for 'is there more?'", () => {
    // A server that sent fewer than three but claims more still gets a button.
    expect(threadView({ ...task({}, 1), message_count: 4 }).more).toBe(true);
    // ...and one that claims fewer than it sent never goes negative.
    expect(threadView({ ...task({}, 3), message_count: 1 }).hidden).toBe(0);
  });
});

// ---- which rows are accordions at all ----------------------------------------
// "empty task (1 msg only) should not have dropdown" (Akshil, 2026-08-17). A
// thread of one drew a single message row under the task row whose title was the
// same words, so the chevron offered a press that revealed a restatement. Zero is
// the same case. The number asked has to be the SERVER's, or the answer is wrong
// on precisely the tasks with most to show.

describe("isExpandable", () => {
  it("offers no disclosure at zero or one message, and one from two up", () => {
    // Nothing to reveal: a pending task that has never run, and a thread whose one
    // message the row above is already showing.
    expect(isExpandable(task({}, 0))).toBe(false);
    expect(isExpandable(task({}, 1))).toBe(false);
    // Two is a thread.
    expect(isExpandable(task({}, 2))).toBe(true);
    expect(isExpandable(task({}, 3))).toBe(true);
    expect(isExpandable(task({}, 40))).toBe(true);
  });

  it("opens a one-message task that is holding a draft, and only then", () => {
    // The expanded thread leads with the composer's unsent words, so a draft is
    // the second voice a single message lacked (Akshil, 2026-09-12). Without one
    // the row stays a leaf; a pending task that never ran stays a leaf even with
    // words in its box, because there is no thread to lead.
    const holding = { preview: "one more thing", updated_at: 1 };
    expect(isExpandable({ ...task({}, 1), draft: holding })).toBe(true);
    expect(isExpandable({ ...task({}, 1), draft: null })).toBe(false);
    expect(isExpandable({ ...task({}, 0), draft: holding })).toBe(false);
  });

  it("asks message_count, never the tail the client happens to hold", () => {
    // The listing sends at most PREVIEW_MESSAGES, and can send fewer or none at
    // all. Counting what we hold would call this forty-message task a leaf and
    // hide the chevron on the row with the most to open.
    expect(isExpandable({ ...task({}, 40), messages: [] })).toBe(true);
    expect(isExpandable({ ...task({}, 40), messages: [msg({})] })).toBe(true);
    // And the same number the Show more button is arithmetic over, so the chevron
    // and "Show N more" cannot disagree about the thread's length.
    const long = { ...task({}, 40), messages: [msg({})] };
    expect(threadView(long).more).toBe(true);
    // The converse: a tail longer than the count claims is still not a thread, so
    // the two never contradict each other in that direction either.
    const shrunk = { ...task({}, 3), message_count: 1 };
    expect(isExpandable(shrunk)).toBe(false);
    expect(threadView(shrunk).more).toBe(false);
  });
});

describe("toggleExpanded", () => {
  it("starts collapsed and flips one key at a time, without mutating", () => {
    const a = new Set<string>();
    const b = toggleExpanded(a, "t1");
    expect(a.has("t1")).toBe(false); // untouched
    expect(b.has("t1")).toBe(true);
    const c = toggleExpanded(b, "t2");
    expect([...c].sort()).toEqual(["t1", "t2"]);
    expect(toggleExpanded(c, "t1").has("t1")).toBe(false);
    expect(toggleExpanded(c, "t1").has("t2")).toBe(true);
  });
});

// ---- unread ------------------------------------------------------------------

describe("unread", () => {
  const three = (): Task => ({
    ...task({ unread: 3 }, 3),
    messages: [
      msg({ message_id: "MSG-003", unread: true }),
      msg({ message_id: "MSG-002", unread: true }),
      msg({ message_id: "MSG-001", unread: true }),
    ],
  });

  it("counts what the server said before anything is clicked", () => {
    expect(taskUnread(three(), new Set())).toBe(3);
  });

  it("marking one read leaves the older ones unread", () => {
    const t = three();
    const read = markRead(new Set<string>(), t.key, "MSG-003");
    expect(isUnread(t.key, t.messages[0], read)).toBe(false);
    expect(isUnread(t.key, t.messages[1], read)).toBe(true);
    expect(isUnread(t.key, t.messages[2], read)).toBe(true);
    expect(taskUnread(t, read)).toBe(2);
  });

  it("never double-counts a message that was already read", () => {
    const t = three();
    let read = markRead(new Set<string>(), t.key, "MSG-003");
    read = markRead(read, t.key, "MSG-003");
    expect(taskUnread(t, read)).toBe(2);
    // A message the server already called read costs nothing when clicked — read
    // off a WINDOW (three of twelve), which is the arm this arithmetic serves.
    const window = { ...three(), unread: 12, message_count: 12 };
    const seen = {
      ...window,
      messages: window.messages.map((m) => ({ ...m, unread: false })),
    };
    expect(taskUnread(seen, markRead(read, t.key, "MSG-002"))).toBe(12);
  });

  // The marker LEADS the row now, and the word beside it is gone. Both halves
  // matter: the slot is asked about on every message (a blank one holds the
  // column open on read rows) and the word survives only as the dot's
  // accessible name.
  it("marks the row itself, and names it for a screen reader", () => {
    const t = three();
    expect(unreadMarker(t.key, t.messages[0], new Set())).toEqual({
      unread: true,
      label: UNREAD_LABEL,
    });
    expect(UNREAD_LABEL.toLowerCase()).toBe("unread");
  });

  it("returns a blank, unnamed marker for a read message", () => {
    const t = three();
    const read = markRead(new Set<string>(), t.key, "MSG-003");
    // Locally cleared...
    expect(unreadMarker(t.key, t.messages[0], read)).toEqual({ unread: false, label: "" });
    // ...and the server's own answer, once the poll catches up.
    const seen = msg({ message_id: "MSG-003", unread: false });
    expect(unreadMarker(t.key, seen, new Set())).toEqual({ unread: false, label: "" });
  });

  it("agrees with isUnread on every message, so the row cannot say two things", () => {
    const t = three();
    const read = markRead(new Set<string>(), t.key, "MSG-002");
    for (const m of t.messages) {
      expect(unreadMarker(t.key, m, read).unread).toBe(isUnread(t.key, m, read));
    }
  });

  it("does not go negative when the poll has already caught up", () => {
    // The window arm, where the count is the server's number less what we
    // discounted: it can be driven past zero and must clamp there.
    const t = { ...three(), unread: 0, message_count: 12 };
    expect(taskUnread(t, markRead(new Set<string>(), t.key, "MSG-003"))).toBe(0);
  });

  // Show more replaces the window with the whole thread, and the server's own
  // `unread` is deliberately approximate ("the Show-more endpoint is exact" —
  // _unread_count). So once we hold all of it, the count IS the dots: same
  // predicate, same list the rows are drawn from, and no way for the badge and
  // the rail to disagree.
  it("counts the thread itself once it holds every message of it", () => {
    const t = { ...three(), unread: 12, message_count: 3 };
    // Nothing marked: three flags, three dots, three on the badge — the server's
    // stale 12 does not get to outvote the thread in our hands.
    expect(taskUnread(t, new Set())).toBe(3);
    expect(taskUnread(t, markRead(new Set<string>(), t.key, "MSG-002"))).toBe(2);
  });

  it("keys reads per task — MSG-001 exists in every thread", () => {
    expect(readKey("a", "MSG-001")).not.toBe(readKey("b", "MSG-001"));
    const t = three();
    const other = markRead(new Set<string>(), "some-other-task", "MSG-003");
    expect(taskUnread(t, other)).toBe(3);
  });

  // The task row's own mark, which is now a DOT and nothing else (Akshil,
  // 2026-08-17: "only show a single dot like the notification that we show").
  // It printed a number for a day — `8`, `13`, `211` — and no reader ever spent
  // the digits: the only question a task's total answers is "is there anything
  // new in here?".
  it("says nothing at all when there is nothing unread", () => {
    // Null is what stops a dot being drawn: unlike the message row's old leading
    // slot there is no column here to hold open, so an empty mark would just be a
    // gap between the title and whatever follows it.
    expect(taskUnreadLabel(0)).toBe(null);
    expect(taskUnreadLabel(-1)).toBe(null);
  });

  it("keeps the real COUNT in the accessible name, uncapped, though nothing prints it", () => {
    // Dropping the number from the ink must not drop it from the name — that
    // would be losing the fact rather than not printing it. And there is no cap
    // any more: the old "99+" existed because three digits do not fit a 16px
    // chip, and a tooltip has no such problem.
    //
    // No noun, and the same shape at one (2026-08-18). The same label now names a
    // task's unread MESSAGES and a lane's unread TASKS, so a noun would have to
    // change with the container while the mark carrying it did not — two
    // vocabularies for one glyph, which is the thing this whole mark exists to
    // stop being.
    expect(taskUnreadLabel(1)).toBe("1 unread");
    expect(taskUnreadLabel(3)).toBe("3 unread");
    expect(taskUnreadLabel(211)).toBe("211 unread");
    expect(taskUnreadLabel(1234)).toBe("1234 unread");
  });

  it("names the task's mark the way it names a message's — for a reader", () => {
    // The message marker announces "Unread"; the task's announces how many are.
    // Both are names, neither is a bare glyph.
    expect(taskUnreadLabel(3)).toContain(UNREAD_LABEL.toLowerCase());
  });

  it("discounts against the LOADED thread once Show more has run", () => {
    const t = { ...three(), unread: 12, message_count: 12 };
    const full = [
      msg({ message_id: "MSG-012", unread: true }),
      msg({ message_id: "MSG-011", unread: true }),
    ];
    expect(taskUnread(t, markRead(new Set<string>(), t.key, "MSG-011"), full)).toBe(11);
  });

  // Clearing the WHOLE task, from the row's own button. The local half has to
  // cover messages this component has never held — the row lists three of 89 —
  // which is why it is one sentinel rather than an id per message.
  it("clears a whole task at once, including the messages it never held", () => {
    const t = { ...three(), unread: 89, message_count: 89 };
    const read = markAllRead(new Set<string>(), t);
    expect(isAllRead(read, t)).toBe(true);
    // Not 86: discounting only the loaded three would leave the row still
    // claiming most of a count the press just cleared.
    expect(taskUnread(t, read)).toBe(0);
    for (const m of t.messages) {
      expect(isUnread(t.key, m, read)).toBe(false);
      expect(unreadMarker(t.key, m, read).unread).toBe(false);
    }
  });

  it("clears only the task it was asked about", () => {
    const t = three();
    const elsewhere = markAllRead(new Set<string>(), { ...three(), key: "other" });
    expect(taskUnread(t, elsewhere)).toBe(3);
    expect(isUnread(t.key, t.messages[0], elsewhere)).toBe(true);
  });

  it("keeps the whole-task mark and a per-message one apart", () => {
    // The sentinel occupies the message-id slot, so it must be a shape no thread
    // can produce — and marking one message must never read as marking all.
    expect(ALL_MESSAGES).not.toMatch(/^MSG-/);
    const t = three();
    expect(isAllRead(markRead(new Set<string>(), t.key, "MSG-003"), t)).toBe(false);
    expect(taskUnread(t, markRead(new Set<string>(), t.key, "MSG-003"))).toBe(2);
  });
});

// ---- the whole-task mark, and what retires it ---------------------------------
// The optimism used to be a lasting `*` sentinel that isUnread and taskUnread
// read as absolute, with nothing that ever removed it: a refused write left the
// row looking read with its own Mark read button gone, a server still reporting
// unread was ignored, and a message arriving afterwards was invisible until the
// List remounted. It is an override of a KNOWN-STALE VALUE, so it is stamped
// with that value and it can be taken back.

describe("the whole-task mark", () => {
  const long = (over: Partial<Task> = {}): Task => ({
    ...task({ unread: 89, message_count: 89 }, 3),
    messages: [
      msg({ message_id: "MSG-089", unread: true }),
      msg({ message_id: "MSG-088", unread: true }),
      msg({ message_id: "MSG-087", unread: true }),
    ],
    ...over,
  });

  it("clears instantly — the whole point, and the 20s poll is what it hides", () => {
    const t = long();
    const read = markAllRead(new Set<string>(), t);
    // The count goes, including the 86 outside the window...
    expect(taskUnread(t, read)).toBe(0);
    // ...the dots of the three it holds go...
    for (const m of t.messages) expect(unreadMarker(t.key, m, read).unread).toBe(false);
    // ...and the button removes itself on its own press.
    expect(markReadIntent(t, read)).toBe(null);
  });

  it("puts the dots AND the button back when the write is refused", () => {
    const t = long();
    const marked = markAllRead(new Set<string>(), t);
    // What the component does in its catch: roll back what the press wrote.
    const back = unmarkAllRead(marked, t.key, t.messages);
    expect(taskUnread(t, back)).toBe(89);
    for (const m of t.messages) expect(unreadMarker(t.key, m, back).unread).toBe(true);
    // Without this the row had no retry at all: the count was 0, so the button
    // that would have tried again was not drawn.
    expect(markReadIntent(t, back)!.unread).toBe(89);
  });

  it("rolls back the sentinel whatever observation it was stamped with", () => {
    // A poll landed while the request was in flight, so the mark is already
    // inert — but inert is not gone, and the same numbers could come round again.
    const t = long();
    const marked = markAllRead(new Set<string>(), t);
    const back = unmarkAllRead(marked, t.key, t.messages);
    expect([...back].some((k) => k.includes(ALL_MESSAGES))).toBe(false);
  });

  it("lets a poll that still reports unread win", () => {
    const t = long();
    const read = markAllRead(new Set<string>(), t);
    // The next poll is a FRESH read of the server: it marked the three we held
    // and something else is unread. Nothing about the earlier press may hide it.
    const polled: Task = {
      ...long(),
      unread: 4,
      messages: [
        msg({ message_id: "MSG-093", unread: true }),
        msg({ message_id: "MSG-089", unread: false }),
        msg({ message_id: "MSG-088", unread: false }),
      ],
    };
    expect(isAllRead(read, polled)).toBe(false);
    expect(taskUnread(polled, read)).toBe(4);
    expect(markReadIntent(polled, read)).not.toBe(null);
  });

  it("shows a message that arrives AFTER the mark, without a remount", () => {
    const t = long();
    const read = markAllRead(new Set<string>(), t);
    const arrived = msg({ message_id: "MSG-090", unread: true });
    // The id is one the press never wrote, so the dot draws on its own — this is
    // what the wildcard could not do, because it could not name a message.
    expect(isUnread(t.key, arrived, read)).toBe(true);
    expect(unreadMarker(t.key, arrived, read).unread).toBe(true);
    // And the row it lands on counts it: the observation the mark was stamped
    // with is not the one the server is quoting any more.
    const polled: Task = { ...long(), unread: 1, messages: [
      arrived,
      msg({ message_id: "MSG-089", unread: false }),
      msg({ message_id: "MSG-088", unread: false }),
    ] };
    expect(taskUnread(polled, read)).toBe(1);
  });

  it("keeps the mark while the server is still quoting the value it overrode", () => {
    // The poll that predates the write says exactly what the press corrected, and
    // that one is the whole reason the local set exists.
    const t = long();
    const read = markAllRead(new Set<string>(), t);
    expect(taskUnread(long(), read)).toBe(0);
    // A different count is a different read, even when it is HIGHER.
    expect(taskUnread({ ...long(), unread: 90 }, read)).toBeGreaterThan(0);
  });

  it("stamps the count AND the ids, so a swap does not read as no change", () => {
    const t = long();
    const one = markObservation(t);
    // Same count, different set: one was read, one arrived.
    const swapped: Task = { ...long(), messages: [
      msg({ message_id: "MSG-090", unread: true }),
      msg({ message_id: "MSG-089", unread: true }),
      msg({ message_id: "MSG-088", unread: true }),
    ] };
    expect(markObservation(swapped)).not.toBe(one);
    expect(isAllRead(markAllRead(new Set<string>(), t), swapped)).toBe(false);
  });

  it("reads the server's own answer to the mark, instead of dropping it", () => {
    const t = long();
    const marked = markAllRead(new Set<string>(), t);
    // 0 left: the optimism was right, and nothing moves.
    expect(settleMarkAllRead(marked, t.key, t.messages, { unread: 0 })).toBe(marked);
    expect(taskUnread(t, settleMarkAllRead(marked, t.key, t.messages, { unread: 0 })))
      .toBe(0);
    // Something arrived while the request was in flight. The server says the row
    // is not clear, so the row says so too — over-reporting for one poll can only
    // show news that exists; hiding it cannot.
    const settled = settleMarkAllRead(marked, t.key, t.messages, { unread: 2 });
    expect(taskUnread(t, settled)).toBe(89);
    expect(markReadIntent(t, settled)).not.toBe(null);
  });

  it("leaves the per-message mark alone — it was already sound", () => {
    // Concrete id, not a wildcard: it cannot hide a message it has never named,
    // and it retires itself once the server agrees. What it lacked was the way
    // back, which is unmarkRead.
    const t = long();
    const read = markRead(new Set<string>(), t.key, "MSG-089");
    expect(isUnread(t.key, t.messages[0], read)).toBe(false);
    expect(isUnread(t.key, msg({ message_id: "MSG-090", unread: true }), read)).toBe(true);
    // The server has caught up: the local entry stops discounting anything
    // rather than double-counting the message it was about.
    const caught: Task = { ...long(), unread: 88, messages: [
      msg({ message_id: "MSG-089", unread: false }),
      msg({ message_id: "MSG-088", unread: true }),
      msg({ message_id: "MSG-087", unread: true }),
    ] };
    expect(taskUnread(caught, read)).toBe(88);
    // And the refused write gives the dot back.
    const back = unmarkRead(read, t.key, "MSG-089");
    expect(isUnread(t.key, t.messages[0], back)).toBe(true);
    expect(taskUnread(t, back)).toBe(89);
  });

  it("never mutates the set it was handed", () => {
    const t = long();
    const before = new Set<string>();
    const marked = markAllRead(before, t);
    expect(before.size).toBe(0);
    unmarkAllRead(marked, t.key, t.messages);
    expect(marked.size).toBeGreaterThan(0);
    expect(isAllRead(marked, t)).toBe(true);
  });
});

// ---- the mark, and the thread Show more fetched ---------------------------------
// The bug the fix above left behind. Its two halves were each right: isUnread
// stopped consulting the sentinel (a wildcard cannot name a message, which is why
// an arrival was invisible), and the OBSERVATION is stamped off the listing row
// only (stamping the fetched thread would retire a mark that is still true). What
// was missed is that the sentinel and the concrete ids answer different questions:
// the observation is what the SERVER LAST SAID, the ids are what is ON SCREEN. So
// pressing Show more and then Mark read zeroed the count through the sentinel and
// left 86 lit dots that no key could ever take back — and `more` is false by then,
// so nothing refetched them.

describe("the whole-task mark over a fetched thread", () => {
  /** The listing row for a long thread: three of 89, all unread. */
  const listing = (over: Partial<Task> = {}): Task => ({
    ...task({ unread: 89, message_count: 89 }, 3),
    messages: [
      msg({ message_id: "MSG-089", unread: true }),
      msg({ message_id: "MSG-088", unread: true }),
      msg({ message_id: "MSG-087", unread: true }),
    ],
    ...over,
  });
  /** What Show more brings back before the mark: all 89, all unread. */
  const fetched = () => thread(89, { unread: true });

  it("Show more then Mark read leaves NO dot in the thread, and a zero count", () => {
    const t = listing();
    const held = heldMessages(t, fetched());
    expect(held.length).toBe(89);
    const read = markAllRead(new Set<string>(), t, held);
    expect(taskUnread(t, read, held)).toBe(0);
    for (const m of held) expect(unreadMarker(t.key, m, read).unread).toBe(false);
    expect(markReadIntent(t, read, held)).toBe(null);
    // And the witness for why `held` is passed at all: ids off the listing window
    // clear three of 89 and the sentinel zeroes the count over the other 86.
    const narrow = markAllRead(new Set<string>(), t);
    expect(held.filter((m) => isUnread(t.key, m, narrow)).length).toBe(86);
    expect(taskUnread(t, narrow, held)).toBe(0);
  });

  it("Mark read then Show more does not resurrect the dots the mark covered", () => {
    // The reverse order, and the same lie from the other side: the fetch is a READ
    // of the value the press overrode — the server had not applied the write when
    // it composed this thread — so 86 messages arrive flagged unread.
    const t = listing();
    const marked = markAllRead(new Set<string>(), t);
    const thread89 = fetched();
    const carried = carryMarkToHeld(marked, t, thread89);
    const held = heldMessages(t, thread89);
    for (const m of held) expect(unreadMarker(t.key, m, carried).unread).toBe(false);
    expect(taskUnread(t, carried, held)).toBe(0);
    // Without it, the 86 light up under a row that says 0 — a dot back on a message
    // the reader marked read a second ago.
    expect(held.filter((m) => isUnread(t.key, m, marked)).length).toBe(86);
  });

  it("adopts through the SENTINEL's observation, and widens nothing", () => {
    // The gate is "is the server still quoting the value the press overrode?",
    // which is exactly the question. The sentinel it re-stamps is the one that
    // just answered it, so the observation is never widened to the fetched thread.
    const t = listing();
    const marked = markAllRead(new Set<string>(), t);
    const carried = carryMarkToHeld(marked, t, fetched());
    expect(isAllRead(carried, t)).toBe(true);
    expect([...carried].filter((k) => k.includes(ALL_MESSAGES)).length).toBe(1);
    expect(markObservation(t)).toBe("89\u0000MSG-087,MSG-088,MSG-089");
  });

  it("adopts NOTHING once the mark has expired, so news stays news", () => {
    // A poll disagreed (or the answer rolled the mark back): there is no mark to
    // carry, and a fetch is just a fetch. Same set back, untouched.
    const t = listing();
    const marked = markAllRead(new Set<string>(), t);
    const polled = listing({ unread: 4, messages: [
      msg({ message_id: "MSG-093", unread: true }),
      msg({ message_id: "MSG-089", unread: false }),
      msg({ message_id: "MSG-088", unread: false }),
    ] });
    expect(carryMarkToHeld(marked, polled, fetched())).toBe(marked);
    const rolled = unmarkAllRead(marked, t.key, t.messages);
    expect(carryMarkToHeld(rolled, t, fetched())).toBe(rolled);
  });

  it("still dots AND counts a message that arrives after the mark", () => {
    // The defect the sentinel was rebuilt to stop having, asked of an EXPANDED
    // thread: the fetch is never refetched, so the arrival can only come through
    // the listing row — heldMessages leads with it, and the count is the dots.
    const t = listing();
    const thread89 = fetched();
    const read = markAllRead(new Set<string>(), t, heldMessages(t, thread89));
    const arrived = msg({ message_id: "MSG-090", unread: true });
    const polled = listing({ unread: 1, message_count: 90, messages: [
      arrived,
      msg({ message_id: "MSG-089", unread: false }),
      msg({ message_id: "MSG-088", unread: false }),
    ] });
    const held = heldMessages(polled, thread89);
    expect(held[0].message_id).toBe("MSG-090");
    expect(unreadMarker(polled.key, held[0], read).unread).toBe(true);
    expect(taskUnread(polled, read, held)).toBe(1);
    expect(markReadIntent(polled, read, held)!.unread).toBe(1);
  });

  it("gives the WHOLE fetched thread back when the write is refused", () => {
    const t = listing();
    const held = heldMessages(t, fetched());
    const read = markAllRead(new Set<string>(), t, held);
    const back = unmarkAllRead(read, t.key, held);
    expect(taskUnread(t, back, held)).toBe(89);
    for (const m of held) expect(unreadMarker(t.key, m, back).unread).toBe(true);
    expect(markReadIntent(t, back, held)!.unread).toBe(89);
    // Same for the server's own answer: something arrived while it was marking, so
    // the row goes back to reporting the thread rather than swallowing it.
    expect(taskUnread(t, settleMarkAllRead(read, t.key, held, { unread: 2 }), held))
      .toBe(89);
  });

  it("rolls back what a Show more adopted WHILE the write was in flight", () => {
    // The press wrote ids for the window it held; the fetch that landed a moment
    // later carried the same mark onto the other 86. Both are the press's, so a
    // rollback has to be handed both — which is why the caller passes what it
    // wrote AND what the thread holds now.
    const t = listing();
    const wrote = heldMessages(t);
    let read = markAllRead(new Set<string>(), t, wrote);
    read = carryMarkToHeld(read, t, fetched());
    const now = heldMessages(t, fetched());
    const back = unmarkAllRead(read, t.key, [...wrote, ...now]);
    for (const m of now) expect(unreadMarker(t.key, m, back).unread).toBe(true);
    expect(taskUnread(t, back, now)).toBe(89);
    // The narrow rollback is the same half-restored row wearing the other hat: 86
    // messages stay silently read, with nothing left that could relight them.
    const narrow = unmarkAllRead(read, t.key, wrote);
    expect(now.filter((m) => !isUnread(t.key, m, narrow)).length).toBe(86);
  });

  it("never mutates the set it was handed", () => {
    const t = listing();
    const marked = markAllRead(new Set<string>(), t);
    const size = marked.size;
    carryMarkToHeld(marked, t, fetched());
    expect(marked.size).toBe(size);
  });
});

// ---- clearing a task without opening it ----------------------------------------
// Read state is per message and clearing it was per message too, so "I have seen
// all of this" cost one click per row (Akshil, 2026-08-17: "so you don't have to
// open everything individually").

describe("markReadIntent", () => {
  // Flags consistent with the count, because a row that holds its whole thread
  // is counted off the flags themselves (taskUnread): a fixture saying "1 unread"
  // over three lit messages is a server contradicting itself.
  const withUnread = (n: number): Task => ({
    ...task({ unread: n, message_count: Math.max(n, 3) }, 3),
    messages: [
      msg({ message_id: "MSG-003", unread: n >= 1 }),
      msg({ message_id: "MSG-002", unread: n >= 2 }),
      msg({ message_id: "MSG-001", unread: n >= 3 }),
    ],
  });

  it("is offered only on a task that actually has unread", () => {
    // No unread, no button: unlike Archive, this one's press would do nothing,
    // and a glyph on every row is what makes the rows that matter hard to find.
    expect(markReadIntent(task({ unread: 0 }), new Set())).toBe(null);
    expect(markReadIntent(withUnread(3), new Set())).not.toBe(null);
  });

  it("says how much it clears, because the row only ever lists three", () => {
    const many = markReadIntent(withUnread(89), new Set())!;
    expect(many.label).toBe("Mark read");
    expect(many.unread).toBe(89);
    expect(many.title).toContain("89");
    // One reads as one rather than as "all 1".
    expect(markReadIntent(withUnread(1), new Set())!.title)
      .toContain("1 unread message");
  });

  it("leaves on its own press rather than on the next poll", () => {
    // It asks the count the row is DRAWING (taskUnread), so the local mark the
    // click writes is enough to take the button away.
    const t = withUnread(3);
    expect(markReadIntent(t, markAllRead(new Set<string>(), t))).toBe(null);
    // ...and clicking through every message it holds does the same.
    let read = new Set<string>();
    for (const m of t.messages) read = markRead(read, t.key, m.message_id);
    expect(markReadIntent(t, read)).toBe(null);
  });

  it("counts against the loaded thread once Show more has run", () => {
    const t = { ...withUnread(12), message_count: 12 };
    const full = [
      msg({ message_id: "MSG-012", unread: true }),
      msg({ message_id: "MSG-011", unread: true }),
    ];
    expect(markReadIntent(t, markRead(new Set<string>(), t.key, "MSG-011"), full)!.unread)
      .toBe(11);
  });
});

// ---- per-message state -------------------------------------------------------

describe("threadTone: archiving a task archives its thread", () => {
  const archived = task({ status: "archived" });
  const live = task({ status: "in_progress" });

  it("files every settled message under Archive, whatever it was", () => {
    // The bug it fixes: the card moved to Archive and the ten rows under it
    // stayed green, amber and red, still reading as live work. A task is a
    // thread, so filing the task files the thread.
    for (const m of [
      msg({ state: "sent", turn: "done" }),
      msg({ state: "error" }),
      msg({ state: "missed", template_id: "" }),
      msg({ state: "pending" }),
    ]) {
      expect(threadTone(archived, m).column).toBe("archived");
    }
  });

  it("keeps WHAT HAPPENED and drops only the alarm", () => {
    // Archived is a place, not an event: the label is left exactly as it was so
    // an archived thread can still be read run by run. `failed` goes, because a
    // filed task that still flies a red mark is asking to be dealt with again.
    const broke = threadTone(archived, msg({ state: "error" }));
    expect(broke.label).toBe("Failed");
    expect(broke.failed).toBe(false);
    expect(threadTone(archived, msg({ state: "pending" })).label).toBe("Scheduled");
  });

  it("leaves a RUNNING turn exactly where it is", () => {
    // Filing something does not stop it, and a running turn is the one fact on
    // this page about the present. The server makes the other half of the same
    // promise — an archived task with a turn in flight reads In Progress until
    // it ends (fused_render/server/routers/tasks.py `_running_now`).
    const running = msg({ state: "sent", turn: "" });
    expect(threadTone(archived, running)).toEqual(messageTone(running));
    expect(threadTone(archived, msg({ state: "sending" })).column).toBe("in_progress");
  });

  it("does nothing at all to a task that is not archived", () => {
    for (const m of [msg({ state: "error" }), msg({ state: "sent", turn: "done" })]) {
      expect(threadTone(live, m)).toEqual(messageTone(m));
    }
  });

  it("answers whether anything in a thread is mid-turn", () => {
    expect(threadRunning([msg({ state: "sent", turn: "done" })])).toBe(false);
    expect(threadRunning([msg({ state: "sent", turn: "done" }), msg({ state: "sending" })]))
      .toBe(true);
    expect(threadRunning([])).toBe(false);
  });

});

describe("messageTone", () => {
  it("never paints a failed or missed message as a clean run", () => {
    expect(messageTone(msg({ state: "error" }))).toMatchObject({
      column: "done", failed: true,
    });
    expect(messageTone(msg({ state: "missed", template_id: "" }))).toMatchObject({
      column: "done", failed: true,
    });
    expect(messageTone(msg({ state: "sent", turn: "unknown" }))).toMatchObject({
      column: "done", failed: true,
    });
  });

  it("files a skipped occurrence away rather than flagging it", () => {
    // The loop's own skip-not-catch-up verdict on a recurring message is
    // routine — the next run is already coming.
    expect(messageTone(msg({ state: "missed", template_id: "t1" }))).toMatchObject({
      column: "archived", failed: false, label: "Skipped",
    });
    expect(messageTone(msg({ state: "skipped" })).failed).toBe(false);
    expect(messageTone(msg({ state: "cancelled" })).column).toBe("archived");
  });

  it("reads a sent message by its turn, not by the send", () => {
    expect(messageTone(msg({ state: "sent", turn: "done" }))).toMatchObject({
      column: "done", failed: false,
    });
    // Sent, no verdict yet: still running. The ONLY value that means that.
    expect(messageTone(msg({ state: "sent", turn: "" })).column).toBe("in_progress");
    expect(messageTone(msg({ state: "pending" })).column).toBe("upcoming");
    expect(messageTone(msg({ state: "sending" })).column).toBe("in_progress");
  });

  it("reads an idle turn as ran, never as still running", () => {
    // `idle` = the turn ended and reported, nothing is live. It is a SECOND
    // word for the same outcome as `done`, and the calendar once painted it
    // "Running" because only `done` was named here.
    expect(messageTone(msg({ state: "sent", turn: "idle" }))).toMatchObject({
      column: "done", failed: false, label: "Ran",
    });
  });

  it("does not call an unheard-of turn word in-flight", () => {
    // `turn` is written once, when the turn ENDS, so a word this build does not
    // know is a turn that finished — not one still going. Defaulting the other
    // way freezes the row on "Running…" forever.
    const future = msg({ state: "sent", turn: "settled" as TaskMessage["turn"] });
    expect(messageTone(future)).toMatchObject({ column: "done", failed: false });
  });
});

describe("taskColumn", () => {
  it("renders the server's status and keeps an unknown one off the floor", () => {
    expect(taskColumn(task({ status: "upcoming" }))).toBe("upcoming");
    expect(taskColumn(task({ status: "archived" }))).toBe("archived");
    expect(taskColumn({ ...task(), status: "weird" as Task["status"] })).toBe("done");
  });

  it("speaks the board's own words, not a list of its own", () => {
    // The fifth arrived a round after the first four and the sixth a fortnight
    // after that; a hardcoded list here is how a real status silently empties
    // itself into Done.
    for (const col of BOARD_COLUMNS) {
      expect(taskColumn({ ...task(), status: col.key as Task["status"] })).toBe(col.key);
    }
    // Status order. Blocked sits BEFORE Done (Akshil, 2026-08-18): a lane that
    // wants a person's hands comes before one that wants only their eyes.
    // `needs_attention` sits beside it and is DRAWN inside it — see BOARD_LANES.
    //
    // QUEUED STAYS BETWEEN UPCOMING AND IN PROGRESS in this list even though it
    // no longer has a lane there: the list is the STATUS SEQUENCE, and those
    // three are one sequence in TIME — asked for and not due, due and waiting on
    // the folder, running.
    expect(BOARD_COLUMNS.map((c) => c.key)).toEqual([
      "upcoming", "queued", "in_progress", "needs_attention", "blocked", "done", "archived",
    ]);
    // …AND THE BOARD DRAWS FIVE LANES, not seven columns and not six (2026-09-12).
    // Two statuses share a lane with the one they are a phase of, and both for
    // the same reason: a board is read by sweeping across it, and a column that
    // is empty except during the minutes somebody is waiting teaches the reader
    // to skip it.
    expect(BOARD_LANES.map((c) => c.key)).toEqual([
      "upcoming", "in_progress", "blocked", "done", "archived",
    ]);
    expect(laneOf("needs_attention")).toBe("blocked");
    // QUEUED IS DRAWN IN IN PROGRESS. Work that is due, asked for and about to
    // run is work in progress in every sense a person means it — the only thing
    // separating a queued task from a running one is which second its folder
    // frees, and a column boundary is far too strong a line between two states
    // that swap every few minutes. They are told apart INSIDE the lane instead:
    // running first, then a dashed "queued" rule, then the waiting ones by their
    // place in the line (groupByColumn, laneCountLabel, laneSplitAt).
    expect(laneOf("queued")).toBe("in_progress");
    for (const col of BOARD_LANES) expect(laneOf(col.key)).toBe(col.key);
    // A LANE IS A COLUMN THAT MAPS TO ITSELF, which is how the array above is
    // derived — so a status that starts sharing a lane leaves it by changing one
    // line rather than two that have to be kept in step.
    expect(BOARD_LANES.map((c) => c.key as string)).toEqual(
      BOARD_COLUMNS.filter((c) => laneOf(c.key) === (c.key as never)).map((c) => c.key as string),
    );
  });
});

// ---- a run that has stopped and is asking -------------------------------------
// The status the server derives when a live run has raised a permission or
// question card nobody has answered (tasks.py `_parked_runs`). Everything the
// client does with it hangs off the STATUS; the two extra fields on the row are
// what the page says about it, never what decides it.

describe("needsAttention", () => {
  it("reads the status and nothing beside it", () => {
    expect(needsAttention(task({ status: "needs_attention" }))).toBe(true);
    expect(needsAttention(task({ status: "in_progress" }))).toBe(false);
    // An older server sends no `attention` and no `blocked_reason` at all. The
    // status is still the answer, so the row paints and the extras are captions:
    // a predicate reading them would disagree with the ring beside it.
    const bare = task({ status: "needs_attention" });
    delete (bare as Partial<Task>).attention;
    expect(needsAttention(bare)).toBe(true);
    // ...and a task carrying the fields without the status is not waiting. The
    // server writes both together; this is the direction that must not be
    // guessed at.
    expect(needsAttention(task({
      status: "in_progress",
      attention: { tool: "Bash", summary: "rm -rf build" },
    }))).toBe(false);
  });

  it("is not read as FAILED, even though it draws in the Blocked lane", () => {
    // The lane holds both, and the verb on the row is the difference: Retry for
    // a run that broke, Open for one that is asking.
    expect(isFailedTask(task({ status: "needs_attention" }))).toBe(false);
    expect(laneOf(taskColumn(task({ status: "needs_attention" })))).toBe("blocked");
  });
});

describe("attentionCaption", () => {
  // What a waiting row is waiting on (Akshil, 2026-10-18: "Task shows me
  // blocked but not what it is blocked on"). One sentence, drawn on the List
  // row, the Board card and the Cards wall, and said by the ring.
  const waiting = (over: Partial<Task>) => task({ status: "needs_attention", ...over });

  it("names the tool and what it wants on a permission card", () => {
    expect(attentionCaption(waiting({
      blocked_reason: "permission",
      attention: { tool: "Bash", summary: "List live Claude registry rows" },
    }))).toBe("Waiting on your approval · Bash: List live Claude registry rows");
    // An MCP tool reads as words, never `mcp__…`.
    expect(attentionCaption(waiting({
      blocked_reason: "permission", attention: { tool: "mcp__fused_render__browser_click", summary: "" },
    }))).toBe("Waiting on your approval · Browser click");
    expect(attentionCaption(waiting({
      blocked_reason: "permission", attention: { tool: "mcp__fused__search_UDF_files", summary: "" },
    }))).toBe("Waiting on your approval · Search UDF files");
    // Either half alone when the other is empty, and the bare clause on neither.
    expect(attentionCaption(waiting({
      blocked_reason: "permission", attention: { tool: "Bash", summary: "" },
    }))).toBe("Waiting on your approval · Bash");
    expect(attentionCaption(waiting({
      blocked_reason: "permission", attention: { tool: "", summary: "rm -rf build" },
    }))).toBe("Waiting on your approval · rm -rf build");
    expect(attentionCaption(waiting({
      blocked_reason: "permission", attention: { tool: "", summary: "" },
    }))).toBe("Waiting on your approval");
  });

  it("keeps the summary on one short line", () => {
    const long = "echo " + "x".repeat(200);
    const out = attentionCaption(waiting({
      blocked_reason: "permission",
      attention: { tool: "Bash", summary: "  cd a &&\n  " + long },
    }));
    expect(out.startsWith("Waiting on your approval · Bash: cd a && echo x")).toBe(true);
    expect(out.endsWith("…")).toBe(true);
    expect(out).not.toMatch(/\n|  /);
    expect(out.length).toBeLessThan(120);
  });

  it("prints the question on a question card, never the tool's name", () => {
    expect(attentionCaption(waiting({
      blocked_reason: "question",
      attention: { tool: "AskUserQuestion", summary: "Which branch should I use?" },
    }))).toBe("Waiting on your answer · Which branch should I use?");
    expect(attentionCaption(waiting({
      blocked_reason: "question", attention: { tool: "AskUserQuestion", summary: "" },
    }))).toBe("Waiting on your answer");
  });

  it("says nothing without `attention`, off the waiting status, or for another reason", () => {
    // An older server: no field, no caption, nothing breaks.
    const bare = waiting({ blocked_reason: "permission" });
    delete (bare as Partial<Task>).attention;
    expect(attentionCaption(bare)).toBe("");
    expect(attentionCaption(waiting({ blocked_reason: "permission", attention: null }))).toBe("");
    // The status decides, as it does for needsAttention.
    expect(attentionCaption(task({
      status: "in_progress",
      blocked_reason: "permission",
      attention: { tool: "Bash", summary: "ls" },
    }))).toBe("");
    // "failed", "usage_limit" and "" keep their own (or no) caption.
    for (const reason of ["failed", "usage_limit", ""] as const) {
      expect(attentionCaption(task({
        status: reason === "" ? "needs_attention" : "blocked",
        blocked_reason: reason,
        attention: { tool: "Bash", summary: "ls" },
      }))).toBe("");
    }
  });

});

describe("failedCaption", () => {
  it("says a run that broke failed, on the blocked status and nothing else", () => {
    expect(failedCaption(task({ status: "blocked", blocked_reason: "failed" }))).toBe("Run failed");
    expect(failedCaption(task({ status: "done", blocked_reason: "failed" }))).toBe("");
    expect(failedCaption(task({ status: "blocked", blocked_reason: "usage_limit" }))).toBe("Run failed");
  });

  it("follows isFailedTask: the blocked lane or a flagged settled run, nothing else", () => {
    expect(failedCaption(task({ status: "blocked" }))).toBe("Run failed");
    expect(failedCaption(task({ status: "done", failed: true }))).toBe("Run failed");
    expect(failedCaption(task({ status: "done" }))).toBe("");
    expect(failedCaption(task({ status: "in_progress" }))).toBe("");
  });

  it("carries the auto-retry suffix exactly as the usage limit's does (D1717)", () => {
    expect(failedCaption(task({ status: "blocked", blocked_reason: "failed", auto_retry: true }))).toBe(
      "Run failed · retries automatically",
    );
    expect(needsYouCaption(task({ status: "blocked", blocked_reason: "usage_limit", resumes_at: 0, auto_retry: true })))
      .toBe("Usage limit · retries automatically");
    expect(usageLimitCaption(task({ status: "blocked", blocked_reason: "usage_limit", resumes_at: 0, auto_retry: true })))
      .toBe("Usage limit");
  });
});

describe("needsYouCaption", () => {
  // The Workspace card's one line: every cause that puts a task in "Needs you".
  const t = (over: Partial<Task>) => task({ status: "needs_attention", ...over });

  it("covers a question, an approval, a usage limit and a failed run", () => {
    expect(needsYouCaption(t({ blocked_reason: "question", attention: { tool: "AskUserQuestion", summary: "Ship it?" } })))
      .toBe("Waiting on your answer · Ship it?");
    expect(needsYouCaption(t({ blocked_reason: "permission", attention: { tool: "Bash", summary: "ls" } })))
      .toBe("Waiting on your approval · Bash: ls");
    expect(needsYouCaption(task({ status: "blocked", blocked_reason: "usage_limit", resumes_at: 0 })))
      .toBe("Usage limit");
    expect(needsYouCaption(task({ status: "blocked", blocked_reason: "usage_limit", resumes_at: 1789066800 })))
      .toMatch(/^Usage limit · resumes \d{1,2}:\d{2} (AM|PM)$/);
    expect(needsYouCaption(task({ status: "blocked", blocked_reason: "failed" }))).toBe("Run failed");
  });

  it("says nothing for a task that does not need you", () => {
    expect(needsYouCaption(task({ status: "in_progress" }))).toBe("");
    expect(needsYouCaption(task({ status: "done" }))).toBe("");
  });
});

// ---- drag --------------------------------------------------------------------

/** An upcoming task holding `pending` messages at the given epoch-second times,
 * newest first, as the server sends them. */
function upcoming(dues: number[], over: Partial<Task> = {}): Task {
  const messages = [...dues]
    .sort((a, b) => b - a)
    .map((at, i) =>
      msg({
        message_id: `MSG-${String(dues.length - i).padStart(3, "0")}`,
        state: "pending",
        entry_id: `e${dues.length - i}`,
        at,
        ran_at: 0, // it has not run: that is what pending means
      }),
    );
  return task({ status: "upcoming", message_count: messages.length, messages, ...over });
}

const T9 = Math.floor(Date.parse("2026-08-17T09:00:00") / 1000);
const T18 = Math.floor(Date.parse("2026-08-17T18:00:00") / 1000);

/** The fifth status. Cast in ONE place because `Task.status` in api.ts is still
 * the four-word union this round started with — the server writes the word and
 * the board already draws its lane. The cast can go the moment that union
 * gains it; nothing else in this file has to change when it does. */
const FAILED = "blocked" as Task["status"];

describe("dropLanes", () => {
  // THE MATRIX, ONE LANE PER CASE. Written out per lane rather than as a loop
  // over a table, because a loop over the same table the code reads would agree
  // with a wrong table (bugbot, PR #613 — the rule used to be a predicate that
  // let Done offer In Progress).
  //
  // Every case is a task WITH a pending message, so the run-now precondition is
  // satisfied everywhere and the only thing under test is the lane's own rule.
  it("Upcoming may run early or be called off", () => {
    expect(dropLanes(upcoming([T9]))).toEqual(["in_progress", "archived"]);
  });

  it("Upcoming may be dragged into In Progress — the REAL server shape", () => {
    // Not a task hand-fed a pending message: the row exactly as `/api/tasks`
    // sends one for a message scheduled into a session that has not run it yet
    // — one pending message with its entry id, no run behind it, `next_run`
    // naming the same entry. This is the drag the user reported broken, and it
    // is asserted end to end: the card lifts, the lane accepts it, and the
    // action is a RUN of that entry rather than a filing.
    const realUpcoming: Task = {
      ...task({
        key: "6f4c4f5c-38ff-4fc6-9abc-000000000001",
        session_id: "6f4c4f5c-38ff-4fc6-9abc-000000000001",
        status: "upcoming",
        title: "pull today's news",
        message_count: 1,
        next_run: T18,
        next_run_entry: "e1",
      }),
      messages: [
        msg({ message_id: "MSG-001", state: "pending", entry_id: "e1",
              at: T18, ran_at: 0, turn: "" }),
      ],
    };
    expect(isDraggable(realUpcoming)).toBe(true);
    expect(dropLanes(realUpcoming)).toEqual(["in_progress", "archived"]);
    expect(dropAction(realUpcoming, "in_progress")).toEqual({
      kind: "run",
      entryId: "e1",
      messageId: "MSG-001",
    });
  });

  it("Failed may retry or be filed away", () => {
    expect(dropLanes(upcoming([T9], { status: FAILED })))
      .toEqual(["in_progress", "archived"]);
  });

  it("Done may ONLY be archived, even with a run pending", () => {
    // The regression this pins, and it is the commonest Done card on the page:
    // a recurring task whose last run finished and whose next occurrence is
    // booked sits in Done by design (the server's `_message_verdict`). The old
    // predicate offered In Progress for exactly that shape, and the drop would
    // have fired a real run — "do it again" is not something a drag may say.
    const recurring = upcoming([T18], { status: "done" });
    expect(canRunNow(recurring)).toBe(true);
    expect(dropLanes(recurring)).toEqual(["archived"]);
    expect(dropAction(recurring, "in_progress")).toBe(null);
  });

  // ---- …unless it is carrying something unsent (Akshil, 2026-09-14) ----------
  // "if I have a done task that has draft and I move it to In Progress it
  // should run, why not?" The lane above stays locked against re-running
  // FINISHED WORK; what opens it here is that the drop sends something else
  // entirely — the sentence the reader wrote and never sent.

  /** A finished task wearing the `✎ Draft` chip, exactly as the listing sends
   *  one: the draft is joined onto the session row, never a row of its own. */
  function doneWithDraft(over: Partial<Task> = {}): Task {
    return task({
      status: "done",
      draft: { preview: "and one more thing", updated_at: 1757000000, kind: "chat" },
      ...over,
    });
  }

  it("lets a Done row carrying composer words into In Progress", () => {
    const t = doneWithDraft();
    expect(dropLanes(t)).toEqual(["in_progress", "archived"]);
    expect(isDraggable(t)).toBe(true);
    // The drop names the draft and where it is going, and nothing about a run:
    // this is the composer's Send, not the task's work again.
    expect(dropAction(t, "in_progress")).toEqual({
      kind: "send-draft",
      draftKind: "chat",
      sessionId: "sess-1",
      draftId: "",
    });
    // Archive is untouched — both exits, and the filing button still reads off
    // the same matrix (filingIntent asks dropAction for "archived").
    expect(dropAction(t, "archived")).toEqual({ kind: "archive" });
    expect(filingIntent(t)?.kind).toBe("archive");
    // Still not a destination a reader may assert.
    for (const lane of ["upcoming", "blocked", "done"] as const) {
      expect(dropAction(t, lane)).toBeNull();
    }
  });

  it("sends the BOUND FORM when that is what the chip is about", () => {
    // A New task card bound to this session: no row of its own (routers/tasks.py
    // `_bound_chips`), so the session's row wears the chip and names the form.
    const t = doneWithDraft({
      draft: { preview: "Update the changelog", updated_at: 1757000000, kind: "form" },
      bound_draft: "d9",
    });
    expect(dropLanes(t)).toEqual(["in_progress", "archived"]);
    expect(dropAction(t, "in_progress")).toEqual({
      kind: "send-draft",
      draftKind: "form",
      sessionId: "sess-1",
      draftId: "d9",
    });
  });

  it("refuses a form draft the row cannot name", () => {
    // `draft.kind` and `bound_draft` are filled from one join, so this shape is
    // an old page or an odd store — and a drop that had to go hunting for which
    // form it meant is not a drop.
    const t = doneWithDraft({
      draft: { preview: "Update the changelog", updated_at: 1757000000, kind: "form" },
    });
    expect(dropLanes(t)).toEqual(["archived"]);
    expect(sendDraftAction(t)).toBeNull();
  });

  it("reads a draft with no `kind` as the chat kind", () => {
    // The field is newer than the chip; before it existed every draft joined
    // onto a session row was words in that conversation's composer.
    const t = doneWithDraft({ draft: { preview: "hi", updated_at: 0 } });
    expect(dropAction(t, "in_progress")).toEqual({
      kind: "send-draft",
      draftKind: "chat",
      sessionId: "sess-1",
      draftId: "",
    });
  });

  it("refuses the drop when there is no conversation to send into", () => {
    // The draft is words to SAY somewhere. A row with no session has nowhere.
    const t = doneWithDraft({ key: "pending:e1", session_id: "" });
    expect(dropLanes(t)).toEqual(["archived"]);
  });

  it("sends the DRAFT, never the booked run, on a recurring Done card", () => {
    // The two facts together — a next occurrence already pending AND unsent
    // words — are the shape the locked lane exists for. The exit opens, and what
    // it fires is still not the task's own work.
    const t = upcoming([T18], {
      status: "done",
      draft: { preview: "one more thing", updated_at: 0, kind: "chat" },
    });
    expect(canRunNow(t)).toBe(true);
    expect(dropAction(t, "in_progress")?.kind).toBe("send-draft");
  });

  it("opens the SAME extra exit on Archive, and the drop sends the draft", () => {
    // "done + draft and archive + draft both can be dropped in progress to rerun
    // the task with draft message" (Akshil, 2026-09-14). The un-filing is the
    // server's consequence of the message — the run stamps `ran_at` past the
    // filing's stamp, so `_revived` drops the record — so the drop is still one
    // decision and not two.
    const t = doneWithDraft({ status: "archived" });
    expect(dropLanes(t)).toEqual(["in_progress", "done"]);
    expect(dropAction(t, "in_progress")?.kind).toBe("send-draft");
    // The other drop is unchanged: Done out of Archive is the unarchive it has
    // always been, and starts nothing.
    expect(dropAction(t, "done")).toEqual({ kind: "unarchive" });
  });

  it("marks the settled ring red for the unsent words, and only there", () => {
    // Akshil, 2026-09-14. A row that has been put down while still holding a
    // sentence is the one state a glance cannot otherwise see: Done and Archive
    // are exactly where "finished" is the thing the page is claiming.
    expect(draftRing(doneWithDraft())).toBe(true);
    expect(draftRing(doneWithDraft({ status: "archived" }))).toBe(true);
    // …and on the Blocked lane, both statuses that draw there (Akshil,
    // 2026-09-14: "blocked rows can have red dot in middle").
    expect(draftRing(doneWithDraft({ status: "blocked" }))).toBe(true);
    expect(draftRing(doneWithDraft({ status: "needs_attention" }))).toBe(true);
    // Nothing unsent, nothing to contradict.
    expect(draftRing(task({ status: "done", draft: null }))).toBe(false);
    expect(draftRing(task({ status: "archived", draft: null }))).toBe(false);
    expect(draftRing(task({ status: "blocked", draft: null }))).toBe(false);
    // And NEVER on a lane that is still moving — In Progress above all, which
    // is the busiest ring on the page and is not finished by definition.
    for (const status of ["in_progress", "upcoming"] as const) {
      expect(draftRing(doneWithDraft({ status }))).toBe(false);
    }
    // A DRAFT ROW WEARS IT (Akshil, 2026-09-15): `kind: "draft"` has no task id
    // and sits in the Upcoming lane looking scheduled when it is only unsent
    // words. A real Upcoming task with nothing unsent stays bare (above).
    expect(draftRing(task({ status: "upcoming", kind: "draft", draft: null }))).toBe(true);
  });

  it("leaves an archived row with nothing unsent exactly as it was", () => {
    // The rule is per ROW, so the ordinary filed card keeps its single exit and
    // In Progress stays a claim nobody can make by dragging.
    const t = task({ status: "archived", draft: null });
    expect(dropLanes(t)).toEqual(["done"]);
    expect(dropAction(t, "in_progress")).toBeNull();
  });

  it("leaves a Done row with nothing unsent exactly as it was", () => {
    // The rule is per ROW, so the ordinary finished card keeps its one exit.
    expect(dropLanes(task({ status: "done", draft: null }))).toEqual(["archived"]);
    expect(dropLanes(task({ status: "done" }))).toEqual(["archived"]);
  });

  it("lets a task draft drag onto In Progress — the drop submits its form", () => {
    // design.md §4, 2026-09-14. A draft has no entry and no session, so it has
    // no filing move and no run of the ordinary kind; what it has is a stored
    // form, and the drag is "send this now". In Progress is its ONE exit.
    const draft = task({
      kind: "draft",
      draft_kind: "task",
      status: "upcoming",
      form: { description: "migrate the tables" },
    });
    expect(taskColumn(draft)).toBe("draft");
    expect(dropLanes(draft)).toEqual(["in_progress"]);
    expect(isDraggable(draft)).toBe(true);
    expect(dropAction(draft, "in_progress")).toEqual({ kind: "run-draft" });
    // Not a filing gesture: there is nothing filed yet, and the way to be rid of
    // a draft is to delete it.
    for (const lane of ["upcoming", "blocked", "done", "archived"] as const) {
      expect(dropAction(draft, lane)).toBeNull();
    }
  });

  it("In Progress goes nowhere, even with a run pending", () => {
    const t = upcoming([T9], { status: "in_progress" });
    expect(canRunNow(t)).toBe(true);
    expect(dropLanes(t)).toEqual([]);
  });

  it("lets Archive drag onto Done, and only Done — the drop is an unarchive", () => {
    // (Akshil, 2026-09-07.) The landing lane is still derived server-side —
    // the drop carries no status — so Done is the one target that cannot
    // over-claim: it is where a finished, filed task comes back to anyway.
    const t = task({ status: "archived" });
    expect(dropLanes(t)).toEqual(["done"]);
    expect(isDraggable(t)).toBe(true);
    expect(dropAction(t, "done")).toEqual({ kind: "unarchive" });
    for (const lane of ["upcoming", "in_progress", "blocked"] as const) {
      expect(dropAction(t, lane)).toBeNull();
    }
  });

  it("never turns the drag out of Archive into a run", () => {
    // A pending message does not re-open In Progress as a target, and the drop
    // on Done stays an unarchive whether or not the task has a session: the
    // filing is dropped, nothing is sent.
    const pending = upcoming([T9], { status: "archived" });
    expect(canRunNow(pending)).toBe(true);
    expect(dropLanes(pending)).toEqual(["done"]);
    expect(dropAction(pending, "in_progress")).toBeNull();
    const fresh = task({ key: "pending:e1", session_id: "", status: "archived" });
    expect(dropAction(fresh, "done")).toEqual({ kind: "unarchive" });
  });

  it("locks In Progress, and locks Archive only as a DESTINATION", () => {
    // In Progress is a run in flight: a card leaves it when the run ends and at
    // no other moment. Archive is a locked destination for a card already in it
    // — "archive this archived task" is not a move — while remaining the one
    // lane a card may be dragged OUT of into anything.
    expect(dropLanes(task({ status: "in_progress" }))).toEqual([]);
    expect(isDraggable(task({ status: "in_progress" }))).toBe(false);
    expect(dropAction(task({ status: "archived" }), "archived")).toBe(null);
  });

  it("offers Archive from every unlocked lane, session or no session", () => {
    // Archiving is one verb over a TASK KEY now (api.archiveTask), so the
    // never-run row — which has no session to file under — is filed by
    // cancelling its work. That row could not be archived at all before.
    const pending = task({ key: "pending:e1", session_id: "", status: "upcoming" });
    expect(dropLanes(pending)).toEqual(["archived"]);
    expect(isDraggable(pending)).toBe(true);
    expect(dropLanes(task({ status: "done" }))).toEqual(["archived"]);
  });

  // Upcoming → In Progress is a RUN, not a filing (Akshil, 2026-08-16). Its
  // precondition is therefore a message to send, not a session to file under.
  it("lets a never-run scheduled task into In Progress: run needs no session", () => {
    const t = upcoming([T9], { key: "pending:e1", session_id: "" });
    expect(dropLanes(t)).toEqual(["in_progress", "archived"]);
    expect(isDraggable(t)).toBe(true);
  });

  it("refuses In Progress for an upcoming task with nothing pending", () => {
    // A pure-chat task has no scheduled message anywhere in it — there is
    // nothing to fire — so the drop is illegal BEFORE the card lands rather
    // than a call that fails after it.
    const chat = task({ status: "upcoming" }); // factory messages are `sent`
    expect(dropLanes(chat)).toEqual(["archived"]);
    // Same for one whose only scheduled message was already cancelled.
    const dead = task({
      status: "upcoming",
      messages: [msg({ state: "cancelled" })],
    });
    expect(dropLanes(dead).includes("in_progress")).toBe(false);
  });

  it("never offers Upcoming, Failed or Done as a destination", () => {
    // Upcoming: a task cannot be un-run. Failed: it is something that HAPPENED,
    // and a lane you can drag a healthy task into is a lane whose count means
    // nothing. Done: a run says that, not a reader.
    // Archived is excluded: those three ARE legal places to let an archived card
    // go, and the move is unarchive rather than "make it that lane" — see the
    // unarchive cases above.
    for (const status of ["upcoming", "in_progress", "done"] as const) {
      for (const lane of ["upcoming", "blocked", "done"] as const) {
        expect(dropLanes(task({ status })).includes(lane)).toBe(false);
      }
    }
    expect(dropLanes(upcoming([T9]))).toEqual(["in_progress", "archived"]);
  });

  it("lets a failed task out to In Progress (re-run) and Archive", () => {
    const retryable = upcoming([T9], { status: FAILED });
    expect(dropLanes(retryable)).toEqual(["in_progress", "archived"]);
    // A pending message wins: bringing forward what was already asked for is
    // the smaller action, and the drop is that rather than a re-send.
    expect(dropAction(retryable, "in_progress")?.kind).toBe("run");
    // With nothing pending the drop RE-RUNS the message whose run broke
    // (Akshil, 2026-09-11): the factory's one message is a sent scheduled
    // entry, so it goes again through the schedule's own re-send.
    const spent = task({ status: FAILED });
    expect(dropLanes(spent)).toEqual(["in_progress", "archived"]);
    expect(dropAction(spent, "in_progress")).toEqual({
      kind: "resend",
      entryId: "e1",
      messageId: "MSG-001",
    });
    expect(isDraggable(spent)).toBe(true);
  });

  it("re-runs a TYPED message by saying it again into the same session", () => {
    // No entry to copy, so the words travel (tasks-lib.rerunAction). The
    // newest message that went is the one re-asked, whichever kind it is.
    const chat = task({
      status: FAILED,
      session_id: "sess-1",
      target: "/Users/me/proj/app.py",
      messages: [
        msg({ message_id: "MSG-002", kind: "chat", entry_id: "", body: "fix the bug", turn: "done" }),
        msg({ message_id: "MSG-001" }),
      ],
    });
    expect(dropLanes(chat)).toEqual(["in_progress", "archived"]);
    expect(dropAction(chat, "in_progress")).toEqual({
      kind: "resay",
      body: "fix the bug",
      sessionId: "sess-1",
      target: "/Users/me/proj/app.py",
      messageId: "MSG-002",
      // The prompt's transcript uuid: the server reads its full words (D1717).
      anchor: "uuid-1",
    });
    // A pending or cancelled message is skipped — it never went, so it is not
    // what broke — and the one before it speaks.
    const skipped = task({
      status: FAILED,
      messages: [
        msg({ message_id: "MSG-003", state: "cancelled" }),
        msg({ message_id: "MSG-002", kind: "chat", entry_id: "", body: "try again" }),
        msg({ message_id: "MSG-001" }),
      ],
    });
    expect(dropAction(skipped, "in_progress")?.kind).toBe("resay");
    // Nothing that went at all: the card stays put, as before.
    const nothing = task({
      status: FAILED,
      messages: [msg({ state: "cancelled" })],
    });
    expect(dropLanes(nothing)).toEqual(["archived"]);
    // And Upcoming keeps the stricter rule — a task that has not run yet has
    // nothing to run AGAIN.
    expect(dropLanes(task({ status: "upcoming" }))).toEqual(["archived"]);
  });

  it("still refuses In Progress on a pending message with no entry id", () => {
    const t = upcoming([T9]);
    const orphan = { ...t, messages: [{ ...t.messages[0], entry_id: "" }] };
    expect(dropLanes(orphan).includes("in_progress")).toBe(false);
  });
});

describe("stuckRetryAction (D1668: the red chat's Retry is the Blocked → In Progress drop)", () => {
  it("fires the message already waiting on the task, as the drop does", () => {
    const waiting = upcoming([T9], { status: FAILED });
    expect(stuckRetryAction(waiting)).toEqual({ kind: "run", entryId: "e1", messageId: "MSG-001" });
    expect(stuckRetryAction(waiting)).toEqual(dropAction(waiting, "in_progress") as never);
  });

  it("with nothing waiting, re-runs the one whose run broke", () => {
    expect(stuckRetryAction(task({ status: FAILED }))?.kind).toBe("resend");
    const typed = task({
      status: FAILED,
      messages: [msg({ message_id: "MSG-002", kind: "chat", entry_id: "", body: "fix the bug" }), msg()],
    });
    expect(stuckRetryAction(typed)?.kind).toBe("resay");
  });

  it("is null exactly when the drop is not offered", () => {
    const nothing = task({ status: FAILED, messages: [msg({ state: "cancelled" })] });
    expect(dropLanes(nothing).includes("in_progress")).toBe(false);
    expect(stuckRetryAction(nothing)).toBeNull();
  });
});

describe("runNowTarget", () => {
  it("picks the EARLIEST due of several pending messages", () => {
    const t = upcoming([T18, T9]);
    expect(runNowTarget(t)?.at).toBe(T9);
    expect(canRunNow(t)).toBe(true);
  });

  it("ignores messages that are not pending", () => {
    const t = task({
      status: "upcoming",
      messages: [
        msg({ message_id: "MSG-003", state: "pending", entry_id: "e3", at: T18 }),
        // Earlier, but already gone out: not a candidate.
        msg({ message_id: "MSG-002", state: "sent", entry_id: "e2", at: T9 }),
      ],
    });
    expect(runNowTarget(t)?.messageId).toBe("MSG-003");
  });

  it("takes the older message when two are due at the same second", () => {
    const t = upcoming([T9, T9]);
    expect(runNowTarget(t)?.messageId).toBe("MSG-001");
  });

  it("is null for a task with nothing pending", () => {
    expect(runNowTarget(task())).toBe(null);
    expect(canRunNow(task())).toBe(false);
  });

  it("fires the run the ROW NAMES when the window does not hold it", () => {
    // The half that used to be missing. The overdue pending is outside the three
    // newest by `at`, so the only pending message the window shows is next
    // month's occurrence — and the lane now orders this card by the overdue one
    // (nextRunAt reads `next_run`), so the button has to send THAT entry or the
    // order is a lie.
    const t = task({
      status: "upcoming",
      message_count: 40,
      next_run: SEC("2026-08-14T09:00:00"),
      next_run_entry: "e-overdue",
      messages: [
        due("2026-10-01T09:00:00", { message_id: "MSG-040", entry_id: "e-oct" }),
        ran("2026-08-15T09:00:00", "2026-08-15T09:00:00", { message_id: "MSG-039" }),
        ran("2026-08-14T09:00:00", "2026-08-14T09:00:00", { message_id: "MSG-038" }),
      ],
    });
    expect(runNowTarget(t)).toEqual({
      entryId: "e-overdue",
      // No id: MSG-n is a position in the whole thread and the row never parsed
      // this message. Nothing in the run path needs one.
      messageId: "",
      at: SEC("2026-08-14T09:00:00"),
    });
    // The sort and the button, on the same instant. That IS the fix.
    expect(runNowTarget(t)!.at).toBe(nextRunAt(t)!);
    expect(runNowIntent(t)!.entryId).toBe("e-overdue");
    expect(dropAction(t, "in_progress")).toEqual({
      kind: "run",
      entryId: "e-overdue",
      messageId: "",
    });
  });

  it("keeps the HELD message when the row names a run it also holds", () => {
    // Ordinary case: the named next run is in the window, so it is fired as the
    // message it is and keeps its printed id.
    const t = upcoming([T18, T9], { next_run: T9, next_run_entry: "e1" });
    expect(runNowTarget(t)).toEqual({ entryId: "e1", messageId: "MSG-001", at: T9 });
  });

  it("ignores a named run the row cannot fire, and one that is not there", () => {
    // Half a fact is not a fact: a time with no entry is a run the button cannot
    // send, so it names nothing and the window answers. Same for `next_run: 0`,
    // which is how the server says "nothing pending".
    const t = upcoming([T18, T9], { next_run: SEC("2026-08-14T09:00:00") });
    expect(runNowTarget(t)?.entryId).toBe("e1");
    expect(runNowTarget(upcoming([T9], { next_run: 0, next_run_entry: "" }))?.entryId)
      .toBe("e1");
    // And a named run on a task with nothing pending in the window at all is
    // still runnable: that is the whole point of the field.
    const outside = task({
      status: "upcoming",
      next_run: T9,
      next_run_entry: "e-hidden",
      messages: [ran("2026-08-15T09:00:00")],
    });
    expect(canRunNow(outside)).toBe(true);
    expect(runNowTarget(outside)?.entryId).toBe("e-hidden");
  });
});

describe("dropAction", () => {
  it("reads Upcoming → In Progress as a run of the earliest pending message", () => {
    const t = upcoming([T18, T9]);
    expect(dropAction(t, "in_progress")).toEqual({
      kind: "run",
      entryId: "e1",
      messageId: "MSG-001",
    });
  });

  it("reads a drop on Archive as the archive verb, with no payload", () => {
    // One call over the task key (api.archiveTask) — it cancels the work and
    // files the session — so there is nothing left for the drop to compose.
    expect(dropAction(upcoming([T9]), "archived")).toEqual({ kind: "archive" });
    expect(dropAction(task({ status: "done" }), "archived")).toEqual({ kind: "archive" });
    // And Done → In Progress is not a move at all any more.
    expect(dropAction(task({ status: "done" }), "in_progress")).toBe(null);
  });

  it("reads Failed → In Progress as a re-run, not a triage write", () => {
    expect(dropAction(upcoming([T9], { status: FAILED }), "in_progress")).toEqual({
      kind: "run",
      entryId: "e1",
      messageId: "MSG-001",
    });
    // ...and Failed → Archive as an ordinary filing.
    expect(dropAction(upcoming([T9], { status: FAILED }), "archived"))
      .toEqual({ kind: "archive" });
  });

  it("is null for anything dropLanes would not have allowed", () => {
    // The lane it is already in, a lane nothing may be dropped into, and the
    // run lane on a task with nothing to run.
    expect(dropAction(task({ status: "done" }), "done")).toBe(null);
    expect(dropAction(task({ status: "done" }), "upcoming")).toBe(null);
    expect(dropAction(task({ status: "upcoming" }), "in_progress")).toBe(null);
    expect(dropAction(task({ status: "done" }), "blocked")).toBe(null);
    expect(dropAction(upcoming([T9], { status: FAILED }), "done")).toBe(null);
    // In Progress refuses everything as a SOURCE; Archive refuses only itself.
    for (const lane of ["in_progress", "archived"] as const) {
      expect(dropAction(task({ status: "in_progress" }), lane)).toBe(null);
    }
    expect(dropAction(task({ status: "archived" }), "archived")).toBe(null);
    // And an archived card answers null everywhere: the button un-files, not
    // the drag.
    expect(dropAction(upcoming([T9], { status: "archived" }), "in_progress"))
      .toBeNull();
    // A never-run task may now be filed as well as run: archiving is keyed by
    // task, not by session.
    const fresh = upcoming([T9], { key: "pending:e1", session_id: "" });
    expect(dropAction(fresh, "archived")).toEqual({ kind: "archive" });
  });
});

// ---- dragging out of Archive ---------------------------------------------------
// UNARCHIVE, and the whole point of the group is the two things the move is NOT:
// it is not a choice of lane, and it is not a run.

describe("the unarchive drag", () => {
  const LANES = ["upcoming", "in_progress", "done", "blocked"] as const;

  it("is a drag onto Done and nothing else — the group pins the lock", () => {
    // (Akshil, 2026-09-07.) The two things the move is NOT: not a choice of
    // lane (Done is the one target, and the server still derives the landing),
    // and not a run. The button carries the same verb.
    expect(dropLanes(task({ status: "archived" }))).toEqual(["done"]);
    expect(filingIntent(task({ status: "archived" }))?.kind).toBe("unarchive");
  });

  it("NEVER produces a run, whatever the archived task has pending", () => {
    // The one thing this drag must not do. An archived task can hold a pending
    // message — archiving cancels the work, but a card can be archived and then
    // scheduled into, and an older filing may predate the cancel — and dropping
    // it on In Progress must not fire it. "Put this back on the board" is not
    // consent to send a message.
    const pending = upcoming([T9], { status: "archived" });
    expect(canRunNow(pending)).toBe(true);
    for (const lane of LANES) {
      expect(dropAction(pending, lane)?.kind).not.toBe("run");
    }
    // No lane on the whole board reads as a run for an archived card, which is
    // what the Board's `runLane` hint asks — so it draws no run outline.
    for (const col of BOARD_LANES) {
      expect(dropAction(pending, col.key)?.kind === "run").toBe(false);
    }
  });

  it("still carries no lane on the button's intent", () => {
    const intent = filingIntent(task({ status: "archived" }))!;
    expect(intent.kind).toBe("unarchive");
    expect(intent.lane).toBeNull();
  });

  it("does not make Archive a destination for an archived card", () => {
    // "Archive this archived task" is not a move, and dropping a card back on
    // the lane it came from must be a no-op rather than a wasted un-file.
    expect(dropAction(task({ status: "archived" }), "archived")).toBe(null);
    expect(dropLanes(task({ status: "archived" }))).not.toContain("archived");
  });

  it("leaves In Progress locked as a SOURCE", () => {
    // Accepting a drop is not the same as releasing one. A run in flight is
    // Claude's output and the card leaves that lane when the run ends.
    expect(dropLanes(task({ status: "in_progress" }))).toEqual([]);
    expect(isDraggable(task({ status: "in_progress" }))).toBe(false);
  });

});

// ---- Run now / Re-run ---------------------------------------------------------
// The drag from Upcoming into In Progress, reachable without a drag (Akshil,
// 2026-08-17). One call, one target rule, two words.

describe("runNowIntent", () => {
  it("offers nothing on a task with no runnable message", () => {
    // Nothing pending: the factory's messages have already been sent.
    expect(runNowIntent(task({ status: "upcoming" }))).toBe(null);
    expect(runNowIntent(task({ status: "done" }))).toBe(null);
    // Pending, but with no entry to claim — the call has nothing to send.
    const t = upcoming([T9]);
    expect(runNowIntent({ ...t, messages: [{ ...t.messages[0], entry_id: "" }] })).toBe(null);
    // And it agrees with the predicate the drag path uses.
    expect(canRunNow(task({ status: "upcoming" }))).toBe(false);
  });

  it("says Run now on an upcoming task", () => {
    const intent = runNowIntent(upcoming([T9]))!;
    expect(intent.label).toBe("Run now");
    expect(intent.rerun).toBe(false);
    // The tooltip says the half a person would otherwise fear: the schedule is
    // not being rewritten to this minute.
    expect(intent.title).toContain("stays put");
  });

  it("says Re-run on a failed one — same call, different word", () => {
    const failed = runNowIntent(upcoming([T9], { status: FAILED }))!;
    expect(failed.label).toBe("Re-run");
    expect(failed.rerun).toBe(true);
    // ...and the same on a task that is filed in Done but wearing the red ring:
    // the row says "Failed" in both cases, so the button uses the same verb.
    const flagged = runNowIntent(upcoming([T9], { status: "done", failed: true }))!;
    expect(flagged.label).toBe("Re-run");
    expect(isFailedTask(upcoming([T9], { status: FAILED }))).toBe(true);
    expect(isFailedTask(upcoming([T9]))).toBe(false);
  });

  it("the label is the ONLY thing that differs by status", () => {
    const early = runNowIntent(upcoming([T18, T9]))!;
    const again = runNowIntent(upcoming([T18, T9], { status: FAILED }))!;
    expect(early.entryId).toBe(again.entryId);
    expect(early.messageId).toBe(again.messageId);
    expect(early.label).not.toBe(again.label);
  });

  it("fires the same message the DRAG would have fired", () => {
    // The whole point of reusing runNowTarget: a button that picked a second
    // way would send a different message than the drop on the same card.
    for (const t of [
      upcoming([T18, T9]),
      upcoming([T9, T9]),
      upcoming([T9], { key: "pending:e1", session_id: "" }),
      upcoming([T18, T9], { status: FAILED }),
    ]) {
      const intent = runNowIntent(t)!;
      expect(intent.messageId).toBe(runNowTarget(t)!.messageId);
      expect(dropAction(t, "in_progress")).toEqual({
        kind: "run",
        entryId: intent.entryId,
        messageId: intent.messageId,
      });
    }
  });

  it("has nothing to fire on a failed task whose run is already spent", () => {
    // The common failure: the run went out and broke, so there is no PENDING
    // message left to claim and run-now has nothing to fire. This function
    // still says so — it answers only the run-now question, which is what lets
    // the drag keep asking it. Offering the button anyway is taskRunIntent's
    // job, and it does it with the OTHER call (resend).
    const spent = task({ status: FAILED });
    expect(canRunNow(spent)).toBe(false);
    expect(runNowIntent(spent)).toBe(null);
    // A repeat, though, has its next occurrence pending and IS re-runnable.
    expect(runNowIntent(upcoming([T9], { status: FAILED }))).not.toBe(null);
  });
});

// ---- which call the one button makes ------------------------------------------
// Re-run has to work in the case it was asked for: a task that ran and broke,
// which by then has no pending message left to claim. Two server verbs, one
// button, and the choice between them is a pure function so it cannot drift
// from what the drag does.

describe("taskRunIntent", () => {
  /** A failed task whose only message already ran and broke — the shape that
   * had no button at all before resend existed. */
  const broke = (over: Partial<Task> = {}) =>
    task({
      status: FAILED,
      failed: true,
      messages: [msg({ state: "error", entry_id: "e1" })],
      ...over,
    });

  it("routes a failed task with a pending message to run-now", () => {
    // Pending beats spent: the user already asked for that one and has not had
    // it, so bringing it forward is the smaller and truer action.
    const t = upcoming([T9], { status: FAILED });
    const intent = taskRunIntent(t)!;
    expect(intent.kind).toBe("run-now");
    expect(intent.label).toBe("Re-run");
    // ...and it is the very message the drag would have fired.
    expect(intent.entryId).toBe(runNowIntent(t)!.entryId);
    expect(dropAction(t, "in_progress")).toEqual({
      kind: "run",
      entryId: intent.entryId,
      messageId: intent.messageId,
    });
  });

  it("routes a failed task with nothing pending to resend", () => {
    const intent = taskRunIntent(broke())!;
    expect(intent.kind).toBe("resend");
    expect(intent.label).toBe("Re-run");
    expect(intent.rerun).toBe(true);
    // The entry it names is the one that ALREADY RAN. The server copies it and
    // leaves it alone; nothing here rewrites the run that broke.
    expect(intent.entryId).toBe("e1");
    expect(intent.messageId).toBe("MSG-001");
    expect(intent.title).toContain("same thread");
  });

  it("offers neither on a task that is not failed", () => {
    // Done, with its run finished. Re-asking for work that succeeded is a chat
    // message, not a button — and run-now has nothing pending to claim.
    expect(taskRunIntent(task({ status: "done" }))).toBe(null);
    expect(taskRunIntent(task({ status: "in_progress" }))).toBe(null);
    expect(taskRunIntent(task({ status: "archived" }))).toBe(null);
  });

  it("still says Run now, and nothing about re-sending, on an upcoming task", () => {
    const intent = taskRunIntent(upcoming([T18, T9]))!;
    expect(intent.kind).toBe("run-now");
    expect(intent.label).toBe("Run now");
    expect(intent.rerun).toBe(false);
  });

  it("re-sends the NEWEST run that ended, and never one that did not", () => {
    // Newest first, as the server sends them: asking again means asking for the
    // last thing that was asked for.
    const t = broke({
      messages: [
        msg({ message_id: "MSG-003", state: "error", entry_id: "e3" }),
        msg({ message_id: "MSG-002", state: "sent", entry_id: "e2" }),
        msg({ message_id: "MSG-001", state: "sent", entry_id: "e1" }),
      ],
    });
    expect(resendTarget(t)!.entry_id).toBe("e3");
    expect(taskRunIntent(t)!.entryId).toBe("e3");

    // A message that never went has nothing to send again — the same rule the
    // server enforces, so the button is not drawn onto a call that would 409.
    for (const state of ["cancelled", "missed", "skipped"] as const) {
      expect(
        resendTarget(broke({ messages: [msg({ state, entry_id: "e1" })] })),
      ).toBe(null);
    }
    // A chat message carries no schedule entry: it was delivered when it was
    // typed and there is nothing stored to copy.
    expect(
      taskRunIntent(broke({ messages: [msg({ kind: "chat", entry_id: "" })] })),
    ).toBe(null);
  });

  it("lets the DRAG out of Blocked re-run, and nowhere else", () => {
    // The drag out of Blocked with nothing pending is the button's resend
    // (Akshil, 2026-09-11: "allow moving from blocked to inprogress and trigger
    // a rerun") — the same message, the same call, so the two gestures cannot
    // re-ask different things.
    const spent = broke();
    expect(dropLanes(spent)).toEqual(["in_progress", "archived"]);
    const drop = dropAction(spent, "in_progress");
    const button = taskRunIntent(spent)!;
    expect(drop?.kind).toBe("resend");
    expect(drop && "entryId" in drop ? drop.entryId : null).toBe(button.entryId);
    // A pending message still wins on the same lane: run-now, never a resend.
    for (const lane of ["in_progress", "done", "archived"] as const) {
      const action = dropAction(upcoming([T9], { status: FAILED }), lane);
      if (action) expect(["run", "archive"]).toContain(action.kind);
    }
  });
});

// D1716: the List row and the Board card re-run what the drag and the red
// chat's Retry re-run — a typed message included.
describe("rowRunIntent", () => {
  it("re-says a typed message the way the drop does", () => {
    const t = task({
      status: FAILED,
      failed: true,
      messages: [msg({ kind: "chat", entry_id: "", body: "fix it", state: "sent" })],
    });
    expect(taskRunIntent(t)).toBe(null);
    expect(rowRunIntent(t)).toMatchObject({ kind: "resay", body: "fix it", sessionId: "sess-1", label: "Re-run" });
    expect(dropAction(t, "in_progress")).toMatchObject({ kind: "resay", body: "fix it", sessionId: "sess-1" });
  });

  it("keeps run-now and resend where taskRunIntent has them", () => {
    const pending = upcoming([T9], { status: FAILED });
    expect(rowRunIntent(pending)).toEqual(taskRunIntent(pending));
    const spent = task({ status: FAILED, failed: true, messages: [msg({ state: "error", entry_id: "e1" })] });
    expect(rowRunIntent(spent)).toMatchObject({ kind: "resend", entryId: "e1" });
    expect(rowRunIntent(task({ status: "done" }))).toBe(null);
  });
});

// ---- filing it away ----------------------------------------------------------
// "Can a task be deleted?" is answered "no — it is archived, the transcript is
// kept" (D306), and that answer is only true while archiving is reachable. It
// used to be one gesture on one view, onto a lane that starts COLLAPSED.

describe("filingIntent", () => {
  it("offers Archive on a task that has run", () => {
    const a = filingIntent(task({ status: "done" }))!;
    expect(a.kind).toBe("archive");
    expect(a.label).toBe("Archive");
    expect(a.lane).toBe("archived");
    // ONE WORD (Akshil, 2026-10-05): the hover used to be a three-clause
    // paragraph over a 24px button. The verb is the whole caption now.
    expect(a.title).toBe("Archive");
  });

  it("offers Unarchive on an archived task, naming NO lane", () => {
    // The way back is a button again (Akshil, 2026-08-19) — and the reason the
    // old one was wrong is the field that is null here. Archive → In Progress
    // asserted a verdict on work the reader had not watched; this asserts
    // nothing, because the server derives where the task lands.
    const a = filingIntent(task({ status: "archived" }))!;
    expect(a.kind).toBe("unarchive");
    expect(a.label).toBe("Unarchive");
    expect(a.lane).toBe(null);
    // Same rule as Archive: the verb, nothing more.
    expect(a.title).toBe("Unarchive");
  });

  it("offers nothing while a run is STREAMING — the ONLY null now", () => {
    // In Progress is Claude's output. The card cannot leave that lane by any
    // gesture, and the button asks the same question the drop does.
    expect(filingIntent(task({ status: "in_progress" }))).toBe(null);
    // Every other lane has a direction, which is the whole change: there is no
    // longer a row whose filing simply cannot be changed.
    for (const status of ["upcoming", "done", "archived", FAILED] as const) {
      expect(filingIntent(task({ status }))).not.toBe(null);
    }
  });

  it("offers Archive, and only Archive, on a run parked on a card", () => {
    // Akshil, 2026-10-19. The parked run is the in-flight state that never
    // ends on its own; the server stops it and files it. In Progress stays
    // locked: a drag cannot answer the card.
    const parked = task({ status: "needs_attention" });
    expect(dropLanes(parked)).toEqual(["archived"]);
    expect(isDraggable(parked)).toBe(true);
    expect(filingIntent(parked)?.kind).toBe("archive");
    expect(dropAction(parked, "in_progress")).toBe(null);
  });

  it("offers Archive on a task with no session at all", () => {
    // `pending:<entry>` — the row the old session-keyed triage write could not
    // touch. Archiving is one verb over a TASK KEY now, and for a task that has
    // never run it means exactly "cancel the work", which the server does.
    expect(filingIntent(task({ key: "pending:e1", session_id: "", status: "upcoming" })))
      .not.toBe(null);
    const fresh = upcoming([T9], { key: "pending:e1", session_id: "" });
    expect(isDraggable(fresh)).toBe(true);
    expect(filingIntent(fresh)!.lane).toBe("archived");
  });

  it("offers Unarchive even where there is nothing to un-file server-side", () => {
    // A card reads Archive because its every message was filed away, or because
    // it has no session to hold a record at all. The button is still right: the
    // server answers `unfiled: false` and the row lands in its derived lane,
    // which is the outcome the press was asking for either way.
    for (const t of [
      task({ status: "archived", key: "pending:e1", session_id: "" }),
      task({ status: "archived", messages: [msg({ state: "cancelled" })] }),
    ]) {
      expect(filingIntent(t)!.kind).toBe("unarchive");
    }
  });

  it("is offered from every unlocked lane", () => {
    for (const status of ["upcoming", "done"] as const) {
      expect(filingIntent(task({ status }))!.kind).toBe("archive");
    }
    // Including the one lane Done is refused from — filing a failed run away is
    // exactly what a person wants to do with it.
    expect(filingIntent(task({ status: FAILED }))!.lane).toBe("archived");
  });

  it("never disagrees with the drop the Board already makes", () => {
    const shapes: Task[] = [
      task({ status: "done" }),
      task({ status: "in_progress" }),
      task({ status: "archived" }),
      task({ status: FAILED }),
      upcoming([T9]),
      upcoming([T9], { status: "archived" }),
      upcoming([T18, T9], { status: FAILED }),
      task({ key: "pending:e1", session_id: "", status: "upcoming" }),
      upcoming([T9], { key: "pending:e1", session_id: "" }),
    ];
    for (const t of shapes) {
      const a = filingIntent(t);
      // NO BUTTON ⇒ NO FILING DROP ANYWHERE, in either direction. A run-now drop
      // is a different verb and may still be legal.
      if (!a) {
        for (const col of BOARD_LANES) {
          const action = dropAction(t, col.key);
          expect(action === null || action.kind === "run").toBe(true);
        }
        continue;
      }
      // ARCHIVE names the lane the drag aims at, and makes the drag's call on it.
      if (a.kind === "archive") {
        expect(a.lane).toBe("archived");
        expect(dropAction(t, "archived")).toEqual({ kind: "archive" });
        expect(dropLanes(t)).toContain("archived");
        continue;
      }
      // UNARCHIVE names no lane; the drag offers Done alone and the button
      // offers the same verb, so the two doors out of Archive agree.
      expect(a.lane).toBe(null);
      expect(dropLanes(t)).toEqual(["done"]);
      expect(dropAction(t, "done")).toEqual({ kind: "unarchive" });
    }
  });
});

describe("showsRowActions", () => {
  it("is false on an archived task and true everywhere else", () => {
    // Akshil, 2026-08-19: only the unarchive button on archived rows. A task
    // somebody put away has one decision left against it.
    expect(showsRowActions(task({ status: "archived" }))).toBe(false);
    for (const status of ["upcoming", "in_progress", "done", FAILED] as const) {
      expect(showsRowActions(task({ status }))).toBe(true);
    }
  });

  it("is about the ROW's chrome, not about whether the work exists", () => {
    // The underlying intents keep answering honestly — the calendar popover and
    // anything else that asks needs the truth — so this cannot be folded into
    // them. An archived task with a pending message still HAS a run to make.
    const filed = upcoming([T9], { status: "archived" });
    expect(showsRowActions(filed)).toBe(false);
    expect(taskRunIntent(filed)).not.toBe(null);
  });

  it("does not gate opening: Archive is a place to READ things", () => {
    // D306 — the transcript is kept, so the row link and Open chat keep working.
    const filed = task({ status: "archived", messages: [msg({ unread: true })] });
    expect(openThreadIntent(filed, 1)).not.toBe(null);
  });
});

const TOKENS_CSS = readFileSync(join(import.meta.dir, "../styles/tokens.css"), "utf8");

describe("laneUnread", () => {
  const withUnread = (n: number, key: string) =>
    task({ key, unread: n, messages: [msg({ unread: n > 0 })] });

  it("counts TASKS with news, not the messages inside them", () => {
    // A header stands over cards, so the question it answers is "how many of
    // these have I still to look at" — one per card however long its thread is.
    const lane = [withUnread(89, "a"), withUnread(1, "b"), withUnread(0, "c")];
    expect(laneUnread(lane, new Set())).toBe(2);
  });

  it("is zero on an empty lane, and on one nobody has news in", () => {
    expect(laneUnread([], new Set())).toBe(0);
    expect(laneUnread([withUnread(0, "a"), withUnread(0, "b")], new Set())).toBe(0);
  });

  it("respects the local marks, so a header clears with the card under it", () => {
    // The same `read` set the cards are drawn from — a lane that kept counting a
    // card the reader has just opened would be a header arguing with its column.
    const one = withUnread(1, "a");
    const read = markRead(new Set<string>(), one.key, "MSG-001");
    expect(laneUnread([one], new Set())).toBe(1);
    expect(laneUnread([one], read)).toBe(0);
  });
});

describe("isUpcomingTask", () => {
  const at = (iso: string) =>
    task({
      status: "upcoming",
      messages: [msg({ state: "pending", at: Math.floor(Date.parse(iso) / 1000) })],
      message_count: 1,
    });

  it("is true for scheduled work whose time has not come", () => {
    expect(isUpcomingTask(at("2026-08-16T18:00:00"), NOW)).toBe(true);
  });

  it("is FALSE once that time has gone by — overdue is not faded", () => {
    // The row most worth reading on the page is the one that should have run and
    // did not; greying it would mute exactly the wrong line.
    expect(isUpcomingTask(at("2026-08-16T09:00:00"), NOW)).toBe(false);
  });

  it("is false for every other lane, however far ahead its next run is", () => {
    // A Done task usually has a next run scheduled too, and its title is history
    // that HAS happened. The lane is half the question, not a proxy for it.
    for (const status of ["done", "in_progress", "blocked", "archived"] as const) {
      const t = task({
        status,
        messages: [
          msg({ state: "pending", at: Math.floor(Date.parse("2026-09-01T09:00:00") / 1000) }),
        ],
      });
      expect(isUpcomingTask(t, NOW)).toBe(false);
    }
  });
});

describe("the unread mark", () => {
  it("says 'N unread' on a container and stays silent on a leaf", () => {
    // The count is not lost, only unprinted: it is the ring's tooltip and part of
    // its accessible name, and ONLY where the mark stands for a number the ink
    // does not print. A leaf keeps the status word.
    expect(taskUnreadLabel(0)).toBeNull();
    expect(taskUnreadLabel(1)).toBe("1 unread");
    expect(taskUnreadLabel(211)).toBe("211 unread");
  });

  it("SAYS unread even with no count, so a leaf's dot is not sight-only", () => {
    // One word, one source: the same constant the message rows' marker speaks.
    expect(UNREAD_LABEL).toBe("Unread");
  });

});

// ---- the status vocabulary's five hues ------------------------------------------
// Upcoming · In Progress · Done · Failed · Archive. Read out of tokens.css because
// the whole vocabulary only works if the five stay DISTINCT in both themes, and
// two of them were swapped on 2026-08-17 (Upcoming to grey, Archive off grey to a
// muted violet — and then, the same day, off that violet to a dusty rose, because
// at ring size a low-chroma violet beside a grey is two greys).
//
// A colour test cannot judge taste. What it can pin is that the five are five, that
// neither theme was left behind, that the two that moved did not move onto each
// other or onto a neighbour — and, since the violet cleared every one of those and
// still failed, that Archive is far enough from Upcoming in CHROMA to be told apart
// at a glance rather than merely under a picker.

/** The `--status-*` and `--activity` values of one palette block. */
function statusHues(selector: string): Record<string, string> {
  const at = TOKENS_CSS.indexOf(selector + " {");
  expect(at).toBeGreaterThan(-1);
  const block = TOKENS_CSS.slice(at, TOKENS_CSS.indexOf("\n}", at));
  const out: Record<string, string> = {};
  for (const [, name, value] of block.matchAll(
    /--(status-[a-z_]+|activity):\s*([^;]+);/g,
  )) {
    out[name] = value.trim();
  }
  return out;
}

/** Any single token's value out of one palette block — for the ones Upcoming
 *  borrows rather than restates (`var(--fg-muted)`), which have to be RESOLVED
 *  before two colours can be compared as colours. */
function paletteHex(selector: string, token: string): string {
  const at = TOKENS_CSS.indexOf(selector + " {");
  expect(at).toBeGreaterThan(-1);
  const block = TOKENS_CSS.slice(at, TOKENS_CSS.indexOf("\n}", at));
  const found = block.match(new RegExp(`--${token}:\\s*(#[0-9a-f]{6});`));
  expect(found).toBeTruthy();
  return found![1];
}

/** `#rrggbb` as three 0-255 numbers, so a claim about a hue can be arithmetic
 *  over the actual channels rather than a string comparison — two colours that
 *  differ by one bit are different strings and the same colour. */
function channels(hex: string): number[] {
  expect(hex).toMatch(/^#[0-9a-f]{6}$/);
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

// ---- where the status ring is drawn, and where it is not -----------------------
// The ring is the page's status vocabulary, so the question is not whether it is
// good but whether each place it appears is SAYING something there. On a board card
// it usually was not: the lane header states the lane, and every card in that lane
// then said it again next to its id (Akshil, 2026-08-17 — "just repetitive here").
//
// But "repetitive" is a claim about AGREEMENT, and `failed` is a flag beside
// `status` rather than a value of it, so the two can disagree — a broken run triaged
// to Done, or live again (server routers/tasks.py `_failed`). On those cards the
// ring was the only at-rest mark saying the run broke, and deleting it outright lost
// a signal rather than a repetition. So the rule is conditional, and it is pinned
// from both ends: the RULE as logic over `isFailedTask` and `taskColumn`, which is
// what the card asks, and the CALL SITE as source, because "only when it disagrees
// with the lane" is a claim about markup no unit of pure logic can hold.

describe("the board card's status ring", () => {
  /** Exactly what the card asks: does the ring say anything the lane has not? */
  const saysSomething = (t: Task) => isFailedTask(t) && taskColumn(t) !== "blocked";

  it("says nothing extra on a card whose status IS its lane", () => {
    // The common card, and the whole of what was asked for. Every lane, including
    // Failed itself — a failed card in the Failed lane is the agreement case, and
    // its header has already said the word.
    for (const status of ["upcoming", "in_progress", "done", "archived"] as const) {
      expect(saysSomething(task({ status }))).toBe(false);
    }
    expect(saysSomething(task({ status: "blocked", failed: true }))).toBe(false);
    // A lane the client does not recognise is filed under Done (taskColumn), and it
    // agrees with the lane it was filed into, so it draws nothing either.
    expect(saysSomething(task({ status: "invented-later" as Task["status"] }))).toBe(false);
  });

  it("draws on a failed task filed somewhere other than Failed", () => {
    // The two directions `_failed` documents: a broken run the user triaged away,
    // and one whose session is live again. Both sit under a header that says nothing
    // about the failure, so the ring is the card's only at-rest tell — the Re-send
    // button is hover-revealed, and a control is not a signal.
    expect(saysSomething(task({ status: "done", failed: true }))).toBe(true);
    expect(saysSomething(task({ status: "in_progress", failed: true }))).toBe(true);
    expect(saysSomething(task({ status: "archived", failed: true }))).toBe(true);
  });

});

// ---- which thing on the board is a surface -------------------------------------
// The board has been round this loop twice. The lane painted a fill at rest, so an
// empty lane was a grey slab and every card competed with the box around it (Akshil,
// 2026-08-17, against flow side by side); the fill came off and a `--border` hairline
// went on in its place, because unfilled and unbounded a column had no edge at all.
// On 2026-08-18 the hairline turned out to be the same mistake in thinner form —
// five outlined boxes read as five boxes — and both were replaced by the thing that
// was actually wanted: an ORDERING. The lane is a fill that LOSES to the card, the
// card is the only surface that steps toward the reader, and the collapsed rail
// keeps its hairline because it is a control rather than a column.
//
// So what is read out of the stylesheets is the ordering itself (page < lane < card
// in dark, card above lane in light — asserted on the token VALUES, since a
// relationship written only in prose is one a later tuning can silently invert), the
// open lane's lack of an edge against the rail's, the card's lift in both themes,
// and the drop states, which have to keep announcing themselves by ADDING paint on a
// box that now has a resting fill again.

/** A token's value in one of tokens.css's two palette blocks. */
function token(name: string, theme: "dark" | "light"): string {
  const lightAt = TOKENS_CSS.indexOf(':root[data-theme="light"]');
  const scope = theme === "dark" ? TOKENS_CSS.slice(0, lightAt) : TOKENS_CSS.slice(lightAt);
  const found = scope.match(new RegExp(`${name}:\\s*([^;]+);`));
  if (!found) throw new Error(`tokens.css has no ${name} in the ${theme} palette`);
  return found[1].trim();
}

/** Rough perceived lightness of a `#rrggbb`, enough to order three greys. */
function lightness(hex: string): number {
  const m = hex.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  if (!m) throw new Error(`not a hex colour: ${hex}`);
  const [r, g, b] = m.slice(1).map((h) => parseInt(h, 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

describe("the board's surfaces", () => {
  it("orders page, lane and card so the card is the lit one", () => {
    // The relationship the two tokens exist for. In dark all three are painted, and
    // they have to climb: the lane is a whisper above the page (a column you can
    // see) and the card a clear step above the lane (the thing you look at).
    const dark = ["--bg", "--tasks-lane-bg", "--tasks-card-bg"].map((t) =>
      lightness(token(t, "dark")),
    );
    expect(dark[0]).toBeLessThan(dark[1]);
    expect(dark[1]).toBeLessThan(dark[2]);
    // The lane must not become a slab on its way up — half of the page's own gap to
    // the card is already more contrast than a quiet ground can carry.
    expect(dark[1] - dark[0]).toBeLessThan((dark[2] - dark[0]) / 2);
    // In light the page is the lightest thing available, so only the half that can
    // still be stated is: the card stays above the lane.
    expect(lightness(token("--tasks-lane-bg", "light"))).toBeLessThan(
      lightness(token("--tasks-card-bg", "light")),
    );
    // The card's own fill must be a NEUTRAL charcoal in dark, not the blue-leaning
    // grey `--bg-panel` is: a card whose blue channel runs away from its red reads
    // as grey over a near-black page rather than as black-tinted (Akshil,
    // 2026-08-18, against flow).
    const cardHex = token("--tasks-card-bg", "dark").match(/^#(..)(..)(..)$/)!;
    const [cr, , cb] = cardHex.slice(1).map((h) => parseInt(h, 16));
    expect(cb - cr).toBeLessThan(6);
  });

});

describe("the status ring's five hues", () => {
  const LANES = [
    "status-upcoming",
    "status-progress",
    "status-done",
    "status-failed",
    "status-archived",
  ];

  for (const [theme, selector] of [
    ["dark", ":root"],
    ["light", ':root[data-theme="light"]'],
  ] as const) {
    it(`gives ${theme} all five lanes, and five different values`, () => {
      const hues = statusHues(selector);
      for (const lane of LANES) expect(hues[lane]).toBeTruthy();
      // Five lanes, five hues. A duplicate is a vocabulary with a word missing.
      expect(new Set(LANES.map((l) => hues[l])).size).toBe(5);
    });

    it(`keeps ${theme}'s Archive off grey and off every live lane`, () => {
      const hues = statusHues(selector);
      const archive = hues["status-archived"];
      // Not the grey Upcoming took, and not the blue either.
      expect(archive).not.toBe(hues["status-upcoming"]);
      expect(archive).not.toBe(hues["activity"]);
      // A literal, and a ROSE: red leads, and blue stands well clear of green.
      expect(archive).toMatch(/^#[0-9a-f]{6}$/);
      const [r, g, b] = channels(archive);
      expect(r).toBeGreaterThan(g);
      expect(r).toBeGreaterThan(b);
      // The blue-over-green margin is what separates a rose from a RED: on
      // --status-failed those two channels are equal, so a warm hue with b == g is
      // the failed lane wearing a different lightness. It is also what keeps it off
      // the dull bronze that was tried and lost, which reads as a dimmer In
      // Progress for exactly the opposite reason (b below g).
      expect(b - g).toBeGreaterThanOrEqual(25);
      // Low-saturation, so a filed lane never out-shouts a live one: the spread
      // between the strongest and weakest channel stays modest.
      expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(90);
    });

    it(`makes ${theme}'s Archive read as a colour beside Upcoming's grey`, () => {
      // The one thing the old muted violet got wrong, and the reason this test is
      // about CHANNELS rather than about the two values differing: #a898cb was a
      // different string from --fg-muted and still read as barely-tinted grey at
      // ring size — "quite similar" (Akshil, 2026-08-17). Distinguishable means the
      // two are far apart in CHROMA, so a reader can tell them apart at a glance and
      // not merely under a colour picker.
      const hues = statusHues(selector);
      // Upcoming is `var(--fg-muted)`, so resolve it: the grey it borrows is the
      // thing Archive has to be told apart from, not the token's spelling.
      const grey = channels(paletteHex(selector, "fg-muted"));
      const archive = channels(hues["status-archived"]);
      const chroma = (c: number[]) => Math.max(...c) - Math.min(...c);
      // A near-neutral, as a grey must be — this is what Archive is up against.
      expect(chroma(grey)).toBeLessThanOrEqual(15);
      // ...and Archive carries real chroma, several times the grey's. The old violet
      // cleared this by hue but not by margin, which is why the margin is the pin.
      expect(chroma(archive)).toBeGreaterThanOrEqual(40);
      expect(chroma(archive) - chroma(grey)).toBeGreaterThanOrEqual(30);
      // And it is WARM: at this saturation a cool hue collapses into "cool grey",
      // which is the mistake being corrected. Red leads on the rose and does not on
      // the grey (whose channels only ever climb towards blue).
      expect(archive.indexOf(Math.max(...archive))).toBe(0);
      expect(grey.indexOf(Math.max(...grey))).toBe(2);
    });
  }

});

// ---- expanding a task shows the WHOLE thread -----------------------------------
// There was a dashed "Show N more" button under the first three messages, so
// reading a thread of twenty-six was two gestures for one intention (Akshil,
// 2026-08-18). The cap was never a rendering choice — the listing endpoint sends
// three per row because it runs for every task on the page — so removing it is a
// FETCH moved onto the disclosure, not a slice widened. These claims are about
// where that trip is triggered, which no pure function can hold.

describe("expanding a task", () => {
  it("still draws every message it holds once the fetch lands", () => {
    // The pure half of the same promise: nothing slices the loaded thread. A
    // twelve-message task expanded shows twelve.
    const t = task({}, 12);
    expect(threadView(t).messages.length).toBe(PREVIEW_MESSAGES);
    expect(threadView(t).more).toBe(true);
    const full = threadView(t, thread(12));
    expect(full.messages.length).toBe(12);
    expect(full.more).toBe(false);
    expect(full.hidden).toBe(0);
  });
});

// ---- what a click on a LEAF row does -------------------------------------------
// Dropping the chevron left a one-message row's press doing nothing at all, which
// Akshil noticed and disliked (2026-08-17). With nothing to expand, "open it" is
// the only thing the press can mean — and what it opens is that one message,
// through the message row's own path.

describe("a one-message row's click", () => {
  it("names its single message, and names nothing on a task that never ran", () => {
    const one = task({ message_count: 1, messages: [msg({ message_id: "MSG-001" })] });
    expect(soleMessage(one)!.message_id).toBe("MSG-001");
    // Nothing to open: no transcript, no message, so the row must stay inert
    // rather than navigate somewhere half-built.
    expect(soleMessage(task({ message_count: 0, messages: [] }))).toBe(null);
    // ...and an ACCORDION is never this: its press is the disclosure. Even one
    // holding a window of a single message, which a busy thread can arrive as.
    expect(soleMessage(task({ message_count: 40, messages: [msg()] }))).toBe(null);
    // Asked of what the row HOLDS, so it is the same list the row's mark and its
    // count are arithmetic over.
    const held = [msg({ message_id: "MSG-009" })];
    expect(soleMessage(one, held)!.message_id).toBe("MSG-009");
  });

  it("goes to the thread, the same way every other row with a session does", () => {
    // No per-turn anchor from a TASK row: `msg=` is a message row's business, and
    // taskHref (what openThreadIntent hands over) never carries one.
    const one = task({ message_count: 1, messages: [msg({ anchor: "uuid-7" })] });
    expect(openThreadIntent(one)!.href).toBe(taskHref(one)!);
    expect(openThreadIntent(one)!.href).not.toContain(MESSAGE_ANCHOR_PARAM);
  });

  it("stays inert when there is no session to open and no run to edit", () => {
    // Nothing built here can navigate to nowhere: openThreadIntent answers null
    // without a session, and the row's href is exactly that intent's.
    expect(openThreadIntent(task({ session_id: "" }))).toBe(null);
    expect(messageHref(task({ session_id: "" }), msg())).toBe(null);
  });
});

// ---- what a click on a row with NO message does ---------------------------------
// The leaf arm above left one shape of row still doing nothing: zero messages.
// `expandable` is message_count > 1 and `sole` is exactly one, so a task with none
// fell through both and the press was inert on a row that looked pressable (Akshil,
// 2026-08-17: "the (untitled) aren't clickable").
//
// It is the minority path — the sibling change that recovers a real first message
// took these from 43 rows to 10 on live data — and the 10 are worth opening: four
// hand-written fixture transcripts, and six sessions whose only user records were
// slash-command envelopes (`/clear`, `/making-a-release`, `/mcp`, `/capture-idea`),
// which still hold assistant turns to read. What has no session AT ALL is a
// `pending:<entry>` that has never run, and that one stays inert — and now says so.

describe("a row with no message at all", () => {
  /** Zero messages, and a session to open. */
  const ran = task({ message_count: 0, messages: [] }, 0);
  /** Zero messages and never run: §5 mints the session id on the first run. */
  const never = task({ key: "pending:e1", session_id: "", message_count: 0, messages: [] }, 0);

  it("opens the thread, through the one intent the Open chat button asked", () => {
    // And where it lands is the thread, top of the chat, with no per-turn anchor.
    expect(openThreadIntent(ran)!.href).toBe(taskHref(ran)!);
  });

  it("marks nothing on the way — there is no message to mark", () => {
    // Not a special case in the row: with the whole thread in hand (all none of
    // it) taskUnread's count IS the dots, counted, so it is 0...
    expect(taskUnread(ran, new Set())).toBe(0);
    // ...and openThreadIntent's mark is `unread > 0`, so the intent says no.
    expect(openThreadIntent(ran, taskUnread(ran, new Set()))!.markRead).toBe(false);
  });

  it("stays inert with no session — and stops advertising a press", () => {
    // Nothing to open: §5 has not minted the id yet, so all four arms decline.
    expect(upcomingEditEntry(never)).toBe(null);
    expect(soleMessage(never)).toBe(null);
    expect(openThreadIntent(never)).toBe(null);
    expect(isExpandable(never)).toBe(false);
  });

  it("opens an APP folder's task on its entry page, not its listing", () => {
    // Akshil, 2026-10-06: "any folder we open from the tasks page should open
    // app by default". `entry` is the server's answer (app_listing.app_entry,
    // else a plain index.html); absent or "" keeps the folder door.
    const ran = task({ session_id: "s1", entry: "/Users/me/Desktop/fused/index.html" }, 0);
    expect(taskHref(ran)).toBe(
      "/explorer/view/Users/me/Desktop/fused/index.html?_side=claude&session_id=s1",
    );
    expect(taskHref({ ...ran, entry: "" })).toBe(
      "/explorer/view/Users/me/Desktop/fused?_side=claude&session_id=s1",
    );
    const waiting = task({
      key: "pending:e1",
      session_id: "",
      status: "queued",
      entry_origin: "chat",
      entry: "/Users/me/Desktop/fused/index.html",
    }, 0);
    expect(taskHref(waiting)).toBe(
      "/explorer/view/Users/me/Desktop/fused/index.html?_side=claude&session_id=&queued=e1",
    );
  });

  it("OPENS a queued row by the entry it is waiting as", () => {
    // A task waiting in a folder's line has no session — nothing of it has run —
    // and this used to be the end of it, so a chat a reader had typed into
    // minutes before could not be opened from anywhere (2026-09-12). The entry
    // is the name it has, and `queued=` is the door.
    const waiting = task({
      key: "pending:e1",
      session_id: "",
      status: "queued",
      entry_origin: "chat",
      message_count: 0,
      messages: [],
    }, 0);
    expect(taskHref(waiting)).toBe(
      "/explorer/view/Users/me/Desktop/fused?_side=claude&session_id=&queued=e1",
    );
    expect(openThreadIntent(waiting)).not.toBe(null);
    // NOT EVERY `pending:` KEY. An upcoming one-off is keyed that way too and its
    // row press opens the EDIT FORM — `activate` runs the thread arm first, so a
    // wider rule would have taken the form away from every scheduled message.
    expect(taskHref({ ...waiting, status: "upcoming" })).toBe(null);
    // …AND ONLY A CHAT'S OWN WAITING WORK (🔴 review 2026-09-12). ONE DOOR PER
    // TASK: a queued row a FORM composed still has an instruction to edit, and
    // that is what its press opens — a task's door must not depend on whether
    // its folder happened to be busy when the reader clicked.
    expect(taskHref({ ...waiting, entry_origin: "" })).toBe(null);
    expect(taskHref({ ...waiting, entry_origin: undefined })).toBe(null);
    // …and a task that HAS run is opened by its transcript, exactly as before.
    expect(taskHref({ ...waiting, session_id: "sess-1" })).toBe(
      "/explorer/view/Users/me/Desktop/fused?_side=claude&session_id=sess-1",
    );
  });

  it("leaves the other two shapes of row pressable, and pointed at the thread", () => {
    // EXACTLY ONE message: the thread arm answers for it like every other row
    // with a session. The MESSAGE row inside it is what still carries `msg=`.
    const one = task({ message_count: 1, messages: [msg({ anchor: "uuid-7" })] });
    expect(soleMessage(one)!.anchor).toBe("uuid-7");
    expect(messageHref(one, soleMessage(one)!)).toBe(
      `${taskHref(one)!}&${MESSAGE_ANCHOR_PARAM}=uuid-7`,
    );
    expect(pressableFor(one)).toBe(true);

    // TWO OR MORE opens the thread as well, at the end of the chat — expanding it
    // is the chevron's job and no longer competes with the row's press.
    const many = task({ message_count: 5 }, 5);
    expect(isExpandable(many)).toBe(true);
    expect(openThreadIntent(many)).not.toBe(null);
    expect(pressableFor(many)).toBe(true);

    // And the zero-message-with-a-session row is pressable too, which is the
    // whole change; only the never-run row is not.
    expect(pressableFor(ran)).toBe(true);
    expect(pressableFor(never)).toBe(false);
  });
});

// ---- what a click on an UPCOMING row does ---------------------------------------
// A LEAF row's press opened its one message — a transcript turn — and for an
// Upcoming task that is the wrong content: its whole point is the instruction that
// has not run yet, which lives in the form (Akshil, 2026-08-17: "when i click on
// upcoming tasks i think they should open up the edit modal", then narrowed to
// "this should be only for 1 message tasks").
//
// So Edit is a NARROWING of the leaf arm, not a lane-wide override. Which is why
// the accordion stays first and the chevron never has to become a control: a
// repeating task with past runs still toggles on its own press, whatever its lane,
// so one click can never both expand a row and open a form.

describe("an upcoming row's click", () => {
  /** Repeating, already run three times, and its next run named: NOT this arm. */
  const soon = task(
    {
      status: "upcoming",
      message_count: 3,
      next_run: Math.floor(Date.parse("2026-08-18T09:00:00") / 1000),
      next_run_entry: "e-next",
    },
    3,
  );
  /** A one-off that has never run: the `pending:<entry>` shape, holding its own
   *  pending message and nothing else. */
  const oneOff = task({
    key: "pending:e9",
    session_id: "",
    status: "upcoming",
    message_count: 1,
    messages: [msg({ message_id: "MSG-001", state: "pending", entry_id: "e9", ran_at: 0 })],
  });

  it("claims a ONE-message upcoming row, and never a multi-message one", () => {
    // The lane comes from taskColumn — the Board's own filing function — so the two
    // views cannot disagree about what "Upcoming" means.
    expect(taskColumn(oneOff)).toBe("upcoming");
    expect(upcomingEditEntry(oneOff)).toBe("e9");
    // THREE PAST MESSAGES AND UPCOMING is the accordion, not the form: this inherits
    // soleMessage's isExpandable guard, so the narrowing is not a second predicate.
    expect(taskColumn(soon)).toBe("upcoming");
    expect(soleMessage(soon)).toBe(null);
    expect(upcomingEditEntry(soon)).toBe(null);
    // Every other lane declines too, so a row that has run is never the form.
    expect(upcomingEditEntry(task({ status: "done" }))).toBe(null);
    expect(upcomingEditEntry(task({ status: "blocked" }))).toBe(null);
    expect(upcomingEditEntry(task({ status: "in_progress" }))).toBe(null);
    // The COUNT is asked of what the row HOLDS, as soleMessage's is — so a row the
    // listing calls one message but whose fetched thread holds two is the accordion,
    // not the form.
    expect(
      upcomingEditEntry(oneOff, [msg({ message_id: "MSG-001" }), msg({ message_id: "MSG-002" })]),
    ).toBe(null);
  });

  it("claims a QUEUED one-off too — the same row, told to wait", () => {
    // A one-off due into a folder somebody's run is holding is upcoming work
    // that has been asked to wait, and the queue is not supposed to change what
    // a task IS. It was the one lane whose row could not be pressed at all: no
    // session to open (nothing has run), no chat door (its origin is the form,
    // not a composer), and this arm declining left the row inert (review, PR
    // #1124).
    const waiting = { ...oneOff, status: "queued" as const };
    expect(taskColumn(waiting)).toBe("queued");
    expect(upcomingEditEntry(waiting)).toBe("e9");
    // Which IS the press: nothing else answers for this row.
    expect(openThreadIntent(waiting)).toBe(null);
    // The other two conditions still carry the weight — a queued row with a
    // thread behind it is the accordion, exactly as an upcoming one is.
    expect(upcomingEditEntry({ ...soon, status: "queued" as const })).toBe(null);
  });

  it("names the entry run-now and the drag would name — never a second one", () => {
    // runNowTarget's answer, so Edit and Run now act on the same run: a one-off's is
    // the pending message it holds, and a row that names a run it does not hold uses
    // the server's `next_run_entry`.
    expect(runNowIntent(oneOff)!.entryId).toBe(upcomingEditEntry(oneOff)!);
    const named = task({
      status: "upcoming",
      message_count: 1,
      messages: [msg({ state: "sent", entry_id: "e-old" })],
      next_run: Math.floor(Date.parse("2026-08-18T09:00:00") / 1000),
      next_run_entry: "e-next",
    });
    expect(upcomingEditEntry(named)).toBe("e-next");
    expect(runNowIntent(named)!.entryId).toBe("e-next");
  });

  it("answers only when there is no thread to open, through the one callback", () => {
    // The `pending:<entry>` row this arm is for has no session at all, so the two
    // arms never compete for the same row in practice.
    expect(openThreadIntent(oneOff)).toBe(null);
    expect(upcomingEditEntry(oneOff)).toBe("e9");
  });

  it("falls through rather than opening a blank form when the entry is unknown", () => {
    // The one message is not pending (or is a chat, which carries no entry_id) and
    // the server named no next run — then there is nothing to edit and the row means
    // what it meant before: open that message.
    const vague = task({
      status: "upcoming",
      message_count: 1,
      messages: [msg({ kind: "chat", state: "pending", entry_id: "" })],
    });
    expect(upcomingEditEntry(vague)).toBe(null);
    expect(soleMessage(vague)).not.toBe(null);
    // It still has a session, so the thread arm answers and the row is pressable.
    expect(pressableFor(vague)).toBe(true);
    // And with nothing to expand or open either, it is honestly inert.
    expect(
      pressableFor(
        task({ status: "upcoming", session_id: "", message_count: 0, messages: [] }, 0),
      ),
    ).toBe(false);
  });
});

/** `pressable` as the row computes it — the arms of `activate`, evaluated here so
 *  the cases can be asserted as VALUES rather than only as source. `expandable` is
 *  absent since 2026-08-18: the disclosure is the chevron's own button, and the row
 *  must not advertise a press its own handler no longer makes. */
function pressableFor(t: Task): boolean {
  const chat = openThreadIntent(t, taskUnread(t, new Set()));
  const edit = upcomingEditEntry(t);
  return chat !== null || edit !== null;
}

// ---- what a click on a MESSAGE row does -----------------------------------------
// The same principle one level down (Akshil, 2026-08-17: "for multi-message tasks
// when i click on the message, that should open the edit modal"): a message that has
// not gone out is an INSTRUCTION and belongs in the form; one that has run is a
// TRANSCRIPT TURN and belongs in the transcript. A form over a spent entry would
// present a Save that means nothing, which is why the split is not "every message
// row goes to the form".

describe("a message row's click", () => {
  it("edits a message that has not gone out, on its OWN entry", () => {
    expect(messageEditEntry(msg({ state: "pending", entry_id: "e-mine" }))).toBe("e-mine");
    // Its own, never the task's next run: a repeating task has several pending
    // occurrences and the row pressed is the one the reader means. Resolving an
    // occurrence UP to its template is Scheduled.tsx's job, as it already is for the
    // pencil.
    expect(
      messageEditEntry(msg({ state: "pending", entry_id: "occ-3", template_id: "tpl-1" })),
    ).toBe("occ-3");
  });

  it("sends every message that HAS run to its turn in the transcript", () => {
    // `sending` is mid-flight and already beyond changing; the four settled states
    // have had their whole life. All five keep today's behaviour.
    for (const state of ["sending", "sent", "missed", "error", "cancelled"] as const) {
      expect(messageEditEntry(msg({ state, entry_id: "e1" }))).toBe(null);
    }
    // Including the ones that went wrong — missed, failed and cancelled have run, so
    // the transcript is still where they are read.
    expect(messageEditEntry(msg({ state: "sent", turn: "unknown", entry_id: "e1" }))).toBe(
      null,
    );
    // The same predicate Cancel asks, deliberately: a message the server would
    // refuse to cancel is one it would refuse to edit.
    expect(cancelIntent(msg({ state: "pending", entry_id: "e-mine" }))!.id).toBe("e-mine");
    expect(canCancel(msg({ state: "sent", entry_id: "e1" }))).toBe(false);
  });

  it("falls through to the transcript when a pending message names no entry", () => {
    // A CHAT message was delivered the moment it was typed, so the schedule has no
    // record of it to open a form on.
    expect(messageEditEntry(msg({ kind: "chat", state: "pending", entry_id: "" }))).toBe(
      null,
    );
  });

  it("runs both meanings through ONE handler, and marks only the transcript one", () => {
    expect(isUnread("sess-1", msg({ state: "pending", ran_at: 0 }), new Set())).toBe(false);
  });
});

// ---- where Archive is drawn ----------------------------------------------------
describe("the archive action", () => {
  it("goes BOTH ways now, from one intent, on both views", () => {
    // And the old, wrong version of this button stays gone: its move named a
    // lane (Archive → In Progress), and nothing here names one.
    expect(filingIntent(task({ status: "archived" }))!.lane).toBe(null);
    // And the DRAG onto Done is the same verb, not a lane choice.
    expect(dropAction(task({ status: "archived" }), "done")).toEqual({ kind: "unarchive" });
  });

});

// ---- the delete affordance ---------------------------------------------------
// The page's one IRREVERSIBLE verb (design.md §2). Three claims worth holding in
// code rather than in a screenshot: that the guard is the server's guard, that
// every surface goes through ONE dialog whose words say what is destroyed, and
// that nothing about it is red until it is pointed at.

describe("the delete affordance", () => {
  it("refuses exactly the lane the server refuses, in the server's words", () => {
    // in_progress ONLY. The needs_attention turn parked on a permission card
    // is deletable (Akshil, 2026-10-19): the server stops that run itself
    // before taking the row, so the trash stays live and the dialog opens.
    expect(eraseBlocked(task({ status: "in_progress" }))).toBe(true);
    expect(eraseBlocked(task({ status: "needs_attention" }))).toBe(false);
    for (const status of ["upcoming", "queued", "blocked", "done", "archived"] as const) {
      expect(eraseBlocked(task({ status }))).toBe(false);
    }
    // And the hint is the refusal's own first clause, so the caption and the
    // 409 cannot promise different reasons.
    expect(ERASE_BLOCKED_HINT).toBe("Stop the run first");
  });

});

// ---- the draft, as the thread's first row (Akshil, 2026-09-12) --------------
// Expanding a task shows its messages. A task whose composer is holding unsent
// words showed them all EXCEPT the newest thing in the conversation, which is
// the one a reader expanded the row to find. So the thread grows one row at its
// head: the pencil where the ring goes, the id the words would have, the words
// quoted like every other row, and when they were typed.

describe("an expanded thread leads with the draft it is carrying", () => {
  it("numbers it as the NEXT message of the thread", () => {
    // A message id is derived — the Nth message in time order IS MSG-N
    // (tasks_store.message_ids) — so the words that have not gone yet are
    // `message_count + 1`, and no fetch is needed to say so.
    expect(nextMessageId(3)).toBe("MSG-004");
    expect(nextMessageId(0)).toBe("MSG-001");
    // The Python's width is a MINIMUM, not a cap: a four-digit thread grows a
    // digit rather than wrapping to a wrong id.
    expect(nextMessageId(999)).toBe("MSG-1000");
    // Nonsense off the wire lands on the first message rather than on `MSG-NaN`.
    expect(nextMessageId(-4)).toBe("MSG-001");
    expect(nextMessageId(Number.NaN)).toBe("MSG-001");
    // Shaped exactly like the ids the server sends, which is the whole point of
    // a second implementation of `tasks_store.format_message_id`.
    expect(nextMessageId(11)).toMatch(/^MSG-\d{3}$/);
  });

  it("costs the thread's arithmetic nothing", () => {
    const view = threadView(
      task({ message_count: 3, draft: { preview: "unsent", updated_at: 1 },
             messages: [msg({}), msg({}), msg({})] }),
    );
    expect(view.messages).toHaveLength(3);
    expect(view.hidden).toBe(0);
    expect(view.more).toBe(false);
  });

  it("is never a DRAFT row's, because a draft row has no thread to head", () => {
    // Both kinds carry `message_count: 0` (routers/tasks.py `_draft_row`,
    // `_new_chat_draft_row`) — the session-bound task draft included, which has
    // a session but still no messages of its own — so `isExpandable` is false
    // and the accordion never opens. Nothing to leave out; there is no row.
    const bound = task({
      key: "draft:d9", kind: "draft", draft_kind: "task", state: "draft",
      status: "upcoming", session_id: "s-9", message_count: 0, messages: [],
      draft: { preview: "half a thought", updated_at: 1 },
    });
    expect(isExpandable(bound)).toBe(false);
    const chat = task({
      key: "new:/Users/me/news", kind: "draft", draft_kind: "chat", state: "draft",
      status: "upcoming", message_count: 0, messages: [],
      draft: { preview: "unsent", updated_at: 1 },
    });
    expect(isExpandable(chat)).toBe(false);
  });
});

// ---- where does a draft row's press go? (Akshil, 2026-09-12) ----------------
// ONE RULE, and it is the ROW's rather than the draft's kind: a row with no
// session is a draft and always opens the New task modal; a row with a session
// always opens its chat. The build before this one sent the two draft kinds to
// two different places and tried to warn about it in the chip's wording ("Draft
// reply") — a label apologising for a press. The press is what changed instead,
// and the chip went back to one word for every kind.

describe("the Draft chip says ONE word, whichever kind of draft it is", () => {
  const taskDraft = task({
    key: "draft:d1", kind: "draft", draft_kind: "task", status: "upcoming",
    title: "Half a thought",
    form: { description: "Half a thought about the news", updated_at: 300 },
  });
  const chatDraft = task({
    key: "new:/Users/me/news", kind: "draft", draft_kind: "chat",
    status: "upcoming", file: "/Users/me/news", title: "unsent words",
    form: undefined, draft: { preview: "unsent words", updated_at: 200 },
  });
  const withChatDraft = task({
    key: "s-live", status: "in_progress",
    draft: { preview: "one more thing", updated_at: 100 },
  });

  it("is `Draft` on all three rows that carry unsent words", () => {
    // An unfinished form, a never-sent chat, and an ordinary task whose
    // composer is holding something: one mark, because a reader scanning the
    // list is being told the same thing by all three.
    expect(draftTag(taskDraft)!.text).toBe(DRAFT_CHIP);
    expect(draftTag(chatDraft)!.text).toBe(DRAFT_CHIP);
    expect(draftTag(withChatDraft)!.text).toBe(DRAFT_CHIP);
    // Almost every row has neither.
    expect(draftTag(task({ key: "plain", status: "done" }))).toBe(null);
    expect(draftTag(task({ key: "plain", status: "done", draft: null }))).toBe(null);
  });

  it("is HELD, not listed, while the side peek has that row's chat open", () => {
    // The peek's composer loads the row's unsent message, so the chip, the
    // draft line and the ring's dot would repeat what the reader is looking at
    // one pane to the right (Akshil, 2026-09-17, item 7). Only a row with a
    // session can be peeked, and only one with a draft has anything to hide.
    expect(draftHeldByPeek(withChatDraft, true)).toBe(true);
    expect(draftHeldByPeek(withChatDraft, false)).toBe(false);
    // A never-sent task draft has no chat to peek, so nothing is ever hidden.
    expect(draftHeldByPeek(taskDraft, true)).toBe(false);
    // …and a peeked row with nothing unsent has nothing to hide either.
    expect(draftHeldByPeek(task({ key: "s-quiet", status: "done" }), true)).toBe(false);
  });

  it("says the same word on a server that predates the second kind", () => {
    // No `draft_kind` at all: every draft row on that server is a form, and
    // nothing about the chip depends on the distinction anyway.
    expect(draftTag({ ...taskDraft, draft_kind: undefined })!.text).toBe(DRAFT_CHIP);
  });

  it("captions with the WORDS, not with the kind", () => {
    // What a reader hovering wants is a glimpse of the sentence.
    expect(draftTag(taskDraft)!.title).toBe("Half a thought about the news");
    expect(draftTag(chatDraft)!.title).toBe("unsent words");
    expect(draftTag(withChatDraft)!.title).toBe("one more thing");
    // A task draft with nothing typed anywhere still captions something.
    expect(draftTag(task({ key: "d", kind: "draft", draft_kind: "task",
                          title: "", form: undefined }))!.title).toBe("Draft");
  });

  it("does not split the FILTER either: all three are one facet", () => {
    for (const row of [taskDraft, chatDraft, withChatDraft]) {
      expect(hasDraft(row)).toBe(true);
      expect(draftTag(row)).not.toBe(null);
    }
  });

});

describe("a never-sent chat's row opens the New task card, like every draft row", () => {
  const chatDraft = task({
    key: "new:/Users/me/news", kind: "draft", draft_kind: "chat",
    status: "upcoming", file: "/Users/me/news", target: "/Users/me/elsewhere",
    // A conversation nobody has sent has no session — that absence IS the row.
    session_id: "",
    draft: { preview: "unsent words", updated_at: 200 },
  });

  it("comes back to the folder's chat, built out of the row's own `file`", () => {
    expect(chatPaneUrl(chatDraft.file!)).toBe(
      "/explorer/view/Users/me/news?_side=claude",
    );
  });

  it("answers `peekOpenable` for exactly the rows whose press opens a panel", () => {
    // design.md, Fix batch 6 §3 — the walk's own filter, and it is the two
    // questions the List row and the Board card already ask before they route a
    // press: a draft opens the New task form, a row with no session has no
    // conversation to show.
    expect(peekOpenable(task())).toBe(true);
    expect(peekOpenable(task({ kind: "draft" }))).toBe(false);
    expect(peekOpenable(task({ session_id: "" }))).toBe(false);
    // …and the two together, which is every draft the server actually sends.
    expect(peekOpenable(task({ kind: "draft", session_id: "" }))).toBe(false);
    // The same rows `openThreadIntent` refuses: one rule, asked twice.
    expect(openThreadIntent(task({ session_id: "" }))).toBeNull();
  });

  it("gives a session-less row no chat link to be ⌘-clicked into either", () => {
    // The row stretches a real <a href> over itself, and that href is the
    // thread's — null without a session. So "no row click opens the chat for a
    // session-less row" holds for every gesture, not just the plain click.
    expect(openThreadIntent(chatDraft)).toBe(null);
    expect(taskHref(chatDraft)).toBe(null);
    // …while a row WITH a session still opens its chat, unchanged.
    const live = task({ key: "s-live", session_id: "sess-9", target: "/Users/me/proj",
                        draft: { preview: "one more thing", updated_at: 100 } });
    expect(openThreadIntent(live)!.href)
      .toBe("/explorer/view/Users/me/proj?_side=claude&session_id=sess-9");
  });

  it("lifts onto In Progress and nowhere else — the drop is a Save, not a filing", () => {
    // design.md §4, 2026-09-14: a draft has no entry, no session and nothing
    // filed, so its one move is the one that makes it a task. WHICH drafts are
    // finished enough to send is the modal's Save gate, applied by the Board
    // (`cardLifts` → draft-run.canRunDraft) — tasks-lib offers the exit and does
    // not look inside the form, which is the seam the next test pins.
    for (const kind of ["chat", "task"] as const) {
      const draft = task({ kind: "draft", draft_kind: kind, status: "upcoming" });
      expect(dropLanes(draft)).toEqual(["in_progress"]);
      expect(dropAction(draft, "in_progress")).toEqual({ kind: "run-draft" });
      for (const lane of ["upcoming", "blocked", "done", "archived"] as const) {
        expect(dropAction(draft, lane)).toBeNull();
      }
    }
  });

});

// ---- no free-standing dots anywhere on the page --------------------------------
// The unread mark was a dot after a title for a day; the live ping was a blue dot
// in the same slot for much longer. They collided in 2026-08-17's screenshot ("why
// is there still a blue dot as well", Akshil) and the fix chosen then was colour —
// grey for unread, blue for live. Both are gone now: unread became the status
// ring's filled centre, and the ping went on 2026-08-18 because with the grey one
// away it was the last small filled circle after a title, which is what unread
// looks like in every app anybody uses.
//
// What is pinned here is the ABSENCE, from both ends: no markup renders such a
// dot, and no rule draws one.

describe("no dot follows a task title", () => {
  it("leaves `task.live` itself on the model, because only the RENDERING was wrong", () => {
    // The flag the ping was drawn from is untouched — the server still sends it and
    // the type still carries it — so bringing a mark back for it later is a
    // rendering decision rather than a data one. It just cannot be a filled dot
    // after a title.
    expect(task({ live: true }).live).toBe(true);
  });

  it("says the count on the marks that DO survive, and nowhere else", () => {
    expect(taskUnreadLabel(3)).toBe("3 unread");
    expect(taskUnreadLabel(0)).toBeNull();
  });
});

// ---- the time on a task row -----------------------------------------------------
// Akshil, 2026-08-17: "let's show the time as well for like besides the folder.
// Let's do that for every task". A time was only ever visible on a MESSAGE row
// until now, so a one-message task — which has no thread to expand — showed none.

describe("the time a task row prints", () => {
  const T = (iso: string) => Math.floor(Date.parse(iso) / 1000);

  it("shows an Upcoming task its NEXT run and a finished one its LAST", () => {
    const soon = task({
      status: "upcoming",
      next_run: T("2026-08-21T09:00:00"),
      messages: [msg({ state: "pending", ran_at: 0, at: T("2026-08-21T09:00:00") })],
    });
    expect(taskWhen(soon, NOW)).toMatchObject({ at: T("2026-08-21T09:00:00"), kind: "next" });
    const ran = task({
      status: "done",
      messages: [msg({ at: T("2026-08-16T09:00:00"), ran_at: T("2026-08-16T09:00:00") })],
    });
    expect(taskWhen(ran, NOW)).toMatchObject({ at: T("2026-08-16T09:00:00"), kind: "last" });
  });

  it("takes that rule from LANE_SORTS rather than keeping a second list", () => {
    // The lane sorted by `next-run` is the lane whose reader wants to know when the
    // work happens; every `last-run` lane wants to know when it did. Reading it off
    // that map is what stops a row and the lane it sits in from disagreeing.
    for (const lane of BOARD_COLUMNS.map((c) => c.key)) {
      const both = task({
        status: lane,
        next_run: T("2026-08-21T09:00:00"),
        messages: [
          msg({ message_id: "MSG-002", state: "pending", ran_at: 0,
                at: T("2026-08-21T09:00:00") }),
          msg({ message_id: "MSG-001", at: T("2026-08-16T09:00:00"),
                ran_at: T("2026-08-16T09:00:00") }),
        ],
      });
      const want = LANE_SORTS[taskColumn(both)].key === "next-run" ? "next" : "last";
      expect(taskWhen(both, NOW)!.kind).toBe(want);
    }
  });

  it("never says a run that HAPPENED is upcoming, even one newer than `now`", () => {
    // Two-window sync test, 2026-12-08: `now` is the page's ticking clock, so a
    // run landing between two ticks is a few seconds AHEAD of it, and a task
    // that had just finished said "in <1m" until the next tick.
    const nowS = NOW / 1000;
    const justRan = task({ status: "done", messages: [msg({ at: nowS + 20, ran_at: nowS + 20 })] });
    const when = taskWhen(justRan, NOW);
    expect(when).toMatchObject({ kind: "last", text: JUST_NOW, at: nowS + 20 });
    // …and the `last_active` fallback (no run in the window yet) likewise.
    const noRun = task({ status: "done", next_run: 0, last_active: nowS + 20, messages: [] });
    expect(taskWhen(noRun, NOW)).toMatchObject({ kind: "active", text: JUST_NOW });
    // The future direction is untouched where it is the point: a next run.
    const soon = task({ status: "upcoming", next_run: nowS + 20,
      messages: [msg({ state: "pending", ran_at: 0, at: nowS + 20 })] });
    expect(taskWhen(soon, NOW)).toMatchObject({ kind: "next", text: IMMINENT });
  });

  it("falls back to the other time rather than printing nothing", () => {
    // An Upcoming task whose pending message is outside the window still ran once,
    // and that run is the only time it has.
    const upcomingNoNext = task({ status: "upcoming", next_run: 0, messages: [
      msg({ at: T("2026-08-16T09:00:00"), ran_at: T("2026-08-16T09:00:00") }),
    ] });
    expect(taskWhen(upcomingNoNext, NOW)).toMatchObject({ kind: "last" });
  });

  it("a Done recurring row with past activity prints it — Active, not the next run", () => {
    // The original fixture, unchanged: the session's own clock is in the past
    // (`task()`'s default `last_active`), so outside Upcoming it outranks the
    // repeat still coming.
    const doneWithNext = task({ status: "done", next_run: T("2026-08-21T09:00:00"),
      messages: [msg({ state: "pending", ran_at: 0, at: T("2026-08-21T09:00:00") })] });
    const when = taskWhen(doneWithNext, NOW);
    expect(when).toMatchObject({ kind: "active", at: Math.floor(NOW / 1000) });
    expect(when.title.startsWith("Active ")).toBe(true);
  });

  it("a Done row with a repeat coming and NO past clock prints the next run", () => {
    const doneWithNext = task({ status: "done", next_run: T("2026-08-21T09:00:00"), last_active: 0,
      messages: [msg({ state: "pending", ran_at: 0, at: T("2026-08-21T09:00:00") })] });
    const when = taskWhen(doneWithNext, NOW);
    expect(when).toMatchObject({ kind: "next", at: T("2026-08-21T09:00:00") });
    expect(when.title.startsWith("Next run ")).toBe(true);
  });

  it("prints the PAST over any scheduled message once the task has happened", () => {
    // Akshil, 2026-12-07: a Done session whose window held only a pending and a
    // cancelled "Continue after usage limit" read "in 24d". Activity in the
    // past outranks a scheduled message — the session's own clock before ever
    // the run ahead.
    const comeback = T("2026-09-09T00:01:00");
    const done = task({
      status: "done",
      next_run: comeback,
      last_active: T("2026-08-16T11:30:00"),
      messages: [
        msg({ state: "cancelled", ran_at: 0, at: comeback }),
        msg({ state: "pending", ran_at: 0, at: comeback }),
      ],
    });
    const when = taskWhen(done, NOW);
    expect(when.kind).toBe("active");
    expect(when.at).toBe(T("2026-08-16T11:30:00"));
    expect(when.text).toBe("30m ago");
    // A run in the window still beats the session clock.
    const ranDone = task({ ...done, messages: [...done.messages, msg({ at: T("2026-08-16T09:00:00"), ran_at: T("2026-08-16T09:00:00") })] });
    expect(taskWhen(ranDone, NOW).kind).toBe("last");
    // A purely future task (Upcoming, nothing behind it) still prints "in X".
    const upcoming = task({ status: "upcoming", next_run: comeback, last_active: comeback,
      messages: [msg({ state: "pending", ran_at: 0, at: comeback })] });
    expect(taskWhen(upcoming, NOW).kind).toBe("next");
    // A future `last_active` (the server's due time for a task with no past)
    // is never printed as activity on a settled row.
    const noPast = task({ ...done, last_active: comeback });
    expect(taskWhen(noPast, NOW).kind).toBe("next");
  });

  it("never phrases past activity as future, however far the stamp runs ahead of the page clock", () => {
    // A reply seconds old, stamped by the server's clock a little ahead of the
    // page's minute tick, printed "in <1m" (QA 2026-12-07).
    const ahead = Math.floor(NOW / 1000) + 30;
    const fresh = task({ status: "done", next_run: 0, messages: [], message_count: 0, last_active: ahead });
    const when = taskWhen(fresh, NOW);
    expect(when.kind).toBe("active");
    expect(when.at).toBe(ahead);
    expect(when.text).toBe(relativeWhen(NOW / 1000, NOW));
    expect(when.text.startsWith("in ")).toBe(false);
  });

  it("falls back to the SESSION's own clock when the message window is empty", () => {
    // The bug this closes (Akshil, 2026-08-18, TASK-044 — a `/clear`): both run
    // times are derived from the three-message window, so a task with an EMPTY
    // window had neither and the row printed nothing at all, a hole in the last
    // column of an otherwise full list.
    //
    // An empty window is an ordinary state, not an exotic one: a task IS a Claude
    // session, and a session whose transcript surfaces no prompt — one holding only
    // a slash command — is a real row with a real id and no messages under it. The
    // server already had the answer on that very row.
    const cleared = task({
      status: "in_progress",
      next_run: 0,
      message_count: 0,
      messages: [],
      last_active: T("2026-08-16T08:00:00"),
    });
    expect(nextRunAt(cleared)).toBe(null);
    expect(lastRunAt(cleared)).toBe(null);
    const when = taskWhen(cleared, NOW)!;
    expect(when.kind).toBe("active");
    expect(when.at).toBe(T("2026-08-16T08:00:00"));
    // Same formatter as every other time on the page — nothing about this row's
    // time is a special case except where the number came from.
    expect(when.text).toBe(relativeWhen(T("2026-08-16T08:00:00"), NOW));
    expect(when.text).toBe("4h ago");
    // "Active", not "Last run": nothing ran, and saying it did would be exactly the
    // confident wrong answer the zero guard below refuses.
    expect(when.title).toBe(`Active ${messageStamp(T("2026-08-16T08:00:00"))}`);
    // A RUN still wins when there is one — this is a fallback, not a new policy.
    const ran = task({
      status: "done",
      messages: [msg({ at: T("2026-08-16T09:00:00"), ran_at: T("2026-08-16T09:00:00") })],
      last_active: T("2026-08-16T08:00:00"),
    });
    expect(taskWhen(ran, NOW)!.kind).toBe("last");
  });

  it("prints an em dash when there is no timestamp at all — never 1970, never blank", () => {
    // Every source zero. A blank last cell reads as a broken row rather than as an
    // absent fact, and the column has to hold its width or the folder chips beside
    // it stop lining up — so the row prints NO_TIME and says why in the tooltip.
    const never = task({
      status: "upcoming",
      next_run: 0,
      message_count: 0,
      messages: [],
      last_active: 0,
    });
    expect(nextRunAt(never)).toBe(null);
    expect(lastRunAt(never)).toBe(null);
    const when = taskWhen(never, NOW);
    expect(when.kind).toBe("none");
    expect(when.text).toBe(NO_TIME);
    expect(when.text).toBe("—");
    // `at` stays 0 and is never formatted: 0 through relativeWhen is 1970, which is
    // the confident wrong answer this whole arm exists to avoid. The words carry it.
    expect(when.at).toBe(0);
    expect(when.title).toBe("No recorded activity yet");
    expect(when.title).not.toContain("1970");
    // 0.0 is how the server spells "never" on this field, so a literal zero must
    // fall THROUGH the active arm rather than be taken as a stamp.
    expect(taskWhen(task({ ...never, last_active: 0.0 }), NOW).kind).toBe("none");
  });

  it("prints ONE relative unit, and puts the absolute instant in the tooltip", () => {
    const ran = task({ status: "done", messages: [
      msg({ at: T("2026-08-16T09:00:00"), ran_at: T("2026-08-16T09:00:00") }),
    ] });
    const when = taskWhen(ran, NOW)!;
    // The same formatter the message rows below it use, so the row and its thread
    // are one vocabulary rather than two dialects of the same page. NOW is noon and
    // the run was at 09:00.
    expect(when.text).toBe(relativeWhen(T("2026-08-16T09:00:00"), NOW));
    expect(when.text).toBe("3h ago");
    // No clock and no date in the ink — that pair is what made the row's right-hand
    // end too busy. "Which run, exactly when" is the tooltip's job.
    expect(when.text).not.toContain(":");
    expect(when.title).toBe(`Last run ${messageStamp(T("2026-08-16T09:00:00"))}`);
    const soon = taskWhen(task({ status: "upcoming", next_run: T("2026-08-21T09:00:00"),
      messages: [msg({ state: "pending", ran_at: 0, at: T("2026-08-21T09:00:00") })] }), NOW)!;
    expect(soon.title).toContain("Next run");
    // A FUTURE run reads forwards. This is the common Upcoming row.
    expect(soon.text).toBe("in 4d");
  });

  it("says `3h ago` on a draft row, in the column's own vocabulary and no other", () => {
    // Akshil, 2026-09-12. The cell used to print the literal word "Draft", which
    // the red chip on the same row already says — so the row's last column was
    // repeating a mark and the one fact it could not state was how stale the
    // words are. Both kinds of draft ROW, because both are the same fact to a
    // reader: an unfinished New task form, and a never-sent chat.
    //
    // …and NOT "drafted 3h ago" either (same day, second pass): the prefix was
    // the chip's word said twice, and it made the last column of the list ragged
    // — every other row ends in two short units and these ended in three. Which
    // kind of time it is stays in the tooltip, where the other rows keep it.
    const at = T("2026-08-16T09:00:00");
    const form = task({
      key: "draft:d1", kind: "draft", draft_kind: "task", state: "draft",
      status: "upcoming", form: { description: "half a thought", updated_at: at },
      last_active: 0,
    });
    const chat = task({
      key: "new:/Users/me/news", kind: "draft", draft_kind: "chat", state: "draft",
      status: "upcoming", file: "/Users/me/news",
      draft: { preview: "unsent", updated_at: at }, last_active: 0,
    });
    for (const row of [form, chat]) {
      const when = taskWhen(row, NOW);
      expect(when.kind).toBe("draft");
      // TIED TO THE COLUMN'S FORMATTER, not to a second one that happens to
      // agree today: the cell beside it on every other row is `relativeWhen`.
      expect(when.text).toBe(relativeWhen(at, NOW));
      expect(when.text).toBe("3h ago");
      // Nothing is prefixed onto the unit — it is exactly what the row beside it
      // prints for a run.
      expect(when.text).not.toContain("drafted");
      expect(when.title).toBe(`Drafted ${messageStamp(at)}`);
      // …and the instant it printed is the one the draft rank sorts by, so the
      // order of these rows and the times on them come off ONE number.
      expect(when.at).toBe(draftUpdatedAt(row));
    }
    // A SESSION ROW CARRYING A COMPOSER DRAFT IS UNTOUCHED: it has run, its own
    // time is a real answer, and the chip is what says there are unsent words.
    const carrying = task({
      status: "done", draft: { preview: "one more thing", updated_at: at },
      messages: [msg({ at: T("2026-08-16T11:00:00"), ran_at: T("2026-08-16T11:00:00") })],
    });
    expect(taskWhen(carrying, NOW)).toMatchObject({ kind: "last", text: "1h ago" });
  });

  it("never says a draft was written in the FUTURE, whatever the clock says", () => {
    // Review, 2026-09-12. A draft is written in the past by definition — there is
    // no such thing as one typed in two minutes — but the stamp comes off the
    // machine's clock, and a clock nudged backwards (an NTP correction, a laptop
    // waking in another timezone) put "in 2m" on a row nobody can have typed
    // into yet.
    const ahead = T("2026-08-16T12:02:00"); // two minutes past NOW
    const row = task({
      key: "draft:d2", kind: "draft", draft_kind: "task", state: "draft",
      status: "upcoming", form: { description: "half a thought", updated_at: ahead },
      last_active: 0,
    });
    const when = taskWhen(row, NOW);
    expect(when.text).toBe("just now");
    expect(when.text).not.toContain(" in ");
    // The STAMP itself is untouched: `at` is what the row sorts on and what the
    // tooltip prints, and rewriting a stored fact to fix a sentence would be the
    // second vocabulary this column exists to avoid.
    expect(when.at).toBe(ahead);
    expect(when.title).toBe(`Drafted ${messageStamp(ahead)}`);
  });

  it("keeps the bare word for a draft with no clock at all", () => {
    // Every source zero (`draftUpdatedAt` → 0). 0 through a formatter is 1970,
    // which is the confident wrong answer the `none` arm exists to avoid, so
    // this one keeps the old cell and says why in words.
    const bare = task({
      key: "draft:d0", kind: "draft", draft_kind: "task", state: "draft",
      status: "upcoming", form: undefined, last_active: 0,
    });
    expect(draftUpdatedAt(bare)).toBe(0);
    const when = taskWhen(bare, NOW);
    expect(when).toMatchObject({ at: 0, kind: "draft", text: "Draft" });
    expect(when.title).toBe("Not scheduled yet — an unfinished task");
    expect(when.title).not.toContain("1970");
  });

  it("says `ago` about an OVERDUE next run, because that is what it is", () => {
    // Scheduling into the past is allowed on this branch and catch-up is unbounded,
    // so an Upcoming task's next run can already have gone by. The direction comes
    // from the instant, never from `kind`, so the row cannot promise a run in the
    // future that the scheduler is late on.
    const late = task({ status: "upcoming", next_run: T("2026-08-16T09:00:00"),
      messages: [msg({ state: "pending", ran_at: 0, at: T("2026-08-16T09:00:00") })] });
    const when = taskWhen(late, NOW)!;
    expect(when.kind).toBe("next");
    expect(when.text).toBe("3h ago");
    expect(when.title).toContain("Next run");
  });

});

// ---- filters -----------------------------------------------------------------

describe("filters", () => {
  const tasks = [
    task({ key: "a", task_id: "TASK-003", title: "Pull today's news",
           project: "/Users/me/news", status: "upcoming" }),
    task({ key: "b", task_id: "TASK-001", title: "Review PRs",
           project: "/Users/me/code", status: "done" }),
    task({ key: "c", task_id: "TASK-002", title: "Tidy downloads",
           project: "/Users/me/news", status: "archived" }),
  ];

  it("filters by status", () => {
    const out = filterTasks(tasks, { ...EMPTY_FILTERS, statuses: ["done", "archived"] });
    expect(out.map((t) => t.key)).toEqual(["b", "c"]);
  });

  it("filters by project", () => {
    const out = filterTasks(tasks, { ...EMPTY_FILTERS, projects: ["/Users/me/news"] });
    expect(out.map((t) => t.key)).toEqual(["a", "c"]);
  });

  it("ands status with project", () => {
    const out = filterTasks(tasks, {
      ...EMPTY_FILTERS, projects: ["/Users/me/news"], statuses: ["archived"],
    });
    expect(out.map((t) => t.key)).toEqual(["c"]);
  });

  it("searches what a row prints: title, id, folder name, message lines", () => {
    const hit = (q: string) =>
      filterTasks(tasks, { ...EMPTY_FILTERS, search: q }).map((t) => t.key);
    expect(hit("Review")).toEqual(["b"]); // title
    expect(hit("code")).toEqual(["b"]); // the folder chip's name
    expect(hit("/Users/me/code")).toEqual([]); // not the path it never prints
    expect(hit("task-001")).toEqual(["b"]); // the id, by number
    expect(hit("pull today")).toEqual(["a", "b", "c"]); // every held message line
    expect(hit("  Review  ")).toEqual(["b"]); // the query is trimmed
    expect(hit("sess-1")).toEqual([]); // a session id is no word anybody reads
    expect(hit("nothing here")).toEqual([]);
  });

  // "T001 didn't show … check every field we show on UI" (owner, 2026-12-09),
  // and round 3: "1" and "Done" lit up nearly every row.
  it("matches only printed text: no status words, agents, repos or canvases", () => {
    const rows = [
      task({ key: "pr", title: "One", status: "done", session_id: "s1",
             prs: [{ repo: "fusedio/fused-render", number: 123, url: "" }] }),
      task({ key: "pr-long", title: "Two", status: "done", session_id: "s2",
             prs: [{ repo: "acme/widgets", number: 1234, url: "" }] }),
      task({ key: "q", title: "Three", status: "queued", model: "claude-opus-4-7", session_id: "s3",
             canvas: { env: "prod", name: "Weather map", file: "" } }),
      task({ key: "dr", title: "Four", status: "blocked", session_id: "s4",
             draft: { preview: "half a thought", updated_at: 1 } }),
    ];
    const hit = (q: string) => filterTasks(rows, { ...EMPTY_FILTERS, search: q }).map((t) => t.key);
    // A PR number asked as `#n` is that PR, exactly; a bare number is text.
    expect(hit("#123")).toEqual(["pr"]);
    expect(hit("#1234")).toEqual(["pr-long"]);
    expect(hit("123")).toEqual(["pr", "pr-long"]); // inside both printed chips
    // Nothing a row does not print.
    for (const q of ["queued", "done", "blocked", "acme", "fusedio", "weather", "opus", "claude"]) {
      expect(hit(q)).toEqual([]);
    }
    // The Draft chip's word and the draft's own first line are printed.
    expect(hit("draft")).toEqual(["dr"]);
    expect(hit("thought")).toEqual(["dr"]);
  });

  it("finds a task by its id in every printed form, and never by a bare digit", () => {
    const rows = [
      task({ key: "one", task_id: "TASK-001", title: "Alpha", session_id: "s-a" }),
      task({ key: "ten", task_id: "TASK-010", title: "Beta", session_id: "s-b" }),
      task({ key: "big", task_id: "TASK-1001", title: "Gamma part 1", session_id: "s-c" }),
    ];
    const hit = (q: string) => filterTasks(rows, { ...EMPTY_FILTERS, search: q }).map((t) => t.key);
    for (const q of ["T001", "t1", "TASK-001", "task-1", "task1"]) expect(hit(q)).toEqual(["one"]);
    // A zero-padded number names the id too — and, as text, every printed
    // "MSG-001" in the opened threads.
    expect(hit("001")).toContain("one");
    expect(hit("T010")).toEqual(["ten"]);
    expect(hit("t1001")).toEqual(["big"]);
    // A short token matches at word starts only: "1" is not inside "T001" or
    // "MSG-001", only the "1" of "part 1".
    expect(hit("1")).toEqual(["big"]);
    // Message ids, by number too.
    expect(hit("MSG-001")).toEqual(["one", "ten", "big"]);
    expect(hit("msg-2")).toEqual([]);
  });

  it("short tokens match at word starts, longer ones anywhere", () => {
    const rows = [
      task({ key: "a", title: "cleanup the updated set-up", session_id: "x1", messages: [] }),
      task({ key: "b", title: "Update docs", session_id: "x2", messages: [] }),
    ];
    const hit = (q: string) => filterTasks(rows, { ...EMPTY_FILTERS, search: q }).map((t) => t.key);
    expect(hit("up")).toEqual(["a", "b"]); // "updated", "set-up", "Update" — never "cleanup"
    expect(hit("do")).toEqual(["b"]); // the start of "docs"
    expect(hit("an")).toEqual([]); // inside "cleanup"? never: not a word start
    expect(hit("ean")).toEqual(["a"]); // three characters: a substring
  });

  it("finds every field a row or card prints", () => {
    const row = task({
      key: "k",
      title: "",
      last_message: { role: "user", text: "Fix the rollout script", at: 1 },
      last_reply: "Done — the canary passed",
      status: "needs_attention",
      blocked_reason: "question",
      attention: { tool: "AskUserQuestion", summary: "Ship it tonight?" },
      branches: ["agent/20261209-task-search", "fix/rail-2"],
      project: "/Users/me/code/fused-render",
      session_id: "3f2a9c1e-77aa-4b1e-9b4e-0c1d2e3f4a5b",
    });
    const finds = (q: string) => taskTextMatches(row, q);
    expect(finds("rollout")).toBe(true); // the line that titles an untitled row
    expect(finds("canary")).toBe(true); // the italic reply
    expect(finds("tonight")).toBe(true); // the waiting caption
    expect(finds("waiting on your answer")).toBe(true);
    expect(finds("agent/20261209-task")).toBe(true); // branch, with / and -
    expect(finds("fix/rail-2")).toBe(true);
    expect(finds("fused-render")).toBe(true); // folder chip
    expect(finds("3f2a9c1e")).toBe(true); // a pasted session id (8+ hex)
    expect(finds("3f2a")).toBe(false); // …but not a fragment of one
    expect(finds("pull today")).toBe(true); // a held message line
    expect(finds("nowhere")).toBe(false);
    // Limit and job captions, asked live.
    expect(taskTextMatches(
      task({ status: "blocked", blocked_reason: "usage_limit", resumes_at: 0 }), "usage limit")).toBe(true);
    expect(taskTextMatches(task({
      status: "done",
      background_jobs: { count: 2, run_id: "r", jobs: [{ id: "j1", title: "watch" }, { id: "j2", title: "" }] },
    }), "jobs running")).toBe(true);
  });

  it("ANDs every token, quotes a phrase, folds case and accents, and takes any characters", () => {
    const rows = [
      task({ key: "a", title: "Deploy the Café backend", messages: [], session_id: "x1" }),
      task({ key: "b", title: "Backend deploy notes (v2) [draft]*", messages: [], session_id: "x2" }),
      task({ key: "c", title: "Rollback the deploy", messages: [], session_id: "x3" }),
    ];
    const hit = (q: string) => filterTasks(rows, { ...EMPTY_FILTERS, search: q }).map((t) => t.key);
    expect(hit("deploy backend")).toEqual(["a", "b"]); // any order, both required
    expect(hit("backend   deploy")).toEqual(["a", "b"]); // whitespace runs
    expect(hit('"the deploy"')).toEqual(["c"]); // a phrase is exact, in order
    expect(hit('"deploy backend"')).toEqual([]);
    expect(hit('"the café"')).toEqual(["a"]);
    expect(hit("cafe")).toEqual(["a"]); // accents fold
    expect(hit("CAFÉ")).toEqual(["a"]);
    expect(hit("(v2)")).toEqual(["b"]); // regex characters are just text
    expect(hit("[draft]*")).toEqual(["b"]);
    expect(hit("\\\\")).toEqual([]);
    expect(hit("🚀")).toEqual([]);
    // A query is cut at 200 characters: a long tail of junk is ignored.
    expect(hit("rollback " + " ".repeat(200) + "zzzz")).toEqual(["c"]);
  });

  it("a transcript hit satisfies a token, never the facets, and tokens may split across the two", () => {
    const said = new Map([["a", new Set(["words deep"])], ["b", new Set(["words deep", "thread"])]]);
    const only = (filters: typeof EMPTY_FILTERS) =>
      filterTasks(tasks, filters, said).map((t) => t.key);
    expect(only({ ...EMPTY_FILTERS, search: '"words deep"' })).toEqual(["a", "b"]);
    // The Status facet still decides: b is done, a is upcoming.
    expect(only({ ...EMPTY_FILTERS, search: '"words deep"', statuses: ["done"] })).toEqual(["b"]);
    // And with no search at all, hits mean nothing.
    expect(only({ ...EMPTY_FILTERS, projects: ["/Users/me/news"] })).toEqual(["a", "c"]);
    // One token in the TITLE ("Review", b's), the other only in its thread.
    expect(only({ ...EMPTY_FILTERS, search: "review thread" })).toEqual(["b"]);
    // …and a token neither half has rules the row out.
    expect(only({ ...EMPTY_FILTERS, search: "review nowhere" })).toEqual([]);
    // The printed-fields half on its own.
    expect(taskTextMatches(tasks[1]!, "review")).toBe(true);
    expect(taskTextMatches(tasks[1]!, "words deep")).toBe(false);
  });

  it("a token the server did not look up is unknown, never a non-match (review, #2924)", () => {
    const said = { get: (k: string) => (k === "b" ? new Set(["thread"]) : undefined), answered: new Set(["thread"]) };
    const only = (search: string) => filterTasks(tasks, { ...EMPTY_FILTERS, search }, said).map((t) => t.key);
    // "zzqqxx" was past the server's cap: b still answers on "thread".
    expect(only("thread zzqqxx")).toEqual(["b"]);
    // A token the server DID look up and b lacks still rules it out.
    const looked = { ...said, answered: new Set(["thread", "zzqqxx"]) };
    expect(filterTasks(tasks, { ...EMPTY_FILTERS, search: "thread zzqqxx" }, looked)).toEqual([]);
  });

  it("keeps the server's order — filtering never re-sorts", () => {
    const out = filterTasks(tasks, EMPTY_FILTERS);
    expect(out.map((t) => t.task_id)).toEqual(["TASK-003", "TASK-001", "TASK-002"]);
    expect(
      filterTasks(tasks, { ...EMPTY_FILTERS, projects: ["/Users/me/news"] })
        .map((t) => t.task_id),
    ).toEqual(["TASK-003", "TASK-002"]);
  });

  it("offers every project that has a task, once, sorted", () => {
    expect(projectOptions(tasks)).toEqual(["/Users/me/code", "/Users/me/news"]);
    expect(projectOptions([])).toEqual([]);
  });

  // "Add search functionality for … the project filter" (Akshil, 2026-09-18).
  // A machine with 28 folders in this menu is a machine where the reader knows
  // the name and cannot find the row.
  it("finds a folder by the name the row prints — and by nothing else", () => {
    expect(projectMatches("/Users/me/Desktop/fused-render", "render")).toBe(true);
    // NOT the path behind it (Akshil, 2026-09-18: "only do name"): the menu
    // shows names, so a hit on a segment the reader cannot see looked wrong.
    expect(projectMatches("/Users/me/Desktop/fused-render", "desktop")).toBe(false);
    expect(projectMatches("/Users/me/Desktop/fused-render", "desktop/fu")).toBe(false);
    expect(projectMatches("/Users/me/Desktop/fused-render", "me/")).toBe(false);
    // Case-folded, like the toolbar's own box.
    expect(projectMatches("/Users/me/Desktop/Aviary", "AVIARY")).toBe(true);
    expect(projectMatches("/Users/me/Desktop/Aviary", "aviary")).toBe(true);
    expect(projectMatches("/Users/me/Desktop/fused-render", "lens")).toBe(false);
  });

  it("treats an empty query as no filter at all", () => {
    // A search box nobody has typed in is not a filter — every folder answers.
    for (const q of ["", "   "]) {
      expect(projectMatches("/Users/me/code", q)).toBe(true);
    }
  });
});

// ---- the Draft filter (design.md, Round 2) -----------------------------------
// The chip on a row is the control, so this is the only facet with no popover
// behind it — which makes its behaviour worth pinning down here rather than in
// a view test: what "carries a draft" means, and that nothing else moves.

describe("the Draft filter keeps only what is unsent", () => {
  // The three shapes that answer yes, and they are genuinely three things: an
  // unfinished New task form, a chat nobody has sent, and an ordinary task whose
  // composer is holding something. To a reader they are one fact, which is why
  // one boolean keeps all three.
  const taskDraft = task({
    key: "draft:d1", task_id: "TASK-004", kind: "draft", draft_kind: "task",
    state: "draft", status: "upcoming", title: "Half a thought",
    form: { description: "Half a thought about the news", updated_at: 300 },
  });
  const chatDraft = task({
    key: "new:/Users/me/news", task_id: "TASK-005", kind: "draft",
    draft_kind: "chat", state: "draft", status: "upcoming", file: "/Users/me/news",
    title: "unsent words", form: undefined,
    draft: { preview: "unsent words", updated_at: 200 },
  });
  const withChatDraft = task({
    key: "s-live", task_id: "TASK-006", status: "in_progress",
    draft: { preview: "one more thing", updated_at: 100 },
  });
  const plain = task({ key: "s-plain", task_id: "TASK-007", status: "done" });
  const rows = [taskDraft, chatDraft, withChatDraft, plain];

  it("is off by default, and off says nothing about any row", () => {
    expect(EMPTY_FILTERS.draft).toBe(false);
    expect(filterTasks(rows, EMPTY_FILTERS).map((t) => t.key))
      .toEqual(rows.map((t) => t.key));
  });

  it("keeps all three kinds of draft and nothing else", () => {
    const out = filterTasks(rows, { ...EMPTY_FILTERS, draft: true });
    expect(out.map((t) => t.key)).toEqual(["draft:d1", "new:/Users/me/news", "s-live"]);
  });

  it("ANDs with the facets already on, like every other one", () => {
    const newsRows = [
      { ...taskDraft, project: "/Users/me/news" },
      { ...withChatDraft, project: "/Users/me/code" },
    ];
    const out = filterTasks(newsRows, {
      ...EMPTY_FILTERS, draft: true, projects: ["/Users/me/news"],
    });
    expect(out.map((t) => t.key)).toEqual(["draft:d1"]);
  });

  it("counts as an active filter, so the page can say it is narrowed", () => {
    expect(hasActiveFilters(EMPTY_FILTERS)).toBe(false);
    expect(hasActiveFilters({ ...EMPTY_FILTERS, draft: true })).toBe(true);
  });

  it("is dropped on the ONE view that has no chip to turn it off", () => {
    // Same rule as the calendar's Archive facet, and the same argument: a
    // facet with no control on the view it is acting on is a page a reader
    // cannot explain. The calendar draws chips for scheduled runs and no draft
    // anywhere, so it is the one.
    const f = { ...EMPTY_FILTERS, draft: true };
    expect(filtersForView(f, "calendar").draft).toBe(false);
    expect(filtersForView(f, "list")).toBe(f);
    expect(filtersForView(f, "board")).toBe(f);
    // The Cards wall was the second until 2026-09-12: its head row now draws the
    // same pressable chip, so the facet has a control there and passes through
    // untouched — the same object, not a copy, like the other two.
    expect(filtersForView(f, "cards")).toBe(f);
  });

  it("is IGNORED on those views, never cleared — the chip is still on when you come back", () => {
    const f = { ...EMPTY_FILTERS, draft: true };
    filtersForView(f, "calendar");
    expect(f.draft).toBe(true);
  });

  it("hasDraft is the one predicate all three readings ask", () => {
    expect(hasDraft(taskDraft)).toBe(true);
    expect(hasDraft(chatDraft)).toBe(true);
    expect(hasDraft(withChatDraft)).toBe(true);
    expect(hasDraft(plain)).toBe(false);
    // A joined draft the server sent as an explicit null is no draft at all.
    expect(hasDraft({ ...plain, draft: null })).toBe(false);
  });

  it("tells the two kinds of draft ROW apart, and reads the old shape as a task draft", () => {
    expect(isChatDraftTask(chatDraft)).toBe(true);
    expect(isChatDraftTask(taskDraft)).toBe(false);
    // A server that predates the second kind sends no `draft_kind`: every draft
    // row there is a form, and its press must stay the modal.
    expect(isChatDraftTask({ ...taskDraft, draft_kind: undefined })).toBe(false);
    // …and a plain task is neither, whatever it is carrying.
    expect(isChatDraftTask(withChatDraft)).toBe(false);
  });
});

describe("filtersForView — the calendar's Archive facet (2026-08-20)", () => {
  // The calendar draws nothing for an archived task, so Archive is a dead
  // Status option there: picking it always empties the grid, with nothing on
  // screen to explain why. filtersForView is what Scheduled.tsx asks before
  // running the query FOR A GIVEN VIEW — it never touches the stored
  // TaskFilters value itself, only the effective one a view's `filterTasks`
  // call receives.
  const tasks = [
    task({ key: "a", task_id: "TASK-001", title: "Upcoming thing", status: "upcoming" }),
    task({ key: "b", task_id: "TASK-002", title: "Archived thing", status: "archived" }),
  ];

  it("drops Archive from the calendar's effective statuses", () => {
    const f = { ...EMPTY_FILTERS, statuses: ["archived" as const] };
    expect(filtersForView(f, "calendar").statuses).toEqual([]);
  });

  it("keeps Archive alongside other statuses, on the calendar, minus itself", () => {
    const f = { ...EMPTY_FILTERS, statuses: ["done" as const, "archived" as const] };
    expect(filtersForView(f, "calendar").statuses).toEqual(["done"]);
  });

  it("leaves List and Board untouched", () => {
    const f = { ...EMPTY_FILTERS, statuses: ["archived" as const] };
    expect(filtersForView(f, "list")).toBe(f);
    expect(filtersForView(f, "board")).toBe(f);
  });

  it("is a no-op when Archive was never selected — same reference back", () => {
    const f = { ...EMPTY_FILTERS, statuses: ["done" as const] };
    expect(filtersForView(f, "calendar")).toBe(f);
  });

  it("never empties the calendar just because Archive alone was picked", () => {
    // The whole point: a hidden facet must not silently filter the view to
    // nothing. Archive-only on the calendar reads as "no status filter" —
    // filterTasks applies no status test at all once the list is empty — so
    // the query stays a pass-through rather than the always-empty result the
    // dead facet used to produce. (Whether an archived task itself DRAWS
    // anything is ScheduleCalendar's own separate rule, not this one's.)
    const f = { ...EMPTY_FILTERS, statuses: ["archived" as const] };
    const out = filterTasks(tasks, filtersForView(f, "calendar"));
    expect(out.map((t) => t.key)).toEqual(["a", "b"]);
  });
});

describe("the grouped lists start with every lane but Archive ticked (2026-10-17, synced 2026-10-19)", () => {
  // Time / Project / PR are the List cut into sections about live work, and
  // "in group by time, project and pr can we not show archived tasks, unless
  // selected in status" (Akshil). Since 2026-10-19 the status menu SHOWS it:
  // a grouped tab's facets start as every lane but Archive (defaultViewFacets)
  // and the query is exactly what is ticked — filtersForView no longer rewrites
  // an empty list on those views.
  const tasks = [
    task({ key: "a", task_id: "TASK-001", title: "Upcoming thing", status: "upcoming" }),
    task({ key: "b", task_id: "TASK-002", title: "Archived thing", status: "archived" }),
    task({ key: "c", task_id: "TASK-003", title: "Done thing", status: "done" }),
    task({ key: "d", task_id: "TASK-004", title: "Queued thing", status: "queued" }),
    // A draft row (lane Upcoming) and a parked run (lane Blocked) both stay.
    task({ key: "e", task_id: "", title: "Draft thing", status: "upcoming", kind: "draft", draft: null }),
    task({ key: "f", task_id: "TASK-006", title: "Parked thing", status: "needs_attention" }),
  ];

  it("starts a grouped tab on every lane but Archive, ticked; the others on nothing", () => {
    for (const view of GROUP_VIEWS) {
      const f = defaultViewFacets(view);
      expect(f.statuses).toEqual(LANES_BUT_ARCHIVE);
      expect(f.statuses).not.toContain("archived");
      expect(f.statuses.length).toBe(BOARD_LANES.length - 1);
      expect(f.projects).toEqual([]);
      const out = filterTasks(tasks, filtersForView({ ...EMPTY_FILTERS, ...f }, view));
      expect(out.map((t) => t.key)).toEqual(["a", "c", "d", "e", "f"]);
    }
    for (const view of BASE_VIEWS.filter((v) => v !== "cards")) {
      expect(defaultViewFacets(view)).toEqual({ statuses: [], projects: [] });
    }
  });

  it("starts the Detailed view unfiltered (its Archived group starts folded instead)", () => {
    expect(defaultViewFacets("detailed")).toEqual({ statuses: [], projects: [] });
    const f = { ...EMPTY_FILTERS, ...defaultViewFacets("detailed") };
    expect(filterTasks(tasks, filtersForView(f, "detailed")).map((t) => t.key)).toEqual(
      tasks.map((t) => t.key),
    );
  });

  it("starts the Cards wall on every lane it draws (no Upcoming), ticked, so the menu matches the wall", () => {
    const f = defaultViewFacets("cards");
    expect(f.statuses).toEqual(LANES_BUT_UPCOMING);
    expect(f.statuses).not.toContain("upcoming");
    expect(f.statuses).toContain("archived");
    const out = filterTasks(tasks, filtersForView({ ...EMPTY_FILTERS, ...f }, "cards"));
    expect(out.map((t) => t.key)).toEqual(["b", "c", "d", "f"]);
  });

  it("ignores a stored Upcoming tick on Cards — the row is hidden, so the facet cannot empty the wall", () => {
    const stale = { ...EMPTY_FILTERS, statuses: ["upcoming" as const] };
    expect(filtersForView(stale, "cards").statuses).toEqual([]);
    expect(filterTasks(tasks, filtersForView(stale, "cards")).map((t) => t.key)).toEqual(
      ["a", "b", "c", "d", "e", "f"],
    );
    const mixed = { ...EMPTY_FILTERS, statuses: ["upcoming" as const, "done" as const] };
    expect(filtersForView(mixed, "cards").statuses).toEqual(["done"]);
    // The stored value is untouched, and every other view still honours it.
    expect(stale.statuses).toEqual(["upcoming"]);
    expect(filtersForView(stale, "list")).toBe(stale);
    expect(filtersForView(stale, "board")).toBe(stale);
  });

  it("names the Cards wall's own empty case on its starting facets", () => {
    const f = { ...EMPTY_FILTERS, ...defaultViewFacets("cards") };
    expect(emptyTasksLabel("cards", f, 3, false)).toBe(
      "Nothing has run yet. Cards show conversations; upcoming tasks are on the List.",
    );
    expect(emptyTasksLabel("cards", { ...f, search: "x" }, 3, false)).toBe("Nothing matches these filters.");
    expect(emptyTasksLabel("cards", EMPTY_FILTERS, 3, false)).toBe("Nothing matches these filters.");
    expect(emptyTasksLabel("cards", f, 0, false)).toBe("No tasks yet. Everything Claude runs for you shows up here.");
    // A stale Upcoming tick beside the starting lanes is ignored by the query
    // (filtersForView), so the sentence is judged on the query that ran.
    const stale = { ...f, statuses: [...f.statuses, "upcoming" as const] };
    expect(emptyTasksLabel("cards", stale, 3, false)).toBe(
      "Nothing has run yet. Cards show conversations; upcoming tasks are on the List.",
    );
  });

  it("the query is what is ticked — an emptied list means everything, Archive included", () => {
    for (const view of [...GROUP_VIEWS, ...BASE_VIEWS]) {
      expect(filtersForView(EMPTY_FILTERS, view)).toBe(EMPTY_FILTERS);
      expect(filterTasks(tasks, filtersForView(EMPTY_FILTERS, view)).map((t) => t.key)).toEqual(
        ["a", "b", "c", "d", "e", "f"],
      );
    }
  });

  it("shows archived rows once Archive is ticked, alone or with others", () => {
    for (const view of GROUP_VIEWS) {
      const alone = { ...EMPTY_FILTERS, statuses: ["archived" as const] };
      expect(filtersForView(alone, view)).toBe(alone);
      expect(filterTasks(tasks, filtersForView(alone, view)).map((t) => t.key)).toEqual(["b"]);
      const withDone = { ...EMPTY_FILTERS, statuses: ["done" as const, "archived" as const] };
      expect(filterTasks(tasks, filtersForView(withDone, view)).map((t) => t.key)).toEqual(["b", "c"]);
    }
  });
});

describe("emptyTasksLabel — the grouped archived-only empty state (2026-10-17)", () => {
  const ARCHIVE_HINT = "Only archived tasks here. Tick Archive under Status to see them.";
  const NO_MATCH = "Nothing matches these filters.";

  it("names the hidden Archive lane on a grouped view on its starting facets", () => {
    for (const view of GROUP_VIEWS) {
      const f = { ...EMPTY_FILTERS, ...defaultViewFacets(view) };
      expect(emptyTasksLabel(view, f, 3, false)).toBe(ARCHIVE_HINT);
      expect(emptyTasksLabel(view, f, 3, true)).toBe(ARCHIVE_HINT);
      // Order of the ticks is not a filter.
      expect(emptyTasksLabel(view, { ...f, statuses: [...f.statuses].reverse() }, 3, false)).toBe(ARCHIVE_HINT);
      // Nothing ticked at all is the reader's own doing — and shows Archive anyway.
      expect(emptyTasksLabel(view, EMPTY_FILTERS, 3, false)).toBe(NO_MATCH);
    }
  });

  it("blames the filter once one is on, grouped or not", () => {
    const withProject = { ...EMPTY_FILTERS, projects: ["/p"] };
    const withSearch = { ...EMPTY_FILTERS, search: "x" };
    const withStatus = { ...EMPTY_FILTERS, statuses: ["done" as const] };
    for (const view of [...GROUP_VIEWS, ...BASE_VIEWS]) {
      for (const f of [withProject, withSearch, withStatus]) {
        expect(emptyTasksLabel(view, f, 3, false)).toBe(NO_MATCH);
      }
    }
  });

  it("never offers the Archive hint on List, Board, Cards or Calendar", () => {
    for (const view of BASE_VIEWS) expect(emptyTasksLabel(view, EMPTY_FILTERS, 3, false)).toBe(NO_MATCH);
  });

  it("says there are no tasks at all when the scope is empty, whatever the view", () => {
    for (const view of [...GROUP_VIEWS, ...BASE_VIEWS]) {
      expect(emptyTasksLabel(view, EMPTY_FILTERS, 0, true)).toBe("No tasks for this app yet.");
      expect(emptyTasksLabel(view, EMPTY_FILTERS, 0, false)).toMatch(/^No tasks yet\./);
    }
  });
});

describe("groupByColumn", () => {
  it("gives every lane a list and keeps the server's order on a tie", () => {
    const map = groupByColumn([
      task({ key: "a", status: "done" }),
      task({ key: "b", status: "upcoming" }),
      task({ key: "c", status: "done" }),
    ]);
    // Every lane the board DRAWS, in the board's own order — Blocked between
    // In Progress and Done, and no `needs_attention` key: those cards are filed
    // into Blocked (laneOf), which is the column they are drawn under.
    expect([...map.keys()]).toEqual(BOARD_LANES.map((c) => c.key));
    expect(map.get("done")!.map((t) => t.key)).toEqual(["a", "c"]);
    expect(map.get("in_progress")).toEqual([]);
    expect(map.get("blocked")).toEqual([]);
  });

  it("files a failed task in its own lane, not in Done", () => {
    const map = groupByColumn([task({ key: "x", status: FAILED })]);
    expect(map.get("blocked")!.map((t) => t.key)).toEqual(["x"]);
    expect(map.get("done")).toEqual([]);
  });

  it("draws a WAITING task in Blocked, and puts it at the top of it", () => {
    // Two statuses in one lane, and the order inside it is the point: the lane
    // sorts by last run, which says nothing about which of its cards somebody is
    // being waited on by — and a parked run under three broken ones is the one
    // card in the column a person can still act on.
    const at = 1_700_000_000;
    const rows = [
      task({ key: "broke-new", status: FAILED, last_active: at + 20,
             messages: [msg({ ran_at: at + 20, at: at + 20, state: "error" })] }),
      task({ key: "parked", status: "needs_attention", last_active: at,
             messages: [msg({ ran_at: at, at })] }),
      task({ key: "broke-old", status: FAILED, last_active: at + 10,
             messages: [msg({ ran_at: at + 10, at: at + 10, state: "error" })] }),
    ];
    const map = groupByColumn(rows, (at + 100) * 1000);
    expect(map.get("blocked")!.map((t) => t.key))
      .toEqual(["parked", "broke-new", "broke-old"]);
    // ...and recency still orders what is left, so nothing else moved.
    expect(map.get("needs_attention" as never)).toBeUndefined();
  });

  it("puts a card holding UNSENT WORDS at the top of its lane, as the List does", () => {
    // THE BUG (Akshil, 2026-09-12): a Done card with a chat draft showed no
    // Draft chip on the Board while its List row showed one. Nothing was wrong
    // with the chip. The lane is ordered by the time the card PRINTS — the last
    // run — and a draft's own clock is not that time, so a task whose composer
    // was holding words but whose last run was yesterday sorted to rank 64 of a
    // 416-card Done lane, on a board that draws the first twenty
    // (ScheduleTaskViews LANE_INITIAL_VISIBLE). The card was never drawn.
    //
    // The List had already cured this in itself (sortForList's hoistDrafts);
    // the Board now makes the same pass, so the two views agree about which
    // card is at the top of a lane and the chip is inside the page either way.
    const at = 1_700_000_000;
    const done = (key: string, ranAt: number, over: Partial<Task> = {}) =>
      task({ key, status: "done", last_active: ranAt,
             messages: [msg({ ran_at: ranAt, at: ranAt, state: "sent" })], ...over });
    const rows = [
      done("fresh-3", at + 30),
      done("fresh-2", at + 20),
      done("fresh-1", at + 10),
      // Ran a day ago, and somebody is halfway through a reply to it.
      done("stale-draft", at - 86_400, { draft: { preview: "one more thing", updated_at: at + 99 } }),
    ];
    const lane = groupByColumn(rows, (at + 100) * 1000).get("done")!;
    expect(lane.map((t) => t.key))
      .toEqual(["stale-draft", "fresh-3", "fresh-2", "fresh-1"]);
    // …and it is the List's own answer, not a second opinion about it.
    expect(lane.map((t) => t.key))
      .toEqual(sortForList(rows, (at + 100) * 1000).map((t) => t.key));
  });

  it("keeps WAITING above a draft in Blocked — the hoist is the inner order", () => {
    // The two partitions stack rather than fight: whoever is being waited on is
    // still the top of that lane, and inside each half the drafts come first.
    const at = 1_700_000_000;
    const held = { preview: "half a reply", updated_at: at + 99 };
    const rows = [
      task({ key: "broke-new", status: FAILED, last_active: at + 30,
             messages: [msg({ ran_at: at + 30, at: at + 30, state: "error" })] }),
      task({ key: "broke-draft", status: FAILED, last_active: at, draft: held,
             messages: [msg({ ran_at: at, at, state: "error" })] }),
      task({ key: "parked", status: "needs_attention", last_active: at + 20,
             messages: [msg({ ran_at: at + 20, at: at + 20 })] }),
      task({ key: "parked-draft", status: "needs_attention", last_active: at + 10, draft: held,
             messages: [msg({ ran_at: at + 10, at: at + 10 })] }),
    ];
    expect(groupByColumn(rows, (at + 100) * 1000).get("blocked")!.map((t) => t.key))
      .toEqual(["parked-draft", "parked", "broke-draft", "broke-new"]);
  });

  it("orders the drafts at the head of Upcoming by their own clock, as the List does", () => {
    // Drafts draw inside Upcoming (laneOf — no seventh lane), and the partition
    // that puts them at its head left them in whatever order the lane's sort had
    // settled on: for rows it scores as "no time", the server's. So the List
    // ranked two drafts newest-words-first and the Board, drawing the same two,
    // did not (Akshil, 2026-09-12). Both now read `byDraftClock`, off the very
    // number the List row prints beside them ("3h ago").
    const at = 1_700_000_000;
    const draftAt = (key: string, updated: number) =>
      task({ key, kind: "draft", draft_kind: "task", state: "draft", status: "upcoming",
             form: { description: "half a thought", updated_at: updated }, last_active: 0 });
    const rows = [
      task({ key: "soon", status: "upcoming", next_run: at + 60,
             messages: [msg({ state: "pending", ran_at: 0, at: at + 60 })] }),
      draftAt("older", at - 900),
      draftAt("newer", at - 10),
    ];
    const lane = groupByColumn(rows, at * 1000).get("upcoming")!;
    expect(lane.map((t) => t.key)).toEqual(["newer", "older", "soon"]);
    // …and it is the List's own answer again, not a second opinion about it:
    // the draft rank comes first in LIST_ORDER, so the two sequences coincide.
    expect(lane.map((t) => t.key)).toEqual(sortForList(rows, at * 1000).map((t) => t.key));
  });
});

// ---- per-lane order ----------------------------------------------------------
// The Board's ONE exception to "the client keeps the server's order", and the
// reason for it: a lane of future work is read to find out what happens NEXT,
// which is the opposite direction from every lane about the past.

const SEC = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/** A task in one lane, holding exactly the messages given (no fixture ones). */
function laned(key: string, status: Task["status"], messages: TaskMessage[]): Task {
  return task({ key, status, messages, message_count: messages.length });
}

/** A pending run: never ran, so `at` is the only time it has. */
const due = (iso: string, over: Partial<TaskMessage> = {}) =>
  msg({ state: "pending", at: SEC(iso), ran_at: 0, ...over });

/** A run that happened. `ran_at` defaults to `at` — the ordinary, on-time case. */
const ran = (at: string, ranAt: string = at, over: Partial<TaskMessage> = {}) =>
  msg({ state: "sent", at: SEC(at), ran_at: SEC(ranAt), ...over });

const keys = (map: Map<BoardColumn, Task[]>, lane: BoardColumn) =>
  (map.get(lane) ?? []).map((t) => t.key);

describe("nextRunAt / lastRunAt", () => {
  it("takes the EARLIEST pending message as the next run", () => {
    // Newest-first by `at`, as the server sends them: October, then Friday.
    const t = laned("a", "upcoming", [due("2026-10-01T09:00:00"), due("2026-08-21T09:00:00")]);
    expect(nextRunAt(t)).toBe(SEC("2026-08-21T09:00:00"));
  });

  it("takes an OVERDUE pending over a later one — past scheduling is allowed", () => {
    // This branch schedules into the past on purpose and runs missed work on
    // open, so a pending whose `at` has gone by is an ordinary state and it is the
    // work that should run first. Newest-first by `at`, as the server sends it.
    const t = laned("a", "upcoming", [
      due("2026-10-01T09:00:00"),
      ran("2026-08-15T09:00:00"),
      due("2026-08-14T09:00:00"), // overdue: due Friday, still pending
    ]);
    expect(nextRunAt(t)).toBe(SEC("2026-08-14T09:00:00"));
    expect(isPastDue(nextRunAt(t), NOW)).toBe(true);
  });

  it("reads the ROW's next run when the window has hidden the overdue pending", () => {
    // The case the window cannot answer, and the field that answers it. The
    // window is the three newest by `at` (server: tasks.py `_row` sorts the merged
    // thread ascending and keeps the tail), so an overdue pending is pushed out of
    // it by three messages with later `at` — and reading the window alone gave the
    // LATER pending, a bound rather than the next run.
    //
    // `next_run` is `min(at)` over every pending ENTRY, taken on the server before
    // the tail is cut. It is the whole fix, and it is read in preference to the
    // window rather than alongside it.
    const t = task({
      key: "hidden",
      status: "upcoming",
      message_count: 40, // the overdue pending is one of the 37 we do not hold
      next_run: SEC("2026-08-14T09:00:00"),
      next_run_entry: "e-overdue",
      messages: [
        due("2026-10-01T09:00:00"),
        ran("2026-08-15T09:00:00"),
        ran("2026-08-14T09:00:00"),
      ],
    });
    expect(nextRunAt(t)).toBe(SEC("2026-08-14T09:00:00"));
    expect(isPastDue(nextRunAt(t), NOW)).toBe(true);
    // Not the window's answer, which is the point.
    expect(nextRunAt(t)).not.toBe(SEC("2026-10-01T09:00:00"));
  });

  it("falls back to the window on a row with no `next_run` — an older server", () => {
    // The fields are optional and a server that predates them sends neither. The
    // answer is then exactly what it used to be: the later pending, a bound that
    // can be late and never early, and a real place in the lane rather than none.
    const t = task({
      key: "hidden",
      status: "upcoming",
      message_count: 40,
      messages: [
        due("2026-10-01T09:00:00"),
        ran("2026-08-15T09:00:00"),
        ran("2026-08-14T09:00:00"),
      ],
    });
    expect(t.next_run).toBe(undefined);
    expect(nextRunAt(t)).toBe(SEC("2026-10-01T09:00:00"));
    expect(nextRunAt(t)!).toBeGreaterThanOrEqual(SEC("2026-08-10T09:00:00"));
    // And the window still wins over a named run it can see to be EARLIER — the
    // one case that happens, a pending entry with no id, which the server refuses
    // to name because the button could not fire it.
    const idless = task({
      status: "upcoming",
      next_run: SEC("2026-10-01T09:00:00"),
      next_run_entry: "e-oct",
      messages: [due("2026-08-14T09:00:00", { entry_id: "" })],
    });
    expect(nextRunAt(idless)).toBe(SEC("2026-08-14T09:00:00"));
  });

  it("has no next run when the window holds nothing pending", () => {
    expect(nextRunAt(laned("a", "done", [ran("2026-08-16T09:00:00")]))).toBe(null);
    expect(nextRunAt(laned("a", "upcoming", []))).toBe(null);
  });

  it("dates the last run by when it RAN, not by what it was due for", () => {
    // Caught up: due Thursday, actually ran Sunday. `at` is the wrong answer.
    const t = laned("a", "done", [ran("2026-08-13T09:00:00", "2026-08-16T11:00:00")]);
    expect(lastRunAt(t)).toBe(SEC("2026-08-16T11:00:00"));
  });

  it("falls back to `at` for a run with no ran_at, and skips the ones that never ran", () => {
    // A missed one-off never ran, so `at` is the closest time it has — and it
    // is the event the Failed lane exists to show, so it must still have one.
    const missed = laned("a", "blocked", [
      msg({ state: "missed", at: SEC("2026-08-15T09:00:00"), ran_at: 0 }),
    ]);
    expect(lastRunAt(missed)).toBe(SEC("2026-08-15T09:00:00"));
    // Pending / cancelled / skipped date no run at all, even though they have
    // an `at` — this is what stops a recurring task's FUTURE occurrence from
    // dragging a settled card to the top of Done.
    for (const state of ["pending", "cancelled", "skipped"] as const) {
      const t = laned("b", "done", [msg({ state, at: SEC("2026-10-01T09:00:00"), ran_at: 0 })]);
      expect(lastRunAt(t)).toBe(null);
    }
    expect(lastRunAt(laned("c", "done", []))).toBe(null);
  });

  it("ignores a future occurrence when dating a settled task's last run", () => {
    const t = laned("a", "done", [
      due("2026-10-01T09:00:00"), // next week's occurrence, not a run
      ran("2026-08-16T10:00:00"),
    ]);
    expect(lastRunAt(t)).toBe(SEC("2026-08-16T10:00:00"));
  });
});

describe("lane order", () => {
  it("puts the SOONEST run at the top of Upcoming — the one ascending lane", () => {
    // Handed over in the server's order (`last_active` descending), which says
    // nothing about what runs next: the October task was touched most recently.
    const tasks = [
      laned("oct", "upcoming", [due("2026-10-01T09:00:00")]),
      laned("friday", "upcoming", [due("2026-08-21T09:00:00")]),
      laned("soon", "upcoming", [due("2026-08-16T12:10:00")]),
      laned("tomorrow", "upcoming", [due("2026-08-17T09:00:00")]),
    ];
    expect(keys(groupByColumn(tasks), "upcoming")).toEqual([
      "soon", "tomorrow", "friday", "oct",
    ]);
    // The exception is the Board's alone: the same list, read by the List, is
    // still exactly what the server sent.
    expect(filterTasks(tasks, EMPTY_FILTERS).map((t) => t.key)).toEqual([
      "oct", "friday", "soon", "tomorrow",
    ]);
  });

  it("puts PAST DUE work ahead of future work, by rule and not by accident", () => {
    const tasks = [
      laned("soon", "upcoming", [due("2026-08-16T12:10:00")]),
      laned("late", "upcoming", [due("2026-08-14T09:00:00")]),
      laned("later", "upcoming", [due("2026-08-20T09:00:00")]),
      laned("latest", "upcoming", [due("2026-10-01T09:00:00")]),
    ];
    expect(keys(groupByColumn(tasks, NOW), "upcoming")).toEqual([
      "late", "soon", "later", "latest",
    ]);
    // And it is a RULE, named on the lane, rather than a side effect of the lane
    // happening to be ascending: ascending puts a past time first anyway, which is
    // exactly why the promise had to stop resting on it. The first person to
    // reconsider `dir` would otherwise have broken "overdue at the top" without
    // touching a line that mentions overdue work.
    expect(LANE_SORTS.upcoming.overdueFirst).toBe(true);
    expect(BOARD_COLUMNS.filter((c) => LANE_SORTS[c.key].overdueFirst).map((c) => c.key))
      .toEqual(["upcoming"]);
  });

  it("orders the overdue bucket most-overdue first — the next one out", () => {
    const tasks = [
      laned("yesterday", "upcoming", [due("2026-08-15T09:00:00")]),
      laned("lastWeek", "upcoming", [due("2026-08-09T09:00:00")]),
      laned("thisMorning", "upcoming", [due("2026-08-16T08:00:00")]),
    ];
    expect(keys(groupByColumn(tasks, NOW), "upcoming")).toEqual([
      "lastWeek", "yesterday", "thisMorning",
    ]);
  });

  it("does not bury an overdue pending behind its OWN later occurrence", () => {
    // Bugbot's case, in the half the window can answer: the task's newest message
    // is next month's occurrence, and two runs sit between it and the overdue
    // pending. The lane must read the overdue one, not the newest.
    const tasks = [
      laned("buried", "upcoming", [
        due("2026-10-01T09:00:00"),
        ran("2026-08-15T09:00:00"),
        due("2026-08-14T09:00:00"),
      ]),
      laned("soon", "upcoming", [due("2026-08-16T12:10:00")]),
    ];
    expect(keys(groupByColumn(tasks, NOW), "upcoming")).toEqual(["buried", "soon"]);
  });

  it("puts a task whose overdue pending is OUTSIDE the window at the HEAD", () => {
    // The gap that used to be pinned here, now the fix. Three messages with later
    // `at` push the overdue pending out of the listing window, so the only pending
    // time the window shows is next month's occurrence — which used to sort this
    // card behind work due in October while the run that should have gone on Friday
    // sat waiting. The row names it (`next_run`), so it leads the lane.
    const hidden = task({
      key: "hidden",
      status: "upcoming",
      message_count: 40,
      next_run: SEC("2026-08-14T09:00:00"),
      next_run_entry: "e-overdue",
      messages: [
        due("2026-10-01T09:00:00"),
        ran("2026-08-15T09:00:00"),
        ran("2026-08-14T09:00:00"),
      ],
    });
    const order = keys(groupByColumn([
      hidden,
      laned("soon", "upcoming", [due("2026-08-16T12:10:00")]),
      laned("timeless", "upcoming", [ran("2026-08-15T09:00:00")]),
    ], NOW), "upcoming");
    // Ahead of "soon", which is not overdue at all: past due comes first.
    expect(order).toEqual(["hidden", "soon", "timeless"]);
    expect(nextRunAt(hidden)).toBe(SEC("2026-08-14T09:00:00"));
    // And the promise the order makes is one the button keeps — the same entry,
    // not the October occurrence the card is still carrying.
    expect(runNowIntent(hidden)!.entryId).toBe("e-overdue");
    expect(dropAction(hidden, "in_progress")).toEqual({
      kind: "run", entryId: "e-overdue", messageId: "",
    });
  });

  it("still sorts a row with no `next_run` from its window — an older server", () => {
    // Nothing regressed for a server that does not send the field: the card is
    // ordered by the later pending it can see, keeps a real place in the lane, and
    // its button fires the message that place was based on.
    const hidden = task({
      key: "hidden",
      status: "upcoming",
      message_count: 40,
      messages: [
        due("2026-10-01T09:00:00", { message_id: "MSG-040", entry_id: "e-oct" }),
        ran("2026-08-15T09:00:00"),
        ran("2026-08-14T09:00:00"),
      ],
    });
    const order = keys(groupByColumn([
      hidden,
      laned("soon", "upcoming", [due("2026-08-16T12:10:00")]),
      laned("timeless", "upcoming", [ran("2026-08-15T09:00:00")]),
    ], NOW), "upcoming");
    expect(order).toEqual(["soon", "hidden", "timeless"]);
    expect(nextRunAt(hidden)).toBe(SEC("2026-10-01T09:00:00"));
    expect(runNowIntent(hidden)!.entryId).toBe("e-oct");
  });

  it("reads `now` once for the whole board, not once per comparison", () => {
    // A comparator that changes its mind halfway through a sort has no defined
    // output. One instant, handed down from groupByColumn to every lane.
    const tasks = [
      laned("a", "upcoming", [due("2026-08-16T11:59:59")]),
      laned("b", "upcoming", [due("2026-08-16T12:00:01")]),
    ];
    expect(keys(groupByColumn(tasks, NOW), "upcoming")).toEqual(["a", "b"]);
    expect(sortLane(tasks, "upcoming", NOW).map((t) => t.key)).toEqual(["a", "b"]);
    // ...and the same list at a later instant is the same list: both are overdue
    // by then, and the order inside the bucket is the same ascending one.
    expect(sortLane(tasks, "upcoming", NOW + 86400000).map((t) => t.key))
      .toEqual(["a", "b"]);
  });

  it("says nothing about being late on a lane that is about the past", () => {
    // Overdue is Upcoming's question. A settled lane sorts by its last run,
    // descending, and every time in it is by definition in the past.
    expect(isPastDue(SEC("2026-08-15T09:00:00"), NOW)).toBe(true);
    expect(isPastDue(SEC("2026-10-01T09:00:00"), NOW)).toBe(false);
    // Null is not late: a task with no time has nothing to be late for.
    expect(isPastDue(null, NOW)).toBe(false);
    const done = [
      laned("old", "done", [ran("2026-08-14T09:00:00")]),
      laned("new", "done", [ran("2026-08-16T10:00:00")]),
    ];
    expect(keys(groupByColumn(done, NOW), "done")).toEqual(["new", "old"]);
  });

  it("orders Upcoming by the earliest pending message, not the newest one", () => {
    const tasks = [
      // Its newest message is October, but it fires on Tuesday.
      laned("both", "upcoming", [due("2026-10-01T09:00:00"), due("2026-08-18T09:00:00")]),
      laned("one", "upcoming", [due("2026-08-20T09:00:00")]),
    ];
    expect(keys(groupByColumn(tasks), "upcoming")).toEqual(["both", "one"]);
  });

  it("puts the most recent RUN at the top of Done, by when it ran", () => {
    const tasks = [
      laned("onTime", "done", [ran("2026-08-16T10:00:00")]),
      // Due Thursday, caught up on Sunday at 11:00 — the newest run of the three.
      laned("caught", "done", [ran("2026-08-13T09:00:00", "2026-08-16T11:00:00")]),
      laned("old", "done", [ran("2026-08-15T09:00:00")]),
    ];
    // By `ran_at`, which is when the work actually happened.
    expect(keys(groupByColumn(tasks), "done")).toEqual(["caught", "onTime", "old"]);
    // Ordering by `at` — what it was DUE for — would have filed Sunday's run
    // two days back, behind work that finished before it. This is that claim,
    // written down so the fallback cannot quietly become the primary key.
    expect(keys(groupByColumn(tasks), "done")).not.toEqual(["onTime", "old", "caught"]);
  });

  it("orders Failed the same way — most recent run first", () => {
    const tasks = [
      laned("broke-old", FAILED, [
        msg({ state: "error", at: SEC("2026-08-14T09:00:00"), ran_at: SEC("2026-08-14T09:01:00") }),
      ]),
      laned("broke-now", FAILED, [
        msg({ state: "error", at: SEC("2026-08-16T09:00:00"), ran_at: SEC("2026-08-16T09:02:00") }),
      ]),
    ];
    expect(keys(groupByColumn(tasks), "blocked")).toEqual(["broke-now", "broke-old"]);
  });

  it("puts the most recently started work at the top of In Progress", () => {
    const tasks = [
      laned("earlier", "in_progress", [
        msg({ state: "sending", at: SEC("2026-08-16T09:00:00"), ran_at: SEC("2026-08-16T09:00:00") }),
      ]),
      laned("later", "in_progress", [
        msg({ state: "sending", at: SEC("2026-08-16T11:30:00"), ran_at: SEC("2026-08-16T11:30:00") }),
      ]),
    ];
    expect(keys(groupByColumn(tasks), "in_progress")).toEqual(["later", "earlier"]);
  });

  it("leaves Archive in the server's own order", () => {
    // Deliberately NOT sorted by any time: nobody scans Archive by time-to-run,
    // and it holds cancelled and skipped messages that date no run at all.
    const tasks = [
      laned("first", "archived", [msg({ state: "cancelled", at: SEC("2026-08-10T09:00:00"), ran_at: 0 })]),
      laned("second", "archived", [ran("2026-08-16T11:00:00")]),
      laned("third", "archived", []),
    ];
    expect(keys(groupByColumn(tasks), "archived")).toEqual(["first", "second", "third"]);
  });

  it("keeps a tie in the server's order, in BOTH directions", () => {
    const sameRun = (key: string) => laned(key, "done", [ran("2026-08-16T10:00:00")]);
    const sameDue = (key: string) => laned(key, "upcoming", [due("2026-08-20T09:00:00")]);
    // The point of the test is that reversing the INPUT reverses the output and
    // nothing else: the sort never invents an order of its own for equal keys,
    // so two cards cannot trade places between two polls of the same data.
    expect(keys(groupByColumn([sameRun("a"), sameRun("b")]), "done")).toEqual(["a", "b"]);
    expect(keys(groupByColumn([sameRun("b"), sameRun("a")]), "done")).toEqual(["b", "a"]);
    expect(keys(groupByColumn([sameDue("a"), sameDue("b")]), "upcoming")).toEqual(["a", "b"]);
    expect(keys(groupByColumn([sameDue("b"), sameDue("a")]), "upcoming")).toEqual(["b", "a"]);
  });

  it("re-sorting the same list twice is the same list", () => {
    // Idempotence is what the 20-second poll actually needs: the second render
    // of unchanged data must be identical to the first.
    const tasks = [
      laned("oct", "upcoming", [due("2026-10-01T09:00:00")]),
      laned("soon", "upcoming", [due("2026-08-16T12:10:00")]),
      laned("none", "upcoming", [ran("2026-08-15T09:00:00")]),
    ];
    const once = keys(groupByColumn(tasks), "upcoming");
    expect(keys(groupByColumn(groupByColumn(tasks).get("upcoming")!), "upcoming")).toEqual(once);
  });

  it("sends a task with no usable time to the END of its lane, both directions", () => {
    const upcoming = [
      // First in the server's list, and with nothing pending to be sorted by.
      laned("timeless", "upcoming", [ran("2026-08-15T09:00:00")]),
      laned("empty", "upcoming", []),
      laned("soon", "upcoming", [due("2026-08-16T12:10:00")]),
      laned("later", "upcoming", [due("2026-08-20T09:00:00")]),
    ];
    // Last, not first, even though ascending would otherwise reward a small
    // key — and among themselves in the server's order.
    expect(keys(groupByColumn(upcoming), "upcoming")).toEqual([
      "soon", "later", "timeless", "empty",
    ]);
    // A SETTLED row with no run in its window sorts by the clock it prints
    // (Akshil, 2026-12-07) — only the em-dash row, with no clock at all, goes
    // last.
    const done = [
      task({ key: "nothing", status: "done", messages: [], message_count: 0, last_active: 0 }),
      laned("ran", "done", [ran("2026-08-16T10:00:00")]),
    ];
    expect(keys(groupByColumn(done), "done")).toEqual(["ran", "nothing"]);
  });

  it("files a Done row held up only by comebacks among the rows by its own past time", () => {
    const comeback = SEC("2026-09-09T00:01:00");
    const held = task({
      key: "held",
      status: "done",
      next_run: comeback,
      last_active: SEC("2026-08-16T10:30:00"),
      message_count: 2,
      messages: [due("2026-09-09T00:01:00"), msg({ state: "cancelled", at: comeback, ran_at: 0 })],
    });
    const done = [
      laned("old", "done", [ran("2026-08-10T09:00:00")]),
      held,
      laned("newer", "done", [ran("2026-08-16T11:00:00")]),
    ];
    expect(keys(groupByColumn(done), "done")).toEqual(["newer", "held", "old"]);
    // …and the List, lane by lane: Upcoming (future) above every Done row.
    const soon = laned("soon", "upcoming", [due("2026-08-16T12:10:00")]);
    expect(sortForList([...done, soon], NOW).map((t) => t.key)).toEqual(["soon", "newer", "held", "old"]);
  });

  it("never mutates the list it was handed", () => {
    const tasks = [
      laned("oct", "upcoming", [due("2026-10-01T09:00:00")]),
      laned("soon", "upcoming", [due("2026-08-16T12:10:00")]),
    ];
    groupByColumn(tasks);
    expect(tasks.map((t) => t.key)).toEqual(["oct", "soon"]);
  });

  it("names every lane's order exactly once, for every lane the board draws", () => {
    // A lane added to the board without an entry here would fall through to
    // whatever `undefined` sorts as.
    // …plus `draft`, which is a column taskColumn can return and BOARD_COLUMNS
    // deliberately does not hold (schedule-lib's note on BoardColumn). It sorts
    // by the server's order, having no run of its own to be ordered by.
    expect(Object.keys(LANE_SORTS).sort()).toEqual(
      [...BOARD_COLUMNS.map((c) => c.key as string), "draft"].sort(),
    );
    expect(LANE_SORTS.draft.key).toBe("server");
    // The one ascending lane ordered by a CLOCK, the one that sorts nothing, and
    // — since 2026-09-12 — the one ordered by a LINE. Queued is ascending too
    // (#1 at the top) and is excluded here on purpose: `key` is what separates
    // the two claims, and "the only lane that puts the soonest TIME first" is
    // still a fact worth pinning on its own.
    const asc = BOARD_COLUMNS.filter((c) => LANE_SORTS[c.key].dir === "asc" &&
      LANE_SORTS[c.key].key !== "server" && LANE_SORTS[c.key].key !== "queue").map((c) => c.key);
    expect(asc).toEqual(["upcoming"]);
    expect(LANE_SORTS.queued.key).toBe("queue");
    expect(LANE_SORTS.queued.dir).toBe("asc");
    expect(LANE_SORTS.archived.key).toBe("server");
  });

  it("has no time to sort a lane by when the lane keeps the server's order", () => {
    const t = laned("a", "archived", [ran("2026-08-16T10:00:00")]);
    expect(laneTime(t, "archived")).toBe(null);
    expect(laneTime(t, "done")).toBe(SEC("2026-08-16T10:00:00"));
    expect(laneTime(laned("b", "upcoming", [due("2026-08-20T09:00:00")]), "upcoming"))
      .toBe(SEC("2026-08-20T09:00:00"));
  });

  it("sorts one lane on its own, for the lane it is asked about", () => {
    // sortLane is per-lane by construction: the same two tasks, asked as
    // Upcoming and as Done, come back in opposite orders.
    const a = laned("a", "done", [ran("2026-08-16T10:00:00")]);
    const b = laned("b", "done", [ran("2026-08-16T11:00:00")]);
    expect(sortLane([a, b], "done").map((t) => t.key)).toEqual(["b", "a"]);
    expect(sortLane([a, b], "archived").map((t) => t.key)).toEqual(["a", "b"]);
  });
});

// ---- opening a thread --------------------------------------------------------
// Opening a thread clears the unread the gesture was pointing at (Akshil,
// 2026-08-17: "when i click from kanban on unread task it should register it read
// correct?") — and that is a rule about OPENING, not about the Board, so the
// Board card's click and the List row's Open chat button ask this one function
// rather than one each.

describe("openThreadIntent", () => {
  it("opens the thread and marks it read when there is something unread", () => {
    const t = task({ unread: 3 });
    const intent = openThreadIntent(t)!;
    // The same href taskHref gives — the conversation, with no per-turn anchor,
    // which is exactly why the mark is whole-task rather than per message.
    expect(intent.href).toBe(taskHref(t)!);
    expect(intent.markRead).toBe(true);
  });

  it("opens without marking when nothing is unread", () => {
    const intent = openThreadIntent(task({ unread: 0 }))!;
    expect(intent.href).toBe(taskHref(task())!);
    // No POST on an ordinary press.
    expect(intent.markRead).toBe(false);
  });

  it("takes the DISPLAYED count, so a second press posts nothing", () => {
    const t = task({ unread: 3 });
    // What taskUnread returns once this task has been cleared locally.
    expect(openThreadIntent(t, 0)!.markRead).toBe(false);
    expect(openThreadIntent(t, taskUnread(t, markAllRead(new Set(), t)))!.markRead)
      .toBe(false);
  });

  it("does nothing at all for a task with no session — not even the mark", () => {
    // §5: the id is minted on the first run, so there is no conversation to
    // open, and marking a thread read on a press that showed the reader nothing
    // would clear a badge for messages they never saw.
    expect(openThreadIntent(task({ session_id: "", unread: 4 }))).toBe(null);
  });
});

// ---- links -------------------------------------------------------------------

describe("hrefs", () => {
  it("extends the explorer url with the message's transcript anchor", () => {
    const t = task();
    const base = taskHref(t)!;
    expect(base).toBe(
      "/explorer/view/Users/me/Desktop/fused?_side=claude&session_id=sess-1",
    );
    expect(messageHref(t, msg({ anchor: "rec-9" }))).toBe(`${base}&msg=rec-9`);
  });

  it("falls back to the top of the thread when there is no anchor", () => {
    const t = task();
    expect(messageHref(t, msg({ anchor: "" }))).toBe(taskHref(t));
  });

  it("has nowhere to go before the first run mints a session", () => {
    const t = task({ session_id: "" });
    expect(taskHref(t)).toBe(null);
    expect(messageHref(t, msg())).toBe(null);
  });

  // openMessageHref is what every view that LISTS messages asks, and the
  // calendar is why it exists: its popover shows projected occurrences beside
  // real messages, and the two must not link the same way.
  it("lands a calendar click on the turn, exactly as the list's does", () => {
    const t = task();
    const m = msg({ anchor: "rec-9" });
    expect(openMessageHref(t, m)).toBe(messageHref(t, m));
    expect(openMessageHref(t, m)).toContain("&msg=rec-9");
  });

  it("builds no msg param for a message with no anchor", () => {
    const t = task();
    const to = openMessageHref(t, msg({ anchor: "" }));
    expect(to).toBe(taskHref(t));
    expect(to).not.toContain("msg=");
  });

  it("offers no link at all before the first run mints a session", () => {
    expect(openMessageHref(task({ session_id: "" }), msg({ anchor: "rec-9" }))).toBe(null);
  });

  it("offers no link on a projected occurrence, however real it looks", () => {
    const t = task();
    // A ghost is cron arithmetic: the session exists, the run does not. Even
    // handed an anchor it must not produce a url — there is no turn to land on.
    expect(openMessageHref(t, msg({ message_id: "GHOST-1" }))).toBe(null);
    expect(openMessageHref(t, msg({ message_id: "GHOST-1", anchor: "rec-9" }))).toBe(null);
    // The real message beside it in the same popover still opens.
    expect(openMessageHref(t, msg({ message_id: "MSG-004", anchor: "rec-9" })))
      .toContain("&msg=rec-9");
  });

  it("names the anchor param once, and escapes what it carries", () => {
    // The claude template reads this exact key (`fused.params.get("msg")`), and
    // the value is a transcript uuid off disk — untrusted enough that it has to
    // survive being a query value rather than terminate it.
    expect(MESSAGE_ANCHOR_PARAM).toBe("msg");
    const t = task();
    expect(messageHref(t, msg({ anchor: "a&b=c" }))).toBe(
      `${taskHref(t)}&msg=a%26b%3Dc`,
    );
  });
});

// ---- cancelling ---------------------------------------------------------------

describe("cancelIntent", () => {
  it("offers nothing on a message that has already gone out", () => {
    for (const state of ["sending", "sent", "error", "missed", "cancelled", "skipped"] as const)
      expect(cancelIntent(msg({ state }))).toBe(null);
  });

  it("offers nothing on a chat message — it was delivered when it was typed", () => {
    expect(cancelIntent(msg({ kind: "chat", state: "pending", entry_id: "" }))).toBe(null);
  });

  it("cancels a one-off pending message outright", () => {
    const intent = cancelIntent(msg({ state: "pending", entry_id: "e7" }))!;
    expect(intent.id).toBe("e7");
    expect(intent.scope).toBe("message");
    expect(intent.label).toBe("Cancel");
  });

  it("skips ONE run of a repeat, and says so", () => {
    // The whole point: the id sent is the occurrence's own, never the template
    // it came from — the server reads a template cancel as "stop every further
    // run", so resolving upward the way Edit does would delete a schedule the
    // user meant to skip one run of.
    const intent = cancelIntent(
      msg({ state: "pending", entry_id: "occ-3", template_id: "tmpl-1" }),
    )!;
    expect(intent.id).toBe("occ-3");
    expect(intent.id).not.toBe("tmpl-1");
    expect(intent.scope).toBe("occurrence");
    expect(intent.label).toBe("Skip this run");
    // The consequence is spelled out where a person can read it before clicking.
    expect(intent.title).toContain("keeps going");
  });

  it("canCancel agrees with cancelIntent", () => {
    expect(canCancel(msg({ state: "pending" }))).toBe(true);
    expect(canCancel(msg({ state: "sent" }))).toBe(false);
  });
});

// ---- time --------------------------------------------------------------------

describe("messageTime", () => {
  const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);

  it("speaks the spec's own wording", () => {
    expect(messageTime(at("2026-08-16T09:00:00"), NOW)).toBe("09:00 today");
    expect(messageTime(at("2026-08-15T09:00:00"), NOW)).toBe("09:00 yesterday");
    expect(messageTime(at("2026-08-10T09:00:00"), NOW)).toBe("09:00 Monday");
    expect(messageTime(at("2026-08-17T09:00:00"), NOW)).toBe("09:00 tomorrow");
  });

  it("counts calendar days, not elapsed hours", () => {
    // 23:59 yesterday is one minute before 00:01 today, and still yesterday.
    const near = Date.parse("2026-08-16T00:01:00");
    expect(messageTime(at("2026-08-15T23:59:00"), near)).toBe("23:59 yesterday");
  });

  it("falls back to a date beyond the surrounding week", () => {
    expect(messageTime(at("2026-08-01T14:05:00"), NOW)).toBe("14:05 1 Aug");
    expect(messageTime(at("2025-12-24T14:05:00"), NOW)).toBe("14:05 24 Dec 2025");
  });

  it("prints nothing for a message with no time", () => {
    expect(messageTime(0, NOW)).toBe("");
    expect(dayLabel(new Date(NOW), new Date(NOW))).toBe("today");
  });
});

// The "ran 07:12 today" LABEL is gone (Akshil, 2026-08-17: "I don't think I need
// this as well, the RAND Today stuff") — a message row carrying two absolute times
// was the crowding being trimmed. The DISTINCTION it drew is not gone: `at` is what
// was asked for and `ran_at` is when the turn started, they genuinely differ on a
// late or early run, and the tooltip is now the one place that says so. These tests
// keep the data-layer rule and drop only the formatting.
describe("ranOffSchedule", () => {
  const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);

  it("is false when the run and the due time are the same fact", () => {
    expect(ranOffSchedule(msg())).toBe(false);
    // A send is never instantaneous; a few seconds of drift is not news.
    expect(ranOffSchedule(msg({ ran_at: at("2026-08-16T09:00:30") }))).toBe(false);
    // Nothing has run yet.
    expect(ranOffSchedule(msg({ state: "pending", ran_at: 0 }))).toBe(false);
  });

  it("is true for an EARLY run — a task dragged into In Progress", () => {
    // Run-now leaves `due` alone, so 09:00 is still what the row was for, and the
    // tooltip is what admits it went out at 07:12.
    const early = msg({ ran_at: at("2026-08-16T07:12:00") });
    expect(ranOffSchedule(early)).toBe(true);
    expect(messageWhenTitle(early)).toContain("ran ");
    expect(messageWhenTitle(early)).toContain("Scheduled for ");
    // BOTH instants, absolutely — this is the only surviving place a late or early
    // run can be told from an on-time one.
    expect(messageWhenTitle(early)).toBe(
      `Scheduled for ${messageStamp(early.at)} · ran ${messageStamp(early.ran_at)}`,
    );
  });

  it("is true for a LATE run — caught up after the app was shut", () => {
    expect(ranOffSchedule(msg({ ran_at: at("2026-08-17T10:30:00") }))).toBe(true);
  });

  it("leaves the tooltip as the plain stamp when the two agree", () => {
    expect(messageWhenTitle(msg())).toBe(messageStamp(msg().at));
  });

  it("takes no clock at all — it compares two stamps the server wrote", () => {
    // It formatted a relative day while it drew a label ("ran 07:12 TODAY"); with
    // the label gone the current time cannot change the answer, and a signature
    // that still asked for one would be inviting a caller to think it could.
    expect(ranOffSchedule.length).toBe(1);
  });
});

// ---- "30m ago" / "in 2h" -------------------------------------------------------
// The row's one time (Akshil, 2026-08-17: the row ended in `15:53 29 Jul 🗀
// ppt_builder` and "both the folder and the time with the date, they are like too
// much for me to handle"). `now` is a parameter, never the clock, which is the only
// reason these boundaries can be pinned at all.

describe("relativeWhen", () => {
  const NOW_S = Math.floor(NOW / 1000);
  const past = (secs: number) => relativeWhen(NOW_S - secs, NOW);
  const soon = (secs: number) => relativeWhen(NOW_S + secs, NOW);

  it("says ONE unit, with the reference's own abbreviations", () => {
    expect(past(5 * 60)).toBe("5m ago");
    expect(past(3 * 3600)).toBe("3h ago");
    expect(past(2 * 86400)).toBe("2d ago");
    expect(past(35 * 86400)).toBe("1mo ago");
    expect(past(400 * 86400)).toBe("1y ago");
    // Never two units: a month and three days is "1mo ago" and nothing more.
    expect(past(33 * 86400)).toBe("1mo ago");
  });

  it("FLOORS every boundary, in both directions", () => {
    // Under a minute has its own word...
    expect(past(59)).toBe(JUST_NOW);
    expect(past(60)).toBe("1m ago");
    // ...and no unit is ever named before the instant reaches it.
    expect(past(3599)).toBe("59m ago");
    expect(past(3600)).toBe("1h ago");
    expect(past(89 * 60)).toBe("1h ago");
    expect(past(86399)).toBe("23h ago");
    expect(past(86400)).toBe("1d ago");
    expect(past(30 * 86400 - 1)).toBe("29d ago");
    expect(past(30 * 86400)).toBe("1mo ago");
    expect(past(360 * 86400 - 1)).toBe("11mo ago");
    expect(past(360 * 86400)).toBe("1y ago");
    expect(soon(3599)).toBe("in 59m");
    expect(soon(3600)).toBe("in 1h");
    expect(soon(30 * 86400)).toBe("in 1mo");
  });

  it("turns round for a FUTURE instant, because most of Upcoming is one", () => {
    // "5m ago" on a run that has not happened is simply false, and the reference
    // app had no future case to copy.
    expect(soon(5 * 60)).toBe("in 5m");
    expect(soon(2 * 3600)).toBe("in 2h");
    expect(soon(3 * 86400)).toBe("in 3d");
  });

  it("never says JUST NOW about something that has not happened", () => {
    // A run due in 45 seconds is not "just now" — that reads as already done, on
    // exactly the rows (Upcoming) where it would be a lie.
    expect(soon(45)).toBe(IMMINENT);
    expect(IMMINENT).not.toBe(JUST_NOW);
    expect(IMMINENT).toContain("in ");
    // The boundary itself belongs to the past: `now` exactly is "just now", which
    // is the honest reading of an instant that has arrived.
    expect(relativeWhen(NOW_S, NOW)).toBe(JUST_NOW);
  });

  it("prints nothing for no time at all", () => {
    expect(relativeWhen(0, NOW)).toBe("");
  });
});

// ---- when the folder chip is worth drawing -------------------------------------

describe("spansProjects", () => {
  it("is false when every row says the same folder, true when they differ", () => {
    const a = task({ key: "a", project: "/Users/me/news" });
    const b = task({ key: "b", project: "/Users/me/news" });
    const c = task({ key: "c", project: "/Users/me/code" });
    expect(spansProjects([a, b])).toBe(false);
    expect(spansProjects([a, b, c])).toBe(true);
    // One row cannot distinguish itself from anything.
    expect(spansProjects([a])).toBe(false);
    expect(spansProjects([])).toBe(false);
  });

  it("is about the ROWS, so a search narrows it exactly as the filter does", () => {
    const tasks = [
      task({ key: "a", project: "/Users/me/news", title: "Pull today's news" }),
      task({ key: "b", project: "/Users/me/code", title: "Review PRs" }),
    ];
    expect(spansProjects(tasks)).toBe(true);
    // The filter's own value is never consulted: both of these are lists of one
    // project, and both must read the same way.
    expect(spansProjects(filterTasks(tasks, { ...EMPTY_FILTERS, projects: ["/Users/me/news"] })))
      .toBe(false);
    expect(spansProjects(filterTasks(tasks, { ...EMPTY_FILTERS, search: "Review" })))
      .toBe(false);
  });
});

// ---- strings -----------------------------------------------------------------

describe("string helpers", () => {
  it("prints a prompt's opening line", () => {
    expect(firstLine("\n\nhttps://x.dev\n\ndo the thing")).toBe("https://x.dev");
    expect(firstLine("one line")).toBe("one line");
  });

  it("collapses home to ~ and names the folder", () => {
    expect(tildePath("/Users/me/x", "/Users/me")).toBe("~/x");
    expect(tildePath("/Users/me", "/Users/me/")).toBe("~");
    expect(tildePath("/opt/x", "/Users/me")).toBe("/opt/x");
    expect(tildePath("/opt/x", "")).toBe("/opt/x");
    expect(basename("/Users/me/x/")).toBe("x");
    expect(basename("/")).toBe("/");
  });
});

// ---- which view is up --------------------------------------------------------

describe("the view in the URL", () => {
  it("reads every view and ignores anything else", () => {
    expect(viewFromSearch("?view=board")).toBe("board");
    expect(viewFromSearch("view=calendar")).toBe("calendar");
    expect(viewFromSearch("?view=cards")).toBe("cards");
    expect(viewFromSearch("?view=list")).toBe("list");
    // A typo or a stale link lands on the default rather than on an error.
    expect(viewFromSearch("?view=gantt")).toBe("list");
    expect(viewFromSearch("")).toBe("list");
  });

  it("falls back to the remembered view only when the URL is silent", () => {
    expect(viewFromSearch("", "calendar")).toBe("calendar");
    expect(viewFromSearch("?new=1", "board")).toBe("board");
    // The URL outranks the memory — that is the whole point of a shared link.
    expect(viewFromSearch("?view=list", "board")).toBe("list");
  });

  it("writes the param, and omits it for the default", () => {
    expect(viewUrl("/tasks", "", "board")).toBe("/tasks?view=board");
    expect(viewUrl("/tasks", "?view=board", "calendar")).toBe("/tasks?view=calendar");
    // List is the default, so it is spelled `/tasks` and never `?view=list`.
    expect(viewUrl("/tasks", "?view=board", "list")).toBe("/tasks");
    expect(viewUrl("/tasks", "", "list")).toBe("/tasks");
  });

  it("keeps every other param across a switch", () => {
    expect(viewUrl("/tasks", "?new=1&target=%2Ftmp", "board"))
      .toBe("/tasks?new=1&target=%2Ftmp&view=board");
    expect(viewUrl("/tasks", "?view=calendar&new=1", "list")).toBe("/tasks?new=1");
  });

  it("accepts exactly the views TASK_VIEWS names", () => {
    // The switcher's buttons, the remembered value and the parser all read this
    // one list; a view in the union but missing from it is a view no link can
    // reach. Asked of the list itself, so a fifth view added to the union
    // cannot pass here while leaving `?view=` unable to say its name.
    for (const v of TASK_VIEWS) expect(viewFromSearch(`?view=${v}`)).toBe(v);
    expect(TASK_VIEWS).toContain("cards");
  });

  it("round-trips: what viewUrl writes, viewFromSearch reads", () => {
    for (const v of TASK_VIEWS) {
      const url = viewUrl("/tasks", "", v);
      const q = url.includes("?") ? url.slice(url.indexOf("?")) : "";
      expect(viewFromSearch(q)).toBe(v);
    }
  });
});

// ---- a press that leaves this tab --------------------------------------------

describe("opensElsewhere", () => {
  it("says yes to every gesture that means a new tab or window", () => {
    expect(opensElsewhere({ metaKey: true })).toBe(true);
    expect(opensElsewhere({ ctrlKey: true })).toBe(true);
    expect(opensElsewhere({ shiftKey: true })).toBe(true);
    expect(opensElsewhere({ altKey: true })).toBe(true);
    // Middle click, as onAuxClick reports it.
    expect(opensElsewhere({ button: 1 })).toBe(true);
  });

  it("says no to the plain press this page handles itself", () => {
    expect(opensElsewhere({})).toBe(false);
    expect(opensElsewhere({ button: 0 })).toBe(false);
    expect(opensElsewhere({ metaKey: false, ctrlKey: false, button: 0 })).toBe(false);
  });
});

// ---- what the two views remember ---------------------------------------------
// Three complaints, one shape (Akshil, 2026-08-18): a lane that opens ten cards
// at a time, an Archive lane nailed shut, and a List that forgets everything the
// moment you open one of its threads. The RULES are here; the source assertions
// beside them check the views ask these functions rather than keeping a second
// copy of the answer.

describe("which board lanes are rolled up", () => {
  it("rolls up an empty lane and opens every other one, Archive included", () => {
    // Archive was hard-coded closed. It is a lane like the others now: cards ⇒
    // open, none ⇒ rolled up.
    expect(laneCollapsed("archived", 3, {})).toBe(false);
    expect(laneCollapsed("archived", 0, {})).toBe(true);
    expect(laneCollapsed("upcoming", 0, {})).toBe(true);
    expect(laneCollapsed("in_progress", 1, {})).toBe(false);
  });

  it("never consults the store for an EMPTY lane", () => {
    // The persistent answer, and it short-circuits: nothing a reader does to an
    // empty column can be written down, so nothing can outlive the sitting.
    expect(laneCollapsed("archived", 0, {})).toBe(true);
    expect(laneCollapsed("archived", 0, { archived: false })).toBe(true);
    expect(laneCollapsed("in_progress", 0, { in_progress: false })).toBe(true);
  });

  it("rolls a lane up when it DRAINS, whatever it was set to when it had work", () => {
    // The consequence a reader will actually notice. The expanded choice is not
    // honoured on the way down — and not deleted either, so the lane opens again
    // on it the moment cards come back.
    const choices = { done: false };
    expect(laneCollapsed("done", 3, choices)).toBe(false);
    expect(laneCollapsed("done", 0, choices)).toBe(true);
    expect(laneCollapsed("done", 1, choices)).toBe(false);
  });

  it("lets the reader PEEK into an empty lane, for this sitting only", () => {
    // Opening a column with nothing in it answers "is there really nothing
    // here?", and that is a question, not a preference. `laneRolledUp` is where
    // the peek meets the store.
    const none = new Set<BoardColumn>();
    const peeked = new Set<BoardColumn>(["archived"]);
    expect(laneRolledUp("archived", 0, {}, none)).toBe(true);
    expect(laneRolledUp("archived", 0, {}, peeked)).toBe(false);
    // A peek says nothing about a lane that has cards — which is what stops a
    // stale one reopening a column that filled up and drained again.
    expect(laneRolledUp("archived", 2, { archived: true }, peeked)).toBe(true);
    expect(laneRolledUp("archived", 2, {}, peeked)).toBe(false);
    // And with no peek it is exactly the persistent rule.
    for (const count of [0, 1, 5]) {
      expect(laneRolledUp("done", count, { done: true }, none))
        .toBe(laneCollapsed("done", count, { done: true }));
    }
  });

  it("lets the reader's own choice outrank the rule, in both directions", () => {
    expect(laneCollapsed("upcoming", 12, { upcoming: true })).toBe(true);
    expect(laneCollapsed("archived", 1, { archived: false })).toBe(false);
    // And a choice about ONE lane says nothing about its neighbours.
    expect(laneCollapsed("done", 0, { upcoming: true })).toBe(true);
  });

  it("reads back only booleans it recognises, and never throws on junk", () => {
    // What is in the store is a string written by someone else — an older build
    // that wrote an ARRAY there, or a hand-edited devtools row.
    expect(parseLaneChoices(null)).toEqual({});
    expect(parseLaneChoices("not json")).toEqual({});
    expect(parseLaneChoices('["archived"]')).toEqual({});
    expect(parseLaneChoices('{"archived":true,"nonsense":true,"done":"yes"}')).toEqual({
      archived: true,
    });
    expect(parseLaneChoices('{"upcoming":false}')).toEqual({ upcoming: false });
  });

  it("stores choices, not the board — an untouched lane keeps following the rule", () => {
    // The distinction the old array-shaped key could not make: it recorded what
    // was collapsed RIGHT NOW, defaults included, so the first visit froze every
    // lane's state forever. Round-tripping a choice map keeps the absence of a
    // choice absent.
    const choices = parseLaneChoices(JSON.stringify({ archived: false }));
    expect("upcoming" in choices).toBe(false);
    expect(laneCollapsed("upcoming", 0, choices)).toBe(true);
    expect(laneCollapsed("upcoming", 4, choices)).toBe(false);
    // The stored choice survives the round trip even while the empty rule is
    // the thing being obeyed.
    expect(choices.archived).toBe(false);
  });

});

describe("what the List remembers between visits", () => {
  const NOTHING = { expanded: [], scroll: 0, selected: "" };

  it("remembers nothing at all when there is nothing stored", () => {
    expect(parseListMemory(null)).toEqual(NOTHING);
    expect(parseListMemory("")).toEqual(NOTHING);
    expect(parseListMemory("{oops")).toEqual(NOTHING);
    expect(parseListMemory("[1,2]")).toEqual(NOTHING);
  });

  it("keeps the task keys, the offset and the row, and drops everything else", () => {
    expect(
      parseListMemory(
        '{"expanded":["TASK-1",7,"TASK-2"],"scroll":420.5,"selected":"TASK-2","x":1}',
      ),
    ).toEqual({ expanded: ["TASK-1", "TASK-2"], scroll: 420.5, selected: "TASK-2" });
    // A negative, infinite or non-numeric offset is not a place on a scrollbar.
    expect(parseListMemory('{"scroll":-3}').scroll).toBe(0);
    expect(parseListMemory('{"scroll":"120"}').scroll).toBe(0);
    expect(parseListMemory('{"expanded":"TASK-1"}').expanded).toEqual([]);
    // A key is a string or it is nothing; "nothing selected" is the empty one.
    expect(parseListMemory('{"selected":7}').selected).toBe("");
  });

  it("upgrades a memory written before the row was remembered", () => {
    // The two fields that existed on 2026-08-18 are still honoured in full — a
    // stored row missing `selected` means "no row", not "throw the sitting away".
    expect(parseListMemory('{"expanded":["TASK-1"],"scroll":90}')).toEqual({
      expanded: ["TASK-1"],
      scroll: 90,
      selected: "",
    });
  });

  it("restores the open rows and the scroll from THIS tab only", () => {
    expect(listMemoryKey(null)).toBe(LIST_MEMORY_KEY);
    expect(new Set(GROUP_VIEWS.map(listMemoryKey)).size).toBe(GROUP_VIEWS.length);
    expect(GROUP_VIEWS.map(listMemoryKey)).not.toContain(LIST_MEMORY_KEY);
  });

});

// ---- the toolbar: one bar, three lenses ----------------------------------------
// The List / Board / Calendar switcher and the three filters beside it are the only
// furniture all three views share, so they are also the only place the page can
// contradict itself about being one dataset seen three ways.

describe("the tasks toolbar", () => {
  it("centres the page on one measure wide enough for the widest view", () => {
    // Edge-to-edge was the absence of a decision: on a 27" display the List ran to
    // 2000px and the title sat marooned at the far left of it (design-principles
    // §3). The measure is the LIST's number, not the board's — it was the board's
    // for a few hours, and letting the one view that CAN scroll inside itself set
    // the width for the two that cannot was the wrong way round.
    const measure = 1050;
    // 15% off the 1240 it was for a day (Akshil, 2026-08-18), rounded to the
    // nearest 50: a row's ink is an id, a title and two short times, and the
    // measure is what stops the title's ellipsis sitting a screen away from the
    // times it is being clipped for. Still far wider than the 760px prose column
    // this page opts out of, and still tighter than the board's own five-lane
    // span — which is the point: the board is the view that can scroll.
    expect(measure).toBeGreaterThanOrEqual(1000);
    expect(measure).toBeLessThanOrEqual(1100);
    expect(Math.round(1240 * 0.85 / 50) * 50).toBe(measure);
  });
});

// ---- the List's order --------------------------------------------------------
// The rank order is a SORT and nothing more: no headers, no dividers, no counts
// (Akshil, 2026-08-18) — and since 2026-09-14 it is not the List's order at all
// but the BOARD's, flattened, so there is one sequence on this page rather than
// three that have to be kept in step by hand (design.md §5).

describe("sortForList: the page's one order", () => {
  it("is the BOARD's sequence, derived from it rather than restated", () => {
    expect(LIST_ORDER).toEqual([
      "upcoming",
      "queued",
      "in_progress",
      "needs_attention",
      "blocked",
      "done",
      "archived",
    ]);
    // `queued` SITS IN THE STATUS SEQUENCE between Upcoming and In Progress — the
    // order in TIME (schedule-lib.BOARD_COLUMNS) — while the rows it names DRAW
    // inside the In Progress lane, under the running ones (laneOf, groupByColumn,
    // laneSplitAt). This array is the vocabulary; `sortForList` walks the LANES.
    // ONE VOCABULARY AND ONE SEQUENCE FOR EVERY VIEW (Akshil, 2026-08-18, the
    // final ruling; design.md §5, 2026-09-14). The List spent a fortnight
    // hoisting Needs attention and Blocked to the top on the argument that a
    // list has a top and a board does not — and the cost was the same six tasks
    // reading in two sequences depending on which tab was open. Asserted as a
    // SEQUENCE and not as a set: drift is what this catches.
    expect(LIST_ORDER).toEqual(BOARD_COLUMNS.map((c) => c.key));
    // `draft` is a status but never a COLUMN (schedule-lib's note on
    // BoardColumn: no seventh lane, no seventh Status filter entry), so it is
    // not a rank either — it is the head of Upcoming, in both views.
    const NOT_A_COLUMN: BoardColumn[] = ["draft"];
    expect(LIST_ORDER).not.toContain(NOT_A_COLUMN[0]);
  });

  it("returns ONE flat list, not groups", () => {
    const rows = [
      task({ key: "d", status: "archived" }),
      task({ key: "c", status: "done" }),
      task({ key: "b", status: FAILED }),
      task({ key: "a", status: "upcoming" }),
    ];
    expect(sortForList(rows).map((t) => t.key)).toEqual(["a", "b", "c", "d"]);
    expect(sortForList([])).toEqual([]);
  });

  it("runs the board's lanes left to right, whatever the input order", () => {
    const rows = [
      task({ key: "done", status: "done" }),
      task({ key: "arch", status: "archived" }),
      task({ key: "fail", status: FAILED }),
      task({ key: "run", status: "in_progress" }),
      task({ key: "soon", status: "upcoming" }),
      task({ key: "ask", status: "needs_attention" }),
    ];
    // Upcoming, In Progress, then the Blocked lane — waiting before broken,
    // which is the lane's own order and the only place urgency reorders
    // anything now — then Done and Archive.
    expect(sortForList(rows).map((t) => t.key))
      .toEqual(["soon", "run", "ask", "fail", "done", "arch"]);
    // …and it is literally the board, read left to right.
    const board = groupByColumn(rows);
    expect(sortForList(rows).map((t) => t.key))
      .toEqual(BOARD_LANES.flatMap((c) => board.get(c.key)!.map((t) => t.key)));
  });

  // ---- and, inside a lane, by the lane's own clock ---------------------------
  // The rank is only half the order. The other half used to be "whatever the
  // server said", and on screen that read as random: the server sorts by
  // `last_active`, a row prints its next or last run, so two adjacent Done rows
  // could show "2h ago" above "10m ago". It is `sortLane` that answers this now
  // — the board's own comparator — and these pin the key it uses, which is the
  // key the reader can see on the row.

  const S = (iso: string) => Math.floor(Date.parse(iso) / 1000);

  /** A settled row whose printed time is `at` — its last run (taskWhen). */
  const ran = (key: string, at: number, over: Partial<Task> = {}) =>
    task({
      key,
      status: "done",
      messages: [msg({ ran_at: at, at })],
      message_count: 1,
      last_active: at,
      ...over,
    });

  /** A row that prints no time at all: the em-dash row, `kind: "none"`. */
  const timeless = (key: string, over: Partial<Task> = {}) =>
    task({ key, status: "done", messages: [], message_count: 0, last_active: 0, ...over });

  it("orders a settled rank most recent first", () => {
    const rows = [
      ran("mid", S("2026-08-16T10:00:00")),
      ran("old", S("2026-08-16T09:00:00")),
      ran("new", S("2026-08-16T11:00:00")),
    ];
    expect(sortForList(rows, NOW).map((t) => t.key)).toEqual(["new", "mid", "old"]);
    // And it is the PRINTED time doing it, not `last_active`: give the oldest run
    // the newest `last_active` and the order does not budge, because that number
    // is not on the row.
    const lying = [
      ran("new", S("2026-08-16T11:00:00"), { last_active: 1 }),
      ran("old", S("2026-08-16T09:00:00"), { last_active: S("2026-08-16T11:59:00") }),
    ];
    expect(sortForList(lying, NOW).map((t) => t.key)).toEqual(["new", "old"]);
  });

  it("orders Upcoming soonest first, so an overdue run is the top row", () => {
    const rows = [
      upcoming([S("2026-08-16T18:00:00")], { key: "later" }),
      upcoming([S("2026-08-16T11:00:00")], { key: "overdue" }), // before NOW
      upcoming([S("2026-08-16T13:00:00")], { key: "soon" }),
    ];
    expect(sortForList(rows, NOW).map((t) => t.key))
      .toEqual(["overdue", "soon", "later"]);
  });

  it("keeps the server's order when two rows print the same time", () => {
    const at = S("2026-08-16T10:00:00");
    const rows = [ran("first", at), ran("second", at), ran("third", at)];
    expect(sortForList(rows, NOW).map((t) => t.key))
      .toEqual(["first", "second", "third"]);
    // The tie is broken by the incoming index explicitly, not by engine
    // stability: two runs in the same second must not trade places between polls.
    const flipped = [ran("second", at), ran("first", at)];
    expect(sortForList(flipped, NOW).map((t) => t.key)).toEqual(["second", "first"]);
  });

  it("puts a row with no time at all LAST in its rank, both directions", () => {
    // Descending: it cannot claim a place among rows sorted by a fact it lacks.
    const settled = [
      timeless("none"),
      ran("old", S("2026-08-16T09:00:00")),
      ran("new", S("2026-08-16T11:00:00")),
    ];
    expect(taskWhen(settled[0], NOW).kind).toBe("none");
    expect(sortForList(settled, NOW).map((t) => t.key)).toEqual(["new", "old", "none"]);
    // Ascending too — a 0 sorted as a time would be 1970 and lead the rank.
    const ahead = [
      timeless("none", { status: "upcoming" }),
      upcoming([S("2026-08-16T18:00:00")], { key: "later" }),
      upcoming([S("2026-08-16T13:00:00")], { key: "soon" }),
    ];
    expect(sortForList(ahead, NOW).map((t) => t.key)).toEqual(["soon", "later", "none"]);
  });

  it("sorts inside each rank without leaking a row across ranks", () => {
    const rows = [
      ran("done-old", S("2026-08-16T09:00:00")),
      upcoming([S("2026-08-16T18:00:00")], { key: "up-late" }),
      ran("fail-new", S("2026-08-16T11:00:00"), { status: FAILED }),
      ran("done-new", S("2026-08-16T11:30:00")),
      upcoming([S("2026-08-16T13:00:00")], { key: "up-soon" }),
      ran("fail-old", S("2026-08-16T08:00:00"), { status: FAILED }),
    ];
    // Upcoming leads, Blocked sits where the board puts it, Done last — and
    // inside each lane the lane's own clock still orders.
    expect(sortForList(rows, NOW).map((t) => t.key)).toEqual([
      "up-soon", "up-late", "fail-new", "fail-old", "done-new", "done-old",
    ]);
  });

  it("orders the waiting rank BY THE LINE, exactly as the Board's lane does", () => {
    // 🟡 review, 2026-09-12 (Akshil's screenshot: the List read 2nd, 3rd, 4th,
    // 1st). LIST_ORDER already put these rows under the running ones — that half
    // was right — but inside the rank they were ordered by the time each row
    // PRINTS, while the Board's In Progress lane orders its waiting half by
    // `queue_position`. Two views, one folder's line, two different answers.
    const waiting = (key: string, at: number, position: number) =>
      task({
        key,
        status: "queued",
        messages: [msg({ ran_at: at, at })],
        message_count: 1,
        last_active: at,
        queue_position: position,
      });
    const rows = [
      waiting("second", S("2026-08-16T11:00:00"), 2),
      waiting("fourth", S("2026-08-16T08:00:00"), 4),
      waiting("first", S("2026-08-16T09:00:00"), 1),
      waiting("third", S("2026-08-16T10:00:00"), 3),
    ];
    expect(sortForList(rows, NOW).map((t) => t.key))
      .toEqual(["first", "second", "third", "fourth"]);
    // …and still UNDER the running rows, which is the half that was already
    // right and the half a reader carries between the two views.
    const mixed = [...rows, ran("run", S("2026-08-16T07:00:00"), { status: "in_progress" })];
    expect(sortForList(mixed, NOW).map((t) => t.key))
      .toEqual(["run", "first", "second", "third", "fourth"]);
  });

  it("never mutates the polled list React is still holding", () => {
    const rows = [
      task({ key: "b", status: "done" }),
      task({ key: "a", status: "upcoming" }),
    ];
    const before = rows.map((t) => t.key);
    sortForList(rows);
    expect(rows.map((t) => t.key)).toEqual(before);
  });

  it("loses no task and duplicates none", () => {
    const rows = [
      task({ key: "a", status: "upcoming" }),
      task({ key: "b", status: "in_progress" }),
      task({ key: "c", status: FAILED }),
      task({ key: "d", status: "done" }),
      task({ key: "e", status: "archived" }),
      // An unreadable status lands in Done, exactly as taskColumn says.
      task({ key: "f", status: "invented" as Task["status"] }),
    ];
    const out = sortForList(rows);
    expect(out).toHaveLength(rows.length);
    expect(out.map((t) => t.key).sort()).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

});

// ---- sortForList: rows carrying unsent words (design.md, Round 2) -------------
// "status first, then draft, then time" (Akshil, 2026-09-11). The hoist is a
// pass INSIDE each lane — rows carrying unsent words go to the top of their own
// lane, newest draft first, and never leave it — and it belongs to
// `groupByColumn` now, which is why the Board and the Cards wall show it too.

describe("sortForList: rows carrying unsent words", () => {
  const LIST_NOW = Date.parse("2026-08-16T12:00:00") ;

  /** A draft row, of either kind, whose words were last touched at `at`. */
  const taskDraftAt = (key: string, at: number) =>
    task({
      key, kind: "draft", draft_kind: "task", state: "draft", status: "upcoming",
      form: { description: "half a thought", updated_at: at }, last_active: 0,
    });
  const chatDraftAt = (key: string, at: number) =>
    task({
      key, kind: "draft", draft_kind: "chat", state: "draft", status: "upcoming",
      file: "/Users/me/news", draft: { preview: "unsent", updated_at: at },
      last_active: 0,
    });
  /** An ORDINARY task, in a real lane, whose composer is holding something. */
  const carrying = (key: string, status: Task["status"], at: number) =>
    task({ key, status, draft: { preview: "one more thing", updated_at: at } });

  it("keeps status first: a Done row holding a draft stays in Done", () => {
    const rows = [
      task({ key: "ask", status: "needs_attention" }),
      carrying("done-draft", "done", 100),
      task({ key: "soon", status: "upcoming" }),
      taskDraftAt("form", 300),
      chatDraftAt("chat", 200),
    ];
    // Lanes in the page's order — Upcoming (its two never-sent drafts at the
    // head, newest words first), then Blocked, then Done. The draft the Done row
    // is holding hoists it inside Done and no further.
    expect(sortForList(rows, LIST_NOW).map((t) => t.key))
      .toEqual(["form", "chat", "soon", "ask", "done-draft"]);
  });

  it("puts draft-carrying rows first WITHIN their lane, in the lane's own recency", () => {
    // Three In Progress runs. The two holding drafts come first; between them
    // the order is the lane's — which ran most recently — NOT whose draft was
    // touched last (Akshil, 2026-09-11: "in both drafts and non drafts we sort
    // them by recency"). "stale-words" has the NEWER draft but the OLDER run,
    // and it still comes second.
    // In Progress ranks by the last run, so each row gets one message at a
    // distinct time; the lane's clock is that message's `ran_at`.
    const sec = LIST_NOW / 1000;
    const ranAt = (at: number) => [msg({ message_id: "MSG-001", at, ran_at: at })];
    const rows = [
      task({ key: "quiet", status: "in_progress", messages: ranAt(sec) }),
      { ...carrying("stale-words", "in_progress", 900), messages: ranAt(sec - 3600) },
      { ...carrying("fresh-run", "in_progress", 10), messages: ranAt(sec - 60) },
    ];
    expect(sortForList(rows, LIST_NOW).map((t) => t.key))
      .toEqual(["fresh-run", "stale-words", "quiet"]);
  });

  it("never lets a draft lift a row out of its lane", () => {
    const rows = [
      carrying("done", "done", 900),
      carrying("ask", "needs_attention", 10),
    ];
    expect(sortForList(rows, LIST_NOW).map((t) => t.key)).toEqual(["ask", "done"]);
  });

  it("orders the drafts at the head of Upcoming by the draft's own clock", () => {
    const rows = [taskDraftAt("older", 100), chatDraftAt("newer", 500)];
    expect(sortForList(rows, LIST_NOW).map((t) => t.key)).toEqual(["newer", "older"]);
  });

  it("keeps the server's order among drafts whose clocks tie", () => {
    const rows = [chatDraftAt("first", 500), taskDraftAt("second", 500)];
    expect(sortForList(rows, LIST_NOW).map((t) => t.key)).toEqual(["first", "second"]);
  });

  it("leaves lanes without drafts exactly as the board had them", () => {
    // The hoist must not re-sort what it does not lift: turning the Draft filter
    // off has to give the reader back the page they had.
    const tail = [
      task({ key: "arch", status: "archived" }),
      task({ key: "run", status: "in_progress" }),
      task({ key: "ask", status: "needs_attention" }),
    ];
    const withDraft = [taskDraftAt("form", 1), ...tail];
    // A draft draws at the head of Upcoming, and Upcoming is the first lane, so
    // the lone draft leads and the three settled rows keep their own order.
    expect(sortForList(withDraft, LIST_NOW).map((t) => t.key))
      .toEqual(["form", "run", "ask", "arch"]);
    expect(sortForList(tail, LIST_NOW).map((t) => t.key)).toEqual(["run", "ask", "arch"]);
  });

  it("is the board's lanes flattened, drafts or no drafts", () => {
    const rows = [
      task({ key: "done", status: "done" }),
      taskDraftAt("form", 5),
      task({ key: "soon", status: "upcoming" }),
    ];
    const board = groupByColumn(rows, LIST_NOW);
    expect(sortForList(rows, LIST_NOW).map((t) => t.key))
      .toEqual(BOARD_LANES.flatMap((c) => board.get(c.key)!.map((t) => t.key)));
  });

  it("loses no row, duplicates none, and never mutates the polled list", () => {
    const rows = [
      taskDraftAt("form", 2),
      task({ key: "done", status: "done" }),
      carrying("live", "in_progress", 1),
    ];
    const before = rows.map((t) => t.key);
    const out = sortForList(rows, LIST_NOW);
    expect(out.map((t) => t.key).sort()).toEqual(["done", "form", "live"]);
    expect(rows.map((t) => t.key)).toEqual(before);
  });

  it("reads the draft's clock from wherever the server put it", () => {
    // The server states the fact in different places for the three kinds of row,
    // and the client is not the authority on which — most specific first.
    expect(draftUpdatedAt(chatDraftAt("c", 200))).toBe(200);
    expect(draftUpdatedAt(taskDraftAt("t", 300))).toBe(300);
    // Neither field: the row's own last-active is the closest thing there is,
    // and a row with none of the three is 0 rather than NaN or 1970.
    const bare = task({ key: "b", kind: "draft", last_active: 77, form: undefined });
    expect(draftUpdatedAt(bare)).toBe(77);
    expect(draftUpdatedAt(task({ key: "z", last_active: 0 }))).toBe(0);
  });
});

// ---- the Cards view's set ----------------------------------------------------
// The fourth view is a DIFFERENT SET, not another arrangement of the same rows:
// what is running, live, capped. Those three decisions are `cardsForTasks`, and
// they are tested here because a grid of iframes cannot be asked about any of
// them.

/** A task in a lane, with a LAST-RUN clock — `ran_at` on its one message,
 *  which is what `taskWhen` prints on the card's head and what the lane sorts
 *  by (`sortLane`), so the wall's order and its labels come off one clock.
 *
 *  `started` and `last_active` are deliberately pinned to something ELSE and
 *  identical across these rows: the wall ordered by each of them in turn, every
 *  test below would still pass if the sort quietly went back to either, and
 *  pinning them to constants is what makes the tests notice.
 *
 *  `task_id` is derived from the key rather than left at the fixture's default,
 *  because the wall's identity is `cardKey` and two rows with one key are,
 *  correctly, one card. */
function running(key: string, at: number, over: Partial<Task> = {}): Task {
  return task({
    key,
    session_id: key,
    task_id: `TASK-${key}`,
    status: "in_progress",
    started: 7_777,
    last_active: 9_999,
    messages: [msg({ at, ran_at: at, state: "sending", turn: "idle" })],
    ...over,
  });
}

/** The same, in the other lane the wall draws. */
function asking(key: string, at: number, over: Partial<Task> = {}): Task {
  return running(key, at, { status: "needs_attention", ...over });
}

describe("cardsForTasks", () => {
  it("draws every lane with a conversation in it, Archive included, in the List's rank order", () => {
    // Akshil, 2026-09-05: "show all status tasks in cards even archived ones"
    // (that morning it was every lane but Archive). CARD_LANES is the lane
    // rule, and it is LIST_ORDER itself rather than a second list — so the wall
    // and the List can never disagree about which lane comes first. Every name
    // in it is still a real board column.
    // …minus the two lanes with nothing to frame: `draft` (design.md,
    // Decisions: List and Board only) and `upcoming` (Akshil, 2026-09-10) —
    // neither has a transcript, which is the whole of what a card draws. What is
    // WAITING keeps its lane here: a queued task can have a conversation on file
    // (the chat that queued it), and `cardsForTasks` is what drops the rows that
    // have none.
    expect(CARD_LANES).toEqual(LIST_ORDER.filter((k) => k !== "draft" && k !== "upcoming"));
    expect(CARD_LANES).toEqual([
      "queued",
      "in_progress",
      "needs_attention",
      "blocked",
      "done",
      "archived",
    ]);
    const COLUMN_KEYS: string[] = BOARD_COLUMNS.map((c) => c.key);
    for (const key of CARD_LANES) expect(COLUMN_KEYS).toContain(key);
    const rows = [
      running("a", 100),
      task({ key: "b", task_id: "TASK-b", session_id: "b", status: "done" }),
      task({ key: "c", task_id: "TASK-c", session_id: "c", status: "upcoming" }),
      task({ key: "d", task_id: "TASK-d", session_id: "d", status: "blocked" }),
      task({ key: "e", task_id: "TASK-e", session_id: "e", status: "archived" }),
      asking("f", 50),
    ];
    // In Progress ("a") leads, then the Blocked lane — "f" is waiting and "d"
    // broke, and waiting comes first inside that lane however old it is — then
    // Done, then Archive at the bottom. The lane outranks the clock throughout.
    // Upcoming ("c") is not a card even when it HAS a session (a template that
    // has run before): a run that has not happened is read on the List and the
    // Calendar.
    expect(cardsForTasks(rows).cards.map((t) => t.key)).toEqual(["a", "f", "d", "b", "e"]);
    // QUEUED IS A CARD, unlike Upcoming, and the difference is whether there is
    // anything to show: an upcoming run has not been asked for yet, a queued one
    // has and is usually a follow-up into a conversation that already has a
    // transcript. The wall shows work that has happened or is about to; this is
    // the second.
    const waiting = task({ key: "q", task_id: "TASK-q", status: "queued", queue_position: 2 });
    expect(cardsForTasks([...rows, waiting]).cards.map((t) => t.key)).toContain("q");
  });

  it("draws only rows that HAVE a session — no transcript, no card", () => {
    // Akshil, 2026-09-12: "only in cards we don't show tasks that don't have
    // sessions because we have no history or transcript of claude chat to
    // show". One question, asked of the ROW, and it answers what used to be a
    // list of statuses.
    const rows = [
      running("live", 300),
      // A task draft and a never-sent chat: no session, and the wall never drew
      // them (design.md, Decisions) — now for the reason underneath that rule.
      task({ key: "draft:d1", task_id: "TASK-d1", session_id: "", kind: "draft",
             draft_kind: "task", status: "upcoming" }),
      task({ key: "new:/Users/me/news", task_id: "TASK-d2", session_id: "",
             kind: "draft", draft_kind: "chat", status: "upcoming" }),
      // A pending run that has never started: nothing was ever recorded.
      task({ key: "pending", task_id: "TASK-p", session_id: "", status: "upcoming" }),
      // THE ONE THIS ADDS. A settled row whose child died before its first
      // status line never got a `claude_session_id` and never will — the card
      // that sat on "Starting…" for a run that had ended a day earlier
      // (cardBlank, FIX-A). It is simply not drawn now.
      task({ key: "settled-mute", task_id: "TASK-m", session_id: "", status: "done" }),
      task({ key: "arch-mute", task_id: "TASK-am", session_id: "", status: "archived" }),
    ];
    expect(cardsForTasks(rows).cards.map((t) => t.key)).toEqual(["live"]);
    // …and a row with no session does not count toward "Show more" either.
    expect(cardsForTasks(rows, 1).hidden).toBe(0);
  });

  it("hoists a card holding unsent words to the top of its lane, as the List does", () => {
    // The wall shows SIX cards and a Done lane can be four hundred long, so a
    // task whose composer is holding a half-written reply was pages deep if its
    // last run was a day old — which is to say, gone (Akshil, 2026-09-12; the
    // same bug the Board had). `sortForList` is the whole of it: the lane, and
    // the drafts-first pass inside the lane.
    const rows = [
      running("run-new", 500),
      running("run-draft", 100, { draft: { preview: "one more thing", updated_at: 9_000 } }),
      task({ key: "done-new", task_id: "TASK-dn", session_id: "done-new", status: "done",
             messages: [msg({ at: 400, ran_at: 400, state: "sent" })] }),
      task({ key: "done-draft", task_id: "TASK-dd", session_id: "done-draft", status: "done",
             draft: { preview: "half a reply", updated_at: 9_000 },
             messages: [msg({ at: 50, ran_at: 50, state: "sent" })] }),
    ];
    const cards = cardsForTasks(rows).cards.map((t) => t.key);
    expect(cards).toEqual(["run-draft", "run-new", "done-draft", "done-new"]);
    // The List's very answer, not a second opinion about it.
    expect(cards).toEqual(sortForList(rows).map((t) => t.key));
  });

  it("is the List's order, exactly — one sort, not a second opinion", () => {
    // Akshil, 2026-09-08: "for list as a reference in order the cards". The wall
    // used to share the List's RANK and keep a clock of its own inside a lane
    // (`started`, when the task was created) while every card's head printed
    // the List's stamp (`taskWhen`, the last run) — so a Done card reading
    // "2h ago" sat above one reading "10m ago", and a recurring task created
    // weeks ago that had just run was top of Done in the List and bottom of
    // Done on the wall. Same rows, same order, in both views.
    const S = (iso: string) => Math.floor(Date.parse(iso) / 1000);
    const done = (key: string, ran: string, started: number) =>
      task({
        key,
        task_id: `TASK-${key}`,
        session_id: key,
        status: "done",
        started,
        messages: [msg({ at: S(ran), ran_at: S(ran), state: "sent" })],
      });
    const rows = [
      // Created first, ran LAST — the recurring task. Top of Done.
      done("weekly", "2026-09-08T09:00:00", 1_000),
      // Created last, ran a day ago. Below it, whatever `started` says.
      done("oneoff", "2026-09-07T09:00:00", 5_000),
      running("run-a", 200),
      running("run-b", 300),
      asking("ask", 10),
    ];
    const cards = cardsForTasks(rows).cards.map((t) => t.key);
    expect(cards).toEqual(sortForList(rows).map((t) => t.key));
    // In Progress, then the Blocked lane, then Done — the board's own sequence,
    // which since 2026-09-14 is the List's and this wall's as well.
    expect(cards).toEqual(["run-b", "run-a", "ask", "weekly", "oneoff"]);
  });

  it("groups by lane before it sorts — In Progress, then the Blocked lane", () => {
    // Akshil, 2026-09-03: order the cards "based on status, the same way we have
    // in list … sort them by recency". WHICH lane comes first is no longer this
    // view's question, nor the List's: it is the board's column order, read by
    // all three (design.md §5, 2026-09-14). Waiting still leads inside the
    // Blocked lane, which is where a parked run's urgency is spent now.
    const rows = [
      running("run-new", 500),
      asking("ask-old", 100),
      running("run-old", 300),
      asking("ask-new", 200),
    ];
    expect(cardsForTasks(rows).cards.map((t) => t.key)).toEqual([
      "run-new",
      "run-old",
      "ask-new",
      "ask-old",
    ]);
  });

  it("orders by the time the card PRINTS — its last run — newest first, inside one lane", () => {
    const rows = [running("old", 100), running("new", 300), running("mid", 200)];
    expect(cardsForTasks(rows).cards.map((t) => t.key)).toEqual(["new", "mid", "old"]);
  });

  it("does not draw Upcoming at all — a run that has not happened has no chat to show", () => {
    // The old clock ran every lane newest-created first, which on Upcoming put
    // the run due in ten minutes under one due in October if it was scheduled
    // later. The List sorts that lane by the run ahead, ascending; so does this.
    const NOW_S = Math.floor(NOW / 1000);
    // Given a session on purpose: the lane rule (CARD_LANES) has to hold on its
    // own, not lean on the fact that a pending row usually has none.
    const soon = (key: string, at: number, session: string) =>
      task({
        key,
        task_id: `TASK-${key}`,
        session_id: session,
        status: "upcoming",
        next_run: at,
        messages: [msg({ at, ran_at: 0, state: "pending" })],
      });
    const rows = [
      soon("october", NOW_S + 30 * 86_400, "sess-oct"),
      soon("tenmin", NOW_S + 600, "sess-ten"),
      soon("late", NOW_S - 600, "sess-late"),
    ];
    expect(cardsForTasks(rows, CARD_PAGE, NOW)).toEqual({ cards: [], hidden: 0 });
    // Nor does a hidden Upcoming count toward "Show more".
    expect(cardsForTasks([...rows, running("a", 100)], 1, NOW)).toEqual({
      cards: [expect.objectContaining({ key: "a" })],
      hidden: 0,
    });
  });

  it("does not re-sort when a run merely writes", () => {
    // THE BUG (Akshil, 2026-09-03: "when i create a new task the layout shifts
    // multiple times"). The wall sorted by `last_active`, which climbs on every
    // write and reaches this page within a second (the /api/tasks/changes fast
    // lane), so cards traded places for as long as anything was talking. The
    // List's key — a message's `ran_at` — is written once when the turn begins
    // and does not tick while it streams, so this still holds without a clock
    // of the wall's own.
    const before = [running("older", 100), running("newer", 200)];
    const order = cardsForTasks(before).cards.map((t) => t.key);
    expect(order).toEqual(["newer", "older"]);

    // The older task says something — a lot, enough to be the most recently
    // active row in the list by a mile. Its card does not move.
    const after = [
      running("older", 100, { last_active: 9_000_000 }),
      running("newer", 200, { last_active: 1 }),
    ];
    expect(cardsForTasks(after).cards.map((t) => t.key)).toEqual(order);
  });

  it("is one card per ROW: two sessions sharing a task number are two cards", () => {
    // The identity was the (project, number) pair until 2026-09-06, when a live
    // list showed two different sessions under one TASK-007 — the wall drew one
    // of them and the popup could open the other (Akshil: a card "says different
    // task on card but open different task in modal"). The row key is unique by
    // construction; see cardKey for why the handover it stops smoothing only ever
    // rebuilt a "Starting…" placeholder.
    const a = task({ key: "sess-a", task_id: "TASK-007", status: "archived", project: "/p" });
    const b = task({ key: "sess-b", task_id: "TASK-007", status: "done", project: "/p" });
    expect(cardKey(a)).not.toBe(cardKey(b));
    expect(cardsForTasks([a, b]).cards.map((t) => t.key)).toEqual(["sess-b", "sess-a"]);
    // The handover: the pending row and the settled row are two identities now,
    // and a server that listed both at once would draw both — the dedupe is a
    // guard against a same-key pair only.
    const pending = running("pending:e1", 100, { task_id: "TASK-097", session_id: "" });
    const settled = running("sess-9", 100, { task_id: "TASK-097" });
    expect(cardKey(pending)).not.toBe(cardKey(settled));
    expect(cardsForTasks([settled, settled]).cards.map((t) => t.key)).toEqual(["sess-9"]);
    // No number at all (a read-only state dir): still the row's own key.
    expect(cardKey({ key: "sess-3", task_id: "", project: "/a" })).toBe("sess-3");
  });

  it("keeps the server's order on a tie — a card must not move on a poll", () => {
    // Two runs in the same second is ordinary, and this view is re-rendered every
    // 20 seconds with a fresh array. Two cards trading places is two live
    // conversations swapping seats in front of the person reading one of them.
    const rows = [running("first", 200), running("second", 200), running("third", 200)];
    expect(cardsForTasks(rows).cards.map((t) => t.key)).toEqual([
      "first",
      "second",
      "third",
    ]);
  });

  it("sends a task with no clock to the end, never to 1970", () => {
    // No run in the window, `last_active` 0.0 for "never": the card prints an
    // em dash and belongs at the end of its lane, by decision rather than by
    // what 0 coerces to (sortRank's null bucket).
    const none = running("none", 0, { messages: [], last_active: 0 });
    const rows = [none, running("has", 100)];
    expect(cardsForTasks(rows).cards.map((t) => t.key)).toEqual(["has", "none"]);
    // Every card clockless: the wall keeps the server's listing order rather
    // than inventing one.
    const older = [running("a", 0, { messages: [], last_active: 0 }), running("b", 0, { messages: [], last_active: 0 })];
    expect(cardsForTasks(older).cards.map((t) => t.key)).toEqual(["a", "b"]);
  });

  it("draws a page of six and counts what is behind it", () => {
    // Six: exactly the two rows in view (Akshil, 2026-09-05: "6 cards loaded
    // instead of nine, and show 6 more cards when we click on show more").
    expect(CARD_PAGE).toBe(6);
    const rows = Array.from({ length: CARD_PAGE + 3 }, (_, i) =>
      running(`t${i}`, 1000 - i),
    );
    const set = cardsForTasks(rows);
    expect(set.cards).toHaveLength(CARD_PAGE);
    expect(set.hidden).toBe(3);
    // The page keeps the TOP of the order, not an arbitrary slice.
    expect(set.cards[0].key).toBe("t0");
    // Exactly at the page nothing is hidden, so no trailing card is drawn.
    expect(cardsForTasks(rows.slice(0, CARD_PAGE)).hidden).toBe(0);
    // A second page is the same call with twice the cap — what the view does
    // when "Show 9 more" is pressed.
    expect(cardsForTasks(rows, 2 * CARD_PAGE).hidden).toBe(0);
  });

  it("never mutates the list React is still holding", () => {
    const rows = [running("a", 100), running("b", 300)];
    const before = rows.map((t) => t.key);
    cardsForTasks(rows);
    expect(rows.map((t) => t.key)).toEqual(before);
  });
});

describe("the Cards view's frame", () => {
  it("is the fourth segment of the switcher, and the page renders it", () => {
    // Cards sits BEFORE the calendar, in the switcher and in TASK_VIEWS alike
    // (Akshil, 2026-09-03). The switcher maps DEFAULT_VIEW_TABS in order.
    expect(BASE_VIEWS.indexOf("cards")).toBeLessThan(BASE_VIEWS.indexOf("calendar"));
    // The four the page always had lead TASK_VIEWS and ARE the default row;
    // the three grouped lists (Time / Project / PR, 2026-10-16) follow.
    expect(TASK_VIEWS.slice(0, 4)).toEqual(["list", "board", "cards", "calendar"]);
    // List and Board only, by default (Akshil, 2026-10-16); the rest are a `+` away.
    expect(DEFAULT_VIEW_TABS).toEqual(["list", "board"]);
  });

  it("wears the List's archive glyphs, hovers both doors alike, fades in at the left, and names a folder that is gone", () => {
    expect(emptyPaneText(task({ status: "done" }), true)).toBe("Folder no longer exists");
    expect(emptyPaneText(task({ status: "upcoming" }), false)).toBe("Not started yet");
  });

  it("never promises 'Starting…' for a task that has already settled with no chat", () => {
    // P4R1-1: a scheduled entry whose child died before its first status line
    // records no `claude_session_id`, so nothing will ever be framed for its
    // card — and the tile spun on "Starting…" for a run that had ended a day
    // earlier. Only a run actually IN FLIGHT may make that promise.
    expect(emptyPaneText(task({ status: "blocked", failed: true }), false)).toBe(
      "The run failed before it started a chat",
    );
    expect(emptyPaneText(task({ status: "done", failed: false }), false)).toBe(
      "No chat was recorded for this run",
    );
    expect(emptyPaneText(task({ status: "archived", failed: false }), false)).toBe(
      "No chat was recorded for this run",
    );
    // ...and the two lanes where a session really is still on its way keep it.
    expect(emptyPaneText(task({ status: "in_progress" }), false)).toBe("Starting…");
    expect(emptyPaneText(task({ status: "needs_attention" }), false)).toBe("Starting…");
    expect(emptyPaneText(task({ status: "upcoming" }), false)).toBe("Not started yet");
    // The failed sentence wears the error colour; the merely-empty one does not,
    // and a missing folder still does whatever its lane says.
    expect(emptyPaneFailed(task({ status: "blocked", failed: true }), false)).toBe(true);
    expect(emptyPaneFailed(task({ status: "done", failed: false }), false)).toBe(false);
    expect(emptyPaneFailed(task({ status: "in_progress", failed: true }), false)).toBe(false);
    expect(emptyPaneFailed(task({ status: "upcoming", failed: true }), false)).toBe(false);
    expect(emptyPaneFailed(task({ status: "done", failed: false }), true)).toBe(true);
  });

  it("asks the ROW, not only the lane: a filed task whose message has not run has not started", () => {
    // L1. `tasks.py:_status` ranks `if filed: return "archived"` ABOVE
    // `_waiting`'s `upcoming`, so filing a task whose only message is next
    // Tuesday's pending entry takes it out of the lane the settled test keys
    // on — and the tile then said "No chat was recorded for this run" about a
    // message that has not been sent yet. Both the old and the new sentence
    // were wrong; this one is not.
    const pending = [msg({ state: "pending", turn: "", ran_at: 0 })];
    expect(emptyPaneText(task({ status: "archived", messages: pending }), false)).toBe(
      "Not started yet",
    );
    expect(emptyPaneText(task({ status: "done", messages: pending }), false)).toBe(
      "Not started yet",
    );
    expect(emptyPaneText(task({ status: "blocked", messages: pending }), false)).toBe(
      "Not started yet",
    );
    // The verdict still wins over the promise: a row that broke says so.
    expect(
      emptyPaneText(task({ status: "archived", failed: true, messages: pending }), false),
    ).toBe("The run failed before it started a chat");
    expect(
      emptyPaneFailed(task({ status: "archived", failed: true, messages: pending }), false),
    ).toBe(true);
    // ...and a missing folder still outranks everything.
    expect(emptyPaneText(task({ status: "archived", messages: pending }), true)).toBe(
      "Folder no longer exists",
    );
    // A settled row whose messages all RAN keeps the settled sentence — the
    // pending read must not swallow the case FIX-A was for.
    expect(emptyPaneText(task({ status: "archived" }), false)).toBe(
      "No chat was recorded for this run",
    );
    expect(emptyPaneText(task({ status: "archived", messages: [] }), false)).toBe(
      "No chat was recorded for this run",
    );
  });

  it("names the settled lanes, so a lane this bundle has never heard of is not called settled", () => {
    // L2. `statusColumn` floors every unknown status into "done", so the old
    // exclusion (`!== "in_progress" && !== "needs_attention"`) filed a future
    // server lane that MEANS in-flight into the settled bucket and told the
    // reader no chat was ever recorded for a run happening as they read it.
    // Unknown falls back to "Starting…" — optimistic, which is the safe way to
    // be wrong here, and what this card said before FIX-A.
    const unknown = { status: "resuming", failed: false } as unknown as Task;
    expect(emptyPaneText(unknown, false)).toBe("Starting…");
    expect(emptyPaneFailed(unknown, false)).toBe(false);
    const brokeUnknown = { status: "resuming", failed: true } as unknown as Task;
    expect(emptyPaneText(brokeUnknown, false)).toBe("Starting…");
    expect(emptyPaneFailed(brokeUnknown, false)).toBe(false);
    // ...but a missing folder is still a fact about the folder, whatever lane.
    expect(emptyPaneText(unknown, true)).toBe("Folder no longer exists");
    expect(emptyPaneFailed(unknown, true)).toBe(true);
  });

  it("filters by LANE: one Blocked tick brings the broken run and the parked one", () => {
    const blocked = task({ key: "s1", status: "blocked" });
    const parked = task({ key: "s2", status: "needs_attention" });
    const running = task({ key: "s3", status: "in_progress" });
    const byBlocked = { ...EMPTY_FILTERS, statuses: ["blocked" as const] };
    expect(filterTasks([blocked, parked, running], byBlocked).map((t) => t.key)).toEqual(["s1", "s2"]);
    const byParked = { ...EMPTY_FILTERS, statuses: ["needs_attention" as const] };
    expect(filterTasks([blocked, parked, running], byParked).map((t) => t.key)).toEqual(["s1", "s2"]);
  });

});

// ---- "and it runs again on Tuesday" ------------------------------------------

describe("ringFailed", () => {
  it("repaints SETTLED lanes only: a live row wears its status, not its history", () => {
    // TASK-017 (Akshil, 2026-09-11): blocked, then spoken to. The new turn made
    // it `in_progress` while `failed` stayed true off the last settled run, and
    // the red ring captioned "Blocked" sat in the In progress rank — under every
    // real Blocked row, looking mis-sorted. The rank was right; the ring lied.
    expect(ringFailed({ status: "in_progress", failed: true })).toBe(false);
    expect(ringFailed({ status: "upcoming", failed: true })).toBe(false);
    expect(ringFailed({ status: "needs_attention", failed: true })).toBe(false);
    expect(ringFailed({ status: "done", failed: true })).toBe(true);
    expect(ringFailed({ status: "blocked", failed: true })).toBe(true);
    expect(ringFailed({ status: "archived", failed: true })).toBe(true);
    expect(ringFailed({ status: "done", failed: false })).toBe(false);
  });
});

describe("nextRunChip", () => {
  const AHEAD = Math.floor(NOW / 1000) + 3600;

  it("says the run ahead on a settled task that has one", () => {
    // The recurring case: the last run finished (so the task sits in Done) and
    // the next occurrence is booked. Without this the row loses that fact.
    const t = task({ status: "done", next_run: AHEAD, next_run_entry: "e2" });
    const chip = nextRunChip(t, NOW)!;
    expect(chip.at).toBe(AHEAD);
    // The time alone — "in 1h", not "next in 1h" (Akshil, 2026-09-11): the
    // chip sits apart from the row's own stamp, and that is what says "next".
    expect(chip.text).toBe(relativeWhen(AHEAD, NOW));
    expect(chip.text).toBe("in 1h");
    // The exact instant is in the tooltip, like every other time on the page.
    expect(chip.title).toContain("Next run");
    // A one-off: nothing repeats, so the chip wears no repeat glyph.
    expect(chip.repeats).toBe(false);
  });

  it("says the run REPEATS when the server names an occurrence", () => {
    // The same words, plus the glyph (Akshil, 2026-09-11: "in 1h [repeat icon,
    // arrow circle]"). `next_run_repeats` is the server's, decided over every
    // pending entry before the tail is cut — the window may not hold the run.
    const t = task({
      status: "done",
      next_run: AHEAD,
      next_run_entry: "occ-2",
      next_run_repeats: true,
    });
    const chip = nextRunChip(t, NOW)!;
    expect(chip.text).toBe("in 1h");
    expect(chip.repeats).toBe(true);
    expect(chip.title).toContain("repeats");
  });

  it("reads the repeat off the window when an older server names none", () => {
    // Fallback for a server without `next_run_repeats`: the pending occurrence
    // in the window carries its template's id, and that is what makes it a
    // repeat. Same shape as nextRunAt's own window fallback.
    const t = task({
      status: "done",
      messages: [
        msg({ message_id: "MSG-002", state: "pending", at: AHEAD, entry_id: "occ-2", template_id: "tpl" }),
        msg({ message_id: "MSG-001" }),
      ],
    });
    expect(nextRunChip(t, NOW)?.repeats).toBe(true);
    const once = task({
      status: "done",
      messages: [
        msg({ message_id: "MSG-002", state: "pending", at: AHEAD, entry_id: "e2" }),
        msg({ message_id: "MSG-001" }),
      ],
    });
    expect(nextRunChip(once, NOW)?.repeats).toBe(false);
  });

  it("says the WORD on a Blocked row, where the lane cannot (Akshil, 2026-09-11)", () => {
    // A pending message has no verdict, so a blocked task with a retry booked
    // stays Blocked — and the chip is where the row says the retry exists.
    const t = task({ status: FAILED, next_run: AHEAD, next_run_entry: "e2" });
    const chip = nextRunChip(t, NOW)!;
    expect(chip.text).toBe("scheduled in 1h");
    expect(chip.title).toContain("Stays Blocked until this runs");
    expect(chip.title).toContain(messageStamp(AHEAD));
    // The row's own time is still the last run — the rank did not move.
    expect(taskWhen(t, NOW).kind).toBe("last");
    // The same sentence rides the title mark, which is what the row now draws.
    expect(scheduledMark(t, NOW)?.title).toContain("stays Blocked until this runs");
  });

  it("says nothing on an Upcoming row, whose own time is already that run", () => {
    // taskWhen reads LANE_SORTS: Upcoming is ordered and stamped by the run
    // ahead, so a chip there would print the number beside it twice.
    const t = upcoming([AHEAD]);
    expect(taskWhen(t, NOW).kind).toBe("next");
    expect(nextRunChip(t, NOW)).toBe(null);
  });

  it("says nothing when there is no run ahead at all", () => {
    expect(nextRunChip(task({ status: "done" }), NOW)).toBe(null);
  });

  it("says nothing about a run whose time has already passed", () => {
    // An overdue pending is not news about what happens NEXT; it is the work
    // the Upcoming lane already surfaces.
    const t = task({
      status: "done",
      next_run: Math.floor(NOW / 1000) - 60,
      next_run_entry: "e2",
    });
    expect(nextRunChip(t, NOW)).toBe(null);
  });
});

// ---- what is happening right now ---------------------------------------------
// The calendar has no In Progress lane, so its chips ask this instead.

describe("isMessageRunning", () => {
  it("says yes to a send in flight and to a turn still working", () => {
    expect(isMessageRunning(msg({ state: "sending" }))).toBe(true);
    // "" is what the server writes while a turn is in flight (_entry_turn).
    expect(isMessageRunning(msg({ state: "sent", turn: "" }))).toBe(true);
  });

  it("says no to a turn that ended, and to one nobody can report on", () => {
    expect(isMessageRunning(msg({ state: "sent", turn: "done" }))).toBe(false);
    // The watcher stopped being able to tell. Reporting that as running is the
    // frozen-progress-bar lie.
    expect(isMessageRunning(msg({ state: "sent", turn: "unknown" }))).toBe(false);
    expect(isMessageRunning(msg({ state: "idle" as TaskMessage["state"] }))).toBe(false);
  });

  it("says no to a message that never went out", () => {
    for (const state of ["pending", "cancelled", "skipped", "error"] as const) {
      expect(isMessageRunning(msg({ state }))).toBe(false);
    }
  });
});

describe("isRunningNow", () => {
  it("reads a live session's NEWEST message as the turn that is live", () => {
    const t = task({ live: true, status: "in_progress" }, 3);
    expect(isRunningNow(t, t.messages[0])).toBe(true);
    // The older ones are not: their turns ended when the next prompt arrived.
    expect(isRunningNow(t, t.messages[1])).toBe(false);
  });

  it("still reads a message that says so itself, in a session that is not live", () => {
    const running = msg({ message_id: "MSG-009", state: "sending" });
    const t = task({ live: false, messages: [msg({ message_id: "MSG-010" }), running] });
    expect(isRunningNow(t, running)).toBe(true);
    expect(isRunningNow(t, t.messages[0])).toBe(false);
  });

  it("says no on a quiet task", () => {
    const t = task({ live: false }, 2);
    expect(isRunningNow(t, t.messages[0])).toBe(false);
  });

  // BUGBOT: `sent` + a turn already rewritten to `idle` reads as not-running
  // by state/turn alone, but `busy_sessions` can still be holding the task
  // `in_progress` on the server (a scheduled send it has not heard back from
  // yet) — the same task.status List and Board read. The chip has to agree
  // with that server verdict rather than re-deriving liveness from `state`
  // and `turn` on its own, or it goes stale while the other two views spin.
  it("agrees with the server: task filed in_progress ⇒ its newest sent-but-idle message is running", () => {
    const idle = msg({ message_id: "MSG-001", state: "sent", turn: "idle" });
    const t = task({ status: "in_progress", live: false, messages: [idle] });
    expect(isRunningNow(t, idle)).toBe(true);
  });

  it("does not read a done task's sent-but-idle message as running", () => {
    const idle = msg({ message_id: "MSG-001", state: "sent", turn: "idle" });
    const t = task({ status: "done", live: false, messages: [idle] });
    expect(isRunningNow(t, idle)).toBe(false);
  });

  // bugbot, PR #969: `taskColumn(task) !== "in_progress"` only borrowed the
  // server's verdict for one of the two in-flight columns. needs_attention is
  // a run parked on a card — every bit as live — and a waiting task's
  // sent-but-idle message must read as running too, or the calendar drops the
  // shimmer and offers Archive on a run still going.
  it("agrees with the server on needs_attention too, not just in_progress", () => {
    const idle = msg({ message_id: "MSG-001", state: "sent", turn: "idle" });
    const t = task({ status: "needs_attention", live: false, messages: [idle] });
    expect(isRunningNow(t, idle)).toBe(true);
  });

  // BUGBOT, 2026-08-18: "the newest row" was doing the work of "the active
  // message", and on a RECURRING task those are routinely different rows. `at`
  // is when a message is DUE, so `messages[0]` on a task that runs daily is
  // tomorrow's `pending` occurrence — which has never run and cannot be what the
  // task is doing now. The shimmer went to tomorrow's chip while this afternoon's
  // real run wore nothing.
  it("never calls a future promise the work in flight", () => {
    const TODAY = Math.floor(Date.parse("2026-08-16T09:00:00") / 1000);
    const TOMORROW = Math.floor(Date.parse("2026-08-17T09:00:00") / 1000);
    // What the server sends for a daily rule mid-run: tomorrow's occurrence is
    // the newest row, today's is the one being worked on.
    const promise = msg({ message_id: "MSG-002", at: TOMORROW, ran_at: 0, state: "pending" });
    const today = msg({
      message_id: "MSG-001", at: TODAY, ran_at: TODAY, state: "sent", turn: "idle",
    });
    const t = task({ status: "in_progress", live: false, messages: [promise, today] });

    expect(isRunningNow(t, promise)).toBe(false);
    expect(isRunningNow(t, today)).toBe(true);
    expect(activeMessage(t)?.message_id).toBe("MSG-001");
  });

  it("picks the newest STARTED message, and knows which states those are", () => {
    // Only a message the scheduler has actually spent can be the active one.
    for (const state of ["sending", "sent", "error"] as const) {
      expect(hasStarted(msg({ state }))).toBe(true);
    }
    for (const state of ["pending", "missed", "cancelled", "skipped"] as const) {
      expect(hasStarted(msg({ state }))).toBe(false);
    }
    const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
    const older = msg({ message_id: "MSG-001", at: at("2026-08-16T05:00:00"), state: "sent" });
    const newer = msg({ message_id: "MSG-002", at: at("2026-08-16T14:00:00"), state: "sent" });
    const skipped = msg({
      message_id: "MSG-003", at: at("2026-08-16T20:00:00"), state: "skipped",
    });
    expect(activeMessage(task({ messages: [skipped, newer, older] }))?.message_id)
      .toBe("MSG-002");
    // A task that has only ever been scheduled has no active message at all, and
    // therefore nothing for the task's own verdict to land on.
    const never = task({ status: "in_progress", messages: [msg({ state: "pending" })] });
    expect(activeMessage(never)).toBe(null);
    expect(isRunningNow(never, never.messages[0])).toBe(false);
  });
});

// ---- and what a calendar CHIP asks ---------------------------------------------
// A chip is not a message: it is one task on one DAY, anchored at that day's
// earliest message with the rest nested inside it (schedule-lib.taskChips). Two
// questions therefore go wrong when the chip asks about its anchor alone, and the
// second is the one bugbot caught.

describe("isRunningIn", () => {
  const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  // A daily task, mid-afternoon: this morning's run finished, the 14:00 run is in
  // flight, and tomorrow's occurrence is already on the books as the newest row.
  const morning = msg({
    message_id: "MSG-001", at: at("2026-08-16T05:00:00"),
    ran_at: at("2026-08-16T05:00:00"), state: "sent", turn: "done",
  });
  const afternoon = msg({
    message_id: "MSG-002", at: at("2026-08-16T14:00:00"),
    ran_at: at("2026-08-16T14:00:00"), state: "sent", turn: "idle",
  });
  const tomorrow = msg({
    message_id: "MSG-003", at: at("2026-08-17T05:00:00"), ran_at: 0, state: "pending",
  });
  const daily = task({
    status: "in_progress", live: false, messages: [tomorrow, afternoon, morning],
  });

  it("shimmers today's chip and leaves tomorrow's alone", () => {
    // Today's chip holds both of today's messages and is ANCHORED on the finished
    // 05:00 one — asking the anchor would say no.
    expect(isRunningIn(daily, [morning, afternoon])).toBe(true);
    expect(isRunningNow(daily, morning)).toBe(false);
    // And tomorrow's chip is a promise, on a task that happens to be running.
    expect(isRunningIn(daily, [tomorrow])).toBe(false);
  });

  it("says no when nothing under the chip is the active run", () => {
    const settled = task({ status: "done", messages: [tomorrow, afternoon, morning] });
    expect(isRunningIn(settled, [morning, afternoon])).toBe(false);
    expect(isRunningIn(daily, [])).toBe(false);
  });

});

// ---- the popover header's pill --------------------------------------------------
// Akshil, 2026-08-19 / 2026-08-20: a one-off's pill is its task; a REPEATING
// task's pill is the clicked DAY, rolled up — In Progress while that day works,
// Upcoming while it is ahead or still owes runs, and its own outcome (any
// failure -> Failed, else Done) once it is finished. And never dashed: solid in
// every state, because the pill is a word about status, not a drawing of a day.
describe("dayPill", () => {
  const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const day = new Date("2026-08-15T00:00:00");
  const ran = (iso: string, over: Partial<TaskMessage> = {}) =>
    msg({
      message_id: `MSG-${iso}`, at: at(iso), ran_at: at(iso),
      state: "sent", turn: "done", ...over,
    });
  const promise = (iso: string) =>
    msg({ message_id: `GHOST-${iso}`, at: at(iso), ran_at: 0, state: "pending" });

  it("a day that is OVER and went clean is Done", () => {
    const out = dayPill(
      [ran("2026-08-15T09:00:00"), ran("2026-08-15T23:00:00")],
      day,
      new Date("2026-08-17T08:00:00"),
      false,
    );
    expect(out).toMatchObject({ label: "Done", column: "done", failed: false });
  });

  it("one broken run makes the whole past day Failed, wherever it sits", () => {
    // Buried under clean runs on either side: a failure is the thing you have
    // to see, and green siblings must not hide it.
    const rows = [
      ran("2026-08-15T09:00:00"),
      ran("2026-08-15T14:00:00", { state: "error" }),
      ran("2026-08-15T20:00:00"),
    ];
    const now = new Date("2026-08-17T08:00:00");
    expect(dayPill(rows, day, now, false).label).toBe("Blocked");
    // Order of the hand-over must not matter — this is a rollup, not a "newest".
    expect(dayPill([...rows].reverse(), day, now, false).label).toBe("Blocked");
  });

  it("a day still AHEAD is Upcoming, whatever it holds", () => {
    const now = new Date("2026-08-13T12:00:00");
    expect(dayPill([promise("2026-08-15T09:00:00")], day, now, false).label).toBe("Upcoming");
    expect(dayPill([], day, now, false).label).toBe("Upcoming");
  });

  it("a run in flight beats every rollup", () => {
    const now = new Date("2026-08-15T10:30:00");
    const rows = [ran("2026-08-15T09:00:00", { state: "error" })];
    // via the caller's isRunningIn reading of THIS day...
    expect(dayPill(rows, day, now, true).label).toBe("In Progress");
    // ...and via a row that is mid-send on its own account.
    const sending = msg({
      message_id: "M9", at: at("2026-08-15T10:00:00"), state: "sending",
    });
    expect(dayPill([...rows, sending], day, now, false).label).toBe("In Progress");
  });

  it("TODAY mid-day is Upcoming — some runs done, more still owed", () => {
    // THE BUG, from the other side (Akshil, 2026-08-20): this used to read the
    // NEWEST row, which on today is tonight's promise, so a day whose runs had
    // already happened still said Upcoming. It says Upcoming here for the right
    // reason — the day is not finished — and stops the moment the last slot is
    // behind us (the case below).
    const rows = [
      ran("2026-08-15T09:00:00"),
      ran("2026-08-15T10:00:00"),
      promise("2026-08-15T11:00:00"),
      promise("2026-08-15T23:00:00"),
    ];
    expect(dayPill(rows, day, new Date("2026-08-15T10:30:00"), false).label).toBe("Upcoming");
  });

  it("TODAY after its last slot settles into the day's outcome", () => {
    const clean = [ran("2026-08-15T09:00:00"), ran("2026-08-15T23:00:00")];
    expect(dayPill(clean, day, new Date("2026-08-15T23:30:00"), false).label).toBe("Done");
    const broke = [ran("2026-08-15T09:00:00", { state: "error" }), ran("2026-08-15T23:00:00")];
    expect(dayPill(broke, day, new Date("2026-08-15T23:30:00"), false).label).toBe("Blocked");
  });

  it("a past day whose slots never ran is Archive, never Upcoming", () => {
    // Past ghosts (`missed` + template_id) are the rows a closed app leaves
    // behind. They are not outcomes, so neither rollup arm claims them — and
    // calling the day Upcoming afterwards is the original bug in a new hat.
    const skipped = msg({
      message_id: "GHOST-2026-08-15T09:00:00", at: at("2026-08-15T09:00:00"),
      ran_at: 0, state: "missed", template_id: "ENT-1",
    });
    expect(dayPill([skipped], day, new Date("2026-08-17T08:00:00"), false).label).toBe("Archive");
  });

  it("is solid in every state — a status is a word, not a drawing of a day", () => {
    const now = new Date("2026-08-17T08:00:00");
    for (const p of [
      dayPill([promise("2026-08-15T09:00:00")], day, new Date("2026-08-13T00:00:00"), false),
      dayPill([ran("2026-08-15T09:00:00", { state: "error" })], day, now, false),
      dayPill([ran("2026-08-15T09:00:00")], day, now, true),
    ]) {
      expect(p.projected).toBe(false);
    }
  });
});

describe("popoverPill", () => {
  const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const day = new Date("2026-08-15T00:00:00");
  const later = new Date("2026-08-17T08:00:00");
  const done = msg({
    message_id: "MSG-001", at: at("2026-08-15T09:00:00"),
    ran_at: at("2026-08-15T09:00:00"), state: "sent", turn: "done",
  });
  const broke = msg({
    message_id: "MSG-002", at: at("2026-08-15T14:00:00"),
    ran_at: at("2026-08-15T14:00:00"), state: "error", turn: "done",
  });

  it("a ONE-OFF keeps saying what the List's row and the Board's card say", () => {
    const t = task({ status: "done", failed: false });
    expect(popoverPill(t, false, false, t.messages, day, later)).toMatchObject({
      label: "Done", column: "done",
    });
    // failed folds into the column, exactly as StatusIcon reads it...
    const f = task({ status: "done", failed: true });
    expect(popoverPill(f, false, false, f.messages, day, later).label).toBe("Blocked");
    // ...but a LIVE one-off wears its status, not its history (ringFailed): the
    // failed flag is the last settled run, and this one is running again.
    const again = task({ status: "in_progress", failed: true });
    expect(popoverPill(again, false, false, again.messages, day, later).label)
      .toBe("In Progress");
    // ...and the day's contents cannot move a one-off's word: it IS its task.
    expect(popoverPill(t, false, false, [broke], day, later).label).toBe("Done");
  });

  it("a REPEATING task hands the whole question to dayPill", () => {
    // The rule's task-level column is upcoming — the next run always is — which
    // is exactly why the task-level word was useless on a grid about days.
    const rule = task({ status: "upcoming", messages: [done, broke] });
    expect(popoverPill(rule, true, false, [done, broke], day, later)).toEqual(
      dayPill([done, broke], day, later, false),
    );
    expect(popoverPill(rule, true, false, [done, broke], day, later).label).toBe("Blocked");
    expect(popoverPill(rule, true, true, [done], day, later).label).toBe("In Progress");
  });

});

describe("the file mark after a task's title", () => {
  it("names the file only when the target is not the folder", () => {
    // routers/tasks.py `_place` falls back to the project folder when a task
    // has no file, so target-equals-project IS the test for "about a folder".
    expect(taskFile(task({ target: "/p/one.py", project: "/p" }))).toBe("/p/one.py");
    expect(taskFile(task({ target: "/p", project: "/p" }))).toBe("");
    expect(taskFile(task({ target: "", project: "/p" }))).toBe("");
  });

  it("does not grow a mark over a trailing slash", () => {
    // A folder target arrives spelled either way; "/p/" and "/p" are one place.
    expect(taskFile(task({ target: "/p/", project: "/p" }))).toBe("");
    expect(taskFile(task({ target: "/p", project: "/p/" }))).toBe("");
  });

});

describe("the schedule mark on a List row", () => {
  const AHEAD = Math.floor(NOW / 1000) + 3600;

  // Third answer in a day (Akshil, 2026-09-11). A clock after the title, then
  // hidden, then removed for a chip beside the time — and back, because "we
  // don't need to show time 2 times on the right side": the glyph says a run is
  // booked and the tooltip says when; the row's one time column stays the row's.
  it("is ONE glyph: circle arrows for a repeat, a clock for a one-off", () => {
    const once = task({ status: "done", next_run: AHEAD, next_run_entry: "e2" });
    const mark = scheduledMark(once, NOW)!;
    expect(mark.at).toBe(AHEAD);
    expect(mark.repeats).toBe(false);
    expect(mark.title).toBe(`Scheduled · next run ${messageStamp(AHEAD)}`);
    expect(mark.label).toBe(`Scheduled, next run ${messageStamp(AHEAD)}`);
    const again = task({ status: "done", next_run: AHEAD, next_run_entry: "occ", next_run_repeats: true });
    expect(scheduledMark(again, NOW)).toMatchObject({ repeats: true });
    expect(scheduledMark(again, NOW)?.title).toBe(`Repeats · next run ${messageStamp(AHEAD)}`);
  });

  it("says nothing about a task with no run ahead, or one already due", () => {
    expect(scheduledMark(task({ status: "done" }), NOW)).toBe(null);
    const past = task({
      status: "done",
      next_run: Math.floor(NOW / 1000) - 60,
      next_run_entry: "e2",
    });
    expect(scheduledMark(past, NOW)).toBe(null);
  });

  it("on a Blocked row, says the lane's rule in the tooltip", () => {
    // Stays Blocked — a pending message has no verdict — and the mark is where
    // the row says a retry is booked (Akshil, 2026-09-11).
    const t = task({ status: FAILED, next_run: AHEAD, next_run_entry: "e2" });
    expect(scheduledMark(t, NOW)?.title).toBe(
      `Scheduled · stays Blocked until this runs · ${messageStamp(AHEAD)}`,
    );
    expect(scheduledMark(t, NOW)?.label).not.toContain("·");
  });

});

describe("mergeTaskChanges", () => {
  const row = (key: string, last_active: number): Task =>
    ({ key, last_active, status: "done", messages: [] }) as unknown as Task;

  it("upserts by key, drops gone, and keeps last_active descending", () => {
    const shown = [row("a", 30), row("b", 20), row("c", 10)];
    const merged = mergeTaskChanges(shown, [row("c", 40), row("d", 25)], ["b"]);
    expect(merged.map((t) => t.key)).toEqual(["c", "a", "d"]);
    expect(merged.find((t) => t.key === "c")?.last_active).toBe(40);
  });

  it("is a no-op for an empty answer and does not mutate its input", () => {
    const shown = [row("a", 2), row("b", 1)];
    const merged = mergeTaskChanges(shown, [], []);
    expect(merged.map((t) => t.key)).toEqual(["a", "b"]);
    expect(merged).not.toBe(shown);
  });

  it("a key both upserted and gone is gone", () => {
    expect(mergeTaskChanges([row("a", 1)], [row("a", 5)], ["a"])).toEqual([]);
  });
});

// ---- the dispatched row keeps its place (project queue) ----------------------
// One task, two names: `pending:<entry>` while it waits in a folder's line and
// its session id from the beat it runs. The rule that makes the two one row is
// `taskIdentity`, spent on a list through `taskListKeys` and on the fold through
// `mergeTaskChanges`'s `queueOn` — and it is the flag's, whole: with the queue
// off, keys are `task.key` and the merge is the merge above, unchanged.

describe("the identity a dispatched row keeps", () => {
  const task = (over: Partial<Task>): Task =>
    ({
      key: "",
      task_id: "",
      session_id: "",
      last_active: 0,
      status: "done",
      messages: [],
      ...over,
    }) as unknown as Task;

  const pending = task({
    key: "pending:e4",
    task_id: "TASK-052",
    status: "queued",
    last_active: 30,
  });
  const started = task({
    key: "sess-4",
    task_id: "TASK-052",
    session_id: "sess-4",
    status: "in_progress",
    last_active: 35,
  });

  it("is the number when there is one, and the key when there is not", () => {
    expect(taskIdentity(pending)).toBe("TASK-052");
    expect(taskIdentity(started)).toBe("TASK-052");
    expect(taskIdentity(task({ key: "sess-9" }))).toBe("sess-9");
    // A draft carries a number too and is still keyed on its own key: it is not
    // a conversation and never becomes one in place.
    expect(taskIdentity(task({ key: "draft:d1", task_id: "TASK-052", kind: "draft" })))
      .toBe("draft:d1");
  });

  it("keys a waiting row and the run it becomes the same, flag on", () => {
    const before = taskListKeys([pending, task({ key: "other" })], true);
    const after = taskListKeys([started, task({ key: "other" })], true);
    expect(before[0]).toBe("TASK-052");
    expect(after[0]).toBe(before[0]);
  });

  it("keys every row on `task.key` with the flag off", () => {
    expect(taskListKeys([pending, started, task({ key: "other" })], false))
      .toEqual(["pending:e4", "sess-4", "other"]);
  });

  it("never spends one number on two rows", () => {
    // A draft and a session sharing a number: the draft is out of the rule, so
    // the session takes it and the draft keeps its key.
    const draft = task({ key: "draft:d1", task_id: "TASK-052", kind: "draft" });
    expect(taskListKeys([draft, started], true)).toEqual(["draft:d1", "TASK-052"]);
    // Two SESSIONS sharing a respent number (tasks-lib.cardKey's incident):
    // nobody spends it, because "the first one" is a fact about the sort and a
    // winner that moves when the list re-sorts would remount both rows.
    const twin = task({ key: "sess-7", task_id: "TASK-052", session_id: "sess-7" });
    expect(taskListKeys([started, twin], true)).toEqual(["sess-4", "sess-7"]);
    expect(taskListKeys([twin, started], true)).toEqual(["sess-7", "sess-4"]);
    // A pending row still on screen beside the session it became: the session
    // has the number, the pending row falls back — one row keeps its node.
    expect(taskListKeys([pending, started], true)).toEqual(["pending:e4", "TASK-052"]);
    // A number that is also some row's own key is nobody's.
    const named = task({ key: "TASK-052" });
    expect(taskListKeys([named, started], true)).toEqual(["TASK-052", "sess-4"]);
  });

  it("keeps a row without a number on its own key", () => {
    const bare = task({ key: "sess-1", session_id: "sess-1" });
    expect(taskListKeys([bare, pending], true)).toEqual(["sess-1", "TASK-052"]);
  });

  it("hands back one key per row, always distinct", () => {
    const dupe = task({ key: "same" });
    const keys = taskListKeys([dupe, dupe, dupe], true);
    expect(keys.length).toBe(3);
    expect(new Set(keys).size).toBe(3);
  });

  it("swaps the waiting row for its run in one pass — one row, running", () => {
    const shown = [pending, task({ key: "other", last_active: 20 })];
    const merged = mergeTaskChanges(shown, [started], ["pending:e4"], true);
    expect(merged.map((t) => t.key)).toEqual(["sess-4", "other"]);
    expect(merged[0].status).toBe("in_progress");
    // And the key the list draws it under has not moved.
    expect(taskListKeys(shown, true)[0]).toBe(taskListKeys(merged, true)[0]);
  });

  it("replaces rather than appends when the payload forgets the gone key", () => {
    const merged = mergeTaskChanges([pending], [started], [], true);
    expect(merged.map((t) => t.key)).toEqual(["sess-4"]);
  });

  it("holds a dispatched waiting row until its run lands, flag on", () => {
    const merged = mergeTaskChanges([pending], [], ["pending:e4"], true);
    expect(merged.map((t) => t.key)).toEqual(["pending:e4"]);
    // Painted as what it has become — never a hole, never a stale "in line".
    expect(merged[0].status).toBe("in_progress");
    // …and the row it was waiting for takes its place on the next fold.
    expect(mergeTaskChanges(merged, [started], [], true).map((t) => t.key))
      .toEqual(["sess-4"]);
  });

  it("holds nothing with the flag off — the old merge, exactly", () => {
    expect(mergeTaskChanges([pending], [], ["pending:e4"])).toEqual([]);
    expect(mergeTaskChanges([pending], [started], [], false).map((t) => t.key))
      .toEqual(["sess-4", "pending:e4"]);
  });

  it("holds only a waiting row that carries a number and was not settled", () => {
    const numberless = task({ key: "pending:e9", status: "queued" });
    expect(mergeTaskChanges([numberless], [], ["pending:e9"], true)).toEqual([]);
    const settled = task({ key: "pending:e8", task_id: "TASK-060", status: "archived" });
    expect(mergeTaskChanges([settled], [], ["pending:e8"], true)).toEqual([]);
    // A session row told it is gone is gone: only a `pending:` key is ever held.
    expect(mergeTaskChanges([started], [], ["sess-4"], true)).toEqual([]);
  });

  it("never evicts a twin that merely shares a respent number", () => {
    const twin = task({
      key: "sess-7", task_id: "TASK-052", session_id: "sess-7", last_active: 10,
    });
    const merged = mergeTaskChanges([twin], [started], [], true);
    expect(merged.map((t) => t.key)).toEqual(["sess-4", "sess-7"]);
  });
});

// ---- the notification a waiting run earns ------------------------------------

describe("attentionRows", () => {
  it("draws one row per waiting task and none for anything else", () => {
    // Akshil, 2026-09-03: "when the task was blocked I did not see any
    // notifications in there". The filter is `taskColumn`, not a bare
    // `status === "needs_attention"`, so a status this bundle does not know
    // lands in Done and is correctly not news (statusColumn's floor).
    const rows = attentionRows([
      task({ key: "a", task_id: "TASK-097", title: "Pull the news",
             status: "needs_attention" }),
      task({ key: "b", status: "in_progress" }),
      task({ key: "c", status: "blocked" }),
      task({ key: "d", status: "done", unread: 3 }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].key).toBe("a");
    expect(rows[0].taskId).toBe("TASK-097");
    expect(rows[0].title).toBe("Pull the news");
  });

  it("keeps the poll's own order — the server already sorted it", () => {
    // `/api/tasks` sorts by `last_active` descending, and a waiting run's clock
    // stopped when it asked, so that IS "asked most recently first". Re-sorting
    // on a key the pulse row does not carry would be inventing a fact.
    const rows = attentionRows([
      task({ key: "newest", status: "needs_attention", last_active: 300 }),
      task({ key: "oldest", status: "needs_attention", last_active: 100 }),
      task({ key: "middle", status: "needs_attention", last_active: 200 }),
    ]);
    expect(rows.map((r) => r.key)).toEqual(["newest", "oldest", "middle"]);
  });

  it("opens the thread, and falls back to the folder before it gives up", () => {
    // `taskHref` is null until the run reports a session id, and a run parked on
    // a question inside that window is exactly the one somebody has to reach —
    // so the folder with the Claude pane on it is a better answer than an inert
    // row (the task popover's footer makes the same fallback).
    const withSession = attentionRows([
      task({ key: "s", status: "needs_attention", session_id: "sess-9",
             target: "/Users/me/proj", project: "/Users/me/proj" }),
    ]);
    expect(withSession[0].href)
      .toBe("/explorer/view/Users/me/proj?_side=claude&session_id=sess-9");

    const noSession = attentionRows([
      task({ key: "n", status: "needs_attention", session_id: "",
             target: "/Users/me/proj", project: "/Users/me/proj" }),
    ]);
    expect(noSession[0].href)
      .toBe("/explorer/view/Users/me/proj?_side=claude&session_id=");

    // Nowhere at all: the news is still true, so the row still gets a door —
    // the Tasks page itself, which is always a valid destination for "a task
    // needs you" even when this particular task names no folder.
    const nowhere = attentionRows([
      task({ key: "x", status: "needs_attention", session_id: "", target: "",
             project: "" }),
    ]);
    expect(nowhere[0].href).toBe("/tasks");
  });

  // CHANGE 1 (SPEC: "every notification imo should have a top row/section
  // for the 'emitting page' context") — the row-level counterpart to
  // `Job.origin`, reusing `labelForSource` (notifications.ts) rather than a
  // second labeller.
  it("names who raised the row, from the task's own target/project", () => {
    // ADDITION 1 (live testing, 2026-09-17): `project` now wins over `target`
    // (see the "index" caption bug tests below), so this needs `project`
    // explicitly cleared to exercise the target-only path — `task()`'s own
    // default `project` would otherwise win and mask what this case tests.
    const withTarget = attentionRows([
      task({ key: "s", status: "needs_attention", target: "/Users/me/my-project", project: "" }),
    ]);
    expect(withTarget[0].origin).toBe("my-project");

    const projectOnly = attentionRows([
      task({ key: "p", status: "needs_attention", target: "", project: "/Users/me/other-project" }),
    ]);
    expect(projectOnly[0].origin).toBe("other-project");

    const neither = attentionRows([
      task({ key: "n", status: "needs_attention", target: "", project: "" }),
    ]);
    expect(neither[0].origin).toBe("");
  });

  // ADDITION 1 (live testing, 2026-09-17): a Claude-template task made from
  // inside an app targets that app's ENTRY PAGE (folderHref's own documented
  // convention, schedule-lib.ts) — e.g. ".../Transcripto/index.html" — while
  // `project` names the app folder itself. `origin` used to read
  // `target || project`, so it named the entry page first and produced the
  // literal caption "index" for a real task ("Transcripto YouTube
  // transcriber finished" / "index"). `project` must win here, exactly as it
  // already does in `folderHref`.
  it("names the row from the app folder (project), not its entry page (target) — the 'index' caption bug", () => {
    const rows = attentionRows([
      task({
        key: "t",
        status: "needs_attention",
        title: "Transcripto YouTube transcriber finished",
        target: "/Users/me/Apps/Transcripto/index.html",
        project: "/Users/me/Apps/Transcripto",
      }),
    ]);
    expect(rows[0].origin).toBe("Transcripto");
  });

  // The general case `labelForSource` now covers: even with NO project at
  // all, a bare entry-page target should not caption as the uninformative
  // "index" — it should walk up to the folder that actually varies.
  it("falls back to the containing folder when only an entry-page target is available", () => {
    const rows = attentionRows([
      task({
        key: "t2",
        status: "needs_attention",
        target: "/Users/me/Apps/Transcripto/index.html",
        project: "",
      }),
    ]);
    expect(rows[0].origin).toBe("Transcripto");
  });
});

describe("provisionalTasks", () => {
  const row = (over: Partial<TaskPulseTask> = {}): TaskPulseTask => ({
    key: "sess-1",
    status: "in_progress",
    unread: 2,
    last_active: 1_700_000_000,
    happened_at: 1_699_999_000,
    project: "/Users/me/proj",
    task_id: "TASK-002",
    title: "Pull today's news",
    target: "/Users/me/proj/news.py",
    session_id: "sess-1",
    next_run: 0,
    next_run_entry: "",
    ...over,
  });

  it("carries every pulse field through untouched", () => {
    // The point of the seed: these ten fields are what a row DRAWS — its link,
    // its ring, its chip, its title, its time — so a provisional row and the
    // listing row that replaces it say the same things about all of them.
    const [t] = provisionalTasks([row()]);
    expect(t.key).toBe("sess-1");
    expect(t.task_id).toBe("TASK-002");
    expect(t.project).toBe("/Users/me/proj");
    expect(t.target).toBe("/Users/me/proj/news.py");
    expect(t.session_id).toBe("sess-1");
    expect(t.title).toBe("Pull today's news");
    expect(t.status).toBe("in_progress");
    expect(t.unread).toBe(2);
    expect(t.last_active).toBe(1_700_000_000);
    expect(t.happened_at).toBe(1_699_999_000);
  });

  it("carries the task's face too, and null (not undefined) when the pulse has none", () => {
    // The glyph (task-icons) is drawn off `icon_slot`; a provisional row
    // without it wore the plain ring until the listing landed, so the one
    // mark on the row that changed on open was the icon.
    expect(provisionalTasks([row({ icon_slot: 42 })])[0].icon_slot).toBe(42);
    expect(provisionalTasks([row()])[0].icon_slot).toBeNull();
  });

  it("fills everything pulse does not carry with a neutral default", () => {
    // NEUTRAL, not plausible: a guessed `live` or `failed` would put a shimmer
    // or a red ring on a row this client knows nothing about, and every one of
    // these is replaced whole when /api/tasks lands.
    const [t] = provisionalTasks([row()]);
    expect(t.messages).toEqual([]);
    expect(t.message_count).toBe(0);
    expect(t.live).toBe(false);
    expect(t.failed).toBe(false);
    expect(t.attention).toBeNull();
    expect(t.description).toBe("");
    expect(t.title_source).toBe("message");
    expect(t.blocked_reason).toBe("");
    expect(t.next_run_entry).toBe("");
    expect(nextRunAt(t)).toBeNull();
    expect(t.started).toBe(0);
  });

  it("carries the next run, so an Upcoming card sorts where the real one will", () => {
    // The Board's Upcoming lane orders by next run (LANE_SORTS); a default of
    // 0 sent every provisional card to the bottom and then moved it when the
    // listing landed — the one reorder the seed was meant to avoid.
    // Time AND entry: nextRunAt names the run only when both are there.
    const [t] = provisionalTasks([row({ next_run: 1_700_100_000, next_run_entry: "e-9" })]);
    expect(t.next_run).toBe(1_700_100_000);
    expect(t.next_run_entry).toBe("e-9");
    expect(nextRunAt(t)).toBe(1_700_100_000);
    // And whether it repeats, so the chip's glyph is right on the first paint.
    const [r] = provisionalTasks([
      row({ next_run: 1_700_100_000, next_run_entry: "occ-9", next_run_repeats: true }),
    ]);
    expect(r.next_run_repeats).toBe(true);
    expect(nextRunRepeats(r)).toBe(true);
  });

  it("marks the row provisional, and is not expandable", () => {
    // The flag is the whole contract with the views: the count cell and the
    // caret read it and draw placeholders rather than printing `message_count`
    // as if it were a count (ScheduleTaskViews).
    const [t] = provisionalTasks([row()]);
    expect(t.provisional).toBe(true);
    expect(isExpandable(t)).toBe(false);
  });

  it("keeps pulse's unread on the ring: taskUnread does not read the empty window as read", () => {
    // `message_count` 0 with no messages is how a fully read empty thread ALSO
    // looks, and the exact-thread arm of taskUnread would answer 0 — a hollow
    // ring on a task the server says has two unread, for the whole wait the seed
    // covers (Bugbot on #1079). A provisional row hands back the pulse number.
    const [t] = provisionalTasks([row({ unread: 2 })]);
    expect(taskUnread(t, new Set())).toBe(2);
    const [none] = provisionalTasks([row({ unread: 0 })]);
    expect(taskUnread(none, new Set())).toBe(0);
  });

  it("is empty for an empty store, and keeps the store's order", () => {
    // A fresh reload straight to /tasks has nothing in the pulse store yet, and
    // the seed is then exactly the `[]` the page used to start from.
    expect(provisionalTasks([])).toEqual([]);
    const keys = provisionalTasks([
      row({ key: "a", task_id: "TASK-001" }),
      row({ key: "b", task_id: "TASK-002" }),
    ]).map((t) => t.key);
    expect(keys).toEqual(["a", "b"]);
  });
});

// ---- the project queue -------------------------------------------------------
// One task in progress per FOLDER (prefs `queue.enabled`). Everything the client
// does with it is a reading of the four fields the server puts on the row, plus
// one claim it is allowed to paint over them for the moment between a press and
// the answer that press provoked.

describe("the waiting half of the In Progress lane", () => {
  const waiting = (key: string, at: number, active: number) =>
    task({ key, task_id: `TASK-${key}`, status: "queued", queue_position: at, last_active: active });
  const running = (key: string, active: number) =>
    task({ key, task_id: `TASK-${key}`, status: "in_progress", last_active: active });

  it("orders by the LINE, not by a clock", () => {
    // The half holds two folders' lines interleaved, so the only order it can
    // honestly claim is where each card stands in its own — which is what the
    // server already computed. It is not a time key and cannot be.
    const rows = [waiting("c", 3, 900), waiting("a", 1, 100), waiting("b", 2, 500)];
    expect(keys(groupByColumn(rows, NOW), "in_progress")).toEqual(["a", "b", "c"]);
  });

  it("breaks a tie on recency — two folders both at 1st is the common case", () => {
    const rows = [waiting("old", 1, 100), waiting("new", 1, 900)];
    expect(keys(groupByColumn(rows, NOW), "in_progress")).toEqual(["new", "old"]);
  });

  it("puts a card with NO position last rather than first", () => {
    // 0 is "the server said nothing" (an older server), and sorting it as zero
    // would hand the top of the group — the slot that means something — to the
    // one card that has no claim on it.
    const rows = [waiting("none", 0, 900), waiting("second", 2, 100)];
    expect(keys(groupByColumn(rows, NOW), "in_progress")).toEqual(["second", "none"]);
  });

  it("keeps the server's order for cards that are equal in every way", () => {
    // sortLane's rule 1, restated here: a card that traded places between polls
    // would be worse than any ordering.
    const rows = [waiting("first", 2, 500), waiting("second", 2, 500)];
    expect(keys(groupByColumn(rows, NOW), "in_progress")).toEqual(["first", "second"]);
  });

  it("never mutates the list it was handed", () => {
    const rows = [waiting("c", 3, 900), waiting("a", 1, 100)];
    groupByColumn(rows, NOW);
    expect(rows.map((t) => t.key)).toEqual(["c", "a"]);
  });

  it("puts every RUNNING card above every waiting one", () => {
    // What the lane is read for is what is actually going; what is waiting on a
    // busy folder goes underneath it. The partition is applied after the lane's
    // own sort and is stable, so recency still orders the running half.
    const rows = [
      waiting("q1", 1, 900),
      running("r1", 100),
      waiting("q2", 2, 800),
      running("r2", 500),
    ];
    // The running half keeps the lane's own order (last run, descending — these
    // rows have no run to date, so it falls through to the server's order, which
    // is sortLane's rule 1). The waiting half is the LINE, 1st then 2nd,
    // regardless of how recently either was touched.
    expect(keys(groupByColumn(rows, NOW), "in_progress")).toEqual(["r1", "r2", "q1", "q2"]);
  });

  it("counts the two halves separately in the lane header", () => {
    // A bare total over a column of three running tasks and four waiting ones
    // answers a question nobody asked.
    const both = [running("r", 1), waiting("a", 1, 1), waiting("b", 2, 1)];
    expect(laneCountLabel("in_progress", both)).toBe("1 running · 2 queued");
    // …and every other shape keeps the plain number it has always had, which is
    // every board on a machine that has not turned the queue on.
    expect(laneCountLabel("in_progress", [running("r", 1), running("s", 1)])).toBe("2");
    expect(laneCountLabel("in_progress", [waiting("a", 1, 1)])).toBe("1 queued");
    expect(laneCountLabel("upcoming", both)).toBe("3");
  });

  it("puts the dashed rule exactly on the seam, and nowhere else", () => {
    const both = [running("r", 1), waiting("a", 1, 1)];
    expect(laneSplitAt("in_progress", both)).toBe(1);
    // A lane that is ALL waiting needs no line across the top of itself — the
    // header already says "2 queued" — and neither does one with nothing
    // waiting at all.
    expect(laneSplitAt("in_progress", [waiting("a", 1, 1), waiting("b", 2, 1)])).toBe(-1);
    expect(laneSplitAt("in_progress", [running("r", 1)])).toBe(-1);
    expect(laneSplitAt("upcoming", both)).toBe(-1);
    expect(LANE_SPLIT_LABEL).toBe("queued");
  });

  it("takes nothing out of the other lanes", () => {
    const rows = [
      waiting("q", 2, 100),
      task({ key: "up", task_id: "TASK-up", status: "upcoming" }),
      task({ key: "run", task_id: "TASK-run", status: "in_progress" }),
    ];
    const by = groupByColumn(rows, NOW);
    expect(keys(by, "in_progress")).toEqual(["run", "q"]);
    expect(keys(by, "upcoming")).toEqual(["up"]);
    // …and there is no lane of its own left to look in.
    expect(by.has("queued" as never)).toBe(false);
  });
});

describe("one message's own state inside an expanded row", () => {
  const msg = (over: Partial<TaskMessage> = {}): TaskMessage =>
    ({
      message_id: "MSG-1",
      kind: "scheduled",
      body: "go",
      at: 1000,
      state: "pending",
      ...over,
    }) as TaskMessage;

  it("says `running`, `queued`, `done` and `failed` in the lane's own words", () => {
    // The thread used to draw a ring and nothing else, with the word only in the
    // ring's tooltip — and with the queue on, a running row and a waiting row sit
    // one line apart in two strengths of one hue.
    const queuedTask = task({ status: "queued" });
    expect(messageState(queuedTask, msg({ at: 100 }), true, 900).word).toBe("queued");
    expect(messageState(queuedTask, msg({ at: 100 }), true, 900).column).toBe("queued");
    // FLAG OFF, THE WORD NEVER APPEARS (review, 2026-09-16): a due pending
    // message on a row is "scheduled", exactly as main draws it, whatever the
    // row's status says.
    expect(messageState(queuedTask, msg({ at: 100 }), false, 900).word).not.toBe("queued");
    expect(messageState(task({ status: "in_progress" }), msg({ at: 100 }), false, 900).word)
      .not.toBe("queued");
    expect(messageState(task({ status: "in_progress" }), msg({ state: "sent", turn: "" }), true, 900).word)
      .toBe("running");
    expect(
      messageState(task({ status: "done" }), msg({ state: "sent", turn: "ok" as never }), true, 900).word,
    ).toBe("done");
    expect(messageState(task({ status: "done" }), msg({ state: "error" }), true, 900).word).toBe("failed");
  });

  it("does not dress a message whose TIME has not come as queued", () => {
    // `scheduled` means "its time has not come", and that is the ONE fact it is
    // about: a message due in the future is scheduled whatever its task is doing.
    const queuedTask = task({ status: "queued" });
    expect(messageState(queuedTask, msg({ at: 5000 }), true, 900).word).toBe("scheduled");
    expect(messageState(task({ status: "in_progress" }), msg({ at: 5000 }), true, 900).word)
      .toBe("scheduled");
  });

  it("says `queued` for an overdue message of a RUNNING task, not `scheduled`", () => {
    // THE FINDING (Bugbot PR #1124). The word used to require the TASK to read
    // `queued` too — and the commonest shape this feature makes is a task whose
    // first message is RUNNING (so the row reads `in_progress`) holding a second
    // message that is pending, overdue, and waiting on the very turn above it.
    // That message printed `scheduled`: "its time has not come", about a message
    // that is late and standing in a line.
    const running = task({ status: "in_progress" });
    expect(messageState(running, msg({ at: 100 }), true, 900).word).toBe("queued");
    expect(messageState(running, msg({ at: 100 }), true, 900).column).toBe("queued");
    // …and the message that is actually in flight is still `running`, which is
    // the branch above this one and the reason the two never collide.
    expect(messageState(running, msg({ state: "sending" }), true, 900).word).toBe("running");
  });

  it("keeps the archive's own two words rather than collapsing them into done", () => {
    expect(messageState(task({ status: "archived" }), msg({ state: "cancelled" }), true, 900).word)
      .toBe("cancelled");
    expect(messageState(task({ status: "archived" }), msg({ state: "skipped" }), true, 900).word)
      .toBe("skipped");
  });
});

describe("dragging a queued card", () => {
  const waiting = task({ key: "q", task_id: "TASK-q", status: "queued", queue_position: 3 });

  it("may go to In Progress and NOWHERE else", () => {
    expect(dropLanes(waiting)).toEqual(["in_progress"]);
    expect(isDraggable(waiting)).toBe(true);
  });

  it("means SKIP on In Progress — never a run", () => {
    // The drop lands on the lane the Upcoming drag lands on and must not mean
    // the same thing: the folder is held by another task and stays held. Firing
    // here would be two runs in one folder, from the gesture the queue exists to
    // make safe.
    expect(dropAction(waiting, "in_progress")).toEqual({ kind: "skip", key: "q" });
    // The TASK key, which is what the endpoint takes — not the folder's.
    expect(dropAction(waiting, "in_progress")).not.toHaveProperty("entryId");
  });

  it("IS NOT FILED AWAY — no drop onto Archive, and no button either", () => {
    // Filing is for work that has happened. A queued task is a message the
    // reader just sent and the server has not run yet, so "put this away" is
    // really "call it off" — and this page already spells that Delete, which
    // stays (Akshil, 2026-09-12).
    expect(dropAction(waiting, "archived")).toBeNull();
    // …and the three views' buttons go with the drop, by construction:
    // `filingIntent` reads the same table.
    expect(filingIntent(waiting)).toBeNull();
    // The skip is untouched — the one gesture a waiting card still has.
    expect(dropAction(waiting, "in_progress")).toEqual({ kind: "skip", key: "q" });
  });

  it("is not a lane anything may be dropped INTO", () => {
    // "Queued" is the scheduler's fact about a folder, not a status a reader can
    // assert — the same rule that keeps In Progress locked as a target.
    for (const status of ["upcoming", "in_progress", "blocked", "done", "archived"] as const) {
      expect(dropLanes(task({ key: "x", status }))).not.toContain("queued");
    }
  });
});

describe("the optimistic queue claim", () => {
  const row = (over: Partial<Task> = {}) =>
    task({ key: "k1", task_id: "TASK-1", status: "upcoming", ...over });

  it("paints a status and a place, and touches nothing else", () => {
    const claim = { key: "k1", status: "queued" as const, queue_position: 2, queue_ahead: "TASK-041" };
    const [painted] = applyQueueOverrides([row()], withQueueOverride(NO_QUEUE_OVERRIDES, claim));
    expect(painted.status).toBe("queued");
    expect(painted.queue_position).toBe(2);
    expect(painted.queue_ahead).toBe("TASK-041");
    // Everything a claim cannot honestly know is left exactly as the server left
    // it: no invented title, no unread, no times.
    expect(painted.title).toBe(row().title);
    expect(painted.unread).toBe(row().unread);
    expect(painted.last_active).toBe(row().last_active);
  });

  it("passes untouched rows through by IDENTITY, and short-circuits with no claims", () => {
    // The common render has no claims at all, and the memoised views below this
    // must not rebuild because a map ran over a list that did not change.
    const rows = [row(), row({ key: "k2" })];
    expect(applyQueueOverrides(rows, NO_QUEUE_OVERRIDES)).toBe(rows);
    const claimed = applyQueueOverrides(
      rows,
      withQueueOverride(NO_QUEUE_OVERRIDES, { key: "k1", status: "queued" }),
    );
    expect(claimed[1]).toBe(rows[1]);
    expect(claimed[0]).not.toBe(rows[0]);
  });

  it("never invents a row for a key the listing does not have", () => {
    const claimed = applyQueueOverrides(
      [row()],
      withQueueOverride(NO_QUEUE_OVERRIDES, { key: "gone", status: "queued" }),
    );
    expect(claimed.map((t) => t.key)).toEqual(["k1"]);
  });

  it("lets the later press win, rather than merging two", () => {
    // admit-then-skip is two presses about one row and the second is the truer.
    const one = withQueueOverride(NO_QUEUE_OVERRIDES, {
      key: "k1", status: "queued", queue_position: 4, queue_ahead: "TASK-041",
    });
    const two = withQueueOverride(one, { key: "k1", status: "queued", queue_position: 1, queue_priority: true });
    const [painted] = applyQueueOverrides([row()], two);
    expect(painted.queue_position).toBe(1);
    expect(painted.queue_priority).toBe(true);
    // The merge that did NOT happen: the first claim's holder is not carried over.
    expect(painted.queue_ahead).toBe("");
  });

  it("dies the moment the server speaks about that key — right or wrong", () => {
    // A claim that outlived the answer contradicting it would survive the next
    // one too, and the row would be stuck at whatever a click asserted.
    const claims = withQueueOverride(
      withQueueOverride(NO_QUEUE_OVERRIDES, { key: "k1", status: "queued" }),
      { key: "k2", status: "in_progress" },
    );
    const left = expireQueueOverrides(claims, ["k1"]);
    expect(Object.keys(left)).toEqual(["k2"]);
    // `gone` counts as speaking about it too.
    expect(Object.keys(expireQueueOverrides(left, ["k2"]))).toEqual([]);
  });

  it("keeps its identity when an answer names none of the claims", () => {
    // The changes loop re-renders on every delta; a new object each time would
    // rebuild the painted list for nothing.
    const claims = withQueueOverride(NO_QUEUE_OVERRIDES, { key: "k1", status: "queued" });
    expect(expireQueueOverrides(claims, ["other"])).toBe(claims);
    expect(expireQueueOverrides(NO_QUEUE_OVERRIDES, ["k1"])).toBe(NO_QUEUE_OVERRIDES);
  });

  it("claims the head of the line for a skip, and leaves the holder alone", () => {
    // Skipping never touches the run in flight, so the row still names whatever
    // it was already behind — the LINK it wore included, which the claim has to
    // carry now that it may also be asked to name a different holder.
    const before = row({
      status: "queued",
      queue_position: 5,
      queue_ahead: "TASK-041",
      queue_ahead_title: "News",
      queue_ahead_session: "sess-41",
      queue_ahead_target: "/repo/news.py",
      queue_ahead_key: "sess-41",
    });
    expect(skippedOverride(before)).toEqual({
      key: "k1",
      status: "queued",
      queue_position: 1,
      queue_ahead: "TASK-041",
      queue_ahead_title: "News",
      queue_ahead_session: "sess-41",
      queue_ahead_target: "/repo/news.py",
      queue_ahead_key: "sess-41",
      queue_priority: true,
    });
  });

  it("repaints the WHOLE line on a skip, so no two rows read 1st", () => {
    // THE DOUBLE-1st FRAME (Akshil, 2026-09-18). Three waiting rows in one
    // folder; ⤒ on the 2nd. The press answers for its own row, and the line the
    // press just changed answers for the rest — in one set of claims, so the
    // paint that promotes one row is the paint that demotes the other.
    const line = [
      row({
        key: "a",
        task_id: "TASK-001",
        title: "first",
        session_id: "sess-a",
        status: "queued",
        queue_key: "/repo",
        queue_position: 1,
        queue_ahead: "TASK-000",
        queue_ahead_title: "the run",
        queue_ahead_session: "sess-run",
        queue_ahead_target: "/repo/run.py",
        queue_priority: true,
      }),
      row({
        key: "b",
        task_id: "TASK-002",
        title: "second",
        session_id: "sess-b",
        target: "/repo/b.py",
        status: "queued",
        queue_key: "/repo",
        queue_position: 2,
        queue_ahead: "TASK-001",
        queue_ahead_title: "first",
      }),
      row({
        key: "c",
        task_id: "TASK-003",
        status: "queued",
        queue_key: "/repo",
        queue_position: 3,
        queue_ahead: "TASK-002",
        queue_ahead_title: "second",
      }),
      // Another folder entirely: a line is per folder and this one did not move.
      row({ key: "z", status: "queued", queue_key: "/other", queue_position: 1, queue_priority: true }),
    ];
    const pressed = line[1] as Task;
    const painted = applyQueueOverrides(
      line as Task[],
      withQueueOverrides(NO_QUEUE_OVERRIDES, skipLineOverrides(line as Task[], skippedOverride(pressed))),
    );
    const by = (key: string) => painted.find((t) => t.key === key) as Task;
    // The pressed row is the head, and the only thing wearing the ⤒ claim.
    expect(by("b").queue_position).toBe(1);
    expect(by("b").queue_priority).toBe(true);
    expect(painted.filter((t) => t.queue_priority && t.queue_key === "/repo")).toHaveLength(1);
    // The row it went past is 2nd, and it is behind the pressed row now — id,
    // title and the pair that makes the id a link.
    expect(by("a").queue_position).toBe(2);
    expect(by("a").queue_ahead).toBe("TASK-002");
    expect(by("a").queue_ahead_title).toBe("second");
    expect(by("a").queue_ahead_session).toBe("sess-b");
    expect(by("a").queue_ahead_target).toBe("/repo/b.py");
    expect(by("a").queue_priority).toBe(false);
    // Nobody behind the press moved: the press jumped over one row, not three.
    expect(by("c").queue_position).toBe(3);
    expect(by("c").queue_ahead).toBe("TASK-002");
    // …and the other folder is untouched, ⤒ and all.
    expect(by("z").queue_position).toBe(1);
    expect(by("z").queue_priority).toBe(true);
  });

  it("a second press before the listing lands supersedes the first — never two firsts", () => {
    // Bugbot, PR #1228: ⤒ on c, then ⤒ on b while the server has not answered
    // for c yet. Read off the RAW listing, the second press saw c still at 3 —
    // neither shifted nor stripped of its claim — while c's standing override
    // kept it at 1 with the glyph beside b. Read off the rows as painted, c is
    // the head the second press displaces.
    const line = [
      row({ key: "a", task_id: "TASK-001", title: "first", status: "queued", queue_key: "/repo",
            queue_position: 1, queue_ahead: "TASK-000", queue_priority: true }),
      row({ key: "b", task_id: "TASK-002", title: "second", session_id: "sess-b", target: "/repo/b.py",
            status: "queued", queue_key: "/repo", queue_position: 2, queue_ahead: "TASK-001" }),
      row({ key: "c", task_id: "TASK-003", title: "third", session_id: "sess-c", target: "/repo/c.py",
            status: "queued", queue_key: "/repo", queue_position: 3, queue_ahead: "TASK-002" }),
    ];
    const first = skipLine(NO_QUEUE_OVERRIDES, line as Task[], skippedOverride(line[2] as Task));
    const second = skipLine(first, line as Task[], skippedOverride(line[1] as Task));
    const painted = applyQueueOverrides(line as Task[], second);
    const by = (key: string) => painted.find((t) => t.key === key) as Task;
    expect(painted.filter((t) => t.queue_position === 1)).toHaveLength(1);
    expect(painted.filter((t) => t.queue_priority)).toHaveLength(1);
    expect(by("b").queue_position).toBe(1);
    expect(by("b").queue_priority).toBe(true);
    // c was the head the second press went past: 2nd now, behind b, no glyph.
    expect(by("c").queue_position).toBe(2);
    expect(by("c").queue_ahead).toBe("TASK-002");
    expect(by("c").queue_ahead_session).toBe("sess-b");
    expect(by("c").queue_priority).toBe(false);
    // a was already behind c after the first press and stays 3rd behind c.
    expect(by("a").queue_position).toBe(3);
    expect(by("a").queue_ahead).toBe("TASK-003");
    expect(by("a").queue_priority).toBe(false);
  });

  it("claims nothing about a folder the pressed row is not in the listing for", () => {
    // A key this listing has no row for is a task that has left; the press still
    // paints its own claim and invents nothing about anybody else.
    const line = [row({ key: "a", status: "queued", queue_key: "/repo", queue_position: 1 })];
    const claims = skipLineOverrides(line as Task[], { key: "gone", status: "queued", queue_position: 1 });
    expect(claims.map((c) => c.key)).toEqual(["gone"]);
  });
});

describe("cardTitleLine — the base title leads (title-first rule)", () => {
  const base = {
    title: "Fix login\nsecond line",
    last_message: { text: "newest message" },
  };

  it("titles by the first line of `title`, whatever the newest message says", () => {
    expect(cardTitleLine(base)).toEqual({
      text: "Fix login", said: false, kind: "title", hint: "Fix login\nsecond line",
    });
  });

  it("is the same with or without any mode, source or status on the row", () => {
    const want = cardTitleLine(base);
    expect(cardTitleLine({ ...base, title_mode: "summary", title_source: "renamed", status: "done" } as never)).toEqual(want);
    expect(cardTitleLine({ ...base, status: "in_progress" } as never)).toEqual(want);
  });

  it("falls back to the newest message only when the title is empty", () => {
    expect(cardTitleLine({ ...base, title: "" })).toEqual({
      text: "newest message", said: true, kind: "said", hint: "newest message",
    });
    expect(cardTitleLine({ ...base, title: "  " }).kind).toBe("said");
    expect(cardTitleLine({ ...base, title: null }).kind).toBe("said");
  });

  it("is an empty title line when there is neither", () => {
    expect(cardTitleLine({ title: "", last_message: null })).toMatchObject({ text: "", kind: "title", said: false });
    expect(cardTitleLine({})).toMatchObject({ text: "", kind: "title" });
  });
});

// ---- the view tab editor (Akshil, 2026-10-16) ---------------------------------

describe("parseViewTabs", () => {
  it("falls back to the default row on nothing, junk or an empty list", () => {
    expect(parseViewTabs(null)).toEqual(DEFAULT_VIEW_TABS);
    expect(parseViewTabs("")).toEqual(DEFAULT_VIEW_TABS);
    expect(parseViewTabs("not json")).toEqual(DEFAULT_VIEW_TABS);
    expect(parseViewTabs('{"a":1}')).toEqual(DEFAULT_VIEW_TABS);
    expect(parseViewTabs("[]")).toEqual(DEFAULT_VIEW_TABS);
    expect(parseViewTabs('["nope"]')).toEqual(DEFAULT_VIEW_TABS);
  });
  it("keeps only names TASK_VIEWS knows, once each, in the stored order", () => {
    expect(parseViewTabs('["pr","list","pr","bogus","time"]')).toEqual(["pr", "list", "time"]);
  });
  it("names the three grouped lists and nothing else as groups", () => {
    for (const v of GROUP_VIEWS) expect(groupOfView(v)).toBe(v);
    for (const v of BASE_VIEWS) expect(groupOfView(v)).toBeNull();
    expect(TASK_VIEWS).toEqual([...BASE_VIEWS, ...GROUP_VIEWS]);
    for (const v of DEFAULT_VIEW_TABS) expect(BASE_VIEWS).toContain(v);
  });
});

describe("groupRows", () => {
  const NOW = Date.parse("2026-10-16T15:00:00");
  const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  // No messages, so the row's own stamp (taskWhen) is `last_active` — the one
  // clock these fixtures set.
  const row = (over: Partial<Task>): Task => task({ messages: [], ...over }, 0);
  const rows: Task[] = [
    row({ key: "a", project: "/Users/me/b", title: "Fix #1203", last_active: sec("2026-10-16T09:00:00") }),
    row({ key: "b", project: "/Users/me/a", title: "see https://github.com/x/y/pull/77", last_active: sec("2026-10-15T09:00:00") }),
    row({ key: "c", project: "", title: "plain", last_active: sec("2026-10-12T09:00:00") }),
    row({ key: "d", project: "/Users/me/a", title: "PR 1203 follow-up", last_active: sec("2026-09-01T09:00:00") }),
  ];
  it("by time: newest bucket first, rows in their list order inside", () => {
    const g = groupRows(rows, "time", "", NOW);
    expect(g.map((x) => x.label)).toEqual(["Today", "Yesterday", "This week", "Earlier"]);
    expect(g.map((x) => x.rows.map((r) => r.key))).toEqual([["a"], ["b"], ["c"], ["d"]]);
  });
  it("by time: the last sixty minutes are their own bucket, ahead of Today", () => {
    const g = groupRows(
      [row({ key: "h", last_active: Math.floor(NOW / 1000) - 20 * 60 }), rows[0]!],
      "time", "", NOW,
    );
    expect(g.map((x) => [x.label, x.rows.map((r) => r.key)])).toEqual([["Last hour", ["h"]], ["Today", ["a"]]]);
  });
  it("by time: a run scheduled for later is Later, whatever it last did", () => {
    const g = groupRows(
      [row({ key: "z", status: "upcoming", next_run: Math.floor(NOW / 1000) + 3600, next_run_entry: "e1", last_active: sec("2026-10-16T09:00:00") })],
      "time", "", NOW,
    );
    expect(g.map((x) => x.label)).toEqual(["Later"]);
  });
  it("by project: the folder worked in most recently first, the folderless last (Akshil, 2026-10-19)", () => {
    // ~/b's one row moved today; ~/a's newest moved yesterday.
    const g = groupRows(rows, "project", "/Users/me", NOW);
    // The folder's NAME on the heading, its path under ~ as the tooltip, the
    // full path for the + (Akshil, 2026-10-19).
    expect(g.map((x) => x.label)).toEqual(["b", "a", "No folder"]);
    expect(g.map((x) => x.hint ?? null)).toEqual(["~/b", "~/a", null]);
    expect(g.map((x) => x.folder ?? null)).toEqual(["/Users/me/b", "/Users/me/a", null]);
    expect(g[1]?.rows.map((r) => r.key)).toEqual(["b", "d"]);
    expect(g.map((x) => x.recentAt)).toEqual([
      sec("2026-10-16T09:00:00"), sec("2026-10-15T09:00:00"), sec("2026-10-12T09:00:00"),
    ]);
  });
  it("by project: a run still ahead is not activity — the folder sorts by what it last did", () => {
    const g = groupRows(
      [
        row({ key: "cron", project: "/Users/me/z", status: "upcoming", next_run: Math.floor(NOW / 1000) + 7 * 86400, next_run_entry: "e1", last_active: sec("2026-09-01T09:00:00") }),
        rows[0]!,
      ],
      "project", "/Users/me", NOW,
    );
    expect(g.map((x) => x.label)).toEqual(["b", "z"]);
    expect(activityAt(g[1]!.rows[0]!, NOW)).toBe(sec("2026-09-01T09:00:00"));
  });
  it("activityAt takes the newer of the row's stamp and last_active (CodeRabbit, #1756)", () => {
    // A run behind it, then a message since: the message is the activity.
    const t = task({
      key: "r",
      status: "done",
      messages: [msg({ message_id: "MSG-r", state: "sent", ran_at: sec("2026-10-10T09:00:00"), at: sec("2026-10-10T09:00:00") })],
      last_active: sec("2026-10-16T09:00:00"),
    }, 0);
    expect(taskWhen(t, NOW).at).toBe(sec("2026-10-10T09:00:00"));
    // A pending entry's due time rides `last_active`; a future one is NO activity.
    const due = task({ key: "f", status: "upcoming", messages: [], last_active: Math.floor(NOW / 1000) + 7200 }, 0);
    expect(activityAt(due, NOW)).toBe(0);
    expect([...openOnFirstVisit(groupRows([{ ...due, project: "/later" }], "project", "", NOW), "project", NOW)]).toEqual([]);
    expect(activityAt(t, NOW)).toBe(sec("2026-10-16T09:00:00"));
  });
  it("activityAt reads a stamp a few seconds ahead of the page clock as now (Sina, 2026-10-21)", () => {
    // The server stamps a running row with ITS clock; `useNow` ticks once a
    // minute, so the stamp can be ahead of `now`. That is activity NOW — the
    // folder must stay on top — never "no activity", which sank it to the bottom.
    const nowSec = Math.floor(NOW / 1000);
    const live = task({
      key: "live",
      status: "in_progress",
      messages: [msg({ message_id: "MSG-l", state: "sent", at: nowSec + 40 })],
      last_active: nowSec + 40,
    }, 0);
    expect(activityAt(live, NOW)).toBe(nowSec);
    const g = groupRows([
      row({ key: "old", project: "/Users/me/old", last_active: sec("2026-10-16T09:00:00") }),
      { ...live, project: "/Users/me/live" },
    ], "project", "/Users/me", NOW);
    expect(g.map((x) => x.label)).toEqual(["live", "old"]);
    // Beyond the slack it is a due time, and a due time is still no activity.
    const due = task({ key: "due", status: "upcoming", messages: [], last_active: nowSec + 600 }, 0);
    expect(activityAt(due, NOW)).toBe(0);
    // The slack's edge: inside it reads as now, one second past it does not.
    const edge = (ahead: number) => task({ key: "e", status: "in_progress", messages: [], last_active: nowSec + ahead }, 0);
    expect(activityAt(edge(ACTIVITY_SLACK_SEC), NOW)).toBe(nowSec);
    expect(activityAt(edge(ACTIVITY_SLACK_SEC + 1), NOW)).toBe(0);
    // …and no slack at all for a row whose stamp is its NEXT run: a cron due
    // in thirty seconds has not happened, whatever `last_active` says.
    const soon = row({ key: "soon", status: "upcoming", next_run: nowSec + 30, next_run_entry: "e1", last_active: nowSec + 30 });
    expect(taskWhen(soon, NOW).kind).toBe("next");
    expect(activityAt(soon, NOW)).toBe(0);
  });
  it("sectionsHolding names the section of each key, and the repository above a PR", () => {
    const p = groupRows([
      row({ key: "a", project: "/Users/me/a" }),
      row({ key: "b", project: "/Users/me/b" }),
    ], "project", "/Users/me", NOW);
    expect(sectionsHolding(p, "project", new Set(["b"]))).toEqual(["project:/Users/me/b"]);
    expect(sectionsHolding(p, "project", new Set(["nope"]))).toEqual([]);
    const pr = groupRows([
      row({ key: "x", title: "PR #12", repo: "o/r" }),
      row({ key: "y", title: "no pr" }),
    ], "pr", "", NOW);
    const repo = pr.find((g) => g.groups?.length)!;
    expect(sectionsHolding(pr, "pr", new Set(["x"]))).toEqual([`pr:${repo.key}`, `pr:${repo.groups![0]!.key}`]);
  });
  it("by PR: repositories newest activity first, rows keep list order in a status section", () => {
    const pr = (key: string, n: number, repo: string, iso: string) =>
      row({ key, title: `PR #${n}`, repo, last_active: sec(iso) });
    const g = groupRows(
      [
        pr("p1", 10, "x/old", "2026-10-16T08:00:00"),
        pr("p2", 99, "x/new", "2026-10-16T14:00:00"),
        pr("p3", 100, "x/new", "2026-10-10T14:00:00"),
        pr("p4", 5, "x/new", "2026-10-16T14:00:00"),
      ],
      "pr", "", NOW,
    );
    expect(g.map((x) => x.label)).toEqual(["x/new", "x/old"]);
    // No status asked: one Unknown section per repository.
    expect(g[0]?.groups?.map((x) => [x.key, x.label, x.rows.map((r) => r.key)])).toEqual([
      ["pr:x/new:unknown", "Unknown", ["p2", "p3", "p4"]],
    ]);
    expect(g[0]?.recentAt).toBe(sec("2026-10-16T14:00:00"));
  });
  it("by PR: repository, then status sections in a fixed order, empty ones omitted", () => {
    const states: Record<string, PrState | null> = { "x/y#1": "merged", "x/y#2": "open", "x/y#3": "closed", "x/y#4": "draft", "x/y#5": "open" };
    const rowsIn = [1, 2, 3, 4, 5, 6].map((n) =>
      row({ key: `t${n}`, title: `PR #${n}`, repo: "x/y", last_active: sec("2026-10-16T14:00:00") }),
    );
    const g = groupRows(rowsIn, "pr", "", NOW, "changed", (k) => states[k]);
    expect(g).toHaveLength(1);
    expect(g[0]?.groups?.map((x) => [x.label, x.rows.map((r) => r.key)])).toEqual([
      ["Open", ["t2", "t5"]],
      ["Draft", ["t4"]],
      ["Merged", ["t1"]],
      ["Closed", ["t3"]],
      ["Unknown", ["t6"]],
    ]);
    expect(g[0]?.groups?.[0]?.refs?.map((r) => r.number)).toEqual([2, 5]);
  });
  it("by PR: a task naming two PRs is one row in each section; flattenGroupRefs lines up", () => {
    const two = row({
      key: "two",
      repo: "x/y",
      title: "https://github.com/x/y/pull/1 then https://github.com/x/y/pull/2",
      last_active: sec("2026-10-16T14:00:00"),
    });
    const none = row({ key: "none", title: "plain", last_active: sec("2026-10-16T13:00:00") });
    const g = groupRows([two, none], "pr", "", NOW, "changed", (k) => (k === "x/y#1" ? "merged" : "open"));
    expect(g.map((x) => x.label)).toEqual(["x/y", "No PR"]);
    const flat = flattenGroups(g);
    expect(flat.map((r) => r.key)).toEqual(["two", "two", "none"]);
    expect(flattenGroupRefs(g).map((r) => r && prKey(r))).toEqual(["x/y#2", "x/y#1", null]);
  });
  it("by PR: repository first, then status, rows reachable in drawing order (Akshil, 2026-10-16)", () => {
    // a + d name #1203 in a folder whose remote the server read; b carries a
    // full GitHub link to another repo; c names no PR.
    const g = groupRows(rows.map((r) => (r.key === "c" || r.key === "b" ? r : { ...r, repo: "fusedio/fused-render" })), "pr", "", NOW);
    expect(g.map((x) => x.label)).toEqual(["fusedio/fused-render", "x/y", "No PR"]);
    expect(g[0]?.groups?.map((x) => [x.label, x.rows.map((r) => r.key)])).toEqual([["Unknown", ["a", "d"]]]);
    expect(g[1]?.groups?.map((x) => x.label)).toEqual(["Unknown"]);
    expect(g[2]?.rows.map((r) => r.key)).toEqual(["c"]);
    expect(flattenGroups(g).map((r) => r.key)).toEqual(["a", "d", "b", "c"]);
    expect(groupSize(g[0]!)).toBe(2);
  });
  it("by PR: a folder with no GitHub remote files its PRs under Unknown repository", () => {
    const g = groupRows(rows, "pr", "", NOW);
    expect(g.map((x) => x.label)).toEqual(["x/y", "Unknown repository", "No PR"]);
    expect(g[1]?.groups?.map((x) => x.label)).toEqual(["Unknown"]);
  });
  it("opens Later / Last hour / Today on a first visit to Time, folds the rest", () => {
    const g = groupRows(
      [row({ key: "h", last_active: Math.floor(NOW / 1000) - 20 * 60 }), ...rows],
      "time", "", NOW,
    );
    expect([...openOnFirstVisit(g, "time", NOW)]).toEqual(["time:Last hour", "time:Today"]);
    const seeded = seedCollapsedGroups(new Set(["time:Today", "other:x"]), g, "time", NOW);
    expect([...seeded].sort()).toEqual(["other:x", "time:Earlier", "time:This week", "time:Yesterday"]);
  });
  it("opens the folders and pull requests touched in the last day on a first visit", () => {
    const p = groupRows(rows, "project", "/Users/me", NOW);
    expect([...openOnFirstVisit(p, "project", NOW)]).toEqual(["project:/Users/me/b"]);
    // Exactly a day old is still open; a second more is not.
    const edge = [
      row({ key: "e1", project: "/e1", last_active: Math.floor(NOW / 1000) - 86400 }),
      row({ key: "e2", project: "/e2", last_active: Math.floor(NOW / 1000) - 86401 }),
    ];
    expect([...openOnFirstVisit(groupRows(edge, "project", "", NOW), "project", NOW)]).toEqual(["project:/e1"]);
    // PR: the repo opens with its recent PR; its older PRs stay folded.
    const pr = groupRows(
      [
        row({ key: "p1", title: "PR #1", repo: "x/y", last_active: sec("2026-10-16T14:00:00") }),
        row({ key: "p2", title: "PR #2", repo: "x/y", last_active: sec("2026-10-01T14:00:00") }),
        row({ key: "p3", title: "PR #3", repo: "x/z", last_active: sec("2026-10-01T14:00:00") }),
      ],
      "pr", "", NOW,
    );
    expect([...openOnFirstVisit(pr, "pr", NOW)]).toEqual(["pr:repo:x/y", "pr:pr:x/y:unknown"]);
    expect([...seedCollapsedGroups(new Set(), pr, "pr", NOW)].sort()).toEqual(["pr:pr:x/z:unknown", "pr:repo:x/z"]);
    expect(groupFoldKeys(pr, "pr")).toEqual(["pr:repo:x/y", "pr:pr:x/y:unknown", "pr:repo:x/z", "pr:pr:x/z:unknown"]);
  });
  it("reads the seeded views and the per-tab facets out of untrusted stores", () => {
    expect([...parseSeededViews('["time","nope","pr"]')]).toEqual(["time", "pr"]);
    expect(parseSeededViews("{").size).toBe(0);
    expect(parseSeededViews(null).size).toBe(0);
    expect(parseViewFilters(JSON.stringify({
      board: { statuses: ["in_progress", "bogus"], projects: ["/a", 3] },
      project: { statuses: [], projects: [] },
      nope: { statuses: ["done"] },
      list: "junk",
    }))).toEqual({
      board: { statuses: ["in_progress"], projects: ["/a"] },
      // Kept empty: on a grouped view that is a choice, not an absence.
      project: { statuses: [], projects: [] },
    });
    expect(parseViewFilters("{")).toEqual({});
    expect(parseViewFilters("[]")).toEqual({});
  });
  it("prRefOf: a GitHub link names its own repo, a bare number takes the folder's", () => {
    expect(prRefOf(row({ title: "https://github.com/a/b/pull/12", repo: "c/d" }))).toEqual({ number: 12, repo: "a/b" });
    expect(prRefOf(row({ title: "fix #34", repo: "c/d" }))).toEqual({ number: 34, repo: "c/d" });
    expect(prRefOf(row({ title: "fix #34" }))).toEqual({ number: 34, repo: null });
    expect(prRefOf(row({ title: "nothing" }))).toBeNull();
  });
  it("prRefsOf: every PR a task names, newest first", () => {
    const refs = prRefsOf(row({
      title: "https://github.com/a/b/pull/12",
      last_reply: "second: https://github.com/a/b/pull/14 and https://github.com/c/d/pull/3",
    }));
    expect(refs.map(prKey)).toEqual(["c/d#3", "a/b#14", "a/b#12"]);
    expect(prUrl(refs[0])).toBe("https://github.com/c/d/pull/3");
  });
  it("prRefsOf: server prs come first (oldest to newest), text adds and dedupes", () => {
    const refs = prRefsOf(row({
      prs: [
        { repo: "a/b", number: 1, url: "https://github.com/a/b/pull/1" },
        { repo: "a/b", number: 2, url: "https://github.com/a/b/pull/2" },
      ],
      title: "see https://github.com/A/B/pull/2 and https://github.com/a/b/pull/5",
    }));
    expect(refs.map(prKey)).toEqual(["a/b#5", "a/b#2", "a/b#1"]);
    expect(refs[1].repo).toBe("a/b");
  });
  it("prRefsOf: bare numbers only count when nothing is named, and take the folder's repo", () => {
    expect(prRefsOf(row({ title: "Issue #55 blocks PR #1203", repo: "c/d" })).map(prKey)).toEqual(["c/d#1203"]);
    expect(prRefsOf(row({ title: "fix #34", repo: "c/d" })).map(prKey)).toEqual(["c/d#34"]);
    expect(prRefsOf(row({ title: "fix #34" })).map(prKey)).toEqual(["?#34"]);
    expect(prRefsOf(row({ title: "nothing" }))).toEqual([]);
  });
  it("prRefsOf: a named number already known with a repo is not repeated with the folder's", () => {
    const refs = prRefsOf(row({ title: "PR #12 https://github.com/a/b/pull/12", repo: "c/d" }));
    expect(refs.map(prKey)).toEqual(["a/b#12"]);
  });
  it("reads a PR out of the latest message too", () => {
    expect(prOfTask(row({ title: "x", last_message: { role: "assistant", text: "opened #99", at: 1 } }))).toBe(99);
    expect(prOfTask(row({ title: "nothing here" }))).toBeNull();
  });
  it("names a PR, not any number near a hash (review, 2026-10-16)", () => {
    // A title ending in "PR" must not borrow the next field's leading number.
    expect(prOfTask(row({ title: "merge the PR", description: "1. Done it" }))).toBeNull();
    // One digit after a bare # is a step or a colour, not a pull request.
    expect(prOfTask(row({ title: "Step #2 of the plan, colour #000" }))).toBeNull();
    // A named PR wins over an earlier bare number.
    expect(prOfTask(row({ title: "Issue #55 blocks PR #1203" }))).toBe(1203);
  });
});

// ---- a finished turn whose chat still holds a live background job ----------

describe("a live background job under a finished turn", () => {
  const held = (n: number, run = "r-1") => ({
    count: n,
    run_id: run,
    jobs: Array.from({ length: n }, (_, i) => ({
      id: `b${i + 1}`,
      title: i === 0 ? "npm run dev" : "",
    })),
  });

  it("reads the server's field, and nothing on an older server or an empty list", () => {
    expect(liveJobs(task({ background_jobs: held(1) }))).toEqual(held(1));
    expect(liveJobs(task({}))).toBeNull();
    expect(liveJobs(task({ background_jobs: null }))).toBeNull();
    expect(liveJobs(task({ background_jobs: { count: 0, run_id: "r", jobs: [] } }))).toBeNull();
  });

  it("is ONE rule — a `done` status with a live job — for the ring, the lane and the badge", () => {
    expect(liveJobRow(task({ status: "done", background_jobs: held(1) }))).toBe(true);
    // In Progress is already "going"; a blocked or parked row has its own story.
    for (const status of ["in_progress", FAILED, "needs_attention", "upcoming", "archived"]) {
      const t = task({ status, background_jobs: held(1) } as Partial<Task>);
      expect(liveJobRow(t)).toBe(false);
      expect(jobBadge(t)).toBeNull();
    }
    expect(liveJobRow(task({ status: "done" }))).toBe(false);
  });

  it("counts in words and names each job on hover, by its id when it has no description", () => {
    expect(jobCountLabel(1)).toBe("1 job running");
    expect(jobCountLabel(2)).toBe("2 jobs running");
    const badge = jobBadge(task({ background_jobs: held(2, "run-9") }))!;
    expect(badge.text).toBe("2 jobs running");
    expect(badge.hint).toBe("Still running in the background:\nnpm run dev\nb2");
    // Exactly what Stop hands the agent's `task_stop`, once per job.
    expect(badge.runId).toBe("run-9");
    expect(badge.jobIds).toEqual(["b1", "b2"]);
    expect(BACKGROUND_LABEL).toBe("Background");
  });

  it("is DRAWN In Progress — and is still a finished task to every other rule", () => {
    const t = task({ status: "done", background_jobs: held(1) });
    expect(boardLane(t)).toBe("in_progress");
    expect(boardLane(task({ status: "done" }))).toBe("done");
    // The status is untouched: Bots' build watch, the status toasts and the
    // queue's "folder busy" all read it, and the turn IS over.
    expect(taskColumn(t)).toBe("done");
    expect(inFlight(taskColumn(t))).toBe(false);
  });

  it("sorts among the running rows by the In Progress rule, above the queued half, and leaves Done", () => {
    const at = 1_700_000_000;
    const row = (key: string, status: string, ago: number, extra: Partial<Task> = {}) =>
      task({
        key,
        status,
        last_active: at - ago,
        messages: [msg({ ran_at: at - ago, at: at - ago })],
        ...extra,
      } as Partial<Task>);
    const map = groupByColumn(
      [
        row("done-new", "done", 10),
        row("job-old", "done", 300, { background_jobs: held(1) }),
        row("running", "in_progress", 100),
        row("job-new", "done", 50, { background_jobs: held(1) }),
        row("waiting", "queued", 5, { queue_position: 0 }),
      ],
      (at + 100) * 1000,
    );
    expect(map.get("in_progress")!.map((t) => t.key)).toEqual(["job-new", "running", "job-old", "waiting"]);
    expect(map.get("done")!.map((t) => t.key)).toEqual(["done-new"]);
    // The List and Recent chats read the same order (`sortForList`).
    expect(sortForList(
      [row("done-new", "done", 10), row("job", "done", 300, { background_jobs: held(1) })],
      (at + 100) * 1000,
    ).map((t) => t.key)).toEqual(["job", "done-new"]);
  });

  it("is counted apart in the In Progress header when anything is queued", () => {
    const bg = task({ key: "bg", status: "done", background_jobs: held(1) });
    const run = task({ key: "run", status: "in_progress" });
    const q = task({ key: "q", status: "queued", queue_position: 0 } as Partial<Task>);
    expect(laneCountLabel("in_progress", [run, bg, q])).toBe("1 running · 1 queued · 1 background");
    expect(laneCountLabel("in_progress", [run, bg])).toBe("2");
  });

  it("answers the In Progress tick of the Status filter, not the Done one", () => {
    const t = task({ status: "done", background_jobs: held(1) });
    expect(taskMatches(t, { ...EMPTY_FILTERS, statuses: ["in_progress"] })).toBe(true);
    expect(taskMatches(t, { ...EMPTY_FILTERS, statuses: ["done"] })).toBe(false);
  });
});

describe("Sort by: Created", () => {
  const T = Date.parse("2026-10-16T15:00:00");
  const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const row = (over: Partial<Task>): Task => task({ messages: [], ...over }, 0);
  const rows: Task[] = [
    row({ key: "old", started: sec("2026-10-01T09:00:00"), last_active: sec("2026-10-16T14:50:00") }),
    row({ key: "new", started: sec("2026-10-15T09:00:00"), last_active: sec("2026-10-02T09:00:00") }),
    row({ key: "noStart", started: 0, last_active: sec("2026-10-10T09:00:00") }),
  ];
  it("createdAt falls back to last_active, then 0", () => {
    expect(createdAt(rows[0]!)).toBe(sec("2026-10-01T09:00:00"));
    expect(createdAt(rows[2]!)).toBe(sec("2026-10-10T09:00:00"));
    expect(createdAt(row({ started: undefined, last_active: 0 }))).toBe(0);
  });
  it("within one lane rows order by creation, newest first; ties keep input order; last_active fallback", () => {
    expect(sortForList(rows, T, "created").map((t) => t.key)).toEqual(["new", "noStart", "old"]);
    const tie = [row({ key: "a", started: 100 }), row({ key: "b", started: 100 }), row({ key: "c", started: 100 })];
    expect(sortForList(tie, T, "created").map((t) => t.key)).toEqual(["a", "b", "c"]);
  });
  it("keeps the status lanes: a Done task created today sorts below older In Progress and Blocked ones", () => {
    const rs = [
      row({ key: "doneNew", status: "done", started: sec("2026-10-16T14:00:00") }),
      row({ key: "runOld", status: "in_progress", live: true, started: sec("2026-10-01T09:00:00") }),
      row({ key: "blockedOld", status: "blocked", started: sec("2026-10-02T09:00:00") }),
    ];
    const keys = sortForList(rs, T, "created").map((t) => t.key);
    expect(keys.indexOf("runOld")).toBeLessThan(keys.indexOf("blockedOld"));
    expect(keys.indexOf("blockedOld")).toBeLessThan(keys.indexOf("doneNew"));
  });
  it("an archived task created most recently still sorts last", () => {
    const rs = [
      row({ key: "arch", status: "archived", started: sec("2026-10-16T14:00:00") }),
      row({ key: "done", status: "done", started: sec("2026-10-01T09:00:00") }),
    ];
    expect(sortForList(rs, T, "created").map((t) => t.key)).toEqual(["done", "arch"]);
  });
  it("within Blocked an older needs-attention task stays above a newer blocked one", () => {
    const rs = [
      row({ key: "blockedNew", status: "blocked", started: sec("2026-10-15T09:00:00") }),
      row({ key: "attnOld", status: "needs_attention", started: sec("2026-10-01T09:00:00") }),
    ];
    expect(sortForList(rs, T, "created").map((t) => t.key)).toEqual(["attnOld", "blockedNew"]);
  });
  it("orders each lane by creation inside the lane", () => {
    const rs = [
      row({ key: "d1", status: "done", started: 100 }),
      row({ key: "d2", status: "done", started: 300 }),
      row({ key: "d3", status: "done", started: 0, last_active: 200 }),
    ];
    expect(sortForList(rs, T, "created").map((t) => t.key)).toEqual(["d2", "d3", "d1"]);
  });
  it("the default argument is today's order", () => {
    expect(sortForList(rows, T).map((t) => t.key)).toEqual(sortForList(rows, T, "changed").map((t) => t.key));
  });
  it("time buckets use the creation time", () => {
    const g = groupRows(sortForList(rows, T, "created"), "time", "", T, "created");
    expect(g.map((x) => [x.label, x.rows.map((r) => r.key)])).toEqual([
      ["Yesterday", ["new"]],
      ["This week", ["noStart"]],
      ["Earlier", ["old"]],
    ]);
    const none = groupRows([row({ key: "z", started: 0, last_active: 0 })], "time", "", T, "created");
    expect(none.map((x) => x.label)).toEqual(["No date"]);
  });
  it("project sections order by newest created", () => {
    const rs = [
      row({ key: "a", project: "/p/a", started: 100, last_active: 9000 }),
      row({ key: "b", project: "/p/b", started: 500, last_active: 200 }),
    ];
    expect(groupRows(rs, "project", "", T, "created").map((g) => g.label)).toEqual(["b", "a"]);
  });
  it("the time cell prints the creation stamp", () => {
    const w = taskWhenFor(rows[0]!, T, "created");
    expect(w.kind).toBe("created");
    expect(w.title.startsWith("Created ")).toBe(true);
    expect(taskWhenFor(rows[0]!, T).kind).toBe(taskWhen(rows[0]!, T).kind);
  });
  it("readTaskSort: garbage and a blocked store give 'changed'", () => {
    const store = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    expect(readTaskSort()).toBe("changed");
    store.set(TASKS_SORT_KEY, "banana");
    expect(readTaskSort()).toBe("changed");
    writeTaskSort("created");
    expect(readTaskSort()).toBe("created");
    (globalThis as any).localStorage = { getItem: () => { throw new Error("blocked"); } };
    expect(readTaskSort()).toBe("changed");
    delete (globalThis as any).localStorage;
  });
});

describe("the Detailed view (once called workspace)", () => {
  it("is labelled Detailed and written as ?view=detailed", () => {
    expect(VIEW_LABELS.detailed).toBe("Detailed");
    expect(viewUrl("/tasks", "", "detailed")).toBe("/tasks?view=detailed");
    expect(viewFromSearch("?view=detailed")).toBe("detailed");
  });
  it("the old ?view=workspace, a stored tab and a stored filter row still resolve to it", () => {
    expect(viewFromSearch("?view=workspace")).toBe("detailed");
    expect(parseViewTabs(["list", "workspace", "detailed"])).toEqual(["list", "detailed"]);
    expect(parseViewTabs(JSON.stringify(["workspace"]))).toEqual(["detailed"]);
    const row = { workspace: { statuses: [], projects: ["/p"] } };
    expect(Object.keys(parseViewFilters(JSON.stringify(row)))).toEqual(["detailed"]);
  });
});

describe("taskChatTarget — the peek's chat runs where Open's does", () => {
  const base = { target: "", project: "/u/Fused/canvas/custom/T", session_id: "s1" };
  const canvas = (file: string) => ({ env: "custom" as const, name: "T", file });

  it("a canvas NODE task chats on the clone folder, not the node file", () => {
    // The node file may be gone (a turn split it): the canvas page's chat runs
    // on the clone (`CanvasWorkspace` file={dir}), so the peek must too.
    expect(
      taskChatTarget({ ...base, target: "/u/Fused/canvas/custom/T/hex.py", canvas: canvas("hex.py") }),
    ).toBe("/u/Fused/canvas/custom/T");
  });

  it("a canvas CLONE task chats on the clone itself", () => {
    expect(taskChatTarget({ ...base, target: "/u/Fused/canvas/custom/T/", canvas: canvas("") })).toBe(
      "/u/Fused/canvas/custom/T",
    );
  });

  it("a queued canvas row keeps the explorer's target (`opensCanvas`)", () => {
    const t = "/u/Fused/canvas/custom/T/hex.py";
    expect(taskChatTarget({ ...base, session_id: "", target: t, canvas: canvas("hex.py") })).toBe(t);
  });

  it("otherwise the door's own `where`: entry, then target, then project", () => {
    expect(taskChatTarget({ ...base, target: "/a", entry: "/a/index.html" })).toBe("/a/index.html");
    expect(taskChatTarget({ ...base, target: "/a/b.py" })).toBe("/a/b.py");
    expect(taskChatTarget({ ...base, target: "" })).toBe(base.project);
  });
});

describe("taskHomeTarget — the panel's ← lands on the chat's own home (D1718)", () => {
  const base = { target: "", project: "/u/Fused/canvas/custom/T", session_id: "s1" };
  const canvas = (file: string) => ({ env: "custom" as const, name: "T", file });

  it("an app folder's chat lands on the folder, not the entry page it runs on", () => {
    const app = { project: "/u/app/a", target: "/u/app/a", entry: "/u/app/a/index.html", session_id: "s1" };
    expect(taskChatTarget(app)).toBe("/u/app/a/index.html");
    expect(taskHomeTarget(app)).toBe("/u/app/a");
  });

  it("a file chat lands on its file, a folder chat on its folder", () => {
    expect(taskHomeTarget({ ...base, project: "/u/app/a", target: "/u/app/a/index.html" })).toBe("/u/app/a/index.html");
    expect(taskHomeTarget({ ...base, project: "/u/f", target: "/u/f/" })).toBe("/u/f");
  });

  it("a canvas node's chat lands on the node the server resolved, a whole canvas's on the clone", () => {
    expect(taskHomeTarget({ ...base, target: "/u/Fused/canvas/custom/T/hex.py", canvas: canvas("hex.py") })).toBe(
      "/u/Fused/canvas/custom/T/hex.py",
    );
    expect(taskHomeTarget({ ...base, target: "/u/Fused/canvas/custom/T/", canvas: canvas("") })).toBe(
      "/u/Fused/canvas/custom/T",
    );
  });

  it("a node reached through a link lands on the node in the clone", () => {
    expect(taskHomeTarget({ ...base, target: "/u/alias.py", canvas: canvas("hex.py") })).toBe(
      "/u/Fused/canvas/custom/T/hex.py",
    );
  });
});

describe("taskChatDoor — a Tasks tab's press, as the workspace panel opens it (SPEC §56 WS-49)", () => {
  it("a run task's chat, on the folder its chat runs on, with its session and a message's turn", () => {
    const ran = task({ session_id: "s1", entry: "/Users/me/Desktop/fused/index.html" }, 0);
    expect(taskChatDoor(ran)).toBe("/explorer/view/Users/me/Desktop/fused/index.html?_side=claude&session_id=s1");
    expect(taskChatDoor(ran, "m:1")).toBe("/explorer/view/Users/me/Desktop/fused/index.html?_side=claude&session_id=s1&msg=m%3A1");
  });
  it("a canvas task's chat is its clone's, never the canvas page", () => {
    const c = task({ session_id: "s2", target: "/Users/me/Fused/canvas/prod/demo", canvas: { env: "prod", name: "demo", file: "" } as Task["canvas"] }, 0);
    expect(taskChatDoor(c)).toBe("/explorer/view/Users/me/Fused/canvas/prod/demo?_side=claude&session_id=s2");
  });
  it("a chat's own waiting work opens by its entry", () => {
    const waiting = task({ key: "pending:e1", session_id: "", status: "queued", entry_origin: "chat" }, 0);
    expect(taskChatDoor(waiting)).toBe("/explorer/view/Users/me/Desktop/fused?_side=claude&session_id=&queued=e1");
  });
  it("no conversation to open (a form's queued row): none — that press is the form's", () => {
    expect(taskChatDoor(task({ key: "pending:e2", session_id: "", status: "queued", entry_origin: "form" }, 0))).toBeNull();
    expect(taskChatDoor(task({ key: "pending:e3", session_id: "", status: "upcoming" }, 0))).toBeNull();
  });
});

describe("a web chat's site in the Project filter (D1816)", () => {
  const dir = "/ws/browser/Personal";
  const site = (host: string, d = dir) => `${d}/${host}.fusedsite`;
  const web = { profile: "bp_1", profile_name: "Personal", site: "x" } as unknown as Task["web"];
  const chat = (key: string, host: string | null, d = dir) =>
    task({ key, session_id: key, project: d, target: host ? site(host, d) : d, web });
  const rows = [
    chat("r1", "reddit.com"),
    chat("r2", "reddit.com"),
    chat("g", "github.com"),
    chat("gone", null),
    chat("w", "reddit.com", "/ws/browser/Work"),
    task({ key: "code", project: "/me/code", target: "/me/code/a.py" }),
  ];
  const kept = (projects: string[]) => filterTasks(rows, { ...EMPTY_FILTERS, projects }).map((t) => t.key).sort();

  it("a web chat's site is its origin's file; no other task has one, nor one whose file is gone", () => {
    expect(rows.map(taskSite)).toEqual([
      site("reddit.com"),
      site("reddit.com"),
      site("github.com"),
      null,
      site("reddit.com", "/ws/browser/Work"),
      null,
    ]);
  });

  it("each site once, right after its profile; the New task form's list keeps the folders alone", () => {
    expect(projectFilterOptions(rows)).toEqual([
      "/me/code",
      dir,
      site("github.com"),
      site("reddit.com"),
      "/ws/browser/Work",
      site("reddit.com", "/ws/browser/Work"),
    ]);
    expect(projectOptions(rows)).toEqual(["/me/code", dir, "/ws/browser/Work"]);
  });

  it("reads as the place tag does, and answers a search by it", () => {
    expect(projectName(site("reddit.com"))).toBe("Personal / reddit.com");
    expect(projectName("/me/code")).toBe("code");
    expect(projectMatches(site("reddit.com"), "reddit")).toBe(true);
    expect(projectMatches(site("reddit.com"), "browser")).toBe(false);
  });

  it("the profile keeps all its chats, a site its own", () => {
    expect(kept([dir])).toEqual(["g", "gone", "r1", "r2"]);
    expect(kept([site("reddit.com")])).toEqual(["r1", "r2"]);
    expect(kept([site("github.com"), "/me/code"])).toEqual(["code", "g"]);
  });

  it("a web chat's pill names its site and stands for that entry; with the file gone, its profile", () => {
    expect([rows[0]!, rows[3]!, rows[5]!].map(chipSite)).toEqual(["reddit.com", null, null]);
    expect([rows[0]!, rows[3]!, rows[5]!].map(chipEntry)).toEqual([site("reddit.com"), dir, "/me/code"]);
  });

  it("a site's pill is lit by its own entry or its whole profile, and its press lets both go", () => {
    const pill = site("reddit.com");
    expect(heldProjects(pill, [pill, dir, site("github.com"), "/me/code"])).toEqual([pill, dir]);
    expect(heldProjects(pill, [site("github.com"), site("reddit.com", "/ws/browser/Work"), "/ws/browser/Work"])).toEqual([]);
  });

  it("a folder's pill stands for its folder; a profile's for its chosen sites too", () => {
    expect(heldProjects(dir, [site("reddit.com"), "/me/code"])).toEqual([site("reddit.com")]);
    expect(heldProjects(dir, [dir, site("github.com")])).toEqual([dir, site("github.com")]);
    expect(heldProjects(dir, [site("reddit.com", "/ws/browser/Work")])).toEqual([]);
    expect(heldProjects("/me/code", ["/me/code/a", "/me/code"])).toEqual(["/me/code"]);
  });
});
