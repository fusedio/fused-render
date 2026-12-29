// One transcript row: a right-aligned user bubble, or a full-width assistant
// reply behind the spark avatar (T:13446-13504, and the skin note at T:7-12 —
// "right-aligned user bubbles, full-width assistant prose behind a spark
// avatar", the shape claude.ai / v0 / ChatGPT all settled on).
import { memo, useMemo, type MouseEvent as ReactMouseEvent } from "react";

import { Phone, SquareTerminal, Undo2 } from "lucide-react";
import { PickCheck, pickContextHandler, pickRootProps, type TurnPick } from "./TurnPick";
import { cn } from "@platform/lib/utils";
import { parseTerminalAsk } from "@platform/lib/terminalFocus";

import type { Turn as TurnRow, UserTurn } from "../protocol/controller-api";
import { splitCommand } from "../protocol/commands";
import { liveTailFrom, type TurnPlan } from "../protocol/exchanges";
import { unansweredNotices } from "../protocol/unanswered";
import { CONTINUE_PROMPT_NOTE, isContinuePrompt } from "../protocol/quota";
import { fromTheCall } from "../protocol/call-tag";
import { INTERRUPT_MARK, isInterruptMark, isMarkerOnly, parseInbound, type AnnotationWire } from "../protocol/wire";
import type { Viewable } from "./attachApi";
import { MarkerText } from "./AttachIcon";
import { Caret } from "./Caret";
import { CompactDivider } from "./CompactDivider";
import { AgentMark } from "@platform/ui/AgentMark";
import { useAgent } from "./agent-context";
import { FoldRow } from "./FoldRow";
import { MarkdownView } from "./MarkdownView";
import { Receipts } from "./Receipts";
import { segText } from "../protocol/summaries";
import { SegmentView } from "./SegmentView";
import { formatStamp, stampTitle } from "./stamp";
import { TroubleMessage } from "./TroubleView";

/** THE INTERRUPT MARKER, RE-EXPORTED. It now lives in `protocol/wire.ts`
 *  because `protocol/recap.ts` needs the same answer this file does — a record
 *  drawn as a note carries no `data-msg`, so it is not a position anything may
 *  scroll to — and protocol may not reach into a React module for it. Kept
 *  named here so the callers that already say `from "./Turn"` still read the
 *  one definition. */
export { INTERRUPT_MARK, isInterruptMark };

const NO_NOTES: AnnotationWire[] = [];

/** The words inside an ANNOTATED user bubble: the typed words first when there
 *  are any, then one line per comment that has words, lettered only when there
 *  are two or more so they still match the badges burned into the overview.
 *  Hook-free; `Turn` reads the notes once, above its early returns. */
function UserBubbleBody({ turn, notes }: { turn: UserTurn; notes: AnnotationWire[] }) {
  const typed = turn.text && !isMarkerOnly(turn.text) ? turn.text : "";
  const lettered = notes.length > 1;
  return (
    <>
      {typed ? (
        <div className="bubble-typed">
          <UserWords text={typed} />
        </div>
      ) : null}
      {notes.map((note, i) => (
        <div className="bubble-ann" key={(note.id || note.label || "n") + ":" + i}>
          {lettered ? <span className="bubble-ann-lbl">{note.label || "•"}</span> : null}
          {note.content}
        </div>
      ))}
    </>
  );
}

