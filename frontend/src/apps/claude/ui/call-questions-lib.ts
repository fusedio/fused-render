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
/** Where an answer can be looked for (each approach a different one, D1800). */
export type SourceKind = "code" | "github" | "call" | "page" | "web" | "notes" | "chats" | "files";
/** Where an answer came from: the call itself, a quick take, a source, a follow-up. */
export type AnswerKind = "instant" | "quick" | SourceKind | "expand" | "shorter" | "ask";
/** How sure the answer is (the chip beside its sources). */
export type Conf = "solid" | "likely" | "research" | "guess" | "";
export type QuestionKind = "question" | "task";
/** "offer": raised from the shared screen ("On screen: build failed — want
 *  me to check?"); nothing runs until the person taps a way to answer. */
export type QuestionMode = "instant" | "lookup" | "web" | "heads_up" | "plan" | "offer" | "";

export interface CallApproach {
  kind: SourceKind;
  /** What it does for THIS question ("Look up Q3 revenue in my files"). */
  label: string;
}

/** One thing an answer read: a file, a PR, a page… */
export interface AnswerSource {
  /** "computed": worked out by the app itself (the clock, arithmetic, a
   *  conversion), never by the model (D1800). */
  kind: "file" | "pr" | "issue" | "release" | "web" | "chat" | "transcript" | "page" | "computed";
  ref: string;
  read: string;
  date: string;
}

export interface CallAnswer {
  kind: AnswerKind;
  label: string;
  state: AnswerState;
  /** The answer so far (streams in), or the final answer. */
  text: string;
  note: string;
  /** Plain words of what it is doing now ("Searching GitHub…"). */
  status?: string;
  /** What it did so far, oldest first. */
  steps?: string[];
  conf?: Conf;
  confWhy?: string;
  sources?: AnswerSource[];
}

/** A task asked of the person on the call ("can you send me the deck?"). */
export interface CallTask {
  what: string;
  due: string;
  forWhom: string;
  artifacts: string[];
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
  /** The ways to answer it, best first, each a different source. */
  approaches: CallApproach[];
  /** Every answer so far, oldest first (the instant one first). */
  answers: CallAnswer[];
  /** A run is waiting or going on it. */
  busy: boolean;
  /** "Add to chat" was pressed: the chat has it, the breakout is closed. */
  added: boolean;
  kind?: QuestionKind;
  mode?: QuestionMode;
  /** The person's own question ("You asked"): lower emphasis. */
  quiet?: boolean;
  task?: CallTask | null;
  ambiguous?: string;
  /** "resolved on the call": the block fades with that note. */
  resolved?: string;
  /** "Do it" started a chat: its entry id. */
  taskChat?: string;
  /** "Remind me after the call" is set. */
  remind?: boolean;
  /** The question's own breakout session, once it has one. */
  breakout?: { session: string; file: string } | null;
}

const ANSWER_STATES: ReadonlySet<string> = new Set(["queued", "looking", "slow", "answered", "none", "gaveup", "capped", "stopped"]);
export const SOURCE_KINDS: ReadonlySet<string> = new Set(["code", "github", "call", "page", "web", "notes", "chats", "files"]);
const ANSWER_KINDS: ReadonlySet<string> = new Set(["instant", "quick", ...SOURCE_KINDS, "expand", "shorter", "ask"]);
const CONFS: ReadonlySet<string> = new Set(["solid", "likely", "research", "guess"]);
const MODES: ReadonlySet<string> = new Set(["instant", "lookup", "web", "heads_up", "plan", "offer"]);
const REF_KINDS: ReadonlySet<string> = new Set(["file", "pr", "issue", "release", "web", "chat", "transcript", "page", "computed"]);
/** A run is waiting or going. */
export const RUNNING: ReadonlySet<AnswerState> = new Set(["queued", "looking", "slow"]);
/** Every poll while a tab on the page's site listens. */
export const LISTEN_POLL_MS = 1000;
/** The arrival highlight's length (the CSS animation matches). */
export const FLASH_MS = 1500;
export const MAX_QUESTIONS = 8;

const str = (v: unknown, cap: number): string => (typeof v === "string" ? v.slice(0, cap) : "");

