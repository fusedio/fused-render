// THE TRANSCRIPT HALF OF THE TASKS SEARCH (owner, 2026-12-09: "add search in
// tasks — transcript and tag search").
//
// The search box filters the listing the page already holds (tasks-lib
// `taskTextMatches`: the row's fields, its tags, its three newest messages).
// Anything said deeper in a conversation is only on disk, so the server keeps
// an index of every transcript's conversation (fused_render/tasks_search.py)
// and this asks it, debounced, for the same words. Its answer joins the text
// half of `taskMatches` as a set of keys; the facets still apply.
//
// A row that matched ONLY there would look like a wrong answer — nothing on it
// says the word — so the page also says why: the server's snippet, one muted
// line under the row (`SearchWhyLine`). The snippets live in a small store the
// page owns (`WhyStore`, handed down once through `SearchWhyContext`), and each
// row subscribes to ITS OWN snippet only: a new answer re-renders the rows
// whose line changed, never the whole list.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { searchTaskTranscripts, type Task } from "@platform/lib/api";
import { isPrNumberQuery, taskTextMatches } from "./tasks-lib";

/** The server's floor: its index is trigram, so fewer characters find nothing. */
export const TRANSCRIPT_MIN_CHARS = 3;
/** Typing pauses this long before a request goes out. */
const DEBOUNCE_MS = 250;
/** While the server's index is still being built or refreshed, ask again
 *  this often… */
const BUILDING_POLL_MS = 2000;
/** …for at most this long per query: a pass that never ends must not mean a
 *  request every two seconds for as long as the page stays open. */
const BUILDING_POLL_CAP_MS = 60_000;

export interface TranscriptSearch {
  /** The query these hits answer (trimmed, lower-cased), "" for none. */
  query: string;
  /** Task key → snippet, or null when nothing was asked or answered. */
  hits: ReadonlyMap<string, string> | null;
  /** The index's first pass has not finished: hits may be partial. */
  building: boolean;
}

const NONE: TranscriptSearch = { query: "", hits: null, building: false };

/** What the server is asked for a search box value, or "" when it is not
 *  asked at all: under three characters, or a bare `#1234`, which names one
 *  pull request exactly and would be a substring search there (`#12` is
 *  inside `#123`). */
export function transcriptQuery(search: string): string {
  const q = search.trim().toLowerCase();
  if (q.length < TRANSCRIPT_MIN_CHARS || isPrNumberQuery(q)) return "";
  return q;
}

function sameHits(a: ReadonlyMap<string, string> | null, b: ReadonlyMap<string, string> | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

/**
 * The server's hits for `search`, or `NONE`. Debounced, the request in flight
 * aborted when the words change, and re-asked every 2 s (for up to a minute)
 * while the index is still building or a pass is refreshing it (an answer read
 * mid-pass may miss what the pass adds) — never after the server reports an
 * error.
 *
 * NO FLICKER WHILE TYPING: the previous answer stays until the next one lands,
 * so a transcript-only row does not vanish and come back on every keystroke.
 * Clearing the box (under three characters) drops it at once, so words typed
 * afterwards never show an old answer before their own. An answer identical
 * to the one held (a building re-poll that found nothing new) changes nothing.
 */
export function useTranscriptSearch(search: string): TranscriptSearch {
  const query = transcriptQuery(search);
  const [state, setState] = useState<TranscriptSearch>(NONE);
  useEffect(() => {
    if (!query) {
      setState(NONE);
      return;
    }
    const ctrl = new AbortController();
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      let res;
      try {
        res = await searchTaskTranscripts(query, ctrl.signal);
      } catch {
        // An older server (404) or a failed read: the page still has its own
        // filter, which is what it had before this existed.
        if (!ctrl.signal.aborted) setState({ query, hits: null, building: false });
        return;
      }
      if (ctrl.signal.aborted) return;
      const hits = new Map(res.hits.map((h) => [h.key, h.snippet]));
      const building = res.building && !res.error;
      const again = building || (!!res.refreshing && !res.error);
      setState((cur) =>
        cur.query === query && cur.building === building && sameHits(cur.hits, hits)
          ? cur
          : { query, hits, building },
      );
      if (again && Date.now() - started < BUILDING_POLL_CAP_MS) {
        timer = setTimeout(() => void ask(), BUILDING_POLL_MS);
      }
    };
    timer = setTimeout(() => void ask(), DEBOUNCE_MS);
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [query]);
  return query ? state : NONE;
}

/** Key → snippet for the rows that matched ONLY in their transcript — the
 *  rows that need the why line. A row whose own fields hold the words says so
 *  already, and gets nothing. */
export function transcriptOnly(
  tasks: readonly Task[],
  search: TranscriptSearch,
): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  if (!search.hits || !search.query) return out;
  for (const t of tasks) {
    const snippet = search.hits.get(t.key);
    if (snippet && !taskTextMatches(t, search.query)) out.set(t.key, snippet);
  }
  return out;
}

