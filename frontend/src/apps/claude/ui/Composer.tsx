// The composer: one textarea, the pills that describe the run — and WHEN it
// runs (the When pill: Now, or a time that makes Send schedule) — and the row's
// own measured fit.
//
// Sources: T:4152-4200 (chat markup), T:17870-17954 (submitChat and the key
// bindings), T:12157-12497 (the fitting ladder and the footnote's budget),
// T:12105-12118 (the scheduler's draft round trip). Inventory 03 §C/§G.
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAutoGrow } from "@platform/lib/autoGrow";
import {
  chatDraftKey,
  draftSyncer,
  draftVersion,
  forgetDraftVersion,
  fetchChatDraft,
  heldFormOf,
  joinDraft,
  peekDraftSyncer,
  echoDraftText,
  localDraftText,
  onDraftText,
  rememberDraftVersion,
  useAutosave,
  type ChatDraft,
  type DraftAttachment,
  type TaskDraftForm,
} from "@platform/lib/drafts";
import { focusIsElsewhere } from "@platform/lib/chat-focus";
import { enterIsNewline } from "@platform/lib/host";
import { notify } from "@platform/lib/notifications";
import { onDraftChange } from "@shell/tasksPulse";
import "../styles/composer.css";
import type { CommandRow, ContextUsage, PermissionMode } from "../protocol/types";
import {
  classifyCommand,
  filterCommands,
  menuCommands,
  type ClassifiedCommand,
} from "../protocol/commands";
import { CommandMenu, acceptText, menuKey, menuQuery } from "./CommandMenu";
import type { RunStatus, SendOptions } from "../protocol/controller-api";
import type { Attachment } from "../shots/types";
import {
  fitFlags,
  fitSelect,
  pickRowFitCached,
  readRow,
  rowNeed,
  settledFit,
  type RowFit,
  type RowNeeds,
} from "./fit";
import { CHAT_ZOOM_EVENT } from "@platform/lib/chat-zoom";
import { MODEL_LABELS, PERMISSION_SHORT } from "./composer-defaults";
import { ContextMeter } from "./ContextMeter";
import { contextInput } from "./context-window";
import { AgentSelect } from "./AgentSelect";
import { EffortSelect } from "./EffortSelect";
import { ModelSelect } from "./ModelSelect";
import { PermissionSelect } from "./PermissionSelect";
import { agentLabel, modelLabelsOf, useAgentBackends } from "@platform/lib/agent-backends";
import { copyToTaskShots } from "./taskShots";
import { WhenSelect } from "./WhenSelect";
import {
  nowWhen,
  whenLabel,
  whenOfForm,
  whenRule,
  whenScheduled,
  type WhenValue,
} from "@shell/WhenMenu";
import { buildSchedulePayload, taskFieldsOf } from "@shell/schedule-payload";
import { scheduleMessage } from "@platform/lib/api";
import { AttachButton } from "./AttachButton";
import { MicButton } from "./MicButton";
import { insertAt, useDictation } from "@platform/lib/dictation";
import { VoiceFailedBanner, type VoiceFailedBannerProps } from "@platform/ui/VoiceFailedBanner";
import { outboxHint } from "./outbox";
import { registerDraftHold } from "@platform/lib/router";

/** The send button's tooltip, while a run is live. */
export const SEND_NOW_TITLE = "Send now (Ctrl+X) · Queue until done (Ctrl+Enter)";

/** T:4227 / T:4156 — the box's own placeholder, verbatim. The chat one names
 *  who is being replied to; the landing one names the errand. */
export const CHAT_PLACEHOLDER = "Reply to Claude…";
export const HOME_PLACEHOLDER = "Ask Claude…";
/** The same two, naming the AGENT (docs/COPILOT_BACKEND.md D18). The Claude
 *  row is the constant above, byte for byte. */
export const chatPlaceholderFor = (agent: string) => `Reply to ${agent}…`;
export const homePlaceholderForAgent = (agent: string) => `Ask ${agent}…`;

/** The disabled Send's tooltip when the caller hands no reason (P4R1-2). The
 *  real sentence is `schedBlockReason`'s, threaded through `blockedReason`; this
 *  is the floor, so a dead control is never a dead control with nothing to say. */
export const BLOCKED_SEND_TITLE = "Waiting on a scheduled message";
/** Why the When pill (and a scheduled Send) is off while a dictation is
 *  recording or being transcribed. */
export const MIC_HOLDS_SCHEDULE = "Finish or discard the dictation first";
/** Send's name and tooltip while a time is picked: the press schedules. */
export const SCHEDULE_SEND_LABEL = "Schedule";

/** Where the composer's own controls open: shadcn/Base UI popovers and menus
 *  (`platform/shadcn/ui/popover`, `dropdown-menu`) and any dialog. Focus
 *  landing in one of these is still "in the composer" for the idle fold. */
// OPEN SURFACES ONLY: the content slots, never `dropdown-menu-trigger` — the
// chat kebab's trigger is always mounted, and a `[data-slot^="dropdown-menu"]`
// prefix made every "is a popup up?" `querySelector` below answer yes for good
// (Bugbot on 9868a6f: a pointer leaving the window kept the hover alive).
const POPUP_SURFACE =
  '[data-slot="popover-content"], [data-slot="dropdown-menu-content"], [data-slot="dropdown-menu-sub-content"], [role="menu"], [role="listbox"], [role="dialog"]';


/** Everything the three pills need, from `useComposerDefaults`. */
export interface ComposerControls {
  model: string;
  effort: string;
  permission: PermissionMode;
  /** The agent pill (D18). Absent = Claude, and no pill: every host that
   *  states its own pair (tests, the cards wall) predates the second agent. */
  backend?: string;
  backendFixed?: boolean;
  setBackend?(value: string): void;
  setModel(value: string): void;
  setEffort(value: string): void;
  setPermission(value: PermissionMode): void;
  /** `useComposerDefaults`'s `pillsReady` — the model/effort pills may show
   *  their value. Until it is true they draw a wash of the same size instead
   *  (`PillSelect`'s `loading`): the two reads behind those values land at
   *  different speeds, and a pill that paints a constant while the answer is
   *  still out is a pill that flips two seconds later (Akshil, 2026-09-19).
   *
   *  Optional, and treated as READY when absent: the permission pill has no
   *  read behind it at all, and every host that states its own pair (tests, the
   *  cards wall) is stating a settled one. */
  ready?: boolean;
}

/** Row width below which the composer is in the side pane. */
const SIDE_PANE_MAX = 480;

// ---- the fitting ladder ----------------------------------------------------

/** Stamp one candidate onto the row and refit its pills, so the next
 *  measurement prices THAT candidate (T:12327-12344). Stage 2 is a DOM write
 *  and not a class: what shortens is the selected option's text, which is the
 *  only thing an appearance:none select paints.
 *
 *  `side` is decided by the caller from the width it already holds, rather
 *  than read here off `row.clientWidth`: this runs once per candidate, after
 *  that candidate's class writes, so a read here was one more forced layout
 *  per rung, for a number the class toggles do not move. */
function applyFit(row: HTMLElement, fit: RowFit, side: boolean): void {
  const flags = fitFlags(fit);
  row.classList.toggle("is-compact", flags.compact);
  row.classList.toggle("is-tight", flags.tight);
  // The seat-dropping rungs are classes because what they drop is a
  // `display: none` the stylesheet owns — `readRow` then prices the hidden
  // seat at nothing, gap included, and the measurement is of THAT row.
  row.classList.toggle("is-slim", flags.slim);
  row.classList.toggle("is-lean", flags.lean);
  row.classList.toggle("is-bare", flags.bare);
  row.classList.toggle("is-noagent", flags.noagent);
  row.classList.toggle("is-noeffort", flags.noeffort);
  // A genuinely narrow pane (the ~420px side pane): the background chip drops
  // its word and reads "● 4". Width-keyed, NOT a ladder rung — at normal
  // widths the word stays however full the pills make the row.
  row.classList.toggle("is-side", side);
  for (const select of Array.from(
    row.querySelectorAll<HTMLSelectElement>("select.c-perm-sel"),
  )) {
    for (const option of Array.from(select.options)) {
      const full = option.dataset.full || option.textContent || "";
      option.textContent = flags.compact
        ? PERMISSION_SHORT[option.value as PermissionMode] || full
        : full;
    }
  }
  // A shortened label inside the old box leaves exactly the dead space
  // fitSelect exists to remove, and `.is-tight` bakes its paddings into the
  // fitted widths — so every pill is refitted on every pass.
  for (const select of Array.from(
    row.querySelectorAll<HTMLSelectElement>("select.c-pill"),
  )) {
    fitSelect(select);
  }
}

/** How far a ResizeObserver width may sit from the `clientWidth` the ladder
 *  decides on. `clientWidth` is the layout's width snapped to a whole pixel,
 *  so the two are always less than this apart (see `settledFit`). */
const FIT_SLACK_PX = 1;

/** The attributes whose flips can move a seat's width without touching the
 *  row's text: the stylesheet's own hooks (`.is-*` classes, `[hidden]`) and
 *  the theme. Not `style` — the panel being dragged writes its width inline
 *  on an ancestor on every move, and that is exactly the change the cache is
 *  for. */
const FIT_ATTRS = ["class", "hidden", "data-theme"];

/** What the row's selects are showing. A select's value is a PROPERTY, so a
 *  pick that is not in the caller's `revision` (the agent pill) leaves no
 *  mutation record — but it re-hugs that pill (`fitSelect`), so it is part of
 *  what the cached needs are a fact about. Property reads, no layout. */
function selectValues(row: HTMLElement): string {
  let out = "";
  for (const select of Array.from(row.querySelectorAll("select"))) out += `${select.value}\u0000`;
  return out;
}

/**
 * The verdict, as the ladder has always decided it — and measured only when
 * the row's CONTENT moved.
 *
 * A rung's need is what the row asks for on one line with that rung applied:
 * a sum of seat widths, which is a fact about the seats and not about the box.
 * So each content state measures each rung it is asked about once (the old
 * apply-then-measure walk, one forced style + layout pass per rung) and keeps
 * the answer; a width change is then a comparison against those numbers, with
 * no DOM write and no read. Dragging a side panel's edge used to re-walk the
 * ladder on every pointer move — a forced style + layout pass of the whole
 * host document per rung asked, measured at ~75 ms a frame in the workspace
 * window — for verdicts that came out the same.
 *
 * WHAT DROPS THE CACHE is everything that can move a seat without moving the
 * box: `revision` (a new effect, a new cache), the row's own text and children
 * (the MutationObserver below, as before), a stylesheet hook flipping on the
 * row, inside it or on any ancestor (`FIT_ATTRS`), a select showing another
 * value (`selectValues`), the chat text zoom, and a web font arriving. Those
 * last few never re-ran the ladder before either — they were picked up by the
 * next resize — so they only mark the cache stale and leave the re-measure to
 * that same next resize.
 *
 * ONE ResizeObserver, and it watches the COLUMN rather than the row: what these
 * verdicts write changes the composer's HEIGHT, so an observer reacting to the
 * row would be re-triggered by its own answer (T:12448-12454). The row is
 * observed too, but only READ from — its entry is the row's width without a
 * forced layout — and a row-only resize decides nothing, exactly as before,
 * when nobody watched it. `revision` stands in for T's MutationObserver on the
 * class/`hidden` flips a long way from this row — in React those arrive as a
 * re-render, so the caller bumps it instead.
 */
export function useRowFit(
  rowRef: React.RefObject<HTMLElement | null>,
  columnRef: React.RefObject<HTMLElement | null> | undefined,
  revision: unknown,
): RowFit {
  const [fit, setFit] = useState<RowFit>("full");
  const current = useRef<RowFit>("full");

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    // The needs, per `is-side`: the chip's word goes in a side pane, so a rung
    // measured with the class on is a different number from the same rung
    // without it.
    let needs: { side: RowNeeds; wide: RowNeeds } = { side: {}, wide: {} };
    let stale = false;
    let selects = selectValues(row);
    /** What is on the row right now, as the last run left it. */
    let applied: { fit: RowFit; side: boolean } | null = null;
    /** The row's horizontal padding, from the last measurement: the
     *  ResizeObserver hands over the CONTENT box, and `clientWidth` — the
     *  ladder's box — is content plus padding. */
    let pad: number | null = null;
    /** The row's content width, from its own ResizeObserver entries. */
    let rowContent: number | null = null;

    const run = () => {
      const box = row.clientWidth;
      if (!box) return; // the other view's composer: no box, nothing to decide
      const side = box < SIDE_PANE_MAX;
      const shown = selectValues(row);
      if (stale || shown !== selects) {
        needs = { side: {}, wide: {} };
        stale = false;
        selects = shown;
      }
      let measured = false;
      const verdict = pickRowFitCached(box, side ? needs.side : needs.wide, (candidate) => {
        measured = true;
        applyFit(row, candidate, side);
        const read = readRow(row);
        pad = read.box.paddingLeft + read.box.paddingRight;
        return rowNeed(read.box, read.seats);
      });
      // A walk that measured left the row on its last candidate, and a new
      // verdict (or side) is a new stamp; anything else is already on the row.
      if (measured || applied?.fit !== verdict || applied.side !== side) {
        applyFit(row, verdict, side);
        applied = { fit: verdict, side };
      }
      if (current.current !== verdict) {
        current.current = verdict;
        setFit(verdict);
      }
    };
    /** True when the column moved and the cached needs PROVE the row's verdict
     *  and side are what is already applied — so the run would write nothing.
     *  Anything it cannot prove (stale cache, an unmeasured rung, a width
     *  within a pixel of a threshold) goes to the run, which reads the real
     *  `clientWidth` as it always did. */
    const unchanged = (): boolean => {
      if (stale || applied === null || pad === null || rowContent === null) return false;
      // NOT LAID OUT (display:none reports a zero box): the run would read a
      // zero `clientWidth` and return without a decision.
      if (rowContent === 0) return true;
      if (selectValues(row) !== selects) return false;
      const box = rowContent + pad;
      if (Math.abs(box - SIDE_PANE_MAX) <= FIT_SLACK_PX) return false;
      const side = box < SIDE_PANE_MAX;
      if (side !== applied.side) return false;
      return settledFit(box, FIT_SLACK_PX, side ? needs.side : needs.wide) === applied.fit;
    };
    run();
    if (typeof ResizeObserver === "undefined" && typeof MutationObserver === "undefined") return;
    // MEASURED OUT OF THE OBSERVER'S OWN CALLBACK. The observed box is the chat
    // COLUMN and the writes land on the row inside it, so a content-sized
    // column would make this re-enter itself — which the browser reports as
    // "ResizeObserver loop completed with undelivered notifications", and
    // design.md §9's clean-console gate fails on it. One frame's delay costs
    // nothing here (`run` is idempotent and only writes on a changed verdict)
    // and takes the write out of the callback entirely.
    let frame: number | null = null;
    const schedule = () => {
      if (frame !== null) return;
      frame =
        typeof requestAnimationFrame === "function"
          ? requestAnimationFrame(() => {
              frame = null;
              run();
              mutationObserver?.takeRecords();
            })
          : (setTimeout(() => {
              frame = null;
              run();
              mutationObserver?.takeRecords();
            }, 0) as unknown as number);
    };
    const column = columnRef?.current ?? row.parentElement ?? row;
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver((entries?: ResizeObserverEntry[]) => {
            // No entries (an engine or a test that calls back bare): nothing
            // to decide from, so the run decides, as it always did.
            if (!entries?.length) {
              schedule();
              return;
            }
            let columnMoved = false;
            for (const entry of entries) {
              if (entry.target === row) rowContent = entry.contentRect.width;
              if (entry.target === column) columnMoved = true;
            }
            if (columnMoved && !unchanged()) schedule();
          });
    observer?.observe(column);
    if (column !== row) observer?.observe(row);
    // SEATS WHOSE WIDTH CHANGES INSIDE THE ROW (the background chip arriving or
    // counting, the meter's "N% left" label) never resize the column nor touch
    // `revision`, so the row's own content is watched too, and re-runs the
    // ladder as it always has. `applyFit` rewrites option text and toggles
    // classes in the row, so each run drops its own records (`takeRecords`):
    // our own writes neither loop nor invalidate what they just measured.
    // An ATTRIBUTE flip (`FIT_ATTRS`, here or on an ancestor) only marks the
    // cache stale: it never re-ran the ladder, and still does not.
    const mutationObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver((records) => {
            stale = true;
            if (records.some((record) => record.type !== "attributes")) schedule();
          });
    mutationObserver?.observe(row, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: FIT_ATTRS,
    });
    for (let el = row.parentElement; el; el = el.parentElement) {
      mutationObserver?.observe(el, { attributes: true, attributeFilter: FIT_ATTRS });
    }
    // Two changes that move a seat with no record at all. The composer's chrome
    // is pinned to `--c-zoom: 1` today, but the zoom is the one font change
    // this app makes on purpose, and a dropped cache costs one re-measure.
    const drop = () => {
      stale = true;
    };
    if (typeof window !== "undefined") window.addEventListener(CHAT_ZOOM_EVENT, drop);
    const fonts = row.ownerDocument?.fonts;
    fonts?.addEventListener?.("loadingdone", drop);
    return () => {
      if (frame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      observer?.disconnect();
      mutationObserver?.disconnect();
      if (typeof window !== "undefined") window.removeEventListener(CHAT_ZOOM_EVENT, drop);
      fonts?.removeEventListener?.("loadingdone", drop);
    };
  }, [rowRef, columnRef, revision]);

  return fit;
}

// ---- the card both composers are ------------------------------------------

/**
 * THE BOX WHILE A QUESTION IS OPEN (D1583, T3 Code's composer): it edits the
 * ACTIVE question's own typed answer instead of the chat's draft, which stays
 * kept, untouched, behind it.
 */
export interface ComposerAnswer {
  /** The active question's typed answer — what the box shows. */
  text: string;
  /** T3's placeholder for it (`composerCardPlaceholder`). */
  placeholder: string;
  /** The answer is on its way ("sending…"): the box is locked, as T3's is. */
  disabled: boolean;
  /** A keystroke (or dictation) changed the answer. */
  onText(value: string): void;
  /** Enter / Send: the card's primary action — the next question, or the card
   *  sent from the last one (T3 `onAdvanceActivePendingUserInput`). */
  onAdvance(): void;
}

