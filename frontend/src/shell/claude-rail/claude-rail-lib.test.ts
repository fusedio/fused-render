// The Claude rail's seats (claude-rail-lib): which of the pulse's rows a
// rail draws — on a canvas, in a folder, on a file — and in what order. The
// rulings are the owner's (2026-10-28): no archived rows, and the List view's
// order rather than a sort of the rail's own; a folder's and a file's rail
// hold what their pane's Recent list holds (2026-11-01).
import { describe, expect, it } from "bun:test";
import type { Task, TaskPulseTask } from "@platform/lib/api";
import { sortForList } from "@shell/tasks-lib";
import { canvasPagePath as canvasPagePathFor } from "@apps/canvases/api";
import { urlForFsPath } from "@platform/lib/router";
import {
  standsOn,
  switchToneOf,
  homeTask,
  activeRing,
  chipDoor,
  chipPath,
  hasWhereTag,
  dragging,
  ownPlace,
  placeTags,
  chipLabel,
  chipPlace,
  dotCleared,
  favSeats,
  pinnedBots,
  holdOrder,
  holdBotOrder,
  botRingRoute,
  botStatusWords,
  keepMarks,
  onRail,
  homeSplit,
  splitHome,
  placeName,
  placeRoot,
  placeTabHref,
  webChatHref,
  queuedEditHref,
  railRingFailed,
  capSections,
  moreLabel,
  sectionSlots,
  slotsThatFit,
  placeLabel,
  placeProject,
  railRows,
  sectionProjects,
  railScope,
  readMark,
  ringPress,
  ringMarks,
  type RailPlace,
  type RingMarkInput,
  heldThroughTab,
  holdThroughTab,
} from "./claude-rail-lib";
import { favLike, isBlockedChat } from "./rail-peek-lib";



const PLACE: RailPlace = { kind: "canvas", env: "unstable", name: "demo", dir: "/home/me/canvases/demo" };
const DIR = "/home/me/canvases/demo";
/** The hover card's rail: drafts and scheduled rows admitted. */
const PLACE_ALL: RailPlace = { ...PLACE, sessionless: true };

/** A full task row with every field the rail's order can read set to a
 *  harmless default; the test states only what it is about. */
function task(over: Partial<Task> & { key: string }): Task {
  return {
    task_id: over.key,
    session_id: `s-${over.key}`,
    status: "done",
    unread: 0,
    last_active: 1_000,
    happened_at: 1_000,
    project: DIR,
    target: DIR,
    title: over.key,
    ...over,
  } as Task;
}

function pulse(t: Task, over: Partial<TaskPulseTask> = {}): TaskPulseTask {
  return { ...t, ...over } as TaskPulseTask;
}

describe("onRail", () => {
  it("keeps a chat on this canvas and drops an archived one", () => {
    const live = pulse(task({ key: "a", status: "in_progress" }));
    const archived = pulse(task({ key: "b", status: "archived" }));
    expect(onRail(live, PLACE)).toBe(true);
    expect(onRail(archived, PLACE)).toBe(false);
  });

  it("a row with no session is on the rail only when the host admits them (the hover card); another canvas never is", () => {
    const noSession = pulse(task({ key: "a", session_id: "" }));
    expect(onRail(noSession, PLACE)).toBe(false);
    expect(onRail(noSession, PLACE_ALL)).toBe(true);
    const elsewhere = pulse(task({ key: "b", project: "/elsewhere", target: "/elsewhere" }));
    expect(onRail(elsewhere, PLACE)).toBe(false);
  });

  it("a draft the pulse does not carry comes from the listing, ranked like the List", () => {
    const draft = task({ key: "draft:1", kind: "draft", status: "upcoming", session_id: "" } as Partial<Task> & { key: string });
    const live = task({ key: "a", status: "in_progress" });
    const seats = railRows([pulse(live)], new Map([["draft:1", draft], ["a", live]]), PLACE_ALL);
    expect(seats.map((s) => s.pulse.key)).toEqual(sortForList([live, draft], Date.now()).map((t) => t.key));
    expect(seats.find((s) => s.pulse.key === "draft:1")?.row).toBe(draft);
    // The plain rail (flag off) is chats only, as it always was.
    expect(railRows([pulse(live)], new Map([["draft:1", draft], ["a", live]]), PLACE).map((s) => s.pulse.key)).toEqual(["a"]);
  });

  it("railScope: a stamped node file, a legacy target under the clone, else the canvas", () => {
    expect(railScope({ canvas: { env: "unstable", name: "demo", file: "hex.py" }, target: "", project: "" }, PLACE))
      .toEqual({ kind: "node", name: "hex", file: "hex.py" });
    expect(railScope({ target: `${DIR}/widget_5.json`, project: DIR }, PLACE))
      .toEqual({ kind: "node", name: "widget_5", file: "widget_5.json" });
    expect(railScope({ target: DIR, project: DIR }, PLACE)).toEqual({ kind: "whole", word: "Canvas" });
    expect(railScope({ target: `${DIR}/sub/x.py`, project: DIR }, PLACE)).toEqual({ kind: "whole", word: "Canvas" });
    expect(railScope({ canvas: { env: "unstable", name: "demo", file: "" }, target: "", project: "" }, { ...PLACE, dir: null }))
      .toEqual({ kind: "whole", word: "Canvas" });
  });

  it("a FOLDER's rail holds what its pane's Recent list holds: the folder and its project, first level only", () => {
    const FOLDER: RailPlace = { kind: "folder", dir: "/home/me/apps/demo", sessionless: true };
    const onFolder = pulse(task({ key: "a", project: "/home/me/apps/demo", target: "/home/me/apps/demo" }));
    const onFile = pulse(task({ key: "b", project: "/home/me/apps/demo", target: "/home/me/apps/demo/src/app.py" }));
    const byProject = pulse(task({ key: "c", project: "/home/me/apps/demo", target: "" }));
    const sibling = pulse(task({ key: "d", project: "/home/me/apps/demo2", target: "/home/me/apps/demo2" }));
    const archived = pulse(task({ key: "e", project: "/home/me/apps/demo", target: "/home/me/apps/demo", status: "archived" }));
    expect(onRail(onFolder, FOLDER)).toBe(true);
    expect(onRail(onFile, FOLDER)).toBe(true);
    expect(onRail(byProject, FOLDER)).toBe(true);
    // `demo2` is not under `demo`: a prefix match on the bare string would say it was.
    expect(onRail(sibling, FOLDER)).toBe(false);
    expect(onRail(archived, FOLDER)).toBe(false);
    // FIRST LEVEL ONLY (2026-11-25): a project or a canvas below the folder
    // has its own page; a chat of a project ABOVE, about a file down here,
    // is that project's.
    const nested = pulse(task({ key: "f", project: "/home/me/apps/demo/sub", target: "/home/me/apps/demo/sub/x.py" }));
    const nestedCanvas = pulse(
      task({
        key: "g",
        project: "/home/me/apps/demo/canvas/prod/user/c1",
        target: "/home/me/apps/demo/canvas/prod/user/c1",
        canvas: { env: "prod", name: "c1", file: "" },
      }),
    );
    const fromAbove = pulse(task({ key: "h", project: "/home/me/apps", target: "/home/me/apps/demo/main.py" }));
    expect(onRail(nested, FOLDER)).toBe(false);
    expect(onRail(nestedCanvas, FOLDER)).toBe(false);
    expect(onRail(fromAbove, FOLDER)).toBe(false);
    expect(onRail(onFolder, { ...FOLDER, dir: "/home/me/apps/demo/" })).toBe(true);
    // The card's chip: the file under the folder, else the whole, by the place's word.
    expect(railScope(onFile, FOLDER)).toEqual({ kind: "file", name: "src/app.py", file: "/home/me/apps/demo/src/app.py" });
    expect(railScope(onFolder, FOLDER)).toEqual({ kind: "whole", word: "Folder" });
    expect(railScope(onFolder, { ...FOLDER, word: "App" })).toEqual({ kind: "whole", word: "App" });
    expect(placeName(FOLDER)).toBe("demo");
    expect(placeName({ ...FOLDER, dir: "/home/me/apps/demo/" })).toBe("demo");
  });

  it("a FILE's rail holds that file's chats alone", () => {
    const FILE: RailPlace = { kind: "file", file: "/home/me/notes/plan.md", sessionless: true };
    const onFile = pulse(task({ key: "a", project: "/home/me/notes", target: "/home/me/notes/plan.md" }));
    const onFolder = pulse(task({ key: "b", project: "/home/me/notes", target: "/home/me/notes" }));
    const other = pulse(task({ key: "c", project: "/home/me/notes", target: "/home/me/notes/plan.md.bak" }));
    expect(onRail(onFile, FILE)).toBe(true);
    expect(onRail(onFolder, FILE)).toBe(false);
    expect(onRail(other, FILE)).toBe(false);
    expect(railScope(onFile, FILE)).toEqual({ kind: "whole", word: "File" });
    expect(placeName(FILE)).toBe("plan.md");
    expect(placeName(PLACE)).toBe("this canvas");
    expect(placeName({ ...PLACE, file: "hex.py" })).toBe("hex");
  });

  it("matches by `task.canvas` when the row carries it", () => {
    const named = pulse(
      task({ key: "a", project: "/elsewhere", canvas: { env: "unstable", name: "demo" } } as Partial<Task> & {
        key: string;
      }),
    );
    expect(onRail(named, PLACE)).toBe(true);
    expect(onRail(named, { ...PLACE, name: "other" })).toBe(false);
  });

  it("holds only the selected node's chats while a node is selected", () => {
    const stamp = (key: string, file: string) =>
      pulse(task({ key, canvas: { env: "unstable", name: "demo", file } }));
    const onNode = stamp("a", "udf_1.py");
    const onOther = stamp("b", "udf_2.py");
    const onCanvas = stamp("c", "");
    const NODE: RailPlace = { ...PLACE, file: "udf_1.py" };
    expect(onRail(onNode, NODE)).toBe(true);
    expect(onRail(onOther, NODE)).toBe(false);
    expect(onRail(onCanvas, NODE)).toBe(false);
    // No node selected: every chat on the canvas.
    for (const t of [onNode, onOther, onCanvas]) expect(onRail(t, PLACE)).toBe(true);
  });

  it("matches an unstamped row to the selected node by its target", () => {
    const onNode = pulse(task({ key: "a", target: `${DIR}/udf_1.py` }));
    const onFolder = pulse(task({ key: "b" }));
    const NODE: RailPlace = { ...PLACE, file: "udf_1.py" };
    expect(onRail(onNode, NODE)).toBe(true);
    expect(onRail(onFolder, NODE)).toBe(false);
  });

  it("matches the selected node by NAME: the page's file is a guess from the workbench's echo", () => {
    // The echo names the node only; the page guesses `widget_5.json`, the
    // row says the widget's real file.
    const GUESS: RailPlace = { ...PLACE, file: "widget_5.json" };
    const stamped = pulse(task({ key: "a", canvas: { env: "unstable", name: "demo", file: "widget_5.html" } }));
    const legacy = pulse(task({ key: "b", target: `${DIR}/widget_5.html` }));
    const other = pulse(task({ key: "c", canvas: { env: "unstable", name: "demo", file: "widget_50.json" } }));
    const nested = pulse(task({ key: "d", target: `${DIR}/sub/widget_5.html` }));
    expect(onRail(stamped, GUESS)).toBe(true);
    expect(onRail(legacy, GUESS)).toBe(true);
    expect(onRail(other, GUESS)).toBe(false);
    expect(onRail(nested, GUESS)).toBe(false);
  });
});

