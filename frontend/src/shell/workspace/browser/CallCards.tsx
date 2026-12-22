// THE QUESTION CARDS OVER A BROWSER TAB'S PAGE (SPEC §58 BT-34, D1791). While
// the tab listens, a question someone asks on the call that the person's own
// files could answer shows at once as a small card at the top-right of the
// page — "Sina asked" and the question — and the chat's answer fills it when
// it comes, with Copy, Open in chat and Dismiss. "Nothing in your files on
// this" fades. At most two open (one on a short slot), the oldest folds into
// the small handle; an answer folds after 40 s unless the pointer is on the
// stack. Never over the page's own full screen; nothing takes the keyboard.
// The panel open or closed alike: the chat shows the turn itself, the card
// stays over the page.
//
// THE WEB PAGE IS A NATIVE LAYER OVER THIS DOCUMENT: like the pill stack
// (PagePills), the cards are a child of <body> (a portal), outside the slot,
// so the host's occlusion walk cuts a hole for each and the press lands here.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, MessageSquare, MessageSquareText, X } from "lucide-react";
import type { CallCard } from "@platform/lib/browser-native";
import { copyToClipboard } from "@platform/lib/clipboard";
import { answerLines, askedLine, cardsAnchor, cardsView, IN_FLIGHT, noteSeen, stateLine, type SeenAt } from "./call-cards-lib";

export function CallCards({
  cards,
  slotRef,
  hidden,
  listening,
  onOpenChat,
}: {
  cards: CallCard[];
  slotRef: RefObject<HTMLElement | null>;
  /** The page is in its own full screen (or the tab is gone): nothing drawn. */
  hidden: boolean;
  /** The tab still listens: the folded cards' handle stays (after the call
   *  it goes once the last card folded; the chat keeps every answer). */
  listening: boolean;
  onOpenChat(chat: string): void;
}) {
  const [seen, setSeen] = useState<SeenAt>(() => new Map());
  const [now, setNow] = useState(() => Date.now());
  const [hovered, setHovered] = useState(false);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [copied, setCopied] = useState("");
  const [anchor, setAnchor] = useState<{ top: number; right: number; width: number; height: number } | null>(null);
  const leaveTimer = useRef(0);

  useEffect(() => {
    const t = Date.now();
    setSeen((s) => noteSeen(s, cards, t));
    setNow(t);
  }, [cards]);
  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);

  const any = cards.length > 0;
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

  const full = cardsView(cards, { now, seen, hovered, dismissed, slotHeight: anchor?.height ?? 0 });
  const view = listening || hovered ? full : { ...full, folded: 0 };
  // The next fold or fade re-renders on time (no ticking while nothing is due).
  useEffect(() => {
    if (view.nextAt === null) return;
    const t = window.setTimeout(() => setNow(Date.now()), Math.max(50, view.nextAt - Date.now() + 20));
    return () => window.clearTimeout(t);
  }, [view.nextAt]);

  // A stack going away under the pointer gets no pointerleave.
  const shown = !hidden && !!anchor && (view.open.length > 0 || view.folded > 0);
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
  const copy = (c: CallCard) => {
    void copyToClipboard(c.answer).then((ok) => {
      if (!ok) return;
      setCopied(c.id);
      window.setTimeout(() => setCopied((x) => (x === c.id ? "" : x)), 1500);
    });
  };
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
      {view.open.map((c) => {
        const lines = c.state === "answered" ? answerLines(c.answer) : [];
        const busy = IN_FLIGHT.has(c.state);
        return (
          <article key={c.id} className={"call-card is-" + c.state}>
            <header className="call-card-head">
              <span className="call-card-who">{askedLine(c)}</span>
              <button type="button" className="call-card-x" aria-label="Dismiss" data-hint="Dismiss" onClick={() => setDismissed((d) => new Set(d).add(c.id))}>
                <X size={12} strokeWidth={2} aria-hidden="true" />
              </button>
            </header>
            <p className="call-card-q">{c.question}</p>
            {lines.length ? (
              <div className="call-card-a">
                {lines.map((l, i) => (
                  <p key={i}>{l}</p>
                ))}
              </div>
            ) : (
              <p className={"call-card-state" + (busy ? " is-busy" : "")}>
                {busy ? <span className="call-card-dot" aria-hidden="true" /> : null}
                {stateLine(c)}
              </p>
            )}
            {c.state === "answered" || (c.chat && (busy || c.state === "failed")) ? (
              <footer className="call-card-actions">
                {c.state === "answered" ? (
                  <button type="button" className="call-card-btn" onClick={() => copy(c)}>
                    {copied === c.id ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                    {copied === c.id ? "Copied" : "Copy"}
                  </button>
                ) : null}
                {c.chat ? (
                  <button type="button" className="call-card-btn" onClick={() => onOpenChat(c.chat)}>
                    <MessageSquareText size={12} aria-hidden="true" />
                    Open in chat
                  </button>
                ) : null}
              </footer>
            ) : null}
          </article>
        );
      })}
      {view.folded > 0 ? (
        <button type="button" className="call-cards-handle" aria-label={view.folded === 1 ? "Show 1 earlier question" : `Show ${view.folded} earlier questions`} onClick={enter}>
          <MessageSquare size={12} strokeWidth={2} aria-hidden="true" />
          <span>{view.folded === 1 ? "1 earlier" : `${view.folded} earlier`}</span>
        </button>
      ) : null}
    </div>
  );
  return createPortal(stack, document.body);
}
