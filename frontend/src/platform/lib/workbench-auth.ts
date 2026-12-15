// FUSED SIGN-IN CHANGES, TOLD TO EVERY DOCUMENT. A sign-in line polls only the
// sign-in it started or saw in flight on its own last read, so a start,
// cancel, sign-out or completed sign-in made anywhere (the Canvases page, the
// Share dialog, another window, Settings in its own frame) has to be told to
// the lines elsewhere. `announceWorkbenchAuth` runs this document's
// subscribers at once and posts on one BroadcastChannel for every other
// document's. Subscribers only re-read; none announces from its handler.
// Without a BroadcastChannel (an old WebView) only this document is told, and
// the others catch up on their focus re-read.

const CHANNEL = "fused-render:workbench-auth";
// Which document posted: a channel delivers to every OTHER channel object,
// this document's listener included, and the subscribers here were already
// run by the announce itself.
const SELF = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let listen: BroadcastChannel | null = null;
const handlers = new Set<() => void>();

/** Tell every subscriber, here and in other documents, that a Fused sign-in
 *  started, ended or was signed out of: each re-reads its sign-in status. */
export function announceWorkbenchAuth(): void {
  for (const h of [...handlers]) h();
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

/** Run `fn` when a sign-in change is announced, by this document or another.
 *  Returns the unsubscribe. */
export function onWorkbenchAuth(fn: () => void): () => void {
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
