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
  DRAFT_CHIP,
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
  projectOptions,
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
  taskRunIntent,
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

  it("is what the List's thread rows ask THROUGH — messageState wraps it", () => {
    // The rows stopped asking `threadTone` directly on 2026-09-12: they need the
    // one distinction it cannot make (a `pending` message whose FOLDER is busy is
    // queued; one whose time has not come is merely scheduled), and the archive
    // cascade this describes still applies underneath because `messageState`
    // calls it.
    expect(VIEWS).toContain("const tone = messageState(task, m, queueOn);");
    expect(LIB).toContain("const tone = threadTone(task, m);");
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

  it("is drawn on all three surfaces and said by their rings", () => {
    const VIEWS_SRC = readFileSync(join(SHELL, "ScheduleTaskViews.tsx"), "utf8");
    const CARDS_SRC = readFileSync(join(SHELL, "TaskCards.tsx"), "utf8");
    expect(VIEWS_SRC.match(/const asking = attentionCaption\(task\);/g)).toHaveLength(2);
    // The caption spends the row's press like the limit's and the job badge's
    // (CodeRabbit, #1741): a click on it opens the chat, never a dead run of px.
    expect(VIEWS_SRC).toContain('<span className="tasks-row-queue" data-hint={asking} {...pressRow}>');
    expect(VIEWS_SRC).toContain('{asking && <span className="tasks-card-queue"><Highlight text={asking} /></span>}');
    expect(VIEWS_SRC).toContain('<StatusIcon status="needs_attention" label={asking || undefined} />');
    expect(VIEWS_SRC.match(/label=\{asking \|\| undefined\}/g)).toHaveLength(2);
    expect(CARDS_SRC).toContain("const asking = attentionCaption(task);");
    expect(CARDS_SRC).toContain('{asking && <span className="task-card-limit"><Highlight text={asking} /></span>}');
    expect(CARDS_SRC).toContain("label={asking || undefined}");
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
    // ONE 8px CENTRE, in the page's "your attention is owed" hue — not a second
    // glyph to learn, and it outranks the unread fill by sitting after it.
    const dot = block(SCHEDULE_CSS, ".schedule-ring--draft-held::after");
    expect(dot).toContain("width: 8px");
    expect(dot).toContain("background: var(--status-failed)");
    expect(SCHEDULE_CSS.indexOf(".schedule-ring--unread::after"))
      .toBeLessThan(SCHEDULE_CSS.indexOf(".schedule-ring--draft-held::after"));
    // Drawn by the two surfaces a settled task is SCANNED on, from one rule.
    // …and the List's stands down while the side peek holds that row's draft
    // (tasks-lib.draftHeldByPeek): the composer one pane over is showing it.
    expect(VIEWS).toContain("draftHeld={draftRing(task) && !heldInPeek}");
    expect(readFileSync(join(SHELL, "TaskCards.tsx"), "utf8"))
      .toContain("draftHeld={draftRing(task) && !heldInPeek}");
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

  it("the Board turns that action into draft-run's call", () => {
    expect(VIEWS).toContain('} else if (action.kind === "send-draft") {');
    expect(VIEWS).toContain("entryId: await runRowDraftNow(task, action),");
    // …and warns before the card lands, like every other drop that sends.
    expect(VIEWS).toContain('"send-draft": {');
    // CREATED, THEN FIRED — the drop landed the card in In Progress, so the
    // message goes now rather than at the scheduler's next tick.
    expect(VIEWS).toContain('kind: "run-now",');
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
    // The Board turns that action into the one call that knows the form's shape.
    expect(VIEWS).toContain('} else if (action.kind === "run-draft") {');
    expect(VIEWS).toContain(
      'await performRun({ kind: "run-now", entryId: await runDraftNow(task) });',
    );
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

  it("is the call the Board makes, and it sends no lane", () => {
    // The handler's own half of the rule, read out of the source: one call over
    // the task key, and the `lane` the drop was made on is not in it.
    const from = VIEWS.indexOf('const drop = async (lane: BoardLane');
    const handler = VIEWS.slice(from, VIEWS.indexOf("onReload();", from));
    expect(handler).toContain('action.kind === "unarchive"');
    // Through the shared helper — one call over the task key, and the `lane` the
    // drop was made on is not in it.
    expect(handler).toContain("performUnarchive(task.key)");
    expect(handler).not.toMatch(/performUnarchive\(task\.key,/);
    expect(VIEWS).toContain("async function performUnarchive(key: string)");
    expect(VIEWS).toContain("await unarchiveTask(key)");
    // And it says NOTHING on success (Akshil, 2026-09-21): the ring redrawing
    // is the receipt, on the List, the card and the drag alike.
    expect(VIEWS).not.toContain("Unarchived — back in");
    expect(VIEWS).not.toContain("Nothing to unarchive");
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

// ---- where the marks are drawn -------------------------------------------------
// Three claims the pure half cannot hold on its own: WHICH END of a row the
// unread count is at, whether the task row's ring and its thread's dots are one
// column, and what each mark is painted in. All three were the bug at some point,
// so all three are read out of the source rather than left to a screenshot.

const SHELL = import.meta.dir;
const VIEWS = readFileSync(join(SHELL, "ScheduleTaskViews.tsx"), "utf8");
/** VIEWS without the Open door's hand-off of a started thread to the side panel
 *  (#2770) — the one `taskHref(` call the file makes, and not a row's open arm. */
const VIEWS_BUT_OPEN_DOOR = VIEWS.split(
  "openPlaceAndChat(task, task.session_id ? taskHref(task) : null)",
).join("");
/** The third view. It renders the SAME StatusIcon, which is the only reason the
 *  three can be held to one vocabulary at all. */
const CALENDAR = readFileSync(join(SHELL, "ScheduleCalendar.tsx"), "utf8");
/** The pure half's own source, for the handful of claims that are about HOW a rule
 *  is decided (which field it reads) rather than what it answers. */
const LIB = readFileSync(join(SHELL, "tasks-lib.ts"), "utf8");
/** The page that owns the poll and hands the three views their tasks — read for
 *  the claims that are about what it PASSES DOWN, which no view can check alone. */
const SCHEDULED = readFileSync(join(SHELL, "Scheduled.tsx"), "utf8");

const TASKS_CSS = readFileSync(join(SHELL, "../styles/tasks.css"), "utf8");
const SCHEDULE_CSS = readFileSync(join(SHELL, "../styles/schedule.css"), "utf8");
const TOKENS_CSS = readFileSync(join(SHELL, "../styles/tokens.css"), "utf8");
/** The settings page's stylesheet, read for ONE rule: `.prefs-section button`,
 *  which skins every unarmoured button on this page too (Scheduled draws the
 *  whole view inside a `.prefs-section`) and is the opponent several rules in
 *  tasks.css exist to outrank. */
const PREFS_CSS = readFileSync(join(SHELL, "../styles/preferences.css"), "utf8");
/** The server's own shape of a task — read for the one claim that is about the
 *  MODEL surviving a change to how it is drawn. */
const API_TYPES = readFileSync(join(SHELL, "../platform/lib/api.ts"), "utf8");
const REDUCED_MOTION_CSS = readFileSync(
  join(SHELL, "../styles/reduced-motion.css"),
  "utf8",
);

describe("the calendar popover's slim rows", () => {
  // 2026-08-19 (Akshil). The popover was carrying four things per occurrence —
  // ring, time, the body's first line, a queue/late note — plus a per-row
  // skip/cancel button and a ↻ in the header. A row is ring + time now, and
  // these pins hold each removal so a well-meaning "restore the preview" edit
  // has to argue with the design rather than just re-typing a className. The
  // stylesheets are read stripped of comments: each mark's history is
  // deliberately still written down where its rule used to live.
  const css = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");

  it("prints no message body and no note in the row's ink", () => {
    // The body was most often the panel's own title echoed; the note's words
    // still exist — schedule-lib.msgNote feeds the row's title tooltip — so
    // msgNote must stay CALLED even though its class is gone from the markup.
    expect(CALENDAR).not.toContain('"schedule-cal-msg-body"');
    expect(CALENDAR).not.toContain('"schedule-cal-msg-note"');
    expect(CALENDAR).toContain("msgNote(m, kind)");
    expect(CALENDAR).toMatch(/title=\{\[t\.toLocaleString\(\), status\.label, note\]/);
    for (const src of [SCHEDULE_CSS, TASKS_CSS]) {
      expect(css(src)).not.toContain("schedule-cal-msg-body");
      expect(css(src)).not.toContain("schedule-cal-msg-note");
    }
  });

  it("offers no per-row skip/cancel, and no held spinner standing in for one", () => {
    // "let us hide skip for now." The spinner's only argument was holding the
    // button's 24px box so the row did not jump queued → sending — no button,
    // no box. The row's one press is the row itself, which must survive.
    expect(CALENDAR).not.toContain("schedule-cal-msg-act");
    expect(CALENDAR).not.toContain('"schedule-cal-msg-held"');
    expect(CALENDAR).not.toContain("ICON_STARTING");
    expect(CALENDAR).toContain('className={"schedule-cal-msg-open"');
    for (const src of [SCHEDULE_CSS, TASKS_CSS]) {
      expect(css(src)).not.toContain("schedule-cal-msg-act");
      expect(css(src)).not.toContain("schedule-cal-msg-held");
    }
  });

  it("says the recurrence and the folder as ONE muted line, not icon rows", () => {
    // "Every 2 weeks on Monday · /path/to/folder" — the separator is markup, so
    // it can be omitted when either side is absent, and the header's ↻ is gone
    // because this line already says it in words.
    expect(CALENDAR).toContain('className="schedule-pop-meta"');
    expect(CALENDAR).not.toContain("schedule-pop-rows");
    expect(CALENDAR).not.toContain("schedule-cal-pop-rep");
    expect(CALENDAR).not.toContain("ICON_REPEAT");
    expect(css(SCHEDULE_CSS)).not.toContain("schedule-cal-pop-rep");
    expect(css(SCHEDULE_CSS)).toContain(".schedule-pop-meta");
  });

  it("keeps the thread as one continuous list under the one day header", () => {
    // "Earlier in this thread" was a second labelled block; with rows slimmed
    // to ring + time the label outweighed what it introduced. The day split
    // itself survives in threadForDay (tested in schedule-lib.test.ts) and in
    // the ink: the day's rows print clock times, the rest print dates.
    expect(CALENDAR).not.toContain("Earlier in this thread");
    expect(CALENDAR).toMatch(
      /\{today\.map\(\(m\) => row\(m, true\)\)\}\s*\{rest\.map\(\(m\) => row\(m, false\)\)\}/,
    );
  });
});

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
  it("is the status ring's filled centre, and NOTHING else anywhere on the page", () => {
    // 2026-08-18. Every earlier mark is gone — the numeric pill (`.tasks-count`),
    // the grey dot that replaced it (`UnreadDot` / `.tasks-dot`), and the
    // calendar's own blue disc (`.schedule-cal-msg-unread`) — rather than one of
    // them being left orphaned beside the ring that took the job. The stylesheets
    // are read stripped of comments, because each mark's history is deliberately
    // still written down where it used to live.
    const css = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const src of [VIEWS, CALENDAR]) {
      expect(src).not.toContain("function UnreadDot(");
      expect(src).not.toContain("<UnreadDot");
      expect(src).not.toContain("UnreadPill");
      expect(src).not.toContain('className="tasks-count"');
      expect(src).not.toContain('className="tasks-dot"');
      expect(src).not.toContain('className="schedule-cal-msg-unread"');
    }
    for (const src of [TASKS_CSS, SCHEDULE_CSS]) {
      expect(css(src)).not.toContain("tasks-count");
      expect(css(src)).not.toContain("tasks-dot");
      expect(css(src)).not.toContain("schedule-cal-msg-unread");
    }
  });

  it("gates that centre on UNREAD ALONE — every lane, with the one exception that carries its own glyph", () => {
    // The dot used to be drawn on every Done and Failed ring and meant "this is
    // over"; it now means "not looked at", and the selector names no lane.
    //
    // It DID name two for a few hours on 2026-08-18, on the reasoning that
    // nothing is unread before it has finished. QA found the hole the same day: a
    // recurring or rescheduled task sits in Upcoming, its next run ahead of it,
    // while its thread still holds output from a past run nobody has read. The
    // ring got `--unread` and a tooltip saying "1 unread", and no rule matched, so
    // it was drawn hollow — a tooltip contradicting the glyph it hangs on.
    //
    // The ONE lane allowed beside `--unread` is `needs_attention`, and only to
    // YIELD: that ring draws a "!" in the same 8px, and the glyph is the mark in
    // every view (the next test). It is not a hollow ring under an unread
    // tooltip — it is a ring with something else in the middle.
    const css = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(SCHEDULE_CSS).toMatch(/\n\.schedule-ring--unread::after \{/);
    // No OTHER lane may appear beside `--unread` on that pseudo, in either file:
    // that is the exact shape of the bug, and it is the shape a well-meaning "the
    // dot only makes sense on Done" edit would reintroduce.
    for (const src of [TASKS_CSS, SCHEDULE_CSS]) {
      const lanes = [...css(src).matchAll(/\.schedule-ring--([a-z_]+)\.schedule-ring--unread::after|\.schedule-ring--unread\.schedule-ring--([a-z_]+)::after/g)]
        .map((m) => m[1] ?? m[2]);
      expect(new Set(lanes)).toEqual(new Set(src === SCHEDULE_CSS ? ["needs_attention"] : []));
      // ...and no UNGATED one either, which would re-fill every read ring.
      expect(css(src)).not.toMatch(/\.schedule-ring--(done|failed)::after/);
    }
    // One rule, once. tasks.css used to restate it for the Failed lane it added;
    // with no lane in the selector there is nothing left for it to widen, and a
    // second copy would only ever go stale.
    expect(css(TASKS_CSS)).not.toContain("schedule-ring--unread::after");
    // Three times in schedule.css and no more: the rule itself, the calendar's
    // size override for its 11px ring — which has to track the same selector or a
    // popover row keeps an 8px dot in an 11px ring — and the waiting ring's yield.
    expect((css(SCHEDULE_CSS).match(/\.schedule-ring--unread::after/g) ?? []).length).toBe(3);
    expect(css(SCHEDULE_CSS)).toContain(".schedule-cal-popover .schedule-ring--unread::after");
  });

  it("draws the waiting \"!\" the same in every view — it replaces the unread fill", () => {
    // The two marks share the ring's 8px middle. Stacking them (a knocked-out
    // glyph on a filled disc) made a List row and a Board card show two different
    // icons for the SAME waiting task, because only one of them carried
    // `--unread` (Akshil, 2026-09-03). So on a waiting ring the "!" is the whole
    // mark and the fill yields — the one lane-qualified exception to the
    // `--unread`-alone gate, written out as such in schedule.css.
    // A real ELEMENT and not a pseudo: a ring has two pseudos and this component
    // had already spent both — `::after` is the fill, `::before` is the
    // `[data-tip]` count tooltip every CONTAINER ring carries — so a `::before`
    // of ours lost on exactly the rows that matter (bugbot, PR #969).
    expect(VIEWS).toContain('<span className="schedule-ring-bang" aria-hidden="true">!</span>');
    expect(SCHEDULE_CSS).not.toContain(".schedule-ring--needs_attention::before");
    const mark = block(SCHEDULE_CSS, ".schedule-ring-bang");
    expect(mark).toContain("position: absolute");
    expect(mark).toContain("color: currentColor");
    // No knockout any more — nothing is under the glyph to knock it out of.
    expect(SCHEDULE_CSS).not.toContain(".schedule-ring--unread > .schedule-ring-bang");
    const yields = block(SCHEDULE_CSS, ".schedule-ring--needs_attention.schedule-ring--unread::after");
    expect(yields).toContain("content: none");
    // The ring is `position: relative`, which is what makes the glyph's inset
    // mean anything at all.
    expect(block(SCHEDULE_CSS, ".schedule-ring")).toContain("position: relative");
  });

  it("fills a TASK row's ring from its whole thread, and names the count", () => {
    // The row's ring is the one mark now: hue for the lane, shape for read-state.
    // `unread` is the MERGED count this render is drawing (taskUnread over the
    // held thread), so the ring hollows on the row's own press rather than on the
    // next poll — the same number that used to feed the dot.
    expect(ROW).toMatch(
      /<StatusIcon\s+status=\{taskColumn\(task\)\}\s+failed=\{ringFailed\(task\)\}\s+label=\{asking \|\| undefined\}\s+unread=\{unread > 0\}\s+count=\{unread\}\s+draftHeld=\{draftRing\(task\) && !heldInPeek\}\s+background=\{liveJobRow\(task\)\}\s+icon=\{task\.icon_slot\}\s*\/>/,
    );
    // Nothing trails the title any more: the ring leads the row, the title
    // follows, and the next thing is the live ping.
    expect(ROW).not.toContain("<UnreadDot");
    expect(ROW.indexOf("<StatusIcon")).toBeLessThan(ROW.indexOf('"tasks-title"'));
  });

  it("fills a MESSAGE row's ring, and gives a leaf no count to say", () => {
    // The same glyph one indent in, so the thread and the task it hangs under
    // speak one dialect. NO `count`: a leaf's dot already means "unread", and
    // "1 unread" on hover is a caption for a symbol that needs none.
    expect(THREAD).toMatch(
      /<StatusIcon\s+status=\{tone\.column\}\s+failed=\{tone\.failed\}\s+label=\{tone\.label\}\s+unread=\{isNew\}\s*\/>/,
    );
    expect(THREAD).not.toContain("count={");
    // Bold body stays — the fact is worth stating twice in a thread of twenty,
    // once in the mark and once in the weight.
    expect(TASKS_CSS).toMatch(/\.tasks-msg\.is-unread \.tasks-msg-body \{[^}]*font-weight: 600/);
  });

  it("gives a board card BOLD TITLE instead, because any mark repeats the lane", () => {
    // Three arrangements, all 2026-08-18, each a fix for the last. The ring's own
    // centre put back the repetition the ring's suppression exists to remove. A
    // `.tasks-news` dot leading the head stopped repeating the lane but spent a
    // whole glyph on a card that is three short lines — the crowding again, in a
    // new place. So it is the TITLE'S WEIGHT: bold unread, normal read, no mark.
    expect(CARD).not.toContain("const ring =");
    expect(CARD).not.toContain("tasks-news");
    expect(SCHEDULE_CSS.replace(/\/\*[\s\S]*?\*\//g, "")).not.toContain("tasks-news");
    expect(CARD).toContain(
      '<span className={"schedule-tv-card-title" + (unread > 0 ? " is-unread" : "")}>',
    );
    expect(block(SCHEDULE_CSS, ".schedule-tv-card-title.is-unread")).toContain(
      "font-weight: 600",
    );
    // The head is down to the id and the exception ring — nothing else in it.
    const head = CARD.slice(
      CARD.indexOf('<span className="schedule-tv-card-head">'),
      CARD.indexOf('className={"schedule-tv-card-title"'),
    );
    expect(head).toContain("<IdChip");
    expect(head).toContain(": failedOffLane && <StatusIcon status={lane} failed />}");
    // THREE, and all are the same exception: the ring is drawn when the card's
    // status is not all its lane says — a broken run filed elsewhere, a waiting
    // one drawn inside Blocked, and a finished card with a live background job
    // drawn In Progress (tasks-lib.liveJobRow). One arm renders, never two (one
    // ternary chain).
    expect((CARD.match(/<StatusIcon/g) ?? []).length).toBe(3);
    // The SAME mark this page already uses one level down, so a card and an unread
    // message row make the same claim the same way.
    expect(TASKS_CSS).toMatch(
      /\.tasks-msg\.is-unread \.tasks-msg-body \{[^}]*font-weight: 600/,
    );
    // …and on a List row and a Cards-wall card too (Akshil, 2026-10-23: bold
    // while unread, weight 400 once read) — the weight is the same claim on every
    // surface, and it replaced the recap/message weight split.
    expect(ROW).toContain('(unread > 0 ? " is-unread" : "")');
    expect(block(TASKS_CSS, ".tasks-title")).toContain("font-weight: 400");
    expect(block(TASKS_CSS, ".tasks-title.is-unread")).toContain("font-weight: 600");
    expect(TASKS_CSS).not.toContain(".tasks-title.is-recap");
    expect(CARDS).toContain('className={"task-card-title" + (task.unread > 0 ? " is-unread" : "")}');
    expect(block(CARDS_CSS, ".task-card-title")).toContain("font-weight: 400");
    expect(block(CARDS_CSS, ".task-card-title.is-unread")).toContain("font-weight: 600");
    // …and says it: weight is not in the accessibility tree (CodeRabbit, #1913).
    expect(CARDS).toContain("${task.unread > 0 ? `, ${taskUnreadLabel(task.unread)}` : \"\"}");
    // ...and the title is still a title: the words, then nothing an eye can see.
    // The words are `cardTitleLine`'s (tasks-lib) — the reader's newest
    // message, else the task's name — the same function the List row and the
    // Cards wall ask.
    expect(CARD).toMatch(
      /className=\{"schedule-tv-card-title"[^}]*\}>\s*<Highlight text=\{line\.text \|\| "\(untitled\)"\} \/>/,
    );
    // WEIGHT IS NOT A FACT A SCREEN READER HAS (bugbot, PR #596): bold is the whole
    // visual signal and `font-weight` never reaches the accessibility tree, so the
    // words are added in a clipped span. Real text, not an aria-label — the card is
    // a <button> whose name is computed from its contents, so this lands in that
    // name after the title instead of replacing the id and title with a count.
    expect(CARD).toContain(
      '<span className="tasks-said">{`, ${taskUnreadLabel(unread)}`}</span>',
    );
    expect(CARD).not.toMatch(/<button[^>]*aria-label=\{[^}]*unread/);
    // Hidden from the EYE and not from the TREE: `display: none` and
    // `visibility: hidden` would drop the node from both, which is the very bug.
    const said = block(TASKS_CSS, ".tasks-said");
    expect(said).toContain("clip-path: inset(50%)");
    expect(said).toContain("position: absolute");
    expect(said).not.toContain("display: none");
    expect(said).not.toContain("visibility: hidden");
    // Without this a 1px box wraps one character per line, which some readers
    // announce as spelling.
    expect(said).toContain("white-space: nowrap");
    // The wrapper that used to hold the title and a mark as flex siblings is still
    // GONE, along with both of its bugs.
    expect(VIEWS).not.toContain('className="schedule-tv-card-name"');
    expect(SCHEDULE_CSS.replace(/\/\*[\s\S]*?\*\//g, "")).not.toContain(
      "schedule-tv-card-name",
    );
  });

  it("fills a kanban group header's ring from the lane under it", () => {
    // Counted in CARDS (laneUnread), because a header stands over cards. It
    // matters most on a COLLAPSED lane, which is a 52px rail showing a ring, a
    // word and a total and would otherwise fill with news in silence — so both
    // the rail and the expanded head get it, from one reading.
    const board = VIEWS.slice(VIEWS.indexOf("export function TaskBoard("));
    expect(board).toContain("const news = laneUnread(lane, read);");
    expect(
      (board.match(/<StatusIcon status=\{col\.key\} unread=\{news > 0\} count=\{news\} \/>/g) ?? [])
        .length,
    ).toBe(2);
  });

  it("marks a calendar row with the very same ring, not a dialect of its own", () => {
    // This view had a 6px accent disc after the body: same fact, different colour,
    // different place, different element. Three views, one mark now — and no
    // count, because a popover row is a leaf like any other.
    expect(CALENDAR).toContain(
      "<StatusIcon status={status.column} failed={status.failed} unread={m.unread} />",
    );
    expect(CALENDAR).not.toContain("count={");
  });

  it("says 'N unread' on a container and stays silent on a leaf", () => {
    // The count is not lost, only unprinted: it is the ring's tooltip and part of
    // its accessible name, and ONLY where the mark stands for a number the ink
    // does not print. A leaf keeps the status word.
    expect(taskUnreadLabel(0)).toBeNull();
    expect(taskUnreadLabel(1)).toBe("1 unread");
    expect(taskUnreadLabel(211)).toBe("211 unread");
    const icon = VIEWS.slice(
      VIEWS.indexOf("export function StatusIcon("),
      VIEWS.indexOf("function IdentityChip("),
    );
    expect(icon).toContain("const many = taskUnreadLabel(count ?? 0);");
    expect(icon).toContain("aria-label={marks ? `${text}, ${marks}` : text}");
    // And it says it FAST. A native `title` is held back one to two seconds,
    // which for four characters is the same as not offering it; the count goes
    // to `data-tip`, drawn by CSS after 300ms.
    expect(icon).toContain('data-tip={many ?? ""}');
    // `title=""` and not "no title": an element without one lets the browser walk
    // UP for the ancestor's, and this sits inside a lane header ("Collapse Done")
    // and a row (the task's full title). A leaf, which has no count, keeps the
    // status word as an ordinary slow native tooltip.
    // (…unless its host captions it at once itself — `quiet`, the task
    // head's status seat, 2026-11-18.)
    expect(icon).toContain('title={many || quiet ? "" : text}');
  });

  it("SAYS unread even with no count, so a leaf's dot is not sight-only", () => {
    // bugbot, PR #596. The accessible name was extended only when `count` was set,
    // and every LEAF — the List's thread rows, the calendar's popover rows — passes
    // `unread` alone. So the dot was the only carrier of the fact, and it carried
    // it to nobody who could not see it: an unread Done row and a read one both
    // announced "Done".
    const icon = VIEWS.slice(
      VIEWS.indexOf("export function StatusIcon("),
      VIEWS.indexOf("function IdentityChip("),
    );
    // The count when there is one, the bare word when there is not, and NOTHING on
    // a hollow ring — a read mark has nothing to announce.
    expect(icon).toContain(
      "const said = many ?? (unread ? UNREAD_LABEL.toLowerCase() : null);",
    );
    // …joined with the row's OWN fact — an unsent draft — which is a different
    // thing from unread output and is announced ahead of it, being the one a
    // person can still act on.
    expect(icon).toContain('const marks = [draftHeld ? "unsent draft" : null, said]');
    expect(icon).toContain("aria-label={marks ? `${text}, ${marks}` : text}");
    // One word, one source: the same constant the message rows' marker speaks.
    expect(UNREAD_LABEL).toBe("Unread");
    expect(VIEWS).toMatch(/^import \{\n(?:.*\n)*?  UNREAD_LABEL,$/m);
    // The leaf call sites are exactly the ones this was invisible on, and they
    // still pass no count — the fix is in the component, not in what they hand it.
    expect(THREAD).toContain("unread={isNew}");
    expect(THREAD).not.toContain("count={");
    expect(CALENDAR).toContain("unread={m.unread}");
    expect(CALENDAR).not.toContain("count={");
  });

  it("never lets the failed flag relabel a waiting ring 'Blocked'", () => {
    // bugbot, PR #969. `failed` is set on a row whose earlier run broke, and it
    // stays set even after that same session parks on a fresh card — so a
    // needs_attention row can carry `failed` too. StatusIcon used to prefer the
    // flag unconditionally, announcing and tooltipping a waiting ring as
    // "Blocked" — mirror taskStatus's own refusal (schedule-lib.ts) so a row
    // still going never reads as one that broke.
    // The word is `statusRingWord`'s now (one copy for the ring and for a
    // host that captions the ring's seat itself, #2344), and the icon reads it.
    const word = VIEWS.slice(
      VIEWS.indexOf("export function statusRingWord("),
      VIEWS.indexOf("export function StatusIcon("),
    );
    expect(word).toContain('if (o.failed && o.status !== "needs_attention") return "Blocked";');
    const icon = VIEWS.slice(
      VIEWS.indexOf("export function StatusIcon("),
      VIEWS.indexOf("function IdentityChip("),
    );
    expect(icon).toContain("statusRingWord({ status, failed, background })");
  });

  it("draws that tooltip itself, on a delay, because the app has no component", () => {
    // There is no tooltip primitive in src/platform/ui — checked — and one built
    // for three call sites would be a portal, a positioner and a state machine to
    // say four characters. Two CSS rules instead, and they are two rules to delete
    // if a real one ever arrives.
    expect(SCHEDULE_CSS).toContain('[data-tip]:not([data-tip=""])::before');
    const tip = block(SCHEDULE_CSS, '[data-tip]:not([data-tip=""])::before');
    expect(tip).toContain("content: attr(data-tip)");
    expect(tip).toContain("position: absolute");
    // Invisible AND untargetable at rest — a 0-opacity panel over the row it
    // belongs to would eat that row's clicks.
    expect(tip).toContain("opacity: 0");
    expect(tip).toContain("visibility: hidden");
    expect(tip).toContain("pointer-events: none");
    // The delay is on the way IN only: a pointer crossing a column of rings must
    // not strobe a panel per row, and moving between two must not re-wait.
    expect(tip).not.toContain("transition-delay");
    const shown = block(
      SCHEDULE_CSS,
      '[data-tip]:not([data-tip=""]):hover::before',
    );
    expect(shown).toContain("transition-delay: 0.3s");
    expect(shown).toContain("opacity: 1");
    // Reachable by keyboard too, on the same rule.
    expect(SCHEDULE_CSS).toContain('[data-tip]:not([data-tip=""]):focus-visible::before');
    // Never drawn for an empty one, which is what every read mark carries.
    expect(SCHEDULE_CSS).not.toMatch(/\n\[data-tip\]::before/);
  });

  it("greys an UPCOMING row's title, and only its title", () => {
    // Akshil, 2026-08-18. The List is mostly history and the rows scheduled ahead
    // are the ones a reader is not being asked to read yet — so they recede
    // without leaving the list. The predicate is the lib's, asked once per row.
    expect(ROW).toContain('className={"tasks-title" + (ahead ? " is-upcoming" : "") + (unread > 0 ? " is-unread" : "")}');
    // …and a DRAFT row reads the same (Akshil, 2026-09-15): unsent words are
    // work further ahead than a scheduled run, in the same lane.
    expect(VIEWS).toContain("const ahead = isUpcomingTask(task) || isDraftTask(task);");
    // A colour TOKEN, not an opacity: opacity blends the words into whatever is
    // behind them and shifts with the row's hover fill, where the token is one
    // themed value and the one every other quiet thing on this page already uses.
    const faded = block(TASKS_CSS, ".tasks-title.is-upcoming");
    expect(faded).toContain("color: var(--fg-muted)");
    expect(faded).not.toContain("opacity");
    // The TITLE only. Fading a whole row is how this page says "archived", which
    // is a different fact with a lane of its own — and the time is precisely what
    // a reader wants from an upcoming row.
    expect(TASKS_CSS.replace(/\/\*[\s\S]*?\*\//g, "")).not.toMatch(
      /\.tasks-row\.is-upcoming/,
    );
    // ...and the weight is untouched, so the column of titles keeps one shape.
    expect(faded).not.toContain("font-weight");
  });

  it("cannot be clipped, because the card's title no longer clamps at all", () => {
    // The clamp was the cause of both earlier failures: nothing can flow after the
    // last word of a clipped box AND stay outside the clip, so it had to go rather
    // than be worked around a third time. A title now takes as many lines as it
    // needs and the card grows — accepted, and rare, because a card's title is the
    // session's short name and not the message it sends.
    const title = SCHEDULE_CSS.slice(
      SCHEDULE_CSS.indexOf(".schedule-tv-card-title {"),
      SCHEDULE_CSS.indexOf("}", SCHEDULE_CSS.indexOf(".schedule-tv-card-title {")),
    );
    expect(title).toBeTruthy();
    expect(title).not.toContain("line-clamp");
    expect(title).not.toContain("-webkit-box");
    expect(title).not.toContain("overflow: hidden");
    expect(title).not.toContain("text-overflow");
    expect(title).not.toContain("white-space");
    // Nothing between the pill and the card hides overflow either — a clip one
    // level out would lose the pill exactly as the clamp did. The chain is the
    // title, the card, and the wrapper the action strip is pinned against.
    for (const rule of [
      /\.schedule-tv-board \.schedule-tv-card,[\s\S]*?\n\}/,
      /\.tasks-card-wrap \{[\s\S]*?\n\}/,
    ] as const) {
      const src = rule.source.includes("card-wrap") ? TASKS_CSS : SCHEDULE_CSS;
      const block = src.match(rule)?.[0];
      expect(block).toBeTruthy();
      expect(block).not.toContain("overflow");
    }
    // The one guard kept from the clamped version, and now the only thing standing
    // between a 200-character unbroken token and a blown-out 260px column. It
    // outlives the mark whose clipping forced the clamp out: the title still
    // wraps, so it still needs this.
    expect(title).toContain("overflow-wrap: anywhere");
  });

  it("keeps the row's ONE flex spacer and adds no auto margin", () => {
    // Free space is split equally between every `auto` margin, so a second one
    // centres the right-hand group instead of pushing it to the end. Nothing may
    // smuggle one in as it crosses the row: the separation comes from the row's
    // `gap`, and `.tasks-grow` stays the only spacer on both kinds of row.
    expect((TASKS_CSS.match(/margin-left: auto/g) ?? []).length).toBe(0);
    expect(TASKS_CSS).toMatch(/\.tasks-grow\s*\{[^}]*flex: 1 1 auto/);
    expect(TASKS_CSS).toMatch(/\.tasks-row\s*\{[^}]*gap: var\(--tasks-row-gap\)/);
    expect(TASKS_CSS).toMatch(/\.tasks-msg\s*\{[^}]*gap: var\(--tasks-row-gap\)/);
    // The ring is a fixed-width flex item and carries no margin of its own on
    // either row — its spacing is the row's `gap`, on all three views.
    expect(SCHEDULE_CSS).toMatch(/\.schedule-ring\s*\{[^}]*flex: 0 0 16px/);
    expect(SCHEDULE_CSS).not.toMatch(/\.schedule-ring\s*\{[^}]*margin/);
    // ...and the row's own trailing time carries none either, for the same reason.
    expect(TASKS_CSS).not.toMatch(/\.tasks-row-time\s*\{[^}]*margin[^;]*auto/);
  });

  it("leaves a MESSAGE row opening on its ring and then saying its id", () => {
    // Everything between the ring and the id is gone: the reserved unread slot
    // (2026-08-17) and then the kind glyph (2026-08-18). A 12.5px line opens with
    // one mark and goes straight to the words.
    const thread = VIEWS.slice(VIEWS.indexOf('className={"tasks-msg"'));
    const ring = thread.indexOf("<StatusIcon");
    const id = thread.indexOf("<IdChip");
    const body = thread.indexOf('className="tasks-msg-body"');
    expect(ring).toBeGreaterThan(-1);
    expect(id).toBeGreaterThan(ring);
    expect(body).toBeGreaterThan(id);
    expect(body).toBeLessThan(thread.indexOf('className="tasks-grow"'));
    // No kind glyph, no reserved head slot, no flag element — and their rules are
    // out of the stylesheet, not merely unrendered (the stripped read is because
    // each one's history is deliberately still written down as a comment).
    expect(VIEWS).not.toContain('className="tasks-msg-kind"');
    expect(VIEWS).not.toContain('className="tasks-rail"');
    expect(VIEWS).not.toContain("tasks-msg-flag");
    const stripped = TASKS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(stripped).not.toContain(".tasks-rail");
    expect(stripped).not.toContain(".tasks-msg-kind");
    // ICON_CHAT, the speech bubble it drew, is gone from the file as well rather
    // than left as an unused constant for the next reader to wonder about.
    expect(VIEWS).not.toContain("const ICON_CHAT");
    // A clock came back on the TASK row for a day (2026-09-10) and went again
    // (2026-09-11); either way no message row wears one, and the file holds no
    // ICON_CLOCK at all now.
    const msgRow = thread.slice(0, thread.indexOf("{why && <p"));
    expect(msgRow).not.toContain("{ICON_CLOCK}");
    // The body is the row's ink and carries the row's caption (`data-hint`), so
    // the element opens with an attribute now rather than closing immediately.
    expect(thread).toMatch(
      /className="tasks-msg-body" data-hint=\{m\.body\}>\s*<Highlight text=\{firstLine\(m\.body\)[^}]*\} \/>\s*<\/span>/,
    );
  });

  it("derives every indent from the rail rather than typing it twice", () => {
    // The rail is placed once (--tasks-rail-x): it is where a TASK row's ring
    // stands. A MESSAGE row's ring stands one ring slot and one gap to its right,
    // and THAT is derived too, then the thread's padding is derived from it by
    // subtracting a message row's own left padding. Hand-tune any of the three
    // separately and the columns part company, which is the bug this geometry
    // exists to prevent.
    expect(TASKS_CSS).toContain("--tasks-rail-x: calc(");
    expect(TASKS_CSS).toMatch(
      /--tasks-msg-ring-x: calc\(\s*var\(--tasks-rail-x\) \+ var\(--tasks-rail-w\) \+ var\(--tasks-row-gap\)\s*\);/,
    );
    expect(TASKS_CSS).toContain(
      "calc(var(--tasks-msg-ring-x) - var(--tasks-msg-indent))",
    );
    // The slot the derivation is made of is the RING's width. This is the whole
    // reason the offset survived the dot leaving the head: the empty slot used to
    // push the thread's rings into their column, so its width had to be written
    // down before it could be deleted, or every message row would have slid left
    // into the task row's own column.
    expect(TASKS_CSS).toMatch(/--tasks-rail-w: 16px/);
    expect(SCHEDULE_CSS).toMatch(/\.schedule-ring\s*\{[^}]*flex: 0 0 16px/);
  });

  it("draws no vertical rule down the thread", () => {
    // The indent is the whole signal. A rule beside it read as a stray line
    // sitting in front of the indentation rather than as a guide belonging to
    // it, and nothing else in this list is fenced. Pinned because the geometry
    // above depends on it: the message row's left padding was written as
    // indent-minus-1 to make room for the rule's own width, so re-adding the
    // border without re-doing the subtraction would shift every message row a
    // pixel off the column it is supposed to share with the task above.
    const body = TASKS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(body).not.toContain("border-left");
    // The LEFT term is the whole claim: the full indent, not indent-minus-1, so
    // the row lands in the column the rule used to leave room beside. The vertical
    // term is the breathing-room variable and is free to move (2026-08-18).
    expect(body).toMatch(
      /\.tasks-msg\s*\{[^}]*padding: var\(--tasks-msg-pad-y\) 10px var\(--tasks-msg-pad-y\) var\(--tasks-msg-indent\)/,
    );
  });

  it("gives both kinds of row room to breathe, from named variables", () => {
    // §3, and Akshil 2026-08-18: the rows felt crowded. The vertical padding is a
    // variable on `.tasks-node` rather than a number in two rules, because a task
    // row and its thread have to loosen together or the thread reads as a denser
    // page pasted under a looser one.
    expect(TASKS_CSS).toMatch(/--tasks-row-pad-y: 10px/);
    expect(TASKS_CSS).toMatch(/--tasks-msg-pad-y: 8px/);
    expect(TASKS_CSS).toMatch(/--tasks-row-gap: 4px/);
    expect(TASKS_CSS).toMatch(/--tasks-row-pad: 14px/);
    expect(block(TASKS_CSS, ".tasks-row")).toContain(
      "padding: var(--tasks-row-pad-y) var(--tasks-row-pad)",
    );
    // A message row is TIGHTER than its task row, deliberately: same step, one
    // level in, so the indent is not the only thing saying which is which.
    expect(block(TASKS_CSS, ".tasks-msg")).toContain("var(--tasks-msg-pad-y)");
    // The Board took the same step, so a card does not read as the cramped view of
    // the two — and the action strip's `top`, which is derived from the card's own
    // padding, moved with it rather than being left riding high on the head.
    expect(SCHEDULE_CSS).toMatch(
      /\.prefs-section \.schedule-tv-board \.schedule-tv-card \{[^}]*padding: 12px 14px/,
    );
    expect(block(TASKS_CSS, ".tasks-card-acts")).toContain("top: 9px");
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
  /** The card's markup, from its head down to the action strip beside it. */
  const CARD = VIEWS.slice(
    VIEWS.indexOf('<span className="schedule-tv-card-head">'),
    VIEWS.indexOf('className="tasks-card-acts"'),
  );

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

  it("asks that rule at the call site, through the one helper that knows it", () => {
    // `isFailedTask` is the single notion of "reads as failed" (the failed lane, or
    // the flag that repaints a Done ring red). A second inline reading of
    // `task.failed` here is how the card and the List row would drift apart.
    expect(CARD).toContain(": failedOffLane && <StatusIcon status={lane} failed />}");
    // …and the third card whose ring says what its lane does not: a finished
    // turn with a live background job, drawn In Progress (tasks-lib.liveJobRow)
    // — the blue "Background" ring.
    // (Indented one level deeper since the a/b card seats the chain in RingSeat.)
    expect(CARD).toMatch(/: jobs\n\s+\? <StatusIcon status=\{status\} background \/>/);
    // The waiting card's own ring, by the same rule: its status and its lane are
    // two different facts (Needs attention, drawn under Blocked), which is
    // exactly the condition the ring is drawn for.
    // It says WHAT it is waiting on when the server named it (attentionCaption).
    expect(CARD).toContain('<StatusIcon status="needs_attention" label={asking || undefined} />');
    expect(CARD).toContain("<IdChip");
    const card = VIEWS.slice(VIEWS.indexOf("function TaskCard("));
    expect(card).toContain('isFailedTask(task) && lane !== "blocked"');
    expect(card).toContain("const status = taskColumn(task);");
    expect(card).toContain("const lane = laneOf(status);");
    // ONE reason and one reading. Unread was briefly a second reason to draw a
    // ring (2026-08-18, for half a day) and that put the repetition straight back;
    // it has a dot of its own now, so this predicate is alone again.
    expect(card).not.toContain("const ring =");
  });

  it("changes nothing about the ring itself — same component, hue and size", () => {
    // Conditional, not restyled: a second failure marker with its own look would be
    // a new word in a vocabulary this round was pruning.
    expect(CARD).not.toContain("schedule-ring");
    expect(SCHEDULE_CSS).toContain(".schedule-ring--failed,");
    expect(SCHEDULE_CSS).toContain("color: var(--status-failed);");
    expect(SCHEDULE_CSS).toMatch(/\.schedule-ring\s*\{[^}]*flex: 0 0 16px/);
  });

  it("stays on the lane header, which is the one place it always says something", () => {
    // Both forms of the header: the open lane, and the collapsed rail it becomes.
    // It carries the lane's unread as well as its word — see "the unread mark".
    for (const cls of ["schedule-tv-lane-head", "schedule-tv-rail"]) {
      const at = VIEWS.indexOf(`"${cls}"`);
      expect(at).toBeGreaterThan(-1);
      expect(VIEWS.slice(at, VIEWS.indexOf("</button>", at))).toContain(
        "<StatusIcon status={col.key} unread={news > 0} count={news} />",
      );
    }
  });

  it("stays UNconditional on a List row and in the Calendar, which have no lane", () => {
    const from = VIEWS.indexOf('className={"tasks-row tasks-row--ab"');
    const row = VIEWS.slice(from, VIEWS.indexOf("{open && (", from));
    // Not gated on the LANE: a flat row and a day cell have no header above them,
    // so the ring is the only thing that files them at all. The `failed` half is
    // gated on the row being SETTLED (ringFailed), which is a different question.
    expect(row).toMatch(/<StatusIcon\s+status=\{taskColumn\(task\)\}\s+failed=\{ringFailed\(task\)\}/);
    expect(VIEWS.slice(VIEWS.indexOf('className={"tasks-msg"'))).toContain("<StatusIcon");
    expect(SCHEDULE_CSS).toContain(".schedule-cal-popover .schedule-ring");
  });

  it("holds the head's line whether or not a ring is standing in it", () => {
    // Two failures this prevents. The strip is pinned over the head and centred on
    // it, and the title starts one card `gap` below — clearance that came free while
    // EVERY head held a 16px ring; a ringless head is one 11px id chip and the
    // strip's opaque buttons reach over the title's first line on hover. And with
    // the ring conditional, a head left to its contents would stand 16px on a
    // failed-off-lane card and 13px on its neighbour, so a lane would jitter by the
    // width of a glyph. One stated line answers both, and it is the ring's own
    // height, so the two cases are exactly the same size.
    expect(TASKS_CSS).toMatch(/--tasks-card-head-h: 16px/);
    expect(TASKS_CSS).toMatch(
      /\.tasks-card-wrap \.schedule-tv-card-head\s*\{[^}]*min-height: var\(--tasks-card-head-h\)/,
    );
    expect(SCHEDULE_CSS).toMatch(/\.schedule-ring\s*\{[^}]*height: 16px/);
  });
});

/** A rule's declarations, found by WHOLE selector rather than by substring: many
 *  rules on this page are written twice over (`.x` and `.prefs-section .x`, because
 *  `.prefs-section button` repaints unarmored buttons here), and half of them are
 *  named in the prose above themselves. Comments are stripped first so a mention
 *  cannot be mistaken for the rule. */
function block(css: string, selector: string): string {
  for (const rule of rules(css)) {
    if (rule.selectors.includes(selector)) return rule.body;
  }
  throw new Error(`no rule whose selector list holds exactly "${selector}"`);
}

/** Every rule in a stylesheet, as its selector list and its declarations. A
 *  selector can appear in more than one rule (a resting rule and a state rule),
 *  which `block` above cannot express — it answers with the first. */
function rules(css: string): { selectors: string[]; body: string }[] {
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...bare.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, list, body]) => ({
    selectors: list.split(",").map((s) => s.trim()),
    body,
  }));
}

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

  it("gives the OPEN lane a quiet fill and no edge, and the rail the opposite", () => {
    const lane = block(SCHEDULE_CSS, ".schedule-tv-lane-body");
    // The fill is the lane's whole shape now — it is what replaced the hairline.
    expect(lane).toContain("background: var(--tasks-lane-bg)");
    // And NO visible edge: an open column is an invisible panel, not a box.
    expect(lane).not.toContain("border: 1px solid var(--border)");
    expect(lane).toContain("border: 1px solid transparent");
    expect(lane).toContain("border-radius: 8px");
    // Stated with it, so `min-height: 120px` stays the floor the board actually has.
    expect(lane).toContain("box-sizing: border-box");
    // One box all the way round, not a rule down one side.
    expect(lane).not.toContain("border-left");
    expect(lane).not.toContain("border-right");
    // The lane's own wrapper stays unpainted — one fill per column, or the padding
    // between header and body becomes a second, differently-shaped surface.
    expect(block(SCHEDULE_CSS, ".schedule-tv-lane")).not.toContain("background");
    // The COLLAPSED rail is the exception Akshil granted explicitly: 52px wide with
    // no cards to give it shape, and a button you press, so it keeps the hairline.
    const rail = block(SCHEDULE_CSS, ".schedule-tv-rail");
    expect(rail).toContain("background: transparent");
    expect(rail).toContain("border: 1px solid var(--border)");
    expect(rail).toContain("border-radius: 8px");
  });

  it("makes the card lift off the LANE, in both themes, from tokens", () => {
    const card = block(SCHEDULE_CSS, ".schedule-tv-board .schedule-tv-card");
    // `--bg` was the oldest fill and is also what the page ground is painted in
    // (base.css `body`), so keeping it would have made the card vanish against the
    // page — most obviously in light mode, where both are plain white.
    expect(card).not.toMatch(/background: var\(--bg\);/);
    // `--bg-panel` was the second, and is a POPOVER's colour: it lifted correctly
    // but read as grey (see the ordering test above).
    expect(card).not.toMatch(/background: var\(--bg-panel\);/);
    expect(card).toContain("background: var(--tasks-card-bg)");
    expect(card).toContain("border: 1px solid var(--border)");
    expect(card).toContain("box-shadow: 0 1px 2px var(--shadow-sm)");
    // Every part of the lift is a theme-tuned token with a value in BOTH blocks,
    // never a colour defined only under `[data-theme]` — a light-only definition is
    // how one theme ends up with no card surface at all.
    for (const name of ["--tasks-card-bg", "--tasks-lane-bg", "--shadow-sm"]) {
      expect(token(name, "dark")).toBeTruthy();
      expect(token(name, "light")).toBeTruthy();
    }
    // Hover moves the FILL as well as the edge now: against a lane that is itself a
    // surface, an edge-only hover on the card is easy to miss.
    const hover = block(
      SCHEDULE_CSS,
      ".schedule-tv-board .schedule-tv-card:hover:not(:disabled)",
    );
    expect(hover).toMatch(/background: color-mix\(in srgb, var\(--fg\) \d+%, var\(--tasks-card-bg\)\)/);
    expect(hover).toContain("border-color:");
    // The hover-revealed action strip paints NOTHING and lets the card show
    // through. It used to carry a skin in the card's surface colour, which the
    // hover lift above made untenable: a fill matching the RESTING colour is a
    // dark rectangle on a lit card, and matching both would mean restating the
    // hover expression in a second file for the two to drift apart at the next
    // tuning (Bugbot). The strip is only ever seen over a hovered or focused
    // card, so there is nothing to match.
    const strip = block(TASKS_CSS, ".tasks-card-act");
    expect(strip).toContain("background: transparent");
    expect(strip).not.toContain("--tasks-card-bg");
  });

  it("lets a drop target announce itself by ADDING paint, not by changing it", () => {
    // This is why removing the resting fill cost the drag nothing: every drop state
    // goes from nothing to something. A legal lane outlines dashed the moment a drag
    // starts, the lane under the pointer takes the accent wash, and the one drop
    // that SENDS rather than files swaps the hue for `--activity` and says so in
    // words. The lane's resting fill is quiet enough that all four still add rather
    // than merely change — which is the property, not the absence of a fill.
    expect(SCHEDULE_CSS).toMatch(
      /\.schedule-tv-lane-body\.is-drop-legal\s*\{[^}]*outline: 1px dashed color-mix\(in srgb, var\(--accent\)/,
    );
    expect(SCHEDULE_CSS).toMatch(
      /\.schedule-tv-lane-body\.is-drop-over,[\s\S]*?background: color-mix\(in srgb, var\(--accent\) 14%/,
    );
    expect(SCHEDULE_CSS).toMatch(
      /\.schedule-tv-rail\.is-drop-legal,[\s\S]*?outline: 1px dashed color-mix\(in srgb, var\(--accent\)/,
    );
    expect(TASKS_CSS).toMatch(
      /\.schedule-tv-lane-body\.is-drop-run,[\s\S]*?outline: 1px dashed color-mix\(in srgb, var\(--activity\)/,
    );
    expect(TASKS_CSS).toMatch(/\.tasks-run-hint\s*\{[^}]*background: color-mix/);
    // The lane keeps the geometry those states are drawn with — the padding that
    // insets the outline off the top card, and the radius the wash takes.
    const lane = block(SCHEDULE_CSS, ".schedule-tv-lane-body");
    expect(lane).toContain("padding: 6px");
    expect(lane).toContain("border-radius: 8px");
    // And it keeps a floor, so an EMPTY lane — which now shows its header and
    // nothing else, because "nothing scheduled" should look like nothing — is still
    // something a card can be dragged into.
    expect(lane).toContain("min-height: 120px");
    // All three classes are still applied to both forms of the lane.
    for (const state of ["is-drop-legal", "is-drop-over", "is-drop-run"]) {
      expect((VIEWS.match(new RegExp(`" ${state}"`, "g")) ?? []).length).toBe(2);
    }
  });

  it("does not let the dashed drop line double up on the lane's own hairline", () => {
    // The outline is drawn at `outline-offset: -1px`, which since the lane grew a
    // border is exactly where that border is: left alone, the two stack into one
    // muddy 2px edge, half grey and half accent, which reads as "thicker" rather
    // than as "here". So a lane being dropped into takes its hairline to transparent
    // and the dashed line stands in its place — one line, same position, same
    // weight, state carried by colour and dashes.
    // ONE rule does it, and its selector list has to hold all six forms of "a lane
    // being dropped into" — both drop hues, and both the open lane and the rail.
    const swap = rules(SCHEDULE_CSS).find(
      (r) =>
        r.body.includes("border-color: transparent") &&
        r.selectors.includes(".schedule-tv-lane-body.is-drop-legal"),
    );
    expect(swap).toBeTruthy();
    for (const selector of [
      ".schedule-tv-lane-body.is-drop-legal",
      ".schedule-tv-lane-body.is-drop-run",
      ".schedule-tv-rail.is-drop-legal:not(:disabled)",
      ".schedule-tv-rail.is-drop-run:not(:disabled)",
      ".prefs-section .schedule-tv-rail.is-drop-legal:not(:disabled)",
      ".prefs-section .schedule-tv-rail.is-drop-run:not(:disabled)",
    ]) {
      expect(swap!.selectors).toContain(selector);
    }
    // The border-WIDTH never changes, so nothing shifts by a pixel when a drag
    // starts: the box the cards sit in is the size it was.
    expect(swap!.body).not.toContain("border-width");
    expect(swap!.body).not.toContain("border:");
    // And the rail's drop states have to OUTRANK its hover rule, which restates
    // `border-color` because `.prefs-section button:hover` would otherwise paint the
    // edge accent. Same specificity, so the swap has to come later in the file — or
    // the hairline returns on exactly the rail the pointer is over.
    const hover = SCHEDULE_CSS.indexOf(
      ".prefs-section .schedule-tv-rail:hover:not(:disabled)",
    );
    const dropped = SCHEDULE_CSS.indexOf(
      ".prefs-section .schedule-tv-rail.is-drop-legal:not(:disabled)",
    );
    expect(hover).toBeGreaterThan(-1);
    expect(dropped).toBeGreaterThan(hover);
    expect(block(SCHEDULE_CSS, ".prefs-section .schedule-tv-rail:hover:not(:disabled)")).toContain(
      "border-color: var(--border)",
    );
  });

  it("gives the card the reference's breathing room, and the strip follows it", () => {
    const card = block(SCHEDULE_CSS, ".schedule-tv-board .schedule-tv-card");
    // Loosened twice, both times because three short lines read as crowded:
    // 8px/5px at first, then 10px/6px, and 12px/8px on 2026-08-18 alongside the
    // List's rows — one step for both views, so neither becomes the cramped one.
    // On the repo's even scale, and no type size moved with it.
    expect(card).toContain("padding: 12px 14px");
    expect(card).toContain("gap: 8px");
    expect(block(SCHEDULE_CSS, ".schedule-tv-card-head")).toContain("gap: 8px");
    expect(block(SCHEDULE_CSS, ".schedule-tv-lane-body")).toContain("gap: 8px");
    // The action strip is centred on the head off the card's TOP PADDING (plus half
    // the head's line, less half a 22px button), so loosening the card without
    // moving this leaves the strip riding high over the head: 12 + 8 - 11 = 9.
    expect(TASKS_CSS).toMatch(/\.tasks-card-acts\s*\{[^}]*top: 9px/);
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

    it(`paints ${theme}'s Upcoming with an existing neutral, not a hue`, () => {
      // Blue was the loudest thing on a page about what is happening NOW, so
      // Upcoming recedes into the row's own metadata colour. It borrows the token
      // rather than restating a grey, which is what keeps the two in step.
      expect(statusHues(selector)["status-upcoming"]).toBe("var(--fg-muted)");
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

  it("wears each lane's token on the ring, and nothing hardcoded", () => {
    // ONE mark has a lane, and it is the ring. A board card's unread dot briefly
    // shared this list (2026-08-18) and is gone — a card says unread with its
    // title's WEIGHT now, which costs no hue at all.
    for (const [lane, token] of [
      ["upcoming", "--status-upcoming"],
      ["in_progress", "--status-progress"],
      ["done", "--status-done"],
      ["archived", "--status-archived"],
    ] as const) {
      expect(SCHEDULE_CSS).toContain(
        `.schedule-ring--${lane} { color: var(${token}); }`,
      );
    }
    expect(SCHEDULE_CSS).toContain("color: var(--status-failed);");
  });

  it("keeps the surviving blue on the things that DO something", () => {
    // The blue was never the Upcoming hue; it was the page's activity hue, and
    // naming it that is what let Upcoming go grey without repainting the rest. What
    // it still owns is CONTROLS: the Run now affordance and the drag-to-run
    // outline. Two things left this list — the unread dot on 2026-08-17, and the
    // live ping on 2026-08-18, which took the last at-rest blue MARK with it. What
    // is blue now is a thing you can press or drop onto, which is a tighter rule
    // than the one it replaced.
    for (const theme of [":root", ':root[data-theme="light"]']) {
      expect(statusHues(theme)["activity"]).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(SCHEDULE_CSS.replace(/\/\*[\s\S]*?\*\//g, "")).not.toContain("schedule-tv-pulse");
    expect(TASKS_CSS).toMatch(
      /\.tasks-act--run:hover:not\(:disabled\),\n\.prefs-section \.tasks-act--run:hover:not\(:disabled\) \{[^}]*color: var\(--activity\)/,
    );
    expect(TASKS_CSS).toMatch(
      /\.schedule-tv-lane-body\.is-drop-run,[\s\S]{0,160}outline: 1px dashed color-mix\(in srgb, var\(--activity\)/,
    );
    // Nothing paints with the old name any more except the ring it belongs to.
    expect(TASKS_CSS).not.toContain("var(--status-upcoming)");
  });

  it("spends NO hue at all on unread, because unread is a shape", () => {
    // The mark went blue → grey → gone (2026-08-18), and what replaced it borrows
    // the ring's own `currentColor` rather than any colour of its own. That is the
    // last of the reason the hue vocabulary is exactly five: nothing on this page
    // is painted to mean "new".
    const centre = block(SCHEDULE_CSS, ".schedule-ring--unread::after");
    expect(centre).toContain("background: currentColor");
    expect(centre).not.toContain("--activity");
    expect(centre).not.toContain("--fg-muted");
    // The greys and the neutral it used to wear are still the page's own tokens,
    // untouched by this: no colour was added and none was orphaned.
    for (const theme of [":root", ':root[data-theme="light"]']) {
      expect(TOKENS_CSS.slice(TOKENS_CSS.indexOf(theme))).toContain("--fg-muted:");
    }
  });

  it("tells unread apart from Upcoming by the ring's fill, not by a second grey", () => {
    // `--status-upcoming` is `--fg-muted`, and until 2026-08-18 an Upcoming row
    // carried two grey marks that had to be argued apart in prose. There is only
    // one mark now, so the question cannot arise: hue says which lane, and the
    // centre — the ring's own `currentColor` — says whether it has been read.
    for (const theme of [":root", ':root[data-theme="light"]']) {
      expect(statusHues(theme)["status-upcoming"]).toBe("var(--fg-muted)");
    }
    const ring = block(SCHEDULE_CSS, ".schedule-ring");
    expect(ring).toContain("width: 16px");
    expect(ring).toContain("border:");
    // And an Upcoming ring is never offered a centre at all — the server marks
    // nothing unread before it has finished.
    expect(SCHEDULE_CSS.replace(/\/\*[\s\S]*?\*\//g, "")).not.toContain(
      ".schedule-ring--upcoming.schedule-ring--unread",
    );
  });
});

describe("the In Progress ring", () => {
  it("does not blink", () => {
    // A lane is a COLUMN of these, so a 2s breathing loop on each made a full
    // board flicker; the ring is already the only yellow one on the page.
    expect(SCHEDULE_CSS).not.toMatch(/\.schedule-ring--in_progress\s*\{[^}]*animation/);
    expect(SCHEDULE_CSS).not.toContain(".schedule-ring--in_progress {\n    animation");
    // Static yellow is all it is.
    expect(SCHEDULE_CSS).toContain(
      ".schedule-ring--in_progress { color: var(--status-progress); }",
    );
  });

  it("leaves NOTHING on this page moving at rest", () => {
    // The live ping was the one exception — a single mark on the handful of tasks
    // with a turn actually in flight, breathing on a 1.6s loop — and it went on
    // 2026-08-18 with its keyframes (it had become the page's only free-standing
    // dot, in the shape unread wears everywhere else). Nothing has taken its
    // place: a marks vocabulary that is entirely static is one a screenshot can
    // be read back from, which is how this page actually gets reviewed.
    const css = SCHEDULE_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toContain("@keyframes schedule-tv-pulse");
    expect(css).not.toContain("schedule-tv-pulse");
    expect(css).not.toMatch(/\.schedule-ring[^{]*\{[^}]*animation/);
  });

  it("leaves nothing dangling in reduced-motion.css", () => {
    // That file names the individual animations it has to override by hand; it
    // never named this one (the blanket duration rule covered it), so removing the
    // rule leaves no counterpart behind.
    expect(REDUCED_MOTION_CSS).not.toContain("schedule-ring");
    expect(REDUCED_MOTION_CSS).not.toContain("schedule-tv-pulse");
  });
});

// ---- the List row's disclosure -------------------------------------------------
// isExpandable decides whether a row is an accordion; these are the claims about
// MARKUP that no unit of pure logic can hold — that the chevron is behind that
// predicate, that the row keeps everything else it does, and above all that the
// glyph goes without the GUTTER going. `--tasks-caret-w` is the first term of
// `--tasks-rail-x`, which every indent on the page is derived from, so a chevron
// removed by deleting its element takes that row's status ring and the whole rail
// with it and turns a column of rings into a zigzag.

// ---- expanding a task shows the WHOLE thread -----------------------------------
// There was a dashed "Show N more" button under the first three messages, so
// reading a thread of twenty-six was two gestures for one intention (Akshil,
// 2026-08-18). The cap was never a rendering choice — the listing endpoint sends
// three per row because it runs for every task on the page — so removing it is a
// FETCH moved onto the disclosure, not a slice widened. These claims are about
// where that trip is triggered, which no pure function can hold.

describe("expanding a task", () => {
  it("has no Show more button left, in markup or stylesheet", () => {
    expect(VIEWS).not.toContain("onShowMore");
    expect(VIEWS).not.toContain("tasks-more");
    // Its glyph goes with it rather than lingering as an unused constant. The
    // row's OWN disclosure chevron is a different icon and is untouched.
    expect(VIEWS).not.toContain("const ICON_CHEVRON_DOWN");
    expect(VIEWS).toContain("const ICON_CHEVRON = icon(");
    // The rules go too — an orphan button skin is how a control comes back by
    // accident. Read stripped, because the headstone explaining it stays.
    expect(TASKS_CSS.replace(/\/\*[\s\S]*?\*\//g, "")).not.toContain(".tasks-more");
  });

  it("fetches the rest on the way OPEN, exactly once", () => {
    const fn = VIEWS.slice(
      VIEWS.indexOf("const toggle = (task: Task) => {"),
      VIEWS.indexOf("const showMore = async (task: Task) => {"),
    );
    expect(fn).toBeTruthy();
    // Opening only — collapsing sends for nothing.
    expect(fn).toContain("const opening = !expanded.has(task.key);");
    // Three guards, and all three are needed: the server's own count says whether
    // the window is even short, and neither an in-flight nor an already-landed
    // fetch may be repeated. A closed-and-reopened task re-reads nothing.
    expect(fn).toContain(
      "if (opening && threadView(task).more && !loaded[task.key] && !loading[task.key])",
    );
    expect(fn).toContain("void showMore(task);");
    // It is the SAME fetch the button used to make — one endpoint, one merge path.
    expect(VIEWS).toContain("const r = await getTaskMessages(task.key);");
    expect(VIEWS).toContain("setLoaded((cur) => ({ ...cur, [task.key]: thread }));");
    // ...and the row is handed the toggle for the whole task, not just its key,
    // because the fetch needs the task the count lives on.
    // #1384 handed rows a stable handle (useStable) instead of a per-row closure.
    expect(VIEWS).toContain("const toggleRow = useStable(toggle);");
    expect(VIEWS).toContain("onToggle={toggleRow}");
  });

  it("says what is still coming instead of offering a press", () => {
    // The tail of the thread — after the last message row and its error line,
    // which is exactly where the button used to stand.
    const tail = VIEWS.slice(
      VIEWS.indexOf("{error && ("),
      VIEWS.indexOf("// ---- Board view"),
    );
    expect(tail).toBeTruthy();
    // A line, not a button: there is nothing left to decide while it is working.
    // (The tail DOES hold one button — Retry, on the error line, which is a
    // decision and is pinned in "a thread whose fetch failed" below.)
    expect(tail).toContain('<p className="tasks-thread-loading" aria-live="polite">');
    const loadingLine = tail.slice(tail.indexOf('className="tasks-thread-loading"'));
    expect(loadingLine).not.toContain("<button");
    const thread = tail;
    // It names the NUMBER still missing — the three newest are already drawn, so a
    // bare "Loading…" would let a long thread look like a finished short one.
    expect(thread).toContain('`Loading ${view.hidden} more…`');
    // Quiet, indented to the rows it is waiting on, and carrying none of the
    // dashes or borders that used to say "press me".
    const rule = block(TASKS_CSS, ".tasks-thread-loading");
    expect(rule).toContain("color: var(--fg-muted)");
    expect(rule).toContain("padding-left: var(--tasks-msg-indent)");
    expect(rule).not.toContain("border");
    expect(rule).not.toContain("cursor");
  });

  it("leaves a failed fetch RETRYABLE in place, without collapsing the row", () => {
    // bugbot, PR #596. While the thread was capped, the "Show N more" button was
    // also the retry — a failed press left the button sitting there to be pressed
    // again. Moving the fetch onto the disclosure removed that by accident: the
    // only way to ask again was collapse-and-re-expand, which is a gesture nobody
    // would guess from an error line that does not mention it.
    const tail = VIEWS.slice(
      VIEWS.indexOf('{error && ('),
      VIEWS.indexOf("// ---- Board view"),
    );
    // The recovery sits beside the failure it is about, in the same line.
    expect(tail).toContain('<p className="tasks-thread-error" role="alert">');
    expect(tail).toContain('className="tasks-retry"');
    expect(tail).toContain("onClick={() => onRetry(task)}");
    // It cannot be pressed twice into the same in-flight request.
    expect(tail).toContain("disabled={loading}");
    // THE SAME CALL the disclosure makes — not a second path to the same
    // endpoint, because two ways in are two ways to disagree about the guards.
    // #1384: the row takes the task and the List passes one stable handle.
    expect(VIEWS).toContain("const retryRow = useStable((task: Task) => void showMore(task));");
    expect(VIEWS).toContain("onRetry={retryRow}");
    expect(VIEWS).toContain("onRetry: (task: Task) => void;");
    // And it is a REAL, always-visible control: the page's other row actions are
    // hover-revealed conveniences on a working row, where this is the only thing
    // a person can do with a broken one.
    expect(TASKS_CSS.replace(/\/\*[\s\S]*?\*\//g, "")).not.toMatch(
      /\.tasks-(row|msg):hover \.tasks-retry/,
    );
    expect(block(TASKS_CSS, ".tasks-retry")).not.toContain("opacity: 0;");
    // Reachable by keyboard, with the page's own ring.
    expect(TASKS_CSS).toContain(".tasks-retry:focus-visible");
  });

  it("keeps that failure retryable by not marking the thread loaded", () => {
    // The invariant the retry rests on: the catch sets an error and NOTHING else,
    // so `loaded` stays unset and every guard that asks "do we already have this
    // thread?" still answers no. Were the catch to cache anything, the retry would
    // be a button that quietly does nothing.
    const fn = VIEWS.slice(
      VIEWS.indexOf("const showMore = async (task: Task) => {"),
      VIEWS.indexOf("if (tasks.length === 0)"),
    );
    const caught = fn.slice(fn.indexOf("} catch (e) {"), fn.indexOf("} finally {"));
    expect(caught).toContain("setErrors((cur) => ({ ...cur, [task.key]: (e as Error).message }))");
    expect(caught).not.toContain("setLoaded");
    // ...and the retry that follows CLEARS the error on its way back in, so a
    // second attempt that succeeds leaves no stale sentence under the thread.
    const opening = fn.slice(0, fn.indexOf("try {"));
    expect(opening).toContain("delete next[task.key];");
    expect(opening).toContain("setLoading((cur) => ({ ...cur, [task.key]: true }));");
    // The success arm is what clears the retryable state, and only it.
    expect(fn).toContain("setLoaded((cur) => ({ ...cur, [task.key]: thread }));");
    // The guards on the SUCCESS path are untouched by any of this — the retry is a
    // direct call, deliberately, because the reader has just asked for it out loud
    // and `loaded`/`loading` are exactly the two things that would refuse it.
    const guard = VIEWS.slice(
      VIEWS.indexOf("const toggle = (task: Task) => {"),
      VIEWS.indexOf("const showMore = async (task: Task) => {"),
    );
    expect(guard).toContain(
      "if (opening && threadView(task).more && !loaded[task.key] && !loading[task.key])",
    );
  });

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

describe("the one-message row's missing chevron", () => {
  /** The task row's markup, head to thread. */
  const ROW = VIEWS.slice(
    VIEWS.indexOf('className={"tasks-row tasks-row--ab"'),
    VIEWS.indexOf("{open && (", VIEWS.indexOf('className={"tasks-row tasks-row--ab"')),
  );

  it("puts the glyph behind the predicate and the gutter in front of it", () => {
    // Both arms wear `tasks-caret`, so the gutter is drawn on every row OF THIS
    // PAGE — an expandable one as a real button, the rest as an empty box
    // holding the column open. What is conditional is which, never whether.
    //
    // …EXCEPT IN THE CHAT VARIANT, which drops the slot entirely (Akshil,
    // 2026-09-14). The gutter exists to keep one column's rings on one rail
    // while some rows have a chevron and others do not; the borrowed list has a
    // chevron on NO row, so the slot there was 16px of nothing in front of every
    // status ring. Nothing zigzags when a whole list drops it together.
    expect(ROW).toContain("{chatVariant ? null : expandable ? (");
    expect(ROW).toContain('className="tasks-caret"');
    expect(ROW).toContain('<span className="tasks-caret" aria-hidden />');
    // ...and only the expandable arm holds a glyph.
    expect(ROW).toContain("{ICON_CHEVRON}");
    // The gutter's width is the element's own, not the glyph's, or an empty span
    // would collapse and undo the whole point.
    const caret = block(TASKS_CSS, ".tasks-caret");
    expect(caret).toContain("flex: 0 0 var(--tasks-caret-w)");
    expect(caret).toContain("width: var(--tasks-caret-w)");
    // And that is the term every indent is measured from, still.
    expect(TASKS_CSS).toContain("--tasks-caret-w: 16px");
    expect(TASKS_CSS).toMatch(
      /--tasks-rail-x: calc\(\s*var\(--tasks-row-pad\) \+ var\(--tasks-caret-w\) \+ var\(--tasks-row-gap\)/,
    );
  });

  it("makes the row unexpandable rather than only chevron-less", () => {
    // The guard is in the derived value, not in the render: a row in the List's
    // expanded set that stops being expandable closes, instead of being stuck open
    // with nothing left to close it.
    // `&& !task.provisional` since 2026-09-09: a row painted from pulse has a
    // DEFAULT message_count, not a count, so it is not an accordion until the
    // full listing replaces it (tasks-lib.provisionalTasks).
    // `&& !chatVariant` since 2026-09-14: a row LENT to another surface
    // (`TaskRowItem`) has no thread fetch behind it at all.
    expect(VIEWS).toContain(
      "const expandable = isExpandable(task) && !task.provisional && !chatVariant;",
    );
    expect(VIEWS).toContain("const open = expandable && requested;");
    // The toggle is the CHEVRON's press now (2026-08-18) — the row's own press
    // opens the conversation — so the guard is the arm that renders the button at
    // all, and there is no toggle left anywhere in `activate`.
    expect(ROW).toMatch(/\{chatVariant \? null : expandable \? \([\s\S]*?onToggle\(task\);/);
    expect(ACTIVATE).not.toContain("onToggle");
    // A row with no disclosure does not claim one, and only the button that HAS
    // one carries the state.
    expect(ROW).toContain("aria-expanded={open}");
    expect((ROW.match(/aria-expanded=/g) ?? []).length).toBe(1);
  });

  it("leaves every other thing the row does alone", () => {
    // Still a focusable control WHEN THERE IS SOMETHING TO PRESS — and on a leaf
    // row there now is, which is what that focus is for (see the leaf-click block
    // below). The `pressable` guard is the never-run row's business and is pinned
    // in "a row with nothing to open" further down.
    expect(ROW).toContain('role={pressable && !href ? "button" : undefined}');
    expect(ROW).toContain("tabIndex={pressable && !href ? 0 : undefined}");
    // ...and where there IS an href, the control is the stretched link instead, so
    // a row never carries two roles or two tab stops.
    expect(ROW).toContain('className="tasks-rowlink"');
    expect(ROW).toContain("href={href}");
    // Still the same one gesture that OPENS a multi-message conversation, and it is
    // still a button of its own rather than the row's click; pressing it still goes
    // through the shared performer, so it still clears the thread on the way out.
    // (It is behind SHOW_ROW_ACTIONS as of 2026-08-17, which is about whether it is
    // DRAWN — see "the hidden row actions" — not about what it is.)
    expect(ROW).toContain("{SHOW_ROW_ACTIONS && chat && (");
    expect(ROW).toContain("openChat(chat)");
    expect(VIEWS).toContain(
      "const chat = folderMissing || isDraftTask(task)\n"
      + "    ? null\n"
      + "    : openThreadIntent(task, unread);",
    );
    expect(VIEWS).toMatch(/const openChat = \(intent: OpenThreadIntent\) => \{[\s\S]*?performOpen\(/);
    // Its own presence is decided by openThreadIntent — a session, not a message
    // count — so shortening the thread cannot take the button away.
    expect(VIEWS).not.toMatch(/\{chat && expandable/);
    // And the row's own click reaches that thread through the SAME `openChat`,
    // never a second call of its own: the row div wires nothing but `activate`.
    expect(ROW).not.toMatch(/onClick=\{\(\) => \{\s*openChat/);
    expect(ACTIVATE).toContain("if (chat) openChat(chat);");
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
    // 2026-08-18: the leaf arm is gone and it is not missed. A one-message task IS
    // its one message, so "the end of the chat" and "that message" are the same
    // place — and going through the thread arm means the leaf row, the accordion
    // row and the Board card all open a conversation the same way, with the same
    // mark, through the same performer.
    // (The draft arm sits ahead of all three — a `kind: "draft"` row has no
    // session and no entry, so it is the one row whose press is the form.)
    expect(VIEWS).toMatch(
      /const activate = \(\) => \{[\s\S]*?if \(openDraft\) openDraft\(task\);\s*else if \(chat\) openChat\(chat\);\s*else if \(edit\) onEditEntry\?\.\(edit\);[\s\S]*?else if \(folderMissing\) toastMissingFolder\(\)/,
    );
    expect(VIEWS).not.toContain("openMessage(sole)");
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
    expect(VIEWS).toContain("const href = chatVariant ? chatHref : (chat?.href ?? null);");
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
    // The FIRST arm now, in the shared handler — so the keyboard reaches it too
    // (the stretched link's plain click and the edit row's Enter both spend this
    // same `activate`, pinned above).
    expect(ACTIVATE).toContain("if (chat) openChat(chat);");
    // Not a second url and not a second performer: `chat` is the row's existing
    // openThreadIntent value and openChat is the row's existing performOpen call.
    expect(VIEWS).toContain(
      "const chat = folderMissing || isDraftTask(task)\n"
      + "    ? null\n"
      + "    : openThreadIntent(task, unread);",
    );
    expect(VIEWS).toMatch(
      /const openChat = \(intent: OpenThreadIntent\) => \{[\s\S]*?performOpen\(/,
    );
    // taskHref stays the only place a thread's address is built — this file still
    // never calls it, so the arm cannot have grown its own href. The one call it
    // does make is the Open door's hand-off of a STARTED thread to the side panel
    // (`openPlaceAndChat`, #2770), which is not the row's arm.
    expect(VIEWS_BUT_OPEN_DOOR).not.toContain("taskHref(");
    // And where it lands is the thread, top of the chat, with no per-turn anchor.
    expect(openThreadIntent(ran)!.href).toBe(taskHref(ran)!);
  });

  it("marks nothing on the way — there is no message to mark", () => {
    // Not a special case in the row: with the whole thread in hand (all none of
    // it) taskUnread's count IS the dots, counted, so it is 0...
    expect(taskUnread(ran, new Set())).toBe(0);
    // ...and openThreadIntent's mark is `unread > 0`, so the intent says no.
    expect(openThreadIntent(ran, taskUnread(ran, new Set()))!.markRead).toBe(false);
    // performOpen puts its whole mark — local clear and server write both — inside
    // that one `if`, and navigates OUTSIDE it, so a false flag writes nothing at
    // all and still opens.
    const at = VIEWS.indexOf("function performOpen(");
    const fn = VIEWS.slice(at, VIEWS.indexOf("\n}", at));
    const guard = fn.slice(fn.indexOf("if (intent.markRead) {"), fn.indexOf("\n  }"));
    expect(guard).toContain("marks.clearAll(task, held);");
    expect(guard).toContain("markWholeTaskRead(task.key)");
    expect(guard).not.toContain("navigateUrl");
    expect(fn).toContain("navigateUrl(intent.href);");
  });

  it("stays inert with no session — and stops advertising a press", () => {
    // Nothing to open: §5 has not minted the id yet, so all four arms decline.
    expect(upcomingEditEntry(never)).toBe(null);
    expect(soleMessage(never)).toBe(null);
    expect(openThreadIntent(never)).toBe(null);
    expect(isExpandable(never)).toBe(false);
    // Which is exactly what `pressable` is: the arms of `activate`, so the
    // affordance cannot drift from the behaviour. `expandable` is deliberately not
    // one of them any more — a disclosure is the CHEVRON's affordance, and it is a
    // button with a tab stop of its own.
    expect(VIEWS).toContain(
      "    : href !== null || edit !== null || openDraft !== null || folderMissing;",
    );
    // The row then claims no role and takes no tab stop...
    expect(ROW).toContain('role={pressable && !href ? "button" : undefined}');
    expect(ROW).toContain("tabIndex={pressable && !href ? 0 : undefined}");
    // ...and drops the pointer cursor and the hover tint with a class, which must
    // outrank `.tasks-row` and `.tasks-row:hover` without !important.
    expect(ROW).toContain('(pressable ? "" : " is-inert")');
    expect(block(TASKS_CSS, ".tasks-row.is-inert")).toContain("cursor: default");
    expect(block(TASKS_CSS, ".tasks-row.is-inert:hover")).toContain(
      "background: transparent",
    );
    expect(block(TASKS_CSS, ".tasks-row.is-inert")).not.toContain("!important");
    expect(block(TASKS_CSS, ".tasks-row.is-inert:hover")).not.toContain("!important");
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
    // The LAST arm of two now (2026-08-18): a row with a session opens its
    // conversation, and the form is what is left for a row that has none — which
    // is exactly the shape this arm was written for, a one-off scheduled and never
    // run. In the shared handler, so the keyboard reaches it identically (the row
    // wires onClick and onKeyDown to this same `activate` when it has no href).
    expect(ACTIVATE).toContain("else if (edit) onEditEntry?.(edit);");
    expect(ACTIVATE.indexOf("if (chat) openChat(chat);")).toBeLessThan(
      ACTIVATE.indexOf("onEditEntry?.(edit)"),
    );
    // The `pending:<entry>` row this arm is for has no session at all, so the two
    // arms never compete for the same row in practice.
    expect(openThreadIntent(oneOff)).toBe(null);
    expect(upcomingEditEntry(oneOff)).toBe("e9");
    // `onEditEntry` is the callback the thread's own Edit button and the calendar
    // popover already spend — Scheduled.tsx resolves the entry, and an occurrence to
    // its template — so the form has one way in and this arm builds nothing.
    expect(VIEWS).toContain(
      "const edit = onEditEntry ? upcomingEditEntry(task, held) : null;",
    );
    expect(ACTIVATE).not.toContain("setEditing");
    expect(ACTIVATE).not.toContain("?edit=");
    // And nothing is marked read on the way: the message it opens the form for has
    // not gone out, so `activate`'s edit arm touches no mark at all.
    expect(ACTIVATE).not.toContain("onRead");
    expect(ACTIVATE).not.toContain("markRead");
  });

  it("makes the chevron the one control that expands, with a zone to aim at", () => {
    // The row's press opens the conversation now, so the disclosure has to be a
    // control in its own right: a real button, with a real name, and its own
    // press that does not also fire the row's.
    expect(ACTIVATE).toMatch(
      /^\s*const activate = \(\) => \{[\s\S]*?if \(openDraft\) openDraft\(task\);\s*else if \(chat\) openChat\(chat\);/,
    );
    const caret = ROW.slice(ROW.indexOf("{chatVariant ? null : expandable ? ("));
    const button = caret.slice(0, caret.indexOf("</button>"));
    expect(button).toContain('type="button"');
    expect(button).toContain("aria-expanded={open}");
    expect(button).toContain("aria-label={open ?");
    expect(button.indexOf("e.stopPropagation();")).toBeLessThan(
      button.indexOf("onToggle(task);"),
    );
    // ONE aria-expanded on the row, and it is the button's.
    expect((ROW.match(/aria-expanded=/g) ?? []).length).toBe(1);

    // THE HIT ZONE IS BIGGER THAN THE INK, and costs the layout nothing: padding
    // grows it to the row's full height and out to the row's leading edge, and
    // matching negative margins take that growth back out, which only works
    // because the box is sized content-box.
    //
    // It hangs off `button.tasks-caret`, NOT off the shared `.tasks-caret` — see
    // the leaf-row test below for why that distinction is the whole rule.
    expect(block(TASKS_CSS, ".tasks-caret")).toContain("box-sizing: content-box");
    const css = block(TASKS_CSS, "button.tasks-caret");
    const flat = (s: string) => s.replace(/\s+/g, " ");
    expect(flat(css)).toContain(
      "padding: var(--tasks-row-pad-y) calc(var(--tasks-row-gap) / 2)" +
        " var(--tasks-row-pad-y) var(--tasks-row-pad)",
    );
    expect(flat(css)).toContain(
      "margin: calc(var(--tasks-row-pad-y) * -1) calc(var(--tasks-row-gap) / -2)" +
        " calc(var(--tasks-row-pad-y) * -1) calc(var(--tasks-row-pad) * -1)",
    );

    // THE VERTICAL HALF IS THE ROW'S OWN TOKEN, never a number that happens to
    // match it today. It was a literal 7px — the row's padding when it was
    // written — and the rows-polish pass moved that padding into
    // `--tasks-row-pad-y` and raised it to 10px without this rule following, so
    // the zone came up 3px short top and bottom and those strips fell through to
    // the row link. Two zones tiling one row cannot each state its height.
    expect(flat(block(TASKS_CSS, ".tasks-row"))).toContain(
      "padding: var(--tasks-row-pad-y) var(--tasks-row-pad)",
    );
    expect(css).not.toMatch(/padding:[^;]*\b\d+px/);
    expect(css).not.toMatch(/margin:[^;]*-\d+px/);
    // And it sits ABOVE the stretched row link, so the two zones cannot overlap
    // ambiguously: the gutter expands, everything else opens.
    expect(css).toContain("z-index: 2");
    expect(block(TASKS_CSS, ".tasks-rowlink")).toContain("z-index: 1");
    // NO VISUAL CHANGE: the rotation moved onto the inner glyph, because rotating
    // the button would swing the chevron about the hit zone's centre instead of
    // its own and slide it visibly left.
    expect(block(TASKS_CSS, ".tasks-caret-glyph.is-open")).toContain("transform: rotate(90deg)");
    expect(TASKS_CSS).not.toContain(".tasks-caret.is-open {");
  });

  it("leaves a leaf row's gutter to the row link, rather than to an inert span", () => {
    // Both arms of the caret wear `.tasks-caret`, so anything that rule grants is
    // also granted to the empty placeholder on a row with nothing to expand. Two
    // of those grants would make the placeholder eat presses: the enlarged hit
    // zone paints it over the row's leading edge for the row's full height, and
    // `z-index: 2` lifts it above the stretched `.tasks-rowlink`. Nothing listens
    // on a span, so that corner of a one-message row would be dead — pointer
    // cursor and all, while every other pixel of the same row opens the chat.
    //
    // So the shared rule holds SPACE ONLY, and the growth and the stacking live
    // on the button.
    const shared = block(TASKS_CSS, ".tasks-caret");
    expect(shared).toContain("flex: 0 0 var(--tasks-caret-w)");
    expect(shared).not.toContain("z-index");
    expect(shared).not.toContain("position: relative");
    expect(shared).not.toContain("padding:");
    expect(shared).not.toContain("margin:");
    // Written twice over, so the `.prefs-section` copy must not smuggle back what
    // the bare one gave up.
    expect(block(TASKS_CSS, ".prefs-section .tasks-caret")).toBe(shared);
    // The placeholder really is a bare span: no handler, nothing to press.
    expect(ROW).toContain('<span className="tasks-caret" aria-hidden />');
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
    // It is the message's own `state`, not turnPhase: turnPhase reads `turn`, which
    // answers how the SESSION replied and is a question only a sent message has.
    const fn = LIB.slice(
      LIB.indexOf("export function messageEditEntry("),
      LIB.indexOf("\n}", LIB.indexOf("export function messageEditEntry(")),
    );
    expect(fn).toContain('m.state !== "pending"');
    expect(fn).not.toContain("turnPhase");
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
    // The message row's click and its Enter/Space are the same function, exactly as
    // the task row's are — and so is the stretched link's, which is the third way
    // in and spends nothing of its own.
    expect(THREAD).toContain("onClick={to ? undefined : () => pressMessage(m)}");
    expect(THREAD).toMatch(/onKeyDown=\{[\s\S]*?pressMessage\(m\);/);
    expect(THREAD).toMatch(/className="tasks-rowlink"[\s\S]*?pressMessage\(m\);/);
    const at = VIEWS.indexOf("const pressMessage = (m: TaskMessage)");
    const fn = VIEWS.slice(at, VIEWS.indexOf("\n  };", at));
    expect(fn).toContain("const entry = onEditEntry ? messageEditEntry(m) : null;");
    expect(fn).toContain("if (entry) onEditEntry?.(entry);");
    expect(fn).toContain("else openMessage(m);");
    // The edit arm marks nothing — a message that has not happened is not unread in
    // the first place...
    expect(fn).not.toContain("onRead(task.key, m)");
    expect(isUnread("sess-1", msg({ state: "pending", ran_at: 0 }), new Set())).toBe(false);
    // ...and the transcript arm keeps the per-message mark it always had.
    const open = VIEWS.slice(
      VIEWS.indexOf("const openMessage = (m: TaskMessage)"),
      VIEWS.indexOf("\n  };", VIEWS.indexOf("const openMessage = (m: TaskMessage)")),
    );
    expect(open).toContain("onRead(task.key, m);");
    // And the quiet pencil reads the very same answer, so the two cannot disagree
    // about which rows are editable.
    expect(THREAD).toContain("const fix = onEditEntry ? messageEditEntry(m) : null;");
    expect(THREAD).toContain("{fix && (");
    expect(THREAD).toContain("onEditEntry?.(fix);");
    expect(THREAD).not.toContain('m.state === "pending" && m.entry_id');
  });
});

// ---- where Archive is drawn ----------------------------------------------------
// Two claims the pure half cannot hold: that the action EXISTS on both views,
// and that it is silent until the row or card is pointed at. The second is the
// whole reason it was allowed onto a row at all, so it is read out of the source
// rather than left to a screenshot.

describe("the archive action", () => {
  it("sits in the List row's hover-revealed group, conditional on the intent", () => {
    // Drawn once (`fileButton`, the row's own) and seated over the id (the a/b
    // row, below): the row's JSX names the button, its definition carries the rest.
    const at = NODE.indexOf("const fileButton = file && (");
    const row = NODE.slice(at, NODE.indexOf("\n  );", at));
    // Only when the filing can be changed at all — a mid-run row grows nothing.
    expect(at).toBeGreaterThan(-1);
    expect(ROW).toContain("{fileButton}");
    // The button is `FileAct`, the one every view's id slot draws (2026-11-16).
    expect(row).toContain("<FileAct file={file}");
    // The same class group Run now / Edit / Cancel wear, which is what makes it
    // quiet — and the DIRECTION is a suffix, so one button covers both.
    expect(FILE_ACT).toContain('" tasks-act--" + file.kind');
    expect(FILE_ACT).toContain('file.kind === "archive" ? ICON_ARCHIVE : ICON_UNARCHIVE');
    // The words come from tasks-lib rather than from the row.
    expect(FILE_ACT).toContain('"aria-label": label ?? file.label');
  });

  it("goes BOTH ways now, from one intent, on both views", () => {
    // The way back is a button again (Akshil, 2026-08-19). It used to be
    // written-but-hidden on the row and LIVE on the Board — two answers to one
    // question, which is the divergence this page's vocabulary is written
    // against — so the thing to hold is that ONE function decides it and BOTH
    // views draw it.
    // The old flag is gone as CODE — it may be named in prose, because what it
    // was is why this button is shaped the way it is.
    expect(VIEWS).not.toMatch(/^\s*(const|let)\s+SHOW_UNARCHIVE/m);
    expect(VIEWS).not.toMatch(/SHOW_UNARCHIVE\s*&&/);
    // Once per view, and UNCONDITIONAL on both — including the row lent to the
    // chat landing's Recent chats (`variant`), which withheld it for a round
    // (Akshil, 2026-09-21: "when I hover over the status allow me to archive,
    // similar to the list item view in tasks page").
    expect((VIEWS.match(/const file = filingIntent\(task\);/g) ?? []).length).toBe(2);
    expect(VIEWS).not.toContain("chatVariant ? null : filingIntent(task)");
    // The row's button is drawn once (`fileButton`) and seated over the id.
    const fileButton = NODE.slice(
      NODE.indexOf("const fileButton = file && ("),
      NODE.indexOf("const pageDoor = "),
    );
    // One button per view, branching on the direction rather than two buttons
    // that could both render (or both not). The a/b card's id slot asks
    // `file ?`, and its hover strip draws no second one.
    expect((fileButton.match(/(?<![\w.])file && \(/g) ?? []).length).toBe(1);
    expect((CARD.match(/(?<![\w.])file && !ab && \(/g) ?? []).length).toBe(0);
    expect((CARD.match(/<FileAct\b/g) ?? []).length).toBe(1);
    // The direction is a class SUFFIX and a glyph choice, so neither view can
    // draw one direction's skin over the other's action.
    expect(FILE_ACT).toContain('tasks-act--" + file.kind');
    expect(FILE_ACT).toContain("ICON_ARCHIVE : ICON_UNARCHIVE");
    // And the old, wrong version of this button stays gone: its move named a
    // lane (Archive → In Progress), and nothing here names one.
    expect(filingIntent(task({ status: "archived" }))!.lane).toBe(null);
    // And the DRAG onto Done is the same verb, not a lane choice.
    expect(dropAction(task({ status: "archived" }), "done")).toEqual({ kind: "unarchive" });
    // Both directions are one server verb over the task key, composed nowhere on
    // the client. Lookbehind so `unarchiveTask` is not counted as an archive.
    expect((VIEWS.match(/(?<!un)archiveTask\(task\.key\)/g) ?? []).length).toBe(3);
    // Unarchive goes through ONE helper (performUnarchive), because all three
    // gestures owe the reader the same sentence about where the card went — so the
    // api call appears exactly once, inside it, and never at a call site.
    expect((VIEWS.match(/unarchiveTask\(/g) ?? []).length).toBe(1);
    expect((VIEWS.match(/performUnarchive\(task\.key\)/g) ?? []).length).toBe(3);
    // The glyph exists and is the archive box opened — same lid, same width, so
    // the two read as one pair in one slot.
    expect(VIEWS).toContain("const ICON_UNARCHIVE = icon(");
    const box = '<rect x="2" y="3" width="20" height="5" rx="1" />';
    expect(VIEWS.split(box).length - 1).toBe(2);
    // Skinned in CSS, and NOT hidden there: the same rule the strip obeys — an
    // `opacity: 0` button is still in the tab order.
    const live = TASKS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(live).toContain(".tasks-act--unarchive:hover:not(:disabled)");
    expect(live).not.toMatch(/\.tasks-act--unarchive[^{]*\{[^}]*display: none/);
  });

  it("is the ONE row action not behind SHOW_ROW_ACTIONS, on both views", () => {
    // Akshil, 2026-08-18: bring the archive button back, visible on hover. It was
    // the one hidden action that cost a CAPABILITY on the List rather than a
    // shortcut — filing a task away meant switching to the Board, expanding the
    // Archive lane and dragging.
    //
    // Out on BOTH views at once. It is one button on one kind of element, and a
    // List that can file a task where a card cannot is exactly the divergence the
    // shared flag exists to prevent.
    expect(NODE).toMatch(/const fileButton = file && \(\s*<FileAct/);
    expect(FILE_ACT).toContain('<button type="button" {...common} disabled={disabled}>');
    expect(CARD).not.toMatch(/\{file && !ab && \(\s*<button/);
    // Its neighbours are all still gated, each by its own guard rather than by a
    // group's, and their order survives whichever of them are rendered.
    for (const guarded of ["seen", "run", "chat"]) {
      expect(ROW).toContain(`{SHOW_ROW_ACTIONS && ${guarded} && (`);
    }
    expect(ROW.indexOf("{SHOW_ROW_ACTIONS && run && (")).toBeLessThan(
      ROW.indexOf("{SHOW_ROW_ACTIONS && chat && ("),
    );
    // And Archive is no longer IN that strip at all (2026-08-18): it is at the
    // row's LEADING edge, in the mark slot, ahead of every one of them — see "the
    // archive button swaps with the status ring" below.
    expect(ROW.indexOf("{file && (")).toBeLessThan(
      ROW.indexOf("{SHOW_ROW_ACTIONS && seen && ("),
    );
    // Hidden by OPACITY and not by `display`/`visibility`, deliberately: the
    // button has to stay in the tab order and light up when a keyboard reaches
    // it. (The actions that are gone are gone by not rendering, which is the same
    // rule from the other side — an invisible tabbable button is pressed blind.)
    const rest = block(TASKS_CSS, ".tasks-act");
    expect(rest).toContain("opacity: 0");
    expect(rest).not.toContain("display: none");
    expect(rest).not.toContain("visibility: hidden");
    expect(TASKS_CSS).toContain(".tasks-act:focus-visible");
  });

  it("is absent at rest and present on hover or focus", () => {
    // The group's resting state is invisible...
    const head = TASKS_CSS.indexOf(".tasks-act,\n.prefs-section .tasks-act {");
    expect(head).toBeGreaterThan(-1);
    expect(TASKS_CSS.slice(head, TASKS_CSS.indexOf("}", head))).toContain("opacity: 0;");
    // ...and both a pointer and a keyboard bring it back, on the row...
    expect(TASKS_CSS).toContain(".tasks-row:hover .tasks-act");
    expect(TASKS_CSS).toContain(".tasks-row:has(.tasks-act:focus-visible) .tasks-act");
    // ...and on a board card, which is not a row and needs its own pair.
    expect(TASKS_CSS).toContain(".tasks-card-wrap:hover .tasks-card-act");
    expect(TASKS_CSS).toContain(
      ".tasks-card-wrap:has(.tasks-card-act:focus-visible) .tasks-card-act",
    );
    // AND NEVER `:focus-within` ON THE CONTAINER (Akshil, 2026-08-18 — the stuck
    // Archive). A row contains the chevron and the stretched rowlink, and a card
    // wrap contains the card, all of them focusable by a plain click: `:focus-within`
    // kept the reveal alive on a row the pointer had already left. Mouse-out must
    // undo mouse-in.
    expect(TASKS_CSS).not.toContain(":focus-within .tasks-act");
    expect(TASKS_CSS).not.toContain(":focus-within .tasks-card-act");
    expect(TASKS_CSS).not.toContain(":focus-within .tasks-rowmark");
    // Reachable with a visible ring either way.
    expect(TASKS_CSS).toContain(".tasks-act:focus-visible");
    // House rule: never the property that animates layout and skin together.
    // As a DECLARATION — the file's own header names it in prose to forbid it.
    expect(TASKS_CSS).not.toMatch(/^\s*transition: all/m);
  });

  it("gives the board card the same action, so the drag is not the only way", () => {
    const card = VIEWS.slice(VIEWS.indexOf("function TaskCard("));
    expect(card).toContain("filingIntent(task)");
    expect(card).toContain("tasks-card-act");
    // A button cannot be nested inside a button, which is what the wrapper is
    // for — and what it is positioned against.
    expect(card).toContain("tasks-card-wrap");
    expect(TASKS_CSS).toMatch(/\.tasks-card-wrap\s*\{[^}]*position: relative/);
  });

  it("shares one strip with Run now instead of stacking on it", () => {
    // A failed task whose message is spent offers Run now AND Archive, and two
    // siblings each pinned to the same `right` would sit on top of each other.
    const card = VIEWS.slice(VIEWS.indexOf("function TaskCard("));
    // Run now is behind SHOW_ROW_ACTIONS since 2026-08-17 and Archive came back
    // out on 2026-08-18 — see "the hidden row actions" — so the strip is drawn
    // whenever EITHER survives its own guard, and its one-pin arrangement is
    // what the flag has to come back to.
    // …and the quick door out, which is on every card that HAS a page — the
    // fourth member of the strip since 2026-09-13; Discard, the draft card's
    // one action, the fifth since 2026-09-15; and Force start, which joined the
    // guard on 2026-09-12 (as `queue`, the caption, until 2026-09-21 — the
    // caption is gone from the card and the BUTTON's own condition is what the
    // strip now asks) because, like Archive, it is NOT behind SHOW_ROW_ACTIONS:
    // with that flag down it would otherwise be the Board's only way to start a
    // waiting message other than dragging a card out of a lane that is rolled
    // up whenever it is empty. Retry now (usage limit) joined on 2026-11-23 on
    // the same grounds.
    expect(card).toContain(
      "{((peekOn && page) || folderMissing || (hasDraft(task) && !heldInPeek)\n"
      + "        || canForceStart(task) || canRetryLimit(task) || jobs || (SHOW_ROW_ACTIONS && run)) && (",
    );
    expect(card).toContain('className="tasks-card-acts"');
    expect(TASKS_CSS).toMatch(/\.tasks-card-acts\s*\{[^}]*position: absolute/);
    expect(TASKS_CSS).toMatch(/\.tasks-card-acts\s*\{[^}]*display: flex/);
    // The strip is invisible chrome over a card that IS a button, so the gap
    // between its children must not swallow the press that opens the chat.
    expect(TASKS_CSS).toMatch(/\.tasks-card-acts\s*\{[^}]*pointer-events: none/);
    // The button takes its events back with its INK, not at rest: an invisible
    // control over a card that is itself a button ate the press that should have
    // opened the chat (bugbot, 2026-08-18 — the row's own fix, applied to the
    // card for the same reason).
    expect(TASKS_CSS).toMatch(
      /\.tasks-card-wrap:hover \.tasks-card-act,\n[^{]*\{[^}]*pointer-events: auto/,
    );
    expect(TASKS_CSS).not.toMatch(
      /\.tasks-card-act,\n\.prefs-section \.tasks-card-act \{[^}]*pointer-events: auto/,
    );
  });

  it("hands the slot back to the ring on the press, until the pointer leaves", () => {
    // The hover swap used to keep swapping THROUGH the press (Akshil,
    // 2026-08-19): clicking Archive keeps the pointer on the row, the intent
    // flips on the reload, and the slot instantly redrew the OPPOSITE verb — an
    // icon flip where a confirmation should be. A spent press now returns the
    // RING (drawing the new state, which is the feedback) and keeps the button
    // down until the pointer leaves the row; leave and return, and the reveal
    // re-arms with the now-opposite action.
    //
    // CSS cannot say "hovered, but the hover already spent its press", so the
    // ROW says it: a flag set on the filing press — on the press, not on the
    // answer, and for BOTH directions, because Unarchive flipped just as
    // instantly — and cleared by the row's own mouseleave.
    expect(NODE).toContain("const [refiled, setRefiled] = useState(false);");
    const refileAt = NODE.indexOf("const doRefile = async (intent: FilingIntent)");
    const refile = NODE.slice(refileAt, NODE.indexOf("\n  };", refileAt));
    expect(refile).toContain("setRefiled(true);");
    expect(ROW).toContain('(refiled ? " is-refiled" : "")');
    expect(ROW).toContain("onMouseLeave={() => setRefiled(false)}");
    // The suppression outranks the reveal, is scoped to the MARK SLOT's occupant
    // only, and takes the events down with the ink — so the button's enlarged
    // ::after zone (which inherits pointer-events) goes intangible with it.
    const down = block(
      TASKS_CSS,
      ".tasks-row.is-refiled:hover .tasks-rowmark .tasks-act:not(:focus-visible)",
    );
    expect(down).toContain("opacity: 0");
    expect(down).toContain("pointer-events: none");
    // And the ring comes back where the fade above took it away.
    const back = block(
      TASKS_CSS,
      ".tasks-row.is-refiled:hover .tasks-rowmark:not(:has(.tasks-act:focus-visible)) .schedule-ring",
    );
    expect(back).toContain("opacity: 1");
    // NEITHER HALF TOUCHES THE KEYBOARD: both step aside for the button's own
    // `:focus-visible` — the same arm the reveal and the handover honour — so a
    // tabbed-to button is never invisible over a faded ring. (That the two
    // selectors above RESOLVE at all, `:not(:focus-visible)` guards included, is
    // the claim; `block` throws on a selector list it cannot find.)
  });

  // ---- the a/b row (Akshil, 2026-11-15) ---------------------------------------
  // The stylesheet's half is scoped to `.tasks-row--ab`, which every row wears.

  it("a/b: the row always wears the modifier", () => {
    expect(ROW).toContain('className={"tasks-row tasks-row--ab"');
    // EVERY a/b rule is scoped to the modifier. (A rule keyed on the bare row
    // was how the legacy star picked up the a/b reveal.)
    const live = TASKS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const r of rules(live)) {
      for (const sel of r.selectors) {
        if (/tasks-idslot|tasks-bseat|task-icon-pick|task-star:focus-visible/.test(sel)) {
          // The List's row, or the Board card on the same switch (2026-11-16).
          expect(sel).toMatch(/tasks-row--ab|tasks-card-wrap--ab/);
        }
      }
    }
  });

  it("a/b: swaps Archive with the id, in the id's own box", () => {
    // The same button, drawn once (`fileButton`): the id slot holds it, the
    // mark slot never does.
    const from = ROW.indexOf('<span className="tasks-idslot">');
    expect(from).toBeGreaterThan(-1);
    const slot = ROW.slice(from, ROW.indexOf("</span>", from));
    expect(slot).toContain("<IdChip id={task.task_id}");
    expect(slot).toContain("{fileButton}");
    const markAt = ROW.indexOf('<span className="tasks-rowmark">');
    const mark = ROW.slice(markAt, ROW.indexOf("</span>", markAt));
    expect(mark).not.toContain("fileButton");
    expect((ROW.match(/\{fileButton\}|fileButton\}/g) ?? []).length).toBe(1);

    // NOTHING MOVES when they swap: the button is out of flow over the number.
    const box = block(TASKS_CSS, ".tasks-row--ab .tasks-idslot");
    expect(box).toContain("position: relative");
    expect(box).toContain("flex: 0 0 auto");
    expect(box).not.toContain("z-index");
    const button = block(TASKS_CSS, ".tasks-row--ab .tasks-idslot .tasks-act");
    expect(button).toContain("position: absolute");
    expect(button).toContain("left: 0");
    expect(button).toContain("right: 0");
    const zone = block(TASKS_CSS, ".tasks-row--ab .tasks-idslot .tasks-act::after");
    expect(zone).toContain("var(--tasks-row-pad-y)");
    expect(zone).toContain("var(--tasks-row-gap) / -2");
    // The number fades only where there is a button to hand over to, and the
    // keyboard arm is that button's own `:focus-visible`.
    const fade = block(TASKS_CSS, ".tasks-row--ab:hover .tasks-idslot:has(.tasks-act) .tasks-id");
    expect(fade).toContain("opacity: 0");
    expect(TASKS_CSS).toContain(".tasks-row--ab .tasks-idslot:has(.tasks-act:focus-visible) .tasks-id");
    expect(TASKS_CSS).not.toContain(":focus-within .tasks-idslot");
    // The spent press hands the slot back to the number until the pointer leaves.
    const down = block(
      TASKS_CSS,
      ".tasks-row--ab.is-refiled:hover .tasks-idslot .tasks-act:not(:focus-visible)",
    );
    expect(down).toContain("opacity: 0");
    expect(down).toContain("pointer-events: none");
    expect(
      block(
        TASKS_CSS,
        ".tasks-row--ab.is-refiled:hover .tasks-idslot:not(:has(.tasks-act:focus-visible)) .tasks-id",
      ),
    ).toContain("opacity: 1");
  });

  it("a/b: folder, then id — and the star and Open in their b seats", () => {
    // Folder, then the id slot, then PR.
    const folder = ROW.indexOf("<IdentityChip");
    expect(folder).toBeLessThan(ROW.indexOf('<span className="tasks-idslot">'));
    expect(ROW.indexOf('<span className="tasks-idslot">')).toBeLessThan(ROW.indexOf('className={"tasks-title"'));
    // The page door is one helper (`pageDoor`), seated over the time — never
    // in the strip.
    expect(NODE).toContain("const pageDoor = (to: string) => (");
    expect((VIEWS.match(/className="tasks-act tasks-act--page"/g) ?? []).length).toBe(1);
    expect(ROW).toContain("{pageDoor(page)}");
    const strip = ROW.slice(ROW.indexOf('className="tasks-acts"'), ROW.indexOf('className="tasks-row-msgs"'));
    expect(strip).not.toContain("pageDoor(page)");
    // The hint names the time it stands over.
    expect(NODE).toContain("task.provisional || !when.title");
  });

  it("a/b: puts the star over the count and the door over the time, each in a seat of no width", () => {
    const count = ROW.indexOf('className="tasks-row-msgs"');
    const fav = ROW.indexOf('className="tasks-bseat tasks-bseat--fav"');
    const time = ROW.indexOf('<span className="tasks-row-time" data-hint={when.title}>');
    const door = ROW.indexOf('className="tasks-bseat tasks-bseat--door"');
    expect(count).toBeGreaterThan(-1);
    expect(count).toBeLessThan(fav);
    expect(fav).toBeLessThan(time);
    expect(time).toBeLessThan(door);
    // Both seats are off the fit ladder's sums.
    expect(ROW).toContain('className="tasks-bseat tasks-bseat--fav" data-fit-skip=""');
    expect(ROW).toContain('className="tasks-bseat tasks-bseat--door" data-fit-skip=""');
    // One star per row, in its seat.
    expect((ROW.match(/<TaskStar task=\{task\} \/>/g) ?? []).length).toBe(1);

    // THE CSS: a zero-width seat, the control hung off its right edge.
    const seatBox = block(TASKS_CSS, ".tasks-row--ab > .tasks-bseat");
    expect(seatBox).toContain("flex: 0 0 0px");
    expect(seatBox).toContain("margin-left: calc(var(--tasks-row-gap) * -1)");
    const hung = block(TASKS_CSS, ".tasks-row--ab > .tasks-bseat > .task-star");
    expect(hung).toContain("position: absolute");
    expect(hung).toContain("right: 0");
    const star = rules(TASKS_CSS)
      .filter((r) => r.selectors.length === 1 && r.selectors[0] === ".tasks-row--ab > .tasks-bseat > .task-star")
      .map((r) => r.body)
      .join("");
    expect(star).toContain("opacity: 0");
    expect(star).toContain("pointer-events: none");
    const shown = block(TASKS_CSS, ".tasks-row--ab:hover > .tasks-bseat > .task-star");
    expect(shown).toContain("opacity: 1");
    expect(shown).toContain("pointer-events: auto");
    const aside = block(TASKS_CSS, ".tasks-row--ab:hover > .tasks-row-msgs:has(+ .tasks-bseat > .task-star)");
    expect(aside).toContain("opacity: 0");
    expect(TASKS_CSS).toContain(".tasks-row--ab:hover > .tasks-row-time:has(+ .tasks-bseat--door)");
    expect(TASKS_CSS).not.toContain(":focus-within > .tasks-bseat");
    expect(TASKS_CSS).toContain("@media (hover: none)");
  });

  it("a/b: keeps the legacy row's count-to-time spacing — the door gives, not the column", () => {
    // Owner, 2026-11-15: the count, the time and the gap between them are the
    // legacy row's at rest. No widened time cell, no door-width token.
    const live = TASKS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(live).not.toContain("--tasks-door-w");
    for (const r of rules(live)) {
      if (r.selectors.some((s) => s.includes("tasks-row--ab") && s.includes("tasks-row-time"))) {
        expect(r.body).not.toMatch(/min-width|width:|padding|margin/);
      }
    }
    // The legacy seams (6px over the 4px gap) are the only spacing the count and
    // the time get, on both rows.
    expect(block(TASKS_CSS, ".tasks-row > .tasks-row-msgs")).toContain("margin-left: 1px");
    // The door is the one that gives: a tighter skin, and above it the star.
    const skin = block(TASKS_CSS, ".tasks-row--ab > .tasks-bseat--door > .tasks-act--page");
    expect(skin).toContain("padding: 0 3px");
    expect(skin).toContain("gap: 2px");
    expect(skin).not.toContain("width");
    expect(
      rules(TASKS_CSS)
        .filter((r) => r.selectors.length === 1 && r.selectors[0] === ".tasks-row--ab > .tasks-bseat > .task-star")
        .map((r) => r.body)
        .join(""),
    ).toContain("z-index: 3");
  });

  it("a/b: keeps the star and the door when the fit ladder folds the count and the time", () => {
    // Folded or not, a pointer seats them in flow ("Under a pointer"); the door
    // is the arrow alone, in the word's own 3px skin — no 22px square, whose
    // centred arrow left dead space before the row's edge (owner, 2026-11-16).
    const glyph = block(
      TASKS_CSS,
      '.tasks-list[data-fit]:not([data-fit="0"]) .tasks-row--ab > .tasks-bseat--door > .tasks-act--page',
    );
    expect(glyph).toContain("font-size: 0");
    expect(glyph).not.toMatch(/width|padding/);
    expect(TASKS_CSS).not.toContain('.tasks-list[data-fit]:not([data-fit="0"]) .tasks-row--ab:hover');
    expect(TASKS_CSS).not.toContain('[data-fit="4"]) .tasks-row--ab:hover');
    // A touch screen has no pointer, so there the folded seats keep their boxes at rest.
    const from = TASKS_CSS.indexOf("@media (hover: none)", TASKS_CSS.indexOf("A FOLDED A ITEM"));
    const touch = TASKS_CSS.slice(from, TASKS_CSS.indexOf("\n}\n", from));
    expect(block(touch, '.tasks-list[data-fit]:not([data-fit="0"]) .tasks-row--ab > .tasks-bseat--door')).toContain(
      "flex-basis: 22px",
    );
    expect(readFileSync(join(SHELL, "row-fit.ts"), "utf8")).toContain(
      'child.hasAttribute("data-fit-skip")',
    );
  });

  it("a/b: under a pointer seats the star and the door in flow — title, star and door 10px of ink apart", () => {
    // Owner, 2026-11-16: the star sat on "↗ Open", and the title stopped short
    // of the star. The a items leave the flow (out of it, not `display: none`,
    // so lan.css can put them back), the b seats take boxes, and the title runs
    // up to the star.
    const at = TASKS_CSS.indexOf("@media (hover: hover) {");
    expect(at).toBeGreaterThan(-1);
    const arm = TASKS_CSS.slice(at, TASKS_CSS.indexOf("\n}\n", at));
    const P = [":hover", ":has(.tasks-act:focus-visible)", ":has(.task-star:focus-visible)"];
    for (const p of P) {
      expect(block(arm, `.tasks-row--ab${p} > .tasks-row-msgs:has(+ .tasks-bseat > .task-star)`)).toContain(
        "position: absolute",
      );
      expect(block(arm, `.tasks-row--ab${p} > .tasks-row-time:has(+ .tasks-bseat--door)`)).not.toContain(
        "display",
      );
      const seat = block(arm, `.tasks-row--ab${p} > .tasks-bseat:not(:empty)`);
      expect(seat).toContain("flex: 0 0 auto");
      expect(seat).toContain("width: auto");
      // The seam's 6px less the star's 2px inset: 4 + 4 + 2 = 10px of ink.
      expect(seat).toContain("margin-left: 4px");
      expect(block(arm, `.tasks-row--ab${p} > .tasks-bseat > .task-star`)).toContain("position: relative");
      expect(block(arm, `.tasks-row--ab${p} > .tasks-bseat > .tasks-act`)).toContain("transform: none");
      // The door's ink ends where the time's did: 3px side + hairline into the padding.
      expect(block(arm, `.tasks-row--ab${p} > .tasks-bseat--door`)).toContain("margin-right: -4px");
    }
    // No star: the door stands a whole seam off the count.
    expect(block(arm, ".tasks-row--ab:hover > .tasks-bseat--fav:empty ~ .tasks-bseat--door")).toContain(
      "margin-left: 6px",
    );
    // The empty strip still draws no wash over the title's tail.
    expect(block(TASKS_CSS, ".tasks-row--ab > .tasks-acts > .tasks-acts-inner:empty")).toContain("display: none");
    // The ladder reads a pointed-at row as it was at rest.
    expect(readFileSync(join(SHELL, "row-fit.ts"), "utf8")).toContain(
      "rowRestNeed(row, costs.current, rest.current)",
    );
  });

  it("a/b: never folds the folder chip — the title gives instead", () => {
    // Owner, 2026-11-16: "it hides folder tag why, don't hide that". The rung
    // keeps its number for the legacy row and folds nothing on the a/b row.
    const fold = TASKS_CSS.indexOf('.tasks-list:is([data-fit="3"], [data-fit="4"])\n  .tasks-row');
    expect(fold).toBeGreaterThan(-1);
    expect(TASKS_CSS.slice(fold, TASKS_CSS.indexOf("{", fold))).toContain(
      ".tasks-row:not(.tasks-row--ab)\n  .schedule-tv-id-shield:has(.schedule-tv-id)",
    );
  });

  it("a/b: the phone takes Archive out of the tab order, and keeps the count and the time in flow", () => {
    // CodeRabbit, PR #2285: invisible-but-focusable is a control a keyboard presses blind.
    const LAN_CSS = readFileSync(join(SHELL, "../lan/lan.css"), "utf8");
    const archive = block(LAN_CSS, ".lan-tasks .tasks-row--ab.tasks-row--ab .tasks-idslot .tasks-act");
    expect(archive).toContain("display: none");
    expect(archive).not.toContain("opacity");
    const kept = rules(LAN_CSS).filter((r) =>
      r.selectors.includes(".lan-tasks .tasks-row--ab.tasks-row--ab > .tasks-row-time:has(+ .tasks-bseat--door)"),
    );
    expect(kept.map((r) => r.body).join("")).toContain("position: relative");
    // …and drawn: tasks.css hides them outright under a pointer (CodeRabbit, #2285).
    expect(kept.map((r) => r.body).join("")).toContain("visibility: visible");
  });

  it("a/b: the narrow Home tile reserves the star's seat on a touch screen", () => {
    // CodeRabbit, PR #2285: at ≤360px the count is gone, and on `hover: none`
    // the star shows at rest — without a seat it sat on the title's tail.
    const HOME = readFileSync(join(SHELL, "../styles/home.css"), "utf8");
    const at = HOME.indexOf("@container (max-width: 360px)");
    const query = HOME.slice(at, HOME.indexOf("\n}\n", at));
    const touch = query.slice(query.indexOf("@media (hover: none)"));
    expect(touch.length).toBeGreaterThan(0);
    const seat = block(touch, ".hw-task-rows .tasks-row--ab > .tasks-bseat--fav");
    expect(seat).toContain("flex-basis: 18px");
    expect(seat).toContain("width: 18px");
    expect(seat).toContain("margin-left: 0");
  });

  it("a/b: makes the favourite's status icon the icon picker's button, above the row link", () => {
    // Akshil, 2026-11-15: "click on status icon, when it is fav … change icon".
    // RingSeat wraps the ring in TaskIconPick; TaskIconPick draws its button
    // only on a numbered task with the experiment on.
    const markAt = ROW.indexOf('<span className="tasks-rowmark">');
    const mark = ROW.slice(markAt, ROW.indexOf("</span>", markAt));
    expect(mark).toMatch(/<RingSeat task=\{task\}[^>]*>\s*<StatusIcon/);
    const seat = VIEWS.slice(VIEWS.indexOf("function RingSeat("), VIEWS.indexOf("function TaskNode("));
    expect(seat).toContain("<TaskIconPick task={task}");
    const lift = block(TASKS_CSS, ".tasks-row--ab > .tasks-rowmark .task-icon-pick");
    expect(lift).toContain("z-index: 2");
  });

  it("a/b: wears the folder as a capsule, the rail card's place-tag ends", () => {
    const pill = block(TASKS_CSS, ".tasks-row--ab .schedule-tv-id--tag:not(.task-pr-num)");
    expect(pill).toContain("border-radius: 999px");
    expect(pill).toContain("padding-inline: 7px");
    // Height, font, hairline and colours are the tag's own: nothing else here.
    expect(pill).not.toMatch(/font|border:|color|height|padding-block/);
    // …and the legacy tag keeps its corners.
    expect(block(TASKS_CSS, ".tasks-row .schedule-tv-id--tag")).toContain("border-radius: 5px");
  });

  it("is bigger to aim at than it is to look at", () => {
    // 22px was a small target for a control the pointer arrives at sideways, so the
    // ZONE grows and the SKIN does not (Akshil, 2026-08-18). A pseudo-element and
    // not padding: the button is out of flow and centred by a transform on its own
    // box, so padding would move the centre and, worse, grow the box the hover fill
    // paints.
    const zone = block(TASKS_CSS, ".tasks-rowmark .tasks-act::after");
    expect(zone).toContain("position: absolute");
    // The painted box is untouched — still the 22px every `.tasks-act` is.
    const button = block(TASKS_CSS, ".tasks-rowmark .tasks-act");
    expect(button).not.toContain("padding");
    expect(button).not.toContain("width");

    // EVERY INSET IS DERIVED, NOT TYPED, and the reason is a bug a typed number
    // caused: a `-10px` right reach lapped 3px OVER the id chip, so a press aimed
    // at the id fired Archive (Bugbot, MEDIUM, 2026-08-18). The button already
    // hangs `--tasks-archive-overhang` past its 16px slot before it grows at all,
    // so the free space on a side is that side's spacing token LESS the overhang —
    // and a typed number is the same mistake waiting for the next retune.
    expect(zone).toContain("--tasks-archive-overhang: calc((22px - var(--tasks-rail-w)) / 2)");
    expect(zone).toContain("var(--tasks-archive-overhang) - var(--tasks-row-pad-y)");
    expect(zone).toContain("var(--tasks-archive-overhang) - var(--tasks-row-gap)");
    // No literal length survives in the inset itself.
    const insets = (zone.match(/inset: ([^;]+);/s) ?? ["", ""])[1].trim().split(/\s+/);
    expect(insets).toHaveLength(4);
    expect(insets.join(" ")).not.toMatch(/-?\d+px/);
    // Top and bottom are the one vertical reach — the row's full height, never past
    // it, or this button covers the NEIGHBOURING row's link.
    expect(insets[0]).toBe("var(--tasks-archive-reach-y)");
    expect(insets[2]).toBe("var(--tasks-archive-reach-y)");
    // Right stops on the id chip's edge; left stops on the caret's enlarged zone,
    // which sits at the same `z-index: 2` earlier in the DOM and would lose the
    // overlap. Left is half a gap shorter than right, which is what keeps them apart.
    expect(insets[1]).toBe("var(--tasks-archive-reach-r)");
    expect(insets[3]).toBe("var(--tasks-archive-reach-l)");
    expect(zone).toContain("var(--tasks-row-gap) / 2");
    expect(zone).toContain("--tasks-archive-reach-l: 0px");
  });

  it("seats the board card's archive over its id, never in its ring", () => {
    // The a/b card (2026-11-16): the List row's id slot, not its ring's.
    expect(CARD).toContain('<span className="tasks-idslot">');
    expect(CARD).not.toContain('"tasks-act tasks-card-act tasks-act--" + file.kind');
    expect(CARD).not.toContain("tasks-rowmark");
    expect(TASKS_CSS).toMatch(/\.tasks-card-acts\s*\{[^}]*position: absolute/);
  });

  it("never paints it red — archiving destroys nothing", () => {
    // Cancel's hue is the destructive one and the two are one flick apart; using
    // it here would assert the very thing archiving exists to deny.
    // Both directions, and they share one skin — see the CSS note: the two never
    // appear together, so a hue telling them apart would contrast with nothing.
    for (const sel of [".tasks-act--archive:hover", ".tasks-act--unarchive:hover"]) {
      const at = TASKS_CSS.indexOf(sel);
      expect(at).toBeGreaterThan(-1);
      expect(TASKS_CSS.slice(at, TASKS_CSS.indexOf("}", at))).not.toContain("--error");
    }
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
    // One lane, spelled once — NOT `inFlight`, which names both.
    expect(LIB).toContain('return taskColumn(task) === "in_progress";');
    // And the hint is the refusal's own first clause, so the caption and the
    // 409 cannot promise different reasons.
    expect(ERASE_BLOCKED_HINT).toBe("Stop the run first");
  });

  it("has a glyph of its own, sharing nothing with the archive pair", () => {
    expect(VIEWS).toContain("export const ICON_TRASH = icon(");
    // 12px — the row's mark size, since it prefixes an 11px sentence.
    const at = VIEWS.indexOf("export const ICON_TRASH = icon(");
    const glyph = VIEWS.slice(at, VIEWS.indexOf(");", at));
    expect(glyph).toContain(", 12");
    // NOT the archive box: the reversible pair share a silhouette on purpose,
    // so the irreversible verb must not join it.
    expect(glyph).not.toContain('<rect x="2" y="3"');
  });

  it("prefixes the List row's Folder missing sentence, and stops the row's press", () => {
    // A row whose folder is gone has nothing else left to do, which is why the
    // trash is on that row and beside those words rather than in the action
    // group at the row's other end (one flick from Run now).
    expect(ROW).toContain('className="tasks-act tasks-act--delete"');
    expect(ROW.indexOf("{ICON_TRASH}")).toBeLessThan(ROW.indexOf('className="tasks-row-missing"'));
    // Both are the same row's answer to the same fact.
    expect((ROW.match(/\{folderMissing && \(/g) ?? []).length).toBe(2);
    expect(ROW).toContain("aria-label={`Delete ${shortTaskId(task.task_id)} forever`}");
    expect(ROW).toContain('data-hint={eraseBlocked(task) ? ERASE_BLOCKED_HINT : "Delete task forever"}');
    expect(ROW).toContain("disabled={eraseBlocked(task)}");
    // Without this the row's own activate raises the missing-folder toast over
    // the dialog the press just opened.
    const at = ROW.indexOf('className="tasks-act tasks-act--delete"');
    expect(ROW.slice(at, ROW.indexOf("{ICON_TRASH}", at))).toContain("e.stopPropagation();");
  });

  it("is a door only on a card whose folder is gone, first in the strip", () => {
    const CARDS_SRC = readFileSync(join(SHELL, "TaskCards.tsx"), "utf8");
    const head = CARDS_SRC.slice(CARDS_SRC.indexOf("<header"), CARDS_SRC.indexOf("</header>"));
    // TWO danger doors now, and the Delete one is the SECOND: the discard
    // (design §5 — the List's and the Board's own trash, on this wall too) sits
    // first, and the two cannot both be drawn (discard stands down on a folder
    // that is gone, where the delete is the stronger claim).
    const del = head.indexOf("{/* Delete for good");
    const at = head.indexOf('className="task-card-door task-card-door--danger"', del);
    expect(at).toBeGreaterThan(0);
    // GATED on `gone` (Akshil, 2026-09-07): a task that still opens is archived.
    expect(head.slice(del, at)).toContain("{gone && (");
    // (On the a/b tile Archive is the id slot's, not a door: 2026-11-16.)
    expect(head).toContain("{(explorer || gone || jobs || (hasDraft(task) && !heldInPeek)) && (");
    // Trash, then the folder (Archive is the id slot's).
    expect(head.indexOf("ICON_TRASH")).toBeLessThan(head.indexOf("ICON_FOLDER"));
    // …and the discard is the strip's first member, the same seat it takes on
    // the List row and the Board card.
    expect(head.indexOf("Discard draft")).toBeLessThan(del);
    expect(CARDS_SRC).toContain("const blocked = eraseBlocked(task);");
    expect(head).toContain("disabled={blocked || acting}");
    expect(head.slice(at, head.indexOf("{ICON_TRASH}", at))).toContain("e.stopPropagation();");
    // The popup's head has the same door in the same place: left of Archive.
    const peek = CARDS_SRC.slice(CARDS_SRC.indexOf("function TaskPeek("));
    const acts = peek.slice(peek.indexOf("headActions={"), peek.indexOf("initialFocus", peek.indexOf("headActions={")) || undefined);
    expect(acts).toContain("modal-head-act--danger");
    expect(acts.indexOf("{gone && (")).toBeLessThan(acts.indexOf("{filing && ("));
    expect(acts.indexOf("ICON_TRASH")).toBeLessThan(acts.indexOf("ICON_ARCHIVE"));
    expect(peek).toContain("<EraseTaskModal");
    // The confirm REPLACES the popup rather than stacking a second Modal on it,
    // and the popup's Delete is greyed while the run is live (bugbot, PR #1049).
    // The confirm is a SECOND Modal portaled after the popup (paints above,
    // holds focus), the popup stays mounted (its chat frame keeps its draft)
    // and is inert to its own closers meanwhile (review, PR #1049).
    expect(peek.indexOf("</Modal>")).toBeLessThan(peek.indexOf("<EraseTaskModal"));
    expect(peek).toContain("onClose={erasing ? () => {} : onClose}");
    expect(acts).toContain("disabled={acting || blocked}");
    expect(acts).toContain('title={blocked ? ERASE_BLOCKED_HINT : "Delete task forever"}');
  });

  it("is in the Board card's hover strip, only when the folder is gone", () => {
    const VIEWS_SRC = readFileSync(join(SHELL, "ScheduleTaskViews.tsx"), "utf8");
    const start = VIEWS_SRC.indexOf('<span className="tasks-card-acts">');
    const strip = VIEWS_SRC.slice(start, VIEWS_SRC.indexOf("</span>\n      )}", start));
    // TWO trashes in this strip since 2026-09-15 — Discard on a draft card,
    // Delete forever on a card whose folder is gone — and they are one button
    // under two conditions that cannot both be true (each stands down for the
    // other). This test is about the second, so it reads past the first.
    const at = strip.indexOf(
      'className="tasks-act tasks-card-act tasks-act--delete"',
      strip.indexOf("Discard draft"),
    );
    expect(at).toBeGreaterThan(0);
    expect(strip.slice(0, at)).toContain("{folderMissing && (");
    // Archive is the id slot's on the a/b card: not in this strip.
    expect(strip).not.toContain("ICON_ARCHIVE");
    // The strip is drawn for a gone folder even with nothing to file.
    expect(VIEWS_SRC).toContain(
      "{((peekOn && page) || folderMissing || (hasDraft(task) && !heldInPeek)\n"
      + "        || canForceStart(task) || canRetryLimit(task) || jobs || (SHOW_ROW_ACTIONS && run)) && (",
    );
    // And the foot is back to the sentence alone — no trash before it there.
    const foot = VIEWS_SRC.slice(
      VIEWS_SRC.indexOf('<span className="schedule-tv-card-foot">'),
      VIEWS_SRC.indexOf("</button>", VIEWS_SRC.indexOf('<span className="schedule-tv-card-foot">')),
    );
    expect(foot).not.toContain("tasks-act--delete");
  });

  it("goes through ONE dialog, which names what it destroys and cannot be undone", () => {
    // LIFTED to platform/ui so the Claude chat's kebab can use the same dialog
    // (Akshil, 2026-09-08); shell/EraseTaskModal.tsx is a re-export.
    const MODAL = readFileSync(
      join(SHELL, "..", "platform", "ui", "EraseTaskModal.tsx"),
      "utf8",
    );
    // One endpoint, called in one place on the client.
    expect(API_TYPES).toContain('"/api/tasks/erase"');
    expect(MODAL).toContain("await eraseTask(task.key);");
    for (const src of [VIEWS, readFileSync(join(SHELL, "TaskCards.tsx"), "utf8")]) {
      expect(src).toContain("<EraseTaskModal");
      expect(src).not.toContain("eraseTask(");
    }
    // The words: the target in the title, the consequence in the body, the
    // permanence in bold, the verb on the button.
    expect(MODAL).toContain("title={`Delete ${shortTaskId(task.task_id)}?`}");
    // Two sentences, no path, no id (Akshil, 2026-09-07).
    expect(MODAL).toContain(
      "This deletes the Claude session transcript behind this task.",
    );
    expect(MODAL).not.toContain("pending runs");
    expect(MODAL).not.toContain("cc-mono");
    expect(MODAL).toContain("<b>This is permanent and cannot be undone.</b>");
    expect(MODAL).toContain('className="btn btn-danger"');
    expect(MODAL).toContain('{busy ? "Deleting…" : "Delete forever"}');
    expect(MODAL).toContain('className="btn btn-secondary"');
    // The refusal is shown INSIDE the dialog, verbatim — the button that earned
    // it is still under the pointer.
    expect(MODAL).toContain("setErr((e as Error).message);");
    expect(MODAL).toContain('className="deploy-error"');
    // The receipt is the PAGE's, because the row it is about has just gone.
    // No tier override any more — a clean delete only pops (tone: "info"
    // default is transient) rather than staying in the panel, per the
    // retention-narrowing reversal.
    for (const src of [VIEWS, readFileSync(join(SHELL, "TaskCards.tsx"), "utf8")]) {
      expect(src).toContain('notify({ title: `Deleted ${shortTaskId(task.task_id)}`, tone: "info" });');
      expect(src).not.toContain('tier: "trail"');
    }
  });

  it("is muted at rest on both surfaces and red only under the pointer", () => {
    const CARDS_CSS_SRC = readFileSync(join(SHELL, "../styles/task-cards.css"), "utf8");
    // The row's trash is an ordinary `.tasks-act` — silent until the row is
    // pointed at, still reachable by keyboard — with the hue only on hover.
    expect(TASKS_CSS).toContain(".tasks-act--delete:hover:not(:disabled)");
    expect(TASKS_CSS).toContain(".tasks-act--delete:focus-visible:not(:disabled)");
    expect(block(TASKS_CSS, ".tasks-act--delete:hover:not(:disabled)")).toContain(
      "color: var(--error)",
    );
    // `--error` is the token the sentence it prefixes already uses, so the two
    // light up in one colour.
    expect(block(TASKS_CSS, ".tasks-row-missing")).toContain("color: var(--error)");
    // The card's door: through the strip like every other door rule, or the
    // page's `.prefs-section button` blanks it.
    expect(CARDS_CSS_SRC).toContain(
      ".task-card-doors > .task-card-door--danger:hover:not(:disabled)",
    );
    expect(CARDS_CSS_SRC).not.toMatch(/\n\.task-card-door--danger[:\s{]/);
    // Nothing anywhere paints it red at rest.
    expect(block(CARDS_CSS_SRC, ".task-card-doors > .task-card-door")).not.toContain("--error");
  });
});

// ---- where Run now and Mark read are drawn -------------------------------------
// The Board had no run action at all: it was on the List row and in the calendar
// popover and simply missing from the kanban card (Akshil, 2026-08-17: "I have a
// rerun option in list, I have a rerun option in calendar, but I don't have a
// rerun option in Kanban"). And clearing a task's unread was one click per
// message. Both claims are about WHERE a control is, so both are read out of the
// source rather than left to a screenshot.

const NODE = VIEWS.slice(
  VIEWS.indexOf("function TaskNode("),
  VIEWS.indexOf("export function TaskBoard("),
);
/** The filing button every view's slot draws (FileAct, 2026-11-16). */
const FILE_ACT = VIEWS.slice(
  VIEWS.indexOf("export function FileAct("),
  VIEWS.indexOf("function TaskNode("),
);
const BOARD = VIEWS.slice(
  VIEWS.indexOf("export function TaskBoard("),
  VIEWS.indexOf("function TaskCard("),
);
const CARD = VIEWS.slice(VIEWS.indexOf("function TaskCard("));
/** The row's own gesture, on both the pointer and the keyboard. */
const ACTIVATE = (() => {
  const at = VIEWS.indexOf("const activate = () => {");
  return VIEWS.slice(at, VIEWS.indexOf("\n  };", at));
})();
/** The List's task row, which ends where the thread it can open begins. */
const ROW = (() => {
  const from = VIEWS.indexOf('className={"tasks-row tasks-row--ab"');
  return VIEWS.slice(from, VIEWS.indexOf("{open && (", from));
})();
/** The expanded thread — one message row per message — which is where ROW stops. */
const THREAD = VIEWS.slice(
  VIEWS.indexOf("{open && (", VIEWS.indexOf('className={"tasks-row tasks-row--ab"')),
  VIEWS.indexOf("export function TaskBoard("),
);

// ---- the Draft chip, and where it sits (design.md, Round 2) -------------------
// It moved out of the id line and into the row's tag strip the day it became a
// filter. These read the source, because the argument is entirely about ORDER
// and a rendered DOM would only say that the chip is present.

describe("the Draft chip", () => {
  it("is a lucide PencilLine and the word, not a ✎ in a string", () => {
    // One glyph family for the whole page: every other mark on these rows is an
    // inline lucide path at the same stroke, and a text pencil rendered at the
    // font's mercy.
    expect(DRAFT_CHIP).toBe("Draft");
    expect(VIEWS).toContain("const ICON_PENCIL_LINE = icon(");
    expect(VIEWS).not.toContain("✎");
    // …and it is lucide's OWN pencil-line, copied out of node_modules verbatim.
    // What was here before was `ICON_PENCIL` with a stub stroke bolted onto it,
    // which at 11px read as a broken Edit glyph (Akshil, 2026-09-11).
    const lucide = readFileSync(
      join(import.meta.dir, "../../node_modules/lucide-react/dist/esm/icons/pencil-line.mjs"),
      "utf8",
    );
    const mark = VIEWS.slice(
      VIEWS.indexOf("const ICON_PENCIL_LINE = icon("),
      VIEWS.indexOf("// The two halves of Cancel"),
    );
    for (const d of lucide.matchAll(/d: "([^"]+)"/g)) expect(mark).toContain(d[1]);
    // The old hand-drawn data is gone, and the Edit pencil's is not reused.
    expect(mark).not.toContain("m15 5 3 3");
    expect(mark).not.toContain("M12 20h9");
    const chip = VIEWS.slice(
      VIEWS.indexOf("export function DraftChip("),
      VIEWS.indexOf("There is no `UnreadDot`"),
    );
    expect(chip).toContain("{ICON_PENCIL_LINE}");
    expect(chip).toContain("{draft.text}");
    // It is NOT the Edit pencil: that one is a verb on a button, this is a noun
    // on a badge, and drawing them alike would make an inert mark read as a
    // control.
    expect(VIEWS).toContain("const ICON_PENCIL = icon(");
  });

  it("sits at the RIGHT of a List row; the folder chip sits LEFT, before the id", () => {
    const chip = ROW.indexOf("<DraftChip");
    const folder = ROW.indexOf("<IdentityChip");
    const id = ROW.indexOf("<IdChip id={task.task_id}");
    const title = ROW.indexOf('className={"tasks-title"');
    expect(chip).toBeGreaterThan(-1);
    // …and no longer beside the id, which is where it lived for a round.
    expect(chip).toBeGreaterThan(id);
    expect(ROW.indexOf('className="tasks-grow"')).toBeLessThan(chip);
    // The folder chip moved to the row's left end (Akshil, 2026-09-15), and
    // the a/b row (2026-11-15) puts it first: folder, id, title.
    expect(folder).toBeLessThan(id);
    expect(id).toBeLessThan(title);
  });

  it("sits in the same seat on a Board card — the foot, before the folder", () => {
    const foot = CARD.slice(CARD.indexOf('className="schedule-tv-card-foot"'));
    expect(foot.indexOf("<DraftChip")).toBeGreaterThan(-1);
    expect(foot.indexOf("<DraftChip")).toBeLessThan(foot.indexOf("<IdentityChip"));
    // Gone from the card's HEAD, where it used to sit beside the id.
    const head = CARD.slice(
      CARD.indexOf('className="schedule-tv-card-head"'),
      CARD.indexOf('className="schedule-tv-card-foot"'),
    );
    expect(head).not.toContain("<DraftChip");
  });

  it("is the SAME control in all three views that draw it", () => {
    // The wall was the exception for a day — a plain label, on the reading that
    // it draws no draft ROW so a press would empty it (CARD_LANES). Reversed
    // (Akshil, 2026-09-12): a card's chip is never a draft row's (a card has a
    // session by construction), it is an ordinary conversation holding unsent
    // words, and those cards keep wearing the chip after the press. So one chip,
    // one gesture, three views.
    expect(ROW).toContain("onPick={onPickDraft}");
    expect(CARD).toContain("<DraftChip draft={draft} onPick={onPickDraft} active={draftOn} />");
    expect(CARDS).toContain("{draft && <DraftChip draft={draft} onPick={onPickDraft} active={draftOn} />}");
    // …and the wall is handed them by the page, the way the other two are.
    expect(SCHEDULED.slice(SCHEDULED.indexOf("<TaskCards"))).toContain("onPickDraft={pickDraft}");
    // On the Cards wall the chip sits immediately BEFORE the folder chip, which
    // is the seat it has on a List row and on a Board card's foot.
    const cardsHead = CARDS.slice(CARDS.indexOf('className="task-card-head-row"'));
    expect(cardsHead.indexOf("<DraftChip")).toBeGreaterThan(-1);
    expect(cardsHead.indexOf("<DraftChip")).toBeLessThan(cardsHead.indexOf("<IdentityChip"));
  });

  it("…and the card's head row SPENDS its free space once, at the group's head", () => {
    // Akshil, 2026-09-12, screenshot: the chip floating mid-row on the wall. The
    // JSX order above was already right; the CSS was not. `margin-left: auto` is
    // asked of a SHAPE — IdentityChip's shield — and the pressable Draft chip
    // arrives in the very same shield, so a card carrying both had two auto
    // margins in one flex line, which splits the free space between them rather
    // than pushing the group right.
    expect(block(CARDS_CSS, ".task-card-head-row > .schedule-tv-id-shield"))
      .toContain("margin-left: auto;");
    // Everything after the first shape in the group gives its own back, so the
    // group is chip, folder, time with the row's ordinary gap between them —
    // the List's and the Board's seat, not a third one.
    const rest = block(
      CARDS_CSS,
      ".task-card-head-row > .schedule-tv-id-shield ~ .schedule-tv-id-shield",
    );
    expect(rest).toContain("margin-left: 0;");
    // The gap is the row's own and nothing adds to it.
    expect(block(CARDS_CSS, ".task-card-head-row")).toContain("gap: 8px;");
  });

  it("wears an ON pill at rest — the folder chip's shape, in its own red", () => {
    // The only trace this filter has: there is no popover holding a count for
    // it and no entry in the Status menu, so a chip that did not show its own
    // state would leave a narrowed page unexplainable.
    expect(TASKS_CSS).toContain("button.tasks-draft-pill.is-on {");
    const on = block(TASKS_CSS, "button.tasks-draft-pill.is-on");
    // The SHAPE is the folder tag's — a wash and an inset hairline — and the
    // HUE is this chip's own (Akshil, 2026-09-12): a red word in a blue box was
    // two hues arguing inside one 40px chip.
    expect(on).toContain("background: color-mix(in srgb, var(--error) 14%, transparent);");
    expect(on).toContain(
      "box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--error) 28%, transparent);",
    );
    expect(on).not.toContain("var(--accent)");
    // The same pill the outcome tag is — one shape for one kind of mark.
    expect(VIEWS).toContain('"tasks-outcome-pill tasks-draft-pill"');
    // …and inside the row's shield, so a near-miss in the row's padding opens
    // nothing (IdentityChip's own note).
    const chip = VIEWS.slice(VIEWS.indexOf("export function DraftChip("));
    expect(chip.slice(0, chip.indexOf("There is no `UnreadDot`")))
      .toContain('className="schedule-tv-id-shield"');
  });

  it("is RED — the ink and the glyph, and nothing else painted", () => {
    // Akshil, 2026-09-12: Gmail's "Draft". The word and the pencil take the
    // page's error colour; no fill, no hairline, no second treatment. One rule
    // covers all three views because all three draw `.tasks-draft-pill`.
    const pill = block(TASKS_CSS, ".tasks-draft-pill");
    expect(pill).toContain("color: var(--error);");
    // The glyph rides on it: the inline SVG is currentColor, so the mark cannot
    // drift away from the word it sits beside.
    expect(VIEWS).toContain("const ICON_PENCIL_LINE = icon(");
    // No BOX. The outcome pill it borrows its shape from draws a currentColor
    // hairline, which in red would read as an alarm rather than a note — and
    // it is the one thing that differed between the Cards wall's inert span and
    // the pressable chip on the List and the Board.
    expect(pill).toContain("border: 0;");
    expect(pill).not.toContain("background:");
    // The ON state is a wash of the SAME red — the filter still says it is
    // running — and it never repaints the word, so the chip is red whatever the
    // page is filtered to. Lighter than the folder tag's 18/22 of `--accent`,
    // because the ink standing in this fill is the fill's own hue.
    const on = block(TASKS_CSS, "button.tasks-draft-pill.is-on");
    expect(on).toContain("var(--error) 14%");
    expect(on).toContain("var(--error) 28%");
    expect(on).not.toContain("color:");
    // …and the hover on an ON chip is one step up of the same wash, never the
    // accent that used to be here.
    const onHot = block(TASKS_CSS, "button.tasks-draft-pill.is-on:hover");
    expect(onHot).toContain("var(--error) 22%");
    expect(onHot).not.toContain("var(--accent)");
    // …and the hover wash is still the quiet one, not a danger wash.
    expect(TASKS_CSS).toContain("background: var(--ctl-quiet-bg-hover);");
    // Both themes define the token this leans on, so the contrast is the
    // palette's problem and not this chip's (tokens.css: #c62828 on light,
    // #ff6b6b on dark).
    expect(TOKENS_CSS.match(/--error: #[0-9a-f]{6};/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("and the red actually WINS, on the two views whose chip is a button", () => {
    // The bug the rule above could not fix on its own (Akshil, 2026-09-12,
    // screenshot of the List: a grey chip). Every view here is drawn inside
    // `<section className="prefs-section">`, and preferences.css skins EVERY
    // button on such a page — `color: var(--fg)` at (0,1,1) — which outranks the
    // lone class above. The Cards wall's chip was a `<span>` and was the only one
    // that was ever red; now that it is a button too, all three need this.
    expect(SCHEDULED).toContain('className="prefs-section schedule-main"');
    expect(block(PREFS_CSS, ".prefs-section button")).toContain("color: var(--fg);");
    // The cure is the page's own idiom — name the opponent, do not lean on load
    // order: (0,2,1) beats it outright.
    const won = block(TASKS_CSS, ".prefs-section button.tasks-draft-pill");
    expect(won).toContain("color: var(--error);");
    // ...and ONE selector doing it (review, 2026-09-12). The neighbouring rules
    // carry a `.deploy-body` twin because their controls are drawn in the modal
    // shell too; every renderer of THIS chip is inside `Scheduled`'s
    // `.prefs-section`, which is a page and never a modal body, so the twin
    // matched nothing and claimed otherwise.
    expect(TASKS_CSS).not.toContain(".deploy-body button.tasks-draft-pill");
    // ONE declaration for every state, which is the whole reason there is no
    // hover or `.is-on` twin of it: neither of those rules names a colour, so
    // rest, hover, focus and the filter being on all read this one.
    expect(block(TASKS_CSS, "button.tasks-draft-pill.is-on")).not.toContain("color:");
    expect(block(TASKS_CSS, "button.tasks-draft-pill:hover")).not.toContain("color:");
  });
});

// ---- the draft, as the thread's first row (Akshil, 2026-09-12) --------------
// Expanding a task shows its messages. A task whose composer is holding unsent
// words showed them all EXCEPT the newest thing in the conversation, which is
// the one a reader expanded the row to find. So the thread grows one row at its
// head: the pencil where the ring goes, the id the words would have, the words
// quoted like every other row, and when they were typed.

describe("an expanded thread leads with the draft it is carrying", () => {
  const THREAD = (() => {
    const at = VIEWS.indexOf('<div className="tasks-thread">');
    expect(at).toBeGreaterThan(-1);
    return VIEWS.slice(at, VIEWS.indexOf("{view.messages.map((m) => {", at));
  })();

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
    // …and it is asked of the SERVER's total, never of the three-message window
    // this client happens to hold.
    expect(THREAD).toContain("nextMessageId(task.message_count)");
  });

  it("draws it as a message row, with the pencil in the ring's seat", () => {
    // Same class, same seats, same quoted body: it is about to BE a message.
    // …hidden while the side peek holds this very draft (draftHeldByPeek).
    expect(THREAD).toContain('{task.draft && !heldInPeek && (');
    expect(THREAD).toContain('className="tasks-msg"');
    expect(THREAD).toContain('className="tasks-msg-body"');
    expect(THREAD).toContain('className="tasks-msg-time"');
    // The ring's seat holds the chip's own mark instead — nothing has run, so a
    // status ring would be the wrong glyph outright.
    expect(THREAD).toContain('<span className="tasks-msg-pencil" aria-hidden>{ICON_PENCIL_LINE}</span>');
    expect(THREAD).not.toContain("<StatusIcon");
    // ONE new class, and it is sized to the ring it stands in for
    // (schedule.css `.schedule-ring`), so the thread's column of marks holds.
    const seat = block(TASKS_CSS, ".tasks-msg-pencil");
    expect(seat).toContain("width: 16px;");
    expect(seat).toContain("flex: 0 0 16px;");
    // The chip's red, which is the page's one red — the mark on the row and the
    // line under it are the same news.
    expect(seat).toContain("color: var(--error);");
  });

  it("quotes the preview it was given and never fetches one", () => {
    // `draft.preview` is already the first line, cut at 120 characters, by the
    // server that joined it — the same string the chip captions with.
    expect(THREAD).toContain("draftIsForm ? \"Draft task — open to continue\" : task.draft.preview");
    expect(THREAD).toContain('{firstLine(task.draft.preview) || "(empty)"}');
    expect(THREAD).not.toContain("fetch(");
    // The time is the message rows' own cell and the message rows' own
    // vocabulary; WHICH kind of time it is lives in the tooltip, exactly where
    // `taskWhen` now keeps the same word.
    expect(THREAD).toContain("relativeWhen(task.draft.updated_at)");
    expect(THREAD).toContain("`Drafted ${messageStamp(task.draft.updated_at)}`");
  });

  it("guards a falsy updated_at instead of printing a blank clock", () => {
    // `messageStamp`/`relativeWhen` both answer "" for a falsy stamp (an older
    // store, or a record written before the field existed), and an unguarded
    // template prints a "Drafted " tooltip with a trailing space over a blank
    // time cell — a row with nothing where its clock should be.
    expect(THREAD).toContain(
      'task.draft.updated_at ? relativeWhen(task.draft.updated_at) : "Draft"');
    expect(THREAD).toContain('task.draft.updated_at\n');
    expect(THREAD).toContain(': "Drafted"');
  });

  it("is not a message link, and its press goes where the words are", () => {
    // Every other row here addresses a turn (`msg=`); this one addresses
    // nothing, so there is no anchor to ⌘-click into a tab and no `pressMessage`
    // to run.
    expect(THREAD).not.toContain("tasks-rowlink");
    expect(THREAD).not.toContain("openMessageHref");
    expect(THREAD).not.toContain("pressMessage");
    expect(THREAD).toContain("onClick={pressDraftLine}");
    expect(THREAD).toContain('role="button"');
    expect(THREAD).toContain("tabIndex={0}");
  });

  it("sends a FORM draft to the card and a CHAT draft to the chat", () => {
    // The line quotes the reader's own unsent sentence, and pressing your own
    // sentence has to land where it is. Since the bound form arrived, those
    // words are sometimes in a New task card and the chat holds nothing of them
    // — the old press showed them on a row and then opened an empty composer
    // (Bugbot, PR #1126). The server says which (`draft.kind`), and absent
    // means "chat", which is what every joined draft was before.
    expect(VIEWS).toContain('const draftIsForm = task.draft?.kind === "form";');
    expect(VIEWS).toContain("if (draftIsForm && onOpenBoundDraft) onOpenBoundDraft(task);");
    expect(VIEWS).toContain("else activate();");
    // …and the tooltip says what the press will do, rather than repeating the
    // line it is already printing.
    expect(THREAD).toContain('"Draft task — open to continue"');
    // The callback is threaded from the page exactly as `onOpenDraft` is: one
    // handler, passed down, and a list that omits it keeps the old press.
    expect(VIEWS).toContain("onOpenBoundDraft?: (task: Task) => void;");
    // #1384: threaded through a stable handle (useStableOpt), same callback.
    expect(VIEWS).toContain("const openBoundDraft = useStableOpt(onOpenBoundDraft);");
    expect(VIEWS).toContain("onOpenBoundDraft={openBoundDraft}");
    const page = readFileSync(join(SHELL, "Scheduled.tsx"), "utf8");
    expect(page).toContain("onOpenBoundDraft={openBoundDraft}");
    // …and the handler is the composer's own hop door, so there is one lookup
    // and one seeding rule for the bound form, not two.
    expect(page).toContain("const openBoundDraft = (task: Task) => {");
    // …and a session-bound form IS the session's chat record (contract §1, "one
    // record, two doors"), so this opens the card through exactly the function
    // the Schedule hop seeds from — one lookup, one seeding rule, one card. The
    // folder travels with it, or the card opens on the reader's home. It goes
    // as an opening (`askForm`, the host's form in a workspace tab), which
    // `runOpen` spends through that same door.
    expect(page).toContain(
      'askForm({ kind: "chat", key: session, from: draftChatUrl(task), at: task.project || task.file || "" });',
    );
    expect(page).toContain("openChatRecord(open.key, open.from, open.at);");
  });

  it("costs the thread's arithmetic nothing", () => {
    // It is drawn OUTSIDE `view.messages`, so the preview cap, the `hidden`
    // count and the "Loading N more…" line — all of them arithmetic about what
    // the SERVER holds — are untouched. A thread of three still reports three.
    const listing = VIEWS.slice(VIEWS.indexOf("{view.messages.map((m) => {"));
    expect(listing.slice(0, listing.indexOf("</div>"))).not.toContain("task.draft");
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

  it("has no second word left in the module to drift back in", () => {
    // The word was the wrong fix and it is GONE, not merely unused: a second
    // chip constant sitting in tasks-lib is an invitation to re-split the chip.
    // (The note above `DRAFT_CHIP` still names it, which is the point of a
    // note — it says why there is one word and not two.)
    expect(LIB).not.toContain("DRAFT_REPLY_CHIP");
    expect(LIB).not.toContain('= "Draft reply"');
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

  /** Scheduled.tsx's chat-draft arm, which is where the rule is spent. */
  const ARM = SCHEDULED.slice(
    SCHEDULED.indexOf("const openChatDraft = (task: Task) => {"),
    SCHEDULED.indexOf("const openDraft = (task: Task) => {"),
  );
  const ROWS = () => readFileSync(
    join(import.meta.dir, "../apps/claude/ui/list-rows.ts"), "utf8",
  );

  it("opens the card in place, and mints nothing", () => {
    // WHAT THIS REPLACED, twice over. First the press fetched the record, split
    // it across Title and description, and minted a `draft:<id>` over it
    // carrying a `from_chat_key` that told the server to delete the chat's copy
    // — one press, two records, and a generation counter to stop a second press
    // minting a third. Then it navigated to the folder's COMPOSER instead, which
    // was one record but two different cards depending on which kind of draft
    // the row was. Now it is the same card either way, opened on the record, and
    // on THIS page it is opened in place: a navigation to `/tasks` from `/tasks`
    // would throw the page's filters, expanded rows and scroll away to draw a
    // dialog over it.
    expect(ARM).toContain(
      'askForm({ kind: "chat", key: task.key, from: draftChatUrl(task), at: task.project || task.file || "" });',
    );
    expect(ARM).not.toContain("navigateUrl(");
    expect(SCHEDULED).not.toContain("from_chat_key");
    expect(SCHEDULED).not.toContain("boundDraftSeed");
  });

  it("uses the SAME rule the chat's own Recent list presses", () => {
    // A draft row that opened two different places from two views would be two
    // behaviours to learn (design-principles §1). One function, re-exported from
    // the chat package, pressed by both — and both halves of it, the hop URL and
    // the route "Back to chat" lands on, come from the one module.
    expect(SCHEDULED).toContain('import { draftChatUrl } from "@apps/claude";');
    const CHAT = readFileSync(join(import.meta.dir, "../apps/claude/ClaudeChat.tsx"), "utf8");
    expect(CHAT).toContain("const href = draftHref(task);");
    expect(CHAT).toContain("if (href) onNavigate(href);");
  });

  it("is the hop URL, folder and all", () => {
    // The row's press and the composer's Schedule button build the SAME URL, so
    // the card cannot open two ways. The folder is on it because a session key
    // spells none, and the card was falling back to the reader's home.
    //
    // (Asserted on the source rather than by calling it: `list-rows` reaches the
    // router, whose module init wants a `location`, and this suite runs without
    // a DOM. The URL itself is pinned through `chatPaneUrl`, which is the
    // function `draftChatUrl` builds it with.)
    const FN = ROWS().slice(ROWS().indexOf("export function draftHref("));
    expect(FN).toContain('const at = task.project || task.file || task.target || "";');
    expect(FN).toContain("return schedulerUrl(task.key, draftChatUrl(task), at);");
  });

  it("comes back to the folder's chat, built out of the row's own `file`", () => {
    // "Back to chat" has to be built out of `file` — the string the draft is
    // keyed on (platform/lib/drafts.chatDraftKey) — or the composer that opens
    // seeds from a key nothing wrote. `target` is the fallback for a server that
    // sent none.
    const BACK = ROWS().slice(ROWS().indexOf("export function draftChatUrl("));
    expect(BACK).toContain('const at = task.file || task.target || "";');
    expect(chatPaneUrl(chatDraft.file!)).toBe(
      "/explorer/view/Users/me/news?_side=claude",
    );
    // A `new:<file>` row names NO session — `task.key.includes(":")` is the test,
    // and `paneChatUrl` drops an empty one. An empty value would say the question
    // was asked and answered with nothing; a chat that has never been sent has
    // not been asked (Akshil, 2026-09-11).
    expect(BACK).toContain('paneChatUrl(at, task.key.includes(":") ? "" : task.key)');
  });

  it("is the same press on this composer's OWN row (Akshil, 2026-09-16)", () => {
    // It used to be a request for the keyboard instead: the box is on screen, so
    // why navigate? Because a row that behaves differently depending on where
    // the reader is standing is an affordance nobody can predict — and this was
    // the one row in the list that did nothing visible. One record, one card,
    // one press; the composer keeps autosaving the same key behind it.
    const FN = ROWS().slice(ROWS().indexOf("export function draftHref("));
    expect(FN).not.toContain("chatDraftKey(null, file)");
    expect(ROWS()).not.toContain("chatDraftKey");
    const CHAT = readFileSync(join(import.meta.dir, "../apps/claude/ClaudeChat.tsx"), "utf8");
    expect(CHAT).not.toContain("focusReq");
    // …and a TASK draft goes to the modal by id, which it always did.
    expect(FN).toContain("`/tasks?draft=${encodeURIComponent(task.draft_id)}`");
    // An ordinary conversation is not a draft at all.
    expect(FN).toContain("if (!isDraftTask(task)) return null;");
  });

  it("is the Scheduled page's first question about a draft row's press", () => {
    // A chat draft has no form to re-open and no `draft_id` to fall through to,
    // so the chat arm has to be asked before the stored-form arm.
    const open = SCHEDULED.slice(
      SCHEDULED.indexOf("const openDraft = (task: Task) => {"),
      SCHEDULED.indexOf("const openBoundDraft = (task: Task) => {"),
    );
    expect(open.indexOf("isChatDraftTask(task)"))
      .toBeLessThan(open.indexOf("if (!task.draft_id) return;"));
    expect(open).toContain("openChatDraft(task);");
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

  it("routes BOTH draft kinds through the rows' one draft arm", () => {
    // The List row and the Board card ask `isDraftTask`, never
    // `isChatDraftTask`: which kind it is decides what the modal is seeded
    // from, not whether it opens.
    expect(VIEWS).toContain("const openDraft = onOpenDraft && isDraftTask(task) ? onOpenDraft : null;");
    expect(VIEWS).toContain("if (onOpenDraft && isDraftTask(task)) onOpenDraft(task);");
    // The kind is asked in exactly ONE place in this file and it is not a press:
    // `discardDraft`, where it decides which store the words are in. Neither row
    // component may consult it.
    expect(VIEWS.slice(VIEWS.indexOf("function TaskNode("))).not.toContain("isChatDraftTask");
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

  it("asks the New task form's own Save gate before a draft card lifts", () => {
    // The gate cannot live in tasks-lib: `canRunDraft` applies NewJobModal's
    // rules, and a module every test on this page imports must not drag a React
    // form in behind it. So the Board applies it, in ONE place, and that place
    // feeds the `draggable` attribute rather than a second predicate beside it.
    expect(VIEWS).toContain("function cardLifts(task: Task): boolean {");
    expect(VIEWS).toContain(
      "return isDraggable(task) && (!isDraftTask(task) || canRunDraft(task));",
    );
    expect(VIEWS).toContain("const lifts = cardLifts(task);");
    // …less the seconds the card's OWN drop is in flight, which is the board's
    // guard against a second POST said where the pointer is (TaskBoard's
    // `inFlight`). The gate itself is unchanged: a card that never lifts still
    // never lifts.
    expect(VIEWS).toContain("const draggable = lifts && !dropping;");
    // …and a draft that cannot run says why, in the caption the card already has
    // (design.md §4): one instruction, on the one locked card a reader can act
    // on. Asked of `lifts`, never of `draggable`: a card pinned down by its own
    // drop is not an unfinished draft, and must not be told to go and finish.
    expect(VIEWS).toContain('const lockedDraft = !lifts && isDraftTask(task);');
    expect(VIEWS).toMatch(
      /data-hint=\{lockedDraft\s*\?\s*"Finish the draft to run it\."/);
  });
});

describe("the run action on a board card", () => {
  it("offers the intent the List row offers, from the same function", () => {
    // Not a second predicate and not a second entry id: both sides ask
    // taskRunIntent, which asks runNowIntent — the function dropAction asks — so
    // the card's button, the row's button and the drag cannot pick different
    // messages.
    expect(NODE).toContain("taskRunIntent(task)");
    expect(CARD).toContain("taskRunIntent(task)");
    expect(CARD).toContain("onRun(intent)");
    // The word comes from the intent as well, both halves of it.
    expect(CARD).toContain("{run.rerun ? ICON_RERUN : ICON_PLAY}");
    expect(CARD).toContain("run.title");
    expect(CARD).toContain("run.label");
  });

  it("spends the intent through the ONE function both views share", () => {
    // Two copies of the run-now/resend switch is how two views start disagreeing
    // about what "Re-run" does.
    expect(NODE).toContain("performRun(intent)");
    expect(BOARD).toContain("performRun(intent)");
    // …and the DRAG out of Blocked spends the same function for its re-send
    // (2026-09-11), so there is still exactly one call to the endpoint.
    expect(BOARD).toContain('performRun({ kind: "resend", entryId: action.entryId })');
    expect((VIEWS.match(/resendScheduledMessage\(/g) ?? []).length).toBe(1);
  });

  it("lands a refusal in the board's own note line, not inside a lane", () => {
    // A 409 (that conversation has a turn open) is "wait", not "broken", and it
    // is unreadable tucked under one card in a 260px column — so the call lives
    // on the board and the card only asks for it.
    // It takes the TASK as well as the intent since 2026-09-12: run-now under
    // the project queue can answer "held, not sent", and painting that claim on
    // the row needs the key the intent does not carry.
    expect(BOARD).toContain("const runNow = async (task: Task, intent: TaskRunIntent)");
    expect(BOARD).toContain("setNote((e as Error).message)");
    expect(CARD).not.toContain("runScheduledNow");
  });

  it("is hidden while the card is in the air, like Archive", () => {
    expect(CARD).toContain("tasks-card-act");
    expect(TASKS_CSS).toContain(".tasks-card-wrap.is-dragging .tasks-card-act");
  });
});

describe("the mark-read action", () => {
  it("sits in the List row's hover-revealed group, conditional on the intent", () => {
    // Same group as Run now and Archive, so a list at rest grows no chrome.
    expect(ROW).toContain("{SHOW_ROW_ACTIONS && seen && (");
    expect(ROW).toContain("tasks-act--seen");
    expect(ROW).toContain("ICON_MARK_READ");
    expect(ROW).toContain("aria-label={seen.label}");
    // Whether it exists at all is the intent's decision, asked with the count the
    // row is drawing rather than the raw server number.
    expect(NODE).toContain("markReadIntent(task, read, held)");
  });

  it("is ONE request for the whole thread, not one per message", () => {
    expect(NODE).toContain("markWholeTaskRead(task.key)");
    // The per-message call is still exactly what a message CLICK makes, and
    // nothing here loops over messages.
    expect(VIEWS).toContain("markTaskMessageRead(taskKey, m.message_id)");
  });

  it("clears the local set too, so the dots go on the click", () => {
    expect(NODE).toContain("onReadAll(task, held)");
    expect(VIEWS).toContain("markAllRead(cur, task, held)");
  });

  it("reconciles the optimism instead of planting it and walking away", () => {
    // The press used to write a mark nothing could ever remove: a refusal left
    // the row looking read with this very button gone, so there was no retry.
    const at = NODE.indexOf("const markSeen = async () => {");
    expect(at).toBeGreaterThan(-1);
    const fn = NODE.slice(at, NODE.indexOf("\n  };", at));
    // The ids the rollback will need, captured BEFORE the await — a poll can
    // replace the thread while the request is in flight.
    expect(fn.indexOf("const wrote = held;")).toBeLessThan(
      fn.indexOf("await markWholeTaskRead"),
    );
    // ...plus whatever the thread holds by the time the answer lands: a Show more
    // that arrived meanwhile carried this very mark onto the rest of the thread
    // (useReadSet.carryAll), and those ids are the press's too.
    expect(fn).toContain("[...wrote, ...heldNow.current]");
    // Refused: the mark comes back off, and the server's sentence is said.
    expect(fn).toContain("onUnreadAll(task.key, rollback())");
    expect(fn).toContain("setNote((e as Error).message)");
    // 200 with something still unread: that wins too, rather than being dropped.
    expect(fn).toContain("if (answer.unread > 0)");
    expect(fn).toContain("onSettleAll(task.key, rollback(), answer)");
    // Still no reload — the row has already said the one thing it knows.
    expect(fn).not.toContain("onReload");
  });

  it("carries a standing mark onto the thread Show more fetches", () => {
    // The fetch's reply is a read of a value the press may already have
    // overridden, and nothing refetches it (`more` is false by then). So the
    // fetch adopts the standing mark — asked of the FRESHEST task, because "is
    // the mark still standing?" is a question about the newest poll, not about
    // the render the button was pressed in.
    const at = VIEWS.indexOf("const showMore = async (task: Task) => {");
    expect(at).toBeGreaterThan(-1);
    const fn = VIEWS.slice(at, VIEWS.indexOf("\n  };", at));
    expect(fn.indexOf("const thread = r.messages ?? [];")).toBeLessThan(
      fn.indexOf("carryAll(fresh, thread)"),
    );
    expect(fn).toContain("latest.current.find((t) => t.key === task.key) ?? task");
    expect(VIEWS).toContain("carryMarkToHeld(cur, task, held)");
    // ...and the ref it reads that from is kept up to date by the poll.
    expect(VIEWS).toContain("latest.current = tasks;");
  });

  it("never wears the unread dot's own hue", () => {
    // --activity is what the thread's dots are painted in, and what Run now takes
    // on hover — the button directly beside this one.
    const at = TASKS_CSS.indexOf(".tasks-act--seen:hover");
    expect(at).toBeGreaterThan(-1);
    const rule = TASKS_CSS.slice(at, TASKS_CSS.indexOf("}", at));
    expect(rule).not.toContain("--activity");
    expect(rule).not.toContain("--error");
  });
});

// ---- the hidden row actions -----------------------------------------------------
// Akshil, 2026-08-17: "hide them, keep the functionality but hide them". Every
// intent, handler and call above is still exactly as tested; what changed is that
// nothing DRAWS the strip. Both claims are read out of the source, because "hidden"
// is only half the requirement — the other half is that nothing was deleted.

describe("the hidden row actions", () => {
  it("is one named flag, off, and it gates the RENDER on both views", () => {
    expect(VIEWS).toMatch(/const SHOW_ROW_ACTIONS: boolean = false;/);
    // The List row's actions behind it one by one, and the Board card's Run now
    // too — one flag, so the two views cannot diverge when it flips. Per-button
    // rather than per-group since 2026-08-18, which is what let Archive out
    // without moving it in the order (see "the archive action").
    for (const guarded of ["seen", "run", "chat"]) {
      expect(ROW).toContain(`{SHOW_ROW_ACTIONS && ${guarded} && (`);
    }
    expect(CARD).toContain("{SHOW_ROW_ACTIONS && run && (");
    // FIVE guards and no more: the task row's three, the board card's Run now,
    // and the message row's Edit/Cancel pair — every hover-revealed action in the
    // List except Archive. (The name also appears in prose, which is not a gate.)
    expect((VIEWS.match(/SHOW_ROW_ACTIONS &&/g) ?? []).length).toBe(6);
    const msgFrom = VIEWS.indexOf('className={"tasks-msg"');
    const msgRow = VIEWS.slice(msgFrom, VIEWS.indexOf("{why && <p", msgFrom));
    expect(msgRow).toContain("{SHOW_ROW_ACTIONS && (");
    // Who asked, and when, beside the flag — restoring it is one word and the
    // reader has to be able to tell whether the reason still holds. Including the
    // amendment: Archive came back out on 2026-08-18 and the block says so.
    const at = VIEWS.indexOf("const SHOW_ROW_ACTIONS");
    const why = VIEWS.slice(VIEWS.lastIndexOf("/**", at), at);
    expect(why).toContain("Akshil");
    expect(why).toContain("2026-08-17");
    expect(why).toContain("2026-08-18");
    expect(why).toContain("ARCHIVE IS NO LONGER ONE OF THEM");
  });

  it("does not leave an invisible focusable button behind", () => {
    // The trap this avoids: `.tasks-act` rests at `opacity: 0`, so hiding the strip
    // with CSS would leave buttons in the tab order that a keyboard could focus and
    // press blind. They are NOT RENDERED instead — which is why the flag wraps the
    // JSX and not a class name.
    expect(VIEWS).not.toMatch(/SHOW_ROW_ACTIONS \?[^\n]*"is-hidden"/);
    expect(TASKS_CSS).not.toMatch(/\.tasks-act\s*\{[^}]*display: none/);
    expect(TASKS_CSS).not.toMatch(/\.tasks-card-acts\s*\{[^}]*display: none/);
    // The reveal rules are untouched — they are what the actions come back to, and
    // the stylesheet says so rather than being tidied away.
    expect(TASKS_CSS).toContain(".tasks-msg:hover .tasks-act");
    expect(TASKS_CSS).toContain(".tasks-row:has(.tasks-act:focus-visible) .tasks-act");
    // Edit and Cancel are still WRITTEN, just not rendered: the user's second pass
    // covered them too ("hide the hover actions for now, that's what I said", said
    // of the pencil on a message row), so they are behind the same flag.
    const from = VIEWS.indexOf('className={"tasks-msg"');
    const msgRow = VIEWS.slice(from, VIEWS.indexOf("{why && <p", from));
    expect(msgRow).toContain('title="Edit"');
    expect(msgRow).toContain("tasks-act--cancel");
    expect(msgRow.indexOf("{SHOW_ROW_ACTIONS && (")).toBeLessThan(
      msgRow.indexOf('title="Edit"'),
    );
    // ...and the row's own click is NOT behind the flag: a message row still opens
    // its turn — or, since 2026-08-17, the form for a message that has not gone out —
    // hidden actions or not. Which is also what keeps Edit REACHABLE with the pencil
    // hidden: the row press is the way in now.
    expect(msgRow).toContain("pressMessage(m)");
  });

  it("deletes nothing — every intent, handler and call is still there", () => {
    // The functionality is the half being KEPT. If any of this goes, flipping the
    // flag brings back a strip of buttons that do nothing.
    for (const kept of [
      "markReadIntent(task, read, held)",
      "taskRunIntent(task)",
      "filingIntent(task)",
      "openThreadIntent(task, unread)",
      "const markSeen = async () => {",
      "const refile = async (intent: FilingIntent) => {",
      "const openChat = (intent: OpenThreadIntent)",
    ]) {
      expect(VIEWS).toContain(kept);
    }
    expect(CARD).toContain("void runNow(run)");
    expect(CARD).toContain("void refile(file)");
  });

  it("keeps the strip's geometry, which is what it comes back to", () => {
    // Two corrections went into placing this strip on the card's head rather than
    // above it (the `top` is derived from the card's padding and the head's line),
    // and a stylesheet that had forgotten them would bring the strip back in the
    // wrong place.
    expect(TASKS_CSS).toMatch(/\.tasks-card-acts\s*\{[^}]*position: absolute/);
    expect(TASKS_CSS).toMatch(/\.tasks-card-acts\s*\{[^}]*top: 9px/);
    expect(TASKS_CSS).toMatch(/\.tasks-card-acts\s*\{[^}]*pointer-events: none/);
    expect(TASKS_CSS).toMatch(/--tasks-card-head-h: 16px/);
    // And it says so, so the next reader does not tidy away a rule with no live
    // markup behind it.
    expect(TASKS_CSS).toContain("SHOW_ROW_ACTIONS");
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
  it("renders none, on either view", () => {
    for (const src of [ROW, CARD]) {
      expect(src).not.toContain("<UnreadDot");
      expect(src).not.toContain("<LivePulse");
    }
    expect(VIEWS).not.toContain("export function LivePulse()");
    // The row ends at its title and then goes straight to the trailing metadata
    // group: ring, id, title, spacer.
    const title = ROW.indexOf('"tasks-title"');
    expect(ROW.indexOf("<StatusIcon")).toBeLessThan(title);
    expect(ROW.indexOf("<IdChip")).toBeLessThan(title);
    expect(ROW.indexOf('className="tasks-grow"')).toBeGreaterThan(title);
  });

  it("styles none either — the ping's rule and keyframes are deleted", () => {
    // Not merely unrendered: an orphan rule is how a mark comes back by accident.
    // Read stripped, because the headstone explaining the removal is deliberately
    // still in the file.
    const css = SCHEDULE_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toContain("schedule-tv-pulse");
    expect(REDUCED_MOTION_CSS).not.toContain("schedule-tv-pulse");
  });

  it("leaves `task.live` itself on the model, because only the RENDERING was wrong", () => {
    // The flag the ping was drawn from is untouched — the server still sends it and
    // the type still carries it — so bringing a mark back for it later is a
    // rendering decision rather than a data one. It just cannot be a filled dot
    // after a title.
    expect(task({ live: true }).live).toBe(true);
    expect(API_TYPES).toMatch(/\n  live: boolean;/);
  });

  it("keeps the blue for things you can PRESS, which is all it ever meant", () => {
    // `--activity` was split out so Upcoming could go grey without repainting the
    // page. What it owns now is controls: Run now, and the drag-to-run outline.
    // Nothing at rest is painted in it any more.
    expect(TASKS_CSS).toMatch(
      /\.tasks-act--run:hover:not\(:disabled\),\n\.prefs-section \.tasks-act--run:hover:not\(:disabled\) \{[^}]*color: var\(--activity\)/,
    );
    expect(TASKS_CSS).toMatch(
      /\.schedule-tv-lane-body\.is-drop-run,[\s\S]{0,160}outline: 1px dashed color-mix\(in srgb, var\(--activity\)/,
    );
  });

  it("says the count on the marks that DO survive, and nowhere else", () => {
    expect(taskUnreadLabel(3)).toBe("3 unread");
    expect(taskUnreadLabel(0)).toBeNull();
  });
});

// ---- the folder chip, only when it says something -------------------------------

describe("the folder chip on a row and a card", () => {
  it("is drawn only when the shown rows span more than one project", () => {
    // Both views ask the ONE helper, of the set they are drawing, and neither
    // re-derives it per row: a chip that every visible row repeats is noise on the
    // busiest end of the row.
    expect(VIEWS).toContain('() => groupBy !== "project" && (spansProjects(tasks) || pinnedKey !== ""),');
    expect((VIEWS.match(/spansProjects\(tasks\)/g) ?? []).length).toBe(2);
    expect(ROW).toContain("{showProject && (");
    expect(CARD).toContain("{showProject && (");
    // The row takes it as a PROP rather than asking per row — the question is about
    // the list, and a row cannot see the list.
    expect(NODE).toContain("showProject: boolean;");
    expect(CARD).toContain("showProject: boolean;");
  });

  it("takes the whole chip away, not the name inside it", () => {
    // On the card the foot holds the chip and the run ahead, so it goes
    // entirely when nothing in it has anything to say rather than leaving a line
    // of padding. The outcome pill is deliberately NOT among them: it sits
    // beside the id, where marks about the task live — in the foot it read as
    // part of the folder's name (Akshil, 2026-08-21).
    //
    // THE DRAFT CHIP IS AMONG THEM (Akshil, 2026-09-11). It moved out of the
    // card's head and into this foot, immediately before the folder, because it
    // is a filter tag now and the tags sit together — so a card that has only
    // unsent words to show still draws the line.
    expect(CARD).toMatch(
      /\{\(showProject \|\| folderMissing \|\| draft\) && \(\s*<span className="schedule-tv-card-foot">/,
    );
    // The task's own name is still captioned — on the TITLE now, not the row
    // (Akshil: "the tooltip of title should only show up if I am on title
    // text"), and through the instant panel rather than a native tooltip.
    // …and it captions the WHOLE of whatever the line is one line of: the
    // untruncated message when the row is titled by one, the title otherwise.
    expect(ROW).toContain(
      "data-hint={line.hint}");
  });
});

describe("every caption on a row is an INSTANT hint", () => {
  // Akshil, 2026-08-24, third pass — final. The custom `[data-tip]` panel had a
  // day here and was pulled the same day: it is positioned under its ELEMENT, so
  // on the list's first row it opened over the row below, captioning a different
  // task ("it is displaced completely from the title — I don't want you to use
  // custom tooltip"). It also needed four support rules (a z-index lift, a
  // right-edge anchor, a `:has()` suppression, a fast-delay list) to survive the
  // row at all. The browser's tooltip follows the POINTER — the one placement
  // that cannot caption the wrong row — and needs none of them.
  it("uses no data-tip and no native title anywhere on the task row", () => {
    // The one legitimate data-tip user in this file is the status ring's unread
    // count (StatusIcon), which predates all of this — a fast tip on a COLUMN of
    // identical marks, where the 300ms guard is the point. Everything the row
    // itself captions is a native title.
    const row = ROW.slice(0, ROW.indexOf("tasks-thread"));
    expect(row).not.toContain("data-tip={task.title}");
    expect(row).not.toContain('data-tip={tildePath');
    expect(row).not.toContain("data-tip={when.title}");
    // …and no native `title` either: it is placed perfectly and waits four to
    // five seconds on a session's first hover, which is the whole reason
    // platform/lib/hints.ts exists.
    // A native `title=` attribute — not the `data-hint-title=` opt-in (hints.ts).
    expect(row).not.toMatch(/(^|\s)title=\{task\.title\}/);
    expect(row).not.toContain("title={when.title}");
    // …and the four support rules are gone from the stylesheet with it.
    expect(SCHEDULE_CSS).not.toContain('.tasks-row[data-tip]');
    expect(SCHEDULE_CSS).not.toContain('.tasks-row:has([data-tip]');
    expect(SCHEDULE_CSS).not.toContain('.tasks-row-time[data-tip]');
  });

  it("gives every mark a hint OF ITS OWN, which is the actual bug fix", () => {
    // What fixed "hovering the folder chip shows the task title" was never the
    // tooltip mechanism — it was each mark carrying its own caption, so the
    // resolver stops at it instead of walking up. That survived two rewrites of
    // the mechanism underneath.
    expect(ROW).toContain("data-hint={tildePath(taskFile_, home)}");
    // The folder glyph's own hint left with the glyph (2026-08-25) — the folder
    // chip still captions the path through IdentityChip's `title` prop.
    expect(ROW).toContain('data-hint={`${shown} message${shown === 1 ? "" : "s"} in this task`}');
    expect(ROW).toContain("data-hint={when.title}");
    // The stretched link stays silent so the row's own title is the one copy of
    // the caption; its accessible NAME is not a tooltip and stays.
    const link = ROW.slice(ROW.indexOf('className="tasks-rowlink"'));
    expect(link.slice(0, link.indexOf("/>"))).not.toContain("title=");
    expect(ROW).toContain("aria-label={label}");
  });

  it("lets the THREAD's time answer its own hover too", () => {
    // Akshil: "the same should be applied in the messages time". The message row
    // is a stretched-link row like the task row, so without the lift the link
    // swallows the pointer and answers with the message BODY; and 11px of ink on
    // a padded row is a target a pointer misses above and below.
    expect(VIEWS).toContain('className="tasks-msg-time" data-hint={messageWhenTitle(m)}');
    const time = block(TASKS_CSS, ".tasks-msg-time");
    expect(time).toContain("z-index: 2");
    expect(time).toContain("align-self: stretch");
    expect(time).toContain("padding-block: var(--tasks-msg-pad-y)");
    expect(time).toContain("margin-block: calc(var(--tasks-msg-pad-y) * -1)");
  });
});

describe("the Project filter's glyph", () => {
  it("is a folder, not the status ring", () => {
    // Akshil, 2026-08-24: "this icon next to project in filters is not accurate".
    // A ring beside the word Project claims a STATUS is being filtered — the one
    // thing the ring means everywhere else on this page — so the two menus read
    // as two status filters, one of them mislabelled.
    // The FilterMenu's own prop — not the `aria-label="Project"` on the rows'
    // radiogroup, which is a different control naming the same facet and comes
    // first in the file. The indent is what tells the two apart.
    const project = VIEWS.slice(VIEWS.indexOf('\n          label={filters.projects.length === 1'));
    expect(project.slice(0, project.indexOf("onClear"))).toContain("icon={ICON_PROJECT}");
    // Workspace scope, Unit 7: a folded trigger is nothing BUT its glyph, so
    // Project wears a mark of its own (layers), not the folder that also marks
    // "open the folder" and the view tab. The folder stays on those.
    expect(project.slice(0, project.indexOf("onClear"))).not.toContain("ICON_FOLDER");
    // A prop with the ring as its default, so the Status menu is untouched — there
    // the ring IS the vocabulary a status is stated in.
    // The word rides a `.schedule-fit-lbl` span so the toolbar can fold it to
    // an icon when the row runs out of width (shell/row-fit.ts) — the glyph and
    // the label are still one control and still in this order.
    expect(VIEWS).toContain(
      '{glyph ?? ICON_CIRCLE_DOT} <span className="schedule-fit-lbl">{value && count > 0 ? value : label}</span>',
    );
    const status = VIEWS.slice(VIEWS.indexOf('label="Status"'));
    expect(status.slice(0, status.indexOf("onClear"))).not.toContain("icon=");
  });
});

// ---- the "ran 07:12 today" label, gone -----------------------------------------

describe("the message row's second time", () => {
  it("draws ONE time, relative, with the absolute pair in its tooltip", () => {
    const from = VIEWS.indexOf('className={"tasks-msg"');
    const msgRow = VIEWS.slice(from, VIEWS.indexOf("{why && <p", from));
    expect(msgRow).toContain("{relativeWhen(m.at)}");
    expect(msgRow).toContain("data-hint={messageWhenTitle(m)}");
    // The label and its rule are gone, and nothing renders the class.
    expect(VIEWS).not.toContain("tasks-msg-ran");
    expect(VIEWS).not.toContain("ranNote");
    expect(TASKS_CSS.replace(/\/\*[\s\S]*?\*\//g, "")).not.toContain("tasks-msg-ran");
    // Exactly one time element on the row.
    expect((msgRow.match(/tasks-msg-time/g) ?? []).length).toBe(1);
  });

  it("still lines a column of them up", () => {
    // Relative or not, "30m ago" over "12h ago" only lines up with tabular figures.
    expect(block(TASKS_CSS, ".tasks-msg-time")).toContain("font-variant-numeric: tabular-nums");
    expect(block(TASKS_CSS, ".tasks-row-time")).toContain("font-variant-numeric: tabular-nums");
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

  it("draws the cell unconditionally, so the column can never have a hole", () => {
    // The other half of the fix, and the half a pure function cannot hold: the row
    // used to render `{when && (…)}`, which is what turned a null into a missing
    // cell. taskWhen no longer returns null and the element is no longer guarded.
    expect(ROW).not.toContain("{when && (");
    // A native `title` of its own — which is also what stops the browser walking
    // up to the ROW's title and answering with the task's name.
    expect(ROW).toMatch(
      /<span className="tasks-row-time" data-hint=\{when\.title\}>\s*\{when\.text\}\s*<\/span>/,
    );
    // And the dash takes the column's own register rather than a class of its own —
    // it IS one of the column's values, not a different kind of thing.
    expect(ROW).not.toContain("is-empty");
    expect(block(TASKS_CSS, ".tasks-row-time")).toContain("flex: 0 0 auto");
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

  it("sits after the row's ONE spacer, last in the row, and shrinks nothing", () => {
    const time = ROW.indexOf('className="tasks-row-time"');
    expect(time).toBeGreaterThan(-1);
    // After the spacer — so it belongs to the trailing metadata group rather than
    // hugging the title — and after the folder chip, which is the order the two
    // were swapped into: the last thing before the row's edge is what a reader
    // lands on, and the time is the half that changes.
    expect(time).toBeGreaterThan(ROW.indexOf('className="tasks-grow"'));
    expect(time).toBeGreaterThan(ROW.indexOf("<IdentityChip"));
    // Still exactly one spacer and no auto margin anywhere: free space is split
    // equally among every `auto` margin, so a second would re-centre the group.
    expect((ROW.match(/className="tasks-grow"/g) ?? []).length).toBe(1);
    expect((TASKS_CSS.match(/margin-left: auto/g) ?? []).length).toBe(0);
    // The TITLE is the element that gives way: the time and the folder hold their
    // size, so a long title ellipsises instead of squeezing the time out.
    expect(block(TASKS_CSS, ".tasks-row-time")).toContain("flex: 0 0 auto");
    expect(block(TASKS_CSS, ".tasks-row .schedule-tv-id")).toContain("flex: 0 0 auto");
    const title = block(TASKS_CSS, ".tasks-title");
    expect(title).toContain("min-width: 0");
    expect(title).toContain("text-overflow: ellipsis");
    // A column of times has to line up, exactly as the message rows' do.
    expect(block(TASKS_CSS, ".tasks-row-time")).toContain("font-variant-numeric: tabular-nums");
    expect(block(TASKS_CSS, ".tasks-msg-time")).toContain("font-variant-numeric: tabular-nums");
    // Same weight and colour as a message row's time — one kind of fact, one
    // register.
    for (const decl of ["font-size: 11px", "color: var(--fg-muted)"]) {
      expect(block(TASKS_CSS, ".tasks-row-time")).toContain(decl);
      expect(block(TASKS_CSS, ".tasks-msg-time")).toContain(decl);
    }
  });
});

describe("opening a thread, from either view", () => {
  it("is ONE rule and ONE performer, asked by both gestures", () => {
    // The rule (does this mark?) is tasks-lib's, and neither view re-derives it.
    expect(CARD).toContain("openThreadIntent(task, unread)");
    expect(NODE).toContain("openThreadIntent(task, unread)");
    // The performing half is lifted too, for the same reason performRun was:
    // two copies of "mark local, fire the POST, navigate" is how the two views
    // start disagreeing again. Exactly one definition, and both views spend it.
    expect((VIEWS.match(/function performOpen\(/g) ?? []).length).toBe(1);
    expect(BOARD).toContain(
      "performOpen(task, intent, { clearAll, restoreAll, settleAll }, heldMessages(task))",
    );
    expect(NODE).toContain("performOpen(\n      task,\n      intent,\n      {");
    // And the whole-task POST exists in exactly three places, each a DIFFERENT
    // gesture: the shared performer (the row's press and the card's, on the two
    // views that navigate), the List row's own Mark read button (which stays on
    // the page and awaits it), and `openBorrowed` — the row lent to the chat
    // landing, whose press has no URL to hand the performer (see `variant`).
    expect((VIEWS.match(/markWholeTaskRead\(/g) ?? []).length).toBe(3);
  });

  it("marks the whole thread read, local half first", () => {
    const at = VIEWS.indexOf("function performOpen(");
    const fn = VIEWS.slice(at, VIEWS.indexOf("\n}", at));
    // Guarded by the intent, so an ordinary press on a read task posts nothing —
    // and a task with no session never gets here at all, because there is no
    // intent to spend.
    expect(fn).toContain("if (intent.markRead) {");
    // Local first (the pill has to go on the press, not 20s later), then ONE
    // whole-task request. Never a loop over messages.
    expect(fn.indexOf("marks.clearAll(task, held)")).toBeGreaterThan(
      fn.indexOf("if (intent.markRead) {"),
    );
    expect(fn.indexOf("markWholeTaskRead(task.key)")).toBeGreaterThan(
      fn.indexOf("marks.clearAll(task, held)"),
    );
    expect(fn).not.toContain("markTaskMessageRead");
  });

  it("marks what the CALLER holds, and never reads that off the row itself", () => {
    // The bug this closes: the performer read `task.messages` — the listing's
    // three — so Open chat on a thread expanded to all 89 zeroed the count and
    // left 86 dots with no key that could ever take them back. `held` is now the
    // caller's, required, and the two views hand over what each of them holds.
    const at = VIEWS.indexOf("function performOpen(");
    const sig = VIEWS.slice(at, VIEWS.indexOf("): void {", at));
    expect(sig).toContain("held: TaskMessage[]");
    const fn = VIEWS.slice(at, VIEWS.indexOf("\n}", at));
    expect(fn).not.toContain("task.messages");
    // Both call sites, and both pass the same list to the mark and its rollback.
    expect(NODE).toContain("performOpen(\n      task,\n      intent,");
    expect(NODE.slice(NODE.indexOf("const openChat ="))).toContain("      held,");
    expect(BOARD).toContain(
      "performOpen(task, intent, { clearAll, restoreAll, settleAll }, heldMessages(task))",
    );
    // The List's Open chat and the List's Mark read clear the SAME amount of the
    // same thread: a mark that depended on which button you pressed would be a
    // coin toss, not a rule.
    expect(NODE).toContain("onReadAll(task, held)");
  });

  it("navigates regardless, and never waits on the write", () => {
    const at = VIEWS.indexOf("function performOpen(");
    const fn = VIEWS.slice(at, VIEWS.indexOf("\n}", at));
    // Fire and forget as far as the HOP goes — the press is leaving the page, so
    // a refusal has nobody left to be told and the navigation must not be held up
    // or cancelled by it. But the answer is not thrown away: the mark is settled
    // against it, and a refusal takes it back, so the pill is honestly there
    // again when the reader returns.
    expect(fn).toContain("void markWholeTaskRead(task.key)");
    expect(fn).toContain(".then((answer) => marks.settleAll(task.key, held, answer))");
    expect(fn).toContain(".catch(() => marks.restoreAll(task.key, held))");
    expect(fn).not.toContain("await markWholeTaskRead");
    // The mark is INSIDE the guard and the navigation is OUTSIDE it, so a read
    // task still opens.
    expect(fn.indexOf("navigateUrl(intent.href);")).toBeGreaterThan(
      fn.indexOf("}", fn.indexOf("markWholeTaskRead(task.key)")),
    );
  });

  it("offers nothing on a task with no session, in either view", () => {
    // Both sides gate their gesture on the intent being non-null, so neither can
    // navigate to nowhere and neither marks a thread it never showed.
    expect(CARD).toContain("if (open) onOpen(open);");
    expect(ROW).toContain("{SHOW_ROW_ACTIONS && chat && (");
  });

  it("draws the MERGED count on both sides, so the mark goes on the press", () => {
    // Both sides feed their MARK — the ring's filled centre on a row, the card's
    // own dot — from the count they are drawing rather than from the server's raw
    // number, so a card cleared by its own click stays cleared until the poll
    // agrees. Two different marks, one arithmetic.
    expect(CARD).toContain('(unread > 0 ? " is-unread" : "")');
    expect(BOARD).toContain("taskUnread(task, read)");
    // The List asks with the count the row is drawing (local marks included),
    // which is what stops a second press from posting again.
    expect(NODE).toContain("taskUnread(task, read, held)");
    expect(ROW).toContain("unread={unread > 0}");
    expect(ROW).toContain("count={unread}");
  });

  it("keeps the card's actions OUT of the click, by being siblings of it", () => {
    // Archive / Run now sit in a strip pinned over the card, outside the card's
    // own <button>: a press cannot bubble into a button it is not inside, so it
    // neither navigates nor marks.
    const clickAt = CARD.indexOf("if (open) onOpen(open);");
    const actsAt = CARD.indexOf('className="tasks-card-acts"');
    expect(clickAt).toBeGreaterThan(-1);
    expect(actsAt).toBeGreaterThan(clickAt);
    // The card's button closes before the strip opens.
    expect(CARD.lastIndexOf("</button>", actsAt)).toBeGreaterThan(clickAt);
    // And the strip's own buttons ask for the run, nothing else — the filing
    // is the id slot's on the a/b card.
    const acts = CARD.slice(actsAt);
    expect(acts).not.toContain("onOpen");
    expect(acts).toContain("void runNow(run)");
    expect(acts).not.toContain("void refile(file)");
  });

  it("is the row ITSELF now, and a real link at that", () => {
    // 2026-08-18, the reversal: the row's press used to TOGGLE and only the Open
    // chat button opened a conversation, which made the commonest row on the page
    // the one whose click did not open the thing it names. The row opens the
    // thread now; expanding moved to the chevron, which got a zone to aim at.
    //
    // WHERE it goes and WHAT it marks are still not decided here — that is
    // openThreadIntent, spent through the one shared performer.
    expect(ACTIVATE).toContain("if (chat) openChat(chat);");
    expect(ACTIVATE).not.toContain("performOpen");
    expect(ACTIVATE).not.toContain("markWholeTaskRead");
    expect(ACTIVATE).not.toContain("onToggle");

    // A REAL <a href>, not a click handler on a div — which is what makes
    // ⌘-click, middle click and "Open in new tab" work at all. Its href is the
    // intent's, so this file still builds no address of its own.
    expect(VIEWS).toContain("const href = chatVariant ? chatHref : (chat?.href ?? null);");
    expect(VIEWS_BUT_OPEN_DOOR).not.toContain("taskHref(");
    const linkAt = ROW.indexOf('className="tasks-rowlink"');
    expect(linkAt).toBeGreaterThan(-1);
    const link = ROW.slice(linkAt, ROW.indexOf("/>", linkAt));
    expect(link).toContain("href={href}");

    // AND IT STANDS ASIDE for a modified press: no preventDefault, no SPA
    // navigation, and — the part that matters — no read mark, because ⌘-click
    // means "for later" and clearing a badge for a tab nobody has read yet is
    // exactly what a background open must not do.
    expect(link).toContain("if (opensElsewhere(e)) return;");
    expect(link.indexOf("if (opensElsewhere(e)) return;")).toBeLessThan(
      link.indexOf("e.preventDefault();"),
    );
    expect(link.indexOf("e.preventDefault();")).toBeLessThan(link.indexOf("activate();"));

    // The named Open chat button is still there behind the flag, still with its
    // own stopPropagation, so it cannot double-fire with the link beneath it.
    const openBtn = ROW.indexOf('openChat(chat);');
    expect(openBtn).toBeGreaterThan(-1);
    // Read BACKWARDS from the call, over the handler that makes it — the row
    // holds a LATER button of its own now (the trash, on a folder-missing row)
    // which stops its own press too, so "no stopPropagation after this point"
    // stopped being a way to say "this button stops its own".
    const btn = ROW.slice(ROW.lastIndexOf("onClick={(e) => {", openBtn), openBtn);
    expect(btn).toContain("e.stopPropagation();");
    expect(ROW).not.toContain("navigateUrl(href)");
  });

  it("gives the message row the same link, anchored on its own turn", () => {
    // One rule, two levels: the task row links the thread, the message row links
    // the turn — `msg=` and all — so ⌘-click stacks up a turn in a tab exactly as
    // it stacks up a conversation.
    expect(THREAD).toContain("const to = fix || folderMissing ? null : openMessageHref(task, m);");
    const linkAt = THREAD.indexOf('className="tasks-rowlink"');
    expect(linkAt).toBeGreaterThan(-1);
    const link = THREAD.slice(linkAt, THREAD.indexOf("/>", linkAt));
    expect(link).toContain("href={to}");
    expect(link).toContain("if (opensElsewhere(e)) return;");
    // A row that opens the FORM has no href and keeps the old role/tab stop; a
    // PROJECTED occurrence addresses no turn and gets neither (openMessageHref).
    expect(THREAD).toContain('role={to ? undefined : "button"}');
    expect(THREAD).toContain("tabIndex={to ? undefined : 0}");
  });

  it("gives a per-message dot back when its own write is refused", () => {
    // The concrete-id set was already sound about WHAT it hides (it cannot hide a
    // message it has never named) — what it lacked was the way back, and the
    // comment claiming the next poll restored the dot was wrong for the same
    // reason the whole-task one was: the local entry outranks the poll.
    // #1384 wrapped `clear` in useCallback, so it closes on `}, []);`.
    const at = VIEWS.indexOf("const clear = useCallback((taskKey: string, m: TaskMessage)");
    expect(at).toBeGreaterThan(-1);
    const fn = VIEWS.slice(at, VIEWS.indexOf("\n  }, []);", at));
    expect(fn).toContain("markTaskMessageRead(taskKey, m.message_id).catch");
    expect(fn).toContain("unmarkRead(cur, taskKey, m.message_id)");
  });

  it("leaves the per-message click alone — one turn, one message", () => {
    // A message row lands on its OWN anchor, so it marks that one message. That
    // distinction is the whole reason read state is per message, and neither the
    // card nor Open chat may collapse it.
    expect(VIEWS).toContain("onRead(task.key, m);");
    expect(VIEWS).toContain("markTaskMessageRead(taskKey, m.message_id)");
    const at = VIEWS.indexOf("const openMessage = (m: TaskMessage)");
    const fn = VIEWS.slice(at, VIEWS.indexOf("\n  };", at));
    expect(fn).toContain("messageHref(task, m)");
    expect(fn).not.toContain("markWholeTaskRead");
    expect(fn).not.toContain("onReadAll");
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

/** The Board, ending where the card it draws begins. */
const LANES = VIEWS.slice(
  VIEWS.indexOf("export function TaskBoard("),
  VIEWS.indexOf("function TaskCard("),
);
/** The List, ending where the row it draws begins. */
const LIST = VIEWS.slice(
  VIEWS.indexOf("export function TaskList("),
  VIEWS.indexOf("function TaskNode("),
);

describe("a board lane's page size", () => {
  it("opens on twenty cards and reveals twenty more", () => {
    expect(VIEWS).toContain("const LANE_INITIAL_VISIBLE = 20;");
    expect(VIEWS).toContain("const LANE_REVEAL = 20;");
    // The button's label is arithmetic over the same constant, so it cannot say
    // ten while twenty arrive.
    expect(LANES).toContain("Show {Math.min(LANE_REVEAL, hidden)} more");
  });
});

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

  it("keeps the lane's scrollbar out of the cards' right edge", () => {
    // macOS gives a webview OVERLAY scrollbars, so a lane with more cards than
    // fit drew its thumb straight over every card's right-hand border (Akshil,
    // screenshot). Styling the bar at all is what opts the element out of
    // overlay scrollbars, so it takes real layout space and no overlap is
    // possible; the gutter is what stops the column jumping by its width when
    // the fifth card arrives.
    // Its own rule, beside the two sibling scrollers — `block` would hand back
    // the lane's resting box, which is a different decision about the same
    // selector.
    const gutter = rules(SCHEDULE_CSS).find(
      (r) => r.selectors.includes(".schedule-tv-lane-body")
        && r.body.includes("scrollbar-gutter"),
    );
    expect(gutter?.body).toContain("scrollbar-gutter: stable");
    expect(SCHEDULE_CSS).toContain(".schedule-tv-lane-body::-webkit-scrollbar,");
    // The thumb sits INSIDE the track — a transparent border plus
    // background-clip, so 10px of track carries 4px of ink and the mark itself
    // is clear of the card edge, not merely the layout.
    const bar = block(SCHEDULE_CSS, ".schedule-tv-lane-body::-webkit-scrollbar");
    expect(bar).toContain("width: 10px");
    const thumb = block(SCHEDULE_CSS, ".schedule-tv-lane-body::-webkit-scrollbar-thumb");
    expect(thumb).toContain("background-clip: padding-box");
    expect(thumb).toContain("border: 3px solid transparent");
    // Mixed from a token, so it lands at the same weight over the lane's fill in
    // both themes rather than being a colour tuned for one.
    expect(thumb).toMatch(/background: color-mix\(in srgb, var\(--fg-muted\) \d+%, transparent\)/);
    // The track paints nothing: a groove would be a second column beside the
    // cards.
    expect(block(SCHEDULE_CSS, ".schedule-tv-lane-body::-webkit-scrollbar-track"))
      .toContain("background: transparent");
    // ONE rule for the page's three content scrollers, so the List and the Board
    // cannot end up wearing different bars.
    const shared = rules(SCHEDULE_CSS).find(
      (r) => r.selectors.includes(".schedule-tv-lane-body::-webkit-scrollbar-thumb"),
    );
    expect(shared?.selectors).toContain(".schedule-cal-thread::-webkit-scrollbar-thumb");
    // The List and the Cards wall left this rule for an overlay bar (Akshil,
    // 2026-09-16) — see "the List's bordered box" and the Cards wall's own test.
    expect(shared?.selectors).not.toContain(".tasks-list::-webkit-scrollbar-thumb");
    // The week grid is the exception and keeps hiding its bar outright — the
    // hour lines already say where you are.
    expect(block(SCHEDULE_CSS, ".schedule-cal-scroll")).toContain("scrollbar-width: none");
  });

  it("keeps a rolled-up rail pressable, and takes the `0` off an empty one", () => {
    // The rail toggles whether or not the lane has cards in it: it briefly
    // carried `aria-disabled` and no handler while empty, which made the one
    // control on an empty column refuse to work.
    expect(LANES).toContain("onClick={() => toggleLane(col.key, true)}");
    // The attribute, not the word — the comment above the rail still explains
    // why it is gone.
    expect(LANES).not.toContain("aria-disabled=");
    // What the complaint was actually about: a lone `0` chip at the foot of an
    // empty rail. A count answers "how many are hidden in here", which an empty
    // rail has already answered by being empty.
    expect(LANES).toContain("const empty = lane.length === 0;");
    expect(LANES).toContain("{!empty && (");
    expect(LANES).toContain('<span className="schedule-tv-rail-count">{lane.length}</span>');
    // Still a drop target either way — dragging a card into a column that has
    // never held one is the gesture that makes it non-empty.
    expect(LANES).toContain("{...dropProps(col.key)}");
  });

  it("is decided by laneRolledUp on the board, which stores only the toggle", () => {
    expect(LANES).toContain("laneRolledUp(col.key, lane.length, choices, peeked)");
    // The peek is component state and is persisted NOWHERE — not the layout document,
    // not the URL — so a remount (every navigation back to this page) starts the
    // board with none.
    expect(LANES).toContain("const [peeked, setPeeked] = useState<Set<BoardLane>>(() => new Set());");
    // WHICH store a press lands in is decided by the lane's contents. A press on
    // a lane with cards is a preference and is written down; a press on an empty
    // one is a peek and stays in memory.
    const toggle = LANES.slice(LANES.indexOf("const toggleLane = (key: BoardLane"));
    const body = toggle.slice(0, toggle.indexOf("\n  };"));
    expect(body).toContain("if ((byLane.get(key)?.length ?? 0) === 0) {");
    expect(body.indexOf("setPeeked(")).toBeLessThan(body.indexOf("writeLaneChoices("));
    // And the peek is dropped while the lane has cards, so a column that fills
    // and drains comes back rolled up rather than answering an older emptiness.
    expect(LANES).toContain("const next = new Set([...cur].filter((key) => (byLane.get(key)?.length ?? 0) === 0));");
    // The old snapshot key and its hard-coded Archive are gone.
    expect(VIEWS).not.toContain("scheduled-board-collapsed");
    expect(VIEWS).not.toContain('new Set<BoardColumn>(["archived"])');
    // What is written is the RESULT of the press, for that one lane.
    expect(LANES).toContain("const next = { ...cur, [key]: !nowCollapsed };");
    expect(LANES).toContain("writeLaneChoices(next);");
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

  it("lights the row the reader last opened a conversation from", () => {
    // Ninety near-identical three-line rows give no clue which one you came back
    // out of, so "now the next one" meant re-finding the last one first.
    expect(LIST).toContain("const [selected, setSelected] = useState(() => memory.current.selected);");
    expect(LIST).toContain("remember({ ...memory.current, selected: key });");
    expect(LIST).toContain("selected={selected === task.key}");
    expect(VIEWS).toContain('+ (selected ? " is-selected" : "")');
    // ONE row, and only the gestures that LEAVE the page mark it. `openChat` is
    // where it is marked and NOT `activate`, deliberately: activate's second arm
    // opens the edit form, a modal over this very page, and lighting a row for a
    // trip the reader never took would make the highlight mean nothing. Every
    // way into the conversation — the row's press, the Open chat button — goes
    // through that one function, so every one of them marks.
    const chatFn = VIEWS.slice(VIEWS.indexOf("const openChat = (intent: OpenThreadIntent) => {"));
    const body = chatFn.slice(0, chatFn.indexOf("\n  };"));
    // #1384: onSelect is a stable handle now, so the row names its key.
    expect(body).toContain("onSelect(task.key);");
    expect(body.indexOf("onSelect(task.key);")).toBeLessThan(body.indexOf("performOpen("));
    expect(ACTIVATE).not.toContain("onSelect(");
    // A message row leaves too, and it belongs to this task's row.
    const open = VIEWS.slice(VIEWS.indexOf("const openMessage = (m: TaskMessage) => {"));
    expect(open.slice(0, open.indexOf("\n  };"))).toContain("onSelect(task.key);");
    // Stored beside the scroll and the open rows, in the same sessionStorage
    // row, so all three are restored by the one read on mount.
    expect(LIST).toContain("const memory = useRef<ListMemory>(readListMemory(memoryKey));");
    // THE SAME FILL AS HOVER, and nothing else. The first cut used
    // `--row-bg-active` plus a 2px accent rule, which on a page whose accent is
    // a bright lime made one row in ninety look like a dialog's default button
    // — an olive plate with a yellow edge, shouting a fact that only needs to
    // be findable (Akshil, screenshot). Hover and selected looking identical is
    // fine and was asked for: only one row can be hovered, and a row that is
    // both is both.
    const sel = block(TASKS_CSS, ".tasks-row.is-selected");
    expect(sel).toContain("background: var(--row-bg-hover)");
    expect(sel).not.toContain("--accent");
    expect(sel).not.toContain("box-shadow");
    expect(sel).not.toContain("--row-bg-active");
    // Stated after the hover rule so the fill does not blink off when the
    // pointer leaves a selected row.
    expect(TASKS_CSS.indexOf(".tasks-row:hover"))
      .toBeLessThan(TASKS_CSS.indexOf(".tasks-row.is-selected"));
    expect(TASKS_CSS).toContain(".tasks-row.is-selected:hover");
  });

  it("restores the open rows and the scroll from THIS tab only", () => {
    // sessionStorage: "where I was a moment ago" is true for this sitting, and a
    // week-old offset restored into different rows is a surprise, not a memory.
    expect(VIEWS).toContain("sessionStorage.getItem(key)");
    expect(VIEWS).toContain("sessionStorage.setItem(key, JSON.stringify(memory))");
    expect(VIEWS).not.toContain("localStorage.getItem(key)");
    // One row per list view: the plain List keeps the original key, each
    // grouped view its own, and the page mounts one TaskList per view.
    expect(LIST).toContain("const memoryKey = listMemoryKey(groupBy);");
    expect(listMemoryKey(null)).toBe(LIST_MEMORY_KEY);
    expect(new Set(GROUP_VIEWS.map(listMemoryKey)).size).toBe(GROUP_VIEWS.length);
    expect(GROUP_VIEWS.map(listMemoryKey)).not.toContain(LIST_MEMORY_KEY);
    expect(LIST).toContain("new Set(memory.current.expanded)");
    // The list's own scroller, not the window's — which is also why this cannot
    // fight the chat's msg-anchor scroll on the other page.
    // `data-fit` rides a conditional spread — it exists only while a side
    // peek is hosted (`usePeekHost`), so a list with none renders the
    // scroller exactly as it always did.
    expect(LIST).toContain('<div\n        className={"tasks-list" + (groups ? " is-grouped" : "")}\n        ref={listRef}');
    expect(LIST).toContain('{...(peekOn ? { "data-fit": fit.level } : {})}');
    expect(LIST).toContain("onScroll={onScroll}");
    expect(LIST).toContain("el.scrollTop = top;");
    // A row restored from memory was never toggled, so nothing fetched the rest
    // of its thread; the restore makes that trip itself, once.
    expect(LIST).toContain("if (task && threadView(task).more) void showMore(task);");
  });

  it("does not let the restore overwrite the offset it is restoring", () => {
    // The restore is paid in instalments: rows grow as their threads land, so the
    // layout effect reaches part of the wanted offset, then more of it. Those
    // partial positions used to be written straight back into the memory, so a
    // reader who left at 1200 and came back to a list that momentarily only
    // reached 300 had 300 saved over it — the memory destroyed by restoring it.
    //
    // `settled` is how the two are told apart: the layout effect records every
    // offset it sets, so an event on that offset is this code's own echo.
    expect(LIST).toContain(
      "const mine = settled.current !== null && Math.abs(el.scrollTop - settled.current) <= 1;",
    );
    // And a programmatic scroll leaves BEFORE the write — it neither stores an
    // offset nor cancels what is still owed.
    const scroll = LIST.slice(LIST.indexOf("const onScroll = () => {"));
    const body = scroll.slice(0, scroll.indexOf("\n  };"));
    expect(body).toContain("if (mine) return;");
    expect(body.indexOf("if (mine) return;")).toBeLessThan(
      body.indexOf("remember({ ...memory.current, scroll: el.scrollTop });"),
    );
    expect(body.indexOf("if (mine) return;")).toBeLessThan(body.indexOf("owed.current = null;"));
  });

  it("starts the restore deadline when rows arrive, not when the page mounts", () => {
    // Tasks come from a fetch, so the component mounts against an empty list. A
    // deadline armed at mount spent itself waiting for the rows it was meant to
    // be measuring, and on a slow load the window was gone before the first row
    // existed — the restore silently never happened.
    expect(LIST).toContain("const hasRows = tasks.length > 0;");
    const deadline = LIST.slice(LIST.indexOf("const t = setTimeout(() => {"));
    expect(deadline.slice(0, deadline.indexOf("}, ["))).toContain("RESTORE_WINDOW_MS");
    expect(LIST).toContain("if (!hasRows) return;");
    // Armed off `hasRows`, which flips once, so the window opens once.
    expect(LIST).toMatch(/return \(\) => clearTimeout\(t\);\s*\}, \[hasRows\]\);/);
  });

  it("forgets the offset when a filter empties the list, but not before it fills", () => {
    // The empty state unmounts the scroller, and the scroller is the only thing
    // that reports scrolling — so the offset from before the search narrowed sat
    // there describing a list nobody can see, and clearing the search threw the
    // reader back down to it.
    expect(LIST).toContain("remember({ ...memory.current, scroll: 0 });");
    // Nothing is owed either: a pending restore has nowhere to land.
    const empty = LIST.slice(LIST.indexOf("if (hasRows || stale || !hadRows.current) return;"));
    const body = empty.slice(0, empty.indexOf("}, [hasRows, stale]);"));
    expect(body).toContain("owed.current = null;");
    expect(body).toContain("settled.current = null;");
    // ONLY for a list that emptied. On the first paint `tasks` is empty because
    // the fetch is still out, and zeroing there would erase the very offset the
    // restore exists to pay back.
    expect(LIST).toContain("const hadRows = useRef(false);");
    expect(LIST).toContain("if (hasRows) hadRows.current = true;");
    // The empty state is asked the same question as everything else above it.
    expect(LIST).toContain("if (!hasRows) {");
    expect(LIST).not.toContain("if (tasks.length === 0) {");
  });

  it("keeps the offset when the poll FAILED, rather than when the data is empty", () => {
    // A failed getTasks sets `tasks` to [] and raises tasksFailed — the page
    // keeps its shape and says one quiet line over an empty list. To the List
    // that looked exactly like a filter matching nothing, so one dropped request
    // in a 20s poll permanently forgot where the reader was: the worst possible
    // moment for it, since the rows are back in twenty seconds and the reader is
    // dropped at the top of a list they were halfway down.
    //
    // `stale` is the poll vouching for the emptiness, and an empty nobody
    // vouches for changes nothing.
    expect(LIST).toContain("if (hasRows || stale || !hadRows.current) return;");
    expect(LIST).toContain("stale?: boolean;");
    expect(LIST).toContain("stale = false,");
    // It is the failure flag that is wired in, and only for the List — the Board
    // and the Calendar keep no scroll memory to lose.
    expect(SCHEDULED).toMatch(/<TaskList[\s\S]*?stale=\{tasksFailed\}/);
    // And `tasksFailed` really is the listing feed's own failed-read flag. The
    // read itself moved to `tasksPulse.subscribeListing` (one poll for the whole
    // document), which raises `failed` on exactly the arm that used to live here
    // — and forgets the rows it was holding, so a remount does not paint them
    // over a server that has gone away.
    expect(SCHEDULED).toMatch(
      // #1384 wrapped the writes in startTransition; same two writes, same order.
      /subscribeListing\(\(ev\) => \{[\s\S]*?startTransition\(\(\) => \{\s*\n\s*setTasks\(ev\.rows\);\s*\n\s*setTasksFailed\(ev\.failed\);/,
    );
    const store = readFileSync(join(SHELL, "tasksPulse.ts"), "utf8");
    const fail = store.slice(store.indexOf("listingFailed = true;"));
    expect(fail).toContain("forgetListing();");
    expect(fail).toContain("emitListing({ rows: [], failed: true, delta: null });");
  });

  it("pays the preserved offset back when the rows return from a failed poll", () => {
    // Holding the memory across a failed poll only got the reader halfway there.
    // `owed` is seeded once at mount and cleared the moment the restore is paid,
    // so by the time a poll fails there is nothing owed any more: the rows came
    // back, the scroller remounted at zero, and the preserved offset sat in the
    // store with nothing left to read it. The reader landed at the top — the
    // exact outcome preserving the memory was supposed to prevent.
    //
    // A stale empty ARMS the restore again, rather than merely not destroying it.
    expect(LIST).toContain("const staleEmptied = useRef(false);");
    expect(LIST).toContain("if (!hasRows && stale && hadRows.current) staleEmptied.current = true;");
    const rearm = LIST.slice(LIST.indexOf("if (!hasRows || !staleEmptied.current) return;"));
    const body = rearm.slice(0, rearm.indexOf("}, [hasRows]);"));
    // Re-seeded from the memory that the `stale` guard kept intact.
    expect(body).toContain("owed.current = memory.current.scroll || null;");
    // The scroller that comes back is a NEW element at zero, so the offset this
    // code last set belonged to the old one and cannot be compared against.
    expect(body).toContain("settled.current = null;");
    // Fires once per recovery, not once per poll while the rows are back.
    expect(body).toContain("staleEmptied.current = false;");

    // ORDER IS THE WHOLE THING: the re-arm is a layout effect placed ABOVE the
    // one that pays the restore, so both run in the same commit and the payer
    // reads an `owed` that has already been re-seeded.
    const rearmAt = LIST.indexOf("if (!hasRows || !staleEmptied.current) return;");
    const payAt = LIST.indexOf("if (owed.current === null || !el) return;");
    expect(rearmAt).toBeGreaterThan(-1);
    expect(rearmAt).toBeLessThan(payAt);
    // Both are layout effects — a passive one would paint the top of the list
    // first and then jump.
    expect(LIST.slice(rearmAt - 200, rearmAt)).toContain("useLayoutEffect");

    // And a fresh deadline comes with it: the window is armed off `hasRows`, so
    // every false→true gets one, not just the first load.
    expect(LIST).toMatch(/if \(!hasRows\) return;\s*const t = setTimeout\(/);
    expect(LIST).toMatch(/return \(\) => clearTimeout\(t\);\s*\}, \[hasRows\]\);/);
  });

  it("still lets the reader's own scroll cancel a recovery restore", () => {
    // The recovery re-arms `owed`, and the ONE thing that must still outrank it
    // is the reader deciding where to be. That rule lives in a single place, so
    // re-arming cannot have quietly bought an exception to it: onScroll clears
    // `owed` on any scroll that is not this code's own echo, whether that scroll
    // arrives during a first-load restore or a recovery one.
    const scroll = LIST.slice(LIST.indexOf("const onScroll = () => {"));
    const body = scroll.slice(0, scroll.indexOf("\n  };"));
    expect(body).toContain("if (mine) return;");
    expect(body).toContain("owed.current = null;");
    // Nothing in the recovery path re-seeds owed on a later render: it is guarded
    // by a ref that it clears itself, so a user scroll is not undone by the next
    // poll landing.
    expect(LIST).not.toMatch(/owed\.current = memory\.current\.scroll[\s\S]{0,400}staleEmptied\.current = true/);
  });
});

describe("the List's bordered box", () => {
  // Akshil, 2026-09-16: the bar used to run down a column of bare page BESIDE
  // the box, because the border sat on the frame INSIDE the scroller. The
  // scroller wears the border now, so the bar is inside it the way a scrolling
  // table's is.
  const LIST_BOX = block(TASKS_CSS, ".schedule-page .schedule-main > .tasks-list");

  it("puts the border on the thing that scrolls", () => {
    expect(LIST_BOX).toContain("overflow-y: auto");
    expect(LIST_BOX).toContain("border: 1px solid var(--border)");
    expect(LIST_BOX).toContain("border-radius: 8px");
    // ...and the frame inside stands down rather than drawing a second hairline
    // one pixel in. It still owns the border for the Explorer's Claude side
    // panel, which renders `.tasks-list-frame` with no `.tasks-list` around it.
    expect(block(TASKS_CSS, ".tasks-list-frame")).toContain("border: 1px solid var(--border)");
    expect(
      block(TASKS_CSS, ".schedule-page .schedule-main > .tasks-list > .tasks-list-frame"),
    ).toContain("border: 0");
    const LISTS = readFileSync(join(SHELL, "../apps/claude/ui/Lists.tsx"), "utf8");
    expect(LISTS).toContain('<div className="tasks-list-frame">');
  });

  it("shrinks to the pane instead of growing to it, so a short list still hugs", () => {
    // `flex: 1 1 auto` is what a borderless scroller could afford: the box was
    // invisible, so nobody saw it reach the fold under three rows. With the
    // border on it that empty run is the box itself.
    expect(LIST_BOX).toContain("flex: 0 1 auto");
    expect(LIST_BOX).toContain("min-height: 0");
  });

  it("keeps the wheel and the bounce, and lets the bar float over the rows", () => {
    // The scroller did not move, so the margin wheel still forwards to this
    // element and the end of the list still stops the delta. The bar is an
    // OVERLAY now (Akshil, 2026-09-16: "let content take full width and we show
    // scroll bar on top of content"): `scrollbar-color` opts the element back
    // into overlay bars, fed the same hover-only ink as every other scroller,
    // and no gutter is reserved for it.
    expect(LIST).toContain("useMarginWheel(listRef);");
    expect(LIST_BOX).toContain("overscroll-behavior: contain");
    const overlay = block(SCHEDULE_CSS, ".task-cards-scroll");
    expect(overlay).toContain("scrollbar-color: var(--sb-thumb) transparent");
    expect(overlay).not.toContain("scrollbar-gutter");
    expect(SCHEDULE_CSS).not.toContain(".tasks-list::-webkit-scrollbar");
    expect(SCHEDULE_CSS).not.toContain(".task-cards-scroll::-webkit-scrollbar");
  });

  it("flips the last row's count tooltip up so the box cannot clip it", () => {
    // `[data-tip]` opens `100% + 6px` BELOW its ring (schedule.css), and the
    // scroller's floor is now the last row's — the same cut `overflow: hidden`
    // on the frame once made (Bugbot, 2026-08-27). Only a CLOSED last node has a
    // ring at that edge; an open one has its thread underneath.
    const flipped = block(
      TASKS_CSS,
      '.tasks-list-frame > .tasks-node:last-child:not(:only-child) > .tasks-row:last-child\n  [data-tip]:not([data-tip=""]):hover::before',
    );
    expect(flipped).toContain("top: auto");
    expect(flipped).toContain("bottom: calc(100% + 6px)");
    // A ONE-ROW LIST does not flip — first and last at once, there is no room
    // above either (Bugbot, PR #1174). It has nothing to scroll, so the box
    // stops clipping instead and the panel drops below the ring as usual.
    expect(
      block(
        TASKS_CSS,
        ".schedule-page .schedule-main > .tasks-list:has(> .tasks-list-frame > .tasks-node:only-child)",
      ),
    ).toContain("overflow: visible");
    // The frame is NOT padded out to make room instead: that would be dead page
    // inside the border at every width, for something only hover shows.
    expect(block(TASKS_CSS, ".tasks-list-frame")).not.toContain("padding-bottom");
    // ...and the panel holds its flipped seat through the fade-out, like every
    // other one: `bottom` is in the primitive's transition list beside `top`.
    expect(block(SCHEDULE_CSS, '[data-tip]:not([data-tip=""])::before')).toContain("bottom 0s 0.1s");
  });
});

// ---- the toolbar: one bar, three lenses ----------------------------------------
// The List / Board / Calendar switcher and the three filters beside it are the only
// furniture all three views share, so they are also the only place the page can
// contradict itself about being one dataset seen three ways. Two things changed on
// 2026-08-18 and both are read out of the page source, because both are the kind of
// regression that looks entirely correct in a diff: the switcher's halves gained
// marks, and the filters stopped disappearing when the calendar came up.
const PAGE = readFileSync(join(SHELL, "Scheduled.tsx"), "utf8");

describe("the two filter menus", () => {
  // Akshil, 2026-09-14, after a round where the Project trigger printed the
  // chosen folder's NAME and the rows carried ticks.

  it("keeps the search box put while the project rows scroll under it", () => {
    // Akshil, 2026-09-19: "search should be fixed in place, it shouldn't
    // scroll with the projects list. overflow should be only on the options."
    //
    // STICKY, and the PANEL goes on being the scroller. A round of this made
    // the radiogroup the scroller instead — which meant giving it a real box,
    // and a real box between the panel and its rows is the 28-slivers bug that
    // `display: contents` exists to prevent. The box rides the panel's top
    // edge instead: one property, and nothing else about the panel moves.
    const group = block(SCHEDULE_CSS, ".schedule-tv-pop-radiogroup");
    expect(group).toContain("display: contents");
    const panel = block(TASKS_CSS, ".schedule-tv-pop.tasks-pop");
    expect(panel).toContain("overflow-y: auto");
    const search = block(
      SCHEDULE_CSS, ".schedule-tv-pop .schedule-tv-search.schedule-tv-pop-search");
    expect(search).toContain("position: sticky");
    expect(search).toContain("top: 0");
    // It keeps its own height, and it is PAINTED — a transparent sticky box
    // shows the rows sliding under it, and a `z-index` is what keeps it over
    // their hover wash.
    expect(search).toContain("flex: 0 0 auto");
    expect(search).toContain("background: var(--bg-popover)");
    expect(search).toContain("z-index: 1");
    // …and the 2px above it is PADDING, not margin: a margin over a sticky box
    // is a 2px window at `top: 0` for a hairline of the row under it.
    expect(search).toContain("padding-top: 2px");
    expect(search).not.toContain("margin: 2px");
    // The rows inside still keep their own height — the selector walks through
    // the group, which is still there in the DOM whatever `display` says.
    expect(TASKS_CSS).toContain(
      ".schedule-tv-pop.tasks-pop > .schedule-tv-pop-radiogroup > .schedule-tv-pop-item");
  });

  it("shows the badge and the ✕ only with something to count, and closes on every press", () => {
    // Akshil, 2026-09-14, twice. Round one printed the chosen folder's NAME on
    // the trigger; round two RESERVED an empty badge and an empty ✕ slot so the
    // trigger could not grow — which put a gap between Project, Status and
    // + New task that read as a layout bug ("unnecessary space"). The fix that
    // stayed is the cheap one: the menu CLOSES on the press ("if on click you
    // close the dropdown then it solves the shifting"), so a trigger that grows
    // does so under no menu at all, and the next open measures it fresh.
    //
    // Akshil, 2026-09-19: the NAME is back on the Project trigger ("show the
    // project name in that instead of 'Project 1'") — safe now that the press
    // closes the menu — and the badge stands down there, because a "1" after a
    // name is the same fact twice. Status is untouched: its badge still counts.
    // Unit 7: the Status trigger names its value ("Running +3"), and the badge
    // stands down whenever a value is on the trigger.
    expect(VIEWS).toContain(
      '{badge && !(value && count > 0) && count > 0 && <span className="schedule-tv-filter-count">{count}</span>}');
    expect(VIEWS).toContain("{value && count > 0 ? value : label}");
    // …and clearing is a row in the menu: the separate ✕ segment is gone.
    expect(VIEWS).not.toContain('className="schedule-tv-filter-x"');
    expect(VIEWS).toContain("schedule-tv-pop-clear");
    expect(VIEWS).toContain(
      'label={filters.projects.length === 1 ? basename(filters.projects[0]) : "Project"}');
    expect(VIEWS).toContain("badge={filters.projects.length !== 1}");
    // …and the accessible names keep saying WHAT KIND of filter it is: the ✕
    // is "Clear the project filter", never "Clear the fused-render filter".
    expect(VIEWS).toContain('name="Project"');
    expect(VIEWS).toContain("`Clear the ${(name ?? label).toLowerCase()} filter`");
    expect(VIEWS).toContain("`Filter by ${name ?? label}`");
    const statusMenu = VIEWS.slice(VIEWS.indexOf('label="Status"'));
    expect(statusMenu.slice(0, statusMenu.indexOf("onClear"))).not.toContain("badge=");
    expect(VIEWS).toContain("{splittable && (");
    expect(VIEWS).not.toContain("is-empty");
    expect(SCHEDULE_CSS).not.toContain(".schedule-tv-filter-count.is-empty");
    expect(TASKS_CSS).not.toContain(".schedule-tv-filter-x.is-empty");
    // Both lists take the menu's `close` and call it on the press — Status
    // included, multi-select or not.
    expect(VIEWS).toContain("const statusRows = (close: () => void = () => {}) =>");
    expect(VIEWS).toContain("toggleStatus(col.key);\n            close();");
    expect(VIEWS).toContain("{statusRows(close)}");
    expect(VIEWS).toContain("{projectRows(close)}");
    // Both menus, so there is one trigger shape on this page and not two.
    expect(VIEWS).not.toContain("schedule-tv-filter-value");
    expect(SCHEDULE_CSS).not.toContain("schedule-tv-filter-value");
    expect(VIEWS).toContain("const splittable = !!onClear && count > 0;");
  });

  it("re-places the panel when the row moves under it anyway", () => {
    // Belt to the reserved boxes' braces. The panel is `position: fixed` and
    // measured once on open, so anything that reflows the toolbar while a menu
    // is up — the folding label ladder (row-fit.ts), a sibling control, a width
    // change nobody predicted — leaves it anchored to where the trigger WAS.
    expect(VIEWS).toContain("const ro = new ResizeObserver(place);");
    expect(VIEWS).toContain("if (btn.current) ro.observe(btn.current);");
    expect(VIEWS).toContain("ro.disconnect();");
    // And the pick itself is measured BEFORE the paint: an observer answers a
    // frame later, which is one frame of the panel standing somewhere the
    // trigger no longer is.
    expect(VIEWS).toContain("useLayoutEffect(() => {\n    if (open) setStyle(popStyle(btn.current));\n  }, [open, count, splittable]);");
  });

  it("says which row is on by lighting it, not by a tick column", () => {
    // One vocabulary for "chosen", the one the task rows already use. The tick
    // was a second, and it cost a 13px column of empty boxes on every row that
    // was off.
    expect(VIEWS).not.toContain("schedule-tv-pop-check");
    expect(VIEWS).not.toContain("ICON_CHECK");
    expect(SCHEDULE_CSS).not.toContain("schedule-tv-pop-check");
    // Every row of BOTH menus wears the same class for the same fact.
    expect((VIEWS.match(/"schedule-tv-pop-item" \+ \(/g) ?? []).length).toBe(3);
    // …and the aria says what each is: Status is pressed lanes, Project is
    // ticked folders — several at once since 2026-10-19 (Akshil: "make it
    // multi-select"), so the rows are checkboxes, not radios.
    expect(VIEWS).toContain("aria-pressed={on}");
    expect((VIEWS.match(/role="checkbox"\n/g) ?? []).length).toBe(2);
    expect(VIEWS).not.toContain('role="radio"\n');
    // …inside a named group, so the facet still has a name.
    expect(VIEWS).toContain('role="group" aria-label="Project"');
    // The trigger spells the chosen folders out on hover.
    expect(VIEWS).toContain('hint={filters.projects.length ? filters.projects.map((p) => basename(p)).join("\\n") : undefined}');
  });

  it("lights it with the LIST ROW'S OWN tokens, a rung above its hover", () => {
    // design-principles §1: a filter row and a task row must agree about what
    // "chosen" looks like. `--row-bg-hover` is `.tasks-row.is-selected`'s fill
    // (tasks.css) and `--peek-halo` is the open row's outline (task-peek.css).
    const on = block(SCHEDULE_CSS, ".schedule-tv-pop-item.is-on");
    expect(on).toContain("background: color-mix(in srgb, var(--fg) 5%, var(--row-bg-hover));");
    expect(on).toContain("box-shadow: inset 0 0 0 1px var(--peek-halo);");
    expect(block(TASKS_CSS, ".tasks-row.is-selected")).toContain("background: var(--row-bg-hover)");
    // HOVER STAYS QUIETER, so a pointer passing over an unpicked row never
    // reads as the pick: the bare fill, and no ring at all.
    const hover = block(SCHEDULE_CSS, ".schedule-tv-pop-item:hover:not(:disabled)");
    expect(hover).toContain("background: var(--row-bg-hover);");
    expect(hover).not.toContain("box-shadow");
    // Restated under :hover — and under .prefs-section, where this control
    // lives — so the ring does not blink off under the pointer.
    for (const sel of [".schedule-tv-pop-item.is-on:hover",
                       ".prefs-section .schedule-tv-pop-item.is-on",
                       ".prefs-section .schedule-tv-pop-item.is-on:hover"]) {
      expect(SCHEDULE_CSS).toContain(sel);
    }
  });
});

describe("the tasks toolbar", () => {
  it("gives every half of the view switcher a mark as well as a word", () => {
    // Icon AND label. An icon-only switcher for the page's most central control
    // trades recognition for guessing (design-principles §4), and three short words
    // of near-identical weight were a block of text you had to read.
    // Since the tab editor (2026-10-16) the row is drawn from `tabs`, one button
    // per view name, each pairing the view's glyph (VIEW_ICONS) with its word
    // (VIEW_LABELS) — the pairing is unchanged, it is just said once.
    // …and Calendar's word is followed by the sidebar's Beta chip, INSIDE the
    // label so it folds away with the word when the toolbar is short on room.
    expect(PAGE).toMatch(
      /\{VIEW_ICONS\[v\]\}\s*\n\s*<span className="schedule-fit-lbl">\s*\{VIEW_LABELS\[v\]\}\s*\{v === "calendar" && \(\s*<span className="sidebar-count-chip sidebar-beta-chip schedule-beta-tag">Beta<\/span>\s*\)\}\s*<\/span>/,
    );
    for (const [view, icon] of [
      ["list", "ICON_VIEW_LIST"],
      ["board", "ICON_VIEW_BOARD"],
      ["cards", "ICON_VIEW_CARDS"],
      ["calendar", "ICON_VIEW_CALENDAR"],
    ]) {
      expect(PAGE).toContain(`${view}: ${icon},`);
    }
    // Drawn by the same helper as every other glyph on the page, so the switcher
    // cannot drift to a second icon size — they are exported from the file that
    // owns `icon()` rather than redeclared here.
    for (const name of ["ICON_VIEW_LIST", "ICON_VIEW_BOARD", "ICON_VIEW_CALENDAR"]) {
      expect(CALENDAR).toContain(`export const ${name} = icon(`);
    }
    // ONE colour per half (Akshil, 2026-09-11): the inactive BUTTON is muted
    // and its glyph inherits, so icon and word never read as two weights; the
    // active half drops the rule and both take the label colour.
    expect(block(SCHEDULE_CSS, ".schedule-view-btn:not(.is-active)")).toContain(
      "color: var(--fg-muted)",
    );
    expect(block(SCHEDULE_CSS, ".schedule-view-btn > svg")).toContain("color: inherit");
    expect(SCHEDULE_CSS).not.toContain(".schedule-view-btn.is-active > svg");
    // Only the VIEW switcher. `.schedule-form-seg` is shared with the New task
    // form's Once / On a schedule pair, which is a choice inside a form and stays
    // text-only — so the icon rules hang off a class of their own.
    expect(block(SCHEDULE_CSS, ".schedule-view-btn").length).toBeGreaterThan(0);
  });

  it("shows the same three filters on all three views, and means them", () => {
    // The filters used to be gated on `view !== "calendar"`. A control that
    // vanishes when you change lens makes three lenses read as three pages, and a
    // person who has just narrowed the List to one project meant to keep looking at
    // that project (design-principles §1).
    expect(PAGE).not.toContain('view !== "calendar" && (');
    expect(PAGE).toContain("<TaskFilterControls");
    // And the calendar is handed the FILTERED set, or the controls would be shown
    // doing nothing — worse than hidden.
    const cal = PAGE.slice(PAGE.indexOf("<ScheduleCalendar"));
    expect(cal.slice(0, cal.indexOf("/>"))).toContain("tasks={shown}");
    // `shown` is the same derivation the other two views read, not a second
    // one — it now routes the stored filters through `filtersForView` first
    // (2026-08-20), which is a no-op for List and Board and drops the dead
    // Archive facet only when the calendar is the active view. See the
    // "the calendar's Archive facet" describe block below for the semantics.
    // `inScope` since D488: the app page mounts this page narrowed to one folder,
    // and the scope is applied BEFORE these filters (`tasks` unscoped = what
    // publishTasks hands the sidebar).
    // The transcript search's keys ride along as the third argument
    // (2026-12-09), joining the text half and nothing else; the search is the
    // query's canonical spelling (`searchKey`), so a trailing space re-filters
    // nothing.
    expect(PAGE).toMatch(/filterTasks\(\s*inScope,\s*filtersForView\(\{ statuses, projects: pickedProjects, draft: draftOnly, search: searchKey \}, view\),\s*transcriptTokens\(transcript\),/);
    // Multi-line since the Board took the page's `emptyLabel` (2026-09-09).
    const board = PAGE.slice(PAGE.indexOf("<TaskBoard"));
    expect(board.slice(0, board.indexOf("/>"))).toContain("tasks={shown}");
  });

  it("hides the dead Archive option from Status only on the calendar", () => {
    // The calendar draws nothing for an archived task (ScheduleCalendar's own
    // "AN ARCHIVED TASK DRAWS NOTHING" rule) — Archive in this same Status
    // popover is a live, renderable lane on List and Board, so the row and
    // its count survive there unmodified and it is the calendar alone that
    // hides it.
    expect(PAGE).toContain('hideArchiveStatus={view === "calendar"}');
  });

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
    const lane = block(SCHEDULE_CSS, ".schedule-tv-lane");
    expect(lane).toContain("flex: 0 0 260px");
    const board = block(SCHEDULE_CSS, ".schedule-tv-board");
    expect(board).toContain("gap: 12px");
    const page = block(SCHEDULE_CSS, ".prefs-page.schedule-page > *");
    expect(page).toContain(`max-width: ${measure}px`);
    // Centred, and applied to every child so the header travels with the views — a
    // centred board under a left-flush "Tasks" reads as a layout bug.
    expect(page).toContain("margin-inline: auto");
    // Both classes in the selector: the rule it has to beat is `.prefs-page > *`,
    // which a lone `.schedule-page > *` only ties with — and a tie is settled by
    // import order, which is not a thing this page should depend on.
    expect(SCHEDULE_CSS).toContain(".prefs-page.schedule-page > * {");
    // The sections restate it, since `.prefs-page > *` outranks the rule above for
    // them; prose keeps the reading measure inside the widened box.
    expect(block(SCHEDULE_CSS, ".schedule-page > .prefs-section")).toContain(
      `max-width: ${measure}px`,
    );
    expect(block(SCHEDULE_CSS, ".schedule-page .prefs-section > p")).toContain(
      "max-width: 760px",
    );
    // No horizontal PAGE scroll, at the cap or under it: the board is the one
    // thing that exceeds the measure, and it scrolls inside itself — which it has
    // always done at any window narrower than five lanes (design-principles §0).
    expect(board).toContain("overflow-x: auto");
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

  it("draws no headers, dividers or counts in the List", () => {
    // The whole of the correction, read out of the source: grouping you can see
    // claims the groups are navigable, and this one is a claim about priority.
    for (const gone of ["tasks-section", "listSections", "TaskSection"]) {
      expect(VIEWS).not.toContain(gone);
    }
    expect(TASKS_CSS).not.toContain(".tasks-section");
    // And the rows are drawn straight off the sorted list — `sortForList`, which
    // is the board's own order flattened (design.md §5).
    // `now` is a dep since 2026-09-15 — half of what `sortForList` decides is "is
    // this scheduled for LATER", which goes stale with the clock and nothing else.
    expect(VIEWS).toContain(
      "const sorted = useMemo(() => sortForList(tasks, now, sortBy), [tasks, now, sortBy]);",
    );
    // The plain List draws straight off that order, with nothing between the
    // rows. The grouped views (Time / Project / PR, 2026-10-16) are the one
    // OPT-IN exception: a reader who put a grouped tab on the row asked for the
    // cut, and `rows` is still the sorted list, flattened in section order.
    expect(VIEWS).toContain('<div className="tasks-list-frame">{rows.map(rowAt)}</div>');
    expect(VIEWS).toContain(
      "groupBy ? groupRows(sorted, groupBy, home, Math.max(now, Date.now()), sortBy, (k) => prStatuses[k]) : null",
    );
    // The index rides along ONLY so the row can take its React key from
    // `taskListKeys` (the queue's identity rule).
    expect(VIEWS).toContain("key={rowKeys[ix]}");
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

const CARDS = readFileSync(join(SHELL, "TaskCards.tsx"), "utf8");
const CARDS_CSS = readFileSync(join(SHELL, "../styles/task-cards.css"), "utf8");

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
  it("mounts the chat in place — compact, its own memory params, no frame", () => {
    // Each card's `session_id` lives in a MEMORY store of its own (ChatMount),
    // so twelve chats on one page cannot fight over one `session_id` on
    // `/tasks`, and no window needs marking as a param boundary for it.
    expect(CARDS).toContain('paramsSource="memory"');
    expect(CARDS).not.toContain("useParamBoundary");
    expect(CARDS).not.toContain("/render?path=");
  });

  it("keys a card on the task's IDENTITY, so a poll is a re-render and not a reload", () => {
    // The one line that decides whether this view streams at all: any other key
    // — the index, the src — remounts a live iframe every 20 seconds. And
    // `task.key` is one of the other keys, which is what this used to be: it
    // changes under one task at the pending → session handover, so a card two
    // seconds old was torn down and rebuilt (see `cardKey`).
    expect(CARDS).toContain("key={cardKey(task)}");
    expect(CARDS).not.toContain("key={task.key}");
  });

  it("says the empty state in the Board's own words and styling", () => {
    expect(CARDS).toContain('"Nothing to show here."');
    // A task with no session yet: "Starting…" only for a run in flight, and the
    // honest phrase for a scheduled one that is simply not due — or for one that
    // has already settled without ever recording a chat (FIX-A, below).
    expect(LIB).toContain('if (task.status === "upcoming") return "Not started yet";');
    expect(LIB).toContain('return "Starting…";');
    expect(CARDS).toContain('className="schedule-tv-empty"');
  });

  it("lays the wall out three across, two down, and scrolls the rest — never sideways", () => {
    // Six in view, six loaded, then Show more (Akshil, 2026-09-04/05) — the frame
    // inside is scaled so a third column stays readable. The wall is the scroll
    // container, in the List's own shape, and the rows are sized from it so two
    // rows fill the height the toolbar leaves on ANY monitor.
    // The scroller is a pane in the List's own shape and the List's own column
    // — same bar, same place, when switching views (Akshil, 2026-09-05). Nothing
    // here widens `.schedule-main` or pads the column back in.
    expect(block(CARDS_CSS, ".schedule-page .schedule-main > .task-cards-scroll")).toContain(
      "flex: 1 1 auto;\n  min-height: 0;\n  overflow-y: auto;",
    );
    expect(CARDS_CSS).not.toContain("max-width: none");
    expect(CARDS_CSS).not.toContain("padding-inline");
    // ...and it wears the same OVERLAY bar as the List (Akshil, 2026-09-16): the
    // cards take the full width and the bar floats over them, inked only under
    // the pointer, with no column reserved for it.
    const SCHED_CSS = readFileSync(join(SHELL, "../styles/schedule.css"), "utf8");
    expect(block(SCHED_CSS, ".task-cards-scroll")).toContain(
      "scrollbar-color: var(--sb-thumb) transparent",
    );
    expect(SCHED_CSS).not.toContain(".task-cards-scroll::-webkit-scrollbar");
    expect(CARDS).toContain('<div className="task-cards-scroll" ref={wallRef}');
    // ...and a wheel in the margins reaches it, by the List's own rule — ONE
    // hook for both views (useMarginWheel), not a second forwarding rule.
    expect(CARDS).toContain("useMarginWheel(wallRef);");
    expect(VIEWS).toContain("useMarginWheel(listRef);");
    expect(VIEWS).not.toContain('addEventListener("wheel"');
    // ...and the page grows to the fold for THIS view only — every other view is
    // content-sized, and the rows here are sized from the pane.
    expect(CARDS_CSS).toContain(".schedule-page:has(> .schedule-main > .task-cards-scroll) {\n  flex: 1 1 auto;\n}");
    expect(block(CARDS_CSS, ".schedule-page .schedule-main > .task-cards-scroll")).toContain("container-type: size");
    expect(CARDS_CSS).toContain("grid-template-columns: repeat(3, minmax(0, 1fr));");
    // The full title rides the app's own hint (hints.ts), like a List row's,
    // not a native `title` that arrives a second later — and where the line
    // is the newest message, the hint is that message's own full text.
    expect(CARDS).toContain("data-hint={line.hint}");
    expect(CARDS).not.toContain('className="task-card-title" title=');
    // Two rows: ring then id top-left (the List row's order), the time at the
    // right, the title alone below (Akshil, 2026-09-04). No Open button
    // (Akshil, 2026-09-05).
    expect(CARDS).not.toContain("task-card-open");
    expect(CARDS_CSS).not.toContain("task-card-open");
    // The id keeps the List's own muted skin, whatever the title row shows.
    expect(CARDS).toContain('<span className="tasks-id tasks-id--task"><Highlight text={shortTaskId(task.task_id)} id={{ kind: "task", n: idNumber(task.task_id) }} /></span>');
    const head = CARDS.slice(CARDS.indexOf('<header\n        className="task-card-head"'), CARDS.indexOf("</header>"));
    expect(head.length).toBeGreaterThan(0);
    const row = head.slice(head.indexOf('<div className="task-card-head-row">'), head.indexOf("</div>"));
    expect(row.indexOf("<StatusIcon")).toBeLessThan(row.indexOf("tasks-id--task"));
    expect(row.indexOf("tasks-id--task")).toBeLessThan(row.indexOf("task-card-when"));
    expect(head.indexOf("</div>")).toBeLessThan(head.indexOf('className={"task-card-title"'));
    expect(block(CARDS_CSS, ".task-card-head")).toContain("flex-direction: column");
    expect(block(CARDS_CSS, ".task-card-head-row > .schedule-tv-id")).toContain("margin-left: auto");
    // The tag wears the List row's skin, widened to this row in tasks.css — not
    // a copy of it here (Akshil, 2026-09-05: "project name ui as is from list").
    const TASKS_CSS = readFileSync(join(SHELL, "../styles/tasks.css"), "utf8");
    expect(TASKS_CSS).toContain(".task-card-head-row .schedule-tv-id--tag,\n.tasks-row .schedule-tv-id--tag {");
    expect(TASKS_CSS).toContain(".task-card-head-row .schedule-tv-id--tag.is-on,\n.tasks-row .schedule-tv-id--tag.is-on {");
    // ...except the ROW's vertical trick, which this one-line head undoes: no
    // negative margin, no stretched shield, so the name sits on the same line
    // as the id and the time (Akshil, 2026-09-05, screenshot).
    expect(block(CARDS_CSS, ".task-card-head-row .schedule-tv-id--tag")).toContain("margin-block: 0");
    expect(block(CARDS_CSS, ".task-card-head-row .schedule-tv-id-shield")).toContain("align-self: center");
    expect(CARDS_CSS).toContain("grid-auto-rows: max(260px, calc((100cqh - 12px) / 2));");
    // A fixed COUNT, not auto-fill/auto-fit: the wall must not re-flow every time
    // the window grows by a card's worth.
    expect(CARDS_CSS).not.toMatch(/repeat\(auto-/);
    // The card takes the row's height — no pixel height of its own any more.
    expect(block(CARDS_CSS, ".task-card")).not.toMatch(/\bheight: \d+px/);
    // A grid item's default `min-width: auto` lets a wide child push its track
    // past `1fr`, and the overflow lands on the PAGE.
    expect(CARDS_CSS).toContain(".task-cards > * {\n  min-width: 0;\n}");
  });

  it("is the fourth segment of the switcher, and the page renders it", () => {
    // Cards sits BEFORE the calendar, in the switcher and in TASK_VIEWS alike
    // (Akshil, 2026-09-03). The switcher maps DEFAULT_VIEW_TABS in order.
    expect(BASE_VIEWS.indexOf("cards")).toBeLessThan(BASE_VIEWS.indexOf("calendar"));
    // The four the page always had lead TASK_VIEWS and ARE the default row;
    // the three grouped lists (Time / Project / PR, 2026-10-16) follow.
    expect(TASK_VIEWS.slice(0, 4)).toEqual(["list", "board", "cards", "calendar"]);
    // List and Board only, by default (Akshil, 2026-10-16); the rest are a `+` away.
    expect(DEFAULT_VIEW_TABS).toEqual(["list", "board"]);
    // The switcher draws its row from `tabs` (one button per view name), so
    // the literal per-view button is gone; the VIEW_ICONS map names every view.
    expect(SCHEDULED).toContain("cards: ICON_VIEW_CARDS");
    expect(SCHEDULED).toContain('view === "cards" ? (');
    // The same filtered set every other view is handed.
    expect(SCHEDULED).toContain("<TaskCards");
  });

  it("grows by a page of six on the trailing strip, and never navigates away", () => {
    // "Show 9 more" adds the next page in place (Akshil, 2026-09-05). The old
    // trailing card handed the overflow to the List; this one stays on the wall.
    expect(CARDS).toContain("const [pages, setPages] = useState(1);");
    expect(CARDS).toContain("cardsForTasks(tasks, pages * CARD_PAGE)");
    expect(CARDS).toContain("onClick={() => setPages((n) => n + 1)}");
    // A full-width strip UNDER the grid, not a cell in it (one card wide and a
    // chat tall, with the rest of the row empty beneath).
    expect(CARDS).toContain('className="task-cards-more"');
    expect(CARDS).not.toContain("task-card--more");
    expect(block(CARDS_CSS, ".task-cards-more")).toContain("width: 100%");
    // Just "Show more" (Akshil, 2026-09-05) — the count is the wall's business.
    expect(CARDS).toContain(">\n          Show more\n        </button>");
    expect(CARDS).not.toContain("onShowRunning");
    expect(SCHEDULED).not.toContain("onShowRunning");
  });

  it("keeps Show more above the fold, and puts the popup's two doors on the head on hover", () => {
    // Akshil, 2026-09-06: "to see show more button I need to scroll" — when the
    // strip is there the two rows give up its 36px and one gap; without it the
    // rows take the pane as before.
    expect(CARDS_CSS).toContain(
      ".task-cards-scroll:has(> .task-cards-more) > .task-cards {\n  grid-auto-rows: max(260px, calc((100cqh - 12px * 2 - 36px) / 2));\n}",
    );
    expect(block(CARDS_CSS, ".task-cards-more")).toContain("height: 36px");
    // The doors: the folder, icons only, absolutely placed over the title's
    // right end — the head's height and the title's width never move — shown
    // on hover and on keyboard focus, and taking no clicks while hidden.
    // Archive is the id slot's on the a/b tile (2026-11-16), not a door.
    const head = CARDS.slice(CARDS.indexOf("<header"), CARDS.indexOf("</header>"));
    expect(head.indexOf('className="task-card-title"')).toBeLessThan(head.indexOf("task-card-doors"));
    expect(head).not.toContain('{filing.kind === "archive" ? ICON_ARCHIVE : ICON_UNARCHIVE}');
    // The folder GLYPH is what a reader with the side peek off still gets; with
    // it on the door says "Open →" in words, like the List row's and the peek
    // header's (design.md, Polish batch 4).
    expect(head).toContain("{peekOn ? OPEN_DOOR_LABEL : ICON_FOLDER}");
    expect(head).toContain("href={explorer}");
    expect(head).toContain("if (opensElsewhere(e)) return;");
    expect(block(CARDS_CSS, ".task-card-head")).toContain("position: relative");
    const doors = block(CARDS_CSS, ".task-card-doors");
    expect(doors).toContain("position: absolute");
    expect(doors).toContain("visibility: hidden");
    // Keyboard focus, not any focus: a click leaves focus in the head too, and
    // `:focus-within` would pin the doors up after the pointer left (Bugbot).
    // ...and the head's OWN keyboard focus, since `:has()` sees descendants
    // only and a hidden strip is out of the tab order (Bugbot, round two).
    expect(CARDS_CSS).toContain(
      ".task-card-head:hover .task-card-doors,\n.task-card-head:focus-visible .task-card-doors,\n.task-card-head:has(:focus-visible) .task-card-doors {",
    );
    expect(CARDS_CSS).not.toContain(":focus-within .task-card-doors");
    // Same calls as the popup's doors — one set drawn in two places.
    expect(CARDS.split("await archiveTask(task.key)").length).toBe(3);
    expect(CARDS.split("await unarchiveTask(task.key)").length).toBe(3);
  });

  it("draws each door through the strip, so the page's button rule cannot blank it", () => {
    // `.prefs-section button` (padding 5px 12px) outranks a lone class; under it
    // the 24px Archive button was 24px of padding and 0px of icon (Akshil,
    // 2026-09-06, screenshot). Every door rule goes through the parent.
    expect(CARDS_CSS).toContain(".task-card-doors > .task-card-door {");
    expect(CARDS_CSS).not.toMatch(/\n\.task-card-door[:\s{]/);
    expect(block(CARDS_CSS, ".task-card-doors > .task-card-door")).toContain("padding: 0");
  });

  it("wears the List's archive glyphs, hovers both doors alike, fades in at the left, and names a folder that is gone", () => {
    // Akshil, 2026-09-06: same icon as the List row; same hover for the button
    // and the <a>; a gradient on the strip's left edge; and a card whose folder
    // the server cannot stat says so instead of "Starting…" for ever.
    // The glyphs come from the List's own file — one definition per mark, wherever
    // it is drawn. (A multi-line import since the trash joined them, and since
    // design §5 put the List's `discardDraft` on this wall's cards too.)
    const glyphImport = CARDS.slice(
      CARDS.indexOf("import {\n  discardDraft,"),
      CARDS.indexOf('} from "./ScheduleTaskViews";'),
    );
    for (const name of ["ICON_ARCHIVE", "ICON_TRASH", "ICON_UNARCHIVE", "IdentityChip", "StatusIcon"]) {
      expect(glyphImport).toContain(name);
    }
    expect(CARDS).not.toContain("const ICON_ARCHIVE =");
    expect(VIEWS).toContain("export const ICON_ARCHIVE = icon(");
    expect(VIEWS).toContain("export const ICON_UNARCHIVE = icon(");
    expect(block(CARDS_CSS, ".task-card-doors > .task-card-door:hover:not(:disabled)")).toContain("background: transparent");
    const fade = block(CARDS_CSS, ".task-card-doors::before");
    expect(fade).toContain("right: 100%");
    expect(fade).toContain("linear-gradient(");
    expect(fade).toContain("pointer-events: none");
    expect(CARDS).not.toContain("export function emptyPaneText");
    expect(emptyPaneText(task({ status: "done" }), true)).toBe("Folder no longer exists");
    expect(emptyPaneText(task({ status: "upcoming" }), false)).toBe("Not started yet");
    expect(CARDS.split("{emptyPaneText(task, gone)}").length).toBe(3);
    // ...in the error colour every other view gives the same fact, and the view
    // ASKS which sentence is a failure rather than re-deriving the lane.
    expect(
      CARDS.split('"task-card-starting" + (emptyPaneFailed(task, gone) ? " is-missing" : "")').length,
    ).toBe(3);
    expect(block(CARDS_CSS, ".task-card-starting.is-missing")).toContain("color: var(--error)");
    // ...on the card's own ground, not the page's darker one (screenshot).
    expect(CARDS_CSS).toContain(".task-card-body:has(> .task-card-starting),\n.task-peek > .modal-body:has(> .task-card-starting) {\n  background: var(--tasks-card-bg);");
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
    // The whitelist is exactly three, and the source says them by name in one
    // place both readings share.
    expect(LIB).toContain('new Set<string>(["blocked", "done", "archived"])');
    expect(LIB).not.toContain('col !== "in_progress" && col !== "needs_attention"');
    // ...and it is asked of the RAW status, not of `taskColumn`, which floors
    // every lane this bundle does not know into "done" — the flooring is why
    // the exclusion was wrong in both halves.
    expect(LIB).toContain("if (isSettledLane(task.status))");
    expect(LIB).toContain("return !!task.failed && isSettledLane(task.status);");
    // Three readings ask the same list — the empty pane's two and the task
    // ring's (ringFailed) — one declaration.
    expect(LIB.split("isSettledLane").length).toBe(5);
  });

  it("says 'Folder missing' on the List row and the Board card, and its press prints the sentence instead of leaving", () => {
    // Akshil, 2026-09-06: "we have entries for them, but we don't have content …
    // let's show clear error message in that case". One hook asks the disk once
    // per distinct folder (404 only — a blip is not an answer), the page hands
    // the set to both views, and a row in a gone folder has no chat arm: its
    // press prints the note, and its ⌘-click has no href to open.
    const HOOK = readFileSync(join(SHELL, "useMissingFolders.ts"), "utf8");
    // Since 2026-10-09 (Tasks latency D4) no hook stats the disk: the server's
    // row carries `folder_missing` and `missingFolders` projects the rows.
    expect(HOOK).toContain("if (!task.folder_missing) continue;");
    expect(HOOK).not.toContain("statPath");
    expect(HOOK).toContain("This task's folder was deleted, so its chat can't be opened. Archive the task to remove it.");
    expect(HOOK).toContain('notify({ title: MISSING_FOLDER_TOAST, tone: "error" });');
    expect(SCHEDULED).toContain("const missing = useMemo(() => missingFolders(shown), [shown]);");
    const board = SCHEDULED.slice(SCHEDULED.indexOf("<TaskBoard"));
    expect(board.slice(0, board.indexOf("/>"))).toContain("missing={missing}");
    expect(SCHEDULED).toContain("home={home}\n                    missing={missing}");
    expect(VIEWS).toContain("folderMissing={missing?.has(taskFolder(task)) ?? false}");
    // A TOAST, not a line under the row (Akshil, 2026-09-06, screenshot).
    expect(VIEWS).not.toContain("missingFolderNote");
    expect(VIEWS).toContain("else if (folderMissing) toastMissingFolder();");
    expect(VIEWS).toContain("onMissing={toastMissingFolder}");
    expect(VIEWS).toContain("if (folderMissing) onMissing();");
    // Bugbot, #1023: the EDIT arm still works (the form needs no folder); the
    // message rows meet the same wall as the task row; a non-404 is re-asked in
    // both hooks rather than flagged (or, in Cards, painted as gone) for good.
    expect(VIEWS).toMatch(/if \(chat\) openChat\(chat\);\s*else if \(edit\) onEditEntry\?\.\(edit\);[\s\S]*?else if \(folderMissing\) toastMissingFolder\(\)/);
    expect(VIEWS).toContain("const to = fix || folderMissing ? null : openMessageHref(task, m);");
    expect(VIEWS).toMatch(/const openMessage = \(m: TaskMessage\) => \{[\s\S]*?if \(folderMissing\) \{\s*toastMissingFolder\(\)/);
    // ONE detection path for three views: Cards read the page's `missing` set
    // (review, #1023) and keep no folder-gone state of their own.
    expect(CARDS).not.toContain("chatFolderMissing");
    // …and the wall reads it too. Sliced to the `<TaskCards>` element rather
    // than matched as an adjacent pair of lines, which is what this was until
    // the two Draft-chip props moved in between them (2026-09-12).
    const wall = SCHEDULED.slice(SCHEDULED.indexOf("<TaskCards"));
    expect(wall.slice(0, wall.indexOf("/>"))).toContain("missing={missing}");
    expect(CARDS.split("folderMissing={missing?.has(taskFolder(peekLive)) ?? false}").length).toBe(2);
    expect(CARDS.split("folderMissing={missing?.has(taskFolder(task)) ?? false}").length).toBe(2);
    expect(HOOK).toContain(
      "if (getRetainedNotifications().some((n) => n.title === MISSING_FOLDER_TOAST)) return;",
    );
    // ...and a gone folder frames nothing even when the module-level template
    // cache still holds its path (Bugbot: deleted between two visits).
    expect(CARDS.split("const gone = folderMissing;").length).toBe(3);
    // ...and a gone folder never wears the resolving skeleton while its template
    // stat is still out (Bugbot): the sentence wins the moment the page knows.
    expect(CARDS.split("const resolving = !chatHere && !folderMissing && !!task.session_id && template === undefined;").length).toBe(3);
    expect(CARDS.split("const chatHere = !!(task.session_id && template && !folderMissing);").length).toBe(3);
    // ...and the folder door goes DISABLED, saying why on hover and on press, on
    // the card and in the popup — never a live href into the dead folder (Bugbot).
    expect(CARDS.split("const explorer = gone ? null : (taskHref(task) ?? folderHref(task));").length).toBe(3);
    expect(CARDS.split("data-hint={MISSING_FOLDER_TOAST}").length).toBe(3);
    // The strip opts out of the title's hint underneath it, and no door uses a
    // native `title` (the app's panel is instant; a title is not).
    expect(CARDS).toContain('<span className="task-card-doors" data-hint="" onClick={(e) => e.stopPropagation()}>');
    const doorsBlock = CARDS.slice(CARDS.indexOf('className="task-card-doors"'), CARDS.indexOf("</header>"));
    expect(doorsBlock).not.toContain("title=");
    expect(CARDS.split("onClick={toastMissingFolder}").length).toBe(3);
    // The disabled door's class carries the peek's text sizing the same way the
    // live one's does, so the two never differ by more than being pressable.
    expect(CARDS).toContain('"task-card-door is-disabled" + (peekOn ? " task-card-door--page" : "")');
    expect(CARDS_CSS).toContain(".task-card-doors > .task-card-door.is-disabled");
    expect(CARDS_CSS).toContain('.task-peek .modal-head-act[aria-disabled="true"]');
    expect(VIEWS.split('className="tasks-row-missing"').length).toBe(3);
    expect(TASKS_CSS).toContain(".tasks-row-missing {");
    expect(block(TASKS_CSS, ".tasks-row-missing")).toContain("color: var(--error)");
  });

  it("filters by LANE: one Blocked tick brings the broken run and the parked one", () => {
    // Akshil, 2026-09-06: "blocked should be clubbed and needs attention". The
    // Status menu offers the Board's lanes, and a stored needs_attention from an
    // older session still means the Blocked lane.
    expect(VIEWS).toContain('!(hideArchiveStatus && c.key === "archived")');
    expect(VIEWS).toContain('!(hideUpcomingStatus && c.key === "upcoming")');
    const blocked = task({ key: "s1", status: "blocked" });
    const parked = task({ key: "s2", status: "needs_attention" });
    const running = task({ key: "s3", status: "in_progress" });
    const byBlocked = { ...EMPTY_FILTERS, statuses: ["blocked" as const] };
    expect(filterTasks([blocked, parked, running], byBlocked).map((t) => t.key)).toEqual(["s1", "s2"]);
    const byParked = { ...EMPTY_FILTERS, statuses: ["needs_attention" as const] };
    expect(filterTasks([blocked, parked, running], byParked).map((t) => t.key)).toEqual(["s1", "s2"]);
    // ...and the menu's tick and toggle read and clear by lane too, so a stored
    // needs_attention lights Blocked and Blocked-off removes it (review).
    expect(VIEWS).toContain("const laneOn = (key: BoardColumn) => filters.statuses.some((s) => laneOf(s) === laneOf(key));");
    expect(VIEWS).toContain("const on = laneOn(col.key);");
    expect(VIEWS).toContain("? filters.statuses.filter((s) => laneOf(s) !== laneOf(key))");
  });

  it("opens the task's popup from the head, and the popup frames the chat with its composer", () => {
    // Akshil, 2026-09-05: click the head → a 60%-of-the-window preview you can
    // type into, with buttons for the List, the Explorer and Archive.
    const head = CARDS.slice(CARDS.indexOf("<header"), CARDS.indexOf("</header>"));
    expect(head).toContain('role="button"');
    // The head still opens the popup, and stops the press there — the CARD is
    // the door now too (Akshil, 2026-09-10, E2E R1 F3), so a head press must
    // not open it twice.
    expect(head).toContain("e.stopPropagation();");
    expect(head).toContain("onPeek(task);");
    // THE WHOLE CARD IS THE DOOR: the body is a picture of the chat — no
    // pointer events, no scroll — and any press on the card opens the popup.
    // …plus the side peek's halo, which is the ONE thing that may ride this
    // class list (.claude-design/task-side-peek/design.md: the open item is
    // marked in all four views).
    // …and the card the reader last opened, which is the OTHER thing that may
    // ride this class list (design.md §8: the head's hover wash became a mark
    // on the one card that was actually pressed). …and the a/b modifier
    // (2026-11-16), which only scopes the id slot's stylesheet.
    expect(CARDS).toContain(
      'className={"task-card task-card--door task-card--ab" + (peeked ? ` ${PEEK_OPEN_CLASS}` : "")\n'
        + '        + (selected ? " is-selected" : "")}',
    );
    // …but only a press on the card's own DOM: a click bubbled up the React
    // tree from a portal (the a/b ring's icon picker) is not one (PR #2300).
    expect(CARDS).toContain("if (!e.currentTarget.contains(e.target as Node)) return;\n        onPeek(task);");
    expect(block(CARDS_CSS, ".task-card--door .task-card-body")).toContain("pointer-events: none");
    expect(block(CARDS_CSS, ".task-card--door .task-card-body")).toContain("overflow: hidden");
    expect(head).toContain('e.key === "Enter" || e.key === " "');
    // ...for keys pressed on the head itself: the folder chip inside it is a
    // button whose Enter/Space bubble up (Bugbot, #1011).
    expect(head).toContain("if (e.target !== e.currentTarget) return;");
    // The head has no Open of its own — the head IS the open. Its only link is
    // the folder door (below), which stops its own press.
    expect(head).not.toContain("task-card-open");
    expect(head).toContain('className="task-card-doors" data-hint="" onClick={(e) => e.stopPropagation()}');
    // The app's one modal chassis, at 60vw, with the matching height in CSS.
    expect(CARDS).toContain('import { Modal } from "@platform/ui/modal/Modal";');
    expect(CARDS).toContain('width="54vw"');
    expect(CARDS).toContain('dialogClassName="task-peek"');
    // Narrower than it is tall (Akshil, 2026-09-05: "reduce the width a little
    // bit but increase it in height").
    expect(block(CARDS_CSS, ".modal-dialog.task-peek")).toContain("height: 82vh");
    // The two doors, Archive then folder, in the head beside the ✕ as the app's
    // own buttons — icon AND word (Akshil, 2026-09-05: an icon alone "is not
    // clear"). No "Open in Tasks": we are already in Tasks.
    const acts = CARDS.slice(CARDS.indexOf("headActions={"), CARDS.indexOf("footer={"));
    expect(acts).not.toContain("Open in Tasks");
    // The door's word is `pageDoorLabel(task)` — "Open in Canvas" on a canvas task.
    expect(acts.indexOf("pageDoorLabel(task)")).toBeGreaterThan(-1);
    // Archive first, the folder last, beside the close button (Akshil, 2026-09-05).
    expect(acts.indexOf("{filing.label}")).toBeLessThan(acts.indexOf("pageDoorLabel(task)"));
    // Three: Archive, the live folder door, and its disabled twin for a folder
    // that is gone — the last two never drawn together (`explorer` / `gone`).
    expect((acts.match(/className="btn btn-secondary modal-head-act"/g) ?? []).length).toBe(3);
    // The folder chip, the List row's own, at the right before the time — and
    // the List's TAG: pressed, it filters the page (Akshil, 2026-09-05), through
    // the one handler Scheduled hands both views, wearing the pinned state.
    const headRow = CARDS.slice(CARDS.indexOf('<div className="task-card-head-row">'), CARDS.indexOf("</div>", CARDS.indexOf('<div className="task-card-head-row">')));
    expect(headRow).toContain("name={basename(task.project)}");
    expect(headRow).toContain("onPick={project.onPick && (() => project.onPick?.(task.project))}");
    expect(headRow).toContain("active={project.pinned}");
    expect(SCHEDULED).toContain("const pickProject = (project: string) =>");
    expect((SCHEDULED.match(/onPickProject=\{pickProject\}/g) ?? []).length).toBe(2);
    expect((SCHEDULED.match(/pinnedProjects=\{filters\.projects\}/g) ?? []).length).toBe(2);
    // ...and shown by the List's rule: only when the cards span folders, or the
    // page is pinned to one.
    expect(CARDS).toContain("spansProjects(cards) || pinnedProjects.length > 0");
    expect(headRow.indexOf("<IdentityChip")).toBeLessThan(headRow.indexOf("task-card-when"));
    expect(headRow.indexOf("tasks-id--task")).toBeLessThan(headRow.indexOf("<IdentityChip"));
    expect(block(CARDS_CSS, ".task-card-head-row > .schedule-tv-id")).toContain("margin-left: auto");
    // The tag wears the List row's skin, widened to this row in tasks.css — not
    // a copy of it here (Akshil, 2026-09-05: "project name ui as is from list").
    const TASKS_CSS = readFileSync(join(SHELL, "../styles/tasks.css"), "utf8");
    expect(TASKS_CSS).toContain(".task-card-head-row .schedule-tv-id--tag,\n.tasks-row .schedule-tv-id--tag {");
    expect(TASKS_CSS).toContain(".task-card-head-row .schedule-tv-id--tag.is-on,\n.tasks-row .schedule-tv-id--tag.is-on {");
    // ...except the ROW's vertical trick, which this one-line head undoes: no
    // negative margin, no stretched shield, so the name sits on the same line
    // as the id and the time (Akshil, 2026-09-05, screenshot).
    expect(block(CARDS_CSS, ".task-card-head-row .schedule-tv-id--tag")).toContain("margin-block: 0");
    expect(block(CARDS_CSS, ".task-card-head-row .schedule-tv-id-shield")).toContain("align-self: center");
    // Columns step on the WALL's width, not the window's: container queries
    // against the scroller, never a media query (Akshil, 2026-09-05: the
    // sidebar's 232px were invisible to a media query).
    expect(CARDS_CSS).not.toContain("@media");
    expect(CARDS_CSS).toContain("@container (max-width: 920px)");
    expect(CARDS_CSS).toContain("@container (max-width: 600px)");
    expect(acts).toContain("{ICON_FOLDER}\n              {pageDoorLabel(task)}");
    // Bugbot, #1009: the popup follows the polls (a "Starting…" task gains its
    // session), survives an empty wall (a failed poll, a filter), and puts the
    // caret in the chat.
    expect(CARDS).toContain("const byKey = tasks.find((t) => cardKey(t) === id);");
    // ...and across the pending → session handover, a popup opened on a
    // "Starting…" card follows its NUMBER to the row that gained a session —
    // only a session-less peek does (Bugbot, #1015): a peek with a session has
    // a key that never changes, and following the number from there is how a
    // twin got opened.
    expect(CARDS).toContain("if (!peek.session_id && peek.task_id) {");
    expect(CARDS).toContain("(t) => t.session_id && t.project === peek.project && t.task_id === peek.task_id,");
    // ...and adopts the settled row as the peek, so later polls match by key
    // and an empty poll keeps the framed chat (Bugbot, #1015, round 2).
    expect(CARDS).toContain(
      "if (peek && peekLive && peekLive !== peek && !peek.session_id && peekLive.session_id) {",
    );
    expect(CARDS).toContain("setPeek(peekLive);");
    const emptyBranch = CARDS.slice(CARDS.indexOf("if (cards.length === 0) {"), CARDS.indexOf("return (\n    // The SCROLLER"));
    expect(emptyBranch).toContain("{popup}");
    // The chat has no frame: the thing worth focusing is the composer's own
    // textarea — which is where the reader wanted the caret all along.
    expect(CARDS).toContain("initialFocus={boxRef}");
    expect(readFileSync(join(SHELL, "../platform/ui/modal/Modal.tsx"), "utf8")).toContain("select:not([disabled]),iframe,");
    // The dialog clips its own corners: the frame must not paint over the radius.
    expect(block(CARDS_CSS, ".modal-dialog.task-peek")).toContain("overflow: hidden");
    // The title shrinks to its words, so the hint is not over empty head.
    expect(block(CARDS_CSS, ".task-card-title")).toContain("width: fit-content");
    expect(block(CARDS_CSS, ".task-peek-name")).toContain("flex: 0 1 auto");
    // Archive is the List row's own decision (filingIntent) and calls.
    expect(CARDS).toContain("const filing = filingIntent(task);");
    expect(CARDS).toContain('if (filing.kind === "archive") await archiveTask(task.key);');
    // Esc closes even with the caret in the chat: the chat is in this document,
    // and its root hands Escape back up through `onEscape`.
    expect(CARDS).toContain("onEscape={onClose}");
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
    // The task-level rings all read it; message-level tones keep their own.
    expect(VIEWS).toContain("failed={ringFailed(task)}");
    expect(VIEWS).not.toContain("failed={task.failed}");
    expect(CARDS).toContain("failed={ringFailed(task)}");
    expect(CARDS).not.toContain("failed={task.failed}");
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
    // The chip itself is no longer drawn anywhere — the fact moved to the title
    // mark (scheduledMark, tested below); this stays as the lib's own answer.
    expect(VIEWS).not.toContain("nextRunChip(");
    expect(VIEWS).not.toContain("soon.repeats");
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

  it("is what the calendar actually asks", () => {
    // The claim that cannot be held by the pure half: the view must hand over the
    // CHIP's messages, not `chip.anchor`.
    const CAL = readFileSync(join(SHELL, "ScheduleCalendar.tsx"), "utf8");
    expect(CAL).toContain('isRunningIn(chip.task, chip.messages) ? " is-running" : ""');
    expect(CAL).not.toContain("isRunningNow(chip.task, chip.anchor)");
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

  it("is what the popover actually renders, shimmer seat and all", () => {
    const CAL = readFileSync(join(SHELL, "ScheduleCalendar.tsx"), "utf8");
    // The pill's "running" is DAY-scoped on a rule (bugbot, 2026-08-19): the
    // clicked chip's own occurrences, the same list the grid chip shimmers
    // by — never the whole merged thread, which lit every day of a rule
    // whose run was live somewhere else. One-offs keep the task-level fact.
    expect(CAL).toContain("const liveToday = isRunningIn(task, chip.messages);");
    expect(CAL).toContain("const pillLive = recurring ? liveToday : liveNow;");
    // The pill comes from this function, over the day's own rows, and it is
    // told WHICH day was clicked and WHEN now is — the two facts the day
    // rollup turns on, and the two the newest-row reading did without.
    expect(CAL).toContain(
      "popoverPill(task, recurring, pillLive, today, chip.time, new Date(nowSec * 1000))",
    );
    // ...the running day's pill carries the shimmer class...
    expect(CAL).toContain('pillLive ? " is-running" : ""');
    // ...and neither the dashes nor the chip's projected flag can reach it.
    expect(CAL).not.toContain('pill.projected ? " is-projected"');
    expect(CAL).not.toContain("popoverPill(task, recurring, chip.projected");
  });
});

// ---- The row's right-hand end: folder, count, time --------------------------
// Three chips in a fixed order, and the order was argued over twice — folder
// first because the time is what changes and the last thing before the edge is
// what a reader lands on; the count between them because it is the fact that
// says how much there is to read, and it is read WITH the folder rather than
// with the clock (Akshil, 2026-08-23).
describe("the list row's message count", () => {
  it("sits between the folder chip and the time", () => {
    const folder = VIEWS.indexOf("<IdentityChip\n            name={basename(task.project)}");
    const count = VIEWS.indexOf('className="tasks-row-msgs"');
    const time = VIEWS.indexOf('className="tasks-row-time"');
    expect(folder).toBeGreaterThan(-1);
    expect(count).toBeGreaterThan(folder);
    expect(time).toBeGreaterThan(count);
  });

  it("is always drawn, and never reads below one", () => {
    // Reversed 2026-08-24 (Akshil). It was gated on `> 0`, on the argument that
    // "0" is worse than the space it fills — right about the words, wrong about
    // the rows. The tasks that count zero are the EMPTY SESSIONS (one holding
    // nothing but a `/clear`, one whose whole file is a lone title record), and
    // they are scattered through the list, so the column had holes in it exactly
    // where the odd rows were. A hole in a column reads as a broken row, which is
    // the argument the TIME beside it settled the same way on 2026-08-18.
    //
    // The floor is the fix: a session that exists is a conversation somebody
    // opened, and a count of zero is an artefact of what this app declines to
    // COUNT — slash commands, skill injections and tool results are all real
    // entries that are not prose — rather than a fact about the row.
    expect(VIEWS).toContain("const shown = Math.max(1, task.message_count);");
    expect(VIEWS).not.toContain("{task.message_count > 0 && (");
  });

  it("draws the glyph after the number, and keeps the noun for readers", () => {
    // Reversed by request (D448). The objection to the bubble was that it has to
    // be learned before the row can be read — true once, and repaid on every row
    // after it on a page read by sweeping a column. What made the old bare "4"
    // ambiguous was standing alone between a folder and a time; a number with a
    // bubble welded to its right is not that number, which is what the
    // inline-flex + gap in `.tasks-row-msgs` is for.
    expect(VIEWS).toContain("tasks-row-msgs-icon");
    expect(VIEWS).toContain("{ICON_MSG}");
    // …and the noun is not gone, it moved to where a screen reader finds it: a
    // bare digit is exactly as unlabelled to a reader who cannot see the glyph.
    // Off `shown`, not off the raw count, so the spoken number and the drawn one
    // are the same on an empty session (see the floor above).
    expect(VIEWS).toContain(
      'aria-label={`${shown} message${shown === 1 ? "" : "s"}`}',
    );
  });

  it("is a SQUARE bubble", () => {
    // Akshil, 2026-08-24: "make this icon boxy icon for messages". lucide
    // `message-square` in place of `message-circle` — at 12px beside a digit a
    // continuous curve is a blob, and every other mark on this row (the id chip,
    // the folder pill, the scope glyph) has flat edges.
    const glyph = VIEWS.slice(VIEWS.indexOf("const ICON_MSG = icon("));
    const body = glyph.slice(0, glyph.indexOf(");"));
    expect(body).toContain("M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z");
  });

  it("reads in the same register as the chip beside it", () => {
    // Same 11px, same muted colour, same `flex: 0 0 auto` — the TITLE is the
    // only thing that gives way when a row runs out of room — and tabular
    // digits so a count going 9 → 10 does not shift the column.
    const rule = TASKS_CSS.slice(TASKS_CSS.indexOf(".tasks-row-msgs {"));
    const body = rule.slice(0, rule.indexOf("}"));
    expect(body).toContain("font-size: 11px");
    expect(body).toContain("color: var(--fg-muted)");
    expect(body).toContain("flex: 0 0 auto");
    expect(body).toContain("font-variant-numeric: tabular-nums");
  });
});

describe("the folder chip as a filter tag", () => {
  it("only the LIST's chip is pressable — the board card's stays a label", () => {
    // A card is a drag target first, and a button inside one competes with the
    // gesture that moves it.
    expect(VIEWS).toContain("onPick={onPickProject && (() => onPickProject(task.project))}");
    expect(VIEWS.match(/onPick=\{onPickProject/g)?.length).toBe(1);
  });

  it("a press filters the page and never counts as a press on the row", () => {
    // The chip lives inside a row that opens a thread when clicked; without
    // the stop the tag would do both.
    const chip = VIEWS.slice(VIEWS.indexOf("export function IdentityChip"));
    expect(chip.slice(0, chip.indexOf("\n}\n"))).toContain("e.stopPropagation();");
    // It TOGGLES its folder in the set (multi-select since 2026-10-19), and
    // pressing a pinned one lets it go: the chip stays on screen wearing the
    // state, so it has to be the way back out too.
    expect(SCHEDULED).toContain("f.projects.includes(project)");
    expect(SCHEDULED).toContain("? f.projects.filter((p) => p !== project)");
    expect(SCHEDULED).toContain("pinnedProjects={filters.projects}");
  });

  it("survives the filter it applies, and wears it", () => {
    // `spansProjects` drops the chip when every row agrees about its folder —
    // which is exactly what pressing the chip causes. Left alone, the control
    // deleted itself on use and the reader had no on-screen answer to "which
    // folder is this" and nothing to press to get back.
    expect(VIEWS).toContain('spansProjects(tasks) || pinnedKey !== ""');
    expect(VIEWS).toContain("pinned={pinnedProjects.includes(task.project)}");
    expect(VIEWS).toContain("active={pinned}");
    expect(VIEWS).toContain("aria-pressed={active}");
    // Legible at REST, not on hover: it is a state, not an affordance. Painted on
    // the NAME since 2026-08-24 — the button is the full-height hit area now and
    // paints nothing, so an ON state drawn there would be an accent slab the
    // height of the row.
    expect(TASKS_CSS).toContain(
      ".tasks-row .schedule-tv-id--tag.is-on .schedule-tv-id-name {",
    );
  });

  it("looks like a control only when it is pointed at", () => {
    // A permanent box on every row would be a column of buttons down the
    // busiest edge of the list.
    const rest = TASKS_CSS.slice(TASKS_CSS.indexOf(".tasks-row .schedule-tv-id--tag {"));
    const body = rest.slice(0, rest.indexOf("}"));
    expect(body).toContain("background: none");
    // A FUNNEL CURSOR, with `pointer` behind it (Akshil, 2026-09-17). The press
    // filters the wall in place; a hand said the same thing as the row behind
    // it. One value for both filter chips on the row — the draft pill wears the
    // folder tag's skin verbatim, and a different cursor would break that — and
    // `pointer` rides behind the SVG for engines that will not take one.
    expect(body).toContain("cursor: var(--cur-filter)");
    const cur = TASKS_CSS.slice(TASKS_CSS.indexOf("--cur-filter:"));
    expect(cur.slice(0, cur.indexOf("}"))).toContain("data:image/svg+xml");
    expect(cur.slice(0, cur.indexOf("}"))).toContain("pointer");
    // The chip BESIDE it takes the same one…
    const draft = TASKS_CSS.slice(TASKS_CSS.indexOf("button.tasks-draft-pill {"));
    expect(draft.slice(0, draft.indexOf("}"))).toContain("cursor: var(--cur-filter)");
    // …and an ON chip goes back to the hand on both, because its press CLEARS
    // the filter rather than setting one.
    for (const on of [".tasks-row .schedule-tv-id--tag.is-on {", "button.tasks-draft-pill.is-on {"]) {
      const rule = TASKS_CSS.slice(TASKS_CSS.indexOf(on));
      expect(rule.slice(0, rule.indexOf("}"))).toContain("cursor: pointer");
    }
    // THE PILL IS ITS OWN SIZE AGAIN (2026-08-24, final pass). Two passes tried
    // to make this box the hit area by growing it to the row's full height, and
    // both failed the same way: `border-radius` draws on the padding box, so the
    // target and the WASH grew together into a slab around an 11px word — "that
    // is such a bad design and hover … keep the tag/button size same". The
    // enlarged target moved to the shield around it (next test).
    expect(body).toContain("padding: 3px 5px");
    expect(body).toContain("border-radius: 5px");
    // …and its 3px must not grow the ROW: the shield is stretched, so the flex
    // line is sized from this element plus the shield's box, which made every row
    // 39px instead of 36px until this went in. Verified in the browser after: 36.
    expect(body).toContain("margin-block: -3px");
    // The wash and the focus ring are on the pill, not on a child — one box for
    // the thing a reader sees, presses, and gets feedback from.
    expect(TASKS_CSS).toContain(".tasks-row .schedule-tv-id--tag:hover,");
    expect(TASKS_CSS).toContain(".tasks-row .schedule-tv-id--tag:focus-visible {");
    expect(TASKS_CSS).not.toContain(".tasks-row .schedule-tv-id--tag:hover .schedule-tv-id-name");
  });

  it("puts a DEAD band around the pill, so a near-miss does nothing", () => {
    // Akshil, 2026-08-24: "don't show the title or [be] clickable in that whole
    // padding top bottom, and a little bit to the side as well … make that area
    // unclickable and no hover as well, no tooltip on hover. But when I hover on
    // the tag itself, that should be clickable and show me the folder [tooltip]."
    //
    // The band used to belong to the ROW, whose navigation is an <a> stretched
    // over all of it — so a pointer a few pixels above a folder chip raised the
    // TASK's tooltip, and a click there opened the task. The shield takes the
    // band and does nothing with it.
    expect(VIEWS).toContain('className="schedule-tv-id-shield"');
    // `title=""`, not absent: an element with no title lets the browser walk up
    // the tree, and what it finds is the row's.
    const shieldJsx = VIEWS.slice(VIEWS.indexOf('className="schedule-tv-id-shield"'));
    expect(shieldJsx.slice(0, shieldJsx.indexOf(">"))).toContain('title=""');
    expect(VIEWS).toContain("onClick={(e) => e.stopPropagation()}");
    const shield = block(TASKS_CSS, ".tasks-row .schedule-tv-id-shield");
    expect(shield).toContain("cursor: default");
    // Above the stretched link, which is what stops the click reaching the row.
    expect(shield).toContain("z-index: 2");
    expect(shield).toContain("align-self: stretch");
    // The band is a pseudo-element rather than padding on the shield, so the pill
    // still centres in the row; `z-index: -1` keeps it BEHIND the pill so the
    // pill keeps its own hover, cursor and press.
    const band = block(TASKS_CSS, ".tasks-row .schedule-tv-id-shield::after");
    expect(band).toContain("top: calc(var(--tasks-row-pad-y) * -1)");
    expect(band).toContain("bottom: calc(var(--tasks-row-pad-y) * -1)");
    expect(band).toContain("z-index: -1");
  });

  it("leaves the other marks reaching the row's full height", () => {
    // Those were never the complaint — "like you did for messages and time" — and
    // they have no visual box, so a full-height target is invisible there.
    const marks = TASKS_CSS.slice(TASKS_CSS.indexOf(".tasks-row-msgs,\n.tasks-row-time,"));
    const body = marks.slice(0, marks.indexOf("}"));
    expect(body).toContain("align-self: stretch");
    expect(body).toContain("padding-block: var(--tasks-row-pad-y)");
    expect(body).toContain("margin-block: calc(var(--tasks-row-pad-y) * -1)");
    // The scope glyph carries it too, with its margin-left left alone — that is a
    // deliberate pull toward the title and a shorthand would drop it.
    const file = TASKS_CSS.slice(TASKS_CSS.indexOf(".tasks-row-file,\n.tasks-row-sched {"));
    const fileBody = file.slice(0, file.indexOf("}"));
    expect(fileBody).toContain("align-self: stretch");
    expect(fileBody).toContain("margin-left: calc(var(--tasks-row-gap) * -1)");
  });

  it("sits above the row's stretched link, or it is not clickable at all", () => {
    // `.tasks-rowlink` is an absolutely positioned <a> over the whole row at
    // z-index 1. A control that does not lift out of the way never receives the
    // press — the row navigates instead. It shipped without this and only the
    // ONE upcoming row worked, because a task with no conversation yet draws no
    // rowlink (Akshil, 2026-08-23).
    const rest = TASKS_CSS.slice(TASKS_CSS.indexOf(".tasks-row .schedule-tv-id--tag {"));
    const body = rest.slice(0, rest.indexOf("}"));
    expect(body).toContain("position: relative");
    expect(body).toContain("z-index: 2");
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

  it("is a glyph with the name in the tooltip, not the name itself", () => {
    // The opposite call to the message count two elements along, for the
    // opposite reason: a count is a number that needs a unit to be read at
    // all, and a filename is prose. A column of prose is the crowding this
    // row has twice been trimmed for.
    expect(VIEWS).toContain('className="tasks-row-file"');
    expect(VIEWS).toContain("data-hint={tildePath(taskFile_, home)}");
    expect(VIEWS).toContain("{ICON_FILE}");
  });

  it("renders nothing on a folder task — the file mark has no fallback", () => {
    // Akshil, 2026-08-25: "drop the folder icon, keep the file icon as is". The
    // folder glyph briefly filled this slot on file-less tasks (2026-08-24's
    // one-mark-either-way rule), but folder-scoped is the common case and the
    // mark restated what the folder chip at the row's far end already says — so
    // the slot is back to file-or-nothing.
    expect(VIEWS).toContain("{taskFile_ ? (");
    expect(VIEWS).not.toContain('aria-label={`This task is about the folder ');
    // The glyph really is gone from inside the chip: its body is the name alone.
    expect(VIEWS).toContain('const body = <span className="schedule-tv-id-name"><Highlight text={name} /></span>;');
  });

  it("sits above the row's stretched link, like every other hoverable", () => {
    // `.tasks-rowlink` is an <a> over the whole row at z-index 1. An element
    // that does not lift out of the way never receives the pointer — and this
    // one exists only to be pointed at. Same lesson as the folder tag.
    const rest = TASKS_CSS.slice(TASKS_CSS.indexOf(".tasks-row-file,\n.tasks-row-sched {"));
    const body = rest.slice(0, rest.indexOf("}"));
    expect(body).toContain("position: relative");
    expect(body).toContain("z-index: 2");
    // And it is not what gives way when a long title runs out of room —
    // absent would read as "about a folder".
    expect(body).toContain("flex: 0 0 auto");
  });

  it("wears the row's own cursor, not a question mark", () => {
    // The whole row is a link and reads as one under the pointer; a `help`
    // cursor over one glyph inside it announces a different kind of thing to
    // press and looks broken beside the row's own pointer (Akshil,
    // 2026-08-23).
    const rest = TASKS_CSS.slice(TASKS_CSS.indexOf(".tasks-row-file,\n.tasks-row-sched {"));
    // Comments stripped first — the rule's own headstone names the property it
    // no longer sets, and a substring search would find that instead.
    const body = rest.slice(0, rest.indexOf("}")).replace(/\/\*[\s\S]*?\*\//g, "");
    expect(body).not.toContain("cursor:");
  });

  it("sits against the title rather than floating between it and the folder", () => {
    // The row's flex `gap` is 10px and applies between every pair of children,
    // so the mark shipped with 10px on both sides plus a margin of its own. It
    // belongs to the title, so the gap is pulled back on that side only.
    const rest = TASKS_CSS.slice(TASKS_CSS.indexOf(".tasks-row-file,\n.tasks-row-sched {"));
    const body = rest.slice(0, rest.indexOf("}"));
    expect(body).toContain("margin-left: calc(var(--tasks-row-gap) * -1");
  });
});

describe("the schedule mark on a List row", () => {
  const AHEAD = Math.floor(NOW / 1000) + 3600;
  const ROW = VIEWS.slice(
    VIEWS.indexOf('className={"tasks-row tasks-row--ab"'),
    VIEWS.indexOf("{open && (", VIEWS.indexOf('className={"tasks-row tasks-row--ab"')),
  );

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
    // Never both: the row picks by the flag.
    expect(ROW).toContain("{sched.repeats ? ICON_REPEAT : ICON_CLOCK}");
    expect((ROW.match(/ICON_CLOCK/g) ?? []).length).toBe(2); // inline mark + its copy in the hover strip
    expect(VIEWS).not.toContain("SHOW_SCHEDULE_MARK");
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

  it("sits after the file mark, in the file mark's box, spending the row's gesture", () => {
    expect(ROW).toContain('className="tasks-row-sched"');
    expect(ROW.indexOf('className="tasks-row-file"')).toBeLessThan(
      ROW.indexOf('className="tasks-row-sched"'),
    );
    expect(ROW.indexOf('className="tasks-row-sched"')).toBeLessThan(
      ROW.indexOf('className="tasks-grow"'),
    );
    const mark = ROW.slice(ROW.indexOf('className="tasks-row-sched"'));
    const body = mark.slice(0, mark.indexOf("{sched.repeats"));
    expect(body).toContain("if (opensElsewhere(e)) {");
    expect(body).toContain("activate();");
    expect(body).toContain("onAuxClick");
    // One selector list, so the two captions cannot drift apart.
    expect(TASKS_CSS).toContain(".tasks-row-file,\n.tasks-row-sched {");
    // The chip beside the time is gone from both views.
    expect(VIEWS).not.toContain('className="tasks-row-next"');
    // …and the Board card wears the same mark after its title.
    expect(VIEWS).toContain('className="tasks-card-sched"');
    // Inside the title span (the card is a column flex box; a sibling would be a
    // row of its own — Bugbot, PR #1105).
    const title = VIEWS.slice(VIEWS.indexOf('className={"schedule-tv-card-title"'));
    expect(title.indexOf('className="tasks-card-sched"')).toBeLessThan(title.indexOf("</span>\n        {"));
    expect(TASKS_CSS).toContain(".tasks-card-sched {");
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

describe("what a waiting row does NOT grow", () => {
  const ROW_SRC = (() => {
    const from = VIEWS.indexOf('className={"tasks-row tasks-row--ab"');
    return VIEWS.slice(from, VIEWS.indexOf("{open && (", from));
  })();

  it("looks like every other row apart from its ring and its place", () => {
    // The row was briefly given a caption saying what the card wanted ("Bash ·
    // rm -rf build") and an Open button drawn at rest. Both are gone (Akshil,
    // 2026-09-03): a list is read by sweeping one column, and a row that grows
    // an extra phrase and an extra control is a row that stops matching the
    // shape of the ones above and below it. What marks it is the RED "!" ring
    // and the fact that it is at the top — nothing else.
    expect(ROW_SRC).not.toContain("tasks-asking");
    expect(VIEWS).not.toContain("attentionSummary");
    expect(TASKS_CSS).not.toContain(".tasks-asking");
    // Open is behind the shared flag again, with no second arm and no class
    // that would draw it without a hover.
    expect(ROW_SRC).toContain("{SHOW_ROW_ACTIONS && chat && (");
    expect(ROW_SRC).not.toContain("is-shown");
    expect(TASKS_CSS).not.toContain(".tasks-act.is-shown");
  });

  it("wears the Blocked lane's own red, and the \"!\" is the difference", () => {
    // Not a hue of its own (and not In Progress's yellow, which it was for a
    // few hours): the card DRAWS in Blocked, so a ring in any other colour
    // would be the one place on the page where the mark and its column
    // disagree. `--status-attention` is gone with the yellow it named.
    expect(SCHEDULE_CSS).toContain(
      ".schedule-ring--needs_attention { color: var(--status-failed); }",
    );
    expect(SCHEDULE_CSS).not.toContain("--status-attention");
    expect(TOKENS_CSS).not.toContain("--status-attention");
    expect(VIEWS).toContain('<span className="schedule-ring-bang" aria-hidden="true">!</span>');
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

  it("the views print the PAGE's one empty sentence, full width, centred", () => {
    // One `emptyLabel` computed in Scheduled and handed to List, Board, Cards,
    // Calendar and the Workspace; each prints it as the same
    // `.schedule-tv-empty` paragraph.
    // The Board used to show five bare rails and the Calendar a bare grid.
    const SCHED = readFileSync(join(SHELL, "Scheduled.tsx"), "utf8");
    expect((SCHED.match(/emptyLabel=\{emptyLabel\}/g) ?? []).length).toBe(5);
    // The Board keeps its `note` beside the sentence: a move that emptied the
    // board is when "where did it go" matters most (Bugbot).
    const boardEmpty = VIEWS.slice(VIEWS.indexOf("if (tasks.length === 0) {"));
    expect(boardEmpty.slice(0, boardEmpty.indexOf("return (\n    <>"))).toContain(
      '{note && <p className="schedule-tv-note">{note}</p>}\n        <p className="schedule-tv-empty">{emptyLabel}</p>',
    );
    const CAL = readFileSync(join(SHELL, "ScheduleCalendar.tsx"), "utf8");
    expect(CAL).toContain('return <p className="schedule-tv-empty">{emptyLabel}</p>;');
    // ...and the Calendar forgets its aim while the grid is gone, so a remount
    // scrolls to the now-line again instead of opening at midnight (Bugbot).
    expect(CAL).toContain('if (tasks.length === 0) aimed.current = { key: "", withChips: false };');
    const CARDS_SRC = readFileSync(join(SHELL, "TaskCards.tsx"), "utf8");
    expect(CARDS_SRC).toContain('<p className="schedule-tv-empty">{emptyLabel}</p>');
    expect(block(SCHEDULE_CSS, ".schedule-tv-empty")).toContain("width: 100%");
    expect(block(SCHEDULE_CSS, ".schedule-tv-empty")).toContain("text-align: center");
  });

  it("the page waits behind a ghost of the CURRENT view, not eight bars", () => {
    // One ghost per view (TasksSkeleton), each built from the real view's
    // container classes so the swap to rows moves nothing. Gated on the same
    // `tasksLoaded` as before; the toolbar above it is already real.
    const SCHED = readFileSync(join(SHELL, "Scheduled.tsx"), "utf8");
    expect(SCHED).toContain("{!tasksLoaded ? (");
    expect(SCHED).toContain("<TasksSkeleton view={view} />");
    const SKEL = readFileSync(join(SHELL, "TasksSkeleton.tsx"), "utf8");
    for (const cls of ["tasks-list-frame", "schedule-tv-board", "schedule-tv-lane",
                       "task-cards", "schedule-cal-grid"]) {
      expect(SKEL).toContain(`"${cls}`);
    }
    // The a11y attrs ride the ghost's ROOT, which is the view's own container
    // class — `.schedule-main > .task-cards-scroll` and friends must match it.
    expect(SKEL).toContain('role: "status"');
    expect(SKEL).toContain('"aria-label": "Loading tasks"');
    expect(SKEL).toContain('ghost("cards", "task-cards-scroll")');
  });

  it("the List blanks the count AND the time cell of a provisional row", () => {
    // Both cells would otherwise print a default as a fact: `message_count` is
    // 0 by construction, and taskWhen, with no message window to read, falls
    // through to `last_active` — which on a live session is "just now" while
    // the listing's last run is an hour ago. Ink hidden, box kept, so the swap
    // to the real row moves nothing.
    expect(VIEWS).toContain('className="tasks-row-msgs tasks-row-msgs--blank"');
    expect(VIEWS).toContain('className="tasks-row-time tasks-row-time--blank"');
    expect(TASKS_CSS).toMatch(/\.tasks-row-msgs--blank,\s*\.tasks-row-time--blank \{\s*visibility: hidden;/);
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

describe("view tab editor: keyboard reorder", () => {
  it("moves a focused chip one slot with Alt+←/→, focus following it", () => {
    // CodeRabbit (#1704) asked for a non-drag reorder; Akshil chose a shortcut
    // over visible move buttons — the row is a short-lived editing strip.
    const ed = SCHEDULED.slice(SCHEDULED.indexOf("function ViewTabsEditor("));
    const body = ed.slice(0, ed.indexOf("\n}\n"));
    expect(body).toContain('title="Drag or Alt+←/→ to reorder"');
    expect(body).toContain('aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"');
    expect(body).toContain('if (!e.altKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;');
    expect(body).toContain('nudge(v, e.key === "ArrowLeft" ? -1 : 1);');
    // Clamped at the ends, and the moved chip's pick takes focus again.
    expect(body).toContain("Math.min(tabs.length - 1, Math.max(0, from + by))");
    expect(body).toContain('.schedule-view-chip[data-view="${view}"] .schedule-view-chip-pick');
  });
});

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

describe("bold unread titles in every view (Revision 2)", () => {
  it("bolds an unread title on the List row, the Cards wall and the Workspace card", () => {
    const CARDS = readFileSync(join(SHELL, "TaskCards.tsx"), "utf8");
    const WS = readFileSync(join(SHELL, "TaskWorkspace.tsx"), "utf8");
    const CARDS_CSS = readFileSync(join(SHELL, "../styles/task-cards.css"), "utf8");
    const WS_CSS = readFileSync(join(SHELL, "../styles/task-workspace.css"), "utf8");
    expect(CARDS).toContain('(task.unread > 0 ? " is-unread" : "")');
    expect(block(CARDS_CSS, ".task-card-title")).toContain("font-weight: 400");
    expect(block(CARDS_CSS, ".task-card-title.is-unread")).toContain("font-weight: 600");
    expect(WS).toContain('(task.unread > 0 ? " is-unread" : "")');
    expect(block(WS_CSS, ".ws-title")).toContain("font-weight: 400");
    expect(block(WS_CSS, ".ws-title.is-unread")).toContain("font-weight: 600");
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
