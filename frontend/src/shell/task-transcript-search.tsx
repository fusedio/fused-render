// THE TRANSCRIPT HALF OF THE TASKS SEARCH, AND EVERY ROW'S "WHY" (owner,
// 2026-12-09: "add search in tasks — transcript and tag search"; "when they
// match it should show up highlighted").
//
// The search box filters the listing the page already holds (tasks-lib
// `searchFields`: only text a view prints). Anything said deeper in a
// conversation is only on disk, so the server keeps an index of every
// transcript's conversation (fused_render/tasks_search.py) and this asks it,
// debounced, for the same tokens. Its answer says, per task, WHICH tokens the
// conversation holds; `taskMatches` lets a token be satisfied by the row or by
// that answer, and every token must be.
//
// EVERY KEPT ROW SAYS WHY, IN THE VIEW IT IS IN. A view marks what it prints
// (search-highlight `<Highlight>`); when a token was found in something the
// view does not show — the reply a Board card leaves out, a message, a branch,
// a pasted session id, or only the conversation — the row adds one muted line
// naming the field ("Reply: …", "Branch: …", "In conversation: … · 3
// messages", `whyLine`). The server's answers live in a small store the page
// owns (`TranscriptStore`, handed down once through `TranscriptContext`), and
// each row subscribes to ITS OWN answer only.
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
} from "react";
import { searchTaskTranscripts, type Task } from "@platform/lib/api";
import {
  fieldFind,
  leadTrim,
  serverQuery,
  serverTokens,
  type SearchQuery,
  type SearchToken,
} from "@platform/lib/search-query";
import { fieldMatches, searchFields, type SearchField, type TranscriptHits } from "./tasks-lib";
import { Highlight, useSearchQuery } from "./search-highlight";

/** Typing pauses this long before a request goes out. */
const DEBOUNCE_MS = 250;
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
}

export interface TranscriptSearch {
  /** The `serverQuery` these hits answer, "" for none. */
  query: string;
  /** Task key → its answer, or null when nothing was asked or answered. */
  hits: ReadonlyMap<string, TranscriptHit> | null;
  /** The index's first pass has not finished: hits may be partial. */
  building: boolean;
  /** A request is on the wire right now (not the debounce before it). */
  inFlight: boolean;
}

const NONE: TranscriptSearch = { query: "", hits: null, building: false, inFlight: false };

/** The per-token view `taskMatches` reads. */
export function transcriptTokens(search: TranscriptSearch): TranscriptHits | null {
  const hits = search.hits;
  return hits ? { get: (key) => hits.get(key)?.tokens } : null;
}

