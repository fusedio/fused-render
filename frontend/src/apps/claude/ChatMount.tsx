// THE ONE CHAT MOUNT every embed site calls (the tasks cards wall and its
// popup, the explorer sidebar and content pane, the folder listing pane, the
// canvases workspace): the native `<ClaudeChat/>` behind a `lazy` boundary,
// with a per-mount memory params store for the hosts that are not the page's
// own URL.
import { Component, lazy, Suspense, useEffect, useState, type MutableRefObject, type ReactNode } from "react";
import type { CanvasShot } from "./shots/canvas-shot";
import type { AnnPage } from "./ann/types";
import { TroubleCard } from "@platform/ui/TroubleCard";
import { ChatFramePlaceholder } from "./ChatPlaceholder";
import type { ClaudeAsk } from "./ClaudeChat";
import type { BreakoutContext, BreakoutRequest, Turn } from "./protocol/controller-api";
import {
  createMemoryParamsStore,
  type ParamsSnapshot,
  type ParamsStore,
} from "./params/store";

/**
 * THE CODE-SPLIT BOUNDARY, and the reason it is here rather than anywhere else:
 * this is the one place that knows whether a chat is going to be rendered at
 * all. A static import made every host that merely CAN show a chat — the
 * explorer, the tasks wall, the canvases workspace — bundle the whole chat and
 * its markdown stack (marked + DOMPurify + highlight.js, 75 kB gz) into the
 * shell's entry graph, for routes that never mount one. `Suspense` covers the
 * chunk load with the chat's own skeleton.
 */
import { isChunkLoadError } from "@platform/lib/chunk-load";
import { useUrlVersion } from "@platform/lib/hooks";
import { announcePaneSession } from "@platform/lib/peek-session";

/**
 * A URL-BACKED CHAT SAYS WHICH SESSION IT SHOWS while it is mounted
 * (platform/lib/peek-session `announcePaneSession`): the favourite's card
 * keeps no chat of its own on a session another composer on the page holds —
 * and keeps it whenever none does, whatever the URL still names (a shut pane
 * leaves `session_id` behind). Its own component, so a URL event re-renders
 * this and not the chat. Not for a thumbnail (`preview`): display-only.
 */
function AnnounceUrlSession() {
  useUrlVersion();
  let sid: string | null = null;
  try {
    sid = new URLSearchParams(location.search).get("session_id");
  } catch {
    sid = null;
  }
  useEffect(() => (sid ? announcePaneSession(sid) : undefined), [sid]);
  return null;
}

const ClaudeChat = lazy(() => import("./ClaudeChat"));

/** Fetch the chat's chunk ahead of a mount a host can see coming — the canvas
 *  rail's hover card, where the first pointer-over would otherwise pay the
 *  chunk load on top of the transcript read. Idempotent: the module graph
 *  caches the import, and `lazy` above resolves against the same promise. */
export function preloadChat(): void {
  void import("./ClaudeChat").catch(() => {
    /* the mount's own Suspense/boundary reports a failed chunk */
  });
}

/**
 * THE CHUNK'S OWN FAILURE, which `Suspense` has no opinion about: a `lazy`
 * import that REJECTS throws from render, and with no boundary above it React
 * unmounts to the root — the reader loses the whole shell (explorer, tasks,
 * sidebar), not just the chat. And it is not a hypothetical: a tab left open
 * across a deploy asks for a hashed chunk that is no longer on disk, which is
 * exactly the case `__BUILD_VERSION__` exists for.
 *
 * So the box says what happened and offers the one thing that fixes it — a
 * reload fetches the current build's chunk. Plain platform UI, never anything
 * from the chunk that just failed to load.
 *
 * It also catches every OTHER render-time throw from inside the chat (a bug,
 * not a deploy). Those must not wear the deploy-skew copy — "older copy of the
 * app" sends the reader hunting for an update that does not exist — so only a
 * message that LOOKS like a chunk load (`isChunkLoadError`) gets it; the rest
 * get a plain "the chat hit an error" card with the message. Reload is still
 * the only recovery the boundary has for either, and the copy says so.
 */
