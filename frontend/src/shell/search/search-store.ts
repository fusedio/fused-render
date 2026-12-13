// Is the in-app search up (SPEC §57)? One per document that draws it — the workspace host (WorkspaceHost mounts it
// over the whole window) — so its doors (the sidebar's Search row, the + menu's
// Search row, the shortcut) open it without a prop chain. It also keeps what had the keyboard when it opened: a
// close with nothing picked hands it back there.
import { useSyncExternalStore } from "react";

let open = false;
let returnTo: Element | null = null;
let closedBy: "pick" | "dismiss" = "dismiss";
// What the opening starts with in its field (the + menu's Search field hands over what was typed or pasted there,
// D1636). Read once by the panel.
let seed = "";
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function isSearchOpen(): boolean {
  return open;
}

/** Open it, noting what has the keyboard: `from` when the key was pressed in another document (a tab's frame, an
 *  app page nested in it — noted there, before this document takes the focus), else what has it here now. */
export function openSearch(from?: Element | null, seedText?: string): void {
  if (open) return;
  seed = seedText ?? "";
  returnTo = from ?? (typeof document !== "undefined" ? document.activeElement : null);
  closedBy = "dismiss";
  open = true;
  emit();
}

/** Close it: `pick` when a row was opened (the keyboard follows the pick), else a dismissal (it goes back). */
export function closeSearch(how: "pick" | "dismiss" = "dismiss"): void {
  if (!open) return;
  closedBy = how;
  open = false;
  emit();
}

/** The text this opening starts with (read once: a second read answers ""). */
export function takeSearchSeed(): string {
  const text = seed;
  seed = "";
  return text;
}

/** Did the last close come from a pick? */
export function lastCloseWasPick(): boolean {
  return closedBy === "pick";
}

/** What had the keyboard when it opened (read once: a second read answers null). */
export function takeSearchReturn(): Element | null {
  const el = returnTo;
  returnTo = null;
  return el;
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function toggleSearch(): void {
  if (open) closeSearch();
  else openSearch();
}

export function useSearchOpen(): boolean {
  return useSyncExternalStore(subscribe, isSearchOpen, () => false);
}

/** The frames to go down, outermost first, to reach `el` from `top` (the document drawing the search): each
 *  document's frame element in its parent, up to `top`. Null when `el` is not in a frame of `top` any more (its
 *  page navigated or closed, or a frame between is hidden) — the caller then falls back. Duck-typed: the elements
 *  belong to other realms. */
export function frameChain(el: Element, top: Document): Element[] | null {
  const chain: Element[] = [];
  let doc: Document | null = el.ownerDocument;
  for (let depth = 0; doc && doc !== top; depth++) {
    if (depth > 16) return null;
    let frame: Element | null = null;
    try {
      frame = (doc.defaultView?.frameElement as Element | null | undefined) ?? null;
    } catch {
      return null;
    }
    if (!frame || !frame.isConnected || frameHidden(frame)) return null;
    chain.unshift(frame);
    doc = frame.ownerDocument;
  }
  return doc === top ? chain : null;
}

/** Is this frame element off screen — a hidden tab (`display: none` on it) or one with no rendered box? A hidden
 *  frame cannot take the keyboard back; the caller falls back to the tab on screen. */
export function frameHidden(el: Element): boolean {
  if ((el as HTMLElement).style?.display === "none") return true;
  try {
    return typeof el.getClientRects === "function" && el.getClientRects().length === 0;
  } catch {
    return false;
  }
}
