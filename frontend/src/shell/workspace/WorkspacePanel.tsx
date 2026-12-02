// THE WORKSPACE'S RIGHT PANEL (SPEC §56 WS-16…WS-19): between the tabs and
// the rail, ONE view at a time — a chat (or a folder's Claude home), a file
// in a mode — chosen by the rail and named by the host URL's `_right`
// (WorkspaceHost owns that; this draws it). It "will only open Claude chats"
// (owner, 2026-12-01): the Tasks and the Bots page are tabs on the left
// (WS-49, WS-50), and the chats the Tasks page opens are this panel's.
//
// ITS LEFT EDGE IS A SEAM, the explorer pane's own (`.preview-side-divider`):
// a drag resizes it; let go more than CLOSE_UNDER past the floor, it closes
// and the stored width goes back to the floor (useAppPageClaudePane's gesture).
// The width is the viewer's (panel-width.ts), clamped by CSS against the row:
// the tabs keep 320px and the rail its own.
//
// CLOSED, IT DRAWS NOTHING: it keeps no view of its own alive (the kept
// Bots view went with Bots, WS-50). The chat view remounts by its key.
//
// NO OPEN/CLOSE SLIDE: a width animation reflows every tab frame on every
// frame of it (stage 2's brief: never), and a transform slide would need the
// tabs to stop at the panel's final edge from the first frame — not cheap.
import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { getPanelWidth, PANEL_MIN_W, setPanelWidth, usePanelWidth } from "./panel-width";
import { chatMount, type PanelParamsHost } from "./panel-params";
import { panelLayout, rightSession, type RightView } from "./workspace-lib";
import { ChatView } from "./panel/ChatView";
import { ModeView } from "./panel/FrameViews";
import type { AnnPage } from "@apps/claude";

/** How far under the floor a drag shuts the panel (the canvas page's number). */
const CLOSE_UNDER = 60;
/** The tabs' floor (apps/explorer side-width CONTENT_MIN_W). */
const LEFT_MIN_W = 320;

/** A staged ask for the chat mount made at `epoch` on `file` (WS-36). */
export interface PanelAsk {
  file: string;
  prompt: string;
  epoch: number;
}

export interface WorkspacePanelProps {
  /** Null: closed (nothing drawn). */
  view: RightView | null;
  /** Bumped by the host when the chat's query changed from outside. */
  chatEpoch: number;
  ask: PanelAsk | null;
  chatHost: PanelParamsHost;
  chatEvents: EventTarget;
  /** The hide button: closed, the width kept. */
  onHide: () => void;
  /** A drag past the floor: close — true once it closed (a chat's leave
   *  guard may say no). */
  onDragClose: () => Promise<boolean>;
  /** A link or door pressed in a view (classify, then left or right). */
  onNavigate: (url: string) => void;
  /** The active tab's page, for the chat's Screenshot / Comment / Annotate
   *  (SPEC §56 WS-51): its marked content frame and a description of it.
   *  Stable getters reading the host's live tabs. */
  annotateTarget: () => HTMLIFrameElement | null;
  annotatePage: () => AnnPage | null;
  /** The tab strip's page-tools slot (null until it mounts), and a string
   *  that changes whenever the active tab or its page does (WS-51). */
  pageToolsSlot: HTMLElement | null;
  pageSignal: string;
  /** A chip of another page's note was pressed: show that page (SPEC §56
   *  WS-51). */
  onShowPage: (page: { key: string; url: string | null }) => void;
  /** The chat's unsent notes per page key, when they change; `{}` on unmount. */
  onPageNotes: (counts: Record<string, number>) => void;
}

