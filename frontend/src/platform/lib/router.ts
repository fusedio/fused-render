// fs-path <-> /explorer/view/ URL codec + navigation. UI-free. The vanilla
// shell registered a route() handler here; the React shell instead listens for
// the "fused:navigate" event (useNavEpoch in lib/hooks.ts) — navigate/
// navigateUrl dispatch it after pushState, popstate is subscribed alongside it.
import { encodeFsPathSegments, rootedFsPath } from "./path-url";
import { carries as snapshotCarries, getSnapshotAppDir } from
  "@platform/lib/snapshot-param";
import { ORIGIN_BY_ROUTE } from "@platform/lib/originRoutes";

export const VIEW_PREFIX = "/explorer/view/";

// Embed = chrome-free variant of view (same shell, same routing, just no
// sidebar/breadcrumb/preview-header). The mode is fixed at page load: both
// prefixes are served by full page loads, so it can't change without one.
export const EMBED_PREFIX = "/explorer/embed/";

// Pre-rename URL shapes (old bookmarks/recents entries, external embed
// links). Settings sentinels became plain routes at the same
// time as the /explorer prefix rename.
const LEGACY_SENTINELS: Record<string, string> = {
  "/view/_home": "/apps",
  "/view/_prefs": "/preferences",
  "/view/_templates": "/templates",
  "/view/_mounts": "/",
  // The Mounts page is gone; a stale bookmark or a typed url lands home.
  "/mounts": "/",
  "/view/_account": "/preferences",
};

// A legacy url mapped to its current shape; already-current urls pass through
// untouched. Needed in TWO places: at module init below (a full page load on a
// legacy url), and inside navigateUrl (a stored bookmark/recents url clicked
// IN-APP — preventDefault means no page load, so init never re-runs and the
// pushed path must already be current or routing won't recognize it).
export function rewriteLegacyUrl(url: string): string {
  const qIdx = url.indexOf("?");
  const p = qIdx === -1 ? url : url.slice(0, qIdx);
  const q = qIdx === -1 ? "" : url.slice(qIdx);
  const mapped = LEGACY_SENTINELS[p];
  // `/preferences?tab=engines` USED to be rewritten here — Inference engines
  // moved to the Engines tab of /ai-models, and the sentinel table cannot
  // express a tab that changed pages. It is gone with the `?tab=` scheme it was
  // written against (apps/ai_models/routes.ts): the AI Models page names its
  // tabs in the path now, so the rule's own destination no longer exists, and
  // the owner's call on the migration was to keep NO alias for either shape. A
  // stale engines bookmark lands on Preferences, which falls back to its
  // default tab — the forgiving failure this table exists to avoid, accepted
  // here because the alternative is carrying a dead URL shape forever.
  if (mapped) return mapped + q;
  if (p.startsWith("/view/") || p.startsWith("/embed/")) return "/explorer" + p + q;
  // `/claude-code` was this page's earlier path; the query rides along.
  // It goes through claudeConfigUrl so `?tab=skills` still reaches /skills.
  if (p === "/claude-code") return claudeConfigUrl(new URLSearchParams(q.startsWith("?") ? q.slice(1) : q));
  // The retired /claude-md page folded into /claude-config, and the panel's
  // `?cctab=<section>` becomes
  // `?tab=<tab>`. Kept for good: the server's jobs and notifications
  // (claude_install.py, server/ai.py) name this page, and a running older
  // build keeps writing it.
  if (p === "/claude-config" || p === "/claude-md") {
    const params = new URLSearchParams(q.startsWith("?") ? q.slice(1) : q);
    const tab = claudeConfigTab(params.get("cctab"));
    params.delete("cctab");
    if (tab === "settings") return claudeCliUrl(params);
    if (tab) params.set("tab", tab);
    return claudeConfigUrl(params);
  }
  // `/preferences?tab=claude…` and `?s=claude-…` named the Claude groups
  // Preferences used to hold.
  if (p === "/preferences" && q) {
    const params = new URLSearchParams(q.slice(1));
    const tabParam = params.get("tab") ?? "";
    const s = params.get("s") ?? "";
    // `?tab=claude-cli` is the Claude Code group, which lives here.
    if ((tabParam.startsWith("claude") && tabParam !== "claude-cli") || s.startsWith("claude-")) {
      const key = s.startsWith("claude-") ? s : tabParam;
      const tab = PREFS_CLAUDE_TABS[key] ?? (key.startsWith("claude-pref:") ? "settings" : null);
      if (tab === "settings") return claudeCliUrl(params);
      params.delete("tab");
      params.delete("s");
      if (tab) params.set("tab", tab);
      return claudeConfigUrl(params);
    }
  }
  // `/bots?bot=<id>` → `/bots/<id>` (2026-10-14; the path shape is owned by
  // apps/bots/routes.ts, which the platform may not import, so the rule is
  // spelled here beside the other legacy shapes). Kept for good, unlike the
  // AI Models `?tab=` shape: this one was written by the native Dock and
  // mac_window.show_bot, so a running older Fused Bot build keeps opening
  // the right chat, and so do bookmarks and bot-written links. The rest of
  // the query (`?new=1`, an app's params) rides along. The id is passed on
  // as-is; the page's own parser decides whether it names a bot.
  if (p === "/bots" && q) {
    const hash = q.indexOf("#");
    const params = new URLSearchParams(hash === -1 ? q.slice(1) : q.slice(1, hash));
    const id = params.get("bot");
    if (id) {
      params.delete("bot");
      const tail = params.toString();
      return "/bots/" + encodeURIComponent(id) + (tail ? "?" + tail : "") + (hash === -1 ? "" : q.slice(hash));
    }
  }
  return url;
}

// Skills left the Claude Code page for `/skills`; `?skill=` and the rest of
// the query ride along, `?tab=` has no meaning there.
function claudeConfigUrl(params: URLSearchParams): string {
  if (params.get("tab") === "skills") {
    params.delete("tab");
    const sq = params.toString();
    return "/skills" + (sq ? "?" + sq : "");
  }
  const q = params.toString();
  return "/claude-config" + (q ? "?" + q : "");
}

// The settings.json rows live in Preferences' Claude Code group; a row id
// (`s=claude-pref:<key>`) is kept, the dead ids of the old Settings group are not.
function claudeCliUrl(params: URLSearchParams): string {
  params.set("tab", "claude-cli");
  if (!(params.get("s") ?? "").startsWith("claude-pref:")) params.delete("s");
  return "/preferences?" + params.toString();
}

const PREFS_CLAUDE_TABS: Record<string, string> = {
  "claude-settings": "settings",
  "claude-statusline": "settings",
  "claude-catalog": "settings",
  "claude-plugins": "plugins",
  "claude-memory": "memory",
  "claude-skills": "skills",
  "claude-mcp": "mcp",
};