describe("railRows", () => {
  const now = Date.parse("2026-10-28T12:00:00Z");

  it("is the List's order, not newest-first", () => {
    // A Done chat touched a minute ago, and a running one touched an hour
    // ago: newest-first put Done on top; the List puts the running one first
    // (In Progress is the first lane).
    const done = task({ key: "done", status: "done", last_active: 5_000 });
    const running = task({ key: "run", status: "in_progress", last_active: 2_000 });
    const listing = new Map([done, running].map((t) => [t.key, t]));
    const seats = railRows([pulse(done), pulse(running)], listing, PLACE, now);
    expect(seats.map((s) => s.pulse.key)).toEqual(
      sortForList([done, running], now).map((t) => t.key),
    );
    expect(seats[0]?.pulse.key).toBe("run");
  });

  it("ranks by the pulse's status, which is fresher than the listing's", () => {
    const stale = task({ key: "a", status: "in_progress", last_active: 2_000 });
    const other = task({ key: "b", status: "in_progress", last_active: 1_000 });
    const listing = new Map([stale, other].map((t) => [t.key, t]));
    // The pulse says `a` finished: it moves under the still-running `b`.
    const seats = railRows([pulse(stale, { status: "done" }), pulse(other)], listing, PLACE, now);
    expect(seats.map((s) => s.pulse.key)).toEqual(["b", "a"]);
    expect(seats[1]?.row?.key).toBe("a");
  });

  it("leaves archived rows out even when the listing still holds them", () => {
    const live = task({ key: "a", status: "in_progress" });
    const gone = task({ key: "b", status: "in_progress" });
    const listing = new Map([live, gone].map((t) => [t.key, t]));
    const seats = railRows([pulse(live), pulse(gone, { status: "archived" })], listing, PLACE, now);
    expect(seats.map((s) => s.pulse.key)).toEqual(["a"]);
  });

  it("ranks rows the listing does not hold yet in their lane, not at the head", () => {
    const held = task({ key: "held", status: "in_progress", last_active: 1_000 });
    const listing = new Map([[held.key, held]]);
    const newer = pulse(task({ key: "new2", status: "in_progress", last_active: 4_000 }));
    const older = pulse(task({ key: "new1", status: "in_progress", last_active: 3_000 }));
    // A chat that finished inside the listing's refresh window: Done, so
    // under every running row, listed or not. In Progress itself keeps the
    // server's order (tasks-lib LANE_SORTS), so the running rows read as the
    // pulse sent them.
    const justDone = pulse(task({ key: "fin", status: "done", last_active: 9_000 }));
    const seats = railRows([pulse(held), older, justDone, newer], listing, PLACE, now);
    expect(seats.map((s) => s.pulse.key)).toEqual(["held", "new1", "new2", "fin"]);
    expect(seats[0]?.row?.key).toBe("held");
    expect(seats[1]?.row).toBeNull();
    expect(seats[3]?.row).toBeNull();
  });
});

// A press on a ring clears its dot at once and holds it hollow until the
// pulse agrees (owner, 2026-11-01); anything that lands after the press is
// news again, on the server's word.
describe("readMark / dotCleared / keepMarks", () => {
  const row = (unread: number, happened_at = 1_000) => ({ key: "a", unread, happened_at });

  it("a press on a row with unread leaves a mark; a hollow ring leaves none", () => {
    expect(readMark(row(2))).toEqual({ unread: 2, happened: 1_000 });
    expect(readMark(row(0))).toBeNull();
    expect(readMark({ unread: 1 })).toEqual({ unread: 1, happened: 0 });
  });

  it("the dot stays off while the row still reports what the press saw", () => {
    const mark = readMark(row(2))!;
    expect(dotCleared(mark, row(2))).toBe(true);
    expect(dotCleared(undefined, row(2))).toBe(false);
  });

  it("the server confirming (unread 0) or news after the press ends the mark", () => {
    const mark = readMark(row(2))!;
    expect(dotCleared(mark, row(0))).toBe(false);
    expect(dotCleared(mark, row(3))).toBe(false);
    // Same count, later activity: a new message replaced the read ones.
    expect(dotCleared(mark, row(2, 2_000))).toBe(false);
  });

  it("keepMarks drops spent marks and marks whose row left, and keeps the map when nothing changed", () => {
    const a = readMark(row(2))!;
    const b = { unread: 1, happened: 500 };
    const marks = new Map([
      ["a", a],
      ["b", b],
      ["gone", b],
    ]);
    const kept = keepMarks(marks, [row(2), { key: "b", unread: 0, happened_at: 500 }]);
    expect([...kept.keys()]).toEqual(["a"]);
    // Unchanged: the same map back, so a state set is a no-op.
    expect(keepMarks(kept, [row(2)])).toBe(kept);
    const empty = new Map();
    expect(keepMarks(empty, [row(2)])).toBe(empty);
  });
});

describe("placeRoot", () => {
  const FOLDER: RailPlace = { kind: "folder", dir: "/home/me/apps/demo" };
  const FILE: RailPlace = { kind: "file", file: "/home/me/notes/plan.md" };
  it("is the same canvas with or without a node selected", () => {
    expect(placeRoot({ ...PLACE, file: "hex.py" })).toBe(placeRoot(PLACE));
    expect(placeRoot({ ...PLACE, file: null })).toBe(placeRoot(PLACE));
  });
  it("tells canvases, folders and files apart", () => {
    expect(placeRoot(PLACE)).not.toBe(placeRoot({ ...PLACE, name: "other" }));
    expect(placeRoot(FOLDER)).toBe(placeRoot({ ...FOLDER, dir: FOLDER.dir + "/" }));
    expect(placeRoot(FOLDER)).not.toBe(placeRoot({ kind: "folder", dir: "/elsewhere" }));
    expect(placeRoot(FILE)).not.toBe(placeRoot(FOLDER));
  });
});

describe("favSeats", () => {
  it("lists every starred, un-archived row from anywhere, newest first, with its listing row", () => {
    const old = pulse(task({ key: "old", happened_at: 100 }), { starred: true });
    const fresh = pulse(task({ key: "fresh", happened_at: 900, project: "/elsewhere", target: "/elsewhere" }), {
      starred: true,
    });
    const archived = pulse(task({ key: "gone", status: "archived", happened_at: 950 }), { starred: true });
    const plain = pulse(task({ key: "plain", happened_at: 990 }));
    const listed = task({ key: "fresh" });
    const seats = favSeats([old, archived, plain, fresh], new Map([["fresh", listed]]));
    expect(seats.map((s) => s.pulse.key)).toEqual(["fresh", "old"]);
    expect(seats[0]!.row).toBe(listed);
    expect(seats[1]!.row).toBeNull();
  });

  it("orders ties by key so the foot does not reshuffle", () => {
    const b = pulse(task({ key: "b", happened_at: 5 }), { starred: true });
    const a = pulse(task({ key: "a", happened_at: 5 }), { starred: true });
    expect(favSeats([b, a], new Map()).map((s) => s.pulse.key)).toEqual(["a", "b"]);
  });

  // Owner, 2026-11-05: "sort order for fav tasks will be new favourites on top".
  it("the newest STAR stands first, whatever the chats' own activity", () => {
    const busy = pulse(task({ key: "busy", happened_at: 900 }), { starred: true, starred_at: 10 });
    const quiet = pulse(task({ key: "quiet", happened_at: 100 }), { starred: true, starred_at: 20 });
    expect(favSeats([busy, quiet], new Map()).map((s) => s.pulse.key)).toEqual(["quiet", "busy"]);
  });

  it("an older server with no stamp: activity order, as before", () => {
    const busy = pulse(task({ key: "busy", happened_at: 900 }), { starred: true });
    const quiet = pulse(task({ key: "quiet", happened_at: 100 }), { starred: true });
    expect(favSeats([quiet, busy], new Map()).map((s) => s.pulse.key)).toEqual(["busy", "quiet"]);
  });
});

// Owner, 2026-11-05: "blocked tasks will also be added on top of favourites
// … even a non-fav task if it is blocked … it is technically a temporary
// favourite without showing it to the user".
describe("favSeats: the blocked at the head", () => {
  it("every blocked, un-archived, UNSTARRED chat with a session stands first, newest activity first; then the starred", () => {
    const waiting = pulse(task({ key: "w", status: "needs_attention", happened_at: 100 }));
    const broke = pulse(task({ key: "b", status: "blocked", happened_at: 200 }));
    const starredBlocked = pulse(task({ key: "sb", status: "blocked", happened_at: 300 }), { starred: true, starred_at: 5 });
    const star = pulse(task({ key: "s", happened_at: 50 }), { starred: true, starred_at: 9 });
    const running = pulse(task({ key: "r", status: "in_progress", happened_at: 400 }));
    const archived = pulse(task({ key: "x", status: "archived", happened_at: 500 }));
    const doorless = pulse(task({ key: "d", status: "blocked", happened_at: 600, session_id: "" }));
    const seats = favSeats([waiting, broke, starredBlocked, star, running, archived, doorless], new Map());
    expect(seats.map((s) => s.pulse.key)).toEqual(["b", "w", "s", "sb"]);
    expect(seats.filter((s) => !s.pulse.starred).map((s) => s.pulse.key)).toEqual(["b", "w"]);
  });
  it("isBlockedChat / favLike: the Blocked lane's two statuses, or a star", () => {
    expect(isBlockedChat({ status: "blocked" })).toBe(true);
    expect(isBlockedChat({ status: "needs_attention" })).toBe(true);
    expect(isBlockedChat({ status: "in_progress" })).toBe(false);
    expect(favLike({ status: "done", starred: true })).toBe(true);
    expect(favLike({ status: "blocked" })).toBe(true);
    expect(favLike({ status: "done" })).toBe(false);
    expect(favLike(undefined)).toBe(false);
  });
  it("the list keeps a blocked chat too — it stands in both sections (2026-11-05)", () => {
    const rows = [
      pulse(task({ key: "a", happened_at: 300 })),
      pulse(task({ key: "blk", status: "blocked", happened_at: 200 })),
      pulse(task({ key: "b", happened_at: 100 })),
    ];
    expect(railRows(rows, new Map(), PLACE).map((s) => s.pulse.key)).toEqual(["blk", "a", "b"]);
  });
});

describe("holdOrder (the foot's bot order holds, 2026-11-09)", () => {
  const ids = (bs: { id: string }[]) => bs.map((b) => b.id);
  it("first order is the sort's; later sorts keep seats, append the new, drop the gone", () => {
    expect(ids(holdOrder([], [{ id: "a" }, { id: "b" }]))).toEqual(["a", "b"]);
    // A press moved b to the head of the sort: the foot does not follow.
    expect(ids(holdOrder(["a", "b"], [{ id: "b" }, { id: "a" }]))).toEqual(["a", "b"]);
    // c newly pinned (sorted first), a unpinned.
    expect(ids(holdOrder(["a", "b"], [{ id: "c" }, { id: "b" }]))).toEqual(["b", "c"]);
  });
  it("holdBotOrder: off drops the held order so the next on re-seeds; an empty list keeps it", () => {
    // Foot off (flag or Bots gate): nothing held, the sort passes through.
    expect(holdBotOrder(["a", "c"], [{ id: "c" }, { id: "a" }], false)).toEqual({
      held: [],
      out: [{ id: "c" }, { id: "a" }],
    });
    // Back on with the held order dropped: C and A seat in the sort's order, not A's old seat.
    const seeded = holdBotOrder([], [{ id: "c" }, { id: "a" }], true);
    expect(seeded.held).toEqual(["c", "a"]);
    // A press re-sorts a ahead: the seats hold.
    expect(ids(holdBotOrder(seeded.held, [{ id: "a" }, { id: "c" }], true).out)).toEqual(["c", "a"]);
    // An unpinned bot leaves the held order.
    expect(holdBotOrder(["c", "a"], [{ id: "a" }], true).held).toEqual(["a"]);
    // An empty publish is no answer about seats.
    expect(holdBotOrder(["c", "a"], [], true)).toEqual({ held: ["c", "a"], out: [] });
  });
});

