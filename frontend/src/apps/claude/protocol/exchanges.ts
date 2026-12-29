// THE EXCHANGE FOLD, as pure data.
//
// An EXCHANGE is every assistant turn between one user turn and the next. Once
// it has settled (nothing streaming, no run going) all of its machinery hides
// behind ONE `Worked for 2m` row. The row has ONE position in both states: the
// first line of the exchange, on the avatar line. Closed, the always-visible
// cards and the final answer follow it; open, the hidden rows appear beneath it
// in their original order, interleaved with the cards where they were:
//
//   hidden   earlier prose, tool rows, thinking, notices (in original order);
//   visible  the FINAL ANSWER (the trailing contiguous text segments of the
//            exchange's last assistant turn), every earlier ANSWER that ended
//            a run (see `wakeAnswers`): the text right before a wake notice
//            (background task, peer message / hand-back, scheduled wake-up) or
//            a text the server marked `final`, subagent cards, expert view
//            cards, and anything that is not a segment at all (an open
//            permission / question / plan card, an unanswered-call notice).
//
// A LIVE exchange has no fold. While its turn streams, the trailing contiguous
// run of tool / thinking / notice segments is drawn as ONE live row
// (`liveTailFrom`); everything before it renders normally.
//
// The paint side gets one `TurnPlan` per assistant turn, computed here so the
// rules are testable without a renderer. Plans are reference-stable across
// polls (`prev`), because `Turn` is memoized and a fresh object per 400 ms poll
// would re-render every settled turn.
import { viewCardOf } from "../experts/view-card";
import type { Turn } from "./controller-api";
import { duplicateAgentIndexes } from "./agent-card";
import { viewKind } from "./segments";
import { isActive, isAgentTool } from "./tasks";
import type { Segment, TaskRecord } from "./types";

/** One assistant turn's share of its exchange's fold. */
export interface TurnPlan {
  /** The exchange's key: its first assistant turn's key. The open state is
   *  remembered by it. */
  exchange: string;
  /** Segment indices folded away, ascending. All of them stay listed while the
   *  fold is OPEN (the row marks where they start); the painter reads `open`. */
  hidden: readonly number[];
  /** The turn's flat body (a turn with no segments) is folded away: it is
   *  earlier prose of a later turn's answer. */
  hideFlat: boolean;
  open: boolean;
  /** Set on the ONE turn that draws the row (the exchange's FIRST assistant
   *  turn when something in the exchange is hidden): `at` is the segment index
   *  the row is drawn BEFORE, always 0 now so the row never moves on a toggle. */
  fold: { at: number; label: string; hint?: string; count: number } | null;
  /** A streaming turn: the first index of the trailing run the live row
   *  replaces, or null. */
  liveFrom: number | null;
  /** The avatar goes on the first assistant turn of the exchange with content. */
  showAvatar: boolean;
  /** Nothing of this turn is on screen: it draws a zero-height placeholder. */
  hollow: boolean;
  /** The reader can fold the WHOLE exchange to one line (avatar or message
   *  click): a settled exchange that is more than a one-line reply. Never set
   *  automatically — `collapsed` is only ever the reader's own click. */
  collapsible: boolean;
  /** The reader folded it: the avatar turn draws `summary` alone, every other
   *  turn of the exchange is hollow. */
  collapsed: boolean;
  /** The folded line: the final answer's first line (plain text), or the fold
   *  label (muted) when the exchange has no answer text. Set while collapsed. */
  summary: { text: string; muted: boolean } | null;
  /** The avatar marks Claude's own first line, never a card. On the avatar turn
   *  when its first visible row is a card: "swap" draws the first prose segment
   *  (`at`) first and the leading cards right after it; "alone" gives the
   *  avatar a line of its own above the card. Null: nothing to arrange. */
  lead: { kind: "swap"; at: number } | { kind: "alone" } | null;
  /** Agent hand-back notices not drawn: their agent's card is drawn earlier in
   *  this exchange (see `droppedNoticeIndexes`). Absent / empty: none. */
  dropped?: readonly number[];
  /** Where a later reply starts after a wake (see `wakeBreaks`): the divider is
   *  drawn before segment `at` of this turn. Absent / empty: none. */
  wakeBreaks?: readonly WakeBreak[];
}

/** A wake reply's start: a segment index in its turn, why Claude woke, and when
 *  (epoch seconds, when the notice or the anchored segment carries a clock). */
