// Bootstrap: history wrapping, the runtime's fs-change hook, embed class, config
// load, React mount.
import { createRoot } from "react-dom/client";
import { TroubleCard } from "@platform/ui/TroubleCard";
import { ShellErrorBoundary } from "@platform/ui/ShellErrorBoundary";
import { installShellErrorReporter, reportShellError } from "@platform/lib/shell-errors";
import { applyPreset, loadThemePreset } from "@platform/lib/theme";
import { IS_EMBED, IS_SNAPSHOT, NO_SHELL_CHROME, navigateUrl } from "@platform/lib/router";
import {
  adoptWorkspaceArrival,
  announceWorkspaceRole,
  bootWorkspaceHost,
  installWorkspaceFrameSink,
  installWorkspaceCloseTabKey,
  installWorkspaceReopenKey,
  installWorkspaceNewTabKey,
  installWorkspaceSearchKey,
  onBrowserNativeEvent,
  onNativeWorkspaceOpen,
  onNativeWorkspaceClose,
  onNativeWorkspaceReopen,
  onWorkspaceBookmarks,
  openPageWhenReady,
  shouldHostWorkspace,
  WS_NATIVE_OPEN_EVENT,
  WS_NATIVE_CLOSE_EVENT,
  WS_NATIVE_REOPEN_EVENT,
} from "@platform/lib/workspace-bridge";
import { ONBOARDING_PATH } from "@shell/onboarding/state";
import { installSettingsFrame } from "@platform/lib/settings-modal";
import { installNetTiming, shellPageIdentity } from "@platform/lib/netTiming";
import { clearListPrefetch, getConfig, getPrefsShared, onPrefsWrittenElsewhere, prefsSuperseded, type Prefs } from "@platform/lib/api";
import { BROWSER_NATIVE_EVENT, browserNativePort, startBrowserTabs } from "@platform/lib/browser-native";
import { onPrefsReread } from "@platform/lib/prefs-reread";
import { pauseWhileHidden } from "@platform/lib/pause-while-hidden";
import { notifyFsChanged } from "@apps/explorer/listing/fsChangeBus";
import { hydrateBookmarks, refreshBookmarks } from "@platform/lib/bookmarks";
import { hydrateUiState } from "@platform/lib/hydrate-ui-state";
import { installChatZoom } from "@platform/lib/chat-zoom";
import { hydrateRecents } from "@apps/explorer/lib/recents";
import { hydrateNotificationsState } from "@shell/notifications-seen-store";
import { loadTaskSprite } from "@shell/task-sprite";
import { notifyBookmarksChanged } from "@platform/lib/hooks";
import { browserFeatureOn, followBrowserSwitch, publishBrowserAssist, seedBrowserOn } from "@platform/lib/browser-flag";
import { displayName, seedFlavor } from "@platform/lib/flavor";
import { openTerminal, type TerminalRequest } from "@platform/lib/terminalDockStore";
import App from "@shell/App";
import { BOTS_OPEN_EVENT } from "@apps/bots/routes";
import { listenOffered } from "@shell/workspace/browser/browser-lib";
import { botsOpenListener } from "@shell/workspace/workspace-lib";
import { installWorkspaceNewTabClicks } from "@shell/workspace/new-tab-clicks";
import { hydrateSharedPins } from "@shell/workspace/shared-pins";
import "./shell.css";

// FIRST, before any of the wiring below: a throw anywhere in this module's
// own evaluation — or in a lazy chunk, or in a render — is otherwise a blank
// window that the server log never hears about (lib/shell-errors.ts).
installShellErrorReporter();

// Browser-side request queue time for the Monitor's Network tab. Collects and
// beacons only while a dashboard is open (lib/netTiming.ts).
installNetTiming(() => shellPageIdentity(window.location));

// The preview iframe's injected runtime writes view params via
// parent.history.replaceState (same history object), which fires no event.
// Wrapping replaceState is the shell's only way to observe those param
// changes so the "Update bookmark" button can react to them. pushState is
// wrapped the same way so in-pane navigation is observable too — the layout
// view's runtime target dispatches fused:urlchange through both (LM-8, D46).
// Must happen before mount: pane runtimes may write at any time.
const origReplaceState = history.replaceState.bind(history);
history.replaceState = function (...args: Parameters<History["replaceState"]>) {
  origReplaceState(...args);
  window.dispatchEvent(new Event("fused:urlchange"));
};
const origPushState = history.pushState.bind(history);
history.pushState = function (...args: Parameters<History["pushState"]>) {
  origPushState(...args);
  window.dispatchEvent(new Event("fused:urlchange"));
};