export interface ComposerCardProps {
  variant: "chat" | "home";
  /** The background-tasks chip (chat variant only), seated beside the ring. */
  tasksChip?: ReactNode;
  file: string | null;
  sessionId: string;
  controls: ComposerControls;
  status: RunStatus;
  /**
   * HOW FULL THE MODEL'S CONTEXT WINDOW IS for the conversation on screen
   * (`ChatState.context` — the latest reply's own `usage`, raw). `null`/absent,
   * or an input sum of 0, draws neither the meter nor the line above the box:
   * the landing composer has no conversation, and a chat whose first reply has
   * not landed has nothing true to say yet.
   *
   * The WINDOW is derived here rather than passed, because it follows the model
   * and the model has two possible answers — see `ctxModel` below.
   */
  context?: ContextUsage | null;
  /** The run the context popover asks for `/context`'s split (its live host).
   *  Null/absent: the popover's one-row view only. */
  runId?: string | null;
  /** A fresh turn. */
  onSend(text: string, opts: SendOptions): void;
  /** Into the live run's inbox (T:16024). Falls back to `onSend` when absent. */
  onFollowUp?(text: string): void;
  /**
   * SEND NOW — Ctrl+X with words: interrupt the running turn (the main agent
   * only) and send this line at once. Only asked while `running`; otherwise
   * Ctrl+X is the plain send.
   */
  onSendNow?(text: string): void;
  /**
   * HOLD UNTIL DONE — Ctrl+Enter with words while a run is live: the line waits
   * until this turn is finished and every other queued line has been answered,
   * then goes as the next turn. Idle, Ctrl+Enter is the plain send; with no
   * seat it is the follow-up road.
   */
  onSendHeld?(text: string): void;
  /** Ctrl+X on an EMPTY box while a run is live and a line is queued: stop and
   *  send the queued line(s) now. */
  onSendQueuedNow?(): void;
  /** A queued bubble exists (gates the empty-box Ctrl+X). */
  hasQueued?: boolean;
  onStop(): void;
  /**
   * THE PAGE OUTBOX (ui/outbox.ts): how many lines this page is holding because
   * they were typed while a send was in flight. Draws the hint line under the
   * box, and arms ↑.
   */
  queuedCount?: number;
  /** …and how many "not sent" rows wait for the reader (a stop's hand-back, a
   *  refused send). Named separately in the hint: they never send on their
   *  own (Bugbot, PR #1323). ↑ reaches them too. */
  notSentCount?: number;
  /** ↑ in an EMPTY box pulls the newest parked line back to edit — Claude
   *  Code's "Press up to edit queued messages". Answers the words, or null when
   *  nothing is parked. */
  onPullQueued?(): string | null;
  /** ↑ in an EMPTY box with nothing parked here but a line the RUN holds
   *  (`hasQueued`): take the newest back out of the run's queue. The words come
   *  back through the restore seat (`restore`), so typing that started while
   *  the run was asked keeps them too. */
  onUnqueue?(): void;
  /** THIS SESSION'S OWN PROMPTS, oldest first — Claude Code's prompt history.
   *  ↑ on the first line of the box recalls the newest, ↑ again the one
   *  before; ↓ walks forward and, past the newest, hands the draft back. */
  history?: readonly string[];
  /** Notes or pictures alone are sendable, with no words at all (T:17903). */
  hasAttachments?: boolean;
  /**
   * THE SAME QUESTION, ASKED IN THE TICK THE SEND HAPPENS — and the reason it
   * needs a second spelling is that `hasAttachments` is a RENDER-TIME snapshot.
   *
   * ✓ Done (the bar's button and its ⌘↩ chord) commits the open note card and
   * presses `submitRef` inside ONE microtask: the store has the new note, React
   * has not painted, and the `submit` this ref still points at was built by the
   * last paint — when the round carried nothing. So the gate below refused a
   * send the reader had just asked for, and the mode machine disarmed anyway,
   * leaving the notes as chips with nothing sent (Akshil, 2026-09-17).
   *
   * A GETTER and not a value, because that is the whole point: it is called
   * here, not captured up there. Only the notes' side needs it — the tray's own
   * chips cannot appear inside a programmatic send the way a note can.
   */
  hasAttachmentsNow?(): boolean;
  /**
   * A CHIP IS STILL ATTACHING, so nothing leaves this box yet — the camera's
   * own `shotBusy` gate (T:11203), one level up.
   *
   * `hasAttachments` counts in-flight placeholders (they are chips the user can
   * see), but `take()` deliberately leaves a `pending` item in the tray for the
   * NEXT message. Sendable-because-of-chips plus taken-without-them is a
   * wordless Enter dispatching an EMPTY send, and a worded one going out
   * without the files it was written about (Bugbot, PR #1064).
   */
  attachPending?: boolean;
  /** A pending scheduled message closes the composer (`schedBlocked`, PR4). */
  blocked?: boolean;
  blockedPlaceholder?: string;
  /** Breakout pick mode: the box's hint while exchanges are being picked. */
  pickPlaceholder?: string;
  /** BREAKOUT PICK MODE: Send (Enter or the button) starts the breakout instead
   *  of sending. `canStart` false (nothing picked) refuses and keeps the words;
   *  `onStart` gets the trimmed words, spent like a sent message. */
  pickSubmit?: { canStart: boolean; onStart(text: string): void };
  /** Filled with a function that submits the box, for the selection bar's Start. */
  pickStartRef?: { current: (() => void) | null };
  /** ONE LINE UNDER THE BOX while `blocked`, for a block the placeholder
   *  cannot say alone — "Copilot is turned off in Preferences." plus the link
   *  (D17). The schedule's block has its own card and passes nothing. */
  blockedNote?: React.ReactNode;
  /** WHY the box is shut, for the When pill's tooltip and spoken name —
   *  ONE sentence with one author, so a reader refused by the button reads the
   *  same words as the card six pixels above it (T:17232-17250). */
  blockedReason?: string;
  /**
   * `annNavLocked` — a comment round or a walkthrough owns this page. T guards
   * every `.schedbtn` on `schedBlocked() || annNavLocked()` (T:12075, T:12099,
   * via `querySelectorAll`, so BOTH composers) and T:1470 dims both, because
   * leaving for `/tasks` mid-round strands the notes. Here that is the When
   * pill and a Send that would schedule (`submit`).
   *
   * Its own prop rather than folded into `blocked`, because the two are scoped
   * differently: `blocked` is chat-only (T:16851 — the landing card's copy is
   * never blocked, since there is no session holding queued work), while a
   * nav lock is about THIS PAGE and so applies to the landing composer too.
   */
  navLocked?: boolean;
  /** Why, for the seat's `title` and accessible name — `NAV_LOCKED_REASON`
   *  (T:6896). A refusal the reader cannot see the cause of is the failure
   *  Bugbot #1046 closed on the Back button's twin. */
  navLockedReason?: string;
  autoFocus?: boolean;
  /**
   * THE RAIL CARDS' COMPOSER (Akshil, 2026-11-07: "only for small windows …
   * it should let me type without expanding, and it will not expand unless we
   * click on model and effort, and then we don't close it after that unless
   * the window changes; and after typing more than the space it will expand
   * and not close"). The rail's list card and the favourite's card are too
   * short for the shelf to come and go under the reader's hands, so here
   * FOCUS NEVER OPENS THE CARD: the reader types in the one-line box. Two
   * things open it — a press on the model · effort label beside Send, or a
   * draft that no longer fits the line — and once open it STAYS open (no fold
   * on blur, on an outside press, or on a send) until the card shows another
   * chat (`smallCardShown` going false).
   */
  smallCard?: boolean;
  /** With `smallCard`: the card is showing THIS chat. False folds it back. */
  smallCardShown?: boolean;
  /**
   * NEVER FOLDS (Akshil, 2026-12-02: "the composer should be open in expanded
   * sidebar so it doesn't shift much when we switch between tasks"): the
   * workspace's right panel (WorkspacePanel ChatView) is a chat with room for
   * the whole card, and a card that folded each time the keyboard went to a
   * tab — and opened again as a task switch gave it the caret — moved the
   * transcript above it on every switch. Here the card is always open.
   */
  alwaysOpen?: boolean;
  /**
   * The panel's empty chat (ClaudeChat's Home in the host's panel, shown):
   * while the box holds words or files it tells the host's home-follows-tab
   * to leave the panel on this folder (`registerDraftHold`, D1663).
   */
  holdsPanelDraft?: boolean;
  // `focusRequest` IS GONE (Bugbot review of caef75eb1, LOW). It was the seat
  // for "a never-sent chat's row was pressed, put the caret in the box", and
  // that road went with the draft MOVE out of the Recent list — a press now
  // opens the record where it already lives. No host has passed it since, so
  // what was left was a prop, a `setGestured`, an effect and a ref that nothing
  // could raise.
  /** The landing card's kind-dependent placeholder (`homePlaceholderFor`,
   *  T:5392). Unset keeps the markup's own kind-free wording. */
  placeholder?: string;
  /** The chat box's placeholder while a card is open (D1583,
   *  `composerCardPlaceholder`): what a line typed now does to that card. */
  cardPlaceholder?: string;
  /** A secret card is open: the box's words are not saved as the chat's draft
   *  (they may be a password typed in the wrong place). */
  holdDraft?: boolean;
  /** A question owns the box (`ComposerAnswer`); unset: the chat's draft. */
  answer?: ComposerAnswer | null;
  /** The box's typing, caret and sends, for the typing guard
   *  (`composerTypingGuard.ts`): a card that lands mid-sentence is held. */
  onBoxActivity?: (what: "type" | "focus" | "blur" | "send") => void;
  /** No When pill — the box only ever sends now (an expert's chat). */
  noSchedule?: boolean;
  /** The model and effort pills say the pair but take no pick: the host fixes it (an expert's settings). */
  settingsFixed?: boolean;
  /**
   * Follow-ups the CLI never delivered, handed BACK to the box they were typed
   * in (`still_queued`, T:15911). `seq` is what re-delivers the same text (two
   * stops can strand the same words), and the text is APPENDED rather than
   * assigned by default, because the user may already be typing the next
   * thing.
   *
   * `replace: true` is the OTHER caller of this seat — a draft row pressed in
   * the Recent list (`ClaudeChat.onFillDraft`, bug report 2026-09-15: "make
   * sure text before it in composer is cleaned and only draft text is
   * there"). That row's whole content is about to become the box's whole
   * content, not a second sentence appended to whatever was there, so it asks
   * for the replacement this seat did not used to offer — including down to
   * an empty string, for a draft that is pictures with no words at all.
   */
  restore?: { text: string; seq: number };
  /** The textarea itself, for a host modal's `initialFocus` (TaskPeek, whose
   *  target used to be the iframe element). */
  boxRef?: React.MutableRefObject<HTMLTextAreaElement | null>;
  /**
   * T:8505 `annAutoSubmit` — the ONE programmatic send. A spoken walkthrough
   * ends by seeding the box with what was said before the first click and then
   * pressing send itself; ✓ Done does the same with no words at all.
   *
   * T reaches for `form.requestSubmit()`, which cannot work here: the composer's
   * text is React state and only this component can read it. So the seat is
   * handed out instead — filled while this composer is mounted, nulled when it
   * goes, which is also what makes it honest about WHICH composer is on screen
   * (home or chat, never both).
   *
   * SEEDED, and that is finding 3's whole fix: the caller hands the words IN
   * (`submitRef.current(intro)`) and they are folded into the box's own text
   * for this one send. They used to be written through the `restore` seat — a
   * STATE write — and the send pressed from a `setTimeout(0)`, which could run
   * before React had applied it: the notes went out with an empty box and the
   * sentence that introduced them was lost (Bugbot, PR #1074). The answer says
   * whether the send happened, so a caller whose send was refused can put the
   * words back in the box instead of dropping them.
   */
  submitRef?: React.MutableRefObject<((seed?: string) => boolean) | null>;
  /** Words for the box from outside it, put in as the mic's are: at the caret,
   *  nothing sent. On the landing card too, where `restore` is not passed. */
  insertRef?: React.MutableRefObject<((text: string) => void) | null>;
  /**
   * THE SEND WINDOW — READ FOR THE BUTTON'S TITLE ONLY. `submit` used to refuse
   * on it (a `busyRef` the parent set in the same tick), silently, and the
   * words stayed in the box: the reader typed on and the next Enter sent two
   * messages as one (multi-send QA 2026-09-19). The parent now PARKS a line
   * that arrives while the window is open (`ClaudeChat.dispatchSend` →
   * `ui/outbox.ts`), so Enter always leaves the box and this flag only names
   * the window for the tooltip.
   */
  sendBusy?: boolean;
  /** The column whose width the ladder measures against. */
  columnRef?: React.RefObject<HTMLElement | null>;
  /** Chips above the box: attachments (PR2), annotations (PR3). */
  chips?: ReactNode;
  /**
   * THE TRAY ITSELF, for the scheduler handoff's other half. `chips` is what it
   * LOOKS like and `hasAttachments` is whether there is one; Schedule needs the
   * list, because what travels to the task form is a copy of every file in it
   * (owner E2E R1, F4 (2026-09-10)). A function, read at Continue time, for the
   * reason `draft` is one.
   */
  attachments?(): readonly Attachment[];
  /**
   * …and the way back, which ONLY A SESSION'S COMPOSER has: the paths a stored
   * record carries, handed to the tray when that record is seeded into the box
   * on mount (or adopted from another tab). These are task-shots-resident real
   * paths, so this is `addPaths`' errand — no upload, thumbnails through
   * /api/fs/raw.
   *
   * A session-less composer (`new:<file>`) never calls it: its record is an
   * Upcoming row, and "Back to chat" from that card lands on a CLEAN box
   * (Akshil, 2026-09-16).
   *
   * IT MAY ANSWER WITH A PROMISE, and the host's does: `addPaths` commits the
   * chips past an await, and the box holds its autosave until that has landed
   * (`restoreTray`, Bugbot 4027549715). A host that restores synchronously —
   * and every test double — may go on returning nothing.
   *
   * THE PROMISE MAY RESOLVE WITH A REVERT — the host's does, straight off
   * `addPaths`' own answer (`useAttachments.ts`): a function that undoes
   * exactly what THIS call put in the tray, and nothing else. `restoreTray`
   * below calls it, instead of `onDiscardAttachments`, when this particular
   * restore turns out to be stale — a newer one already got there first, and
   * the whole-tray wipe would have taken its files too (Bugbot 4028927464).
   */
  onRestoreAttachments?(paths: string[]): void | Promise<void | (() => void)>;
  /** Empty the tray. What an answered "unsent message" question does to the
   *  files, what adopting a record from elsewhere does to them, and what the
   *  Schedule hop does once they are on the card — the way `take()` does it on
   *  Send. */
  onDiscardAttachments?(): void;
  /**
   * ⌘V of a picture or a file (T:11719 `shotPasteHandler`). The handler decides
   * whether the paste was an attachment — a paste of WORDS must reach the box,
   * and stealing an ordinary paste in a composer the user types in all day would
   * be a far worse bug than never having had the feature.
   */
  onPaste?: React.ClipboardEventHandler<HTMLTextAreaElement>;
  /**
   * THE PAPERCLIP (AttachButton; owner, 2026-11-09): files picked from the
   * system picker, handed to the same road as a paste or a drop. Absent: no
   * button (a host with no attachment tray).
   */
  onAttachFiles?(files: File[]): void;
  /**
   * THE MIC (MicButton; owner, 2026-11-19: "add mic to task exactly like the
   * bots"): this machine can record, so the box takes dictation — a press
   * records, a second press stops, and the words land at the caret for
   * review. Absent or false: no button ("absent beats dead", the rule the
   * paperclip and the camera seat follow).
   */
  dictate?: boolean;
  /** A spoken walkthrough whose words never came (D1825), said in the seat the
   *  mic's own failure uses. */
  walkthroughFailed?: VoiceFailedBannerProps | null;
  /**
   * THE CAMERA'S OLD SEAT, immediately left of Schedule (T:4166-4171). The
   * screenshot button lived here as a pill and moved into the `#anncta` strip on
   * 2026-08-27 because it acts on the PREVIEW rather than on this draft — so
   * `ClaudeChat` passes nothing and the seat stands empty. It stays a seat
   * because the row's fit is MEASURED: a control appearing here changes what
   * fits, and the revision below is what re-prices the row when it does.
   */
  camera?: ReactNode;
  /**
   * THE CARD'S FIRST ROW, above the box (PlaceSwitchRow: the chat is for
   * another place than the active tab's). The card grows from the top; the
   * box and the tool row stay where they were.
   */
  lead?: ReactNode;
  /**
   * Anything OUTSIDE this row whose arrival changes the row's geometry — the
   * chip row growing, the camera seat filling. T watches for those with a
   * MutationObserver on the rows' subtree `hidden` and on the body/chat classes
   * (T:12455-12474); in React they arrive as a re-render, so the caller bumps
   * this instead (inventory 03 §G, and `useRowFit`'s `revision`).
   */
  fitRevision?: unknown;
  /** The landing's own lists navigate through it (`Home`); the composer itself
   *  no longer leaves the page (its calendar hop went on 2026-11-29). */
  onNavigate?(url: string): void;
  /**
   * THE UPCOMING DRAFT THIS BOX HOLDS while there is no session (Akshil,
   * 2026-09-17). The landing composer is where the folder's newest draft lives:
   * `ClaudeChat` picks it off the listing, hands its key and stored form here,
   * and hides that one row from the list underneath. Words typed here are
   * saved under this key when the page loses focus, when the box is swapped to
   * another draft, and when this composer unmounts — never per keystroke. An
   * empty box on any of those moments deletes the record.
   */
  heldKey?: string | null;
  heldForm?: (TaskDraftForm & { version?: number }) | null;
  /** Non-zero when the held draft was HANDED here by the rail card's Open
   *  (`held-draft-handoff`) — a new number per handoff. Only then does the When
   *  pill take the draft's time; a draft the landing picked itself brings its
   *  words alone. */
  heldHanded?: number;
  /** The held record was deleted elsewhere (its row trashed on the Tasks
   *  page): the box has emptied itself, and the host should hold a fresh key. */
  onHeldGone?(): void;
  /**
   * THE FOLDER'S SLASH COMMANDS (SPEC C-3), as the agent's `commands` action
   * listed them. The menu adds the local ones itself. `null`/absent = not
   * fetched yet: the menu still lists the local commands.
   */
  slashCommands?: readonly CommandRow[] | null;
  /**
   * A LOCAL COMMAND WAS SENT (`/clear`, `/model`, `/effort`, `/worktree`,
   * `/tasks` — `protocol/commands.LOCAL_COMMANDS`). The box is emptied first,
   * then this runs, and `onSend` never does. Answer `false` to refuse it (a bad
   * argument): the words go back in the box. `/help` never reaches here — it
   * opens this composer's own menu.
   *
   * ABSENT = no slash-command handling at all: no menu, and a `/clear` is sent
   * to the CLI as typed, exactly as before.
   */
  onLocalCommand?(cmd: ClassifiedCommand): boolean | void;
}

/** EVERYTHING THERE IS TO LOSE IN A COMPOSER: the words, and how many files are
 *  in the tray. It is the pair `dirty` is made of, and the latch a deliberate
 *  clear leaves behind reads it — see `spent`.
 *
 *  TWO FIELDS RATHER THAN ONE STRING (Bugbot 4036328238). The halves come from
 *  two different pieces of state — `text` is this component's, the tray is the
 *  host's — and they land in separate renders, so a render is routinely stale in
 *  one and fresh in the other. A single comparable value can only answer "is all
 *  of this the spent box", and answered "no" to a render that had emptied one
 *  half and was still showing the other: the latch came off, and the still-stale
 *  half went straight into the mirrors the unmount save reads. */
interface BoxShape {
  text: string;
  files: number;
}
const boxShape = (words: string, files: number): BoxShape => ({
  text: words,
  files,
});

/**
 * WHICH HALVES OF THIS RENDER ARE THE READER'S AGAIN, given the box that was
 * spent (`null` = nothing was, so both are).
 *
 * A half is fresh when it has MOVED ON from what was spent — and, since
 * 2026-09-17, also when the spent half was EMPTY (Bugbot 4036599549). The
 * latch exists to keep a render older than the clear from handing the spent
 * words or the spent chips back to the mirrors; a half that held nothing when
 * the box was spent has nothing to hand back, because the stale render and the
 * cleared box say the same thing about it. Read as "differs only", a
 * picture-only send (no words) or a clear of a box with no files left that half
 * latched for good: the pair never both came fresh, `spent` never released, and
 * attaching the same number of files without typing was dropped in silence by
 * the unmount save.
 *
 * Exported so the rule can be read at the desk rather than inferred from a
 * render (`Composer.test.tsx`); it is a pure function of the three values.
 */
export function freshBox(
  latched: BoxShape | null,
  text: string,
  files: number,
): { text: boolean; tray: boolean } {
  if (!latched) return { text: true, tray: true };
  return {
    text: !latched.text || latched.text !== text,
    tray: !latched.files || latched.files !== files,
  };
}

