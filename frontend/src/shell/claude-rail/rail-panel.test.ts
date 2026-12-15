// The rail beside a workspace's panel (rail-panel.ts; SPEC §56 WS-21, WS-41).
import { describe, expect, test } from "bun:test";
import { setRailOnLeft } from "@platform/lib/rail-side";
import { doorLook, panelShowsTask, panelTakesDraft, railDrives, type RailPanel } from "./rail-panel";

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
  test("a workspace rail drives the open panel it was handed (WS-41)", () => {
    const p = panel();
    expect(railDrives(p)).toBe(p);
  });

  test("beside a closed panel it drives nothing: its clicks keep their cards (WS-41)", () => {
    expect(railDrives(panel({ open: false }))).toBeUndefined();
    // …whatever the panel shows: the chat it shows opens its card too.
    expect(railDrives(panel({ open: false, shows: { kind: "chat", sessionId: "s1", queued: null } }))).toBeUndefined();
  });

  test("a rail on the LEFT drives nothing, panel open or closed: popup first (D1615)", () => {
    setRailOnLeft(true);
    try {
      expect(railDrives(panel())).toBeUndefined();
      expect(railDrives(panel({ shows: { kind: "home" } }))).toBeUndefined();
      expect(railDrives(panel({ open: false }))).toBeUndefined();
    } finally {
      setRailOnLeft(false);
    }
    // …and back on the right it drives the open panel again.
    const p = panel();
    expect(railDrives(p)).toBe(p);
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

describe("panelTakesDraft (D1687)", () => {
  test("a New task draft with its record, not an old unsent chat, a chat or nothing", () => {
    expect(panelTakesDraft({ kind: "draft", draft_kind: "task", draft_id: "d1" })).toBe(true);
    // A server before the two kinds: every draft row is a task draft.
    expect(panelTakesDraft({ kind: "draft", draft_id: "d1" })).toBe(true);
    expect(panelTakesDraft({ kind: "draft", draft_kind: "task", draft_id: "" })).toBe(false);
    expect(panelTakesDraft({ kind: "draft", draft_kind: "chat", draft_id: "" })).toBe(false);
    expect(panelTakesDraft({ kind: "task", draft_id: "" })).toBe(false);
    expect(panelTakesDraft(null)).toBe(false);
  });
});