describe("pinnedBots (owner, 2026-11-05)", () => {
  it("pinned bots: pinned and not hidden, in the pulse's order; an old pulse has none", () => {
    const bots = [
      { id: "a", pinned: true },
      { id: "h", pinned: true, hidden: true },
      { id: "u", pinned: false },
      { id: "old" },
    ];
    expect(pinnedBots(bots).map((b) => b.id)).toEqual(["a"]);
  });
  it("the rail's foot order (owner, 2026-11-08): the Bots page's order, top to bottom — waiting-unread, then your last message, then newest", () => {
    const bots = [
      { id: "old", pinned: true, status: "idle", created: 100 },
      { id: "spoke", pinned: true, status: "idle", created: 50, last_user_ts: 900 },
      { id: "wait", pinned: true, status: "waiting", seq: 3, seen_seq: 1, created: 10 },
      { id: "waitRead", pinned: true, status: "waiting", seq: 3, seen_seq: 3, created: 500 },
      { id: "un", pinned: false, status: "waiting" },
    ];
    // Page order: wait (waiting, unread), then by recency: waitRead 500, spoke 900 → spoke first.
    expect(pinnedBots(bots, { footOrder: true }).map((b) => b.id)).toEqual(["wait", "spoke", "waitRead", "old"]);
    // No flag: the pulse's order.
    expect(pinnedBots(bots).map((b) => b.id)).toEqual(["old", "spoke", "wait", "waitRead"]);
  });
  it("a pinned bot's ring opens its card, on every page, the Bots page too, unless there is no room (2026-11-05)", () => {
    // The Bots page is no exception any more (2026-11-06): the card there too.
    expect(botRingRoute({ noRoom: false })).toBe("card");
    expect(botRingRoute({ noRoom: true })).toBe("door");
  });
  it("the bot card's status words are the page's; idle says nothing (D1691)", () => {
    expect(botStatusWords("waiting")).toBe("waiting for you");
    expect(botStatusWords("running")).toBe("running");
    expect(botStatusWords("error")).toBe("error");
    expect(botStatusWords("idle")).toBe("");
    expect(botStatusWords("odd")).toBe("odd");
  });
});

describe("the list (the two sections are independent, 2026-11-05)", () => {
  const rows = [
    pulse(task({ key: "a", happened_at: 300 })),
    pulse(task({ key: "fav", happened_at: 200 }), { starred: true }),
    pulse(task({ key: "b", happened_at: 100 })),
  ];
  it("the list keeps every chat of the place — a starred one stands in both sections", () => {
    const seats = railRows(rows, new Map(), PLACE);
    expect(seats.map((s) => s.pulse.key)).toEqual(["a", "fav", "b"]);
    expect(favSeats(rows, new Map()).map((s) => s.pulse.key)).toEqual(["fav"]);
  });
  it("a node sorts the list — its chats first, the canvas's others after, marked off — never the favourites", () => {
    const NODE: RailPlace = { ...PLACE, file: "n.py" };
    const newer = pulse(task({ key: "o", target: `${DIR}/other.py`, happened_at: 300 }));
    const onNode = pulse(task({ key: "n", target: `${DIR}/n.py`, happened_at: 100 }));
    const starredElsewhere = pulse(task({ key: "fav2", target: `${DIR}/other.py`, happened_at: 200 }), { starred: true });
    const all = [newer, onNode, starredElsewhere];
    const seats = railRows(all, new Map(), NODE);
    expect(seats.map((s) => [s.pulse.key, !!s.off])).toEqual([
      ["n", false],
      ["o", true],
      ["fav2", true],
    ]);
    expect(railRows(all, new Map(), PLACE).every((s) => !s.off)).toBe(true);
    expect(favSeats(all, new Map()).map((s) => s.pulse.key)).toEqual(["fav2"]);
  });
});

describe("railRows on an open file (the folder's list, the file's first; 2026-11-16)", () => {
  const FOLDER = "/home/me/proj";
  const FILE = `${FOLDER}/a.py`;
  // The file's chat names its folder as its project, as the server stamps
  // every row: the folder's list is first level only (2026-11-25), and a
  // file chat is on it through its project.
  const onFile = pulse(task({ key: "f", target: FILE, project: FOLDER, happened_at: 100 }));
  const onFolder = pulse(task({ key: "d", target: FOLDER, project: FOLDER, happened_at: 300 }));
  const onOther = pulse(task({ key: "o", target: `${FOLDER}/sub/b.py`, project: FOLDER, happened_at: 200 }));
  const elsewhere = pulse(task({ key: "x", target: "/home/me/else/c.py", project: "/home/me/else", happened_at: 400 }));
  const all = [elsewhere, onFolder, onOther, onFile];
  it("the file's chats first, then the folder's and its other files', marked off — nothing from outside the folder", () => {
    const seats = railRows(all, new Map(), { kind: "file", file: FILE, dir: FOLDER });
    expect(seats.map((s) => [s.pulse.key, !!s.off])).toEqual([
      ["f", false],
      ["d", true],
      ["o", true],
    ]);
  });
  it("a chat of a project BELOW the folder is not on the file page's rail either (first level only, 2026-11-25)", () => {
    // The file page lists its FOLDER's rail, and that list is first level
    // only: a nested project's chat is on its own page's rail, not here,
    // not even faded.
    const nested = pulse(task({ key: "n", target: `${FOLDER}/sub/x.py`, project: `${FOLDER}/sub`, happened_at: 500 }));
    const seats = railRows([...all, nested], new Map(), { kind: "file", file: FILE, dir: FOLDER });
    expect(seats.map((s) => s.pulse.key)).toEqual(["f", "d", "o"]);
    expect(railRows([...all, nested], new Map(), { kind: "folder", dir: FOLDER }).map((s) => s.pulse.key)).not.toContain("n");
  });
  it("is the folder page's own list, re-sorted", () => {
    const folder = railRows(all, new Map(), { kind: "folder", dir: FOLDER }).map((s) => s.pulse.key);
    const file = railRows(all, new Map(), { kind: "file", file: FILE, dir: FOLDER }).map((s) => s.pulse.key);
    expect([...file].sort()).toEqual([...folder].sort());
  });
  it("a file with no chats of its own lists the folder's, all off", () => {
    const seats = railRows(all, new Map(), { kind: "file", file: `${FOLDER}/none.py`, dir: FOLDER });
    expect(seats.map((s) => [s.pulse.key, !!s.off])).toEqual([
      ["d", true],
      ["o", true],
      ["f", true],
    ]);
  });
  it("with no folder handed, the file's chats alone (a row's own place, the shell's cards)", () => {
    const seats = railRows(all, new Map(), { kind: "file", file: FILE });
    expect(seats.map((s) => [s.pulse.key, !!s.off])).toEqual([["f", false]]);
  });
  it("a folder that is not the file's still lists the file's chats, first", () => {
    const seats = railRows(all, new Map(), { kind: "file", file: FILE, dir: "/home/me/else" });
    expect(seats.map((s) => [s.pulse.key, !!s.off])).toEqual([
      ["f", false],
      ["x", true],
    ]);
  });
  it("the folder's drafts ride too, the file's own draft with the file's chats", () => {
    const mine = task({ key: "draft:1", kind: "draft", status: "upcoming", session_id: "", target: FILE, project: "", happened_at: 50 } as Partial<Task> & { key: string });
    const theirs = task({ key: "draft:2", kind: "draft", status: "upcoming", session_id: "", target: FOLDER, project: FOLDER, happened_at: 60 } as Partial<Task> & { key: string });
    const listing = new Map([
      [mine.key, mine],
      [theirs.key, theirs],
    ]);
    const seats = railRows([onFile, onFolder], listing, { kind: "file", file: FILE, dir: FOLDER, sessionless: true });
    expect(seats.filter((s) => !s.off).map((s) => s.pulse.key).sort()).toEqual(["draft:1", "f"]);
    expect(seats.filter((s) => s.off).map((s) => s.pulse.key).sort()).toEqual(["d", "draft:2"]);
  });
});

// D1682 (Akshil, 2026-12-14): the panel home on the active tab's target lists
// the rail's narrowing as two sections — the file's then its folder's, the
// node's then the canvas's; a folder or a whole canvas keeps one list.
describe("homeSplit / splitHome (the panel home's two sections)", () => {
  const APP = "/home/me/apps/weather";
  const fileAt = (target: string, key: string) => task({ key, target, project: APP });

  it("a file: its own chats, then its folder's (the one it was opened in, else its parent)", () => {
    const split = homeSplit({ kind: "file", file: `${APP}/app.py`, dir: APP })!;
    expect(split).toEqual({ narrow: { kind: "file", file: `${APP}/app.py`, dir: APP }, wide: APP, ours: "app.py", rest: "weather" });
    expect(homeSplit({ kind: "file", file: `${APP}/index.html` })?.wide).toBe(APP);
    const rows = [fileAt(`${APP}/app.py`, "a"), fileAt(`${APP}/index.html`, "b"), fileAt(APP, "c"), fileAt(`${APP}/app.py`, "d")];
    const cut = splitHome(rows, split);
    expect(cut.ours.map((t) => t.key)).toEqual(["a", "d"]);
    expect(cut.rest.map((t) => t.key)).toEqual(["b", "c"]);
  });

  it("a canvas with a node selected: the node's chats by name (stamped or by target), then the canvas's", () => {
    const place: RailPlace = { ...PLACE, file: "hex.py" };
    const split = homeSplit(place)!;
    expect(split).toEqual({ narrow: place, wide: DIR, ours: "hex", rest: DIR.slice(DIR.lastIndexOf("/") + 1) });
    const stamped = task({ key: "a", canvas: { env: "unstable", name: "demo", file: "hex.json" } } as Partial<Task> & { key: string });
    const byTarget = task({ key: "b", target: `${DIR}/hex.py` });
    const other = task({ key: "c", target: `${DIR}/grid.py` });
    const whole = task({ key: "d" });
    const cut = splitHome([stamped, other, byTarget, whole], split);
    expect(cut.ours.map((t) => t.key)).toEqual(["a", "b"]);
    expect(cut.rest.map((t) => t.key)).toEqual(["c", "d"]);
  });

  it("a file selected in a folder's listing: that file's chats, then the folder's", () => {
    const split = homeSplit({ kind: "folder", dir: APP, file: `${APP}/app.py` })!;
    expect(split).toEqual({ narrow: { kind: "file", file: `${APP}/app.py`, dir: APP }, wide: APP, ours: "app.py", rest: "weather" });
  });

  it("one list, as before: a folder, an app page, a canvas with no node or no clone yet", () => {
    expect(homeSplit({ kind: "folder", dir: APP })).toBeNull();
    expect(homeSplit({ kind: "folder", dir: APP, word: "App" })).toBeNull();
    expect(homeSplit(PLACE)).toBeNull();
    expect(homeSplit({ ...PLACE, dir: null, file: "hex.py" })).toBeNull();
  });
});

