import { describe, expect, test } from "bun:test";

import { createMemoryParamsStore } from "../params/store";
import { chatNotesKey, createChatNotesKeep } from "./chat-notes";
import { parseAnnotations, serializeAnnotations } from "./store";
import type { Annotation } from "./types";

const note = (id: string, sent?: 1): Annotation => ({ id, content: id, createdAt: 1, page: "/a", ...(sent ? { sent } : {}) });

describe("a chat's page notes stay with it", () => {
  test("leaving keeps the unsent notes and the next chat starts with none and no round", () => {
    const params = createMemoryParamsStore({
      session_id: "s-a",
      annotations: serializeAnnotations([note("n1")]),
      annmode: "1",
    });
    const keep = createChatNotesKeep();
    keep.leave(chatNotesKey("s-a"), [note("n1"), note("n0", 1)], params);
    expect(params.get("annotations")).toBeUndefined();
    expect(params.get("annmode")).toBeUndefined();
    expect(keep.held()).toEqual(["s:s-a"]);
    // Chat B has none of A's.
    params.set({ session_id: "s-b" });
    keep.enter(chatNotesKey("s-b"), params);
    expect(params.get("annotations")).toBeUndefined();
  });

  test("coming back to the chat gives it its own notes — the unsent ones only", () => {
    const params = createMemoryParamsStore();
    const keep = createChatNotesKeep();
    keep.leave(chatNotesKey("s-a"), [note("n1"), note("n0", 1)], params);
    keep.enter(chatNotesKey("s-a"), params);
    expect(parseAnnotations(params.get("annotations")).map((n) => n.id)).toEqual(["n1"]);
    // Given back once: they are the store's again.
    expect(keep.held()).toEqual([]);
  });

  test("a store that already carries the chat's notes keeps its own", () => {
    const own = serializeAnnotations([note("mine")]);
    const params = createMemoryParamsStore();
    const keep = createChatNotesKeep();
    keep.leave(chatNotesKey("s-a"), [note("n1")], params);
    params.set({ annotations: own });
    keep.enter(chatNotesKey("s-a"), params);
    expect(params.get("annotations")).toBe(own);
  });

  test("leaving with nothing unsent forgets what was kept", () => {
    const params = createMemoryParamsStore();
    const keep = createChatNotesKeep();
    keep.leave("home", [note("n1")], params);
    keep.leave("home", [], params);
    expect(keep.held()).toEqual([]);
  });

  test("a send settled after its chat was left settles in that chat's kept notes", () => {
    const params = createMemoryParamsStore();
    const keep = createChatNotesKeep();
    keep.leave(chatNotesKey("s-a"), [note("n1"), note("n2")], params);
    // Accepted: those notes are spent, the rest stay.
    keep.settle(chatNotesKey("s-a"), [note("n1")], true);
    keep.enter(chatNotesKey("s-a"), params);
    expect(parseAnnotations(params.get("annotations")).map((n) => n.id)).toEqual(["n2"]);
    // Failed: back on that chat unsent, once, and on no other.
    params.set({ annotations: null });
    keep.leave(chatNotesKey("s-a"), [], params);
    keep.settle(chatNotesKey("s-a"), [note("n3", 1)], false);
    keep.settle(chatNotesKey("s-a"), [note("n3", 1)], false);
    keep.enter(chatNotesKey("s-b"), params);
    expect(params.get("annotations")).toBeUndefined();
    keep.enter(chatNotesKey("s-a"), params);
    expect(parseAnnotations(params.get("annotations")).map((n) => [n.id, n.sent ?? 0])).toEqual([["n3", 0]]);
  });

  test("a chat is its session, else its queued entry, else the home", () => {
    expect(chatNotesKey("s1", "q1")).toBe("s:s1");
    expect(chatNotesKey("", "q1")).toBe("q:q1");
    expect(chatNotesKey("")).toBe("home");
  });
});
