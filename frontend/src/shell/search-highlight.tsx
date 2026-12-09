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
  idTokens,
  matchSpans,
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
  return markRuns(text, q).map(({ text: t, hit }) => ({ text: t, hit }));
}

function markRuns(text: string, q: SearchQuery): { text: string; hit: boolean; tokens: number[] }[] {
  const spans = matchSpans(text, q);
  if (spans.length === 0) return [{ text, hit: false, tokens: [] }];
  const runs: { text: string; hit: boolean; tokens: number[] }[] = [];
  let at = 0;
  for (const { start, end, tokens } of spans) {
    if (start > at) runs.push({ text: text.slice(at, start), hit: false, tokens: [] });
    runs.push({ text: text.slice(start, end), hit: true, tokens });
    at = end;
  }
  if (at < text.length) runs.push({ text: text.slice(at), hit: false, tokens: [] });
  return runs;
}

/**
 * `text`, with every match of the page's search marked. `id` makes it an id
 * chip: the whole text is marked when an id-shaped token names that number
 * (`t1` marks the chip printed `T001`). `query` overrides the context.
 *
 * Every mark carries `data-tok` — the indexes of the tokens it shows — so the
 * page can measure, after layout, which tokens a row shows VISIBLY (a mark an
 * ellipsis cut off does not count; Scheduled `useHiddenMarks`).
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
  const runs = markRuns(s, q);
  const named = id ? idTokens(q, id.kind, id.n) : [];
  if (named.length > 0) {
    const all = [...new Set([...named, ...runs.flatMap((r) => r.tokens)])];
    return <mark className="search-mark" data-tok={all.join(" ")}>{s}</mark>;
  }
  if (runs.length === 1 && !runs[0]!.hit) return <>{s}</>;
  return (
    <>
      {runs.map((r, i) =>
        r.hit
          ? <mark key={i} className="search-mark" data-tok={r.tokens.join(" ")}>{r.text}</mark>
          : <Fragment key={i}>{r.text}</Fragment>,
      )}
    </>
  );
}
