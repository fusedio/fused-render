// The Omarchy desktop theme as live state for this browser window.
//
// What lives here: whether Omarchy is available, its last palette, the
// `<style id="fused-omarchy-theme">` that paints it, and the localStorage cache
// that lets index.html's pre-paint bootstrap paint it before any of this runs.
// theme.ts owns the preset and `data-theme`; it reads this module and
// subscribes to it, and this module never imports theme.ts.
//
// A TOP-LEVEL window fetches the palette and watches Omarchy's
// `theme.generation` file (rewritten by every `omarchy theme set`) through the
// server's `/api/fs/events` socket. A FRAMED shell (an /explorer/embed pane)
// does neither: it follows the cache, which the top window rewrites on every
// change and which reaches it as a `storage` event.
import { omarchyCss, type OmarchyPalette } from "@platform/lib/omarchyTheme";

// Must stay in sync with the pre-paint bootstrap in `frontend/index.html`
// (tests/test_theme.py pins the spellings together).
export const OMARCHY_CACHE_KEY = "fused-render:omarchy-theme";
export const OMARCHY_STYLE_ID = "fused-omarchy-theme";

export type OmarchyState = {
  /** null until the server (or the cache) has answered. */
  available: boolean | null;
  palette: OmarchyPalette | null;
};

type Cached = { mode: "light" | "dark"; css: string; palette: OmarchyPalette };

let state: OmarchyState = readCache();
let active = false;
let started = false;
const listeners = new Set<() => void>();

function isMode(v: unknown): v is "light" | "dark" {
  return v === "light" || v === "dark";
}

function readCache(): OmarchyState {
  try {
    const raw = localStorage.getItem(OMARCHY_CACHE_KEY);
    if (!raw) return { available: null, palette: null };
    const c = JSON.parse(raw) as Partial<Cached>;
    if (isMode(c?.mode) && c.palette && typeof c.palette.colors === "object") {
      return { available: true, palette: c.palette };
    }
  } catch {
    // unreadable cache — behave as if there were none
  }
  return { available: null, palette: null };
}

function writeCache(palette: OmarchyPalette | null): void {
  try {
    if (!palette) {
      localStorage.removeItem(OMARCHY_CACHE_KEY);
      return;
    }
    const cached: Cached = { mode: palette.mode, css: omarchyCss(palette), palette };
    localStorage.setItem(OMARCHY_CACHE_KEY, JSON.stringify(cached));
  } catch {
    // best-effort: without a cache the first paint is the default palette
  }
}

export function omarchyState(): OmarchyState {
  return state;
}

/** The palette's light/dark mode, once known. */
export function omarchyMode(): "light" | "dark" | null {
  return state.palette?.mode ?? null;
}

export function subscribeOmarchy(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => void listeners.delete(onChange);
}

function paintStyle(): void {
  const doc = typeof document === "undefined" ? null : document;
  if (!doc?.head) return;
  let el = doc.getElementById(OMARCHY_STYLE_ID);
  if (!active || !state.palette) {
    el?.remove();
    return;
  }
  if (!el) {
    el = doc.createElement("style");
    el.id = OMARCHY_STYLE_ID;
    doc.head.appendChild(el);
  }
  const css = omarchyCss(state.palette);
  if (el.textContent !== css) el.textContent = css;
}

function set(next: OmarchyState): void {
  state = next;
  paintStyle();
  for (const fn of [...listeners]) fn();
}

function framed(): boolean {
  try {
    return window.parent !== window;
  } catch {
    return true;
  }
}

type Reply = { available: boolean; mode?: string; colors?: Record<string, string>; watch_path?: string };

let watchPath: string | null = null;

/** Ask the server for the current theme and publish the answer. A failed
 * request changes nothing: only a definite "not available" clears the state. */
export async function refreshOmarchy(): Promise<OmarchyState> {
  let reply: Reply;
  try {
    const res = await fetch("/api/omarchy/theme");
    if (!res.ok) return state;
    reply = (await res.json()) as Reply;
  } catch {
    return state;
  }
  if (reply.available && isMode(reply.mode) && reply.colors) {
    watchPath = reply.watch_path ?? null;
    const palette: OmarchyPalette = { mode: reply.mode, colors: reply.colors };
    writeCache(palette);
    set({ available: true, palette });
  } else {
    writeCache(null);
    set({ available: false, palette: null });
  }
  return state;
}

/** Whether Omarchy is available, asking the server once per call. Used by the
 * settings list so "Omarchy" is offered only where it exists. */
export function probeOmarchy(): Promise<OmarchyState> {
  return framed() ? Promise.resolve(state) : refreshOmarchy();
}

let socket: WebSocket | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let debounce: ReturnType<typeof setTimeout> | null = null;

function watch(): void {
  if (!active || framed() || !watchPath || socket) return;
  const proto = location.protocol === "https:" ? "wss://" : "ws://";
  const sock = new WebSocket(`${proto}${location.host}/api/fs/events?path=${encodeURIComponent(watchPath)}`);
  socket = sock;
  sock.onmessage = (ev) => {
    let data: { keepalive?: boolean };
    try {
      data = JSON.parse(ev.data as string);
    } catch {
      return;
    }
    if (data.keepalive) return;
    // omarchy rewrites the file in a burst while it regenerates every app's
    // config; take the palette once it settles.
    if (debounce !== null) clearTimeout(debounce);
    debounce = setTimeout(() => void refreshOmarchy(), 200);
  };
  sock.onclose = () => {
    if (socket === sock) socket = null;
    if (active) retry = setTimeout(watch, 1000);
  };
}

function unwatch(): void {
  if (retry !== null) clearTimeout(retry);
  if (debounce !== null) clearTimeout(debounce);
  retry = debounce = null;
  const sock = socket;
  socket = null;
  sock?.close();
}

function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== OMARCHY_CACHE_KEY) return;
  set(readCache());
}

/** Turn the live Omarchy theme on or off. On: paint from what is known now,
 * then fetch the current palette and watch for theme switches (top window
 * only). Off: remove the style and the watch. */
export function setOmarchyActive(on: boolean): void {
  if (on === active) {
    if (on) void refreshOmarchy();
    return;
  }
  active = on;
  if (!started && typeof window !== "undefined") {
    started = true;
    window.addEventListener("storage", onStorage);
  }
  paintStyle();
  if (!on) {
    unwatch();
    return;
  }
  if (framed()) return;
  void refreshOmarchy().then(watch);
}

export function omarchyActive(): boolean {
  return active;
}

// Test seam: put the module back to its initial state.
export function resetOmarchyForTests(): void {
  unwatch();
  active = false;
  watchPath = null;
  listeners.clear();
  state = readCache();
}
