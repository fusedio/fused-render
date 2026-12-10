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
// EVERY RESULT SAYS WHAT MATCHED: chips after its title (`matchChips`: Title,
// Reply, Branch x, PR #n, Draft, N messages), one preview line under it — the
// best matching message, drawn like the thread's own message rows — and, on
// the List, an accordion of every matching message (`SearchMatchRows`, fetched
// on expand from `GET /api/tasks/{key}/search`). The server's answers live in
// a small store the page owns (`TranscriptStore`); each row subscribes to ITS
// OWN answer only.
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
  leadTrim,
  matchRanges,
  serverQuery,
  serverTokens,
  type SearchQuery,
} from "@platform/lib/search-query";
import { fieldMatches, relativeWhen, searchFields, type SearchField, type TranscriptHits } from "./tasks-lib";
import { measureSoon } from "./measure-batch";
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
          role: h.role ?? "",
          at: h.at ?? 0,
          anchor: h.anchor ?? "",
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

export type ChipKind = "messages" | "title" | "reply" | "branch" | "pr" | "draft" | "message" | "session";

export interface MatchChip {
  kind: ChipKind;
  label: string;
}

/** The fields a chip names, and their order after the conversation's. The
 *  folder, id and captions are printed AS chips or marked words already. */
const CHIP_FIELDS: readonly [SearchField, ChipKind][] = [
  ["title", "title"],
  ["reply", "reply"],
  ["branch", "branch"],
  ["pr", "pr"],
  ["draft", "draft"],
  ["draftchip", "draft"],
  ["message", "message"],
  ["session", "session"],
];

/**
 * WHAT A RESULT MATCHED, as chips (D1608): "N messages" first (it is the one
 * that survives a narrow row, and the accordion's door), then the fields the
 * tokens were found in — Title, Reply, "Branch x", "PR #n", Draft, Message (a
 * held message, when the conversation did not answer), Session.
 */
export function matchChips(task: Task, q: SearchQuery, hit: TranscriptHit | null): MatchChip[] {
  if (q.tokens.length === 0) return [];
  const out: MatchChip[] = [];
  if (hit && hit.tokens.size > 0) {
    out.push({ kind: "messages", label: messageCountLabel(Math.max(1, hit.count)) });
  }
  const fields = searchFields(task);
  const seen = new Set<string>();
  for (const [field, kind] of CHIP_FIELDS) {
    if (kind === "message" && hit) continue;
    for (const f of fields) {
      if (f.field !== field || !q.tokens.some((t) => fieldMatches(f, t))) continue;
      const label =
        kind === "title" ? "Title"
        : kind === "reply" ? "Reply"
        : kind === "branch" ? `Branch ${f.text}`
        : kind === "pr" ? `PR ${f.text}`
        : kind === "draft" ? "Draft"
        : kind === "message" ? "Message"
        : "Session";
      if (seen.has(label)) continue;
      seen.add(label);
      out.push({ kind, label });
      // One chip per kind but PRs: a task's second matching branch says
      // nothing the first did not, and two overflowed a narrow card.
      if (kind === "title" || kind === "reply" || kind === "draft" || kind === "branch") break;
    }
  }
  return out;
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

/** "1 message" / "12 messages". */
export function messageCountLabel(count: number): string {
  return `${count} ${count === 1 ? "message" : "messages"}`;
}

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

/** THE MATCH CHIPS: the page's pill (`.tasks-outcome-pill`, the Draft chip's
 *  own shape), one line, folding from the end — the row's title keeps its
 *  room (tasks.css `.tasks-match-chips`). "N messages" is a button when the
 *  host gives it a press (the List's accordion). */
export function SearchChips({ chips, onMessages, open = false }: {
  chips: readonly MatchChip[];
  onMessages?: (() => void) | undefined;
  open?: boolean;
}) {
  const box = useRef<HTMLSpanElement | null>(null);
  const labels = chips.map((c) => c.label).join("\u0001");
  // FOLD BY THE ROOM THE ROW GIVES, MEASURED: the chips keep their natural
  // widths in one line and the box shrinks before the title does; a chip that
  // no longer fits WHOLE is hidden (never "2 m…"), right to left, and the
  // first — "N messages", or the only chip — is the box's floor. Visibility
  // only, so a pass never changes the layout it measured (no loop).
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof el.getBoundingClientRect !== "function" || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    // Read here, written after every row's reads (`measureSoon`): one layout
    // for the whole list, not one per row.
    const read = () => {
      const kids = Array.from(el.children) as HTMLElement[];
      if (kids.length === 0) return undefined;
      const floor = kids[0]!.offsetWidth;
      const right = el.getBoundingClientRect().right + 0.5;
      const hide = kids.map((k) => k.getBoundingClientRect().right > right);
      return () => {
        el.style.minWidth = `${floor}px`;
        kids.forEach((k, i) => {
          if ((k.style.visibility === "hidden") !== hide[i]) k.style.visibility = hide[i] ? "hidden" : "";
        });
      };
    };
    let cancel = measureSoon(el, read);
    const ro = new ResizeObserver(() => {
      cancel = measureSoon(el, read);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancel();
    };
  }, [labels]);
  if (chips.length === 0) return null;
  return (
    <span className="tasks-match-chips" ref={box}>
      {chips.map((c) =>
        c.kind === "messages" && onMessages ? (
          <button
            key={c.label}
            type="button"
            className="tasks-outcome-pill tasks-match-chip tasks-match-chip--door"
            aria-expanded={open}
            data-hint={open ? "Hide the matching messages" : "Show the matching messages"}
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              onMessages();
            }}
          >
            {c.label}
          </button>
        ) : (
          <span key={c.label} className="tasks-outcome-pill tasks-match-chip">{c.label}</span>
        ),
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
 * turn (platform/lib/msg-anchor). The uuid alone when nothing is marked.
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
  return joinAnchor(anchor, snippet.slice(first[0], end).replace(/\s*…$/, ""));
}

/** How many matching messages the accordion shows before "Show N more". */
export const MATCHES_SHOWN = 5;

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
 * query); only a SETTLED answer is cached (30 s) — one given while the index
 * is still building is asked again until it settles. A query that changes
 * mid-fetch aborts it.
 */
