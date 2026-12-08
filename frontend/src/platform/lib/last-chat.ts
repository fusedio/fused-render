// THE CHAT THE READER LAST PICKED (owner, 2026-11-02: "last selected stuff
// should be in expanded claude sidebar view as well").
//
// The canvas rail's list lights the ring pressed last (ClaudeRail
// `activeRing`); the pane's Recent chats list (apps/claude ui/Lists) marks the same row once the
// pane is open. One answer for both, so collapsing or expanding the pane
// keeps the mark where the reader left it.
//
// TWO MARKS, NOT ONE (owner, 2026-11-04: "last select of fav is diff from
// last selected of the list, both of them should show their last selected"):
// the FAVOURITES keep their own (`setLastFav`, sessionStorage
// `fused-render:last-fav`) — a press on a favourite's ring (the rail's
// favourites section, the pane's Favourites row) moves only that one, and a
// press on a list ring (the rail's chats, the pane's Recent row) only the
// list's. Both show at once, one in each section. Only a PRESS moves either
// (no client follows the server's `starred_open` any more). A
// chat unstarred back into the list keeps the list's mark where it was; the
// favourites' mark on it just matches nothing any more.
//
// SESSION STORAGE, not module memory: a chat in another same-origin frame (a
// tab's page) runs on a second copy of the modules — the `storage` event is
// what carries a press across. Per
// window (a second window has its own), and it survives a reload.
//
// THE OPEN FAVOURITE IS PER WINDOW TOO (owner, 2026-11-04: "if I have
// multiple windows open, the open favourite shouldn't sync; the list items
// (stars) do sync"): which favourite's card (shell FavouritePeek) is up in
// THIS window — `useFavOpen`, sessionStorage `fused-render:fav-open`, the
// session KEY (not `lastChatId`: a favourite is a started chat, whose key
// never rekeys). A favourite ring's press sets it, the card's × clears it,
// and an unstar, an erase or an archive of that chat clears it (FavouritePeek
// reads the pulse). The stars stay the server's and sync everywhere; the
// server's own `starred_open` is no longer what any card follows.
//
// WHEN IT WAS OPENED rides beside the key (`fused-render:fav-open-at`, JSON
// `{key, at}`), in sessionStorage too: a star pressed a moment ago opens its
// card before the pulse says `starred`, and every document of the window —
// the node chat's frame that wrote the key, the shell that draws the card —
// must agree it is "just opened" (FavouritePeek's verdict would otherwise
// close it, and wipe the key, during the pulse's lag). A reload inside the
// settle window (rail-peek-lib FAV_SETTLE_MS, seconds) still counts as just
// opened; past it, the pulse decides alone.
//
// THE ID is the project plus the task number: `task_id` ("TASK-003") is
// numbered per project, and the key alone is rewritten when a queued row
// dispatches (`pending:<entry>` → its session), which the number survives.
import { useSyncExternalStore } from "react";

/** A row's identity for the mark: its project and its task number (or its
 *  key, before it has one). */
export function lastChatId(t: { project?: string | null; task_id?: string | null; key: string }): string {
  return `${t.project || ""}\u0000${t.task_id || t.key}`;
}

/** One mark, kept under one sessionStorage key (header): the list's, or the
 *  favourites'. The two run the same code and never touch each other. */
interface MarkStore {
  get(): string | null;
  /** Null clears the mark (the open favourite's ×). */
  set(id: string | null): void;
  onStorage(e: Pick<StorageEvent, "key" | "storageArea">): void;
  subscribe(fn: () => void): () => void;
}

