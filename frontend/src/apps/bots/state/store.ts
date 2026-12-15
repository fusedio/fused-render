// Shared state (OpenBot core.js `state` + chat.js's unread maps), as a tiny external store for useSyncExternalStore.
//
// The snapshot is replaced (never mutated) on every change, so `useBots()` re-renders exactly when something
// changed, and per-bot event arrays keep their identity when that bot got nothing new (memo-friendly).
// Changes made inside batch() publish once, at the end. Module code reads getState(); React reads useBots().
//
// Also here: the poll loop (one in flight), act(), the banner, the status toast, select() + the `/bots/<id>` URL
// (routes.ts: the selection IS the path), the UI request slots (dialog / context menu) the panes open each other
// with, and the Builds chip. The Tasks / Apps / Preferences pages are routes too (App.tsx reads them), not a slot.
import { useSyncExternalStore } from "react";
import { isLanHost } from "@platform/lib/host";
import { api, apiHooks, expertApi, isWorkspaceBusy, markBotSeen, type Bot, type BotEvent, type Face, type ImessageState, type SlowCall, type StatusReply, type UsageSummary, ApiError } from "../lib/api";
import { readBotsMissing } from "@platform/lib/bots-available";
import { listExperts, type Expert } from "@platform/lib/experts";
import { SEEN_KEY, newMarkFor, parseSeenMap, unreadOf, unviewedOf } from "../lib/unread";
import { landingBot } from "../lib/landing";
import { botHasUnread } from "@platform/lib/botsPulse";
import { getPrefsShared, putBotsPref } from "@platform/lib/api";
import { lastUserTs, noBrowser, sentByYou } from "../lib/derive";
import { chime, notifyEvents, notifyHandover, updateTitle } from "../lib/notify";
import type { NewBotPick } from "../lib/presets";
import { botsMounted } from "../lib/root";
import { BOT_PIN_HELD_EVENT, BOTS_ACTIVITY_KEY, BOTS_CHANGED_EVENT, announceBotsChanged, expertPulseRow, hearBotPins, heldPin, pinBotRow, publishBots } from "@platform/lib/botsPulse";
import { BOTS_OPEN_EVENT, BOTS_PREFIX, botHref, isBotsPath, parseBotsPath, searchSansTask } from "../routes";
import { navigateUrl, replaceSearch } from "@platform/lib/router";
import { isPageHidden, isTabHidden, TAB_VISIBILITY_EVENT } from "@platform/lib/pause-while-hidden";
import { appFocused, readerHere } from "@platform/lib/reader-here";

export { SLOW_MS, STALL_MS } from "../lib/api";

// ------------------------------------------------------------------ shape ----
export interface Toast { id: number; text: string; label: string; dot: string; ts: number; out: boolean }
export interface BuildsChip { n: string; live: boolean; warn: boolean; fresh: boolean; title: string; hidden: boolean }
/** A dialog another module asked for. Known kinds: newBot, settings, usage, browsers, failures, exportBot (dialogs/Dialogs.tsx owns them).
 *  newBot without `pick` is the preset chooser (#pmodal); with `pick` it is the bot dialog filled in from that pick. */
export interface DialogReq { kind: "newBot" | "settings" | "usage" | "browsers" | "failures" | "exportBot" | (string & {}); id?: string | null; pick?: NewBotPick; [k: string]: unknown }
/** The bot context menu (components/BotMenu.tsx): openMenu(id, x, y, live, alignRight); one row set wherever it opens. */
export interface MenuReq { id: string; x: number; y: number; live?: boolean; alignRight?: boolean }

export interface BotsState {
  bots: Bot[];
  /** id → merged events, oldest first, capped at EVENT_CAP. */
  events: Record<string, BotEvent[]>;
  /** id → last seq the page holds (sent as `cursors`). */
  cursors: Record<string, number>;
  sel: string | null;
  usage: UsageSummary | null;
  imessage: ImessageState | null;
  /** id → last seq as of opening that bot: the server's Bot.seen_seq, max-merged with marks this page sent that the
   *  server has not echoed yet (pollOnce, markSeen). Absent = never opened. */
  seen: Record<string, number>;
  /** id → the "N new messages" baseline. */
  base: Record<string, number>;
  /** id → seqs scrolled into view at least once. Mutated in place by the thread's observer (see viewedSet). */
  viewed: Record<string, Set<number>>;
  /** Where the "New" rule sits; set when a bot is opened, cleared on switching. */
  newMark: { id: string; seq: number } | null;
  /** The pill's count (unviewed messages below you). */
  newCount: number;
  /** The thread sits at its end (following along). */
  pinned: boolean;
  showHidden: boolean;
  /** A poll has answered at least once in this document (pollOnce): until then an empty `bots` is "not yet known",
   *  not "none" — the rail's Bots card shows "Loading…" on the one and "No bots yet" on the other (Bugbot on #2206). */
  polled: boolean;
  /** A poll landed while the live view was open; the thread pins to the end when it closes. */
  /** Calls slower than SLOW_MS (last 30). */
  slow: SlowCall[];
  /** The live view is open: polls every 400 ms and ask for `fast` status. */
  fast: boolean;
  /** Bumped by select(): OpenBot's render(true), "scroll the thread to the end on a new bot". */
  scrollThread: number;
  /** jumpTo(): the message the thread scrolls to once it renders that bot (null once done). */
  scrollSeq: { bot: string; seq: number } | null;
  /** Set by send(): the next render shows the message you just sent. The thread clears it (setScrollToEnd(false)). */
  scrollToEnd: boolean;
  /** `sticky`: survives the poll's and the stall hook's hideBanner (only Retry / Dismiss or the action clear it).
   *  `action`: a button beside Retry (the "workspace_busy" 409's Override). */
  banner: { show: boolean; text: string; sticky?: boolean; action?: { label: string; run: () => Promise<void> } };
  toasts: Toast[];
  buildsChip: BuildsChip;
  ui: { dialog: DialogReq | null; menu: MenuReq | null };
  /** One-shot after a hand back (the bot's `handback.seq` moved): the composer of bot `id` offers "Anything <name> should know?" until `until`. */
  noteFor: { id: string; until: number } | null;
}

export const EVENT_CAP = 600;
const EMPTY: BotEvent[] = [];

/** The bot the URL names (`/bots/<id>`), else null. */
const urlSel = (): string | null => {
  try { const r = parseBotsPath(location.pathname); return r.kind === "bot" ? r.id : null; } catch { return null; }
};

let S: BotsState = {
  bots: [], events: {}, cursors: {}, sel: typeof location === "undefined" ? null : urlSel(),
  usage: null, imessage: null,
  seen: {}, base: {}, viewed: {}, newMark: null, newCount: 0, pinned: true,
  showHidden: false, polled: false, slow: [], fast: false, scrollThread: 0, scrollToEnd: false, scrollSeq: null,
  banner: { show: false, text: "" }, toasts: [],
  buildsChip: { n: "", live: false, warn: false, fresh: false, title: "Tasks · Claude tasks that create fused apps", hidden: false },
  ui: { dialog: null, menu: null },
  noteFor: null,
};

