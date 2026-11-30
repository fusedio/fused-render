// THE LIVE ROW (Part 1): while a turn streams, its trailing run of tool /
// thinking / notice segments is ONE line, the latest running call (or, with
// none running, the latest) and a muted `+N` for the rest. A click opens the
// full list in a box that scrolls inside itself, pinned to the bottom unless
// the reader scrolled up. Subagent cards never come here (`liveTailFrom`).
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";

import { thinkingRowLabel, toolRowLabel, type RowIconKey } from "../protocol/summaries";
import type { NoticeSegment, Segment, ToolSegment } from "../protocol/types";
import { cardKey } from "./cardPolicy";
import { NoticeView } from "./NoticeView";
import { RowIcon } from "./rowIcons";
import { useRunControls } from "./run-controls";
import { ThinkingView } from "./ThinkingView";
import { ToolChip, type NestedRenderer } from "./ToolChip";

export interface LiveTailProps {
  segs: Segment[];
  /** The first member's index in the turn, for the collapse-policy keys. */
  start: number;
  seq: number;
  cwd?: string | null | undefined;
  nested?: NestedRenderer;
  /** run position -> a resolved card filed under that member. */
  filed?: Map<number, React.ReactNode>;
}

const NEAR_BOTTOM = 24;

function headline(
  segs: Segment[],
  cwd?: string | null,
): { text: string; icon: RowIconKey; running: boolean; toolId: string } {
  let pick = segs.length - 1;
  for (let i = segs.length - 1; i >= 0; i--) {
    const s = segs[i]!;
    if (s.kind === "tool" && s.status !== "ok" && s.status !== "error") {
      pick = i;
      break;
    }
  }
  const s = segs[pick]!;
  if (s.kind === "tool") {
    const l = toolRowLabel(s as ToolSegment, { cwd });
    return { text: l.text, icon: l.icon, running: s.status !== "ok" && s.status !== "error", toolId: s.id };
  }
  if (s.kind === "thinking") return { text: thinkingRowLabel(s.text, false), icon: "thinking", running: true, toolId: "" };
  return { text: String((s as { text?: string }).text ?? ""), icon: "tool", running: false, toolId: "" };
}

export const LiveTail = memo(function LiveTail({ segs, start, seq, cwd, nested, filed }: LiveTailProps) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  const pinned = useRef(true);
  const head = headline(segs, cwd);
  const more = segs.length - 1;
  // "background" lives on the row that names the running call, as a sibling of
  // the row button (a button may not nest in a button).
  const controls = useRunControls();
  const bg = controls && head.running && head.toolId && head.toolId === controls.toolUseId ? controls : null;
  useLayoutEffect(() => {
    const el = box.current;
    if (open && el && pinned.current) el.scrollTop = el.scrollHeight;
  });
  useEffect(() => {
    if (open) pinned.current = true;
  }, [open]);
  return (
    <div className={"live-tail" + (open ? " is-open" : "")}>
      <button
        type="button"
        className={"live-tail-row" + (head.running ? " is-running" : "")}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <RowIcon kind={head.icon} />
        <span className="row-label">{head.text}</span>
        {more > 0 ? <span className="row-meta live-tail-count">+{more}</span> : null}
        <ChevronRight className="row-chev size-3" aria-hidden="true" />
      </button>
      {bg ? (
        <button type="button" className="stop background live-tail-bg" title={bg.title} onClick={bg.onBackground}>
          background
        </button>
      ) : null}
      {open ? (
        <div
          ref={box}
          className="live-tail-list"
          onScroll={(e) => {
            const el = e.currentTarget;
            pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM;
          }}
        >
          {segs.map((seg, n) => {
            const key = cardKey(seq, seg, start + n);
            const node =
              seg.kind === "tool" ? (
                <ToolChip key={key} seg={seg} cardKey={key} cwd={cwd} {...(nested ? { nested } : {})} />
              ) : seg.kind === "thinking" ? (
                <ThinkingView key={key} cardKey={key} text={seg.text} />
              ) : (
                <NoticeView key={key} seg={seg as NoticeSegment} />
              );
            const f = filed?.get(n);
            return f ? (
              <div key={key + ":f"}>
                {node}
                {f}
              </div>
            ) : (
              node
            );
          })}
        </div>
      ) : (
        // A card answered under a member stays on screen while the list is shut.
        [...(filed?.entries() ?? [])].map(([n, f]) => <div key={"f" + n}>{f}</div>)
      )}
    </div>
  );
});

export default LiveTail;
