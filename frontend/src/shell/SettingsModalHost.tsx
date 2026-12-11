// THE SETTINGS MODAL (D1582): the Settings menu's settings pages — Skills,
// Claude Code, Integrations, Preferences — over the window, the page itself in
// a chrome-free frame (platform/lib/settings-modal has the rules and why a
// frame). Mounted once by App in the window's top shell document, beside the
// other one-dialog hosts; a workspace tab's frame climbs to it.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
  type ReactNode,
} from "react";
import Modal from "@platform/ui/modal/Modal";
import { acquireOverlay, releaseOverlay } from "@platform/lib/ui-overlay";
import { rereadPrefsNow } from "@platform/lib/prefs-reread";
import { chordOf, searchHotkey, type SearchChord } from "@platform/lib/search-key";
import {
  cancelAfterClose,
  closeSettingsModalThen,
  getSettingsInnerModal,
  getSettingsModal,
  hideSettingsModal,
  isSettingsModalClosing,
  leaveSettingsModal,
  markSettingsModalClosing,
  onSettingsFrameReady,
  requestSettingsModalClose,
  SETTINGS_OPEN_EVENT,
  settingsOpenTarget,
  takeDeferredSettingsOpen,
  signalSettingsFrameReady,
  settingsFrameKey,
  settingsFrameSrc,
  settingsPathOf,
  setSettingsInnerModal,
  showSettingsModal,
  subscribeSettingsInnerModal,
  subscribeSettingsModal,
  type SettingsModalState,
} from "@platform/lib/settings-modal";
import { CLAUDE_CODE_ICON, INTEGRATIONS_ICON, PREFERENCES_ICON, SKILLS_ICON, TEMPLATES_ICON } from "./settings-menu";

// The head names the page the frame is on now (a link inside can go from
// Claude Code to Skills), with the menu row's own icon.
const PAGES: Record<string, { label: string; icon: ReactNode }> = {
  "/preferences": { label: "Preferences", icon: PREFERENCES_ICON },
  "/skills": { label: "Skills", icon: SKILLS_ICON },
  "/claude-config": { label: "Claude Code", icon: CLAUDE_CODE_ICON },
  "/templates": { label: "Templates", icon: TEMPLATES_ICON },
};

// Integrations is a menu row of its own but a section of Preferences
// (`?tab=integrations`): on that section the head says what the row said.
const INTEGRATIONS = { label: "Integrations", icon: INTEGRATIONS_ICON };

function pageOf(url: string): { label: string; icon: ReactNode } {
  const path = settingsPathOf(url) ?? "/preferences";
  if (path === "/preferences") {
    const q = url.indexOf("?");
    const tab = q < 0 ? null : new URLSearchParams(url.slice(q + 1).split("#")[0]).get("tab");
    if (tab === "integrations") return INTEGRATIONS;
  }
  return PAGES[path] ?? PAGES["/preferences"]!;
}

/** Unmount the framed page before its frame goes: its cleanups run as a hop
 *  away would have run them. A frame mid-load or gone has nothing to run. */
function teardown(frame: HTMLIFrameElement | null): void {
  try {
    frame?.contentWindow?._fusedSettingsFrameTeardown?.();
  } catch {
    /* gone, or not ours */
  }
}

/** The framed page's own leave guard (an unsent draft) answers before the modal
 *  closes by ✕, backdrop or Escape. No guard, or a frame gone: yes. */
async function frameMayClose(frame: HTMLIFrameElement | null): Promise<boolean> {
  try {
    const ask = frame?.contentWindow?._fusedSettingsFrameConfirmLeave;
    return ask ? await ask() : true;
  } catch {
    return true;
  }
}

/** The press the frame handed out, made in this window once the modal is gone:
 *  its search and its new-tab hooks listen on the document. */
function pressInWindow(c: SearchChord): void {
  document.dispatchEvent(
    new KeyboardEvent("keydown", {
      code: c.code,
      key: c.key,
      ctrlKey: c.ctrl,
      altKey: c.alt,
      shiftKey: c.shift,
      metaKey: c.meta,
      bubbles: true,
      cancelable: true,
    }),
  );
}

/** The next close was asked by the page or a key, not by a press on the scrim:
 *  it goes through even over the page's own dialog. */
let closeAskedFromPage = false;

/** The modal went because a hop out of it went: the focus stays with the page
 *  the hop opened. Cleared by the next modal. */
let leftByHop = false;

/** How long a frame may take to paint its page before the modal says so. */
const FRAME_READY_MS = 15000;

