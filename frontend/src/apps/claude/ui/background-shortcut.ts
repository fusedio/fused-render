// Ctrl+B, "send the running Bash / subagent call to the background". The key is
// owned by the chat while the run is backgroundable, not by any one row, so it
// works whether or not a working line is drawn.
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/** The chat the user last clicked or focused, and the chats that
 *  currently claim Ctrl+B — together they pick the target of a loose keypress. */
let lastChatRoot: Element | null = null;
const claimants = new Set<Element>();
let trackerInstalled = false;
function installChatRootTracker() {
  if (trackerInstalled) return;
  trackerInstalled = true;
  const note = (ev: Event) => {
    lastChatRoot = (ev.target as Element | null)?.closest?.(".chat-root") ?? lastChatRoot;
  };
  document.addEventListener("pointerdown", note, true);
  document.addEventListener("focusin", note, true);
}
/** Test-only: forget the recorded interaction and every claimant. */
export function __resetBackgroundKeyState() {
  lastChatRoot = null;
  claimants.clear();
}

/** Claim Ctrl+B for the chat that contains `rootRef` while `enabled`. A key
 *  aimed inside this chat is ours; a loose one (body/html/null) goes to the chat
 *  last clicked or focused, or to the only chat that could take it. */
export function useBackgroundShortcut(rootRef: RefObject<Element | null>, enabled: boolean, onBackground?: () => void) {
  const bgRef = useRef(onBackground);
  useLayoutEffect(() => {
    bgRef.current = onBackground;
  }, [onBackground]);
  useEffect(() => {
    if (!enabled) return;
    installChatRootTracker();
    const root = rootRef.current?.closest(".chat-root") ?? null;
    if (root) claimants.add(root);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key.toLowerCase() !== "b" || !ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey || ev.defaultPrevented) return;
      const t = ev.target as Node | null;
      const loose = !t || t === document.body || t === document.documentElement;
      if (!loose) {
        if (!root || !root.contains(t)) return;
      } else {
        const last = lastChatRoot && lastChatRoot.isConnected ? lastChatRoot : null;
        const mine = !!root && root === last;
        const sole = !(last && claimants.has(last)) && claimants.size === 1;
        if (!mine && !sole) return;
      }
      ev.preventDefault();
      bgRef.current?.();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (root) claimants.delete(root);
    };
  }, [enabled, rootRef]);
}
