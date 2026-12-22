// The Preferences page's table of contents: every setting it shows, which
// group and section it sits in, and the words a search finds it by.
//
// PURE DATA, no React. The page renders a group by walking this list in
// order, and the search box matches against the same list, so a setting can
// never be findable but missing from its group (or the reverse). Each id
// below has exactly one control in `settings/controls.tsx`; the
// `CONTROLS` map there is typed against `SettingId` so a row added here
// without a control is a type error, not a blank card.
//
// GROUPS ARE NAMED BY WHAT A READER IS LOOKING FOR, not by which part of the
// codebase owns the flag. The page used to be one "Render preferences" tab of
// twenty sections in the order their flags shipped; the audit that replaced it
// is the design artifact claude.ai/artifact/NdzDR2rpNpFU3yBgQd5sJk.
//
// SECTIONS: a group with one section draws no section heading (the group's
// title already names it), and a section of one row is merged into a
// neighbour rather than drawn as a card of its own (2026-11-20). Rows that
// only pointed at another page ("Set elsewhere") were dropped then too.
import type { Prefs } from "@platform/lib/api";

// URL ids. Three keep the `?tab=` value their old tab had (`ai`, `indexing`,
// `lan`), so every link already pointing at one — the explorer's "index is
// off" card, a new-device notification, AGENT_PREFS_URL, the server's
// index-scan job page — still lands in the right place. `general` is the
// default and has the clean URL, the way "render" did. `account` (the old
// Accounts tab) reads as `integrations` — see `resolveGroup`.
export type GroupId =
  | "general"
  | "features"
  | "ai"
  | "claude-cli"
  | "tasks"
  | "apps"
  | "indexing"
  | "lan"
  | "integrations"
  | "advanced";

// THE NAV IS SECTIONED BY WHAT THE SETTING CHANGES: the app itself, the
// coding agents and the sessions they run, the apps and files you work on,
// and the developer tools for when something breaks. A heading never repeats
// the one page under it, and a page is named for what is on it. A group
// belongs to exactly one section; a section with no visible group is not
// drawn.
export type NavSectionId = "app" | "agents" | "apps" | "developer";

export interface NavSection {
  id: NavSectionId;
  label: string;
}

export const NAV_SECTIONS: readonly NavSection[] = [
  { id: "app", label: "App" },
  { id: "agents", label: "Agents" },
  { id: "apps", label: "Apps & files" },
  { id: "developer", label: "Developer" },
];

export interface SettingsGroup {
  id: GroupId;
  label: string;
  /** A line under the group's title — only where it says something the
   *  title does not ("General: how the app looks…" was a definition). */
  blurb?: string;
  nav: NavSectionId;
  /** Worn beside the group's title on its page. */
  badge?: "Beta";
}

// In nav order: the sections above, and the groups inside each.
export const GROUPS: readonly SettingsGroup[] = [
  { id: "general", nav: "app", label: "General" },
  // INTEGRATIONS (owner, 2026-11-27): Accounts, Fused Workbench and Connections
  // are one page. Fused Workbench comes first as plain rows (the switch, which
  // is also Canvases, then one row per environment and the on-prem proxy);
  // under it the Connectors grid, a card per service, Hugging Face among them
  // (shell/Preferences.tsx draws the page, shell/Connections.tsx the grid).
  // The old `?tab=` names still land here: see `resolveGroup`.
  { id: "integrations", nav: "app", label: "Integrations" },
  {
    id: "features",
    nav: "app",
    label: "Experimental flags",
    badge: "Beta",
    blurb: "Still settling, and off until you turn them on.",
  },
  { id: "ai", nav: "agents", label: "Coding agents" },
  { id: "tasks", nav: "agents", label: "Chats & tasks" },
  {
    id: "claude-cli",
    nav: "agents",
    label: "Claude Code",
    blurb: "Keys in Claude Code's settings.json, read by every Claude session Fused Render runs.",
  },
  { id: "apps", nav: "apps", label: "Sharing & sync" },
  { id: "indexing", nav: "apps", label: "File index" },
  { id: "lan", nav: "apps", label: "Phone access" },
  { id: "advanced", nav: "developer", label: "Debugging" },
]

/** The Integrations section drawn as a grid of cards, not as rows. */
export const CONNECTORS_SECTION = "Connectors";

/** The Integrations section drawn as environment cards and pages
 *  (settings/workbench.tsx), not as rows; its entries are what search finds. */
export const WORKBENCH_SECTION = "Fused Workbench";

export interface SettingEntry {
  id: string;
  group: GroupId;
  section: string;
  label: string;
  /** What the setting does, shown behind the ⓘ beside its label. Empty when
   *  the label says it all (Appearance) — no ⓘ is drawn then. */
  description: string;
  /** Show the description under the label instead of behind an ⓘ: a row
   *  that is a message, not a control (Claude Code isn't installed). */
  inlineDescription?: true;
  /** Extra words a search should find this by: synonyms, the old name, the
   *  thing a reader would type rather than what the label says. */
  keywords: string;
  /** Marked with a macOS badge; also hidden off a Mac when `available` does
   *  not already answer for it. */
  macOnly?: true;
  badge?: "Beta";
  /** Drawn indented under the row above it — a setting that only means
   *  something while its parent is on. */
  child?: true;
  /** A heading inside a section: small caps, the rows under it its
   *  children. It may still carry a control (On-prem's Add deployment). */
  heading?: true;
  /** The setting this one needs on. While it is off the row is left out of
   *  its group, but search still finds it — drawn inert, saying which
   *  setting to turn on (see `parentOff`). */
  parent?: { id: string; on: (prefs: Prefs) => boolean };
  /** Whether the running app can honour this at all (a server-reported
   *  capability). Absent = always. */
  available?: (ctx: SettingsContext) => boolean;
  /** A device capability the row depends on. When the server lists it under
   *  `prefs.unavailable`, the row stays visible but disabled, with the reason
   *  in place of its status line (see `unavailableReason`). Unlike `available`,
   *  which hides a row for logic, this is for "this machine lacks it". */
  needs?: DeviceFeature;
}