// The panel's section ids → the Claude Config page's tabs.
function claudeConfigTab(tab: string | null): string | null {
  switch (tab) {
    case "plugins":
    case "marketplaces":
      return "plugins";
    case "memory":
      return "memory";
    case "skills":
      return "skills";
    case "statusline":
    case "preferences":
      return "settings";
    case "mcp":
      return "mcp";
    default:
      return null;
  }
}

// Rewritten in place at module init — before IS_EMBED is computed, so a
// legacy /embed/ load still comes up in embed mode.
// WHERE THE PAGE BOOTED, read once for the module-scope constants below. In
// the browser it IS `location`, live. Under `bun test` there is no DOM: every
// suite runs in one process, files run in whatever order the runner finds
// them, and a suite that imports this module (transitively — most do) before
// any other has installed the test shim used to die HERE at module init,
// which poisoned the module for every later importer — 160 failures, CI
// only, order-dependent (2026-09-24). With no `location` the page is simply
// not an embed, a preview or a snapshot; nothing here is worth throwing for.
const boot: { pathname: string; search: string } =
  typeof location === "undefined" ? { pathname: "/", search: "" } : location;

(function rewriteLegacyPath(): void {
  if (typeof location === "undefined") return;
  const current = location.pathname + location.search;
  const next = rewriteLegacyUrl(current);
  if (next !== current) history.replaceState(history.state, "", next);
})();

// The QUERY spelling of embed mode, for shell routes that have no /embed/
// prefix of their own: a fused app page frames `/tasks?embed=1` as a chrome-free
// task UI. Same fixed-at-load contract as the prefix — the pages that honour it
// carry it across their own replaceState writes (Scheduled's `?view=`, the peek
// store's `?peek=`), so a refresh stays embedded.
export const EMBED_PARAM = "embed";

// The query spelling alone — a framed shell route (`/tasks?embed=1`), never an
// explorer pane/tab. Lets such a route keep its outbound explorer links on the
// embed prefix without changing what the prefix-embed panes already do.
export const IS_QUERY_EMBED = new URLSearchParams(boot.search).get(EMBED_PARAM) === "1";

/** A same-origin address, with `?embed=1` kept on it when THIS document is a
 *  query-spelled embed — for a framed shell route's own hops and query
 *  rewrites (a tab, a filter), so the frame's address keeps saying it is
 *  embedded (a reload of it stays chrome-free). Unchanged everywhere else. */
export function keepQueryEmbed(url: string, embedded: boolean = IS_QUERY_EMBED): string {
  if (!embedded || !url.startsWith("/") || url.startsWith("//")) return url;
  const hash = url.indexOf("#");
  const base = hash < 0 ? url : url.slice(0, hash);
  const tail = hash < 0 ? "" : url.slice(hash);
  const q = base.indexOf("?");
  const params = new URLSearchParams(q < 0 ? "" : base.slice(q + 1));
  if (params.get(EMBED_PARAM) === "1") return url;
  params.set(EMBED_PARAM, "1");
  return (q < 0 ? base : base.slice(0, q)) + "?" + params.toString() + tail;
}

export const IS_EMBED =
  boot.pathname.startsWith(EMBED_PREFIX) ||
  boot.pathname === "/explorer/embed" ||
  IS_QUERY_EMBED;

// AM I A FRAME OF A WORKSPACE HOST? (D1514, shell/workspace) — and which one:
// Home (tab 0), another tab, or the right panel. The host sets `data-ws-role`
// on the iframe ELEMENT before it sets `src`, so the answer is on the frame,
// not in its URL: a URL marker would be dropped by the first in-app hop
// (navigate() starts a fresh query). Null at top level, under bun (no window),
// and when the parent is cross-origin. Read once — a document cannot be
// re-parented.
export type WsRole = "home" | "tab" | "panel";
export const WS_ROLE: WsRole | null = (function wsRole(): WsRole | null {
  try {
    if (typeof window === "undefined") return null;
    const el = window.frameElement as HTMLElement | null | undefined;
    const role = el?.dataset?.wsRole;
    return role === "home" || role === "tab" || role === "panel" ? role : null;
  } catch {
    return null;
  }
})();
export const IS_WS_FRAME = WS_ROLE !== null;
// A page in a tab (or Home) of a workspace host carries `ws-framed` on <html>:
// CSS reads it to give the row under the strip the active tab's colour
// (base.css `--chrome-toolbar-bg`). Not the panel: it has its own heads.
if ((WS_ROLE === "tab" || WS_ROLE === "home") && typeof document !== "undefined") {
  document.documentElement.classList.add("ws-framed");
}

// NO SHELL CHROME HERE: no sidebar, status bar, terminal drawer, fallback rail,
// card hosts or notifiers. An embed draws none (its host owns them), and
// neither does a workspace frame — it is a whole normal PAGE, with its page
// chrome (breadcrumb, top bar, mode menu), but the window's chrome is the
// host's. Page-level decisions keep asking IS_EMBED.
export const NO_SHELL_CHROME = IS_EMBED || IS_WS_FRAME;

// Is `win` a workspace host? Its pathname only MIRRORS its active tab, so the
// ancestor climbs below must stop there rather than read it as a route.
function isWorkspaceHostWin(win: Window): boolean {
  try {
    return !!win._fusedWorkspace;
  } catch {
    return false;
  }
}

// The param a display-only card peek stamps on its embed URL (BookmarkCards'
// LivePreview), and the flag GET /render takes to skip open recording (D301).
// One name end to end: the card marks the embed shell, the shell forwards it
// onto every /render URL it builds (Preview.tsx), the server skips the record.
export const PREVIEW_PARAM = "_preview";

// A same-origin ancestor frame carrying the thumbnail stamp. Inheritance is
// the point: a PREVIEWED page may itself embed other apps (the tutorial
// example iframes the sine app via /embed/ and the full shell via /view/),
// and those nested shells load with no flag of their own — so a card peek at
// the tutorial recorded opens of the apps INSIDE it. Any ancestor being a
// thumbnail makes this whole subtree a thumbnail, whatever prefix it loaded
// under. Cross-origin ancestors (or no DOM at all, in tests) read as "no".
function ancestorIsPreview(): boolean {
  try {
    let w: Window = window;
    while (w.parent && w.parent !== w) {
      w = w.parent;
      if (isWorkspaceHostWin(w)) break;
      if (new URLSearchParams(w.location.search).get(PREVIEW_PARAM) === "1") return true;
    }
  } catch {
    /* cross-origin frame — not ours, so not our thumbnail */
  }
  return false;
}