export interface WakeBreak {
  /** Stable across live / settled and `liveFrom` remaps: the wake notice's own
   *  position, `${turnKey}:${segmentIndex}`. Placement uses `at`. */
  id: string;
  at: number;
  source: "task" | "peer" | "wake" | undefined;
  ts?: number;
}

export interface PlanOptions {
  /** Exchange keys the reader has opened. */
  open: ReadonlySet<string>;
  /** Exchange keys the reader has folded to one line (avatar / message click). */
  collapsed?: ReadonlySet<string>;
  /** `status !== "idle"`: a run is going. */
  running: boolean;
  /** `workedForPlan`, keyed by the last assistant turn of an exchange. */
  worked: ReadonlyMap<string, { workedFor: string; workedHint?: string }>;
  /** The previous result, for reference stability. */
  prev?: ReadonlyMap<string, TurnPlan> | null;
}

/** A tool segment that is a subagent: always drawn as a card. */
export function isSubagentSeg(seg: Segment | null | undefined): boolean {
  return !!seg && seg.kind === "tool" && (isAgentTool(String(seg.name)) || !!seg.orphan);
}

/** Rows the fold never hides: cards the reader opens or follows. */
export function staysVisible(seg: Segment | null | undefined): boolean {
  return !!seg && seg.kind === "tool" && (isSubagentSeg(seg) || !!viewCardOf(seg));
}

function segHasText(seg: Segment | null | undefined): boolean {
  return !!seg && typeof (seg as { text?: unknown }).text === "string" && (seg as { text: string }).text.trim() !== "";
}

/** The first index of a streaming turn's trailing run of tool / thinking /
 *  notice rows (subagent and view cards break it), or null when the turn does
 *  not end in one. Holes are skipped over. */
export function liveTailFrom(segments: readonly (Segment | null | undefined)[] | null | undefined): number | null {
  const list = segments ?? [];
  let from: number | null = null;
  for (let i = list.length - 1; i >= 0; i--) {
    const seg = list[i];
    if (!seg) continue;
    if (viewKind(seg) === "text" || staysVisible(seg)) break;
    from = i;
  }
  return from;
}

/** `liveTailFrom`, moved past leading segments the turn does not draw (holes,
 *  deduped hand-back notices): the tail starts at the first one that renders,
 *  or is null when none of the run does. */
function liveFromPast(segs: readonly (Segment | null | undefined)[], drop: readonly number[]): number | null {
  let from = liveTailFrom(segs);
  while (from !== null && from < segs.length && (!segs[from] || drop.includes(from))) from++;
  return from !== null && from < segs.length ? from : null;
}

type LastTurn = { role?: string; streaming?: boolean; segments?: (Segment | null | undefined)[] };

const isRunningTool = (sg: Segment | null | undefined): sg is Segment & { kind: "tool" } =>
  !!sg && sg.kind === "tool" && sg.status !== "ok" && sg.status !== "error";

/** Whether the transcript draws its last turn as the live one: it is
 *  streaming, or (a CLI session observed from outside carries no `streaming`
 *  flag) it is an assistant turn while the run status is "running". The ONE
 *  rule for drawing a LiveTail and for what the running-row checks look at. */
export function isLiveLastTurn(turns: readonly unknown[] | null | undefined, status: string | null | undefined): boolean {
  const last = turns?.[turns.length - 1] as LastTurn | undefined;
  if (!last) return false;
  return !!last.streaming || (status === "running" && last.role === "assistant");
}

/** The running tool the live turn's LiveTail draws (its newest running tool in
 *  the trailing run), or null. */
function liveTailRunningTool(turns: readonly unknown[] | null | undefined, status: string | null | undefined): (Segment & { kind: "tool" }) | null {
  if (!isLiveLastTurn(turns, status)) return null;
  const segs = (turns![turns!.length - 1] as LastTurn).segments ?? [];
  const from = liveTailFrom(segs);
  if (from === null) return null;
  for (let i = segs.length - 1; i >= from; i--) {
    const sg = segs[i];
    if (isRunningTool(sg)) return sg;
  }
  return null;
}

/** The tool_use_id of the call the transcript already draws as running right
 *  now (the live row's newest running tool), or null. The background-tasks
 *  strip leaves that task out. */
export function runningLastToolId(turns: readonly unknown[] | null | undefined, status: string | null | undefined): string | null {
  const sg = liveTailRunningTool(turns, status);
  return sg && sg.id ? String(sg.id) : null;
}

