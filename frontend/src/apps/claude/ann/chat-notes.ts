// A CHAT'S NOTES ARE ITS OWN (SPEC §56 WS-55, D1568).
//
// The panel's chat can leave its conversation IN PLACE — its own ← Chats, a
// recent row, a `session_id` moved on its store — and the mount, its params
// store and its annotation store stay. The notes live in that store's
// `annotations` param, so without this they stayed behind for the next chat:
// its chips, its tab counts, and its next send's `<annotations>` block and
// pictures. So the chat being left hands its unsent notes here (kept per chat,
// in memory, for the life of the mount), the next chat starts with none, and
// a chat this mount comes back to gets its own back.
//
// Plain TS, no React: `ClaudeChat` calls `leave` where it already drops the
// outbox and the queued lines for the chat being left, and `enter` once the
// next chat is on its store.
import type { ParamsStore } from "../params/store";
import { ANN_MODE_PARAM, ANN_PARAM, parseAnnotations, serializeAnnotations } from "./store";
import type { Annotation } from "./types";

/** Which chat the notes belong to: its session, else its queued entry, else
 *  the folder's Claude home. */
export function chatNotesKey(sessionId: string, queued = ""): string {
  if (sessionId) return "s:" + sessionId;
  if (queued) return "q:" + queued;
  return "home";
}

export interface ChatNotesKeep {
  /** The chat `chat` is being left: keep its unsent notes (`stowed`), and the
   *  params the next chat starts from carry no notes and no round. A replace,
   *  never a history entry: a push the leave itself makes keeps the old
   *  entry's notes for Back. */
  leave(chat: string, stowed: readonly Annotation[], params: ParamsStore): void;
  /** `chat` is now on the store: its own notes come back, unless the store
   *  already carries some for it. */
  enter(chat: string, params: ParamsStore): void;
  /** A send `chat` made ended after `chat` was left (review, PR #2616): its
   *  notes leave that chat's kept list (`sent`, the send was accepted) or go
   *  back on it unsent (the send failed) — never into the chat now shown. */
  settle(chat: string, notes: readonly Annotation[], sent: boolean): void;
  /** Test seam: the chats holding kept notes. */
  held(): string[];
}

export function createChatNotesKeep(): ChatNotesKeep {
  const kept = new Map<string, string>();
  return {
    leave(chat, stowed, params) {
      const unsent = stowed.filter((n) => !n.sent);
      if (unsent.length) kept.set(chat, serializeAnnotations(unsent));
      else kept.delete(chat);
      params.set({ [ANN_PARAM]: null, [ANN_MODE_PARAM]: null }, { history: "replace" });
    },
    enter(chat, params) {
      const raw = kept.get(chat);
      kept.delete(chat);
      if (raw && !params.get(ANN_PARAM)) params.set({ [ANN_PARAM]: raw }, { history: "replace" });
    },
    settle(chat, notes, sent) {
      const ids = new Set(notes.map((n) => n.id));
      const rest = parseAnnotations(kept.get(chat)).filter((n) => !ids.has(n.id));
      const next = sent ? rest : rest.concat(notes.map((n) => ({ ...n, sent: 0 as const })));
      if (next.length) kept.set(chat, serializeAnnotations(next));
      else kept.delete(chat);
    },
    held: () => [...kept.keys()],
  };
}
