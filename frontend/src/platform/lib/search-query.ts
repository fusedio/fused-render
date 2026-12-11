// THE TASKS SEARCH'S LANGUAGE (owner, 2026-12-09: "search doesn't search
// everything … when they match it should show up highlighted"). One parse, one
// fold and one matcher, shared by the filter (shell/tasks-lib `taskMatches`),
// the highlight every view draws (shell/search-highlight.tsx) and the request
// the transcript search sends — so a row is kept, and marked, by exactly the
// same tokens.
//
//   * Whitespace splits words; `"a quoted run"` is one exact phrase (an
//     unclosed quote runs to the end, so the box reads sensibly mid-typing).
//   * Every token must match somewhere on the task, in any order and any field.
//   * A token under three characters matches only at the START of a word (the
//     string's start, or after a character that is not a letter or digit), as
//     a prefix: "up" finds "updated", "Up" and the "up" of "pop-up", never
//     "cleanup"; "fi" finds "fix"; "1" finds "1st", never "T001". Longer
//     tokens are substrings. The filter and the marks use the one `find`, so a
//     row is never kept by a match the marks would not show, nor the reverse.
//   * Case- and diacritic-insensitive: `fold` lower-cases and strips combining
//     marks (NFD), so "cafe" finds "Café".
//   * ID-SHAPED tokens also compare numerically: `T001`, `t1`, `task-001`,
//     `TASK-1` and a zero-padded `001` all name TASK-001 (the printed `T001`
//     is not text a substring could find); `msg-3` / `MSG-003` names that
//     message. A plain `1` is NOT an id (it would match every row), only text.
//   * `#123` is PR 123 and never 1234 — as a PR, and in text too: `#123`
//     inside "#1234" is not a match (`fieldHas`).
//   * The query is cut at `MAX_QUERY_CHARS`.
//
// Pure: no React, no task shape. The server (fused_render/tasks_search.py
// `parse_query`) parses the same way.

/** The longest query honoured; the rest is ignored (the server cuts the same). */
export const MAX_QUERY_CHARS = 200;
/** The transcript index is trigram: a token must be this long to ask it. */
export const SERVER_TOKEN_MIN = 3;

export type IdKind = "task" | "message" | "pr";

export interface SearchToken {
  /** Folded text, matched as a substring of folded fields. */
  text: string;
  /** As typed, lower-cased but NOT accent-stripped: what the server is sent
   *  (an index without `remove_diacritics` needs the accents). */
  raw: string;
  /** Under three characters: matches at word starts only (a prefix). */
  short: boolean;
  /** Typed in quotes. */
  phrase: boolean;
  /** Set for an id-shaped token: what it names, by number. */
  id?: { kind: IdKind; n: number };
}

export interface SearchQuery {
  tokens: SearchToken[];
}

export const EMPTY_QUERY: SearchQuery = { tokens: [] };

const ASCII = /^[\x00-\x7f]*$/;
const MARKS = /\p{M}+/gu;

/** Lower-cased, combining marks stripped. ASCII skips the normalisation. */
export function fold(s: string): string {
  if (ASCII.test(s)) return s.toLowerCase();
  return s.normalize("NFD").replace(MARKS, "").toLowerCase();
}

const TASK_ID = /^(?:t|task-?)(\d{1,7})$/;
const PADDED = /^(0\d{0,6})$/;
const MSG_ID = /^(?:m|msg-?)(\d{1,7})$/;
const PR_ID = /^#(\d{1,7})$/;

function idOf(text: string): SearchToken["id"] {
  let m = PR_ID.exec(text);
  if (m) return { kind: "pr", n: Number(m[1]) };
  m = TASK_ID.exec(text) ?? PADDED.exec(text);
  if (m) return { kind: "task", n: Number(m[1]) };
  m = MSG_ID.exec(text);
  if (m) return { kind: "message", n: Number(m[1]) };
  return undefined;
}

const TOKEN = /"([^"]*)"?|(\S+)/g;

/** The tokens of a search box value. Duplicates collapse; empty quotes and
 *  whitespace runs vanish. */
export function parseSearch(raw: string): SearchQuery {
  const tokens: SearchToken[] = [];
  const seen = new Set<string>();
  for (const m of raw.slice(0, MAX_QUERY_CHARS).matchAll(TOKEN)) {
    const phrase = m[1] !== undefined;
    const typed = phrase ? m[1]!.replace(/\s+/g, " ").trim() : m[2]!;
    const text = fold(typed);
    if (!text || seen.has((phrase ? '"' : "") + text)) continue;
    seen.add((phrase ? '"' : "") + text);
    const id = phrase ? undefined : idOf(text);
    const token: SearchToken = { text, raw: typed.toLowerCase(), phrase, short: [...text].length < SERVER_TOKEN_MIN };
    tokens.push(id ? { ...token, id } : token);
  }
  return { tokens };
}

/** The query's canonical spelling: what it means, not how it was typed (a
 *  trailing space or a doubled one spells the same). The page memoises on it. */
export function queryKey(q: SearchQuery): string {
  return q.tokens.map((t) => (t.phrase ? `"${t.raw}"` : t.raw)).join(" ");
}

/** The tokens the transcript index is asked: long enough for a trigram, and
 *  not a PR number (`#123` is exact; a substring search would find `#1234`).
 *  Other id-shaped tokens go too — `t800` or `m365` may be words in a
 *  conversation; the page ORs the id match and the text match. */
export function serverTokens(q: SearchQuery): SearchToken[] {
  return q.tokens.filter(asksServer);
}

