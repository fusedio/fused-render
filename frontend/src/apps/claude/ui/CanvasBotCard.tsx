// The Canvas Bot on the landing of a chat inside a canvas (ui/Home.tsx): one compact card under the composer, in
// the lists' own bordered pressable row (`.c-art-row`), with the bot's face, its name, one line on what it knows
// of this canvas and its last reply. A press opens its chat here in place of the landing (BotChatView below);
// the composer above it stays the ordinary New task.
import type { ReactNode } from "react";
import { knowsLine, residentStatusWord, snippet, type Character, type Resident } from "@platform/lib/characters";
import { Face } from "@platform/ui/BotFace";

export function CanvasBotCard({ character, resident, opening, onOpen }: {
  character: Character; resident: Resident | null; opening: boolean; onOpen: () => void;
}) {
  const said = snippet(resident?.last?.text);
  const word = resident ? residentStatusWord(resident.status) : "";
  return (
    <button type="button" className="c-art-row c-botcard" disabled={opening} aria-busy={opening || undefined}
      title={`Ask ${character.name} about this canvas`} onClick={onOpen}>
      <span className="c-botcard-face" aria-hidden="true">
        <Face b={{ id: character.id, name: character.name, face: character.face, status: resident?.status }} />
      </span>
      <span className="c-botcard-main">
        <span className="c-botcard-top">
          <span className="c-botcard-name">{character.name}</span>
          <span className="c-botcard-line">{[word, knowsLine(resident)].filter(Boolean).join(" · ")}</span>
        </span>
        {said ? <span className="c-botcard-said">{said}</span> : null}
      </span>
    </button>
  );
}

/** The bot's chat in place of the landing: a slim head (back to the New task landing, the face, whose chat this is)
 *  over the chat itself. */
export function BotChatView({ character, canvas, onBack, children }: {
  character: Character; canvas: string; onBack: () => void; children: ReactNode;
}) {
  return (
    <div className="c-home c-botchat">
      <div className="c-botchat-head">
        <button type="button" className="c-back" title="Back to New task" aria-label="Back to New task" onClick={onBack}>
          ← New task
        </button>
        <span className="c-botcard-face" aria-hidden="true"><Face b={{ id: character.id, name: character.name, face: character.face }} /></span>
        <span className="c-botchat-who"><span className="c-botcard-name">{character.name}</span>{canvas ? <span className="c-botcard-line">in {canvas}</span> : null}</span>
      </div>
      <div className="c-botchat-body">{children}</div>
    </div>
  );
}
