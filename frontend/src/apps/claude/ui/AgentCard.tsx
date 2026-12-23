// A SUBAGENT'S CARD (Part 3): one full-width row, never folded, never pulled
// into the live row, in place after it finishes. A click opens the shell's peek
// where there is one, else toggles the subagent's own rows inline.
import { useEffect, useState } from "react";
import { Bot, Check, ChevronRight } from "lucide-react";

import { agentCardModel } from "../protocol/agent-card";
import { spanWords } from "./run-when";
import { subagentChipModel, taskFor } from "../protocol/tasks";
import type { ToolSegment } from "../protocol/types";
import { BackgroundHint } from "./BackgroundHint";
import { useRunControls } from "./run-controls";
import { useCardOpen } from "./cardPolicy";
import { useAgentPeek, useTaskIndex } from "./tasksContext";

export interface AgentCardProps {
  seg: ToolSegment;
  cardKey: string;
  cwd?: string | null | undefined;
  /** The inline body (the nested transcript), drawn when toggled open. */
  body: React.ReactNode;
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(id);
  }, []);
  return <span className="agent-card-time">{since > 0 ? spanWords(now - since) : ""}</span>;
}

/** type · model · badge · time, a faint dot between the ones present. */
function joinMeta(items: Array<[string, React.ReactNode] | null>): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  for (const it of items) {
    if (!it) continue;
    if (out.length) out.push(<span key={it[0] + ":sep"} className="agent-card-sep" aria-hidden="true">{"\u00b7"}</span>);
    out.push(it[1]);
  }
  return out;
}

export function AgentCard({ seg, cardKey, cwd, body }: AgentCardProps) {
  const controls = useRunControls();
  const index = useTaskIndex();
  const peek = useAgentPeek();
  const rec = taskFor(seg, index);
  const m = agentCardModel(seg, rec, cwd);
  const bg = controls && m.running && seg.id && seg.id === controls.toolUseId ? controls : null;
  const chip = subagentChipModel(seg, rec);
  const hover = [chip.hint, chip.usage].filter(Boolean).join(" · ");
  // Settled: how long it ran (the clock time on hover); no usable span: the clock.
  const clock = m.finishedAt;
  const span = m.endedAt - m.startedAt;
  const timeWords = m.running ? "" : m.tone === "done" && m.startedAt > 0 && m.endedAt > m.startedAt && span >= 0 ? spanWords(span) : clock;
  const [open, toggle] = useCardOpen(cardKey);
  const canPeek = !!peek && !!rec?.tool_use_id;
  const onClick = () => (canPeek ? peek!(rec!) : toggle());
  return (
    <div className={"agent-card-wrap" + (open && !canPeek ? " is-open" : "")}>
      <button
        type="button"
        className={"agent-card is-" + m.tone}
        {...(hover ? { title: hover } : {})}
        {...(canPeek ? {} : { "aria-expanded": open })}
        onClick={onClick}
      >
        <span className="agent-card-avatar" aria-hidden="true">
          <Bot className="size-3.5" strokeWidth={2} />
          {m.tone === "done" ? null : <span className={"agent-card-dot is-" + m.tone} />}
        </span>
        <span className="agent-card-main">
          <span className="agent-card-title">{m.title}</span>
          <span className={"agent-card-detail" + (m.failed ? " is-error" : "")}>{m.detail}</span>
        </span>
        <span className="agent-card-side">
          {bg ? <BackgroundHint controls={bg} inline /> : null}
          {m.tone === "done" ? <Check className="agent-card-check" aria-hidden="true" strokeWidth={2.5} /> : null}
          {joinMeta([
            m.type ? ["type", <span key="type" className="agent-card-type">{m.type}</span>] : null,
            m.model ? ["model", <span key="model" className="agent-card-model">{m.model}</span>] : null,
            m.badge ? ["badge", <span key="badge" className={"agent-card-status" + (m.failed ? " is-error" : "")}>{m.badge}</span>] : null,
            m.running
              ? ["time", <Elapsed key="time" since={m.startedAt} />]
              : timeWords
                ? ["time", <span key="time" className="agent-card-time" {...(clock && clock !== timeWords ? { title: clock } : {})}>{timeWords}</span>]
                : null,
          ])}
          <ChevronRight className="row-chev size-3" aria-hidden="true" />
        </span>
      </button>
      {open && !canPeek ? <div className="agent-card-body">{body}</div> : null}
    </div>
  );
}

export default AgentCard;