/** Re-exported: the classifier moved to `@platform/lib/chunk-load` when the
 *  shell grew its own boundary (`ShellErrorBoundary`) asking the same question. */
export { isChunkLoadError } from "@platform/lib/chunk-load";

export class ChatChunkBoundary extends Component<
  { children: ReactNode },
  { error: string | null }
> {
  state: { error: string | null } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  componentDidCatch(error: unknown) {
    console.error("chat failed to render", error);
  }
  render() {
    if (this.state.error === null) return <>{this.props.children}</>;
    const chunk = isChunkLoadError(this.state.error);
    return (
      // Inline, not chat.css: that sheet ships in the chunk that failed.
      <div
        className="chat-mount-failed"
        style={{
          flex: "1 1 auto",
          width: "100%",
          height: "100%",
          minWidth: 0,
          minHeight: 0,
          overflow: "auto",
          padding: 16,
          boxSizing: "border-box",
        }}
      >
        {chunk ? (
          <TroubleCard
            fix={null}
            what="loading the chat"
            error={this.state.error}
            title="The chat didn't load"
            explain={
              "This window is running an older copy of the app than the one on " +
              "disk, or the app went away while it loaded. Reloading the page " +
              "fetches the current one."
            }
            onRetry={() => location.reload()}
            retryLabel="Reload the page"
          />
        ) : (
          <TroubleCard
            fix={null}
            what="using the chat"
            error={this.state.error || "the chat failed to render"}
            title="The chat hit an error"
            explain={
              "Something inside the chat broke while it was drawing. Reloading " +
              "the page is the only way to bring it back. The conversation " +
              "itself is saved on disk and is not lost."
            }
            onRetry={() => location.reload()}
            retryLabel="Reload the page"
          />
        )}
      </div>
    );
  }
}

/**
 * A HOST ID THAT ARRIVES LATER, pushed into the mount's own store as the write
 * it is — ONE EFFECT PER KEY, and that is the whole reason there are two. A
 * single effect over `[sessionId, runId]` re-runs its whole body when EITHER
 * changes, so a new `sessionId` (the tasks listing re-reads every 20-30 s and
 * hands a card a fresh one routinely) re-wrote `run` as well — resurrecting a
 * run the controller had already ended and cleared (`clearRunParam`), which
 * `resumeRun` then polls for as a dead id. Each key only ever moves for its own
 * prop, and only when the store does not already hold that value.
 *
 * Exported for its own test: the store is per-mount and internal, so effect
 * DEPS — the actual bug — are only observable through the hook.
 */
export function useHostIds(
  memory: ParamsStore,
  sessionId?: string,
  runId?: string,
  msgAnchor?: string,
) {
  useEffect(() => {
    if (sessionId && memory.get("session_id") !== sessionId) {
      memory.set({ session_id: sessionId });
    }
  }, [memory, sessionId]);
  useEffect(() => {
    if (runId && memory.get("run") !== runId) memory.set({ run: runId });
  }, [memory, runId]);
  // …and the anchor, which unlike the two above can be re-handed for a
  // conversation that is ALREADY open: pressing a second message row in the
  // same thread swaps nothing but this.
  useEffect(() => {
    if (msgAnchor && memory.get("msg") !== msgAnchor) memory.set({ msg: msgAnchor });
  }, [memory, msgAnchor]);
}

