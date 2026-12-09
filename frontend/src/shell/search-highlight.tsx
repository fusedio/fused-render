// THE SEARCH'S MARKS, ONE COMPONENT FOR EVERY VIEW (owner, 2026-12-09: "when
// they match it should show up highlighted"). The Tasks page parses its search
// box once (platform/lib/search-query `parseSearch`) and hands the tokens down
// through `SearchQueryContext`; every place a view prints a searchable word
// wraps it in `<Highlight>`, which marks exactly what the filter matched with
// the Explorer's own `.search-mark`.
//
// A LEAF READS THE CONTEXT, not the row: a keystroke re-renders the marks, and
// a row whose props did not move stays memoised. With the box empty the
// component renders the bare string — the same text node as before, no wrapper
// element, so a resting page has no visual or layout difference at all.
import { createContext, Fragment, useContext } from "react";
import {
  EMPTY_QUERY,
  idHit,
  matchRanges,
  type IdKind,
  type SearchQuery,
} from "@platform/lib/search-query";

/** The page's parsed search; empty outside the Tasks page. */
export const SearchQueryContext = createContext<SearchQuery>(EMPTY_QUERY);

/** The page's parsed search, for a caller that needs it beyond marking text. */
export function useSearchQuery(): SearchQuery {
  return useContext(SearchQueryContext);
}

/** `text` split into plain runs and marked ones, for `q`. Exported for tests. */
export function highlightRuns(text: string, q: SearchQuery): { text: string; hit: boolean }[] {
  const ranges = matchRanges(text, q);
  if (ranges.length === 0) return [{ text, hit: false }];
  const runs: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (const [s, e] of ranges) {
    if (s > at) runs.push({ text: text.slice(at, s), hit: false });
    runs.push({ text: text.slice(s, e), hit: true });
    at = e;
  }
  if (at < text.length) runs.push({ text: text.slice(at), hit: false });
  return runs;
}

/**
 * `text`, with every match of the page's search marked. `id` makes it an id
 * chip: the whole text is marked when an id-shaped token names that number
 * (`t1` marks the chip printed `T001`). `query` overrides the context (the why
 * line marks the words its own answer was for).
 */
export function Highlight({ text, id, query }: {
  text: string | null | undefined;
  id?: { kind: IdKind; n: number | null };
  query?: SearchQuery;
}) {
  const ctx = useContext(SearchQueryContext);
  const q = query ?? ctx;
  const s = text ?? "";
  if (q.tokens.length === 0 || !s) return <>{s}</>;
  if (id && idHit(q, id.kind, id.n)) return <mark className="search-mark">{s}</mark>;
  const runs = highlightRuns(s, q);
  if (runs.length === 1 && !runs[0]!.hit) return <>{s}</>;
  return (
    <>
      {runs.map((r, i) =>
        r.hit ? <mark key={i} className="search-mark">{r.text}</mark> : <Fragment key={i}>{r.text}</Fragment>,
      )}
    </>
  );
}
