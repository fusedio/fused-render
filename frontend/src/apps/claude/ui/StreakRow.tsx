// ONE ROW FOR A FINISHED STREAK of tool calls: `Used context-mode and ran 1
// command  8:53 pm  ›`. Opens onto the streak's own quiet rows, unchanged. Open
// state is local, as `LiveTail`'s is: it is the reader's peek, not a setting.
import { ChevronRight } from "lucide-react";
import { memo, useState } from "react";

import { streakParts } from "../protocol/streak-summary";
import type { Segment } from "../protocol/types";
import { RowIcon } from "./rowIcons";
import { ThinkingView } from "./ThinkingView";
import { ToolChip, type NestedRenderer } from "./ToolChip";

export interface StreakRowProps {
  segs: Segment[];
  /** One stable key per member (the log's card keys). */
  keys: string[];
  /** The clock for the run's first row. */
  stamp?: string;
  cwd?: string | null | undefined;
  nested?: NestedRenderer;
}

export const StreakRow = memo(function StreakRow({ segs, keys, stamp, cwd, nested }: StreakRowProps) {
  const [open, setOpen] = useState(false);
  const p = streakParts(segs);
  return (
    <div className={"streak" + (open ? " is-open" : "")}>
      <button
        type="button"
        className={"toolrow streak-row" + (p.failed ? " is-error" : "")}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <RowIcon kind={p.icon} />
        <span className="row-label">
          {p.label}
          {p.failed ? <span className="streak-fail"> · {p.failed} failed</span> : null}
        </span>
        {p.failed ? (
          <span className="row-fail" aria-label="failed">
            {"✕"}
          </span>
        ) : null}
        {stamp ? <span className="row-stamp">{stamp}</span> : null}
        <ChevronRight className="row-chev size-3" aria-hidden="true" />
      </button>
      {open ? (
        <div className="streak-list">
          {segs.map((seg, n) => {
            const key = keys[n] ?? String(n);
            return seg.kind === "tool" ? (
              <ToolChip key={key} seg={seg} cardKey={key} cwd={cwd} {...(nested ? { nested } : {})} />
            ) : (
              <ThinkingView key={key} cardKey={key} text={String((seg as { text?: string }).text ?? "")} />
            );
          })}
        </div>
      ) : null}
    </div>
  );
});

export default StreakRow;
