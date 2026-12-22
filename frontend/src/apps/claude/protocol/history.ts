// A restored conversation, and the strings a session row wears.
//
// `T`'s `loadHistory` (T:17988-18060) is half renderer and half protocol; this
// is the protocol half — the payload turned into `Turn[]` — so the React side
// only has to draw. The rules it keeps:
//
//   * a USER turn's display text is `stripBlocks(t.text)`, and the RAW text is
//     kept beside it: the "what was sent" popover rebuilds its receipt out of
//     that wire alone (T:18029, T:10932).
//
//     WHICH BLOCKS ARE STILL ON THAT WIRE IS THE SERVER'S CALL, and it is not
//     all of them. `agent.py`'s `_history` runs `_strip_app_state` over every
//     user row BEFORE the payload is built ("the user never typed it and never
//     saw it"), so `<live-app-state>` cannot reach this function — `stripBlocks`
//     is a no-op for it here and `raw === text` for a turn that pushed app
//     state. `<pane-shot>` and `<annotations>` DO survive, which is exactly why
//     those two receipts rebuild after a reload (`ui/Receipts.tsx`) and the
//     app-state line does not.
//
//     So `appState` is deliberately NOT set here (R1-1, reviewed and rejected
//     2026-09-10): there is no evidence of the block in the payload to read it
//     off, and drawing the line without the wire would be an inert
//     "app state attached" over a panel that can only show the bubble back —
//     the lie `receipt-door.test.tsx` already forbids. Verified against a real
//     transcript with nine app-state sends: `_history` returns none of them.
//     Restoring that receipt needs a flag from the server, which is a Python
//     change and a separate piece of work.
//   * an assistant turn carries `segments` only when it had any; a text-only
//     turn has no such key at all (agent.py:5041, T:18024).
//   * `stopped` is written by agent.py `_stopped_last` on the LAST turn only,
//     and only when true (agent.py:5049) — it renders as the same ⏹ "Stopped."
//     note a live stop leaves, so a conversation reads identically whether you
//     watched the stop or came back to it (T:18040-18048).
//   * `ts` is the transcript record's `timestamp` in epoch SECONDS (agent.py
//     `_row_ts`), on USER rows only — the chat draws it in the left icon lane
//     on hover. Optional on the wire and optional here: an older server, or a
//     row whose stamp does not parse, simply has no time to show, and the key
//     is absent rather than zero (`0` is a real instant, i.e. 1970).
//   * `uuid` is the transcript record's own id — the value the Tasks list
//     carries as a message `anchor`, which is what makes `?msg=` resolvable
//     (T:18030). Optional: a payload without it simply cannot be anchored to.
import { getJson } from "@platform/lib/api";
import type { Turn } from "./controller-api";
import { troubleFromMessage } from "./trouble";
import type { HistoryResponse, HistoryTurn, SessionRow } from "./types";
import {
  ANN_TAG,
  APP_STATE_TAG,
  MARKER_ANN,
  MARKER_JOIN,
  MARKER_VIEW,
  PANE_SHOT_TAG,
  markerWords,
  stripBlocks,
} from "./wire";

/** T:17988-18052 — the payload as transcript rows. Indexed keys, because a
 *  restored turn has no seat of its own and `uuid` is optional. */
