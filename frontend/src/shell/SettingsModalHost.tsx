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
import {
  getSettingsModal,
  hideSettingsModal,
  leaveSettingsModal,
  requestSettingsModalClose,
  settingsFrameSrc,
  settingsPathOf,
  showSettingsModal,
  subscribeSettingsModal,
  type SettingsModalState,
} from "@platform/lib/settings-modal";
import { CLAUDE_CODE_ICON, PREFERENCES_ICON, SKILLS_ICON } from "./settings-menu";

// The head names the page the frame is on now (a link inside can go from
// Claude Code to Skills), with the menu row's own icon.
const PAGES: Record<string, { label: string; icon: ReactNode }> = {
  "/preferences": { label: "Preferences", icon: PREFERENCES_ICON },
  "/skills": { label: "Skills", icon: SKILLS_ICON },
  "/claude-config": { label: "Claude Code", icon: CLAUDE_CODE_ICON },
};

function pageOf(url: string): { label: string; icon: ReactNode } {
  return PAGES[settingsPathOf(url) ?? "/preferences"] ?? PAGES["/preferences"]!;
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

export default function SettingsModalHost() {
  const state = useSyncExternalStore(subscribeSettingsModal, getSettingsModal, getSettingsModal);
  const frameRef = useRef<HTMLIFrameElement | null>(null);

  // What the window's frames reach through `openSettingsModal`.
  useEffect(() => {
    window._fusedSettingsModal = {
      open: showSettingsModal,
      close: requestSettingsModalClose,
      // A hop out of the modal (the frame's own guard already said yes): the
      // window makes the hop, asking ITS guard; the page goes only if it went.
      // Next turn — the call arrives from inside the frame's own handler.
      leave: (call) =>
        setTimeout(() => {
          void leaveSettingsModal(call, () => {
            teardown(frameRef.current);
            hideSettingsModal();
          });
        }, 0),
    };
    return () => {
      delete window._fusedSettingsModal;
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
  // Where the frame is now: the entry picked, until the page hops.
  const [here, setHere] = useState(state.href);
  const [seenSeq, setSeenSeq] = useState(state.seq);
  if (seenSeq !== state.seq) {
    setSeenSeq(state.seq);
    setHere(state.href);
  }
  const page = pageOf(here);

  return (
    <Modal
      title={page.label}
      titleLead={<span className="settings-modal-icon">{page.icon}</span>}
      onClose={() => {
        teardown(frameRef.current);
        hideSettingsModal();
      }}
      closeSignal={state.closeSignal}
      beforeClose={() => frameMayClose(frameRef.current)}
      dialogClassName="settings-modal"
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
  const [ready, setReady] = useState(false);
  const [src] = useState(() => settingsFrameSrc(href));
  // The frame's own hops (Claude Code → Skills) rename the head.
  const unfollow = useRef<(() => void) | null>(null);
  useEffect(() => () => unfollow.current?.(), []);

  const onLoad = () => {
    setReady(true);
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
      {!ready && (
        <div className="settings-modal-loading preview-resolving" role="status" aria-label="Loading">
          <span className="mode-icon-spinner" />
        </div>
      )}
      <iframe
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
