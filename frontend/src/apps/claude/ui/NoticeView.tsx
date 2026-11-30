import { ChevronRight, Inbox } from "lucide-react";
import { useState } from "react";

// A system chip: the harness woke the run because a background shell it had
// started finished or was stopped (agent.py's `notice` segment, D415, T:15622).
//
// It is the ONE line that accounts for a reply nobody asked for — without it the
// turn underneath reads as the agent answering a message that is not there — and
// it is deliberately not a bubble: the user did not say it.
//
// Plain text, never renderMd: the summary is a sentence the CLI wrote ABOUT a
// command the user ran, and markdown would let a stray backtick or underscore in
// a command line restyle the chip.
export function NoticeView({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const first = text.split("\n").find((l) => l.trim()) ?? "";
  const label = first.replace(/\s+/g, " ").trim();
  // The row clips to one line by CSS, so a notice is expandable whenever the
  // full text says more than the collapsed first line does.
  const more = text.replace(/\s+/g, " ").trim() !== label || label.length > 120;
  const icon = (
    <span className="row-ico" aria-hidden="true">
      <Inbox className="size-4" strokeWidth={2} />
    </span>
  );
  if (!more) {
    return (
      <div className="seg-notice">
        <div className="seg-notice-row">
          {icon}
          <span className="row-label">{label}</span>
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