function markStore(key: string): MarkStore {
  const subs = new Set<() => void>();
  const read = (): string | null => {
    try {
      return typeof sessionStorage === "undefined" ? null : sessionStorage.getItem(key);
    } catch {
      return null;
    }
  };
  let mem: string | null = read();
  /** The last write was refused (private mode, quota): `mem` is the only
   *  copy, and a re-read from storage would throw it away. */
  let unsaved = false;
  const notify = () => {
    for (const fn of subs) fn();
  };
  const onStorage = (e: Pick<StorageEvent, "key" | "storageArea">): void => {
    if (typeof sessionStorage === "undefined" || e.storageArea !== sessionStorage) return;
    if (e.key !== key && e.key !== null) return;
    const next = read();
    unsaved = false;
    if (next === mem) return;
    mem = next;
    notify();
  };
  let listening = false;
  return {
    get: () => mem,
    set: (id) => {
      if (id === mem) return;
      mem = id;
      try {
        if (id === null) sessionStorage.removeItem(key);
        else sessionStorage.setItem(key, id);
        unsaved = false;
      } catch {
        // Storage refused (private mode, quota): this document still knows.
        unsaved = true;
      }
      notify();
    },
    onStorage,
    subscribe: (fn) => {
      subs.add(fn);
      // A second document (the node chat's frame) loaded its copy of this
      // module before a press elsewhere: catch up before the first read —
      // unless this document holds a pick storage refused, which a re-read
      // would drop.
      if (!unsaved) mem = read();
      if (!listening && typeof window !== "undefined") {
        listening = true;
        window.addEventListener("storage", onStorage);
      }
      return () => {
        subs.delete(fn);
      };
    },
  };
}

const list = markStore("fused-render:last-chat");
const fav = markStore("fused-render:last-fav");

/** The last chat picked in this window's LISTS, as `lastChatId` spells it. */
export function lastChat(): string | null {
  return list.get();
}

/** A press on a list chat (a rail ring, a Recent row) makes it the last one. */
export function setLastChat(id: string): void {
  list.set(id);
}

/** Another document of this window wrote the mark (the node chat's frame,
 *  or the page around it): adopt it. The `storage` listener; exported so the
 *  sync can be tested without a browser. */
export function onLastChatStorage(e: Pick<StorageEvent, "key" | "storageArea">): void {
  list.onStorage(e);
}

/** Follow the mark: `fn` runs on every change, this document's or another's.
 *  Returns the unsubscribe. */
export function subscribeLastChat(fn: () => void): () => void {
  return list.subscribe(fn);
}

/** The last chat picked, live: re-renders when any document of this window
 *  picks another. */
export function useLastChat(): string | null {
  return useSyncExternalStore(subscribeLastChat, lastChat, lastChat);
}

/** The FAVOURITES' own last pick (header), as `lastChatId` spells it. */
export function lastFav(): string | null {
  return fav.get();
}

/** A press on a favourite (the rail's favourites ring, the pane's Favourites
 *  row) makes it the favourites' last one; the list's mark stays put. */
export function setLastFav(id: string): void {
  fav.set(id);
}

/** `onLastChatStorage`, for the favourites' mark. */
export function onLastFavStorage(e: Pick<StorageEvent, "key" | "storageArea">): void {
  fav.onStorage(e);
}

/** `subscribeLastChat`, for the favourites' mark. */
export function subscribeLastFav(fn: () => void): () => void {
  return fav.subscribe(fn);
}

const favOpenMark = markStore("fused-render:fav-open");
const FAV_OPEN_AT = "fused-render:fav-open-at";
/** This document's own copy of the open time (header), for a storage that
 *  refuses writes (private mode, quota): then this document is the only one
 *  that knows, which is what it was before. */
let favOpenedAtMem: { key: string; at: number } | null = null;
/** The last write of it was refused: `favOpenedAtMem` is the only copy. */
let favOpenedAtUnsaved = false;

function readFavOpenedAt(): { key: string; at: number } | null {
  if (favOpenedAtUnsaved) return favOpenedAtMem;
  try {
    if (typeof sessionStorage === "undefined") return favOpenedAtMem;
    const raw = sessionStorage.getItem(FAV_OPEN_AT);
    if (raw === null) return null;
    const v = JSON.parse(raw) as { key?: unknown; at?: unknown } | null;
    return v && typeof v.key === "string" && typeof v.at === "number" ? { key: v.key, at: v.at } : null;
  } catch {
    return favOpenedAtMem;
  }
}