/** Whether the last drawn row is a running tool (so the bottom working line
 *  would only repeat it): the LiveTail's last segment is one. */
export function lastRowRunningTool(turns: readonly unknown[] | null | undefined, status: string | null | undefined): boolean {
  if (!isLiveLastTurn(turns, status)) return false;
  const segs = (turns![turns!.length - 1] as LastTurn).segments ?? [];
  if (liveTailFrom(segs) === null) return false;
  for (let i = segs.length - 1; i >= 0; i--) {
    if (segs[i]) return isRunningTool(segs[i]);
  }
  return false;
}

/** The tasks the background strip lists: active ones the transcript does not
 *  already draw as a running row. Nothing active left means no strip. */
export function stripTasksFor(
  tasks: readonly TaskRecord[],
  turns: readonly unknown[] | null | undefined,
  status: string | null | undefined,
): TaskRecord[] {
  const live = runningLastToolId(turns, status);
  return tasks.filter((t) => isActive(t.status) && !(live && t.tool_use_id === live));
}

/** Where the trailing answer starts, or -1 when the turn has none. */
function answerStart(segs: readonly (Segment | null | undefined)[]): number {
  let start = -1;
  let blank = true;
  for (let i = segs.length - 1; i >= 0; i--) {
    const seg = segs[i];
    if (!seg) continue;
    if (viewKind(seg) !== "text") break;
    start = i;
    if (segHasText(seg)) blank = false;
  }
  return blank ? -1 : start;
}

/** A notice that re-entered a FINISHED run: the server's `wake` flag, or on an
 *  older server (flag absent) any `source: "task"` notice. `wake: false` is a
 *  mid-run completion report and bounds nothing. */
const isRunWake = (seg: Segment | null | undefined): boolean => {
  if (!seg || seg.kind !== "notice") return false;
  return seg.wake === true || (seg.wake === undefined && seg.source === "task");
};

/** The answers a run end leaves behind. Claude answers, ends its run, and is
 *  woken into the SAME exchange with no user turn (a finished subagent / shell /
 *  monitor, a peer message or hand-back, a scheduled wake-up); the short line it
 *  then writes would be the only "final answer" and the real one would fold
 *  away. Text with no tool call after it is an end_turn by definition, and a
 *  mid-run notice only ever lands after tool results, so a text run whose next
 *  segment (flattened across the exchange's turns, holes skipped) is a wake
 *  notice (`isRunWake`) ended a run: it is an answer. A text segment the server
 *  marked `final` (a main-turn `result` followed it) is the same thing seen
 *  without a notice at the seam (a task that finished mid-run, so its notice sits
 *  earlier). Decided on the RAW segments, so a wake that `droppedNoticeIndexes`
 *  keeps from drawing (a peer hand-back whose subagent card is already drawn)
 *  still bounds the run; notices of other sources (app_state, compact) bound
 *  nothing. A flat turn (no segments) counts as one text entry. All-blank runs
 *  are not answers, as in `answerStart`. Per turn: the answer segment indexes,
 *  and whether the flat body is one. */
function wakeAnswers(group: readonly Asst[]): { idx: Set<number>; flat: boolean }[] {
  const out = group.map(() => ({ idx: new Set<number>(), flat: false }));
  type Entry = { turn: number; at: number; seg: Segment | null };
  const flow: Entry[] = [];
  group.forEach((t, k) => {
    const segs = t.segments ?? [];
    if (segs.length) segs.forEach((seg, at) => seg && flow.push({ turn: k, at, seg }));
    else if (t.text.trim()) flow.push({ turn: k, at: -1, seg: null });
  });
  const entryText = (e: Entry) => (e.seg ? segHasText(e.seg) : true);
  // Mark the contiguous text run that ends at flow[from] (inclusive).
  const markRun = (from: number) => {
    const run: Entry[] = [];
    for (let q = from; q >= 0; q--) {
      const f = flow[q]!;
      if (f.seg && viewKind(f.seg) !== "text") break;
      run.push(f);
    }
    if (!run.some(entryText)) return;
    for (const f of run) {
      if (f.at < 0) out[f.turn]!.flat = true;
      else out[f.turn]!.idx.add(f.at);
    }
  };
  flow.forEach((e, p) => {
    if (isRunWake(e.seg)) markRun(p - 1);
    else if (e.seg && e.seg.kind === "text" && e.seg.final === true) markRun(p);
  });
  return out;
}