// ------------------------------------------------------------------ plumbing ----
const listeners = new Set<() => void>();
let depth = 0, pending = false;
function emit() { for (const l of [...listeners]) l(); }
/** Merge a patch into a fresh snapshot and publish (deferred inside batch()). */
function commit(patch: Partial<BotsState>) {
  S = { ...S, ...patch };
  if (depth) pending = true; else emit();
}
/** Run fn with every change it makes published once, at the end. */
export function batch<T>(fn: () => T): T {
  depth++;
  try { return fn(); }
  finally { if (--depth === 0 && pending) { pending = false; emit(); } }
}
export const getState = (): BotsState => S;
export const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
/** Escape hatch for fields without a setter of their own. */
export const setState = (patch: Partial<BotsState>): void => commit(patch);
/** Republish unchanged state (OpenBot's bare render()), e.g. after mutating viewed in place. */
export const touch = (): void => commit({});
/** The whole state; re-renders on every change. */
export const useBots = (): BotsState => useSyncExternalStore(subscribe, getState, getState);
/** One derived value; re-renders only when it changes (must return a primitive or a stable reference). */
export function useBotsSelector<T>(sel: (s: BotsState) => T): T {
  return useSyncExternalStore(subscribe, () => sel(S), () => sel(S));
}

// ------------------------------------------------------------------ helpers ----
/** The selected bot. */
export const cur = (): Bot | undefined => S.bots.find((b) => b.id === S.sel);
export const botById = (id: string | null | undefined): Bot | undefined => (id ? S.bots.find((b) => b.id === id) : undefined);
/** A bot's merged events (a stable empty array when none). */
export const eventsOf = (id: string | null | undefined): BotEvent[] => (id && S.events[id]) || EMPTY;
export const errMsg = (e: unknown): string => String((e as { message?: unknown })?.message || e);

// ------------------------------------------------------------------ prefs ----
// The three page-wide switches (Settings > General) are server prefs (shell/prefs.py `bots_autostage`, `bots_sounds`,
// `bots_clear_enabled`; GET /api/prefs → `bots`), D1386. They used to be localStorage, but the desktop app walks ports
// 1777..1787 then an ephemeral one and each port is a new origin with empty storage, so a relaunch on another port
// quietly turned the chime back on and the Clear context button back off. Reads stay synchronous: `flagMem` is the
// in-memory copy, seeded once per document by hydrateBotsPrefs (App mount) and advanced by the setters at once, so a
// switch governs the page the moment it flips. Until the GET lands a flag reads as its default (the server's default
// too); the first poll can open Stage on a hand-over in that window even if autostage was turned off (accepted: the
// GET is one local request racing the first /api/bots poll).
type BotsPrefKey = "bots_autostage" | "bots_sounds" | "bots_clear_enabled";
const flagMem = new Map<BotsPrefKey, boolean>();
/** A flag flipped in this document: the hydrate GET, which may have started before the write, must not undo it, and
 *  an old localStorage value must not be imported over it. */
const flagLocal = new Set<BotsPrefKey>();
const readFlag = (k: BotsPrefKey, dflt = true): boolean => flagMem.get(k) ?? dflt;
const writeFlag = (k: BotsPrefKey, on: boolean): void => {
  flagMem.set(k, on); flagLocal.add(k);
  void putBotsPref(k, on).catch(() => { /* the switch still governs this document; the next write retries */ });
};
/** import-only (D1386): the old localStorage key ("1" / "0"), its prefs key, the `Prefs.bots` field and the default. */
const FLAG_IMPORT: [string, BotsPrefKey, "autostage" | "sounds" | "clear_enabled", boolean][] = [
  ["browser-bot.autostage", "bots_autostage", "autostage", true],
  ["browser-bot.sounds", "bots_sounds", "sounds", true],
  ["browser-bot.clear", "bots_clear_enabled", "clear_enabled", false],
];
const dropKey = (k: string): void => { try { localStorage.removeItem(k); } catch { /* no storage */ } };
let hydrated: Promise<void> | null = null;
/** Seed the page-wide switches from the server, once per document (the Bots route remounts; this does not re-run),
 *  and run the one-shot D1386 import of the old localStorage keys.
 *
 *  The server is read FIRST and an old switch key is imported only while the server still holds that pref's default.
 *  The port walk leaves one stale copy per origin: the user may have flipped the switch on 1778 (which is now the
 *  server value) while 1777's old key still says otherwise, so a server value off its default was set by the user and
 *  wins. The old key is removed once that decision is made; a pushed value's key only after its PUT succeeded, so a
 *  failed push re-decides next load under the same gate. An unreachable server (or one without `bots`) decides
 *  nothing and keeps the keys. A switch flipped in this document before the GET landed beats both.
 *
 *  The seen map needs no gate: `/seen` only ever RAISES a bot's seen_seq (bots/routes.py `_seen`, under the bot lock),
 *  so a stale origin's lower mark is a no-op server-side, and the local max-merge never lowers either. Its key goes
 *  once every POST landed or 404'd (a bot deleted since: final); any other failure keeps it for the next load. */
export function hydrateBotsPrefs(): Promise<void> {
  return hydrated || (hydrated = hydrateOnce());
}
async function hydrateOnce(): Promise<void> {
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    if (raw !== null) {
      const imported = parseSeenMap(raw);
      // Shown at once: the first render must not paint every bot as never opened while the POSTs travel; pollOnce's
      // max-merge keeps these until the server echoes them (or a higher mark of its own wins).
      commit({ seen: maxMerge(S.seen, imported) });
      void Promise.allSettled(Object.entries(imported).map(([id, seq]) => markBotSeen(id, seq))).then((rs) => {
        // The key goes only when the server HAS the marks: every POST landed, or 404'd (a bot deleted since —
        // nothing to mark, final). A network error or 5xx keeps the key so the next load imports again.
        const landed = rs.every((r) => r.status === "fulfilled" || (r.reason instanceof ApiError && r.reason.status === 404));
        if (landed) dropKey(SEEN_KEY);
      });
    }
  } catch { /* storage blocked: nothing to import */ }
  let server: { autostage?: unknown; sounds?: unknown; clear_enabled?: unknown } | undefined;
  try { server = (await getPrefsShared()).bots; } catch { /* server unreachable: defaults stand; the poll's banner says why */ }
  if (server) {
    for (const [old, key, field, dflt] of FLAG_IMPORT) {
      const sv = typeof server[field] === "boolean" ? (server[field] as boolean) : dflt;
      let v: string | null = null;
      try { v = localStorage.getItem(old); } catch { /* no storage */ }
      if (flagLocal.has(key)) { if (v !== null) dropKey(old); continue; }  // flipped here meanwhile: that wins
      if (v !== null && sv === dflt && (v === "1") !== dflt) {
        flagMem.set(key, v === "1");
        void putBotsPref(key, v === "1").then(() => dropKey(old), () => {});
        continue;
      }
      flagMem.set(key, sv);
      if (v !== null) dropKey(old);
    }
  }
  touch();  // an open chat header follows clear_enabled
}
/** "Open the browser when a bot needs me": a bot-initiated hand-over on the selected bot opens Stage by itself. */
export const autoStage = (): boolean => readFlag("bots_autostage");
export const setAutoStage = (on: boolean): void => writeFlag("bots_autostage", on);
/** The hand-over chime (lib/notify.ts chime). */
export const soundsOn = (): boolean => readFlag("bots_sounds");
export const setSounds = (on: boolean): void => writeFlag("bots_sounds", on);
/** The chat header's Clear context button (ChatPane.tsx, Bot.clear_context): a feature flag, OFF by default. Off, the
 *  button is not rendered at all; markers already in a thread still fold it (Thread.tsx). The setter republishes so
 *  an open header follows the switch at once. */
export const clearContextOn = (): boolean => readFlag("bots_clear_enabled", false);
export const setClearContext = (on: boolean): void => { writeFlag("bots_clear_enabled", on); touch(); };

