// THE PANEL'S CHAT — a task's chat, or with no session the folder's Claude
// home (its composer and Recent chats): ONE ChatMount in the posture a page's
// Claude pane mounts it in (SPEC §56 WS-18). Its params are the host URL's
// `_right` (panel-params.ts), so Back, reload and a copied URL keep it.
//
// The chat does not follow an outside change of `session_id` live — a page
// remounts its pane for that — so the host gives it a new mount when the
// query changed from OUTSIDE (a ring's click, a Back), never on the chat's
// own writes; or shows a KEPT mount of that chat (panel-chats.ts).
//
// KEPT, HIDDEN (Akshil, 2026-11-30: "the same kind of caching for the
// expanded sidebar"): a mount the panel keeps behind another view is window
// A's kept chat — alive, inert, and saying nothing about being open: no pane
// session announced, no task held open (so nothing is read under it), no
// pulse subscription. Hiding it is the leave its unmount used to be: its
// composer's draft is written now (RailPeek "LEAVING A CHAT SAVES ITS
// DRAFT"). Showing it again is the arrival a new mount's `autoFocus` was:
// the composer takes the keyboard.
import type { NewTaskHere } from "@platform/lib/chat-focus";
import { memo, useEffect, useRef, useState } from "react";
import { ChatMount, type AnnPage } from "@apps/claude";
import { breakoutOpener } from "@platform/lib/breakouts";
import { chatDraftKey, peekDraftSyncer } from "@platform/lib/drafts";
import { announcePaneSession } from "@platform/lib/peek-session";
import { useTasksPulseRows } from "@shell/tasksPulse";
import { useHoldOpenTask } from "@shell/task-open-read";
import { createPanelParamsStore, type PanelParamsHost } from "../panel-params";
import { chatHoldKey } from "../workspace-lib";

export interface ChatViewProps {
  file: string;
  /** The view's session, while it names one (read off the view's query). */
  sessionId: string | null;
  /** A chat that has not run yet (`queued=<entry>`), else null. */
  queued: string | null;
  /** A staged ask for this mount only (the host's `R.ask`), else null. */
  initialAsk: string | null;
  host: PanelParamsHost;
  /** This mount's token (panel-chats `ChatSeat.id`): its writes land in
   *  `_right` only while it is the chat the host shows. */
  mount: string;
  /** Is this the chat the panel shows? False: kept, hidden (header). */
  shown: boolean;
  events: EventTarget;
  onHide: () => void;
  onNavigate: (url: string) => void;
  /** The active tab's page (SPEC §56 WS-55): the chat's three page tools act
   *  on it — see ClaudeChat's `annotatePage` for the posture this turns on. */
  annotateTarget?: () => HTMLIFrameElement | null;
  annotatePage?: () => AnnPage | null;
  /** The active page's change signal (WS-55): the chat looks at the page the
   *  moment it moves. (Its tools are its own head's, before the ⋮ —
   *  2026-12-02.) */
  pageSignal?: string;
  /** With `annotatePage`: a chip of another page was pressed (WS-55). */
  onShowPage?: (page: { key: string; url: string | null }) => void;
  /** With `annotatePage`: this mount's unsent notes per page key, shown or
   *  hidden (the host counts only the shown mount's); `{}` on unmount. */
  onPageNotes?: (mount: string, counts: Record<string, number>) => void;
  /** With `annotatePage`: the host's row for the mode bar (ClaudeChat
   *  `pageBarHost`). */
  pageBarHost?: HTMLElement | null;
  /** The ACTIVE TAB's place (claude-rail-lib `placeRoot`), or null: the
   *  head's tag that names it is drawn as the rail's windows draw theirs. */
  pageRoot?: string | null;
  /** The active tab's place by name and its new chat (ClaudeChat
   *  `newTaskHere`): a chat on another place says so in its composer. */
  newTaskHere?: NewTaskHere;
  /** No Back in a chat's head (ClaudeChat `noBack`; the Tasks page, D1711). */
  noBack?: boolean;
}

