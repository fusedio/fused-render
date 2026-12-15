import { useEffect, useState } from "react";
import { getJson } from "./api";
import { listExperts, type Expert } from "./experts";

// What the sidebar's Bots entry says about the page behind it — the pure half,
// so the derivation is testable without a DOM or a poll (the shape
// tasks-lib.tasksPulse / pulseTitle set for the Tasks row).
//
// One bot row here is the SMALL shape `GET /api/bots/pulse` answers with (and
// the Bots page's own `/api/bots` rows satisfy it too, since they carry the
// same four fields): status, the newest event seq, the read mark and the hidden
// flag. Nothing else about a bot is the sidebar's business.
// `status` is a plain string here: platform may not import apps/bots, and the
// sidebar only ever compares it to the three words below.

export interface BotPulseRow {
  id: string;
  status: string;
  seq: number;
  /** The newest MESSAGE row's seq (bot.py news_seq) — system notes and delivery rows past it are bookkeeping, not
   *  news. Absent (an older server): `seq` stands in. */
  news_seq?: number | null;
  /** The seq the reader had read up to when they last opened the bot
   *  (`Bot.seen_seq`, D1386). Absent = never opened = nothing to catch up on,
   *  the same contract apps/bots/lib/unread.unreadOf keeps. */
  seen_seq?: number | null;
  hidden?: boolean;
  /** THE CLAUDE RAIL'S PINNED BOTS (2026-11-05): a pinned bot's face stands
   *  under the rail's favourites, its name the caption. Absent on an older
   *  server: no pinned bot, no face. `face` is the Bots page's own record
   *  (apps/bots lib/face `Face`), passed through untyped here. */
  pinned?: boolean;
  name?: string;
  face?: unknown;
  /** WHEN YOU LAST WROTE TO IT (bot.py `last_user_ts`, routine prompts not
   *  counted) and when it was made — the Bots page's list order, which the
   *  rail's pinned bots follow (claude-rail-lib `pinnedBots`). Absent on an
   *  older server: 0. */
  last_user_ts?: number;
  created?: number;
  /** WHAT WAS SAID LAST (bot.py `last_message`; D1630): how many messages
   *  the chat holds, the newest one's text (one line) and its time — the
   *  left +'s bot rows. Absent on an older server. */
  msgs?: number;
  last_text?: string;
  last_ts?: number;
  /** THE BOT HANDED ITS BROWSER TO THE READER (routes.py `needs_you`; D1639):
   *  blocked on them whatever its status says. Absent otherwise. */
  needs_you?: boolean;
  /** AN EXPERT'S ROW (`expertPulseRow`): a task session, not a bot of the
   *  bots backend — pinned, it stands on the rail like a bot. It has no
   *  event seqs, so it is never unread; working, it counts as running. */
  expert?: boolean;
}

/** An expert (`/api/experts` row) as a pulse row. */
export function expertPulseRow(e: Expert): BotPulseRow {
  return {
    id: e.id, status: e.working ? "running" : "idle", seq: 0, pinned: !!e.pinned, name: e.name, face: e.face,
    last_user_ts: 0, created: e.last?.at || e.created || 0, expert: true,
    // Its last line and when, for the left +'s row (D1638) — what it is
    // about until it has a chat, as its row on the Bots page reads; no
    // message count.
    last_text: (e.last?.text || e.about || "").replace(/\s+/g, " ").trim(), last_ts: e.last?.at || 0,
  };
}

export interface BotsPulse {
  /** Bots stopped on an approval / question card — `status === "waiting"`.
   *  The red half of the readout, like a blocked task. */
  waiting: number;
  /** Bots mid-task. */
  running: number;
  /** Bots that ended their last task in an error. Tooltip only. */
  error: number;
  /** Bots with events past the reader's mark — a COUNT OF BOTS, not of
   *  messages, the way the Tasks chip counts rows. */
  unread: number;
}

export const EMPTY_BOTS_PULSE: BotsPulse = { waiting: 0, running: 0, error: 0, unread: 0 };

/** Is there news in this bot the reader has not opened the bot to see? A bot
 *  never opened has nothing to catch up on (unread.ts's rule: `seen == null`
 *  → 0), so a fresh install does not light a chip over every seeded bot.
 *  Compared at the newest MESSAGE row (`news_seq`), not the raw `seq`: the
 *  page's unreadOf skips system and delivery rows, and until 2026-10-22 this
 *  did not — an idle-sleep note ("Browser closed after 20 minutes idle")
 *  appended after you had read everything lit the dot green over a bot whose
 *  list row showed nothing new, and nothing short of reopening it cleared it. */
