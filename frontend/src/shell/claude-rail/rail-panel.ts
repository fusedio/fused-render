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
// view to drive, and the rail draws neither door, panel open or closed
// (owner, 2026-12-03: "remove the tasks from right side" — Tasks and Bots are
// icons on the LEFT rail now). A count
// item shows its hidden tasks in a list beside it (RailMoreList; 2026-12-07),
// and a row's press opens that chat here, the panel opened if need be; the
// pinned bots at the foot keep their faces and cards, and their Open opens
// the Bots tab on that bot.
//
// THE SHOW-PANEL BUTTON IN THE TASKS DOOR'S SEAT (owner, 2026-12-03: "instead
// show the expand sidebar icon, to expand the sidebar"): while the panel is
// closed the rail's top seat is the panel glyph (platform/ui/PanelIcon, the
// right half filled), "Show the panel" — the other half of the panel's own
// "Hide the panel" (shell/workspace/panel/FrameViews). Exactly one of the two
// is on screen; the button never leaves its seat (owner, 2026-12-03: "sidebar
// icon should be a toggle, it shouldn't go away"). Its press opens the panel on its home
// (`openHome`: the active tab's Claude home — what the driven + and a new
// tab's "new chat" open); it is a plain button, no card.
//
// A RAIL ON THE LEFT DRIVES NOTHING (D1615; Akshil, 2026-12-11: "every hover and
// click will first open popup window, and double click will open in expanded
// sidebar on the right side"; the "Tasks on the left" preference, SPEC WS-62).
// There the rail rides the left bar and the panel stands across the window,
// on its right edge, so a ring's press is never the panel's: open or closed,
// every hover and click keeps its card beside the rail, and the panel is
// reached by a double-click or the card's own Open (`railDrives`).
import type { Task, TaskPulseTask } from "@platform/lib/api";
import { railOnLeft } from "@platform/lib/rail-side";
import { isChatDraftTask, isDraftTask } from "@shell/tasks-lib";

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
  /** A list ring's click: that task's chat — a draft's (`panelTakesDraft`)
   *  is the new chat on its target, its words in the composer (D1691). False
   *  when the task has no chat to open there (the rail then does what it
   *  always did). `first` runs
   *  just before the chat opens, once the panel will take it (the rail's
   *  place tab: the left side changes first). */
  openChat(t: TaskPulseTask, row: Task | null, first?: () => void): boolean;
  openMode(mode: string): void;
  /** The +, and the panel button while the panel is closed: the active
   *  tab's Claude home. */
  openHome(): void;
  /** The panel button while the panel is open: hide it (the panel's own
   *  "Hide the panel"). */
  hide(): void;
}

/** CAN THE PANEL OPEN THIS DRAFT (D1691)? A New task draft (`draft:<id>`):
 *  the panel's new chat on its target holds it in its box (ClaudeChat
 *  `held`, handed by held-draft-handoff), as the New task card's Open does.
 *  An unsent chat of the old `new:<file>` kind is no draft a landing holds,
 *  so it keeps its New task card. */
export function panelTakesDraft(row: Pick<Task, "kind" | "draft_kind" | "draft_id"> | null | undefined): boolean {
  return !!row && isDraftTask(row) && !isChatDraftTask(row) && !!row.draft_id;
}

/** Does the panel show this task's chat? */
export function panelShowsTask(shows: RailPanelShows, t: Pick<TaskPulseTask, "key" | "session_id">): boolean {
  if (shows.kind !== "chat") return false;
  if (shows.sessionId) return t.session_id === shows.sessionId;
  return !!shows.queued && t.key === "pending:" + shows.queued;
}

/** THE PANEL A RAIL'S CLICKS DRIVE: the one it was handed — none while it is
 *  closed (WS-41: the clicks keep their cards), and none for a rail on the
 *  LEFT, whose panel stands across the window (header: popup first). */
export function railDrives(panel: RailPanel): RailPanel | undefined {
  if (railOnLeft()) return undefined;
  return panel.open ? panel : undefined;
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
