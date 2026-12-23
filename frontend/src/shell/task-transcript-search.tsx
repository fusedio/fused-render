// THE TRANSCRIPT HALF OF THE TASKS SEARCH, AND WHAT EACH RESULT SAYS ABOUT
// ITS MATCH (owner, 2026-12-09: "add search in tasks — transcript and tag
// search"; "when they match it should show up highlighted"; 2026-12-10: "better
// way to know what matched; message wise, we can use accordion"). D1608.
//
// The search box filters the listing the page already holds (tasks-lib
// `searchFields`: only text a view prints). Anything said deeper in a
// conversation is only on disk, so the server keeps an index of every
// transcript's conversation (fused_render/tasks_search.py) and this asks it,
// debounced, for the same tokens. Its answer says, per task, WHICH tokens the
// conversation holds; `taskMatches` lets a token be satisfied by the row or by
// that answer, and every token must be.
//
// EVERY RESULT SAYS WHAT MATCHED (D1608): its marks in what the row prints,
// and one line under it (`matchReason`) — the conversation's best message, or
// a field the row does not print, labelled ("Branch: feat/x"). On the List the
// chevron opens every matching message when there are two or more
// (`SearchMatchRows`, fetched from `GET /api/tasks/{key}/search`); a chat
// opened from a result lands on its best message with the words marked
// inside it (`landingAnchor`). The server's answers live in a small store the
// page owns (`TranscriptStore`); each row subscribes to ITS OWN answer only.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  searchTaskMessages,
  searchTaskTranscripts,
  type Task,
  type TaskSearchMessages,
} from "@platform/lib/api";
import { joinAnchor } from "@platform/lib/msg-anchor";
import { agentLabel } from "@platform/lib/agent-backends";
import { AgentMark } from "@platform/ui/AgentMark";
import {
  asksServer,
  leadTrim,
  matchRanges,
  serverQuery,
  serverTokens,
  type SearchQuery,
  type SearchToken,
} from "@platform/lib/search-query";
import { fieldMatches, relativeWhen, searchFields, type SearchField, type TranscriptHits } from "./tasks-lib";
import { Highlight, useSearchQuery } from "./search-highlight";

/** Typing pauses this long before a request goes out. */
const DEBOUNCE_MS = 150;
/** While the server's index is still being built, ask again this often… */
const BUILDING_POLL_MS = 2000;
/** …for at most this long per query: a pass that never ends must not mean a
 *  request every two seconds for as long as the page stays open. */
const BUILDING_POLL_CAP_MS = 60_000;

/** One task's answer: the snippet, how many of its messages hold every token
 *  it holds, and the token texts its conversation holds. */
export interface TranscriptHit {
  snippet: string;
  count: number;
  tokens: ReadonlySet<string>;
  /** The snippet's message: "user" / "assistant", when (epoch s), and the
   *  turn the chat lands on (`msg=`). Empty from an older server. */
  role: string;
  at: number;
  anchor: string;
}

export interface TranscriptSearch {
  /** The `serverQuery` these hits answer, "" for none. */
  query: string;
  /** Task key → its answer, or null when nothing was asked or answered. */
  hits: ReadonlyMap<string, TranscriptHit> | null;
  /** The token texts the server looked up (it caps how many), or null when
   *  it did not say: every one asked. */
  answered?: ReadonlySet<string> | null;
  /** The index's first pass has not finished: hits may be partial. */
  building: boolean;
  /** A request is on the wire right now (not the debounce before it). */
  inFlight: boolean;
}

const NONE: TranscriptSearch = { query: "", hits: null, building: false, inFlight: false };

/** The per-token view `taskMatches` reads. */
export function transcriptTokens(search: TranscriptSearch): TranscriptHits | null {
  const hits = search.hits;
  return hits ? { get: (key) => hits.get(key)?.tokens, answered: search.answered ?? null } : null;
}

function sameHit(v: TranscriptHit, w: TranscriptHit | undefined): boolean {
  if (!w || w.snippet !== v.snippet || w.count !== v.count || w.tokens.size !== v.tokens.size) return false;
  if (w.role !== v.role || w.at !== v.at || w.anchor !== v.anchor) return false;
  for (const t of v.tokens) if (!w.tokens.has(t)) return false;
  return true;
}

