// THE TASK CHAT'S "SEEN" MARK — the bots thread's unread bookkeeping
// (apps/bots/lib/unread.ts) for a task chat.
//
//   seen      session id → WHERE the reader last sat at the end of it, with the
//             chat on screen. Server-held (ui_layout.json `chatSeen`), for the
//             same reason bots moved `seen_seq` off localStorage (D1386): the
//             desktop app's port walk empties storage.
//   newMark   the seen mark as of OPENING the session: the NEW rule sits above
//             the first reply past it, and stays put until another session opens.
//   base      the turn index past which a reply counts toward the
//             "N new messages" pill (in memory, per open).
//
// A POSITION, NOT A TRANSCRIPT UUID. Bots have a `seq` on every event; a task
// chat has nothing that is the same live and restored — a live turn carries no
// transcript uuid at all (only a history read stamps one, and a long-open chat
// may never re-read). What IS the same both ways is how many messages you sent.
// So the mark is `k:d:r:w`:
//   k  how many of your messages the log held,
//   d  1 when the run had settled (the reply to message k was finished), else 0,
//   r  how many replies sat after message k,
//   w  how many wake breaks (plan.wakeBreaks: a later reply after a background
//      wake) the last exchange held. A mark without it (an old `k:d:r`) never
//      places a wake line.
//
// Pure functions over plain data, plus the two calls into the layout document.
import type { Turn } from "../protocol/controller-api";
import { isInterruptMark } from "../protocol/wire";
import { CHAT_SEEN_MAX, getUiLayout, patchUiLayout, uiLayoutReady } from "@platform/lib/ui-layout";

/** A reply the reader is told about: the assistant's words. Your own lines,
 *  notes, compact dividers and interrupt marks are never "new" — and nor is an
 *  error row, which the live log retires when the next reply lands while a
 *  history read may still return it, so counting it would shift the mark. */
export const isNews = (t: Turn): boolean => t.role === "assistant";

/** One of YOUR messages: a user turn that was sent (not a "not sent" bubble)
 *  and is not the "Interrupted by you" status line. */
export const isMine = (t: Turn): boolean =>
  t.role === "user" && !(t as { pending?: unknown }).pending && !isInterruptMark(t.text);

function countKR(turns: readonly Turn[]): { k: number; r: number } {
  let k = 0;
  let r = 0;
  for (const t of turns) {
    if (isMine(t)) {
      k++;
      r = 0;
    } else if (isNews(t)) r++;
  }
  return { k, r };
}

/** The mark for the log as it stands now (`k:d:r:w`, header). */
export function seenMarkOf(turns: readonly Turn[], settled: boolean, wakes = 0): string {
  const { k, r } = countKR(turns);
  return `${k}:${settled ? 1 : 0}:${r}:${wakes}`;
}

/** The wake break ids of the last exchange (the turns after your last message),
 *  in turn order, then `at` order. */
export function lastExchangeWakeIds(
  turns: readonly Turn[],
  plans: ReadonlyMap<string, { wakeBreaks?: readonly { id: string; at: number }[] }>,
): string[] {
  let from = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (isMine(turns[i])) {
      from = i + 1;
      break;
    }
  }
  const ids: string[] = [];
  for (let i = from; i < turns.length; i++) {
    const wb = plans.get(turns[i].key)?.wakeBreaks;
    if (wb) for (const b of [...wb].sort((x, y) => x.at - y.at)) ids.push(b.id);
  }
  return ids;
}

/**
 * The ONE wake break that carries the "New" line, decided at opening: the first
 * break past the `w` the reader had seen, when the mark still fits this log
 * (same `k` and `r`: no new turn-level reply). null when the turn-level NEW
 * rule is drawn (`ruleAt` >= 0), the mark is an old three-field one, or every
 * break was seen.
 */
export function wakeNewId(
  mark: string | null | undefined,
  turns: readonly Turn[],
  ids: readonly string[],
  ruleAt: number,
): string | null {
  if (ruleAt >= 0) return null;
  const p = parseMark(mark);
  if (!p || p.w === Infinity) return null;
  const cur = countKR(turns);
  if (p.k !== cur.k || p.r !== cur.r) return null;
  return p.w < ids.length ? ids[p.w] : null;
}

/**
 * The mark's `d`: is the reply to your last message finished? Not running,
 * nothing streaming, and the restore has said whether a run is live
 * (`adopting`, lowered by the history's `live_run` answer or the watch's first
 * one). NOT the whole adoption watch (`adoptingRun`): its laps look on for ~3 s
 * for a run that might start later, and a mark written in them said "left
 * mid-reply" — so the next open drew NEW and "N new messages" over a reply
 * already read. A favourite's window mounts its chat afresh, and so runs the
 * watch, on every open: a look shorter than the watch left that mark. A live
 * run the watch does find streams, and the next measure writes `d` 0 (D1647).
 */
export function seenSettled(s: { status: string; adopting: boolean; turns: readonly Turn[] }): boolean {
  return s.status === "idle" && !s.adopting && !s.turns.some((t) => (t as { streaming?: boolean }).streaming);
}