export function botHasUnread(b: Pick<BotPulseRow, "seq" | "seen_seq" | "news_seq">): boolean {
  const newest = typeof b.news_seq === "number" ? b.news_seq : b.seq || 0;
  return typeof b.seen_seq === "number" && newest > b.seen_seq;
}

/** Hidden bots are off every list (the Bots page, the Home widget), so they are
 *  off this one too: a dot about a bot the reader cannot see would point at
 *  nothing. */
export function botsPulse(rows: BotPulseRow[]): BotsPulse {
  const p: BotsPulse = { ...EMPTY_BOTS_PULSE };
  for (const b of rows) {
    if (b.hidden) continue;
    if (b.status === "waiting") p.waiting += 1;
    else if (b.status === "running") p.running += 1;
    else if (b.status === "error") p.error += 1;
    if (botHasUnread(b)) p.unread += 1;
  }
  return p;
}

export function sameBotsPulse(a: BotsPulse, b: BotsPulse): boolean {
  return a.waiting === b.waiting && a.running === b.running && a.error === b.error && a.unread === b.unread;
}

/** "1 waiting" — the red readout. The word is the bot status's own
 *  (`BotStatus` "waiting", statusLabel "waiting for you"): one name for one
 *  state on the row, in the rail and on the page, the rule the Tasks row's
 *  "blocked" follows. No singular/plural fork, for the same reason. */
export function botsWaitingLabel(n: number): string {
  return `${n} waiting`;
}

/** "2 running" — the yellow readout, worded exactly like the Tasks row's. */
export function botsRunningLabel(n: number): string {
  return `${n} running`;
}

/** The collapsed dot's tooltip and the expanded words' — the sidebar's ONE
 *  sentence about the Bots page. Waiting first: it is the only part that asks
 *  the reader to act. Errors and unread bots are said here and nowhere else. */
export function botsPulseTitle(p: BotsPulse): string {
  const parts: string[] = [];
  if (p.waiting > 0) parts.push(botsWaitingLabel(p.waiting));
  if (p.running > 0) parts.push(botsRunningLabel(p.running));
  if (p.error > 0) parts.push(`${p.error} error`);
  if (p.unread > 0) parts.push(`${p.unread} unread`);
  return parts.join(" · ");
}

// ---- the poll ---------------------------------------------------------------
//
// Shaped like shell/tasksPulse, for the same reason:
//
// ONE POLL, TWO READERS. The Bots page already polls `/api/bots` every 1.5–3 s
// while it is mounted (apps/bots/state/store.ts `loop`), and those rows carry
// everything this module needs. So while the page is up it PUBLISHES each
// answer here (`publishBots`) and this module does not call the server at all;
// with the page gone, the sidebar asks `GET /api/bots/pulse` itself — a few
// bytes per bot, no events, no usage, no side effects — every 30 s, or 10 s
// while a bot is running. Two readers, one source, no beat where they disagree.
//
// WHAT IS NOT HERE: the route. "The reader is on /bots" is the sidebar's fact
// (it suppresses the dot there, as it does for Tasks); this store only counts.

const ACTIVE_MS = 10_000;
const IDLE_MS = 30_000;

let pulse: BotsPulse = EMPTY_BOTS_PULSE;
/** The rows the summary was made from — the Claude rail's pinned bots read
 *  them (`useBotsRows`); hidden bots are left in, as the page leaves them. */
const ROWS_KEY = "fused-render:pinned-bots";
let rows: BotPulseRow[] = memoRows();
const rowListeners = new Set<(r: BotPulseRow[]) => void>();
let timer: number | null = null;
let inFlight = false;
/** Bumped by every publish; a self-poll that departed before a fresher
 *  publish landed must lose, not overwrite (the tasksPulse rule). */
let generation = 0;
/** Owners feeding this store from their OWN poll (the Bots page). While there
 *  is one, this module never polls. */
let feeders = 0;
const listeners = new Set<(p: BotsPulse) => void>();

/** THE PINNED BOTS, REMEMBERED ACROSS A RELOAD (owner, 2026-11-09:
 *  "everything should show up instantly"): the rail's foot drew no faces
 *  until the first poll answered. The pinned, shown rows of the last answer
 *  are kept in localStorage and are the rows until the poll lands; the
 *  summary (the dots) is never made from them — it waits for a real answer. */