/** The model's "nothing found" marker: never shown as words. */
const NO_ANSWER = /^\s*\**\s*no[\s_-]*answer\s*[.!:]?\s*\**\s*[.!:]?\s*$/i;

/** An answer's words with the raw "NO ANSWER" marker taken out (a line of
 *  its own, or the whole text). */
export function cleanAnswerText(text: string): string {
  if (!text) return "";
  if (NO_ANSWER.test(text)) return "";
  if (!/no[\s_-]*answer/i.test(text)) return text;
  return text
    .split("\n")
    .filter((l) => !NO_ANSWER.test(l))
    .join("\n")
    .trim();
}

function sourcesOf(v: unknown): AnswerSource[] {
  const out: AnswerSource[] = [];
  for (const s of Array.isArray(v) ? v.slice(0, 6) : []) {
    const o = s && typeof s === "object" ? (s as Record<string, unknown>) : null;
    if (!o || !REF_KINDS.has(String(o.kind)) || typeof o.ref !== "string" || !o.ref.trim()) continue;
    out.push({ kind: o.kind as AnswerSource["kind"], ref: o.ref.slice(0, 400), read: str(o.read, 200), date: str(o.date, 40) });
  }
  return out;
}

function taskOf(v: unknown): CallTask | null {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  if (!o || typeof o.what !== "string" || !o.what.trim()) return null;
  return {
    what: o.what.slice(0, 200),
    due: str(o.due, 60),
    forWhom: str(o.for_whom, 60),
    artifacts: Array.isArray(o.artifacts) ? o.artifacts.filter((a): a is string => typeof a === "string").slice(0, 6).map((a) => a.slice(0, 120)) : [],
  };
}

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
    for (const a of Array.isArray(o.approaches) ? o.approaches.slice(0, 6) : []) {
      const k = a && typeof a === "object" ? (a as Record<string, unknown>) : null;
      if (!k || !SOURCE_KINDS.has(String(k.kind)) || typeof k.label !== "string" || !k.label.trim()) continue;
      // Each way a different source: a second of the same kind is dropped.
      if (approaches.some((x) => x.kind === k.kind)) continue;
      approaches.push({ kind: k.kind as SourceKind, label: k.label.slice(0, 80) });
    }
    const answers: CallAnswer[] = [];
    for (const a of Array.isArray(o.answers) ? o.answers.slice(-6) : []) {
      const k = a && typeof a === "object" ? (a as Record<string, unknown>) : null;
      if (!k || !ANSWER_KINDS.has(String(k.kind)) || !ANSWER_STATES.has(String(k.state))) continue;
      const conf = CONFS.has(String(k.conf)) ? (k.conf as Conf) : "";
      const steps = Array.isArray(k.steps) ? k.steps.filter((x): x is string => typeof x === "string" && !!x.trim()).slice(-6).map((x) => x.slice(0, 120)) : [];
      answers.push({
        kind: k.kind as AnswerKind,
        label: str(k.label, 120),
        state: k.state as AnswerState,
        text: cleanAnswerText(str(k.text, 1500)),
        note: cleanAnswerText(str(k.note, 160)),
        status: str(k.status, 120),
        steps,
        conf,
        confWhy: str(k.conf_why, 240),
        sources: sourcesOf(k.sources),
      });
    }
    const bo = o.breakout && typeof o.breakout === "object" ? (o.breakout as Record<string, unknown>) : null;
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
      kind: o.kind === "task" ? "task" : "question",
      mode: MODES.has(String(o.mode)) ? (o.mode as QuestionMode) : "",
      quiet: o.quiet === true,
      task: taskOf(o.task),
      ambiguous: str(o.ambiguous, 200),
      resolved: str(o.resolved, 80),
      taskChat: str(o.task_chat, 120),
      remind: o.remind === true,
      breakout: bo && typeof bo.session === "string" && bo.session && typeof bo.file === "string" && bo.file ? { session: bo.session, file: bo.file } : null,
    });
  }
  return out;
}

/** The live view's extras from the pills answer (D1800). */
export interface CallLive {
  mentions: { who: string; text: string; t: number }[];
  sensitivity: "quiet" | "normal" | "everything";
  screen: { title: string; t: number } | null;
}

