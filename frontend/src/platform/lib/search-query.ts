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
    const text = fold(phrase ? m[1]!.replace(/\s+/g, " ").trim() : m[2]!);
    if (!text || seen.has((phrase ? '"' : "") + text)) continue;
    seen.add((phrase ? '"' : "") + text);
    const id = phrase ? undefined : idOf(text);
    tokens.push(id ? { text, phrase, id } : { text, phrase });
  }
  return { tokens };
}

/** The tokens the transcript index is asked: long enough for a trigram, and
 *  not id-shaped (an id is an exact number, and a substring search would find
 *  `#1234` for `#123`). */
export function serverTokens(q: SearchQuery): SearchToken[] {
  return q.tokens.filter((t) => !t.id && t.text.length >= SERVER_TOKEN_MIN);
}

/** What the transcript search is sent for `q`, or "" when nothing is asked:
 *  the server tokens, a phrase in quotes, in order. The server parses it back
 *  into the same token texts. */
export function serverQuery(q: SearchQuery): string {
  return serverTokens(q)
    .map((t) => (t.phrase || /\s/.test(t.text) ? `"${t.text.replace(/"/g, "")}"` : t.text))
    .join(" ");
}

/** Where `token` occurs in `folded` from `from` on, or -1. A PR token never
 *  matches when a digit follows it ("#123" is not in "#1234"). */
function find(folded: string, token: SearchToken, from: number): number {
  for (let at = folded.indexOf(token.text, from); at >= 0; at = folded.indexOf(token.text, at + 1)) {
    if (token.id?.kind !== "pr") return at;
    const next = folded.charCodeAt(at + token.text.length);
    if (!(next >= 48 && next <= 57)) return at;
  }
  return -1;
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
  const raw: [number, number][] = [];
  for (const t of q.tokens) {
    for (let at = find(folded, t, 0); at >= 0; at = find(folded, t, at + 1)) {
      const end = at + t.text.length;
      raw.push(from ? [from[at]!, from[end] ?? text.length] : [at, end]);
    }
  }
  if (raw.length === 0) return [];
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [raw[0]!];
  for (const [s, e] of raw.slice(1)) {
    const last = out[out.length - 1]!;
    if (s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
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
