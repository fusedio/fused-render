import { describe, expect, test } from "bun:test";
import type { CallQuestion, CallQState } from "@apps/claude/ui/call-questions-lib";
import { dismissKey } from "@apps/claude/ui/call-questions-lib";
import { cardsAnchor, cardsView, FADE_MS, FOLD_MS, noteSeen, seenKey, type SeenAt } from "./call-cards-lib";

const q = (id: string, state: CallQState, over: Partial<CallQuestion> = {}): CallQuestion => ({
  id,
  who: "Sina",
  question: "When is launch?",
  t: 0,
  state,
  chips: state === "pending" ? [] : [{ kind: "prompt", label: "Look up the launch", prompt: "Look up the launch" }],
  chip: -1,
  answer: state === "answered" ? "Friday (plan.md)" : "",
  note: "",
  ...over,
});

const T0 = 1_000_000;
const view = (qs: CallQuestion[], seen: SeenAt, now: number, extra: Partial<{ hovered: boolean; dismissed: Set<string>; slotHeight: number }> = {}) =>
  cardsView(qs, { now, seen, hovered: false, dismissed: new Set(), slotHeight: 800, ...extra });

describe("question cards over the page (D1791, D1793)", () => {
  test("a new state (or a new answer) restarts its clock; gone ones are forgotten", () => {
    let seen = noteSeen(new Map(), [q("a", "looking")], T0);
    seen = noteSeen(seen, [q("a", "answered")], T0 + 5000);
    expect(seen.get(seenKey(q("a", "answered")))).toBe(T0 + 5000);
    expect(seen.has(seenKey(q("a", "looking")))).toBe(false);
  });

  test("at most two open, newest first; the oldest folds into the handle", () => {
    const qs = [q("a", "answered"), q("b", "looking"), q("c", "pending")];
    const v = view(qs, noteSeen(new Map(), qs, T0), T0);
    expect(v.open.map((c) => c.id)).toEqual(["c", "b"]);
    expect(v.folded.map((c) => c.id)).toEqual(["a"]);
  });

  test("a short slot keeps one open", () => {
    const qs = [q("a", "answered"), q("b", "pending")];
    expect(view(qs, noteSeen(new Map(), qs, T0), T0, { slotHeight: 300 }).open.map((c) => c.id)).toEqual(["b"]);
  });

  test("an answer folds after 40 s unless hovered; a lookup going never folds by time", () => {
    const qs = [q("a", "answered"), q("b", "slow")];
    const seen = noteSeen(new Map(), qs, T0);
    expect(view(qs, seen, T0 + 1000).nextAt).toBe(T0 + FOLD_MS);
    const late = view(qs, seen, T0 + FOLD_MS + 1);
    expect(late.open.map((c) => c.id)).toEqual(["b"]);
    expect(late.folded.map((c) => c.id)).toEqual(["a"]);
    expect(view(qs, seen, T0 + FOLD_MS + 1, { hovered: true }).open.map((c) => c.id)).toEqual(["b", "a"]);
  });

  test("nothing in your files fades and is gone (not folded); dismissed is gone", () => {
    const qs = [q("a", "none"), q("b", "ready")];
    const seen = noteSeen(new Map(), qs, T0);
    expect(view(qs, seen, T0 + 1000).open.length).toBe(2);
    const later = view(qs, seen, T0 + FADE_MS);
    expect(later.open.map((c) => c.id)).toEqual(["b"]);
    expect(later.folded).toEqual([]);
    expect(view(qs, seen, T0, { dismissed: new Set([dismissKey(qs[1])]) }).open.map((c) => c.id)).toEqual(["a"]);
  });

  test("the stack sits at the slot's top-right corner, 300 px at most", () => {
    expect(cardsAnchor({ left: 100, top: 50, width: 900, height: 600 }, 1100)).toEqual({ top: 62, right: 112, width: 300 });
    expect(cardsAnchor({ left: 0, top: 0, width: 150, height: 600 }, 150).width).toBe(200);
  });
});
