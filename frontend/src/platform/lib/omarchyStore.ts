// The Omarchy desktop theme as live state for this browser window.
//
// What lives here: whether Omarchy is available, its last palette, the
// `<style id="fused-omarchy-theme">` that paints it, and the localStorage cache
// that lets index.html's pre-paint bootstrap paint it before any of this runs.
// theme.ts owns the preset and `data-theme`; it reads this module and
// subscribes to it, and this module never imports theme.ts.
//
// Every window fetches the palette when it needs it (availability for the
// settings list, the first paint under the preset). A TOP-LEVEL window also
// watches Omarchy's `theme.generation` file (rewritten by every `omarchy theme
// set`) through the server's `/api/fs/events` socket. A FRAMED shell (an
// /explorer/embed pane) does not watch: it follows the cache, which the top
// window rewrites on every change and which reaches it as a `storage` event.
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

// `at` is when the fetch that produced the palette STARTED and `generation` is
// the server's name for the theme; together they order cache writes from
// different documents.
type Cached = {
  mode: "light" | "dark";
  css: string;
  palette: OmarchyPalette;
  at?: number;
  generation?: string | null;
};

export const GEN_ATTR = "data-theme-gen";

let gen = 0;
let state: OmarchyState = readCache();
let shown = shownOf(readCached());
let active = false;
let started = false;
const listeners = new Set<() => void>();

function isMode(v: unknown): v is "light" | "dark" {
  return v === "light" || v === "dark";
}

function readCached(): Cached | null {
  try {
    const raw = localStorage.getItem(OMARCHY_CACHE_KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as Partial<Cached>;
    if (isMode(c?.mode) && c.palette && typeof c.palette.colors === "object") return c as Cached;
  } catch {
    // unreadable cache — behave as if there were none
  }
  return null;
}

function readCache(): OmarchyState {
  const c = readCached();
  return c ? { available: true, palette: c.palette } : { available: null, palette: null };
}

// Which fetch the palette on screen came from.
function shownOf(c: Cached | null): { at: number; generation: string | null } {
  return { at: c?.at ?? 0, generation: c?.generation ?? null };
}

/** Store the palette unless the cache already holds one from a later fetch
 * (another document's reply can land first). Returns whether it was stored. */
function writeCache(palette: OmarchyPalette | null, at = 0, generation: string | null = null): boolean {
  try {
    if (!palette) {
      localStorage.removeItem(OMARCHY_CACHE_KEY);
      return true;
    }
    if ((readCached()?.at ?? 0) > at) return false;
    const cached: Cached = { mode: palette.mode, css: omarchyCss(palette), palette, at, generation };
    localStorage.setItem(OMARCHY_CACHE_KEY, JSON.stringify(cached));
  } catch {
    // best-effort: without a cache the first paint is the default palette
  }
  return true;
}

export function omarchyState(): OmarchyState {
  return state;
}

/** Whether the palette is the desktop's own (true) or the bundled default
 * theme (false), once known. */
export function omarchyLive(): boolean | null {
  return state.palette ? state.palette.live !== false : null;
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
  if (el.textContent !== css) {
    el.textContent = css;
    // Documents embedded in this shell (view and app iframes) copy this
    // shell's tokens on an attribute change; a rewritten <style> raises none,
    // so a palette swap within one mode needs its own signal.
    gen += 1;
    doc.documentElement.setAttribute(GEN_ATTR, String(gen));
  }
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

type Reply = { available: boolean; generation?: string | null; live?: boolean; mode?: string; colors?: Record<string, string>; watch_path?: string };

let watchPath: string | null = null;

// A definite answer has been seen in this window. Until then an
// "unavailable" reply is believed at once (the stored preset may point at a
// theme that is gone); afterwards it must repeat, because Omarchy rewrites its
// palette in place and a read mid-switch can fail for a moment.
let answered = false;
let misses = 0;
const MISSES_TO_BELIEVE = 3;
let requestSeq = 0;
let refreshRetry: ReturnType<typeof setTimeout> | null = null;

function retryRefresh(ms: number): void {
  if (refreshRetry !== null || !active) return;
  refreshRetry = setTimeout(() => {
    refreshRetry = null;
    void refreshOmarchy();
  }, ms);
}

/** Ask the server for the current theme and publish the answer. A failed
 * request, or a one-off "unavailable" after Omarchy was seen, changes nothing
 * and is asked again shortly. */
export async function refreshOmarchy(): Promise<OmarchyState> {
  // Replies can arrive out of order; only the newest request's reply counts.
  const seq = ++requestSeq;
  const at = Date.now();
  let reply: Reply;
  try {
    const res = await fetch("/api/omarchy/theme");
    if (!res.ok) throw new Error(String(res.status));
    reply = (await res.json()) as Reply;
  } catch {
    if (seq === requestSeq) retryRefresh(2000);
    return state;
  }
  if (seq !== requestSeq) return state;
  if (reply.available && isMode(reply.mode) && reply.colors) {
    answered = true;
    misses = 0;
    const live = reply.live !== false;
    // The default theme (`live: false`) never changes: nothing to watch.
    watchPath = live ? reply.watch_path ?? null : null;
    const palette: OmarchyPalette = { mode: reply.mode, colors: reply.colors, live };
    const generation = typeof reply.generation === "string" ? reply.generation : null;
    // A newer fetch in another document already cached its palette: adopt
    // that one rather than repainting this older answer.
    if (!writeCache(palette, at, generation)) {
      adoptCache();
      return state;
    }
    shown = { at, generation };
    set({ available: true, palette });
    watch();
  } else if (answered && state.available === true && ++misses < MISSES_TO_BELIEVE) {
    retryRefresh(500);
  } else {
    answered = true;
    misses = 0;
    writeCache(null);
    shown = { at: 0, generation: null };
    set({ available: false, palette: null });
  }
  return state;
}

/** Whether Omarchy is available, asking the server once per call. Used by the
 * settings list so "Omarchy" is offered only where it exists. */
export function probeOmarchy(): Promise<OmarchyState> {
  return refreshOmarchy();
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
  if (refreshRetry !== null) clearTimeout(refreshRetry);
  refreshRetry = null;
  if (debounce !== null) clearTimeout(debounce);
  retry = debounce = null;
  const sock = socket;
  socket = null;
  sock?.close();
}

// Take on whatever the cache holds, unless it is the palette already shown or
// an older fetch's.
function adoptCache(): void {
  const c = readCached();
  const next = shownOf(c);
  if (c && next.generation !== null && next.generation === shown.generation) return;
  if (c && next.at < shown.at) return;
  shown = next;
  set(readCache());
}

function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== OMARCHY_CACHE_KEY) return;
  adoptCache();
}

/** Turn the live Omarchy theme on or off. On: paint from what is known now,
 * then fetch the current palette and, in the top window, watch for theme
 * switches. Off: remove the style and the watch. */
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
  void refreshOmarchy();
}

export function omarchyActive(): boolean {
  return active;
}

// Test seam: put the module back to its initial state.
export function resetOmarchyForTests(): void {
  unwatch();
  active = false;
  watchPath = null;
  answered = false;
  misses = 0;
  requestSeq = 0;
  listeners.clear();
  state = readCache();
  shown = shownOf(readCached());
}
