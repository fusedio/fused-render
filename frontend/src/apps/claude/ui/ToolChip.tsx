// One tool call, as a receipt for something that already happened (T:15496-15589
// for the row, T:15342-15494 for the body).
//
// Deliberately quieter than a permission card — a card is a question and has to
// be seen, a chip is a record, and a transcript of forty loud cards is
// unreadable. Collapsed by default; the reader's click is the only thing that
// opens one and it sticks (see cardPolicy).
//
// EVERY string below goes in as a text node. The one exception is a plan
// (D248), which is markdown the model wrote for a human and goes through
// MarkdownView like the reply itself.
import { memo, useCallback, useEffect, useRef, useState } from "react";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@platform/shadcn/ui/collapsible";
import { cn } from "@platform/lib/utils";

import { ChevronRight } from "lucide-react";

import { AgentCard } from "./AgentCard";
import { CollapsiblePre } from "./CollapsiblePre";
import { RowIcon } from "./rowIcons";

import {
  SIDECAR_KEYS,
  acpOf,
  withoutAcp,
  ANSWERABLE_TOOL,
  CHIP_DIFF_CLIP_LINES,
  chipImageUrl,
  chipOutput,
  formatEditDiff,
  leftoverInput,
  planFilePath,
  PLAN_HIDDEN_INPUT_KEYS,
  PLAN_TOOL,
  isSecretTool,
  toolRowLabel,
} from "../protocol/summaries";
import { COPY_RESET_MS } from "../protocol/markdown";
import { stripUnansweredMarker } from "../protocol/unanswered";
import { useCanRunInTerminal, openTerminal } from "@platform/lib/terminalDockStore";
import { isAgentTool, isLive, taskFor } from "../protocol/tasks";
import { useTaskIndex } from "./tasksContext";
import type { Segment, ToolSegment } from "../protocol/types";
import { useCardOpen } from "./cardPolicy";
import { MarkdownView } from "./MarkdownView";
import { activateOnKey } from "./planAffordance";
import { PlanModal } from "./PlanModal";
import { useFilePreview } from "./filePreview";
import { DeniedLine } from "./DeniedLine";
import { useAutoApproved } from "./autoApprovedContext";

import "../styles/tasks.css";

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

function text(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === undefined || v === null) return "";
  return JSON.stringify(v) ?? "";
}

/**
 * A chip body's `pre`, WITH T'S COPY BUTTON (visual pass 3, FIX-23).
 *
 * T runs `attachCodeCopy` over the whole rendered body (T:15122
 * `attachCodeCopy(bodyEl.parentElement)`), TOOL CHIPS INCLUDED — 2 buttons per
 * chip, 7 in the transcript the pass measured. This port only ever called
 * `enhanceCodeBlocks` from `MarkdownView`, and a chip body is not markdown, so
 * the command a tool ran and the output it got back — the two things a reader
 * most wants out of a transcript — had no way out but a manual selection inside
 * a 267px box. The CSS was ported the whole time
 * (`styles/transcript.css`'s `.copybtn`); only the element was missing.
 *
 * FROM JSX AND NOT FROM A DOM WALK, which was the first attempt: the walker
 * needs a handle on the mounted panel, `CollapsibleContent` is a plain function
 * wrapper over Base UI's forward-ref Panel, and React 18 DROPS a `ref` passed
 * to a plain function component — silently, so the effect ran against `null`
 * and the count stayed 0 while every test passed. JSX also means the whole
 * thing is reachable under `react-test-renderer`, which is where the rest of
 * this file's tests live.
 *
 * `copy` is passed rather than read back off the node, which is T's own
 * `copyText` reading the three shapes it can meet (a `code` child, one span per
 * line, or the text) — here the caller always knows the string, and a diff's
 * line spans carry no "\n" between them by design, so reading the DOM would
 * have joined the whole diff into one line anyway.
 *
 * The wrap goes FIRST: `.copywrap` is a zero-height anchor and the button in it
 * is `position: absolute` against the `pre`, so at the end it would sit under
 * the code it is meant to sit over.
 */
