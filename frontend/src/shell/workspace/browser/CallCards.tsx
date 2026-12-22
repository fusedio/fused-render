// THE QUESTION CARDS OVER A BROWSER TAB'S PAGE (SPEC §58 BT-34, D1791,
// D1793). While the tab listens and the panel is closed, a question someone
// asks on the call shows at once as a card at the top-right of the page: the
// same question block as the panel's (`CallQuestionBlock`) — "Sina asked:",
// the question, the possible answers as chips, the looked-up answer with
// Copy and Open in chat, × — so the two places always say the same thing.
// A new question or an answer landing plays the block's accent highlight. At
// most two open (one on a short slot); the oldest folds into the handle,
// which wears an accent dot while a folded one holds something not seen yet;
// an answer folds after 40 s unless the pointer is on the stack. Never over
// the page's own full screen or with the panel open; nothing takes the
// keyboard.
//
// THE WEB PAGE IS A NATIVE LAYER OVER THIS DOCUMENT: like the pill stack
// (PagePills), the cards are a child of <body> (a portal), outside the slot,
// so the host's occlusion walk cuts a hole for each and the press lands here.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { MessageSquare } from "lucide-react";
import { CallQuestionBlock, dismissQuestion, viewedKeys, type CallQuestionActions } from "@apps/claude/ui/CallQuestionBlock";
import { anyUnseen, dismissKey, freshKeys, type CallQuestion } from "@apps/claude/ui/call-questions-lib";
import { workspaceHost } from "@platform/lib/workspace-bridge";
import { cardsAnchor, cardsView, noteSeen, type SeenAt } from "./call-cards-lib";

/** A question arriving or answered in this tab marks it in the strip while
 *  another tab is on screen (the host clears it when the tab is shown). */
export function useCallAttention(questions: readonly CallQuestion[]): void {
  const told = useRef<Set<string>>(new Set());
  useEffect(() => {
    const fresh = freshKeys(questions, told.current);
    if (!fresh.length) return;
    for (const k of fresh) told.current.add(k);
    workspaceHost()?.tabAttention?.(window);
  }, [questions]);
}

export function CallCards({
  questions,
  slotRef,
  hidden,
  onHandoff,
}: {
  questions: CallQuestion[];
  slotRef: RefObject<HTMLElement | null>;
  /** The page is in its own full screen, the panel is open (its block is the
   *  one place then), or the tab is gone: nothing drawn. */
  hidden: boolean;
  /** Hand a message to the tab's chat: the panel opens on it and sends it. */
  onHandoff(prompt: string): void;
}) {
  const [seen, setSeen] = useState<SeenAt>(() => new Map());
  const [now, setNow] = useState(() => Date.now());
  const [hovered, setHovered] = useState(false);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [anchor, setAnchor] = useState<{ top: number; right: number; width: number; height: number } | null>(null);
  const leaveTimer = useRef(0);

  useEffect(() => {
    const t = Date.now();
    setSeen((s) => noteSeen(s, questions, t));
    setNow(t);
  }, [questions]);
  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);

  const any = questions.length > 0;
  useLayoutEffect(() => {
    const el = slotRef.current;
    if (!el || !any) return;
    const place = () => {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return setAnchor(null);
      const a = cardsAnchor(r, document.documentElement.clientWidth || window.innerWidth);
      const h = Math.round(r.height);
      setAnchor((was) => (was && was.top === a.top && was.right === a.right && was.width === a.width && was.height === h ? was : { ...a, height: h }));
    };
    place();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    ro?.observe(el);
    window.addEventListener("resize", place);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [slotRef, any]);

  const view = cardsView(questions, { now, seen, hovered, dismissed, slotHeight: anchor?.height ?? 0 });
  // The next fold or fade re-renders on time (no ticking while nothing is due).
  useEffect(() => {
    if (view.nextAt === null) return;
    const t = window.setTimeout(() => setNow(Date.now()), Math.max(50, view.nextAt - Date.now() + 20));
    return () => window.clearTimeout(t);
  }, [view.nextAt]);

  // A stack going away under the pointer gets no pointerleave.
  const shown = !hidden && !!anchor && (view.open.length > 0 || view.folded.length > 0);
  useEffect(() => {
    if (!shown) setHovered(false);
  }, [shown]);

  if (!shown || typeof document === "undefined" || !anchor) return null;
  const enter = () => {
    window.clearTimeout(leaveTimer.current);
    setHovered(true);
  };
  const leave = () => {
    window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => {
      setHovered(false);
      setNow(Date.now());
    }, 350);
  };
  const actions: CallQuestionActions = {
    chatBusy: false,
    handoff: onHandoff,
    dismiss: (q) => {
      setDismissed((d) => new Set(d).add(dismissKey(q)));
      dismissQuestion(q.id);
    },
  };
  const unseen = anyUnseen(view.folded, viewedKeys());
  const n = view.folded.length;
  const stack = (
    <div
      className="call-cards"
      style={{ top: anchor.top, right: anchor.right, width: anchor.width }}
      role="region"
      aria-label="Questions from the call"
      aria-live="polite"
      onPointerEnter={enter}
      onPointerLeave={leave}
      onFocus={enter}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) leave();
      }}
    >
      {view.open.map((q) => (
        <div key={q.id} className={"call-card is-" + q.state}>
          <CallQuestionBlock q={q} actions={actions} variant="page" />
        </div>
      ))}
      {n > 0 ? (
        <button
          type="button"
          className={"call-cards-handle" + (unseen ? " has-unseen" : "")}
          aria-label={(n === 1 ? "Show 1 earlier question" : `Show ${n} earlier questions`) + (unseen ? " (new)" : "")}
          onClick={enter}
        >
          {unseen ? <span className="cq-unseen" aria-hidden="true" /> : null}
          <MessageSquare size={12} strokeWidth={2} aria-hidden="true" />
          <span>{n === 1 ? "1 earlier" : `${n} earlier`}</span>
        </button>
      ) : null}
    </div>
  );
  return createPortal(stack, document.body);
}
