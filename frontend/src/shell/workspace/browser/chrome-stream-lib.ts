// The pure half of a streamed tab (ChromeStream.tsx, D1812): what a frame's
// bytes say, and where a point of the slot is in the page.

/** What a frame says of itself: the page's viewport in its CSS px, its zoom,
 *  and the number its receipt names. */
export interface FrameHead {
  w: number;
  h: number;
  z: number;
  s: number;
}

/** A frame as the server sends it: two bytes of length, the head as JSON, a
 *  JPEG. Null for anything else. */
export function readFrame(buf: ArrayBuffer): { head: FrameHead; jpeg: Uint8Array<ArrayBuffer> } | null {
  if (buf.byteLength < 2) return null;
  const n = new DataView(buf).getUint16(0);
  if (buf.byteLength < 2 + n) return null;
  try {
    const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 2, n))) as FrameHead;
    return head.w > 0 && head.h > 0 && head.z > 0 ? { head, jpeg: new Uint8Array(buf, 2 + n) } : null;
  } catch {
    return null;
  }
}

/** A point of the slot (its own px) in the page's CSS px; null outside the
 *  page, or before its first frame. */
export function pagePoint(x: number, y: number, head: FrameHead | null): { x: number; y: number } | null {
  if (!head || x < 0 || y < 0 || x >= head.w * head.z || y >= head.h * head.z) return null;
  return { x: Math.round((x / head.z) * 100) / 100, y: Math.round((y / head.z) * 100) / 100 };
}

/** The page's step a key asks for, as a browser's own window takes it:
 *  reload (⌘R / Ctrl+R, F5), back and forward (⌘[ ⌘] on a Mac, Alt+← Alt+→
 *  elsewhere: on a Mac those move the caret by a word). */
export function navKey(
  e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean },
  mac: boolean,
): "back" | "forward" | "reload" | null {
  const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (mod && !e.altKey && e.key.toLowerCase() === "r") return "reload";
  if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key === "F5") return "reload";
  if (mac && mod && !e.altKey && !e.shiftKey) return e.key === "[" ? "back" : e.key === "]" ? "forward" : null;
  if (!mac && e.altKey && !e.ctrlKey && !e.metaKey) return e.key === "ArrowLeft" ? "back" : e.key === "ArrowRight" ? "forward" : null;
  return null;
}

// ---- what the page says of itself ----------------------------------------
//
// The probes run in a world of their own, so a page's scripts cannot change
// the DOM's answers; what they carry (labels, text, sizes) is still the
// page's to choose. All of it is checked here before this document, which is
// the APP'S, does anything with it.

/** The input types the shell may lay its own field over: a picker, never one
 *  that takes typed text, a password or a file. */
export const PICKERS: readonly string[] = ["date", "time", "datetime-local", "month", "week", "color"];
export const MAX_OPTIONS = 1000;
const MAX_LABEL = 200;
const MAX_VALUE = 20_000;
/** The most text one copy may carry. */
export const MAX_COPY = 1_000_000;

export interface SlotBox {
  left: number;
  top: number;
  width: number;
  height: number;
}
export interface HitOption {
  t: string;
  v: string;
  s: boolean;
  d: boolean;
}
export type Hit = { kind: "select"; opts: HitOption[]; box: SlotBox } | { kind: "picker"; type: string; value: string; box: SlotBox };

const text = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

/** A cursor shape: one plain CSS keyword. Never a `url(…)`: this document
 *  would fetch it, as the app. */
export function cursorOf(v: unknown): string | null {
  return typeof v === "string" && v.length < 24 && /^[a-z-]+$/.test(v) ? v : null;
}

/** A page's box [left, top, width, height] in the slot, cut to it; null when
 *  none of it is inside, or it is no box. */
