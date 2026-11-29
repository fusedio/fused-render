// THE RAIL BESIDE A WORKSPACE'S RIGHT PANEL (SPEC §56 WS-21; shell/workspace).
// In a workspace host the window has ONE rail, and its clicks drive the right
// panel instead of window A: a list ring opens that task's chat there, the
// Tasks / Bots / Git / mode doors their view, the + the active tab's Claude
// home; window A shows no card and stored A pins are left unread (WS-41,
// below). The foot — favourites and pinned bots, window B — keeps every rule
// it has.
//
// `RailPanel` is what the host hands ClaudeRail; `panelRailOn` tells window
// A's cards (drawn by the shell, not the rail) to drop their pin.
//
// THE PANEL'S STATE PICKS THE RAIL'S MODE (SPEC §56 WS-41; Akshil,
// 2026-11-29). OPEN, the rail drives the panel (above) and window A has no
// hover cards: a ring or a door says its title only. CLOSED, it stands
// beside the same panel but does not drive it (`railDrives`): every click,
// hover and pin is a page rail's, as a favourite's — a ring or a door shows
// its card on hover and click, held by a press and pinnable, the chat the
// panel shows included (the open pane's own rule, ClaudeRail header) — and
// the panel opens from a card's own Open. In both, the item whose view the
// panel shows wears the open look (`doorLook`, the ring's `peeked`), and the
// rail has no pane to pull (no seam).
import { useSyncExternalStore } from "react";
import type { Task, TaskPulseTask } from "@platform/lib/api";

/** What the panel shows, as the rail needs to know it: the item that shows
 *  it wears the open look, rests open no hover card, and a click on it does
 *  nothing. */
export type RailPanelShows =
  | { kind: "none" }
  | { kind: "tasks" }
  | { kind: "bots" }
  | { kind: "git" }
  | { kind: "mode"; mode: string }
  | { kind: "home" }
  | { kind: "chat"; sessionId: string | null; queued: string | null };

export interface RailPanel {
  shows: RailPanelShows;
  /** Is the panel open? Closed, the rail drives nothing (WS-41, header). */
  open: boolean;
  /** A list ring's click: that task's chat. False when the task has no chat
   *  to open there (the rail then does what it always did). */
  openChat(t: TaskPulseTask, row: Task | null): boolean;
  openTasks(): void;
  openBots(): void;
  openGit(): void;
  openMode(mode: string): void;
  /** The +: the active tab's Claude home. */
  openHome(): void;
}

/** Does the panel show this task's chat? */
export function panelShowsTask(shows: RailPanelShows, t: Pick<TaskPulseTask, "key" | "session_id">): boolean {
  if (shows.kind !== "chat") return false;
  if (shows.sessionId) return t.session_id === shows.sessionId;
  return !!shows.queued && t.key === "pending:" + shows.queued;
}

/** THE PANEL A RAIL'S CLICKS DRIVE: the one it was handed — none on a page,
 *  and none while it is closed (WS-41: the clicks keep their cards). */
export function railDrives(panel: RailPanel | undefined): RailPanel | undefined {
  return panel?.open ? panel : undefined;
}

/** A DOOR'S OPEN LOOK beside the panel, as its class suffix. `card` is the
 *  look its own card gives it ("" while down, ClaudeRail `doorOpen`); `shown`
 *  whether the panel shows the door's view. DRIVEN, the door of the panel's
 *  view is open whatever its card does (WS-21). Closed, where clicks keep
 *  their cards (WS-41), the card's own look comes first — it can be pinned there — and the
 *  panel's view lights a door whose card is down. */
export function doorLook(o: { driven: boolean; shown: boolean; card: string }): string {
  if (o.driven) return o.shown ? " is-open" : o.card;
  return o.card || (o.shown ? " is-open" : "");
}

let on = 0;
const listeners = new Set<() => void>();

/** The host's rail says it stands (counted, like the rail's own `railsUp`). */
export function registerPanelRail(): () => void {
  on += 1;
  listeners.forEach((fn) => fn());
  return () => {
    on = Math.max(0, on - 1);
    listeners.forEach((fn) => fn());
  };
}

export function panelRailOn(): boolean {
  return on > 0;
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Window A's cards: no pin while the panel's rail stands. */
export function usePanelRailOn(): boolean {
  return useSyncExternalStore(subscribe, panelRailOn, panelRailOn);
}