// ------------------------------------------------------------------ hand-over ----
// The bot asked for you in its browser (control_by flipped to "bot"): open Stage. lib/cdp.ts registers openFull here
// (it imports this module, so importing it back would be a cycle).
type HandoverHook = (opts: { focus: boolean }) => void;
let handoverHook: HandoverHook | null = null, closeHook: (() => void) | null = null;
/** cdp.ts: `open` = openFull, `close` = leave Stage and drop the live socket (handBack(true) minus the giveback). */
export function onHandover(open: HandoverHook, close: () => void): void { handoverHook = open; closeHook = close; }
const closeStage = (): void => { if (closeHook) closeHook(); else setFast(false); };
/** Waiting for an open dialog / menu to close before Stage opens for this bot. */
let pendingStage: string | null = null;
/** The bot whose hand-over opened the current Stage by itself; the poll closes it again when that hand-over ends.
 *  null for a Stage you opened by hand (watch mode), which only you close. Cleared whenever Stage closes (setFast). */
let autoOpened: string | null = null;
/** The bot asked for you in its browser (the list dot, the title prefix, the composer hint, the one-time alert). Stays
 *  true through a pop-out to a real window: that is the same hand-over, not a new one. */
export const needsYou = (b: Bot | undefined): boolean => !!b && !!b.control && b.control_by === "bot";
/** ...and Stage can show it: the task has not ended and the browser is not popped out (nothing to stream). The same
 *  checks that close an auto-opened Stage, so a remount never flashes one open for a poll. */
const stageable = (b: Bot | undefined): boolean => needsYou(b) && !noBrowser(b) && b!.status !== "idle" && b!.status !== "error" && !b!.browser?.headed;
/** Open Stage for the selected bot `id` unless it is already open or the pref is off; with a dialog / menu up, later
 *  (closeDialog / closeMenu). Unsent composer text keeps its focus: the page does not take the keyboard then. */
function requestStage(id: string): void {
  if (!autoStage() || id !== S.sel) return;
  // Stage is already up (opened for another bot's hand-over, or by hand): it now serves this bot, so this bot's hand
  // back closes it, not the first one's.
  if (S.fast) { if (autoOpened) autoOpened = id; return; }
  if (S.ui.dialog || S.ui.menu) { pendingStage = id; return; }
  pendingStage = null;
  // Deferred: this runs inside a poll's or select()'s batch, and openFull's flushSync needs the store published first.
  // botsMounted: a notification click or a late timer after the route unmounted must not open Stage on nothing.
  setTimeout(() => {
    if (!botsMounted() || S.fast || S.sel !== id || !stageable(cur()) || !handoverHook) return;
    // A dialog opened meanwhile (the ?new=1 chooser lands in the same flush as a remount): wait for it, as above.
    if (S.ui.dialog || S.ui.menu) { pendingStage = id; return; }
    const input = document.getElementById("input") as HTMLTextAreaElement | null;
    handoverHook({ focus: !input?.value.trim() });
    if (S.fast) autoOpened = id;
  }, 0);
}
function flushPendingStage(): void {
  const id = pendingStage; pendingStage = null;
  if (id && stageable(botById(id))) requestStage(id);
}

// ------------------------------------------------------------------ banner ----
export function showBanner(msg: string, opts: { sticky?: boolean; action?: { label: string; run: () => Promise<void> } } = {}): void {
  if (S.banner.show && S.banner.sticky && !opts.sticky) return;  // a sticky banner is not displaced by a passing one
  commit({ banner: { show: true, text: msg, sticky: !!opts.sticky, action: opts.action } });
}
/** `force`: Retry / Dismiss and a finished action; without it a sticky banner stays (the poll hides only passing ones). */
export function hideBanner(force = false): void { if (S.banner.show && (force || !S.banner.sticky)) commit({ banner: { show: false, text: S.banner.text } }); }

/** A door the workspace gate refused (409 "workspace_busy"): the banner stays until acted on, and Override asks
 *  the holding server to yield, claims the workspace here, then polls so the doors read as open. */
function showWorkspaceBusy(e: ApiError): void {
  // A phone cannot claim the workspace (the LAN door 404s /api/bots/workspace/take, lan.py): the banner says
  // why, with no Override.
  if (isLanHost()) { showBanner(e.message, { sticky: true }); return; }
  showBanner(e.message, { sticky: true, action: { label: "Take over here", run: async () => {
    try { await api.workspaceTake(); hideBanner(true); await poll(); }
    catch (err) { showBanner(errMsg(err), { sticky: true, action: S.banner.action }); }
  } } });
}

// ------------------------------------------------------------------ unread ----
// "Seen" is the server's Bot.seen_seq (D1386; it was localStorage, which the port walk empties on relaunch). markSeen
// moves the local mark at once (the pill and the list dot clear on the click) and POSTs it; pollOnce max-merges the
// server's value back in, so a poll that lands before the POST cannot pull the mark back and re-light the pill — which
// would make Thread.tsx call markSeen again, a write loop. The server never lowers it, so max is the truth.
/** a ∪ b, keeping the larger seq per id. */
function maxMerge(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out = { ...a };
  for (const [id, seq] of Object.entries(b)) if (!(out[id] >= seq)) out[id] = seq;
  return out;
}
// One POST in flight per bot; marks made meanwhile (a running bot you are watching moves seq every poll) collapse into
// one follow-up carrying the latest.
const seenInFlight = new Set<string>(), seenNext = new Map<string, number>();
// A MARK THAT CLEARED A BOT'S DOT IS NEWS TO EVERY OTHER DOCUMENT (D1690): the shell's left bar around this page and
// every other window read the pulse on their own 30 s clock, so until then they still counted the bot unread — its
// ring, its row behind the count item and the count itself disagreed between two windows. Once the POST lands the
// signal goes out (botsPulse `announceBotsChanged`) and each asks the server. Only for a mark that read news: one that
// merely follows a running bot's seq would make every document re-poll on every tick. Keyed to the clearing mark's
// seq: a POST still in flight from an earlier mark lands before the clearing one is on the server, so only the POST
// that carries that seq (or a later one) announces — else the other documents re-ask too soon and still read the
// bot unread (Bugbot, #2996).
const seenAnnounce = new Map<string, number>();
function pushSeen(id: string, seq: number): void {
  if (seenInFlight.has(id)) { seenNext.set(id, Math.max(seq, seenNext.get(id) ?? seq)); return; }
  seenInFlight.add(id);
  void markBotSeen(id, seq).then(() => {
    const at = seenAnnounce.get(id);
    if (at !== undefined && seq >= at) { seenAnnounce.delete(id); announceBotsChanged(); }
  }, () => { /* the mark holds in this document; the bot's next seq sends again */ }).finally(() => {
    seenInFlight.delete(id);
    const next = seenNext.get(id); seenNext.delete(id);
    if (next !== undefined && next > seq) pushSeen(id, next);
  });
}
export function markSeen(id: string | null | undefined, seq: number): void {
  // An expert has no read mark: the bots backend does not know it.
  if (!id || S.seen[id] >= seq || botById(id)?.expert) return;
  const b = botById(id);
  if (b && botHasUnread({ seq: b.seq, news_seq: b.news_seq, seen_seq: S.seen[id] }) && seq >= (b.news_seq ?? b.seq)) seenAnnounce.set(id, Math.max(seq, seenAnnounce.get(id) ?? seq));
  pushSeen(id, seq);
  commit({ seen: { ...S.seen, [id]: seq } });
  // The sidebar's chip counts this bot until it hears the mark moved; the next poll is up to 3 s away (CodeRabbit, #1796).
  publishPulse();
}

/** The sidebar's Bots entry reads this page's rows (platform/lib/botsPulse) with the store's MERGED read mark, not
 *  the server's raw `seen_seq`: a bot you just opened is read here at once, and the chip must not count it for the
 *  poll or two until the server echoes the POST. Called on every poll and on every local mark. */