function sameHits(
  a: ReadonlyMap<string, TranscriptHit> | null,
  b: ReadonlyMap<string, TranscriptHit> | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [k, v] of a) if (!sameHit(v, b.get(k))) return false;
  return true;
}

/**
 * The server's answer for the page's parsed query, or `NONE`. Debounced, the
 * request in flight aborted when the tokens change, re-asked every 2 s (for up
 * to a minute) while the index is still being BUILT or a pass (or the key
 * map) is REFRESHING, until it says it is done — never after the server
 * reports an error. A refresh's re-asks are QUIET: they never raise
 * `inFlight`, so the field's spinner is not held up by a background pass
 * (an incremental one over a live history is nearly always running). One
 * re-ask per refresh missed a pass that took longer than it (review, PR
 * #2797): its matches never reached an unchanged query. A RE-ASK ONLY READS
 * (`refresh=0`): it waits out the pass (or key-map refresh) the first ask
 * found running and starts none of its own — each poll starting the next pass
 * kept `refreshing` true, a full search every 2 s for the whole minute. A
 * quiet re-ask that fails keeps the answer held.
 *
 * NO FLICKER WHILE TYPING: the previous answer stays until the next one lands.
 * Clearing the box (no server token left) drops it at once. An answer
 * identical to the one held changes nothing.
 */