export function WorkspacePanel(p: WorkspacePanelProps) {
  const width = usePanelWidth();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const v = p.view;
  const drawn = v !== null;

  // BESIDE THE TABS OR OVER THEM (workspace-lib `panelLayout`): the row and
  // the rail measured, never the frames, so a drag reflows nothing extra.
  const [layout, setLayout] = useState<{ overlay: boolean; width: number; right: number }>({ overlay: false, width: PANEL_MIN_W, right: 0 });
  useLayoutEffect(() => {
    const row = boxRef.current?.parentElement;
    if (!drawn || !row) return;
    const rail = row.querySelector<HTMLElement>(":scope > .claude-rail");
    const measure = () => {
      const railW = rail ? rail.getBoundingClientRect().width : 0;
      const next = { ...panelLayout(row.clientWidth, railW, LEFT_MIN_W, PANEL_MIN_W), right: railW };
      setLayout((was) => (was.overlay === next.overlay && was.width === next.width && was.right === next.right ? was : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(row);
    if (rail) ro.observe(rail);
    return () => ro.disconnect();
  }, [drawn]);
  const overlay = layout.overlay;

  const onSeamDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const seam = e.currentTarget;
    try {
      seam.setPointerCapture(e.pointerId);
    } catch {
      /* no capture; the listeners still see the gesture */
    }
    setDragging(true);
    // What a cancelled drag-close puts back.
    const startW = getPanelWidth();
    let last: number | null = null;
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      const box = boxRef.current;
      const row = box?.parentElement;
      if (!box || !row) return;
      const right = box.getBoundingClientRect().right;
      const implied = right - ev.clientX;
      // The room the row leaves it: everything but the tabs' floor and what
      // stands right of the panel (the rail).
      const rowBox = row.getBoundingClientRect();
      const room = right - rowBox.left - LEFT_MIN_W;
      last = Math.max(PANEL_MIN_W, Math.min(implied, Math.max(PANEL_MIN_W, room)));
      // Past the floor the panel can actually have: CSS holds it under
      // PANEL_MIN_W when the row is short, and a widening drag there is not
      // a close.
      const floor = Math.min(PANEL_MIN_W, Math.max(0, room));
      if (implied < floor - CLOSE_UNDER) last = -1;
      else setPanelWidth(last);
    };
    const end = () => {
      setDragging(false);
      seam.removeEventListener("pointermove", onMove);
      seam.removeEventListener("pointerup", end);
      seam.removeEventListener("pointercancel", end);
      try {
        seam.releasePointerCapture(e.pointerId);
      } catch {
        /* never captured */
      }
      if (last === -1) {
        // Dragged shut: the next opening is at the floor — once it shut. A
        // chat's leave guard saying no keeps the panel AND its width as they
        // were before the drag.
        void p.onDragClose().then((closed) => {
          if (closed) setPanelWidth(PANEL_MIN_W, true);
          else setPanelWidth(startW);
        });
      } else if (last !== null) setPanelWidth(last, true);
    };
    seam.addEventListener("pointermove", onMove);
    seam.addEventListener("pointerup", end);
    seam.addEventListener("pointercancel", end);
  };

  if (!v) return null;
  let body: ReactNode = null;
  if (v.kind === "chat") {
    body = (
      <ChatView
        // A new mount for another file, or a query changed from outside.
        key={chatMount(v.file, p.chatEpoch)}
        mount={chatMount(v.file, p.chatEpoch)}
        file={v.file}
        sessionId={rightSession(v)}
        queued={new URLSearchParams(v.query).get("queued") || null}
        initialAsk={p.ask && p.ask.epoch === p.chatEpoch && p.ask.file === v.file ? p.ask.prompt : null}
        host={p.chatHost}
        events={p.chatEvents}
        onHide={p.onHide}
        onNavigate={p.onNavigate}
        annotateTarget={p.annotateTarget}
        annotatePage={p.annotatePage}
        pageToolsSlot={p.pageToolsSlot}
        pageSignal={p.pageSignal}
        onShowPage={p.onShowPage}
        onPageNotes={p.onPageNotes}
      />
    );
  } else if (v.kind === "mode") {
    body = <ModeView mode={v.mode} file={v.file} rev={v.rev ?? null} onHide={p.onHide} />;
  }

  return (
    <div
      ref={boxRef}
      className={"ws-panel" + (dragging ? " is-dragging" : "") + (overlay ? " is-overlay" : "")}
      style={overlay ? { width: layout.width, right: layout.right } : { width }}
      data-ws-view={v.kind}
      aria-label="Side panel"
      role="complementary"
    >
      {/* Over the tabs it does not resize (it stands at its floor). */}
      {!overlay && <div
        className={"preview-side-divider" + (dragging ? " dragging" : "")}
        role="separator"
        aria-orientation="vertical"
        aria-label="Drag to resize the panel"
        title="Drag to resize"
        onPointerDown={onSeamDown}
      />}
      <div className="ws-panel-col">{body}</div>
    </div>
  );
}
