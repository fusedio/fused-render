// IS THE READER HERE? — the one rule for "may this be marked read now".
//
// A chat that is open is not a chat that is being read: the app can sit behind
// another window with a chat pinned open in it for an hour. Until D1631 each
// read path asked its own question (a task: "is the document visible", a bot:
// "is the page or its tab hidden", the chat's own NEW mark: "is the document
// hidden"), none asked whether the window was in front, and so the dot on a
// task and the mark inside its chat could disagree.
//
// The rule (Akshil, 2026-12-13: "you have to focus on the page to mark it as
// read, even if we have it [open]"; the way Grok Bot does it: unread clears
// when you open the chat with the app in front):
//
//   the reader is here  =  this window is visible
//                          AND the app's window has the focus (whichever
//                              frame of it holds the caret)
//                          AND this document's workspace tab is the shown one.
//
// Every read path asks this module: task-open-read (tasks), chatSeen's writer
// in the Transcript (the chat's NEW mark), and the bots store (seen_seq).
import { useSyncExternalStore } from "react";
import { isPageHidden, TAB_VISIBILITY_EVENT } from "./pause-while-hidden";

/** The document whose `hasFocus()` speaks for the whole app window: the top
 *  one where it is ours to read. A frame's own `hasFocus()` is true only
 *  while the focus is inside that frame, which is not the question. */
function appDocument(): Document | null {
  if (typeof document === "undefined") return null;
  try {
    const top = window.top;
    if (top && top.document) return top.document;
  } catch {
    /* a cross-origin ancestor: our own document is the best we can ask */
  }
  return document;
}

/** Does the app's window have the focus? A document without `hasFocus` (a
 *  test shim) counts as focused: no evidence the reader is away. */
export function appFocused(): boolean {
  const doc = appDocument();
  if (!doc) return true;
  try {
    return typeof doc.hasFocus === "function" ? doc.hasFocus() : true;
  } catch {
    return true;
  }
}

/** The rule above. */
export function readerHere(): boolean {
  if (typeof document === "undefined") return true;
  return !isPageHidden() && appFocused();
}

const listeners = new Set<() => void>();
let last = true;
let timer: ReturnType<typeof setInterval> | null = null;
let unhook: (() => void) | null = null;

function check(): void {
  const now = readerHere();
  if (now === last) return;
  last = now;
  for (const l of [...listeners]) l();
}

/** Focus leaving the window is heard as `blur` on whichever frame held it,
 *  which may be neither this window nor the top one, so the events are a fast
 *  path and a slow tick is the floor. Runs only while someone listens. */
const TICK_MS = 1000;

function hook(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  last = readerHere();
  const wins: Window[] = [window];
  try {
    if (window.top && window.top !== window && window.top.document) wins.push(window.top);
  } catch {
    /* cross-origin top: our own window's events only */
  }
  for (const w of wins) {
    w.addEventListener("focus", check);
    w.addEventListener("blur", check);
    w.addEventListener(TAB_VISIBILITY_EVENT, check);
  }
  document.addEventListener("visibilitychange", check);
  timer = setInterval(check, TICK_MS);
  unhook = () => {
    for (const w of wins) {
      try {
        w.removeEventListener("focus", check);
        w.removeEventListener("blur", check);
        w.removeEventListener(TAB_VISIBILITY_EVENT, check);
      } catch {
        /* the top window went away with its listeners */
      }
    }
    document.removeEventListener("visibilitychange", check);
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
}

/** Something else a read waits on just changed (a hover preview of a chat was
 *  pressed open): the listeners ask their question again. */
export function readerMoved(): void {
  for (const l of [...listeners]) l();
}

/** Hear the reader arriving or leaving. Returns the unsubscribe. */
export function subscribeReaderHere(fn: () => void): () => void {
  if (listeners.size === 0) hook();
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) {
      unhook?.();
      unhook = null;
    }
  };
}

/** `readerHere()` as state: a window coming back to the front re-runs the
 *  effect that marks what arrived while the reader was away. */
export function useReaderHere(): boolean {
  return useSyncExternalStore(subscribeReaderHere, readerHere, () => true);
}
