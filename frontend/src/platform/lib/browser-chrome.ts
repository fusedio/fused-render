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
// THE SOCKET DROPS (the server restarted, the computer slept): the server ends
// this window's tabs with it. It is opened again, and told the hello and the
// last whole state anew, each tab on the address it was last on.
import { micFollow, micStop } from "./browser-chrome-mic";
import { BROWSER_NATIVE_EVENT, setBrowserStandIn, type BrowserNativeEvent, type BrowserNativeMessage, type BrowserSyncView } from "./browser-native";

const RETRY_MS = [250, 500, 1000, 2000, 5000];

let installed = false;
let ws: WebSocket | null = null;
/** This document, across its connections: a chat bound to one of its tabs
 *  finds the window again after the socket dropped (D1813). */
const doc = newToken();
/** This connection's window token: 128 bits only this document knows. */
let token = "";
let tries = 0;
let retry = 0;
let hello: string | null = null;
let sync: Extract<BrowserNativeMessage, { op: "sync" }> | null = null;
/** Where each view was last heard to be (or sent). */
const at = new Map<string, string>();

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

function dispatch(detail: unknown): void {
  window.dispatchEvent(new CustomEvent(BROWSER_NATIVE_EVENT, { detail }));
}

/** Is the person in this window: which window a chat's new tab goes to and
 *  which tab is the one "on screen" (`_told_front`, browser_chrome.py). */
function front(): string {
  const visible = document.visibilityState !== "hidden";
  return JSON.stringify({ op: "front", on: visible && document.hasFocus(), visible, doc });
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
    if (sync) mine.send(JSON.stringify({ ...sync, views: stateAgain(sync.views, at) }));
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
    if (hello) retry = window.setTimeout(connect, RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)]);
  };
}

function hangUp(): void {
  window.clearTimeout(retry);
  const was = ws;
  ws = null;
  micStop();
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
  if (ws?.readyState === 1) ws.send(json);
}

/** Put the stand-in in the handler's place (main.tsx, before the boot
 *  decision reads it). It connects at the hello. */
export function installChromeTabs(): void {
  if (installed) return;
  installed = true;
  setBrowserStandIn({ postMessage: post });
  // The document going: its tabs go now, not when the server notices.
  window.addEventListener("pagehide", hangUp);
  window.addEventListener("focus", tellFront);
  document.addEventListener("visibilitychange", tellFront);
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) connect();
  });
}