/** The favourite whose card is open in THIS window (header), by task key. */
export function favOpen(): string | null {
  return favOpenMark.get();
}

/** Open `key`'s favourite card in this window (a favourite ring's press, a
 *  star pressed on), or close it (`null`: the ×, an unstar, an archive). The
 *  open time first, so a document hearing the key's `storage` event reads
 *  it beside the key (header). */
export function setFavOpen(key: string | null): void {
  favOpenedAtMem = key === null ? null : { key, at: Date.now() };
  try {
    if (key === null) sessionStorage.removeItem(FAV_OPEN_AT);
    else sessionStorage.setItem(FAV_OPEN_AT, JSON.stringify(favOpenedAtMem));
    favOpenedAtUnsaved = false;
  } catch {
    // Storage refused: `favOpenedAtMem` is this document's answer.
    favOpenedAtUnsaved = true;
  }
  favOpenMark.set(key);
}

/** Close the card only if it is still on `key` (a verdict about one chat
 *  must not close a card that has moved on since). */
export function clearFavOpen(key: string): void {
  if (favOpenMark.get() === key) setFavOpen(null);
}

/** When `key` was opened in this window (ms) — by this document or another
 *  of the window (header) — or null if it was not. */
export function favOpenedAtMs(key: string): number | null {
  const v = readFavOpenedAt();
  return v && v.key === key ? v.at : null;
}

/** `onLastChatStorage`, for the open favourite. */
export function onFavOpenStorage(e: Pick<StorageEvent, "key" | "storageArea">): void {
  favOpenMark.onStorage(e);
}

/** `subscribeLastChat`, for the open favourite. */
export function subscribeFavOpen(fn: () => void): () => void {
  return favOpenMark.subscribe(fn);
}

/** The open favourite, live. */
export function useFavOpen(): string | null {
  return useSyncExternalStore(subscribeFavOpen, favOpen, favOpen);
}

// MANY PINS (claude-rail rail-slots-lib "FREE PINS"; owner, 2026-11-24: "we
// should allow multiple pins", cap "No cap"): each of the three pin marks
// below is a LIST — every list task, door and + card pinned in section A,
// every favourite and every bot pinned in section B — read and written one
// pin at a time (`aPins`, `addAPin`, `dropAPin`, `hasAPin`, `useAPins`, and
// the same for favourites and bots). One item is stored as the bare word,
// two or more as a JSON array of strings; either reads back as the list.
interface ListMark {
  /** The items, oldest first — the same array while the stored value has not
   *  changed (`useSyncExternalStore` compares snapshots by identity). */
  list(): readonly string[];
  has(item: string): boolean;
  add(item: string): void;
  drop(item: string): void;
  subscribe(fn: () => void): () => void;
  onStorage(e: Pick<StorageEvent, "key" | "storageArea">): void;
}

const NO_ITEMS: readonly string[] = Object.freeze([]);

/** A stored list as it reads: a bare word is a one-item list (header). */
export function parsePinList(raw: string | null): readonly string[] {
  if (raw === null || raw === "") return NO_ITEMS;
  if (raw.startsWith("[")) {
    try {
      const v = JSON.parse(raw) as unknown;
      if (Array.isArray(v)) {
        const out: string[] = [];
        for (const x of v) if (typeof x === "string" && x !== "" && !out.includes(x)) out.push(x);
        return out;
      }
    } catch {
      // Not JSON after all: a word that starts with a bracket.
    }
  }
  return [raw];
}

/** …and its stored form: none is no value, one the bare word, more a JSON
 *  array. */
export function serialisePinList(items: readonly string[]): string | null {
  if (items.length === 0) return null;
  if (items.length === 1 && !items[0]!.startsWith("[")) return items[0]!;
  return JSON.stringify(items);
}