/** The keys of `prefs.unavailable` (fused_render/shell/prefs.py). */
export type DeviceFeature = "index" | "hf" | "fused" | "update" | "native_windows" | "terminal";

export interface SettingsContext {
  prefs: Prefs;
  mac: boolean;
  /** GET /api/claude-config/status: ~/.claude exists on this machine. */
  claudeConfig: boolean;
}

const claudeMissing = ({ claudeConfig }: SettingsContext) => !claudeConfig;

/** Two or more Fused environments turned on: only then is there a default to
 *  choose, so only then is the Default environment row drawn (and the S3
 *  page's environment name a link to it). */
export const hasEnvChoice = (prefs: Prefs): boolean => (prefs.workbench?.enabled ?? []).length >= 2;

/** The Default environment row, for a page that names the default. */
export const DEFAULT_ENV_PREFS_URL = "/preferences?tab=integrations&s=workbench-default";

const ENTRIES = [
  // ── General ──────────────────────────────────────────────────────────────
  {
    id: "appearance",
    group: "general",
    section: "Appearance",
    label: "Appearance",
    description: "",
    keywords: "dark mode light night theme colour color system",
  },
  {
    id: "theme",
    group: "general",
    section: "Appearance",
    label: "Colour theme",
    description: "",
    keywords: "theme palette contrast high-contrast midnight nord gruvbox omarchy color accessibility",
  },
  {
    // D1683: on by default; the decorations show only Dec 1 – Jan 7.
    id: "holiday-decorations",
    group: "general",
    section: "Appearance",
    label: "Holiday decorations",
    description: "Snow and a Santa hat, Dec 1 – Jan 7.",
    keywords: "holiday christmas xmas snow santa hat festive season decorations winter",
  },
  {
    id: "native-windows",
    needs: "native_windows",
    group: "general",
    section: "Windows & updates",
    label: "Open in native windows",
    description: "Open apps and pages in their own app windows. Off, they open as tabs in your default browser, and any app windows already open close.",
    keywords: "browser tabs window desktop safari chrome",
  },
  {
    // THE IN-APP SEARCH'S KEY (SPEC §57): every platform, unlike the launcher
    // rows below (the native panel is the Mac app's alone).
    id: "search-hotkey",
    group: "general",
    section: "Keyboard",
    label: "Open search",
    description: "Search apps, tasks, bots and files from anywhere in the app window. To change it, click the key and press the new combination; Esc cancels.",
    keywords: "hotkey shortcut keyboard search apps bots files command k palette",
  },
  {
    id: "launcher-hotkey",
    group: "general",
    section: "Keyboard",
    label: "Open the launcher",
    description: "A global shortcut for the search panel over your apps. To change it, click the key and press the new combination; Esc cancels.",
    keywords: "hotkey shortcut keyboard spotlight search apps bots launcher option space",
    macOnly: true,
    available: ({ prefs }) => !!prefs.launcher?.available,
  },
  {
    id: "auto-update",
    needs: "update",
    group: "general",
    section: "Windows & updates",
    label: "Download updates automatically",
    description: "In the background. You still choose when to restart.",
    keywords: "update upgrade version download install auto release check now",
  },
  {
    id: "rollback",
    needs: "update",
    group: "general",
    section: "Windows & updates",
    label: "Roll back",
    description: "Go back to one of the last three releases. Updates pause until a newer release ships.",
    keywords: "rollback roll back downgrade previous older version revert undo release",
  },

  // ── Coding agents ────────────────────────────────────────────────────────
  {
    id: "agent-claude",
    group: "ai",
    section: "Agents",
    label: "Claude Code",
    description: "",
    keywords: "claude anthropic agent backend cli sign in login",
  },
  {
    id: "agent-copilot",
    group: "ai",
    section: "Agents",
    label: "GitHub Copilot CLI",
    description: "",
    keywords: "github copilot agent backend cli sign in login",
  },
  {
    id: "agent-codex",
    group: "ai",
    section: "Agents",
    label: "OpenAI Codex CLI",
    description: "",
    keywords: "openai codex chatgpt gpt agent backend cli sign in login",
  },
  {
    id: "agent-gemini",
    group: "ai",
    section: "Agents",
    label: "Google Gemini CLI",
    description: "",
    keywords: "google gemini agent backend cli sign in login api key",
  },
  {
    id: "agent-opencode",
    group: "ai",
    section: "Agents",
    label: "OpenCode",
    description: "",
    keywords: "opencode open code agent backend cli sign in login api key local model provider",
  },
  {
    id: "agent-cursor",
    group: "ai",
    section: "Agents",
    label: "Cursor CLI",
    description: "",
    keywords: "cursor cursor-agent anysphere agent backend cli sign in login api key",
  },
  {
    id: "agent-default",
    group: "ai",
    section: "Agents",
    label: "Default for new chats and tasks",
    description: "",
    keywords: "default agent backend",
    child: true,
    // Two or more of the six on: a default only means something when there
    // is a choice to make.
    available: ({ prefs }) =>
      [prefs.agents?.claude, prefs.agents?.copilot, prefs.agents?.codex, prefs.agents?.gemini, prefs.agents?.opencode,
        prefs.agents?.cursor]
        .filter(Boolean).length >= 2,
  },

  // ── Claude Code ──────────────────────────────────────────────────────────
  // The settings.json rows are data the server ships and are spliced in at
  // runtime (settings/claude.tsx); this row is the group's only static one,
  // shown on a machine without ~/.claude.
  {
    id: "claude-cli-missing",
    group: "claude-cli",
    section: "settings.json",
    label: "Claude Code isn't installed",
    inlineDescription: true,
    description: "Install Claude Code and its settings.json keys appear here.",
    keywords: "claude code cli install settings.json",
    available: claudeMissing,
  },

  // ── Tasks ────────────────────────────────────────────────────────────────
  {
    id: "project-queue",
    group: "tasks",
    section: "Running",
    label: "One task at a time per folder",
    description: "A chat message, Run now or a scheduled message in a busy folder waits and starts as soon as the folder frees. Waiting tasks show as Queued on the Tasks page.",
    keywords: "project queue queued concurrency parallel serial",
    badge: "Beta",
  },
  {
    id: "auto-retry",
    group: "tasks",
    section: "Running",
    label: "Auto-retry blocked tasks",
    description: "Retries blocked tasks when usage is back or you switch accounts.",
    keywords: "retry blocked usage limit account seat switch automatic",
  },
  {
    id: "chat-recap",
    group: "tasks",
    section: "Summaries & notifications",
    label: "Chat recap",
    description: "When you come back to a chat, a one-line recap of what happened while you were away. One Haiku call per recap.",
    keywords: "recap summary away return fold haiku chat",
  },
  {
    id: "task-summary-titles",
    group: "tasks",
    section: "Summaries & notifications",
    label: "Stable AI titles",
    description: "A short Haiku-written title for what each task is about, refreshed a minute after each turn and every few messages.",
    keywords: "summary title name fixed stable rename ai stable haiku",
  },
  {
    id: "claude-strict-mcp",
    group: "tasks",
    section: "Running",
    label: "Lean Claude sessions",
    description: "Chats and tasks start without the MCP servers from your global Claude config and claude.ai connectors — about 200 MB less per session, so many can run at once. Plugin MCP servers still load. Scheduled runs, canvas agents and App Doctor are always lean.",
    keywords: "mcp memory connectors strict lean",
  },
  {
    id: "canvas-screenshots",
    group: "tasks",
    section: "Canvas screenshots",
    label: "Screen permission",
    description: "Native canvas screenshots take under a second, and on macOS need screen permission. Only the app's own workbench frame is captured, only on request; the picture is saved to the screenshots folder and attached to that chat, nowhere else.",
    keywords: "screenshot screen recording permission canvas capture native fast claude",
    macOnly: true,
  },
  {
    id: "canvas-screenshots-fallback",
    group: "tasks",
    section: "Canvas screenshots",
    label: "Fall back to in-canvas capture",
    description: "When a native screenshot fails, the workbench draws the canvas itself instead. Slow: 5–30 s with the canvas locked. Off by default on macOS, where allowing screen permission is the fix.",
    keywords: "screenshot fallback slow canvas capture html-to-image",
    macOnly: true,
  },
  {
    id: "claude-default-permission",
    group: "tasks",
    section: "Running",
    label: "Default approvals for new chats",
    description: "Each chat's own pick still wins and is remembered.",
    keywords: "approvals permission mode default auto plan ask accept edits",
  },
  {
    id: "claude-max-sessions",
    group: "tasks",
    section: "Running",
    label: "Concurrent Claude sessions",
    description: "Tasks beyond this many wait in the queue. Chats you start yourself are never held.",
    keywords: "concurrent sessions limit cap memory queue parallel",
  },
  {
    id: "notify-terminal",
    needs: "terminal",
    group: "tasks",
    section: "Summaries & notifications",
    label: "Notify for terminal sessions",
    description: "Also notify when a claude session you started by hand in a terminal finishes.",
    keywords: "notification notify finished terminal claude alert done",
  },

  // ── Sharing & sync ───────────────────────────────────────────────────────
  {
    id: "git-sync",
    group: "apps",
    section: "Sharing & sync",
    label: "Sync app changes with Git",
    description: "Push the app's own commits, and fast-forward when you open an app. Default branch only; nothing is merged or forced, and you're notified if a sync can't happen.",
    keywords: "git push pull commit fast-forward sync github remote auto",
  },
  // Owner 2026-10-27: what Share offers — Public link (this row), the
  // GitHub card + install link (always, since 2026-10-29) and Remix. The
  // Share button is always there (share-app-flag.ts `useAppShareOffered`);
  // .fused file export always.
  {
    id: "share-sheet",
    needs: "fused",
    group: "apps",
    section: "Sharing & sync",
    label: "Public link",
    description: "Share an app as a public link on your Fused account, from the Share button.",
    keywords: "share export link publish .fused file public download canvas account",
  },
  {
    id: "live-previews",
    group: "apps",
    section: "Sharing & sync",
    label: "Live previews in thumbnails",
    description: "Cards without a preview.png show the running app, and hovering swaps it in. Each one boots a page in the background.",
    keywords: "thumbnail preview iframe cards live hover image",
  },
  // Community: Remix on its own switch (docs/CONTRIB_LOOP.md §1), off by
  // default. The Community store and the contribution loop stopped being
  // switches on 2026-10-29 — always on, no row.
  {
    id: "contrib-remix",
    group: "apps",
    section: "Sharing & sync",
    label: "Remix",
    description: "Publish your changed version of an app as your own, credited to the original.",
    keywords: "community contribute remix fork publish credit original",
    badge: "Beta",
  },

  // ── File index ───────────────────────────────────────────────────────────
  {
    id: "indexing",
    needs: "index",
    group: "indexing",
    section: "Index",
    label: "File indexing",
    description: "Indexes file names, sizes and dates (never contents) so searching a folder is instant. Off, search walks folders live.",
    keywords: "index search scan spotlight files find",
  },
  {
    id: "ranked-search",
    needs: "index",
    group: "indexing",
    section: "Index",
    label: "Rank results by relevance",
    description: "Best matches first. Off, matches are listed shallowest-first, then alphabetically.",
    keywords: "search ranking relevance order sort",
  },
  {
    id: "low-impact",
    needs: "index",
    group: "indexing",
    section: "Index",
    label: "Low-impact indexing",
    description: "For a busy machine: longer waits before rescans and one worker at a time. Results may lag a minute or two.",
    keywords: "battery cpu background slow priority fan quiet",
  },
  {
    id: "skipped-folders",
    needs: "index",
    group: "indexing",
    section: "Index",
    label: "Skipped folders",
    description: "The index never looks inside these, such as dependency and build caches.",
    keywords: "ignore exclude skip node_modules gitignore rules",
  },
  {
    id: "rebuild-index",
    needs: "index",
    group: "indexing",
    section: "Index",
    label: "Rebuild the index",
    description: "Re-index picks up changes. Full scan starts over. Delete removes the index; search walks folders until the next scan.",
    keywords: "reindex rescan delete rebuild reset full scan",
  },
  {
    id: "monitor",
    group: "general",
    section: "Tools",
    label: "Process monitor",
    description: "A System chip in the status bar with this app's CPU and memory use, and a live Monitor page.",
    keywords: "cpu memory ram process system activity performance",
  },
  {
    id: "reader",
    group: "general",
    section: "Tools",
    label: "Reader",
    description: "Reads text files and PDFs aloud.",
    keywords: "read aloud speech tts listen accessibility pdf voice",
  },
  // ── Experimental flags ─────────────────────────────────────────────────────────────
  {
    id: "chromium-windows",
    group: "features",
    section: "Other",
    label: "Chromium engine for windows",
    description: "New app windows use Chromium instead of the system WebKit view — faster for heavy apps. The menu-bar dock, launcher and pinned popover always use WebKit.",
    keywords: "chromium cef webkit engine rendering performance blink",
    macOnly: true,
    available: ({ prefs }) => !!prefs.chromium_windows?.available,
  },
  // BROWSER TABS (SPEC §58, D1578): web links as tabs of the window, each
  // drawn by a second web view. It lives in the macOS app's Chromium windows
  // and the Linux app's native windows, so the row exists where either does
  // and is drawn while its switch reads on (macOS: the preference on AND the
  // engine loadable, as `ChromiumWindowsControl` checks it; Linux: native
  // windows in use). Off by default; read once per window load, so the
  // switch reloads the window.
  {
    id: "browser-tabs",
    group: "features",
    section: "Other",
    label: "Browser tabs",
    description: "Web links open as tabs in the window instead of your default browser, and the + menu opens a web page. The window reloads when you switch it.",
    keywords: "browser web tab tabs url link links github localhost dev server chromium open site page",
    available: ({ prefs }) => !!prefs.chromium_windows?.available || prefs.browser_tabs?.linux === true,
    child: true,
    parent: {
      id: "chromium-windows",
      on: (prefs) =>
        prefs.browser_tabs?.linux === true ||
        (prefs.chromium_windows?.enabled === true && prefs.chromium_windows.engine?.state === "ready"),
    },
  },
  // LEARN FROM MY BROWSING (D1747, BT-20): the Browser expert learns how the
  // person uses sites from their own browsing in browser tabs, passively. On
  // by default; drawn and in force only while Browser tabs is on.
  {
    id: "browser-learn",
    group: "features",
    section: "Other",
    label: "Learn from my browsing",
    description: "The Browser expert learns how you use sites from what you click and where you go in browser tabs. Never what you type.",
    keywords: "browser learn watch expert patterns habits sites memory",
    macOnly: true,
    available: ({ prefs }) => !!prefs.chromium_windows?.available,
    child: true,
    // Its parent's own row is drawn only while the engine is on and ready.
    parent: {
      id: "browser-tabs",
      on: (prefs) =>
        prefs.browser_tabs?.enabled === true &&
        prefs.chromium_windows?.enabled === true &&
        prefs.chromium_windows.engine?.state === "ready",
    },
  },
  // SUGGESTION PILLS (D1780, BT-25): one row of prompts above the panel
  // chat's composer, from the person's own browsing and Claude's general
  // knowledge of a site. On by default; drawn and in force only while
  // Browser tabs is on.
  {
    id: "browser-pills",
    group: "features",
    section: "Other",
    label: "Suggestion pills",
    description: "Quick suggestions above the chat box, from the sites you use and the page you are on. A small model sees only the site, page title and kind, never the page's text or what you type.",
    keywords: "browser suggestions pills quick actions prompts chips ideas habits",
    macOnly: true,
    available: ({ prefs }) => !!prefs.chromium_windows?.available,
    child: true,
    parent: {
      id: "browser-tabs",
      on: (prefs) =>
        prefs.browser_tabs?.enabled === true &&
        prefs.chromium_windows?.enabled === true &&
        prefs.chromium_windows.engine?.state === "ready",
    },
  },
  // LISTEN TO CALLS (D1781, BT-26): a browser tab's bar offers Listen;
  // while a tab's switch is on Claude transcribes its call on this Mac. Off
  // by default; drawn and in force only while Browser tabs is on.
  {
    id: "browser-listen",
    group: "features",
    section: "Other",
    label: "Listen to calls in browser tabs",
    description: "A browser tab's bar offers Listen: Claude hears the call and your microphone and transcribes them on this Mac. Off until you turn it on in a tab.",
    keywords: "browser listen call meet meeting transcribe transcript audio microphone hear",
    macOnly: true,
    available: ({ prefs }) => !!prefs.chromium_windows?.available,
    child: true,
    parent: {
      id: "browser-tabs",
      on: (prefs) =>
        prefs.browser_tabs?.enabled === true &&
        prefs.chromium_windows?.enabled === true &&
        prefs.chromium_windows.engine?.state === "ready",
    },
  },
  // REMEMBER VOICES (D1799, BT-33): a voice signature of the people on a
  // call is other people's biometric data, so off by default; the list and
  // Forget live in the row. Names from the page never need it.
  {
    id: "browser-listen-voices",
    group: "features",
    section: "Other",
    label: "Remember voices across calls",
    description: "Keeps a voice signature of the people you talk to, so later calls can name them: on this Mac only, never the audio, never sent anywhere. Remembering someone's voice may need their consent where you live.",
    keywords: "browser listen call voice voices signature fingerprint speaker who is speaking remember forget biometric consent",
    macOnly: true,
    available: ({ prefs }) => !!prefs.chromium_windows?.available,
    child: true,
    parent: {
      id: "browser-tabs",
      on: (prefs) =>
        prefs.browser_tabs?.enabled === true &&
        prefs.chromium_windows?.enabled === true &&
        prefs.chromium_windows.engine?.state === "ready",
    },
  },
  // CALL PILLS (D1782, BT-27): while a tab's Listen switch is on, a question
  // or request on the call proposes pills that lead the row. On by default;
  // in force only with Suggestion pills and Listen on too.
  {
    id: "browser-live-pills",
    group: "features",
    section: "Other",
    label: "Suggestions from calls",
    description: "While Claude listens to a call, a question or request from the others brings quick suggestions: something to look up, or a short answer. The call's last minute of text goes to a small model only while Listen is on in that tab. Needs Suggestion pills and Listen on.",
    keywords: "browser call meet meeting suggestions pills live answer question listen transcript",
    macOnly: true,
    available: ({ prefs }) => !!prefs.chromium_windows?.available,
    child: true,
    parent: {
      id: "browser-tabs",
      on: (prefs) =>
        prefs.browser_tabs?.enabled === true &&
        prefs.chromium_windows?.enabled === true &&
        prefs.chromium_windows.engine?.state === "ready",
    },
  },
  // ANSWERS ON CALLS (D1791, BT-34): a question asked on a call that the
  // person's own files could answer is answered by the tab's chat and shown
  // over the page. On by default; in force only with Suggestion pills,
  // Listen and Suggestions from calls on too.
  {
    id: "browser-call-answers",
    group: "features",
    section: "Other",
    label: "Answer questions on calls",
    description: "While Claude listens to a call, a question from the others that your files, notes or earlier chats could answer is answered in the tab's chat and shown in a small card over the page. The call's last minute of text goes to a small model and into that chat only while Listen is on in that tab. Needs Suggestions from calls on.",
    keywords: "browser call meet meeting answer question listen active listening card overlay",
    macOnly: true,
    available: ({ prefs }) => !!prefs.chromium_windows?.available,
    child: true,
    parent: {
      id: "browser-tabs",
      on: (prefs) =>
        prefs.browser_tabs?.enabled === true &&
        prefs.chromium_windows?.enabled === true &&
        prefs.chromium_windows.engine?.state === "ready",
    },
  },
  // CALL LOOKUPS (D1798): how a call question's breakout looks things up —
  // its model, the person's connected tools, the wake word, the shared screen.
  {
    id: "browser-call-lookup-model",
    group: "features",
    section: "Other",
    label: "Call lookups use",
    description: "The model a call question's breakout looks the answer up with. Fast (Haiku) answers sooner; Smarter (Sonnet) reads more carefully.",
    keywords: "browser call meet lookup model haiku sonnet fast smarter answer breakout",
    macOnly: true,
    available: ({ prefs }) => !!prefs.chromium_windows?.available,
    child: true,
    parent: {
      id: "browser-tabs",
      on: (prefs) =>
        prefs.browser_tabs?.enabled === true &&
        prefs.chromium_windows?.enabled === true &&
        prefs.chromium_windows.engine?.state === "ready",
    },
  },
  {
    id: "browser-call-lookup-tools",
    group: "features",
    section: "Other",
    label: "Let call lookups use my connected tools",
    description: "A call question's breakout may read from your connected tools (their read tools only), besides your files, notes and chats.",
    keywords: "browser call meet lookup tools mcp connected connectors answer breakout",
    macOnly: true,
    available: ({ prefs }) => !!prefs.chromium_windows?.available,
    child: true,
    parent: {
      id: "browser-tabs",
      on: (prefs) =>
        prefs.browser_tabs?.enabled === true &&
        prefs.chromium_windows?.enabled === true &&
        prefs.chromium_windows.engine?.state === "ready",
    },
  },
  {
    id: "browser-call-wake",
    group: "features",
    section: "Other",
    label: "Answer when I say 'Claude, …' on a call",
    description: "While Claude listens to a call and your microphone is live in it, what you say after “Claude,” is looked up in its own breakout. Nothing is said on the call.",
    keywords: "browser call meet wake word claude voice ask answer breakout",
    macOnly: true,
    available: ({ prefs }) => !!prefs.chromium_windows?.available,
    child: true,
    parent: {
      id: "browser-tabs",
      on: (prefs) =>
        prefs.browser_tabs?.enabled === true &&
        prefs.chromium_windows?.enabled === true &&
        prefs.chromium_windows.engine?.state === "ready",
    },
  },
  {
    id: "browser-call-screen",
    group: "features",
    section: "Other",
    label: "Look at what's shared on calls",
    description: "While Claude listens to a call, a settled change of the shared screen is read once into a short line, so answers can use what is on screen. Nothing is kept as a picture.",
    keywords: "browser call meet screen share shared screenshot image look answer",
    macOnly: true,
    available: ({ prefs }) => !!prefs.chromium_windows?.available,
    child: true,
    parent: {
      id: "browser-tabs",
      on: (prefs) =>
        prefs.browser_tabs?.enabled === true &&
        prefs.chromium_windows?.enabled === true &&
        prefs.chromium_windows.engine?.state === "ready",
    },
  },
  // MEETING NOTES (D1792, BT-35): when listening ends after a couple of
  // minutes, the tab's chat summarises the call and the notes are saved
  // beside the transcript. On by default; needs Listen on.
  {
    id: "browser-call-notes",
    group: "features",
    section: "Other",
    label: "Meeting notes after calls",
    description: "When Claude stops listening to a call that lasted a couple of minutes or more, the tab's chat writes a summary in points (decisions, action items, open questions) and the notes are saved beside the call's transcript. Needs Listen on.",
    keywords: "browser call meet meeting notes summary minutes action items transcript listen",
    macOnly: true,
    available: ({ prefs }) => !!prefs.chromium_windows?.available,
    child: true,
    parent: {
      id: "browser-tabs",
      on: (prefs) =>
        prefs.browser_tabs?.enabled === true &&
        prefs.chromium_windows?.enabled === true &&
        prefs.chromium_windows.engine?.state === "ready",
    },
  },
  {
    id: "spotlight-apps",
    group: "features",
    section: "Other",
    label: "Show apps in Spotlight",
    description: "Open apps in ~/Fused/app from Spotlight (⌘Space), Launchpad and the Dock. A launcher for each app lives in ~/Applications/Fused Apps. Off removes them.",
    keywords: "spotlight command space launchpad dock applications raycast alfred search",
    macOnly: true,
    available: ({ prefs }) => !!prefs.spotlight_apps?.available,
  },

  // ── Phone access ─────────────────────────────────────────────────────────
  {
    id: "lan",
    group: "lan",
    section: "Local network",
    label: "Share my apps on this Wi-Fi",
    description: "Only devices you pair with the code get in. A paired device can open and run your apps and read or change their files; nothing else on this computer is reachable.",
    keywords: "lan wifi phone iphone network qr pair mobile local devices revoke",
  },
  // AWAY ACCESS (docs/REMOTE_ACCESS.md): the same listener, reached off the
  // Wi-Fi over the computer's tailnet. Pairing still happens on the Wi-Fi.
  {
    id: "lan-remote",
    group: "lan",
    section: "Local network",
    label: "Also reachable away from this Wi-Fi",
    description: "Paired phones can open your apps from anywhere while this computer is on, over your Tailscale network. Both this computer and the phone need Tailscale, signed in to the same account. Pairing a new phone still needs the same Wi-Fi.",
    keywords: "remote away internet anywhere tailscale vpn cellular outside travel",
    child: true,
    parent: { id: "lan", on: (prefs) => prefs.lan?.enabled === true },
  },


  // ── Fused Workbench ──────────────────────────────────────────────────────
  // ONE SWITCH (owner, 2026-11-26): turning Fused Workbench on is turning
  // Canvases on — the row keeps the `canvases` id and the `canvases_enabled`
  // pref, so an install that had the old Experimental flag on has Workbench
  // on. Everything below it waits for it.
  {
    id: "canvases",
    needs: "fused",
    group: "integrations",
    section: "Fused Workbench",
    label: "Enable Fused Workbench",
    description: "Adds Canvases to the sidebar — your Fused Workbench canvases, opened locally with the live workbench embedded — and the environments below to sign in to.",
    keywords: "fused workbench canvas canvases udf enable turn on integration sidebar",
  },
  // DRAWN AS CARDS (owner, 2026-12-11): settings/workbench.tsx draws this
  // section — a card per environment and a page per environment — so the
  // rows below are what search finds and what `?s=` links name (an
  // environment's opens its page). The hierarchy they describe still holds.
  // HIERARCHY (owner, 2026-12-07): under the switch, two headings — Fused
  // (its own cloud: prod, then the internal Unstable and Staging, which exist
  // for the page and for search only for a fused.io sign-in, fusedcli.is_staff)
  // and On-prem (every `[envs.<key>]` deployment, drawn at runtime by
  // settings/accounts.tsx `WorkbenchDeploymentsControl`). Each
  // environment row is a child of its heading: the switch turns it on, and
  // an environment that is on carries its own sign-in underneath.
  {
    id: "workbench-hosted",
    needs: "fused",
    group: "integrations",
    section: "Fused Workbench",
    label: "Fused",
    description: "Fused's own cloud. Unstable and Staging are internal and shown only when you are signed in with a fused.io account.",
    keywords: "fused hosted cloud prod production unstable staging environments",
    heading: true,
    parent: { id: "canvases", on: (prefs) => prefs.canvases?.enabled === true },
  },
  {
    id: "workbench-prod",
    needs: "fused",
    group: "integrations",
    section: "Fused Workbench",
    label: "Fused prod",
    description: "Fused at fused.io. Used by Share and Canvases. Signing in opens fused.io in your browser.",
    keywords: "fused login sign in log out account workbench environment hosted prod production fused.io cloud canvases env default",
    child: true,
    parent: { id: "canvases", on: (prefs) => prefs.canvases?.enabled === true },
  },
  {
    id: "workbench-unstable",
    needs: "fused",
    group: "integrations",
    section: "Fused Workbench",
    label: "Unstable",
    description: "Internal, Fused employees only. Fused at unstable.fused.io, on your Fused prod sign-in.",
    keywords: "fused workbench environment unstable internal staff env canvases",
    child: true,
    available: (ctx) => ctx.prefs?.workbench?.staff === true,
    parent: { id: "canvases", on: (prefs) => prefs.canvases?.enabled === true },
  },
  {
    id: "workbench-staging",
    needs: "fused",
    group: "integrations",
    section: "Fused Workbench",
    label: "Staging",
    description: "Internal, Fused employees only. Fused at staging.fused.io, on your Fused prod sign-in.",
    keywords: "fused workbench environment staging stg internal staff env canvases",
    child: true,
    available: (ctx) => ctx.prefs?.workbench?.staff === true,
    parent: { id: "canvases", on: (prefs) => prefs.canvases?.enabled === true },
  },
  {
    id: "workbench-deployments",
    needs: "fused",
    group: "integrations",
    section: "Fused Workbench",
    label: "On-prem",
    description: "Your company's own Fused, any number of them. Each has a key that names its canvas folder (~/Fused/canvas/<key>) and its own sign-in. They are kept in ~/.fused/settings.toml; Edit settings.toml opens it.",
    keywords: "fused workbench deployment deployments on-prem onprem self-hosted custom company add edit remove settings.toml envs key sign in login",
    heading: true,
    parent: { id: "canvases", on: (prefs) => prefs.canvases?.enabled === true },
  },
  // THE DEFAULT IS A SETTING (owner, 2026-12-01): picking an environment in
  // the canvas catalog used to move it, and with it S3's buckets and a full
  // re-sync. Now this row is its one writer. Drawn only with two or more
  // environments on: with one there is nothing to choose.
  {
    id: "workbench-default",
    needs: "fused",
    group: "integrations",
    section: "Fused Workbench",
    label: "Default environment",
    description: "The environment the canvas list starts in, the fused command line uses outside a canvas, sharing uploads to, and S3 lists buckets from. Each canvas keeps its own environment.",
    keywords: "default environment env fused workbench canvases catalog share s3 buckets cli command line",
    available: ({ prefs }) => hasEnvChoice(prefs),
    parent: { id: "canvases", on: (prefs) => prefs.canvases?.enabled === true },
  },

  // ── Connectors ───────────────────────────────────────────────────────────
  // The grid is drawn by shell/Connections.tsx (a card per provider the
  // server lists, which the registry cannot know ahead of time); this row is
  // what search finds, a pointer into it. Hugging Face is a card in that grid.
  {
    id: "connections",
    group: "integrations",
    section: CONNECTORS_SECTION,
    label: "Connectors",
    description: "Notion, GitHub, Slack and other services whose tools your apps, bots and tasks can use.",
    keywords: "connector connectors connect connection oauth mcp sign in login api key notion github slack service tools",
  },
  // The `github` fix's destination (platform/lib/fixes): a Community install
  // of a private repo, a push, a publish that GitHub refused all link here.
  // The same install + device-code sign-in the Community dialogs run
  // (GitHubSignIn), given a home that is not in the middle of another task.
  {
    id: "github",
    group: "integrations",
    // A card in the Connectors grid beside Hugging Face (Preferences.tsx
    // draws each of the section's own rows as one): the other account the
    // app signs in to on the user's behalf.
    section: CONNECTORS_SECTION,
    label: "GitHub",
    description: "The GitHub CLI and its sign-in, which installing private apps, publishing and sharing use. Signing in also lets git push over https.",
    keywords: "github gh git cli sign in login account private repo push publish",
  },
  {
    id: "huggingface",
    needs: "hf",
    group: "integrations",
    section: CONNECTORS_SECTION,
    label: "Hugging Face",
    description: "Faster model downloads and access to gated or private repos. The token is stored by huggingface_hub, as hf auth login does.",
    keywords: "account accounts huggingface hf token hub model download gated login sign in",
  },

  // ── Advanced ─────────────────────────────────────────────────────────────
  {
    id: "call-log",
    group: "advanced",
    section: "Debugging",
    label: "Record API calls",
    description: "Every runPython, readFile, stat and writeFile your pages make, with duration, result size, output and any traceback. Read it with fused-render calls or the Monitor's Network tab.",
    keywords: "call log api runpython logging record debug",
  },
  {
    id: "call-params",
    group: "advanced",
    section: "Debugging",
    label: "Parameters",
    description: "A run's parameters are usually the whole repro. Choose names only if a page passes a secret as a parameter.",
    keywords: "secret redact privacy params",
    child: true,
    parent: { id: "call-log", on: (prefs) => prefs.calls?.effective_enabled === true },
  },
  {
    id: "call-retention",
    group: "advanced",
    section: "Debugging",
    label: "Keep for",
    description: "Older calls are deleted automatically.",
    keywords: "retention days delete cleanup",
    child: true,
    parent: { id: "call-log", on: (prefs) => prefs.calls?.effective_enabled === true },
  },
  {
    id: "index-query",
    needs: "index",
    group: "advanced",
    section: "Debugging",
    label: "Query the file index",
    description: "Read-only SQL over the index, or ask in plain English. Nothing here can write, or read a file outside the index.",
    keywords: "sql query index database duckdb",
  },
  {
    id: "udf-saved",
    group: "advanced",
    section: "Debugging",
    label: "Saved UDF cache",
    description: "The last good answer of each UDF you ran, kept so a UDF opens at once. Clearing them makes the next open of each UDF run it fresh.",
    keywords: "udf cache saved results clear disk fused workbench",
  },
  {
    id: "diagnostics",
    group: "advanced",
    section: "Debugging",
    label: "Save diagnostics",
    description: "Logs, crash reports, memory samples and the list of open apps, zipped to your Downloads folder. No chat transcripts, credentials or mount passwords.",
    keywords: "bug report logs crash zip support debug system log",
  },
] as const satisfies readonly SettingEntry[];