const breakKey = (p: TurnPlan): string => (p.wakeBreaks ?? []).map((b) => `${b.id}@${b.at}:${b.source}:${b.ts}`).join("|");

/** Where each wake reply starts, per turn of an exchange. A wake notice
 *  (`isRunWake`) counts only when text follows it before the next wake. The
 *  break anchors on the first segment after it that will be drawn: in a live
 *  or opened exchange nothing is hidden, so that is the notice itself (the divider reads
 *  divider, chip, reply) unless the notice is dropped; in a settled one, the
 *  first later segment that is neither hidden nor dropped. Duplicate agent cards
 *  are never drawn, so they never anchor. A flat turn has no
 *  segment to anchor on. */
export function wakeBreaks(
  group: readonly Asst[],
  ctx: { hidden: readonly (readonly number[])[]; dropped: readonly (readonly number[])[]; live: boolean; open: boolean },
): WakeBreak[][] {
  const out: WakeBreak[][] = group.map(() => []);
  type Entry = { turn: number; at: number; seg: Segment };
  const flow: Entry[] = [];
  group.forEach((t, k) => (t.segments ?? []).forEach((seg, at) => seg && flow.push({ turn: k, at, seg })));
  // SegmentView draws hidden segments when the exchange is live or opened, and
  // always skips dropped notices and duplicate agent cards (per turn's own list).
  const dupes = group.map((t) => duplicateAgentIndexes(t.segments ?? []));
  const all = ctx.live || ctx.open;
  const drawn = (e: Entry) => !ctx.dropped[e.turn]!.includes(e.at) && !dupes[e.turn]!.has(e.at) && (all || !ctx.hidden[e.turn]!.includes(e.at));
  flow.forEach((e, p) => {
    if (!isRunWake(e.seg)) return;
    let end = flow.length;
    for (let q = p + 1; q < flow.length; q++) {
      if (isRunWake(flow[q]!.seg)) {
        end = q;
        break;
      }
    }
    let hasText = false;
    for (let q = p + 1; q < end; q++) if (viewKind(flow[q]!.seg) === "text" && segHasText(flow[q]!.seg)) hasText = true;
    if (!hasText) return;
    let anchor: Entry | null = null;
    if (all && drawn(e)) anchor = e;
    else for (let q = p + 1; q < end && !anchor; q++) if (drawn(flow[q]!)) anchor = flow[q]!;
    if (!anchor) return;
    const n = e.seg as { source?: unknown; ts?: unknown };
    const src = n.source === "task" || n.source === "peer" || n.source === "wake" ? n.source : undefined;
    const clock = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
    const ts = clock(n.ts) ?? clock((anchor.seg as { ts?: unknown }).ts);
    const list = out[anchor.turn]!;
    if (!list.some((b) => b.at === anchor!.at)) list.push({ id: `${group[e.turn]!.key}:${e.at}`, at: anchor.at, source: src, ...(ts !== undefined ? { ts } : {}) });
  });
  return out;
}

function samePlan(a: TurnPlan, b: TurnPlan): boolean {
  if (
    a.exchange !== b.exchange ||
    a.hideFlat !== b.hideFlat ||
    a.open !== b.open ||
    a.liveFrom !== b.liveFrom ||
    a.showAvatar !== b.showAvatar ||
    a.hollow !== b.hollow ||
    a.collapsible !== b.collapsible ||
    a.collapsed !== b.collapsed ||
    a.summary?.text !== b.summary?.text ||
    a.summary?.muted !== b.summary?.muted ||
    a.lead?.kind !== b.lead?.kind ||
    (a.lead?.kind === "swap" && b.lead?.kind === "swap" && a.lead.at !== b.lead.at) ||
    a.hidden.length !== b.hidden.length ||
    (a.dropped ?? []).join() !== (b.dropped ?? []).join() ||
    breakKey(a) !== breakKey(b)
  )
    return false;
  for (let i = 0; i < a.hidden.length; i++) if (a.hidden[i] !== b.hidden[i]) return false;
  const f = a.fold;
  const g = b.fold;
  if (!f || !g) return f === g;
  return f.at === g.at && f.label === g.label && f.hint === g.hint && f.count === g.count;
}

type Asst = Extract<Turn, { role: "assistant" }>;

