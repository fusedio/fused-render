// THE QUESTION CARDS OVER A BROWSER TAB'S PAGE, THE PURE PART (SPEC §58
// BT-34, D1791, D1793): which of a call's questions are open over the page,
// which have folded into the handle, which are gone, where the stack sits.
//
// A question is open while it waits on the small model or a lookup, then for
// FOLD_MS after its last change (kept open while the pointer is on the stack);
// at most MAX_OPEN are open (fewer on a short slot), the oldest folds first.
// A folded one counts in the handle; hovering the stack opens them again.
// "Nothing in your files on this" fades after FADE_MS and is gone. A
// dismissed question is gone (the panel's too: the server forgets it).
import { dismissKey, type CallQuestion } from "@apps/claude/ui/call-questions-lib";

/** A question folds this long after its last change. */
export const FOLD_MS = 40_000;
/** "Nothing in your files on this", then gone. */
export const FADE_MS = 6_000;
export const MAX_OPEN = 2;
/** Below this slot height only one card is open at a time. */
export const SHORT_SLOT_PX = 420;
export const CARD_W = 300;

/** Still moving: waiting on the small model or a lookup — never folds. */
const MOVING = new Set(["pending", "queued", "looking", "slow"]);
const FADES = new Set(["none"]);

/** When each question's CURRENT state (and answer) was first seen here; the
 *  component keeps it, `noteSeen` fills it. */
export type SeenAt = Map<string, number>;

export function seenKey(q: CallQuestion): string {
  return `${q.id}:${q.state}:${q.state === "answered" ? q.answer.length : 0}`;
}

/** Record the first sight of each question's state (a new state restarts its clock). */
export function noteSeen(seen: SeenAt, qs: readonly CallQuestion[], now: number): SeenAt {
  const next = new Map(seen);
  for (const q of qs) if (!next.has(seenKey(q))) next.set(seenKey(q), now);
  const live = new Set(qs.map(seenKey));
  for (const k of Array.from(next.keys())) if (!live.has(k)) next.delete(k);
  return next;
}

export interface CardsView {
  /** Open questions, newest first. */
  open: CallQuestion[];
  /** Folded into the handle, newest first. */
  folded: CallQuestion[];
  /** When the next fold or fade is due (ms), or null. */
  nextAt: number | null;
}

/** The stack's picture now (module comment). */
export function cardsView(
  qs: readonly CallQuestion[],
  s: { now: number; seen: SeenAt; hovered: boolean; dismissed: ReadonlySet<string>; slotHeight: number },
): CardsView {
  const max = s.slotHeight > 0 && s.slotHeight < SHORT_SLOT_PX ? 1 : MAX_OPEN;
  const live: CallQuestion[] = [];
  let nextAt: number | null = null;
  const due = (t: number) => {
    if (t > s.now && (nextAt === null || t < nextAt)) nextAt = t;
  };
  const timeFolded = new Set<string>();
  for (const q of qs) {
    if (s.dismissed.has(dismissKey(q))) continue;
    const since = s.seen.get(seenKey(q)) ?? s.now;
    if (FADES.has(q.state)) {
      if (s.now - since >= FADE_MS) continue;
      due(since + FADE_MS);
    } else if (!MOVING.has(q.state)) {
      if (s.now - since >= FOLD_MS) timeFolded.add(q.id);
      else due(since + FOLD_MS);
    }
    live.push(q);
  }
  const newestFirst = live.slice().reverse();
  const open = newestFirst.filter((q) => s.hovered || !timeFolded.has(q.id)).slice(0, max);
  const openIds = new Set(open.map((q) => q.id));
  return { open, folded: newestFirst.filter((q) => !openIds.has(q.id)), nextAt };
}

/** The stack's anchor from the slot's rect: its top-right corner. */
export function cardsAnchor(slot: { left: number; top: number; width: number; height: number }, viewportWidth: number): { top: number; right: number; width: number } {
  return {
    top: Math.round(slot.top + 12),
    right: Math.max(0, Math.round(viewportWidth - (slot.left + slot.width) + 12)),
    width: Math.max(200, Math.min(CARD_W, Math.round(slot.width - 24))),
  };
}
