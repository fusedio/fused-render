// THE TRANSCRIPT HALF OF THE TASKS SEARCH (owner, 2026-12-09: "add search in
// tasks — transcript and tag search").
//
// The search box filters the listing the page already holds (tasks-lib
// `tokenOnTask`: everything a row shows). Anything said deeper in a
// conversation is only on disk, so the server keeps an index of every
// transcript's conversation (fused_render/tasks_search.py) and this asks it,
// debounced, for the same tokens. Its answer says, per task, WHICH tokens the
// conversation holds; `taskMatches` lets a token be satisfied by the row or by
// that answer, and every token must be.
//
// A row kept only thanks to its conversation would look like a wrong answer —
// nothing on it says the word — so the page also says why: "In conversation:
// …snippet… · N matches", one muted line under the row (`SearchWhyLine`). The
// lines live in a small store the page owns (`WhyStore`, handed down once
// through `SearchWhyContext`), and each row subscribes to ITS OWN line only: a
// new answer re-renders the rows whose line changed, never the whole list.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { searchTaskTranscripts, type Task } from "@platform/lib/api";
import { leadTrim, serverQuery, type SearchQuery } from "@platform/lib/search-query";
import { parsedSearch, tokenOnTask, type TranscriptHits } from "./tasks-lib";
import { Highlight, useSearchQuery } from "./search-highlight";

/** Typing pauses this long before a request goes out. */
const DEBOUNCE_MS = 250;
/** While the server's index is still being built or refreshed, ask again
 *  this often… */
const BUILDING_POLL_MS = 2000;
/** …for at most this long per query: a pass that never ends must not mean a
 *  request every two seconds for as long as the page stays open. */
const BUILDING_POLL_CAP_MS = 60_000;

/** One task's answer: the snippet, how many of its messages matched, and the
 *  token texts its conversation holds. */
export interface TranscriptHit {
  snippet: string;
  count: number;
  tokens: ReadonlySet<string>;
}

export interface TranscriptSearch {
  /** What was sent (`serverQuery`), "" for nothing. */
  query: string;
  /** Task key → its answer, or null when nothing was asked or answered. */
  hits: ReadonlyMap<string, TranscriptHit> | null;
  /** The index's first pass has not finished: hits may be partial. */
  building: boolean;
  /** Something is still coming: a request in flight, or a building /
   *  refreshing index that will be asked again. */
  busy: boolean;
}

const NONE: TranscriptSearch = { query: "", hits: null, building: false, busy: false };

/** The per-token view `taskMatches` reads. */
export function transcriptTokens(search: TranscriptSearch): TranscriptHits | null {
  const hits = search.hits;
  return hits ? { get: (key) => hits.get(key)?.tokens } : null;
}

function sameHits(
  a: ReadonlyMap<string, TranscriptHit> | null,
  b: ReadonlyMap<string, TranscriptHit> | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [k, v] of a) {
    const w = b.get(k);
    if (!w || w.snippet !== v.snippet || w.count !== v.count || w.tokens.size !== v.tokens.size) return false;
    for (const t of v.tokens) if (!w.tokens.has(t)) return false;
  }
  return true;
}

/**
 * The server's answer for `search`, or `NONE`. Debounced, the request in
 * flight aborted when the words change, and re-asked every 2 s (for up to a
 * minute) while the index is still building or a pass is refreshing it — never
 * after the server reports an error.
 *
 * NO FLICKER WHILE TYPING: the previous answer stays until the next one lands,
 * so a transcript-only row does not vanish and come back on every keystroke.
 * Clearing the box (no token of three characters left) drops it at once, so
 * words typed afterwards never show an old answer before their own. An answer
 * identical to the one held (a re-poll that found nothing new) changes nothing.
 */