export interface ChatMountProps {
  /** `_file` — the target folder/file. */
  file: string | null;
  /** `chat_only=1` (sites 1-5). */
  chatOnly?: boolean;
  /** `compact=1` (cards wall). */
  compact?: boolean;
  /** `peek=1` (TaskPeek). */
  peek?: boolean;
  /** With `peek`: draw the slim chat header (worktree menu, hint, session id). */
  headerInPeek?: boolean;
  /** With `headerInPeek`: host node for the slim header's right-hand seat. */
  headerExtra?: ReactNode;
  /**
   * THE HOST'S HEAD HAS A SEAT FOR THE CHAT'S GIT MENU (shell/TaskHead
   * `gitRef`, after its folder tag): the git menu (shell/TaskGitMenu — the
   * branch and worktrees, the worktree hint, the task's PRs, Open Git) and
   * `headerExtra` are portaled into this node, and the chat draws no top bar
   * of its own — the host's head is the one line. Null while the host's head
   * has not mounted its seat yet.
   */
  headGitHost?: HTMLElement | null;
  /**
   * THE HOST'S HEAD HAS A SEAT FOR THE PAUSE WORD (shell/TaskHead
   * `statusRef`): "paused · resumes 4:00 AM" portals there, beside the task's
   * identity and on no rung of the head's fold ladder — not into the chips,
   * which fold first.
   */
  headStatusHost?: HTMLElement | null;
  /** Draw the task's PR chip in the chat header (the explorer's Claude pane).
   *  The peek and cards hosts pass `headerExtra` themselves instead. */
  prChip?: boolean;
  /** Fold `← Chats` and the menu into the identity row (folder sidebar). */
  mergedHead?: boolean;
  /** The chat head's place tags (ClaudeChat `pageRoot` / `onSelectNode`;
   *  shell/claude-rail PlaceTags). */
  pageRoot?: string | null;
  /** ClaudeChat `placeInHead` (a chat on no page). */
  placeInHead?: boolean;
  /** ClaudeChat `noBack` (a pane with no ← in its head). */
  noBack?: boolean;
  onSelectNode?: (udfName: string | null, sessionId?: string | null) => void;
  /** `session_id` on the frame URL (cards, peek). */
  sessionId?: string;
  /** `run` handed over by a host (the canvas fix run). */
  runId?: string;
  /**
   * `model` / `effort` — WHAT THIS CONVERSATION IS SET TO, stated by a host that
   * knows (the Tasks page's side peek, from the task's own row).
   *
   * A SEED, NOT A SYNC, and that is the whole of the difference from the three
   * ids above. The composer ranks
   * `record > param > detected > pref > constant` (ui/composer-defaults): these
   * two become the PARAMS, so they answer for a chat that has no record of its
   * own yet — a task set up in the New task card and not yet run — and are
   * outranked the moment it has one. Without them the composer fell through to
   * `detected`, which for a chat with no transcript is the model last used by
   * some OTHER chat in that folder: the peek showed a reader a model and an
   * effort they had never chosen (Akshil, 2026-09-18, "I saw the sidebar peek —
   * the values there were different").
   *
   * They are written ONCE, into the store's seed below, and never pushed again
   * — unlike `sessionId`/`runId`/`msgAnchor`, which `useHostIds` keeps in step.
   * These two are values the READER can change: the pills write the same two
   * params, and an effect that kept re-stating the host's answer would undo the
   * pick on the next render the listing caused (it re-reads every 20-30s).
   *
   * "" and absent are the same answer — "this host has no opinion" — and it is
   * the load-bearing one: it leaves detection speaking for every chat that is
   * not a task, which is most of them.
   */
  model?: string;
  effort?: string;
  /** The model and effort pills are read-only: the host fixes the pair (an expert's chat runs on the model and
   *  effort of its settings, which the server pins; docs/experts.md). Seed them with `model`/`effort`. */
  settingsFixed?: boolean;
  /** `backend` — WHICH AGENT this conversation runs on, stated by a host that
   *  knows it (a task row's `backend`, docs/COPILOT_BACKEND.md D2). A seed like
   *  the two above: it names the agent for the frames before the chat's own
   *  history says it, and the history's answer outranks it from then on. */
  backend?: string;
  /** `permission` — the mode a chat with nothing recorded starts in, in place
   *  of the user's default: an expert's chats start in "auto". A seed like
   *  `model`: the pill's own pick outranks it. */
  permission?: string;
  /** `msg` — ONE TURN inside the conversation, to open scrolled to. The
   *  transcript stamps `data-msg` on every turn it draws and the param is spent
   *  the moment the named one is on screen (params/store.ts). Handed over by
   *  the Tasks list, whose expanded threads list the very turns this addresses
   *  (shell/ScheduleTaskViews `openMessage`). */
  msgAnchor?: string;
  /** The "Fix with AI" prompt, PULLED and cleared by the host before it is
   *  passed (explorer `takeClaudeAsk`) — so it reaches exactly one mount. */
  initialAsk?: ClaudeAsk;
  /** `_nofocus=1` (the frame-focus contract). */
  noFocus?: boolean;
  /** `_preview=1` (IS_PREVIEW thumbnails). */
  preview?: boolean;
  /** `_noann=1` — no annotate seats, no narrow-view toggle (ClaudeChat). */
  noAnnTools?: boolean;
  /** The host can photograph its canvas on request (`shots/canvas-shot`):
   *  the Screenshot seat takes that picture (ClaudeChat). */
  canvasShot?: CanvasShot;
  /** The host pane's close button at the top row's left end (ClaudeChat). */
  onHidePane?: () => void;
  /** BREAKOUT POSTURE (a shell breakout card): a research-only side chat that
   *  starts as a fresh session. `breakoutContext` is the parent messages it was
   *  opened from; they ride on its first send. See ClaudeChat. */
  breakout?: boolean;
  breakoutContext?: BreakoutContext;
  /** With `breakout`: sent once as the first message on mount. */
  breakoutPrompt?: string;
  onBreakoutPromptSent?: () => void;
  /** Open a breakout from this chat (its message / composer Breakout seats). */
  onBreakout?: (req: BreakoutRequest) => void;
  /** The host's ⋮ reads Breakout's availability / pick state from here. */
  onBreakoutControl?: (ctl: { available: boolean; picking: boolean; toggle: () => void } | null) => void;
  /** With `breakout`: the chat's own session id + transcript, for Send back. */
  onBreakoutState?: (s: { sessionId: string; turns: readonly Turn[]; running?: boolean; stop?: () => void }) => void;
  /** Fields merged into every `start` body: an expert's chat sends
   *  `{expert: "<id>:main"}` or `"<id>:breakout"`. Such a chat opens as a
   *  chat and has no Schedule seat. */
  extraParams?: Record<string, string>;
  /** The page behind this chat, in a few lines, read at each send ("" = none):
   *  an expert's chat floating over another page (platform/lib/screen-context).
   *  Rides the `terminal_hint` param as its `screen` field. */
  screenNote?: () => string;
  /** `/clear` calls this instead of going back to Chats. */
  onClear?: () => void;
  /** `_noopen=1` — do not record an app open (the listing pane). */
  noOpen?: boolean;
  /** "url" for sidebar / content / canvas; "memory" for cards / peek / panel /
   *  tab, whose page URL is not this chat's (00 §1e). */
  paramsSource: "url" | "memory";
  /** A store of the HOST'S making, used instead of either: the workspace's
   *  right panel backs its chat's params with the host URL's `_right`
   *  (shell/workspace/panel-params.ts), keeping every rule of the URL store
   *  (gesture-gated push, throttle, Back). The host owns its lifetime. */
  paramsStore?: ParamsStore;
  /**
   * A class for the mount's own box, where the host needs one. Site 6 is the
   * case: the explorer content pane's
   * held-frame swap decides which of two mounted panes is on screen with
   * `.preview-frame.is-shown`, and that has to ride whatever renders there.
   */
  mountClassName?: string;
  /** The transcript's first paint (00 §1e, "Ready signal"). */
  onReady?: () => void;
  /** Esc with nothing of the chat's own open — TaskPeek's close. */
  onEscape?: () => void;
  /** The composer's textarea, for `Modal initialFocus`. */
  focusRef?: MutableRefObject<HTMLTextAreaElement | null>;
  /** PR3's annotate target — the sibling workbench iframe (canvas). */
  annotateTarget?: () => HTMLIFrameElement | null;
  /** THE FOREIGN-TARGET POSTURE (ClaudeChat `annotatePage`, SPEC §56 WS-55):
   *  the workspace panel's chat, marking whatever page the active tab shows.
   *  Its presence is the switch. */
  annotatePage?: () => AnnPage | null;
  /** With `annotatePage` (ClaudeChat `pageSignal`): changes whenever the
   *  active tab or its page does. */
  pageSignal?: string;
  /** With `annotatePage` (ClaudeChat `onShowPage`): a chip of another page was
   *  pressed — show that page. */
  onShowPage?: (page: { key: string; url: string | null }) => void;
  /** With `annotatePage` (ClaudeChat `onPageNotes`): the unsent notes per page
   *  key, whenever they change; `{}` on unmount. */
  onPageNotes?: (counts: Record<string, number>) => void;
  /** With `annotatePage` (ClaudeChat `pageBarHost`): the host's row for the
   *  mode bar on a page with nothing to mark. */
  pageBarHost?: HTMLElement | null;
  /** Replaces `window.top.location` hops; defaults to `navigateUrl`. */
  onNavigate?: (url: string) => void;
  /** The chat's worktree was removed (ClaudeChat `onWorktreeRemoved`). */
  onWorktreeRemoved?: () => void;
  /**
   * "While you were away" — OPT-IN, and off unless this is the chat the reader
   * opened (ClaudeChat's `recap`, .claude-design/session-recap.md).
   *
   * Every mount on the page hears the same window `focus`, so a default-on
   * recap made one return into one model call PER MOUNT — seven, on a tasks
   * wall. Passing it is a host saying "this is the full chat, in front of the
   * reader": the explorer's content pane and its claude sidebar. Never a card,
   * a peek, a thumbnail or a listing preview.
   */
  recap?: boolean;
  /** THE RAIL CARDS' COMPOSER (ClaudeChat / ComposerCard `smallCard`): one
   *  line while typing; opens on the model · effort label or a draft longer
   *  than the line, and stays open until the card shows another chat. */
  smallCard?: boolean;
  /** With `smallCard`: this chat is the one the card shows. */
  smallCardShown?: boolean;
  /** The composer never folds (ComposerCard `alwaysOpen`): the workspace's
   *  right panel. */
  composerAlwaysOpen?: boolean;
  /** KEPT, HIDDEN behind another chat (ClaudeChat `seatHidden`): never the
   *  front seat on its shared chat. */
  seatHidden?: boolean;
}