function publishPulse(): void {
  // …with the pin, the name and the face: the Claude rail's pinned bots read
  // these rows while this page is the feeder (CodeRabbit, #2136).
  // …and the page's own recency (BotList `recency`: your last message, else when it was made), so the rail's pinned
  // bots sort as this list does while the page feeds them (owner, 2026-11-09: the foot's order disagreed with the page).
  // An expert rides as its own kind of row (botsPulse `expertPulseRow`): pinned, it stands on the rail like a bot.
  publishBots(S.bots.map((b) => b.expert ? expertPulseRow(b.expert) : ({
    id: b.id, status: b.status, seq: b.seq, news_seq: b.news_seq, seen_seq: S.seen[b.id], hidden: b.hidden, pinned: b.pinned,
    name: b.name, face: b.face, last_user_ts: lastUserTs(eventsOf(b.id)) || b.last_user_ts || 0, created: b.created,
    // …and what was last said: the left +'s bot rows read it off these rows (D1630), and a publish without it
    // blanked them while this page was the feeder (Bugbot and CodeRabbit on #2899).
    msgs: b.msgs, last_text: b.last_text, last_ts: b.last_ts,
    // …and the browser hand-over, so every bot icon's dot reads blocked while this page feeds too (D1639).
    ...(needsYou(b) ? { needs_you: true } : {}),
  })));
}
export const unreadCount = (b: Bot): number => unreadOf(S.seen[b.id], eventsOf(b.id), b);
/** The "new" rule sits at the seen mark as of opening this bot and stays put until you switch bots; set only when something is past it, else cleared. */
export function setNewMark(b: Bot): boolean {
  const { base, newMark } = newMarkFor(S.seen[b.id], b);
  commit({ base: { ...S.base, [b.id]: base }, newMark });
  return !!newMark;
}
/** Messages past the pill baseline never scrolled into view. */
export const unviewed = (b: Bot, evs: BotEvent[] = eventsOf(b.id)): BotEvent[] => unviewedOf(S.base[b.id], S.viewed[b.id], evs);
/** The bot's viewed-seq set, created on first use; mutate it, then setNewCount(). */
export function viewedSet(id: string): Set<number> { return S.viewed[id] || (S.viewed[id] = new Set()); }
export function setBase(id: string, seq: number): void { commit({ base: { ...S.base, [id]: seq } }); }
export function setNewCount(n: number): void { if (S.newCount !== n) commit({ newCount: n }); }
export function setPinned(on: boolean): void { if (S.pinned !== on) commit({ pinned: on }); }
export function setScrollToEnd(on: boolean): void { if (S.scrollToEnd !== on) commit({ scrollToEnd: on }); }
export function setShowHidden(on: boolean): void { commit({ showHidden: on }); }