function listMark(store: MarkStore): ListMark {
  let raw: string | null = null;
  let items: readonly string[] = NO_ITEMS;
  const list = (): readonly string[] => {
    const now = store.get();
    if (now !== raw) {
      raw = now;
      items = parsePinList(now);
    }
    return items;
  };
  const write = (next: readonly string[]) => store.set(serialisePinList(next));
  return {
    list,
    has: (item) => list().includes(item),
    add: (item) => {
      const l = list();
      if (!l.includes(item)) write([...l, item]);
    },
    drop: (item) => {
      const l = list();
      if (l.includes(item)) write(l.filter((x) => x !== item));
    },
    subscribe: store.subscribe,
    onStorage: store.onStorage,
  };
}

// THE FAVOURITES' PINS (claude-rail rail-pin-lib; owner, 2026-11-16): every
// favourite whose card the reader PINNED in this window (the pin icon, a
// double-click on its ring), by task key (header "MANY PINS").
// sessionStorage `fused-render:fav-pinned`, so a reload brings back only the
// pinned cards (FavouritePeek).
const favPinnedMark = listMark(markStore("fused-render:fav-pinned"));

/** FREE PINS: every favourite pinned in this window, oldest first. */
export function favPins(): readonly string[] {
  return favPinnedMark.list();
}
export function hasFavPin(key: string): boolean {
  return favPinnedMark.has(key);
}
/** Pin one more favourite; the others stay. */
export function addFavPin(key: string): void {
  favPinnedMark.add(key);
}
/** Let one favourite's pin go; the others stay. */
export function dropFavPin(key: string): void {
  if (!favPinnedMark.has(key)) return;
  keepTaskPinSize(key, favPinId(key));
  favPinnedMark.drop(key);
  settlePinPos(favPinId(key));
}
export function useFavPins(): readonly string[] {
  return useSyncExternalStore(favPinnedMark.subscribe, favPinnedMark.list, favPinnedMark.list);
}

// SECTION A'S PINS (claude-rail rail-pin-lib, rail-slots-lib): every pinned
// section A card in this window, each by its word — `task:<key>`, `plus`,
// `tasks`, `bots`, `git`, `mode:<m>` (`aPinWord`; header "MANY PINS").
// sessionStorage `fused-render:a-pinned`, so a pin outlives the rail that
// held it: a page hop, a page with no rail, a reload.
const aPinnedMark = listMark(markStore("fused-render:a-pinned"));

/** FREE PINS: every section A pin's word, oldest first. */
export function aPins(): readonly string[] {
  return aPinnedMark.list();
}
export function hasAPin(word: string): boolean {
  return aPinnedMark.has(word);
}
/** Pin one more section A card; the others stay. */
export function addAPin(word: string): void {
  aPinnedMark.add(word);
}
/** Let one section A pin go; the others stay. */
export function dropAPin(word: string): void {
  aDetachedMark.drop(word);
  if (!aPinnedMark.has(word)) return;
  if (word.startsWith("task:")) keepTaskPinSize(word.slice(5), word);
  aPinnedMark.drop(word);
  settlePinPos(word);
}
export function useAPins(): readonly string[] {
  return useSyncExternalStore(aPinnedMark.subscribe, aPinnedMark.list, aPinnedMark.list);
}

// A SECTION A PIN DRAGGED OUT OF THE WORKSPACE'S PANEL (owner, 2026-12-07:
// "drag the sidebar header to get into a pinned floating window, remember
// size"; shell/workspace panel-detach): its task word, for as long as the pin
// stands — `dropAPin` lets it go with the pin. The panel can show ANY task's
// chat (the Tasks tab opens every one there), and a pinned task whose ring
// this rail does not draw is let go at once (ClaudeRail "A PIN GOES WITH ITS
// RING"); a detached one answers to its task instead (gone, archived), as
// any pin also does. sessionStorage `fused-render:a-detached`, beside the pin
// it qualifies, so a reload keeps both.
const aDetachedMark = listMark(markStore("fused-render:a-detached"));

/** Mark section A pin `word` as dragged out of the panel (before `addAPin`). */
export function addADetached(word: string): void {
  aDetachedMark.add(word);
}
/** Take the mark off `word` (an Escape putting a reused pin back). */
export function dropADetached(word: string): void {
  if (aDetachedMark.has(word)) aDetachedMark.drop(word);
}
export function isADetached(word: string): boolean {
  return aDetachedMark.has(word);
}
export function useADetached(): readonly string[] {
  return useSyncExternalStore(aDetachedMark.subscribe, aDetachedMark.list, aDetachedMark.list);
}

