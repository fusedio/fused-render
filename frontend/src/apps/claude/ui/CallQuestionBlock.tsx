// A CALL'S QUESTION BLOCK (SPEC §58 BT-27/BT-34, D1793): who asked and the
// question, in full, with the call's mic glyph and the accent rule that sets
// it apart from the ordinary pills; under it the possible answers as chips of
// their own look — an instant ANSWER (copied on click; "Say more" asks the
// chat) and lookup PROMPTS (each run at once by a read-only breakout, its
// words streaming in below). Skeleton chips hold the row while the small
// model thinks, so nothing jumps when they land. A new question, an instant
// answer or a looked-up answer landing plays a short accent highlight
// (none under reduced motion). The same block is the panel's (above the
// pills) and the card's over the page (CallCards): one object, one look.
import { useEffect, useRef, useState } from "react";
import { Check, Copy, Loader2, MessageSquarePlus, MessageSquareText, Mic, Search, X } from "lucide-react";
import { mutateJson } from "@platform/lib/api";
import { copyToClipboard } from "@platform/lib/clipboard";
import {
  anyUnseen,
  answerLines,
  askedLine,
  blockView,
  chipMark,
  dismissKey,
  earlierLabel,
  flashKey,
  handoffPrompt,
  LOOKING,
  sayMorePrompt,
  stateLine,
  type CallChip,
  type CallQuestion,
} from "./call-questions-lib";

/** Keys this document has shown open (the handle's dot, the highlight once). */
const VIEWED = new Set<string>();

export function markViewed(q: CallQuestion): void {
  VIEWED.add(flashKey(q));
}

export function viewedKeys(): ReadonlySet<string> {
  return VIEWED;
}

/** What a block's buttons do; the panel and the page each give theirs. */
export interface CallQuestionActions {
  /** Hand a message to the tab's chat (Open in chat, Say more, a lookup the
   *  server sent back because runs are off). */
  handoff(prompt: string): void;
  dismiss(q: CallQuestion): void;
  /** The chat is replying or blocked: what goes to it waits. */
  chatBusy: boolean;
}

/** The server side of a block's buttons (one place for both surfaces). */
export function runChip(q: CallQuestion, i: number, handoff: (prompt: string) => void): void {
  void mutateJson<{ ok?: boolean; handoff?: boolean; prompt?: string }>("POST", "/api/browser/call-questions/run", { id: q.id, chip: i })
    .then((r) => {
      if (r && r.handoff && typeof r.prompt === "string") handoff(r.prompt);
    })
    .catch(() => undefined);
}

export function dismissQuestion(id: string): void {
  void mutateJson("POST", "/api/browser/call-questions/dismiss", { id }).catch(() => undefined);
}

const BUSY_HINT = "Available when Claude finishes replying";

export function CallQuestionBlock({ q, actions, variant }: { q: CallQuestion; actions: CallQuestionActions; variant: "panel" | "page" }) {
  const [copied, setCopied] = useState("");
  const copyTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const key = flashKey(q);

  const copy = (what: string, text: string) => {
    void copyToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(what);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(""), 1500);
    });
  };
  const looking = LOOKING.has(q.state);
  const lines = q.state === "answered" || (looking && q.answer) ? answerLines(q.answer) : [];
  const line = stateLine(q);
  const chatBtn = (label: string, prompt: string) => (
    <button
      type="button"
      className="cq-btn"
      disabled={actions.chatBusy}
      {...(actions.chatBusy ? { "data-hint": BUSY_HINT } : {})}
      onClick={() => actions.handoff(prompt)}
    >
      <MessageSquareText size={12} aria-hidden="true" />
      {label}
    </button>
  );
  return (
    <article className={`cq-block is-${q.state} is-${variant}`} aria-label={`${askedLine(q)}: ${q.question}`}>
      <Flash key={key} k={key} />
      <header className="cq-head">
        <span className="cq-glyph" aria-hidden="true">
          <Mic size={12} strokeWidth={2.2} />
        </span>
        <span className="cq-who">{askedLine(q)}:</span>
        <button type="button" className="cq-x" aria-label="Dismiss" data-hint="Dismiss" onClick={() => actions.dismiss(q)}>
          <X size={12} strokeWidth={2} aria-hidden="true" />
        </button>
      </header>
      <p className="cq-q" data-hint={q.question}>
        {q.question}
      </p>
      <div className="cq-chips" role="group" aria-label="Possible answers">
        {q.state === "pending" ? (
          <>
            <span className="cq-chip is-skel" aria-hidden="true" />
            <span className="cq-chip is-skel is-short" aria-hidden="true" />
            <span className="cq-sr">Finding possible answers…</span>
          </>
        ) : (
          q.chips.map((c, i) => <Chip key={c.kind + c.label} q={q} c={c} i={i} copied={copied} copy={copy} actions={actions} />)
        )}
      </div>
      {lines.length ? (
        <div className={"cq-answer" + (looking ? " is-streaming" : "")}>
          {lines.map((l, i) => (
            <p key={i}>{l}</p>
          ))}
        </div>
      ) : null}
      {line ? (
        <p className={"cq-state" + (looking ? " is-busy" : "")}>
          {looking ? <span className="cq-dot" aria-hidden="true" /> : null}
          {line}
        </p>
      ) : null}
      {q.state === "answered" || q.state === "slow" || q.state === "gaveup" ? (
        <footer className="cq-actions">
          {q.state === "answered" ? (
            <button type="button" className="cq-btn" onClick={() => copy("answer", q.answer)}>
              {copied === "answer" ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
              {copied === "answer" ? "Copied" : "Copy"}
            </button>
          ) : null}
          {chatBtn("Open in chat", handoffPrompt(q))}
        </footer>
      ) : null}
    </article>
  );
}