export function ChatMount(props: ChatMountProps) {
  // ONE MEMORY STORE PER MOUNT, and per mount is the whole of it: the store
  // holds the live `run` / `permission` / `paneview` of the conversation on
  // screen, and re-seating it re-creates the controller under a running turn.
  // `useMemo` is the wrong primitive twice over — React may drop a memo at
  // will, and the seed object it would key on is fresh on every render where a
  // host's `sessionId`/`runId` changed (the tasks listing re-reads every
  // 20-30 s). So: built once, in a lazy state initializer, and a host id that
  // arrives LATER is pushed in as a write, which is what it is.
  const [memory] = useState(() => {
    const seed: ParamsSnapshot = {};
    if (props.sessionId) seed.session_id = props.sessionId;
    if (props.runId) seed.run = props.runId;
    if (props.msgAnchor) seed.msg = props.msgAnchor;
    // …and the run settings, seeded and then left alone — see `model` above for
    // why these two are not in `useHostIds` beside the ids.
    if (props.model) seed.model = props.model;
    if (props.effort) seed.effort = props.effort;
    if (props.backend) seed.backend = props.backend;
    if (props.permission) seed.permission = props.permission;
    return createMemoryParamsStore(seed);
  });
  useHostIds(memory, props.sessionId, props.runId, props.msgAnchor);

  return (
   <ChatChunkBoundary>
    {props.paramsSource === "url" && !props.paramsStore && !props.preview && <AnnounceUrlSession />}
    <div className={props.mountClassName ? `chat-mount ${props.mountClassName}` : "chat-mount"}>
     <Suspense fallback={<ChatFramePlaceholder />}>
      <ClaudeChat
        file={props.file}
        chatOnly={!!props.chatOnly}
        compact={!!props.compact}
        peek={!!props.peek}
        {...(props.headerInPeek ? { headerInPeek: true } : {})}
        {...(props.mergedHead ? { mergedHead: true } : {})}
        {...(props.pageRoot !== undefined ? { pageRoot: props.pageRoot } : {})}
        {...(props.placeInHead ? { placeInHead: true } : {})}
        {...(props.noBack ? { noBack: true } : {})}
        {...(props.onSelectNode ? { onSelectNode: props.onSelectNode } : {})}
        {...(props.headerExtra ? { headerExtra: props.headerExtra } : {})}
        {...(props.headGitHost ? { headGitHost: props.headGitHost } : {})}
        {...(props.headStatusHost ? { headStatusHost: props.headStatusHost } : {})}
        {...(props.prChip ? { prChip: true } : {})}
        params={props.paramsStore ?? (props.paramsSource === "url" ? "url" : memory)}
        // WHOSE `?model=`/`?effort=` the composer is looking at. These two props
        // are the only way a seed is ever STATED — everything else in that pair
        // of params is the composer's own leftover — and a stated one keeps
        // outranking the global pair for a chat that has no session yet
        // (ui/composer-defaults `seedCounts`).
        {...(props.model || props.effort ? { hostSeededSettings: true } : {})}
        {...(props.settingsFixed ? { settingsFixed: true } : {})}
        {...(props.sessionId ? { initialSessionId: props.sessionId } : {})}
        {...(props.runId ? { initialRunId: props.runId } : {})}
        {...(props.initialAsk ? { initialAsk: props.initialAsk } : {})}
        // `_preview=1` and `_nofocus=1` are the two host facts that mean "do not
        // take the keyboard": a thumbnail is display-only, and focus inside a
        // frame scrolls that frame into view (D348, platform/lib/frame-focus).
        autoFocus={!props.preview && !props.noFocus}
        {...(props.preview ? { preview: true } : {})}
        {...(props.noAnnTools ? { noAnnTools: true } : {})}
        {...(props.canvasShot ? { canvasShot: props.canvasShot } : {})}
        {...(props.onHidePane ? { onHidePane: props.onHidePane } : {})}
        {...(props.breakout ? { breakout: true } : {})}
        {...(props.breakoutContext ? { breakoutContext: props.breakoutContext } : {})}
        {...(props.breakoutPrompt ? { breakoutPrompt: props.breakoutPrompt } : {})}
        {...(props.onBreakoutPromptSent ? { onBreakoutPromptSent: props.onBreakoutPromptSent } : {})}
        {...(props.onBreakout ? { onBreakout: props.onBreakout } : {})}
        {...(props.onBreakoutControl ? { onBreakoutControl: props.onBreakoutControl } : {})}
        {...(props.onBreakoutState ? { onBreakoutState: props.onBreakoutState } : {})}
        {...(props.extraParams ? { extraParams: props.extraParams } : {})}
        {...(props.screenNote ? { screenNote: props.screenNote } : {})}
        {...(props.onClear ? { onClear: props.onClear } : {})}
        {...(props.noOpen ? { noOpen: true } : {})}
        {...(props.onReady ? { onReady: props.onReady } : {})}
        {...(props.onEscape ? { onEscape: props.onEscape } : {})}
        {...(props.focusRef ? { focusRef: props.focusRef } : {})}
        {...(props.annotateTarget ? { annotateTarget: props.annotateTarget } : {})}
        {...(props.annotatePage ? { annotatePage: props.annotatePage } : {})}
        {...(props.pageSignal !== undefined ? { pageSignal: props.pageSignal } : {})}
        {...(props.onShowPage ? { onShowPage: props.onShowPage } : {})}
        {...(props.onPageNotes ? { onPageNotes: props.onPageNotes } : {})}
        {...(props.pageBarHost ? { pageBarHost: props.pageBarHost } : {})}
        {...(props.onNavigate ? { onNavigate: props.onNavigate } : {})}
        {...(props.onWorktreeRemoved ? { onWorktreeRemoved: props.onWorktreeRemoved } : {})}
        {...(props.recap ? { recap: true } : {})}
        {...(props.smallCard ? { smallCard: true, smallCardShown: !!props.smallCardShown } : {})}
        {...(props.composerAlwaysOpen ? { composerAlwaysOpen: true } : {})}
        {...(props.seatHidden ? { seatHidden: true } : {})}
      />
     </Suspense>
    </div>
   </ChatChunkBoundary>
  );
}