// MEMO (2026-12-03): the panel re-renders on every frame of a seam drag (its
// width is its own state) and on every host re-render (a tab's title, a
// published place); a chat's props move on neither, and an un-memoed mount
// re-rendered ChatMount — the composer, the transcript's shell — each time,
// for every kept seat. The host hands stable callbacks (WorkspaceHost
// `panelDoors`) so this holds.
export const ChatView = memo(function ChatView({
  file,
  sessionId,
  queued,
  initialAsk,
  host,
  mount,
  shown,
  events,
  onHide,
  onNavigate,
  annotateTarget,
  annotatePage,
  pageSignal,
  onShowPage,
  onPageNotes,
  pageBarHost,
  pageRoot,
  newTaskHere,
  noBack,
}: ChatViewProps) {
  // One store per mount (the host's key remounts this): built in a lazy
  // initializer so a discarded render binds nothing (params/store's header).
  const [store] = useState(() => createPanelParamsStore(host, events, mount));
  // What the active tab's page is TO THIS MOUNT: the page while it is the
  // chat on screen, nothing while it is kept hidden (see the props below).
  // Stable getters over a ref, so the chat never holds a stale `shown`.
  const live = useRef({ shown, annotateTarget, annotatePage, onPageNotes });
  live.current = { shown, annotateTarget, annotatePage, onPageNotes };
  const [shownTarget] = useState(() => () => (live.current.shown ? (live.current.annotateTarget?.() ?? null) : null));
  const [shownPage] = useState(() => () => (live.current.shown ? (live.current.annotatePage?.() ?? null) : null));
  // EVERY report, hidden or not, under this mount's id: the chat reports only
  // when its counts change, so one dropped while hidden never came again and
  // the tabs wore another chat's counts once it was shown (review, PR #2616).
  // The host keeps each mount's and shows the shown one's.
  const [seatNotes] = useState(() => (counts: Record<string, number>) => {
    live.current.onPageNotes?.(mount, counts);
  });
  useEffect(() => {
    store.attach();
    return () => store.dispose();
  }, [store]);
  // The session on screen counts as open in a pane (peek-session), as a
  // page's pane says it through `AnnounceUrlSession`.
  useEffect(() => (shown && sessionId ? announcePaneSession(sessionId) : undefined), [shown, sessionId]);
  // …and its task counts as OPEN (WS-33): a reply landing here is read as it
  // arrives and raises no "finished" notice — only while it shows (header);
  // the reader's window being hidden is task-open-read's own check.
  const rows = useTasksPulseRows(shown);
  useHoldOpenTask(shown ? chatHoldKey(sessionId, queued, rows) : null);
  // Hidden: the draft is written (header). Shown again: the composer takes
  // the keyboard — passive, so the seat's `inert` is already off.
  // Only the flip is the trigger; the ids are read as they stand (a ref, so
  // a session change alone writes no draft).
  const focusRef = useRef<HTMLTextAreaElement | null>(null);
  const wasShown = useRef(shown);
  const ids = useRef({ sessionId, file });
  ids.current = { sessionId, file };
  useEffect(() => {
    const was = wasShown.current;
    wasShown.current = shown;
    if (was === shown) return;
    if (!shown) {
      const { sessionId: sid, file: f } = ids.current;
      if (sid) peekDraftSyncer(chatDraftKey(sid, f))?.flushNow();
      return;
    }
    focusRef.current?.focus({ preventScroll: true });
  }, [shown]);
  return (
    <div className="ws-panel-chat">
      <ChatMount
        file={file}
        chatOnly
        prChip
        // The recap is the shown chat's: a hidden one still measures as on
        // screen (visibility only), and one recap per return goes to the
        // first mount that fires (useAwayRecap).
        recap={shown}
        // Hidden, it stays seated on its shared chat but is never the front
        // seat: no caret, no send-time reads, no fired schedule
        // (`protocol/chat-store`).
        seatHidden={!shown}
        paramsSource="url"
        paramsStore={store}
        onHidePane={onHide}
        // Place tags are links here: no page around this chat to select in.
        // THE ACTIVE TAB'S PLACE (owner, 2026-12-04:
        // "in floating window, pinned windows, if the active tab is same
        // folder / canvas name we change bg of that … let's do that for
        // expanded sidebar as well"): the tag naming the place the tab on
        // the left stands on wears the rail windows' look for it — the
        // outline alone, no fill, no door (claude-rail-lib `placeTags`
        // `own`) — and every other tag stays a filled link.
        pageRoot={pageRoot ?? null}
        // …and the place itself, not only where in it: no page stands for it.
        placeInHead
        {...(newTaskHere ? { newTaskHere } : {})}
        {...(noBack ? { noBack: true } : {})}
        // × THEN ← (owner, 2026-12-17, undoing 2026-11-28's "no back"): the
        // canvas pane's corner — × hides the panel, ← goes back to the
        // chat's own Claude home and its chats (D1718), between the × and
        // the place.
        onNavigate={onNavigate}
        onBreakout={breakoutOpener()}
        focusRef={focusRef}
        // THE PAGE THE ACTIVE TAB SHOWS — not this chat's pane, and often not
        // its file: any chat may mark any page (WS-55). `annotatePage` is the
        // posture's switch, and a mount keeps its posture for life, so a
        // chat KEPT HIDDEN behind another (panel-chats) keeps the props and
        // is simply told there is no page: it marks nothing, draws no tools,
        // its notes count on no tab, and a comment round resumes when it is
        // shown again (a live walkthrough is stopped and kept, ClaudeChat
        // `forceOff`).
        {...(annotateTarget && annotatePage
          ? {
              annotateTarget: shownTarget,
              annotatePage: shownPage,
              ...(pageSignal !== undefined ? { pageSignal: (shown ? "1:" : "0:") + pageSignal } : {}),
              ...(onShowPage ? { onShowPage } : {}),
              ...(onPageNotes ? { onPageNotes: seatNotes } : {}),
              ...(pageBarHost ? { pageBarHost } : {}),
            }
          : {})}
        // ALWAYS OPEN (owner, 2026-12-02): the panel's composer is the full
        // card whether or not the keyboard is in it, so switching tasks — or
        // clicking into a tab — never folds or unfolds it under the transcript.
        composerAlwaysOpen
        {...(initialAsk ? { initialAsk } : {})}
      />
    </div>
  );
});