/** Per segment list (an exchange's turns, in order): the indexes of agent
 *  hand-back notices whose subagent card (same tool_use id) is drawn EARLIER in
 *  the same exchange. That notice would repeat the card; a notice for a card in
 *  an earlier exchange (a background agent finishing later) is not in `lists`
 *  and so stays. */
export function droppedNoticeIndexes(lists: readonly (readonly (Segment | null | undefined)[])[]): number[][] {
  const carded = new Set<string>();
  return lists.map((segs) => {
    const out: number[] = [];
    segs.forEach((s, i) => {
      if (!s) return;
      if (isSubagentSeg(s)) {
        const id = (s as { id?: unknown }).id;
        if (typeof id === "string" && id) carded.add(id);
      } else if (s.kind === "notice" && s.tool_use_id && carded.has(s.tool_use_id)) out.push(i);
    });
    return out;
  });
}

export function planExchanges(turns: readonly Turn[], opts: PlanOptions): Map<string, TurnPlan> {
  const out = new Map<string, TurnPlan>();
  // Group by user turn; the final group is the one a running run belongs to.
  const groups: Asst[][] = [[]];
  for (const t of turns) {
    if (t.role === "user") groups.push([]);
    else if (t.role === "assistant") groups[groups.length - 1]!.push(t);
  }
  const lastGroup = groups.length - 1;
  groups.forEach((group, gi) => {
    if (!group.length) return;
    const exchange = group[0]!.key;
    const live = group.some((t) => !!t.streaming) || (gi === lastGroup && opts.running);
    const open = opts.open.has(exchange);
    const host = group[group.length - 1]!;
    const hostSegs = host.segments ?? [];
    const hostAnswer = live ? -1 : hostSegs.length ? answerStart(hostSegs) : host.text.trim() ? 0 : -1;
    const droppedBy = droppedNoticeIndexes(group.map((t) => t.segments ?? []));
    const wakeOf = wakeAnswers(group);
    const droppedOf = new Map<string, number[]>(group.map((t, k) => [t.key, droppedBy[k]!]));
    const hiddenOf = new Map<string, { idx: number[]; flat: boolean }>();
    let count = 0;
    for (const [k, t] of group.entries()) {
      const idx: number[] = [];
      const drop = droppedOf.get(t.key)!;
      const kept = wakeOf[k]!;
      let flat = false;
      if (!live) {
        const segs = t.segments ?? [];
        if (segs.length) {
          const limit = t === host && hostAnswer >= 0 ? hostAnswer : segs.length;
          for (let i = 0; i < limit; i++) if (segs[i] && !staysVisible(segs[i]) && !drop.includes(i) && !kept.idx.has(i)) idx.push(i);
        } else if (t !== host && t.text.trim() && !kept.flat) flat = true;
      }
      count += idx.length + (flat ? 1 : 0);
      hiddenOf.set(t.key, { idx, flat });
    }
    const breaksOf = wakeBreaks(group, {
      hidden: group.map((t) => hiddenOf.get(t.key)!.idx),
      dropped: group.map((t) => droppedOf.get(t.key)!),
      live,
      open,
    });
    const worked = opts.worked.get(host.key);
    // Where the avatar goes. With a fold it IS the fold row's turn: the first
    // turn of the exchange, the row at its very top. Without one, the first
    // turn with something on screen.
    let firstWithContent: string | null = count > 0 ? group[0]!.key : null;
    if (firstWithContent === null) {
      for (const t of group) {
        const h = hiddenOf.get(t.key)!;
        const segs = t.segments ?? [];
        const drop = droppedOf.get(t.key)!;
        const visibleSegs = segs.filter((s, i) => !!s && !drop.includes(i) && (open || !h.idx.includes(i))).length;
        const flatOn = !segs.length && t.text.trim() !== "" && (open || !h.flat);
        const content = visibleSegs > 0 || flatOn || (live && !!t.streaming);
        if (content) {
          firstWithContent = t.key;
          break;
        }
      }
    }
    // THE READER'S WHOLE-EXCHANGE FOLD: never automatic. Offered on a settled
    // exchange that is more than a one-line reply (folding "Done." to "Done."
    // hides nothing), and only when something is on screen to carry the mark.
    const collapsible = !live && firstWithContent !== null && !(group.length === 1 && isOneLiner(host));
    const foldedByReader = collapsible && !!opts.collapsed?.has(exchange);
    const summary = foldedByReader
      ? answerLine(host, hostAnswer) ?? { text: worked?.workedFor ?? "Worked", muted: true }
      : null;
    for (const [k, t] of group.entries()) {
      const h = hiddenOf.get(t.key)!;
      const segs = t.segments ?? [];
      const liveFrom = live && t.streaming ? liveFromPast(segs, droppedOf.get(t.key)!) : null;
      // The live row draws a trailing run as one element: a break inside it
      // stands at the run's start.
      const wb = breaksOf[k]!.map((b) => (liveFrom !== null && b.at > liveFrom ? { ...b, at: liveFrom } : b));
      const fold: TurnPlan["fold"] =
        count > 0 && t.key === group[0]!.key
          ? {
              at: 0,
              label: worked?.workedFor ?? "Worked",
              ...(worked?.workedHint ? { hint: worked.workedHint } : {}),
              count,
            }
          : null;
      const next: TurnPlan = {
        collapsible,
        collapsed: foldedByReader,
        summary: foldedByReader ? summary : null,
        exchange,
        hidden: h.idx,
        hideFlat: h.flat,
        open,
        fold,
        liveFrom,
        showAvatar: firstWithContent === t.key,
        hollow:
          firstWithContent !== t.key && (foldedByReader || (!fold && !hasVisible(t, h, open, live, droppedOf.get(t.key)!))),
        lead: !fold && firstWithContent === t.key ? leadOf(segs, h.idx, open) : null,
        ...(droppedOf.get(t.key)!.length ? { dropped: droppedOf.get(t.key)! } : {}),
        ...(wb.length ? { wakeBreaks: wb } : {}),
      };
      const before = opts.prev?.get(t.key);
      out.set(t.key, before && samePlan(before, next) ? before : next);
    }
  });
  return out;
}

