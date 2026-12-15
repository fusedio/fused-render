// FUSED SIGN-IN CHANGED IN ANOTHER DOCUMENT. A sign-in line polls only the
// sign-in it started or saw in flight on its own last read, so one started
// or finished in another document (the Canvases page, the Share dialog,
// another window, Settings in its own frame) left this document's lines on
// "Not signed in" until a reload. Every start, cancel, sign-out and completed
// sign-in posts on one BroadcastChannel; every other document re-reads.
// A document never hears its own posts: its own lines are told in place.
// No BroadcastChannel (an old WebView) and the focus re-read is all there is.

const CHANNEL = "fused-render:workbench-auth";
// Which document posted: a channel delivers to every OTHER channel object,
// this document's listener included.
const SELF = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let listen: BroadcastChannel | null = null;
const handlers = new Set<() => void>();

/** Tell every other document that a Fused sign-in started, ended or was
 *  signed out of: each re-reads its sign-in status. */
export function announceWorkbenchAuth(): void {
  if (typeof BroadcastChannel !== "function") return;
  try {
    // A throwaway channel: the post is queued for every other channel at
    // once, so closing straight after loses nothing.
    const ch = new BroadcastChannel(CHANNEL);
    ch.postMessage({ from: SELF });
    ch.close();
  } catch {
    // Refused: the other documents catch up on their focus re-read.
  }
}

/** Run `fn` when another document announces a sign-in change. Returns the
 *  unsubscribe. */
export function onWorkbenchAuthElsewhere(fn: () => void): () => void {
  handlers.add(fn);
  if (!listen && typeof BroadcastChannel === "function") {
    try {
      listen = new BroadcastChannel(CHANNEL);
    } catch {
      // Refused (a sandboxed frame): a later subscriber tries again.
      return () => {
        handlers.delete(fn);
      };
    }
    // Never the thing that keeps a (bun) process alive.
    (listen as unknown as { unref?: () => void }).unref?.();
    listen.onmessage = (ev: MessageEvent) => {
      if ((ev.data as { from?: string } | null)?.from === SELF) return;
      for (const h of handlers) h();
    };
  }
  return () => {
    handlers.delete(fn);
  };
}
