// A turn's segments, in order (T:15650-15712 `renderSegments`).
//
// One element per segment rather than markdown appended to the turn, because
// the streaming tail is one element rewritten as text arrives and the segments
// around it must not be inside what gets rewritten. Only a TRAILING `text`
// segment is growing; everything before it is settled and gets the code-block
// pass, which must never run on the per-frame path (T:15668-15676).
//
// WHICH segment is growing is not decided here: it is decided once, beside the
// typer, and arrives as `tail` (protocol/segments.ts `streamingTailOf`). This
// component only paints it — the typer's slice plus the caret — because the
// alternative is two renderers with their own opinion of the same string.
import { Fragment, memo, useCallback, useContext, useMemo, useRef } from "react";

import { isSubagentSeg, type TurnPlan, type WakeBreak } from "../protocol/exchanges";
import { duplicateAgentIndexes } from "../protocol/agent-card";
import { rowTime } from "../protocol/row-time";
import { WakeNewContext } from "./WakeNewContext";
import { isSecretTool, segText } from "../protocol/summaries";
import type { Segment } from "../protocol/types";
import { viewCardOf, wasWatched, watchShow } from "../experts/view-card";
import { Caret } from "./Caret";
import { cardKey } from "./cardPolicy";
import { FoldRow } from "./FoldRow";
import { LiveTail } from "./LiveTail";
import { MarkdownView } from "./MarkdownView";
import { StreakRow } from "./StreakRow";
import { NoticeView } from "./NoticeView";
import { ThinkingView } from "./ThinkingView";
import { ToolChip } from "./ToolChip";
import { ViewCard } from "./ViewCard";

/** Numbers segment containers, for the position keys a thinking block is kept
 *  folded by (T:15196 `cardSeq`). */
let segSeq = 0;

/** The paint side of the typer, for the one segment it is attached to. */
export interface SegmentTail {
  /** The growing segment's index. A tail belonging to the turn's flat body
   *  (`-1`) never reaches here — that turn has no segments. */
  index: number;
  /** `target.slice(0, shown)` — this frame's text (T:15098). */
  text: string;
  /** Whether the caret belongs on screen (T:15063). */
  cursor: boolean;
}

export interface SegmentViewProps {
  segments: Segment[];
  /** The typer's attachment inside THIS turn, or absent when nothing here is
   *  streaming: a settled turn, a history replay, or a live turn whose last
   *  segment is a tool call (the typer is parked — T:15057-15062). */
  tail?: SegmentTail | null;
  /** Parked (answered) cards and anything else that belongs at the turn's tail,
   *  in chronological position (T:14728 `parkResolvedCard`). */
  children?: React.ReactNode;
  /** segment index → whatever is drawn immediately AFTER that segment. This is
   *  how a resolved card gets to sit under the tool chip it answered rather than
   *  at the end of the turn (#18, Transcript's `parkPlan`). */
  cardsAfter?: Map<number, React.ReactNode> | null;
  /** `AssistantTurn.streaming` — this turn is still being polled. */
  live?: boolean;
  /** The chat's working directory, threaded down to `MarkdownView`/`ToolChip`
   *  so a shell fence's or a Bash chip's "run" button `cd`'s there first. */
  cwd?: string | null;
  /** This turn's share of its exchange's fold (protocol/exchanges.ts). Absent
   *  everywhere there is no exchange to fold: a subagent's nested rows, the
   *  agent peek — every row is drawn, in order. */
  plan?: TurnPlan | null;
  /** Claude's mark, drawn at the head of the fold row when there is one. */
  foldLead?: React.ReactNode;
  /** Claude's mark, floated at the head of the FIRST non-empty text block when a
   *  tool row or thinking precedes it (a fold-less reply). */
  inlineLead?: React.ReactNode;
  /** The reader's click on the fold row, with the exchange's key. ONE callback
   *  for the log, so `Turn`'s memo holds. */
  onToggleFold?: (exchange: string) => void;
}

/** MEMOIZED for the same reason `Turn` is, and this is where it pays: a settled
 *  turn's segment array is the same object across every poll, so its chips and
 *  its prose are not re-rendered — and `MarkdownView` is not re-parsed — while a
 *  live turn streams above them (T:15545-15554's whole concern). */