/** `onLastChatStorage`, for the favourite's pin. */
export function onFavPinnedStorage(e: Pick<StorageEvent, "key" | "storageArea">): void {
  favPinnedMark.onStorage(e);
}

// THE PINNED BOT CARDS ARE PER WINDOW TOO (owner, 2026-11-08: "bots open in
// window B close when I switch view, which is wrong — tasks open in window B
// don't; they should only close on a switch to a task or another bot, or the
// ×"): every bot whose card is pinned in THIS window, by bot id —
// sessionStorage `fused-render:bot-open`, the favourite's rule (header "MANY
// PINS"). The shell's pinned host (BotCardHost) reads it, so a page's view
// switch or a reload picks the cards back up.
const botOpenMark = listMark(markStore("fused-render:bot-open"));

/** `onLastChatStorage`, for the pinned bots. */
export function onBotOpenStorage(e: Pick<StorageEvent, "key" | "storageArea">): void {
  botOpenMark.onStorage(e);
}

/** FREE PINS: every bot pinned in this window, oldest first. */
export function botPins(): readonly string[] {
  return botOpenMark.list();
}
export function hasBotPin(id: string): boolean {
  return botOpenMark.has(id);
}
export function addBotPin(id: string): void {
  botOpenMark.add(id);
}
export function dropBotPin(id: string): void {
  if (!botOpenMark.has(id)) return;
  botOpenMark.drop(id);
  settlePinPos(botPinId(id));
}
export function useBotPins(): readonly string[] {
  return useSyncExternalStore(botOpenMark.subscribe, botOpenMark.list, () => NO_ITEMS);
}

// A PIN'S ID (free pins): what its position, its stacking and its keyboard
// are kept under. Section A's is its word as `aPins` spells it (`task:<key>`,
// `plus`, `tasks`, `bots`, `git`, `mode:<m>`); section B's says which list it
// is in — `fav:<key>`, `bot:<id>`. No word of section A starts so.
export function favPinId(key: string): string {
  return "fav:" + key;
}
export function botPinId(id: string): string {
  return "bot:" + id;
}
/** The section a pin id is in. */
export function pinIdSection(id: string): "a" | "b" {
  return id.startsWith("fav:") || id.startsWith("bot:") ? "b" : "a";
}
/** Is `id` one of this window's pins now? */
export function isPinnedId(id: string): boolean {
  if (id.startsWith("fav:")) return favPinnedMark.has(id.slice(4));
  if (id.startsWith("bot:")) return botOpenMark.has(id.slice(4));
  return aPinnedMark.has(id);
}
/** Every pin id of this window now. */
export function pinnedIds(): string[] {
  return [...aPinnedMark.list(), ...favPinnedMark.list().map(favPinId), ...botOpenMark.list().map(botPinId)];
}

// WHERE EACH FREE PIN FLOATS (claude-rail rail-slots-lib; owner, 2026-11-24:
// many pins, each "its own frozen position AND size"): one box per PIN, not
// per window — sessionStorage `fused-render:pin-pos`, a JSON object from pin
// id (above) to the box's stored form (claude-rail rail-slots-lib
// `serialisePinBox`, read back by `parsePinMark`). It lives exactly as long as
// its pin: a pin let go has its box cleared a moment later (`settlePinPos`),
// so the card fading out still reads it — and a swap that drops a pin's mark
// a moment before it is written again keeps the box.
const pinPosMark = markStore("fused-render:pin-pos");
let pinPosRawSeen: string | null = null;
let pinPosMap: Readonly<Record<string, string>> = Object.freeze({});
function pinPosAll(): Readonly<Record<string, string>> {
  const raw = pinPosMark.get();
  if (raw === pinPosRawSeen) return pinPosMap;
  pinPosRawSeen = raw;
  let next: Record<string, string> = {};
  if (raw) {
    try {
      const v = JSON.parse(raw) as unknown;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        for (const [k, s] of Object.entries(v as Record<string, unknown>)) if (typeof s === "string") next[k] = s;
      }
    } catch {
      next = {};
    }
  }
  pinPosMap = Object.freeze(next);
  return pinPosMap;
}