function memoRows(): BotPulseRow[] {
  try {
    const v = JSON.parse(localStorage.getItem(ROWS_KEY) ?? "null") as unknown;
    return Array.isArray(v) ? (v as BotPulseRow[]).filter((b) => b && typeof b.id === "string") : [];
  } catch {
    return [];
  }
}
function memoWriteRows(next: BotPulseRow[]): void {
  try {
    localStorage.setItem(ROWS_KEY, JSON.stringify(next.filter((b) => b.pinned === true && !b.hidden)));
  } catch {
    /* no storage: nothing remembered */
  }
}

/** BOTS UNAVAILABLE (the config's answer, platform/lib/bots-available): the
 *  remembered faces are of nothing this server offers — forget them, so no
 *  reload draws them again (CodeRabbit on #2205). */
export function forgetPinnedBots(): void {
  try {
    localStorage.removeItem(ROWS_KEY);
  } catch {
    /* no storage */
  }
  if (rows.length === 0) return;
  rows = [];
  for (const l of rowListeners) l(rows);
}

/** PINS IN FLIGHT (D1698): a Pin or Unpin pressed in this document or in
 *  another one of this origin, by bot id, until the server has its answer.
 *  Every answer that lands meanwhile — a self-poll that left before the
 *  write, the Bots page's own poll — wears the pressed value, so a face
 *  neither waits for the write nor blinks back off the bar. `was`: the row's
 *  pin before the press, put back if the server refuses it. */
const heldPins = new Map<string, { pinned: boolean; token: string; was?: boolean }>();
function withHeldPins(next: BotPulseRow[]): BotPulseRow[] {
  if (heldPins.size === 0) return next;
  return next.map((b) => {
    const h = heldPins.get(b.id);
    return h && b.pinned !== h.pinned ? { ...b, pinned: h.pinned } : b;
  });
}

/** The pin a press (here or in another document) is still waiting on the
 *  server for, if any: the Bots page's own poll wears it as this store does. */
export function heldPin(id: string): boolean | undefined {
  return heldPins.get(id)?.pinned;
}

/** THE PRESS, TOLD TO EVERY OTHER DOCUMENT AS IT HAPPENS: the tab's host
 *  (its left bar), the other tabs and windows. `hold` when pressed, then
 *  `done` or `undo` once the server answers; `announceBotsChanged` follows a
 *  `done`, and each reader then reads the server. A document hears these
 *  once something in it reads the bots (`hearBotPins`). */
export const BOT_PINS_CHANNEL = "fused-render:bot-pins";
/** This document heard another one's press: its Bots page, if any, merges it. */
export const BOT_PIN_HELD_EVENT = "fused-render:bot-pin-held";
type PinNote = { id: string; pinned: boolean; token: string; phase: "hold" | "done" | "undo" };
let pinChannel: BroadcastChannel | null | undefined;
function pinBus(): BroadcastChannel | null {
  if (pinChannel !== undefined) return pinChannel;
  try {
    pinChannel = new BroadcastChannel(BOT_PINS_CHANNEL);
    pinChannel.onmessage = (e: MessageEvent) => hearPinNote(e.data as PinNote);
  } catch {
    pinChannel = null; // no BroadcastChannel: the storage stamp after the write still reaches everyone
  }
  return pinChannel;
}
function tellPin(note: PinNote): void {
  try {
    pinBus()?.postMessage(note);
  } catch {
    /* a closed channel: the storage stamp still follows */
  }
}
/** Hear other documents' pins from now on (idempotent). */
export function hearBotPins(): void {
  pinBus();
}

/** Hold a press: this document's rows wear it now. */
function holdPin(id: string, pinned: boolean, token: string): void {
  heldPins.set(id, { pinned, token, was: rows.find((b) => b.id === id)?.pinned });
  generation += 1; // a self-poll already in the air predates the press: it loses
  recompute(rows);
}
/** The server answered `token`'s press: drop the hold — keeping the pin it
 *  showed, or putting the row back. A later press of the same bot holds its
 *  own value, and its own answer settles it. */