function sameHit(v: TranscriptHit, w: TranscriptHit | undefined): boolean {
  if (!w || w.snippet !== v.snippet || w.count !== v.count || w.tokens.size !== v.tokens.size) return false;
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
 * to a minute) while the index is still being BUILT, and once more after a
 * refreshing pass (an incremental pass over a live history is nearly always
 * running; re-asking until it stopped kept the spinner up for seconds) — never
 * after the server reports an error.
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
    let refreshedOnce = false;
    const ask = async () => {
      setState((cur) => (cur.inFlight ? cur : { ...cur, inFlight: true }));
      let res;
      try {
        res = await searchTaskTranscripts(query, ctrl.signal);
      } catch {
        // An older server (404) or a failed read: the page still has its own
        // filter, which is what it had before this existed.
        if (!ctrl.signal.aborted) setState({ query, hits: null, building: false, inFlight: false });
        return;
      }
      if (ctrl.signal.aborted) return;
      const hits = new Map<string, TranscriptHit>();
      for (const h of res.hits) {
        hits.set(h.key, {
          snippet: h.snippet,
          count: h.count ?? 0,
          // Index → token: the server parsed what `serverQuery` sent, in order.
          tokens: new Set((h.tokens ?? asked.map((_, i) => i)).map((i) => asked[i]!).filter(Boolean)),
        });
      }
      const building = res.building && !res.error;
      setState((cur) =>
        cur.query === query && cur.building === building && !cur.inFlight && sameHits(cur.hits, hits)
          ? cur
          : { query, hits, building, inFlight: false },
      );
      const within = Date.now() - started < BUILDING_POLL_CAP_MS;
      if (building && within) {
        timer = setTimeout(() => void ask(), BUILDING_POLL_MS);
      } else if (res.refreshing && !res.error && !refreshedOnce && within) {
        refreshedOnce = true;
        timer = setTimeout(() => void ask(), BUILDING_POLL_MS);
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

  /** `count \0 snippet \0 token \u0001 token…` for one row, or "". */
  line(key: string): string {
    const h = this.hits.get(key);
    return h ? `${h.count}\u0000${h.snippet}\u0000${[...h.tokens].join("\u0001")}` : "";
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

function useTranscriptHit(key: string): TranscriptHit | null {
  const store = useContext(TranscriptContext);
  const read = useCallback(() => (store ? store.line(key) : ""), [store, key]);
  const line = useSyncExternalStore(store ? store.subscribe : NO_SUBSCRIBE, store ? read : NO_LINE);
  return useMemo(() => {
    if (!line) return null;
    const [count, snippet, tokens] = line.split("\u0000");
    return {
      count: Number(count),
      snippet: snippet ?? "",
      tokens: new Set((tokens ?? "").split("\u0001").filter(Boolean)),
    };
  }, [line]);
}

// ---- why a row is here -------------------------------------------------------

/** What each view prints of a task, by `SearchField`. A row adds "folder" when
 *  its chip is drawn, "pr" when its PR chip is (`withFields`). */
export const LIST_FIELDS: ReadonlySet<SearchField> = new Set(["id", "title", "reply", "caption", "draftchip"]);
export const BOARD_FIELDS: ReadonlySet<SearchField> = new Set(["id", "title", "caption", "draftchip"]);
export const CARDS_FIELDS: ReadonlySet<SearchField> = new Set(["id", "title", "caption", "draftchip"]);
/** The Detailed card: its preview, branch and folder are drawn only sometimes
 *  (`withFields`). */
export const DETAILED_FIELDS: ReadonlySet<SearchField> = new Set(["id", "title", "caption", "pr"]);

const WITH_CACHE = new Map<string, ReadonlySet<SearchField>>();

/** `base` plus the fields a row draws only sometimes — one stable set per
 *  combination, so a row's memo is not broken by a fresh Set each render. */
export function withFields(base: ReadonlySet<SearchField>, extra: Partial<Record<SearchField, boolean>>): ReadonlySet<SearchField> {
  const add = (Object.keys(extra) as SearchField[]).filter((k) => extra[k]).sort();
  if (add.length === 0) return base;
  const key = [...base].sort().join(",") + "+" + add.join(",");
  let hit = WITH_CACHE.get(key);
  if (!hit) {
    hit = new Set([...base, ...add]);
    WITH_CACHE.set(key, hit);
  }
  return hit;
}

/** The List row's reply is clamped to the tail of the row: a mark that starts
 *  past this many characters is off the edge, and counts as not shown. */
export const REPLY_SHOWN_CHARS = 60;

/** The why line's fields, in the order they are offered, and their labels. */
const WHY_ORDER: readonly [SearchField, string][] = [
  ["reply", "Reply"],
  ["title", "Title"],
  ["preview", "Message"],
  ["message", "Message"],
  ["draft", "Draft"],
  ["caption", "Status"],
  ["folder", "Folder"],
  ["branch", "Branch"],
  ["pr", "PR"],
  ["session", "Session"],
];

export interface WhyLine {
  label: string;
  text: string;
  /** For "In conversation": messages holding every token it holds. */
  count?: number;
}

/**
 * WHY THIS ROW IS HERE, when what the view prints does not show it: the
 * tokens no printed field of `shown` marks (the reply only within its first
 * `REPLY_SHOWN_CHARS`), said by the first other field that holds them all,
 * else by the conversation, else by whichever says the most. Null when every
 * token is visibly marked — or nothing can say it.
 */
export function whyLine(
  task: Task,
  q: SearchQuery,
  shown: ReadonlySet<SearchField>,
  hit: TranscriptHit | null,
): WhyLine | null {
  if (q.tokens.length === 0) return null;
  const fields = searchFields(task);
  const visible = (t: SearchToken) =>
    fields.some((f) =>
      shown.has(f.field)
      && fieldMatches(f, t)
      && (f.field !== "reply" || fieldFind(f.folded, t) <= REPLY_SHOWN_CHARS));
  const missing = q.tokens.filter((t) => !visible(t));
  if (missing.length === 0) return null;
  let best: { line: WhyLine; covers: number } | null = null;
  for (const [field, label] of WHY_ORDER) {
    if (field !== "reply" && shown.has(field)) continue;
    for (const f of fields) {
      if (f.field !== field) continue;
      const covers = missing.filter((t) => fieldMatches(f, t)).length;
      if (covers === missing.length) return { label, text: f.text };
      if (covers > 0 && (!best || covers > best.covers)) best = { line: { label, text: f.text }, covers };
    }
  }
  if (hit) {
    const covers = missing.filter((t) => hit.tokens.has(t.text)).length;
    if (covers === missing.length || (covers > 0 && (!best || covers > best.covers))) {
      return { label: "In conversation", text: hit.snippet, count: hit.count };
    }
  }
  return best?.line ?? null;
}

/** This row's why line in a view that prints `shown`, or null. Re-renders
 *  when the query or this row's own transcript answer moves. */
export function useSearchWhy(task: Task, shown: ReadonlySet<SearchField>): WhyLine | null {
  const q = useSearchQuery();
  const hit = useTranscriptHit(task.key);
  return useMemo(() => whyLine(task, q, shown, hit), [task, q, shown, hit]);
}

/** "1 message" / "12 messages". */
export function messageCountLabel(count: number): string {
  return `${count} ${count === 1 ? "message" : "messages"}`;
}

/** THE WHY LINE: "<Field>: …excerpt…" (and "· N messages" for the
 *  conversation), one muted line, the excerpt cut to start near its first
 *  match (its end ellipsises) and every token marked like everywhere else. */
export function SearchWhyLine({ line, className }: { line: WhyLine; className: string }) {
  const q = useSearchQuery();
  return (
    // A span, not a <p>: the Board card that draws it is a <button>, which
    // holds phrasing content only. The stylesheet makes it a line.
    <span className={className}>
      <span className="tasks-why-label">{line.label}: </span>
      <Highlight text={leadTrim(line.text, q)} />
      {line.count ? <span className="tasks-why-count"> · {messageCountLabel(line.count)}</span> : null}
    </span>
  );
}

/** The search field's right padding: what its status seat holds — the
 *  spinner (12 + 4), the count ("1,234 tasks" at 11px, ~6 px a character),
 *  the clear button (20) — and 8 px of daylight. */
export function searchStatusWidth(count: number | null, searching: boolean, clear: boolean): number {
  const countChars = count === null ? 0 : `${count} ${count === 1 ? "task" : "tasks"}`.length;
  return 8 + (searching ? 16 : 0) + Math.ceil(countChars * 6.2) + (count !== null ? 4 : 0) + (clear ? 20 : 0);
}