/** Pin `id`'s stored box, as stored, or null. */
export function pinPosRaw(id: string): string | null {
  return pinPosAll()[id] ?? null;
}

/** Every pin id that has a stored box. */
export function pinPosIds(): string[] {
  return Object.keys(pinPosAll());
}

/** Store pin `id`'s box (`null`: clear it). */
export function setPinPosRaw(id: string, raw: string | null): void {
  const all = pinPosAll();
  if ((all[id] ?? null) === raw) return;
  const next: Record<string, string> = { ...all };
  if (raw === null) delete next[id];
  else next[id] = raw;
  pinPosMark.set(Object.keys(next).length === 0 ? null : JSON.stringify(next));
}

/** `subscribeLastChat`, for the pins' boxes. */
export function subscribePinPos(fn: () => void): () => void {
  return pinPosMark.subscribe(fn);
}

/** `onLastChatStorage`, for the pins' boxes. */
export function onWindowPosStorage(e: Pick<StorageEvent, "key" | "storageArea">): void {
  pinPosMark.onStorage(e);
}

const pinSettles = new Set<string>();
function settlePinPos(id: string): void {
  if (typeof setTimeout === "undefined") {
    if (!isPinnedId(id)) setPinPosRaw(id, null);
    return;
  }
  if (pinSettles.has(id)) return;
  pinSettles.add(id);
  setTimeout(() => {
    pinSettles.delete(id);
    if (!isPinnedId(id)) setPinPosRaw(id, null);
  }, 0);
}

// THE SIZE A TASK'S WINDOW HAD WHEN ITS PIN WENT (owner, 2026-12-08: "if i
// have a certain window size and i open and i drag to pin it again, it
// follows a different size from what it was before"): kept by task key — a
// pin's box goes with its pin (above), so a window opened into the panel
// would come back out at another size. sessionStorage
// `fused-render:task-pin-size`, a JSON object from task key to `{width,
// height}`, newest last, at most TASK_SIZES_MAX; the panel's drag-out reads it
// first (shell/workspace panel-detach).
const taskPinSizeMark = markStore("fused-render:task-pin-size");
const TASK_SIZES_MAX = 40;
type PinSize = { width: number; height: number };
function isPinSize(v: unknown): v is PinSize {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o.width === "number" && typeof o.height === "number" && o.width > 0 && o.height > 0;
}
function taskPinSizes(): Record<string, PinSize> {
  const raw = taskPinSizeMark.get();
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, PinSize> = {};
    for (const [k, s] of Object.entries(v as Record<string, unknown>)) if (isPinSize(s)) out[k] = { width: s.width, height: s.height };
    return out;
  } catch {
    return {};
  }
}
/** Pin `pinId`'s stored size, kept as task `key`'s last window size. */
function keepTaskPinSize(key: string, pinId: string): void {
  let size: unknown = null;
  try {
    const raw = pinPosRaw(pinId);
    size = raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    size = null;
  }
  if (!isPinSize(size)) return;
  const all = taskPinSizes();
  delete all[key];
  all[key] = { width: Math.round(size.width), height: Math.round(size.height) };
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - TASK_SIZES_MAX))) delete all[k];
  taskPinSizeMark.set(JSON.stringify(all));
}
/** The size task `key`'s window had when its pin last went, or null. */
export function lastTaskPinSize(key: string): PinSize | null {
  return taskPinSizes()[key] ?? null;
}

// A pin's box the window's storage kept with no pin beside it (the pin went
// in a document that closed before its clear ran): cleared.
for (const id of pinPosIds()) if (!isPinnedId(id)) setPinPosRaw(id, null);
// …and a detached mark with no pin beside it, the same way.
for (const word of aDetachedMark.list()) if (!aPinnedMark.has(word)) aDetachedMark.drop(word);