function settlePin(id: string, token: string, ok: boolean): boolean {
  const h = heldPins.get(id);
  if (h?.token !== token) return false;
  heldPins.delete(id);
  generation += 1; // a self-poll that left before the write landed may carry the old pin
  recompute(ok ? rows : rows.map((b) => (b.id === id ? { ...b, pinned: h.was } : b)));
  return true;
}
function hearPinNote(n: PinNote): void {
  if (!n || typeof n.id !== "string" || typeof n.token !== "string") return;
  if (n.phase === "hold") holdPin(n.id, n.pinned === true, n.token);
  else if (!settlePin(n.id, n.token, n.phase === "done")) return;
  window.dispatchEvent(new Event(BOT_PIN_HELD_EVENT));
}

/** PIN OR UNPIN A BOT, EVERYWHERE AT ONCE (D1698): this document's rows move
 *  now — the bar's face, every menu's Pin/Unpin — and so do every other
 *  document's (`BOT_PINS_CHANNEL`); then `write` asks the server. Once it
 *  answers every reader reads the server again (`announceBotsChanged`); a
 *  refusal puts the row back everywhere and rejects with the server's error.
 *  Before this the Bots page's "Pin to top" reached the bar, in the tab's
 *  host document, on its 30 s idle poll. */
export async function pinBotRow(id: string, pinned: boolean, write: () => Promise<unknown>): Promise<void> {
  const token = `${Date.now()}:${Math.random().toString(36).slice(2)}`;
  holdPin(id, pinned, token);
  tellPin({ id, pinned, token, phase: "hold" });
  try {
    await write();
  } catch (e) {
    settlePin(id, token, false);
    tellPin({ id, pinned, token, phase: "undo" });
    throw e;
  }
  settlePin(id, token, true);
  tellPin({ id, pinned, token, phase: "done" });
  announceBotsChanged();
}

function recompute(next_rows: BotPulseRow[]) {
  next_rows = withHeldPins(next_rows);
  rows = next_rows;
  memoWriteRows(next_rows);
  for (const l of rowListeners) l(rows);
  const next = botsPulse(rows);
  if (sameBotsPulse(pulse, next)) return;
  pulse = next;
  for (const l of listeners) l(next);
}

/** Bounded: a request that never settles would leave `inFlight` true and the
 *  timer unarmed for the life of the document — stale counts until a reload
 *  (CodeRabbit, #1796). The owner answers in milliseconds; a forwarded call
 *  to a wedged owner is what the bound is for. */
const REQUEST_MS = 15_000;

/** AN OLDER OWNER'S PULSE carries no `pinned` (the bots are served by the
 *  process that owns them — the desktop app, which may run older code than
 *  this page): the pin, name and face are read once per poll off the full
 *  `/api/bots` listing instead, `fast=1` (no screenshots), and merged by
 *  id. A pulse that carries the field is taken as is. */
/** THE PIN, NAME AND FACE OF THE ROWS BEFORE, for rows that came without
 *  them (an older owner's pulse whose `/api/bots` enrichment failed;
 *  CodeRabbit on #2205): a failed read is no answer about pins, so it must
 *  not unpin every face on the rail — or blank the remembered ones for the
 *  next reload. A row that carries its own `pinned` is taken as is; a bot
 *  `prev` never knew stays unpinned. */
export function carryPins(next: readonly BotPulseRow[], prev: readonly BotPulseRow[]): BotPulseRow[] {
  const byId = new Map(prev.filter((b) => typeof b.pinned === "boolean").map((b) => [b.id, b]));
  return next.map((b) => {
    if (typeof b.pinned === "boolean") return b;
    const p = byId.get(b.id);
    return p ? { ...b, pinned: p.pinned, name: p.name, face: p.face ?? null } : b;
  });
}

async function withPins(rows: BotPulseRow[], prev: readonly BotPulseRow[]): Promise<BotPulseRow[]> {
  if (rows.length === 0 || rows.some((b) => typeof b.pinned === "boolean")) return rows;
  try {
    const full = await getJson<{ bots: { id: string; pinned?: boolean; name?: string; face?: unknown }[] }>(
      "/api/bots?fast=1",
      { signal: AbortSignal.timeout(REQUEST_MS) },
    );
    const byId = new Map((full.bots ?? []).map((b) => [b.id, b]));
    return rows.map((b) => {
      const f = byId.get(b.id);
      return f ? { ...b, pinned: !!f.pinned, name: f.name, face: f.face ?? null } : b;
    });
  } catch {
    return carryPins(rows, prev);
  }
}

