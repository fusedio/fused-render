// The rail beside a workspace's panel (rail-panel.ts; SPEC §56 WS-21, WS-41).
import { describe, expect, test } from "bun:test";
import { doorLook, panelShowsTask, railDrives, drawsBotsDoor, drawsShowPanel, drawsTasksDoor, type RailPanel } from "./rail-panel";

const panel = (over: Partial<RailPanel> = {}): RailPanel => ({
  shows: { kind: "none" },
  open: true,
  openChat: () => true,
  openMode: () => {},
  openHome: () => {},
  hide: () => {},
  ...over,
});

describe("railDrives — the panel a rail's clicks drive", () => {
  test("a page's rail drives nothing", () => {
    expect(railDrives(undefined)).toBeUndefined();
  });

  test("a workspace rail drives the open panel it was handed (WS-41)", () => {
    const p = panel();
    expect(railDrives(p)).toBe(p);
  });

  test("beside a closed panel it drives nothing: its clicks keep their cards (WS-41)", () => {
    expect(railDrives(panel({ open: false }))).toBeUndefined();
    // …whatever the panel shows: the chat it shows opens its card too.
    expect(railDrives(panel({ open: false, shows: { kind: "chat", sessionId: "s1", queued: null } }))).toBeUndefined();
  });
});

describe("doorLook — a door's open look beside the panel", () => {
  const held = " is-open is-pinned";

  test("no panel: the card's own look, and nothing while it is down", () => {
    expect(doorLook({ driven: false, shown: false, card: "" })).toBe("");
    expect(doorLook({ driven: false, shown: false, card: " is-open" })).toBe(" is-open");
    expect(doorLook({ driven: false, shown: false, card: held })).toBe(held);
  });

  test("driven: the door of the panel's view is open, whatever its card does", () => {
    expect(doorLook({ driven: true, shown: true, card: "" })).toBe(" is-open");
    expect(doorLook({ driven: true, shown: true, card: held })).toBe(" is-open");
    expect(doorLook({ driven: true, shown: false, card: held })).toBe(held);
    expect(doorLook({ driven: true, shown: false, card: "" })).toBe("");
  });

  test("clicks keep their cards: the card's look first, the panel's view while it is down", () => {
    expect(doorLook({ driven: false, shown: true, card: "" })).toBe(" is-open");
    // A held card over the view the panel shows keeps its pin mark.
    expect(doorLook({ driven: false, shown: true, card: held })).toBe(held);
    expect(doorLook({ driven: false, shown: true, card: " is-open" })).toBe(" is-open");
  });
});

describe("panelShowsTask", () => {
  test("a chat by its session, a queued one by its pending key", () => {
    expect(panelShowsTask({ kind: "chat", sessionId: "s1", queued: null }, { key: "k", session_id: "s1" })).toBe(true);
    expect(panelShowsTask({ kind: "chat", sessionId: "s1", queued: null }, { key: "k", session_id: "s2" })).toBe(false);
    expect(panelShowsTask({ kind: "chat", sessionId: null, queued: "q9" }, { key: "pending:q9", session_id: "" })).toBe(true);
    expect(panelShowsTask({ kind: "mode", mode: "code" }, { key: "k", session_id: "s1" })).toBe(false);
  });
});

describe("drawsTasksDoor — no Tasks door beside a workspace's panel at all (owner, 2026-12-03)", () => {
  test("a page's rail always has it", () => {
    expect(drawsTasksDoor(undefined)).toBe(true);
  });
  test("beside the panel, open or closed, there is none: Tasks is an icon on the left", () => {
    expect(drawsTasksDoor(panel({ open: false }))).toBe(false);
    expect(drawsTasksDoor(panel())).toBe(false);
    expect(drawsTasksDoor(panel({ shows: { kind: "chat", sessionId: "s1", queued: null } }))).toBe(false);
  });
});

describe("drawsShowPanel — the panel button stands in the Tasks door's seat, a toggle that never leaves it", () => {
  test("a page's rail has none: no panel to show", () => {
    expect(drawsShowPanel(undefined)).toBe(false);
  });
  test("beside the panel it stands, closed AND open (owner, 2026-12-03: \"it shouldn't go away\")", () => {
    expect(drawsShowPanel(panel({ open: false }))).toBe(true);
    expect(drawsShowPanel(panel())).toBe(true);
  });
});

describe("drawsBotsDoor — no Bots door beside a workspace's panel at all (WS-50)", () => {
  test("a page's rail has it (where Bots are offered: the rail's own gate)", () => {
    expect(drawsBotsDoor(undefined)).toBe(true);
  });
  test("beside the panel, open or closed, there is none: Bots is a tab on the left", () => {
    expect(drawsBotsDoor(panel())).toBe(false);
    expect(drawsBotsDoor(panel({ open: false }))).toBe(false);
  });
});