function CopyPre({
  className,
  copy,
  children,
  runnable,
  cwd,
  clamp,
}: {
  className?: string;
  /** A raw tool INPUT (a command, a file's content, a JSON dump): monospace,
   *  no wrap, six lines and a "show more" (CollapsiblePre). */
  clamp?: boolean;
  copy: string;
  children?: React.ReactNode;
  /** The Bash chip only: this `copy` IS the command the tool ran, so where the
   *  drawer exists it can be typed there too — `execute: false`, the same
   *  review-before-Enter as the markdown fence's own "run" button, since a
   *  transcript's copy of a past command is not a request to run it again
   *  unchanged. */
  runnable?: boolean;
  /** The chat's working directory (ToolChipProps.cwd) — the run button `cd`'s
   *  here first. */
  cwd?: string | null;
}) {
  const [copied, setCopied] = useState(false);
  // ONE TIMER, REPLACED RATHER THAN STACKED, AND CANCELLED ON THE WAY OUT
  // (Bugbot, PR #1074). The first version returned a cleanup from the click
  // handler — and a DOM event handler's return value is thrown away, so
  // nothing was ever cancelled: a second press inside the window armed a
  // second timer, and closing the chip body (which UNMOUNTS the panel,
  // A GAP-D10) left one armed to set state on a component that is gone. The
  // walker this replaced held exactly one timer per button and cleared it on
  // the next press; the ref is that, and the effect is the half a DOM button
  // did not need.
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const onCopy = useCallback(() => {
    void navigator.clipboard?.writeText(copy);
    setCopied(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setCopied(false);
    }, COPY_RESET_MS);
  }, [copy]);
  const canRun = useCanRunInTerminal();
  const wrap = (
    <span className="copywrap">
      {runnable && canRun && copy ? (
        <button
          className="runbtn"
          type="button"
          onClick={() => openTerminal({ cwd: cwd ?? undefined, command: copy, execute: false })}
        >
          run
        </button>
      ) : null}
      <button className="copybtn" type="button" onClick={onCopy}>
        {copied ? "copied" : "copy"}
      </button>
    </span>
  );
  if (clamp) return <CollapsiblePre text={copy} lead={wrap} />;
  return (
    <pre {...(className ? { className } : {})}>
      {wrap}
      {children}
    </pre>
  );
}

/** T:15368-15393 — one span per LINE and no "\n" text nodes between them: the
 *  spans are `display: block` (that is what makes the +/- colour a full-width
 *  band), so a newline character between two of them renders as an extra empty
 *  line inside every band. The breaks a copy needs are put back by
 *  `enhanceCodeBlocks`'s `copyText` (which joins `:scope > span`). */
function EditDiff({ input }: { input: Record<string, unknown> }) {
  const lines = formatEditDiff(input).split("\n");
  // `clipped` only when there IS something below the fold: the mask paints the
  // box, not the overflow, so an unconditional fade dissolves the last line of
  // a two-line diff.
  const cls = lines.length > CHIP_DIFF_CLIP_LINES ? "diff clipped" : "diff";
  return (
    <CopyPre className={cls} copy={lines.join("\n")}>
      {lines.map((line, i) => (
        <span
          key={i}
          className={line.charAt(0) === "+" ? "diff-add" : line.charAt(0) === "-" ? "diff-del" : ""}
        >
          {line}
        </span>
      ))}
    </CopyPre>
  );
}

/** The keys each branch RENDERS. Anything else lands in the leftover dump —
 *  a key that changes what the tool did (`run_in_background`, `timeout`, a flag
 *  added after this was written) must not be invisible because our renderer
 *  predates it (T:15476-15477). */
function usedKeys(seg: ToolSegment, inp: Record<string, unknown>): string[] {
  switch (seg.name) {
    case "Edit":
      // `diff`: a Copilot Edit's change, drawn by EditDiff in place of the pair.
      return ["file_path", "old_string", "new_string", "replace_all", "diff"];
    case "Write":
      return ["file_path", "content"];
    case "Read":
    case "MultiEdit":
      return ["file_path"];
    case "NotebookEdit":
      return ["notebook_path"];
    case "Bash":
      return ["command", "description"];
    case "TodoWrite":
      return ["todos"];
    case PLAN_TOOL:
      // ...and when `plan` is not a usable string it stays UNUSED, so it falls
      // into the dump: a chip must never imply a plan was read.
      // `PLAN_HIDDEN_INPUT_KEYS` (`planFilePath`) is hidden from the dump ONLY
      // when `PlanChipBody` (the sole renderer of the "Saved to" line, mounted
      // only for a usable plan) actually shows it instead (D890 code review,
      // finding 4). Without a usable plan nothing renders it, so it must stay
      // in the dump rather than vanish.
      return typeof inp.plan === "string" && inp.plan ? ["plan", ...PLAN_HIDDEN_INPUT_KEYS] : [];
    case ANSWERABLE_TOOL:
      return Array.isArray(inp.questions) ? ["questions"] : [];
    default:
      return Object.keys(inp);
  }
}

