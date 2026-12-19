// A resident's chat (platform/lib/characters.ts): the character in ONE canvas, as the task chat (ChatMount) on
// the resident's own folder, every start keyed with the resident's `key` so the server knows whose chat it is
// (an expert's main chat is mounted the same way, apps/bots/components/ExpertChat.tsx). One thread per canvas:
// the session comes from the server, and a Clear folds it away and remounts with none.
//
// Here, in the chat's own app, because two hosts mount it: the Bots page (a session of the character) and the
// task chat's landing inside a canvas (ui/Home.tsx, the Canvas Bot card).
import { useCallback, useEffect, useState, type MutableRefObject, type ReactNode } from "react";
import { characterApi, type Resident, type ResidentChat as Chat } from "@platform/lib/characters";
import { ChatMount } from "../ChatMount";

export interface ResidentChatProps {
  resident: Pick<Resident, "id" | "home" | "key" | "session_id">;
  /** The character's model and effort: the server pins them for every turn, so the pills show them fixed. */
  model: string;
  effort: string;
  /** The host's Clear button calls through this. */
  clearRef?: MutableRefObject<(() => void) | null>;
  /** What stands above the live chat, given the chats a Clear folded away (the Bots page's "Context cleared" rule). */
  above?: (chat: Chat) => ReactNode;
  /** The page behind the chat, read at each send ("" = none). */
  screenNote?: () => string;
  /** A refused Clear, in the server's words. */
  onError?: (message: string) => void;
}

export function ResidentChat({ resident, model, effort, clearRef, above, screenNote, onError }: ResidentChatProps) {
  const [chat, setChat] = useState<Chat | null>(null);
  const [epoch, setEpoch] = useState(0);  // a Clear remounts the chat with no session
  const { id, session_id: known } = resident;
  useEffect(() => {
    let live = true;
    // A failed read mounts on the session the row carried: a start with no session continues the recorded one
    // on the server, so the chat is the same either way.
    characterApi.chat(id).then((c) => { if (live) setChat(c); }, () => { if (live) setChat((was) => was ?? { session_id: known, folded: [] }); });
    return () => { live = false; };
    // The row's session moves when the first message makes one: that is this mount's own, not a reason to re-read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const clear = useCallback(() => {
    characterApi.clearChat(id).then(
      (c) => { setChat(c); setEpoch((n) => n + 1); },
      (e) => onError?.(e instanceof Error ? e.message : String(e)),
    );
  }, [id, onError]);
  useEffect(() => {
    if (!clearRef) return;
    clearRef.current = clear;
    return () => { clearRef.current = null; };
  }, [clear, clearRef]);

  if (!chat) return null;
  // `backend`: a character runs on Claude whatever the default agent in Preferences is (an expert's chat names its
  // agent the same way); without it the first message would start on that default and the server refuses it.
  return (
    <>
      {above ? above(chat) : null}
      <ChatMount key={`${epoch}:${model}:${effort}:${chat.session_id || ""}`} file={resident.home} backend="claude" {...(chat.session_id ? { sessionId: chat.session_id } : {})}
        extraParams={{ expert: resident.key }} permission="auto" model={model} {...(effort ? { effort } : {})} settingsFixed
        onClear={clear} chatOnly peek noAnnTools paramsSource="memory" {...(screenNote ? { screenNote } : {})} />
    </>
  );
}
