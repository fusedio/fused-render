// An expert on the landing of a chat in a folder it lives in (ui/Home.tsx; platform/lib/expert-places.ts): one
// compact card under the composer, in the lists' own bordered pressable row (`.c-art-row`), with the expert's
// face, its name, one line on what it knows of this folder and its last reply. A press opens its chat here in
// place of the landing (ExpertChatView below); the composer above it stays the ordinary New task.
import type { ReactNode } from "react";
import { knowsLine, snippet, type ExpertHere } from "@platform/lib/expert-places";
import { Face } from "@platform/ui/BotFace";

export function ExpertPlaceCard({ expert, opening, refused, onOpen }: {
  expert: ExpertHere; opening: boolean; /** A press the server refused, in its words. */ refused?: string; onOpen: () => void;
}) {
  const place = expert.place;
  const said = snippet(place?.last?.text);
  const status = place?.working ? "running" : "idle";
  return (
    <button type="button" className="c-art-row c-xcard" data-expert-card={expert.id} disabled={opening} aria-busy={opening || undefined}
      title={`Ask ${expert.name} about this folder`} onClick={onOpen}>
      <span className="c-xcard-face" aria-hidden="true">
        <Face b={{ id: expert.id, name: expert.name, face: expert.face, status }} />
      </span>
      <span className="c-xcard-main">
        <span className="c-xcard-top">
          <span className="c-xcard-name">{expert.name}</span>
          <span className="c-xcard-line">{[place?.working ? "working" : "", knowsLine(place)].filter(Boolean).join(" · ")}</span>
        </span>
        {refused ? <span className="c-xcard-said" role="alert">{refused}</span> : said ? <span className="c-xcard-said">{said}</span> : null}
      </span>
    </button>
  );
}

/** The expert's chat in place of the landing: a slim head (back to the New task landing, the face, whose chat this
 *  is) over the chat itself. */
export function ExpertChatView({ expert, folder, onBack, children }: {
  expert: ExpertHere; folder: string; onBack: () => void; children: ReactNode;
}) {
  return (
    <div className="c-home c-xchat" data-expert-chat={expert.id}>
      <div className="c-xchat-head">
        <button type="button" className="c-back" title="Back to New task" aria-label="Back to New task" onClick={onBack}>
          ← New task
        </button>
        <span className="c-xcard-face" aria-hidden="true"><Face b={{ id: expert.id, name: expert.name, face: expert.face }} /></span>
        <span className="c-xchat-who"><span className="c-xcard-name">{expert.name}</span>{folder ? <span className="c-xcard-line">in {folder}</span> : null}</span>
      </div>
      <div className="c-xchat-body">{children}</div>
    </div>
  );
}
