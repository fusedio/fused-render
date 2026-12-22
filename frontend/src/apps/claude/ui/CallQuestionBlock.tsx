// A CALL'S QUESTION BLOCK (SPEC §58 BT-27/BT-34, D1793): who asked and the
// question, with the call's mic glyph and the accent rule that sets it apart
// from the ordinary pills, and the ANSWER, written by itself: the best way to
// answer runs at once in the question's own read-only breakout and its words
// stream into a scrollable area (the short answer first, the source after).
// Under it: Copy, Add to chat (the one way an answer enters the chat), Expand
// / Shorter / Ask more (the same breakout, resumed), Retry, and "do this
// instead" — the next ways to answer THIS question. Several answers to one
// question switch inside the answer area (‹ 1/2 ›); several questions page
// with the header's ‹ 2/3 › — one question on view, each keeping its own
// answers. A new question while the person reads another never takes the
// view: a dot on › (and a flash on the counter) says it is there. A new
// question or a landed answer plays a short accent highlight (none under
// reduced motion). The same block is the panel's (above the pills) and the
// card's over the page (CallCards): one object, one look.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronLeft, ChevronRight, Copy, CornerDownLeft, Loader2, MessageSquarePlus, Mic, MoreHorizontal, RotateCcw, Search, X } from "lucide-react";
import { mutateJson } from "@platform/lib/api";
import { copyToClipboard } from "@platform/lib/clipboard";
import {
  addToChatMessage,
  answerLine,
  askedLine,
  dismissKey,
  flashKey,
  insteadOptions,
  liveQuestions,
  PAGER0,
  pagerOnList,
  pagerStep,
  pagerView,
  RUNNING,
  shownAnswer,
  type CallQuestion,
  type Pager,
} from "./call-questions-lib";

/** Keys this document has shown (the pager's dots, the highlight once). */
const VIEWED = new Set<string>();

export function viewedKeys(): ReadonlySet<string> {
  return VIEWED;
}

type Op = "run" | "retry" | "expand" | "shorter" | "ask" | "dismiss" | "added";

/** One of the block's buttons, on the server (the question's breakout). A
 *  lookup the server sends back (runs off, the hourly cap) goes to the chat. */
export function act(q: CallQuestion, op: Op, handoff: (prompt: string) => void, extra?: { approach?: number; text?: string }): void {
  void mutateJson<{ ok?: boolean; handoff?: boolean; prompt?: string }>("POST", "/api/browser/call-questions/act", { id: q.id, op, ...(extra ?? {}) })
    .then((r) => {
      if (r && r.handoff && typeof r.prompt === "string") handoff(r.prompt);
    })
    .catch(() => undefined);
}

const BUSY_HINT = "Available when Claude finishes replying";

/** The arrival highlight: plays once for a key this document has not shown. */
function Flash({ k }: { k: string }) {
  const [on] = useState(() => !VIEWED.has(k));
  useEffect(() => {
    VIEWED.add(k);
  }, [k]);
  return <span className={"cq-flash" + (on ? " is-on" : "")} aria-hidden="true" />;
}