/**
 * THE PAGE'S SNIPPETS, one store per Tasks page (the page and the rail's card
 * can both be mounted, each with its own search). A row reads one string — its
 * query and snippet joined, "" for no line — so `useSyncExternalStore` wakes
 * exactly the rows whose line changed.
 */
export class WhyStore {
  private query = "";
  private why: ReadonlyMap<string, string> = new Map();
  private readonly subs = new Set<() => void>();

  /** Replace the snippets; a no-op (no notification) when nothing changed. */
  set(query: string, why: ReadonlyMap<string, string>): void {
    if ((why.size === 0 || query === this.query) && sameHits(this.why, why)) return;
    this.query = query;
    this.why = why;
    for (const fn of this.subs) fn();
  }

  /** `query \0 snippet` for one row, or "". */
  line(key: string): string {
    const snippet = this.why.get(key);
    return snippet ? `${this.query}\u0000${snippet}` : "";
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
export function useSearchWhy(key: string): { query: string; snippet: string } | null {
  const store = useContext(SearchWhyContext);
  const read = useCallback(() => (store ? store.line(key) : ""), [store, key]);
  const line = useSyncExternalStore(store ? store.subscribe : NO_SUBSCRIBE, store ? read : NO_LINE);
  if (!line) return null;
  const cut = line.indexOf("\u0000");
  return { query: line.slice(0, cut), snippet: line.slice(cut + 1) };
}

/** `text` cut into plain runs and case-folded matches of `query`. */
export function markRuns(text: string, query: string): { text: string; hit: boolean }[] {
  const q = query.toLowerCase();
  if (!q) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  // Only when folding kept every offset (it does for nearly all text); else
  // the line is drawn plain rather than marked in the wrong place.
  if (lower.length !== text.length) return [{ text, hit: false }];
  const runs: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (let i = lower.indexOf(q); i >= 0; i = lower.indexOf(q, i + q.length)) {
    if (i > at) runs.push({ text: text.slice(at, i), hit: false });
    runs.push({ text: text.slice(i, i + q.length), hit: true });
    at = i + q.length;
  }
  if (at < text.length) runs.push({ text: text.slice(at), hit: false });
  return runs;
}

/** At most this many characters of context before the first match: the line
 *  ellipsises its END, so a match far in would be cut off where nobody sees it. */
export const WHY_LEAD_CHARS = 24;

/** `text` cut so its first match of `query` starts near the left: at most
 *  `WHY_LEAD_CHARS` before it, from a word boundary, led by "…". */
export function leadTrim(text: string, query: string): string {
  const at = text.toLowerCase().indexOf(query.toLowerCase());
  if (!query || at <= WHY_LEAD_CHARS) return text;
  let from = at - WHY_LEAD_CHARS;
  const space = text.indexOf(" ", from);
  if (space >= 0 && space < at) from = space + 1;
  return "…" + text.slice(from);
}

/** THE WHY LINE: one muted, ellipsised line quoting where the words were
 *  said, the words marked the way the Explorer's search marks a hit
 *  (`.search-mark`). */
export function SearchWhyLine({ query, snippet, className }: {
  query: string;
  snippet: string;
  className: string;
}) {
  // The server collapses whitespace in a snippet, so the words are marked the
  // same way: `a  b` typed still finds `a b` in the line.
  const shown = query.replace(/\s+/g, " ");
  return (
    // A span, not a <p>: the Board card that draws it is a <button>, which
    // holds phrasing content only. The stylesheet makes it a line.
    <span className={className}>
      {markRuns(leadTrim(snippet, shown), shown).map((r, i) =>
        r.hit ? <mark key={i} className="search-mark">{r.text}</mark> : r.text,
      )}
    </span>
  );
}
