// Per-bot derived values shared by the list, the chat header, the preview and the live view (OpenBot core.js
// helpers). Pure: each takes the bot and, where needed, its merged event list from the store.
import type { Bot, BotEvent, Handoff, Routine } from "./api";
import { botStatusWords } from "@platform/lib/bot-status";
import { fmtAgo, fmtIn } from "./format";

/** The newest event of `role`'s seq, or -1. */
export const lastSeqOf = (evs: BotEvent[], role: BotEvent["role"]): number => {
  for (let i = evs.length - 1; i >= 0; i--) if (evs[i].role === role) return evs[i].seq;
  return -1;
};

/** A bot-initiated hand-over's ask, rewritten for the rail card / notification: the live question event (`waiting_on`)
 *  without a hand-off's "<Bot> needs you at the laptop:" lead or the login tool's "I've paused…" tail
 *  (channels.login_text). "" when there is no such event (a take-over of yours, or the event is not loaded). */
export const handoverAsk = (b: Bot, evs: BotEvent[]): string => {
  if (b.waiting_on == null) return "";
  const e = evs.find((x) => x.seq === b.waiting_on && x.role === "question");
  return e ? e.text.replace(/^.+? needs you at the laptop:\s*/, "").replace(/\s*I've paused (and opened my browser|with my browser handed) .*$/s, "").trim() : "";
};

// Routines run while you look elsewhere; the sidebar has to say so.
export const activeRoutines = (b: Bot): Routine[] => (b.routines || []).filter((r) => r.enabled);
export const routineFailing = (b: Bot): boolean => activeRoutines(b).some((r) => (r.fails || 0) > 0 || r.last_result === "error");

/** The routines clock after a bot's name (BotList, MI.routines): null when it has no active routine. */
export function routineGlyph(b: Bot): { warn: boolean; title: string } | null {
  const n = activeRoutines(b).length;
  if (!n) return null;
  const warn = routineFailing(b);
  return { warn, title: `${n} scheduled routine${n > 1 ? "s" : ""}${warn ? " · last run failed" : ""}` };
}

/** The idle subtitle's routine suffix: " · routine failed ×N" (warn) or " · next run in 53 min"; null when none. */
export function routineNote(b: Bot): { warn: true; text: string } | { warn: false; text: string } | null {
  const rs = activeRoutines(b);
  if (!rs.length) return null;
  const next = Math.min(...rs.map((r) => r.next || Infinity));
  const bad = rs.find((r) => (r.fails || 0) > 0 || r.last_result === "error");
  if (bad) return { warn: true, text: `routine failed ×${bad.fails || 1}` };
  return isFinite(next) ? { warn: false, text: `next run ${fmtIn(next)}` } : null;
}

/** Super Bot's newest hand-off still in flight (received / working / blocked), or null: the list row says "waiting on <Bot>". */
export function activeHandoff(b: Pick<Bot, "handoffs">): Handoff | null {
  let best: Handoff | null = null;
  for (const h of b.handoffs || [])
    if ((h.state === "received" || h.state === "working" || h.state === "blocked") && (!best || (h.created_at || 0) >= (best.created_at || 0))) best = h;
  return best;
}

/** An expert or a character (Canvas Bot): no browser, so no Stage, live view, screenshot or logins. */
export const noBrowser = (b: Pick<Bot, "kind"> | undefined): boolean => b?.kind === "expert" || b?.kind === "character";

/** "running · step 3", "waiting for you", "idle · browser off", … — every surface's words (platform/lib/bot-status
 *  `botStatusWords`, D1691) with the page's own detail: the step, and for idle (which says nothing elsewhere) the
 *  browser. */
export const statusLabel = (b: Bot): string =>
  b.status === "running" ? `${botStatusWords(b.status)} · step ${b.step || 0}`
    : b.status === "idle" ? (b.browser?.running || noBrowser(b) ? "idle" : "idle · browser off")
    : botStatusWords(b.status);

const DOING_WORDS: Record<string, string> = { thinking: "thinking", writing: "writing a reply" };

/** The status line beside Pause / Stop for a bot that is running or waiting. A running bot that reports `doing` shows it
 *  with how long it has been at it (from 5 s); one that does not (other engines) falls back to "last step X ago".
 *  A message sent mid-task and not yet read is called out. `lastStepTs` is the newest non-user event (epoch s). */
export function runningStatusText(b: Bot, lastStepTs: number, nowMs: number = Date.now()): string {
  if (b.status === "waiting") return "Waiting for you · answer, sign in or approve above";
  if (b.status !== "running") return "";
  let out = statusLabel(b);
  if (b.doing) {
    out += ` · ${DOING_WORDS[b.doing] || b.doing}`;
    const s = b.doing_since ? Math.floor(nowMs / 1000 - b.doing_since) : 0;
    if (s >= 5) out += ` · ${s < 60 ? `${s}s` : `${Math.floor(s / 60)} min`}`;
  } else {
    const quiet = lastStepTs ? fmtAgo(lastStepTs, nowMs) : "";
    if (quiet && quiet !== "now") out += ` · last step ${quiet}`;
  }
  const q = b.inbox_n || 0;
  if (q > 0) out += q === 1 ? " · your message is queued for its next step" : ` · ${q} messages are queued for its next step`;
  return out;
}

// Recency skips system notes: a browser going to sleep is not activity and must not reorder the list.
export const lastTs = (evs: BotEvent[]): number => {
  for (let i = evs.length - 1; i >= 0; i--) if (evs[i].role !== "system") return evs[i].ts;
  return 0;
};
// List order follows what you last did, not what the bot did, so rows stay put while agents work. lastTs still drives the row time + "New" marker.
// A `user` row you sent yourself. A routine's prompt is a user row too (bot.py routine_fire, via routine) but the schedule's
// doing, not yours: never the thing you last did, nor your answer to a card (thread answerTo), nor a reply after a hand back.
export const sentByYou = (e: BotEvent): boolean => e.role === "user" && e.via?.kind !== "routine";
// Routine prompts skipped here as the server's last_user_ts skips them.
export const lastUserTs = (evs: BotEvent[]): number => {
  for (let i = evs.length - 1; i >= 0; i--) if (sentByYou(evs[i])) return evs[i].ts;
  return 0;
};
// Card subtitle: the bot's latest message (not yours, not system noise), flattened to one plain line.
export const BOT_ROLES: BotEvent["role"][] = ["thought", "done", "question", "error"];
/** A message as a row's one plain line: no markdown marks, no line breaks. */
export const previewLine = (text?: string | null): string => (text ?? "").replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
export const lastBotMsg = (evs: BotEvent[]): string => {
  for (let i = evs.length - 1; i >= 0; i--)
    if (BOT_ROLES.includes(evs[i].role) && evs[i].text) return previewLine(evs[i].text);
  return "";
};

/** A RED BOT'S BANNER ABOVE ITS COMPOSER (D1669; owner, 2026-12-14: "bots in red >> have retry & ignore when bot is
 *  red"), or null for none. Only `error`: a `waiting` bot is blocked on a card in its chat — the card, and the composer
 *  under it, are its answer, and Stop ends it — so, as a task parked on a card (D1668), it gets no banner. `line` is the
 *  error's own words (`note`, the engine's exception) when the bot kept them. `retry` is the exact text to send again,
 *  or null (then the banner offers Ignore alone): `task` is only the task's display label (start_task's `label` — a
 *  routine's, a setup's "Sign in to …", the first of several queued messages), so it is never sent by itself. Retry is
 *  offered only when the failed task is plainly one message typed here: the newest user line came from this page (no
 *  `via`), quotes nothing (a reply reaches the model with the quote above it), no task finished after it (`done`), and
 *  its full text is the label itself. Anything else — a routine, a hand-off, an app or a text, a setup task, queued
 *  messages, events not loaded yet — cannot be told apart from the label, so it gets no Retry. */
export function botStuck(
  b: Pick<Bot, "status" | "note" | "task"> | undefined,
  events: readonly BotEvent[] = [],
): { line: string; retry: string | null } | null {
  if (!b || b.status !== "error") return null;
  const note = (b.note || "").replace(/\s+/g, " ").trim();
  return { line: note ? `Stopped with an error: ${note}` : "This bot stopped with an error.", retry: typedTask(b.task, events) };
}

/** What the banner says when Ignore was answered with the status still `error` (the bot's task thread was still
 *  closing when the press reached the server): not landed, the banner stays. */
export const IGNORE_NOT_LANDED = "The bot is still finishing. Try again in a moment.";

/** botStuck's Retry text: the newest user line's full text when it is the failed task's own plain web send. */
function typedTask(label: string | undefined, events: readonly BotEvent[]): string | null {
  const want = (label || "").trim();
  if (!want) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.role === "done") return null;  // a task finished after the last thing typed: the failed one began elsewhere
    if (e.role !== "user") continue;
    if ((e.via && e.via.kind !== "web") || e.reply) return null;
    const text = (e.text || "").trim();
    return text && text === want ? text : null;
  }
  return null;
}