function parseMark(mark: string | null | undefined): { k: number; d: boolean; r: number; w: number } | null {
  const m = /^(\d+):([01]):(\d+)(?::(\d+))?$/.exec(mark ?? "");
  return m ? { k: Number(m[1]), d: m[2] === "1", r: Number(m[3]), w: m[4] === undefined ? Infinity : Number(m[4]) } : null;
}

/**
 * Where the NEW rule goes on open (`newMarkFor` + `firstNewIndex` in bots):
 * the first reply the reader had not seen. -1 when the session was never seen
 * here (nothing to catch up on), the mark does not fit this log, or nothing is
 * past it.
 *   * the reply to a LATER message of yours is new;
 *   * left mid-reply (`d` 0): that reply finished while you were away, so it is
 *     new — the same reply, not the one after it;
 *   * settled, and nothing of yours since: a reply that arrived on its own (a
 *     scheduled run, a background job's report) is new past the `r` you saw.
 */
export function firstNewIndex(turns: readonly Turn[], mark: string | null | undefined): number {
  const p = parseMark(mark);
  if (!p) return -1;
  let mine = 0;
  let after = -1; // the index of your k-th message (-1 = before the first)
  if (p.k > 0) {
    after = -2;
    for (let i = 0; i < turns.length; i++) {
      if (isMine(turns[i]) && ++mine === p.k) {
        after = i;
        break;
      }
    }
    if (after === -2) return -1; // a log with fewer of your messages: not this mark's
  }
  let r = 0;
  for (let i = after + 1; i < turns.length; i++) {
    const t = turns[i];
    if (isMine(t)) {
      // Your next message: whatever answers it is new.
      for (let j = i + 1; j < turns.length; j++) if (isNews(turns[j])) return j;
      return -1;
    }
    if (!isNews(t)) continue;
    r++;
    // Left mid-reply: the reply you were watching is the news.
    if (!p.d && r >= Math.max(1, p.r)) return i;
    if (p.d && r > p.r) return i;
  }
  return -1;
}

/**
 * Where a catch-up lands for the reply at `first` (Akshil 2026-11-21: "new
 * should be above my message, not above my response"): the message of yours
 * it answers, so the question is read before the answer. Steps back over
 * notes and the like; a reply in between (one that came on its own after a
 * reply you had seen) keeps it on the reply. -1 for -1.
 */
export function newRuleIndex(turns: readonly Turn[], first: number): number {
  if (first < 0) return -1;
  for (let j = first - 1; j >= 0; j--) {
    if (isMine(turns[j])) return j;
    if (isNews(turns[j])) break;
  }
  return first;
}

/** The NEW rule's slot for display: -1 when nothing you would read sits above
 *  it (no message of yours, no reply). A rule at the top of the log separates
 *  nothing (a one-message session opened after its reply landed). */
export function shownRuleIndex(turns: readonly Turn[], at: number): number {
  if (at <= 0) return -1;
  for (let i = 0; i < at; i++) if (isMine(turns[i]) || isNews(turns[i])) return at;
  return -1;
}

/** The index of the `ord`-th reply (1-based), or -1. */
export function newsIndex(turns: readonly Turn[], ord: number): number {
  let n = 0;
  for (let i = 0; i < turns.length; i++) if (isNews(turns[i]) && ++n === ord) return i;
  return -1;
}

/** How many replies the log holds before index `end` (all of them by default).
 *  The pill counts in REPLIES, not turn indices: a history re-read at run end
 *  swaps the live turns for the transcript's (dropping live-only notes, adding
 *  history-only rows) with no new conversation, and an index taken before it
 *  points somewhere else after. */
export function newsBefore(turns: readonly Turn[], end: number = turns.length): number {
  let n = 0;
  for (let i = 0; i < end && i < turns.length; i++) if (isNews(turns[i])) n++;
  return n;
}

/** The stored mark for a session, or null. */
export function getChatSeen(sessionId: string | null | undefined): string | null {
  if (!sessionId) return null;
  return getUiLayout().chatSeen?.[sessionId] ?? null;
}

/** Record the mark. A no-op when unchanged (this runs on every commit at the
 *  tail) and before the layout document has hydrated (a write then would
 *  replay over a document this page has not read). The entry moves to the end,
 *  so the cap drops the sessions seen longest ago. */
export function setChatSeen(sessionId: string | null | undefined, uuid: string | null | undefined): void {
  if (!sessionId || !uuid || !uiLayoutReady) return;
  if (getUiLayout().chatSeen?.[sessionId] === uuid) return;
  patchUiLayout((d) => {
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(d.chatSeen ?? {})) if (k !== sessionId) next[k] = v;
    next[sessionId] = uuid;
    const keys = Object.keys(next);
    const keep = keys.length > CHAT_SEEN_MAX ? keys.slice(-CHAT_SEEN_MAX) : keys;
    return { ...d, chatSeen: Object.fromEntries(keep.map((k) => [k, next[k]])) };
  });
}

/** How close to the end counts as at the end (bots threadDom `END_GAP`): the
 *  button shows past it, and sitting inside it marks the conversation seen. */
export const END_GAP_PX = 80;