export type SettingId = (typeof ENTRIES)[number]["id"];

export const SETTINGS: readonly (SettingEntry & { id: SettingId })[] = ENTRIES;

const GROUP_BY_ID = new Map(GROUPS.map((g) => [g.id, g]));

export function groupOf(id: GroupId): SettingsGroup {
  return GROUP_BY_ID.get(id)!;
}

export function navSectionOf(id: NavSectionId): NavSection {
  return NAV_SECTIONS.find((s) => s.id === id)!;
}

/** Whether a row is drawn on this machine. */
export function isVisible(entry: SettingEntry, ctx: SettingsContext): boolean {
  if (entry.macOnly && !entry.available && !ctx.mac) return false;
  if (entry.available && !entry.available(ctx)) return false;
  return true;
}

/** Why this row is disabled on this device, or null when it is usable. */
export function unavailableReason(
  entry: Pick<SettingEntry, "needs">,
  ctx: Pick<SettingsContext, "prefs"> | null | undefined,
): string | null {
  if (!entry.needs) return null;
  return ctx?.prefs?.unavailable?.[entry.needs] ?? null;
}

/** The label of the setting this row needs on, while that one is off; null
 *  when the row has no parent or its parent is on. */
export function parentOff(entry: Pick<SettingEntry, "parent">, prefs: Prefs | null | undefined): string | null {
  if (!entry.parent || !prefs || entry.parent.on(prefs)) return null;
  return settingById(entry.parent.id)?.label ?? null;
}

