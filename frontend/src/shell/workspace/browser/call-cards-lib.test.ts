import { describe, expect, test } from "bun:test";
import type { CallCard } from "@platform/lib/browser-native";
import { answerLines, cardsAnchor, cardsView, FADE_MS, FOLD_MS, noteSeen, seenKey, stateLine, type SeenAt } from "./call-cards-lib";

const card = (id: string, state: CallCard["state"], over: Partial<CallCard> = {}): CallCard => ({
  id,
  who: "Sina",
  question: "When is launch?",
  state,
  answer: state === "answered" ? "Friday (plan.md)" : "",
  note: "",
  chat: "s1",
  at: 0,
  ...over,
});

const T0 = 1_000_000;
const view = (cards: CallCard[], seen: SeenAt, now: number, extra: Partial<{ hovered: boolean; dismissed: Set<string>; slotHeight: number }> = {}) =>
  cardsView(cards, { now, seen, hovered: false, dismissed: new Set(), slotHeight: 800, ...extra });

describe("question cards (D1791)", () => {
  test("a new state restarts its clock; gone cards are forgotten", () => {
    let seen = noteSeen(new Map(), [card("a", "asking")], T0);
    seen = noteSeen(seen, [card("a", "answered")], T0 + 5000);
    expect(seen.get(seenKey(card("a", "answered")))).toBe(T0 + 5000);
    expect(seen.has("a:asking")).toBe(false);
  });

  test("at most two open, newest first; the oldest folds into the handle", () => {
    const cards = [card("a", "answered"), card("b", "answering"), card("c", "asking")];
    const v = view(cards, noteSeen(new Map(), cards, T0), T0);
    expect(v.open.map((c) => c.id)).toEqual(["c", "b"]);
    expect(v.folded).toBe(1);
  });

  test("a short slot keeps one open", () => {
    const cards = [card("a", "answered"), card("b", "asking")];
    expect(view(cards, noteSeen(new Map(), cards, T0), T0, { slotHeight: 300 }).open.map((c) => c.id)).toEqual(["b"]);
  });

  test("an answer folds after 40 s unless hovered; in-flight never folds by time", () => {
    const cards = [card("a", "answered"), card("b", "waiting")];
    const seen = noteSeen(new Map(), cards, T0);
    const early = view(cards, seen, T0 + 1000);
    expect(early.nextAt).toBe(T0 + FOLD_MS);
    const late = view(cards, seen, T0 + FOLD_MS + 1);
    expect(late.open.map((c) => c.id)).toEqual(["b"]);
    expect(late.folded).toBe(1);
    expect(view(cards, seen, T0 + FOLD_MS + 1, { hovered: true }).open.map((c) => c.id)).toEqual(["b", "a"]);
  });

  test("nothing in your files fades and is gone (not folded)", () => {
    const cards = [card("a", "none")];
    const seen = noteSeen(new Map(), cards, T0);
    expect(view(cards, seen, T0 + 1000).open.length).toBe(1);
    const gone = view(cards, seen, T0 + FADE_MS);
    expect(gone.open.length).toBe(0);
    expect(gone.folded).toBe(0);
  });

  test("a dismissed card is gone", () => {
    const cards = [card("a", "answered")];
    expect(view(cards, noteSeen(new Map(), cards, T0), T0, { dismissed: new Set(["a"]) }).open).toEqual([]);
  });

  test("words per state", () => {
    expect(stateLine(card("a", "asking"))).toBe("Looking in your files…");
    expect(stateLine(card("a", "none"))).toBe("Nothing in your files on this");
    expect(stateLine(card("a", "waiting"))).toBe("Waiting for your OK in the chat");
    expect(stateLine(card("a", "skipped", { note: "The chat was busy" }))).toBe("Skipped · The chat was busy");
    expect(stateLine(card("a", "failed"))).toBe("No answer yet; see the chat");
  });

  test("answer lines drop list marks and emphasis, at most 6", () => {
    expect(answerLines("- **Friday**\n\n2. from `plan.md`\n" + "x\n".repeat(10))).toEqual(["Friday", "from plan.md", "x", "x", "x", "x"]);
  });

  test("anchored top-right of the slot, narrower on a narrow slot", () => {
    expect(cardsAnchor({ left: 0, top: 40, width: 1000, height: 600 }, 1000)).toEqual({ top: 52, right: 12, width: 300 });
    expect(cardsAnchor({ left: 0, top: 40, width: 260, height: 600 }, 1000).width).toBe(236);
  });
});