// AM I A THUMBNAIL? Read once at module init like IS_EMBED — navigate() drops
// the query on every in-app hop, but a card peek never navigates (its pointer
// shield keeps every click on the card), so the load-time value is the truth
// for the document's whole life. Without this, a folder card peeking at an
// app's entry page RECORDS AN OPEN of that app every time the card scrolls
// into view, and the /apps recency order rearranges itself.
export const IS_PREVIEW =
  (IS_EMBED && new URLSearchParams(boot.search).get(PREVIEW_PARAM) === "1") ||
  ancestorIsPreview();

// Mark an embed/render URL as a thumbnail. Idempotent (a bookmark's stored
// url may carry any query, and cards rebuild their src every render — an
// accumulating param would reload the frame for nothing), same shape as
// frame-focus's withNoFocus.
export function withPreviewFlag(src: string): string {
  if (new URLSearchParams(src.split("?")[1] ?? "").get(PREVIEW_PARAM) === "1") return src;
  return src + (src.includes("?") ? "&" : "?") + PREVIEW_PARAM + "=1";
}

// A FROZEN TREE, not a live folder: the framing a view uses when it embeds a
// materialised historical snapshot — a commit extracted into
// ~/.fused-render/app-versions/<key>/<sha>/ with that directory framed.
//
// NO VIEW WRITES OR FRAMES ONE ANY MORE: the per-path timeline mode that
// materialised these trees is gone, and the git view that replaced it renders a
// revision's bytes on read (/api/git/show) with nothing on disk. The flag stays
// because trees an older version left behind are still browsable by URL, and
// because it is the shell's one "you are being framed" bit (the fourth
// consequence below) — but it currently has no producer inside the app.
//
// One flag, and three of its four consequences are chrome that acts on the
// listing AS A LIVE FOLDER and has no meaning over a frozen copy:
//
//   * the breadcrumb, whose crumbs walk ABOVE the framed directory — straight
//     into the snapshot cache's own internals (`~ / .fused-render / branches /
//     … / app-versions / <hash> / <sha>`), a path the user never chose and
//     cannot act on;
//   * the "Browse contents" mode chip, which over a snapshot dir offers the
//     folder's counterpart mode — a Claude chat ON THE EXTRACTED COPY, which is
//     nonsense pointed at a frozen tree;
//   * the "Open as app" chip, same argument. (That chip is gone outright now —
//     D264 removed the app concept — but the flag still suppresses the two
//     above, which is the same reasoning applied to the survivors.)
//
// The fourth is about being FRAMED rather than about being frozen: the listing
// does not open a preview pane of its own (Listing.tsx). A snapshot is embedded
// in some view's column — the whole reason this flag exists — and a column wide
// enough to read is also wide enough for the listing's own split, so the
// browsable snapshot grew a second preview inside the first. It rides on this
// flag because a "you are being framed" bit would have exactly one writer, the
// same one, in exactly the same place.
//
// A param and not a prefix (a third `/explorer/frozen/` route) because this is
// the SAME view of the same path — only its chrome differs — and the shell
// already carries exactly this kind of framing flag on this exact surface:
// `modechip=false` was its predecessor until D237's only producer went away,
// with the SPEC noting the opt-out "comes back with that caller". This is that
// caller. (`preview=false`, the listing's own pane, used to ride beside it too;
// that one is gone as a PARAM — its job is the fourth consequence above, folded
// into this flag rather than kept as a second one nobody could write alone.)
//
// Read ONCE at module init, like IS_EMBED: both prefixes are served by full page
// loads, so the framing cannot change without one, and a value read per render
// would be a second source of truth for a fact that never moves.
export const IS_SNAPSHOT =
  new URLSearchParams(boot.search).get("snapshot") === "1";

// AM I A TOP-LEVEL EMBED? — the embed shell running as the WHOLE WINDOW, not
// framed by anything: a Finder double-click on a `.fused` (the view-URL codec
// lands OS opens on the embed prefix, D390), a CLI/deeplink `/explorer/embed/`
// URL, a pasted link. This is the one embed the user is stranded in: no
// sidebar, no crumb, no header (D39), and nothing to click to reach the real
// explorer or the Clone button (D397). EmbedStrip (apps/explorer/EmbedStrip)
// renders exactly there.
//
// `IS_EMBED` alone is far too wide — it is every panel pane, tab, bookmark
// card peek and foreign-page component, all of which have a host that owns
// their chrome and none of which want a strip. `window === window.top` is the
// whole test for "no host"; a thumbnail/snapshot can never be top-level in
// practice, but the guards make the intent explicit and cost nothing. Read
// once at module init like the flags above — a document cannot be re-parented.
export const IS_TOP_EMBED = IS_EMBED && window === window.top && !IS_PREVIEW && !IS_SNAPSHOT;

// AM I ONE OF THE MACOS APP'S NATIVE WINDOWS? — the shell as the whole of a
// WKWebView the app owns (fused_render/mac_window.py), told apart from a
// browser tab by the `FusedRender/<version>` marker that window's web views
// add to the user agent. NOT the `native_windows_enabled` preference: that
// is also on in a browser tab, which must keep navigating in place. Top
// level only — a frame inside such a window carries the same user agent but
// is never the surface an app click should leave.
export const IS_NATIVE_WINDOW =
  window === window.top && /\bFused(?:Render|Bot)\/\S+/.test(navigator.userAgent) &&
  !/\bLauncher\b/.test(navigator.userAgent);

// Is this pathname panel mode's sentinel route? Both prefixes, because panel
// mode lives under the page's own one (Panel.tsx's PANEL_PATH) so that
// entering/refreshing/exiting stays in the active mode — which means the shell
// has to recognise either spelling. Exported so the two readers (App's route
// dispatch, and IS_PANEL_PANE below, which asks it of a HOST document) cannot
// drift into two spellings of one route.
export function isPanelPath(pathname: string): boolean {
  return pathname === VIEW_PREFIX + "_panel" || pathname === EMBED_PREFIX + "_panel";
}