export function boxInSlot(r: unknown, zoom: number, slot: { width: number; height: number }): SlotBox | null {
  if (!Array.isArray(r) || r.length !== 4 || !r.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  const [x, y, w, h] = (r as number[]).map((n) => n * zoom);
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const width = Math.min(slot.width, x + w) - left;
  const height = Math.min(slot.height, y + h) - top;
  return width >= 1 && height >= 1 ? { left, top, width, height } : null;
}

/** What a press is on: a closed select or a picker, or nothing of ours. */
export function hitOf(v: unknown, zoom: number, slot: { width: number; height: number }): Hit | null {
  if (!v || typeof v !== "object") return null;
  const h = v as { kind?: unknown; type?: unknown; value?: unknown; opts?: unknown; r?: unknown };
  const box = boxInSlot(h.r, zoom, slot);
  if (!box) return null;
  if (h.kind === "picker") {
    return typeof h.type === "string" && PICKERS.includes(h.type) ? { kind: "picker", type: h.type, value: text(h.value, 100), box } : null;
  }
  if (h.kind !== "select" || !Array.isArray(h.opts)) return null;
  const opts = h.opts.slice(0, MAX_OPTIONS).map((o: Record<string, unknown> | null) => ({ t: text(o?.t, MAX_LABEL), v: text(o?.v, MAX_VALUE), s: o?.s === true, d: o?.d === true }));
  return { kind: "select", opts, box };
}

/** The bots' probe, its answer cut to size in the page. */
export function cutHit(probe: string): string {
  return `(() => { const h = ${probe}; if (h && h.opts) h.opts = h.opts.slice(0, ${MAX_OPTIONS}).map((o) => ({ ...o, t: String(o.t).slice(0, ${MAX_LABEL}), v: String(o.v).slice(0, ${MAX_VALUE}) })); return h; })()`;
}

export interface Pointed {
  href: string | null;
  sel: string;
  edit: boolean;
  /** The selection is more than a copy carries (`sel` is then empty). */
  long: boolean;
}
export function cutPointed(probe: string): string {
  return `(() => { const i = ${probe}; return { href: i.href && i.href.length < 16384 ? i.href : null, sel: i.sel.length > ${MAX_COPY} ? "" : i.sel, edit: i.edit, long: i.sel.length > ${MAX_COPY} }; })()`;
}
export function pointedOf(v: unknown): Pointed {
  const i = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const href = text(i.href, 16384);
  return { href: /^https?:\/\//i.test(href) ? href : null, sel: text(i.sel, MAX_COPY), edit: i.edit === true, long: i.long === true };
}

/** What the page last copied, and how many times it has. */
export function copiedOf(v: unknown): Copied | null {
  const c = v as { n?: unknown; text?: unknown; long?: unknown } | null;
  return c && typeof c === "object" && typeof c.n === "number" && Number.isFinite(c.n) ? { n: c.n, text: text(c.text, MAX_COPY), long: c.long === true } : null;
}
export interface Copied {
  n: number;
  text: string;
  /** It was more than a copy carries (`text` is then empty). */
  long: boolean;
}

/** The page's selection, whole or not at all: half a selection would lose the
 *  rest without a word. */
export function selectionProbe(probe: string): string {
  return `(() => { const t = document.activeElement?.type === "password" ? "" : ${probe}; return t.length > ${MAX_COPY} ? { long: true, t: "" } : { long: false, t }; })()`;
}
/** Null: the page did not answer (or the answer was lost), so what is
 *  selected is not known. */
export function selectionOf(v: unknown): { long: boolean; t: string } | null {
  const s = v as { long?: unknown; t?: unknown } | null;
  return s && typeof s === "object" && typeof s.t === "string" ? { long: s.long === true || s.t.length > MAX_COPY, t: s.t } : null;
}

/** What the page asks the person (the server's `ask`). */
export interface PageAsk {
  key: string;
  kind: "alert" | "confirm" | "prompt" | "beforeunload" | "auth" | "external" | "files" | "permission";
  host?: string;
  /** The whole question (a camera or microphone request). */
  title?: string;
  text?: string;
  value?: string;
  /** Not its first dialog here: "don't show more" is offered. */
  again?: boolean;
  url?: string;
  scheme?: string;
  multiple?: boolean;
}

/** May the shell hand `url` to another app? The server asks only for such a
 *  link; this document would RUN a script address, so it checks again. */
export function isExternalLink(url: string | undefined): url is string {
  try {
    return !/^(https?|javascript|data|blob|about|file|filesystem|view-source):$/.test(new URL(url ?? "").protocol);
  } catch {
    return false;
  }
}

/** How long a permission question stands before a press on it counts (ms). */
export const ASK_GUARD_MS = 500;

/** Does a press begun at `downAt` answer the question painted at `shownAt`
 *  (0: not yet)? Not in its first moments: a page can ask for a double click
 *  where Allow is about to appear, and that yes would be kept. */
export function answersAsk(shownAt: number, downAt: number): boolean {
  return shownAt > 0 && downAt - shownAt >= ASK_GUARD_MS;
}

export function askTitle(a: PageAsk): string {
  switch (a.kind) {
    case "external":
      return `Open this “${a.scheme}” link in another app?`;
    case "auth":
      return `${a.host} asks for a user name and password`;
    case "beforeunload":
      return "Leave this page?";
    case "permission":
      return a.title || "This site wants to use your camera or microphone";
    case "files":
      return "Choose a file for the page";
    default:
      return a.host ? `${a.host} says` : "This page says";
  }
}