describe("railRows with a workspace's other tabs (SPEC §56 WS-27)", () => {
  const A = "/home/me/a";
  const B = "/home/me/b";
  const C = "/home/me/c";
  const NO_PLACE: RailPlace = { kind: "folder", dir: "\u0000" };
  const a1 = pulse(task({ key: "a1", target: A, project: A, happened_at: 100, last_active: 100 }));
  const a2 = pulse(task({ key: "a2", target: `${A}/x.py`, project: A, happened_at: 300, last_active: 300 }));
  const b1 = pulse(task({ key: "b1", target: B, project: B, happened_at: 200, last_active: 200 }));
  const b2 = pulse(task({ key: "b2", target: B, project: B, happened_at: 400, last_active: 400 }));
  const c1 = pulse(task({ key: "c1", target: C, project: C, happened_at: 500, last_active: 500 }));
  const far = pulse(task({ key: "far", target: "/elsewhere", project: "/elsewhere", happened_at: 900, last_active: 900 }));
  const all = [a1, a2, b1, b2, c1, far];
  const keysOff = (seats: ReturnType<typeof railRows>) => seats.map((s) => [s.pulse.key, !!s.off]);
  const folder = (dir: string): RailPlace => ({ kind: "folder", dir });
  /** One group in the List's order, each key with its `off`. */
  const group = (rows: TaskPulseTask[], off: boolean) => sortForList(rows as Task[], 1_000).map((t) => [t.key, off]);

  it("no others: exactly the rail of one page", () => {
    for (const place of [folder(A), { kind: "file", file: `${A}/x.py`, dir: A } as RailPlace, PLACE, { ...PLACE, file: "n.py" } as RailPlace]) {
      expect(railRows(all, new Map(), place, 1_000, [])).toEqual(railRows(all, new Map(), place, 1_000));
    }
  });
  it("the active tab's rows full strength, then every other tab's faded, ONE list in the List's order", () => {
    // Whatever order the tabs stand in (owner, 2026-11-30: "for 2nd section
    // all inactive tabs task, based on status and recency").
    for (const others of [[folder(B), folder(C)], [folder(C), folder(B)]]) {
      const seats = railRows(all, new Map(), folder(A), 1_000, others);
      expect(keysOff(seats)).toEqual([...group([a1, a2], false), ...group([b1, b2, c1], true)]);
      // Each other tab's seat names its own place for its card.
      expect(seats.find((s) => s.pulse.key === "b1")?.at).toEqual(folder(B));
      expect(seats.find((s) => s.pulse.key === "a1")?.at).toBeUndefined();
    }
  });
  it("the other tabs' rows rank by status across tabs, not tab by tab", () => {
    const busy = pulse(task({ key: "busy", target: C, project: C, status: "in_progress", happened_at: 10, last_active: 10 }));
    const rows = [a1, b1, b2, busy];
    const seats = railRows(rows, new Map(), folder(A), 1_000, [folder(B), folder(C)]);
    expect(keysOff(seats)).toEqual([["a1", false], ...group([b1, b2, busy], true)]);
    expect(seats.map((s) => s.pulse.key).indexOf("busy")).toBe(1);
  });
  it("placeLabel: the row's canvas, else its project folder, else its file's folder", () => {
    expect(placeLabel({ canvas: { env: "prod", name: "HLS_Data" } as TaskPulseTask["canvas"], project: A, target: A })).toBe("HLS_Data");
    expect(placeLabel({ canvas: null as unknown as TaskPulseTask["canvas"], project: "/home/me/a/", target: `${A}/x.py` })).toBe("a");
    expect(placeLabel({ canvas: null as unknown as TaskPulseTask["canvas"], project: "", target: `${B}/x.py` })).toBe("b");
    // A folder target with no project is its own name, not its parent's.
    expect(placeLabel({ canvas: null as unknown as TaskPulseTask["canvas"], project: "", target: `${B}/` })).toBe("b");
    expect(placeLabel({ canvas: null as unknown as TaskPulseTask["canvas"], project: "", target: `${B}/.env` })).toBe("b");
    expect(placeLabel({ canvas: null as unknown as TaskPulseTask["canvas"], project: "", target: "" })).toBe("");
  });
  it("a selected node: the node's rows, the canvas's rest, then the other tabs — one faded group", () => {
    const NODE: RailPlace = { ...PLACE, file: "n.py" };
    const onNode = pulse(task({ key: "n", target: `${DIR}/n.py`, happened_at: 100, last_active: 100 }));
    const rest = pulse(task({ key: "r", target: `${DIR}/other.py`, happened_at: 50, last_active: 50 }));
    const seats = railRows([b2, rest, onNode], new Map(), NODE, 1_000, [folder(B)]);
    expect(keysOff(seats)).toEqual([
      ["n", false],
      ["r", true],
      ["b2", true],
    ]);
  });
  it("an open file: the file's rows, its folder's rest, then the other tabs", () => {
    const seats = railRows(all, new Map(), { kind: "file", file: `${A}/x.py`, dir: A }, 1_000, [folder(B)]);
    expect(keysOff(seats)).toEqual([["a2", false], ["a1", true], ...group([b1, b2], true)]);
  });
  it("another tab on a file: its file's and its folder's rows, the folder's named as the folder", () => {
    const FILE_TAB: RailPlace = { kind: "file", file: `${A}/x.py`, dir: A };
    const seats = railRows(all, new Map(), folder(B), 1_000, [FILE_TAB]);
    expect(keysOff(seats)).toEqual([...group([b1, b2], false), ...group([a1, a2], true)]);
    expect(seats.find((s) => s.pulse.key === "a2")?.at).toEqual(FILE_TAB);
    expect(seats.find((s) => s.pulse.key === "a1")?.at).toEqual({ kind: "folder", dir: A, sessionless: undefined });
  });
  it("an active tab with no place: every other tab's rows, all faded", () => {
    const seats = railRows(all, new Map(), NO_PLACE, 1_000, [folder(A), folder(B)]);
    // ONE list in the List's order — and a settled row with no run in its
    // window is ordered by the time it prints (2026-12-07), not left in the
    // order it arrived.
    expect(keysOff(seats)).toEqual(group([a1, a2, b1, b2], true));
  });
  it("a task in two tabs' places is seated once, in the highest group it belongs to", () => {
    // `shared` is A's by its target and B's by its project.
    const shared = pulse(task({ key: "s", target: A, project: B, happened_at: 600, last_active: 600 }));
    const rows = [...all, shared];
    expect(railRows(rows, new Map(), folder(C), 1_000, [folder(A), folder(B)]).filter((s) => s.pulse.key === "s")).toHaveLength(1);
    const seats = railRows(rows, new Map(), folder(A), 1_000, [folder(B)]);
    expect(seats.filter((s) => s.pulse.key === "s").map((s) => !!s.off)).toEqual([false]);
    const twice = railRows(rows, new Map(), NO_PLACE, 1_000, [folder(B), folder(A)]);
    expect(twice.filter((s) => s.pulse.key === "s").map((s) => s.at)).toEqual([folder(B)]);
  });
  it("another tab's drafts ride its group when it admits them; archived rows never", () => {
    const draft = task({ key: "draft:b", kind: "draft", status: "upcoming", session_id: "", target: B, project: B, happened_at: 50 } as Partial<Task> & { key: string });
    const archived = pulse(task({ key: "gone", target: B, project: B, status: "archived", happened_at: 999, last_active: 999 }));
    const listing = new Map([[draft.key, draft]]);
    const rows = [a1, b1, archived];
    expect(railRows(rows, listing, folder(A), 1_000, [{ kind: "folder", dir: B, sessionless: true }]).map((s) => s.pulse.key)).toEqual(["a1", "draft:b", "b1"]);
    expect(railRows(rows, listing, folder(A), 1_000, [folder(B)]).map((s) => s.pulse.key)).toEqual(["a1", "b1"]);
  });
});

describe("capSections: three slots a section on a workspace rail (owner, 2026-11-30)", () => {
  const A = "/home/me/a";
  const B = "/home/me/b";
  const folder = (dir: string): RailPlace => ({ kind: "folder", dir });
  const mk = (n: number, dir: string, at = false) =>
    Array.from({ length: n }, (_, i) => ({
      pulse: pulse(task({ key: `${dir.slice(-1)}${i}`, target: dir, project: dir })),
      row: null,
      ...(at ? { off: true, at: folder(dir) } : {}),
    }));
  const shape = (items: ReturnType<typeof capSections>) =>
    items.map((x) => (x.kind === "seat" ? x.seat.pulse.key : `${x.section}+${x.hidden}`));

  it("0, 1, 2 and 3 tasks are drawn as they are", () => {
    for (const n of [0, 1, 2, 3]) expect(shape(capSections(mk(n, A)))).toEqual(mk(n, A).map((s) => s.pulse.key));
  });
  it("4 or more: the first two, then a count item for the rest", () => {
    expect(shape(capSections(mk(4, A)))).toEqual(["a0", "a1", "active+2"]);
    expect(shape(capSections(mk(12, A)))).toEqual(["a0", "a1", "active+10"]);
  });
  it("the count item carries the seats it hides, in the list's order (its list, 2026-12-07)", () => {
    const more = capSections([...mk(5, A), ...mk(4, B, true)]).filter((x) => x.kind === "more");
    expect(more.map((x) => (x.kind === "more" ? x.seats.map((s) => s.pulse.key) : []))).toEqual([
      ["a2", "a3", "a4"],
      ["b2", "b3"],
    ]);
  });
  it("each section is capped on its own, the active tab's first", () => {
    expect(shape(capSections([...mk(5, A), ...mk(3, B, true)]))).toEqual(["a0", "a1", "active+3", "b0", "b1", "b2"]);
    expect(shape(capSections([...mk(1, A), ...mk(7, B, true)]))).toEqual(["a0", "b0", "b1", "others+5"]);
    expect(shape(capSections(mk(4, B, true)))).toEqual(["b0", "b1", "others+2"]);
  });
  it("the slots follow the rail's height: five tasks and a count at most, the other tabs' give way first", () => {
    // Room for both at their fullest: six slots each.
    expect(sectionSlots(10, 10, 12)).toEqual({ active: 6, others: 6 });
    expect(sectionSlots(10, 10, 40)).toEqual({ active: 6, others: 6 });
    // Short of it: the other tabs' section shrinks first, down to three…
    expect(sectionSlots(10, 10, 10)).toEqual({ active: 6, others: 4 });
    expect(sectionSlots(10, 10, 9)).toEqual({ active: 6, others: 3 });
    // …then the active tab's, down to three; below that the list scrolls.
    expect(sectionSlots(10, 10, 7)).toEqual({ active: 4, others: 3 });
    expect(sectionSlots(10, 10, 6)).toEqual({ active: 3, others: 3 });
    expect(sectionSlots(10, 10, 0)).toEqual({ active: 3, others: 3 });
    // A section asks for no more slots than it has tasks.
    expect(sectionSlots(2, 10, 8)).toEqual({ active: 2, others: 6 });
    expect(sectionSlots(10, 1, 5)).toEqual({ active: 4, others: 1 });
    expect(sectionSlots(0, 0, 12)).toEqual({ active: 0, others: 0 });
  });
  it("a section with more tasks than its slots ends in the count item", () => {
    const seats = [...mk(8, A), ...mk(6, B, true)];
    expect(shape(capSections(seats, { active: 6, others: 6 }))).toEqual(["a0", "a1", "a2", "a3", "a4", "active+3", "b0", "b1", "b2", "b3", "b4", "b5"]);
    expect(shape(capSections(seats, { active: 6, others: 4 }))).toEqual(["a0", "a1", "a2", "a3", "a4", "active+3", "b0", "b1", "b2", "others+3"]);
  });
  it("slotsThatFit: 32px a slot, the hairline's 9px when the other tabs' section stands", () => {
    expect([0, 31, 32, 100, 384].map((px) => slotsThatFit(px, false))).toEqual([0, 0, 1, 3, 12]);
    expect([0, 40, 41, 392, 393].map((px) => slotsThatFit(px, true))).toEqual([0, 0, 1, 11, 12]);
  });
  it("the count's words: the exact number up to nine, then 9+ (D1690)", () => {
    expect([2, 3, 9, 10, 250].map(moreLabel)).toEqual(["2", "3", "9", "9+", "9+"]);
  });
  it("placeProject: a folder, a file's folder, a canvas's own folder", () => {
    expect(placeProject(folder("/home/me/a/"))).toBe(A);
    expect(placeProject({ kind: "file", file: `${A}/x.py`, dir: A })).toBe(A);
    expect(placeProject({ kind: "file", file: `${A}/x.py` } as RailPlace)).toBe(A);
    expect(placeProject({ ...PLACE, dir: B })).toBe(B);
    expect(placeProject({ ...PLACE, dir: null })).toBeNull();
    // A workspace tab with no place (Home) stands on no real folder.
    expect(placeProject(folder("\u0000"))).toBeNull();
    expect(sectionProjects([folder("\u0000")], [])).toEqual([]);
  });
  it("sectionProjects: each place's folder once; a place with none takes its seats' projects", () => {
    expect(sectionProjects([folder(A), { kind: "file", file: `${A}/x.py`, dir: A }, folder(B)], [])).toEqual([A, B]);
    const canvas: RailPlace = { ...PLACE, dir: null };
    const onCanvas = { pulse: pulse(task({ key: "c", project: "/home/me/canvas" })), row: null, off: true, at: canvas };
    const onB = { pulse: pulse(task({ key: "b", project: B, target: B })), row: null, off: true, at: folder(B) };
    expect(sectionProjects([canvas, folder(B)], [onCanvas, onB])).toEqual(["/home/me/canvas", B]);
    // The active place's seats carry no `at`: all of them are its own.
    expect(sectionProjects([canvas], [{ pulse: onCanvas.pulse, row: null }])).toEqual(["/home/me/canvas"]);
  });
});