export function SearchMatchRows({ taskKey, hrefOf, onOpen, backend }: {
  taskKey: string;
  backend?: string | null;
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
  useEffect(() => {
    setShown(MATCHES_SHOWN);
    setFailed(false);
    const held = cachedMatches(cacheKey);
    if (held) {
      setGot({ ...held, building: false, error: false });
      return undefined;
    }
    setGot(null);
    if (!sent) return undefined;
    const ctrl = new AbortController();
    const started = Date.now();
    let timer = 0;
    const ask = () => {
      searchTaskMessages(taskKey, sent, ctrl.signal)
        .then((r) => {
          if (ctrl.signal.aborted) return;
          const answer = { messages: r.messages, total: r.total, building: !!r.building, error: !!r.error };
          setGot(answer);
          if (!answer.building && !answer.error) {
            if (MATCH_CACHE.size > 200) MATCH_CACHE.clear();
            MATCH_CACHE.set(cacheKey, { messages: r.messages, total: r.total, at: Date.now() });
          } else if (answer.building && Date.now() - started < BUILDING_POLL_CAP_MS) {
            timer = window.setTimeout(ask, BUILDING_POLL_MS);
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setFailed(true);
        });
    };
    ask();
    return () => {
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [cacheKey, sent, taskKey]);
  if (failed) return <p className="tasks-msg-error">Could not load the matching messages.</p>;
  if (!got) return <p className="tasks-thread-loading">Loading matching messages…</p>;
  if (got.messages.length === 0) {
    return got.error && !got.building ? (
      <p className="tasks-msg-error">Couldn't search this conversation.</p>
    ) : (
      <p className="tasks-thread-loading">{got.building ? "Searching…" : "No message holds these words."}</p>
    );
  }
  const rest = got.messages.length - shown;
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
      {got.building && <p className="tasks-thread-loading">Searching…</p>}
      {rest > 0 && (
        <div className="tasks-match-more-row">
          <button
            type="button"
            className="tasks-match-more"
            onClick={(e) => {
              e.stopPropagation();
              setShown((n) => n + 20);
            }}
          >
            Show {Math.min(rest, 20)} more
          </button>
        </div>
      )}
    </>
  );
}

/** THE COMPACT SUMMARY (Board, Cards, Detailed): the chips and one preview
 *  line, plain — the card itself is the press. Nothing while not searching. */
export function SearchSummary({ task, className }: { task: Task; className: string }) {
  const q = useSearchQuery();
  const hit = useTranscriptHit(task.key);
  const chips = useMemo(() => matchChips(task, q, hit), [task, q, hit]);
  if (chips.length === 0) return null;
  return (
    <span className={className}>
      <SearchChips chips={chips} />
      {hit && hit.snippet ? (
        <span className="tasks-match-preview">
          <RoleMark role={hit.role} backend={task.backend} />{" "}
          <Highlight text={leadTrim(hit.snippet, q)} />
        </span>
      ) : null}
    </span>
  );
}
