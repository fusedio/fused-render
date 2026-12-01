// The left-edge breadcrumb rail's pure logic: which ticks exist, what the hover
// card says, and which tick is "current" for a scroll position.
import type { Turn } from "./controller-api";
import { isInterruptMark } from "./wire";

export interface RailTick {
  /** The user turn's key. */
  key: string;
  /** Index among the USER turns (= among `.chat-log > .turn.user`). */
  userIndex: number;
  /** The user's message, whitespace-collapsed. */
  title: string;
  /** Plain text of the LAST assistant reply text in this exchange. */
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

/** The reply's last prose segment (the settled answer, not the opening
 *  "let me look" line). */
function replyText(t: Turn): string {
  if (t.role !== "assistant") return "";
  const segs = t.segments ?? [];
  for (let k = segs.length - 1; k >= 0; k--) {
    const seg = segs[k] as { kind?: string; text?: string };
    if (seg.kind === "text" && seg.text && seg.text.trim()) return seg.text;
  }
  return t.text ?? "";
}

/** A user turn that renders as `.chat-log > .turn.user`. The CLI's interrupt
 *  marker is a user record too, but Turn.tsx draws it as a `.turn.note`, so it
 *  is neither a tick nor a boundary of a reply. */
function isUserBubble(t: Turn): boolean {
  return t.role === "user" && !isInterruptMark(t.text);
}

export function railTicks(turns: readonly Turn[]): RailTick[] {
  const out: RailTick[] = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    if (!isUserBubble(t)) continue;
    let snippet = "";
    let j = i + 1;
    while (j < turns.length && !isUserBubble(turns[j]!)) j++;
    for (let k = j - 1; k > i; k--) {
      const s = plainSnippet(replyText(turns[k]!));
      if (s) {
        snippet = s;
        break;
      }
    }
    out.push({ key: t.key, userIndex: out.length, title: t.text.replace(/\s+/g, " ").trim(), snippet });
  }
  return out;
}

// ── geometry, ported from T3 Code's TimelineMinimap ─────────────────────────
export const ITEM_SPACING = 8;
export const MIN_ITEMS = 2;
export const TARGET_OFFSET = 24;
const MIN_MARK_SPACING = 5;

/** Natural height is one pitch per gap, capped to leave room above and below. */
export function railHeightPx(n: number, viewportH: number): number {
  return Math.min(Math.max(1, (n - 1) * ITEM_SPACING), Math.max(64, viewportH - 236));
}

export function topPercent(i: number, count: number): number {
  if (count <= 1) return 0;
  return (Math.max(0, Math.min(i, count - 1)) / (count - 1)) * 100;
}

/** Marks that fit the rail; past that, neighbouring items share one. */
export function markCount(n: number, railH: number): number {
  if (railH <= 0) return n;
  return Math.min(n, Math.max(2, Math.floor(railH / MIN_MARK_SPACING) + 1));
}

export function markIndex(i: number, n: number, marks: number): number {
  if (marks >= n) return i;
  return Math.round((i / (n - 1)) * (marks - 1));
}

export function indexFromPointer(a: { n: number; railTop: number; railH: number; y: number }): number | null {
  if (a.n <= 0 || a.railH <= 0) return null;
  if (a.n === 1) return 0;
  const p = Math.max(0, Math.min(1, (a.y - a.railTop) / a.railH));
  return Math.max(0, Math.min(a.n - 1, Math.round(p * (a.n - 1))));
}

/** A turn spans its user message to the next one, so a long reply keeps its tick lit.
 *  All values are content offsets in px. */
export function turnVisible(turnStart: number, nextTurnStart: number | undefined, visStart: number, visEnd: number): boolean {
  return turnStart <= visEnd && (nextTurnStart === undefined || nextTurnStart > visStart);
}

/** The first user turn whose top is within [scrollTop + 25, scrollTop + clientH],
 *  else the one preceding it; null when there are no turns. */
export function currentIndex(tops: readonly number[], scrollTop: number, clientH: number): number | null {
  if (tops.length === 0) return null;
  const lo = scrollTop + 25;
  const hi = scrollTop + clientH;
  let prev: number | null = null;
  for (let i = 0; i < tops.length; i++) {
    if (tops[i]! >= lo) return tops[i]! <= hi ? i : prev;
    prev = i;
  }
  return prev;
}

export function atEnd(scrollHeight: number, scrollTop: number, clientH: number): boolean {
  return scrollHeight - scrollTop - clientH <= 1;
}

/** The one condition for the rail drawing ticks (ChatRail and the log's
 *  `has-rail` class share it): 2+ user turns, and not while history loads. */
export function railShown(turns: readonly Turn[], historyLoading: boolean): boolean {
  if (historyLoading) return false;
  let users = 0;
  for (const t of turns) if (isUserBubble(t) && ++users >= 2) return true;
  return false;
}
