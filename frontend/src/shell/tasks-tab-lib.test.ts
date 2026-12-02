// The Tasks page as a workspace tab, the pure half (tasks-tab-lib.ts; SPEC §56 WS-49).
import { describe, expect, test } from "bun:test";
import {
  dialogCannotOpen,
  isTasksDialogAnswer,
  isTasksUrl,
  parseTasksDialogRequest,
  tasksLinkOpen,
  tasksPageUrl,
  tasksSeedKey,
  tasksSeedOf,
} from "./tasks-tab-lib";

describe("the seeded page's address", () => {
  test("its own param, round-tripped; never the scope's `project`", () => {
    const url = tasksPageUrl({ seed: ["/Users/me/a b", "C:\\work"] });
    expect(url).toBe("/tasks?seed=%2FUsers%2Fme%2Fa+b&seed=C%3A%5Cwork");
    expect(tasksSeedOf(url.slice(url.indexOf("?")))).toEqual(["/Users/me/a b", "C:\\work"]);
    expect(tasksSeedOf("?project=%2Fa")).toEqual([]);
  });
  test("only absolute folders seed", () => {
    expect(tasksSeedOf("?seed=rel&seed=%2Fa")).toEqual(["/a"]);
    expect(tasksSeedKey("/tasks?seed=rel")).toBe("");
    expect(tasksSeedKey("/tasks?seed=%2Fa&seed=%2Fb#x")).toBe("/a\n/b");
  });
  test("peek rides with it; a bare page is /tasks", () => {
    expect(tasksPageUrl()).toBe("/tasks");
    expect(tasksPageUrl({ peek: "pending:e1" })).toBe("/tasks?peek=pending%3Ae1");
  });
  test("isTasksUrl is the path alone", () => {
    expect(isTasksUrl("/tasks")).toBe(true);
    expect(isTasksUrl("/tasks?peek=k#h")).toBe(true);
    expect(isTasksUrl("/tasksx")).toBe(false);
    expect(isTasksUrl("/bots/tasks")).toBe(false);
  });
});

describe("tasksLinkOpen — the page's deep links, as one opening", () => {
  test("no link: nothing spent", () => {
    expect(tasksLinkOpen("?view=board")).toEqual({ open: null, search: null });
    expect(tasksLinkOpen("")).toEqual({ open: null, search: null });
  });
  test("?new=1 with no key is the blank card, its way back and folder kept", () => {
    expect(tasksLinkOpen("?new=1&target=%2Fa&from=%2Fx&view=board")).toEqual({
      open: { kind: "new", at: null, from: "/x", target: "/a" },
      search: "?view=board",
    });
  });
  test("?new=1&draft=<key> is a chat record", () => {
    expect(tasksLinkOpen("?new=1&draft=s1&target=%2Fa&from=%2Fx")).toEqual({
      open: { kind: "chat", key: "s1", from: "/x", at: "/a" },
      search: "",
    });
  });
  test("?draft=<id> alone is a task draft, `hop` read", () => {
    expect(tasksLinkOpen("?draft=d1&hop=1&from=%2Fx&peek=k")).toEqual({
      open: { kind: "draftLink", id: "d1", from: "/x", hop: true },
      search: "?peek=k",
    });
    expect(tasksLinkOpen("?draft=d1").open).toEqual({ kind: "draftLink", id: "d1", from: "", hop: false });
  });
  test("?edit= travels alone and outranks the others", () => {
    expect(tasksLinkOpen("?edit=e1&view=list")).toEqual({ open: { kind: "edit", entry: "e1" }, search: "?view=list" });
    expect(tasksLinkOpen("?new=1&edit=e1").open).toEqual({ kind: "edit", entry: "e1" });
    expect(tasksLinkOpen("?draft=d1&edit=e1")).toEqual({ open: { kind: "edit", entry: "e1" }, search: "" });
  });
});

describe("parseTasksDialogRequest — what the host takes from a tab", () => {
  test("every opening of the form round-trips", () => {
    const opens = [
      { kind: "new", at: null },
      { kind: "new", at: 1_700_000_000_000, folder: "/a" },
      { kind: "new", at: null, from: "/x", target: "/a" },
      { kind: "edit", entry: "e1" },
      { kind: "draft", id: "d1", form: { title: "t", nested: { a: 1 } } },
      { kind: "draft", id: "d1", form: null },
      { kind: "draftLink", id: "d1", from: "", hop: true },
      { kind: "chat", key: "s1", from: "/x", at: "/a" },
    ];
    for (const open of opens) {
      const req = { kind: "form", open, planning: false, scope: null };
      expect(parseTasksDialogRequest(req)).toEqual(req as never);
    }
    expect(parseTasksDialogRequest({ kind: "form", open: { kind: "new", at: null }, planning: true, scope: { project: "/a", entry: null } })).toEqual({
      kind: "form",
      open: { kind: "new", at: null },
      planning: true,
      scope: { project: "/a", entry: null },
    });
  });
  test("the erase and the question", () => {
    expect(parseTasksDialogRequest({ kind: "erase", task: { key: "k", task_id: "TASK-1", extra: 1 } })).toEqual({
      kind: "erase",
      task: { key: "k", task_id: "TASK-1" },
    });
    const q = { kind: "confirm", title: "Archive task", message: "Archive 1 task?", confirmLabel: "Archive", danger: true };
    expect(parseTasksDialogRequest(q)).toEqual(q as never);
  });
  test("a copy: nothing of the asking realm is held", () => {
    const form = { title: "t" };
    const out = parseTasksDialogRequest({ kind: "form", open: { kind: "draft", id: "d", form }, planning: false, scope: null });
    expect(out?.kind === "form" && out.open.kind === "draft" ? out.open.form : null).not.toBe(form);
  });
  test("junk is refused (the tab then draws its own)", () => {
    for (const raw of [
      null,
      "form",
      { kind: "nope" },
      { kind: "form", open: { kind: "new", at: "soon" }, planning: false, scope: null },
      { kind: "form", open: { kind: "edit", entry: "" }, planning: false, scope: null },
      { kind: "form", open: { kind: "new", at: null } },
      { kind: "form", open: { kind: "new", at: null }, planning: false, scope: { project: "" } },
      { kind: "erase", task: { key: "k" } },
      { kind: "confirm", title: "t", message: 1, confirmLabel: "x", danger: false },
    ]) {
      expect(parseTasksDialogRequest(raw)).toBeNull();
    }
  });
  test("a function riding along is dropped by the copy, never carried", () => {
    const got = parseTasksDialogRequest({ kind: "form", open: { kind: "new", at: null, fn: () => 1 }, planning: false, scope: null, x: () => 1 });
    expect(got).toEqual({ kind: "form", open: { kind: "new", at: null }, planning: false, scope: null });
  });
  test("answers", () => {
    for (const a of ["changed", "confirmed", "done", "closed", "left"]) expect(isTasksDialogAnswer(a)).toBe(true);
    expect(isTasksDialogAnswer("yes")).toBe(false);
  });
});

describe("dialogCannotOpen — the host's form gives up only on a schedule that never loaded", () => {
  test("never loaded and failed: the form cannot stand", () => {
    expect(dialogCannotOpen({ loadError: "boom", loaded: false })).toBe(true);
  });
  test("a later failed poll leaves an open form up", () => {
    expect(dialogCannotOpen({ loadError: "boom", loaded: true })).toBe(false);
  });
  test("no error: nothing to give up on", () => {
    expect(dialogCannotOpen({ loadError: null, loaded: false })).toBe(false);
  });
});
