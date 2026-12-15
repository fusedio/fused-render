// The Canvas Bot on the task chat's landing (ui/Home.tsx): which character lives where the panel's target is, and
// whether its chat is open in place of the landing.
//
// OPEN SURVIVES A RELOAD, IN THE PANEL, AND NOTHING ELSE. The flag is a sessionStorage key for this target, set
// while the chat is open and removed when the landing unmounts with the page still alive (the panel closed, the
// target changed) or the reader goes back. A reload unmounts nothing, so the key is still there and the chat comes
// back; a later "New task" on the same canvas finds no key and shows the landing it asked for.
//
// ONE HOST HOLDS THE KEY: the workspace panel (`persist`). The landing has other hosts on the same target (the
// hover New-task card, the Tasks peek …), and a key they shared would open a second host already in the bot's
// chat and let its unmount clear the panel's. Theirs is component state only.
import { useCallback, useEffect, useState } from "react";
import { characterApi, useCharacterFor, type Character, type Resident } from "@platform/lib/characters";

const keyOf = (file: string) => `fused.canvasbot.open:${file}`;
function held(file: string | null): boolean {
  if (!file) return false;
  try { return sessionStorage.getItem(keyOf(file)) === "1"; } catch { return false; }
}

export interface CanvasBot {
  /** The character living here, when the target is inside a canvas clone and it is switched on. */
  character: Character | null;
  /** Its resident in this canvas; null until the first open makes one. */
  resident: Resident | null;
  /** The chat is open in place of the landing. */
  chat: { character: Character; resident: Resident } | null;
  /** A reload is bringing the chat back and the read has not answered yet: draw neither view. */
  restoring: boolean;
  /** The card was pressed and the resident is being made. */
  opening: boolean;
  open: () => void;
  close: () => void;
}

export function useCanvasBot(file: string | null, persist = false): CanvasBot {
  const { found, loaded, reload } = useCharacterFor(file);
  const [open, setOpen] = useState(() => persist && held(file));
  const [made, setMade] = useState<Resident | null>(null);  // the resident the first open made, until the read carries it
  const [opening, setOpening] = useState(false);
  const character = found?.character && found.character.enabled ? found.character : null;
  const resident = found?.resident ?? (made && character && made.character === character.id ? made : null);

  useEffect(() => {
    if (!open || !file || !persist) return;
    try { sessionStorage.setItem(keyOf(file), "1"); } catch { /* private mode: the chat just does not come back */ }
    return () => { try { sessionStorage.removeItem(keyOf(file)); } catch { /* nothing held */ } };
  }, [open, file, persist]);
  // Brought back by a reload onto a target that no longer has it (switched off, the clone gone): the landing.
  useEffect(() => { if (open && loaded && !opening && (!character || !resident)) setOpen(false); }, [open, loaded, opening, character, resident]);

  const openChat = useCallback(() => {
    if (!character || !file || opening) return;
    if (resident) { setOpen(true); return; }
    setOpening(true);
    characterApi.ensureResident(character.id, file).then(
      (r) => { setMade(r.resident); setOpen(true); reload(); },
      () => { /* refused: the card stays, and a second press asks again */ },
    ).finally(() => setOpening(false));
  }, [character, file, opening, resident, reload]);
  const close = useCallback(() => { setOpen(false); reload(); }, [reload]);

  return {
    character, resident,
    chat: open && character && resident ? { character, resident } : null,
    restoring: open && !loaded,
    opening, open: openChat, close,
  };
}