describe("activeRing (one active ring per section)", () => {
  it("the open favourite wins over the section's last press", () => {
    expect(activeRing(["A", "B", "C"], ["B", "C"])).toBe("B");
  });
  it("no open favourite: the last press", () => {
    expect(activeRing(["A", "B", "C"], [null, "C"])).toBe("C");
  });
  it("a want that is not in the section is skipped", () => {
    expect(activeRing(["A", "B"], ["Z", undefined, "A"])).toBe("A");
    expect(activeRing(["A", "B"], ["Z", null])).toBeNull();
    expect(activeRing([], ["A"])).toBeNull();
  });
});

describe("activeRing with a pinned favourite", () => {
  it("a pinned key that is a favourite marks nothing in the list; the list's next want wins", () => {
    // The rail's card pinned over a favourite's hover (a press inside it):
    // the list asks for the pinned key first, but it is not one of the list's.
    const list = ["A", "B"];
    const favs = ["F", "G"];
    expect(activeRing(list, ["F", "B", null])).toBe("B");
    expect(activeRing(list, ["F", null, null])).toBeNull();
    // …and the favourites' section goes by its own wants (open card, then
    // its last press), never by the list's pin.
    expect(activeRing(favs, [null, "G"])).toBe("G");
  });
});

describe("ringMarks (what each ring wears, per section)", () => {
  const base: Omit<RingMarkInput, "key" | "foot"> = {
    peekKey: null,
    pinned: false,
    openFavKey: null,
  };
  /** Every ring of both sections, as ClaudeRail draws them. */
  function rail(o: {
    list: string[];
    favs: string[];
    lastList?: string;
    lastFav?: string;
    session?: string;
    peekKey?: string | null;
    pinned?: boolean;
    held?: boolean;
    openFavKey?: string | null;
  }) {
    const openFavKey = o.openFavKey ?? null;
    const ring = (key: string, foot: boolean) => ({
      key,
      foot,
      ...ringMarks({
        ...base,
        key,
        foot,
        peekKey: o.peekKey ?? null,
        pinned: !!o.pinned,
        openFavKey,
      }),
    });
    return [...o.list.map((k) => ring(k, false)), ...o.favs.map((k) => ring(k, true))];
  }
  const count = (rings: ReturnType<typeof rail>, foot: boolean, cls: string) =>
    rings.filter((r) => r.foot === foot && r.classes.includes(cls)).length;
  const marked = (rings: ReturnType<typeof rail>, foot: boolean) =>
    rings.filter((r) => r.foot === foot && r.classes.some((c) => c === "active" || c === "is-last" || c === "is-open"));

  it("only an open window marks a ring — no last press, no URL session (2026-11-09)", () => {
    const rings = rail({
      list: ["A", "B", "C"],
      favs: ["F", "G"],
      lastList: "B",
      session: "C",
      lastFav: "G",
      openFavKey: "F",
    });
    // The list: neither its last press nor the URL's session marks a ring.
    expect(marked(rings, false)).toEqual([]);
    // The favourites: the open card's ring, `is-open`, alone.
    expect(marked(rings, true).map((r) => r.key)).toEqual(["F"]);
    expect(count(rings, true, "is-open")).toBe(1);
    expect(count(rings, true, "is-last")).toBe(0);
  });

  it("no window open: no ring is marked", () => {
    const rings = rail({ list: ["A"], favs: ["F", "G"], lastFav: "G", lastList: "A", session: "A" });
    expect(marked(rings, true)).toEqual([]);
    expect(marked(rings, false)).toEqual([]);
  });

  it("the pinned list card's ring is marked while it stands", () => {
    const rings = rail({ list: ["A", "B"], favs: [], lastList: "B", peekKey: "A", pinned: true });
    const a = rings.find((r) => r.key === "A")!;
    expect(a.classes).toEqual(expect.arrayContaining(["peeked", "is-pinned"]));
    expect(rings.find((r) => r.key === "B")!.classes).not.toContain("is-last");
  });

  it("a favourite card open: no favourite ring opens a hover card; list rings do", () => {
    const rings = rail({ list: ["A"], favs: ["F", "G"], openFavKey: "F" });
    expect(rings.find((r) => r.key === "F")!.hovers).toBe(false);
    expect(rings.find((r) => r.key === "G")!.hovers).toBe(false);
    expect(rings.find((r) => r.key === "A")!.hovers).toBe(true);
  });

  it("no favourite card open: favourite rings hover like list rings", () => {
    const rings = rail({ list: ["A"], favs: ["F", "G"] });
    expect(rings.every((r) => r.hovers)).toBe(true);
  });

  it("the open favourite's chat in the LIST is a list ring like any other (the sections do not see each other, 2026-11-05)", () => {
    const rings = rail({ list: ["A", "S"], favs: ["F"], openFavKey: "S" });
    const s = rings.find((r) => r.key === "S")!;
    expect(s.hovers).toBe(true);
    expect(s.favRing).toBe(false);
    // It is not the foot's ring: no `is-open`, no `is-fav`.
    expect(s.classes).not.toContain("is-open");
    expect(s.classes).not.toContain("is-fav");
  });

  it("a favourite's ring never wears the list's pin; the list's pinned ring does", () => {
    const rings = rail({ list: ["A"], favs: ["F"], peekKey: "F", pinned: true, held: true });
    expect(rings.find((r) => r.key === "F")!.classes).toEqual(["is-fav"]);
    const listPinned = rail({ list: ["A"], favs: ["F"], peekKey: "A", pinned: true });
    expect(listPinned.find((r) => r.key === "A")!.classes).toContain("is-pinned");
  });

  it("a list card pinned, no favourite open: favourite rings hover in window B, untouched by the pin; list rings stay caption-only", () => {
    const rings = rail({ list: ["A", "B"], favs: ["F", "G"], peekKey: "A", pinned: true, held: true });
    const by = (k: string) => rings.find((r) => r.key === k)!;
    // A favourite's ring hovers (its own card) and keeps its caption's rule:
    // the list's pin is not its business.
    for (const k of ["F", "G"]) {
      expect(by(k).hovers).toBe(true);
      expect(by(k).titleOnly).toBe(false);
      expect(by(k).classes).not.toContain("is-pinned");
    }
    // Another list ring: "click only" — its hover is its caption.
    expect(by("B").titleOnly).toBe(true);
    // The pinned ring itself is no caption-only ring.
    expect(by("A").titleOnly).toBe(false);
  });

  it("window B's hover washes only the hovered favourite's ring (`favHoverKey`)", () => {
    const r = ringMarks({ ...base, key: "F", foot: true, favHoverKey: "F" });
    expect(r.classes).toContain("peeked");
    const other = ringMarks({ ...base, key: "G", foot: true, favHoverKey: "F" });
    expect(other.classes).not.toContain("peeked");
    // The list's peekKey never washes a favourite's ring.
    const viaList = ringMarks({ ...base, key: "F", foot: true, peekKey: "F" });
    expect(viaList.classes).not.toContain("peeked");
  });

  it("a list card pinned AND a favourite card open: favourite rings stay caption-only", () => {
    const rings = rail({ list: ["A"], favs: ["F", "G"], peekKey: "A", pinned: true, openFavKey: "F" });
    for (const k of ["F", "G"]) {
      const r = rings.find((x) => x.key === k)!;
      expect(r.hovers).toBe(false);
      expect(r.titleOnly).toBe(true);
    }
  });

});

