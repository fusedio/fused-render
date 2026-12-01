// THE RAIL BESIDE A WORKSPACE'S RIGHT PANEL (SPEC §56 WS-21; shell/workspace).
// In a workspace host the window has ONE rail. `RailPanel` is what the host
// hands ClaudeRail. The foot — favourites and pinned bots, window B — keeps
// every rule it has. It has no Git door: Git is a mode of the tab's page
// (WS-25), so the host hands the rail no `git`.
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
// rail has no pane to pull (no seam). A PINNED window A card stays pinned
// and standing whatever the panel does; the panel opening closes only a
// hover's preview or a click preview (ClaudeRail `wasDriven`).
import type { Task, TaskPulseTask } from "@platform/lib/api";

/** What the panel shows, as the rail needs to know it: the item that shows
 *  it wears the open look, rests open no hover card, and a click on it does
 *  nothing. */
export type RailPanelShows =
  | { kind: "none" }
  /** `projects`: the seeded Tasks a count item opened (tasks-peek-store
   *  `TasksSeed`) — that item's view, not the Tasks door's. */
  | { kind: "tasks"; projects?: readonly string[]; peek?: boolean }
  | { kind: "bots" }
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
  /** The Tasks door — or, with `projects`, a count item: the Tasks page on
   *  its Project view, filtered to those folders. */
  openTasks(projects?: readonly string[]): void;
  openBots(): void;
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

/** Does the panel show the Tasks page seeded with exactly these folders (a
 *  count item's view)? With none asked for: the unseeded page, the Tasks
 *  door's own. */
export function panelShowsTasks(shows: RailPanelShows, projects?: readonly string[]): boolean {
  if (shows.kind !== "tasks") return false;
  const a = shows.projects ?? [];
  const b = projects ?? [];
  return a.length === b.length && a.every((p, i) => p === b[i]);
}

/** Does the panel's Tasks view have a task's chat open (`peek`)? Then a
 *  press on the door already lit for it is not "the same view again": it
 *  takes the panel back to the list (owner, 2026-11-30). */
export function panelPeeksTask(shows: RailPanelShows): boolean {
  return shows.kind === "tasks" && !!shows.peek;
}