export function useTranscriptSearch(q: SearchQuery): TranscriptSearch {
  const query = serverQuery(q);
  const asked = useMemo(() => serverTokens(q).map((t) => t.text), [q]);
  const [state, setState] = useState<TranscriptSearch>(NONE);
  useEffect(() => {
    if (!query) {
      setState(NONE);
      return;
    }
    const ctrl = new AbortController();
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    const ask = async (quiet = false, again = false) => {
      if (!quiet) setState((cur) => (cur.inFlight ? cur : { ...cur, inFlight: true }));
      let res;
      try {
        res = await searchTaskTranscripts(query, ctrl.signal, undefined, !again);
      } catch {
        // An older server (404) or a failed read: the page still has its own
        // filter, which is what it had before this existed. A failed QUIET
        // re-ask is neither: the matches already shown stay (review, PR #2797).
        if (!ctrl.signal.aborted && !quiet) setState({ query, hits: null, building: false, inFlight: false });
        return;
      }
      if (ctrl.signal.aborted) return;
      // Index → token, through the list the server says it looked up, matched
      // by TEXT (review, PR #2797): a token it parsed or dropped differently
      // would shift every index after it onto the wrong word; one it spells as
      // no token asked here answers nothing. An older server sends no list:
      // it parsed what `serverQuery` sent, in order.
      const echoed = res.tokens;
      const known = new Set(asked);
      const named = (i: number) => (echoed ? (known.has(echoed[i]!) ? echoed[i] : undefined) : asked[i]);
      const hits = new Map<string, TranscriptHit>();
      for (const h of res.hits) {
        hits.set(h.key, {
          snippet: h.snippet,
          count: h.count ?? 0,
          tokens: new Set(
            (h.tokens ?? (echoed ?? asked).map((_, i) => i)).map(named).filter((t): t is string => !!t),
          ),
          role: h.role ?? "",
          at: h.at ?? 0,
          anchor: h.anchor ?? "",
        });
      }
      const building = res.building && !res.error;
      const answered = echoed ? new Set(echoed) : null;
      setState((cur) =>
        cur.query === query && cur.building === building && !cur.inFlight && sameHits(cur.hits, hits)
          ? cur
          : { query, hits, answered, building, inFlight: false },
      );
      const within = Date.now() - started < BUILDING_POLL_CAP_MS;
      if (building && within) {
        timer = setTimeout(() => void ask(false, true), BUILDING_POLL_MS);
      } else if (res.refreshing && !res.error && within) {
        timer = setTimeout(() => void ask(true, true), BUILDING_POLL_MS);
      }
    };
    timer = setTimeout(() => void ask(), DEBOUNCE_MS);
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [query, asked]);
  return query ? state : NONE;
}

/** Is the answer for these tokens still to come? (The held answer is for an
 *  older query, or there is none yet.) */
export function transcriptPending(q: SearchQuery, search: TranscriptSearch): boolean {
  const query = serverQuery(q);
  return query !== "" && search.query !== query;
}

/**
 * A LOADING MARK THAT NEVER FLASHES (NN/g response-time limits): `active` must
 * hold for `delay` ms before this turns on — an answer faster than that shows
 * nothing at all — and once on it stays on for at least `min` ms from the
 * commit that drew it, so it never blinks for a frame.
 */
export function useDelayedFlag(active: boolean, delay = 300, min = 400): boolean {
  const [on, setOn] = useState(false);
  const shownAt = useRef(0);
  useLayoutEffect(() => {
    if (on) shownAt.current = performance.now();
  }, [on]);
  useEffect(() => {
    if (active) {
      if (on) return undefined;
      const t = setTimeout(() => setOn(true), delay);
      return () => clearTimeout(t);
    }
    if (!on) return undefined;
    const left = Math.max(0, min - (performance.now() - shownAt.current));
    const t = setTimeout(() => setOn(false), left);
    return () => clearTimeout(t);
  }, [active, on, delay, min]);
  return on;
}

// ---- the page's answers, per row ---------------------------------------------

/**
 * THE SERVER'S ANSWERS, one store per Tasks page (the page and the rail's card
 * can both be mounted, each with its own search). A row reads one string — its
 * own answer, "" for none — so `useSyncExternalStore` re-renders exactly the
 * rows whose answer changed.
 */
export class TranscriptStore {
  private hits: ReadonlyMap<string, TranscriptHit> = new Map();
  private readonly subs = new Set<() => void>();

  /** Replace the answers; a no-op (no notification) when nothing changed. */
  set(hits: ReadonlyMap<string, TranscriptHit> | null): void {
    const next = hits ?? new Map<string, TranscriptHit>();
    if (sameHits(this.hits, next)) return;
    this.hits = next;
    for (const fn of this.subs) fn();
  }

  /** One row's answer, serialised (so a row compares strings), or "". */
  line(key: string): string {
    const h = this.hits.get(key);
    return h ? JSON.stringify([h.count, h.snippet, [...h.tokens], h.role, h.at, h.anchor]) : "";
  }

  /** Every answer, for the page's own reckoning (order, message count). */
  all(): ReadonlyMap<string, TranscriptHit> {
    return this.hits;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.subs.add(fn);
    return () => {
      this.subs.delete(fn);
    };
  };
}

/** Null outside the Tasks page (a borrowed row in Recent chats): no line. */
export const TranscriptContext = createContext<TranscriptStore | null>(null);

const NO_LINE = () => "";
const NO_SUBSCRIBE = () => () => {};

/** This row's own transcript answer, or null. Re-renders only when it moves. */
export function useTranscriptHit(key: string): TranscriptHit | null {
  const store = useContext(TranscriptContext);
  const read = useCallback(() => (store ? store.line(key) : ""), [store, key]);
  const line = useSyncExternalStore(store ? store.subscribe : NO_SUBSCRIBE, store ? read : NO_LINE);
  return useMemo(() => {
    if (!line) return null;
    const [count, snippet, tokens, role, at, anchor] = JSON.parse(line) as [number, string, string[], string, number, string];
    return { count, snippet, tokens: new Set(tokens), role, at, anchor };
  }, [line]);
}

// ---- what matched ------------------------------------------------------------

/** The fields a List row prints, and so marks where a token is found. */
const LIST_PRINTS: ReadonlySet<SearchField> = new Set<SearchField>([
  "id", "title", "reply", "folder", "draftchip", "caption", "site",
]);
/** …the compact views' (Board, Detailed): the title, the id, the place pill. */
const CARD_PRINTS: ReadonlySet<SearchField> = new Set<SearchField>(["id", "title", "folder", "draftchip", "caption", "site"]);

/** How a field no row prints is named on its reason line. */
const FIELD_LABEL: Partial<Record<SearchField, string>> = {
  branch: "Branch",
  session: "Session",
  message: "Message",
  preview: "Message",
  draft: "Draft",
  draftchip: "Draft",
  reply: "Reply",
  pr: "PR",
  site: "Site",
  visited: "Visited",
};

/** A field that holds a match but is not printed: its line under the row. */
export interface FieldReason {
  label: string;
  text: string;
}

/** The match's reason under a row or card (D1608): the conversation's best
 *  message (`hit`), and/or a field the row does not print, labelled. */
export interface MatchReason {
  hit: TranscriptHit | null;
  field: FieldReason | null;
}

/** Words only, lower-cased: punctuation and markdown are not what differs
 *  between a snippet and the line that printed the same sentence. */
function words(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Does the preview just say what the row already shows — the title (the
 *  first prompt that titled the task: title "helo", preview "helo") or the
 *  printed reply / preview line? Either holds the other, past a few words. */
export function previewRepeats(snippet: string, shown: string): boolean {
  let s = words(snippet);
  const t = words(shown);
  // A snippet cut mid-word ("…hing is wrong") starts with half a word.
  if (snippet.trimStart().startsWith("…")) s = s.replace(/^\S+\s*/, "");
  if (!s || !t) return false;
  // One holds the other, or they open the same way for a sentence's worth
  // (each is cut at its own length).
  const opens = (a: string, b: string) => a.length >= 12 && b.includes(a.slice(0, 40));
  return t.includes(s) || opens(s, t) || opens(t, s);
}

/**
 * WHY A KEPT ROW IS HERE, beyond its marks (D1608). Every token must be seen:
 * in a field the view prints (marked there), in the conversation's best
 * message (the preview line — skipped when it only repeats the title, its
 * words then being marked in the title itself), or else in a field the view
 * does not print, which gets one labelled line ("Branch: feat/x"). A `card`
 * (Board, Detailed) quotes the conversation only when its title says nothing.
 */
export function matchReason(
  task: Task,
  q: SearchQuery,
  hit: TranscriptHit | null,
  /** The words the view shows for this task: its title first, then its
   *  reply or preview line where it prints one. */
  shownTexts: readonly string[],
  /** `compact`: a Board or Detailed card. `also`: fields this view prints
   *  beyond its usual ones (the PR view's `#N`). `hidden`: fields it usually
   *  prints but not right now (the Draft chip while the peek holds the draft). */
  view: { compact?: boolean; also?: readonly SearchField[]; hidden?: readonly SearchField[] } = {},
): MatchReason {
  if (q.tokens.length === 0) return { hit: null, field: null };
  const compact = !!view.compact;
  const prints = new Set([...(compact ? CARD_PRINTS : LIST_PRINTS), ...(view.also ?? [])]);
  for (const f of view.hidden ?? []) prints.delete(f);
  // A web chat's folder IS its site (D1816), named by the same place pill.
  if (task.web?.site && !prints.has("site")) prints.delete("folder");
  const fields = searchFields(task);
  const printed = (t: SearchToken) => fields.some((f) => prints.has(f.field) && fieldMatches(f, t));
  let shown = hit && hit.snippet ? hit : null;
  // The compact views quote the conversation only when the title says nothing.
  if (shown && compact && q.tokens.some((t) => fields.some((f) => f.field === "title" && fieldMatches(f, t)))) {
    shown = null;
  }
  // A preview that only repeats what the view already prints says nothing new:
  // the marks there are the reason (its tokens must all show there).
  const seen = words(shownTexts.join(" "));
  if (
    shown &&
    shownTexts.some((t) => previewRepeats(shown!.snippet, t)) &&
    [...shown.tokens].every((t) => seen.includes(words(t)))
  ) {
    shown = null;
  }
  // The conversation answers only a token it was asked (`asksServer`).
  const said = (h: TranscriptHit | null, t: SearchToken) => !!h && asksServer(t) && h.tokens.has(t.text);
  const unseen = q.tokens.filter((t) => !printed(t) && !said(shown, t));
  let field: FieldReason | null = null;
  for (const t of unseen) {
    // A token the conversation holds is that line's (a skipped repeat of the
    // title still marks it there); only a field nothing shows gets a line.
    if (said(hit, t)) continue;
    const f = fields.find((x) => !prints.has(x.field) && FIELD_LABEL[x.field] && fieldMatches(x, t));
    if (f) {
      // The hidden Draft chip names itself, beside the draft's own words.
      const text = f.field === "draftchip" ? (fields.find((x) => x.field === "draft")?.text || f.text) : f.text;
      field = { label: FIELD_LABEL[f.field]!, text };
      break;
    }
  }
  return { hit: shown, field };
}

/**
 * HOW WELL A RESULT MATCHED, for the order while searching (D1608): 0 when a
 * token is in its id or title, 1 when in another printed field (reply,
 * branch, PR, caption, draft, folder, a held message), 2 when only its
 * conversation holds them. Ties keep the List's own order.
 */
export function matchRank(task: Task, q: SearchQuery): number {
  if (q.tokens.length === 0) return 0;
  let best = 2;
  for (const f of searchFields(task)) {
    if (!q.tokens.some((t) => fieldMatches(f, t))) continue;
    if (f.field === "id" || f.field === "title") return 0;
    best = 1;
  }
  return best;
}

/** Key → rank for the rows a search kept; null while not searching. The List
 *  re-orders by it (stable) after its own sort. */
export const SearchRankContext = createContext<ReadonlyMap<string, number> | null>(null);

/** "You" / "Claude" for a message's role. */
export function roleWord(role: string, backend?: string | null): string {
  return role === "assistant" ? agentLabel(backend ?? "claude") : "You";
}

/** The speaker as a glyph (owner: "claude icon or user icon instead of
 *  word"): the task's own agent mark for a reply, a person for a typed
 *  message. The word stays for screen readers and the hover hint. */
export function RoleMark({ role, backend }: { role: string; backend?: string | null }) {
  const who = roleWord(role, backend);
  return (
    <span className="tasks-match-role" role="img" aria-label={who} data-hint={who}>
      {role === "assistant" ? (
        <AgentMark backend={backend} />
      ) : (
        <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth={2}
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          <circle cx="12" cy="8" r="4" />
          <path d="M4 21a8 8 0 0 1 16 0" />
        </svg>
      )}
    </span>
  );
}

/** One matching message, as the thread's own message row draws one: the
 *  ring's seat, the speaker where the state word goes, the snippet (marked,
 *  cut to start near its first mark), the time. A link to its turn when
 *  `href` is given — the whole line is the target. */
export function SearchMatchRow({ role, at, snippet, href, onOpen, backend }: {
  role: string;
  backend?: string | null;
  at: number;
  snippet: string;
  href?: string | null;
  onOpen?: (() => void) | undefined;
}) {
  const q = useSearchQuery();
  return (
    <div className="tasks-msg tasks-msg--match">
      {href && onOpen && (
        <a
          className="tasks-rowlink"
          href={href}
          aria-label={`${roleWord(role, backend)}: ${snippet}`}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            e.preventDefault();
            onOpen();
          }}
        />
      )}
      {/* The speaker stands in the ring's seat, so the snippet starts where an
          opened thread's message text does. */}
      <RoleMark role={role} backend={backend} />
      {/* No caption: it only repeated the line, over the row below. */}
      <span className="tasks-msg-body">
        <Highlight text={leadTrim(snippet, q)} />
      </span>
      <span className="tasks-grow" />
      {at > 0 && (
        <span className="tasks-msg-time" data-hint={new Date(at * 1000).toLocaleString()}>
          {relativeWhen(at)}
        </span>
      )}
    </div>
  );
}