export function getBotsPulse(): Promise<{ bots: BotPulseRow[] }> {
  return getJson<{ bots: BotPulseRow[] }>("/api/bots/pulse", { signal: AbortSignal.timeout(REQUEST_MS) });
}

/** The store's rows (`poll` names its own answer `rows`). */
function current(): BotPulseRow[] {
  return rows;
}

/** HAS AN ANSWER LANDED IN THIS DOCUMENT (a poll's, or the Bots page's
 *  `publishBots`)? Until then the rows are only what the last session
 *  remembered (`memoRows`) — or nothing — and say nothing about which bots
 *  exist now: an empty list is "not asked yet", not "none". A reader that
 *  lets something go when its bot is gone (the rail's pinned bot window)
 *  waits for this. */
let answered = false;
export function botsPulseAnswered(): boolean {
  return answered;
}

/** The rows as they stand now, outside React (the same answer the hooks
 *  hold, without a render's lag). */
export function botsRowsNow(): BotPulseRow[] {
  return rows;
}

/** THE EXPERTS, BESIDE THE BOTS (owner, 2026-11-25: "experts should have the
 *  same privilege as the bots"): the bots backend does not know them, so
 *  each self-poll reads `/api/experts` too. A failed
 *  read keeps the expert rows it had, so a pinned expert's ring does not
 *  blink off the rail. */
async function expertRows(prev: readonly BotPulseRow[]): Promise<BotPulseRow[]> {
  try {
    return (await listExperts()).map(expertPulseRow);
  } catch {
    return prev.filter((b) => b.expert);
  }
}

/** THE SERVER RUNS NO BOTS (Windows; bots-available `settle` says so): its
 *  Bots page is the experts alone, and so is this feed — `/api/bots/pulse` is
 *  not asked, where it would fail and take the experts' answer down with it
 *  (Bugbot and CodeRabbit on #2906: the left +'s list had no expert there). */
let noBots = false;
export function setBotsMissing(missing: boolean): void {
  noBots = missing;
}

/** One poll's rows: the bots (none asked for on a server without them), then
 *  the experts. Exported for its test. */
export async function pollRows(
  before: readonly BotPulseRow[],
  io: { pulse: () => Promise<{ bots: BotPulseRow[] }>; experts: (prev: readonly BotPulseRow[]) => Promise<BotPulseRow[]> } = {
    pulse: getBotsPulse,
    experts: expertRows,
  },
): Promise<BotPulseRow[]> {
  const [r, experts] = await Promise.all([noBots ? Promise.resolve({ bots: [] as BotPulseRow[] }) : io.pulse(), io.experts(before)]);
  return [...(await withPins(r.bots ?? [], before.filter((b) => !b.expert))), ...experts];
}

/** A nudge landed while a poll was in the air: that answer may predate the
 *  change, so one more poll runs as soon as it settles. */
let again = false;

async function poll() {
  if (inFlight) {
    again = true;
    return;
  }
  inFlight = true;
  again = false;
  const departed = generation;
  try {
    const rows = await pollRows(current());
    if (feeders === 0 && generation === departed) publishBots(rows);
  } catch {
    // Bots off, no owner (503), or a restart mid-poll: not news. The row keeps
    // its last answer rather than blanking a dot over one lost request; the
    // Bots page explains an unreachable worker itself.
  } finally {
    inFlight = false;
    if (again && feeders === 0 && listeners.size + rowListeners.size > 0) void poll();
    else schedule();
  }
}

// ---- "a bot just changed" ----------------------------------------------------
//
// THE SAME DOCUMENT AND EVERY OTHER ONE. A change a reader makes to a bot's
// status in one document — Ignore on a red bot (D1669), in the rail's bot
// window, the Bots page or another tab — must reach every left-bar ring now,
// not on the next idle tick (30 s). The pulse has no server feed to wake it,
// so the press throws a signal over the wall, as the chat's CHAT_ACTIVITY_KEY
// does for tasks: a window event for this document, a localStorage stamp
// (`ts:nonce`, never read as a fact) that every other document of this origin
// hears through `storage` — a second tab, the shell around an embedded page.
// Each reader then asks the server; the answer, not the signal, is the news.
// A document whose Bots page feeds the store polls on its own short clock
// (1.5–3 s) and is left to it.

export const BOTS_CHANGED_EVENT = "fused-render:bots-changed";
export const BOTS_ACTIVITY_KEY = "fused-render:bots-activity";