// AM I A PANE OF A SPLIT? — the third framing flag, and the only one that is
// not a fact about this document's own URL.
//
// A panel pane is a whole shell loaded at `/explorer/embed/<path>`, so from the
// inside it looks exactly like a top-level window: it owns its bar chrome
// (`barChrome && !embedded` is true in there), it reflects sort/`_side` into its
// own address bar, it registers document-level keys. That is all deliberate —
// a pane IS a browsing context, and everything in it should behave. The one
// thing it must not do is grow the listing's own preview pane: the user already
// answered the layout question by splitting, and half of a window is not two
// readable columns. Exactly the argument Preview.tsx makes for the FILE
// sidebar's `splitCapable`.
//
// So why not `IS_EMBED`, which is what `splitCapable` uses? Because it is too
// coarse for THIS surface: it is also every TAB (Tabs.tsx frames the same
// /embed shells), and a tab is full-window — there is no split, nothing was
// answered, and its folder listing should keep the pane it has always had. It
// is also bookmark cards and any external embed. `splitCapable` can afford the
// looseness (a tab's file view genuinely doesn't want a second split either);
// a folder listing cannot.
//
// And the panes themselves carry NOTHING to tell the two apart: Panel and Tabs
// both build their iframe src through layout-codec's `embedSrc`, byte for byte
// identical. A marker param would be the obvious fix and is a trap — `navigate`
// deliberately drops the query on every hop (see there), so `?_pane=1` would
// survive exactly until the user clicked a folder inside the pane, and keeping
// it would mean adding a second exception beside `snapshot=1` to carry a bit
// the host already knows.
//
// So ASK THE HOST. Climbing to an ancestor's URL is the shell's existing
// same-origin idiom, not a new one: the template runtime reads its params off
// ancestor URLs the same way (D3/D4/D46), and panel/tab shells already reach
// down the other direction (readEmbedLoc reads a pane iframe's live location).
// The host's pathname is the route sentinel itself, so there is no flag for
// anyone to write, forget to write, or write inconsistently — one producer, and
// it is the route.
//
// Climbs the whole chain rather than checking `parent` alone: a listing can sit
// two frames deep inside a split (a pane showing the bookmarks page, whose
// cards are embeds of their own), and being three levels down in a pane is
// still being in a pane. `top` terminates it; the try/catch is for a
// cross-origin ancestor (an external embed), where the answer is "not a pane" —
// the same safe direction the flag's other cases point.
//
// Read ONCE at module init, like the two above, and for a stronger reason than
// theirs: a document cannot be re-parented into or out of a frame, so the fact
// physically cannot change without a fresh load of this document.
// A FRAME THAT NEVER SHOWS A SIDE PANE (owner, 2026-11-29: "in this small
// popup window when i navigate through folder, the claude sidebar should never
// pop up"): the page framed in a left sidebar card (shell/left-rail LeftPeek),
// whose param boundary (claude-rail/peek-frame `PeekFrame` `noSide`) wears
// `_fusedNoSidePane`. A mark on an ANCESTOR window, not a URL param — the
// card's `_side=off` is dropped by the first hop inside the frame (navigate()
// starts a fresh query). Read once: a document cannot be re-parented.
export const NO_SIDE_PANE = (function inNoSideFrame(): boolean {
  try {
    let win: Window = window;
    while (win !== win.parent) {
      win = win.parent;
      if ((win as Window & { _fusedNoSidePane?: boolean })._fusedNoSidePane === true) return true;
    }
  } catch {
    // Cross-origin ancestor: not our card.
  }
  return false;
})();

export const IS_PANEL_PANE = (function inPanelHost(): boolean {
  try {
    let win: Window = window;
    while (win !== win.parent) {
      win = win.parent;
      if (isWorkspaceHostWin(win)) break;
      if (isPanelPath(win.location.pathname)) return true;
    }
  } catch {
    // Cross-origin ancestor: not our panel.
  }
  return false;
})();

// AM I AN EMBED FRAMED BY A NON-EXPLORER PAGE? — the fourth framing flag,
// same idiom as IS_PANEL_PANE above (ask the host, climb the whole chain,
// read once at module init — a document cannot be re-parented).
//
// An embed's host is either one of the explorer's own surfaces (a panel pane,
// a tab, a bookmark card peek — every ancestor pathname under /explorer) or a
// FOREIGN page that borrowed the embed as a component (the canvases workspace
// framing a clone folder's chat). The distinction matters to exactly one
// control so far: the "Browse contents" chip, whose in-place `_mode` switch is
// right inside an explorer surface (the pane/tab owns its layout) and wrong
// under a foreign host — there it swaps a column the host composed for a
// different purpose, and lands in D282's recorded dead end (an embed listing
// has no chip and no header, so there is no way back). A foreign embed's chip
// navigates the TOP window to the real explorer page instead.
//
// A cross-origin ancestor answers false — the safe direction: an external site
// framing us should never have its top window navigated by our chip.
export const IS_FOREIGN_EMBED = (function foreignHost(): boolean {
  if (!IS_EMBED || window === window.top) return false;
  try {
    let win: Window = window;
    while (win !== win.parent) {
      win = win.parent;
      if (isWorkspaceHostWin(win)) break;
      if (win.location.pathname.startsWith("/explorer")) return false;
    }
    return true;
  } catch {
    // Cross-origin ancestor: treat as not ours.
    return false;
  }
})();

// A cross-origin ancestor frames us: IS_FOREIGN_EMBED answers false for it (never
// navigate an external top window), but that host still owns the joint session
// history, so pushHistory must replace here too.
export const IS_CROSS_ORIGIN_EMBED = (function crossOriginHost(): boolean {
  if (!IS_EMBED || window === window.top) return false;
  try {
    let win: Window = window;
    while (win !== win.parent) {
      win = win.parent;
      void win.location.pathname;
      if (isWorkspaceHostWin(win)) break;
    }
    return false;
  } catch {
    return true;
  }
})();

// URL prefix for this page's mode. Keeps refresh, in-listing navigation, and
// param sync (iframe runtime's history.replaceState) inside the active prefix.
const PREFIX = IS_EMBED ? EMBED_PREFIX : VIEW_PREFIX;

// There was a SECOND URL namespace for app folders here — /apps/<tag>/<name>,
// a pretty route decoded against fused_dir (with the virtual "linked" tag
// resolved through the registry instead) that rendered the folder under the app
// builder's own chrome. It is gone, and no rewrite maps the old shape: an app
// folder is a directory like any other, and /explorer/view/<path> already names
// it. Two routes for one folder meant two answers to "where am I" — the
// breadcrumb, the sidebar and the mode switcher all differed by which one you
// arrived through — for a namespace whose only advantage was cosmetic.
//
// Old /apps/<tag>/<name> links are DROPPED rather than redirected (owner call),
// the same posture as `?_mode=versions` in D243: a stale link falls back to the
// shell's "Unrecognized URL", and a permanent alias would keep the dead shape
// alive in every bookmark and recents entry that has one.

export const NAV_EVENT = "fused:navigate";

function notifyNavigate(): void {
  window.dispatchEvent(new Event(NAV_EVENT));
}

// ---- the leave guard ------------------------------------------------------
//
// SOMETHING ON THIS PAGE HOLDS WORK THAT LEAVING WOULD LOSE, and it wants to
// ask before the push happens. The chat composer is the one caller today: it
// no longer autosaves what is being typed (design "drafts: one record", the
// composer's own header), so an in-app hop is the moment its text either
// becomes a draft or is thrown away — and only the reader can say which.
//
// A REGISTRY RATHER THAN A PROP, because the hops that can lose the text are
// spread across the whole shell (a folder row, a breadcrumb, the Tasks page,
// a notification) and none of them knows a composer exists. `navigate` and
// `navigateUrl` are the two doors every in-app hop goes through, so the
// question is asked once, here.
//
// SYNCHRONOUS WHEN NOBODY IS ASKING. An answer needs a modal and so a promise,
// but the overwhelmingly common case is an empty registry — and every caller in
// this app was written against a `navigate` that had already pushed by the time
// it returned. With no guard registered the push happens in the same tick it
// always did; only a registered guard makes a hop asynchronous.
//
// `replaceSearch` is deliberately NOT guarded: it is the in-place param sync
// (sort, search, `_mode`, `_side`), which is not leaving the page and would
// put the question in front of a reader who only changed a sort order.
export type LeaveGuard = () => boolean | Promise<boolean>;

