// A CALL'S QUESTIONS, THE PURE PART (SPEC §58 BT-27/BT-34, D1793): what the
// server's question objects become (they ride the pills answer as
// `questions`, never mixed into the pills), the words each answer state says,
// when a question is "new to the eye" (it arrived, an answer landed: the
// highlight, the pager's dots and the tab's mark), which question the pager
// shows, and what goes to the chat.
//
// One object, two places: the panel's block above the pills and the card
// over the page read the same list, so they always say the same thing.

export type CallQState = "pending" | "ready";
export type AnswerState = "queued" | "looking" | "slow" | "answered" | "none" | "gaveup" | "capped" | "stopped";
/** Where an answer came from: the call itself, a way to answer, a follow-up. */
export type AnswerKind = "instant" | "files" | "chats" | "expand" | "shorter" | "ask";

export interface CallApproach {
  kind: "files" | "chats";
  /** What it does for THIS question ("Look up Q3 revenue in my files"). */
  label: string;
}

export interface CallAnswer {
  kind: AnswerKind;
  label: string;
  state: AnswerState;
  /** The answer so far (streams in), or the final answer. */
  text: string;
  note: string;
}

export interface CallQuestion {
  id: string;
  who: string;
  question: string;
  /** When it was heard (or asked again), s. */
  t: number;
  state: CallQState;
  /** False: small talk or nothing asked (nothing runs by itself). */
  forPerson: boolean;
  /** The ways to answer it, best first. */
  approaches: CallApproach[];
  /** Every answer so far, oldest first (the instant one first). */
  answers: CallAnswer[];
  /** A run is waiting or going on it. */
  busy: boolean;
  /** "Add to chat" was pressed: the chat has it, the breakout is closed. */
  added: boolean;
}

const ANSWER_STATES: ReadonlySet<string> = new Set(["queued", "looking", "slow", "answered", "none", "gaveup", "capped", "stopped"]);
const ANSWER_KINDS: ReadonlySet<string> = new Set(["instant", "files", "chats", "expand", "shorter", "ask"]);
/** A run is waiting or going. */
export const RUNNING: ReadonlySet<AnswerState> = new Set(["queued", "looking", "slow"]);
/** Every poll while a tab on the page's site listens. */
export const LISTEN_POLL_MS = 1000;
/** The arrival highlight's length (the CSS animation matches). */
export const FLASH_MS = 1500;
export const MAX_QUESTIONS = 8;

const str = (v: unknown, cap: number): string => (typeof v === "string" ? v.slice(0, cap) : "");

/** The pills answer's `questions`, checked; anything else is none. */
export function questionsOf(data: unknown): CallQuestion[] {
  const rows = data && typeof data === "object" ? (data as { questions?: unknown }).questions : null;
  if (!Array.isArray(rows)) return [];
  const out: CallQuestion[] = [];
  for (const r of rows.slice(-MAX_QUESTIONS)) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (typeof o.id !== "string" || !o.id || typeof o.question !== "string" || !o.question.trim()) continue;
    const approaches: CallApproach[] = [];
    for (const a of Array.isArray(o.approaches) ? o.approaches.slice(0, 2) : []) {
      const k = a && typeof a === "object" ? (a as Record<string, unknown>) : null;
      if (!k || (k.kind !== "files" && k.kind !== "chats") || typeof k.label !== "string" || !k.label.trim()) continue;
      approaches.push({ kind: k.kind, label: k.label.slice(0, 80) });
    }
    const answers: CallAnswer[] = [];
    for (const a of Array.isArray(o.answers) ? o.answers.slice(-6) : []) {
      const k = a && typeof a === "object" ? (a as Record<string, unknown>) : null;
      if (!k || !ANSWER_KINDS.has(String(k.kind)) || !ANSWER_STATES.has(String(k.state))) continue;
      answers.push({ kind: k.kind as AnswerKind, label: str(k.label, 120), state: k.state as AnswerState, text: str(k.text, 1500), note: str(k.note, 120) });
    }
    out.push({
      id: o.id,
      who: typeof o.who === "string" && o.who.trim() ? o.who.slice(0, 60) : "Someone",
      question: o.question.slice(0, 240),
      t: typeof o.t === "number" ? o.t : 0,
      state: o.state === "pending" ? "pending" : "ready",
      forPerson: o.for_person !== false,
      approaches,
      answers,
      busy: o.busy === true,
      added: o.added === true,
    });
  }
  return out;
}

/** A tab on this site listens: poll every second. */
export function listeningOf(data: unknown): boolean {
  return !!data && typeof data === "object" && (data as { listening?: unknown }).listening === true;
}

export function sameQuestions(a: readonly CallQuestion[], b: readonly CallQuestion[]): boolean {
  return a.length === b.length && a.every((q, i) => JSON.stringify(q) === JSON.stringify(b[i]));
}

/** The header: "Sina asked:" (the question follows). */
export function askedLine(q: Pick<CallQuestion, "who">): string {
  return `${q.who || "Someone"} asked`;
}

const WHERE: Record<string, string> = { files: "your files", chats: "your past chats" };

/** The small line above an answer: what it is doing, or where it came from. */
export function answerLine(a: CallAnswer): string {
  const where = WHERE[a.kind];
  switch (a.state) {
    case "queued":
    case "looking":
      if (a.kind === "expand") return "Adding detail…";
      if (a.kind === "shorter") return "Making it shorter…";
      return where ? `Looking in ${where}…` : "Looking…";
    case "slow":
      return "Still looking…";
    case "answered":
      if (a.kind === "instant") return "From the call";
      if (a.kind === "expand") return "More detail";
      if (a.kind === "shorter") return "Shorter";
      return where ? `From ${where}` : "Answer";
    case "none":
      return `Nothing in ${where ?? "your files"} on this`;
    case "gaveup":
      return a.note || "No answer found";
    case "capped":
      return "Hourly limit reached";
    case "stopped":
      return a.note || "Stopped";
  }
}

