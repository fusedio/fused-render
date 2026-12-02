// THE SETTINGS MENU'S ENTRIES, in one place: the sidebar's bottom Settings
// trigger draws them as its pop-up (GlobalSidebar `PreferencesPopover`), and
// the tab strip's + menu draws the same list behind its Settings row
// (shell/workspace/NewTabMenu; owner, 2026-12-01: "settings only opens
// preferences? check settings in the left side menu"). One list, so a page
// added to one is in the other.
import type { ReactNode } from "react";
import { Plug, Sparkles } from "lucide-react";
import { ClaudeMark } from "@platform/ui/ClaudeMark";
import { CanvasIcon } from "@platform/ui/NodeTypeIcons";
import { TOURS, startTour } from "@platform/lib/tours";
import { ONBOARDING_PATH } from "@shell/onboarding/state";
import { openShortcutsSheet } from "@platform/ui/ShortcutsOverlay";

export const TEMPLATES_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="3" width="7" height="7" rx="1" />
    <rect x="14" y="3" width="7" height="7" rx="1" />
    <rect x="3" y="14" width="7" height="7" rx="1" />
    <rect x="14" y="14" width="7" height="7" rx="1" />
  </svg>
);

// The Claude mark, as Preferences' Claude Code group draws it (scale 0.85: the
// mark fills its 512 box edge to edge, lucide's icons carry ~2px of padding):
// the Claude Code page, where plugins, MCP servers and memory are edited.
export const CLAUDE_CODE_ICON = (
  <ClaudeMark className="scale-[0.85]" style={{ width: 16, height: 16 }} />
);

// Skills have their own page: what the coding CLIs on this machine read.
export const SKILLS_ICON = <Sparkles size={16} strokeWidth={2} aria-hidden="true" />;

// The plug Preferences draws beside its Integrations page.
export const INTEGRATIONS_ICON = <Plug size={16} strokeWidth={2} aria-hidden="true" />;

// Connected nodes: a canvas is a graph of UDFs.
export const CANVASES_ICON = <CanvasIcon size={16} />;

export const PREFERENCES_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
  </svg>
);

// A circled question mark — the app's one help affordance, and what a reader
// looks for when they want the walkthrough back.
export const TOURS_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9" />
    <path d="M9.4 9.2a2.7 2.7 0 1 1 3.4 2.6v1.6" />
    <circle cx="12.8" cy="16.8" r="0.6" fill="currentColor" stroke="none" />
  </svg>
);

export interface PrefsMenuEntry {
  /** Where the entry goes — or, for an `onPick` entry, a stable key that also
      says where its subject lives (the tours have no page of their own). */
  href: string;
  label: string;
  /** Optional, because a flyout of plain titles (the tours) has none: the icon
      column is reserved per group, so those rows sit flush instead of behind an
      empty gutter — the same rule ContextMenu's `showIcon` applies. */
  icon?: ReactNode;
  extra?: ReactNode;
  /** Run this instead of navigating to `href` — the tour entries replay a
      walkthrough in place rather than going anywhere. */
  onPick?: () => void;
  /** Drawn but inert: an entry that has nothing to do right now takes no
      press (no current caller sets it; the update row that did is gone). */
  disabled?: boolean;
  /** A one-level flyout hung off this row (Tours). Its own entries never carry
      a `submenu` of their own — one level, like ContextMenu's. */
  submenu?: PrefsMenuEntry[];
}

/** Everything that is not primary nav: the settings pages, then the Help
 *  flyout. Same gates as ever — an entry a machine can't use stays hidden. */
export function settingsMenuEntries(canvasesEnabled: boolean): (PrefsMenuEntry | "separator")[] {
  const menuEntries: (PrefsMenuEntry | "separator")[] = [];
  menuEntries.push({ href: "/templates", label: "Templates", icon: TEMPLATES_ICON });
  menuEntries.push(
    // No /tasks entry here on purpose: Tasks is primary nav now (see the
    // rail below). Listing the same route in the menu too would light the Tasks
    // row and the Preferences trigger at once, since `prefsActive` treats every
    // menu href as "you are on one of my pages" — the same double-selection the
    // Home comment above rejects.
    // Gated on the FEATURE only (D427), not on the account: the page explains a
    // CLI-missing / signed-out state itself, so the entry is what "there is a
    // thing here you could set up" looks like — and the whole point of the
    // preference is that a machine which has not turned Canvases on is not
    // shown it anywhere. The Canvases SECTION below takes the same gate since
    // 2026-10-22; this entry stays because the menu is where someone looks
    // for a named destination.
    ...(canvasesEnabled
      ? [{ href: "/canvases", label: "Canvases", icon: CANVASES_ICON }]
      : []),
    // No /ai-models entry either, and unlike Canvases it is dropped outright:
    // its primary row is ungated, so a menu copy would only ever be the
    // double-selection the Tasks note rejects.
    // Skills and Claude Code are settings-weight pages, so they live here and
    // not in the primary nav; listing them in both would light the row and
    // the trigger at once, as the Tasks note above says.
    { href: "/skills", label: "Skills", icon: SKILLS_ICON },
    { href: "/claude-config", label: "Claude Code", icon: CLAUDE_CODE_ICON },
    // A quick way to one Preferences page (owner, 2026-11-27): Fused
    // Workbench and the connectors are what people open Preferences for most.
    // Its href carries a query, so it never matches `pathname` below: on that
    // page the trigger is lit by the Preferences entry.
    { href: "/preferences?tab=integrations", label: "Integrations", icon: INTEGRATIONS_ICON },
    { href: "/preferences", label: "Preferences", icon: PREFERENCES_ICON }
  );
  // The tour replays, at the menu's tail, behind ONE row: four sibling entries
  // each prefixed "Tour: " repeated the category name in every line and made a
  // short settings menu twice as long as its actual destinations. Nested, the
  // menu reads as its pages plus one help affordance, and the four titles are
  // just titles.
  //
  // Picking one runs it against the DOM on screen NOW — steps whose targets
  // aren't there drop out (presentSteps), seen keys are ignored: this is the
  // deliberate ask. From a route the tour is not about, startTour goes to its
  // `startPath` first and waits for the page's chrome.
  menuEntries.push("separator");
  menuEntries.push({
    href: "/preferences#tours",
    // "Help", not "Tours": what a stuck reader scans a settings menu for is
    // help — the walkthroughs are what the row holds, not what it is named.
    label: "Help",
    icon: TOURS_ICON,
    submenu: [
      // The first-run wizard, on demand — its own page (shell/onboarding).
      // Reopening touches neither flag until the user finishes or closes it.
      { href: ONBOARDING_PATH, label: "Setup wizard" },
      // The keyboard cheat sheet (owner, 2026-12-02: it "will lose its cmd + k
      // and will be mentioned in settings preferences" — ⌘K is the in-app
      // search's, SPEC §57). Drawn by this document's App, once the menu is
      // gone, as a tour waits for it.
      {
        href: "/preferences#keyboard-shortcuts",
        label: "Keyboard shortcuts",
        onPick: () => requestAnimationFrame(() => openShortcutsSheet()),
      },
      ...TOURS.map((tour) => ({
        href: `/preferences#tour-${tour.id}`,
        label: tour.title,
        // Next frame, not now: driver.js measures its highlight the moment it is
        // told to drive, and closing the menu only queues the unmount — it is
        // still over the sidebar rows some tours point at until React has painted
        // without it.
        onPick: () => requestAnimationFrame(() => startTour(tour)),
      })),
    ],
  });
  return menuEntries;
}