const leaveGuards = new Set<LeaveGuard>();

/**
 * Ask me before the next in-app navigation; the answer detaches me.
 *
 * SEVERAL MAY BE REGISTERED — two panes, each with a composer — AND ONLY THE
 * NEWEST IS ASKED (Bugbot review of caef75eb1, LOW). Asking all of them put two
 * "unsent message" dialogs on screen for one click, one behind the other, and a
 * reader cannot answer a question they cannot see. The newest registration is
 * the composer the reader most recently had something in, which is the one the
 * click is about; the others keep their words the way every other unasked host
 * does — the composer's own unmount save.
 */
export function registerLeaveGuard(guard: LeaveGuard): () => void {
  leaveGuards.add(guard);
  return () => {
    leaveGuards.delete(guard);
  };
}

/**
 * MAY THIS PAGE BE LEFT — for a call site that is not a `navigate`.
 *
 * Closing the Claude panel in the explorer's listing and switching the session
 * inside one pane both replace what is on screen without pushing a URL, and
 * both lose an unsent composer exactly as a hop would. They ask this instead.
 *
 * A GUARD THAT THROWS IS A YES. A broken question must never be a door that
 * cannot be opened.
 */
export async function confirmLeave(): Promise<boolean> {
  if (!leaveGuards.size) return true;
  // A `Set` keeps insertion order, so the last entry is the newest guard.
  const asked = Array.from(leaveGuards).pop();
  if (!asked) return true;
  try {
    return await asked();
  } catch {
    return true;
  }
}

/**
 * The push itself, run now when nothing is asking and after the answer when
 * something is.
 *
 * A SECOND CLICK WHILE THE QUESTION IS UP IS DROPPED, deliberately. The guard
 * answers a second ask with `false` while its dialog is on screen (see
 * `askBeforeLeaving` in the composer), so this hop simply does not happen —
 * which is the right outcome for a reader who is being asked about the first
 * one. The click can be made again the moment the dialog is answered.
 *
 * AND THE BROWSER'S OWN BACK/FORWARD IS NOT GUARDED AT ALL (Bugbot review,
 * MED-5). A `popstate` has already happened by the time a listener hears it,
 * and the only ways to put a question in front of it are a pushState sentinel
 * that fights the reader's history or the native `beforeunload` prompt, which
 * does not apply to a same-document hop. The floor under it is the composer's
 * unmount save: Back out of a chat with words in the box and they are written,
 * not lost — silently, which is the trade this door is stuck with.
 */
function guarded(go: () => void): Promise<boolean> {
  if (!leaveGuards.size) {
    go();
    return Promise.resolve(true);
  }
  // Settles once the push has run (`true`) or been refused (`false`): a
  // caller waiting on the hop (the Claude rail's where-chip, rail-peek-lib
  // `onHop`) learns the refusal instead of waiting on a navigate that never
  // comes.
  return confirmLeave().then((ok) => {
    if (ok) go();
    return ok;
  });
}

// A foreign embed (framed by a non-explorer host, like Home's app widgets) shares the
// host's joint session history: a pushState here would make the host's Back button
// step through the frame's own navigations. Replace instead — the host owns history,
// and a cross-origin host owns it too.
export function pushHistory(state: unknown, url: string): void {
  if (IS_FOREIGN_EMBED || IS_CROSS_ORIGIN_EMBED) history.replaceState(state, "", url);
  else history.pushState(state, "", url);
}

// rootedFsPath / encodeFsPathSegments live in ./path-url (DOM-free, so the
// shell libs share them); re-exported for existing importers.
export { rootedFsPath, encodeFsPathSegments };

export function fsPathFromLocation(): string | null {
  const p = location.pathname;
  if (!p.startsWith(PREFIX)) return null;
  const rest = p.slice(PREFIX.length);
  const decoded = rest
    .split("/")
    .filter((s) => s.length > 0)
    .map(decodeURIComponent)
    .join("/");
  return rootedFsPath(decoded);
}

export function urlForFsPath(fsPath: string, search?: string): string {
  // Windows callers (server stat/list results, bookmarks) may carry
  // backslashes; the URL codec speaks forward slashes only.
  return PREFIX + encodeFsPathSegments(fsPath) + (search || "");
}

// Embed url for a raw fs path — same codec as urlForFsPath, but always onto
// the chrome-free embed prefix regardless of the current page's own
// IS_EMBED-derived PREFIX (a normal page embedding a fs path in an iframe).
export function embedUrlForFsPath(fsPath: string, search?: string): string {
  return EMBED_PREFIX + encodeFsPathSegments(fsPath) + (search || "");
}

// Full-page url for a raw fs path — the inverse pin of embedUrlForFsPath:
// always the chrome-full view prefix, regardless of this page's own PREFIX.
// For code inside an embed that navigates a WINDOW OTHER THAN ITS OWN (the
// foreign-embed chip targeting `window.top`): urlForFsPath would stamp the
// embed prefix there, framing the top window itself chrome-free.
export function viewUrlForFsPath(fsPath: string, search?: string): string {
  return VIEW_PREFIX + encodeFsPathSegments(fsPath) + (search || "");
}

// The `?_mode=`/`?sel=`/`?q=` triple, serialized the one way navigate() and
// spaLinkProps both need to agree on: navigate() appends these onto whatever
// snapshot/`_side` carry-over it already decided, and spaLinkProps's href has
// no page state to carry, so this is the whole of its query string. One
// function rather than two independently-written encodings is what makes a
// caller's href and its own click destination the same URL by construction —
// see spaLinkProps below for the bug two copies of this produced.
function destOptsQuery(opts?: { mode?: string; sel?: string | null; q?: string }): string[] {
  const parts: string[] = [];
  if (opts?.mode) parts.push("_mode=" + encodeURIComponent(opts.mode));
  if (opts?.sel) parts.push("sel=" + encodeURIComponent(opts.sel));
  if (opts?.q) parts.push("q=" + encodeURIComponent(opts.q));
  return parts;
}

