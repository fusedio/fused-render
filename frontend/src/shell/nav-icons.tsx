// THE LEFT SIDEBAR'S BOTS AND TASKS GLYPHS (GlobalSidebar), and the Git
// template's glyph the tab strip and the task head's git menu wear — in one
// place so each surface wears the very same mark rather than a lookalike.
import { ListTodo } from "lucide-react";

// Bot head (lucide `bot`) — the Bots page (/bots): browser bots, each driving
// its own Chrome window.
export const BOTS_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 8V4H8" />
    <rect width="16" height="12" x="4" y="8" rx="2" />
    <path d="M2 14h2" />
    <path d="M20 14h2" />
    <path d="M15 13v2" />
    <path d="M9 13v2" />
  </svg>
);

// A to-do list (lucide ListTodo, sized like the hand-drawn icons around it):
// Tasks is the page about work, and the app page's Tasks tab wears the same
// glyph (shell/AppPage.tsx) so the two read as one thing. Was a clock while the
// page was "Scheduled".
export const TASKS_ICON = <ListTodo size={16} strokeWidth={2} aria-hidden="true" />;

// The Git template's own glyph (fused_render/templates/git/icon.svg), inline
// at 16px (owner, 2026-11-10).
export const GIT_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 6v12" />
    <path d="M18 9a9 9 0 0 1-9 9" />
    <circle cx="6" cy="4" r="2.6" />
    <circle cx="18" cy="6" r="2.6" />
    <circle cx="6" cy="20" r="2.6" />
  </svg>
);
