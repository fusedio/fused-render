// CALL BREAKOUT WINDOWS (SPEC §58, D1800): a call question's own breakout —
// the read-only side chat the server looked it up in — opened as a floating
// window over the app. Nothing in it is in the tab's chat until "Add to chat".
// Opened from a question block's Open (one breakout) or the call-end line's
// Open link (every breakout of that call, paged ‹ n/m ›).
//
// A MODULE STORE, the shape of `breakouts.ts`: requests come from anywhere (the
// panel's block, the card over the page, a markdown link) and one component
// the shell mounts once (`CallBreakoutCards`) draws them.
import { useSyncExternalStore } from "react";
import { getJson } from "./api";

export interface CallBreakoutItem {
  /** The breakout's own session (it already exists: the window resumes it). */
  session: string;
  /** Its folder. */
  file: string;
  /** The question, when the opener knows it (the block does; the call-end
   *  list does not — the transcript's first message is the question). */
  question?: string;
  /** Who asked it ("You" for the person's own). */
  who?: string;
  /** The block's question id: "opened" / "added" go back to it. */
  qid?: string;
  /** The block's answer, its source's short name and confidence: "Add to
   *  chat" uses them when the window's transcript has no reply yet. */
  answer?: string;
  source?: string;
  conf?: string;
}

export interface CallBreakoutRequest {
  items: CallBreakoutItem[];
  /** Which one shows first. */
  index?: number;
  /** "Add to chat": hand ONE message to the tab's chat. Absent: no Add. */
  handoff?: (text: string) => void;
  /** After Add to chat (the block's op "added"). */
  onAdded?: (item: CallBreakoutItem) => void;
}

export interface CallBreakoutWindow {
  id: string;
  items: CallBreakoutItem[];
  index: number;
  handoff?: (text: string) => void;
  onAdded?: (item: CallBreakoutItem) => void;
}

let wins: readonly CallBreakoutWindow[] = [];
let seq = 0;
const listeners = new Set<() => void>();
const emit = (next: readonly CallBreakoutWindow[]): void => {
  wins = next;
  for (const l of [...listeners]) l();
};

export const getCallBreakouts = (): readonly CallBreakoutWindow[] => wins;
export const subscribeCallBreakouts = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
export const useCallBreakouts = (): readonly CallBreakoutWindow[] =>
  useSyncExternalStore(subscribeCallBreakouts, getCallBreakouts, getCallBreakouts);

const keyOf = (items: readonly CallBreakoutItem[]): string => items.map((i) => i.session).join(",");

/** The shell's own store, published on its window so a block drawn inside a
 *  frame (the card over a browser tab's page, the panel's chat) opens the
 *  window in the shell, over everything (same origin). */
const HOOK = "__fusedCallBreakouts";
type Hook = { open: (req: CallBreakoutRequest) => string };

/** The shell mounts the windows (`CallBreakoutCards`): publish the store. */
export function publishCallBreakouts(win: Window = window): () => void {
  (win as unknown as Record<string, Hook | undefined>)[HOOK] = { open: openHere };
  return () => {
    delete (win as unknown as Record<string, Hook | undefined>)[HOOK];
  };
}

/** The window that draws the breakouts: this one, or the nearest ancestor
 *  that published the store; null when none can. */
function hostHook(): Hook | null {
  let w: Window | null = typeof window === "undefined" ? null : window;
  for (let i = 0; w && i < 6; i += 1) {
    try {
      const h = (w as unknown as Record<string, Hook | undefined>)[HOOK];
      if (h && typeof h.open === "function") return h;
    } catch {
      return null;
    }
    if (w.parent === w) break;
    w = w.parent;
  }
  return null;
}

/** Can a breakout window open from here (a shell that draws it)? */
export function canOpenCallBreakout(): boolean {
  return hostHook() !== null;
}

/** Open a window on `req.items` (none valid: nothing, ""), in the shell that
 *  draws the windows. The same set of breakouts answers with the window
 *  already open, raised and refreshed. */
export function openCallBreakout(req: CallBreakoutRequest): string {
  const hook = hostHook();
  return hook ? hook.open(req) : openHere(req);
}

function openHere(req: CallBreakoutRequest): string {
  const items = req.items.filter((i) => !!i.session && !!i.file);
  if (!items.length) return "";
  const index = Math.max(0, Math.min(items.length - 1, req.index ?? 0));
  const extra = {
    ...(req.handoff ? { handoff: req.handoff } : {}),
    ...(req.onAdded ? { onAdded: req.onAdded } : {}),
  };
  const same = wins.find((w) => keyOf(w.items) === keyOf(items));
  if (same) {
    const next: CallBreakoutWindow = { ...same, ...extra, items, index };
    emit([...wins.filter((w) => w !== same), next]);
    return same.id;
  }
  seq += 1;
  const win: CallBreakoutWindow = { id: `call-breakout-${seq}`, items, index, ...extra };
  emit([...wins, win]);
  return win.id;
}

/** The window's pager: ‹ (-1) or › (+1), clamped. */
export function stepCallBreakout(id: string, by: number): void {
  const w = wins.find((x) => x.id === id);
  if (!w) return;
  const index = Math.max(0, Math.min(w.items.length - 1, w.index + by));
  if (index !== w.index) emit(wins.map((x) => (x === w ? { ...w, index } : x)));
}

export function closeCallBreakout(id: string): void {
  if (wins.some((w) => w.id === id)) emit(wins.filter((w) => w.id !== id));
}

/** Test seam. */
export function resetCallBreakouts(): void {
  seq = 0;
  emit([]);
}

// ---- the call-end line's link ------------------------------------------------------------

/** The call-end line's in-app link: `fused:call-breakouts/<url-encoded call id>`. */
export const CALL_BREAKOUTS_SCHEME = "fused:call-breakouts/";

/** The call id of a call-end link, or null for any other href. */
export function callIdFromHref(href: string | null | undefined): string | null {
  if (!href || !href.startsWith(CALL_BREAKOUTS_SCHEME)) return null;
  const raw = href.slice(CALL_BREAKOUTS_SCHEME.length).split(/[?#]/)[0];
  if (!raw) return null;
  try {
    return decodeURIComponent(raw) || null;
  } catch {
    return null;
  }
}

/** The breakouts of one ended call, checked. */
export function callBreakoutsOf(data: unknown): CallBreakoutItem[] {
  const rows = data && typeof data === "object" ? (data as { breakouts?: unknown }).breakouts : null;
  if (!Array.isArray(rows)) return [];
  const out: CallBreakoutItem[] = [];
  for (const r of rows) {
    const o = r && typeof r === "object" ? (r as Record<string, unknown>) : null;
    if (!o || typeof o.session !== "string" || !o.session || typeof o.file !== "string" || !o.file) continue;
    out.push({
      session: o.session,
      file: o.file,
      ...(typeof o.question === "string" && o.question.trim() ? { question: o.question.slice(0, 240) } : {}),
    });
  }
  return out;
}

/** The call-end line's Open: every breakout of the call in one window.
 *  False when the call has none (or the list could not be read). */
export async function openCallBreakoutsFor(
  callId: string,
  opts: { handoff?: (text: string) => void } = {},
  load: (url: string) => Promise<unknown> = getJson,
): Promise<boolean> {
  let data: unknown;
  try {
    data = await load(`/api/browser/call-breakouts?call=${encodeURIComponent(callId)}`);
  } catch {
    return false;
  }
  const items = callBreakoutsOf(data);
  if (!items.length) return false;
  return !!openCallBreakout({ items, ...(opts.handoff ? { handoff: opts.handoff } : {}) });
}
