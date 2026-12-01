// A SUBAGENT'S CARD (Part 3): one full-width row, never folded, never pulled
// into the live row, in place after it finishes. A click opens the shell's peek
// where there is one, else toggles the subagent's own rows inline.
import { useEffect, useState } from "react";
import { Bot, ChevronRight } from "lucide-react";

import { agentCardModel } from "../protocol/agent-card";
import { spanWords } from "./run-when";
import { subagentChipModel, taskFor } from "../protocol/tasks";
import type { ToolSegment } from "../protocol/types";
import { BackgroundPill } from "./BackgroundPill";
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

export function AgentCard({ seg, cardKey, cwd, body }: AgentCardProps) {
  const controls = useRunControls();
  const index = useTaskIndex();
  const peek = useAgentPeek();
  const rec = taskFor(seg, index);
  const m = agentCardModel(seg, rec, cwd);
  const bg = controls && m.running && seg.id && seg.id === controls.toolUseId ? controls : null;
  const chip = subagentChipModel(seg, rec);
  const hover = [chip.hint, chip.usage].filter(Boolean).join(" · ");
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
          <span className={"agent-card-dot is-" + m.tone} />
        </span>
        <span className="agent-card-main">
          <span className="agent-card-title">{m.title}</span>
          <span className={"agent-card-detail" + (m.failed ? " is-error" : "")}>{m.detail}</span>
        </span>
        <span className="agent-card-side">
          {m.model ? <span className="agent-card-model">{m.model}</span> : null}
          {m.type ? <span className="agent-card-type">{m.type}</span> : null}
          {m.badge ? <span className={"agent-card-status" + (m.failed ? " is-error" : "")}>{m.badge}</span> : null}
          {m.running ? <Elapsed since={m.startedAt} /> : m.finishedAt ? <span className="agent-card-time">{m.finishedAt}</span> : null}
          <ChevronRight className="size-3.5" aria-hidden="true" />
        </span>
      </button>
      {bg ? <BackgroundPill controls={bg} className="agent-card-bg" /> : null}
      {open && !canPeek ? <div className="agent-card-body">{body}</div> : null}
    </div>
  );
}

export default AgentCard;