/**
 * The `msg=` anchor a match line opens its chat with: the turn's uuid plus
 * the snippet's words from its first mark on (up to ~40 characters, cut at a
 * word), so the chat centres the matching text itself, not the top of a long
 * turn (platform/lib/msg-anchor) — and the search's tokens, which the chat
 * marks in that exchange. The uuid alone when nothing is marked.
 */
export function landingAnchor(anchor: string, snippet: string, q: SearchQuery): string {
  const first = matchRanges(snippet, q)[0];
  if (!anchor || !first) return anchor;
  let end = Math.min(snippet.length, first[0] + 40);
  const space = snippet.lastIndexOf(" ", end);
  if (end < snippet.length && space > first[1]) end = space;
  // Only the snippet's own cut comes off: an ellipsis INSIDE is the message's
  // own words ("openvpn: … via SSM"), and dropping it left words the chat
  // never says.
  return joinAnchor(
    anchor,
    snippet.slice(first[0], end).replace(/\s*…$/, ""),
    q.tokens.map((t) => t.text),
  );
}

/** WHERE A RESULT'S CHAT OPENS while searching (D1608): its newest message
 *  holding every token it holds, the words marked; null without a
 *  conversation match (the chat opens where it always does). */
export function searchLanding(store: TranscriptStore | null, key: string, q: SearchQuery): string | null {
  const hit = q.tokens.length > 0 ? store?.all().get(key) : undefined;
  return hit && hit.anchor && hit.snippet ? landingAnchor(hit.anchor, hit.snippet, q) || null : null;
}

