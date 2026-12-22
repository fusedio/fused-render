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
//
// TRUSTWORTHY ANSWERS (D1800): a quick take says so; a confidence chip (Solid
// / Likely / Needs more research / My guess, its why on the hint) and the
// sources it read sit with the answer; a running lookup says what it is doing
// in plain words; nothing found says where it looked. A TASK ("can you send
// me the deck?") is its own block: Do it in a chat, Remind me after the call.
// The question's breakout opens as a window (Open; Ask more… once it exists)
// — "not in your chat" until Add to chat.
//
// ASK ABOUT THE CALL (D1802): in the panel, while the tab listens, the card
// is the one place to type a question of one's own — "+ New question" in the
// block's head, or with no block yet one slim "Ask about this call…" row. It
// becomes a quiet "You asked:" block with the same breakout rules as a spoken
// one; the composer never asks for the call.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Bell, Check, ChevronLeft, ChevronRight, Copy, CornerDownLeft, ListTodo, Loader2, MessageCircleQuestion, MessageSquarePlus, Mic, MoreHorizontal, PanelTopOpen, Play, Plus, RotateCcw, Search, ThumbsDown, X } from "lucide-react";
import { mutateJson } from "@platform/lib/api";
import { canOpenCallBreakout, openCallBreakout } from "@platform/lib/call-breakouts";
import { copyToClipboard } from "@platform/lib/clipboard";
import { openFileInWorkspaceTab } from "@platform/lib/workspace-bridge";
import { paneSrcFor } from "../pane/paneUrl";
import {
  addToChatMessage,
  answerLine,
  askedLine,
  confWord,
  dismissKey,
  flashKey,
  insteadOptions,
  liveQuestions,
  PAGER0,
  pagerOnAsked,
  pagerOnList,
  pagerStep,
  pagerView,
  RUNNING,
  shownAnswer,
  sourceLabel,
  sourceTarget,
  taskLine,
  type AnswerSource,
  type CallAnswer,
  type CallQuestion,
  type Pager,
} from "./call-questions-lib";
import { useAgent } from "./agent-context";

/** Keys this document has shown (the pager's dots, the highlight once). */
const VIEWED = new Set<string>();

export function viewedKeys(): ReadonlySet<string> {
  return VIEWED;
}

type Op = "run" | "retry" | "expand" | "shorter" | "ask" | "dismiss" | "added" | "not_for_me" | "opened" | "remind" | "do_it";

/** One of the block's buttons, on the server (the question's breakout). A
 *  lookup the server sends back (runs off, the hourly cap) goes to the chat. */
export function act(q: CallQuestion, op: Op, handoff: (prompt: string) => void, extra?: { approach?: number; text?: string }): void {
  void mutateJson<{ ok?: boolean; handoff?: boolean; prompt?: string }>("POST", "/api/browser/call-questions/act", { id: q.id, op, ...(extra ?? {}) })
    .then((r) => {
      if (r && r.handoff && typeof r.prompt === "string") handoff(r.prompt);
    })
    .catch(() => undefined);
}

/** The arrival highlight: plays once for a key this document has not shown. */
function Flash({ k }: { k: string }) {
  const [on] = useState(() => !VIEWED.has(k));
  useEffect(() => {
    VIEWED.add(k);
  }, [k]);
  return <span className={"cq-flash" + (on ? " is-on" : "")} aria-hidden="true" />;
}

/** How long a typed question may take to come in before its draft goes. */
const ASK_WAIT_MS = 10_000;

/** A question the person is typing (`sent`: asked, its block not in yet). */
interface Draft {
  text: string;
  sent: boolean;
  id: string;
}

/** The call's questions, one on view, paged. Nothing with no question —
 *  unless `ask` is given (the panel, while the tab listens): then the
 *  "Ask about this call…" row. */
