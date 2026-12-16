// The left-edge breadcrumb rail's pure logic: which ticks exist, what the hover
// card says, and which tick is "current" for a scroll position.
import type { Turn } from "./controller-api";
import { isContinuePrompt } from "./quota";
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
 *  is neither a tick nor a boundary of a reply — and so is the usage limit's
 *  fixed continue prompt (D1707), drawn as a note in its place. */
function isUserBubble(t: Turn): boolean {
  return t.role === "user" && !isInterruptMark(t.text) && !isContinuePrompt(t.text);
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

/** How far (px) a landing must be from the scroll offset to count as a move:
 *  sub-pixel layout and WebKit's offset snapping never land exactly. */
export const NAV_SLACK = 4;

/** Where a jump to a turn whose top is at content offset `top` lands: that top
 *  TARGET_OFFSET under the port's top, clamped to the scroll range (a turn near
 *  the end cannot reach the top; its landing is the end). */
export function landing(top: number, maxScroll: number): number {
  return Math.max(0, Math.min(top - TARGET_OFFSET, Math.max(0, maxScroll)));
}

/** The turn being read at scroll offset `pos`: the last one whose landing is at
 *  or above it (so a turn just jumped to IS current), else the first; null when
 *  there are no turns. */
export function currentIndex(tops: readonly number[], pos: number, maxScroll: number): number | null {
  if (tops.length === 0) return null;
  let cur = 0;
  for (let i = 0; i < tops.length; i++) if (landing(tops[i]!, maxScroll) <= pos + NAV_SLACK) cur = i;
  return cur;
}

/** Previous / next turn from scroll offset `pos`: the nearest turn whose landing
 *  is above / below it by more than NAV_SLACK. So a press always moves the view
 *  (never re-targets the turn already at the top), "previous" from the middle of
 *  a long reply goes to the start of that exchange, and at the end there is no
 *  "next" (every later turn's landing is the end). */
export function navTargets(
  tops: readonly number[],
  pos: number,
  maxScroll: number,
): { prev: number | null; next: number | null } {
  let prev: number | null = null;
  let next: number | null = null;
  for (let i = 0; i < tops.length; i++) {
    const d = landing(tops[i]!, maxScroll);
    if (d < pos - NAV_SLACK) prev = i;
    else if (next === null && d > pos + NAV_SLACK) next = i;
  }
  return { prev, next };
}

/** The one condition for the rail drawing ticks (ChatRail and the log's
 *  `has-rail` class share it): 2+ user turns, and not while history loads. */
export function railShown(turns: readonly Turn[], historyLoading: boolean): boolean {
  if (historyLoading) return false;
  let users = 0;
  for (const t of turns) if (isUserBubble(t) && ++users >= 2) return true;
  return false;
}