// A MESSAGE THE USAGE LIMIT MADE US SEND AGAIN arrives here once: agent.py
// `_collapse_limit_resends` keeps the latest copy and carries the dropped
// copies' uuids as `aliases` (D1707), so a `?msg=` naming one still lands.
export function historyToTurns(resp: HistoryResponse): Turn[] {
  const rows = Array.isArray(resp?.turns) ? resp.turns : [];
  // The last CONVERSATION turn: an ended call's line merged in after the reply
  // (agent.py `HISTORY_EXTRAS`) never takes the reply's stop note away.
  let last = rows.length - 1;
  while (last > 0 && rows[last]?.role === "call") last--;
  return rows.map((t: HistoryTurn, i: number): Turn => {
    if (t.role === "user") {
      return {
        role: "user" as const,
        key: t.uuid || "h:" + i,
        text: stripBlocks(t.text),
        raw: t.text,
        ...(t.uuid ? { uuid: t.uuid } : {}),
        ...(Array.isArray(t.aliases) && t.aliases.length ? { aliases: t.aliases } : {}),
        // WHEN they said it — carried straight through, already epoch seconds
        // (agent.py `_row_ts` does the one ISO parse, server side). The guard
        // is `typeof === "number"` and not truthiness: it has to survive an
        // older server that sends nothing AND keep a legitimate 0 from a
        // fixture, while never inventing a time for a row that has none.
        ...(typeof t.ts === "number" ? { ts: t.ts } : {}),
      };
    }
    // BEFORE the assistant fallback, which is unconditional: a role this
    // mapper does not know becomes an assistant turn, so a failed turn used to
    // render as the model's own prose after a reload while the live run had
    // shown it in red (feedback R2-3/R2-14). `ErrorTurn.kind` is required, and
    // `troubleFromMessage` is the same classifier the live path runs the poll's
    // `error` through — so a restored failure carries the same kind, and the
    // red row (`Turn.tsx`, which branches on `role`) is identical either way.
    if (t.role === "error") {
      return {
        role: "error" as const,
        key: "h:" + i,
        text: t.text || "",
        kind: troubleFromMessage(t.text || "", true, undefined, resp.backend).kind,
        ...(t.quota ? { quota: t.quota } : {}),
        ...(typeof t.at === "number" ? { at: t.at } : {}),
      };
    }
    // A compaction summary, for the same reason as `error` above: unknown
    // roles fall to the assistant branch below.
    if (t.role === "compact") {
      return {
        role: "compact" as const,
        key: t.uuid || "h:" + i,
        text: t.text || "",
        ...(t.trigger ? { trigger: t.trigger } : {}),
        ...(typeof t.pre_tokens === "number" ? { preTokens: t.pre_tokens } : {}),
        ...(typeof t.post_tokens === "number" ? { postTokens: t.post_tokens } : {}),
      };
    }
    // An ended call's line — a note, never the model's prose.
    if (t.role === "call") {
      return {
        role: "note" as const,
        key: t.uuid || "h:" + i,
        text: t.text || "",
        glyph: "\u260e" as const,
        md: true as const,
      };
    }
    if (t.stopped && i !== last && typeof console !== "undefined") {
      console.warn(
        "[chat] history carried `stopped` on turn " + i + " of " + last + "; only the last " +
          "turn's stop is rendered (agent.py:5049)",
      );
    }
    return {
      role: "assistant" as const,
      // THE REPLY'S OWN RECORD ID WHEREVER THERE IS ONE, exactly as the user
      // branch above. A positional key is not an identity: a history re-read
      // that gained or lost a row moved every fold the reader had set (the map
      // in `ui/Transcript` is keyed by `foldKey`, which is this key for a turn
      // with no uuid), so a reply they had opened folded itself and its
      // neighbour opened. `"h:" + i` remains the fallback for an older server.
      key: t.uuid || "h:" + i,
      // Carried as well as keyed: `foldKey` PREFERS `uuid`, so the reply's fold
      // identity is the record id no matter what the key derivation does later.
      ...(t.uuid ? { uuid: t.uuid } : {}),
      text: t.text || "",
      ...(Array.isArray(t.segments) ? { segments: t.segments } : {}),
      // Only ever on the last turn — guarded here too, so a payload that ever
      // carried it earlier cannot print a second stop note (agent.py:5049).
      // The guard is ADDED over T:18040, which is unguarded, so it says so when
      // it fires: silently dropping the flag would make a payload change look
      // like a rendering bug rather than a contract that moved.
      ...(t.stopped && i === last ? { stopped: true as const } : {}),
      // When the reply opened: what places it before or after a limit row.
      ...(typeof t.at === "number" ? { at: t.at } : {}),
    };
  });
}

// T:18075-18081 — the second pass `sessionTitle` needs and `stripBlocks` cannot
// do alone: the stored preview is TRUNCATED, so the closing tag every strip
// matches on is usually not in the string at all. Cut from any surviving
// opener, and from the annotation block's tag-less preamble.
const BLOCK_OPENERS: [string, string][] = [
  ["<" + APP_STATE_TAG + ">", ""],
  ["<" + PANE_SHOT_TAG + ">", MARKER_VIEW],
  // TAGGED FIRST, THEN THE PREAMBLE — `stripAnnBlock` recognises both shapes
  // "forever" (wire.ts:410) and so must this: today's annotation bundle IS
  // wrapped in `<annotations>`, and a preview truncated inside one leaked the
  // literal tag as the row's title until this line existed.
  ["<" + ANN_TAG + ">", MARKER_ANN],
  // The legacy, tag-less shape — matched on the one sentence formatAnnotations
  // always opens with.
  ["The user annotated ", MARKER_ANN],
];