export function CallQuestions({
  questions,
  variant,
  chatBusy,
  handoff,
  ask,
}: {
  questions: CallQuestion[];
  variant: "panel" | "page";
  /** The chat is replying or blocked: what goes to it waits. */
  chatBusy: boolean;
  /** Hand a message to the tab's chat (Add to chat; a lookup the server
   *  sends back). */
  handoff(prompt: string): void;
  /** Ask a typed question as its own breakout: the new question's id, or ""
   *  when it was not taken (the caller says why). */
  ask?: (text: string) => Promise<string>;
}) {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [pager, setPager] = useState<Pager>(PAGER0);
  const [draft, setDraft] = useState<Draft | null>(null);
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
  // The typed question came in: its block takes the draft's place.
  const landed = draft?.id ? pagerOnAsked(live, draft.id) : null;
  const landedId = landed?.view ?? "";
  useEffect(() => {
    if (!landedId) return;
    const p = pagerOnAsked(liveRef.current, landedId);
    if (p) setPager(p);
    setDraft(null);
  }, [landedId]);
  // Never stuck on "Reading the question…" (the call ended, a lost poll).
  const waiting = !!draft?.sent;
  useEffect(() => {
    if (!waiting) return;
    const t = window.setTimeout(() => setDraft((d) => (d && d.sent ? null : d)), ASK_WAIT_MS);
    return () => window.clearTimeout(t);
  }, [waiting]);
  const send = (text: string) => {
    const t = text.trim();
    if (!t || !ask) return;
    setDraft({ text: t, sent: true, id: "" });
    void ask(t).then((id) =>
      setDraft((d) => (d && d.sent && d.text === t ? (id ? { ...d, id } : { text: t, sent: false, id: "" }) : d)),
    );
  };
  const view = pagerView(pager, live, VIEWED);
  const q = view.q;
  const step = (by: number) => setPager((p) => pagerStep({ ...p, view: p.view ?? q?.id ?? null }, live, by));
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
  if (!q && !ask) return null;
  const newest = live[live.length - 1];
  let body: ReactNode;
  if (draft && ask && (draft.sent || q)) {
    body = <DraftBlock key="draft" draft={draft} onSend={send} {...(q && !draft.sent ? { onCancel: () => setDraft(null) } : {})} />;
  } else if (q) {
    body = (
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
        newQuestion={
          ask ? (
            <button
              type="button"
              className="cq-btn is-text cq-new"
              aria-label="New question"
              data-hint="Ask your own question about the call (not in your chat)"
              onClick={() => setDraft({ text: "", sent: false, id: "" })}
            >
              <Plus size={12} strokeWidth={2.2} aria-hidden="true" />
              <span className="cq-wide-only">New question</span>
            </button>
          ) : null
        }
        onDismiss={() => {
          setDismissed((d) => new Set(d).add(dismissKey(q)));
          setPager(PAGER0);
          act(q, "dismiss", handoff);
        }}
        onNotForMe={() => {
          setDismissed((d) => new Set(d).add(dismissKey(q)));
          setPager(PAGER0);
          act(q, "not_for_me", handoff);
        }}
      />
    );
  } else {
    body = <AskRow key="row" initial={draft?.text ?? ""} onSend={send} />;
  }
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
      {body}
    </section>
  );
}

/** The one line a typed question goes in ("Ask about this call…", the
 *  "Ask more…" look): Enter asks, Escape lets go. */
function AskInput({
  initial,
  placeholder,
  label,
  autoFocus,
  onSend,
  onCancel,
  className,
  lead,
}: {
  initial: string;
  placeholder: string;
  label: string;
  autoFocus?: boolean;
  onSend(text: string): void;
  onCancel?: () => void;
  className: string;
  lead?: ReactNode;
}) {
  const [text, setText] = useState(initial);
  const send = () => {
    if (text.trim()) onSend(text);
  };
  return (
    <label className={className}>
      {lead}
      <input
        type="text"
        value={text}
        maxLength={300}
        placeholder={placeholder}
        aria-label={label}
        autoFocus={autoFocus}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            send();
          } else if (e.key === "Escape" && onCancel) {
            e.preventDefault();
            onCancel();
          }
        }}
      />
      {text.trim() ? (
        <button type="button" className="cq-ask-send" aria-label="Ask" onClick={send}>
          <CornerDownLeft size={12} aria-hidden="true" />
        </button>
      ) : null}
    </label>
  );
}

/** No question yet: one slim row under the live view. */
function AskRow({ initial, onSend }: { initial: string; onSend(text: string): void }) {
  return (
    <AskInput
      className="cq-ask is-call"
      initial={initial}
      placeholder="Ask about this call…"
      label="Ask about this call (its own breakout, not in your chat)"
      onSend={onSend}
      lead={<MessageCircleQuestion size={13} strokeWidth={2} className="cq-ask-lead" aria-hidden="true" />}
    />
  );
}

/** "+ New question": an empty quiet "You asked:" block, the input focused;
 *  once asked, the question waits there until its own block comes in. */