/** How long a reply may be and still be "one line": folding it hides nothing. */
const ONE_LINER_MAX = 80;

/** A turn that is ONE short text and nothing else. */
export function isOneLiner(turn: Asst): boolean {
  const segs = turn.segments ?? [];
  let body: string;
  if (segs.length) {
    if (segs.length > 1) return false;
    const only = segs[0];
    if (!only || viewKind(only) !== "text") return false;
    body = String((only as { text?: string }).text ?? "");
  } else body = String(turn.text ?? "");
  const line = body.trim();
  return line !== "" && !line.includes("\n") && line.length <= ONE_LINER_MAX;
}

/** Markdown marks off one line, leaving the words. */
export function plainLine(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, "")
    .replace(/(\*\*|__|~~|`|\*|_(?=\S))/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The final answer's first non-blank line as plain text, or null. */
function answerLine(host: Asst, answerAt: number): { text: string; muted: boolean } | null {
  const segs = host.segments ?? [];
  const bodies: string[] = [];
  if (segs.length) {
    if (answerAt < 0) return null;
    for (let i = answerAt; i < segs.length; i++) {
      const seg = segs[i];
      if (seg && viewKind(seg) === "text") bodies.push(String((seg as { text?: string }).text ?? ""));
    }
  } else bodies.push(String(host.text ?? ""));
  for (const body of bodies)
    for (const raw of body.split("\n")) {
      if (/^\s*(```|~~~|---+\s*$)/.test(raw)) continue;
      const t = plainLine(raw);
      if (t) return { text: t, muted: false };
    }
  return null;
}

/** The avatar turn's first visible row is a card: can the avatar's line be the
 *  prose after it ("swap": the leading cards are drawn after that first prose
 *  segment), or must the avatar sit alone above the card ("alone")? */
function leadOf(
  segs: readonly (Segment | null | undefined)[],
  hidden: readonly number[],
  open: boolean,
): TurnPlan["lead"] {
  let sawCard = false;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (!seg || (!open && hidden.includes(i))) continue;
    if (staysVisible(seg)) {
      sawCard = true;
      continue;
    }
    if (!sawCard) return null;
    return viewKind(seg) === "text" && segHasText(seg) ? { kind: "swap", at: i } : { kind: "alone" };
  }
  return sawCard ? { kind: "alone" } : null;
}

function hasVisible(t: Asst, h: { idx: number[]; flat: boolean }, open: boolean, live: boolean, drop: readonly number[] = []): boolean {
  const segs = t.segments ?? [];
  if (segs.length) return segs.some((s, i) => !!s && !drop.includes(i) && (open || !h.idx.includes(i)));
  if (live && t.streaming) return true;
  return t.text.trim() !== "" && (open || !h.flat);
}
