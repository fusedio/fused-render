// A CALL'S QUESTIONS, THE PURE PART (SPEC §58 BT-27/BT-34, D1793): what the
// server's question objects become (they ride the pills answer as
// `questions`, never mixed into the pills), the words each state says, when a
// question is "new to the eye" (its arrival, an instant answer, a looked-up
// answer landing: the highlight, the handle's dot and the tab's mark), which
// question is open and which are "earlier", and what goes to the chat.
//
// One object, two places: the panel's block above the pills and the card
// over the page read the same list, so they always say the same thing.

export type CallQState = "pending" | "ready" | "failed" | "queued" | "looking" | "slow" | "answered" | "none" | "gaveup";

export interface CallChip {
  /** "answer": the answer itself, copied on click. "prompt": a lookup. */
  kind: "answer" | "prompt";
  label: string;
  /** The full instant answer (an answer chip). */
  text?: string;
  /** What a lookup looks for (a prompt chip). */
  prompt?: string;
}

export interface CallQuestion {
  id: string;
  who: string;
  question: string;
  /** When it was heard (s). */
  t: number;
  state: CallQState;
  chips: CallChip[];
  /** The prompt chip being (or last) looked up; -1 none. */
  chip: number;
  /** The lookup's answer so far (streams in), or its final answer. */
  answer: string;
  note: string;
}

const STATES: ReadonlySet<string> = new Set(["pending", "ready", "failed", "queued", "looking", "slow", "answered", "none", "gaveup"]);
/** A breakout is on it. */
export const LOOKING: ReadonlySet<CallQState> = new Set(["queued", "looking", "slow"]);
/** Every poll while a tab on the page's site listens. */
export const LISTEN_POLL_MS = 1000;
/** The arrival highlight's length (the CSS animation matches). */
export const FLASH_MS = 1500;
export const MAX_QUESTIONS = 4;

/** The pills answer's `questions`, checked; anything else is none. */
export function questionsOf(data: unknown): CallQuestion[] {
  const rows = data && typeof data === "object" ? (data as { questions?: unknown }).questions : null;
  if (!Array.isArray(rows)) return [];
  const out: CallQuestion[] = [];
  for (const r of rows.slice(-MAX_QUESTIONS)) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (typeof o.id !== "string" || !o.id || typeof o.question !== "string" || !o.question.trim() || !STATES.has(String(o.state))) continue;
    const chips: CallChip[] = [];
    for (const c of Array.isArray(o.chips) ? o.chips.slice(0, 3) : []) {
      if (!c || typeof c !== "object") continue;
      const k = c as Record<string, unknown>;
      if ((k.kind !== "answer" && k.kind !== "prompt") || typeof k.label !== "string" || !k.label.trim()) continue;
      chips.push({
        kind: k.kind,
        label: k.label.slice(0, 80),
        ...(k.kind === "answer" && typeof k.text === "string" ? { text: k.text.slice(0, 300) } : {}),
        ...(k.kind === "prompt" && typeof k.prompt === "string" ? { prompt: k.prompt.slice(0, 200) } : {}),
      });
    }
    out.push({
      id: o.id,
      who: typeof o.who === "string" && o.who.trim() ? o.who : "Someone",
      question: o.question.slice(0, 240),
      t: typeof o.t === "number" ? o.t : 0,
      state: o.state as CallQState,
      chips,
      chip: typeof o.chip === "number" ? o.chip : -1,
      answer: typeof o.answer === "string" ? o.answer.slice(0, 900) : "",
      note: typeof o.note === "string" ? o.note.slice(0, 120) : "",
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

/** The line under the chips, by state ("" = none: chips or the answer speak). */
export function stateLine(q: CallQuestion): string {
  switch (q.state) {
    case "queued":
    case "looking":
      return "Looking in your files…";
    case "slow":
      return "Still looking…";
    case "none":
      return "Nothing in your files on this";
    case "gaveup":
      return q.note || "No answer found";
    default:
      return "";
  }
}

/** A prompt chip's mark: being looked up, or answered. */
export function chipMark(q: CallQuestion, i: number): "running" | "done" | "" {
  if (q.chip !== i || q.chips[i]?.kind !== "prompt") return "";
  if (LOOKING.has(q.state)) return "running";
  return q.state === "answered" ? "done" : "";
}

/** The question's "new to the eye" key: a new question, an instant answer
 *  arriving, a looked-up answer landing or changing each make a new key
 *  (the highlight plays, the handle's dot and the tab's mark show). Words
 *  streaming in do not: only the landed answer does. Asked again counts. */
export function flashKey(q: CallQuestion): string {
  // Asked again, the server brings the question back with a new time: new too.
  const base = dismissKey(q);
  if (q.state === "answered") return `${base}:a:${q.answer.length}:${q.answer.slice(-16)}`;
  return q.chips.some((c) => c.kind === "answer") ? `${base}:instant` : base;
}

/** Keys of `qs` not in `seen` (newest last). */
export function freshKeys(qs: readonly CallQuestion[], seen: ReadonlySet<string>): string[] {
  return qs.map(flashKey).filter((k) => !seen.has(k));
}

/** What a × closes here before the server says so: this question as it was
 *  asked — asked AGAIN (the server brings it back with a new time), it shows. */
export function dismissKey(q: Pick<CallQuestion, "id" | "t">): string {
  return `${q.id}@${q.t}`;
}

/** The panel's picture: the newest question open, the rest "earlier"
 *  (newest first); `dismissed` = `dismissKey`s closed here. */
export function blockView(qs: readonly CallQuestion[], dismissed: ReadonlySet<string>): { current: CallQuestion | null; earlier: CallQuestion[] } {
  const live = qs.filter((q) => !dismissed.has(dismissKey(q)));
  const newestFirst = live.slice().reverse();
  return { current: newestFirst[0] ?? null, earlier: newestFirst.slice(1) };
}

/** "1 earlier question" / "2 earlier questions". */
export function earlierLabel(n: number): string {
  return n === 1 ? "1 earlier question" : `${n} earlier questions`;
}

/** Any of `qs` carries a key not yet viewed (the handle's dot). */
export function anyUnseen(qs: readonly CallQuestion[], viewed: ReadonlySet<string>): boolean {
  return qs.some((q) => !viewed.has(flashKey(q)));
}

/** What "Open in chat" sends to the tab's chat: the question and what was
 *  found, as a message the person can go on from. */
export function handoffPrompt(q: CallQuestion): string {
  const head = `On my call, ${q.who || "Someone"} asked: \u201c${q.question}\u201d`;
  if (q.state === "answered" && q.answer.trim()) return `${head}\nThe quick answer found:\n${q.answer.trim()}\n\nHelp me with this.`;
  const instant = q.chips.find((c) => c.kind === "answer");
  if (instant) return sayMorePrompt(q, instant);
  return `${head}\nFind this in my files. Keep it short: something I can say.`;
}

/** An instant answer's "Say more": the chat gives a fuller answer to say. */
export function sayMorePrompt(q: CallQuestion, chip: CallChip): string {
  return `On my call, ${q.who || "Someone"} asked: \u201c${q.question}\u201d\nA quick answer from the call itself: \u201c${chip.text || chip.label}\u201d\nSay more: give me a fuller answer I can say.`;
}

/** The answer as plain lines (markdown marks dropped, at most 6 lines). */
export function answerLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) =>
      l
        .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "")
        .replace(/\*\*|__|`/g, "")
        .trim(),
    )
    .filter(Boolean)
    .slice(0, 6);
}