function DraftBlock({ draft, onSend, onCancel }: { draft: Draft; onSend(text: string): void; onCancel?: () => void }) {
  return (
    <article className="cq-block is-panel is-quiet is-draft" aria-label={draft.sent ? `You asked: ${draft.text}` : "New question"}>
      <header className="cq-head">
        <span className="cq-glyph" aria-hidden="true">
          <Mic size={12} strokeWidth={2.2} />
        </span>
        <span className="cq-who">You asked:</span>
        {onCancel ? (
          <button type="button" className="cq-x" aria-label="Cancel" data-hint="Cancel" onClick={onCancel}>
            <X size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        ) : null}
      </header>
      {draft.sent ? (
        <>
          <p className="cq-q" data-hint={draft.text}>
            {draft.text}
          </p>
          <div className="cq-answer is-running">
            <div className="cq-answer-head">
              <Loader2 size={11} strokeWidth={2.4} className="cq-spin" aria-hidden="true" />
              <span className="cq-line-text">Reading the question…</span>
            </div>
            <div className="cq-answer-body is-skel" aria-hidden="true">
              <span className="cq-skel" />
              <span className="cq-skel is-short" />
            </div>
          </div>
        </>
      ) : (
        <AskInput
          className="cq-ask"
          initial={draft.text}
          placeholder="Ask about this call…"
          label="Your question about the call (its own breakout, not in your chat)"
          autoFocus
          onSend={onSend}
          {...(onCancel ? { onCancel } : {})}
        />
      )}
    </article>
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

/** Open the question's breakout window (it already exists: the window resumes
 *  it); Add to chat there hands the answer to this chat. */
function openBreakoutOf(q: CallQuestion, answer: CallAnswer | null, handoff: (prompt: string) => void): void {
  if (!q.breakout) return;
  const done = answer && answer.state === "answered" ? answer : null;
  const src = done?.sources?.[0];
  openCallBreakout({
    items: [
      {
        session: q.breakout.session,
        file: q.breakout.file,
        question: q.question,
        who: q.quiet ? "You" : q.who,
        qid: q.id,
        ...(done?.text ? { answer: done.text } : {}),
        ...(src ? { source: sourceLabel(src) } : {}),
        ...(done?.conf ? { conf: done.conf } : {}),
      },
    ],
    handoff,
    onAdded: () => act(q, "added", handoff),
  });
  act(q, "opened", handoff);
}

/** One source of an answer: a file opens in the app, a link in a tab. */
function SourceLink({ s }: { s: AnswerSource }) {
  const to = sourceTarget(s);
  const label = sourceLabel(s);
  const hint = [s.read, s.date].filter(Boolean).join(" · ") || s.ref;
  if (to && "href" in to) {
    return (
      <a className="cq-src" href={to.href} target="_blank" rel="noopener noreferrer" data-hint={hint}>
        {label}
      </a>
    );
  }
  if (to && "path" in to) {
    const open = () => {
      if (!openFileInWorkspaceTab(to.path)) window.open(paneSrcFor({ mode: "_render", path: "" }, to.path), "_blank", "noopener");
    };
    return (
      <button type="button" className="cq-src" data-hint={hint} onClick={open}>
        {label}
      </button>
    );
  }
  return (
    <span className="cq-src is-plain" data-hint={hint}>
      {label}
    </span>
  );
}

/** The confidence chip: Solid (a check), Likely (muted), Needs more research
 *  (warning tone), My guess (muted italic); its why on the hint. */
function ConfChip({ a }: { a: CallAnswer }) {
  if (!a.conf) return null;
  return (
    <span className={`cq-conf is-${a.conf}`} {...(a.confWhy ? { "data-hint": a.confWhy } : {})}>
      {a.conf === "solid" ? <Check size={11} strokeWidth={2.6} aria-hidden="true" /> : null}
      {confWord(a.conf)}
    </span>
  );
}

function Block({
  q,
  variant,
  chatBusy,
  handoff,
  pager,
  newQuestion,
  onDismiss,
  onNotForMe,
}: {
  q: CallQuestion;
  variant: "panel" | "page";
  chatBusy: boolean;
  handoff(prompt: string): void;
  pager: ReactNode;
  /** The panel's "+ New question" (D1802), beside the pager. */
  newQuestion?: ReactNode;
  onDismiss(): void;
  onNotForMe(): void;
}) {
  const [picked, setPicked] = useState<{ i: number; n: number } | null>(null);
  const [copied, setCopied] = useState(false);
  const [more, setMore] = useState(false);
  const [ask, setAsk] = useState("");
  // Pressed here before the next poll says so.
  const [started, setStarted] = useState(false);
  const [remind, setRemind] = useState<boolean | null>(null);
  const copyTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  // A new answer arriving shows; a pick holds only while the list is as it was.
  const { label: agent } = useAgent();
  const { answer, index } = shownAnswer(q, picked && picked.n === q.answers.length ? picked.i : undefined);
  const running = !!answer && RUNNING.has(answer.state);
  const text = answer?.text.trim() ?? "";
  const instead = insteadOptions(q, answer);
  const done = answer?.state === "answered";
  const failed = answer && (answer.state === "none" || answer.state === "gaveup" || answer.state === "stopped");
  const isTask = q.kind === "task";
  const resolved = !!q.resolved;
  const reminded = remind ?? !!q.remind;
  const taskStarted = !!q.taskChat || started;
  // A window to open: the question's breakout exists and the shell draws it.
  const canOpen = !!q.breakout && canOpenCallBreakout();
  // The person's own question flashes only for a solid answer.
  const flash = !q.quiet || (done && answer?.conf === "solid");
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
  const open = () => openBreakoutOf(q, answer, handoff);
  const chatHint = chatBusy ? { "data-hint": `Available when ${agent} finishes replying` } : {};
  const steps = answer?.steps?.length ? answer.steps.join(" → ") : "";
  const sources = done ? (answer?.sources ?? []) : [];
  const cls =
    `cq-block is-${variant}` +
    (q.added ? " is-added" : "") +
    (q.quiet ? " is-quiet" : "") +
    (isTask ? " is-task" : "") +
    (resolved ? " is-resolved" : "");
  return (
    <article className={cls} aria-label={`${isTask ? "Task for you" : askedLine(q)}: ${q.question}`}>
      {flash ? <Flash key={flashKey(q)} k={flashKey(q)} /> : null}
      <header className="cq-head">
        <span className="cq-glyph" aria-hidden="true">
          {isTask ? <ListTodo size={12} strokeWidth={2.2} /> : <Mic size={12} strokeWidth={2.2} />}
        </span>
        <span className="cq-who">{isTask ? "Task for you" : `${askedLine(q)}:`}</span>
        {pager}
        {newQuestion}
        {canOpen ? (
          <button type="button" className="cq-btn is-text cq-open" aria-label="Open" data-hint="Open this question's breakout (not in your chat)" onClick={open}>
            <PanelTopOpen size={12} aria-hidden="true" />
            <span className="cq-wide-only">Open</span>
          </button>
        ) : null}
        {q.quiet ? null : (
          <button type="button" className="cq-x" aria-label="Not for me" data-hint="Not for me" onClick={onNotForMe}>
            <ThumbsDown size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        )}
        <button type="button" className="cq-x" aria-label="Dismiss" data-hint="Dismiss" onClick={onDismiss}>
          <X size={12} strokeWidth={2} aria-hidden="true" />
        </button>
      </header>
      <p className="cq-q" data-hint={isTask ? taskLine(q) : q.question}>
        {isTask ? taskLine(q) : q.question}
      </p>
      {q.ambiguous && !resolved ? <p className="cq-note">{q.ambiguous}</p> : null}
      {resolved ? (
        <p className="cq-line">
          <Check size={12} strokeWidth={2.4} aria-hidden="true" /> Resolved on the call
        </p>
      ) : q.added ? (
        <p className="cq-line">
          <Check size={12} strokeWidth={2.4} aria-hidden="true" /> Added to chat
        </p>
      ) : (
        <>
          <div className={"cq-answer" + (running ? " is-running" : "") + (answer ? ` is-${answer.state}` : "")}>
            <div className="cq-answer-head">
              {running ? <Loader2 size={11} strokeWidth={2.4} className="cq-spin" aria-hidden="true" /> : null}
              <span className="cq-line-text" {...(steps ? { "data-hint": steps } : {})}>
                {answer
                  ? answerLine(answer)
                  : q.state === "pending"
                    ? "Reading the question…"
                    : q.forPerson
                      ? "Not looked up yet"
                      : "Not a question for you"}
              </span>
              {answer && done ? <ConfChip a={answer} /> : null}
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
            {sources.length ? (
              <div className="cq-sources" aria-label="Sources">
                {sources.slice(0, 3).map((s, i) => (
                  <SourceLink key={`${s.kind}:${s.ref}:${i}`} s={s} />
                ))}
              </div>
            ) : null}
          </div>
          {isTask && taskStarted ? (
            <p className="cq-line">
              <Check size={12} strokeWidth={2.4} aria-hidden="true" /> Started in a chat
            </p>
          ) : null}
          <div className="cq-actions">
            {isTask && !taskStarted ? (
              <button
                type="button"
                className="cq-btn is-accent"
                onClick={() => {
                  setStarted(true);
                  act(q, "do_it", handoff);
                }}
              >
                <Play size={12} aria-hidden="true" />
                Do it in a chat
              </button>
            ) : null}
            {done && text && !isTask ? (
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
            {isTask ? (
              <button
                type="button"
                className="cq-btn"
                aria-pressed={reminded}
                onClick={() => {
                  setRemind(!reminded);
                  act(q, "remind", handoff);
                }}
              >
                {reminded ? <Check size={12} aria-hidden="true" /> : <Bell size={12} aria-hidden="true" />}
                {reminded ? "Reminder set" : "Remind me after the call"}
              </button>
            ) : null}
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
            {done && !isTask ? (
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
          {more && done && !isTask ? (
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
          {q.answers.length && canOpen ? (
            // The breakout exists: "Ask more…" continues it in its window.
            <button type="button" className="cq-ask is-door" onClick={open}>
              <span className="cq-ask-door">Ask more…</span>
              <PanelTopOpen size={12} aria-hidden="true" />
            </button>
          ) : q.answers.length ? (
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
