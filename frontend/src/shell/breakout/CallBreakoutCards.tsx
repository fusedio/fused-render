// A CALL QUESTION'S BREAKOUT WINDOW (SPEC §58, D1800): the read-only side
// chat the server looked the question up in, as a floating window — the same
// chrome and chat as a breakout card (`FloatingCard` + `ChatMount` in
// breakout posture), resuming that EXISTING session (`breakoutSession`): its
// transcript shows and its composer continues it. "Breakout · not in your
// chat": nothing enters the tab's chat until Add to chat, which hands ONE
// compact message (question, latest answer, source, confidence) to it and
// closes the window. Close only closes; the block (and, after the call, the
// call-end line) opens it again. Several breakouts (the call-end line's) page
// ‹ n/m › in the head.
import { useCallback, useEffect, useRef, useState, type ComponentProps, type ComponentType } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { ChatMount } from "@apps/claude";
import type { Turn } from "@apps/claude/protocol/controller-api";
import { addToChatText, type Conf } from "@apps/claude/ui/call-questions-lib";
import { useBreakouts } from "@platform/lib/breakouts";
import { closeCallBreakout, publishCallBreakouts, stepCallBreakout, useCallBreakouts, type CallBreakoutItem, type CallBreakoutWindow } from "@platform/lib/call-breakouts";
import { FloatingCard } from "./BreakoutCards";

const CONFS: ReadonlySet<string> = new Set(["solid", "likely", "research", "guess"]);

/** The message Add to chat hands over: the window's own transcript first (its
 *  first message is the question, its newest reply the answer), else what
 *  the block knew. */
export function callBreakoutAddText(item: CallBreakoutItem, turns: readonly Turn[]): string {
  const firstUser = turns.find((t) => t.role === "user" && !!t.text.trim())?.text.trim() ?? "";
  const reply = [...turns].reverse().find((t) => t.role === "assistant" && !!t.text.trim())?.text.trim() ?? "";
  return addToChatText({
    ...(item.who ? { who: item.who } : {}),
    question: (item.question || firstUser || "A question from the call").slice(0, 240),
    answer: reply || item.answer || "",
    ...(item.source ? { source: item.source } : {}),
    ...(item.conf && CONFS.has(item.conf) ? { conf: item.conf as Conf } : {}),
  });
}

export function CallBreakoutCard({
  win,
  index,
  mount: Mount = ChatMount,
}: {
  win: CallBreakoutWindow;
  index: number;
  // Seam for tests to stub the chat.
  mount?: ComponentType<ComponentProps<typeof ChatMount>>;
}) {
  const item = win.items[win.index] ?? win.items[0];
  const turns = useRef<readonly Turn[]>([]);
  const [hasReply, setHasReply] = useState(false);
  const onState = useCallback((s: { turns: readonly Turn[] }) => {
    turns.current = s.turns;
    setHasReply(s.turns.some((t) => t.role === "assistant" && !!t.text.trim()));
  }, []);
  if (!item) return null;
  const add = () => {
    win.handoff?.(callBreakoutAddText(item, turns.current));
    win.onAdded?.(item);
    closeCallBreakout(win.id);
  };
  const many = win.items.length > 1;
  return (
    <FloatingCard
      index={index}
      label="Breakout, not in your chat"
      title="Breakout"
      note="· not in your chat"
      noteHint="A side chat for this question. Nothing here is in your chat until you add it."
      actions={
        <>
          {many ? (
            <span className="cq-pager breakout-pager" aria-label={`Breakout ${win.index + 1} of ${win.items.length}`}>
              <button type="button" className="cq-chev" aria-label="Previous breakout" data-hint="Previous breakout" disabled={win.index === 0} onClick={() => stepCallBreakout(win.id, -1)}>
                <ChevronLeft size={13} strokeWidth={2.2} aria-hidden="true" />
              </button>
              <span className="cq-count">
                {win.index + 1}/{win.items.length}
              </span>
              <button
                type="button"
                className="cq-chev"
                aria-label="Next breakout"
                data-hint="Next breakout"
                disabled={win.index === win.items.length - 1}
                onClick={() => stepCallBreakout(win.id, 1)}
              >
                <ChevronRight size={13} strokeWidth={2.2} aria-hidden="true" />
              </button>
            </span>
          ) : null}
          {win.handoff ? (
            <button
              type="button"
              className="breakout-btn"
              disabled={!hasReply && !item.answer}
              data-hint={hasReply || item.answer ? "Add the question and its answer to your chat" : "Nothing to add yet"}
              onClick={add}
            >
              Add to chat
            </button>
          ) : null}
        </>
      }
      onClose={() => closeCallBreakout(win.id)}
    >
      <div className="claude-rail-peek-chat is-shown">
        <Mount
          key={item.session}
          file={item.file}
          breakout
          breakoutSession={item.session}
          backend="claude"
          onBreakoutState={onState}
          chatOnly
          peek
          noAnnTools
          paramsSource="memory"
        />
      </div>
    </FloatingCard>
  );
}

export default function CallBreakoutCards() {
  const wins = useCallBreakouts();
  // Blocks drawn in frames (the card over a tab's page, the panel's chat)
  // open their window here, over everything.
  useEffect(() => publishCallBreakouts(), []);
  // Stacked after the plain breakout cards, so a new window never lands
  // exactly on one of them.
  const under = useBreakouts().length;
  if (!wins.length) return null;
  return createPortal(
    <>
      {wins.map((w, i) => (
        <CallBreakoutCard key={w.id} win={w} index={under + i} />
      ))}
    </>,
    document.body,
  );
}