/** How many matching messages the accordion shows before "Show N more". */
export const MATCHES_SHOWN = 5;
/** How many it fetches at a time, and the most the server lists at all. */
const MATCHES_PAGE = 200;
const MATCHES_MAX = 2000;

type MatchList = TaskSearchMessages["messages"];
/** A settled answer is reused this long: the conversation can grow. */
const MATCH_TTL_MS = 30_000;
const MATCH_CACHE = new Map<string, { messages: MatchList; total: number; at: number }>();

/** A settled answer for `key` still young enough to show, or null. */
function cachedMatches(key: string): { messages: MatchList; total: number } | null {
  const held = MATCH_CACHE.get(key);
  if (!held) return null;
  if (Date.now() - held.at > MATCH_TTL_MS) {
    MATCH_CACHE.delete(key);
    return null;
  }
  return held;
}

/** At most this many accordions ask the server at once. Searching opens every
 *  result (D1646): the List folds rows outside its band, so only those near
 *  the viewport mount and ask — and those queue here rather than landing on
 *  the server as one burst. */
const MATCH_FETCH_LIMIT = 4;
let matchInFlight = 0;
const matchQueue: Array<() => void> = [];

function nextMatchFetch(): void {
  while (matchInFlight < MATCH_FETCH_LIMIT && matchQueue.length > 0) matchQueue.shift()!();
}