// ---- the navigation sink (D1514) ---------------------------------------------
//
// A WORKSPACE HOST SHOWS NO ROUTE OF ITS OWN (shell/workspace): its page column
// is a stack of tab frames, and an in-app hop made from the host's own chrome
// (a sidebar row, a notification) means "open this page", decided by the open
// rules. The host installs a sink; `navigate`/`navigateUrl` hand it the href
// they would push plus the CALL itself. A sink returns true when it took the
// hop; false lets the ordinary local push run — so a FRAME can install one that
// handles only some URLs (Home stays Home) and leaves the rest alone.
//
// THE CALL, NOT THE RESULT, is what reaches a tab: what navigate() derives from
// "the page you are leaving" (the `_side` carry, `snapshot`, the history-state
// hints) is about the TAB's page, so the same function runs again in there. Its
// leave guard asks there too — the composer whose words a hop could lose lives
// inside the tab.
export type NavCall =
  | {
      fn: "navigate";
      fsPath: string;
      opts?: { isDir?: boolean; mode?: string; sel?: string | null; q?: string };
    }
  | { fn: "navigateUrl"; url: string; opts?: { isDir?: boolean; replace?: boolean; stay?: boolean } };

export type NavSink = (href: string, call: NavCall) => boolean;

/** What a host puts in a NAVIGATE_URL_EVENT's detail: the call to re-run, or
 *  `load` — a url this document's router cannot show (a `/render` page), left
 *  for by a full load, still behind this page's leave guard. `hop`: the host's
 *  own number for this hop, said back in a NAV_SETTLED_EVENT once it went or
 *  the leave guard refused it. */
export type NavDetail = (NavCall | { fn: "load"; url: string }) & { hop?: number };

let navSink: NavSink | null = null;

export function installNavSink(sink: NavSink | null): void {
  navSink = sink;
}

/** The event a host dispatches on a frame's window to navigate it. */
export const NAVIGATE_URL_EVENT = "fused:navigate-url";

/** The event a frame dispatches on its OWN window when a NUMBERED hop the
 *  host handed it has settled (detail `{ hop, ok }`; `ok` false: this page's
 *  leave guard refused it). What the host held for that hop — a bookmark's
 *  arm, SPEC §56 WS-38 — is delivered or let go on exactly that word. */
export const NAV_SETTLED_EVENT = "fused:navigate-settled";

export function navigate(
  fsPath: string,
  opts?: { isDir?: boolean; mode?: string; sel?: string | null; q?: string },
): void {
  void navigateAsk(fsPath, opts);
}

// `navigate` itself, answering whether the hop went (false: the leave guard
// refused it) — what `runHostNav` reports for a hop a host numbered.
function navigateAsk(
  fsPath: string,
  opts?: { isDir?: boolean; mode?: string; sel?: string | null; q?: string },
): Promise<boolean> {
  // Navigating between files/dirs drops old view params (fresh query string) —
  // EXCEPT the preview pane's own state (`_side`: which of its three modes it is
  // showing, or that it is shut — listing/pane-side.ts), which is sticky FROM ONE
  // FOLDER TO ANOTHER: such a hop keeps the pane as the user left it, open on
  // the same companion or closed. Folder to folder and nothing else — a hop OUT OF
  // A FILE hands it on no more than a hop INTO one does, see the carry itself
  // below. Reserved (`_`-prefixed) name, so no
  // template-param shadowing concern, and directory-only for the same reason its
  // predecessor was: a file view hosts a template iframe whose ancestor-climb
  // (runtime.js D72 globals) reads every shell-URL param.
  //
  // It replaces `_panelMode`, which named which of the SELECTED ROW's templates
  // the pane was previewing. That switcher is gone (pane-side.ts records the
  // trade), so nothing writes the param and nothing would read one carried here.
  //
  // Its companion `preview` (the pane's on/off) is GONE, not merely unlisted:
  // the split is decided by the container's width now (listing/pane.ts), so
  // there is no visibility to carry between folders and nothing a stale param
  // could contradict. The `?sel=` selection param is likewise not CARRIED —
  // a name from the folder you LEFT names nothing in the folder you arrive in
  // (see useListingSelection) — but a caller may SET one for the destination
  // via `opts.sel`, which is how an upward hop lands with the folder you came
  // out of highlighted (listing/selection.ts cameFromSelParam). Relative to
  // the destination, exactly like the value the listing writes back.
  //
  // `snapshot=1` is the FIRST exception to the fresh-query-string rule, and it
  // is a different KIND of param from the two below: it says what this PAGE
  // is — a frozen tree framed in some view's column (see IS_SNAPSHOT) — not
  // how the destination should be viewed. Every hop the framed listing makes is
  // still inside that snapshot, so dropping it would make the url describe a
  // page that does not exist. IS_SNAPSHOT is read once at boot, so the live
  // session survives the drop; a RELOAD or a copied link is where it bites,
  // bringing back the breadcrumb walking up into the snapshot cache's
  // internals and the preview pane inside the preview pane. Carried on FILE
  // hops as well as folder ones, unlike `_side`: the framed listing opens
  // files too, and the chrome the flag suppresses is the same chrome on a
  // file view.
  //
  // `_snapshot=<sha>` is the SECOND exception, and unlike `snapshot=1` it is
  // BOUNDED rather than unconditional: it names a commit, and a commit from
  // one app's history says nothing once the destination leaves that app's
  // folder. `carries` (platform/lib/snapshot-param.ts) is the one test —
  // same folder, or anywhere under it — checked against `getSnapshotAppDir()`,
  // the live app folder the current `_snapshot` was last resolved against
  // (task 4 is what keeps that resolved; until something has, this exception
  // never fires and the param is dropped like any other). This is what makes
  // browsing an app's subfolders under a snapshot behave like browsing it
  // live, and what makes a breadcrumb hop OUT of the app return to today's
  // files without a stale sha still describing nothing in particular.
  const current = new URLSearchParams(location.search);
  const parts: string[] = [];
  if (current.get("snapshot") === "1") parts.push("snapshot=1");
  const snapshotSha = current.get("_snapshot");
  if (snapshotSha && snapshotCarries(getSnapshotAppDir(), fsPath)) {
    parts.push("_snapshot=" + encodeURIComponent(snapshotSha));
  }
  // FOLDER TO FOLDER ONLY — both ends, and the SOURCE end is the half added in
  // D326. `_side` is one param name on two surfaces (the file preview's companion
  // sidebar and this pane), read the same way since that decision but describing
  // different columns, so it may only be handed from a page that owns the pane to a
  // page that has one. The destination half was always here (`opts.isDir`); the
  // source half became necessary when a shut sidebar started saying `_side=off`
  // instead of deleting the param: closing a file's sidebar and then taking the
  // BREADCRUMB up landed on a folder with its pane shut, for a folder that was open
  // when the user went into the file. Back restores that folder's own url and its
  // pane with it, so the two ways out of a file disagreed — which is what makes it
  // a defect rather than the coupling one could argue for.
  //
  // Provenance comes from the `{ fsDir }` hint the navigation that landed HERE
  // stashed (navHintIsDir). UNKNOWN counts as "not mine to hand on": a fresh load, a
  // typed url or a caller that passed no hint cannot claim the param. The two ways
  // to be wrong are not symmetric — guessing "carry" shuts a pane the user never
  // shut, guessing "drop" reopens one at its documented default (an absent `_side`
  // means open) — so the fallback goes the harmless way. The stated cost: shut a
  // folder's pane, hard-RELOAD, then hop to a sibling, and the pane comes back open.
  if (opts?.isDir === true && navHintIsDir() === true) {
    const side = current.get("_side");
    if (side !== null) parts.push("_side=" + encodeURIComponent(side));
  }
  // `opts.mode` picks the destination's template mode (`_mode`) — a caller
  // that wants the destination opened in a specific view rather than its own
  // default (the preview pane's expand button carries the mode it is showing).
  // Its other producer, the explorer's "Open as app", is gone with the app
  // concept (D264).
  // `opts.q` carries a query straight onto the destination folder's own box —
  // the file view's merged field pushes here once its query is already
  // committed (typed, or gate-open by itself for a non-escaping pattern), and
  // the destination is meant to show results immediately rather than making
  // the user press Enter a second time. See `qCommitted` below for the half
  // of this that rides in history.state instead of the URL.
  parts.push(...destOptsQuery(opts));
  const search = parts.length ? "?" + parts.join("&") : "";
  // `opts.isDir` is a nav hint (the clicked listing row / breadcrumb already
  // knows whether the target is a directory): it rides in history.state so the
  // destination view can paint the right scaffold — a directory's listing plus
  // a template-strip spinner — BEFORE the ~1.6s stat resolves, instead of a
  // blank screen. Restored on back/forward (popstate carries the state), and
  // simply absent (null) for callers that don't know, which falls back to a
  // plain header scaffold. See navHintIsDir below.
  //
  // `qCommitted` rides beside it for the same reason: `?q=` alone is just
  // text, the same mirror a live-typed, uncommitted query writes into the
  // address bar (useListingSearch's own URL sync). Only a caller that already
  // resolved its own commit question — here, always, since `opts.q` is only
  // ever handed a query that already cleared that gate — may say so, and only
  // that says the destination's own gate opens immediately instead of asking
  // for a second Enter.
  const state: { fsDir?: boolean; qCommitted?: boolean } | null =
    typeof opts?.isDir === "boolean" || typeof opts?.q === "string"
      ? {
          ...(typeof opts?.isDir === "boolean" ? { fsDir: opts.isDir } : null),
          ...(typeof opts?.q === "string" ? { qCommitted: true } : null),
        }
      : null;
  // THE URL IS BUILT NOW AND PUSHED WHEN THE GUARD ANSWERS: everything above
  // reads `location.search`, which is still this page's while the question is up.
  const href = urlForFsPath(fsPath, search);
  if (navSink && navSink(href, { fn: "navigate", fsPath, opts })) return Promise.resolve(true);
  return guarded(() => {
    pushHistory(state, href);
    notifyNavigate();
  });
}

