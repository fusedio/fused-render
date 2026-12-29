// THE TASK CHAT'S TWO JUMP BUTTONS (Akshil 2026-11-21).
//
// One button that flipped between ↓ and ↑ read as a guess. Now each has one
// direction and one place:
//   * ↑ at the top of the log: back to the top of your last message, shown
//     once that top has scrolled off;
//   * ↓ above the composer, shown away from the end: to the top of your last
//     message while it is below you (reading older stuff), else to the end.
// Unread replies grow the button on THEIR side into the "N new" pill, and the
// pill goes to the NEW rule (above your message), not past it.
import { END_GAP_PX } from "./chatSeen";

/** Slack for sub-pixel layout and for the landing offset, in px. */
export const JUMP_SLACK = 16;
/** Where a jump lands: the target's top this far below the port's top. */
export const MSG_LAND_PX = 12;

type Port = { clientHeight: number; scrollHeight: number; scrollTop: number };

export const atEnd = (port: Port): boolean => port.scrollHeight - port.scrollTop - port.clientHeight <= END_GAP_PX;

/** ↑: your last message's top (relative to the port's visible top, null with
 *  no message of yours) has scrolled off above. */
export const upShown = (msgTop: number | null): boolean => msgTop !== null && msgTop < -JUMP_SLACK;

/** ↓: away from the end. */
export const downShown = (port: Port): boolean => !atEnd(port);

/** Where ↓ goes (Akshil 2026-11-21): to the top of your last message while it
 *  is below the view (reading older stuff), so the question is read before
 *  the answer; to the end otherwise. */
export const downToMsg = (msgTop: number | null, port: Port): boolean =>
  msgTop !== null && msgTop > port.clientHeight - JUMP_SLACK && !atEnd(port);

/** Which way a pill points for a target partly on screen: toward where the
 *  click lands (its top), so ↓ never scrolls up and ↑ never scrolls down. */
export const landingSide = (top: number): "above" | "below" => (top < 0 ? "above" : "below");

/** Which side of the view a box is on (top/bottom relative to the port's
 *  visible top, `height` the port's): its pill goes on that side. */
export function sideOf(top: number, bottom: number, height: number): "above" | "below" | "on" {
  if (bottom <= JUMP_SLACK) return "above";
  if (top >= height - JUMP_SLACK) return "below";
  return "on";
}

/** A wake rule's box, relative to the port's visible top. `key` is its
 *  `data-wake-key`. */
export interface WakeRuleBox {
  key: string;
  top: number;
  bottom: number;
  /** `data-wake-lead`: the rule is the first thing drawn in its turn, so the
   *  reply it opens is that turn itself. */
  lead?: boolean;
  /** Index (among the turn-root elements) of the turn holding the rule. */
  turn?: number;
}

/** Fold what the reader has now seen of the wake rules into `seen`. `first`: the
 *  first measure after opening, when every rule already drawn is behind you (the
 *  NEW rule covers replies from before you opened). Afterwards a rule is seen
 *  once it crosses the port, or, while you are following the tail (`atEnd`),
 *  once it is at or above the view. */
export function markWakeSeen(
  rules: readonly WakeRuleBox[],
  seen: Set<string>,
  at: { height: number; atEnd: boolean; first: boolean },
): void {
  for (const r of rules) {
    if (at.first) {
      seen.add(r.key);
      continue;
    }
    const side = sideOf(r.top, r.bottom, at.height);
    if (side === "on" || (at.atEnd && side !== "below")) seen.add(r.key);
  }
}

/** The first rule (document order) the reader has not seen, when it is below the
 *  view: its key, where it sits, and how many unseen rules are below. Null when
 *  none is. */
export function unseenWake(
  rules: readonly WakeRuleBox[],
  seen: ReadonlySet<string>,
  height: number,
): { key: string; top: number; count: number } | null {
  // Only rules below the view count: an unseen one above (skipped with a
  // scrollbar drag) must never block the pill.
  const unseen = rules.filter((r) => !seen.has(r.key) && sideOf(r.top, r.bottom, height) === "below");
  const first = unseen[0];
  if (!first) return null;
  return { key: first.key, top: first.top, count: unseen.length };
}

/** Unseen rules below the view that the turn-based count cannot see: a wake
 *  inside a turn adds a reply to the SAME turn. A rule that starts an unread
 *  turn (`lead`) is that turn, already in the turn count, so it is left out. */
export function extraWakeCount(
  rules: readonly WakeRuleBox[],
  seen: ReadonlySet<string>,
  height: number,
  unreadTurns: ReadonlySet<number>,
): number {
  return rules.filter(
    (r) =>
      !seen.has(r.key) &&
      sideOf(r.top, r.bottom, height) === "below" &&
      !(r.lead && r.turn !== undefined && unreadTurns.has(r.turn)),
  ).length;
}

/** An unread turn's target already holds the ↓ pill: the wake rule takes it over
 *  only when it comes first (the earliest unread thing wins). */
export const wakeBeatsTarget = (targetTop: number | null, ruleTop: number): boolean =>
  targetTop === null || ruleTop < targetTop;