export default function SettingsModalHost() {
  const state = useSyncExternalStore(subscribeSettingsModal, getSettingsModal, getSettingsModal);
  const frameRef = useRef<HTMLIFrameElement | null>(null);

  // What the window's frames reach through `openSettingsModal`.
  useEffect(() => {
    window._fusedSettingsModal = {
      // Another entry while one is up is a new frame: the old frame's guard
      // answers first (an unsent draft keeps the modal as it is), then its
      // page unmounts. One whose close is already under way has answered.
      open: (href) => {
        void (async () => {
          if (getSettingsModal()) {
            if (!isSettingsModalClosing() && !(await frameMayClose(frameRef.current))) return;
            teardown(frameRef.current);
          }
          leftByHop = false;
          showSettingsModal(href);
        })();
      },
      // Asked from inside the page (Escape, ⌘W): it closes even over the
      // page's own dialog, as a tab would close.
      close: () => {
        closeAskedFromPage = true;
        requestSettingsModalClose();
      },
      ready: signalSettingsFrameReady,
      forwardKey: (_kind, chord) => {
        closeAskedFromPage = true;
        closeSettingsModalThen(() => pressInWindow(chord));
      },
      prefsChanged: rereadPrefsNow,
      innerModal: setSettingsInnerModal,
      // A hop out of the modal (the frame's own guard already said yes): the
      // window makes the hop, asking ITS guard; the page goes only if it went.
      // Next turn — the call arrives from inside the frame's own handler.
      leave: (call, href) =>
        setTimeout(() => {
          void leaveSettingsModal(
            call,
            () => {
              // The page the hop opened has the focus: it stays there, not
              // back on the Settings trigger.
              leftByHop = true;
              teardown(frameRef.current);
              hideSettingsModal();
            },
            undefined,
            href,
          );
        }, 0),
    };
    // A settings page the native side hands this window (a workbench's setup
    // link): the modal, a new frame on it if one is up, so the page reads the
    // link from its URL as a tab would.
    const onNativeOpen = (e: Event) => {
      const href = settingsOpenTarget((e as CustomEvent).detail);
      if (!href) return;
      e.preventDefault();
      window._fusedSettingsModal?.open(href);
    };
    window.addEventListener(SETTINGS_OPEN_EVENT, onNativeOpen);
    // The window loaded on Preferences (App's boot rewrite): Home, with the
    // modal over it.
    const deferred = takeDeferredSettingsOpen();
    if (deferred) window._fusedSettingsModal.open(deferred);
    return () => {
      window.removeEventListener(SETTINGS_OPEN_EVENT, onNativeOpen);
      delete window._fusedSettingsModal;
      // Unmounted under an open modal (a hop out to the setup wizard swaps the
      // whole shell): the frame's page was torn down with its frame
      // (SettingsFrame), and the store must not bring the modal back.
      if (getSettingsModal()) hideSettingsModal();
    };
  }, []);

  if (!state) return null;
  return <SettingsModal state={state} frameRef={frameRef} />;
}

