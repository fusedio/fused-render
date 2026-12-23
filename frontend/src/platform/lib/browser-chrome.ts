// CHROME-BACKED BROWSER TABS, THE WINDOW'S SIDE (SPEC §58 BT-38, D1812): where a
// window has no native handler (a plain browser: the app on Windows, a pip
// install) and the server says it can draw tabs with a headless Chrome of its
// own, this stands in for the handler. It takes the very messages native gets
// (browser-native.ts), sends them over one WebSocket to that server's
// controller, and dispatches its answers as the same `fused:browser-native`
// events: the host's controller and the tab pages do not tell the difference.
// The one thing that is new is the picture: each tab's page opens a stream of
// its own (`chromeStreamAt`, shell/workspace/browser/ChromeStream.tsx).
//
// THE SOCKET DROPS (the computer slept, the server restarted), OR THIS PAGE IS
// RELOADED (a person refreshes a plain browser often): the server keeps the
// window's pages for a moment. The new connection names the old one's token
// (from memory, or left in sessionStorage by the document before) and says
// which page each tab was, as the tabs are drawn: they go on where they were,
// their history, scroll and typing with them. A page that is gone all the same
// is made again on the address it was last on.
import { micFollow, micStop } from "./browser-chrome-mic";
import { BROWSER_NATIVE_EVENT, setBrowserStandIn, type BrowserNativeEvent, type BrowserNativeMessage, type BrowserSyncView } from "./browser-native";

/** Settings' line, and a web tab's, where no such browser is installed. */
export const NEEDS_CHROME = "Needs Chrome, Chromium, Edge or Brave installed on this computer.";
let missing = false;
export function seedChromeMissing(config: { browser_tabs_missing?: boolean } | null | undefined): void {
  missing = config?.browser_tabs_missing === true;
}
export function chromeMissing(): boolean {
  return missing;
}

const RETRY_MS = [250, 500, 1000, 2000, 5000];

let installed = false;
let ws: WebSocket | null = null;
/** This connection's window token: 128 bits only this document knows. */
let token = "";
let tries = 0;
let retry = 0;
let hello: string | null = null;
let sync: Extract<BrowserNativeMessage, { op: "sync" }> | null = null;
/** Where each view was last heard to be (or sent). */
const at = new Map<string, string>();
/** Each view the server has been told of on this connection, and its profile. */
const told = new Map<string, string | null>();

/** A page left by the connection (or the document) before this one. */
export interface LeftPage {
  id: string;
  url: string | null;
  profile: string | null;
}
let from = "";
let left: LeftPage[] = [];
const LEFT_KEY = "fused:browser-chrome-left";

function newToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The token goes as the socket's subprotocol: an address is logged. */
export const TOKEN_PROTOCOL = "fused.";

function socketUrl(path: string): string {
  const u = new URL(path, location.href);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  return u.href;
}

/** Where one tab's stream is opened: its address, its window's token. */
export interface ChromeStreamAt {
  url: string;
  view: string;
  token: string;
}

/** The stream of view `id`: undefined where tabs are native, null while the
 *  window is not connected. */
export function chromeStreamAt(id: string): ChromeStreamAt | null | undefined {
  if (!installed) return undefined;
  return ws?.readyState === 1 ? { url: socketUrl("/api/browser/chrome/view?v=" + encodeURIComponent(id)), view: id, token } : null;
}

/** The whole state as a new connection needs it: each view made again on the
 *  address it was last on, not the one its tab opened with. */
export function stateAgain(views: BrowserSyncView[], last: ReadonlyMap<string, string>): BrowserSyncView[] {
  return views.map((v) => ({ ...v, url: last.get(v.id) ?? v.url }));
}

/** What the server can no longer say when the connection goes: it ended this
 *  window's tabs with it, so nothing listens, captures or is driven any more.
 *  (The tabs made again on reconnecting start with none of it.) */