// ------------------------------------------------------------------ toast ----
// System notes are ephemeral status; text maps to a short label + status dot, unmapped text shows as is.
export const TOAST_LABELS: [RegExp, string, string][] = [
  [/^Paused$/, "Paused", "paused"], [/^Resumed$/, "Resumed", "running"], [/^Stop requested$/, "Stopping…", "paused"], [/^Stopped$/, "Stopped", ""],
  [/^Opened this bot's browser/, "Opened on desktop", "running"], [/^(Desktop window closed|Browser is headless again)/, "Docked", ""],
  [/^Browser closed after/, "Browser asleep", ""], [/^Routine .* (fired|run now)/, "Routine started", "running"], [/^Routine .* skipped/, "Routine skipped", "paused"],
  [/^Task (received|started)/, "Task started", "running"], [/^Saved playbook/, "Playbook saved", ""], [/^Learning a playbook/, "Learning a playbook", "running"],
  [/^(Build|Update) started/, "Build started", "running"],
];
export const toastLabel = (t: string): [string, string] => { for (const [re, l, d] of TOAST_LABELS) if (re.test(t)) return [l, d]; return [t, ""]; };
export const TOAST_HOLD_MS = 4000, TOAST_FRESH_S = 15, TOAST_OUT_MS = 320;
let toastTimer: ReturnType<typeof setTimeout> | null = null, toastSeq = 0;
/** Fade the given pills out (class .out), then drop them. */
function dropToasts(ids: number[]) {
  if (!ids.length) return;
  commit({ toasts: S.toasts.map((t) => (ids.includes(t.id) ? { ...t, out: true } : t)) });
  setTimeout(() => commit({ toasts: S.toasts.filter((t) => !ids.includes(t.id)) }), TOAST_OUT_MS);
}
export function showToast(ev: Pick<BotEvent, "text" | "ts">): void {
  const [label, dot] = toastLabel(ev.text || "");
  batch(() => {
    dropToasts(S.toasts.filter((t) => !t.out).map((t) => t.id));
    commit({ toasts: [...S.toasts, { id: ++toastSeq, text: ev.text || "", label, dot, ts: ev.ts, out: false }] });
  });
  armToast();
}
/** Hovering a pill keeps it readable (mouseenter). */
export function holdToast(): void { if (toastTimer) clearTimeout(toastTimer); }
/** (Re)start the hold timer (mouseleave). */
export function armToast(): void { if (toastTimer) clearTimeout(toastTimer); toastTimer = setTimeout(hideToast, TOAST_HOLD_MS); }
export function hideToast(): void { dropToasts(S.toasts.filter((t) => !t.out).map((t) => t.id)); }
export function clearToast(): void { if (toastTimer) clearTimeout(toastTimer); if (S.toasts.length) commit({ toasts: [] }); }

// ------------------------------------------------------------------ select ----
const selectListeners = new Set<(id: string | null) => void>();
/** Called when the selection moves to another bot (before it moves): the composer drops its reply quote here. */
export function onSelectChange(cb: (id: string | null) => void): () => void { selectListeners.add(cb); return () => { selectListeners.delete(cb); }; }

/** The selected bot's "New" rule and read mark, held while the page is a workspace tab nobody is looking at (SPEC §56
 *  WS-50): its first poll, or a selection made meanwhile, would place the rule and mark the bot read unseen — and a
 *  first poll's rule is never placed again. Spent by `markShown` once the tab shows the bot. Only a hidden TAB holds
 *  it: outside a workspace (a hidden window) the page behaves as it always did. */
let markHeld = false;

/** THE TAB SHOWS THE SELECTED BOT'S CHAT AGAIN (lib/notify, on the host's "shown"): its held "New" rule first, from
 *  the read mark it had while unseen, then the bot marked read. */
export function markShown(b: Bot): void {
  // …and only with the reader here (reader-here, D1631): a tab shown in a window behind another app is seen by nobody,
  // and the mark stays held for the window's return (lib/notify hears it).
  if (!readerHere()) return;
  if (markHeld && b.id === S.sel) { markHeld = false; setNewMark(b); }
  markSeen(b.id, b.seq);
}

/** Sitting at the thread's end with the page on screen marks the bot read (Thread.tsx, after every commit) — except
 *  the selected bot while its mark is held: the tab's showing commits (`touch`) and Thread's layout effect runs inside
 *  it, before `markShown`'s tick, so marking read here spent the read mark the held "New" rule is placed from and the
 *  rule never showed. `markShown` places the rule and marks the bot read itself. */
export function markSeenAtEnd(id: string, seq: number): void {
  if (markHeld && id === S.sel) return;
  // The reader away (reader-here, D1631: hidden, or the app behind another window): nothing is read.
  if (!readerHere()) return;
  markSeen(id, seq);
}

/** Put the selection on the URL (routes.ts: `/bots/<id>` IS the selection). The store outlives the route (module
 *  state), so a poll that lands after the reader navigated away must not write onto whatever page they are on now.
 *  `push` is a user gesture (a row click, the Dock): a history entry, so Back steps between bots, and it always lands
 *  on the chat — from the Tasks / Apps page too. `replace` is the store's own fallback (the first poll's default
 *  pick, a deleted bot): no entry, and it never yanks the reader off a page they deep-linked to; it only fills in
 *  the bare `/bots`. The query rides along: a side app's params and the `?new=1` / `?phone=1` one-shots live there. */
function writeUrl(id: string | null, mode: "push" | "replace") {
  try {
    if (!isBotsPath(location.pathname)) return;
    const r = parseBotsPath(location.pathname);
    if (r.kind === "bot" && r.id === id) return;
    if (mode === "replace" && r.kind !== "list" && r.kind !== "bot") return;
    // On the phone the bare `/bots` IS a page — the list, one column at a time (lan.css) — so the store's own
    // fallback never fills it in with the default pick: that would bounce every Back from a chat straight into it.
    if (mode === "replace" && r.kind === "list" && isLanHost()) return;
    const href = (id ? botHref(id) : BOTS_PREFIX) + location.search + location.hash;
    if (mode === "push") navigateUrl(href); else replaceSearch(href);
  } catch { /* no history (tests) */ }
}

/** Leave the Tasks / Apps / Preferences page for the selected bot's chat (their Back button, Esc, Stage opening).
 *  Already on a chat: nothing. */
export function goChat(): void {
  try {
    if (!isBotsPath(location.pathname) || parseBotsPath(location.pathname).kind === "bot") return;
    // The query rides along minus the Tasks page's own `task` key, which names nothing on a chat.
    navigateUrl((S.sel ? botHref(S.sel) : BOTS_PREFIX) + searchSansTask(location.search));
  } catch { /* no history (tests) */ }
}

const openedOnce = new Set<string>();
const openRetryAt: Record<string, number> = {};
const OPEN_RETRY_MS = 3_000;
/** Tell the server the bot is open (the Bots page shows it). Once per bot per page load, except while Super Bot's first
 *  task is `pending` (Claude not linked or not measured yet) or the call failed: then it is asked again every
 *  OPEN_RETRY_MS so linking Claude later, or a measure landing, still starts it. The server rate-limits the measure
 *  itself (one a minute) and finishes a recent open on its own once it lands, so asking often is cheap and a fallback. */
function sendOpen(id: string): void {
  // An expert is not a bot of the bots backend: there is nothing to open there.
  if (botById(id)?.expert) return;
  if (openedOnce.has(id) || (openRetryAt[id] || 0) > Date.now()) return;
  openedOnce.add(id);
  void act(() => api.open(id), true).then((r) => {
    if (r === undefined || r.setup === "pending") { openedOnce.delete(id); openRetryAt[id] = Date.now() + OPEN_RETRY_MS; }
  });
}

/** A user gesture opened the bot (a row click): select it and send the open. */
export function openBot(id: string): void {
  select(id);
  sendOpen(id);
}

/** startStore landed the bare door on rows frozen when the page was last left (the loop stops with the route; the
 *  sidebar's own pulse kept up, this store did not): the next poll's fresh rows decide again (pollOnce). */
let relandOnPoll = false;
/** Everything select() does to the store for a new selection, minus the URL: the resets a bot switch needs whoever
 *  moved it (a click, or the URL under back/forward — syncFromUrl). */
function applySel(id: string | null): void {
  relandOnPoll = false;  // a pick made before the first fresh poll (a click, Back) stands; the poll must not re-land over it
  if (id !== S.sel) { for (const cb of [...selectListeners]) cb(id); clearToast(); }  // a reply and a status toast belong to one bot
  commit({ sel: id, scrollThread: S.scrollThread + 1 });
  // In a workspace tab nobody is looking at (SPEC §56 WS-50; the selected bot deleted meanwhile, the poll's
  // replacement pick) the mark waits for the tab to be seen (`markShown`): marking read here cleared unread nobody saw.
  const b = cur();
  // …and so does a pick made with the app behind another window (reader-here, D1631): held for the reader's return.
  if (b && (isTabHidden() || !appFocused())) markHeld = true;
  else if (b) { markHeld = false; setNewMark(b); markSeen(b.id, b.seq); }
  // A bot waiting for you in its browser opens Stage the moment you pick it.
  if (b && stageable(b)) requestStage(b.id);
  // An expert has no browser: a Stage left open for the previous bot closes rather than show it nothing.
  else if (S.fast && noBrowser(b)) closeStage();
}

/** `replace`: the store's own fallback pick (see writeUrl); a user gesture pushes. `sel` is committed BEFORE the
 *  navigation, so the fused:navigate it fires finds syncFromUrl with nothing to do. (navigateUrl asks the shell's leave
 *  guard first; a cancelled confirm would leave `sel` ahead of the path. Only the shell's own chat composer registers
 *  one and it is not on this page, so this is noted, not defended.) */
export function select(id: string | null, opts: { replace?: boolean } = {}): void {
  batch(() => {
    applySel(id);
    writeUrl(id, opts.replace ? "replace" : "push");
  });
}

/** Open `id`'s chat at message `seq` ("Read more" on a hand-off line). The thread clears scrollSeq once it has scrolled. */
export function jumpTo(id: string, seq: number): void {
  if (!S.bots.some((b) => b.id === id)) return;
  batch(() => { select(id); commit({ scrollSeq: { bot: id, seq } }); });
}
export const clearScrollSeq = (): void => { if (S.scrollSeq) commit({ scrollSeq: null }); };

/** The sidebar's dot rule, over this store's merged read mark (publishPulse): the bare door lands on what the dot
 *  pointed at. */
const hasNews = (b: Bot): boolean => botHasUnread({ seq: b.seq, news_seq: b.news_seq, seen_seq: S.seen[b.id] });

/** Fill in the bare `/bots` (the sidebar row, the Dock, a remount) with a bot: the one waiting on you, else one
 *  with unread news, else the one that was open (lib/landing.ts). A replace: the click already made the history
 *  entry. A different bot than the one on screen gets the select resets (applySel), and landing marks it read.
 *  With no rows yet the pick waits for the first poll (pollOnce), which calls this again. */
function landOnBare(): void {
  // The phone's `/bots` IS the list (D1468): landing would select a bot off-screen, and selecting marks it read
  // (applySel → markSeen) for a chat nobody is looking at. The Mac's rule only.
  if (isLanHost()) return;
  const pick = S.bots.length ? landingBot(S.bots, hasNews, S.sel) : S.sel;
  if (!pick) return;
  batch(() => {
    if (pick !== S.sel) applySel(pick);
    writeUrl(pick, "replace");
  });
}

// The URL moved under us (back/forward, the Dock's fallback rewrite, the sidebar's Bots row): follow it. A bot the
// path names gets the full select resets — Back between two chats is a bot switch like any click, and B's reply
// quote must not land in A's composer. The bare `/bots` reached while the page is mounted (the sidebar row from a
// chat) is filled in by landOnBare — a bot waiting on you or carrying unread news first (owner, 2026-10-22: "when
// click on bot from sidebar, it should go to the bot with unread messages if any … blocker > unread"), else the
// bot on screen — a replace, so the URL never stays behind the view (I4). A gesture of ours already committed
// `sel` before it navigated, so for it this is a no-op.
function syncFromUrl() {
  const id = urlSel();
  if (id) {
    if (id !== S.sel && (!S.bots.length || S.bots.some((b) => b.id === id))) batch(() => applySel(id));
    // The tab was shown on the bot's Tasks or Apps (nothing placed: its chat was off screen) and the reader now goes
    // to the chat: that is the tab first showing the bot (SPEC §56 WS-50).
    else if (id === S.sel && markHeld && readerHere()) { const b = cur(); if (b) markShown(b); }
    return;
  }
  if (isBotsPath(location.pathname) && parseBotsPath(location.pathname).kind === "list" && (S.bots.length || S.sel)) landOnBare();
}

/** The menu-bar Dock's bot tile (fused_render/mac_window.py `show_bot`) lands here: a user gesture from outside
 *  the page, so it is a full `openBot` — the select() resets (reply quote, toast) and the open call — not the quiet
 *  URL follow above. */
export const OPEN_EVENT = BOTS_OPEN_EVENT;
function onOpenEvent(e: Event) {
  const id = (e as CustomEvent<{ id?: unknown }>).detail?.id;
  if (typeof id !== "string" || !id) return;
  e.preventDefault();  // "handled": the sender falls back to rewriting ?bot= when nobody is mounted to hear this
  openBot(id);
}

// ------------------------------------------------------------------ ui slots ----
export const openDialog = (req: DialogReq): void => commit({ ui: { ...S.ui, dialog: req, menu: null } });
export const closeDialog = (): void => { if (S.ui.dialog) { commit({ ui: { ...S.ui, dialog: null } }); flushPendingStage(); } };
export const openMenu = (req: MenuReq): void => commit({ ui: { ...S.ui, menu: req } });
export const closeMenu = (): void => { if (S.ui.menu) { commit({ ui: { ...S.ui, menu: null } }); flushPendingStage(); } };
/** builds/ owns the numbers; the list footer renders them. */
export const setBuildsChip = (patch: Partial<BuildsChip>): void => commit({ buildsChip: { ...S.buildsChip, ...patch } });

// ------------------------------------------------------------------ experts ----
// The page lists experts (docs/experts.md) as rows of their own kind: read from /api/experts at most
// every EXPERTS_MS and right after an expert action, on the page and for the rail's Bots card (the quiet feed), never on
// the phone. The bots backend
// does not know them.
const EXPERTS_MS = 10_000;
let specRows: Bot[] = [], specAt = 0;
const asBot = (s: Expert): Bot => ({
  id: s.id, name: s.name, kind: "expert", expert: s, status: s.working ? "running" : "idle", seq: 0, events: [],
  model: "", effort: "", face: s.face as Face | null, created: s.last?.at || s.created || 0, pinned: !!s.pinned,
});
async function expertBots(): Promise<Bot[]> {
  if (isLanHost()) return [];
  if (Date.now() - specAt < EXPERTS_MS) return specRows;
  specAt = Date.now();
  // A failed refresh keeps the rows it had: emptying them would also throw the user out of an open expert chat.
  specRows = await listExperts().then((r) => r.map(asBot), () => specRows);
  return specRows;
}
/** An expert action, then a poll that reads the experts again. */
export function actExpert<T>(call: () => Promise<T>): Promise<T | undefined> {
  return act(() => call().then((r) => { specAt = 0; return r; }));
}

// ------------------------------------------------------------------ poll ----
/** The status a server without bots would give (Windows; `readBotsMissing`): no rows, nothing else. */
const NO_BOTS: StatusReply = { bots: [], ts: 0, usage: null, imessage: null };

// One poll in flight at a time; one requested meanwhile runs after it settles, so callers never see pre-action state.
let pollBusy: Promise<void> | null = null;
export function poll(): Promise<void> {
  if (pollBusy) return pollBusy.then(poll);
  const p: Promise<void> = pollOnce().finally(() => { if (pollBusy === p) pollBusy = null; });
  return (pollBusy = p);
}

/** Test-only: forget the poll in flight. bun runs every file in one process, and a poll another file started against
 *  a `fetch` stub that never answers (the rail's bot card feeds this store) would otherwise be what every later act()
 *  waits on. The forgotten poll's `finally` cannot clear a newer one: it nulls only its own slot. */
export function resetPollForTests(): void {
  pollBusy = null;
}

export async function pollOnce(): Promise<void> {
  // OFF THE BOTS PAGE the poll is the rail's bot card's (shell/claude-rail BotPeek; `feedBotQuietly` below, and the
  // card composer's act()): the rows, the events and the read marks are merged as on the page, and everything the
  // page does with them — landing the bare door, selecting, toasting, opening Stage, the OS notification, the title
  // prefix, the `open` call — is not done: a page that is not there does nothing, and `select` would write the URL
  // (`writeUrl` refuses off `/bots`, but its resets would still run). The page's own poll is unchanged: it only ever
  // ran mounted.
  const page = botsMounted();
  const left = ++pollsLeft;
  try {
    // No bots on this server (Windows): the page lists the experts alone, and `/api/bots` (a 503 there) is
    // never asked — its failure would also take the experts' rows down with it. Off the page this poll is the
    // rail's bot card's, which only stands where the server has bots (useBotsAvailable), so nothing is read there.
    const botsOff = page && await readBotsMissing();
    const [r, spec] = await Promise.all([
      botsOff ? NO_BOTS : api.status({ cursors: S.cursors, shot_for: page ? S.sel || "" : "", fast: page && S.fast }),
      // Off the page too, for the rail's Bots card (it lists them and opens their chats, BotChat).
      expertBots(),
    ]);
    // What landing picks from: the bots, or with none on this server the experts (on a Mac an expert is never
    // landed on by itself, as before).
    const landRows = botsOff ? spec : r.bots;
    batch(() => {
      hideBanner();
      const first = !S.bots.length;
      const prev = new Map(S.bots.map((b) => [b.id, b]));
      const events = { ...S.events }, cursors = { ...S.cursors };
      let toast: BotEvent | undefined;
      for (const b of r.bots) {
        let list = events[b.id] || [];
        if (b.events.length) {
          list = list.concat(b.events);
          cursors[b.id] = b.seq;
          if (!first && page) notifyEvents(b, b.events);
          // Fresh system notes for the bot on screen surface as a toast; never on first load, never stale ones. Hand-off
          // lines (docs §11) render in the thread instead, so they do not toast as well.
          if (!first && page && b.id === S.sel) toast = b.events.filter((e) => e.role === "system" && e.source !== "handoff" && Date.now() / 1000 - e.ts < TOAST_FRESH_S).pop() || toast;
        }
        if (!(b.id in cursors)) cursors[b.id] = b.seq;
        if (list.length > EVENT_CAP) list = list.slice(list.length - EVENT_CAP);
        events[b.id] = list;
      }
      // Seen comes from the server (Bot.seen_seq, another window's opens included), max-merged with marks of ours it has
      // not echoed yet (see markSeen). In the same commit as `bots`, so the first-load setNewMark below reads it.
      let seen: Record<string, number> = {}, seenSame = true;
      for (const b of r.bots) {
        const mine = S.seen[b.id] as number | undefined, theirs = b.seen_seq ?? undefined;
        const v = mine === undefined ? theirs : theirs === undefined ? mine : Math.max(mine, theirs);
        if (v !== undefined) seen[b.id] = v;
        if (v !== mine) seenSame = false;
      }
      // Nothing moved (and no bot left): keep the reference.
      if (seenSame && Object.keys(seen).length === Object.keys(S.seen).length) seen = S.seen;
      commit({
        bots: withPendingPins([...r.bots, ...spec], left), events, cursors, seen, polled: true,
        ...(r.usage ? { usage: r.usage } : {}), ...(r.imessage ? { imessage: r.imessage } : {}),
      });
      // The sidebar's Bots entry: while this page polls, it is the one source, and the rail moves on the same tick
      // the list does (publishPulse).
      publishPulse();
      // The rest is the page's (header): off it, the merge above is the whole poll.
      if (!page) return;
      if (toast) showToast(toast);
      // Hand-overs: the bot asked for you in its browser (control_by flipped to "bot"; a take-over of yours is "user" and
      // stays quiet). The selected bot opens Stage, any other one gets a toast; chime + OS notification either way. On
      // first load only the selected bot reacts, silently. A hand back the server settled (handback.seq moved) arms the
      // composer's one-shot "anything to add?" placeholder.
      // One chime per poll however many bots flipped together. No note when you handed back BY replying (a message of
      // yours after the question): you already said what you had to say.
      let ring = false;
      for (const b of r.bots) {
        const was = prev.get(b.id);
        if (needsYou(b) && (first ? b.id === S.sel : !needsYou(was))) {
          if (b.id === S.sel) requestStage(b.id);
          else showToast({ text: `${b.name} needs you in the browser`, ts: Date.now() / 1000 });
          if (!first) { ring = true; notifyHandover(b); }
        }
        if (!first && b.handback && b.handback.seq !== was?.handback?.seq) {
          const hb = b.handback.seq, replied = (events[b.id] || []).some((e) => sentByYou(e) && e.seq > hb);
          if (!replied) commit({ noteFor: { id: b.id, until: Date.now() + 15_000 } });
        }
      }
      if (ring) chime();
      // Spec §4: a Stage the hand-over opened by itself closes when that hand-over ends: control dropped (a chat reply
      // handed back), the bot finished or failed, or it popped out to a real window (nothing left to stream). A Stage
      // you opened by hand stays.
      if (S.fast && autoOpened && autoOpened === S.sel) {
        const b = cur();
        if (!b || !b.control || b.status === "idle" || b.status === "error" || b.browser?.headed) closeStage();
      }
      // A bot picked from the URL skips select(): place its "New" rule and clear its dot once, on first load. Later polls leave "seen" alone so the dot lights while you watch.
      // "First load" is the PAGE's first poll (`pageFirstPoll`, startStore), not the store's first rows: the rail's
      // quiet feed may have filled the rows before the page mounted.
      // …and only ON THE CHAT ROUTE: a remount at /bots/tasks or /bots/apps keeps `sel` with its chat off screen, and
      // marking it read there would clear a dot over news nobody saw (CodeRabbit on #2143).
      // …and in a workspace tab nobody is looking at, held for the tab's showing (`markHeld`, SPEC §56 WS-50): this is
      // the only poll that places it.
      const firstMark = (first || (pageFirstPoll && parseBotsPath(location.pathname).kind === "bot")) && !!S.sel;
      if (firstMark && readerHere()) { const c = cur(); if (c) { markHeld = false; setNewMark(c); markSeen(c.id, c.seq); } }
      else if (firstMark && (isTabHidden() || !appFocused())) markHeld = true;
      pageFirstPoll = false;
      // A remount landed on stale rows (startStore): a bot that started waiting, or got a reply, while you were on
      // another page is only known now. After the mark above, so a switch places its own "New" rule. Not while
      // hidden: landing marks the bot read (applySel), and nobody saw it — the flag holds for the poll visibility kicks.
      // Moot once the route moved on (Tasks, Apps: the store stays mounted) — landing would mark a bot read off-screen.
      if (relandOnPoll && !isPageHidden()) {
        relandOnPoll = false;
        if (isBotsPath(location.pathname) && parseBotsPath(location.pathname).kind === "list") landOnBare();
      }
      // Nothing selected yet: a bot waiting on you, else one with news, else Super Bot (seeded on first run,
      // registry.seed_super) — the chat a new user should land in (lib/landing.ts).
      if (!S.sel && landRows.length && !isPageHidden()) landOnBare();
      if (S.sel && !S.bots.some((b) => b.id === S.sel)) select(landRows[0]?.id || null, { replace: true });
      // The bot on screen is open: the Bots page shows it (by a click, a deep link or landing here). Only this page
      // polls, so onboarding or another page never counts. Once per bot per page load; the server ignores repeats.
      // Not from the phone's list page: the chat on screen there is none (D1468).
      if (S.sel && !isPageHidden() && !(isLanHost() && parseBotsPath(location.pathname).kind === "list")) sendOpen(S.sel);
      updateTitle();
    });
  } catch (e) {
    showBanner("Worker unreachable: " + errMsg(e));
  }
}

// ------------------------------------------------------------------ pin ----
// PIN TO TOP / UNPIN ANSWER AT ONCE, EVERYWHERE (D1698). The row moves on the press, and so does every face and
// Pin/Unpin label this document draws (publishPulse); the write goes out (botsPulse `pinBotRow`), and once the server
// has it every other window is told — the left bar in the tab's host document read it on a 30 s idle poll before. A
// refusal puts the row back and says so in the banner.
//
// A poll that left before the server had the write may still carry the old pin: until one that left after it lands,
// each answer wears the pressed value (`upTo`: the last poll that left before the write landed; Infinity in flight).
// A press in ANOTHER document (the left bar's right-click, another tab) is held by botsPulse (`heldPin`) until its
// server answers, and is worn the same way.
const pinsPending = new Map<string, { pinned: boolean; upTo: number }>();
/** Polls that have left, counted (pollOnce). */
let pollsLeft = 0;
function withPendingPins(rows: Bot[], left: number): Bot[] {
  for (const [id, p] of pinsPending) if (left > p.upTo) pinsPending.delete(id);
  return rows.map((b) => {
    const want = heldPin(b.id) ?? pinsPending.get(b.id)?.pinned;
    return want !== undefined && !!b.pinned !== want ? { ...b, pinned: want } : b;
  });
}
export function setBotPinned(b: Bot, pinned: boolean): void {
  const id = b.id, was = !!b.pinned, mine = { pinned, upTo: Infinity };
  const flip = (v: boolean) => batch(() => {
    commit({ bots: S.bots.map((x) => (x.id === id ? { ...x, pinned: v } : x)) });
    publishPulse();
  });
  pinsPending.set(id, mine);
  flip(pinned);
  void pinBotRow(id, pinned, () => (b.expert ? expertApi.pin(id, pinned) : api.flag(id, { pinned }))).then(
    () => {
      mine.upTo = pollsLeft;
      if (b.expert) specAt = 0;  // the experts' cached rows predate the pin
    },
    (e: unknown) => {
      // A later press of the same bot holds its own value: only this press's is undone.
      if (pinsPending.get(id) !== mine) return;
      pinsPending.delete(id);
      flip(was);
      showBanner(`Could not ${pinned ? "pin" : "unpin"} ${b.name}: ${errMsg(e)}`);
    },
  );
}

/** ANOTHER WINDOW CHANGED A BOT (botsPulse `announceBotsChanged`: a pin, a read mark, an Ignore — here or in another
 *  tab, or the tab's host document; and a pin the moment it is pressed, `BOT_PIN_HELD_EVENT`): poll now, the page's
 *  loop or the rail's quiet feed, instead of waiting out the pending delay. Installed once, by the first loop. */
let hearingChanges = false;
function hearBotsChanged(): void {
  if (hearingChanges || typeof window === "undefined") return;
  hearingChanges = true;
  const kick = () => { kickLoop(); kickQuiet(); };
  window.addEventListener(BOTS_CHANGED_EVENT, kick);
  // Another document's pin, as it is pressed and as it settles: the next poll wears it (withPendingPins).
  hearBotPins();
  window.addEventListener(BOT_PIN_HELD_EVENT, kick);
  window.addEventListener("storage", (e: StorageEvent) => { if (e.key === BOTS_ACTIVITY_KEY) kick(); });
}

/** Run a mutation, then poll so the page shows its effect; errors land in the banner unless silent. Resolves undefined on failure. */
export async function act<T>(call: () => Promise<T>, silent = false): Promise<T | undefined> {
  try { const r = await call(); await poll(); return r; }
  catch (e) { if (isWorkspaceBusy(e)) showWorkspaceBusy(e); else if (!silent) showBanner(errMsg(e)); return undefined; }
}

/** The live view (Stage) opened/closed: poll every 400 ms while open. The thread stays beside the page, so nothing re-pins. */
export function setFast(on: boolean): void {
  if (S.fast === on) return;
  if (!on) autoOpened = null;
  commit({ fast: on });
  // The pending tick may be an idle 3 s one; the live view wants its 400 ms cadence now.
  if (on) kickLoop();
}

// Poll faster while the live view is open (tab strip, URL bar, popups), else slower (loopDelay); frames come over the live view socket.
// `loopGen` ties a loop to one startStore(): the route can unmount and remount while a poll is in flight, and the
// old loop must not re-arm beside the new one (two loops = twice the polls).
let loopGen = 0, loopTimer: ReturnType<typeof setTimeout> | null = null;
export async function loop(gen = loopGen): Promise<void> {
  await poll();
  if (gen > 0 && gen === loopGen) loopTimer = setTimeout(() => { loopTimer = null; void loop(gen); }, loopDelay());
}
// How long until the next /api/bots poll. This poll was ~40% of every request in a live log (2026-10-08), and every
// native window shares WebKit's 6-connection HTTP/1.1 pool per host:port — so the idle cadence is a real tax on
// every other window's calls. Live view open: 400 ms (tab strip, URL bar, popups). A bot RUNNING: 1.5 s, the old
// rate, so steps and replies stream. Nothing running (idle / waiting on you / paused / error): 3 s — nothing moves
// server-side without a run, and your own actions poll at once through act(). Hidden window: 5 s, NOT paused —
// this poll is what raises the OS notification / chime for a question, approval or hand-over (notify.ts fires them
// precisely when the tab is hidden), so stopping it would silence the alarm for the window you are away from; the
// visibilitychange hook in startStore catches up the moment the window shows again. A workspace tab that is not the
// shown one is a hidden window here (SPEC §56 WS-50): the 5 s pace, and nothing marked read, landed or opened.
function loopDelay(): number {
  if (isPageHidden()) return 5000;
  if (S.fast) return 400;
  return S.bots.some((b) => b.status === "running") ? 1500 : 3000;
}
// Poll now instead of waiting out the pending delay. Only when a timer is PENDING — mid-poll the chain re-arms on
// its own (with the new delay), and starting another loop here would run two side by side.
function kickLoop(): void {
  if (loopGen <= 0 || !loopTimer) return;
  clearTimeout(loopTimer);
  loopTimer = null;
  void loop(loopGen);
}

// ------------------------------------------------------------------ the rail's quiet feed ----
// THE BOT CARD OFF THE BOTS PAGE (shell/claude-rail BotPeek, 2026-11-05): a pinned bot's chat shown in a card on any
// other page needs this store's rows and events, which only the page's loop (startStore) fills. While a card holds a
// reader, this loop polls in the page's cadence (loopDelay, never `fast`) — and STEPS ASIDE while the page's own loop
// runs (loopGen > 0: the page is mounted), so the two never poll side by side; the page's poll feeds the same store.
// pollOnce does only the merge off the page (its `page` guard). Nothing starts until a card asks; the last card
// leaving stops it.
let quietReaders = 0, quietGen = 0, quietTimer: ReturnType<typeof setTimeout> | null = null;
/** The page's next poll is its first since mounting (pollOnce's first-load mark for a URL-picked bot). */
let pageFirstPoll = false;
async function quietLoop(gen: number): Promise<void> {
  if (gen !== quietGen) return;
  if (loopGen <= 0) await poll();
  if (gen !== quietGen) return;
  quietTimer = setTimeout(() => { quietTimer = null; void quietLoop(gen); }, loopDelay());
}
/** Hold the store fed for a bot card off the page; the answer releases it. Idempotent across readers: one loop. */
export function feedBotQuietly(): () => void {
  hearBotsChanged();
  quietReaders += 1;
  if (quietReaders === 1) { quietGen += 1; void quietLoop(quietGen); }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    quietReaders -= 1;
    if (quietReaders > 0) return;
    quietGen += 1;  // a loop mid-await sees the moved generation and stops
    if (quietTimer) { clearTimeout(quietTimer); quietTimer = null; }
  };
}
/** The quiet feed's kickLoop: poll now rather than at its pending tick — never while the page's own loop runs. */
function kickQuiet(): void {
  if (loopGen > 0 || !quietTimer) return;
  clearTimeout(quietTimer);
  quietTimer = null;
  void quietLoop(quietGen);
}
/** Test seam: whether the rail's quiet feed holds any reader. */
export const quietFeedReaders = (): number => quietReaders;