export const SegmentView = memo(function SegmentView({
  segments,
  tail,
  children,
  cardsAfter,
  live = false,
  cwd,
  plan,
  foldLead,
  inlineLead,
  onToggleFold,
}: SegmentViewProps) {
  const wakeNew = useContext(WakeNewContext);
  const seqRef = useRef<number | null>(null);
  if (seqRef.current === null) seqRef.current = ++segSeq;
  const seq = seqRef.current;
  // A subagent's rows (a tool segment's `children`, SPEC T-5) are drawn by
  // THIS renderer, one level in — handed to the chip so the two modules do
  // not import each other. Stable per `cwd`, so the memoized chips keep.
  const nested = useCallback(
    (segs: Segment[], isLive: boolean) => <SegmentView segments={segs} live={isLive} cwd={cwd} />,
    [cwd],
  );
  const hidden = useMemo(() => new Set<number>(plan?.hidden ?? []), [plan]);
  const open = !!plan?.open;
  // One agent = one card: a second segment for the same tool_use id is dropped.
  // A hand-back notice whose card is drawn earlier in the exchange is dropped too.
  const dupes = useMemo(() => {
    const out = duplicateAgentIndexes(segments);
    for (const i of plan?.dropped ?? []) out.add(i);
    return out;
  }, [segments, plan?.dropped]);
  const liveFrom = plan?.liveFrom ?? null;
  const breaks = useMemo(() => {
    const m = new Map<number, WakeBreak[]>();
    for (const b of plan?.wakeBreaks ?? []) m.set(b.at, [...(m.get(b.at) ?? []), b]);
    return m;
  }, [plan?.wakeBreaks]);
  const nodes: React.ReactNode[] = [];
  const leadAt = inlineLead ? segments.findIndex((s) => s.kind === "text" && segText(s).trim() !== "") : -1;
  // The clock goes on the FIRST row of each consecutive run of rows.
  let inRun = false;
  const stampFor = (seg: Segment): string => {
    const first = !inRun;
    inRun = true;
    return first ? rowTime(seg.ts) : "";
  };
  // FINISHED STREAKS (2+ tool calls in a row, no prose / card / agent card
  // between) collapse to ONE summary row. Members wait here until the streak
  // ends; a streak of one call (or only thinking) is drawn as today. Only when
  // there is a plan: a subagent's nested rows and the agent peek draw every row.
  const pending: Array<{ seg: Segment; key: string; draw: (stamp: string) => React.ReactNode }> = [];
  // Invisible wake anchors that arrived while a streak was collecting: they
  // land right after it, so they never split it.
  const queued: React.ReactNode[] = [];
  const flush = () => {
    if (!pending.length) return;
    const tools = pending.filter((m) => m.seg.kind === "tool").length;
    if (tools < 2) {
      for (const m of pending) nodes.push(m.draw(stampFor(m.seg)));
    } else {
      const stamp = stampFor(pending[0]!.seg);
      nodes.push(
        <StreakRow
          key={"streak:" + pending[0]!.key}
          segs={pending.map((m) => m.seg)}
          keys={pending.map((m) => m.key)}
          cwd={cwd}
          nested={nested}
          {...(stamp ? { stamp } : {})}
        />,
      );
    }
    pending.length = 0;
    nodes.push(...queued.splice(0));
  };
  const foldRow = () =>
    plan?.fold ? (
      <FoldRow
        key="fold"
        label={plan.fold.label}
        hint={plan.fold.hint}
        open={open}
        onToggle={() => onToggleFold?.(plan.exchange)}
        {...(foldLead ? { lead: foldLead } : {})}
      />
    ) : null;
  // THE AVATAR LINE COMES FIRST (plan.lead "swap"): the first prose segment is
  // drawn before the cards that lead the turn, which follow it. Every other
  // turn draws in index order.
  const order: number[] = [];
  const lead = plan?.lead ?? null;
  if (lead && lead.kind === "swap" && lead.at < segments.length) {
    order.push(lead.at);
    for (let k = 0; k < segments.length; k++) if (k !== lead.at) order.push(k);
  } else {
    for (let k = 0; k < segments.length; k++) order.push(k);
  }
  for (const i of order) {
    if (plan?.fold && plan.fold.at === i) {
      flush();
      nodes.push(foldRow());
      inRun = false;
    }
    const seg = segments[i];
    if (!seg) continue;
    if (!open && hidden.has(i)) continue;
    if (dupes.has(i)) continue;
    const wbs = breaks.get(i);
    if (wbs) {
      // A later reply starts here. Only the one break chosen at opening draws a
      // "New" line; the rest are zero-size anchors the jump pill measures.
      // `data-wake-lead`: nothing drawn yet in this turn, so the reply IS the turn.
      const leadAttr = nodes.length === 0 && pending.length === 0 ? { "data-wake-lead": "1" } : {};
      for (const wb of wbs) {
        if (wb.id === wakeNew) {
          flush();
          inRun = false;
          nodes.push(
            <div key={"wake:" + wb.id} className="chat-newrule chat-wakerule" role="separator" aria-label="New messages" data-wake-key={wb.id} {...leadAttr}>
              New
            </div>,
          );
        } else {
          const anchor = <div key={"wake:" + wb.id} className="chat-wakerule" aria-hidden="true" data-wake-key={wb.id} {...leadAttr} />;
          if (pending.length) queued.push(anchor);
          else nodes.push(anchor);
        }
      }
    }
    if (liveFrom !== null && i >= liveFrom) {
      // The trailing run of a streaming turn is ONE row (`LiveTail`), drawn at
      // the run's first position; its members are not drawn individually.
      if (i === liveFrom) {
        flush();
        const run: Segment[] = [];
        const filed = new Map<number, React.ReactNode>();
        for (let k = liveFrom; k < segments.length; k++) {
          const m = segments[k];
          if (!m || dupes.has(k)) continue;
          run.push(m);
          const f = cardsAfter?.get(k);
          if (f) filed.set(run.length - 1, f);
        }
        nodes.push(
          <LiveTail key={"live:" + seq} segs={run} start={liveFrom} seq={seq} cwd={cwd} nested={nested} filed={filed} />,
        );
      }
      continue;
    }
    const key = cardKey(seq, seg, i);
    // Whatever is filed at this position, wrapped WITH the segment rather
    // than emitted beside it: the map's node and the segment have to stay
    // one keyed child or React re-keys the whole list when a card resolves.
    const filedNode = cardsAfter?.get(i) ?? null;
    const withFiled = (node: React.ReactNode) =>
      filedNode ? (
        <Fragment key={key}>
          {node}
          {filedNode}
        </Fragment>
      ) : (
        node
      );
    if (seg.kind === "tool") {
      const view = viewCardOf(seg);
      if (!view) watchShow(seg);
      const isRow = !view && !isSubagentSeg(seg);
      if (plan && isRow && !isSecretTool(seg.name)) {
        pending.push({
          seg,
          key,
          draw: (stamp) => (
            <ToolChip key={key} seg={seg} cardKey={key} cwd={cwd} nested={nested} {...(stamp ? { stamp } : {})} />
          ),
        });
        if (filedNode) {
          flush();
          nodes.push(<Fragment key={key + ":f"}>{filedNode}</Fragment>);
          inRun = false;
        }
        continue;
      }
      flush();
      const stamp = isRow ? stampFor(seg) : "";
      if (!isRow) inRun = false;
      nodes.push(
        withFiled(
          view ? (
            <ViewCard key={key} view={view} id={seg.id} live={live || wasWatched(seg.id)} />
          ) : (
            <ToolChip key={key} seg={seg} cardKey={key} cwd={cwd} nested={nested} {...(stamp ? { stamp } : {})} />
          ),
        ),
      );
      continue;
    }
    if (seg.kind === "thinking" && plan) {
      pending.push({
        seg,
        key,
        draw: (stamp) => <ThinkingView key={key} cardKey={key} text={seg.text} {...(stamp ? { stamp } : {})} />,
      });
      if (filedNode) {
        flush();
        nodes.push(<Fragment key={key + ":f"}>{filedNode}</Fragment>);
        inRun = false;
      }
      continue;
    }
    if (seg.kind === "thinking") {
      const stamp = stampFor(seg);
      nodes.push(withFiled(<ThinkingView key={key} cardKey={key} text={seg.text} {...(stamp ? { stamp } : {})} />));
      continue;
    }
    flush();
    inRun = false;
    if (seg.kind === "notice") {
      nodes.push(withFiled(<NoticeView key={key} seg={seg} />));
      continue;
    }
    // "text", and anything a newer agent.py invents (T:15630-15635).
    const isTail = !!tail && tail.index === i;
    // The typer's slice, and the caret AFTER the prose element rather than
    // inside it (T:15066 `bodyEl.after(cur)`). `enhance` is off while it
    // grows: hljs and the copy button must never run per frame (T:14998-15055)
    // — the pass lands once the tail moves on, or at the end of the run.
    nodes.push(
      withFiled(
        <div key={key} className="seg-block">
          {i === leadAt ? inlineLead : null}
          <MarkdownView
            className="seg-text"
            text={isTail ? tail.text : segText(seg)}
            enhance={!isTail}
            {...(isTail ? {} : { cwd })}
          />
          {isTail && tail.cursor ? <Caret /> : null}
        </div>,
      ),
    );
  }
  flush();
  if (plan?.fold && plan.fold.at >= segments.length) nodes.push(foldRow());
  return (
    <>
      {nodes}
      {children}
    </>
  );
});

export default SegmentView;
