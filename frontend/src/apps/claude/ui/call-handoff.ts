// THE TAB'S CHAT, FOR A CALL BREAKOUT'S "ADD TO CHAT" (D1800): the chat puts
// its own hand-off here (one message into it), so a link inside its
// transcript — the call-end line's Open (MarkdownView) — opens the call's
// breakouts with Add to chat going back into this same chat. Null outside a
// chat, or in a breakout (nothing is added into a breakout).
import { createContext } from "react";

export const CallHandoff = createContext<((prompt: string) => void) | null>(null);