describe("chipPlace / chipDoor (the where-chip's door)", () => {
  const OTHER = "/home/me/canvases/other";
  it("a row on the rail's place is read against it; one from elsewhere against its own", () => {
    const here = pulse(task({ key: "a", canvas: { env: "unstable", name: "demo", file: "hex.py" } }));
    expect(chipPlace(here, PLACE)).toBe(PLACE);
    const there = pulse(
      task({ key: "b", project: OTHER, target: `${OTHER}/map.py`, canvas: { env: "prod", name: "other", file: "map.py" } }),
    );
    expect(chipPlace(there, PLACE)).toEqual({ kind: "canvas", env: "prod", name: "other", dir: OTHER });
    const folder = pulse(task({ key: "c", canvas: null, project: "/apps/x", target: "/apps/x/main.py" }));
    expect(chipPlace(folder, PLACE)).toEqual({ kind: "folder", dir: "/apps/x", word: "Folder" });
  });

  it("a favourite from a canvas or project BELOW the rail's folder says its own place, not the way down", () => {
    // The folder's list is first level only (2026-11-25), so a row from below
    // is not the rail's: its card reads `demo › Canvas`, `pinlib` — never
    // `me › canvases/demo`.
    const HOME: RailPlace = { kind: "folder", dir: "/home/me" };
    const labels = (t: TaskPulseTask) => {
      const at = chipPlace(t, HOME);
      return placeTags(railScope(t, at), at, { pageRoot: placeRoot(HOME), here: false }).map((x) => x.label);
    };
    const canvas = pulse(task({ key: "a", project: DIR, target: DIR, canvas: { env: "unstable", name: "demo", file: "" } }));
    expect(onRail(canvas, HOME)).toBe(false);
    expect(labels(canvas)).toEqual(["demo", "Canvas"]);
    const proj = pulse(task({ key: "b", canvas: null, project: "/home/me/app/pinlib", target: "/home/me/app/pinlib" }));
    expect(onRail(proj, HOME)).toBe(false);
    expect(labels(proj)).toEqual(["pinlib"]);
  });

  it("a node on another canvas (or no canvas page) navigates to that canvas with the node selected", () => {
    const at: RailPlace = { kind: "canvas", env: "prod", name: "other", dir: OTHER };
    const door = chipDoor({ kind: "node", name: "map", file: "map.py" }, at, { env: "unstable", name: "demo", file: null })!;
    expect(door.select).toBeUndefined();
    expect(door.href).toBe("/canvases/prod/other?node=map&node_file=map.py&focus=node");
    expect(door.title).toBe("Open map on other");
    expect(chipDoor({ kind: "whole", word: "Canvas" }, at, null)!.href).toBe("/canvases/prod/other");
  });

  it("on this canvas's page the chip selects in place (the node, or the canvas as a whole)", () => {
    const here = { env: "unstable" as const, name: "demo", file: "hex.py" };
    const node = chipDoor({ kind: "node", name: "grid", file: "grid.py" }, PLACE, here)!;
    expect(node.select).toEqual({ udfName: "grid" });
    expect(node.href).toBe("/canvases/unstable/demo?node=grid&node_file=grid.py&focus=node");
    // The whole canvas while a node is selected: the press deselects.
    expect(chipDoor({ kind: "whole", word: "Canvas" }, PLACE, here)!.select).toEqual({ udfName: null });
  });

  it("a chip is a door (fill, link) only when its press does something; else null — plain text", () => {
    const app: RailPlace = { kind: "folder", dir: "/apps/x/", word: "App" };
    const page = placeRoot(app);
    const whole = { kind: "whole", word: "App" } as const;
    // Same folder: nowhere to go (a trailing slash is the same folder).
    expect(chipDoor(whole, app, null, page)).toBeNull();
    expect(chipDoor(whole, { kind: "folder", dir: "/apps/x" }, null, page)).toBeNull();
    // Another folder: a door.
    expect(chipDoor(whole, { kind: "folder", dir: "/apps/y" }, null, page)?.href).toBe("/explorer/view/apps/y");
    // A file under this folder: a door to its page — none on that very page.
    const sub = { kind: "file", name: "src/a.py", file: "/apps/x/src/a.py" } as const;
    expect(chipDoor(sub, app, null, page)?.href).toBe("/explorer/view/apps/x/src/a.py");
    expect(chipDoor(sub, app, null, "file:/apps/x/src/a.py")).toBeNull();
    // A file rail's own file: nowhere; another file: a door.
    const onFile: RailPlace = { kind: "file", file: "/apps/x/b.py" };
    expect(chipDoor({ kind: "whole", word: "File" }, onFile, null, placeRoot(onFile))).toBeNull();
    expect(chipDoor({ kind: "whole", word: "File" }, onFile, null, page)?.href).toBe("/explorer/view/apps/x/b.py");
    // This canvas, no node selected: the whole canvas goes nowhere…
    const here = { env: "unstable" as const, name: "demo", file: null };
    const canvas = { kind: "whole", word: "Canvas" } as const;
    expect(chipDoor(canvas, PLACE, here, placeRoot(PLACE))).toBeNull();
    // …and the same with no in-place select on that page.
    expect(chipDoor(canvas, PLACE, null, placeRoot(PLACE))).toBeNull();
    // A node on this canvas: selects it — unless it already is the selection.
    const hex = { kind: "node", name: "hex", file: "hex.py" } as const;
    expect(chipDoor(hex, PLACE, here, placeRoot(PLACE))?.select).toEqual({ udfName: "hex" });
    expect(chipDoor(hex, PLACE, { ...here, file: "hex.py" }, placeRoot(PLACE))).toBeNull();
    // Another canvas: a door, whole or node.
    const other: RailPlace = { kind: "canvas", env: "prod", name: "other", dir: OTHER };
    expect(chipDoor(canvas, other, here, placeRoot(PLACE))?.href).toBe("/canvases/prod/other");
    expect(chipDoor(hex, other, here, placeRoot(PLACE))?.select).toBeUndefined();
    // A folder chip seen from a canvas page: a door.
    expect(chipDoor(whole, app, here, placeRoot(PLACE))?.isDir).toBe(true);
  });

  it("chipPath: the plain chip's title is the full place, no verb", () => {
    const app: RailPlace = { kind: "folder", dir: "/apps/x/", word: "App" };
    expect(chipPath({ kind: "whole", word: "App" }, app)).toBe("/apps/x");
    expect(chipPath({ kind: "file", name: "src/a.py", file: "/apps/x/src/a.py" }, app)).toBe("/apps/x/src/a.py");
    expect(chipPath({ kind: "whole", word: "File" }, { kind: "file", file: "/apps/x/b.py" })).toBe("/apps/x/b.py");
    expect(chipPath({ kind: "whole", word: "Canvas" }, PLACE)).toBe("demo");
    expect(chipPath({ kind: "node", name: "hex", file: "hex.py" }, PLACE)).toBe("hex on demo");
  });

  it("chipLabel: a folder or a file by its own name, never the bare word; a page's own word stays", () => {
    const folder: RailPlace = { kind: "folder", dir: "/Users/me/Fused/app/insta-edit-pro/", word: "Folder" };
    expect(chipLabel({ kind: "whole", word: "Folder" }, folder)).toBe("insta-edit-pro");
    expect(chipLabel({ kind: "whole", word: "Folder" }, { kind: "folder", dir: "/x/y" })).toBe("y");
    expect(chipLabel({ kind: "file", name: "src/a.py", file: "/x/y/src/a.py" }, folder)).toBe("src/a.py");
    expect(chipLabel({ kind: "whole", word: "File" }, { kind: "file", file: "/x/y/notes.md" })).toBe("notes.md");
    expect(chipLabel({ kind: "whole", word: "App" }, { kind: "folder", dir: "/x/y", word: "App" })).toBe("App");
    expect(chipLabel({ kind: "whole", word: "Canvas" }, PLACE)).toBe("Canvas");
    expect(chipLabel({ kind: "node", name: "hex", file: "hex.py" }, PLACE)).toBe("hex");
    // …and the door under the name is the folder's page, its path the title.
    const door = chipDoor({ kind: "whole", word: "Folder" }, folder, null)!;
    expect(door.href).toBe("/explorer/view/Users/me/Fused/app/insta-edit-pro");
    expect(door.isDir).toBe(true);
    expect(door.title).toBe("Open /Users/me/Fused/app/insta-edit-pro");
  });

  it("a folder chip opens the explorer folder page; a file chip its file page", () => {
    const app: RailPlace = { kind: "folder", dir: "/apps/x/", word: "App" };
    const whole = chipDoor({ kind: "whole", word: "App" }, app, null)!;
    expect(whole.href).toBe("/explorer/view/apps/x");
    expect(whole.isDir).toBe(true);
    expect(whole.title).toBe("Open /apps/x");
    const file = chipDoor({ kind: "file", name: "src/a.py", file: "/apps/x/src/a.py" }, app, null)!;
    expect(file.href).toBe("/explorer/view/apps/x/src/a.py");
    expect(file.isDir).toBeUndefined();
    const onFile = chipDoor({ kind: "whole", word: "File" }, { kind: "file", file: "/apps/x/b.py" }, null)!;
    expect(onFile.href).toBe("/explorer/view/apps/x/b.py");
  });
});


describe("ringPress (a list ring's plain press)", () => {
  it("the card pins, pane open or shut (owner, 2026-11-08) — the pane is the Open door's alone", () => {
    expect(ringPress({ noRoom: false })).toBe("card");
  });
  it("no room for a card: the chat's door", () => {
    expect(ringPress({ noRoom: true })).toBe("door");
  });
});



describe("ringMarks beside the open pane (owner, 2026-11-08: the same ring as shut)", () => {
  const o = { peekKey: null, pinned: false, openFavKey: null };
  it("a list ring hovers (window A) and a favourite ring hovers (window B), whatever the pane shows", () => {
    const list = ringMarks({ ...o, key: "a", foot: false });
    expect(list.hovers).toBe(true);
    expect(list.titleOnly).toBe(false);
    expect(ringMarks({ ...o, key: "a", foot: true }).hovers).toBe(true);
  });
});

describe("ringMarks with another window A card pinned (`windowAHeld`; Bugbot on #2201)", () => {
  const o = { peekKey: null, pinned: false, openFavKey: null };
  it("a list ring says its title (no card comes on a hover); a favourite's ring still hovers (window B)", () => {
    const list = ringMarks({ ...o, key: "a", foot: false, windowAHeld: true });
    expect(list.titleOnly).toBe(true);
    expect(ringMarks({ ...o, key: "f", foot: true, windowAHeld: true }).titleOnly).toBe(false);
    expect(ringMarks({ ...o, key: "a", foot: false, windowAHeld: false }).titleOnly).toBe(false);
  });
});

describe("homeTask (a new chat's place, the panel home; 2026-12-07)", () => {
  const tagsOf = (target: string, workdir: string) => {
    const t = homeTask(target, workdir);
    return placeTags(railScope(t, ownPlace(t)), ownPlace(t), { pageRoot: null, here: false }).map((x) => x.label);
  };
  it("a folder is one tag; a file is folder › file", () => {
    expect(tagsOf("/u/Fused", "/u/Fused")).toEqual(["Fused"]);
    expect(tagsOf("/u/Fused/app/pin/index.html", "/u/Fused/app/pin")).toEqual(["pin", "index.html"]);
  });
  it("a canvas clone is canvas › Canvas, a node file in it canvas › node", () => {
    expect(tagsOf("/u/Fused/canvas/prod/user/alpha", "/u/Fused/canvas/prod/user/alpha")).toEqual(["alpha", "Canvas"]);
    expect(tagsOf("/u/Fused/canvas/prod/user/alpha/udf_1.py", "/u/Fused/canvas/prod/user/alpha")).toEqual(["alpha", "udf_1"]);
  });
  it("a nested path or a top-level non-node file in a clone is no canvas (tasks.py `_task_canvas`)", () => {
    const c = "/u/Fused/canvas/prod/user/alpha";
    expect(homeTask(c + "/data/x.py", c).canvas).toBeNull();
    expect(homeTask(c + "/canvas.toml", c).canvas).toBeNull();
    expect(homeTask(c + "/.sync", c).canvas).toBeNull();
    expect(homeTask(c + "/udf_1.py", c).canvas).toEqual({ env: "prod", name: "alpha", file: "udf_1.py" });
  });
});

describe("placeTags (the place as one or two tags, 2026-11-06)", () => {
  const canvas = { kind: "canvas" as const, env: "prod" as const, name: "HLS_Data", dir: "/c/HLS_Data" };
  const folder = { kind: "folder" as const, dir: "/a/app/" };
  it("canvas › Canvas: the canvas's page, then the fit ask — in place on its own canvas", () => {
    const away = placeTags({ kind: "whole", word: "Canvas" }, canvas, { pageRoot: "folder:/x", here: false, sessionId: "s1" });
    expect(away.map((t) => t.label)).toEqual(["HLS_Data", "Canvas"]);
    expect(away[0].door?.href).toBe("/canvases/prod/HLS_Data?session_id=s1&focus=view");
    expect(away[1].door?.href).toBe("/canvases/prod/HLS_Data?session_id=s1&focus=canvas");
    expect(away[1].door?.select).toBeUndefined();
    const own = placeTags({ kind: "whole", word: "Canvas" }, canvas, { pageRoot: "canvas:prod:HLS_Data", here: true });
    expect(own[0].door).toBeNull();
    expect(own[1].door?.select).toEqual({ udfName: null });
  });
  it("canvas › node: the node's chat on the canvas page, the select ask — in place on its own canvas", () => {
    const away = placeTags({ kind: "node", name: "hex", file: "hex.py" }, canvas, { pageRoot: null, here: false, sessionId: "s1" });
    expect(away[0].door?.href).toBe("/canvases/prod/HLS_Data?session_id=s1&focus=view");
    expect(away[1].label).toBe("hex");
    expect(away[1].door?.href).toBe("/canvases/prod/HLS_Data?node=hex&node_file=hex.py&session_id=s1&focus=node");
    const own = placeTags({ kind: "node", name: "hex", file: "hex.py" }, canvas, { pageRoot: "canvas:prod:HLS_Data", here: true });
    expect(own[0].door).toBeNull();
    expect(own[1].door?.select).toEqual({ udfName: "hex" });
  });
  it("folder › file, folder alone, file alone: the explorer's pages, plain where the page stands", () => {
    const ff = placeTags({ kind: "file", name: "index.html", file: "/a/app/index.html" }, folder, { pageRoot: "folder:/a/app", here: false });
    expect(ff.map((t) => t.label)).toEqual(["app", "index.html"]);
    expect(ff[0].door).toBeNull();
    expect(ff[1].door?.href).toBe("/explorer/view/a/app/index.html");
    const f = placeTags({ kind: "whole", word: "Folder" }, folder, { pageRoot: null, here: false });
    expect(f).toHaveLength(1);
    expect(f[0].door?.isDir).toBe(true);
    const file = placeTags({ kind: "whole", word: "File" }, { kind: "file", file: "/a/app/x.py" }, { pageRoot: "file:/a/app/x.py", here: false });
    expect(file).toHaveLength(1);
    expect(file[0].label).toBe("x.py");
    expect(file[0].door).toBeNull();
  });
  it("the where-tag names its file for the icon; the place and the Canvas tag name none (2026-11-16)", () => {
    const node = placeTags({ kind: "node", name: "hex", file: "hex.py" }, canvas, { pageRoot: null, here: false });
    expect(node.map((t) => t.file)).toEqual([undefined, "hex.py"]);
    const whole = placeTags({ kind: "whole", word: "Canvas" }, canvas, { pageRoot: null, here: false });
    expect(whole.map((t) => t.file)).toEqual([undefined, undefined]);
    const ff = placeTags({ kind: "file", name: "src/app.py", file: "/a/app/src/app.py" }, folder, { pageRoot: null, here: false });
    expect(ff[1].file).toBe("/a/app/src/app.py");
  });
  it("hasWhereTag: a canvas always, a folder only for a file under it, a file never (2026-11-16)", () => {
    expect(hasWhereTag({ kind: "whole", word: "Canvas" }, canvas)).toBe(true);
    expect(hasWhereTag({ kind: "node", name: "hex", file: "hex.py" }, canvas)).toBe(true);
    expect(hasWhereTag({ kind: "file", name: "index.html", file: "/a/app/index.html" }, folder)).toBe(true);
    expect(hasWhereTag({ kind: "whole", word: "Folder" }, folder)).toBe(false);
    expect(hasWhereTag({ kind: "whole", word: "File" }, { kind: "file", file: "/a/app/x.py" })).toBe(false);
  });
});