// The directory hint carried by the navigation that landed on the current URL
// (see navigate). null = unknown: a fresh page load, a typed URL, or a caller
// that didn't pass one. Read once at the destination view's mount (StatView),
// which is why in-place param syncs must go through replaceSearch below — a
// raw history.replaceState(null, …) would wipe the hint off the current entry
// and Back/Forward to it would lose the scaffold.
export function navHintIsDir(): boolean | null {
  const s = history.state as { fsDir?: boolean } | null;
  return s && typeof s.fsDir === "boolean" ? s.fsDir : null;
}

// Companion to navHintIsDir, for `?q=`: was the query this URL carries ALREADY
// committed by the navigation that landed here (navigate's `opts.q`), so
// useListingSearch's own commit gate should open immediately instead of
// showing "Press Enter to search" for a query nobody has pressed Enter for on
// THIS page? Read once, the same way and for the same reason — Back/Forward
// restores it because it rides history.state, and an in-place URL sync must
// go through replaceSearch to avoid dropping it.
export function navHintQCommitted(): boolean {
  const s = history.state as { qCommitted?: boolean } | null;
  return !!s?.qCommitted;
}

// In-place view-param sync (sort/search/_mode/session replay) on the CURRENT
// history entry. Unlike navigate(), this MUST NOT create a history entry and
// MUST preserve the existing state — nulling it (a plain
// history.replaceState(null, …)) drops the { fsDir } hint navigate() stashed,
// so a later Back/Forward to this entry loses its directory scaffold and paints
// a blank/header-only view. Passing history.state through keeps the hint intact.
// Still routes through the main.tsx-wrapped replaceState, so fused:urlchange
// (bookmark buttons, hooks) fires exactly as before.
export function replaceSearch(url: string): void {
  history.replaceState(history.state, "", url);
}

// The shared "this is a real anchor, but a plain left-click is client-side
// navigation" props — spread onto an <a>. It exists because that gesture
// grew past a third hand-rolled copy (BookmarkCards' folder card, FilesHome's
// search result row, the AI Models page's cache-dir link, …), and a fourth
// place getting the guard right by hand was only ever a matter of time —
// AppPage/AppFiles/AppApi's "Open the folder" links had NO guard at all (a
// raw `<a href>`, a full document reload), which is the bug this was written
// to fix. A hard navigation tears down the JS context, which is fatal for
// anything held in a module-level store — the explorer clipboard's pending
// cut, most of all (fs-clipboard.ts).
//
// `href` stays the true destination (not "#" or "javascript:void(0)"), so
// every browser affordance an anchor gets for free — Cmd/Ctrl-click,
// middle-click, "Open Link in New Tab" from the context menu, drag-to-bookmark
// — keeps working; only the plain left-click a normal <a> would turn into a
// full page load is caught and redirected through `navigate` instead.
//
// `href` and the click destination are built from the SAME `mode`/`sel`/`q`
// via `destOptsQuery` — one source of truth for one destination, so a caller
// that passes `mode`/`sel`/`q` cannot end up with an anchor whose href
// disagrees with what its own left-click does. `opts.search` is an escape
// hatch for a caller whose destination isn't expressible as `mode`/`sel`/`q`
// (there is none today) and, when given, wins outright over the derived
// query rather than merging with it.
export function spaLinkProps(
  fsPath: string,
  opts?: { isDir?: boolean; mode?: string; sel?: string | null; q?: string; search?: string },
): { href: string; onClick: (e: { defaultPrevented: boolean; button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; preventDefault: () => void }) => void } {
  const derivedParts = destOptsQuery(opts);
  const search = opts?.search ?? (derivedParts.length ? "?" + derivedParts.join("&") : undefined);
  return {
    href: urlForFsPath(fsPath, search),
    onClick: (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      navigate(fsPath, { isDir: opts?.isDir, mode: opts?.mode, sel: opts?.sel, q: opts?.q });
    },
  };
}

