// THE WORKSPACE'S RIGHT PANEL (SPEC §56 WS-16…WS-19): between the tabs and
// the rail, ONE view at a time — a chat (or a folder's Claude home), a file
// in a mode — chosen by the rail and named by the host URL's `_right`
// (WorkspaceHost owns that; this draws it). It "will only open Claude chats"
// (owner, 2026-12-01): the Tasks and the Bots page are tabs on the left
// (WS-49, WS-50), and the chats the Tasks page opens are this panel's.
//
// ITS LEFT EDGE IS A SEAM: a drag resizes it; let go more than CLOSE_UNDER
// past the floor, it closes and the stored width goes back to the floor.
// The width is the viewer's (panel-width.ts), clamped by CSS against the row:
// the tabs keep 320px and the rail its own.
//
// TASKS AND BOTS ARE KEPT (SPEC §56 WS-32): each mounts the first time it shows
// and stays, hidden and inert, while another view shows or the panel is
// closed — the rail's Tasks card and the Bots page keep their state across
// hops on main the same way. Hidden by `visibility`, never `display:none`, so
// the list keeps its scroll; never re-parented, so the Bots frame never
// reloads. A hidden Tasks view is handed no peek: leaving it drops its chat
// (the Tasks card's "a window change resets the selection").
//
// AND SO ARE ITS LAST CHATS (Akshil, 2026-11-30: "let's do the same kind of
// caching for the expanded sidebar so it is fast when switching"): the host's
// seats (panel-chats.ts, window A's PEEK_KEEP of them), each a ChatView in a
// kept seat of its own — the one shown, the rest hidden and inert — drawn in
// the order they were made, so the shown one changing moves nothing.
//
// ITS CHAT'S HEAD DRAGS OUT (owner, 2026-12-07: "drag the sidebar header to
// get into a pinned floating window, remember size"; panel-detach.ts): a
// press on an empty part of the shown chat's head that travels past the
// rail cards' threshold closes the panel, and the chat floats on as a pinned
// window A card under the pointer.
//
// NO OPEN/CLOSE SLIDE: a width animation reflows every tab frame on every
// frame of it (stage 2's brief: never), and a transform slide would need the
// tabs to stop at the panel's final edge from the first frame — not cheap.
import type { NewTaskHere } from "@platform/lib/chat-focus";
import { memo, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { getPanelWidth, PANEL_MIN_W, setPanelWidth, usePanelWidth } from "./panel-width";
import type { PanelParamsHost } from "./panel-params";
import { drawOrder, type ChatSeats } from "./panel-chats";
import { panelLayout, type RightView } from "./workspace-lib";
import { ChatView } from "./panel/ChatView";
import { ModeView } from "./panel/FrameViews";
import type { AnnPage } from "@apps/claude";
import { onDragLost } from "@platform/lib/dragEnd";
import { WS_SEAM_DRAG_CLASS } from "@platform/lib/workspace-bridge";
import { usePanelDetach } from "./panel-detach";
import { detachTaskKey, PANEL_HEAD_SELECTOR } from "./panel-detach-lib";
import { DRAG_TO_PIN_HINT, MOVE_CONTROL_SELECTOR } from "@shell/claude-rail/rail-move-lib";
import { useTasksPulseRows } from "@shell/tasksPulse";
import { useTasksLeft } from "@platform/lib/tasks-left-flag";

/** How far under the floor a drag shuts the panel. */
const CLOSE_UNDER = 60;
/** The tabs' floor. */
const LEFT_MIN_W = 320;

/** A staged ask for the chat mount `mount`, made for it on `file` (WS-36). */
export interface PanelAsk {
  file: string;
  prompt: string;
  mount: string;
}

export interface WorkspacePanelProps {
  /** Null: closed (the kept chats stay mounted, hidden). */
  view: RightView | null;
  /** The chat mounts the host keeps, and the one it shows (panel-chats.ts). */
  chats: ChatSeats;
  ask: PanelAsk | null;
  chatHost: PanelParamsHost;
  chatEvents: EventTarget;
  /** The hide button: closed, the width kept. */
  onHide: () => void;
  /** A drag past the floor: close — true once it closed (a chat's leave
   *  guard may say no). */
  onDragClose: () => Promise<boolean>;
  /** The chat's head dragged out (panel-detach.ts): null closes the panel
   *  (true once it closed — a chat's leave guard may say no), a view opens
   *  it again (an Escape mid-drag). Neither adds a history entry. */
  onDetachView: (view: RightView | null) => Promise<boolean>;
  /** A link or door pressed in a view (classify, then left or right). */
  onNavigate: (url: string) => void;
  /** The active tab's page, for the chat's Screenshot / Comment / Annotate
   *  (SPEC §56 WS-55): its marked content frame and a description of it.
   *  Stable getters reading the host's live tabs. */
  annotateTarget: () => HTMLIFrameElement | null;
  annotatePage: () => AnnPage | null;
  /** A string that changes whenever the active tab or its page does, so the
   *  chat looks at the page at once (WS-55; its own polls are the net). */
  pageSignal: string;
  /** The row above the active tab's frame, for the shown chat's mode bar on
   *  a page with nothing to mark (WS-55). */
  pageBarHost: HTMLElement | null;
  /** A chip of another page's note was pressed: show that page (SPEC §56
   *  WS-55). */
  onShowPage: (page: { key: string; url: string | null }) => void;
  /** A chat mount's unsent notes per page key, when they change, shown or
   *  hidden; `{}` on unmount (workspace-lib `reportSeatNotes`). */
  onPageNotes: (mount: string, counts: Record<string, number>) => void;
  /** The active tab's place (claude-rail-lib `placeRoot` of the rail's
   *  place), or null: a chat head's tag naming it reads as the rail windows'
   *  does (ChatView `pageRoot`; owner, 2026-12-04). */
  pageRoot: string | null;
  /** The active tab's place by name and the new chat there (ChatView
   *  `newTaskHere`). Stable while the name stands (the panel is memoed).
   *  Null on the Tasks page: its chats are no other place's (D1704). */
  newTaskHere: NewTaskHere | null;
  /** The active tab is the Tasks page: a chat's head has no Back (D1711). */
  noBack: boolean;
  /** A tab of this window Claude listens to (D1764 / SPEC BT-26): the
   *  panel's top row says so, with Stop, while its switch is on. */
  listening: { site: string; starting: boolean } | null;
  onStopListening: () => void;
}

/** A kept chat's seat: shown, or hidden in place and inert. */
function Keep({ shown, children }: { shown: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  // React 18 has no `inert` prop.
  useLayoutEffect(() => {
    ref.current?.toggleAttribute("inert", !shown);
  }, [shown]);
  return (
    <div ref={ref} className={"ws-panel-keep" + (shown ? "" : " is-hidden")} aria-hidden={shown ? undefined : true}>
      {children}
    </div>
  );
}

// MEMO (2026-12-03): the host re-renders for many things that are not the
// panel's (a tab's title, a place a page published, the + menu) and every
// prop here is stable across those (WorkspaceHost `panelDoors`).
export const WorkspacePanel = memo(function WorkspacePanel(p: WorkspacePanelProps) {
  const width = usePanelWidth();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const v = p.view;
  // Closed, it is in the DOM only while it holds a kept chat (header).
  const closed = v === null;
  const drawn = !closed || p.chats.seats.length > 0;
  useLayoutEffect(() => {
    boxRef.current?.toggleAttribute("inert", closed);
  }, [closed, drawn]);

  // BESIDE THE TABS OR OVER THEM (workspace-lib `panelLayout`): the row and
  // the rail measured, never the frames, so a drag reflows nothing extra.
  const [layout, setLayout] = useState<{ overlay: boolean; width: number; right: number }>({ overlay: false, width: PANEL_MIN_W, right: 0 });
  const tasksLeft = useTasksLeft();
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
    // `tasksLeft`: the rail leaves the row (or comes back) when the
    // preference flips, so the rail measured is looked up again.
  }, [drawn, tasksLeft]);
  const overlay = layout.overlay;

  // A DRAG WHOSE SEAM WENT AWAY (the panel closed or went over the tabs under
  // the pointer, or this unmounted): ended here, so the row never keeps its
  // frames inert (`is-seam-drag`).
  const dragStop = useRef<(() => void) | null>(null);
  const seamRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (dragStop.current && !seamRef.current) {
      dragStop.current();
      setDragging(false);
    }
  });
  useLayoutEffect(() => () => dragStop.current?.(), []);
  // …AND A DRAG WHOSE RAIL LEFT THE ROW under the hand (the "Tasks on the
  // left" switch, flipped in another window): the panel's right edge — what
  // the gesture read at its press — moved by the rail's width without the row
  // changing size, so it is over (CodeRabbit, #2856).
  useLayoutEffect(() => {
    if (!dragStop.current) return;
    dragStop.current();
    setDragging(false);
  }, [tasksLeft]);

  // THE HEAD'S DRAG-OUT (header): the shown chat, read at the press.
  const live = useRef(p);
  live.current = p;
  const onHeadDown = usePanelDetach({
    box: boxRef,
    chat: () => {
      const { view, chats } = live.current;
      if (view?.kind !== "chat") return null;
      const seat = chats.seats.find((s) => s.id === chats.shown);
      if (!seat) return null;
      const q = new URLSearchParams(seat.query);
      return { sessionId: q.get("session_id") || null, queued: q.get("queued") || null, file: seat.file, view };
    },
    setView: (view) => live.current.onDetachView(view),
  });

  // …AND ITS GRAB CURSOR (owner, 2026-12-08: "there is no grab icon? make
  // sure experience is nearly same"): a chat with a session that has run —
  // the folder's home and a queued chat have nothing to drag out.
  const shownSeat = v?.kind === "chat" ? p.chats.seats.find((s) => s.id === p.chats.shown) : undefined;
  const shownQ = shownSeat ? new URLSearchParams(shownSeat.query) : null;
  // …nor an archived task, nor one the pulse has no row for yet (owner,
  // 2026-12-08: "for archived tasks let's not show the grab icon"): the drag's
  // own test (panel-detach-lib `detachTaskKey`).
  const shownSession = shownQ?.get("session_id") || null;
  const pulseRows = useTasksPulseRows(shownSession !== null);
  const detachable = detachTaskKey(shownSession, shownQ?.get("queued") || null, pulseRows) !== null;

  const onSeamDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const seam = e.currentTarget;
    const box = boxRef.current;
    const row = box?.parentElement;
    if (!box || !row) return;
    try {
      seam.setPointerCapture(e.pointerId);
    } catch {
      /* no capture; the listeners still see the gesture */
    }
    setDragging(true);
    // Every frame in the row is inert while the seam is dragged (a frame
    // swallows a captured pointer stream). A class on the row, set here: as
    // `.ws-row:has(.ws-panel.is-dragging)` it restyled the whole row — every
    // chat row, the rail — at each end of every drag.
    row.classList.add(WS_SEAM_DRAG_CLASS);
    // What a cancelled drag-close puts back.
    const startW = getPanelWidth();
    // THE GEOMETRY IS READ ONCE (2026-12-03), NOT PER MOVE. The panel grows
    // leftward: its right edge (the rail's left) and the row's left stand
    // still while the seam is dragged. Read per move, each read came right
    // after the last move's width write and so forced a layout of the whole
    // document — the tabs' frames and the chat with it — before the frame's
    // own. Read again only if the ROW itself changes under the drag (the
    // window resized, the sidebar folded by a key): an observer's callback
    // runs on a clean layout, so that read forces nothing (CodeRabbit, #2650).
    let right = 0;
    // The room the row leaves it: everything but the tabs' floor and what
    // stands right of the panel (the rail).
    let room = 0;
    // Past the floor the panel can actually have: CSS holds it under
    // PANEL_MIN_W when the row is short, and a widening drag there is not
    // a close.
    let floor = 0;
    const measure = () => {
      right = box.getBoundingClientRect().right;
      room = right - row.getBoundingClientRect().left - LEFT_MIN_W;
      floor = Math.min(PANEL_MIN_W, Math.max(0, room));
    };
    measure();
    const rowWatch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    rowWatch?.observe(row);
    let last: number | null = null;
    // ONE WIDTH A FRAME: a move only notes where the pointer is; the width is
    // written once in the next frame, at the latest position. A width write
    // is a layout of every tab's frame and of the chat, and moves that arrive
    // faster than those finish used to queue one each.
    let pointerX: number | null = null;
    let frame = 0;
    const apply = () => {
      frame = 0;
      if (pointerX === null) return;
      const implied = right - pointerX;
      pointerX = null;
      last = Math.max(PANEL_MIN_W, Math.min(implied, Math.max(PANEL_MIN_W, room)));
      if (implied < floor - CLOSE_UNDER) last = -1;
      else setPanelWidth(last);
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      pointerX = ev.clientX;
      if (!frame) frame = requestAnimationFrame(apply);
    };
    // The gesture is over, however it ended: the row's frames take presses
    // again. Also what a seam that left the page mid-drag runs (`dragStop`):
    // no pointerup reaches an element that is gone.
    const stop = () => {
      dragStop.current = null;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      rowWatch?.disconnect();
      detachLost();
      row.classList.remove(WS_SEAM_DRAG_CLASS);
      seam.removeEventListener("pointermove", onMove);
      seam.removeEventListener("pointerup", end);
      seam.removeEventListener("pointercancel", end);
      try {
        seam.releasePointerCapture(e.pointerId);
      } catch {
        /* never captured */
      }
    };
    const end = (lost?: unknown) => {
      // The last position counts, frame or no frame.
      const flush = frame !== 0;
      stop();
      if (flush) apply();
      setDragging(false);
      // A release we never saw (`onDragLost`: the window lost focus, the
      // button came up outside) does not close the panel: it goes back to
      // the width it had.
      if (last === -1 && lost === true) setPanelWidth(startW);
      else if (last === -1) {
        // Dragged shut: the next opening is at the floor — once it shut. A
        // chat's leave guard saying no keeps the panel AND its width as they
        // were before the drag.
        void p.onDragClose().then((closed) => {
          if (closed) setPanelWidth(PANEL_MIN_W, true);
          else setPanelWidth(startW);
        });
      } else if (last !== null) setPanelWidth(last, true);
    };
    dragStop.current = stop;
    // A release outside the window sends no pointerup: end it anyway.
    const detachLost = onDragLost(seam, e.pointerId, () => end(true));
    seam.addEventListener("pointermove", onMove);
    seam.addEventListener("pointerup", end);
    seam.addEventListener("pointercancel", end);
  };

  if (!drawn) return null;
  let body: ReactNode = null;
  if (!v) {
    body = null;
  } else if (v.kind === "mode") {
    body = <ModeView mode={v.mode} file={v.file} rev={v.rev ?? null} onHide={p.onHide} />;
  }

  return (
    <div
      ref={boxRef}
      className={"ws-panel" + (dragging ? " is-dragging" : "") + (closed ? " is-closed" : "") + (overlay ? " is-overlay" : "")}
      style={overlay ? { width: layout.width, right: layout.right } : { width }}
      data-ws-view={v?.kind ?? "none"}
      aria-label="Side panel"
      aria-hidden={closed ? true : undefined}
      role="complementary"
      // Nothing it covers captions a point on it (platform/lib/hints
      // `data-hint-box`): over the tabs (`overlay`), its empty space and its
      // head's away-from-grab parts showed the covered tab's title (D1688).
      data-hint-box=""
    >
      {/* Over the tabs it does not resize (it covers the row). */}
      {!overlay && <div
        ref={seamRef}
        className={"preview-side-divider" + (dragging ? " dragging" : "")}
        role="separator"
        aria-orientation="vertical"
        aria-label="Drag to resize the panel"
        title="Drag to resize"
        onPointerDown={onSeamDown}
      />}
      <div
        className={"ws-panel-col" + (detachable ? " is-detachable" : "")}
        onPointerDown={onHeadDown}
        // …AND ITS CAPTION (D1688; owner: a hint for "click and drag to pin"
        // on the expanded window): where the grab cursor shows, the rail
        // windows' own words (useCardMove `grabHint`) — on the head row only,
        // never on its controls (platform/lib/hints `data-hint-grab`).
        {...(detachable
          ? { "data-hint": DRAG_TO_PIN_HINT, "data-hint-grab": PANEL_HEAD_SELECTOR, "data-hint-grab-not": MOVE_CONTROL_SELECTOR }
          : {})}
      >
        {drawOrder(p.chats).map((seat) => {
          const shown = v?.kind === "chat" && seat.id === p.chats.shown;
          const q = new URLSearchParams(seat.query);
          return (
            <Keep key={seat.id} shown={shown}>
              <ChatView
                mount={seat.id}
                shown={shown}
                file={seat.file}
                sessionId={q.get("session_id") || null}
                queued={q.get("queued") || null}
                initialAsk={p.ask && p.ask.mount === seat.id && p.ask.file === seat.file ? p.ask.prompt : null}
                host={p.chatHost}
                events={p.chatEvents}
                onHide={p.onHide}
                onNavigate={p.onNavigate}
                annotateTarget={p.annotateTarget}
                annotatePage={p.annotatePage}
                pageSignal={p.pageSignal}
                pageBarHost={p.pageBarHost}
                onShowPage={p.onShowPage}
                onPageNotes={p.onPageNotes}
                pageRoot={p.pageRoot}
                {...(p.newTaskHere ? { newTaskHere: p.newTaskHere } : {})}
                noBack={p.noBack}
              />
            </Keep>
          );
        })}
        {body}
        {p.listening && (
          // CLAUDE IS LISTENING (D1764): always in sight while the panel is
          // open, the strip's dashed tab and the bar's pill being the others.
          // At the column's FOOT: the head band stays level with the strip
          // (D1584), and the chat's own head and composer are not pushed.
          <div className="ws-panel-listen" role="status">
            <span className="browser-listen-dot" aria-hidden="true" />
            <span className="ws-panel-listen-text">
              {p.listening.starting ? "Claude is starting to listen to " : "Claude is listening to "}
              <b>{p.listening.site}</b>
            </span>
            <button type="button" className="btn btn-secondary ws-panel-listen-stop" onClick={p.onStopListening}>
              Stop
            </button>
          </div>
        )}
      </div>
    </div>
  );
});
