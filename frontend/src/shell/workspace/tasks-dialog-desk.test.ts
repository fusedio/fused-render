// The host's desk for the Tasks page's dialogs (tasks-dialog-desk.ts; SPEC §56 WS-49).
import { describe, expect, test } from "bun:test";
import { TasksDialogDesk } from "./tasks-dialog-desk";

const FORM = { kind: "form", open: { kind: "new", at: null }, planning: false, scope: null };
const ASK = { kind: "confirm", title: "Archive task", message: "Archive 1 task?", confirmLabel: "Archive", danger: true };
const ERASE = { kind: "erase", task: { key: "k", task_id: "TASK-1" } };

describe("TasksDialogDesk", () => {
  test("a request is taken with a fresh id; junk or a stranger's is refused", () => {
    const desk = new TasksDialogDesk<string>("d");
    expect(desk.ask("tab1", "doc1", { kind: "nope" }, true)).toEqual({ id: null, told: [] });
    expect(desk.ask("evil", "doc", FORM, false)).toEqual({ id: null, told: [] });
    expect(desk.current).toBeNull();
    const { id } = desk.ask("tab1", "doc1", FORM, true);
    expect(id).toBe("d1");
    expect(desk.current?.req.kind).toBe("form");
  });

  test("each id is answered once: 'changed' keeps it up, any other answer ends it", () => {
    const desk = new TasksDialogDesk<string>("d");
    const { id } = desk.ask("tab1", "doc1", FORM, true);
    expect(desk.answer(id!, "changed")).toEqual([{ win: "tab1", id: id!, answer: "changed", focus: false }]);
    expect(desk.current).not.toBeNull();
    expect(desk.answer(id!, "closed")).toEqual([{ win: "tab1", id: id!, answer: "closed", focus: true }]);
    expect(desk.current).toBeNull();
    expect(desk.answer(id!, "closed")).toEqual([]);
    expect(desk.answer("d99", "confirmed")).toEqual([]);
  });

  test("a new request replaces the one up, whose tab hears 'closed'", () => {
    const desk = new TasksDialogDesk<string>("d");
    const a = desk.ask("tab1", "doc1", FORM, true).id!;
    const b = desk.ask("tab2", "doc2", ASK, true);
    expect(b.told).toEqual([{ win: "tab1", id: a, answer: "closed", focus: false }]);
    expect(desk.answer(a, "closed")).toEqual([]);
    expect(desk.current?.id).toBe(b.id!);
  });

  test("the tab lets its own request go; nobody else's", () => {
    const desk = new TasksDialogDesk<string>("d");
    const id = desk.ask("tab1", "doc1", ASK, true).id!;
    expect(desk.close("tab2", id)).toBe(false);
    expect(desk.close("tab1", "d0")).toBe(false);
    expect(desk.close("tab1", id)).toBe(true);
    expect(desk.current).toBeNull();
  });

  test("a question whose asking page is gone goes with it; the form stays", () => {
    const desk = new TasksDialogDesk<string>("d");
    desk.ask("tab1", "doc1", ASK, true);
    // Its frame loaded the same document again (no change): it stays.
    expect(desk.drop("tab1", "doc1")).toBe(false);
    expect(desk.drop("tab2")).toBe(false);
    // Another document in the frame: it goes.
    expect(desk.drop("tab1", "doc2")).toBe(true);
    expect(desk.current).toBeNull();
    // The tab closed (no document at all): an erase goes too.
    desk.ask("tab1", "doc1", ERASE, true);
    expect(desk.drop("tab1")).toBe(true);
    // The form outlives its tab's page: the reader's words are in it.
    desk.ask("tab1", "doc1", FORM, true);
    expect(desk.drop("tab1")).toBe(false);
    expect(desk.drop("tab1", "doc2")).toBe(false);
    expect(desk.current?.req.kind).toBe("form");
  });

  test("a hop the form makes ends it as 'left', with no focus back to the tab", () => {
    const desk = new TasksDialogDesk<string>("d");
    expect(desk.leave()).toEqual([]);
    desk.ask("tab1", "doc1", ASK, true);
    expect(desk.leave()).toEqual([]);
    expect(desk.current?.req.kind).toBe("confirm");
    desk.answer(desk.current!.id, "closed");
    const id = desk.ask("tab1", "doc1", FORM, true).id!;
    expect(desk.leave()).toEqual([{ win: "tab1", id, answer: "left", focus: false }]);
    expect(desk.current).toBeNull();
    // …and the form's own close after the hop finds nothing to answer.
    expect(desk.answer(id, "closed")).toEqual([]);
  });
});
