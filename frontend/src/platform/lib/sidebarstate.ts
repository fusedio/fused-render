// Sidebar chrome state — width + collapsed flag, the `sidebar` field of the
// server-held layout document (ui-layout.ts, D1386), read synchronously off
// that module's cache.
//
// THE SIDEBAR IS ALWAYS THE RAIL now (owner, 2026-12-03: "we cannot expand
// the sidebar, it will always be left rail"; platform/ui/sidebar/SidebarFrame
// does not read this store): nothing drags it, expands it or collapses it.
// What is left reads it for the room the sidebar takes — the task peek's
// make-room sums (shell/task-peek-store, which never touches it from a frame)
// and Home's preview box (shell/onboarding/HomeLive) — and a workspace host
// reads the rail's 48px whatever is saved (`getSidebarState`).
import {
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  getUiLayout,
  patchUiLayout,
  subscribeUiLayout,
} from "./ui-layout";
import { isWorkspaceHost } from "./workspace-bridge";

// The document's own bounds (ui-layout.ts, mirrored by the server's validator).
const SIDEBAR_MIN_WIDTH = SIDEBAR_WIDTH_MIN;
const SIDEBAR_MAX_WIDTH = SIDEBAR_WIDTH_MAX;
const SIDEBAR_DEFAULT_WIDTH = SIDEBAR_WIDTH_DEFAULT;

// What the sidebar occupies — the icon rail. Duplicated as a literal in
// `#sidebar.sidebar-collapsed` (styles/sidebar.css, where the 48 is argued); it
// is here as well because the make-room sums and the rail's tooltip do
// arithmetic on it, and reading a width back out of a stylesheet to do that is
// worse than one number written down twice with a note at each end.
export const SIDEBAR_RAIL_WIDTH = 48;

export interface SidebarState {
  width: number;
  collapsed: boolean;
}

/** The PERSISTED state, as the layout document holds it. Distinct from
 *  `getSidebarState()`, the live one: the task peek's auto-collapse moves it
 *  without writing here. */
export function loadSidebarState(): SidebarState {
  const stored = getUiLayout().sidebar;
  if (!stored) return { width: SIDEBAR_DEFAULT_WIDTH, collapsed: false };
  const width = Number.isFinite(stored.width)
    ? Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, stored.width))
    : SIDEBAR_DEFAULT_WIDTH;
  return { width, collapsed: stored.collapsed === true };
}

export function saveSidebarState(state: SidebarState): void {
  // Rounded and clamped HERE, not trusted to the caller: a drag ends on a
  // fractional pixel, and the server 400s anything but an int in bounds.
  const sidebar = {
    width: Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, state.width))),
    collapsed: state.collapsed,
  };
  patchUiLayout((d) => ({ ...d, sidebar }));
}

// --- Shared live state ------------------------------------------------------
// One store, one layout: every reader sees the same value.
let current: SidebarState | null = null;
// What `current` was seeded from, by identity — so a late layout hydrate (one
// that missed the boot's 2 s bound, ui-layout.ts) can tell "still showing the
// defaults it seeded" from "moved since, by the peek's auto-collapse",
// and re-seed only the former.
let seeded: SidebarState | null = null;
const listeners = new Set<() => void>();

// A WORKSPACE HOST'S SIDEBAR IS THE RAIL. Read as collapsed here, once, so
// every reader in a host — the task peek's make-room sums, Home's preview
// box — sees the rail's 48px and none of them can move it: `setSidebarState`
// below is a no-op in a host, and nothing is written. A window is a host or
// not for its whole life (workspace-bridge), marked before the first render,
// so this never flips under a mounted reader.
let railView: { from: SidebarState; view: SidebarState } | null = null;

function live(): SidebarState {
  if (current === null) current = seeded = loadSidebarState();
  return current;
}

export function getSidebarState(): SidebarState {
  const s = live();
  if (!isWorkspaceHost() || s.collapsed) return s;
  // One object per underlying state: `useSyncExternalStore` compares by
  // identity, and a fresh object each read would loop.
  if (railView?.from !== s) railView = { from: s, view: { ...s, collapsed: true } };
  return railView.view;
}

subscribeUiLayout(() => {
  if (current === null || current !== seeded) return;
  // Any field of the document notifies; only a sidebar change re-seeds.
  const fresh = loadSidebarState();
  if (fresh.width === seeded.width && fresh.collapsed === seeded.collapsed) return;
  current = seeded = fresh;
  listeners.forEach((fn) => fn());
});

// `persist` false moves the live state without writing the document (the
// task peek's auto-collapse).
export function setSidebarState(
  next: SidebarState | ((s: SidebarState) => SidebarState),
  persist = true
): void {
  // A host's sidebar does not move (`getSidebarState`): no task-peek
  // auto-collapse — and nothing written.
  if (isWorkspaceHost()) return;
  const prev = getSidebarState();
  const value = typeof next === "function" ? next(prev) : next;
  if (value === prev) return;
  current = value;
  if (persist) saveSidebarState(value);
  listeners.forEach((fn) => fn());
}

export function subscribeSidebarState(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