/** Boot: wire the api hooks and URL listeners, start the loop. Returns the teardown. Call once per mount (App).
 *  The state outlives a remount (leaving /bots and coming back): the URL's `/bots/<id>` wins when it names one, else
 *  the bot that was open goes back onto the URL (a replace: the bare `/bots` becomes its chat). */
export function startStore(): () => void {
  apiHooks.onStall = showBanner;
  apiHooks.onSettle = hideBanner;
  apiHooks.onSlow = (rec) => { const slow = [...S.slow, rec]; if (slow.length > 30) slow.shift(); commit({ slow }); };
  window.addEventListener("popstate", syncFromUrl);
  window.addEventListener("fused:navigate", syncFromUrl);
  window.addEventListener("fused:urlchange", syncFromUrl);
  window.addEventListener(OPEN_EVENT, onOpenEvent);
  hearBotsChanged();
  const urlBot = urlSel();
  pageFirstPoll = true;
  markHeld = false;
  relandOnPoll = false;  // a flag left by a mount that unmounted before its first poll must not re-land this one (a deep link)
  if (urlBot && urlBot !== S.sel) commit({ sel: urlBot, scrollThread: S.scrollThread + 1 });
  // The bare door from another page (`/bots` itself — not /bots/tasks, apps or preferences, which select nothing):
  // waiting > unread > the bot that was open — on last-known rows now (if anyone is looking), then again on fresh ones.
  else if (!urlBot && S.sel && parseBotsPath(location.pathname).kind === "list") { if (!isPageHidden()) landOnBare(); relandOnPoll = true; }
  const gen = Math.abs(loopGen) + 1;
  loopGen = gen;
  void loop(gen);
  // Shown again: poll now rather than waiting out the (up to 5 s) hidden-window delay — the window, or the page's
  // workspace tab (SPEC §56 WS-50).
  const onVisible = () => { if (!isPageHidden() && loopGen === gen) kickLoop(); };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener(TAB_VISIBILITY_EVENT, onVisible);
  // The store outlives the route: coming back to /bots with the selected bot still mid-hand-over reopens Stage (the
  // poll diff only fires on the flip, which happened while you were away).
  if (stageable(cur())) requestStage(S.sel!);
  return () => {
    if (loopGen === gen) loopGen = -gen;  // stops this loop; a newer mount has already moved loopGen on
    if (loopTimer) { clearTimeout(loopTimer); loopTimer = null; }  // null: kickLoop reads a non-null timer as "pending"
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener(TAB_VISIBILITY_EVENT, onVisible);
    if (S.ui.dialog || S.ui.menu) commit({ ui: { dialog: null, menu: null } });  // a route change closes them
    pendingStage = null; if (S.fast) closeStage();  // Stage does not outlive the route (and a queued auto-open must not fire into it)
    window.removeEventListener("popstate", syncFromUrl);
    window.removeEventListener("fused:navigate", syncFromUrl);
    window.removeEventListener("fused:urlchange", syncFromUrl);
    window.removeEventListener(OPEN_EVENT, onOpenEvent);
  };
}
