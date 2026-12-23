import { Activity, Bot, ChevronRight, CircleCheck, CircleX, Shrink, SquareTerminal } from "lucide-react";
import { useState } from "react";

import { TONE, WORD } from "../protocol/agent-card";
import { rowTime } from "../protocol/row-time";
import { taskFor } from "../protocol/tasks";
import type { NoticeSegment } from "../protocol/types";
import { useAgentPeek, useTaskIndex } from "./tasksContext";

// A system row: the harness woke the run because a background task (agent,
// shell, monitor) finished, or the conversation was compacted (agent.py's
// `notice` segment, D415, T:15622).
//
// It is the ONE line that accounts for a reply nobody asked for — without it the
// turn underneath reads as the agent answering a message that is not there — and
// it is deliberately not a bubble: the user did not say it.
//
// A subagent's notice is a link to that agent's peek (T3 updates the subagent
// row instead of showing a mail-like chip); every other kind is a one-line,
// per-kind icon row that expands to the full text.
//
// Plain text, never renderMd: the summary is a sentence the CLI wrote ABOUT a
// command the user ran, and markdown would let a stray backtick or underscore in
// a command line restyle the chip.
const FAILED = /\b(failed|error)\b/i;

function NoticeIcon({ seg, kind, failed }: { seg: NoticeSegment; kind: string; failed: boolean }) {
  const cls = "size-4";
  const Icon =
    seg.source === "compact" || /^context compacted/i.test(String(seg.text))
      ? Shrink
      : kind === "shell"
        ? SquareTerminal
        : kind === "monitor"
          ? Activity
          : failed
            ? CircleX
            : CircleCheck;
  return (
    <span className={"row-ico" + (failed ? " is-error" : "")} aria-hidden="true">
      <Icon className={cls} strokeWidth={2} />
    </span>
  );
}

export function NoticeView({ seg }: { seg: NoticeSegment }) {
  const [open, setOpen] = useState(false);
  const index = useTaskIndex();
  const peek = useAgentPeek();
  const text = String(seg.text ?? "");
  const rec = seg.source === "compact" ? null : taskFor({ id: seg.tool_use_id ?? "", task_id: seg.task_id ?? "" }, index);

  if (rec && rec.kind === "agent") {
    const key = String(rec.status);
    const tone = TONE[key] ?? "idle";
    const title = (rec.description || "").trim() || rec.subagent_type || "Subagent";
    const word = WORD[key] ?? "";
    const when = seg.ts ? rowTime(seg.ts) : "";
    const canPeek = !!peek && !!rec.tool_use_id;
    const body = (
      <>
        <span className="agent-card-avatar" aria-hidden="true">
          <Bot className="size-3.5" strokeWidth={2} />
          <span className={"agent-card-dot is-" + tone} />
        </span>
        <span className="row-label">{title}</span>
        {word ? <span className={"seg-notice-word" + (tone === "failed" ? " is-error" : "")}>{word}</span> : null}
        {when ? <span className="seg-notice-time">{when}</span> : null}
        {canPeek ? <ChevronRight className="row-chev size-3" aria-hidden="true" /> : <span className="row-chev-slot" aria-hidden="true" />}
      </>
    );
    return (
      <div className="seg-notice is-agent">
        {canPeek ? (
          <button type="button" className="seg-notice-row" onClick={() => peek!(rec)}>
            {body}
          </button>
        ) : (
          <div className="seg-notice-row">{body}</div>
        )}
      </div>
    );
  }

  const first = text.split("\n").find((l) => l.trim()) ?? "";
  const label = first.replace(/\s+/g, " ").trim();
  // The row clips to one line by CSS, so a notice is expandable whenever the
  // full text says more than the collapsed first line does.
  const more = text.replace(/\s+/g, " ").trim() !== label || label.length > 120;
  const failed = String(rec?.status ?? seg.status) === "failed" || (!rec && !seg.status && FAILED.test(label));
  const icon = <NoticeIcon seg={seg} kind={rec?.kind ?? "other"} failed={failed} />;
  if (!more) {
    return (
      <div className="seg-notice">
        <div className="seg-notice-row">
          {icon}
          <span className="row-label">{label}</span>
          <span className="row-chev-slot" aria-hidden="true" />
        </div>
      </div>
    );
  }
  return (
    <div className={`seg-notice${open ? " is-open" : ""}`}>
      <button type="button" className="seg-notice-row" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {icon}
        <span className="row-label">{label}</span>
        <ChevronRight className="row-chev size-3" aria-hidden="true" />
      </button>
      {open ? <pre className="seg-notice-pre">{text}</pre> : null}
    </div>
  );
}

export default NoticeView;