/** Everything search can find on this machine: child rows included even
 *  while their parent is off (2026-11-20). */
export function searchableSettings(ctx: SettingsContext): (SettingEntry & { id: SettingId })[] {
  return SETTINGS.filter((e) => isVisible(e, ctx));
}

/** The rows a group draws: what search can find, less the child rows whose
 *  parent is off. */
export function visibleSettings(ctx: SettingsContext): (SettingEntry & { id: SettingId })[] {
  return searchableSettings(ctx).filter((e) => !parentOff(e, ctx.prefs));
}

/** Groups that have at least one visible row, in page order. */
export function visibleGroups(entries: readonly SettingEntry[]): SettingsGroup[] {
  return GROUPS.filter((g) => entries.some((e) => e.group === g.id));
}

/** The nav: each section with the visible groups under it; empty sections dropped. */
export function navSections(groups: readonly SettingsGroup[]): { section: NavSection; groups: SettingsGroup[] }[] {
  return NAV_SECTIONS.map((section) => ({ section, groups: groups.filter((g) => g.nav === section.id) })).filter(
    (s) => s.groups.length > 0,
  );
}

/** A group's rows bucketed by section, sections in first-appearance order. */
export function sectionsOf<T extends SettingEntry>(
  entries: readonly T[],
  group: GroupId,
): { section: string; entries: T[] }[] {
  const out: { section: string; entries: T[] }[] = [];
  for (const e of entries) {
    if (e.group !== group) continue;
    let bucket = out.find((s) => s.section === e.section);
    if (!bucket) {
      bucket = { section: e.section, entries: [] };
      out.push(bucket);
    }
    bucket.entries.push(e);
  }
  return out;
}

// Accounts, Fused Workbench and Connections were pages of their own until
// 2026-11-27; each old `?tab=` name lands on Integrations, at its section.
const INTEGRATION_TABS = new Map<string, string | null>(Object.entries({ account: null, workbench: "canvases", connections: "connections" }));

/** The row an old `?tab=` name means, for the page to scroll to. */
export function legacyTabTarget(tab: string | null): string | null {
  return (tab && INTEGRATION_TABS.get(tab)) || null;
}

/** `?tab=` → the group to show. "render" was the old default tab's name;
 *  "account", "workbench" and "connections" are Integrations now. Anything
 *  unknown (a dead `?tab=engines` bookmark) or with no visible row falls back
 *  to the first group rather than an empty panel. */
export function resolveGroup(tab: string | null, groups: readonly SettingsGroup[]): GroupId {
  const wanted = tab === "render" ? "general" : tab !== null && INTEGRATION_TABS.has(tab) ? "integrations" : tab;
  const hit = groups.find((g) => g.id === wanted);
  return (hit ?? groups[0] ?? GROUPS[0]).id;
}

export function settingById(id: string | null): (SettingEntry & { id: SettingId }) | undefined {
  return id ? SETTINGS.find((e) => e.id === id) : undefined;
}