function ChipBody({
  seg,
  cwd,
  nested,
}: {
  seg: ToolSegment;
  cwd?: string | null;
  nested?: NestedRenderer;
}) {
  const inp = asRecord(seg.input);
  // The host sidecars (`_acp`, `_codex`) are plumbing, never a leftover.
  const extra = leftoverInput(inp, [...usedKeys(seg, inp), ...SIDECAR_KEYS]);
  const out = chipOutput(stripUnansweredMarker(seg.output));
  const children = Array.isArray(seg.children) ? seg.children : [];
  return (
    <>
      {renderInput(seg, inp, cwd)}
      {extra ? <CopyPre copy={JSON.stringify(extra, null, 2)} clamp /> : null}
      {/* THE SUBAGENT'S OWN TRANSCRIPT (SPEC T-5), between what it was asked
          and what it handed back — drawn by the SAME segment renderer the
          turn uses, indented. */}
      {children.length && nested ? (
        <div className="chat-subagent">{nested(children, seg.status === "running")}</div>
      ) : null}
      {out === null ? null : (
        <CopyPre className="chip-out" copy={out}>
          {out}
        </CopyPre>
      )}
      {(Array.isArray(seg.images) ? seg.images : []).map((img, i) => {
        const url = chipImageUrl(img?.media_type, img?.data);
        // A rejected image is skipped, not coerced: inventing `image/png` for
        // something that said it was text/html would be guessing about bytes we
        // did not read.
        if (!url) return null;
        return <img key={i} className="chip-img" src={url} alt={seg.name + " result image"} />;
      })}
    </>
  );
}