/** Which answer the block shows: the one picked, else the newest. */
export function shownAnswer(q: CallQuestion, picked: number | undefined): { answer: CallAnswer | null; index: number } {
  if (!q.answers.length) return { answer: null, index: -1 };
  const i = picked !== undefined && picked >= 0 && picked < q.answers.length ? picked : q.answers.length - 1;
  return { answer: q.answers[i], index: i };
}

/** "Do this instead": the ways not tried yet, at most two, worded for it. */
export function insteadOptions(q: CallQuestion): { index: number; label: string }[] {
  const tried = new Set(q.answers.filter((a) => a.state !== "capped").map((a) => a.kind));
  const any = q.answers.length > 0;
  return q.approaches
    .map((a, index) => ({ a, index }))
    .filter(({ a }) => !tried.has(a.kind))
    .slice(0, 2)
    .map(({ a, index }) => ({ index, label: any ? `${a.label} instead` : a.label }));
}

/** The question's "new to the eye" key: a new question, asked again, or an
 *  answer landing make a new key (the highlight plays, the pager's and the
 *  tab's dots show). Words streaming in do not: only a landed answer. */
export function flashKey(q: CallQuestion): string {
  const landed = q.answers.filter((a) => a.state === "answered");
  const last = landed[landed.length - 1];
  return `${q.id}@${q.t}` + (last ? `:a${landed.length}:${last.text.length}` : "");
}

/** Keys of `qs` not in `seen`. */
export function freshKeys(qs: readonly CallQuestion[], seen: ReadonlySet<string>): string[] {
  return qs.map(flashKey).filter((k) => !seen.has(k));
}

/** What a × closes here before the server says so: this question as it was
 *  asked — asked AGAIN (the server brings it back with a new time), it shows. */
export function dismissKey(q: Pick<CallQuestion, "id" | "t">): string {
  return `${q.id}@${q.t}`;
}

// ---- the pager ---------------------------------------------------------------------------

/** What the pager remembers: the question on view, and whether it follows
 *  the newest (true until the person pages away or a question arrives while
 *  they read). */
export interface Pager {
  view: string | null;
  follow: boolean;
}

export const PAGER0: Pager = { view: null, follow: true };

export interface PagerView {
  q: CallQuestion | null;
  /** 0-based, oldest first. */
  index: number;
  total: number;
  /** Something not seen yet that way (the chevron's dot). */
  newerUnseen: boolean;
  olderUnseen: boolean;
}

/** The questions the pager steps through (oldest first), less dismissed ones. */
export function liveQuestions(qs: readonly CallQuestion[], dismissed: ReadonlySet<string>): CallQuestion[] {
  return qs.filter((q) => !dismissed.has(dismissKey(q)));
}

/** The pager after the list changed: following, the newest; held (pointer or
 *  keyboard on the block) or paged away, it stays put and stops following —
 *  a new question is never yanked into view under the person's eyes. The
 *  question on view gone (dismissed, ended): the newest. */
export function pagerOnList(p: Pager, live: readonly CallQuestion[], held: boolean): Pager {
  const newest = live[live.length - 1]?.id ?? null;
  const there = p.view !== null && live.some((q) => q.id === p.view);
  if (!there) return { view: newest, follow: true };
  if (p.view === newest) return p;
  if (p.follow && !held) return { view: newest, follow: true };
  return { view: p.view, follow: false };
}

/** Step to the question `by` away (-1 older, +1 newer); following again on the newest. */
export function pagerStep(p: Pager, live: readonly CallQuestion[], by: number): Pager {
  const i = live.findIndex((q) => q.id === p.view);
  const j = Math.max(0, Math.min(live.length - 1, (i < 0 ? live.length - 1 : i) + by));
  return { view: live[j]?.id ?? null, follow: j === live.length - 1 };
}

/** The pager's picture: the question on view, its place, the dots. */
export function pagerView(p: Pager, live: readonly CallQuestion[], viewed: ReadonlySet<string>): PagerView {
  if (!live.length) return { q: null, index: -1, total: 0, newerUnseen: false, olderUnseen: false };
  let i = live.findIndex((q) => q.id === p.view);
  if (i < 0) i = live.length - 1;
  const unseen = (q: CallQuestion) => !viewed.has(flashKey(q));
  return {
    q: live[i],
    index: i,
    total: live.length,
    newerUnseen: live.slice(i + 1).some(unseen),
    olderUnseen: live.slice(0, i).some(unseen),
  };
}

// ---- to the chat ---------------------------------------------------------------------------

/** "Add to chat": ONE compact message the tab's chat takes from the breakout. */
export function addToChatMessage(q: CallQuestion, a: CallAnswer | null): string {
  const head = `From the call — ${q.who || "Someone"} asked: “${q.question}”`;
  const text = a && a.state === "answered" ? a.text.trim() : "";
  if (!text) return `${head}\nHelp me answer it.`;
  return `${head}\nAnswer: ${text}`;
}

/** The answer as plain lines for reading (markdown marks dropped). */
export function answerLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) =>
      l
        .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "")
        .replace(/\*\*|__|`/g, "")
        .trim(),
    )
    .filter(Boolean);
}