// The one window global this app OWNS (the runtime's other globals are ones it
// reads from templates, not ones the shell writes), so it is declared here beside
// its assignment rather than in an ambient .d.ts nothing else would use.
declare global {
  interface Window {
    _fusedFsChanged?: () => void;
    _fusedOpenTerminal?: (req: TerminalRequest) => void;
    _fusedOpenShell?: (url: string) => boolean;
  }
}

// The preview iframe's injected runtime (static/runtime.js) reports a filesystem
// change up the ancestor chain through this global — writeFile, uploadFile,
// mkdir, and every runPython, since a script can write anything.
//
// It has to, because nothing else here can see those writes: they are fetches
// from inside the frame, which is its own JS realm with its own copy of lib/api,
// so this window's listing prefetch cache is untouched by them. The directory
// watcher is not a backstop either — it watches only the ONE folder a mounted
// listing is showing, and a template view of a FILE has no listing at all. The
// symptom was a view saving a file and a navigation to that folder seconds later
// painting the folder as it stood before the save.
//
// A global rather than a postMessage for the same reason the runtime reads params
// off ancestor URLs directly (D3/D4, D46) — same-origin by construction — and
// installed here, beside the history wrapping, because both are contracts with
// that runtime that must exist before any frame can load.
//
// Two effects, not one: `clearListPrefetch` protects a listing that mounts
// LATER (within the 5s TTL) from painting pre-write contents, but it cannot
// reach a listing that is ALREADY mounted — nothing pops its `refresh`
// counter. `notifyFsChanged` (listing/fsChangeBus.ts) is that missing half:
// every live `useDirListing` subscribes to it and re-fetches through the same
// 300ms debounce its own dir-watch socket uses. Without it, staging a file
// through the git template left an open Explorer pane showing what it had
// before the stage — the write never touched the watched directory's own
// mtime, so the socket-driven watch had nothing to notice either.
window._fusedFsChanged = () => {
  clearListPrefetch();
  notifyFsChanged();
};

// `fused.terminal.open`/`.run`'s delivery half (runtime.js's `noteOpenTerminal`
// climbs the same-origin ancestor chain looking for this exact hook). Not
// installed under `IS_EMBED`: `App.tsx` only mounts `TerminalDrawer` outside
// embed, so a hook here with nothing to open would silently "succeed" a
// request no drawer will ever show — an embedded pane's page is meant to see
// the same "no shell host" rejection a standalone /render page gets, not a
// resolved promise for a drawer that never appears. A workspace frame has no
// drawer either: the runtime's climb goes on to the host's hook.
if (!NO_SHELL_CHROME) {
  window._fusedOpenTerminal = (req) => openTerminal(req);
  // The runPython overlay's fix button (runtime.js `noteOpenShell`): a page
  // error that names its fix (platform/lib/fixes) opens the shell screen that
  // fixes it. Only shell paths — a page must not steer the shell off-app.
  window._fusedOpenShell = (url) => {
    if (typeof url !== "string" || !url.startsWith("/") || url.startsWith("//")) return false;
    void navigateUrl(url);
    return true;
  };
}

if (IS_EMBED) document.body.classList.add("embed");
// Frozen-tree framing (router.ts IS_SNAPSHOT): a body class rather than props
// threaded through the view tree, exactly like `embed` above — every rule it
// drives is chrome, and chrome is what stylesheets already own.
if (IS_SNAPSHOT) document.body.classList.add("snapshot");

// A bundled palette preset (Nord, Gruvbox) paints its tokens before the first
// render; index.html's bootstrap already stamped its attributes.
applyPreset(loadThemePreset());

const root = createRoot(document.getElementById("root")!);

// THE PAGE INSIDE THE SETTINGS MODAL (D1582): its hops to another settings
// page stay in the frame, every other hop closes the modal and runs in the
// window, Escape closes it — and the modal unmounts this root before it drops
// the frame, so a page's cleanups run as a hop away would run them.
installSettingsFrame(() => root.unmount());

// Bounded, because an unsettled /api/config is the one boot failure that
// shows NOTHING: no render, no error card, a themed empty page at a valid
// URL. A local server answers this in milliseconds; a cold start under load
// was measured at under 2 s. Past the bound the fetch rejects like any other
// failure and the card below says what to do.
const CONFIG_TIMEOUT_MS = 20_000;

