// An open task is never unread (exception 1 of the Workspace scope): the pure
// half. Which tasks are "open and visible" right now, and which of them still
// carry unread messages that should be marked as they arrive.
import { describe, expect, test } from "bun:test";
import type { TaskPulseTask } from "@platform/lib/api";
import {
  autoReadKeys,
  chatOnScreen,
  holdOpenTask,
  newsMark,
  openTaskKeys,
  readCardHeldTasks,
  readHeldOpenTasks,
  type SeenMarks,
} from "@shell/task-open-read";

function task(over: Partial<TaskPulseTask> = {}): TaskPulseTask {
  return {
    key: "s1",
    status: "done",
    unread: 0,
    last_active: 0,
    happened_at: 0,
    project: "/proj",
    task_id: "T001",
    title: "t",
    target: "/proj",
    session_id: "s1",
    ...over,
  } as TaskPulseTask;
}

describe("openTaskKeys", () => {
  const rows = [task(), task({ key: "s2", session_id: "s2" })];

  test("the peeked task is open while the document is visible", () => {
    expect(openTaskKeys(rows, { peekedKey: "s2", search: "", visible: true })).toEqual(["s2"]);
  });

  test("a hidden window has no open task", () => {
    expect(openTaskKeys(rows, { peekedKey: "s2", search: "", visible: false })).toEqual([]);
  });

  test("a page on a file's Claude mode names its task by session_id in the URL", () => {
    expect(
      openTaskKeys(rows, { peekedKey: null, search: "?_mode=claude&session_id=s1", visible: true }),
    ).toEqual(["s1"]);
  });

  test("a session_id left on any other URL is no chat on screen", () => {
    // An old link's (the pane era kept it beside `_side`), a canvas a task's
    // door opened, a page on another mode.
    for (const search of ["?session_id=s1", "?_side=claude&session_id=s1", "?_side=off&session_id=s1", "?_mode=git&session_id=s1"]) {
      expect(openTaskKeys(rows, { peekedKey: null, search, visible: true })).toEqual([]);
    }
  });

  test("a task with no session never matches an empty session_id param", () => {
    const bare = [task({ key: "pending:x", session_id: "" })];
    expect(openTaskKeys(bare, { peekedKey: null, search: "?_mode=claude&session_id=", visible: true })).toEqual([]);
  });

  test("nothing open, nothing returned", () => {
    expect(openTaskKeys(rows, { peekedKey: null, search: "", visible: true })).toEqual([]);
  });

  test("a chat a card holds open is open — while the window is visible", () => {
    expect(openTaskKeys(rows, { peekedKey: null, search: "", visible: true, held: ["s1"] })).toEqual(["s1"]);
    expect(openTaskKeys(rows, { peekedKey: null, search: "", visible: false, held: ["s1"] })).toEqual([]);
  });
});

describe("holdOpenTask", () => {
  test("two holders of one key let go independently; a release runs once", () => {
    const a = holdOpenTask("k");
    const b = holdOpenTask("k");
    expect(readHeldOpenTasks()).toEqual(["k"]);
    a();
    a();
    expect(readHeldOpenTasks()).toEqual(["k"]);
    b();
    expect(readHeldOpenTasks()).toEqual([]);
  });
});

describe("who holds a chat open (D1648)", () => {
  test("the right panel's hold reads the task, and is no card's", () => {
    const pane = holdOpenTask("p");
    expect(readHeldOpenTasks()).toContain("p");
    expect(readCardHeldTasks()).not.toContain("p");
    pane();
    expect(readHeldOpenTasks()).not.toContain("p");
  });

  test("a card's hold is both, and ends with the card while the panel still shows the chat", () => {
    const pane = holdOpenTask("p");
    const card = holdOpenTask("p", "card");
    expect(readCardHeldTasks()).toContain("p");
    card();
    expect(readCardHeldTasks()).not.toContain("p");
    expect(readHeldOpenTasks()).toContain("p");
    pane();
    expect(readHeldOpenTasks()).not.toContain("p");
  });

  test("two cards on one key let go one at a time", () => {
    const a = holdOpenTask("c", "card");
    const b = holdOpenTask("c", "card");
    a();
    a();
    expect(readCardHeldTasks()).toContain("c");
    b();
    expect(readCardHeldTasks()).not.toContain("c");
  });
});