export function ComposerCard({
  variant,
  tasksChip,
  file,
  sessionId,
  controls,
  status,
  context,
  runId,
  onSend,
  onFollowUp,
  onSendNow,
  onSendHeld,
  onSendQueuedNow,
  hasQueued,
  onStop,
  queuedCount,
  notSentCount,
  onPullQueued,
  onUnqueue,
  history,
  hasAttachments,
  hasAttachmentsNow,
  attachPending,
  blocked,
  blockedPlaceholder,
  pickPlaceholder,
  pickSubmit,
  pickStartRef,
  blockedNote,
  blockedReason,
  navLocked,
  navLockedReason,
  autoFocus,
  placeholder,
  cardPlaceholder,
  holdDraft = false,
  answer: answerProp = null,
  onBoxActivity,
  noSchedule = false,
  settingsFixed = false,
  restore,
  boxRef: hostBoxRef,
  submitRef,
  insertRef,
  sendBusy,
  columnRef,
  chips,
  attachments,
  onRestoreAttachments,
  onDiscardAttachments,
  onPaste,
  onAttachFiles,
  dictate,
  walkthroughFailed,
  camera,
  lead,
  fitRevision,
  heldKey,
  heldForm,
  heldHanded,
  onHeldGone,
  slashCommands,
  onLocalCommand,
  smallCard: smallCardProp = false,
  smallCardShown = false,
  alwaysOpen = false,
  holdsPanelDraft = false,
}: ComposerCardProps) {
  // THE LABEL IS THE DOOR, so the mode needs one: a settled chat with no model
  // to name (no label drawn) falls back to the ordinary focus-opens card.
  // While the pills are still settling the line stays folded — briefly.
  const smallCard = smallCardProp && (controls.ready === false || !!controls.model);
  // WHAT IS IN THE BOX DEPENDS ON WHETHER THERE IS A CONVERSATION BEHIND IT —
  // the one fork this file has, and every rule below hangs off it (see "THE
  // DRAFT, AND THE TWO BOXES THAT KEEP ONE DIFFERENTLY").
  const [text, setText] = useState("");
  /** A question owns the box (D1583): only the chat box, and never while a
   *  breakout pick or a schedule block has it. */
  const answer = variant === "chat" && !pickSubmit && !blocked ? answerProp : null;
  const answerRef = useRef(answer);
  answerRef.current = answer;
  /** What the box shows: the question's answer, else the chat's draft. */
  const shown = answer ? answer.text : text;
  /** This box, on the draft echo channel (`echoDraftText`). */
  const [echoToken] = useState(() => ({}));
  const restoreAttachments = useRef(onRestoreAttachments);
  restoreAttachments.current = onRestoreAttachments;
  const { ref: boxRef, grow } = useAutoGrow(shown);

  /**
   * IDLE UNLESS THE READER IS IN IT (Akshil, 2026-09-16: "on load when not
   * active, single line with only the placeholder and send; when we click it
   * becomes active and smooths into the current layout; when I click outside
   * it is not active, even if there is text inside").
   *
   * The chat's composer is ONE LINE — the box and Send — whenever the reader's
   * attention is elsewhere, and the full card while they are in it. "In it"
   * is FOCUS inside the form (`within`, from the form's own focus/blur) —
   * however it got there. There used to be a second guard, a pointer or key
   * on the card (`gestured`), so that `autoFocus` on arrival did not open the
   * card by itself; it is gone (Akshil, 2026-09-21: "when I click Open from
   * the Tasks sidebar peek to the Explorer, it should be in expanded view
   * because it was focused"). A box with the caret in it is a box the reader
   * is in, and a card that is focused but folded reads as broken. A blur that
   * leaves the form folds the card back — with the draft still in the box,
   * one line of it showing.
   *
   * `active` is DERIVED and the card's furniture is never hidden while it is
   * needed: a run in progress keeps Stop reachable (Send and Stop are one
   * button, which the folded line keeps), and a block banner over the box
   * keeps the card open so the disabled controls it explains are in view. The
   * landing card (`variant === "home"`) never folds.
   */
  const [within, setWithin] = useState(false);
  // FOCUS ON SEND IS NOT "IN THE CARD" (Akshil, 2026-09-16: "send button
  // should work without making the whole chat active"): a press on it sends —
  // or stops — from the idle line and leaves it idle, and the focus a browser
  // gives a pressed button is not the reader reaching for the card. Focus on
  // anything else in the form is.
  const onFormFocus = useCallback((ev: React.FocusEvent<HTMLFormElement>) => {
    if ((ev.target as Element | null)?.closest?.(".c-send, .c-taskschip, .c-tasks-pop")) return;
    setWithin(true);
  }, []);
  /**
   * …AND NOT THE POINTER. A mouse resting on the folded line used to open the
   * card (2026-09-21) — removed (Akshil, 2026-10-05: "when we hover over
   * composer we show it in expanded view, let's remove that change"). Focus
   * is the one thing that opens it; the pointer passing over the line on its
   * way to the transcript left a card bouncing open and shut.
   */
  const formRef = useRef<HTMLFormElement | null>(null);
  /**
   * …AND A PRESS OUTSIDE FOLDS IT EVEN WHEN FOCUS DOES NOT MOVE (Akshil,
   * 2026-09-16: in the Explorer's side panel "it becomes active, doesn't
   * become inactive when I click outside"). The Explorer's listing keeps the
   * keyboard where it is on a press — its rows are not focusable and it does
   * not take focus itself — so the textarea never blurs and `onFormBlur` never
   * runs. Focus is one read of "the reader left"; the pointer is the other.
   * Listened on the document only WHILE the card is open, and a press inside
   * the form or inside a surface the form opened does not count.
   */
  // THE RAIL CARDS (`smallCard`): `opened` is the whole of "in it" there —
  // set by the label or by a draft past the line, cleared only when the card
  // stops showing this chat.
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (smallCard && !smallCardShown) setOpened(false);
  }, [smallCard, smallCardShown]);
  const active = variant === "chat" && (alwaysOpen || (smallCard ? opened : within));
  /** A pointer is down somewhere in the document / a fold was decided during
   *  that press and waits for its click — see the effect below. */
  const pressRef = useRef(false);
  const foldPendingRef = useRef(false);
  useEffect(() => {
    if (!active || smallCard || alwaysOpen) return;
    const form = formRef.current;
    if (!form) return;
    const doc = form.ownerDocument;
    // DECIDED ON THE PRESS, APPLIED ON THE CLICK (Akshil, 2026-10-06: "force
    // start takes 2 clicks"). Folding the moment the mouse went down shrank the
    // card UNDER the pointer: the waiting card sits right above this form, so
    // the button being pressed slid down before the mouse came up and the click
    // landed on nothing — every control near the composer needed two presses
    // while the card was open. The press still decides (the pointer, not focus,
    // is the read of "the reader left"); the fold waits for the click, whose
    // target was fixed when the mouse came up, so the pressed control gets its
    // click first. `onFormBlur` defers the same way while a press is in flight
    // (`pressRef`): a focusable control takes focus on mouse-down in Chromium,
    // and that blur used to be a second road to the same early fold. A press
    // with no click after it (a drag, a cancelled pointer) settles on the
    // pointer-up instead, one task later than the click would have come.
    const onDocPointerDown = (ev: PointerEvent) => {
      const t = ev.target as Element | null;
      pressRef.current = true;
      foldPendingRef.current = !!t && !form.contains(t) && !t.closest?.(POPUP_SURFACE);
    };
    const settle = () => {
      pressRef.current = false;
      if (!foldPendingRef.current) return;
      foldPendingRef.current = false;
      setWithin(false);
    };
    let timer = 0;
    const onDocPointerUp = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(settle, 0);
    };
    doc.addEventListener("pointerdown", onDocPointerDown, true);
    doc.addEventListener("click", settle, true);
    doc.addEventListener("pointerup", onDocPointerUp, true);
    doc.addEventListener("pointercancel", onDocPointerUp, true);
    return () => {
      window.clearTimeout(timer);
      doc.removeEventListener("pointerdown", onDocPointerDown, true);
      doc.removeEventListener("click", settle, true);
      doc.removeEventListener("pointerup", onDocPointerUp, true);
      doc.removeEventListener("pointercancel", onDocPointerUp, true);
    };
  }, [active, smallCard, alwaysOpen]);
  const onFormBlur = useCallback((ev: React.FocusEvent<HTMLFormElement>) => {
    // Focus moving BETWEEN the form's own controls is a blur too; only one
    // that leaves the form is a leave.
    const next = ev.relatedTarget as Element | null;
    if (next && ev.currentTarget.contains(next)) return;
    // …AND A SURFACE THE FORM OPENED IS STILL THE FORM (Akshil, 2026-09-16:
    // "when I click inside the active composer, like a dropdown or Schedule
    // task, it should stay active"). The pill selects and the Schedule confirm
    // are Base UI popovers, PORTALED to the body, so focus moving into one of
    // them is a blur that leaves the form's subtree while the reader is still
    // in the composer. Two reads say so: the focus went into a popup or
    // dialog, or it went nowhere (a press on the popup's own padding) while a
    // popup is up. The popup hands focus back to its trigger when it closes,
    // which is inside the form again, so nothing here has to un-fold later.
    if (next && next.closest(POPUP_SURFACE)) return;
    if (!next && ev.currentTarget.ownerDocument.querySelector(POPUP_SURFACE)) return;
    // Mid-press, the fold waits for the click (see the pointer effect above).
    if (pressRef.current) {
      foldPendingRef.current = true;
      return;
    }
    setWithin(false);
  }, []);

  // ---- THE DRAFT, AND THE TWO BOXES THAT KEEP ONE DIFFERENTLY -------------
  //
  // The key is the session, or `new:<file>` while the chat has not got one yet
  // (chatDraftKey) — the same key the Tasks card edits the record under, so a
  // draft made here and a draft opened there are one record with one name.
  //
  // AND THE KEY IS ALSO WHICH RULE THIS BOX LIVES BY (Akshil, 2026-09-16):
  //
  //   * ON A SESSION — a finished task, a blocked one, a run in progress, an
  //     archived conversation — this composer is WHERE that chat's unsent
  //     message is. The ✎ Draft chip on the row points at it and nothing else
  //     shows it, so the box has to hold what was left in it. Everything the
  //     draft ever did stands: it seeds from the record on mount, autosaves 600
  //     ms after the last keystroke, flushes on blur and on `pagehide`, adopts
  //     what another tab wrote, empties when the record goes, and its Send
  //     spends the draft. Nothing asks on the way out, because nothing here is
  //     ever unsaved.
  //   * WITH NO SESSION YET there is no chat for a record to be the unsent
  //     message OF — what the words would become is an UPCOMING ROW on the Tasks
  //     card, and a box that autosaved into that list minted a task out of every
  //     half-typed thought. So this one writes nothing on its own and opens
  //     empty, and the single moment its words can be lost — leaving — asks the
  //     question instead ("Unsent message": save as draft, discard, cancel), with
  //     `beforeunload`/`pagehide` under it.
  //
  //     AND WHAT IT SAVES IS A TASK DRAFT, `draft:<id>`, minted fresh every time
  //     (`composerTaskDraft`; Akshil, 2026-09-16). It used to be this box's
  //     `new:<file>` key — one record per FOLDER — so the second thing the
  //     reader saved out of a folder landed on top of the first. `draftKey`
  //     below is therefore only the SESSION road's key now; the other road never
  //     writes under it, and nothing else in this app does either.
  const draftKey = sessionId ? chatDraftKey(sessionId, file) : (heldKey ?? "");
  /** Which of the two rules above is in force. */
  const hasSession = !!sessionId;
  /** Is there a record to mirror into at all — a session's, or the held draft's. */
  const hasKey = !!draftKey;
  const onHeldGoneRef = useRef(onHeldGone);
  onHeldGoneRef.current = onHeldGone;
  /** THE SEND WINDOW, AS `submit` READS IT. `submit` is handed out through
   *  `submitRef` (✓ Done, the walkthrough), and a seat installed before the
   *  window opened would otherwise read a stale `false` and let a wordless
   *  round through into the parked road (Bugbot round 2, PR #1323). The same
   *  render-time ref every other out-of-render read here uses. */
  const sendBusyRef = useRef(!!sendBusy);
  sendBusyRef.current = !!sendBusy;
  const heldFormRef = useRef(heldForm);
  heldFormRef.current = heldForm;
  // …and the same fact for the handlers that were built before this render.
  const hasSessionRef = useRef(hasSession);
  hasSessionRef.current = hasSession;
  // What the box holds RIGHT NOW, for everything that runs outside a render:
  // the async seed below, the conflict rule, the leave guard, `pagehide` and the
  // unmount all fire from closures built several keystrokes ago.
  // …mirrored below, beside `dirtyRef`, rather than here: the two say one
  // thing between them and a clear has to be able to survive both (`spent`).
  const textRef = useRef(text);
  /**
   * WHAT THE BOX HELD WHEN IT WAS LAST EMPTIED ON PURPOSE, or null — and the
   * mirrors are written PAST it (bug report, 2026-09-17: ONE "Save as draft"
   * press, TWO Upcoming rows holding the same sentence under two ids).
   *
   * `clearComposer` and `submit` empty `textRef`/`dirtyRef` SYNCHRONOUSLY and
   * queue `setText("")` at ordinary priority. Anything that renders this
   * subtree at a HIGHER priority before React flushes that queue re-runs this
   * body with `text` still holding the spent words — a lower-priority update is
   * left in the queue rather than applied early — and `ClaudeChat` keeps the
   * whole conversation in a `useSyncExternalStore`, whose every emit (a poll
   * landing, a run tick, a controller notice) is exactly such a render. The
   * unconditional mirrors then put the words AND the dirty flag back on a box
   * the reader had already answered for, and the unmount behind the navigation
   * filed them a second time — under a SECOND id, because the same clear had
   * blanked `unsentId` (`mintUnsentId`).
   *
   * So a clear latches what it spent, and a render still showing exactly that
   * is read as the stale render it is. The latch is the whole SHAPE `dirty` is
   * made of — the words and how many files are in the tray — because the tray
   * is the host's own state and lags a clear the same way. Everything that puts
   * something into the box un-latches first, so a sentence typed twice is never
   * mistaken for the one already filed.
   *
   * HALF BY HALF, AND THE LATCH COMES OFF LAST (Bugbot 4036328238). The two
   * halves arrive in different renders, so each is believed on its own: a half
   * that still reads exactly what was spent is refused, a half that has moved on
   * is mirrored, and only a render whose BOTH halves have moved on puts the box
   * back in charge. Judging the pair as one value let the first half to empty
   * release the latch and wave the other, still-stale, half through.
   */
  const spent = useRef<BoxShape | null>(null);
  // WHERE THE ↑/↓ WALK STANDS in `history` (null = not walking) and the words
  // the box held before the first ↑, for ↓ to hand back. Refs, not state: a
  // keystroke reads and moves them in the same tick, and nothing renders off
  // them. A new prompt landing in `history` ends the walk (effect below).
  const histIdx = useRef<number | null>(null);
  const histDraft = useRef("");
  useEffect(() => {
    histIdx.current = null;
  }, [history?.length]);
  const draftKeyRef = useRef(draftKey);
  const holdDraftRef = useRef(holdDraft);
  holdDraftRef.current = holdDraft;
  draftKeyRef.current = draftKey;
  const discardAttachments = useRef(onDiscardAttachments);
  discardAttachments.current = onDiscardAttachments;
  const trayRead = useRef(attachments);
  trayRead.current = attachments;
  const fileRef = useRef(file);
  fileRef.current = file;
  /**
   * WHICH SET OF WORDS THIS BOX IS ON — a counter, bumped every time the box is
   * emptied ON PURPOSE (Bugbot 4027549698).
   *
   * The seed's GET is the one thing in this file that paints the box from an
   * answer older than the box itself. It used to be judged by a single
   * question — "is the box empty?" — and a Send, a Discard or an adopted
   * deletion is EXACTLY a box that has just become empty, so an answer landing
   * a moment later repainted the sentence that had just been spent. `gone` then
   * read the restored words as a reader typing a follow-up and kept them.
   *
   * A counter rather than a flag because the same box can go through this
   * several times, and the seed has to compare against the episode it was
   * dispatched IN, not against "has anything ever happened".
   */
  const episode = useRef(0);
  /**
   * A SCHEDULED SEND IS IN FLIGHT, AND THIS BOX IS FROZEN WHILE IT IS
   * (Bugbot 4034977395, first written for the calendar's hop).
   *
   * Send with a time picked copies the tray into the task-shots dir a round
   * trip at a time and only then creates the task. Send, the leave dialog's
   * Save and Discard, a second Send: each of them would spend or re-file the
   * very words that request is carrying. One set of words, one gesture at a
   * time.
   *
   * The ref is what the out-of-render handlers read (`submit`, the leave guard);
   * the state is what dims the controls.
   */
  const [hopping, setHopping] = useState(false);
  const hoppingRef = useRef(false);
  hoppingRef.current = hopping;
  /**
   * THE RECORD A RESTORED TRAY IS STILL FILLING FROM, or null (Bugbot
   * 4027549715).
   *
   * Seeding and adopting hand the tray real paths through `onRestoreAttachments`
   * → `addPaths`, which only commits PAST AN AWAIT — so the render that paints
   * the restored words still has an EMPTY tray, and the autosave behind it
   * pushed those words with no files and persisted the wipe before the chips
   * landed. While this is set nothing is written, and the baseline is put back
   * to the record itself: the change is still owed, so the first render after
   * the tray fills carries the whole draft rather than nothing at all.
   */
  const heldBase = useRef<{ text: string; attachments: DraftAttachment[] } | null>(null);
  const restoring = useRef(0);
  /** Hand the tray a record's paths and hold autosave until they are IN it. */
  const restoreTray = useCallback(
    (files: readonly DraftAttachment[], base: { text: string; attachments: DraftAttachment[] }) => {
      if (!files.length) return;
      restoring.current += 1;
      heldBase.current = base;
      // WHAT THIS HOLD IS ABOUT, latched at dispatch (Bugbot 4028710588): the
      // key it names and the episode the box was on when it opened — the same
      // two questions the seed's text path asks of its own await.
      const key = draftKeyRef.current;
      const era = episode.current;
      const done = () => {
        restoring.current = Math.max(0, restoring.current - 1);
        if (!restoring.current) heldBase.current = null;
      };
      // The prop may answer with nothing at all (a host that restores
      // synchronously, every test double), and a hold nobody ever releases is
      // an autosave that never speaks again — so the sync answer releases here.
      const back = restoreAttachments.current?.(files.map((a) => a.path));
      if (back && typeof (back as Promise<void | (() => void)>).then === "function") {
        void (back as Promise<void | (() => void)>).then((revert) => {
          // ABORT: a Send, an adopted delete, or a key change already moved
          // this box past the episode this hold was about (Bugbot 4028710588).
          // `addPaths` commits past its own await, so landing here at all is
          // exactly a spent draft's files coming back into the tray — put
          // right back out, and nothing is said to the syncer about them.
          //
          // ONLY WHAT THIS CALL ADDED, and NEVER `discardAttachments` (Bugbot
          // 4028927464): a NEWER restore — another seed, an adopted record —
          // can be sitting in the same tray right now, its own files already
          // landed or still on the way, and the whole-tray wipe took those
          // too, on top of bumping the epoch out from under its own pending
          // `addPaths`. `revert` is this call's own undo and touches nothing
          // else.
          if (
            draftKeyRef.current !== key ||
            episode.current !== era ||
            peekDraftSyncer(key)?.isGone()
          ) {
            revert?.();
          }
          done();
        }, done);
      } else {
        done();
      }
    },
    [],
  );

  // ONCE PER KEY, and never killed by a cleanup. The first shape latched a
  // single "seeded" ref AND flipped an `alive` flag in the effect's cleanup;
  // the two together lost every draft (owner E2E flow D, 2026-09-11): the
  // key changes once on most mounts (the session id lands a render after the
  // box does, `new:<file>` → `<session>`), so the cleanup killed the fetch in
  // flight and the latch refused the re-run. Now each key fetches once, a
  // late answer is judged only by whether the box is still empty, and a
  // StrictMode double mount costs one duplicate GET whose second answer is a
  // no-op `setText` of the same words.
  const seededKeys = useRef<Set<string>>(new Set());
  /**
   * A DRAFT THAT LANDED HAS TO TAKE THE KEYBOARD (Akshil QA, 2026-09-14).
   *
   * Pressing a never-sent chat's row in the Recent list is a promise that the
   * next Enter sends those words — and it was not kept: the box filled and
   * `document.activeElement` stayed on `<body>`. The mount effect below fires
   * `autoFocus` when the composer APPEARS, which on that road is before the
   * draft's GET has answered, and the commit that paints the restored text
   * (plus the auto-grow relayout behind it) can leave the caret nowhere.
   *
   * So the seed says when it landed and the focus is taken THEN, at the end of
   * the text — a caret in the middle of a restored sentence is its own small
   * bug. A counter rather than a flag, because a key change (`new:<file>` →
   * `<session>`) can seed twice in one composer's life.
   */
  const [seededAt, setSeededAt] = useState(0);
  useEffect(() => {
    // ONLY A SESSION'S COMPOSER READS. A `new:<file>` box seeding from its
    // record would paint an Upcoming row back into a chat the reader had just
    // opened fresh, which is the thing the session-less rule exists to stop.
    if (!hasKey) return;
    // THE HELD DRAFT SEEDS FROM THE ROW IT WAS PICKED OFF — no GET: the
    // listing already carries the whole stored form (`_draft_row.form`). Every
    // key change seeds again (a swap back to a draft held earlier is a fresh
    // read of it), which the layout effect below makes safe by emptying the box
    // first. The mirrors are written HERE, synchronously, so the effects that
    // run after this one — the tray copy, the autosave — already read the new
    // draft's words and state nothing stale under the new key.
    if (!hasSession) {
      const form = heldFormRef.current;
      if (!form) return;
      if (textRef.current) return;
      const files = form.attachments ?? [];
      const words = joinDraft(form.title, form.description);
      const base = heldFormOf(form, words, form.target || (fileRef.current ?? ""), files);
      baseFormRef.current = base;
      carriedRef.current = files;
      textRef.current = words;
      trayDraftRef.current = files;
      typedRef.current = false;
      heldShownRef.current = typeof form.version === "number" ? form.version : undefined;
      // THE ROW'S VERSION IS THIS PAGE'S VERSION: the first save states it as
      // `If-Match`, so it lands as an edit of this record rather than a 409
      // against a record this page "had never seen" (live repro, 2026-09-17).
      if (typeof form.version === "number") rememberDraftVersion(draftKey, form.version);
      draftSyncer(draftKey).seedTask(base);
      restoreTray(files, { text: words, attachments: files });
      if (words) {
        spent.current = null;
        setText(words);
        autosaveRef.current.reset({ text: words, attachments: files });
        grow();
        setSeededAt((n) => n + 1);
      }
      return;
    }
    if (seededKeys.current.has(draftKey)) return;
    seededKeys.current.add(draftKey);
    // Words typed before the GET answered are the reader's and outrank it.
    if (textRef.current) return;
    // …AND SO DO WORDS ANOTHER BOX ON THIS PAGE HOLDS FOR THE CHAT (the rail
    // card's, opened here with Open): they are newer than any record a save
    // moment has written yet. An emptied box says the same — nothing to seed.
    const local = localDraftText(draftKey);
    if (local !== undefined) {
      if (local) {
        spent.current = null;
        textRef.current = local;
        setText(local);
        autosaveRef.current.reset({ text: local, attachments: trayDraftRef.current });
        grow();
        setSeededAt((n) => n + 1);
      }
      return;
    }
    // WHAT THIS READ IS ABOUT, latched at dispatch: the key it names and the
    // set of words the box was on when it went out (Bugbot 4027549698).
    const key = draftKey;
    const era = episode.current;
    void fetchChatDraft(key).then((saved) => {
      // THREE ANSWERS, TWO OF WHICH ARE "LEAVE IT EMPTY": `undefined` is a read
      // that FAILED (offline, the server restarting) and `null` is a key with no
      // record. Neither may touch the box, and neither is told to the syncer —
      // a failed read that seeded an empty state would be this client claiming
      // to know what the server holds.
      if (!saved) return;
      // AND IT IS STILL THIS BOX, ON THESE WORDS, ON A RECORD THAT EXISTS
      // (Bugbot 4027549698). "Is the box empty?" was the whole test, and an
      // empty box is precisely what a Send, a Discard and a remote delete leave
      // behind — so an answer that had been in the air across one of them
      // repainted words the reader had already spent, and `gone` then kept them
      // as a follow-up. Three questions, one per way that can happen:
      //
      //   * the key moved on (`new:<file>` → the session it was just given),
      //   * the box was emptied on purpose since this read went out (`episode`),
      //   * this page has since said the record should not exist (`isGone`) —
      //     which is the Send's own DELETE, and the trash's, and covers the
      //     version this answer names being one already spent.
      if (draftKeyRef.current !== key) return;
      if (episode.current !== era) return;
      if (peekDraftSyncer(key)?.isGone()) return;
      // WORDS TYPED WHILE THE FETCH WAS IN FLIGHT outrank anything it can
      // answer (design.md: "a composer that is focused ignores incoming draft
      // updates"). The test is the words, NOT the caret: `autoFocus` below puts
      // the caret in the box on mount, before any fetch can answer.
      if (textRef.current) return;
      const files = saved.attachments ?? [];
      // THE TRAY FIRST, because the hold it takes has to be up before the
      // autosave behind the `setText` below can speak (Bugbot 4027549715).
      // These are real paths, so they are registered rather than uploaded.
      restoreTray(files, { text: saved.text ?? "", attachments: files });
      if (saved.text) {
        // A seed is words going IN, so the stale-render latch stands down for
        // them the way it does for a keystroke (`spent`).
        spent.current = null;
        setText(saved.text);
        // Restored words are already the server's words: tell the hook (so the
        // box coming back is not a change) and the syncer (so it is not a write).
        autosaveRef.current.reset({ text: saved.text, attachments: files });
        draftSyncer(key).seedText(saved.text, files);
        grow();
        // …and the caret goes in after them (see `seededAt`).
        setSeededAt((n) => n + 1);
      }
    });
  }, [hasKey, hasSession, draftKey, grow, restoreTray]);

  // What the tray holds, in the draft's own three fields. Read during render
  // because `attachments()` is a plain read of the host's state (ClaudeChat
  // passes `() => attach.items`), and `pending`/`view`-less chips are left out
  // because a chip still uploading names no file yet.
  const trayDraft: DraftAttachment[] = attachments
    ? attachments()
        .filter((a) => !a.pending && !!a.view)
        .map((a) => ({
          path: a.view as string,
          name: a.name || (a.view as string),
          // Anything that is not a picture wears the glyph, the same floor a
          // stored record's own rows carry.
          kind: a.kind === "image" ? "image" : "file",
        }))
    : [];
  const trayDraftRef = useRef(trayDraft);
  /**
   * THE MIRRORS, WRITTEN HALF BY HALF PAST THE LATCH (`spent`, Bugbot
   * 4036328238) — and ALL of them, which is the other half of that bug: the
   * tray mirror used to be written here unconditionally, so a stale render
   * handed the spent files to the unmount save and to the session-flip effect
   * however carefully the words were guarded.
   *
   * `dirtyRef` is then DERIVED from the two mirrors rather than from this
   * render, so there is exactly one answer to "is there anything here to lose"
   * and it is made of the same words and files every save will write.
   */
  const dirtyRef = useRef(false);
  {
    const fresh = freshBox(spent.current, text, trayDraft.length);
    if (fresh.text) textRef.current = text;
    if (fresh.tray) trayDraftRef.current = trayDraft;
    // Only a box that has moved on in BOTH halves is the reader's again.
    if (fresh.text && fresh.tray) spent.current = null;
    dirtyRef.current =
      !hasSession
      && (!!textRef.current.trim() || trayDraftRef.current.length > 0);
  }

  // THE PANEL'S DRAFT KEEPS ITS FOLDER (D1663): words or files in this box —
  // a chip still uploading counts — keep the host's panel on this folder when
  // the active tab changes. Read live, so the switch sees the box as it is.
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  useEffect(() => {
    if (!holdsPanelDraft || !file) return;
    // A saved draft's files still on their way in (`restoring`) hold too: the
    // tray is empty only until they land (Bugbot on #2931).
    return registerDraftHold(
      file,
      () => dirtyRef.current || restoring.current > 0 || (attachmentsRef.current?.().length ?? 0) > 0,
    );
  }, [holdsPanelDraft, file]);

  // ---- THE SESSION COMPOSER'S AUTOSAVE ------------------------------------
  //
  // 600 ms after the last keystroke, plus blur / pagehide / unmount. Empty text
  // with an empty tray is a DELETE server-side, so clearing the box by hand
  // clears the draft too without this having to know the difference.
  //
  // NO `form` IS SENT, ever, and that is the whole reason the contract makes it
  // a patch (drafts §2): a composer has no opinion about a time or a repeat, so
  // its keystroke saves must not wipe the ones a Schedule hop put on the same
  // record while the reader was typing in this box.
  //
  // THE CONFLICT RULE (design §2). A 409 means somebody else — the other tab,
  // the task form, the Board — wrote this record first. If the caret is not in
  // this box, or nothing has been typed since the last save, their words are
  // simply the newer ones and the box takes them. If the reader is mid-sentence
  // theirs win, once, and the toast says so: keeping a half-typed line silently
  // over somebody else's save is how two tabs lose one message between them.
  //
  // THE HOOK IS CALLED ON BOTH ROADS AND ONLY SPEAKS ON ONE. A session-less box
  // hands it the same value and a `push` that says nothing, which is how the
  // fork stays one `if` rather than two components: `useAutosave` only calls
  // `push` when the value CHANGES, so a silent push is a composer that writes
  // nothing at all.
  const focusedRef = useRef(false);
  /**
   * HAS THE READER TYPED SINCE THE BOX WAS LAST FILLED FROM THE RECORD — the
   * held road's answer to "is somebody mid-sentence here" (live repro,
   * 2026-09-17). The landing composer AUTOFOCUSES, so "the caret is in the box
   * and the box is not empty" is true the moment a draft is seeded into it,
   * and a card edit landing a second later was never adopted. Keystrokes are
   * the reader's claim on the words; a caret is not.
   */
  const typedRef = useRef(false);
  /**
   * THE VERSION OF THE HELD RECORD THIS BOX LAST SHOWED (live repro,
   * 2026-09-17). `draftVersion(key)` is the DOCUMENT's knowledge — the Tasks
   * card on the same page writes v3 and remembers it there — so comparing the
   * row against it read the card's own edit as "already seen" and never put it
   * in the box. What this box has painted is a question only this box can answer.
   */
  const heldShownRef = useRef<number | undefined>(undefined);
  /** "Mid-sentence" for whichever road this box is on. */
  const typing = useCallback(
    () => (hasSessionRef.current ? focusedRef.current && !!textRef.current.trim() : typedRef.current),
    [],
  );
  /**
   * THE HELD DRAFT'S FILES AS THE CARD CAN USE THEM. A chat attachment lives in
   * a tempdir on a 12 h TTL and `POST /api/schedule` refuses any path outside
   * the task-shots dir, so the record is written with COPIES — made once per
   * tray change below, off the render path, and the record re-stated when they
   * land. Seeding and adopting put the record's own (already copied) files here.
   */
  const carriedRef = useRef<DraftAttachment[]>([]);
  /** A task-shots copy still in the air, so a save that cannot wait for a
   *  render (the swap/unmount flush) can wait for THIS instead of writing the
   *  words without the files (Bugbot 4039383093). */
  const copyingRef = useRef<{ key: string; files: Promise<DraftAttachment[]> } | null>(null);
  /** The held record's settings, carried forward on every save (`heldFormOf`). */
  const baseFormRef = useRef<TaskDraftForm | null>(null);
  /** THE WHEN PILL'S WORD ON THE HELD DRAFT, once this box has one — seeded
   *  from a handed draft or moved by the reader (null = no opinion, the
   *  record's own time carries forward). Laid over the record on every save,
   *  so leaving the landing and coming back keeps — or clears — the time. */
  const whenFormRef = useRef<Pick<TaskDraftForm, "when" | "repeat" | "custom_rule" | "new_task_each_run"> | null>(null);
  /** The key whose life this box has already ended — sent, or handed to the
   *  Tasks card — so the swap/unmount save below leaves it alone. */
  const settledKey = useRef<string | null>(null);
  /** State the held draft — words, copied files, folder — without sending it. */
  const mirrorHeld = useCallback(() => {
    const key = draftKeyRef.current;
    if (!key || hasSessionRef.current) return;
    // A KEY THIS BOX HAS SPENT IS THE CARD'S NOW (G2, Akshil 2026-09-17).
    // Continue empties the box, and the emptying used to be mirrored as a BLANK
    // form under the very key the Tasks card had just taken — so the card's own
    // flush on "Back to chat" (one syncer per key, shared by both) sent that
    // blank and the server read it as a delete. Twice round and the draft was
    // gone. Nothing this box says about a spent key is a statement any more.
    if (settledKey.current === key) return;
    const sync = draftSyncer(key);
    // AN EMPTY BOX ON A RECORD THAT NEVER EXISTED wants nothing: no PUT of a
    // blank form on every blur of an idle landing page.
    if (!textRef.current.trim() && !carriedRef.current.length && draftVersion(key) === undefined) {
      sync.unwant();
      return;
    }
    sync.setTask(
      {
        ...heldFormOf(baseFormRef.current, textRef.current, fileRef.current ?? "", carriedRef.current),
        ...(whenFormRef.current ?? {}),
      },
      { defer: true },
    );
  }, []);
  const autosave = useAutosave(
    { text, attachments: trayDraft },
    (value) => {
      if (!draftKeyRef.current) return;
      // A SECRET CARD IS OPEN: the change is absorbed into the baseline and
      // nothing is stated, so no draft write carries what was typed.
      if (holdDraftRef.current) {
        autosaveRef.current.reset(value);
        return;
      }
      // THE TRAY IS STILL FILLING FROM THE RECORD (Bugbot 4027549715). This
      // value's `attachments` is the tray as it is RIGHT NOW, which during a
      // restore is empty — writing it would persist a wipe of the very files
      // being put back. So nothing is said, and the baseline goes back to the
      // record: the change stays owed, and the render that lands the chips
      // pushes the whole draft.
      const held = heldBase.current;
      if (held) {
        autosaveRef.current.reset(held);
        return;
      }
      if (hasSessionRef.current) {
        // A SESSION'S DRAFT SAVES THE SAME WAY THE HELD ONE DOES (Akshil,
        // 2026-09-17): stated on every change, written when the window loses
        // focus, when the page goes, and when this composer unmounts — never
        // 600 ms after a keystroke. One rule for every composer.
        // WHILE ↑ IS WALKING HISTORY the box shows a recalled prompt, but the
        // DRAFT on the record stays the words the walk took the box from: a
        // tab switch mid-walk must not file an old prompt over an unsent
        // line. The recalled line becomes the draft the moment the reader
        // edits it (`onChange` ends the walk and the next change states it).
        // Only the record's words: `textRef` stays the box's truth for the
        // send latch and the seed GET (Bugbot, PR #1686).
        const words = histIdx.current === null ? value.text : histDraft.current;
        draftSyncer(draftKeyRef.current).setText(words, value.attachments, undefined, {
          defer: true,
        });
        // …and the chat's other boxes on this page take the words (`onDraftText`).
        echoDraftText(draftKeyRef.current, words, echoToken);
        return;
      }
      // THE HELD DRAFT: stated, not sent. `defer` leaves it for the next flush
      // — a window blur, `pagehide`, a swap, the unmount. The files are the
      // task-shots COPIES (`carriedRef`), never the tray's tempdir paths.
      mirrorHeld();
    },
    { key: draftKey },
  );
  // THE CONFLICT RULE IS REGISTERED WITH THE KEY, not held by this component:
  // the syncer is the record's writer and outlives every editor that opens on
  // it, so what it needs is to know which editor — if any — is on screen to
  // adopt into right now. The answer detaches it, so a composer that has gone
  // cannot be asked to take somebody else's words.
  useEffect(() => {
    if (!hasKey) return;
    return draftSyncer(draftKey).watch({
      focused: () => (hasSessionRef.current ? focusedRef.current : typedRef.current),
      localText: () => textRef.current,
      adopt: (record) => adoptRef.current(record as ChatDraft | TaskDraftForm | null),
      onKept: () =>
        notify({ title: "Updated elsewhere, kept your text", tone: "info" }),
    });
  }, [hasKey, draftKey]);
  // `submit` is a useCallback built below; it needs the autosave handle, and the
  // handle's identity is stable, so it is read through the ref every other seat
  // in this file uses for the same reason.
  const autosaveRef = useRef(autosave);
  autosaveRef.current = autosave;
  // ONE DRAFT PER CHAT ON THIS PAGE (platform/lib/drafts `onDraftText`): the
  // words another box on this session states land here unless the reader is
  // typing HERE. Baselined, so taking them is not a change this box states back.
  useEffect(() => {
    if (!hasSession || !draftKey) return;
    return onDraftText(draftKey, (words, from) => {
      // The reader is typing HERE: a box with the caret, not one put away
      // behind another view (an inert ancestor keeps a stale focus flag).
      const typingHere = focusedRef.current && !boxRef.current?.closest("[inert]");
      if (from === echoToken || typingHere) return;
      if (words === textRef.current) return;
      textRef.current = words;
      autosaveRef.current.reset({ text: words, attachments: trayDraftRef.current });
      setText(words);
    });
  }, [hasSession, draftKey, echoToken]);

  // THE WORDS TYPED OVER A SECRET CARD DO NOT OUTLIVE IT. The box is put back
  // to what it held when the card opened (empty if it was), the baseline moves
  // with it, so neither a later send nor a draft write can carry a password
  // typed into the wrong field.
  const heldText = useRef<string | null>(null);
  useEffect(() => {
    if (holdDraft) {
      if (heldText.current === null) heldText.current = textRef.current;
      return;
    }
    const before = heldText.current;
    if (before === null) return;
    heldText.current = null;
    if (textRef.current === before) return;
    textRef.current = before;
    // A box put back to a line that was there states it as a draft again: a
    // refused send may have spent the record. An empty box has nothing to say.
    if (before) {
      if (settledKey.current === draftKeyRef.current) settledKey.current = null;
    } else {
      autosaveRef.current.reset({ text: before, attachments: trayDraftRef.current });
    }
    setText(before);
  }, [holdDraft]);

  /**
   * THE MOMENT THE CHAT GETS A SESSION, AND WHAT IS IN THE BOX WHEN IT DOES
   * (Bugbot 4027549731).
   *
   * The first send mints the session, and it lands a render later — so a
   * follow-up typed in that gap sits in a box that has just changed rules. The
   * session-less half stands down (`dirty` goes false, the leave guard
   * unregisters, and nothing asks on the way out any more) and the session half
   * has not been told anything: `useAutosave` only speaks when the VALUE
   * changes, and the value did not change, the key did. The words were on
   * nobody's books, and leaving or reloading neither asked nor saved them.
   *
   * So the flip states them itself, once, on the session's own syncer — and
   * that is also why the guard does not have to be held until it lands: from
   * this line on the words are the SYNCER's, and a syncer with something
   * pending flushes on `pagehide`, on a tab switch and on a window blur for
   * every key at once (`drafts.listen`). A layout effect, so the statement is
   * made before the paint that drops the guard rather than after it.
   */
  const hadSession = useRef(hasSession);
  useLayoutEffect(() => {
    const was = hadSession.current;
    hadSession.current = hasSession;
    if (was || !hasSession) return;
    const words = textRef.current;
    const files = trayDraftRef.current;
    // A SEND CLEARS THE BOX BEFORE THE SESSION ARRIVES, which is the ordinary
    // road here: nothing left behind, nothing to state.
    if (!words.trim() && !files.length) return;
    autosaveRef.current.reset({ text: words, attachments: files });
    draftSyncer(draftKey).setText(words, files, undefined, { defer: true });
  }, [hasSession, draftKey]);
  // …AND THE SESSION ROAD'S UNMOUNT IS A SAVE MOMENT TOO, now that nothing is
  // written per keystroke: leaving the chat for another, closing the pane.
  useEffect(() => {
    if (!hasSession || !draftKey) return;
    const key = draftKey;
    return () => {
      // `peek`, not `draftSyncer`: a key nothing wrote needs no writer minted
      // for it on the way out (review, 2026-09-17).
      peekDraftSyncer(key)?.flushNow();
    };
  }, [hasSession, draftKey]);

  /**
   * PUT THE SERVER'S RECORD ON SCREEN — the one place this composer adopts words
   * it did not type. Reached from the 409 rule above and from the change feed
   * below, so "somebody else edited this draft" has exactly one outcome however
   * the news arrives.
   *
   * `null` is the record deleted: the box empties the way its own Send empties
   * it, tray included, because the files were part of the draft that is gone.
   */
  const adoptRecord = useCallback((record: ChatDraft | TaskDraftForm | null) => {
    // A TASK record (the held draft's) is two fields; a chat record is one.
    const next = !record
      ? ""
      : typeof (record as ChatDraft).text === "string"
        ? (record as ChatDraft).text
        : joinDraft((record as TaskDraftForm).title, (record as TaskDraftForm).description);
    const files = record?.attachments ?? [];
    /**
     * AND THE LATCH IS TOLD WHICH OF THE TWO THINGS THIS IS (`spent`, Bugbot
     * 4036328238).
     *
     * A record with content is a WRITE: these words did not come from the box,
     * so nothing here is the spent box and the mirrors take them at once rather
     * than waiting for a render that may be overtaken.
     *
     * `null` is the record DELETED, which empties the box exactly the way
     * `clearComposer` does — and it used to un-latch, which is the opposite of
     * what an emptying needs. The tray empties a render later (the host owns
     * it), so the very next render still showed the deleted draft's files and,
     * un-latched, mirrored them into the unmount save: the record the reader had
     * just seen deleted came back as a fresh Upcoming row.
     */
    if (record) {
      spent.current = null;
      textRef.current = next;
      trayDraftRef.current = files;
      dirtyRef.current =
        !hasSessionRef.current && (!!next.trim() || files.length > 0);
    } else {
      spent.current = boxShape(textRef.current, trayDraftRef.current.length);
      textRef.current = "";
      // BOTH MIRRORS, not just the words (Bugbot 4036328238). The tray mirror used
      // to be left holding the spent chips until a render replaced it — and the
      // latch, doing its job, is exactly what stops a stale render replacing it.
      // `dirtyRef` is made of the two, so a bare picture left in the mirror was an
      // "unsaved message" the unmount filed all over again.
      trayDraftRef.current = [];
      dirtyRef.current = false;
    }
    // A BOX REPAINTED FROM ELSEWHERE IS A NEW SET OF WORDS (Bugbot 4027549698):
    // a seed's answer still in the air was asked about the ones this replaces,
    // and `null` here — the record deleted — is the case it must never undo.
    episode.current += 1;
    typedRef.current = false;
    setText(next);
    discardAttachments.current?.();
    // …and the tray takes its hold before the reset below, for the same reason
    // the seed does (Bugbot 4027549715).
    restoreTray(files, { text: next, attachments: files });
    autosaveRef.current.reset({ text: next, attachments: files });
    // …AND THE SYNCER TAKES IT AS ALREADY-STORED. Without this the record just
    // adopted would be written straight back over: the box changed, and a
    // change is what makes a request. `seedText` is the one way to say "this is
    // what is wanted AND what is there".
    if (hasSessionRef.current) {
      draftSyncer(draftKeyRef.current).seedText(next, files);
    } else {
      carriedRef.current = files;
      if (record) {
        const form = record as TaskDraftForm & { version?: number };
        const base = heldFormOf(form, next, form.target || (fileRef.current ?? ""), files);
        baseFormRef.current = base;
        if (typeof form.version === "number") {
          rememberDraftVersion(draftKeyRef.current, form.version);
          heldShownRef.current = form.version;
        }
        draftSyncer(draftKeyRef.current).seedTask(base);
      } else {
        baseFormRef.current = null;
      }
    }
    grow();
  }, [grow, restoreTray]);
  const adoptRef = useRef(adoptRecord);
  adoptRef.current = adoptRecord;
  /**
   * THE RECORD CHANGED SOMEWHERE ELSE (design §3) — a session's composer only.
   *
   * `/api/tasks/changes` pushes every announced draft key with its version, so a
   * second tab's save, a discard from the List, a Board drag that sent these
   * words, and `POST /api/schedule` deleting the draft it came from all reach
   * this box the same way and within a second.
   *
   * THE FEED'S GONE IS ONLY ACTED ON FOR A KEY THIS CLIENT HAS A VERSION FOR
   * (contract §3): the announced key set is noisy by construction, and clearing
   * a box on a key nobody has ever written would throw away words that were
   * never saved.
   *
   * A DISCARD MADE ON THIS PAGE IS NOT THAT (`certain`, tasksPulse). Trashing
   * this draft's own row in Recent chats is first-person: the DELETE landed,
   * and the record is gone whatever this box believes about versions. It has to
   * be said, because the delete itself FORGETS the version on its way out
   * (`drafts.write`, contract §2) — so the guard above, applied to a local
   * discard, threw away the one announcement that was never noise and left the
   * composer holding words whose record no longer existed. The next keystroke
   * then wrote them straight back as a fresh v1 (Akshil, 2026-09-16).
   *
   * CHANGED IS ONLY ACTED ON WHEN IT IS NEWER, and never over a reader who is
   * typing: the next save's own 409 settles that case, with the toast.
   */
  useEffect(
    () =>
      onDraftChange((changed, gone, certain) => {
        // A SESSION-LESS BOX HEARS NOTHING. Its key is an Upcoming row's, and
        // that row's life — saved on the card, scheduled, trashed — is no news
        // for a chat the reader is typing a fresh message into.
        const key = draftKeyRef.current;
        if (!key) return;
        const seen = draftVersion(key);
        if (gone.includes(key) && (certain || seen !== undefined)) {
          forgetDraftVersion(key);
          // …UNLESS THE READER IS MID-SENTENCE IN THIS BOX (Bugbot, PR #1180).
          // `gone` is news about a RECORD, and a reader typing a follow-up holds
          // words that are newer than whatever was deleted — the send's own
          // DELETE is the everyday way this arrives. Emptying the box on it
          // takes a sentence nobody asked to spend, which is the one thing no
          // rule here may do; the record is gone, so the version is forgotten
          // above and the next save simply creates it again.
          //
          // A DISCARD MADE ON THIS PAGE IS STILL OBEYED (`certain`): trashing
          // this draft's own row is the reader saying so in the first person,
          // and answering that with "no, you were typing" would be the button
          // not working.
          if (!certain && typing()) return;
          adoptRef.current(null);
          // THE HELD DRAFT IS GONE FOR GOOD (trashed on the Tasks page): the
          // host hands this box a fresh key to hold instead.
          if (!hasSessionRef.current) onHeldGoneRef.current?.();
          return;
        }
        if (seen === undefined) return;
        // A HELD DRAFT LEARNS OF CHANGES THROUGH ITS ROW (`heldForm`), which the
        // same feed keeps current — see the effect below. No GET here.
        if (!hasSessionRef.current) return;
        const row = changed.find((c) => c.key === key);
        if (!row || row.version <= seen) return;
        if (focusedRef.current && textRef.current.trim()) return;
        void fetchChatDraft(key).then((saved) => {
          if (draftKeyRef.current !== key) return;
          // COULD NOT FIND OUT IS NOT "IT IS GONE" (Bugbot, PR #1180). A failed
          // GET — offline, the server restarting — used to read as `null` here,
          // and `null` is the instruction to empty the box: a blip took the
          // reader's words. `undefined` says the read failed, and the answer to
          // that is to do nothing at all; the next announcement asks again.
          if (saved === undefined) return;
          // AND THE GUARD IS ASKED AGAIN, because the round trip is where the
          // typing happens. The check above was made before the GET went out,
          // so a reader who started a sentence while it was in the air had it
          // overwritten by an answer that predated their first keystroke.
          if (focusedRef.current && textRef.current.trim()) return;
          adoptRef.current(saved);
        });
      }),
    [],
  );

  /** What an answered question leaves behind: an empty box and an empty tray
   *  (Akshil, 2026-09-16: "after that, the composer is cleared"). Also the
   *  Schedule hop's last act, for the same reason — those words are on the card
   *  now, and two copies of one half-written thing is the bug this design ends. */
  const clearComposer = useCallback(() => {
    // WHAT IS BEING SPENT, latched before it is let go: React has not rendered
    // the empty box yet, and any render that beats it to the commit still shows
    // this and must not be believed (`spent`).
    spent.current = boxShape(textRef.current, trayDraftRef.current.length);
    textRef.current = "";
    // BOTH MIRRORS, not just the words (Bugbot 4036328238). The tray mirror used
    // to be left holding the spent chips until a render replaced it — and the
    // latch, doing its job, is exactly what stops a stale render replacing it.
    // `dirtyRef` is made of the two, so a bare picture left in the mirror was an
    // "unsaved message" the unmount filed all over again.
    trayDraftRef.current = [];
    dirtyRef.current = false;
    // …AND A SEED STILL IN THE AIR IS NOT AN ANSWER ABOUT THESE WORDS ANY MORE
    // (`episode`, Bugbot 4027549698). An emptied box is exactly what that read
    // was told to fill.
    episode.current += 1;
    typedRef.current = false;
    setText("");
    discardAttachments.current?.();
    grow();
  }, [grow]);

  // ---- WHEN (Akshil, 2026-11-29) ------------------------------------------
  //
  // The When pill's value. "Now" — the default — leaves Send exactly as it
  // always was; a picked time or a repeat makes Send SCHEDULE the words as a
  // task instead (`scheduleBox`), through the same builder the New task card
  // uses (shell/schedule-payload).
  const [when, setWhenState] = useState<WhenValue>(() => nowWhen());
  const whenRef = useRef(when);
  whenRef.current = when;
  /** The reader moved the pill since this box's record was last seeded. */
  const whenTouched = useRef(false);
  const onWhen = useCallback((patch: Partial<WhenValue>) => {
    whenTouched.current = true;
    setWhenState((v) => ({ ...v, ...patch }));
  }, []);
  const scheduling = !noSchedule && whenScheduled(when);
  const whenText = scheduling ? whenLabel(when, "", new Date()) : "Now";
  /**
   * WHICH RECORD THE PILL'S VALUE BELONGS TO — the session, or the held draft's
   * key on a landing — and the draft's own time, once.
   *
   * A HELD TASK DRAFT CARRIES ITS TIME (Akshil, 2026-11-29: Open from the rail's
   * New task card lands its draft in the sidebar's box, and "Tomorrow 9am"
   * picked on the card must still be what Send does there). So the pill takes
   * the held form's `when`/`repeat` the first time that form is on hand for this
   * key — the form can arrive a render after the key (the listing's row) — and
   * never over a pick the reader has made here since. Any other change of
   * record puts the pill back on Now.
   */
  const whenOwner = hasSession ? "s:" + sessionId : draftKey;
  const whenOwnerSeen = useRef(whenOwner);
  /** The handoff (`heldHanded`) the pill last seeded from, or 0. */
  const whenSeeded = useRef(0);
  useEffect(() => {
    if (whenOwnerSeen.current !== whenOwner) {
      whenOwnerSeen.current = whenOwner;
      whenSeeded.current = 0;
      whenTouched.current = false;
      setWhenState(nowWhen());
    }
    // ONLY A HANDED DRAFT (review, PR #2516): the landing's own pick of the
    // folder's newest draft must not arm a time nobody chose here.
    if (hasSession || !heldHanded || whenSeeded.current === heldHanded || whenTouched.current) return;
    const seeded = whenOfForm(heldForm);
    if (!seeded) return;
    whenSeeded.current = heldHanded;
    // A ONE-OFF TIME ALREADY GONE is not armed: the pill stays on Now rather
    // than schedule something into the past.
    const at = new Date(seeded.when).getTime();
    if (!seeded.repeatOn && !(at > Date.now())) return;
    setWhenState(seeded);
  }, [whenOwner, hasSession, heldForm, heldHanded]);
  // What the held draft is told about the time (`whenFormRef`): the pill's
  // value once it is this box's — seeded or picked — and nothing before.
  whenFormRef.current = !hasSession && (whenTouched.current || whenSeeded.current !== 0)
    ? {
      when: when.timePicked ? when.when : null,
      repeat: when.repeatOn ? when.repeat : null,
      custom_rule: when.repeatOn && when.repeat === "custom" ? when.customRule : null,
      new_task_each_run: when.repeatOn ? when.newTaskEachRun : null,
    }
    : null;
  // A PICK ON THE LANDING IS STATED ON THE HELD DRAFT (Bugbot, PR #2516), like
  // its words: deferred to the next flush (blur, swap, unmount).
  useEffect(() => {
    if (hasSession || !whenTouched.current) return;
    mirrorHeld();
  }, [when, hasSession, mirrorHeld]);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  /**
   * SEND WITH A TIME PICKED: the words become a scheduled task, in place.
   *
   * The same payload the New task card builds (`buildSchedulePayload`): the
   * words as the message (first line the title), this composer's model, effort,
   * permission and agent, this chat's file or folder as the target, the picked
   * time or rule — and, in a chat that has a session, `session_id`, so a
   * one-off lands in THIS conversation as a scheduled follow-up (what the
   * calendar's hop to the card used to make). Attachments are copied into the
   * task-shots dir first, since `POST /api/schedule` refuses the chat's own
   * tempdir paths, and one that will not copy stops the whole send.
   *
   * THE RECORD THIS BOX KEEPS IS SPENT BY THE CREATE: `draft_key` names a
   * session's chat record, `draft_id` the held task draft on a landing, and the
   * server drops it in the same request. So the syncer forgets it first — a
   * pending save landing after the create would put it straight back.
   *
   * A refusal keeps the words and the pill, and says why.
   */
  const scheduleBox = useCallback(async (message: string) => {
    if (hoppingRef.current) return;
    hoppingRef.current = true;
    setHopping(true);
    const v = whenRef.current;
    const label = whenLabel(v, "", new Date());
    const key = draftKeyRef.current;
    const session = sessionRef.current;
    const c = controlsRef.current;
    const tray = trayRead.current?.() ?? [];
    const carry = tray.filter((a) => !a.pending && !!a.view);
    try {
      const carried = carry.length ? await copyToTaskShots(tray) : [];
      if (carried.length !== carry.length) {
        throw new Error("Could not attach every file — nothing was scheduled");
      }
      if (key) draftSyncer(key).forget();
      const fields = taskFieldsOf(message);
      await scheduleMessage(
        buildSchedulePayload({
          target: fileRef.current ?? "",
          message: fields.description,
          title: fields.title,
          text: message,
          when: v.when,
          rule: whenRule(v),
          repeat: v.repeat,
          legacyCron: "",
          permission: c.permission,
          model: c.model,
          effort: c.effort,
          backend: c.backend || "",
          sessionId: session,
          newTaskEachRun: v.newTaskEachRun,
          ...(session
            ? { draftKey: key }
            : key.startsWith("draft:")
              ? { draftId: key.slice("draft:".length) }
              : {}),
          timePicked: v.timePicked,
          images: carried.map((a) => a.path),
          attachments: carried.map((a) => ({ path: a.path, name: a.name, kind: a.kind })),
        }),
      );
      // THE BOX IS SPENT, the way a Send spends it: the record is the server's
      // to have dropped, so nothing here says anything more about this key.
      if (key) settledKey.current = key;
      autosaveRef.current.reset({ text: "", attachments: [] });
      clearComposer();
      whenTouched.current = false;
      setWhenState(nowWhen());
      // A landing holds a fresh key for whatever is typed next (the Send rule).
      if (key && !hasSessionRef.current) onHeldGoneRef.current?.();
      notify({ title: `Scheduled · ${label}`, tone: "info" });
    } catch (e) {
      // THE WORDS STAY, AND SO DOES THEIR RECORD: the syncer was told to forget
      // it before the create, so it is told again what the box holds — or a
      // refused schedule followed by leaving the chat would drop the draft.
      if (key) {
        if (hasSessionRef.current) {
          draftSyncer(key).setText(textRef.current, trayDraftRef.current, undefined, { defer: true });
        } else {
          mirrorHeld();
        }
      }
      notify({ title: (e as Error).message || "Could not schedule that", tone: "error" });
    } finally {
      hoppingRef.current = false;
      setHopping(false);
    }
  }, [clearComposer, mirrorHeld]);

  /**
   * THE HELD DRAFT'S SAVE MOMENTS (Akshil, 2026-09-17). Three of them, and none
   * of them is a keystroke: the window losing focus (`drafts.listen` flushes
   * every syncer on `blur`/`pagehide`/`visibilitychange`), the box being swapped
   * to another draft (this key changes), and this composer going away (a row
   * press that opens a chat, the pane closing). The last two are this cleanup.
   *
   * An EMPTY box on the way out deletes the record: a draft with no words and
   * no files is a row saying nothing. A key already spent — sent, or handed to
   * the card — is left exactly as its spender left it.
   */
  const heldBefore = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (hasSession || !draftKey) return;
    const key = draftKey;
    // A SWAP EMPTIES THE BOX BEFORE ANYTHING READS IT. The seed effect fills it
    // from the new form a moment later; without this the tray and autosave
    // effects, re-running on the key change, mirrored the OLD draft's words
    // under the NEW key (review, 2026-09-17). Not on the first key of a mount
    // — there is nothing to empty, and a stranded hand-back may be arriving.
    if (heldBefore.current !== null && heldBefore.current !== key) {
      spent.current = boxShape(textRef.current, trayDraftRef.current.length);
      textRef.current = "";
      trayDraftRef.current = [];
      carriedRef.current = [];
      baseFormRef.current = null;
      heldShownRef.current = undefined;
      episode.current += 1;
      typedRef.current = false;
      setText("");
      discardAttachments.current?.();
      autosaveRef.current.reset({ text: "", attachments: [] });
    }
    heldBefore.current = key;
    // A spent key is spent for THIS box only while it is still the key on
    // hand; a new key starts with a clean slate.
    if (settledKey.current && settledKey.current !== key) settledKey.current = null;
    return () => {
      if (settledKey.current === key) return;
      const sync = draftSyncer(key);
      const words = textRef.current.trim();
      if (!words && !trayDraftRef.current.length) {
        if (draftVersion(key) !== undefined) sync.markDeleted();
        return;
      }
      const base = baseFormRef.current;
      const text = textRef.current;
      const target = fileRef.current ?? "";
      const write = (carried: DraftAttachment[]) => {
        sync.setTask(heldFormOf(base, text, target, carried), { defer: true });
        sync.flushNow();
      };
      // FILES STILL BEING COPIED go into this save once they land, rather than
      // being dropped because the render that would have carried them never
      // came (Bugbot 4039383093). The copy itself is not aborted by the key
      // change — only its mirror into the box is (`live`, below).
      const pending = copyingRef.current;
      copyingRef.current = null;
      // …AND ONLY THIS KEY'S COPY (Bugbot 4039448662): one started for a draft
      // held earlier belongs to that record, not to this one.
      if (pending && pending.key === key) {
        void pending.files.then(write);
        return;
      }
      write(carriedRef.current);
    };
  }, [hasSession, draftKey]);
  // Effects that read `textRef`/`carriedRef` must not run before the reset
  // above: `useLayoutEffect` runs before every `useEffect` of the same commit.

  /**
   * THE TRAY CHANGED: copy what is new into the task-shots dir and re-state the
   * record with the copies (`carriedRef`). Keyed on the tray's paths so a
   * re-render with the same chips copies nothing. A file whose copy failed is
   * left out of the record and said so in the console — the words still save.
   */
  const trayPaths = trayDraft.map((a) => a.path).join("\u0000");
  useEffect(() => {
    if (hasSession || !draftKey) return;
    if (heldBase.current) return; // still filling from the record: its files are already copies
    const items = (trayRead.current?.() ?? []).filter((a) => !a.pending && !!a.view);
    if (!items.length) {
      // A tray emptied while a copy was in the air: that copy is nobody's now.
      copyingRef.current = null;
      carriedRef.current = [];
      mirrorHeld();
      return;
    }
    // THE RECORD'S OWN FILES, PUT BACK BY A SEED OR AN ADOPT, are already copies
    // — the tray shows their task-shots paths — so nothing is copied twice.
    const have = new Set(carriedRef.current.map((a) => a.path));
    if (items.length === have.size && items.every((a) => have.has(a.view as string))) {
      mirrorHeld();
      return;
    }
    let live = true;
    const copy = copyToTaskShots(items).catch((): DraftAttachment[] => []);
    const mine = { key: draftKey, files: copy };
    copyingRef.current = mine;
    void copy.then((carried) => {
      if (copyingRef.current === mine) copyingRef.current = null;
      if (carried.length !== items.length && typeof console !== "undefined") {
        console.warn(
          `[composer] ${items.length - carried.length} attachment(s) could not be copied for the draft`,
        );
      }
      if (!live) return;
      carriedRef.current = carried;
      mirrorHeld();
    });
    return () => {
      live = false;
    };
  }, [hasSession, draftKey, trayPaths, mirrorHeld]);

  /**
   * THE HELD ROW MOVED ON WITHOUT THIS BOX (the same draft edited in a Tasks
   * card in another tab, then saved): the listing's row is the news, and it
   * carries the whole record (`form`). Adopted only when it is NEWER than what
   * this page wrote and the reader is not mid-sentence here — the same rule
   * the change feed applies to a session's record.
   */
  const heldVersion = typeof heldForm?.version === "number" ? heldForm.version : undefined;
  useEffect(() => {
    const form = heldFormRef.current;
    if (hasSession || !draftKey || !form || heldVersion === undefined) return;
    // A KEY THIS BOX HAS ALREADY SPENT — sent, or handed to the card — is not
    // re-adopted when its own write echoes back through the listing
    // (Bugbot 4039901300): the box was emptied on purpose.
    if (settledKey.current === draftKey) return;
    const shown = heldShownRef.current;
    if (shown !== undefined && heldVersion <= shown) return;
    heldShownRef.current = heldVersion;
    // THE SETTINGS AND THE VERSION FOLLOW THE RECORD, ALWAYS (Bugbot
    // 4040204501; live repro 2026-09-18): a time picked on the card, a model,
    // a repeat — this box has no opinion on them and carries the record's
    // forward, whatever it does with the words. The version is what the next
    // save names as `If-Match`; a statement already deferred is re-made over
    // both, so a blur cannot write the old settings back with a stale version.
    const target = form.target || (fileRef.current ?? "");
    const files = form.attachments ?? carriedRef.current;
    const sync = peekDraftSyncer(draftKey);
    rememberDraftVersion(draftKey, heldVersion);
    // THE WORDS: theirs when this box is idle, ours while a sentence is being
    // typed (the reader's claim; a 409 toast settles it if they collide).
    if (typedRef.current) {
      baseFormRef.current = heldFormOf(form, textRef.current, target, files);
      mirrorHeld();
      return;
    }
    const words = joinDraft(form.title, form.description);
    if (words === textRef.current) {
      // Same words, newer record: a settings-only edit, or this box's own save
      // echoing back. Take it as stored, then re-state anything still pending.
      const base = heldFormOf(form, words, target, files);
      baseFormRef.current = base;
      sync?.seedTask(base);
      mirrorHeld();
      return;
    }
    adoptRef.current(form);
  }, [hasSession, draftKey, heldVersion]);

  const rowRef = useRef<HTMLDivElement | null>(null);
  // The host's ref MIRRORS ours rather than replacing it: `useAutoGrow` owns the
  // element it measures, and a modal's `initialFocus` only needs to be able to
  // reach it.
  useLayoutEffect(() => {
    if (hostBoxRef) hostBoxRef.current = boxRef.current;
  });
  const running =
    status === "running" || status === "starting" || status === "stopping";

  /**
   * THE CONTEXT METER'S TWO FACTS, resolved once so the fit key, the pill and
   * the line above the box cannot disagree about them.
   *
   * The MODEL is the transcript's own before the pill's: the tokens being drawn
   * were spent by the reply that names it, and a reader who has just switched
   * the pill to a million-token model has not thereby made the last turn's 180k
   * fit in a million — the next turn will say so itself. The pill is the
   * fallback for a chat whose transcript names nothing.
   */
  const ctxModel = context?.model || controls.model;
  const ctxUsage = context && contextInput(context) > 0 ? context : null;

  // ---- DICTATION (MicButton; `@platform/lib/dictation`) ---------------------
  //
  // The Bots composer's flow on this box: the words land AT THE CARET (or over
  // the selection), never sent on their own. They are the reader's words, so
  // they take the road a keystroke takes — the stale-render latch stands down
  // (`spent`), a ↑ walk ends, the sentence is theirs (`typedRef`) — and the
  // caret is put after them once the render that paints them has landed.
  const caretAfter = useRef<number | null>(null);
  const onDictated = useCallback(
    (words: string) => {
      const box = boxRef.current;
      const held = box ? box.value : textRef.current;
      const from = box ? (box.selectionStart ?? held.length) : held.length;
      const to = box ? (box.selectionEnd ?? from) : from;
      const next = insertAt(held, from, to, words);
      caretAfter.current = next.caret;
      // A question owns the box: the words are its answer (T3's dictation
      // writes where the box writes).
      if (answerRef.current) {
        answerRef.current.onText(next.value);
        return;
      }
      spent.current = null;
      typedRef.current = true;
      histIdx.current = null;
      setText(next.value);
    },
    [boxRef],
  );
  useLayoutEffect(() => {
    const at = caretAfter.current;
    if (at === null) return;
    caretAfter.current = null;
    try {
      boxRef.current?.setSelectionRange(at, at);
    } catch {
      /* a box that is not in a document refuses the call */
    }
  }, [shown, boxRef]);
  useEffect(() => {
    if (!insertRef) return;
    insertRef.current = onDictated;
    return () => {
      if (insertRef.current === onDictated) insertRef.current = null;
    };
  }, [insertRef, onDictated]);
  const mic = useDictation({
    requester: "shell:chat-composer",
    onText: onDictated,
    onMessage: (title, tone) => notify({ title, tone }),
    // The reader reviews what landed: the box takes the keyboard back, which
    // also opens a folded card over the words — UNLESS THEY HAVE GONE TO TYPE
    // SOMEWHERE ELSE. A first transcription can take minutes (the speech
    // model's install), and a caret pulled out of another field mid-word is
    // worse than a box that waits to be clicked.
    onSettled: () => {
      const box = boxRef.current;
      if (!box || box.disabled) return;
      const doc = box.ownerDocument;
      const at = doc.activeElement;
      if (at && at !== doc.body && at !== box) return;
      box.focus({ preventScroll: true });
    },
    doc: () => boxRef.current?.ownerDocument,
  });
  // A TAKE BELONGS TO THE CHAT IT WAS STARTED IN. This card outlives a switch
  // of conversation (the pane re-points at another session, or another file),
  // and words that came back after it would land in — and autosave under —
  // the other chat's draft. So the switch throws the take away. A new chat
  // being given its session id ("" → id) is the same conversation, not a
  // switch.
  const micCancel = mic.cancel;
  // A LAYOUT effect: it runs inside the commit that re-points the card, so no
  // transcript can be delivered between that commit and the cancel.
  const micChat = useRef({ sessionId, file });
  useLayoutEffect(() => {
    const was = micChat.current;
    micChat.current = { sessionId, file };
    if (was.file !== file || (!!was.sessionId && was.sessionId !== sessionId)) micCancel();
  }, [sessionId, file, micCancel]);
  /** A take being recorded or transcribed. The card stays open through it, so
   *  the one seat that shows the clock and stops the take is always in view.
   *
   *  AND A TAKE AND A SCHEDULE HOP NEVER OVERLAP (Bugbot, PR #2372). The hop
   *  files the words the box held when Continue was pressed and then leaves
   *  for the task card, so words still on their way back from a take would be
   *  in neither place. One set of words, one gesture at a time: the mic is off
   *  while a hop is out (`hopping`), and Schedule is off — its open confirm
   *  taken down — while a take is live. */
  const micLive = !!dictate && (mic.rec || mic.busy);

  const fit = useRowFit(
    rowRef,
    columnRef,
    // The camera seat is IN the key and not merely a dependency of it: a seat
    // appearing or leaving changes `composerRowNeed` by a whole control plus a
    // gap, which is exactly the kind of change T's MutationObserver existed to
    // catch (T:12455-12474).
    // THE METER IS IN THE KEY BY ITS PRESENCE: the seat appearing or leaving
    // moves `composerRowNeed`. Seats whose width changes INSIDE the row — the
    // background chip's count, the meter's "N% left" label — are caught by
    // `useRowFit`'s MutationObserver on the row, so they need no key.
    `${controls.model}|${controls.effort}|${controls.permission}|${
      controls.ready === false ? 0 : 1
    }|${blocked ? 1 : 0}|${camera ? 1 : 0}|${ctxUsage ? 1 : 0}|${
      // THE MIC IS IN THE KEY TOO: the seat arriving is a control plus a gap,
      // and a take widens it by its clock.
      dictate ? (mic.rec ? 2 : mic.busy ? 3 : 1) : 0
    }|${
      // THE WHEN PILL'S WORDS: "Now" → "Tomorrow · 9:00am" widens the seat.
      noSchedule ? "" : whenText
    }|${String(fitRevision ?? "")}`,
  );

  // THIS IS THE NATIVE `initialFocus`, and it has to be, because a modal's
  // cannot be: `boxRef` is filled by the layout effect above, and with the chat
  // behind a `lazy` chunk the textarea does not exist yet at the moment
  // `Modal` computes `initialFocus` — so a host reading the ref there gets
  // `null` and falls back to the dialog's first focusable (the ✕). This effect
  // runs when the composer itself mounts, whenever that is, which is the only
  // moment at which "focus the composer" is a thing that can be done.
  // `preventScroll`: focus inside a scrolled log must not jump it (D348).
  // A LATER flip to true (a queued or scheduled chat entering its
  // conversation in the background) is not a press here: it leaves the
  // keyboard where the reader is typing. The mount itself always takes it.
  const autoFocusRan = useRef(false);
  useEffect(() => {
    const later = autoFocusRan.current;
    autoFocusRan.current = true;
    if (!autoFocus) return;
    const box = boxRef.current;
    if (later && focusIsElsewhere(box?.form ?? box)) return;
    box?.focus({ preventScroll: true });
  }, [autoFocus, boxRef]);

  /**
   * THE CARET, TAKEN AND PUT AT THE END OF WHATEVER IS IN THE BOX.
   *
   * TWICE, and the second time deferred by a task rather than a frame: the box
   * this focuses can be REPLACED by the commit that follows (the auto-grow
   * relayout, the fit ladder's re-key), and a focus on a node that is no longer
   * in the document is a focus on nothing. `boxRef.current` is re-read inside
   * `put` so the retry lands on whatever node is there now, and the focus is
   * skipped when the caret is already home — so the common case costs one call.
   *
   * A TASK AND NOT `requestAnimationFrame`: a pane that is not on screen never
   * gets a frame, and a caret that only arrives when somebody is looking is a
   * caret that never arrives at all.
   *
   * Returns its own canceller, so every caller is an effect body's one-liner.
   */
  const takeCaret = useCallback(() => {
    let live = true;
    const put = () => {
      if (!live) return;
      const box = boxRef.current;
      if (!box) return;
      // A draft landing late must not take the keyboard from another box.
      if (focusIsElsewhere(box.form ?? box)) return;
      const doc = (box as { ownerDocument?: Document }).ownerDocument
        ?? (typeof document === "undefined" ? undefined : document);
      if (doc?.activeElement !== box) box.focus({ preventScroll: true });
      // Guarded because a textarea that is not in a document (and every test
      // double) may refuse the call, and a throw here would cost the focus as
      // well as the caret.
      try {
        const end = box.value.length;
        box.setSelectionRange(end, end);
      } catch {
        // No selection API — the focus above is the half that matters.
      }
    };
    put();
    const again = setTimeout(put, 0);
    return () => {
      live = false;
      clearTimeout(again);
    };
  }, [boxRef]);

  /**
   * …AND AGAIN ONCE A RESTORED DRAFT IS IN THE BOX (`seededAt`, Akshil QA
   * 2026-09-14), with the caret at the END of it.
   *
   * The seed answers well after the mount, so this is the call that actually
   * lands the caret for a session whose composer opened on stored words — and
   * the caret goes after them, because a caret in the middle of a restored
   * sentence is its own small bug.
   *
   * Gated on `autoFocus` like the mount effect above: a landing page, a preview
   * and a `noFocus` host must not be made to take the keyboard by a draft that
   * happened to load.
   */
  useEffect(() => {
    if (!seededAt || !autoFocus) return;
    return takeCaret();
  }, [seededAt, autoFocus, takeCaret]);

  // Stranded follow-ups come back. Keyed on `seq` and not on the text, so the
  // same words stranded twice are delivered twice — and the box takes the
  // keyboard, because there is now something in it the user has to decide about.
  // A DELIVERY LEDGER rather than a dependency list: the same words stranded
  // twice arrive as two deliveries with two `seq`s, and any re-render in between
  // must not re-append the one already taken.
  const delivered = useRef(0);
  useEffect(() => {
    if (!restore || restore.seq === delivered.current) return;
    // A stranded follow-up's text is never empty. The seat only ever APPENDS
    // now: the one caller that replaced the whole box was the draft MOVE out of
    // the Recent list, and a press on a draft row no longer moves anything — it
    // opens the record where it already lives (design §1).
    if (!restore.text) return;
    delivered.current = restore.seq;
    // Words going back INTO the box, so the stale-render latch stands down for
    // them exactly as it does for a keystroke (`spent`).
    spent.current = null;
    // …and they are the reader's: a ↑ walk in progress ends here rather than
    // letting a later ↓ replace the handed-back line with the pre-walk draft.
    histIdx.current = null;
    const back = restore.text;
    // A single newline, and only when there is something to join to: a press
    // must never eat words the reader is still typing.
    setText((prev) => (prev.trim() ? prev.replace(/\s*$/, "\n") + back : back));
    // The words always come back; the caret only when nobody is typing elsewhere.
    const box = boxRef.current;
    if (!focusIsElsewhere(box?.form ?? box)) box?.focus({ preventScroll: true });
    grow();
  }, [restore, boxRef, grow]);

  // A tray still uploading holds the send back rather than sending half of it.
  const attaching = !!attachPending;
  /**
   * THE ONE THING THAT DISABLES SEND, and it took an owner decision to put it
   * there (P4R1-2). `blocked` is chat-only for the same reason the box's own
   * `disabled` is — the landing card has no session for a message to be pending
   * IN (T:16851) — and `!running` is the half that must never be dropped: while
   * a turn streams this button IS the Stop, and a chat that cannot end its own
   * running turn is a worse state than the pollution the block prevents.
   */
  const sendBlocked = variant === "chat" && !!blocked && !running;
  /**
   * …AND THE HOP'S FREEZE IS UNDER THE SAME ROOF (Bugbot 4035295068).
   *
   * The freeze shut this button so a press could not spend the very words the
   * hop is carrying — a good rule about SEND, and a dead door on STOP. Mid-turn
   * this control is the Stop, the hop's own round trips can run for seconds on a
   * tray of pictures, and a reader who hits Schedule during a live reply would
   * have had no way to end it. `!running` for exactly the reason `sendBlocked`
   * carries it: nothing may take the exit away from a streaming turn.
   */
  const hopFrozen = hopping && !running;

  // ---- THE SLASH-COMMAND MENU (SPEC C-3) -----------------------------------
  //
  // Open while the box holds only a `/token` (`menuQuery`), or after `/help`
  // with an empty box (`helpOpen`). Esc or leaving the box dismisses it for
  // the text it was dismissed at; the next keystroke brings it back.
  const menuId = useId();
  const [menuIdx, setMenuIdx] = useState(0);
  const [helpOpen, setHelpOpen] = useState(false);
  const [menuDismissed, setMenuDismissed] = useState<string | null>(null);
  const menuAll = useMemo(() => menuCommands(slashCommands), [slashCommands]);
  const menuQ = onLocalCommand ? (helpOpen && !text ? "" : menuQuery(text)) : null;
  const menuRows = useMemo(
    () => (menuQ === null ? [] : filterCommands(menuAll, menuQ)),
    [menuAll, menuQ],
  );
  const menuOpen =
    menuQ !== null && menuRows.length > 0 && menuDismissed !== text && !blocked && !hopping && !answer;
  const menuActive = Math.min(menuIdx, Math.max(0, menuRows.length - 1));
  /** The words go, the tray stays: what a local command leaves behind — the
   *  same as the reader deleting the line by hand, latched like a send so a
   *  render older than this cannot hand the words back (`spent`). */
  const clearWords = useCallback(() => {
    spent.current = boxShape(textRef.current, 0);
    textRef.current = "";
    dirtyRef.current = !hasSessionRef.current && trayDraftRef.current.length > 0;
    episode.current += 1;
    // A send ends the ↑ walk, even one whose words match the last prompt
    // (which adds no row to `history`, so the length effect would not notice).
    histIdx.current = null;
    setText("");
    grow();
  }, [grow]);
  const pickCommand = useCallback(
    (name: string) => {
      const next = acceptText(name);
      spent.current = null;
      typedRef.current = true;
      setHelpOpen(false);
      setMenuIdx(0);
      setText(next);
      grow();
      const box = boxRef.current;
      if (box) {
        box.focus({ preventScroll: true });
        // The caret after the space, ready for an argument.
        try {
          box.setSelectionRange?.(next.length, next.length);
        } catch {
          /* a box that cannot place a caret still has the words */
        }
      }
    },
    [boxRef, grow],
  );

  // A recalled prompt lands like typed words (the stale-render latch stands
  // down, the box grows) with the caret at its end, as Claude Code places it.
  const recall = useCallback(
    (words: string) => {
      spent.current = null;
      typedRef.current = true;
      setHelpOpen(false);
      setMenuIdx(0);
      // A recalled `/compact` is a line to resend, not a query: the command
      // menu stays shut for it (and so keeps its hands off ↑/↓), exactly as
      // after an Esc — until the reader edits the line.
      setMenuDismissed(words);
      setText(words);
      grow();
      const box = boxRef.current;
      if (!box) return;
      try {
        box.setSelectionRange?.(words.length, words.length);
      } catch {
        /* a box that cannot place a caret still has the words */
      }
    },
    [boxRef, grow],
  );

  const submit = useCallback((seed?: string, mode?: "now" | "hold"): boolean => {
    // Nothing leaves this composer while a scheduled message is pending — not a
    // typed line, not a follow-up (T:17871).
    if (blocked) return false;
    // ... nor while a chip is still attaching, on EITHER road: both of them
    // empty the tray, and both would leave the pending files behind. The box
    // KEEPS its words (the `setText("")` below is past this door), so the same
    // Enter a moment later sends the message the user actually wrote.
    if (attaching) return false;
    // ... nor while a Schedule hop is mid-air. Those words are already on their
    // way to a card; sending them here spends them twice, and the hop behind it
    // is left writing a message that has been said (Bugbot 4034977395).
    if (hoppingRef.current) return false;
    onBoxActivity?.("send");
    // NO REFUSAL FOR A SEND IN FLIGHT. This door (`sendBusy`, once a ref) used to
    // return false here — silently, the words left in the box — and a fast
    // second Enter was eaten, then glued onto the third (multi-send QA
    // 2026-09-19). The parent parks such a line in its outbox now (Claude
    // Code's own behaviour: Enter while it works queues), so the box clears
    // exactly as for any other send.
    // The programmatic send's seed, appended on the `restore` seat's own join
    // rule (a newline, and only when there is something to join to) — the box
    // may hold words the walkthrough's intro is being added to.
    const extra = typeof seed === "string" ? seed.trim() : "";
    const typed = text.trim();
    // A BLANK LINE between them, which is T:7391's own join (`v ? v + "\n\n" +
    // seed : seed`). Not cosmetic: a blank line is the paragraph boundary both
    // in the outgoing markdown and in the annotation stanza grammar, so a
    // single newline ran the reader's draft into the walkthrough's intro and
    // changed what the model reads.
    const message = extra ? (typed ? typed.replace(/\s*$/, "") + "\n\n" + extra : extra) : typed;
    // PICK MODE: Enter starts the breakout; it never reaches the main session.
    if (pickSubmit && !pickSubmit.canStart) return false;
    if (pickSubmit && !message) {
      pickSubmit.onStart("");
      return true;
    }
    // …EXCEPT A WORDLESS ONE. Notes or pictures alone cannot be parked: the
    // notes' photograph is taken at the moment of sending (`beginSend`) and a
    // parked round would photograph a pane that has moved on, and the tray
    // belongs to the send in flight until it has taken its own pictures. So
    // ✓ Done (and a bare-picture send) inside the window still refuses — the
    // round stays armed, the chips stand, and the reader is told
    // (`ClaudeChat`'s "Your notes were not sent: the last message is still
    // going out"). Words always go.
    if (sendBusyRef.current && !message) return false;
    // THE LIVE HALF FIRST-CLASS, not a fallback: a round of notes committed a
    // microtask ago is exactly as real as one the last paint drew a chip for.
    if (!message && !hasAttachments && !hasAttachmentsNow?.()) return false;
    const secretOpen = holdDraftRef.current;
    // A LOCAL SLASH COMMAND IS ANSWERED HERE AND NEVER SENT (SPEC C-3). Only a
    // typed line: a programmatic send's seed is never a command.
    const local = onLocalCommand && !extra && !pickSubmit ? classifyCommand(message) : null;
    if (local && local.kind === "local") {
      const words = textRef.current;
      clearWords();
      setMenuIdx(0);
      // `/help` alone is this composer's own menu; with words after it, the
      // host refuses it like any other argument it would throw away.
      if (local.name === "help" && !local.arg) {
        setMenuDismissed(null);
        setHelpOpen(true);
      } else if (onLocalCommand!(local) === false) {
        // Refused (a bad argument): the words come back to be fixed.
        spent.current = null;
        textRef.current = words;
        setText(words);
      }
      boxRef.current?.focus({ preventScroll: true });
      return true;
    }
    // A TIME IS PICKED: this press SCHEDULES the words instead of sending them
    // (the When pill; Akshil, 2026-11-29). Enter and the button alike. Not a
    // programmatic send (✓ Done's notes are photographed at the moment they
    // go) and not a breakout pick. Words are required — a task is an
    // instruction — and a take still being transcribed holds it, the rule the
    // calendar button kept.
    if (scheduling && !extra && !pickSubmit && !secretOpen) {
      if (!message) {
        notify({ title: "Write what the task should do to schedule it", tone: "error" });
        return false;
      }
      if (micLive) {
        notify({ title: MIC_HOLDS_SCHEDULE, tone: "error" });
        return false;
      }
      // A ROUND OF NOTES HOLDS IT (review, PR #2516): a scheduled task would
      // carry the words without the round's notes, so it is refused like the
      // pill beside it is, with the same reason.
      if (navLocked) {
        notify({ title: navLockedReason || "Finish or cancel the comments first", tone: "error" });
        return false;
      }
      void scheduleBox(message);
      return true;
    }
    // A SEND SPENDS THE BOX THE SAME WAY AN ANSWERED DIALOG DOES, and a render
    // older than this line would otherwise hand a sent sentence to the unmount
    // save as an unfinished task (`spent`).
    spent.current = boxShape(textRef.current, trayDraftRef.current.length);
    textRef.current = "";
    // A SEND ENDS THE ↑ WALK: the recalled line went out, and ↓ has no draft
    // to hand back into an empty box.
    histIdx.current = null;
    // BOTH MIRRORS, not just the words (Bugbot 4036328238). The tray mirror used
    // to be left holding the spent chips until a render replaced it — and the
    // latch, doing its job, is exactly what stops a stale render replacing it.
    // `dirtyRef` is made of the two, so a bare picture left in the mirror was an
    // "unsaved message" the unmount filed all over again.
    trayDraftRef.current = [];
    dirtyRef.current = false;
    // THE SEED'S ANSWER IS ABOUT A SENTENCE THAT HAS NOW BEEN SENT (`episode`,
    // Bugbot 4027549698). A GET dispatched on mount and landing after this line
    // used to find an empty box and fill it back up with the words this send
    // just spent.
    episode.current += 1;
    setText("");
    if (draftKeyRef.current) {
      // THE DRAFT IS SPENT, AND SAYING SO IS THE WHOLE OF IT.
      //
      // `reset` first and with the value the box is ABOUT to have, so the render
      // that empties the box is not read as the reader clearing their draft.
      // `markDeleted` is then one statement to the one writer of this record:
      // the record should not exist. It waits for nothing and orders nothing — a
      // PUT already on the wire is what the syncer is waiting on anyway, and the
      // DELETE goes out behind it with a higher sequence, so the send can no
      // longer be overtaken by the autosave of the sentence it just sent.
      //
      // A FOLLOW-UP TYPED IN THE NEXT BREATH IS SAFE FOR THE SAME REASON. It is
      // a newer statement about the same key, so it supersedes the delete
      // instead of racing it: the record ends up holding the follow-up, and the
      // sent sentence is never resurrected on the way there.
      autosaveRef.current.reset({ text: "", attachments: [] });
      // Other boxes on this page holding the chat (a kept seat, the card) empty
      // now too, instead of keeping the sent words to file again later. Before
      // `markDeleted`, which drops the page's cached words: a box mounting later
      // reads the record (a draft another window types after this send).
      if (hasSessionRef.current) echoDraftText(draftKeyRef.current, "", echoToken);
      draftSyncer(draftKeyRef.current).markDeleted();
      // …and the held key's unmount/swap save has nothing left to say about it.
      settledKey.current = draftKeyRef.current;
      // A FOLLOW-UP TYPED IN THE NEXT BREATH NEEDS A KEY OF ITS OWN: the host
      // holds a fresh one, so nothing typed after a Send lands under the sent
      // draft's key (review, 2026-09-17).
      if (!hasSessionRef.current) onHeldGoneRef.current?.();
    }
    // PICK MODE: the words are the breakout's first message.
    // WHILE A SECRET CARD IS OPEN every mode below goes the ordinary road, the
    // one the host routes through the card (`secretOpen`): a held, now,
    // scheduled or breakout send would carry the words past it.
    if (pickSubmit && !secretOpen) pickSubmit.onStart(message);
    // SEND NOW (Ctrl+X while live): the turn is interrupted and this line runs next.
    else if (mode === "now" && running && onSendNow && !secretOpen) onSendNow(message);
    // HOLD (Ctrl+Enter while live): the line waits for the session to be done.
    else if (mode === "hold" && running && onSendHeld && !secretOpen) onSendHeld(message);
    // A live run gets this message DIRECTLY instead of parking it in a
    // page-side array (T:17889-17899).
    else if (running && onFollowUp) onFollowUp(message);
    else {
      onSend(message, {
        model: controls.model,
        effort: controls.effort,
        permission: controls.permission,
      });
    }
    // AND THE CARET GOES BACK IN THE BOX (T:16687 — `scrollBottom();
    // focusBox(box)` in `sendMessage`'s `finally`). An Enter-send never noticed,
    // because focus was already there; clicking Send left it on `.c-send`, so
    // the next keystroke typed nothing and the reader had to click back into a
    // box they had just used. `preventScroll`, like every other focus call
    // here: the transcript's own follow effect owns the scroll, and a focus
    // that also scrolls fights it.
    //
    // UNLESS THE SEND ITSELF MOVED FOCUS INTO A CARD (a secret card's field,
    // `composerCard`'s `secret` route): the caret stays where the send put it.
    if (!document.activeElement?.closest?.("[data-perm-id]")) boxRef.current?.focus({ preventScroll: true });
    return true;
  }, [
    blocked,
    attaching,
    text,
    hasAttachments,
    hasAttachmentsNow,
    running,
    onFollowUp,
    onSendNow,
    onSendHeld,
    onSend,
    controls,
    boxRef,
    onLocalCommand,
    clearWords,
    pickSubmit,
    scheduling,
    micLive,
    scheduleBox,
    navLocked,
    navLockedReason,
    onBoxActivity,
  ]);
  useEffect(() => {
    if (!pickStartRef) return;
    pickStartRef.current = () => void submit();
    return () => {
      pickStartRef.current = null;
    };
  }, [pickStartRef, submit]);

  // The seat for the programmatic send. In an EFFECT so a render React throws
  // away (StrictMode's double invoke, a concurrent attempt that loses) cannot
  // leave its own `submit` installed for the recorder to press.
  useEffect(() => {
    if (!submitRef) return;
    submitRef.current = submit;
    return () => {
      if (submitRef.current === submit) submitRef.current = null;
    };
  }, [submitRef, submit]);

  const onKeyDown = useCallback(
    (ev: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // A QUESTION OWNS THE BOX (D1583): Enter is the card's primary action —
      // the next question, or the card sent from the last one (T3's composer
      // sends every submit there). Shift+Enter is a newline, as are the phone's
      // Enter and an IME's commit. No history walk, no queued pull, no send-now
      // or hold chord: the box is not holding a message.
      if (answerRef.current) {
        if (ev.key !== "Enter" || ev.shiftKey) return;
        if (enterIsNewline() && !ev.ctrlKey && !ev.metaKey) return;
        if (ev.nativeEvent?.isComposing || ev.keyCode === 229) return;
        ev.preventDefault();
        answerRef.current.onAdvance();
        return;
      }
      // THE COMMAND MENU HAS THE ARROWS, ENTER, TAB AND ESC WHILE IT IS OPEN
      // (`menuKey`); every other key is the box's.
      // NOT MID-COMPOSITION: an IME's Enter/arrows pick its own candidates.
      if (menuOpen && !ev.nativeEvent?.isComposing) {
        let k = menuKey(ev.key, menuActive, menuRows.length, ev.shiftKey);
        // A FULLY TYPED NAME IS A COMMAND, NOT A QUERY: Enter on `/compact`
        // with `compact` highlighted sends it, rather than rewriting it to
        // `/compact ` and asking for a second Enter. Tab still only accepts.
        if (
          k?.type === "accept" &&
          ev.key === "Enter" &&
          // CASE-SENSITIVE, as `classifyCommand` is: `/CLEAR` accepts the row
          // (`/clear `) rather than sending a name nothing will recognise.
          menuRows[menuActive]?.name === (menuQ ?? "")
        ) {
          k = null;
        }
        if (k) {
          ev.preventDefault();
          if (k.type === "move") setMenuIdx(k.index);
          else if (k.type === "accept") pickCommand(menuRows[menuActive].name);
          else {
            // Esc closes the menu and goes no further: not the annotation
            // mode's, not the host's (`ClaudeChat`'s document listener reads
            // `defaultPrevented`).
            ev.stopPropagation();
            setHelpOpen(false);
            setMenuDismissed(text);
          }
          return;
        }
      }
      // ↑ IN AN EMPTY BOX PULLS THE NEWEST PARKED LINE BACK — Claude Code's
      // "Press up to edit queued messages". Only with nothing typed: in a box
      // with words, ↑ is the caret's.
      // AN IME'S ARROWS PICK ITS CANDIDATES; a modified arrow (Shift extends a
      // selection, Alt/Cmd jump) is the caret's. Neither walks anything.
      const arrowOwned =
        ev.nativeEvent?.isComposing || ev.shiftKey || ev.altKey || ev.metaKey || ev.ctrlKey;
      if (ev.key === "ArrowUp" && !arrowOwned) {
        if (onPullQueued && (queuedCount ?? 0) + (notSentCount ?? 0) > 0 && !text.trim()) {
          const back = onPullQueued();
          if (back !== null) {
            ev.preventDefault();
            // Words going back INTO the box, so the stale-render latch stands
            // down for them exactly as for a keystroke (`spent`, the restore
            // seat's rule).
            spent.current = null;
            setText(back);
            grow();
            return;
          }
        }
        // …AND A LINE THE RUN ALREADY HOLDS comes back the same way, once the
        // run confirms it had not read it yet, through the restore seat. A
        // refusal leaves the line queued.
        if (onUnqueue && hasQueued && !text.trim()) {
          ev.preventDefault();
          onUnqueue();
          return;
        }
        // ↑ WALKS BACK THROUGH THIS SESSION'S OWN PROMPTS — Claude Code's
        // prompt history. From an EMPTY box at once; from a box with words only
        // with the caret at the very start, so inside a draft ↑ is the caret's
        // — and on the first visual row the browser's own ↑ puts the caret at
        // the start, so a wrapped line costs one extra press and never a
        // mis-recall. No "first logical line" test: a soft-wrapped line has
        // rows the text has no newline for. ONCE WALKING (words untouched
        // since the recall), ↑/↓ keep walking wherever the caret is: a
        // recalled multi-line message must not trap the arrows. Any edit ends
        // the walk (`onChange`) and the arrows are the caret's again.
        if (!history?.length) return;
        const at = histIdx.current;
        const caret = ev.currentTarget?.selectionStart ?? 0;
        if (at === null && text && caret !== 0) return;
        const next = at === null ? history.length - 1 : at - 1;
        ev.preventDefault();
        if (next < 0) return;
        if (at === null) histDraft.current = text;
        histIdx.current = next;
        recall(history[next]);
        return;
      }
      // ↓ WALKS FORWARD AGAIN, and past the newest prompt hands back the
      // draft ↑ took the box from. Only while walking: an idle box's ↓ is
      // nobody's, and a caret anywhere in a recalled line still walks.
      if (ev.key === "ArrowDown" && !arrowOwned) {
        const at = histIdx.current;
        if (at === null || !history) return;
        ev.preventDefault();
        if (at + 1 < history.length) {
          histIdx.current = at + 1;
          recall(history[at + 1]);
        } else {
          histIdx.current = null;
          recall(histDraft.current);
        }
        return;
      }
      // CTRL+X is the second send-now chord. Ctrl ONLY, and only with words and
      // no selection: on Win/Linux Ctrl+X still CUTS a selection, so a selected
      // range, an IME composition or an empty box leaves the key to the browser.
      // Idle, it is the plain send.
      if (
        (ev.key === "x" || ev.key === "X") &&
        ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey &&
        !ev.nativeEvent?.isComposing &&
        !text.trim() && running && hasQueued && onSendQueuedNow
      ) {
        const t = ev.currentTarget as HTMLTextAreaElement | undefined;
        if (t && t.selectionStart !== t.selectionEnd) return;
        ev.preventDefault();
        onSendQueuedNow();
        return;
      }
      if (
        (ev.key === "x" || ev.key === "X") &&
        ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey &&
        !ev.nativeEvent?.isComposing &&
        text.trim()
      ) {
        const t = ev.currentTarget as HTMLTextAreaElement | undefined;
        if (t && t.selectionStart !== t.selectionEnd) return;
        ev.preventDefault();
        submit(undefined, "now");
        return;
      }
      if (ev.key !== "Enter") return;
      // Shift+Enter is a newline. Enter never STOPS a run — a user drafting the
      // next message mid-run must not kill the turn with a keystroke meant to
      // queue text (T:17915). CTRL+Enter while a run is LIVE holds the line
      // until the session is done (D1462): it is not written into the run.
      // Ctrl ONLY, never Cmd: ⌘↩ is the annotation round's ✓ Done chord
      // (`pressDoneChord`, ClaudeChat's `autoSubmit`) and must not be shadowed.
      // Cmd/Ctrl+Enter idle is the same send it always was, for the hands that
      // learned it in every other composer in this app.
      if (ev.shiftKey) return;
      // ON THE PHONE Enter is a newline too (`enterIsNewline`): the send
      // button sends. A hardware keyboard's Cmd/Ctrl+Enter still does.
      if (enterIsNewline() && !ev.ctrlKey && !ev.metaKey) return;
      // AN IME'S Enter COMMITS ITS CANDIDATE; it never sends.
      if (ev.nativeEvent?.isComposing || ev.keyCode === 229) return;
      ev.preventDefault();
      submit(undefined, ev.ctrlKey && !ev.metaKey ? "hold" : undefined);
    },
    [submit, running, hasQueued, onSendQueuedNow, onPullQueued, onUnqueue, queuedCount, notSentCount, text, grow, history, recall, menuOpen, menuActive, menuRows, menuQ, pickCommand],
  );

  // THE BUTTON IS STOP WHILE A RUN IS LIVE — except on the phone with words in
  // the box: Enter is a newline there (`enterIsNewline`), so the button is the
  // only way to send a follow-up mid-run. An empty box keeps Stop.
  // …AND WITH A TIME PICKED AND WORDS IN THE BOX (Bugbot, PR #2516): Enter
  // schedules then, so the button must say Schedule too, never Stop. Once that
  // schedule is out (`hopping`) the words are spoken for and Stop comes back —
  // a streaming turn never loses its exit (Bugbot 4035295068).
  const scheduleArmed = scheduling && !pickSubmit;
  const stopFace = running && !pickSubmit
    && !((enterIsNewline() || (scheduleArmed && !hopping && !answer)) && !!shown.trim());
  /** Send will schedule: the button wears the clock (`.c-send.is-schedule`). */
  const scheduleFace = scheduleArmed && !stopFace && !answer;
  const focusBox = useCallback(
    () => boxRef.current?.focus({ preventScroll: true }),
    [boxRef],
  );

  const collapsed = variant === "chat" && !active && !blocked && !micLive;
  // The chat text zoom reaches the textarea only while the card is OPEN
  // (chat.css), so folding/unfolding changes its line height with no new
  // value or width for the auto-grow hook to hear: re-fit on the flip, or a
  // draft unfolded at 150 % keeps its 1× height and clips (Bugbot, #2233).
  useLayoutEffect(() => {
    grow();
  }, [collapsed, grow]);
  // …AND A DRAFT PAST THE LINE OPENS IT (`smallCard`): the folded box is one
  // line tall with its overflow hidden, so the moment the words need a second
  // line the card opens to show them, and stays open. The words can outgrow
  // the line without a keystroke too — a card dragged narrower rewraps them —
  // so the box's width is watched while folded. Only the chat the card SHOWS,
  // and only WITH THE READER IN IT (Akshil, 2026-11-07: "a draft that is two
  // lines — on hover show me the compressed one, but if I click it should
  // open the expanded view"): a hover leaves a long draft folded; the press
  // that puts the caret in the box opens it.
  useLayoutEffect(() => {
    if (!smallCard || !smallCardShown || !within || !collapsed) return;
    const box = boxRef.current;
    if (!box) return;
    const check = () => {
      // AN EMPTY BOX IS ONE LINE, WHATEVER ITS PLACEHOLDER DOES (Akshil,
      // 2026-12-11: "when it is empty it is not one line … I click and switch
      // and it expands in small screen"). Chromium counts a wrapped
      // placeholder in `scrollHeight`, and a narrow card leaves the folded box
      // ~110px beside the clip, mic and label — so "Reply to Claude…" wrapped
      // and read as a draft past the line, opening the card on a click or on
      // switching back to the chat. Only words in the box open it.
      if (!box.value) return;
      // A box with no width yet (mid-mount) wraps everything: not a reading.
      if (box.clientWidth > 0 && box.scrollHeight > box.clientHeight + 1) setOpened(true);
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(check);
    ro.observe(box);
    return () => ro.disconnect();
  }, [smallCard, smallCardShown, within, collapsed, text, boxRef]);
  const openSmallCard = useCallback(() => {
    setOpened(true);
    boxRef.current?.focus({ preventScroll: true });
  }, [boxRef]);
  // THE FOLDED MIC'S PRESS OPENS THE CARD: the take's clock and its stop are
  // the shelf seat's, and the words land in the box the card is opening on.
  const openForMic = smallCard ? openSmallCard : focusBox;
  // WHICH AGENT THE BOX SPEAKS TO (D18): the pill's answer, else the catalog's
  // default. Subscribed, so the first read and a Preferences switch repaint.
  const agents = useAgentBackends();
  const agentWord = agentLabel(controls.backend || agents.default);

  return (
    <>
      {/* THE TRAY IS A SIBLING ABOVE THE CARD, NOT A CHILD OF IT (T:4154's
          `<div class="annchips" id="annchips-chat">` and T:4220's home twin,
          both preceding the composer box). Rendered inside the form it was
          enclosed by the card's border and inset by the textarea's 15px gutter
          — a chip in a box instead of a chip floating above one, 30px narrower
          (visual pass 2, FIX-16). Nothing below moves: the textarea lands at
          the same y on both sides either way; what changes is which side of the
          border the chip is on. */}
      {chips}
      <VoiceFailedBanner failed={mic.failed} retry={mic.retry} dismiss={mic.dismiss} />
      {walkthroughFailed ? <VoiceFailedBanner {...walkthroughFailed} /> : null}
      {/* THE ONE LINE THE CLI PRINTS ABOVE ITS PROMPT (spec §4), in the same
          seat: directly over the box, outside the card, where the tray chips
          and the schedule block already say the things a reader needs BEFORE
          they type rather than after. Verbatim copy, dim, no icon, and gone
          entirely below the warning threshold — a context line that is always
          there is a context line nobody reads, which is exactly why the CLI
          shows it for the last 20k tokens only. */}
      <form
        ref={formRef}
        className={collapsed ? "c-composer is-idle" : "c-composer"}
        // FOCUS opens the card — a click in it, a Tab into it, or `autoFocus`
        // on arrival — and focus leaving it folds the card back (`onFormBlur`).
        onFocus={variant === "chat" ? onFormFocus : undefined}
        onBlur={variant === "chat" ? onFormBlur : undefined}
        onSubmit={(ev) => {
          ev.preventDefault();
          // The submit event is the send BUTTON's path (Enter in the box never
          // reaches here): while a run is live the button is a stop button
          // (T:17909-17914).
          if (stopFace) {
            onStop();
            return;
          }
          // The button's other face while a question owns the box: the card's
          // primary action, as Enter is.
          if (answerRef.current) {
            answerRef.current.onAdvance();
            return;
          }
          submit();
        }}
      >
        {/* WHAT THE NEXT TURN RUNS WITH, READABLE WHILE THE CARD IS FOLDED
            (Akshil, 2026-10-01): the pills live in the shelf, and the shelf is
            gone while idle, so a folded card said nothing about model or
            effort. One dim line INSIDE the card, immediately left of Send and
            centred on it (the form is `position: relative` and Send is pinned
            to its corner, so the label is seated against Send). It fades as the
            shelf opens and the pills take over saying the same thing, and it
            says nothing while the pills are still settling. */}
        {variant === "chat" ? (() => {
          const metaShown = collapsed && controls.ready !== false && !!controls.model;
          const metaClass = (metaShown ? "c-composer-meta" : "c-composer-meta is-hidden")
            + (scheduling ? " has-when" : "");
          const words = (
            <>
              <span>{modelLabelsOf(controls.backend)[controls.model] ?? MODEL_LABELS[controls.model] ?? controls.model}</span>
              {/* No effort to say for a model that takes none (the pill is
                  hidden too): the model alone, without a dangling dot. */}
              {controls.effort ? (
                <>
                  <span className="c-composer-meta-dot" aria-hidden="true" />
                  <span>{controls.effort}</span>
                </>
              ) : null}
              {/* …AND WHEN, once a time is picked (review, PR #2516): the
                  pill is in the hidden shelf, and Send will schedule. */}
              {scheduling ? (
                <>
                  <span className="c-composer-meta-dot" aria-hidden="true" />
                  <span className="c-composer-meta-when">{whenText}</span>
                </>
              ) : null}
            </>
          );
          // THE RAIL CARDS' DOOR INTO THE SHELF (`smallCard`): the label is a
          // button there, and the one press that opens the card.
          const meta = smallCard ? (
            <button
              type="button"
              className={metaClass + " is-opener"}
              data-testid="composer-meta"
              aria-label="Show model and effort"
              title="Show model and effort"
              tabIndex={metaShown ? 0 : -1}
              aria-hidden={!metaShown}
              onClick={openSmallCard}
            >
              {words}
            </button>
          ) : (
            <div className={metaClass} aria-hidden={!collapsed} data-testid="composer-meta">
              {words}
            </div>
          );
          // THE PAPERCLIP WHILE FOLDED (owner, 2026-11-09: "the clip icon also
          // shows up in the collapsed composer … left of model and effort"):
          // the shelf's clip is gone with the shelf, so the folded card has
          // its own, leading the label in Send's seat (`.c-composer-idle-end`).
          // It fades as the card opens and the shelf's clip takes over, as the
          // label does for the pills.
          return (
            <div className="c-composer-idle-end">
              {/* No clip while a question owns the box (T3: an answer here
                  cannot carry files, so its attach action is not offered). */}
              {onAttachFiles && !answer ? (
                <AttachButton
                  onFiles={onAttachFiles}
                  className="c-attach-idle"
                  hidden={!collapsed}
                  skipTab
                  disabled={!!navLocked}
                  {...(navLocked && navLockedReason ? { disabledReason: navLockedReason } : {})}
                />
              ) : null}
              {/* THE MIC WHILE FOLDED, right of the clip as in the shelf. */}
              {dictate ? (
                <MicButton
                  mic={mic}
                  className="c-mic-idle"
                  hidden={!collapsed}
                  skipTab
                  disabled={!!navLocked || hopping}
                  {...(navLocked && navLockedReason ? { disabledReason: navLockedReason } : {})}
                  onPress={openForMic}
                />
              ) : null}
              {/* BACKGROUND TASKS WHILE FOLDED: the shelf row (and its chip) is
                  gone, so the folded card seats its own, just before the model
                  label. Focus/blur stop here so pressing it opens the task
                  list without unfolding the card. */}
              {tasksChip && collapsed ? (
                <span
                  className="c-idle-tasks"
                  onFocus={(ev) => ev.stopPropagation()}
                  onBlur={(ev) => ev.stopPropagation()}
                >
                  {tasksChip}
                </span>
              ) : null}
              {meta}
            </div>
          );
        })() : null}
        {menuOpen ? (
          <CommandMenu
            id={menuId}
            rows={menuRows}
            active={menuActive}
            onPick={pickCommand}
            onHover={setMenuIdx}
          />
        ) : null}
        {lead ?? null}
        <textarea
          ref={boxRef}
          rows={variant === "home" ? 2 : 1}
          placeholder={
            answer && !(micLive && mic.busy)
              ? answer.placeholder
              : blocked && blockedPlaceholder
              ? blockedPlaceholder
              : micLive && mic.busy
                ? // What the transcription is doing, where the words will land.
                  mic.note || "Transcribing…"
              : pickPlaceholder
                ? pickPlaceholder
                : variant === "home"
                ? // `homePlaceholderFor` names the KIND once the pane has decided
                  // it ("Ask Claude about this project…"); the markup's own
                  // kind-free wording stands until then (T:5392).
                  placeholder || homePlaceholderForAgent(agentWord)
                : cardPlaceholder || chatPlaceholderFor(agentWord)
          }
          spellCheck={false}
          // AND GRAMMARLY OFF, all three spellings, exactly as T:4156-4157 and
          // T:4227-4228 ship them beside `spellcheck`. Not cosmetic: Grammarly
          // injects a sibling contenteditable and a floating button INTO this
          // element's box, and `ui/fit.ts`'s `readRow` prices `row.children` — an
          // injected node in that chain is precisely the surprise a measured
          // ladder cannot absorb.
          data-gramm="false"
          data-gramm_editor="false"
          data-enable-grammarly="false"
          disabled={blocked || !!answer?.disabled}
          // READ-ONLY, NOT DISABLED, while a hop is out: the words are still the
          // reader's to see and to copy, and `disabled` would take the caret out
          // of the box mid-gesture. `[readonly]` wears the same dim as
          // `:disabled` (styles/composer.css).
          readOnly={hopping}
          value={shown}
          onChange={(ev) => {
            const value = ev.currentTarget.value;
            // A QUESTION OWNS THE BOX: the keystroke is its answer, and the
            // chat's draft behind it is left exactly as it was (T3's
            // `onChangeActivePendingUserInputCustomAnswer`).
            if (answerRef.current) {
              answerRef.current.onText(value);
              if (!smallCard) setWithin(true);
              grow();
              return;
            }
            onBoxActivity?.("type");
            // A KEYSTROKE IS NEVER THE STALE RENDER (`spent`). The reader
            // retyping the very sentence they just saved is a NEW set of words,
            // and a latch left standing would read the render that paints them
            // as the one that predates the clear.
            spent.current = null;
            typedRef.current = true;
            // Editing a recalled line makes it the reader's: the walk is over,
            // and the next ↑ starts again from the newest prompt.
            histIdx.current = null;
            setText(value);
            setHelpOpen(false);
            setMenuIdx(0);
            // A PRESS OUTSIDE FOLDS WITHOUT MOVING FOCUS (a scrollbar, a
            // non-focusing surface), so the caret can sit in a folded box and
            // no focus event comes to reopen it. Typing there is the reader in
            // the card: reopen it so the auto-grow hook can size the box. Not
            // on a rail card: its overflow door reads `within` as "the reader is
            // in it", and a hover's seeded draft must not count as that.
            if (variant === "chat" && !smallCard) setWithin(true);
            grow();
          }}
          onKeyDown={onKeyDown}
          // A COMBOBOX whenever this box has a command menu at all; the list's
          // id and the highlighted row only while it is open.
          {...(onLocalCommand
            ? {
                role: "combobox",
                "aria-autocomplete": "list" as const,
                "aria-expanded": menuOpen,
                ...(menuOpen
                  ? {
                      "aria-controls": menuId,
                      "aria-activedescendant": `${menuId}-${menuActive}`,
                    }
                  : {}),
              }
            : {})}
          // WHO HAS THE CARET, for the conflict rule above and nothing else: a
          // record that changed elsewhere is adopted into a box nobody is
          // typing in, and never over one somebody is.
          onFocus={() => {
            focusedRef.current = true;
            onBoxActivity?.("focus");
          }}
          onBlur={() => {
            focusedRef.current = false;
            onBoxActivity?.("blur");
            // The menu belongs to the box: leaving it closes the menu.
            if (menuOpen) {
              setHelpOpen(false);
              setMenuDismissed(text);
            }
            // A SENTENCE ENDS WHEN THE READER LEAVES THE BOX (Bugbot
            // 4039858841): the held road's "mid-sentence" flag is not a
            // permanent claim, and an idle box takes remote news again.
            typedRef.current = false;
            // LEAVING THE BOX IS NOT LEAVING THE PAGE (Akshil, 2026-09-17: "out
            // of focus" is the window, not the textarea). The save moments are
            // the window blur, `pagehide`, and this composer's unmount.
          }}
          {...(onPaste ? { onPaste } : {})}
        />
        {/* WHAT THE TRANSCRIPTION IS DOING, SAID ALOUD: the placeholder only
            shows in an empty box, and the mic's tooltip needs a pointer. A
            polite live region, outside the measured row. */}
        {dictate ? (
          <span className="sr-only" role="status">
            {mic.busy ? mic.note || "Transcribing…" : ""}
          </span>
        ) : null}
        {/* THE AGENT IS OFF (D17): the placeholder says so; this is the link. */}
        {blockedNote ? <div className="c-queued c-blocked-note">{blockedNote}</div> : null}
        {/* THE OUTBOX'S LINE (ui/outbox.ts): lines this PAGE is still holding,
            as against the follow-ups above that the run's host already has.
            Drawn whatever the queue flag says — these are not the project
            queue's, and ↑ is the thing to do about them. */}
        {(queuedCount ?? 0) + (notSentCount ?? 0) > 0 ? (
          <div className="c-queued c-outbox">{outboxHint(queuedCount ?? 0, notSentCount ?? 0)}</div>
        ) : null}
        {/* THE TOOLS' SHELF: a one-track grid whose row goes 1fr → 0fr while the
            composer is idle (styles/composer.css `.c-composer-tools`). A grid
            track is the one height that animates from "whatever the row needs"
            to nothing without a guessed `max-height`; the row itself is
            untouched, so the fit ladder still measures it. */}
        <div className="c-composer-tools">
        <div className="c-composer-row" ref={rowRef}>
          {/* THE AGENT PILL LEADS (D18), and only while there is a choice: with
              one agent switched on the word is said by the header, the
              placeholder and every card instead. */}
          {controls.setBackend && agents.backends.length >= 2 ? (
            <AgentSelect
              value={controls.backend || agents.default}
              onChange={controls.setBackend}
              fixed={!!controls.backendFixed}
            />
          ) : null}
          {/* AN EXPERT'S MODEL, EFFORT AND MODE ARE FIXED (`settingsFixed`: the first two in its
              settings, the mode always auto): a pill that cannot be picked only invites the
              click, so all three are left out. */}
          {settingsFixed ? null : (
            <>
              <ModelSelect
                backend={controls.backend}
                value={controls.model}
                onChange={controls.setModel}
                loading={controls.ready === false}
              />
              <EffortSelect
                backend={controls.backend}
                model={controls.model}
                value={controls.effort}
                onChange={controls.setEffort}
                loading={controls.ready === false}
              />
            </>
          )}
          {settingsFixed ? null : (
            <PermissionSelect
              backend={controls.backend}
              value={controls.permission}
              onChange={controls.setPermission}
              compact={fit !== "full"}
            />
          )}
          {/* WHEN, right after Mode (Akshil, 2026-11-29): the last of the
              words that describe the run — and the one that decides whether
              Send runs it now or schedules it. In place of the calendar
              button, and off by the calendar's two guards with their scopes:
              the schedule block is CHAT-ONLY (T:16851 — the landing has no
              session holding queued work), a nav lock applies to BOTH (a
              comment round owns the page), and a take being transcribed holds
              it too (Bugbot, PR #2372). Off, as well, while a scheduled send
              is in flight. Absent where the calendar was (`noSchedule`). */}
          {noSchedule ? null : (
            <WhenSelect
              value={when}
              onChange={onWhen}
              disabled={(variant === "chat" && !!blocked) || !!navLocked || micLive || hopping}
              {...(navLocked && navLockedReason
                ? { disabledReason: navLockedReason }
                : variant === "chat" && blocked && blockedReason
                  ? { disabledReason: blockedReason }
                  : micLive
                    ? { disabledReason: MIC_HOLDS_SCHEDULE }
                    : {})}
            />
          )}
          <span className="c-spacer" />
          {/* RIGHT SIDE, before the camera and the draft's own group: what is
              running in the background, then how much room is left to make the
              next turn in (the ring). The ring draws nothing until the
              conversation has a reading, and its "N% left" label only once it
              is warn/high; it is the first seat the ladder drops (`.is-slim`).
              While folded the chip lives in the folded row instead: this
              toolbar stays mounted (CSS-hidden), and a second chip would be a
              second Popover on the same open state that dismisses the first. */}
          {collapsed ? null : tasksChip}
          <ContextMeter
            usage={ctxUsage}
            model={ctxModel}
            runId={runId ?? null}
            sessionId={sessionId || null}
          />
          {camera}
          {/* THE PAPERCLIP, first of the draft's own group (attach, schedule,
              send) — what goes in the message, then how it leaves. Off when
              the box itself is (the schedule block, a comment round). */}
          {onAttachFiles && !answer ? (
            <AttachButton
              onFiles={onAttachFiles}
              disabled={(variant === "chat" && !!blocked) || !!navLocked}
              {...(navLocked && navLockedReason
                ? { disabledReason: navLockedReason }
                : variant === "chat" && blocked && blockedReason
                  ? { disabledReason: blockedReason }
                  : {})}
            />
          ) : null}
          {/* THE MIC, right of the clip (the Bots order: attach, then mic). Off
              when the box is, and while a schedule hop holds the words. */}
          {dictate ? (
            <MicButton
              mic={mic}
              disabled={(variant === "chat" && !!blocked) || !!navLocked || hopping}
              {...(navLocked && navLockedReason
                ? { disabledReason: navLockedReason }
                : variant === "chat" && blocked && blockedReason
                  ? { disabledReason: blockedReason }
                  : {})}
            />
          ) : null}
          <button
            className={scheduleFace ? "c-send is-schedule" : "c-send"}
            type="submit"
            // A TIME PICKED MAKES THE PRESS A SCHEDULE, and the button says so.
            aria-label={pickSubmit ? "Start breakout" : stopFace ? "Stop" : scheduleFace ? SCHEDULE_SEND_LABEL : "Send"}
            // AND THE SHUTTER WINDOW SAYS SO TOO (Bugbot, PR #1074). With the
      // `disabled` attribute gone (T:4187), the `title` is the one place to
      // say what the window IS — `sendBusy` can run to SECONDS on a large
      // pane, where `attaching` is usually a blink. A press inside it no
      // longer refuses: the line is PARKED as a queued bubble and sent when
      // the window closes (ClaudeChat's outbox), so the tooltip names the
      // wait, not a refusal.
      title={
        pickSubmit
          ? "Start breakout"
          : running && scheduleFace
          ? SCHEDULE_SEND_LABEL
          : running && (onSendNow || onSendHeld) && text.trim() && !answer
          ? SEND_NOW_TITLE
          : running
          ? // T:4187's own string, not the shorter one this shipped with
            // (visual pass 3, FIX-27). `aria-label` is `Stop` on both sides —
            // that is the control's NAME — and the tooltip is where legacy says
            // which stop it is: a turn's, not the recorder's or the app's.
            "Stop this turn"
          : sendBlocked
            ? // THE REASON, verbatim — the same sentence the banner shows and
              // the calendar button carries, so a reader refused here reads the
              // words they have already read six pixels above (T:17232-17250).
              blockedReason || BLOCKED_SEND_TITLE
            : attaching
              ? "Attaching…"
              : sendBusy
                ? "Taking the picture…"
                : hopping
                  ? // The one refusal here that ends by itself, so it names what
                    // is happening rather than something to go and fix.
                    "Scheduling…"
                  : scheduling
                    ? SCHEDULE_SEND_LABEL
                    : "Send"
      }
            // T NEVER DISABLES SEND — not for an empty box, not for a pending
            // scheduled message, not for anything. There is no `.send:disabled`
            // rule in the whole of T (T:2956-2981), the markup carries no
            // attribute (T:4187, T:4246) and no line of T's script ever sets one:
            // `applyComposerBlockState` disables the BOX (T:17218) and the
            // Schedule pill (T:17238) and leaves this button alone. T has no
            // `canSend` at all — the name in this app is T:7720's `activeRun ||
            // !sending`, which is the ANNOTATION send gate, not this button.
            //
            // So the refusals all live where T puts them: in the submit handler,
            // which swallows an empty send, a blocked composer, a chip still
            // attaching and a capture in flight. The dim bought nothing the
            // handler was not already doing, it was never reviewed (it appears in
            // none of PR1-R1..R4 or PR2-R1) and it cost the load-bearing half —
            // `disabled` also kills the STOP this button becomes mid-run, leaving
            // a reader no way out of a turn.
            //
            // The two transient windows T never had (`attaching`, `sendBusy`) say
            // so in the `title` instead, which is feedback without a dead door.
            //
            // ...WITH ONE OWNER-DECIDED EXCEPTION, AND IT IS THE SCHEDULE BLOCK
            // (P4R1-2, Akshil, 2026-09-10: Send should be disabled, and the
            // strip's three seats with it). The block is unlike every refusal
            // above it: not transient, not about this draft, and already
            // explained by a banner directly over the box — so an orange button
            // that swallows the press is the one case where the dim tells the
            // reader something the handler cannot. The rest of the rule stands
            // untouched: nothing here is disabled for an empty box, a chip still
            // attaching or a capture in flight.
            //
            // AND NEVER THE STOP. `!running` is load-bearing: a pending message
            // landing while an interactive turn streams must not strand the
            // reader with a reply they cannot end (T:17193-17195).
            // NO ATTRIBUTE TO BE FALSE. Spread rather than `disabled={x}`, so
            // every state but the block leaves this button exactly as PR3 has
            // it — `props.disabled === undefined`, which is what T's markup
            // carries and what this app's own suites read (P4 batch, "Send
            // carries no attribute to be false").
            // …AND WHILE A SCHEDULED SEND IS OUT, on the same argument: the
            // press is not transient-and-harmless, it would spend the very
            // words that request is carrying (Bugbot 4034977395).
            {...(sendBlocked || hopFrozen ? { disabled: true } : {})}
          >
            {stopFace ? (
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <rect
                  x="4"
                  y="4"
                  width="8"
                  height="8"
                  rx="1.5"
                  fill="currentColor"
                />
              </svg>
            ) : scheduleFace ? (
              // A CLOCK FOR A SCHEDULED SEND (review, PR #2516): the folded
              // card hides the When pill, so Send itself says it will wait.
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
                data-testid="send-schedule-glyph"
              >
                <circle cx="8" cy="8" r="5.6" stroke="currentColor" strokeWidth="1.8" />
                <path
                  d="M8 5v3.2l2 1.3"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            ) : (
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M8 13V3M8 3L3.5 7.5M8 3l4.5 4.5"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </button>
        </div>
        </div>
      </form>
    </>
  );
}

// ---- the chat composer ----------------------------------------------------

export type ComposerProps = Omit<ComposerCardProps, "variant" | "tasksChip"> & {
  /** The background-tasks chip, seated in the control row next to the ring. */
  tasksChip?: ReactNode;
  /**
   * The live artifact strip's seat, and it is HERE because T puts it here: below
   * the composer (T:4203), so a page appearing never moves the box the user is
   * typing into.
   */
  artStrip?: ReactNode;
};

/** The chat view's composer: the card and the strip under it. The footnote
 *  that used to close the column ("Claude can read and edit files here…") is
 *  gone (Akshil, 2026-09-16) — with the composer opening as a pill, a line of
 *  small print under it was the tallest thing in the block. */
export function Composer({ artStrip, tasksChip, ...card }: ComposerProps) {
  return (
    <>
      <div className="c-composer-chat">
        <ComposerCard {...card} variant="chat" {...(tasksChip ? { tasksChip } : {})} />
      </div>
      {artStrip}
    </>
  );
}
