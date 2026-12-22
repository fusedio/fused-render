// THE QUESTION CARDS OVER A BROWSER TAB'S PAGE, THE PURE PART (SPEC §58
// BT-34, D1791): which cards are open, which have folded away, which are
// gone, and the words each state says.
//
// A card is open while the chat works on it, then for FOLD_MS after its last
// change (kept open while the pointer is on the stack); at most MAX_OPEN are
// open (fewer on a short slot) and the oldest folds first. A folded card
// counts in the stack's small handle; hovering the stack shows the newest
// again. "Nothing in your files" and "skipped" cards fade after FADE_MS and
// are gone (not folded). A dismissed card is gone for this page.
import type { CallCard } from "@platform/lib/browser-native";

/** An answered (or failed) card folds this long after its last change. */
export const FOLD_MS = 40_000;
/** "Nothing in your files on this" / a skipped question, then gone. */
export const FADE_MS = 6_000;
export const MAX_OPEN = 2;
/** Below this slot height only one card is open at a time. */
export const SHORT_SLOT_PX = 420;
export const CARD_W = 300;

export const IN_FLIGHT = new Set(["asking", "answering", "waiting"]);
const FADES = new Set(["none", "skipped"]);

/** When each card's CURRENT state was first seen here, `${id}:${state}` →
 *  ms; the component keeps it, `noteSeen` fills it. */
export type SeenAt = Map<string, number>;

export function seenKey(c: CallCard): string {
  return `${c.id}:${c.state}`;
}

/** Record the first sight of each card's state (a new state restarts its clock). */
export function noteSeen(seen: SeenAt, cards: readonly CallCard[], now: number): SeenAt {
  const next = new Map(seen);
  for (const c of cards) if (!next.has(seenKey(c))) next.set(seenKey(c), now);
  // Forget keys of cards that are gone, so the map stays small.
  const live = new Set(cards.map(seenKey));
  for (const k of Array.from(next.keys())) if (!live.has(k)) next.delete(k);
  return next;
}

export interface CardsView {
  /** Open cards, newest first. */
  open: CallCard[];
  /** How many have folded away (the handle's number). */
  folded: number;
  /** When the next fold or fade is due (ms), or null. */
  nextAt: number | null;
}

/** The stack's picture now (module comment). */
export function cardsView(
  cards: readonly CallCard[],
  s: { now: number; seen: SeenAt; hovered: boolean; dismissed: ReadonlySet<string>; slotHeight: number },
): CardsView {
  const max = s.slotHeight > 0 && s.slotHeight < SHORT_SLOT_PX ? 1 : MAX_OPEN;
  const live: CallCard[] = [];
  let nextAt: number | null = null;
  const due = (t: number) => {
    if (t > s.now && (nextAt === null || t < nextAt)) nextAt = t;
  };
  const timeFolded = new Set<string>();
  for (const c of cards) {
    if (s.dismissed.has(c.id)) continue;
    const since = s.seen.get(seenKey(c)) ?? s.now;
    if (FADES.has(c.state)) {
      if (s.now - since >= FADE_MS) continue;
      due(since + FADE_MS);
    } else if (!IN_FLIGHT.has(c.state)) {
      if (s.now - since >= FOLD_MS) timeFolded.add(c.id);
      else due(since + FOLD_MS);
    }
    live.push(c);
  }
  const newestFirst = live.slice().reverse();
  const eligible = newestFirst.filter((c) => s.hovered || !timeFolded.has(c.id));
  const open = eligible.slice(0, max);
  return { open, folded: live.length - open.length, nextAt };
}

/** The card's title line: "<Name> asked". */
export function askedLine(c: CallCard): string {
  return `${c.who || "Someone"} asked`;
}

/** What the card says under the question, by state. */
export function stateLine(c: CallCard): string {
  switch (c.state) {
    case "asking":
      return "Looking in your files…";
    case "answering":
      return "Claude is answering…";
    case "waiting":
      return "Waiting for your OK in the chat";
    case "none":
      return "Nothing in your files on this";
    case "skipped":
      return c.note ? `Skipped · ${c.note}` : "Skipped";
    case "failed":
      return c.note || "No answer yet; see the chat";
    default:
      return "";
  }
}

/** The answer as plain lines (markdown marks dropped, at most 6 lines). */
export function answerLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) =>
      l
        .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "")
        .replace(/\*\*|__|`/g, "")
        .trim(),
    )
    .filter(Boolean)
    .slice(0, 6);
}

/** The stack's anchor from the slot's rect: its top-right corner. */
export function cardsAnchor(slot: { left: number; top: number; width: number; height: number }, viewportWidth: number): { top: number; right: number; width: number } {
  return {
    top: Math.round(slot.top + 12),
    right: Math.max(0, Math.round(viewportWidth - (slot.left + slot.width) + 12)),
    width: Math.max(200, Math.min(CARD_W, Math.round(slot.width - 24))),
  };
}