// Server-held UI state (D1386) — the layout document and the notifications
// panel's seen-state — read BEFORE the first render, in parallel with the
// config. These used to be localStorage, which is synchronous, so the first
// frame already had the dragged sidebar width, the remembered Tasks view and
// every folder's sort; they moved to the server because the desktop app's port
// walk (1777..1787, then an ephemeral port) makes every relaunch a new origin
// with empty storage. Rendering before they land would be a flash of the
// default layout on every load. Bounded at 2 s and never rejects
// (hydrate-ui-state.ts), so it can delay the first paint but never prevent it,
// and a config failure still reaches its error card.
//
// Embeds hydrate the LAYOUT too: an explorer pane in an iframe reads the
// companion side pane's shut / width / full-screen stores in its first render.
// They skip the notifications state — no embed draws the panel, and every
// preview card on Home is an embed, so that would be one wasted request each.
// …and a workspace host's shared pins (SPEC §56 WS-58), so its strip paints
// with them from the first frame instead of drawing without them and jumping.
const uiState = hydrateUiState(
  NO_SHELL_CHROME ? [] : shouldHostWorkspace() ? [hydrateNotificationsState, hydrateSharedPins] : [hydrateNotificationsState],
);

// The task faces' sprite, asked for NOW — before the config answers and the
// first render mounts a workspace's tab frames, whose loads would otherwise
// take every connection ahead of it — and inlined into this document, so the
// Claude rail paints its rings as faces in one step (shell/task-sprite.ts).
// The top document only: a tab frame or an embed reads the file as before,
// or asks itself when it draws a rail of its own.
if (!NO_SHELL_CHROME) loadTaskSprite();

// A workspace frame's own hops that are not its to make (Home stays Home, the
// wizard is the whole window) go to the host instead (workspace-bridge).
installWorkspaceFrameSink(ONBOARDING_PATH);
// …and a tab that boots on a chat door (`_side=claude`) hands it to the
// host's right panel before the page reads its URL.
adoptWorkspaceArrival();

// "Assisted calls and suggested actions" moves live, in every document
// (D1815): by the prefs channel, heard from here on so a flip made while the
// config read is out is not lost, and by the re-read (a window coming back, the
// settings modal's writes) where there is no channel.
let assistHeard: boolean | null = null;
const followAssist = (p: Prefs) => {
  assistHeard = listenOffered(p);
  publishBrowserAssist(assistHeard);
};
onPrefsWrittenElsewhere(followAssist);
onPrefsReread((read) => void read.then((p) => { if (!prefsSuperseded(p)) followAssist(p); }, () => undefined));