/** Is `t` one the transcript index is asked — and so one its answer may
 *  satisfy? A PR token never is, even when a quoted twin with the same text
 *  was asked (`"#123"` finds "#1234"; `#123` must not). */
export function asksServer(t: SearchToken): boolean {
  return !t.short && t.id?.kind !== "pr";
}

/** What the transcript search is sent for `q`, or "" when nothing is asked:
 *  the server tokens as typed (accents kept, the server folds if its index
 *  does), a phrase in quotes, in order. The server parses it back into the
 *  same tokens in the same order, so a hit's token indexes are `serverTokens`'. */
export function serverQuery(q: SearchQuery): string {
  return serverTokens(q)
    .map((t) => (t.phrase || /\s/.test(t.raw) ? `"${t.raw.replace(/"/g, "")}"` : t.raw))
    .join(" ");
}

function isWordChar(code: number): boolean {
  if (Number.isNaN(code)) return false;
  if (code < 128) {
    return (code >= 48 && code <= 57) || (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
  }
  return /[\p{L}\p{N}]/u.test(String.fromCharCode(code));
}

/** Where `token` occurs in `folded` from `from` on, or -1. A short token
 *  only at a word start; a PR token never when a digit follows it ("#123" is
 *  not in "#1234"). */
function find(folded: string, token: SearchToken, from: number): number {
  for (let at = folded.indexOf(token.text, from); at >= 0; at = folded.indexOf(token.text, at + 1)) {
    if (token.short && at > 0 && isWordChar(folded.charCodeAt(at - 1))) continue;
    if (token.id?.kind === "pr") {
      const next = folded.charCodeAt(at + token.text.length);
      if (next >= 48 && next <= 57) continue;
    }
    return at;
  }
  return -1;
}

/** Where `token` first occurs in an already-folded field, or -1. */
export function fieldFind(folded: string, token: SearchToken): number {
  return find(folded, token, 0);
}

/** Does an already-folded field hold `token` (as text)? */
export function fieldHas(folded: string, token: SearchToken): boolean {
  return find(folded, token, 0) >= 0;
}

/** The number a `TASK-001` / `MSG-003` id carries, or null. */
export function idNumber(id: string | null | undefined): number | null {
  const m = /(\d+)\s*$/.exec(id ?? "");
  return m ? Number(m[1]) : null;
}

// ---- highlighting ----------------------------------------------------------

/**
 * Where `text` holds any of `q`'s text tokens, as `[start, end)` ranges into
 * `text` itself, sorted and merged. Folding can change a string's length (a
 * decomposed accent, `İ`), so the folded text is built one code point at a
 * time with a map back to where each folded unit came from. An id chip whose
 * printed form differs from the token (`T001` for `t1`) asks `idHit`.
 */
export function matchRanges(text: string, q: SearchQuery): [number, number][] {
  return matchSpans(text, q).map((m) => [m.start, m.end]);
}

/** One merged mark: where, and which tokens (indexes into `q.tokens`) it
 *  covers — what the page reads back to tell which tokens a row shows. */
export interface MatchSpan {
  start: number;
  end: number;
  tokens: number[];
}

/** `matchRanges`, with each merged range's tokens. */
export function matchSpans(text: string, q: SearchQuery): MatchSpan[] {
  if (!text || q.tokens.length === 0) return [];
  let folded: string;
  let from: number[] | null = null;
  if (ASCII.test(text)) {
    folded = text.toLowerCase();
  } else {
    folded = "";
    from = [];
    let i = 0;
    for (const ch of text) {
      const f = fold(ch);
      for (let k = 0; k < f.length; k++) from.push(i);
      folded += f;
      i += ch.length;
    }
    from.push(i);
  }
  const raw: [number, number, number][] = [];
  q.tokens.forEach((t, ti) => {
    for (let at = find(folded, t, 0); at >= 0; at = find(folded, t, at + 1)) {
      const end = at + t.text.length;
      raw.push(from ? [from[at]!, from[end] ?? text.length, ti] : [at, end, ti]);
    }
  });
  if (raw.length === 0) return [];
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: MatchSpan[] = [{ start: raw[0]![0], end: raw[0]![1], tokens: [raw[0]![2]] }];
  for (const [s, e, ti] of raw.slice(1)) {
    const last = out[out.length - 1]!;
    if (s <= last.end) {
      last.end = Math.max(last.end, e);
      if (!last.tokens.includes(ti)) last.tokens.push(ti);
    } else {
      out.push({ start: s, end: e, tokens: [ti] });
    }
  }
  return out;
}

/** The indexes of the id-shaped tokens that name this id. */
export function idTokens(q: SearchQuery, kind: IdKind, n: number | null | undefined): number[] {
  if (n === null || n === undefined) return [];
  return q.tokens.flatMap((t, i) => (t.id?.kind === kind && t.id.n === n ? [i] : []));
}

/** Does an id-shaped token name this id (`kind`, its number)? */
export function idHit(q: SearchQuery, kind: IdKind, n: number | null | undefined): boolean {
  if (n === null || n === undefined) return false;
  return q.tokens.some((t) => t.id?.kind === kind && t.id.n === n);
}

/** `text` cut so its first match starts near the left: at most `lead`
 *  characters before it, from a word boundary, led by "…". The why line
 *  ellipsises its END, so a match far in would be cut where nobody sees it. */
export function leadTrim(text: string, q: SearchQuery, lead = 24): string {
  const first = matchRanges(text, q)[0];
  if (!first || first[0] <= lead) return text;
  let from = first[0] - lead;
  const space = text.indexOf(" ", from);
  if (space >= 0 && space < first[0]) from = space + 1;
  return "…" + text.slice(from);
}