/** The arrival highlight: plays once for a key this document has not shown. */
function Flash({ k }: { k: string }) {
  const [on] = useState(() => !VIEWED.has(k));
  useEffect(() => {
    VIEWED.add(k);
  }, [k]);
  return <span className={"cq-flash" + (on ? " is-on" : "")} aria-hidden="true" />;
}

function Chip({
  q,
  c,
  i,
  copied,
  copy,
  actions,
}: {
  q: CallQuestion;
  c: CallChip;
  i: number;
  copied: string;
  copy(what: string, text: string): void;
  actions: CallQuestionActions;
}) {
  if (c.kind === "answer") {
    const done = copied === `chip${i}`;
    return (
      <span className="cq-chip-pair">
        <button type="button" className="cq-chip is-answer" data-hint={done ? "Copied" : `${c.text || c.label} · Click to copy`} onClick={() => copy(`chip${i}`, c.text || c.label)}>
          {done ? <Check size={12} strokeWidth={2.4} aria-hidden="true" /> : <Copy size={12} strokeWidth={2} aria-hidden="true" />}
          {/* The label and "Copied" share one cell: the chip keeps its width. */}
          <span className="cq-chip-label cq-swap">
            <span className={done ? "is-off" : undefined}>{c.label}</span>
            <span className={done ? undefined : "is-off"} aria-hidden={!done}>
              Copied
            </span>
          </span>
        </button>
        <button
          type="button"
          className="cq-chip-more"
          aria-label="Say more"
          data-hint={actions.chatBusy ? BUSY_HINT : "Say more (in the chat)"}
          disabled={actions.chatBusy}
          onClick={() => actions.handoff(sayMorePrompt(q, c))}
        >
          <MessageSquarePlus size={12} strokeWidth={2} aria-hidden="true" />
        </button>
      </span>
    );
  }
  const mark = chipMark(q, i);
  const busy = LOOKING.has(q.state);
  return (
    <button
      type="button"
      className={"cq-chip is-prompt" + (mark ? ` is-${mark}` : "")}
      data-hint={mark === "done" ? "Answered" : busy ? "Looking…" : "Look it up now"}
      disabled={busy}
      onClick={() => runChip(q, i, actions.handoff)}
    >
      {mark === "running" ? (
        <Loader2 size={12} strokeWidth={2.2} className="cq-spin" aria-hidden="true" />
      ) : mark === "done" ? (
        <Check size={12} strokeWidth={2.4} aria-hidden="true" />
      ) : (
        <Search size={12} strokeWidth={2.2} aria-hidden="true" />
      )}
      <span className="cq-chip-label">{c.label}</span>
    </button>
  );
}

/** The panel's block: the newest question open, the earlier ones folded into
 *  one line that opens them (an accent dot while one holds something not
 *  seen yet). Nothing at all with no question. */
export function CallQuestions({ questions, actions }: { questions: CallQuestion[]; actions: Omit<CallQuestionActions, "dismiss"> }) {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [open, setOpen] = useState(false);
  const { current, earlier } = blockView(questions, dismissed);
  const unseen = !open && anyUnseen(earlier, VIEWED);
  // Fewer than two: nothing to open.
  useEffect(() => {
    if (!earlier.length) setOpen(false);
  }, [earlier.length]);
  if (!current) return null;
  const full: CallQuestionActions = {
    ...actions,
    dismiss: (q) => {
      setDismissed((d) => new Set(d).add(dismissKey(q)));
      dismissQuestion(q.id);
    },
  };
  return (
    <section className="cq-panel" aria-label="Questions from the call" aria-live="polite">
      <CallQuestionBlock key={current.id} q={current} actions={full} variant="panel" />
      {earlier.length ? (
        <button type="button" className="cq-earlier" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {unseen ? <span className="cq-unseen" aria-label="New" /> : null}
          {open ? "Hide earlier questions" : earlierLabel(earlier.length)}
        </button>
      ) : null}
      {open ? earlier.map((q) => <CallQuestionBlock key={q.id} q={q} actions={full} variant="panel" />) : null}
    </section>
  );
}
