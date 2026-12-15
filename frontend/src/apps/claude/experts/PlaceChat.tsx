// An expert's chat in ONE folder it lives in (platform/lib/expert-places.ts): the task chat (ChatMount) on the
// place's own folder inside the expert's home, every start keyed with the place's `key` so the server knows whose
// chat it is (the expert's main chat is mounted the same way, apps/bots/components/ExpertChat.tsx). One thread per
// folder: the session comes from the server, and a Clear folds it away and remounts with none.
//
// Here, in the chat's own app, because two hosts mount it: the Bots page (a folder of the expert, ChatPane.tsx)
// and the task chat's landing in that folder (ui/Home.tsx, the expert's card).
import { useCallback, useEffect, useState, type MutableRefObject, type ReactNode } from "react";
import { useExpertAgent } from "@platform/lib/experts";
import { placesApi, type ExpertPlace, type PlaceChat as Chat } from "@platform/lib/expert-places";
import { ChatMount } from "../ChatMount";

export interface PlaceChatProps {
  place: Pick<ExpertPlace, "id" | "expert" | "home" | "key" | "dir">;
  /** The expert's agent, model and effort: the server pins them for every turn, so the pills show them fixed. */
  backend: string;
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

export function PlaceChat({ place, backend, model, effort, clearRef, above, screenNote, onError }: PlaceChatProps) {
  const [chat, setChat] = useState<Chat | null>(null);
  const [epoch, setEpoch] = useState(0);  // a Clear remounts the chat with no session
  const { id, expert } = place;
  // The agent the chat runs on: the expert's own, or the next one on when that is off (ExpertChat.tsx). Without it
  // the first message would start on the default agent in Preferences, and the server refuses that.
  const agent = useExpertAgent(backend);
  useEffect(() => {
    let live = true;
    // A failed read mounts with no session: a start with none continues the recorded one on the server, so the
    // chat is the same either way.
    placesApi.chat(expert, id).then((c) => { if (live) setChat(c); }, () => { if (live) setChat((was) => was ?? { session_id: null, folded: [] }); });
    return () => { live = false; };
  }, [expert, id, agent]);

  const clear = useCallback(() => {
    placesApi.clearChat(expert, id).then(
      (c) => { setChat(c); setEpoch((n) => n + 1); },
      (e) => onError?.(e instanceof Error ? e.message : String(e)),
    );
  }, [expert, id, onError]);
  useEffect(() => {
    if (!clearRef) return;
    clearRef.current = clear;
    return () => { clearRef.current = null; };
  }, [clear, clearRef]);

  if (!chat) return null;
  return (
    <>
      {above ? above(chat) : null}
      <ChatMount key={`${epoch}:${agent}:${model}:${effort}:${chat.session_id || ""}`} file={place.home} backend={agent} {...(chat.session_id ? { sessionId: chat.session_id } : {})}
        extraParams={{ expert: place.key }} permission="auto" model={model} {...(effort ? { effort } : {})} settingsFixed
        onClear={clear} workdir={place.dir} chatOnly peek noAnnTools paramsSource="memory" {...(screenNote ? { screenNote } : {})} />
    </>
  );
}
