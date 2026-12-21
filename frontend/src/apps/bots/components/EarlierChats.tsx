// The chats a Clear folded away, above the live one (ExpertChat.tsx, and a folder's chat in ChatPane.tsx), as a cleared bot thread
// shows them (Thread.tsx ClearMark): a "Context cleared" rule with "Show earlier conversation", which opens them
// read-only. Re-key it when the folded list changes, so a Clear closes what was open.
import { Fragment, useState } from "react";
import { fetchHistory } from "@apps/claude/protocol/history";
import { fmtTime, fmtWhen } from "../lib/format";
import { errMsg, showBanner } from "../state/store";
import { MdDoc } from "./MdDoc";

type Line = { role: string; text: string };

export function EarlierChats({ home, folded }: { home: string; folded: { session_id: string; at: number }[] }) {
  const [open, setOpen] = useState(false);
  const [earlier, setEarlier] = useState<Record<string, Line[]> | null>(null);
  const toggle = () => {
    setOpen(!open);
    if (open || earlier) return;
    void Promise.all(folded.map((f) => fetchHistory(home, f.session_id))).then((rs) => setEarlier(Object.fromEntries(rs.map((r, i) => [
      folded[i].session_id,
      (r.turns || []).filter((t) => (t.role === "user" || t.role === "assistant") && t.text.trim()).map((t) => ({ role: t.role, text: t.text })),
    ]))), (e) => showBanner(errMsg(e)));
  };
  const marks = open ? folded : folded.slice(-1);
  if (!marks.length) return null;
  return (
    <div className="thread earlier">
      {/* Hide where Show was: on top, not under the conversation it opened. */}
      {open ? <div className="cleared"><button aria-expanded onClick={toggle}>Hide earlier conversation</button></div> : null}
      {marks.map((f) => (
        <Fragment key={f.session_id}>
          {open ? (earlier?.[f.session_id] || []).map((t, j) => t.role === "user"
            ? <div key={j} className="msg user">{t.text}</div>
            : <div key={j} className="msg done md"><MdDoc text={t.text} /></div>) : null}
          <div className="cleared" title={fmtWhen(f.at)}>
            <span className="lbl">Context cleared · {fmtTime(f.at)}</span>
            {open ? null : <button aria-expanded={false} onClick={toggle}>Show earlier conversation</button>}
          </div>
        </Fragment>
      ))}
    </div>
  );
}