/** T:18088 `sessionTitle` — what a session row (and a snapshot heading) is
 *  LABELLED with. Never blank: a row with no title is a row nobody can pick out
 *  of a list, so the markers, then the id, stand in.
 *
 *  A LABEL, so the markers arrive as their words: the sigil that tells a marker
 *  apart from a typed "files" belongs to the bubble's own detector, and a row
 *  title carrying an invisible format character is a title nothing else — a
 *  filter, a document title — can match (`markerWords`, wire.ts). */
export function sessionTitle(s: Pick<SessionRow, "id" | "preview"> | null | undefined): string {
  const raw = (s && s.preview) || "";
  let text = stripBlocks(raw);
  const carried: string[] = [];
  for (const [open, marker] of BLOCK_OPENERS) {
    const i = text.indexOf(open);
    if (i === -1) continue;
    text = text.slice(0, i).trim();
    // ONCE EACH. Two openers map to `MARKER_ANN` (the tagged block and its
    // legacy preamble) and a preview can only ever be cut at one of them, but a
    // title reading "annotations + annotations" is the wrong kind of wrong to
    // leave to that argument.
    if (marker && carried.indexOf(marker) === -1) carried.push(marker);
  }
  return markerWords(text || carried.join(MARKER_JOIN)) || (s && s.id) || "";
}

/** T:17945 `ago` — epoch SECONDS in, a relative phrase out. `now` is injectable
 *  for tests; the template reads `Date.now()`. */
export function ago(ts: number, now: () => number = Date.now): string {
  const s = Math.max(0, now() / 1000 - ts);
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  if (s < 172800) return "yesterday";
  return Math.floor(s / 86400) + "d ago";
}

/** Unused by `sessionTitle` itself but part of its contract — exported so a UI
 *  that has to explain a marker-only title reads the same list. */
export const TITLE_BLOCK_OPENERS: readonly (readonly [string, string])[] = BLOCK_OPENERS;

/** The tag name of the annotations block, re-exported so a caller explaining a
 *  title does not have to import from two files. */
export { ANN_TAG };

/**
 * THE LAST HISTORY ANSWER PER CONVERSATION, page-wide (controller-api
 * `historyCache`). Keyed by target + session because the same session id can
 * exist under several project dirs with divergent content (`_history`'s own
 * rule). Small and bounded: a wall of 30 cards is 30 entries; the eldest goes
 * when the cap is hit. Module state on purpose — the Tasks wall's tile and the
 * Peek modal opened on it are two controllers that must see one cache.
 */
const HISTORY_CACHE_CAP = 64;
const historyCache = new Map<string, HistoryResponse>();
const historyKey = (file: string, sessionId: string) => `${file}\u0000${sessionId}`;

export const sharedHistoryCache = {
  get(file: string, sessionId: string): HistoryResponse | undefined {
    return historyCache.get(historyKey(file, sessionId));
  },
  set(file: string, sessionId: string, res: HistoryResponse): void {
    const key = historyKey(file, sessionId);
    historyCache.delete(key); // re-insert so the Map's order is recency
    historyCache.set(key, res);
    while (historyCache.size > HISTORY_CACHE_CAP) {
      const eldest = historyCache.keys().next().value;
      if (eldest === undefined) break;
      historyCache.delete(eldest);
    }
  },
  /** The conversation is GONE (the history answer said `deleted`): a cached
   *  copy would be painted ahead of the next fetch, a destroyed transcript
   *  shown as if it still stood (Bugbot, PR #1153). */
  delete(file: string, sessionId: string): void {
    historyCache.delete(historyKey(file, sessionId));
  },
  /** Tests. */
  clear(): void {
    historyCache.clear();
  },
};

/**
 * The transcript restore (owner E2E R1, F5): `/api/claude-sessions/history`,
 * the server's own GET over the agent's `_history`. A failure throws; the
 * callers already treat a thrown restore as a failed one.
 */
export async function fetchHistory(
  file: string,
  sessionId: string,
): Promise<HistoryResponse & { error?: string }> {
  const q = new URLSearchParams({ file, session_id: sessionId, native: "1" });
  return await getJson<HistoryResponse>(`/api/claude-sessions/history?${q}`);
}
