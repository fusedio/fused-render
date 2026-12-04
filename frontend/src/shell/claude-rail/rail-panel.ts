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
//
// THE PANEL ONLY OPENS CLAUDE'S CHATS (owner, 2026-12-01; WS-49, WS-50): the
// Tasks and the Bots page are tabs on the left, so there is no Tasks or Bots
// view to drive. Neither door is drawn beside the panel, open or closed
// (`drawsTasksDoor`, `drawsBotsDoor`; owner, 2026-12-03: "remove the tasks
// from right side" — Tasks and Bots are icons on the LEFT rail now). A count
// item never drives the panel — its press shows the Tasks card, level with
// the item, whose Open opens the Tasks tab; the pinned bots at the foot keep
// their faces and cards, and their Open opens the Bots tab on that bot.
//
// THE SHOW-PANEL BUTTON IN THE TASKS DOOR'S SEAT (owner, 2026-12-03: "instead
// show the expand sidebar icon, to expand the sidebar"): while the panel is
// closed the rail's top seat is the panel glyph (platform/ui/PanelIcon, the
// right half filled), "Show the panel" — the other half of the panel's own
// "Hide the panel" (shell/workspace/panel/FrameViews). Exactly one of the two
// is on screen (`drawsShowPanel`). Its press opens the panel on its home
// (`openHome`: the active tab's Claude home — what the driven + and a new
// tab's "new chat" open); it is a plain button, no card.
import type { Task, TaskPulseTask } from "@platform/lib/api";

/** What the panel shows, as the rail needs to know it: the item that shows
 *  it wears the open look, rests open no hover card, and a click on it does
 *  nothing. */
export type RailPanelShows =
  | { kind: "none" }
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
  openMode(mode: string): void;
  /** The +, and the panel button while the panel is closed: the active
   *  tab's Claude home. */
  openHome(): void;
  /** The panel button while the panel is open: hide it (the panel's own
   *  "Hide the panel"). */
  hide(): void;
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

/** IS THE TASKS DOOR DRAWN? On a page, always; beside a workspace's panel
 *  never, whatever the panel does (owner, 2026-12-03: "remove the tasks from
 *  right side") — the Tasks page is a tab on the left; its seat is the
 *  show-panel button's (`drawsShowPanel`). */
export function drawsTasksDoor(panel: RailPanel | undefined): boolean {
  return !panel;
}

/** IS THE PANEL BUTTON DRAWN? Beside a workspace's panel ALWAYS, open or
 *  closed: it is a TOGGLE that never leaves its seat (owner, 2026-12-03:
 *  "sidebar icon should be a toggle, it shouldn't go away") — closed it shows
 *  the panel, open it hides it. On a page there is no panel to show. */
export function drawsShowPanel(panel: RailPanel | undefined): boolean {
  return !!panel;
}

/** IS THE BOTS DOOR DRAWN? On a page, wherever the app offers Bots (the
 *  rail's own gate); beside a workspace's panel never, whatever the panel
 *  does (owner, 2026-12-01: "on the right rail remove the bots icon") — the
 *  Bots page is a tab on the left, opened from the + menu, a pinned bot's
 *  card or any link to it. */
export function drawsBotsDoor(panel: RailPanel | undefined): boolean {
  return !panel;
}
