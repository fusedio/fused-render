// THE QUESTION CARD OVER A BROWSER TAB'S PAGE (SPEC §58 BT-34, D1791, D1793).
// While the tab listens and the panel is closed, the call's questions show in
// one card at the top-right of the page: the panel's own block
// (`CallQuestions`) — "Sina asked:", the question, the answer writing itself,
// Copy / Add to chat / Expand / Shorter / "do this instead", the ‹ 2/3 ›
// pager — so the two places always say the same thing. It stays until the
// person dismisses the question, adds it to the chat, or the call ends: no
// timer folds or fades it. Never over the page's own full screen or with the
// panel open (its block is the one place then); nothing takes the keyboard.
//
// THE WEB PAGE IS A NATIVE LAYER OVER THIS DOCUMENT: like the pill stack
// (PagePills), the card is a child of <body> (a portal), outside the slot, so
// the host's occlusion walk cuts a hole for it and the press (and the answer
// area's wheel) lands here.
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { CallQuestions } from "@apps/claude/ui/CallQuestionBlock";
import { freshKeys, type CallQuestion } from "@apps/claude/ui/call-questions-lib";
import { workspaceHost } from "@platform/lib/workspace-bridge";
import { cardsAnchor } from "./call-cards-lib";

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
  const [anchor, setAnchor] = useState<{ top: number; right: number; width: number } | null>(null);
  const any = questions.length > 0;
  useLayoutEffect(() => {
    const el = slotRef.current;
    if (!el || !any) return;
    const place = () => {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return setAnchor(null);
      const a = cardsAnchor(r, document.documentElement.clientWidth || window.innerWidth);
      setAnchor((was) => (was && was.top === a.top && was.right === a.right && was.width === a.width ? was : a));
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

  if (hidden || !any || !anchor || typeof document === "undefined") return null;
  return createPortal(
    <div className="call-cards" style={{ top: anchor.top, right: anchor.right, width: anchor.width }}>
      <div className="call-card">
        <CallQuestions questions={questions} variant="page" chatBusy={false} handoff={onHandoff} />
      </div>
    </div>,
    document.body,
  );
}