export function announceBotsChanged(): void {
  try {
    localStorage.setItem(BOTS_ACTIVITY_KEY, `${Date.now()}:${Math.random().toString(36).slice(2)}`);
  } catch {
    /* no storage: this document still hears the event below */
  }
  window.dispatchEvent(new Event(BOTS_CHANGED_EVENT));
}

/** Ask now, if anyone here reads the pulse and no page feeds it. */
export function nudgeBotsPulse(): void {
  if (feeders > 0 || listeners.size + rowListeners.size === 0) return;
  void poll();
}

let heard = false;
function hearBotsChanged(): void {
  if (heard || typeof window === "undefined") return;
  heard = true;
  hearBotPins();
  window.addEventListener(BOTS_CHANGED_EVENT, nudgeBotsPulse);
  window.addEventListener("storage", (e: StorageEvent) => {
    if (e.key === BOTS_ACTIVITY_KEY) nudgeBotsPulse();
  });
}

/** Arm the next self-poll — or, with a feeder up or nobody reading, do not. */
function schedule() {
  if (timer !== null) window.clearTimeout(timer);
  timer = null;
  if (listeners.size + rowListeners.size === 0 || feeders > 0) return;
  timer = window.setTimeout(poll, pulse.running > 0 ? ACTIVE_MS : IDLE_MS);
}

/** An answer landed — the page's own or this module's. */
export function publishBots(rows: BotPulseRow[]) {
  generation += 1;
  answered = true;
  recompute(rows);
  schedule();
}

/** "I poll `/api/bots` myself; take my answers and make no calls of your own."
 *  Returns the release. The hook below holds one for the Bots page's mount;
 *  this is the hook's body as a plain function so a test can hold and release
 *  one without React. */
export function feedBots(): () => void {
  feeders++;
  schedule();
  return () => {
    feeders--;
    // The page just left. Its last rows stand, but the next change would wait
    // out a whole idle tick (30 s) before the rail heard of it — ask now
    // instead, if anyone is still reading. poll() re-arms the timer itself.
    if (feeders === 0 && listeners.size > 0) void poll();
    else schedule();
  };
}

/** Held by the Bots page for exactly as long as it is mounted. */
export function useBotsFeeder() {
  useEffect(() => feedBots(), []);
}

/** Test seam: how many owners are feeding the store right now. */
export function botsPulseFeeders(): number {
  return feeders;
}

/** Subscribe to the summary. Polling starts with the first reader and stops
 *  with the last — nothing polls for a sidebar nobody has mounted. */
export function useBotsPulse(enabled: boolean = true): BotsPulse {
  const [current, setCurrent] = useState<BotsPulse>(pulse);
  useEffect(() => {
    // Bots unavailable on this server (Windows): no reader, so no poll.
    if (!enabled) return;
    hearBotsChanged();
    listeners.add(setCurrent);
    setCurrent(pulse);
    if (feeders === 0) void poll();
    else schedule();
    return () => {
      listeners.delete(setCurrent);
      schedule();
    };
  }, [enabled]);
  return current;
}

/** Subscribe to the ROWS (the Claude rail's pinned bots): the same poll as
 *  the summary, the same feeder rule; hidden bots are in the answer. */
export function useBotsRows(enabled: boolean = true): BotPulseRow[] {
  const [current, setCurrent] = useState<BotPulseRow[]>(rows);
  useEffect(() => {
    if (!enabled) return;
    hearBotsChanged();
    rowListeners.add(setCurrent);
    setCurrent(rows);
    if (feeders === 0) void poll();
    else schedule();
    return () => {
      rowListeners.delete(setCurrent);
      schedule();
    };
  }, [enabled]);
  return enabled ? current : EMPTY_ROWS;
}
const EMPTY_ROWS: BotPulseRow[] = [];

/** Test seam: forget every answer and owner. */
export function resetBotsPulseForTests() {
  noBots = false;
  heldPins.clear();
  pinChannel?.close();
  pinChannel = undefined;
  pulse = EMPTY_BOTS_PULSE;
  rows = [];
  answered = false;
  try {
    localStorage.removeItem(ROWS_KEY);
  } catch {
    /* no storage */
  }
  rowListeners.clear();
  generation = 0;
  feeders = 0;
  inFlight = false;
  again = false;
  if (timer !== null && typeof window !== "undefined") window.clearTimeout(timer);
  timer = null;
  listeners.clear();
}
