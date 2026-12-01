// The left-edge breadcrumb rail's pure logic: which ticks exist, what the hover
// card says, and which tick is "current" for a scroll position.
import type { Turn } from "./controller-api";

export interface RailTick {
  /** The user turn's key. */
  key: string;
  /** Index among the USER turns (= among `.chat-log > .turn.user`). */
  userIndex: number;
  /** The user's message, whitespace-collapsed. */
  title: string;
  /** Plain-text start of the first assistant reply text in this exchange. */
  snippet: string;
}

/** Markdown -> one line of plain words. A regex pass, not a parser: it only
 *  feeds a 3-line clamped preview. */
export function plainSnippet(md: string): string {
  return md
    .replace(/```[a-z0-9_-]*\n?/gi, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function replyText(t: Turn): string {
  if (t.role !== "assistant") return "";
  for (const s of t.segments ?? []) {
    const seg = s as { kind?: string; text?: string };
    if (seg.kind === "text" && seg.text && seg.text.trim()) return seg.text;
  }
  return t.text ?? "";
}

export function railTicks(turns: readonly Turn[]): RailTick[] {
  const out: RailTick[] = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    if (t.role !== "user") continue;
    let snippet = "";
    for (let j = i + 1; j < turns.length && turns[j]!.role !== "user"; j++) {
      const s = plainSnippet(replyText(turns[j]!));
      if (s) {
        snippet = s;
        break;
      }
    }
    out.push({ key: t.key, userIndex: out.length, title: t.text.replace(/\s+/g, " ").trim(), snippet });
  }
  return out;
}

/** The last user turn whose top is at or above the viewport's upper third;
 *  the first tick when scrolled above all of them; -1 when there are none.
 *  `tops` are content offsets (not viewport-relative). */
export function activeTick(tops: readonly number[], scrollTop: number, viewportH: number): number {
  if (tops.length === 0) return -1;
  const line = scrollTop + viewportH / 3;
  let hit = 0;
  for (let i = 0; i < tops.length; i++) if (tops[i]! <= line) hit = i;
  return hit;
}

/** The one condition for the rail drawing ticks (ChatRail and the log's
 *  `has-rail` class share it): 2+ user turns, and not while history loads. */
export function railShown(turns: readonly Turn[], historyLoading: boolean): boolean {
  if (historyLoading) return false;
  let users = 0;
  for (const t of turns) if (t.role === "user" && ++users >= 2) return true;
  return false;
}