// THE UNREAD RULE (D1693): a task turns read when its chat is opened on
// screen, or when something new happens while it is shown — never because it
// closed, or merely stayed open. So "Mark as unread" on a chat on screen holds
// until the next open or the next news, in this tab and in any other.
describe("autoReadKeys (the unread rule)", () => {
  const row = (over: Partial<TaskPulseTask> = {}) => task({ unread: 1, happened_count: 2, ...over } as Partial<TaskPulseTask>);

  test("an unread chat that opens with the reader here is read", () => {
    const seen: SeenMarks = new Map();
    expect(autoReadKeys([row()], ["s1"], true, seen)).toEqual(["s1"]);
  });

  test("a read chat that opens asks nothing", () => {
    expect(autoReadKeys([row({ unread: 0 })], ["s1"], true, new Map())).toEqual([]);
  });

  test("Mark as unread on a chat that stays open holds", () => {
    const seen: SeenMarks = new Map();
    expect(autoReadKeys([row({ unread: 0 })], ["s1"], true, seen)).toEqual([]);
    // The hand mark: unread again, nothing new happened.
    for (let poll = 0; poll < 3; poll++) expect(autoReadKeys([row()], ["s1"], true, seen)).toEqual([]);
  });

  test("…until something new happens in it", () => {
    const seen: SeenMarks = new Map();
    autoReadKeys([row({ unread: 0 })], ["s1"], true, seen);
    expect(autoReadKeys([row()], ["s1"], true, seen)).toEqual([]);
    expect(autoReadKeys([row({ unread: 2, happened_count: 3 } as Partial<TaskPulseTask>)], ["s1"], true, seen)).toEqual(["s1"]);
  });

  test("closing reads nothing; the next open after the mark reads it", () => {
    const seen: SeenMarks = new Map();
    autoReadKeys([row({ unread: 0 })], ["s1"], true, seen);
    expect(autoReadKeys([row()], ["s1"], true, seen)).toEqual([]);
    // Closed (by its ring, ×, Esc, an outside press): nothing is asked.
    expect(autoReadKeys([row()], [], true, seen)).toEqual([]);
    expect(autoReadKeys([row()], [], true, seen)).toEqual([]);
    // Opened again.
    expect(autoReadKeys([row()], ["s1"], true, seen)).toEqual(["s1"]);
  });

  test("away, nothing is read; back, only what is new or newly opened is", () => {
    const seen: SeenMarks = new Map();
    autoReadKeys([row({ unread: 0 })], ["s1"], true, seen);
    // Marked unread (here or in another tab) while the reader is away…
    expect(autoReadKeys([row()], ["s1"], false, seen)).toEqual([]);
    // …and their return to the chat that stayed open opens nothing.
    expect(autoReadKeys([row()], ["s1"], true, seen)).toEqual([]);
    // News that landed while away is read on return.
    expect(autoReadKeys([row({ happened_count: 4 } as Partial<TaskPulseTask>)], ["s1"], false, seen)).toEqual([]);
    expect(autoReadKeys([row({ happened_count: 4 } as Partial<TaskPulseTask>)], ["s1"], true, seen)).toEqual(["s1"]);
  });

  test("a chat opened while the reader is away is read on their return", () => {
    const seen: SeenMarks = new Map();
    expect(autoReadKeys([row()], ["s1"], false, seen)).toEqual([]);
    expect(autoReadKeys([row()], ["s1"], true, seen)).toEqual(["s1"]);
  });

  test("two tabs agree: a mark made elsewhere holds in a tab that shows the chat", () => {
    // Tab B has had the chat open and read; tab A marks it unread. B's next
    // polls see the same counter, so B leaves the mark alone.
    const tabB: SeenMarks = new Map();
    autoReadKeys([row({ unread: 0 })], ["s1"], true, tabB);
    expect(autoReadKeys([row()], ["s1"], true, tabB)).toEqual([]);
  });

  test("only shown chats are touched", () => {
    const rows = [row(), row({ key: "s2", session_id: "s2" })];
    expect(autoReadKeys(rows, ["s2"], true, new Map())).toEqual(["s2"]);
  });

  test("the news mark falls back to the message count and last happening on an older server", () => {
    const old = task({ unread: 1, happened_at: 10, message_count: 2 } as Partial<TaskPulseTask>);
    expect(newsMark(old)).toBe("2:10");
    expect(newsMark(row())).toBe("n2");
  });
});

describe("chatOnScreen", () => {
  test("a chat held open by a card or the panel is on screen; let go, it is not", () => {
    expect(chatOnScreen("x")).toBe(false);
    const release = holdOpenTask("x", "card");
    expect(chatOnScreen("x")).toBe(true);
    release();
    expect(chatOnScreen("x")).toBe(false);
  });
});
