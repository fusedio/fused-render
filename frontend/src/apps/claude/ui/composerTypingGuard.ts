// A CARD THAT ARRIVES WHILE YOU TYPE DOES NOT TAKE THE BOX (D1583), T3 Code's
// `composerTypingGuard.ts` / `useComposerTypingGuard.ts` to the letter.
//
// A question or approval landing mid-sentence would otherwise turn the line
// being written into its answer, or its decline, on the next Enter — words
// written before the card existed, about something else. So a card that is
// NEW while the box has the caret and was typed in within the last 1.5 s is
// held: the box goes on as the chat's own draft (the card is on screen as
// usual, in the transcript) until the typing stops for 1.5 s, the box loses
// the caret, or the line is sent — then the box sees the card.
import { useCallback, useEffect, useRef, useState } from "react";

export const COMPOSER_TYPING_IDLE_MS = 1500;

export interface ComposerTypingGuardState {
  seen: Set<string>;
  held: Set<string>;
  focused: boolean;
  lastTypedAt: number;
}

export function createComposerTypingGuardState(): ComposerTypingGuardState {
  return { seen: new Set(), held: new Set(), focused: false, lastTypedAt: -Infinity };
}

export type TypingGuardEvent =
  | { type: "requests"; requestIds: readonly string[]; now: number }
  | { type: "type"; now: number }
  | { type: "focus" | "blur" | "send" | "idle" };

export function updateComposerTypingGuard(
  state: ComposerTypingGuardState,
  event: TypingGuardEvent,
): ComposerTypingGuardState {
  switch (event.type) {
    case "requests": {
      const seen = new Set(state.seen);
      const held = new Set([...state.held].filter((id) => event.requestIds.includes(id)));
      for (const id of event.requestIds) {
        if (!seen.has(id) && state.focused && event.now - state.lastTypedAt < COMPOSER_TYPING_IDLE_MS) {
          held.add(id);
        }
        seen.add(id);
      }
      return {
        ...state,
        seen,
        held: held.size === state.held.size && [...held].every((id) => state.held.has(id)) ? state.held : held,
      };
    }
    case "type":
      return { ...state, lastTypedAt: event.now };
    case "focus":
      return { ...state, focused: true };
    case "blur":
    case "send":
    case "idle":
      return {
        ...state,
        held: state.held.size === 0 ? state.held : new Set<string>(),
        lastTypedAt: -Infinity,
        focused: event.type === "blur" ? false : state.focused,
      };
  }
}

/** What the box tells the guard. */
export type ComposerBoxActivity = "type" | "focus" | "blur" | "send";

/** The held card ids for the chat `scope`, given the open ones (`requestIds`),
 *  and the door the box reports its activity through. The reducer's state
 *  lives in a ref and only `held` is React state: a keystroke moves
 *  `lastTypedAt`, and re-rendering the whole chat for every key would be the
 *  price of a guard that is idle nearly all the time. */
export function useComposerTypingGuard(scope: string, requestIds: readonly string[]) {
  const ref = useRef<{ scope: string; key: string; state: ComposerTypingGuardState } | null>(null);
  const [held, setHeld] = useState<ReadonlySet<string>>(() => new Set());
  const timer = useRef<number | null>(null);
  /** Publish `held` and (re)arm the idle clock that releases it. */
  const publish = useCallback(() => {
    const cur = ref.current;
    if (!cur) return;
    const next = cur.state.held;
    setHeld((was) => (was === next ? was : next));
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    if (next.size === 0) return;
    timer.current = window.setTimeout(
      () => {
        timer.current = null;
        if (!ref.current) return;
        ref.current.state = updateComposerTypingGuard(ref.current.state, { type: "idle" });
        publish();
      },
      Math.max(0, cur.state.lastTypedAt + COMPOSER_TYPING_IDLE_MS - Date.now()),
    );
  }, []);
  const key = JSON.stringify(requestIds);
  if (!ref.current || ref.current.scope !== scope || ref.current.key !== key) {
    const base: ComposerTypingGuardState = !ref.current
      ? createComposerTypingGuardState()
      : ref.current.scope === scope
        ? ref.current.state
        : { ...createComposerTypingGuardState(), focused: ref.current.state.focused };
    ref.current = {
      scope,
      key,
      state: updateComposerTypingGuard(base, { type: "requests", requestIds, now: Date.now() }),
    };
  }
  // Publish a hold the render above made (or released), and (re)arm its clock.
  const nowHeld = ref.current.state.held;
  useEffect(() => {
    if (nowHeld !== held) publish();
  }, [nowHeld, held, publish]);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  const onActivity = useCallback(
    (what: ComposerBoxActivity) => {
      const cur = ref.current;
      if (!cur) return;
      cur.state = updateComposerTypingGuard(cur.state, what === "type" ? { type: "type", now: Date.now() } : { type: what });
      // A keystroke with nothing held changes nothing anyone draws.
      if (what !== "type" || cur.state.held.size > 0) publish();
    },
    [publish],
  );
  return { held: nowHeld as ReadonlySet<string>, onActivity };
}
