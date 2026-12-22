// THE LIVE LISTENING VIEW'S DATA (D1786 / SPEC BT-26): what native says 4
// times a second while a tab listens (`listen-live`): both channels' levels,
// whether each was ever heard, the last lines. Kept OUTSIDE React state so
// only the small view re-renders at that rate, never the host.
import { useSyncExternalStore } from "react";
import type { ListenCaptions, ListenDiag } from "../../../platform/lib/browser-native";

export interface ListenLine {
  who: "Others" | "You";
  text: string;
  final: boolean;
  /** Who speaks, as the call's captions name them (D1787). */
  speaker?: string;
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
  /** The call's own captions (D1787). */
  captions: ListenCaptions;
  /** The capture's few facts, for Details (D1787). */
  diag: ListenDiag;
  /** Who the page marks speaking now (D1787), or null. */
  speaking: string | null;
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
 *  differently from call audio that stays quiet; a call whose captions
 *  could stand in says to turn them on (D1787); captions in use are no
 *  warning (`captionsLine`). */
export function notHearingLine(pic: ListenLive | null, listening: boolean, nowMs: number): string | null {
  if (!pic || !listening || pic.heardOthers || pic.captions === "used") return null;
  if (nowMs / 1000 - pic.since < QUIET_OTHERS_S) return null;
  if (pic.captions === "off") return "Not hearing the others yet. Turn on captions in the call and I’ll read those.";
  return pic.sources === 0
    ? "Not hearing the others yet. If the call started before Listen was on, reload the call page."
    : "Not hearing the others yet. Check the call’s sound is on, or reload the call page.";
}

/** "Using the call’s captions" while they stand in for its audio (D1787). */
export function captionsLine(pic: ListenLive | null, listening: boolean): string | null {
  return pic && listening && pic.captions === "used" && !pic.heardOthers ? "Using the call’s captions" : null;
}

/** The Details under "not hearing": the capture's few facts in plain words
 *  (D1787), e.g. "4 voice streams found · sound arriving: yes · captured: no". */
export function detailsLine(pic: ListenLive): string {
  const d = pic.diag;
  const parts = [d.streams === 1 ? "1 voice stream found" : `${d.streams} voice streams found`];
  if (d.streams) {
    parts.push(`sound arriving: ${d.arriving === null ? "unknown" : d.arriving ? "yes" : "no"}`);
    parts.push(`captured: ${d.captured ? "yes" : "no"}`);
  }
  const cap = { none: null, off: "captions: off", on: "captions: on, nothing yet", lines: "captions: reading", used: "captions: reading" }[pic.captions];
  if (cap) parts.push(cap);
  if (d.voices) parts.push(`voices known: ${d.voices}`);
  return parts.join(" · ");
}

/** The last line for the folded view: the newest words, final or not. */
export function lastLine(pic: ListenLive | null): ListenLine | null {
  return pic && pic.lines.length ? pic.lines[pic.lines.length - 1]! : null;
}

// ---- the ended call's notes (D1792 / SPEC BT-35) -----------------------------------------
// After a call ends the live view keeps one line: "Call ended · Writing
// notes…", then "Call ended · Notes saved" with Open notes, or "Call ended ·
// Summary pending" with Summarise now ("Too short to summarise" / "Not
// summarised" when no notes are written). The newest ended call only; the view
// hears it from `call-notes` events, kept here (outside React state, as the
// live picture).

export type CallNotesState = "summarising" | "saved" | "pending" | "short" | "off";
export interface CallNotes {
  view: string;
  site: string;
  state: CallNotesState;
  /** The notes file ("" for short/off). */
  path: string;
  /** The call's transcript file ("" if none). */
  transcript: string;
  chat: string;
}

let notes: CallNotes | null = null;

/** Native's word on an ended call's notes. */
export function setCallNotes(rec: CallNotes): void {
  notes = rec;
  changed();
}

/** The live view's × on the ended line, or a new listen starting. */
export function clearCallNotes(): void {
  if (!notes) return;
  notes = null;
  changed();
}

/** The newest ended call's notes, re-rendering on each change. */
export function useCallNotes(): CallNotes | null {
  return useSyncExternalStore(
    subscribe,
    () => notes,
    () => null,
  );
}

/** The ended line's words, by state. */
export function callNotesLine(state: CallNotesState): string {
  switch (state) {
    case "summarising":
      return "Writing notes…";
    case "saved":
      return "Notes saved";
    case "short":
      return "Too short to summarise";
    case "off":
      return "Not summarised";
    default:
      return "Summary pending";
  }
}