export function endedMarks(ids: readonly string[]): BrowserNativeEvent[] {
  return ids.flatMap((id): BrowserNativeEvent[] => [
    { type: "listen", id, state: "off", detail: null, site: null },
    { type: "capture", id, camera: false, microphone: false },
    { type: "drive", id, on: false, chat: null },
  ]);
}

/** Which left page each of `views` is: the same view, else one of the same
 *  profile on the same address, each page once. A popup (`p<n>`) has its page
 *  already, made by the server: it is never one left on the same address. */
export function claimLeft(views: { id: string; url: string | null; profile?: string }[], pages: readonly LeftPage[]): { claims: Record<string, string>; rest: LeftPage[] } {
  let rest = [...pages];
  const claims: Record<string, string> = {};
  for (const v of views) {
    const hit = rest.find((p) => p.id === v.id) ?? (v.url && !/^p\d+$/.test(v.id) ? rest.find((p) => p.url === v.url && (!p.profile || !v.profile || p.profile === v.profile)) : undefined);
    if (!hit) continue;
    claims[v.id] = hit.id;
    rest = rest.filter((p) => p !== hit);
  }
  return { claims, rest };
}

/** Which of `pages` no tab waits for any more: one page for each waiting tab
 *  (not drawn in this window yet) of its profile and address. */
export function pagesNobodyWaitsFor(pages: readonly LeftPage[], waiting: readonly { url: string | null; profile: string | null }[]): LeftPage[] {
  const views = waiting.map((w, i) => ({ id: "?" + i, url: w.url, profile: w.profile ?? undefined }));
  return claimLeft(views, pages).rest;
}

/** A browser tab of the window: its page's view once it has one. */
export interface StandingTab {
  view: string | null;
  url: string | null;
  profile: string | null;
}
let standing: readonly StandingTab[] | null = null;

/** Are there pages left for tabs this window has not drawn yet? */
export function chromePagesLeft(): boolean {
  return left.length > 0;
}

/** The window's browser tabs as they are now (the host, when they change): a
 *  page left for one that was closed ends at once. */
export function keepLeftFor(tabs: readonly StandingTab[]): void {
  standing = tabs;
  prune();
}

function prune(): void {
  if (!standing || !left.length || ws?.readyState !== 1) return;
  // A tab waits until the server was told of its view: that is when it claims
  // its page (`sendSync`), a frame or more after its own page is there.
  const waiting = standing.filter((t) => !t.view || !told.has(t.view));
  const gone = pagesNobodyWaitsFor(left, waiting);
  if (!gone.length) return;
  left = left.filter((p) => !gone.includes(p));
  ws.send(JSON.stringify({ op: "drop", views: gone.map((p) => p.id) }));
}

/** This connection is over: its pages are left for the next. */
function leave(): void {
  if (!told.size) return;
  from = token;
  left = [...Array.from(told, ([id, profile]) => ({ id, url: at.get(id) ?? null, profile })), ...left];
  told.clear();
}

/** The whole state, after what its new views are of the pages left. */
function sendSync(socket: WebSocket, msg: Extract<BrowserNativeMessage, { op: "sync" }>): void {
  const views = stateAgain(msg.views, at);
  const fresh = views.filter((v) => !told.has(v.id));
  if (fresh.length && left.length) {
    const { claims, rest } = claimLeft(fresh, left);
    left = rest;
    if (Object.keys(claims).length) socket.send(JSON.stringify({ op: "adopt", views: claims }));
  }
  for (const v of views) told.set(v.id, v.profile ?? told.get(v.id) ?? null);
  for (const id of Array.from(told.keys())) if (!views.some((v) => v.id === id)) told.delete(id);
  for (const v of fresh) if (v.url && !at.has(v.id)) at.set(v.id, v.url);
  socket.send(JSON.stringify({ ...msg, views }));
  prune();
}

function dispatch(detail: unknown): void {
  window.dispatchEvent(new CustomEvent(BROWSER_NATIVE_EVENT, { detail }));
}

/** Is the person in this window: which window a chat's new tab goes to and
 *  which tab is the one "on screen" (`_told_front`, browser_chrome.py). */
