// The experts on the task chat's landing (ui/Home.tsx): which ones live where the panel's target is
// (platform/lib/expert-places.ts), and whether one's chat is open in place of the landing.
//
// OPEN SURVIVES A RELOAD, IN THE PANEL, AND NOTHING ELSE. The flag is a sessionStorage key for this target (its
// value the expert whose chat is open), set while the chat is open and removed when the landing unmounts with the
// page still alive (the panel closed, the target changed) or the reader goes back. A reload unmounts nothing, so
// the key is still there and the chat comes back; a later "New task" on the same folder finds no key and shows the
// landing it asked for.
//
// ONE HOST HOLDS THE KEY: the workspace panel (`persist`). The landing has other hosts on the same target (the
// hover New-task card, the Tasks peek …), and a key they shared would open a second host already in the expert's
// chat and let its unmount clear the panel's. Theirs is component state only.
import { useCallback, useEffect, useRef, useState } from "react";
import { placesApi, useExpertsHere, type ExpertHere, type ExpertPlace } from "@platform/lib/expert-places";

const keyOf = (file: string) => `fused.expertplace.open:${file}`;
/** The expert whose chat this tab left open on `file` ("" = none). */
function held(file: string | null): string {
  if (!file) return "";
  try { return sessionStorage.getItem(keyOf(file)) || ""; } catch { return ""; }
}

export interface ExpertsOnLanding {
  /** The experts living here, each with its place in this folder (null until its first open makes one). */
  experts: ExpertHere[];
  /** The chat open in place of the landing. */
  chat: { expert: ExpertHere; place: ExpertPlace } | null;
  /** A reload is bringing a chat back and the read has not answered yet: draw neither view. */
  restoring: boolean;
  /** The expert whose card was pressed, while its place is being made. */
  opening: string | null;
  /** A press the server refused: whose card, and its sentence. */
  refused: { id: string; text: string } | null;
  open: (id: string) => void;
  close: () => void;
}

interface Held { file: string | null; id: string; made: ExpertPlace | null }

export function useExpertsOnLanding(file: string | null, persist = false): ExpertsOnLanding {
  const { experts, loaded, reload } = useExpertsHere(file);
  // What is open belongs to ONE target: `id` the expert whose chat is open, `made` the place a first open made,
  // until the read carries it. A landing that stays mounted while its target changes starts over on the new one.
  const [state, setState] = useState<Held>(() => ({ file, id: persist ? held(file) : "", made: null }));
  let cur = state;
  if (state.file !== file) {
    cur = { file, id: persist ? held(file) : "", made: null };
    setState(cur);
  }
  const [opening, setOpening] = useState<string | null>(null);
  const [refused, setRefused] = useState<{ id: string; text: string } | null>(null);
  const fileRef = useRef(file);
  fileRef.current = file;

  const placeOf = (e: ExpertHere): ExpertPlace | null => e.place ?? (cur.made && cur.made.expert === e.id ? cur.made : null);
  const expert = cur.id ? experts.find((e) => e.id === cur.id) : undefined;
  const place = expert ? placeOf(expert) : null;

  useEffect(() => {
    if (!cur.id || !file || !persist) return;
    try { sessionStorage.setItem(keyOf(file), cur.id); } catch { /* private mode: the chat just does not come back */ }
    return () => { try { sessionStorage.removeItem(keyOf(file)); } catch { /* nothing held */ } };
  }, [cur.id, file, persist]);
  // Brought back by a reload onto a target it no longer lives at (its pattern changed, the expert deleted): the landing.
  useEffect(() => {
    if (cur.id && loaded && opening !== cur.id && !(expert && place)) setState((s) => (s.file === file ? { ...s, id: "" } : s));
  }, [cur.id, loaded, opening, expert, place, file]);

  const open = useCallback((id: string) => {
    const e = experts.find((x) => x.id === id);
    if (!e || !file || opening) return;
    setRefused(null);
    if (e.place || (cur.made && cur.made.expert === id)) { setState((s) => (s.file === file ? { ...s, id } : s)); return; }
    setOpening(id);
    placesApi.ensure(id, file).then(
      // The target moved on while the place was being made: that landing is gone, nothing opens.
      (made) => { if (fileRef.current === file) { setState({ file, id, made }); reload(); } },
      // Refused: the card stays and says why; a second press asks again.
      (err) => { if (fileRef.current === file) setRefused({ id, text: err instanceof Error ? err.message : String(err) }); },
    ).finally(() => setOpening(null));
  }, [experts, file, opening, cur.made, reload]);
  const close = useCallback(() => { setState((s) => ({ ...s, id: "" })); reload(); }, [reload]);

  return {
    experts,
    chat: expert && place ? { expert, place } : null,
    restoring: !!cur.id && !loaded,
    opening, refused, open, close,
  };
}