/** The call's questions, one on view, paged. Nothing with no question. */
export function CallQuestions({
  questions,
  variant,
  chatBusy,
  handoff,
}: {
  questions: CallQuestion[];
  variant: "panel" | "page";
  /** The chat is replying or blocked: what goes to it waits. */
  chatBusy: boolean;
  /** Hand a message to the tab's chat (Add to chat; a lookup the server
   *  sends back). */
  handoff(prompt: string): void;
}) {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [pager, setPager] = useState<Pager>(PAGER0);
  const held = useRef(false);
  const live = liveQuestions(questions, dismissed);
  // A new array each poll is the same list: the pager moves on its key.
  const liveRef = useRef(live);
  liveRef.current = live;
  const liveKey = live.map(dismissKey).join(",");
  useEffect(() => {
    setPager((p) => {
      const n = pagerOnList(p, liveRef.current, held.current);
      return n.view === p.view && n.follow === p.follow ? p : n;
    });
  }, [liveKey]);
  const view = pagerView(pager, live, VIEWED);
  if (!view.q) return null;
  const q = view.q;
  const step = (by: number) => setPager((p) => pagerStep({ ...p, view: p.view ?? q.id }, live, by));
  const onKey = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (e.key === "ArrowLeft" && view.index > 0) {
      e.preventDefault();
      step(-1);
    } else if (e.key === "ArrowRight" && view.index < view.total - 1) {
      e.preventDefault();
      step(1);
    }
  };
  const newest = live[live.length - 1];
  return (
    <section
      className={`cq-panel is-${variant}`}
      aria-label="Questions from the call"
      aria-live="polite"
      onPointerEnter={() => (held.current = true)}
      onPointerLeave={() => (held.current = false)}
      onFocus={() => (held.current = true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) held.current = false;
      }}
      onKeyDown={onKey}
    >
      <Block
        key={q.id}
        q={q}
        variant={variant}
        chatBusy={chatBusy}
        handoff={handoff}
        pager={
          view.total > 1 ? (
            <span className="cq-pager">
              <button type="button" className="cq-chev" aria-label="Previous question" data-hint="Previous question" disabled={view.index === 0} onClick={() => step(-1)}>
                <ChevronLeft size={13} strokeWidth={2.2} aria-hidden="true" />
                {view.olderUnseen ? <span className="cq-unseen" aria-hidden="true" /> : null}
              </button>
              <span className="cq-count" aria-label={`Question ${view.index + 1} of ${view.total}`}>
                {view.newerUnseen && newest ? <CountFlash k={flashKey(newest)} /> : null}
                {view.index + 1}/{view.total}
              </span>
              <button
                type="button"
                className="cq-chev"
                aria-label={view.newerUnseen ? "Next question (new)" : "Next question"}
                data-hint="Next question"
                disabled={view.index === view.total - 1}
                onClick={() => step(1)}
              >
                <ChevronRight size={13} strokeWidth={2.2} aria-hidden="true" />
                {view.newerUnseen ? <span className="cq-unseen" aria-hidden="true" /> : null}
              </button>
            </span>
          ) : null
        }
        onDismiss={() => {
          setDismissed((d) => new Set(d).add(dismissKey(q)));
          setPager(PAGER0);
          act(q, "dismiss", handoff);
        }}
      />
    </section>
  );
}

/** The counter's flash for a question that arrived while another is read. */
const COUNTED = new Set<string>();
function CountFlash({ k }: { k: string }) {
  const [on] = useState(() => !COUNTED.has(k));
  useEffect(() => {
    COUNTED.add(k);
  }, [k]);
  return <span key={k} className={"cq-flash cq-count-flash" + (on ? " is-on" : "")} aria-hidden="true" />;
}