function front(): string {
  const visible = document.visibilityState !== "hidden";
  return JSON.stringify({ op: "front", on: visible && document.hasFocus(), visible });
}

function tellFront(): void {
  if (ws?.readyState === 1) ws.send(front());
}

function connect(): void {
  window.clearTimeout(retry);
  if (ws || !hello) return;
  token = newToken();
  const mine = new WebSocket(socketUrl("/api/browser/chrome/host"), TOKEN_PROTOCOL + token);
  ws = mine;
  mine.onopen = () => {
    if (ws !== mine) return;
    tries = 0;
    mine.send(front());
    if (hello) mine.send(hello);
    if (from) mine.send(JSON.stringify({ op: "adopt", from }));
    if (sync) sendSync(mine, sync);
    else prune();
  };
  mine.onmessage = (e) => {
    if (ws !== mine) return;
    let detail: { type?: unknown; id?: unknown; url?: unknown };
    try {
      detail = JSON.parse(String(e.data));
    } catch {
      return;
    }
    if (detail.type === "mic") {
      // A tab of this window listens: the person's side is captured here (D1813).
      micFollow((detail as { on?: unknown }).on === true, mine);
      return;
    }
    if (detail.type === "state" && typeof detail.id === "string" && typeof detail.url === "string" && /^https?:/i.test(detail.url)) at.set(detail.id, detail.url);
    dispatch(detail);
  };
  mine.onclose = () => {
    if (ws !== mine) return;
    ws = null;
    micStop();
    for (const detail of endedMarks(sync?.views.map((v) => v.id) ?? [])) dispatch(detail);
    leave();
    if (hello) retry = window.setTimeout(connect, RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)]);
  };
}

function hangUp(): void {
  window.clearTimeout(retry);
  const was = ws;
  ws = null;
  micStop();
  leave();
  was?.close();
}

/** One message, as the native handler would get it. */
function post(json: string): void {
  const msg = JSON.parse(json) as BrowserNativeMessage;
  switch (msg.op) {
    case "hello":
      hello = json;
      connect();
      break;
    case "bye":
      hello = null;
      hangUp();
      return;
    case "sync": {
      sync = msg;
      const live = new Set(msg.views.map((v) => v.id));
      for (const id of Array.from(at.keys())) if (!live.has(id)) at.delete(id);
      break;
    }
    case "nav":
      if (msg.do === "load") at.set(msg.id, msg.url);
      break;
    case "external":
      // The person's default browser is most likely this one: a tab of it.
      window.open(msg.url, "_blank", "noopener");
      return;
    case "focus":
      // The keyboard never leaves this document: the tab's page takes it.
      if (msg.id) dispatch({ type: "focus", id: msg.id });
      return;
  }
  // Not connected: `onopen` sends the hello and the state as they stand then.
  if (ws?.readyState !== 1) return;
  if (msg.op === "sync") sendSync(ws, msg);
  else ws.send(json);
}

/** Put the stand-in in the handler's place (main.tsx, before the boot
 *  decision reads it). It connects at the hello. */
export function installChromeTabs(): void {
  if (installed) return;
  installed = true;
  setBrowserStandIn({ postMessage: post });
  try {
    const was = JSON.parse(sessionStorage.getItem(LEFT_KEY) ?? "null") as { from?: unknown; left?: unknown } | null;
    sessionStorage.removeItem(LEFT_KEY);
    if (typeof was?.from === "string" && Array.isArray(was.left)) {
      from = was.from;
      left = was.left as LeftPage[];
    }
  } catch {
    /* no storage: the tabs are made again */
  }
  // The document going: hung up now, not when the server notices, and what it
  // had said for the one that may come in its place.
  window.addEventListener("pagehide", () => {
    hangUp();
    try {
      if (from && left.length) sessionStorage.setItem(LEFT_KEY, JSON.stringify({ from, left }));
    } catch {
      /* the same */
    }
  });
  window.addEventListener("focus", tellFront);
  document.addEventListener("visibilitychange", tellFront);
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) connect();
  });
}