/** `run` once a slot is free; an abort while queued drops it unasked. */
function queuedMatchFetch<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(new DOMException("Aborted", "AbortError"));
    const go = () => {
      if (signal?.aborted) return aborted();
      matchInFlight += 1;
      run().then(resolve, reject).finally(() => {
        matchInFlight -= 1;
        nextMatchFetch();
      });
    };
    matchQueue.push(go);
    signal?.addEventListener(
      "abort",
      () => {
        const at = matchQueue.indexOf(go);
        if (at < 0) return;
        matchQueue.splice(at, 1);
        aborted();
      },
      { once: true },
    );
    nextMatchFetch();
  });
}

interface MatchAnswer {
  messages: MatchList;
  total: number;
  /** The server's index is still being built: the list may grow. */
  building: boolean;
  /** The server could not search this conversation. */
  error: boolean;
}

/**
 * THE ACCORDION'S BODY (List, while searching): the messages of this task that
 * hold every token its conversation holds (else every one holding any), as
 * `SearchMatchRow`s — five, then a "Show N more" row. Fetched per (task,
 * query), `MATCHES_PAGE` at a time: "Show N more" counts the server's `total`
 * and fetches the next page when the loaded ones run out (review, PR #2797:
 * the 201st message was unreachable). Only a SETTLED answer is cached (30 s)
 * — one given while the index is still building, or while a pass or the key
 * map is refreshing, is asked again until it settles. A query that changes
 * mid-fetch aborts it.
 */