Promise.all([getConfig({ signal: AbortSignal.timeout(CONFIG_TIMEOUT_MS) }), uiState]).then(
  ([config]) => {
    // Names first: the title and copy read them synchronously in this very
    // render, and a seed a tick later is a flash of the wrong name.
    seedFlavor(config);
    seedBrowserOn(config);
    if (assistHeard !== null) publishBrowserAssist(assistHeard);
    if (window.top === window) followBrowserSwitch(() => location.reload());
    document.title = displayName();
    // A WORKSPACE HOST (D1514) is marked now, before the first render and so
    // before any frame mounts: its frames read the mark at their module init.
    // While no host layout is mounted (the setup wizard owns the window) a
    // page request is an ordinary hop.
    const hosting = shouldHostWorkspace();
    // BROWSER TABS (SPEC §58): a host, the flag, and the desktop app's handler
    // — decided once, here, as hosting is. Off anywhere, nothing changes.
    const browserTabs = hosting && browserFeatureOn() && browserNativePort() !== null;
    if (hosting) {
      bootWorkspaceHost((url) => void navigateUrl(url), { browser: browserTabs });
      // THE NATIVE BOT TILE (SPEC §56 WS-50) lands in this, the window's top
      // document, which has no Bots page to hear it: taken here, before the
      // first render, so the native side never rewrites the host's address
      // (`_tabs`, `_right`) while its layout is still mounting; the Bots tab
      // opens on that bot once the host can open pages.
      window.addEventListener(BOTS_OPEN_EVENT, botsOpenListener(openPageWhenReady));
      // …and every native new-window open the native side turns into a tab
      // of this window (§56 WS-52), the same way.
      window.addEventListener(WS_NATIVE_OPEN_EVENT, onNativeWorkspaceOpen);
      // …and native's word on the web views, from boot on: one that arrives
      // while the layout mounts waits for it.
      if (browserTabs) window.addEventListener(BROWSER_NATIVE_EVENT, onBrowserNativeEvent);
      // …and File → Reopen Closed Tab (§56 WS-61), the same way.
      window.addEventListener(WS_NATIVE_REOPEN_EVENT, onNativeWorkspaceReopen);
      // …and File → Close Tab, a ⌘W no document of the page took (§56 WS-6).
      window.addEventListener(WS_NATIVE_CLOSE_EVENT, onNativeWorkspaceClose);
    }
    // The native window learns whether its top document is a host (§56 WS-52).
    announceWorkspaceRole(hosting);
    // …and then, in that order (native takes a hello only from a window whose
    // page said it is a host), whether this window's links open as tabs: a
    // hello with the keys a web view hands back (the search's own once read),
    // else a bye.
    startBrowserTabs(browserTabs, () => getPrefsShared().then((p) => p.search?.hotkey));
    // ⌘T: a new tab, from the host or any of its frames (none outside one).
    installWorkspaceNewTabKey();
    // ⌘K (Settings › Keyboard): the window's in-app search, the same way
    // (SPEC §57).
    installWorkspaceSearchKey();
    // ⌘ / middle click on an in-app link: a tab of the host (§56 WS-51).
    installWorkspaceNewTabClicks();
    installWorkspaceCloseTabKey();
    // ⌘⇧T: reopen the newest closed tab or window (§56 WS-61).
    installWorkspaceReopenKey();
    // ⌘+ / ⌘− / ⌘0 in a chat, and the saved chat text size — after the layout
    // hydrate (or its bound), so the first paint is already at that size.
    installChatZoom();
    root.render(
      <ShellErrorBoundary>
        <App config={config} />
      </ShellErrorBoundary>
    );
    // Embed documents are display-only panes/previews. They have no global
    // sidebar, so hydrating its bookmark and recents stores in every iframe is
    // unrelated work — and multiplies the two bounded filesystem checks by the
    // number of preview cards on Home.
    if (IS_EMBED) return;
    // Load the bookmark cache from the server (async; renders empty first, then
    // the sidebar/breadcrumb re-read once it resolves). Independent of config —
    // fire after mount so a config failure still shows its error screen.
    hydrateBookmarks().then(notifyBookmarksChanged);
    // Recents hydrate the same way; the store notifies its own subscribers.
    // (The app builder's parallel (tag, name) store went with its route.)
    void hydrateRecents();
    // (The Notifications panel's memory hydrates with the layout document
    // above, in `uiState`, before the first render.)
    // Poll every 30 s so another tab's/window's bookmark edits converge here
    // (D77). refreshBookmarks() re-renders only when the tree actually changed.
    // In-flight guarded (mirrors ServerStatusBanner's probingRef, D126): both
    // the interval and the focus listener below call the same pollBookmarks,
    // and refreshBookmarks() shares bookmarks.ts's serial mutation queue — an
    // unguarded burst of focus events (or a focus landing mid-tick) would
    // stack redundant GETs on that queue and delay real bookmark edits behind
    // them, not just waste a request.
    const BOOKMARK_POLL_MS = 30_000;
    let bookmarkPollInFlight = false;
    const pollBookmarks = () => {
      if (bookmarkPollInFlight) return;
      bookmarkPollInFlight = true;
      refreshBookmarks()
        .then((changed) => changed && notifyBookmarksChanged())
        .finally(() => {
          bookmarkPollInFlight = false;
        });
    };
    // Not ticked while the window is hidden (pause-while-hidden.ts); the focus
    // listener below catches it up on return.
    setInterval(pauseWhileHidden(pollBookmarks), BOOKMARK_POLL_MS);
    // Also refresh the instant the window regains focus — the common case for
    // the missing-file flag (D127): switch away, fix/restore the file, switch
    // back, and the sidebar reflects it immediately instead of waiting out the
    // rest of the 30 s tick. Same "refresh on focus" posture as
    // ServerStatusBanner's health probe (D126).
    window.addEventListener("focus", pollBookmarks);
    // …and the instant another document of this window saved them (a
    // workspace's sidebar and tabs are separate documents: workspace-bridge).
    onWorkspaceBookmarks(pollBookmarks);
  },
  (err: Error) => {
    reportShellError({ where: "boot", message: String(err.message || err), stack: err.stack });
    // THE BOOT FAILURE, and the one error surface that cannot describe itself:
    // /api/config is what failed, so there is no version, no install path and
    // no platform to put in the report — the card degrades to the error and the
    // help link, which is exactly what §42's `troubleReport` is built to do.
    // It still beats what was here (one red line naming an endpoint), because
    // the user reading it has an unusable app and no idea whether to reinstall,
    // restart, or ask someone.
    root.render(
      <div className="trouble-page">
        <TroubleCard
          fix={null}
          what="loading the app's configuration at startup (GET /api/config)"
          error={String(err.message || err)}
          facts={{ page: location.pathname + location.search }}
          onRetry={() => location.reload()}
        />
      </div>
    );
  }
);