export function callLiveOf(data: unknown): CallLive | null {
  const o = data && typeof data === "object" ? (data as { call_live?: unknown }).call_live : null;
  if (!o || typeof o !== "object") return null;
  const c = o as Record<string, unknown>;
  const mentions: CallLive["mentions"] = [];
  for (const m of Array.isArray(c.mentions) ? c.mentions.slice(-6) : []) {
    const k = m && typeof m === "object" ? (m as Record<string, unknown>) : null;
    if (!k || typeof k.text !== "string" || !k.text.trim()) continue;
    mentions.push({ who: str(k.who, 60) || "Someone", text: k.text.slice(0, 200), t: typeof k.t === "number" ? k.t : 0 });
  }
  const sens = c.sensitivity === "quiet" || c.sensitivity === "everything" ? c.sensitivity : "normal";
  const sc = c.screen && typeof c.screen === "object" ? (c.screen as Record<string, unknown>) : null;
  const screen = sc && typeof sc.title === "string" && sc.title.trim() ? { title: sc.title.slice(0, 160), t: typeof sc.t === "number" ? sc.t : 0 } : null;
  return { mentions, sensitivity: sens, screen };
}

export function sameCallLive(a: CallLive | null, b: CallLive | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** "You were mentioned: Sina: can Akshil check…" — the latest, or null. */
export function mentionLine(live: CallLive | null): string | null {
  const m = live?.mentions[live.mentions.length - 1];
  return m ? `You were mentioned: ${m.who}: ${m.text}` : null;
}

/** A tab on this site listens: poll every second. */
export function listeningOf(data: unknown): boolean {
  return !!data && typeof data === "object" && (data as { listening?: unknown }).listening === true;
}

export function sameQuestions(a: readonly CallQuestion[], b: readonly CallQuestion[]): boolean {
  return a.length === b.length && a.every((q, i) => JSON.stringify(q) === JSON.stringify(b[i]));
}

/** The header: "Sina asked:" (the question follows); the person's own: "You asked". */
export function askedLine(q: Pick<CallQuestion, "who"> & { quiet?: boolean; mode?: QuestionMode }): string {
  if (q.mode === "offer") return q.who || "On screen";
  if (q.quiet) return "You asked";
  return `${q.who || "Someone"} asked`;
}

/** Where each source looks, in plain words. */
const WHERE: Record<string, string> = {
  files: "your files",
  chats: "your past chats",
  notes: "your notes",
  code: "the code",
  github: "GitHub",
  call: "this call",
  page: "the page",
  web: "the web",
};

/** The small line above an answer: what it is doing, or where it came from. */
export function answerLine(a: CallAnswer): string {
  const where = WHERE[a.kind];
  switch (a.state) {
    case "queued":
    case "looking":
      if (a.status?.trim()) return a.status.trim();
      if (a.kind === "expand") return "Adding detail…";
      if (a.kind === "shorter") return "Making it shorter…";
      return "Looking…";
    case "slow":
      return "Still looking…";
    case "answered":
      if (a.kind === "instant") return "From the call";
      if (a.kind === "quick") return "Quick take";
      if (a.kind === "expand") return "More detail";
      if (a.kind === "shorter") return "Shorter";
      return where ? `From ${where}` : "Answer";
    case "none":
      return a.note || `Nothing in ${where ?? "your files"} on this`;
    case "gaveup":
      return a.note || "No answer found";
    case "capped":
      return "Hourly limit reached";
    case "stopped":
      return a.note || "Stopped";
  }
}

/** The confidence chip's word. */
export const CONF_WORDS: Record<Exclude<Conf, "">, string> = {
  solid: "Solid",
  likely: "Likely",
  research: "Needs more research",
  guess: "My guess",
};

export function confWord(conf: Conf | undefined): string {
  return conf ? CONF_WORDS[conf] : "";
}

/** A source's short name (a file's name, "#123", a host). */
export function sourceLabel(s: AnswerSource): string {
  const ref = s.ref.trim();
  switch (s.kind) {
    case "file":
      return ref.split(/[\\/]/).filter(Boolean).pop() || ref;
    case "pr":
    case "issue":
    case "release": {
      const m = /(?:pull|issues|releases\/tag)\/([^/?#]+)/.exec(ref) ?? /#(\d+)$/.exec(ref);
      return m ? (/^\d+$/.test(m[1]) ? `#${m[1]}` : m[1]) : ref;
    }
    case "web":
    case "page": {
      if (s.kind === "page" && !/^https?:\/\//i.test(ref)) return ref;
      try {
        return new URL(ref).hostname.replace(/^www\./, "");
      } catch {
        return ref;
      }
    }
    case "chat":
      return "A past chat";
    case "transcript":
      return "This call";
    case "computed":
      return "Computed";
  }
}

/** Where a source opens: a local file (in the app), a link, or nowhere. */
export function sourceTarget(s: AnswerSource): { path: string } | { href: string } | null {
  const ref = s.ref.trim();
  if (s.kind === "file") return ref.startsWith("/") || ref.startsWith("~/") ? { path: ref } : null;
  if (/^https?:\/\//i.test(ref)) return { href: ref };
  if (s.kind === "pr" || s.kind === "issue") {
    // "owner/repo#123": its GitHub page. A bare "#123" names no repo.
    const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(ref);
    if (m) return { href: `https://github.com/${m[1]}/${s.kind === "pr" ? "pull" : "issues"}/${m[2]}` };
  }
  return null;
}

/** Which answer the block shows: the one picked, else the newest. */
export function shownAnswer(q: CallQuestion, picked: number | undefined): { answer: CallAnswer | null; index: number } {
  if (!q.answers.length) return { answer: null, index: -1 };
  const i = picked !== undefined && picked >= 0 && picked < q.answers.length ? picked : q.answers.length - 1;
  return { answer: q.answers[i], index: i };
}

/** "Do this instead": the ways not tried yet whose source differs from the
 *  answer on view, at most two, worded for it; none when there is none. */
export function insteadOptions(q: CallQuestion, shown?: CallAnswer | null): { index: number; label: string }[] {
  const on = shown === undefined ? q.answers[q.answers.length - 1] ?? null : shown;
  const tried = new Set<string>(q.answers.filter((a) => a.state !== "capped").map((a) => a.kind));
  // A capped run was not a try: its way is still on offer.
  if (on && on.state !== "capped") tried.add(on.kind);
  const any = q.answers.length > 0;
  const seen = new Set<string>();
  return q.approaches
    .map((a, index) => ({ a, index }))
    .filter(({ a }) => {
      if (tried.has(a.kind) || seen.has(a.kind)) return false;
      seen.add(a.kind);
      return true;
    })
    .slice(0, 2)
    .map(({ a, index }) => ({ index, label: any ? `${a.label} instead` : a.label }));
}

/** The task's one line: what · who asked · due. */
export function taskLine(q: CallQuestion): string {
  const t = q.task;
  const what = t?.what || q.question;
  return [what, `${q.quiet ? "You" : q.who || "Someone"} asked`, t?.due ? `due ${t.due}` : ""].filter(Boolean).join(" · ");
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

/** A question the person typed in the card (D1802): once its id is on the
 *  list, the pager shows it (following again when it is the newest); null
 *  while it has not come in yet. */
export function pagerOnAsked(live: readonly CallQuestion[], id: string): Pager | null {
  if (!id || !live.some((q) => q.id === id)) return null;
  return { view: id, follow: live[live.length - 1]?.id === id };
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

/** "Add to chat": ONE compact message the tab's chat takes from the
 *  breakout — the question, the answer, and its source and confidence. */
export function addToChatText(p: { who?: string; question: string; answer: string; source?: string; conf?: Conf }): string {
  const head = p.who ? `From the call — ${p.who} asked: “${p.question}”` : `From the call: “${p.question}”`;
  const text = cleanAnswerText(p.answer.trim());
  if (!text) return `${head}\nHelp me answer it.`;
  const tail = [p.source ? `Source: ${p.source}` : "", confWord(p.conf)].filter(Boolean).join(" · ");
  return `${head}\nAnswer: ${text}` + (tail ? `\n${tail}` : "");
}

export function addToChatMessage(q: CallQuestion, a: CallAnswer | null): string {
  const done = a && a.state === "answered" ? a : null;
  const src = done?.sources?.[0];
  return addToChatText({
    who: q.quiet ? "You" : q.who || "Someone",
    question: q.question,
    answer: done?.text ?? "",
    ...(src ? { source: sourceLabel(src) } : {}),
    ...(done?.conf ? { conf: done.conf } : {}),
  });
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