export function SearchMatchRows({ taskKey, hrefOf, onOpen, backend, fallback }: {
  taskKey: string;
  backend?: string | null;
  /** Drawn until the first answer lands — the row's own preview line, so an
   *  accordion opening as it scrolls in does not flash a loading line. */
  fallback?: ReactNode;
  hrefOf: (anchor: string) => string | null;
  onOpen: (anchor: string) => void;
}) {
  const q = useSearchQuery();
  const sent = serverQuery(q);
  const cacheKey = `${taskKey}\u0000${sent}`;
  const [got, setGot] = useState<MatchAnswer | null>(() => {
    const held = cachedMatches(cacheKey);
    return held ? { ...held, building: false, error: false } : null;
  });
  const [failed, setFailed] = useState(false);
  const [shown, setShown] = useState(MATCHES_SHOWN);
  /** The (task, query) the held answer is for: a page fetched for an older
   *  query must not land on this one's. */
  const current = useRef(cacheKey);
  current.current = cacheKey;
  const [paging, setPaging] = useState(false);
  /** How many messages are held: a catch-up re-ask fetches at least as many,
   *  or the rows "Show more" loaded past the first page went (review, PR #2797). */
  const loadedRef = useRef(0);
  loadedRef.current = got?.messages.length ?? 0;
  useEffect(() => {
    setShown(MATCHES_SHOWN);
    setFailed(false);
    setPaging(false);
    const held = cachedMatches(cacheKey);
    if (held) {
      setGot({ ...held, building: false, error: false });
      return undefined;
    }
    setGot(null);
    loadedRef.current = 0;
    if (!sent) return undefined;
    const ctrl = new AbortController();
    const started = Date.now();
    let timer = 0;
    const ask = (again = false) => {
      const limit = Math.min(Math.max(loadedRef.current, MATCHES_PAGE), MATCHES_MAX);
      queuedMatchFetch(() => searchTaskMessages(taskKey, sent, ctrl.signal, limit, !again), ctrl.signal)
        .then((r) => {
          if (ctrl.signal.aborted) return;
          // An ERROR ends the catch-up (review, #2924): the server may say
          // `building` beside it (an unreadable index), and the loaded rows
          // would sit under "Searching…" for good; none loaded shows the error.
          const answer = { messages: r.messages, total: r.total, building: !!r.building && !r.error, error: !!r.error };
          // A page "Show more" landed while this was out is kept.
          setGot((g) => (g && g.messages.length > answer.messages.length ? { ...answer, messages: g.messages } : answer));
          const catchingUp = (answer.building || !!r.refreshing) && !answer.error;
          if (!catchingUp && !answer.error) {
            if (MATCH_CACHE.size > 200) MATCH_CACHE.clear();
            MATCH_CACHE.set(cacheKey, { messages: r.messages, total: r.total, at: Date.now() });
          } else if (catchingUp && Date.now() - started < BUILDING_POLL_CAP_MS) {
            timer = window.setTimeout(() => ask(true), BUILDING_POLL_MS);
          }
        })
        .catch(() => {
          if (ctrl.signal.aborted) return;
          // A FAILED RE-ASK KEEPS WHAT IS LOADED (review, PR #2797): it only
          // stops catching up. Only a first ask that failed says so.
          if (again && loadedRef.current > 0) {
            setGot((g) => (g ? { ...g, building: false } : g));
            return;
          }
          setFailed(true);
        });
    };
    ask();
    return () => {
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [cacheKey, sent, taskKey]);
  if (failed) return <p className="tasks-msg-error">Could not load the matching messages.</p>;
  if (!got) return fallback ? <>{fallback}</> : <p className="tasks-thread-loading">Loading matching messages…</p>;
  if (got.messages.length === 0) {
    return got.error && !got.building ? (
      <p className="tasks-msg-error">Couldn't search this conversation.</p>
    ) : (
      <p className="tasks-thread-loading">{got.building ? "Searching…" : "No message holds these words."}</p>
    );
  }
  const loaded = got.messages.length;
  const rest = Math.min(Math.max(got.total, loaded), MATCHES_MAX) - shown;
  const more = () => {
    const next = shown + 20;
    setShown(next);
    if (next <= loaded || loaded >= Math.min(got.total, MATCHES_MAX) || paging) return;
    // The loaded page is spent: the next one, then shown from where it was.
    const asked = cacheKey;
    setPaging(true);
    searchTaskMessages(taskKey, sent, undefined, Math.min(loaded + MATCHES_PAGE, MATCHES_MAX))
      .then((r) => {
        if (current.current !== asked) return;
        setGot((g) => (g && r.messages.length > g.messages.length ? { ...g, messages: r.messages, total: r.total } : g));
        const held = MATCH_CACHE.get(asked);
        if (held) MATCH_CACHE.set(asked, { ...held, messages: r.messages, total: r.total });
      })
      .catch(() => {})
      .finally(() => {
        if (current.current === asked) setPaging(false);
      });
  };
  return (
    <>
      {got.messages.slice(0, shown).map((m, i) => (
        <SearchMatchRow
          key={`${m.anchor}-${i}`}
          role={m.role}
          backend={backend}
          at={m.at}
          snippet={m.snippet}
          href={hrefOf(landingAnchor(m.anchor, m.snippet, q))}
          onOpen={() => onOpen(landingAnchor(m.anchor, m.snippet, q))}
        />
      ))}
      {(got.building || (paging && shown > loaded)) && <p className="tasks-thread-loading">Searching…</p>}
      {rest > 0 && (
        <div className="tasks-match-more-row">
          <button
            type="button"
            className="tasks-match-more"
            onClick={(e) => {
              e.stopPropagation();
              more();
            }}
          >
            Show {Math.min(rest, 20)} more
          </button>
        </div>
      )}
    </>
  );
}

/** A FIELD NO ROW PRINTS, as the line a matching message would be: its name
 *  in the speaker's seat, its words marked. */
export function SearchFieldRow({ field }: { field: FieldReason }) {
  return (
    <div className="tasks-msg tasks-msg--match">
      <span className="tasks-match-role tasks-match-field">{field.label}:</span>
      <span className="tasks-msg-body tasks-msg-body--field">
        <Highlight text={field.text} />
      </span>
    </div>
  );
}

/** THE COMPACT VIEWS' REASON (Board, Detailed): nothing when the title says
 *  it; else the conversation's best message with its speaker, or a field's
 *  labelled words — at most two lines (the card's own clamp). Nothing while
 *  not searching. */
export function SearchSnippet({ task, title, className, also, more, hidden }: {
  task: Task;
  title: string;
  className: string;
  /** Fields this card prints beyond the title, id and folder. */
  also?: readonly SearchField[];
  /** The card's other printed lines (a reply, a preview). */
  more?: readonly string[];
  /** Fields it usually prints but not now (`matchReason`'s `hidden`). */
  hidden?: readonly SearchField[];
}) {
  const q = useSearchQuery();
  const hit = useTranscriptHit(task.key);
  const alsoKey = (also ?? []).join(",");
  const moreKey = (more ?? []).join("\u0000");
  const hiddenKey = (hidden ?? []).join(",");
  const why = useMemo(
    () =>
      matchReason(task, q, hit, [title, ...(moreKey ? moreKey.split("\u0000") : [])], {
        compact: true,
        also: alsoKey ? (alsoKey.split(",") as SearchField[]) : [],
        hidden: hiddenKey ? (hiddenKey.split(",") as SearchField[]) : [],
      }),
    [task, q, hit, title, alsoKey, moreKey, hiddenKey],
  );
  if (why.hit) {
    return (
      <span className={className}>
        <RoleMark role={why.hit.role} backend={task.backend} />{" "}
        <Highlight text={leadTrim(why.hit.snippet, q)} />
      </span>
    );
  }
  if (why.field) {
    return (
      <span className={className}>
        <span className="tasks-match-field">{why.field.label}:</span> <Highlight text={why.field.text} />
      </span>
    );
  }
  return null;
}