export interface TurnProps {
  turn: TurnRow;
  /** The turn a `?msg=` link addressed — a halo that fades (T:1699-1713). */
  anchored?: boolean;
  /** The agent peek: no avatar and no avatar lane; rows sit flush with the
   *  column. */
  bare?: boolean;
  /** "What was sent": the raw outgoing text, wire blocks and all (T:10970).
   *  Offered only when the turn actually carries one, and reached through the
   *  RECEIPT LINE itself wherever the turn has one (R4-1) — see below. */
  onShowSent?: (turn: UserTurn) => void;
  /** The receipt rows under a sent user turn (PR2): what this message carried,
   *  from the turn's own `attachments` or from its `raw` wire (T:10815). */
  onOpenShot?: (shot: Viewable) => void;
  /** "preview" / "app" — every noun in a receipt names the pane (T:7073). */
  paneNoun?: string;
  /** The typer's attachment INSIDE this turn, when it has one: `index` is the
   *  growing segment, or -1 for the flat body of a turn with no segments, and
   *  `text` is the frame's slice (protocol/segments.ts `streamingTailOf`).
   *  Absent for every turn the typer is not pointed at. */
  tail?: { index: number; text: string; cursor: boolean } | null;
  /** Parked cards for the live turn, at its tail (T:14728). */
  children?: React.ReactNode;
  /** segment index → what is drawn right after that segment: a resolved card
   *  sitting under the tool chip it answered (#18, Transcript's `parkPlan`). */
  cardsAfter?: Map<number, React.ReactNode> | null;
  /** This turn's share of its exchange's one "Worked for" fold
   *  (protocol/exchanges.ts `planExchanges`). Absent: every row is drawn, in
   *  order (the agent peek). Reference-stable across polls, so the memo holds. */
  plan?: TurnPlan | null;
  /** The reader's click on the fold row, with the exchange's key. ONE callback
   *  for the whole log. */
  onToggleFold?: (exchange: string) => void;
  /** The reader's fold of the WHOLE exchange to one line, by the exchange's key:
   *  the avatar, the folded line, and a click on the user's message under which
   *  the exchange sits. ONE callback for the log. Nothing folds on its own. */
  onToggleCollapse?: (exchange: string) => void;
  /** On a USER turn: the exchange its message heads (the first assistant turn
   *  after it), or absent when there is no reply yet. */
  collapseKey?: string;
  /** A click on a "not sent" bubble (`UserTurn.pending`): the line goes back
   *  into the box to edit. One callback for the log, keyed by the turn. */
  onPullPending?: (key: string) => void;
  /** "Fork from here" on a sent user turn: park it and everything after it and
   *  re-ask it in the composer. Passed only for a Claude chat that is idle;
   *  absent, no button is drawn. One callback for the log, keyed by the turn. */
  onFork?: (key: string) => void;
  /** Breakout pick mode: the exchange this turn belongs to is a click target. */
  pick?: TurnPick;
  /** Right-click on a turn: true when the host took it (breakout), see
   *  `pickContextHandler`. One stable callback for the log, keyed by the turn. */
  onBreakoutContext?: (key: string) => boolean;
  /** The chat's working directory, threaded down to `SegmentView`/`ToolChip`/
   *  `MarkdownView` so a shell fence's or a Bash chip's "run" button `cd`'s
   *  there first. */
  cwd?: string | null;
  /** The transcript draws this turn as the live one although it carries no
   *  `streaming` flag (an observed CLI run): SegmentView draws its LiveTail. */
  liveTail?: boolean;
  /** An error row that is the log's LAST line with no trouble card under it
   *  (a restored transcript): it draws the fix button itself. Otherwise the
   *  card carries it, and an older row's cause may be long fixed. */
  offerFix?: boolean;
}

/** MEMOIZED. Every 400 ms poll replaces `state.turns`, but a SETTLED turn's own
 *  row object is carried over unchanged — so the whole tree under it, markdown
 *  parse included, is skipped. Its props are all stable for such a turn: `tail`
 *  reaches only the streaming one, and `children` (a parked card's stack) is
 *  passed only to the turns that actually hold one (Transcript's `parkedIn`). */