function renderInput(seg: ToolSegment, inp: Record<string, unknown>, cwd?: string | null) {
  switch (seg.name) {
    case "Edit":
      return (
        <>
          {/* The target path, WHOLE and wrapped: the summary row clips it from
              the left to keep the filename, but a 120-character path still
              loses its middle there — and the middle is which repo, which
              worktree, which package. */}
          <PathLabel value={inp.file_path} />
          {inp.replace_all ? <div className="chip-flag">every occurrence</div> : null}
          <EditDiff input={inp} />
        </>
      );
    case "Write":
      return (
        <>
          <PathLabel value={inp.file_path} />
          <CopyPre copy={typeof inp.content === "string" ? inp.content : ""} clamp />
        </>
      );
    case "Read":
    case "MultiEdit":
      return (
        <>
          <PathLabel value={inp.file_path} />
        </>
      );
    case "NotebookEdit":
      return (
        <>
          <PathLabel value={inp.notebook_path} />
        </>
      );
    case "Bash":
      return (
        <>
          {inp.description ? <div className="chip-label">{String(inp.description)}</div> : null}
          <CopyPre copy={typeof inp.command === "string" ? inp.command : ""} runnable cwd={cwd} clamp />
        </>
      );
    case "TodoWrite":
      return (
        <>
          {(Array.isArray(inp.todos) ? inp.todos : []).map((raw, i) => {
            const t = asRecord(raw);
            const done = t.status === "completed";
            return (
              <div key={i} className={cn("chip-todo", done && "done")}>
                {(done ? "☑ " : "☐ ") + String(t.content || t.activeForm || "")}
              </div>
            );
          })}
        </>
      );
    case PLAN_TOOL: {
      // On a restored transcript the plan CARD is gone and this chip is the only
      // record that a plan was ever proposed, so a raw JSON dump would be a
      // record of the bytes rather than of the plan (D248).
      const plan = typeof inp.plan === "string" && inp.plan ? inp.plan : "";
      return plan ? <PlanChipBody plan={plan} savedTo={planFilePath(inp)} /> : null;
    }
    case ANSWERABLE_TOOL: {
      // Structured plain text, never markdown: the labels are what the answer
      // is keyed by, and an option that renders as anything other than its
      // literal text is an option the user cannot check against their answer.
      const questions = Array.isArray(inp.questions) ? inp.questions : null;
      if (!questions) return null;
      return (
        <>
          {questions.map((raw, qi) => {
            const q = asRecord(raw);
            return (
              <div key={qi}>
                <div className="chip-label chip-ask-q">{text(q.question)}</div>
                {(Array.isArray(q.options) ? q.options : []).map((rawOpt, oi) => {
                  const o = asRecord(rawOpt);
                  const label = text(o.label);
                  const desc = text(o.description);
                  return (
                    <div key={oi} className="chip-label chip-ask-o">
                      {"  ○ " + label + (desc ? " — " + desc : "")}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </>
      );
    }
    default:
      // No renderer for this tool, so the input IS the body: a chip that showed
      // part of an unknown call would be a chip that misdescribed what ran.
      // Less the host sidecars: Copilot's the header already says (`acpOf`),
      // Codex's is for logs.
      {
        const bare = withoutAcp(inp);
        return Object.keys(bare).length ? (
          <CopyPre copy={JSON.stringify(bare, null, 2)} clamp />
        ) : null;
      }
  }
}

/** The chip's plan is always historical (see PLAN_TOOL's docblock below) —
 *  there is no pending decision to share, so this owns its own `open` bit
 *  rather than reusing PlanCard's state (D890). The modal it opens is
 *  read-only (`resolved`, no actions) for the same reason: whatever the plan's
 *  outcome was, a restored transcript has no live row to decide against. */
function PlanChipBody({ plan, savedTo }: { plan: string; savedTo?: string }) {
  const [open, setOpen] = useState(false);
  const openModal = () => setOpen(true);
  return (
    <>
      <div
        className="plan-open-chip"
        role="button"
        tabIndex={0}
        aria-label="Open plan in full view"
        onClick={openModal}
        onKeyDown={activateOnKey(openModal)}
      >
        Open ⤢
      </div>
      <MarkdownView className="plan-body chip-plan" text={plan} />
      {savedTo ? <div className="plan-saved-path">Saved to {savedTo}</div> : null}
      {open ? (
        <PlanModal
          onClose={() => setOpen(false)}
          plan={plan}
          savedTo={savedTo}
          status={{ cls: "", text: "" }}
          resolved
          posting={false}
          note=""
        />
      ) : null}
    </>
  );
}

/** The target path. A button that opens the file in the overlay when the chat
 *  provides an opener; the plain label everywhere else. */
export function PathLabel({ value }: { value: unknown }) {
  const s = text(value);
  const openPreview = useFilePreview();
  if (!s) return null;
  if (!openPreview) return <div className="chip-label chip-label-path">{s}</div>;
  return (
    <button
      type="button"
      className="chip-label chip-label-path is-link"
      title="Preview this file"
      onClick={(ev) => {
        ev.stopPropagation();
        openPreview(s);
      }}
    >
      {s}
    </button>
  );
}

/** Renders a subagent's segments with the transcript's own renderer
 *  (`SegmentView`, which passes this down — a prop rather than an import, so
 *  the two modules do not import each other). */
export type NestedRenderer = (segments: Segment[], live: boolean) => React.ReactNode;

export interface ToolChipProps {
  seg: ToolSegment;
  /** Collapse-policy key (cardPolicy.cardKey). */
  cardKey: string;
  /** The chat's working directory: paths in the row show relative to it, and
   *  the Bash chip's "run" button `cd`'s here first. */
  cwd?: string | null | undefined;
  /** How a subagent's `children` are drawn — `SegmentView` hands itself down. */
  nested?: NestedRenderer;
  /** The muted clock on the first row of a run of rows ("9:57 am"). */
  stamp?: string;
}

/** THE QUIET ROW (Part 2 / 2b): a 24px icon cell, a 14px muted sentence, muted
 *  meta, a trailing chevron that is always there. No spinner (a running row's
 *  words shimmer), no status glyph. */
function ChipHeader({
  seg,
  cwd,
  stamp,
  plain,
}: {
  seg: ToolSegment;
  cwd?: string | null | undefined;
  stamp?: string;
  /** A row with nothing to open onto: no trigger, no chevron. */
  plain?: boolean;
}) {
  const index = useTaskIndex();
  const failed = seg.status === "error";
  // A BACKGROUND shell outlives its tool call: the call stays "running" in the
  // transcript until it is told otherwise. Once its task is finished or gone
  // from the registry the row reads "Ran ..." with no shimmer.
  const bgSeg = seg.name === "Bash" && !!seg.task_id;
  const bgRec = bgSeg ? taskFor(seg, index) : null;
  const bgDone = bgSeg && !failed && seg.status !== "ok" && !(bgRec && isLive(bgRec.status));
  const l = toolRowLabel(bgDone ? { ...seg, status: "ok" } : seg, { cwd });
  const running = seg.status !== "ok" && !failed && !bgDone;
  // A COPILOT TOOL WE HAVE NO NAME FOR arrives under its free-text ACP title
  // (D14); its ACP `kind` is the one classifier it has.
  const acp = acpOf(seg.input);
  const kindHint = acp?.kind && acp.kind !== "other" ? acp.kind : "";
  const bg = seg.name === "Bash" && !!seg.task_id;
  // One-shot settle on the icon when a row the user watched run finishes; never
  // on a row first rendered already done.
  const wasRunning = useRef(running);
  const [justDone, setJustDone] = useState(false);
  useEffect(() => {
    const was = wasRunning.current;
    wasRunning.current = running;
    if (!was || running) return;
    setJustDone(true);
    const id = setTimeout(() => setJustDone(false), 250);
    return () => clearTimeout(id);
  }, [running]);
  const Row = plain ? "div" : CollapsibleTrigger;
  return (
    <Row
      className={cn("chip-summary toolrow", running && "is-running", failed && "is-error", justDone && "is-just-done")}
      {...(kindHint ? { "data-acp-kind": kindHint } : {})}
      title={l.title !== l.text || !kindHint ? l.title : `${l.title} (${kindHint})`}
    >
      <RowIcon kind={l.icon} />
      <span className="row-label">
        {l.target ? (
          <>
            <span className="row-verb">{l.verb} </span>
            {l.isPath ? (
              <span className="row-path">
                <bdi>{l.target}</bdi>
              </span>
            ) : (
              <span className="row-target">{l.target}</span>
            )}
          </>
        ) : (
          l.verb
        )}
      </span>
      {l.meta ? <span className="row-meta">{l.meta}</span> : null}
      {bg ? <span className="row-meta">background</span> : null}
      {failed ? (
        <span className="row-fail" aria-label="failed">
          {"\u2715"}
        </span>
      ) : null}
      {stamp ? <span className="row-stamp">{stamp}</span> : null}
      {plain ? <span className="row-chev-slot" aria-hidden="true" /> : <ChevronRight className="row-chev size-3" aria-hidden="true" />}
    </Row>
  );
}

/** MEMOIZED: a replayed tool call is the same segment object poll after poll,
 *  and a chip's body is the most expensive thing in a long turn. */
export const ToolChip = memo(function ToolChip({ seg, cardKey, cwd, nested, stamp }: ToolChipProps) {
  const [open, toggle] = useCardOpen(cardKey);
  const autoNote = useAutoApproved()[seg.id] || "";
  const raw = String(seg.name || "tool");
  // A secret ask's output names the file holding the value: its row is the
  // receipt and opens onto nothing.
  if (isSecretTool(raw)) {
    return (
      <div className="toolchip">
        <ChipHeader seg={seg} cwd={cwd} plain {...(stamp ? { stamp } : {})} />
      </div>
    );
  }
  const body = <ChipBody seg={seg} cwd={cwd} {...(nested ? { nested } : {})} />;
  if (isAgentTool(raw) || seg.orphan) return <AgentCard seg={seg} cardKey={cardKey} cwd={cwd} body={body} />;
  return (
    <Collapsible
      open={open}
      onOpenChange={toggle}
      className={cn("toolchip", open && "is-open", !!seg.children?.length && "has-subagent")}
    >
      <ChipHeader seg={seg} cwd={cwd} {...(stamp ? { stamp } : {})} />
      {seg.denied ? <DeniedLine seg={seg} /> : null}
      {autoNote ? <div className="chip-auto">{autoNote}</div> : null}
      <CollapsibleContent className="chip-body">{body}</CollapsibleContent>
    </Collapsible>
  );
});

export default ToolChip;