export function useTranscriptSearch(search: string): TranscriptSearch {
  const query = serverQuery(parsedSearch(search));
  const [state, setState] = useState<TranscriptSearch>(NONE);
  useEffect(() => {
    if (!query) {
      setState(NONE);
      return;
    }
    const ctrl = new AbortController();
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    setState((cur) => (cur.busy ? cur : { ...cur, busy: true }));
    const ask = async () => {
      let res;
      try {
        res = await searchTaskTranscripts(query, ctrl.signal);
      } catch {
        // An older server (404) or a failed read: the page still has its own
        // filter, which is what it had before this existed.
        if (!ctrl.signal.aborted) setState({ query, hits: null, building: false, busy: false });
        return;
      }
      if (ctrl.signal.aborted) return;
      const tokens = res.tokens ?? [];
      const hits = new Map<string, TranscriptHit>();
      for (const h of res.hits) {
        hits.set(h.key, {
          snippet: h.snippet,
          count: h.count ?? 1,
          // Index → token text: the server parsed what `serverQuery` sent, so
          // its tokens are the page's own (`parseSearch` texts).
          tokens: new Set((h.tokens ?? tokens.map((_, i) => i)).map((i) => tokens[i]!).filter(Boolean)),
        });
      }
      const building = res.building && !res.error;
      const again = (building || (!!res.refreshing && !res.error)) && Date.now() - started < BUILDING_POLL_CAP_MS;
      setState((cur) =>
        cur.query === query && cur.building === building && cur.busy === again && sameHits(cur.hits, hits)
          ? cur
          : { query, hits, building, busy: again },
      );
      if (again) timer = setTimeout(() => void ask(), BUILDING_POLL_MS);
    };
    timer = setTimeout(() => void ask(), DEBOUNCE_MS);
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [query]);
  return query ? state : NONE;
}

/**
 * A LOADING MARK THAT NEVER FLASHES (NN/g response-time limits): `active` must
 * hold for `delay` ms before this turns on — an answer faster than that shows
 * nothing at all — and once on it stays on for at least `min` ms, so it never
 * blinks for a frame.
 */
export function useDelayedFlag(active: boolean, delay = 300, min = 400): boolean {
  const [on, setOn] = useState(false);
  const since = useRef(0);
  useEffect(() => {
    if (active && !on) {
      const t = setTimeout(() => {
        since.current = Date.now();
        setOn(true);
      }, delay);
      return () => clearTimeout(t);
    }
    if (!active && on) {
      const left = min - (Date.now() - since.current);
      if (left <= 0) {
        setOn(false);
        return undefined;
      }
      const t = setTimeout(() => setOn(false), left);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [active, on, delay, min]);
  return on;
}

export interface WhyLine {
  snippet: string;
  count: number;
}

/** Key → why line for the rows some token of `q` found ONLY in their
 *  conversation — the rows that need the line. A row whose own fields hold
 *  every token says so already, and gets nothing. */
export function transcriptOnly(
  tasks: readonly Task[],
  search: TranscriptSearch,
  q: SearchQuery,
): ReadonlyMap<string, WhyLine> {
  const out = new Map<string, WhyLine>();
  if (!search.hits || q.tokens.length === 0) return out;
  for (const t of tasks) {
    const hit = search.hits.get(t.key);
    if (!hit) continue;
    if (q.tokens.some((tok) => hit.tokens.has(tok.text) && !tokenOnTask(t, tok))) {
      out.set(t.key, { snippet: hit.snippet, count: hit.count });
    }
  }
  return out;
}

/**
 * THE PAGE'S WHY LINES, one store per Tasks page (the page and the rail's
 * card can both be mounted, each with its own search). A row reads one string
 * — its count and snippet joined, "" for no line — so `useSyncExternalStore`
 * wakes exactly the rows whose line changed.
 */
export class WhyStore {
  private why: ReadonlyMap<string, WhyLine> = new Map();
  private readonly subs = new Set<() => void>();

  /** Replace the lines; a no-op (no notification) when nothing changed. */
  set(why: ReadonlyMap<string, WhyLine>): void {
    if (why.size === this.why.size) {
      let same = true;
      for (const [k, v] of why) {
        const w = this.why.get(k);
        if (!w || w.snippet !== v.snippet || w.count !== v.count) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    this.why = why;
    for (const fn of this.subs) fn();
  }

  /** `count \0 snippet` for one row, or "". */
  line(key: string): string {
    const w = this.why.get(key);
    return w ? `${w.count}\u0000${w.snippet}` : "";
  }

  subscribe = (fn: () => void): (() => void) => {
    this.subs.add(fn);
    return () => {
      this.subs.delete(fn);
    };
  };
}

/** Null outside the Tasks page (a borrowed row in Recent chats): no line. */
export const SearchWhyContext = createContext<WhyStore | null>(null);

const NO_LINE = () => "";
const NO_SUBSCRIBE = () => () => {};

/** This row's why line, or null. Re-renders the row only when ITS line moves. */
export function useSearchWhy(key: string): WhyLine | null {
  const store = useContext(SearchWhyContext);
  const read = useCallback(() => (store ? store.line(key) : ""), [store, key]);
  const line = useSyncExternalStore(store ? store.subscribe : NO_SUBSCRIBE, store ? read : NO_LINE);
  if (!line) return null;
  const cut = line.indexOf("\u0000");
  return { count: Number(line.slice(0, cut)), snippet: line.slice(cut + 1) };
}

/** "1 match" / "12 matches". */
export function matchCountLabel(count: number): string {
  return `${count} ${count === 1 ? "match" : "matches"}`;
}

/** THE WHY LINE: "In conversation: …snippet… · N matches", one muted line,
 *  the snippet cut to start near its first match (its end ellipsises) and
 *  every token marked like everywhere else on the page. */
export function SearchWhyLine({ line, className }: { line: WhyLine; className: string }) {
  const q = useSearchQuery();
  return (
    // A span, not a <p>: the Board card that draws it is a <button>, which
    // holds phrasing content only. The stylesheet makes it a line.
    <span className={className}>
      <span className="tasks-why-label">In conversation: </span>
      <Highlight text={leadTrim(line.snippet, q)} />
      <span className="tasks-why-count"> · {matchCountLabel(line.count)}</span>
    </span>
  );
}