export const Turn = memo(function Turn({
  turn,
  anchored,
  bare,
  onShowSent,
  onOpenShot,
  paneNoun,
  tail,
  children,
  cardsAfter,
  plan,
  onToggleFold,
  onToggleCollapse,
  collapseKey,
  onPullPending,
  onFork,
  pick,
  onBreakoutContext,
  cwd,
  liveTail,
  offerFix,
}: TurnProps) {
  const agent = useAgent();
  // An observed turn has no `streaming` flag, so the plan carries no `liveFrom`
  // for it; `liveTail` (Transcript's `isLiveLastTurn`) supplies it here.
  const observedSegs = turn.role === "assistant" ? turn.segments : undefined;
  const livePlan = useMemo(() => {
    if (!liveTail || !plan || plan.liveFrom != null) return plan ?? null;
    const from = liveTailFrom(observedSegs);
    return from === null ? plan : { ...plan, liveFrom: from };
  }, [liveTail, plan, observedSegs]);
  // The comments an annotated send carried, only those with words: a wordless
  // pin draws no line, and a send of nothing but those falls back to the
  // marker words / typed text below.
  const rawWire = turn.role === "user" ? turn.raw : undefined;
  const notes = useMemo(
    () =>
      rawWire === undefined
        ? NO_NOTES
        : (parseInbound(rawWire).annotations ?? []).filter((n) => (n.content ?? "").trim()),
    [rawWire],
  );
  if (turn.role === "user" && isInterruptMark(turn.text)) {
    // A STATUS LINE, not a bubble (R2-2). Same shape as a `note` turn — the
    // muted centred one-liner every other "this happened beside the
    // conversation" row uses — so the log reads as the reply having been cut
    // short rather than as the reader having said something odd. Rendered here
    // rather than mapped in the protocol layer so the live poll and a replayed
    // history get the identical row with no second detector to keep in step.
    return (
      <div className="turn note is-interrupt">
        <span className="eye" aria-hidden="true">
          ⏹
        </span>
        <span>Interrupted by you</span>
      </div>
    );
  }
  if (turn.role === "user" && isContinuePrompt(turn.text)) {
    // THE USAGE LIMIT'S FIXED CONTINUE PROMPT (the comeback, Retry now) is
    // ours, not the reader's words: a status line like the interrupt above,
    // on the live road and on a restored transcript alike. It keeps the
    // bubble's anchors (`data-msg`, aliases): search links and the recap
    // name the replies after a continuation by this row's uuid (D1707).
    return (
      <div
        className="turn note is-limit-retry"
        {...(turn.uuid ? { "data-msg": turn.uuid } : {})}
        {...(turn.aliases?.length ? { "data-msg-aliases": turn.aliases.join(" ") } : {})}
      >
        <span className="eye" aria-hidden="true">
          {"\u25f7"}
        </span>
        <span>{CONTINUE_PROMPT_NOTE}</span>
      </div>
    );
  }
  if (turn.role === "user") {
    // WHEN it was sent (design.md §C): epoch seconds, off the transcript
    // record for a restored turn (agent.py `_row_ts`) and off the controller
    // for a live send. Absent on an old transcript, and then no time is drawn.
    const ts = turn.ts;
    const stamp = formatStamp(ts);
    // A line handed back unsent wears "not sent": the click pulls the words
    // back into the box. Queued lines are not drawn here; they live in the strip
    // above the composer (ui/QueuedStrip).
    const pending = turn.pending;
    // A terminal ask (Ask Claude / Fix with AI) is drawn as a chip + selection
    // block, not its raw `[terminal id: ...]` line and code fences.
    const termAsk = isMarkerOnly(turn.text) ? null : parseTerminalAsk(turn.text);
    const termDir = termAsk?.cwd ? termAsk.cwd.replace(/\/+$/, "").split("/").pop() || "/" : "";
    return (
      <div
        className={cn("turn", "user", anchored && "is-anchored", pending && "is-pending", ...pickRootProps(pick).cls)}
        onClick={pickRootProps(pick).onClick}
        onContextMenu={pickContextHandler(turn.key, onBreakoutContext)}
        // The uuid a `?msg=` link addresses. On the element itself, because the
        // anchor is looked for right after the append (T:13459-13463).
        {...(turn.uuid ? { "data-msg": turn.uuid } : {})}
        // Earlier copies of a message the usage limit made us send again
        // (D1707): `findTurn` lands their `?msg=` here.
        {...(turn.aliases?.length ? { "data-msg-aliases": turn.aliases.join(" ") } : {})}
      >
        {/* THE LEFT ICON LANE — the column an assistant turn's ✻ mark sits in,
            which on a right-aligned user row is empty space. On hover only: a
            time under every message is a second column of numbers down a
            conversation nobody reads, and the one message a reader wants the
            time of is the one they are pointing at (design.md §C). */}
        {/* THE BUBBLE'S OWN LINE, and the stamp centred on it. The stamp is
            absolute inside THIS box rather than inside the turn, because a turn
            with receipt rows under it is taller than its bubble and a clock
            centred on the whole row drifts away from the words it times
            (design.md §C). The receipts stay SIBLINGS of this line — see
            below — so nothing the re-attach probe reads moves. */}
        <div className="turn-line">
          {pick ? <PickCheck pick={pick} /> : null}
          {stamp ? (
            <span className="turn-stamp" {...(stampTitle(ts) ? { "data-hint": stampTitle(ts)! } : {})}>
              {stamp}
            </span>
          ) : null}
          {/* FORK FROM HERE — a SIBLING before the bubble, never inside it: the
              re-attach probe matches `.user .bubble`'s text. Only a message the
              transcript knows (uuid) and this page has really sent. */}
          {turn.uuid && !pending && onFork ? (
            <button
              type="button"
              className="turn-fork"
              aria-label="Fork from here"
              data-hint="Fork from here"
              onClick={() => onFork(turn.key)}
            >
              <Undo2 size={13} aria-hidden="true" />
            </button>
          ) : null}
        {/* WHAT THE BUBBLE SAYS. An annotated send reads as the comments the
            reader wrote on the picture: the typed words first when there are
            any, then one line per comment, lettered only when there are two or
            more so they still match the badges burned into the overview. A
            send with no comments and no typed text says what it carried
            instead — "pane screenshot", "files" — each with the lucide glyph
            the chip and the receipt wear (P2-7). Anything the reader actually
            typed is their own words and gets none. */}
          <div
            className={cn("bubble", termAsk && "is-terminal-ask", onToggleCollapse && collapseKey && !pick && "is-click")}
            {...(onToggleCollapse && collapseKey && !pick
              ? {
                  onClick: (e: ReactMouseEvent<HTMLDivElement>) => {
                    // Selecting words to copy is not a click on the message,
                    // and neither is a press on a link, a chip or a button
                    // inside it.
                    if (window.getSelection?.()?.toString()) return;
                    const t = e?.target as Element | null;
                    if (t && typeof t.closest === "function" && t.closest("a, button, [role='button'], input, textarea, select")) return;
                    onToggleCollapse(collapseKey);
                  },
                }
              : {})}
            // The raw words as typed. The bubble's text is RENDERED markdown
            // now (`**hi**` reads "hi"), so anything matching a sent message
            // against what is on screen reads this, not `textContent`.
            data-raw={turn.text}
          >
            {termAsk ? (
              <>
                <div
                  className="term-ask-chip"
                  title={"Terminal " + termAsk.id + (termAsk.cwd ? " — " + termAsk.cwd : "")}
                >
                  <SquareTerminal size={12} aria-hidden="true" />
                  <span>{termAsk.label}</span>
                  {termAsk.cwd ? <span className="term-ask-cwd">{termDir}</span> : null}
                </div>
                {termAsk.selection !== undefined ? <pre className="term-ask-sel">{termAsk.selection}</pre> : null}
                <div className="term-ask-body">
                  <UserWords text={termAsk.body} />
                </div>
              </>
            ) : notes.length ? (
              <UserBubbleBody turn={turn} notes={notes} />
            ) : isMarkerOnly(turn.text) ? (
              <MarkerText text={turn.text} />
            ) : fromTheCall(turn.text) !== null ? (
              // A turn a call started (D1791/D1792): a small tag, then its words.
              <>
                <span className="chat-call-tag">
                  <Phone size={11} aria-hidden="true" />
                  From the call
                </span>
                <UserWords text={fromTheCall(turn.text) ?? ""} />
              </>
            ) : (
              <UserWords text={turn.text} />
            )}
          </div>
        </div>
        {pending === "notSent" ? (
          <button
            type="button"
            className="turn-pending is-not-sent"
            title="This was not sent. Click to put it back in the box."
            onClick={onPullPending ? () => onPullPending(turn.key) : undefined}
            disabled={!onPullPending}
          >
            not sent · click to edit
          </button>
        ) : null}
        {/* SIBLINGS of the bubble, not wrappers around it: the re-attach probe
            matches on `.user .bubble`'s text, and folding a receipt inside
            would make every such turn stop matching (T:16584-16588). Legacy's
            order too — the attachment rows first, then the push channel's own
            line (T:16565-16596). */}
        {onOpenShot ? (
          <Receipts
            turn={turn}
            paneNoun={paneNoun ?? "preview"}
            onOpenShot={onOpenShot}
            {...(onShowSent ? { onShowSent } : {})}
          />
        ) : null}
        {/* NO "app state attached" LINE (Akshil, 2026-09-20). The push
            channel's receipt named machinery the reader never typed and never
            needs to know rode along; the message is the words. `turn.appState`
            is still recorded on the turn for the "what was sent" panel. */}
        {/* AND THERE IS NO "what was sent" HOVER CONTROL, ANYWHERE (P3R1-7,
            owner 2026-09-10). One survived here, for the turn whose wire differs
            with no receipt line to press — defensible in itself and confusing in
            practice: a word-shaped affordance that materialises under the
            pointer, sits below a receipt that is already the door wherever there
            is one, and reads as a second, wordier entrance to the same room.
            T ships no such control at all; the receipt row and the overview
            thumb carry the title and open the panel (T:11059, T:11072) and that
            is the whole vocabulary. A turn with a differing wire and nothing
            drawn under it now has no door, which is the honest answer: there is
            no line there to make one out of. */}
      </div>
    );
  }
  if (turn.role === "error") {
    // T:13698 `addError`'s plain red row: a failure that landed HERE, kept in
    // the log where it happened. Never markdown — the message is agent.py's or
    // the CLI's bytes — but not one run-on paragraph either: `TroubleMessage`
    // puts the instruction on its own line and makes the help URL a link, and
    // leaves anything it does not recognise as the single text node it was.
    return (
      <div className="turn error">
        <TroubleMessage text={turn.text} {...(offerFix ? { kind: turn.kind } : {})} />
      </div>
    );
  }
  if (turn.role === "compact") return <CompactDivider turn={turn} />;
  if (turn.role === "note") {
    // A one-liner for something that happened BESIDE the conversation: the
    // agent reading the app state on its own, a skill it reached for, the user
    // ending a turn (T:13718-13734).
    // An ended call's line is markdown: its Transcript/Notes links are local
    // files, which MarkdownView makes the app's own clickable file links.
    if (turn.md) {
      return (
        <div className="turn note is-md">
          <span className="eye" aria-hidden="true">
            {turn.glyph === "\u260e" ? <Phone size={12} /> : turn.glyph}
          </span>
          <MarkdownView className="note-md" text={turn.text} enhance={false} />
        </div>
      );
    }
    return (
      <div className="turn note">
        <span className="eye" aria-hidden="true">
          {turn.glyph}
        </span>
        <span>{turn.text}</span>
      </div>
    );
  }
  const segments = turn.segments ?? [];
  // Unanswered calls stay on screen (the reader has to see them), apart from
  // the ones a settled card sits under (`cardsAfter`) — a restored transcript
  // has no card row, so its error chip would otherwise be the only trace.
  const notices = segments.flatMap((seg, i) => (cardsAfter?.has(i) ? [] : unansweredNotices([seg])));
  // NOTHING OF THIS TURN IS ON SCREEN (a settled exchange's earlier turn, all
  // behind the fold): a zero-height root, because `Transcript.turnEls` reads
  // `.turn` children by index against `state.turns`.
  if (plan?.hollow && !children && !notices.length && !turn.stopped) {
    return <div className="turn assistant is-hollow" aria-hidden="true" />;
  }
  // THE READER FOLDED THIS EXCHANGE: every turn but the one carrying the avatar
  // is a zero-height placeholder (its parked cards and notices fold with it).
  const collapsed = !!plan?.collapsed;
  const stoppedNote = turn.stopped ? (
    <div className="turn note is-stop-note">
      <span className="eye" aria-hidden="true">
        ⏹
      </span>
      <span>Stopped.</span>
    </div>
  ) : null;
  if (collapsed && !plan!.showAvatar) {
    return (
      <>
        <div className="turn assistant is-hollow" aria-hidden="true" />
        {stoppedNote}
      </>
    );
  }
  const showAvatar = !bare && (!plan || plan.showAvatar);
  // WHERE THE MARK DRAWS (D1533, supersedes D1531/D1532 for fold-less replies):
  // never on a streaming / unsettled turn; with a fold row it is the row's first
  // item (expanded) or sits before the summary (collapsed); WITHOUT a fold row it
  // is floated inline at the start of the body's first paragraph (expanded) or
  // before the summary (collapsed). It is the same collapse button in both
  // states, so it never disappears on a toggle.
  const settled = !turn.streaming && !liveTail && livePlan?.liveFrom == null && !(tail && tail.cursor);
  const foldHosted = !!plan?.fold && !collapsed && (segments.length > 0 || plan.fold.at === 0);
  const markInFold = showAvatar && settled && foldHosted;
  // A fold-less expanded reply draws the mark only beside assistant TEXT: a
  // reply that is only tool rows so far (waiting on a background task) has no
  // first paragraph to sit beside, and a lone disc above the row reads as noise.
  const firstTextIdx = segments.findIndex((s) => s.kind === "text" && segText(s).trim() !== "");
  const hasText = segments.length ? firstTextIdx >= 0 : !!(tail ? tail.text : turn.text).trim();
  const markWanted = showAvatar && settled;
  const markShown = markWanted && (markInFold || (collapsed ? !!plan?.summary?.text?.trim() : hasText));
  const markInline = markShown && !markInFold && !collapsed;
  // The mark leads the body only when the first segment IS the text; otherwise
  // SegmentView floats it inside that text block, wherever the block falls.
  const textDrawnFirst = firstTextIdx === 0;
  const markInBody = markInline && (!segments.length || textDrawnFirst);
  const mark = markShown ? (
    plan?.collapsible && onToggleCollapse ? (
      <button
        type="button"
        className={cn("dot", markInline && "is-inline")}
        aria-expanded={!collapsed}
        aria-label={collapsed ? "Expand reply" : "Collapse reply"}
        data-hint={collapsed ? "Expand reply" : "Collapse reply"}
        onClick={() => onToggleCollapse(plan.exchange)}
      >
        <AgentMark backend={agent.backend} size={0.95} />
      </button>
    ) : (
      <span className={cn("dot", markInline && "is-inline")} aria-hidden="true">
        <AgentMark backend={agent.backend} size={0.95} />
      </span>
    )
  ) : null;
  const foldRow = plan?.fold ? (
    <FoldRow
      label={plan.fold.label}
      hint={plan.fold.hint}
      open={plan.open}
      onToggle={() => onToggleFold?.(plan.exchange)}
      {...(markInFold ? { lead: mark } : {})}
    />
  ) : null;
  const flatHidden = !!plan?.hideFlat && !plan.open;
  return (
    <>
      <div
        className={cn(
          "turn",
          "assistant",
          anchored && "is-anchored",
          !showAvatar && "no-avatar",
          bare && "is-bare",
          collapsed && "is-collapsed",
          ...pickRootProps(pick).cls,
        )}
        onClick={pickRootProps(pick).onClick}
        onContextMenu={pickContextHandler(turn.key, onBreakoutContext)}
      >
        {/* ONE AVATAR PER EXCHANGE: Claude's mark on the first line. On a
            reply that is more than a line it is the reader's fold of the whole
            exchange to one line (and back) — a real button; on a one-line reply
            it stays a plain mark. Nothing folds on its own. */}
        {markShown && !markInFold && !markInline ? mark : null}
        <span className="body">
          {markInBody ? mark : null}
          {collapsed && plan?.summary ? (
            <span
              className={cn("turn-collapsed", plan.summary.muted && "is-muted")}
              onClick={() => onToggleCollapse?.(plan.exchange)}
            >
              {plan.summary.text}
            </span>
          ) : (
          <>
          {/* Never both: the text segments join back to exactly the flat
              `text`, so rendering both would print the reply twice
              (T:13486-13504). */}
          {segments.length ? (
            <SegmentView
              segments={segments}
              tail={tail}
              cardsAfter={cardsAfter ?? null}
              live={!!turn.streaming || !!liveTail}
              cwd={cwd}
              plan={livePlan}
              turnKey={turn.key}
              {...(markInFold ? { foldLead: mark } : {})}
              {...(markInline && !markInBody ? { inlineLead: mark } : {})}
              {...(onToggleFold ? { onToggleFold } : {})}
            >
              {children}
            </SegmentView>
          ) : (
            <>
              {plan?.fold && plan.fold.at === 0 ? foldRow : null}
              {/* The legacy flat bubble (`index: -1`): the typer streams the
                  body itself, with the caret after it (T:15063-15066). */}
              {flatHidden ? null : (
                <MarkdownView
                  className="seg-text"
                  text={tail ? tail.text : turn.text}
                  enhance={!tail}
                  cwd={cwd}
                />
              )}
              {tail && tail.cursor ? <Caret /> : null}
              {children}
            </>
          )}
          {/* AN UNANSWERED QUESTION OR APPROVAL: the one thing in an exchange
              the reader needs to see (nobody was there when it was asked). */}
          {notices.length ? (
            <div className="turn-unanswered-list">
              {notices.map((n, i) => (
                <div key={i} className="turn-unanswered" role="note">
                  <div className="turn-unanswered-title">{n.title}</div>
                  {n.detail.map((d, j) => (
                    <div key={j} className="turn-unanswered-detail">
                      {d}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : null}
          </>
          )}
        </span>
      </div>
      {/* The run was stopped by the user: a note beside the conversation, not
          part of the reply (T:13718-13734, runEnding's "Stopped."). */}
      {stoppedNote}
    </>
  );
});

export default Turn;

/** A user turn's own words, as MARKDOWN (the assistant's sanitised pipeline,
 *  `breaks: true`, so a typed newline stays a line break) — and a SLASH
 *  COMMAND's first token as a chip (SPEC C-3), its arguments rendered the same
 *  way. `enhance` is off: no highlighting, copy buttons or path-linking in a
 *  bubble — it is the reader's own message, not code to run. */
export function UserWords({ text }: { text: string }) {
  const cmd = splitCommand(text);
  if (!cmd) return <MarkdownView className="user-md" text={text} enhance={false} />;
  return (
    <>
      {cmd.lead}
      <span className="chat-cmd-chip">{cmd.token}</span>
      {cmd.rest ? <MarkdownView className="user-md user-md-rest" text={cmd.rest} enhance={false} /> : null}
    </>
  );
}