export function navigateUrl(url: string, opts?: { isDir?: boolean; replace?: boolean; stay?: boolean }): Promise<boolean> {
  // Like navigate(), but preserves the full url (incl. query string) — used
  // when opening a bookmark, whose url carries saved view params. Callers
  // that know the target's kind (e.g. Home's post-create hop into the app
  // folder's chat) pass the same isDir nav hint navigate() takes, so the
  // destination paints the right scaffold instead of the file one.
  // `replace` swaps the current history entry instead of adding one (in-page
  // tab switches, where Back should leave the page); the nav event still fires.
  // `stay`: in a workspace tab, this hop stays in the tab even though it goes
  // to another page (the canvas card's open transition grows the card into
  // the canvas here, workspace-lib `hopStaysInTab`); outside one it is moot.
  // Resolves `true` once pushed (the nav event already dispatched), `false`
  // when the leave guard refused the hop (`guarded`).
  const state = opts && typeof opts.isDir === "boolean" ? { fsDir: opts.isDir } : null;
  // Stored urls (bookmarks, recents) may predate the
  // /explorer prefix rename; an in-app push skips the module-init rewrite, so
  // map here or the dispatcher won't recognize the path.
  const href = rewriteLegacyUrl(url);
  if (navSink && navSink(href, { fn: "navigateUrl", url, opts })) return Promise.resolve(true);
  return guarded(() => {
    if (opts?.replace) history.replaceState(state ?? history.state, "", href);
    else pushHistory(state, href);
    notifyNavigate();
  });
}

/** A host's hop, run in THIS document (the listener below; exported for its
 *  tests). The call re-runs here as an ordinary hop — or through this frame's
 *  own sink first (Home's rule), exactly as if a click in here had made it.
 *  `settled` hears every NUMBERED hop once, with how it ended: true when it
 *  went, false when this page's leave guard refused it. A hop the host did
 *  not number says nothing. */
export function runHostNav(d: NavDetail | null | undefined, settled: (hop: number, ok: boolean) => void): void {
  if (!d || typeof d !== "object") return;
  const hop = typeof d.hop === "number" ? d.hop : null;
  const done = (ok: boolean) => {
    if (hop !== null) settled(hop, ok);
  };
  if (d.fn === "navigate" && typeof d.fsPath === "string") void navigateAsk(d.fsPath, d.opts).then(done);
  else if (d.fn === "navigateUrl" && typeof d.url === "string") void navigateUrl(d.url, d.opts).then(done);
  else if (d.fn === "load" && typeof d.url === "string") {
    const target = d.url;
    void guarded(() => location.assign(target)).then(done);
  }
}

// The receiving end of a host's sink, in EVERY document: a frame cannot know
// it will be asked until its host speaks, and registering costs one listener.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener(NAVIGATE_URL_EVENT, (e: Event) => {
    runHostNav((e as CustomEvent<NavDetail | null>).detail, (hop, ok) => {
      window.dispatchEvent(new CustomEvent(NAV_SETTLED_EVENT, { detail: { hop, ok } }));
    });
  });
}

export function currentUrl(): string {
  return location.pathname + location.search;
}

// A Job's `page` (fused_render/jobs.py) is where clicking this row in
// Notifications should go, and it comes in two shapes a caller cannot tell
// apart by looking: an absolute fs path (the vast majority — a page-raised
// job's own X-Fused-Page, or a server producer's repo root/output folder) or
// one of a handful of SHELL ROUTES a few server producers name directly (the
// AI Models page for a model load, Claude Code's settings page for an
// install, Preferences' Indexing tab for a re-index run). Both start with
// "/", so there is no syntactic tell.
//
// THE FIX IS A CLOSED TABLE, not a heuristic: every route a producer may set
// is known in advance, so checking exact membership here is no different
// from LEGACY_SENTINELS above — a route this table has not caught up to is a
// one-line fix, not a guess this function has to make correctly forever.
// Everything else is treated as an fs path, opened as a directory unless it
// names an .html/.htm file — the same test the GitHub-publish repo-root case
// and an ordinary page both pass.
// This same closed set keys `_ORIGIN_BY_ROUTE` in `fused_render/jobs.py`,
// which `origin_for_page` reads to name a page-owned job's `origin` caption
// from its own X-Fused-Page header — and `ORIGIN_BY_ROUTE`
// (`platform/lib/originRoutes.ts`), the shared leaf table both this set and
// that Python dict now derive from/mirror. DERIVED from that table's keys
// rather than a second literal list: a route without a label makes no sense
// to navigate to as a "job page" either, so the membership set and the
// label table can never drift from each other on this side.
const JOB_PAGE_ROUTES: ReadonlySet<string> = new Set(Object.keys(ORIGIN_BY_ROUTE));

export function navigateToJobPage(page: string): void {
  if (JOB_PAGE_ROUTES.has(page)) {
    navigateUrl(page);
    return;
  }
  // The paint hint only: is this an fs path that names a FILE (an .html view,
  // a rendered .png/.mp4) or a directory? A rendered output's own path is now
  // a real destination (an image/video job with no X-Fused-Page opens the
  // file itself), so the old `/\.html?$/i` test — which called every non-html
  // path a directory, .png included — is wrong for it.
  //
  // A CLOSED LIST, not "any dot with no further '/' or '.' after it" — that
  // looser test paints a real dotted FOLDER name as a file (`site.com`,
  // `app.v2`, `.config`; the same shape `github_setup.py`'s repo root,
  // `envinstall.py`'s `project_dir`, and `_start_render`'s failure `out_dir`
  // can all legitimately be), which is a new wrong answer where the old
  // `.html?` test happened to be right. Only the extensions a real producer
  // is known to write get to say "file": `.html`/`.htm` (a page's own
  // X-Fused-Page) and `.png`/`.mp4` (an image/video render's output path,
  // `routers/ai_runtime.py`). Anything else is painted as a directory —
  // cosmetic either way, so the safe default when in doubt.
  const base = page.slice(page.lastIndexOf("/") + 1);
  const KNOWN_FILE_EXTENSIONS = /\.(html?|png|mp4)$/i;
  navigate(page, { isDir: !KNOWN_FILE_EXTENSIONS.test(base) });
}

// Whether `page` is one of the shell routes above rather than an fs path —
// the one thing a caller displaying `job.page` as text (a tooltip, say)
// cannot tell on its own, since both shapes start with "/". `JOB_PAGE_ROUTES`
// itself stays unexported: this is the one question about it a caller needs.
export function isJobPageRoute(page: string): boolean {
  return JOB_PAGE_ROUTES.has(page);
}