function Block({
  q,
  variant,
  chatBusy,
  handoff,
  pager,
  onDismiss,
}: {
  q: CallQuestion;
  variant: "panel" | "page";
  chatBusy: boolean;
  handoff(prompt: string): void;
  pager: ReactNode;
  onDismiss(): void;
}) {
  const [picked, setPicked] = useState<{ i: number; n: number } | null>(null);
  const [copied, setCopied] = useState(false);
  const [more, setMore] = useState(false);
  const [ask, setAsk] = useState("");
  const copyTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  // A new answer arriving shows; a pick holds only while the list is as it was.
  const { answer, index } = shownAnswer(q, picked && picked.n === q.answers.length ? picked.i : undefined);
  const running = !!answer && RUNNING.has(answer.state);
  const text = answer?.text.trim() ?? "";
  const instead = insteadOptions(q);
  const done = answer?.state === "answered";
  const failed = answer && (answer.state === "none" || answer.state === "gaveup" || answer.state === "stopped");
  const copy = () => {
    void copyToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
    });
  };
  const sendAsk = () => {
    const t = ask.trim();
    if (!t) return;
    setAsk("");
    act(q, "ask", handoff, { text: t });
  };
  const chatHint = chatBusy ? { "data-hint": BUSY_HINT } : {};
  return (
    <article className={`cq-block is-${variant}` + (q.added ? " is-added" : "")} aria-label={`${askedLine(q)}: ${q.question}`}>
      <Flash key={flashKey(q)} k={flashKey(q)} />
      <header className="cq-head">
        <span className="cq-glyph" aria-hidden="true">
          <Mic size={12} strokeWidth={2.2} />
        </span>
        <span className="cq-who">{askedLine(q)}:</span>
        {pager}
        <button type="button" className="cq-x" aria-label="Dismiss" data-hint="Dismiss" onClick={onDismiss}>
          <X size={12} strokeWidth={2} aria-hidden="true" />
        </button>
      </header>
      <p className="cq-q" data-hint={q.question}>
        {q.question}
      </p>
      {q.added ? (
        <p className="cq-line">
          <Check size={12} strokeWidth={2.4} aria-hidden="true" /> Added to chat
        </p>
      ) : (
        <>
          <div className={"cq-answer" + (running ? " is-running" : "") + (answer ? ` is-${answer.state}` : "")}>
            <div className="cq-answer-head">
              {running ? <Loader2 size={11} strokeWidth={2.4} className="cq-spin" aria-hidden="true" /> : null}
              <span className="cq-line-text">
                {answer
                  ? answerLine(answer)
                  : q.state === "pending"
                    ? "Reading the question…"
                    : q.forPerson
                      ? "Not looked up yet"
                      : "Not a question for you"}
              </span>
              {q.answers.length > 1 ? (
                <span className="cq-apager">
                  <button type="button" className="cq-chev is-small" aria-label="Previous answer" data-hint="Previous answer" disabled={index === 0} onClick={() => setPicked({ i: index - 1, n: q.answers.length })}>
                    <ChevronLeft size={11} strokeWidth={2.4} aria-hidden="true" />
                  </button>
                  <span className="cq-acount">
                    {index + 1}/{q.answers.length}
                  </span>
                  <button
                    type="button"
                    className="cq-chev is-small"
                    aria-label="Next answer"
                    data-hint="Next answer"
                    disabled={index === q.answers.length - 1}
                    onClick={() => setPicked({ i: index + 1, n: q.answers.length })}
                  >
                    <ChevronRight size={11} strokeWidth={2.4} aria-hidden="true" />
                  </button>
                </span>
              ) : null}
            </div>
            {text ? (
              <div className="cq-answer-body" tabIndex={0} aria-label="Answer">
                {text.split("\n").map((l, i) => (l.trim() ? <p key={i}>{l}</p> : null))}
              </div>
            ) : running || q.state === "pending" ? (
              <div className="cq-answer-body is-skel" aria-hidden="true">
                <span className="cq-skel" />
                <span className="cq-skel is-short" />
              </div>
            ) : null}
          </div>
          <div className="cq-actions">
            {done && text ? (
              <button type="button" className="cq-btn" onClick={copy}>
                {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                {copied ? "Copied" : "Copy"}
              </button>
            ) : null}
            <button
              type="button"
              className="cq-btn"
              disabled={chatBusy}
              {...chatHint}
              onClick={() => {
                handoff(addToChatMessage(q, done ? answer : null));
                act(q, "added", handoff);
              }}
            >
              <MessageSquarePlus size={12} aria-hidden="true" />
              Add to chat
            </button>
            {failed ? (
              <button type="button" className="cq-btn" onClick={() => act(q, "retry", handoff)}>
                <RotateCcw size={12} aria-hidden="true" />
                Retry
              </button>
            ) : null}
            {answer?.state === "capped" || (!answer && q.state === "ready" && q.approaches.length) ? (
              <button type="button" className="cq-btn is-accent" onClick={() => act(q, "run", handoff, { approach: 0 })}>
                <Search size={12} aria-hidden="true" />
                Tap to look this up
              </button>
            ) : null}
            {done ? (
              <>
                <button type="button" className="cq-btn is-text cq-wide-only" disabled={running} onClick={() => act(q, "expand", handoff)}>
                  Expand
                </button>
                <button type="button" className="cq-btn is-text cq-wide-only" disabled={running} onClick={() => act(q, "shorter", handoff)}>
                  Shorter
                </button>
                <button type="button" className="cq-btn is-text cq-narrow-only" aria-expanded={more} aria-label="More" onClick={() => setMore((m) => !m)}>
                  <MoreHorizontal size={13} aria-hidden="true" />
                </button>
              </>
            ) : null}
          </div>
          {more && done ? (
            <div className="cq-actions cq-more cq-narrow-only">
              <button type="button" className="cq-btn is-text" onClick={() => act(q, "expand", handoff)}>
                Expand
              </button>
              <button type="button" className="cq-btn is-text" onClick={() => act(q, "shorter", handoff)}>
                Shorter
              </button>
            </div>
          ) : null}
          {instead.length ? (
            <div className="cq-instead" role="group" aria-label="Do this instead">
              {instead.map((o) => (
                <button key={o.index} type="button" className="cq-chip" onClick={() => act(q, "run", handoff, { approach: o.index })}>
                  <Search size={11} strokeWidth={2.2} aria-hidden="true" />
                  <span className="cq-chip-label">{o.label}</span>
                </button>
              ))}
            </div>
          ) : null}
          {q.answers.length ? (
            <label className="cq-ask">
              <input
                type="text"
                value={ask}
                maxLength={300}
                placeholder="Ask more…"
                aria-label="Ask more about this question"
                onChange={(e) => setAsk(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    sendAsk();
                  }
                }}
              />
              {ask.trim() ? (
                <button type="button" className="cq-ask-send" aria-label="Ask" onClick={sendAsk}>
                  <CornerDownLeft size={12} aria-hidden="true" />
                </button>
              ) : null}
            </label>
          ) : null}
        </>
      )}
    </article>
  );
}
