// The selected character's own read (GET /api/characters/<id>: its row and its residents, one per canvas), shared
// by the two columns that show it (components/CharacterMain.tsx the sessions and a session's chat,
// components/CharacterPane.tsx the tabs): one poll while either is mounted, every 2 s while a turn or a learning
// run is going and every 5 s otherwise, never while the page is hidden. Each answer also moves the list's row
// (store.ts putCharacter), so the three columns say the same thing on the same tick.
import { useEffect, useSyncExternalStore } from "react";
import { characterApi, type Character, type Resident } from "@platform/lib/characters";
import { isPageHidden } from "@platform/lib/pause-while-hidden";
import { navigateUrl } from "@platform/lib/router";
import { askConfirm } from "../dialogs/ask";
import { botHref, parseBotsPath } from "../routes";
import { putCharacter } from "./store";

export interface CharacterDetail { character: Character; residents: Resident[] }

const cache = new Map<string, CharacterDetail>();
const listeners = new Set<() => void>();
const readers = new Map<string, number>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlight = new Map<string, Promise<void>>();
/** Characters with a session's chat open on the page (useCharacterWatch). */
const watched = new Map<string, number>();

const emit = () => { for (const l of [...listeners]) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

const busy = (d: CharacterDetail | undefined): boolean =>
  !!d && (d.character.running > 0 || !!d.character.learning || d.residents.some((r) => r.status !== "idle"));

/** Read it now. One read in flight per character; a failed one keeps what was shown. `fresh`: a read that started
 *  before the caller's change does not count, so one more follows it. */
export function refreshCharacter(id: string, fresh = false): Promise<void> {
  const going = inFlight.get(id);
  if (going) return fresh ? going.then(() => refreshCharacter(id)) : going;
  const p = characterApi.get(id).then(
    (d) => {
      const next = { character: d.character, residents: d.residents || [] };
      // The same answer keeps its identity: nothing re-renders on a quiet tick.
      if (JSON.stringify(cache.get(id)) === JSON.stringify(next)) return;
      cache.set(id, next);
      putCharacter(next.character);
      emit();
    },
    () => { /* the feature is not there, or the server is away: the next tick asks again */ },
  ).finally(() => { inFlight.delete(id); });
  inFlight.set(id, p);
  return p;
}

function arm(id: string): void {
  if (timers.has(id) || !readers.get(id)) return;
  timers.set(id, setTimeout(() => {
    timers.delete(id);
    if (!readers.get(id)) return;
    void (isPageHidden() ? Promise.resolve() : refreshCharacter(id)).then(() => arm(id));
  }, busy(cache.get(id)) || watched.get(id) ? 2000 : 5000));
}

/** A session's chat is open: a turn can start there at any moment and a short one would come and go between two
 *  idle reads (the row, the header and the session never said "running"), so the read keeps the busy pace while
 *  `on`. */
export function useCharacterWatch(id: string, on: boolean): void {
  useEffect(() => {
    if (!on) return;
    watched.set(id, (watched.get(id) || 0) + 1);
    // The idle timer already armed would wait out its 5 s: start the faster one now.
    const t = timers.get(id);
    if (t) { clearTimeout(t); timers.delete(id); }
    arm(id);
    return () => {
      const left = (watched.get(id) || 1) - 1;
      if (left > 0) watched.set(id, left); else watched.delete(id);
    };
  }, [id, on]);
}

/** The character and its residents (newest activity first), or null until the first read answers. */
export function useCharacterDetail(id: string): CharacterDetail | null {
  useEffect(() => {
    readers.set(id, (readers.get(id) || 0) + 1);
    void refreshCharacter(id).then(() => arm(id));
    return () => {
      const left = (readers.get(id) || 1) - 1;
      if (left > 0) { readers.set(id, left); return; }
      readers.delete(id);
      const t = timers.get(id);
      if (t) { clearTimeout(t); timers.delete(id); }
    };
  }, [id]);
  return useSyncExternalStore(subscribe, () => cache.get(id) ?? null, () => cache.get(id) ?? null);
}

/** Fired on `window` by the Skills form (dialogs/CharacterSkills.tsx) after a save or a delete, so the pane's list
 *  reads again. */
export const SKILLS_CHANGED = "fused:character-skills-changed";

/** The open session's Clear (ResidentChat's door): the chat header's button and the pane's "Clear chat" both call it. */
export const residentClear: { current: (() => void) | null } = { current: null };

/** A character action, then a fresh read; a refusal's sentence goes to `onError`. Resolves undefined on failure. */
export async function actOnCharacter<T>(id: string, call: () => Promise<T>, onError: (message: string) => void): Promise<T | undefined> {
  try {
    const r = await call();
    await refreshCharacter(id, true);
    return r;
  } catch (e) {
    onError(e instanceof Error ? e.message : String(e));
    void refreshCharacter(id, true);
    return undefined;
  }
}

/** The bot leaves one canvas, after a confirm: that session's chat and what it knows about the canvas go to the
 *  trash folder, what it learned across canvases stays. A refusal (it is working there) says why in `onError`.
 *  An open session of it returns to the list. `verb` is the control that asked ("Remove" on a row whose canvas is
 *  gone, "Leave" in the This canvas tab). Resolves true when it left. */
export async function leaveCanvas(c: Pick<Character, "id" | "name">, r: Pick<Resident, "id" | "canvas">, verb: "Remove" | "Leave", onError: (message: string) => void): Promise<boolean> {
  const title = verb === "Remove" ? `Remove the ${r.canvas.name} session?` : `Leave ${r.canvas.name}?`;
  const text = `${c.name}'s chat there and what it knows about that canvas move to the trash folder. What it learned across canvases stays.`;
  if (!(await askConfirm(title, text, verb))) return false;
  const left = await actOnCharacter(c.id, () => characterApi.removeResident(r.id), onError);
  if (left === undefined) return false;
  const at = parseBotsPath(location.pathname);
  if (at.kind === "bot" && at.id === c.id && at.session === r.id) void navigateUrl(botHref(c.id, location.search), { replace: true });
  return true;
}