describe("queuedEditHref (a queued form row's door)", () => {
  /** A `pending:<entry>` row the New task form put in a busy folder's line:
   *  no session, one message waiting, `entry_origin: "page"`. */
  function queuedForm(entry: string, over: Partial<Task> = {}): Task {
    return task({
      key: `pending:${entry}`,
      session_id: "",
      status: "queued",
      entry_origin: "page",
      message_count: 1,
      messages: [{ message_id: "MSG-001", kind: "scheduled", body: "go", at: 1_000, ran_at: 0, state: "pending", entry_id: entry }],
      ...over,
    } as Partial<Task> & { key: string });
  }

  it("opens the Edit card on the waiting entry, as the pane's Recent list does", () => {
    expect(queuedEditHref(queuedForm("e1"), "queued")).toBe("/tasks?edit=e1");
  });

  it("answers for queued rows only, and only with the full row held", () => {
    // Upcoming keeps the rail's old answer (no ring); the pulse's status wins.
    expect(queuedEditHref(queuedForm("e1"), "upcoming")).toBeNull();
    expect(queuedEditHref(queuedForm("e1", { status: "upcoming" }), "queued")).toBe("/tasks?edit=e1");
    expect(queuedEditHref(null, "queued")).toBeNull();
    // A row with a session has its chat for a door (`taskHref`).
    expect(queuedEditHref(queuedForm("e1", { session_id: "s1" }), "queued")).toBeNull();
  });

  it("every queued row of the place gets a door, in the List's order", () => {
    const holder = task({ key: "h", status: "needs_attention", session_id: "s-h" });
    const formA = queuedForm("eA", { queue_position: 1 } as Partial<Task>);
    const formB = queuedForm("eB", { queue_position: 2 } as Partial<Task>);
    const chat = task({ key: "pending:eC", session_id: "", status: "queued", entry_origin: "chat", queue_position: 3 } as Partial<Task> & { key: string });
    const rows = [holder, chat, formB, formA];
    const listing = new Map(rows.map((r) => [r.key, r]));
    const seats = railRows(rows.map((r) => pulse(r)), listing, PLACE_ALL, 2_000);
    // The rail's order IS the List's (sortForList), queued rows included.
    expect(seats.map((s) => s.pulse.key)).toEqual(sortForList(rows, 2_000).map((r) => r.key));
    for (const s of seats.filter((x) => x.pulse.status === "queued" && x.row?.entry_origin !== "chat")) {
      expect(queuedEditHref(s.row, s.pulse.status)).toBe(`/tasks?edit=${s.pulse.key.slice("pending:".length)}`);
    }
  });
});

describe("dragging", () => {
  it("a pointer arriving with a button held is a drag passing through, not a hover", () => {
    expect(dragging({ buttons: 1 })).toBe(true); // a text selection, a resize
    expect(dragging({ buttons: 2 })).toBe(true);
    expect(dragging({ buttons: 0 })).toBe(false); // a plain hover
  });
});

// A place tag's tab door holds its card through the hop (Akshil, 2026-12-05).
describe("holdThroughTab", () => {
  it("spares that chat's card one hop and one blur, briefly", () => {
    holdThroughTab("k1", 1000);
    expect(heldThroughTab("k2", "hop", 1100)).toBe(false);
    expect(heldThroughTab(null, "hop", 1100)).toBe(false);
    expect(heldThroughTab("k1", "hop", 1100)).toBe(true);
    expect(heldThroughTab("k1", "hop", 1200)).toBe(false);
    expect(heldThroughTab("k1", "blur", 1200)).toBe(true);
    expect(heldThroughTab("k1", "blur", 1300)).toBe(false);
  });

  it("lets go after a short while", () => {
    holdThroughTab("k1", 1000);
    expect(heldThroughTab("k1", "blur", 2600)).toBe(false);
  });
});

describe("placeTabHref (a ring's ⌘-click tab)", () => {
  it("names the row's own place: canvas, else folder, else file, with no chat on it", () => {
    expect(placeTabHref({ canvas: { env: "prod", name: "HLS_Data", file: "" }, project: "/w/HLS_Data", target: "" })).toBe(
      canvasPagePathFor("prod", "HLS_Data", { focus: "canvas" }),
    );
    expect(placeTabHref({ project: "/w/proj/", target: "/w/proj" })).toBe(urlForFsPath("/w/proj"));
    expect(placeTabHref({ project: "", target: "/w/a.py" })).toBe(urlForFsPath("/w/a.py"));
  });
  it("narrows to the row's file in its folder, and to the canvas node, focused", () => {
    // An app's entry page: the app itself (D1595), not its folder listing.
    expect(placeTabHref({ project: "/w/app/pin", target: "/w/app/pin/index.html" })).toBe(urlForFsPath("/w/app/pin/index.html"));
    expect(placeTabHref({ project: "/w/proj/", target: "/w/proj/src/a.py" })).toBe(urlForFsPath("/w/proj/src/a.py"));
    // A file outside the folder is not the folder's: the folder.
    expect(placeTabHref({ project: "/w/proj", target: "/w/projX/a.py" })).toBe(urlForFsPath("/w/proj"));
    expect(placeTabHref({ canvas: { env: "unstable", name: "C", file: "udf_2.py" }, project: "/w/C", target: "" })).toBe(
      canvasPagePathFor("unstable", "C", { file: "udf_2.py", focus: "node" }),
    );
    // The canvas row's node from its target file, as the rail scopes it.
    expect(placeTabHref({ canvas: { env: "unstable", name: "C", file: "" }, project: "/w/C", target: "/w/C/udf_1.py" })).toBe(
      canvasPagePathFor("unstable", "C", { file: "udf_1.py", focus: "node" }),
    );
  });
  it("is null for a row with no place", () => {
    expect(placeTabHref({ project: "", target: "" })).toBeNull();
    expect(placeTabHref({ project: "/", target: "" })).toBeNull();
    expect(placeTabHref({ project: "/", target: "/a.py" })).toBe(urlForFsPath("/a.py"));
  });
});

describe("standsOn (D1689)", () => {
  const folder = { kind: "folder" as const, dir: "/u/Fused/GOES/", word: "Folder" };
  it("is the tab's own root", () => {
    expect(standsOn(folder, "folder:/u/Fused/GOES")).toBe(true);
    expect(standsOn({ kind: "canvas", env: "prod", name: "c", dir: null }, "canvas:prod:c")).toBe(true);
  });
  it("counts a file tab directly in the folder as the folder", () => {
    expect(standsOn(folder, "file:/u/Fused/GOES/index.html")).toBe(true);
    expect(standsOn(folder, "file:/u/Fused/GOES/sub/index.html")).toBe(false);
    expect(standsOn(folder, "file:/u/Fused/GOES2/index.html")).toBe(false);
  });
  it("is another place elsewhere, and with no page", () => {
    expect(standsOn(folder, "folder:/u/Fused/Research")).toBe(false);
    expect(standsOn(folder, null)).toBe(false);
    expect(standsOn({ kind: "file", file: "/u/a.md" }, "file:/u/a.md")).toBe(true);
  });
});

describe("railRingFailed (the ring's red off `failed`)", () => {
  const row = (status: Task["status"], failed = true) => ({ status, failed });

  it("paints a settled row whose newest run broke", () => {
    for (const status of ["blocked", "done", "archived"] as const) {
      expect(railRingFailed(row(status), status)).toBe(true);
    }
  });

  it("never paints a chat that is running again: `failed` is history, the status is now", () => {
    // The turn broke on an API error, then the session went on: the pulse
    // says in_progress while the row still carries the old run's `failed`.
    for (const status of ["in_progress", "queued", "needs_attention", "upcoming"] as const) {
      expect(railRingFailed(row(status), status)).toBe(false);
    }
  });

  it("waits for the listing when the pulse runs ahead of it", () => {
    // Pulse in_progress, listing still the old blocked row: not red.
    expect(railRingFailed(row("blocked"), "in_progress")).toBe(false);
    // Went on, then finished cleanly: pulse done, listing still the running
    // row with the old failure — no red flash before the listing re-reads.
    expect(railRingFailed(row("in_progress"), "done")).toBe(false);
  });

  it("is false with no listing row held, or a row that did not fail", () => {
    expect(railRingFailed(null, "blocked")).toBe(false);
    expect(railRingFailed(row("done", false), "done")).toBe(false);
  });
});