function SettingsModal({
  state,
  frameRef,
}: {
  state: SettingsModalState;
  frameRef: MutableRefObject<HTMLIFrameElement | null>;
}) {
  // Listing's keys and the other overlay-aware handlers stand down behind it
  // (as ShortcutsOverlay does) — before paint, so no frame sees them live.
  useLayoutEffect(() => {
    acquireOverlay();
    return () => releaseOverlay();
  }, []);
  // ⌘W / ⌘K / ⌘T WITH THE FOCUS ON THIS DOCUMENT (the ✕, the head): the same
  // as from inside the frame (settingsFrameKey) — never the tab or the menu
  // behind the modal. Window capture, ahead of the workspace's own keys.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const kind = settingsFrameKey(e, searchHotkey());
      if (!kind) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (kind === "close") {
        closeAskedFromPage = true;
        requestSettingsModalClose();
      } else {
        closeAskedFromPage = true;
        const chord = chordOf(e);
        closeSettingsModalThen(() => pressInWindow(chord));
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  // Where the frame is now: the entry picked, until the page hops.
  const [here, setHere] = useState(state.href);
  const [seenSeq, setSeenSeq] = useState(state.seq);
  if (seenSeq !== state.seq) {
    setSeenSeq(state.seq);
    setHere(state.href);
  }
  const page = pageOf(here);
  // The page's own dialog is up: the head dims under it (one layer, as the
  // page beneath does), and a press on the scrim waits for that dialog.
  const inner = useSyncExternalStore(subscribeSettingsInnerModal, getSettingsInnerModal, getSettingsInnerModal);

  return (
    <Modal
      title={page.label}
      titleLead={<span className="settings-modal-icon">{page.icon}</span>}
      // One Modal per epoch: an open that lands during this one's exit is a
      // new dialog, and this one's pending close must not take its frame.
      key={state.epoch}
      onClose={() => {
        if (getSettingsModal()?.epoch !== state.epoch) return;
        teardown(frameRef.current);
        hideSettingsModal();
      }}
      closeSignal={state.closeSignal}
      shouldRestoreFocus={() => !leftByHop}
      beforeClose={async () => {
        const fromPage = closeAskedFromPage;
        closeAskedFromPage = false;
        if (getSettingsInnerModal() && !fromPage) {
          cancelAfterClose();
          return false;
        }
        const ok = await frameMayClose(frameRef.current);
        if (ok) markSettingsModalClosing();
        else cancelAfterClose();
        return ok;
      }}
      dialogClassName={"settings-modal" + (inner ? " has-inner-modal" : "")}
      plainBody
    >
      {/* Keyed on the open: another entry picked while it is up is a new
          frame, its own loading state and all. */}
      <SettingsFrame key={state.seq} href={state.href} frameRef={frameRef} onPage={setHere} />
    </Modal>
  );
}

function SettingsFrame({
  href,
  frameRef,
  onPage,
}: {
  href: string;
  frameRef: MutableRefObject<HTMLIFrameElement | null>;
  onPage: (url: string) => void;
}) {
  // `ready`: the page has PAINTED (the frame says so, installSettingsFrame) —
  // its document loads well before the app draws, so the spinner outlasts the
  // load. `failed`: it never did, within FRAME_READY_MS (a server that stopped
  // answering): a retry rather than a spinner for good.
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [src] = useState(() => settingsFrameSrc(href));
  // However the frame goes — the modal's close, a retry, the whole shell
  // unmounting — its page unmounts first, while its document still exists
  // (a layout cleanup runs before React removes the element), so the page's
  // cleanups run as a hop away would have run them. Idempotent in the frame.
  useLayoutEffect(() => {
    const el = frameRef.current;
    return () => teardown(el);
  }, [attempt, frameRef]);
  useEffect(() => {
    setReady(false);
    setFailed(false);
    const off = onSettingsFrameReady((from) => {
      if (from === frameRef.current?.contentWindow) setReady(true);
    });
    const timer = window.setTimeout(() => setFailed(true), FRAME_READY_MS);
    return () => {
      off();
      window.clearTimeout(timer);
    };
  }, [attempt, frameRef]);
  useEffect(() => {
    if (ready) setFailed(false);
  }, [ready]);
  // The frame's own hops (Claude Code → Skills) rename the head.
  const unfollow = useRef<(() => void) | null>(null);
  useEffect(() => () => unfollow.current?.(), []);

  const onLoad = () => {
    const frame = frameRef.current;
    let win: Window | null = null;
    try {
      win = frame?.contentWindow ?? null;
      // Another origin or a dead frame throws here; nothing to follow.
      void win?.location.pathname;
    } catch {
      win = null;
    }
    if (!win) return;
    const read = () => {
      try {
        onPage(win.location.pathname + win.location.search);
      } catch {
        /* gone */
      }
    };
    read();
    unfollow.current?.();
    win.addEventListener("fused:urlchange", read);
    win.addEventListener("popstate", read);
    unfollow.current = () => {
      try {
        win.removeEventListener("fused:urlchange", read);
        win.removeEventListener("popstate", read);
      } catch {
        /* gone */
      }
    };
    // The keys go into the page it shows (Escape, its own `/`), unless the
    // reader already put them somewhere else in the dialog.
    const active = document.activeElement;
    if (frame && (active === frame || !frame.closest("[role='dialog']")?.contains(active))) {
      frame.focus();
      win.focus();
    }
  };

  return (
    <div className="settings-modal-body">
      {!ready && !failed && (
        <div className="settings-modal-loading preview-resolving" role="status" aria-label="Loading">
          <span className="mode-icon-spinner" />
        </div>
      )}
      {!ready && failed && (
        <div className="settings-modal-loading settings-modal-failed" role="alert">
          <p>This page did not load.</p>
          <button type="button" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        </div>
      )}
      <iframe
        key={attempt}
        ref={frameRef}
        // Set with `src`, before the frame loads: the page reads it at boot
        // (settings-modal IS_SETTINGS_FRAME).
        data-settings-modal="1"
        src={src}
        title={pageOf(href).label}
        className={"settings-modal-frame" + (ready ? " is-ready" : "")}
        onLoad={onLoad}
      />
    </div>
  );
}
