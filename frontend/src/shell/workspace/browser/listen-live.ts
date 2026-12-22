// THE LIVE LISTENING VIEW'S DATA (D1786 / SPEC BT-26): what native says 4
// times a second while a tab listens (`listen-live`): both channels' levels,
// whether each was ever heard, the last lines. Kept OUTSIDE React state so
// only the small view re-renders at that rate, never the host.
import { useSyncExternalStore } from "react";

export interface ListenLine {
  who: "Others" | "You";
  text: string;
  final: boolean;
}

export interface ListenLive {
  /** Loudest level since the last event, 0..1. */
  others: number;
  you: number;
  heardOthers: boolean;
  heardYou: boolean;
  /** The person is muted in the call: "You" is not fed. */
  youMuted: boolean;
  /** The microphone side runs (false: refused or failed; the mark's
   *  detail says why). */
  youOn: boolean;
  /** Call tracks the page's capture holds. */
  sources: number;
  /** When listening started, epoch seconds. */
  since: number;
  lines: ListenLine[];
}

const live = new Map<string, ListenLive>();
const subs = new Set<() => void>();

function changed(): void {
  for (const fn of Array.from(subs)) fn();
}

/** Native's latest picture of view `id`. */
export function setListenLive(id: string, pic: ListenLive): void {
  live.set(id, pic);
  changed();
}

/** View `id` stopped listening (or closed). */
export function clearListenLive(id: string): void {
  if (live.delete(id)) changed();
}

function subscribe(fn: () => void): () => void {
  subs.add(fn);
  return () => {
    subs.delete(fn);
  };
}

/** The live picture of view `id`, re-rendering on each new one. */
export function useListenLive(id: string | null): ListenLive | null {
  return useSyncExternalStore(
    subscribe,
    () => (id ? (live.get(id) ?? null) : null),
    () => null,
  );
}

/** "12:03" (or "1:02:03") since `since`, epoch seconds. */
export function elapsedText(since: number, nowMs: number): string {
  const s = Math.max(0, Math.floor(nowMs / 1000 - since));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** After this long listening without a sound from the others, say so. */
export const QUIET_OTHERS_S = 20;

/** The one plain line when the others have not been heard for the first
 *  `QUIET_OTHERS_S` seconds, or null. No call audio found at all reads
 *  differently from call audio that stays quiet. */
export function notHearingLine(pic: ListenLive | null, listening: boolean, nowMs: number): string | null {
  if (!pic || !listening || pic.heardOthers) return null;
  if (nowMs / 1000 - pic.since < QUIET_OTHERS_S) return null;
  return pic.sources === 0
    ? "Not hearing the others yet. If the call started before Listen was on, reload the call page."
    : "Not hearing the others yet. Check the call’s sound is on, or reload the call page.";
}

/** The last line for the folded view: the newest words, final or not. */
export function lastLine(pic: ListenLive | null): ListenLine | null {
  return pic && pic.lines.length ? pic.lines[pic.lines.length - 1]! : null;
}