describe("switchToneOf (D1698)", () => {
  const folder = { kind: "folder" as const, dir: "/u/Fused/GOES", word: "Folder" };
  const clone = "/u/.fused/canvas/unstable/user/c";
  const canvas = { kind: "canvas" as const, env: "unstable" as const, name: "c", dir: clone };
  it("warns on another place, and says nothing on a page with none", () => {
    expect(switchToneOf(folder, "folder:/u/Fused/Research", "/u/Fused/GOES", "/u/Fused/Research")).toBe("place");
    expect(switchToneOf(folder, null, "/u/Fused/GOES", null)).toBe(null);
  });
  it("is quiet on another part of the same place", () => {
    // the whole canvas, another node, while the chat is a node's
    expect(switchToneOf(canvas, "canvas:unstable:c", `${clone}/udf_2.py`, clone)).toBe("where");
    expect(switchToneOf(canvas, "canvas:unstable:c", `${clone}/udf_2.py`, `${clone}/udf_1.py`)).toBe("where");
    // the folder's own chat on a file in it; a file's chat on its folder
    expect(switchToneOf(folder, "file:/u/Fused/GOES/index.html", "/u/Fused/GOES", "/u/Fused/GOES/index.html")).toBe("where");
    expect(switchToneOf(folder, "folder:/u/Fused/GOES", "/u/Fused/GOES/index.html", "/u/Fused/GOES")).toBe("where");
  });
  it("says nothing on the very thing the tab would start a task on, or for a new chat", () => {
    expect(switchToneOf(canvas, "canvas:unstable:c", `${clone}/udf_2.py`, `${clone}/udf_2.py`)).toBe(null);
    expect(switchToneOf(canvas, "canvas:unstable:c", `${clone}/`, clone)).toBe(null);
    // a node by name, whichever of its files; the whole by any path to it
    expect(switchToneOf(canvas, "canvas:unstable:c", `${clone}/widget.html`, `${clone}/widget.json`)).toBe(null);
    expect(switchToneOf(canvas, "canvas:unstable:c", "/real/canvas/unstable/user/c", clone)).toBe(null);
    expect(switchToneOf(folder, "folder:/u/Fused/GOES", null, "/u/Fused/GOES/index.html")).toBe(null);
  });
  it("reads the chat's node off the server's canvas stamp, not the target's spelling", () => {
    // a target reaching node udf_2 through a link named otherwise
    const alias = "/u/links/my_udf.py";
    expect(switchToneOf(canvas, "canvas:unstable:c", alias, `${clone}/udf_2.py`, "udf_2.py")).toBe(null);
    expect(switchToneOf(canvas, "canvas:unstable:c", alias, clone, "udf_2.py")).toBe("where");
    // the canvas's own chat through an alias: "" is the whole
    expect(switchToneOf(canvas, "canvas:unstable:c", "/u/links/c", clone, "")).toBe(null);
    expect(switchToneOf(canvas, "canvas:unstable:c", "/u/links/c", `${clone}/udf_1.py`, "")).toBe("where");
    // no stamp: the target's own spelling, as before
    expect(switchToneOf(canvas, "canvas:unstable:c", `${clone}/udf_2.py`, clone, null)).toBe("where");
  });
});

// CHATS ON WEB TABS (D1742, SPEC BT-16): a web chat's place is its profile
// folder, its where its domain file — named by the site key — and every door
// it has opens its tab (`/browser` on the last page, in its profile, attached).
describe("web chats", () => {
  const work = "/ws/browser/Work";
  const origin = `${work}/en.wikipedia.org.fusedsite`;
  const web = {
    profile: "bp_000000000002",
    profile_name: "Work",
    profile_colour: "green",
    site: "en.wikipedia.org",
    last_url: "https://search.yahoo.com/search?p=cats",
    sites: ["en.wikipedia.org", "search.yahoo.com"],
    provisional: false,
  };
  const t = { canvas: null, target: origin, project: work, session_id: "s-1", web };
  const tab = browserTabHref(web.last_url, web.profile, "s-1");

  function browserTabHref(url: string | null, profile: string, chat: string): string {
    return "/browser?" + (url ? "url=" + encodeURIComponent(url) + "&" : "") + `profile=${profile}&chat=${chat}`;
  }

  it("opens the chat's tab on its last page, in its profile, attached", () => {
    expect(webChatHref(t)).toBe(tab);
    expect(placeTabHref(t)).toBe(tab);
    // Blank last page: the tab opens blank, still attached.
    expect(webChatHref({ ...t, web: { ...web, last_url: "" } })).toBe(browserTabHref("https://www.google.com/", web.profile, "s-1") + "&start=1");
    // Not a web chat, or no session yet: no tab of its own.
    expect(webChatHref({ session_id: "s-1", web: null })).toBeNull();
    expect(webChatHref({ session_id: "", web })).toBeNull();
    expect(placeTabHref({ ...t, web: null })).toBe(urlForFsPath(origin));
  });

  it("names the site without its extension, and the profile by its folder", () => {
    const at = ownPlace(t);
    expect(at).toEqual({ kind: "folder", dir: work, word: "Folder" });
    const scope = railScope(t, at);
    expect(scope).toEqual({ kind: "file", name: "en.wikipedia.org", file: origin });
    const tags = placeTags(scope, at, { pageRoot: null, here: false, sessionId: "s-1", webHref: tab });
    expect(tags.map((x) => x.label)).toEqual(["Work", "en.wikipedia.org"]);
    expect(tags.map((x) => x.door?.href)).toEqual([tab, tab]);
    expect(tags.every((x) => x.door?.web)).toBe(true);
    expect(placeLabel(t)).toBe("Work / en.wikipedia.org");
  });

  it("on a tab of its profile the profile tag goes nowhere; the site still opens its tab", () => {
    const at = ownPlace(t);
    const tags = placeTags(railScope(t, at), at, { pageRoot: `folder:${work}`, here: false, sessionId: "s-1", webHref: tab });
    expect(tags[0]!.door).toBeNull();
    expect(tags[1]!.door?.href).toBe(tab);
    // Standing: any tab of the same profile (its place is the profile folder,
    // whichever site it is on).
    expect(standsOn(at, placeRoot({ kind: "folder", dir: work, file: `${work}/github.com.fusedsite` }))).toBe(true);
    expect(standsOn(at, placeRoot({ kind: "folder", dir: "/ws/browser/Personal" }))).toBe(false);
  });

  it("a web tab's panel home: this site's chats first, then the profile's", () => {
    const split = homeSplit({ kind: "folder", dir: work, file: origin })!;
    expect(split).toMatchObject({ wide: work, ours: "en.wikipedia.org", rest: "Work" });
    const other = { canvas: null, target: `${work}/github.com.fusedsite`, project: work };
    const folderChat = { canvas: null, target: work, project: work };
    const cut = splitHome([other, t, folderChat], split);
    expect(cut.ours).toEqual([t]);
    expect(cut.rest).toEqual([other, folderChat]);
  });

  it("a site file arriving as the place itself (at.file) never prints .fusedsite", () => {
    const at = { kind: "file" as const, file: origin, dir: work };
    const whole = railScope(t, at);
    expect(whole).toEqual({ kind: "whole", word: "File" });
    const tags = placeTags(whole, at, { pageRoot: null, here: false, sessionId: "s-1" });
    expect(tags.map((x) => x.label)).toEqual(["en.wikipedia.org"]);
    expect(tags[0]!.door?.title).toBe(`Open ${work}/en.wikipedia.org`);
    expect(chipLabel(whole, at)).toBe("en.wikipedia.org");
    expect(chipPath(whole, at)).toBe(`${work}/en.wikipedia.org`);
    expect(chipDoor(whole, at, null)?.title).toBe(`Open ${work}/en.wikipedia.org`);
    // A site file under a folder place: the where tag, its caption and door.
    const folder = { kind: "folder" as const, dir: work, word: "Folder" };
    const under = railScope(t, folder);
    expect(chipLabel(under, folder)).toBe("en.wikipedia.org");
    expect(chipPath(under, folder)).toBe(`${work}/en.wikipedia.org`);
    expect(chipDoor(under, folder, null)?.title).toBe(`Open ${work}/en.wikipedia.org`);
    const plain = placeTags(under, folder, { pageRoot: null, here: false, sessionId: "s-1" });
    expect(plain.map((x) => x.label)).toEqual(["Work", "en.wikipedia.org"]);
    expect(JSON.stringify(plain.map((x) => [x.label, x.door?.title]))).not.toContain(".fusedsite");
  });
});

describe("a browser tab's site is its own folder on the rail (D1816)", () => {
  const profile = "/ws/browser/Personal";
  const file = (site: string, dir = profile) => `${dir}/${site}.fusedsite`;
  const chat = (key: string, site: string | null, dir = profile, over: Partial<Task> = {}) =>
    pulse(task({ key, project: dir, target: site ? file(site, dir) : dir, ...over }));
  const tab = (site: string | null, sid: string | null = null, dir = profile): RailPlace => ({
    kind: "folder",
    dir,
    file: site && file(site, dir),
    web: { chat: sid },
  });
  const rows = [
    chat("reddit", "reddit.com"),
    chat("github", "github.com"),
    chat("search", "google.com"),
    chat("folder", null),
    chat("work", "reddit.com", "/ws/browser/Work"),
  ];
  const drawn = (place: RailPlace, others: RailPlace[] = []) =>
    railRows(rows, new Map(), { ...place, sessionless: true }, Date.now(), others).map((s) => [s.pulse.key, !!s.off]);

  it("lists its site's chats alone, the same host in another profile apart", () => {
    expect(drawn(tab("reddit.com")).sort()).toEqual([["folder", false], ["reddit", false]]);
    expect(drawn(tab("reddit.com", null, "/ws/browser/Work"))).toEqual([["work", false]]);
  });

  it("the attached chat stays, whichever site it started on", () => {
    expect(drawn(tab("reddit.com", "s-github")).map(([k]) => k).sort()).toEqual(["folder", "github", "reddit"]);
    expect(onRail(chat("github", "github.com", profile, { status: "archived" }), tab("reddit.com", "s-github"))).toBe(false);
  });

  it("a blank tab lists no site's chats", () => {
    expect(drawn(tab(null))).toEqual([["folder", false]]);
  });

  it("the tab on screen keeps what was made on it: drafts, waiting tasks and chats on the profile folder itself", () => {
    const draft = task({ key: "draft:1", kind: "draft", status: "upcoming", session_id: "", project: profile, target: profile } as Partial<Task> & { key: string });
    const queued = pulse(task({ key: "pending:1", status: "queued", session_id: "", project: profile, target: `${profile}/` }));
    const elsewhere = pulse(task({ key: "pending:2", status: "queued", session_id: "", project: "/me/code", target: "/me/code" }));
    const keys = (place: RailPlace, others: RailPlace[] = []) =>
      railRows([...rows, queued, elsewhere], new Map([["draft:1", draft]]), { ...place, sessionless: true }, Date.now(), others.map((o) => ({ ...o, sessionless: true })))
        .map((s) => s.pulse.key)
        .sort();
    expect(keys(tab("reddit.com"))).toEqual(["draft:1", "folder", "pending:1", "reddit"]);
    // Not an inactive tab's, and not another profile's.
    expect(keys({ kind: "folder", dir: "/elsewhere" }, [tab("reddit.com")])).toEqual(["reddit"]);
    expect(keys(tab("reddit.com", null, "/ws/browser/Work"))).toEqual(["work"]);
  });

  it("a web chat whose site file is gone stays off a site's rail", () => {
    const gone = chat("gone", null, profile, { web: { profile: "bp_1", site: "x.com" } as unknown as Task["web"] });
    expect(railRows([gone], new Map(), tab("reddit.com"))).toEqual([]);
  });

  it("an inactive browser tab adds its own site's chats, faded, and none twice", () => {
    expect(drawn(tab("reddit.com"), [tab("github.com"), tab("reddit.com", "s-search")])).toEqual([
      ["reddit", false],
      ["folder", false],
      ["github", true],
      ["search", true],
    ]);
    expect(drawn({ kind: "folder", dir: "/elsewhere" }, [tab("github.com")])).toEqual([["github", true]]);
  });

  it("an attached chat of another place names its own place, not the tab's", () => {
    const seats = railRows(rows, new Map(), { kind: "folder", dir: "/elsewhere" }, Date.now(), [tab("github.com", "s-work")]);
    expect(seats.find((s) => s.pulse.key === "work")?.at).toMatchObject({ kind: "folder", dir: "/ws/browser/Work" });
  });

  it("the profile folder's own page lists the whole profile", () => {
    expect(drawn({ kind: "folder", dir: profile }).map(([k]) => k).sort()).toEqual(["folder", "github", "reddit", "search"]);
  });

  it("two tabs on one site draw one group", () => {
    const one = drawn(tab("reddit.com"));
    expect(drawn(tab("reddit.com"), [tab("reddit.com")])).toEqual(one);
    expect(drawn({ kind: "folder", dir: "/elsewhere" }, [tab("github.com"), tab("github.com")])).toEqual([["github", true]]);
  });
});
