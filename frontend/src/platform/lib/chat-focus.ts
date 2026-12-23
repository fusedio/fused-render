// BARE "/" FOCUSES THE CLAUDE CHAT — the shell-wide half of the shortcut.
//
// Platform may not import apps, so the two halves meet here: every mounted
// chat registers a "focus my composer" callback (ClaudeChat's ChatBody). App
// owns the one keydown listener (`handleSlashKey`).
//
// Order: focus a chat already on screen; else, in a workspace tab, the
// window's panel chat; else leave the key alone so the browser's quick-find
// still gets it.
import { isOverlayOpen } from "@platform/lib/ui-overlay";
import { WS_ROLE } from "@platform/lib/router";
import { workspaceHost } from "@platform/lib/workspace-bridge";
import type { WebTabStart } from "@platform/lib/web-chat";
import { anyModalOpen } from "@platform/ui/modal/esc-stack";

type Focus = () => boolean;

// Insertion order = mount order; newest wins.
const composers = new Set<Focus>();

/** A mounted chat registers its composer. `focus` focuses the textarea and
 *  returns true, or returns false when the box is not on screen. */
export function registerChatComposer(focus: Focus): () => void {
  composers.add(focus);
  return () => {
    composers.delete(focus);
  };
}

/** Focus the newest chat composer that is on screen. */
export function focusAnyChatComposer(): boolean {
  for (const focus of [...composers].reverse()) {
    if (focus()) return true;
  }
  return false;
}

/** Typing targets keep their "/" — a path in the search box, the chat itself. */
export function isEditableTarget(el: Element | null | undefined): boolean {
  if (!el) return false;
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return !!(el as HTMLElement).isContentEditable;
}

/**
 * THE READER IS TYPING SOMEWHERE ELSE: a box, a frame or a dialog other than
 * `own` holds the keyboard. A focus that no press in `own` asked for (a
 * background run ending, a chat entering its conversation, words handed back)
 * must not take it — the keystrokes would land in the wrong composer.
 */
export function focusIsElsewhere(own: Element | null | undefined): boolean {
  const doc = own?.ownerDocument ?? (typeof document === "undefined" ? undefined : document);
  const active = doc?.activeElement;
  if (!active || active === doc.body || active === doc.documentElement) return false;
  if (own?.contains(active)) return false;
  if (isEditableTarget(active) || (active.tagName ?? "").toUpperCase() === "IFRAME") return true;
  // A dialog that is not `own`'s holds the keyboard (a confirm, another card).
  // Not "any modal on the page": a pinned card being open elsewhere must not
  // cost this chat a caret a press here asked for.
  const dialog = (active as { closest?: (s: string) => Element | null }).closest?.('[role="dialog"]');
  return !!dialog && !(own && dialog.contains(own));
}

/** The shell's bare-"/" handler. True when it took the key. */
export function handleSlashKey(e: KeyboardEvent): boolean {
  if (e.key !== "/") return false;
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  if (e.isComposing || e.defaultPrevented) return false;
  if (isEditableTarget(document.activeElement)) return false;
  if (isOverlayOpen() || anyModalOpen()) return false;
  // In a workspace tab the chat lives in the host's right panel (SPEC §56).
  if (focusAnyChatComposer() || (WS_ROLE !== null && !!workspaceHost()?.focusPanelChat?.())) {
    e.preventDefault();
    return true;
  }
  return false;
}

/** Test-only: drop every registration. */
export function resetChatFocusForTests(): void {
  composers.clear();
}

/** WORDS INTO A REACT-OWNED BOX (D1689: "+ New Task" carries the reader's
 *  words to the new chat): the native value setter, then the `input` event
 *  React's `onChange` answers — so the composer's own state, autosave and
 *  draft see them as typed. Appends after a blank line to words already
 *  there. Returns false when there is no box to write. */
export function writeBoxText(box: Element | null | undefined, text: string, mode: "append" | "replace"): boolean {
  if (!(box instanceof HTMLTextAreaElement) || !box.isConnected) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (!setter) return false;
  const next = mode === "replace" || !box.value.trim() ? text : `${box.value.replace(/\s+$/, "")}\n\n${text}`;
  setter.call(box, next);
  box.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

/** THE ACTIVE TAB'S NEW TASK, as the panel's chat offers it (D1689): the
 *  tab's place by name (null on a page with none of its own), and the press
 *  that opens the new chat there — `carry` the words to put in its box,
 *  `landed` called once they are in it. */
export interface NewTaskHere {
  word: string | null;
  /** True when `word` names the default folder the task falls back to, not the tab's own place. */
  fallback?: boolean;
  /** What a new task there works on — the selected node's file, the open
   *  file, the folder — or null on a page with no place of its own. */
  target: string | null;
  open: (carry?: string, landed?: () => void) => void;
  /** THE ACTIVE TAB IS A WEB TAB (D1742, BT-16): its profile and site, read
   *  at send time — a chat started there on its profile folder is a web chat
   *  (the first message names the profile, the tab is attached). Null on any
   *  other tab, or while profiles are off. */
  webTab?: () => WebTabStart | null;
  /** The active tab is a browser profile's History page: a new chat on
   *  `target` is an ordinary chat in the profile, and its home shows no path. */
  history?: boolean;
}
