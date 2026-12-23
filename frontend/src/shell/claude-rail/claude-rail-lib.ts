// WHICH CHATS THE CLAUDE RAIL DRAWS, AND IN WHAT ORDER (ClaudeRail.tsx). Pure,
// so the rulings below are testable without a DOM.
//
// WHERE A RAIL STANDS (`RailPlace`) is one of three things, and the rail is
// the same rail on each (owner, 2026-11-01: "replicate that same behaviour in
// explorer and app view — exact same behaviour"):
//
//   - A CANVAS (the canvas page): this canvas's chats, minus Archive (owner,
//     2026-10-28: "let's not show archived tasks there"). A row that predates
//     `task.canvas` is matched by its project (the clone dir). Archive is read
//     off the PULSE's status — fresher than the listing — through the same
//     `taskColumn` the Tasks page buckets by, so a Cancelled or Skipped row
//     leaves the rail the moment it leaves the Board's live lanes.
//     THE SELECTED NODE'S CHATS ONLY, while a node is selected (owner,
//     2026-10-29: "collapsed sidebar should behave exact same way as expanded
//     sidebar"): the open panel shows the node's own chat then, and its Recent
//     list holds that node's chats alone, so the rail narrows the same way. A
//     node chat is one whose target is the node's file (`task.canvas.file`,
//     routers/tasks.py `_task_canvas`); with no node selected the rail holds
//     every chat on the canvas, as before.
//   - A FOLDER (the app page, the explorer's folder view): the chats the
//     folder's own panel lists in its Recent list — ClaudeChat's `here` rule,
//     restated: a row whose target IS the folder, or lies under it, or whose
//     project is the folder. The rail is that list in rings, so the two must
//     agree on membership, and this is the one place the rule is restated.
//   - A FILE (the explorer's file view): the file's own chats — a row whose
//     target is exactly that file — which is what the file's panel shows.
//
//   - THE LIST VIEW'S ORDER everywhere (owner, 2026-10-28: "the order/sort
//     there should be similar to what we have in list view"): `sortForList`,
//     the one ordering function every Tasks view reads (tasks-lib, design.md
//     §5), over the listing's full rows with the pulse's status laid on top.
//     The rail used to sort newest-first by `last_active` on its own, which
//     put a Done chat above a running one whenever it had been touched more
//     recently — the exact drift that single function exists to end.
//
// A pulse row the listing does not hold yet (a chat made seconds ago, the
// listing's re-read still 600ms out, or a re-read that failed) is ranked
// IN ITS LANE like every other: the pulse row carries every field the order
// reads (status, the background jobs, the run's times), so it sorts beside
// the listed rows rather than above them — a chat that just finished takes
// its place under the running ones, not the rail's head.
import type { Task, TaskPulseTask } from "@platform/lib/api";
import type { BotPulseRow } from "@platform/lib/botsPulse";
import { isDraftTask, ringFailed, sortForList, taskColumn, upcomingEditEntry } from "@shell/tasks-lib";
import { SCHEDULE_URL } from "@apps/claude/sched/scheduled";
import { canvasPagePath, type WorkbenchEnv } from "@apps/canvases/api";
import { urlForFsPath } from "@platform/lib/router";
import { isBlockedChat } from "./rail-peek-lib";
import { railOnLeft } from "@platform/lib/rail-side";
import { parentDir, siteLabel, sitePlaceOf } from "@platform/lib/web-chat";
import { browserPageUrl, START_PAGE_URL } from "@shell/workspace/browser/browser-lib";
// The Tasks page test, for an app (the panel chat) that may reach this lib
// but not the Tasks tab's own (check-boundaries).
export { isTasksUrl } from "@shell/tasks-tab-lib";

/** One rail seat: the pulse row (live status) and, once the listing holds it,
 *  the full row the caption is built from. */
export interface RailRow {
  pulse: TaskPulseTask;
  row: Task | null;
  /** On a canvas with a node selected: a chat of the canvas that is not the
   *  node's — drawn faded, under the node's own (`railRows`). The same on a
   *  file's rail: a chat of the file's folder that is not the file's. */
  off?: boolean;
  /** A workspace's other tab's row (`railRows` `others`): that tab's place,
   *  which its card's head names instead of the rail's own. */
  at?: RailPlace;
}

/** Where the rail stands (header). `sessionless` admits rows with no session
 *  yet (drafts, scheduled tasks); the rail passes it (owner, 2026-10-30) —
 *  the option exists so the two rulings stay provable apart. */
export type RailPlace =
  | {
      kind: "canvas";
      env: WorkbenchEnv;
      name: string;
      /** The clone dir once it exists (task rows that predate `task.canvas`
       *  name it as their project). */
      dir: string | null;
      /** The selected node's file (basename, as `task.canvas.file` names it)
       *  — null or absent for the canvas as a whole. */
      file?: string | null;
      sessionless?: boolean;
    }
  | {
      kind: "folder";
      /** The folder (an app folder, the listing's folder). */
      dir: string;
      /** What the card calls the whole of it: "App" on the app page,
       *  "Folder" (the default) in the explorer. */
      word?: string;
      /** The one file selected in the folder's listing (its full path), or
       *  null/absent. The rail still lists the folder as a whole; the right
       *  panel's home lists that file's chats first (`homeSplit`, D1682). */
      file?: string | null;
      /** A BROWSER TAB'S ATTACHED CHAT (its address's `chat=`; D1816): always
       *  listed on that tab, whichever folder it lives in (`onRail`). */
      chat?: string | null;
      sessionless?: boolean;
    }
  | {
      kind: "file";
      /** The file's full path. */
      file: string;
      /** The folder the file was opened in (the explorer's file page): the
       *  folder's other chats ride the rail too, faded under the file's own
       *  (`railRows`). Absent: the file's chats alone. */
      dir?: string | null;
      sessionless?: boolean;
    };

/** A path without its trailing slashes, for prefix tests. */
function trimSlash(p: string): string {
  return p.replace(/\/+$/, "");
}

/** The folder's own rule, the panel's Recent list's exactly (apps/claude
 *  `list-rows.taskInPane`): the row's target is the folder, or its project
 *  is the folder — every chat of THIS project, whichever file it is about.
 *
 *  FIRST LEVEL ONLY (Akshil, 2026-11-25: "the same tasks we have in the
 *  sidebar we show in the rail, so first level only"). The rail also took
 *  every row whose target lay anywhere UNDER the folder, so a rail on
 *  `~/Fused` held the chats of each canvas and app below it, which the panel
 *  beside it never listed. A project or canvas below has its own page. */
function inFolder(t: Pick<TaskPulseTask, "target" | "project">, dir: string): boolean {
  const d = trimSlash(dir);
  return trimSlash(t.target || "") === d || trimSlash(t.project || "") === d;
}

/** Is this row one of the rail's: a row on THIS canvas — on the selected
 *  node, when one is — and not archived. A row with no session yet (a draft,
 *  a scheduled task) is on the rail too (owner, 2026-10-30: "the draft is
 *  ordered, but drafts are not shown"): the List shows them for the canvas,
 *  and the rail is the List's order in rings. Drafts reach `railRows` from
 *  the LISTING, not the pulse (`/api/tasks/pulse` leaves `kind: "draft"`
 *  rows out; the listing feed a mounted chat holds carries them). */
export function onRail(t: TaskPulseTask, place: RailPlace): boolean {
  if (!t.session_id && !place.sessionless) return false;
  if (taskColumn(t) === "archived") return false;
  if (place.kind === "folder" && place.chat && t.session_id === place.chat) return true;
  return inScope(t, place);
}

/** Is the row in this place AS NARROWED: in it (`inPlace`) and, on a canvas
 *  with a node selected, that node's — `onRail` with the session and the
 *  archive left out (the panel home's two sections, `splitHome`). */
export function inScope(t: Pick<TaskPulseTask, "canvas" | "target" | "project">, place: RailPlace): boolean {
  if (!inPlace(t, place)) return false;
  if (place.kind !== "canvas" || !place.file) return true;
  const named = !!t.canvas && t.canvas.env === place.env && t.canvas.name === place.name;
  // A row the server stamped names its node; one that predates `task.canvas`
  // is matched by its target, the node's file under the clone. BY NAME, not
  // by file: the page's selected file is guessed from the workbench's echo,
  // which names the node only (a widget's `.json` may be an `.html` on disk),
  // and a node's name is unique on its canvas.
  const want = nodeName(place.file);
  if (named) return !!t.canvas!.file && nodeName(t.canvas!.file) === want;
  if (place.dir === null) return false;
  const base = trimSlash(place.dir) + "/";
  const rest = (t.target || "").startsWith(base) ? t.target!.slice(base.length) : "";
  return !!rest && !rest.includes("/") && nodeName(rest) === want;
}

/** Is the row in this place at all — the place's ROOT: the folder (or under
 *  it), the file, the canvas (by its stamp, or by its clone as project). The
 *  node narrowing, the session and the archive are `onRail`'s, not this. */
export function inPlace(t: Pick<TaskPulseTask, "canvas" | "target" | "project">, place: RailPlace): boolean {
  if (place.kind === "folder") return inFolder(t, place.dir);
  if (place.kind === "file") return (t.target || "") === place.file;
  const named = !!t.canvas && t.canvas.env === place.env && t.canvas.name === place.name;
  return named || (place.dir !== null && t.project === place.dir);
}

/** The place a row lives in on its own, wherever the rail stands: its canvas
 *  when the server stamped one, else its project folder, else its target
 *  file. (The shell's favourite card, which belongs to no page, and a
 *  favourite's hover card on a rail somewhere else.) */
export function ownPlace(t: Pick<TaskPulseTask, "canvas" | "target" | "project">): RailPlace {
  if (t.canvas) return { kind: "canvas", env: t.canvas.env, name: t.canvas.name, dir: t.project || null };
  if (t.project) return { kind: "folder", dir: t.project, word: "Folder" };
  return { kind: "file", file: t.target || "" };
}

/** A NEW CHAT'S TASK FACTS (the panel's Claude home, no task yet; owner,
 *  2026-12-07: "these pills have them in expanded sidebar as well, in new
 *  task chat page"): what its task will say once it runs, for `ownPlace` /
 *  `railScope` — the canvas clone the target is or sits in (the server's
 *  `canvases.clone_dir_for` shape, `…/canvas/<env>/user/<name>`), else the
 *  folder it works in (`workdir`, agent.py's `_workdir`). */
/** …ON A CANVAS only as the server stamps one (tasks.py `_task_canvas`;
 *  Bugbot on #2768): the clone itself, or a node's source at its top level
 *  (`.py` / `.json` / `.md` / `.html`, no dotfile). Anything deeper, or any
 *  other top-level file, is a folder task like any other. */
export function homeTask(target: string, workdir: string): Pick<TaskPulseTask, "canvas" | "target" | "project"> {
  const clone = /^(.*\/canvas\/(unstable|staging|prod|custom)\/user\/([A-Za-z0-9_]+))(?:\/([^/]*))?\/?$/.exec(target);
  const file = clone?.[4] || "";
  if (clone && (!file || (!file.startsWith(".") && /\.(py|json|md|html)$/.test(file)))) {
    return { canvas: { env: clone[2] as WorkbenchEnv, name: clone[3], file }, target, project: clone[1] };
  }
  return { canvas: null, target, project: workdir };
}

/** THE PAGE A RAIL CHAT'S PLACE SHOWS IN THE LEFT TAB (`showPlaceTab`, D1604;
 *  owner, 2026-12-07: "opens the location in active tab or opens new tab and
 *  makes it active so i know this chat is associated with this tab"): the row's own place
 *  (`ownPlace`), as narrow as the row names it (owner, 2026-12-07: "if after
 *  folder we have a file associated it should open the file; for a node it
 *  should focus on node"). A canvas row on a node: the canvas with that node
 *  selected and zoomed to (`focus=node`, the node place tag's ask — the
 *  canvas's one tab moves onto it); else the whole canvas, nothing selected
 *  and fit in view (`focus=canvas`, the Canvas place tag's ask). A folder row
 *  whose file lies in it: that file (an app's index.html: the app, D1595);
 *  else the folder. A file row: its file. No chat on it: the press itself
 *  opens the chat, window A's way or the panel's. Null for a row with no
 *  place. */
export function placeTabHref(t: Pick<TaskPulseTask, "canvas" | "target" | "project"> & WebDoorFacts): string | null {
  // A WEB CHAT (D1742, BT-16): its tab — the one attached to it, else one on
  // its last page in its profile (the host's open rules, workspace-lib
  // `planOpen`).
  const web = webChatHref(t);
  if (web) return web;
  const at = ownPlace(t);
  if (at.kind === "canvas") {
    const scope = railScope(t, at);
    return scope.kind === "node"
      ? canvasPagePath(at.env, at.name, { file: scope.file, focus: "node" })
      : canvasPagePath(at.env, at.name, { focus: "canvas" });
  }
  const target = t.target ? trimSlash(t.target) : "";
  const dir = at.kind === "folder" ? trimSlash(at.dir) : "";
  // The root folder is no page: the row's file, if it names one.
  if (dir && !(target && target.startsWith(dir + "/"))) return urlForFsPath(dir);
  return target ? urlForFsPath(target) : null;
}

/** What a row says about its web chat (D1742): `Task.web` and its session. */
export interface WebDoorFacts {
  web?: TaskPulseTask["web"];
  session_id?: string | null;
}

/** THE TAB A WEB CHAT OPENS ON (D1742, BT-16; contract §5): `/browser` on
 *  its last page, in its profile, attached to it — or null for a row that is
 *  no web chat (or has no session yet). */
export function webChatHref(t: WebDoorFacts): string | null {
  const web = t.web;
  if (!web || !web.profile || !t.session_id) return null;
  // No last page yet (a chat started on a sign-in page): the start page, as
  // every new browser tab opens, never a blank one.
  if (!web.last_url) return browserPageUrl(START_PAGE_URL, { profile: web.profile, chat: t.session_id, start: true });
  return browserPageUrl(web.last_url, { profile: web.profile, chat: t.session_id });
}

/** THE PLACE A CARD'S WHERE-CHIP NAMES (RailPeek's head): the rail's own
 *  place when the row is in it, else the row's own (`ownPlace`) — a
 *  favourite from another canvas or folder, hovered on this rail, says where
 *  IT lives, not where the rail stands. */
export function chipPlace(t: Pick<TaskPulseTask, "canvas" | "target" | "project">, place: RailPlace): RailPlace {
  return inPlace(t, place) ? place : ownPlace(t);
}

/** The canvas the PAGE stands on, when the page can select a node in place
 *  (CanvasWorkspace `selectFromRail`): its env and
 *  name, the node selected now (its file, or null), and the select itself
 *  (null: the canvas as a whole). */
export interface RailHere {
  env: WorkbenchEnv;
  name: string;
  file: string | null;
  /** Select a node in the workbench (null: back to the whole canvas — the
   *  rail's canvas seat, the panel on the canvas chat). */
  select: (udfName: string | null) => void;
  /** The place tags' press (PlaceTags, 2026-11-06): select the node and
   *  zoom to it, or — null — deselect everything and fit the canvas in
   *  view; the panel's chat stays either way. */
  tag?: (udfName: string | null, sessionId?: string | null) => void;
}

/** WHERE THE WHERE-CHIP GOES (owner, 2026-11-04: "click on the tag — we
 *  should go to the page/node, wherever we have"): the place's own page —
 *  the canvas page (with the node selected when the chip names one, the
 *  `canvasPagePath`), the explorer's folder page, its file page.
 *  `href` is always that page (a modified click opens it in a tab); `select`
 *  is set only when the chip's canvas IS the page's (`here`): the page
 *  selects the node in the workbench instead of navigating.
 *
 *  NULL WHEN THE CHIP GOES NOWHERE (owner, 2026-11-05: "filled background
 *  only when a click navigates or does something"): the chip names the place
 *  the page already stands on — the same folder or file (`pageRoot`, the
 *  page's `placeRoot`), the same canvas with that node (or, for the whole
 *  canvas, no node) already selected. RailPeek draws that chip as plain
 *  text: no fill, no link, no `Open …` title. */
export interface ChipDoor {
  href: string;
  /** The navigation hint for a folder (router `navigateUrl` `isDir`). */
  isDir?: boolean;
  title: string;
  select?: { udfName: string | null };
}

export function chipDoor(
  scope: RailScope,
  at: RailPlace,
  here: Pick<RailHere, "env" | "name" | "file"> | null,
  pageRoot: string | null = null,
): ChipDoor | null {  if (at.kind === "canvas") {
    const file = scope.kind === "node" ? scope.file : undefined;
    // A node's link asks for the node (`focus=node`): a page URL naming a
    // node shows its chat only (2026-11-06), and a modified press opening
    // this in a tab should land selected (CodeRabbit on #2167).
    const href = canvasPagePath(at.env, at.name, file ? { file, focus: "node" } : undefined);
    const title = scope.kind === "node" ? `Open ${scope.name} on ${at.name}` : `Open the canvas ${at.name}`;
    if (!here || here.env !== at.env || here.name !== at.name) {
      // The whole canvas, named on its own page with no way to select in
      // place: nowhere to go.
      return scope.kind === "whole" && pageRoot === placeRoot(at) ? null : { href, title };
    }
    const udfName = scope.kind === "node" ? scope.name : null;
    const now = here.file ? nodeName(here.file) : null;
    // Already the selection: nothing to do.
    if (udfName === now) return null;
    return { href, title, select: { udfName } };
  }
  if (scope.kind === "file") {
    const door = { href: urlForFsPath(scope.file), title: `Open ${siteLabel(scope.file)}` };
    return `file:${scope.file}` === pageRoot ? null : door;
  }
  const door: ChipDoor =
    at.kind === "file"
      ? { href: urlForFsPath(at.file), title: `Open ${siteLabel(at.file)}` }
      : { href: urlForFsPath(trimSlash(at.dir)), isDir: true, title: `Open ${trimSlash(at.dir)}` };
  return placeRoot(at) === pageRoot ? null : door;
}

/** The profile's folder of a web chat at `at` (`railScope` "site": its site's
 *  parent), null for any other place. */
export function webProfileDir(scope: RailScope, at: RailPlace, web: boolean): string | null {
  if (at.kind !== "folder") return null;
  return scope.kind === "site" ? parentDir(at.dir) : web ? trimSlash(at.dir) : null;
}

/** A WEB CHAT STANDS ON ANY TAB OF ITS PROFILE (D1742, scope D6): the active
 *  tab is in the profile's folder or one of its sites'. */
export function standsInProfile(dir: string, pageRoot: string | null | undefined): boolean {
  return pageRoot === `folder:${dir}` || !!pageRoot?.startsWith(`folder:${dir}/`);
}

/** THE PLACE TAGS (shell/claude-rail PlaceTags; owner, 2026-11-06: "2 tags
 *  and a chevron between — `telemetry_data › Canvas`, `telemetry_data ›
 *  udf_1`, `folder › file`, `folder`"): the place a chat lives in, as one
 *  or two tags. The FIRST names the place itself — the canvas, the folder,
 *  the file — and opens its view. The SECOND says where in it: the word
 *  Canvas (its press also deselects every node and fits the whole canvas in
 *  view), the node (selected and zoomed to), the file under the folder (its
 *  preview). On the chat's own canvas (`here`: the page can select in place)
 *  the second tag acts in place through `select`; elsewhere its href carries
 *  the ask (`canvasPagePath` `focus`) for the canvas page to spend on
 *  arrival. A tag naming the place the page already stands on (`pageRoot`)
 *  goes nowhere: `door` null, drawn as plain text. The canvas tags keep the
 *  chat's session on their href (the chat follows the reader to the view,
 *  the window-B Open's way); the explorer's tags open the folder or the
 *  file alone. */
export interface PlaceTag {
  label: string;
  kind: "place" | "canvas" | "node" | "file" | "site";
  /** The full place in words, for the hover. */
  path: string;
  /** The node's or the file's own file (`hex.py`, `/…/src/app.py`): what the
   *  where-tag's icon is read off (PlaceTags `part="where"`). */
  file?: string;
  door: {
    href: string;
    isDir?: boolean;
    title: string;
    /** On the chat's own canvas: select this node (null: deselect
     *  everything and fit the canvas) in place instead of navigating. */
    select?: { udfName: string | null };
    /** A web chat's tab (D1742): the href is opened whole (its profile and
     *  chat ride its query), never cut to its bare page. */
    web?: boolean;
  } | null;
}

export function placeTags(
  scope: RailScope,
  at: RailPlace,
  opts: { pageRoot: string | null; here: boolean; sessionId?: string | null; webHref?: string | null },
): PlaceTag[] {
  const own = standsOn(at, opts.pageRoot);
  // A WEB CHAT'S TAGS (D1742, D1816, BT-16): the profile, then the site when
  // it lives in one — each a door to the chat's own tab (`webChatHref`), not
  // to the explorer. The profile's tag goes nowhere on a tab of that profile.
  // A new chat's home on a site wears them too, its doors the folders'.
  const profile = webProfileDir(scope, at, !!opts.webHref);
  if (profile !== null && at.kind === "folder" && (opts.webHref || scope.kind === "site")) {
    const tab = opts.webHref ? { href: opts.webHref, title: "Open this chat's tab", web: true } : null;
    const folder = (dir: string) => ({ href: urlForFsPath(dir), isDir: true, title: `Open ${dir}` });
    const first: PlaceTag = {
      label: lastSegment(profile) || profile,
      kind: "place",
      path: profile,
      door: standsInProfile(profile, opts.pageRoot) ? null : (tab ?? folder(profile)),
    };
    if (scope.kind !== "site") return [first];
    const dir = trimSlash(at.dir);
    return [first, { label: scope.name, kind: "site", path: dir, door: tab ?? (own ? null : folder(dir)) }];
  }
  const sessionId = opts.sessionId || undefined;
  if (at.kind === "canvas") {
    // The chat's session alone on the plain doors (the node goes on the
    // node tag's own href with `focus=node`, which selects it): the page's
    // node is the workbench's selection, never a URL's (tasks-lib `taskHref`).
    // `focus=view` on the plain doors: a tag's hop is a view move (owner,
    // 2026-11-07).
    const file = scope.kind === "node" ? scope.file : undefined;
    const base = canvasPagePath(at.env, at.name, { sessionId, focus: "view" });
    const first: PlaceTag = {
      label: at.name,
      kind: "place",
      path: at.name,
      door: own ? null : { href: base, title: `Open the canvas ${at.name}` },
    };
    if (scope.kind === "node") {
      return [
        first,
        {
          label: scope.name,
          kind: "node",
          path: `${scope.name} on ${at.name}`,
          file: scope.file,
          // The href carries the ask either way: in place a plain press
          // selects through `select`, a modified press opens the tab
          // selected (CodeRabbit on #2167).
          door: opts.here
            ? { href: canvasPagePath(at.env, at.name, { file, sessionId, focus: "node" }), title: `Select ${scope.name} on the canvas`, select: { udfName: scope.name } }
            : { href: canvasPagePath(at.env, at.name, { file, sessionId, focus: "node" }), title: `Open ${scope.name} on ${at.name}` },
        },
      ];
    }
    return [
      first,
      {
        label: "Canvas",
        kind: "canvas",
        path: at.name,
        door: opts.here
          ? { href: canvasPagePath(at.env, at.name, { sessionId, focus: "canvas" }), title: `Deselect everything and fit the canvas in view`, select: { udfName: null } }
          : { href: canvasPagePath(at.env, at.name, { sessionId, focus: "canvas" }), title: `Open the canvas ${at.name}, fit in view` },
      },
    ];
  }
  if (at.kind === "file") {
    return [
      {
        label: fileName(at.file) || at.file,
        kind: "place",
        path: at.file,
        door: own ? null : { href: urlForFsPath(at.file), title: `Open ${siteLabel(at.file)}` },
      },
    ];
  }
  const dir = trimSlash(at.dir);
  const first: PlaceTag = {
    label: lastSegment(dir) || dir,
    kind: "place",
    path: dir,
    door: own ? null : { href: urlForFsPath(dir), isDir: true, title: `Open ${dir}` },
  };
  if (scope.kind !== "file") return [first];
  return [
    first,
    {
      label: scope.name,
      kind: "file",
      path: scope.file,
      file: scope.file,
      door: `file:${scope.file}` === opts.pageRoot ? null : { href: urlForFsPath(scope.file), title: `Open ${siteLabel(scope.file)}` },
    },
  ];
}

/** DOES THE PLACE HAVE A WHERE-TAG (Akshil, 2026-11-16)? The second of
 *  `placeTags` — Canvas, the node, the file under the folder — which the
 *  unified head seats at its right end, before the count slot (TaskHead
 *  `where`). A whole folder or a file has the place tag alone. */
export function hasWhereTag(scope: RailScope, at: RailPlace): boolean {
  return at.kind === "canvas" || (at.kind === "folder" && (scope.kind === "file" || scope.kind === "site"));
}

/** THE FULL PLACE A WHERE-CHIP NAMES, as words: the plain-text chip's
 *  `title` (RailPeek, a chip that goes nowhere) — the door's `Open …` caption
 *  without the verb. */
export function chipPath(scope: RailScope, at: RailPlace): string {
  if (scope.kind === "file") return siteLabel(scope.file);
  if (at.kind === "canvas") return scope.kind === "node" ? `${scope.name} on ${at.name}` : at.name;
  if (at.kind === "file") return siteLabel(at.file);
  return trimSlash(at.dir);
}

/** WHAT THE WHERE-CHIP SAYS (RailPeek's head, both cards): a node or a file
 *  under the folder by its name; the whole of a folder or a file by the
 *  folder's or the file's own NAME (owner, 2026-11-04: not the bare word
 *  "Folder" — "insta-edit-pro"), the full path in its caption (RailPeek:
 *  the door's `Open …` title, or the plain chip's own `title`).
 *  A page that names its place itself keeps its word (the app page's
 *  "App"), and so does the canvas ("Canvas"). */
export function chipLabel(scope: RailScope, at: RailPlace): string {
  if (scope.kind !== "whole") return scope.name;
  if (at.kind === "file") return fileName(at.file) || scope.word;
  if (at.kind === "folder" && (!at.word || at.word === "Folder")) return lastSegment(at.dir) || scope.word;
  return scope.word;
}

function lastSegment(path: string): string {
  const p = trimSlash(path);
  return p.slice(p.lastIndexOf("/") + 1);
}

/** A file's name as a label prints it: an old site file's site, never its
 *  `.fusedsite` (D1742). */
function fileName(path: string): string {
  return siteLabel(lastSegment(path));
}

/** A node file's name as the workbench names the node: the file's stem
 *  (`hex.py` → `hex`, `widget_5.json` → `widget_5`). */
export function nodeName(file: string): string {
  const dot = file.lastIndexOf(".");
  return dot > 0 ? file.slice(0, dot) : file;
}

/** WHERE A ROW LIVES in its place (RailPeek's head says which — owner,
 *  2026-10-30: "I don't know if that chat is associated with a node or not"):
 *   - on a canvas: the canvas as a whole, or one NODE. A row the server
 *     stamped names its node file; one that predates `task.canvas` is read
 *     off its target under the clone. The node's name is the file's stem, as
 *     the workbench names it.
 *   - in a folder: the folder as a whole, or one FILE under it (its path
 *     relative to the folder — a chat on `src/app.py` in an app says so).
 *   - in a web site's folder in a browser profile: that SITE (D1816), named
 *     after its profile.
 *   - on a file: always the whole — every row on a file rail is that file's.
 *  `whole.word` is what the card calls the whole: "Canvas", "Folder", "App",
 *  "File". */
export type RailScope =
  | { kind: "whole"; word: string }
  | { kind: "node"; name: string; file: string }
  | { kind: "file"; name: string; file: string }
  | { kind: "site"; name: string };

export function railScope(
  t: Pick<TaskPulseTask, "canvas" | "target" | "project"> & WebDoorFacts,
  place: RailPlace,
): RailScope {
  if (place.kind === "file") return { kind: "whole", word: "File" };
  if (place.kind === "folder") {
    const base = trimSlash(place.dir) + "/";
    const target = t.target || "";
    if (target.startsWith(base)) {
      const rest = target.slice(base.length);
      // An old site file by its site, never its extension (D1742).
      if (rest) return { kind: "file", name: siteLabel(rest), file: target };
    }
    const site = trimSlash(t.project || "") === trimSlash(place.dir) ? t.web?.site : null;
    const name = site || sitePlaceOf(place.dir)?.site;
    if (name) return { kind: "site", name };
    return { kind: "whole", word: place.word || "Folder" };
  }
  let file = t.canvas?.file || "";
  if (!file && place.dir) {
    const base = trimSlash(place.dir) + "/";
    const target = t.target || "";
    if (target.startsWith(base)) {
      const rest = target.slice(base.length);
      if (rest && !rest.includes("/")) file = rest;
    }
  }
  if (!file) return { kind: "whole", word: "Canvas" };
  return { kind: "node", name: nodeName(file), file };
}

/** The place's own name for the rail's words ("Chats on …", the + title):
 *  the selected node, else the canvas; a folder's or file's last path
 *  segment. */
/** WHERE the rail stands, with the canvas's node narrowing left out: the
 *  same canvas with a node selected is the same place (ClaudeRail lets a held
 *  card go on a place CHANGE — a hop from one folder or file to the next —
 *  and a node selection on the canvas is not one: the held chat rides into
 *  the foot instead; owner, 2026-11-03). */
export function placeRoot(place: RailPlace): string {
  if (place.kind === "canvas") return `canvas:${place.env}:${place.name}`;
  return place.kind === "folder" ? `folder:${trimSlash(place.dir)}` : `file:${place.file}`;
}

/** ARE TWO TABS ONE PLACE to the rail (`railRows` `others`): their root, and
 *  a browser tab's attached chat (D1816). */
export function railTabKey(place: RailPlace): string {
  return placeRoot(place) + (place.kind === "folder" && place.chat ? `\n${place.chat}` : "");
}

/** DOES THE ACTIVE TAB STAND ON THIS PLACE (D1689)? Its own root — or, for a
 *  folder, a file directly in it: a file tab's place is its folder (the + menu
 *  names it so, WorkspaceHost `newTaskTag`), so that folder's chats are not
 *  "another place" there. The place tag's door and the panel composer's
 *  place-switch row both ask this, so they come and go together. */
export function standsOn(place: RailPlace, pageRoot: string | null | undefined): boolean {
  if (pageRoot == null) return false;
  const root = placeRoot(place);
  if (root === pageRoot) return true;
  if (place.kind !== "folder" || !pageRoot.startsWith("file:")) return false;
  const file = pageRoot.slice("file:".length);
  return file.slice(0, Math.max(file.lastIndexOf("/"), 0)) === trimSlash(place.dir);
}

/** HOW LOUD THE PANEL COMPOSER'S PLACE-SWITCH ROW IS (D1689, D1698): another
 *  place than the active tab's is the warning (`place`); the same place but
 *  another part of it — the whole canvas or another node while the chat is a
 *  node's, another file, the folder's own chat on a file — the quiet note
 *  (`where`), as it may well be meant; the very thing the tab would start a
 *  task on, no row. `chatTarget` is the chat's task target (null for a new
 *  chat), `tabTarget` the tab's new-task target (null on a page with no
 *  place of its own). `chatNode` is the node the server resolved for the
 *  chat's canvas (`task.canvas.file`, "" for the whole canvas): on a canvas
 *  it wins over the target's own spelling, which may reach the node through
 *  a link with another leaf name (D1698; CodeRabbit on #3012). */
export function switchToneOf(
  at: RailPlace,
  pageRoot: string | null | undefined,
  chatTarget: string | null | undefined,
  tabTarget: string | null | undefined,
  chatNode?: string | null,
): "place" | "where" | null {
  if (pageRoot == null) return null;
  if (!standsOn(at, pageRoot)) return "place";
  if (!chatTarget || !tabTarget) return null;
  const chatPart = at.kind === "canvas" && chatNode != null ? (chatNode ? nodeName(chatNode) : "") : partOf(at, chatTarget);
  return chatPart === partOf(at, tabTarget) ? null : "where";
}

/** Which part of the place a target is: on a canvas the NODE by name (its
 *  `.py` and its `.html` are one node; Bugbot on #3005) — "" for the canvas
 *  whole, whichever path names the clone — else the path itself. */
function partOf(at: RailPlace, target: string): string {
  const p = trimSlash(target);
  if (at.kind !== "canvas") return p;
  return /\.(py|json|md|html)$/.test(p) ? nodeName(p.slice(p.lastIndexOf("/") + 1)) : "";
}

export function placeName(place: RailPlace): string {
  if (place.kind === "canvas") return place.file ? nodeName(place.file) : "this canvas";
  const path = trimSlash(place.kind === "folder" ? place.dir : place.file);
  return path.slice(path.lastIndexOf("/") + 1) || path;
}

/** The place a narrowed rail lists in full (`railRows`): the canvas without
 *  its selected node, the folder an open file sits in. Any other place is
 *  its own. */
function widePlace(place: RailPlace): RailPlace {
  if (place.kind === "canvas") return { ...place, file: null };
  if (place.kind === "file" && place.dir) return { kind: "folder", dir: place.dir, sessionless: place.sessionless };
  return place;
}

/** THE PANEL HOME'S TWO SECTIONS (D1682; Akshil, 2026-12-14: "we show file
 *  associated first with a limit, and see more... and below it we show it of
 *  that folder … except the chats included in section above"; "canvas when
 *  we select a node … other nodes"; "the behaviour should be consistent in
 *  APP as well, py files and html files"): the rail's own narrowing
 *  (`railRows`: the open file in its folder, the selected node on its
 *  canvas), for the right panel's Recent chats on the active tab's home.
 *  `narrow`: the place the first section is (`inScope`); `wide`: the folder
 *  whose list (`taskInPane`) the second holds — the file's folder (the one
 *  it was opened in, else its parent), the canvas's clone. `ours` / `rest`:
 *  the two headings — the file's or the node's name; the folder's name, or
 *  the canvas's folder name (Akshil, 2026-12-14: "recent chats 'folder
 *  name' below and recent chats 'widget5'"). Null — nothing narrower to head
 *  the list — for a folder, an app page, a canvas with no node selected or
 *  not cloned yet. The projects below the folder follow either way (D1819,
 *  apps/claude `recent-sections`). */
export interface HomeSplit {
  narrow: RailPlace;
  wide: string;
  ours: string;
  rest: string;
}

export function homeSplit(place: RailPlace): HomeSplit | null {
  // A file selected in a folder's listing (Akshil, 2026-12-14: "it should
  // happen in file selection in listing as well"): the file's chats, then
  // the rest of this folder's — the file page's split, on the folder.
  if (place.kind === "folder" && place.file) {
    return homeSplit({ kind: "file", file: place.file, dir: place.dir });
  }
  if (place.kind === "file") {
    const file = trimSlash(place.file);
    const wide = trimSlash(place.dir || file.slice(0, file.lastIndexOf("/")));
    if (!wide || wide === file) return null;
    return { narrow: place, wide, ours: fileName(file), rest: lastSegment(wide) || wide };
  }
  if (place.kind === "canvas" && place.file && place.dir) {
    const wide = trimSlash(place.dir);
    return { narrow: place, wide, ours: nodeName(place.file), rest: lastSegment(wide) || wide };
  }
  return null;
}

/** The rows cut into the split's two sections, each in the order given (the
 *  List's): the narrow place's first, every other row after. */
export function splitHome<T extends Pick<TaskPulseTask, "canvas" | "target" | "project">>(
  rows: readonly T[],
  split: HomeSplit,
): { ours: T[]; rest: T[] } {
  const ours: T[] = [];
  const rest: T[] = [];
  for (const t of rows) (inScope(t, split.narrow) ? ours : rest).push(t);
  return { ours, rest };
}

/** One place's seats, in the List's order, and its narrow place (the node,
 *  the open file) when it has one — `railRows`' groups are cut from it. */
function placeSeats(
  rows: readonly TaskPulseTask[],
  listing: ReadonlyMap<string, Task>,
  place: RailPlace,
  now: number,
): { seats: RailRow[]; narrow: RailPlace | null } {
  const narrow =
    (place.kind === "canvas" && place.file) || (place.kind === "file" && place.dir) ? place : null;
  const at = narrow ? widePlace(narrow) : place;
  const pulseKeys = new Set(rows.map((t) => t.key));
  // Drafts the pulse does not carry (header): the listing's own draft rows
  // on this canvas stand in as their own pulse row — a `Task` is a superset.
  const drafts: TaskPulseTask[] = at.sessionless
    ? [...listing.values()].filter(
        (r) => !pulseKeys.has(r.key) && isDraftTask(r) && (onRail(r, at) || (narrow !== null && onRail(r, narrow))),
      )
    : [];
  // The narrow place's own rows are in the wide one by construction (a node
  // is on its canvas, a file under its folder) — and asked for by name all
  // the same, so a file page handed a folder that is not the file's (a path
  // spelled another way) still shows the file's chats.
  const mine = [...rows.filter((t) => onRail(t, at) || (narrow !== null && onRail(t, narrow))), ...drafts];
  const byKey = new Map(mine.map((t) => [t.key, t]));
  const held = new Map<string, Task>();
  const ranked: Task[] = mine.map((t) => {
    const row = listing.get(t.key);
    if (row) {
      held.set(t.key, row);
      // The live status is the pulse's (fresher than the listing).
      return { ...row, status: t.status };
    }
    // Not in the listing yet: the pulse row stands in. It is a `Pick` of the
    // Task — every field `sortForList` ranks by is in the pick (status, kind,
    // background_jobs, last_active, happened_at, next_run) and the fields it
    // lacks (draft, form, entry) read as absent, which is what a row with no
    // unsent words and no app page is.
    return t as Task;
  });
  const seats = sortForList(ranked, now)
    .map((row): RailRow | null => {
      const pulse = byKey.get(row.key);
      return pulse ? { pulse, row: held.get(row.key) ?? null } : null;
    })
    .filter((r): r is RailRow => r !== null);
  return { seats, narrow };
}

/**
 * The rail's seats, top to bottom.
 *
 * `now` is read once by the caller and handed down, as `sortForList` asks:
 * every row is placed against one instant.
 *
 * `others` — A WORKSPACE'S OTHER TABS (SPEC §56 WS-27): the places of every
 * other open tab. Their rows follow the active place's own, faded, as ONE
 * list in the List's order (status, then recency); a row already seated
 * higher is not seated again. Each such seat carries its tab's place (`at`),
 * so its card names where it lives. None: the rail of one page, unchanged.
 */
export function railRows(
  rows: readonly TaskPulseTask[],
  listing: ReadonlyMap<string, Task>,
  place: RailPlace,
  now: number = Date.now(),
  others: readonly RailPlace[] = [],
): RailRow[] {
  // A SELECTED NODE SORTS THE LIST, it no longer narrows it (owner,
  // 2026-11-10: "we show all tasks, the tasks related with node will sort up
  // and then there will be separator then the other tasks [faded]"): the
  // seats are the whole canvas's, the node's first (each group in the List's
  // order), the rest marked `off`.
  // AN OPEN FILE SORTS ITS FOLDER'S LIST THE SAME WAY (owner, 2026-11-16:
  // "let's do the same with file explorer, when we open a file"): the seats
  // are the folder's (the folder page's own rail), the file's first, the
  // rest marked `off`.
  const { seats, narrow } = placeSeats(rows, listing, place, now);
  let out = seats;
  if (narrow) {
    const ours: RailRow[] = [];
    const rest: RailRow[] = [];
    for (const s of seats) {
      if (onRail(s.pulse, narrow)) ours.push(s);
      else rest.push({ ...s, off: true });
    }
    out = [...ours, ...rest];
  }
  if (others.length === 0) return out;
  // ALL TABS' TASKS, TWO SECTIONS (owner, 2026-11-30: "after plus icon we
  // have active tabs tasks, then a separator and then inactive tabs tasks …
  // for 2nd section all inactive tabs task, based on status and recency"):
  // the active tab's seats above (its node's or file's first, the rest
  // faded, no line between them in a workspace — ClaudeRail), then EVERY
  // other tab's rows as ONE list in the List's order, faded. It was tab by
  // tab, each in its own order, until then (2026-11-28).
  const seen = new Set(out.map((s) => s.pulse.key));
  const theirs: RailRow[] = [];
  for (const other of others) {
    for (const s of placeSeats(rows, listing, other, now).seats) {
      if (seen.has(s.pulse.key)) continue;
      seen.add(s.pulse.key);
      // A file tab's folder rows live in the folder, not on the file; a
      // browser tab's attached chat may live anywhere (D1816).
      const at = inPlace(s.pulse, other) ? other : other.kind === "folder" ? ownPlace(s.pulse) : widePlace(other);
      theirs.push({ ...s, off: true, at });
    }
  }
  // …handed over in the order ONE place's rows are (`placeSeats`): the
  // pulse's own, a listing draft after them. `sortForList` does the
  // ordering; this only settles its ties the way one place's list does,
  // not tab after tab.
  const arrival = new Map(rows.map((t, i) => [t.key, i]));
  const rank = (s: RailRow) => arrival.get(s.pulse.key) ?? rows.length;
  theirs.sort((a, b) => rank(a) - rank(b));
  const byKey = new Map(theirs.map((s) => [s.pulse.key, s]));
  // Ranked as `placeSeats` ranks: the listing's row under the pulse's status.
  const ranked = theirs.map((s) => (s.row ? { ...s.row, status: s.pulse.status } : (s.pulse as Task)));
  return [...out, ...sortForList(ranked, now).map((t) => byKey.get(t.key)!)];
}

/** HOW MANY SLOTS A WORKSPACE RAIL'S SECTION SHOWS AT LEAST (owner,
 *  2026-11-30: "we show 3 items at max in active tab tasks and inactive tabs
 *  section") — the floor since the sections grow with the rail's height
 *  (`sectionSlots`): two tasks and the count item. */
export const SECTION_SLOTS = 3;

/** …AND AT MOST (owner, 2026-11-30: "let it occupy as much height as possible
 *  for tasks and then show max 5 tasks then a more button for both active and
 *  inactive tabs"): five tasks and the count item. */
export const SECTION_SLOTS_MAX = 6;

/** How many slots each section of a workspace rail draws. */
export type SectionSlots = Record<RailSection, number>;

/** The px one slot takes in the list (claude-rail.css: a 28px seat and the
 *  4px gap), and what the tabs' hairline adds (1px, 2px margins, its gap). */
const SLOT_PX = 32;
/** …and on the left bar (D1641, workspace.css "THE LEFT BAR'S MEASURE"): a
 *  30px icon and the 10px gap. */
const SLOT_PX_LEFT = 40;
const SECTION_SEP_PX = 9;

/** HOW MANY SLOTS FIT A LIST `px` TALL (its box, wash padding included — the
 *  padding is what the last slot's missing gap gives back), `sep` when the
 *  tabs' hairline stands in it. */
export function slotsThatFit(px: number, sep: boolean): number {
  return Math.max(0, Math.floor((px - (sep ? SECTION_SEP_PX : 0)) / (railOnLeft() ? SLOT_PX_LEFT : SLOT_PX)));
}

/**
 * THE SECTIONS' SLOTS FOR THE ROOM THERE IS (owner, 2026-11-30: "make it
 * dynamic with height … if there is no space then first the inactive tabs
 * will shrink till 2+2 and then active tabs will shrink 2+2"). Each section
 * wants a slot per task, six at most (five tasks and the count item); with
 * fewer than that many `room` slots in the rail the OTHER tabs' section
 * gives way first, down to three (two tasks and the count item), then the
 * active tab's, down to the same. Below that the list scrolls, as it did.
 */
export function sectionSlots(active: number, others: number, room: number): SectionSlots {
  const want = (n: number) => Math.min(n, SECTION_SLOTS_MAX);
  const floor = (n: number) => Math.min(n, SECTION_SLOTS);
  const o = Math.max(floor(others), Math.min(want(others), room - want(active)));
  const a = Math.max(floor(active), Math.min(want(active), room - o));
  return { active: a, others: o };
}

/** One slot of a workspace rail's list: a task's ring, or the section's
 *  count item — the door to the tasks it does not draw. */
export type RailItem =
  | { kind: "seat"; seat: RailRow }
  | {
      kind: "more";
      section: RailSection;
      hidden: number;
      seats: RailRow[];
      /** The inbox's hidden bots (rail-inbox `inboxItems`, D1640): the count
       *  item's list rows them among its tasks. */
      bots?: BotPulseRow[];
    };

/** The two sections of a workspace rail (`railRows`): the active tab's
 *  tasks, and every other tab's (the seats that carry `at`). */
export type RailSection = "active" | "others";

export const sectionOf = (seat: RailRow): RailSection => (seat.at ? "others" : "active");

/**
 * A WORKSPACE RAIL'S LIST, CAPPED PER SECTION (owner, 2026-11-30: "first two
 * items are tasks, then third item will be a task, or a x+ count … if there
 * is 0/1/2 tasks we show them as 0/1/2 task items. if there are 3 tasks we
 * show 3 tasks as is. if there are 4 or more we show first two then say 2+
 * more"). `seats` is `railRows`' answer — the active tab's first, then the
 * other tabs' — and its order is kept: a section of up to its `slots` seats
 * is drawn whole; a longer one keeps its first `slots - 1` and ends in a
 * count item for the rest. The slots are the rail's height's to say
 * (`sectionSlots`): three a section until it is measured.
 */
export function capSections(
  seats: readonly RailRow[],
  slots: SectionSlots = { active: SECTION_SLOTS, others: SECTION_SLOTS },
): RailItem[] {
  const out: RailItem[] = [];
  for (const section of ["active", "others"] as const) {
    const own = seats.filter((s) => sectionOf(s) === section);
    const n = Math.max(slots[section], SECTION_SLOTS);
    const whole = own.length <= n;
    for (const seat of whole ? own : own.slice(0, n - 1)) out.push({ kind: "seat", seat });
    if (!whole) {
      const rest = own.slice(n - 1);
      out.push({ kind: "more", section, hidden: rest.length, seats: rest });
    }
  }
  return out;
}

/**
 * A WORKSPACE RAIL'S LIST IS ONE LIST (owner, 2026-12-07: "remove the faded
 * out thing and line between sessions, rather they should be sorted by status
 * and recency, so we are removing active tab link behaviour between right
 * rail task order and active tab"): every tab's seats (`railRows`) in the
 * List's order (`sortForList`), the inactive tabs' rows faded (`at`, the tab
 * a row came from) — no section, no hairline.
 */
export function flatRail(seats: readonly RailRow[], now: number = Date.now()): RailRow[] {
  const byKey = new Map(seats.map((s) => [s.pulse.key, s]));
  // Recency first, so the List's ties fall by it and not by the place's own
  // order (a node's or a file's chats came first: `railRows`).
  const seen = (s: RailRow) => s.pulse.last_active ?? s.pulse.happened_at ?? 0;
  const byRecency = [...seats].sort((a, b) => seen(b) - seen(a));
  const ranked = byRecency.map((s) => (s.row ? { ...s.row, status: s.pulse.status } : (s.pulse as Task)));
  // FADED: an inactive tab's row (it carries `at`, the tab it came from;
  // owner, 2026-12-07: "bring back the fading … we fade out tasks that are of
  // inactive tabs, no sorting change"); the active tab's rows are plain.
  return sortForList(ranked, now).map((t) => {
    const s = byKey.get(t.key)!;
    const off = !!s.at;
    return s.off === off ? s : { ...s, off };
  });
}

/** THE ONE LIST, CAPPED (`flatRail`): up to `slots` seats drawn whole; a
 *  longer list keeps its first `slots - 1` and ends in one count item for the
 *  rest — `capSections`' rule, for a single section. */
export function capList(seats: readonly RailRow[], slots: number): RailItem[] {
  const n = Math.max(slots, SECTION_SLOTS);
  if (seats.length <= n) return seats.map((seat) => ({ kind: "seat", seat }));
  const out: RailItem[] = seats.slice(0, n - 1).map((seat) => ({ kind: "seat", seat }));
  const rest = seats.slice(n - 1);
  out.push({ kind: "more", section: "active", hidden: rest.length, seats: rest });
  return out;
}

/** The count item's name, and its list's: how many it stands for — tasks,
 *  and the inbox's bots when some are behind it (D1640). */
export function moreWords(hidden: number, withBots = false): string {
  return `${hidden} more ${withBots ? "tasks and bots" : "tasks"}`;
}

/** The count item's words: how many tasks it stands for — never more than
 *  one digit (owner, 2026-11-30: "two plus, have a cap at 9+"). THE PLUS
 *  ONLY WHERE THE NUMBER IS CUT (D1690; QA: "with exactly four hidden items
 *  the count reads 4+"): up to nine it is the exact count, "4"; past nine,
 *  "9+". */
export function moreLabel(hidden: number): string {
  const n = Math.max(hidden, 1);
  return n > 9 ? "9+" : String(n);
}

/** The folder a place's tasks are filed under on the Tasks page (its Project
 *  view's key, a task's `project`): a folder itself, a file's folder, a
 *  canvas's own folder. Null when the place has none to name (a canvas with
 *  no folder on this machine). */
export function placeProject(place: RailPlace): string | null {
  // A real folder only: a workspace tab with no place of its own (Home)
  // stands on a folder no path names, and that is no project.
  const real = (dir: string | null | undefined): string | null => {
    const d = trimSlash(dir || "");
    return isAbsoluteDir(d) ? d : null;
  };
  if (place.kind === "folder") return real(place.dir);
  if (place.kind === "canvas") return real(place.dir);
  if (place.dir) return real(place.dir);
  const file = trimSlash(place.file);
  const cut = file.lastIndexOf("/");
  return cut > 0 ? real(file.slice(0, cut)) : null;
}

/** An absolute folder path (a drive letter's, on Windows) — what a project
 *  is, and what the workspace's URL accepts as one (workspace-lib
 *  `parseRight`). */
export function isAbsoluteDir(dir: string): boolean {
  return /^(\/|[A-Za-z]:[\\/])/.test(dir);
}

/**
 * THE PROJECTS A SECTION'S COUNT ITEM FILTERS THE TASKS PAGE TO (owner,
 * 2026-11-30: "for active it is only one project … for inactive tabs it is
 * filtered on folders/canvases of all inactive tabs open"): each of the
 * section's places' own folder (`placeProject`), and — for a place that has
 * none to name — the projects its seats carry. No folder twice; the places'
 * order kept.
 */
export function sectionProjects(places: readonly RailPlace[], seats: readonly RailRow[]): string[] {
  const out: string[] = [];
  const add = (p: string | null | undefined) => {
    const dir = trimSlash(p || "");
    if (isAbsoluteDir(dir) && !out.includes(dir)) out.push(dir);
  };
  for (const place of places) {
    const own = placeProject(place);
    if (own) add(own);
    // …its own seats': every seat of the active place's section (they carry
    // no `at`), an other tab's by the place it was seated for.
    else for (const s of seats) if (!s.at || placeRoot(s.at) === placeRoot(place)) add(s.pulse.project);
  }
  return out;
}

/** A web chat's profile name (D1742): its row's, else its folder's. */
export function webPlaceName(t: Pick<TaskPulseTask, "project"> & WebDoorFacts): string {
  return t.web?.profile_name || (trimSlash(t.project || "").split("/").pop() ?? "");
}

/** THE NAME BEFORE A RING'S TITLE in its hover row (owner, 2026-11-30:
 *  "let's show foldername/canvasname title, msg count and time"): the row's
 *  own canvas, else its project folder's name, else — a row with no
 *  project — the folder its target file sits in, or the target itself when
 *  it names a folder (no dot in its last segment: a path alone cannot
 *  say more). Empty when it has none. */
export function placeLabel(t: Pick<TaskPulseTask, "canvas" | "target" | "project"> & WebDoorFacts): string {
  if (t.canvas?.name) return t.canvas.name;
  // A web chat (D1742, BT-16): its profile and its site, the joined crumb's
  // words ("Work / en.wikipedia.org").
  if (t.web?.profile) return [webPlaceName(t), t.web.site].filter(Boolean).join(" / ");
  const last = (path: string) => path.slice(path.lastIndexOf("/") + 1);
  const project = trimSlash(t.project || "");
  if (project) return last(project) || project;
  const target = trimSlash(t.target || "");
  const name = last(target);
  if (name && !name.includes(".")) return name;
  const cut = target.lastIndexOf("/");
  return cut > 0 ? last(target.slice(0, cut)) : "";
}

/** A QUEUED FORM ROW'S DOOR (owner, 2026-11-09: "with project queue flag on,
 *  the queued tasks don't appear on the rail"). A task the New task form, a
 *  page (`fused.tasks.create`) or the calendar put in a busy folder's line is
 *  a `pending:<entry>` row with no session, and `taskHref` gives it no door —
 *  only a CHAT's queued words open a chat (tasks-lib `taskHrefView`). The
 *  rail drew no ring for a row with no door, so those tasks left the rail
 *  while the panel's Recent list showed them. Their door is the panel list's
 *  own (apps/claude/ui/Lists `pressFor`): the Edit card on the one message
 *  waiting (`upcomingEditEntry`). Queued rows only — an Upcoming row keeps
 *  the rail's old answer — and only once the listing holds the full row
 *  (the entry is read off its messages), as a draft's door waits for it. */
export function queuedEditHref(row: Task | null, status: string): string | null {
  if (!row || row.session_id) return null;
  const live = { ...row, status } as Task;
  if (taskColumn(live) !== "queued") return null;
  const entry = upcomingEditEntry(live);
  return entry ? `${SCHEDULE_URL}?edit=${encodeURIComponent(entry)}` : null;
}

/** WHETHER A RAIL RING PAINTS RED OFF `failed` — the List row's and the
 *  panel head's own rule (tasks-lib `ringFailed`: settled lanes only).
 *  `failed` is history (the newest run broke) and can stay true while the
 *  chat runs again; passed raw, a running chat wore the Blocked red on the
 *  rail rings (favourites and inbox) and their cards while the panel head
 *  said In progress. Asked of BOTH statuses: the pulse's (fresher, what the
 *  ring draws) and the held listing row's, whose `failed` this is — the
 *  listing can lag the pulse, and a chat that went on and then finished
 *  cleanly would flash red for that beat (pulse `done`, row still the old
 *  failure). Red waits until the two agree, as the Tasks List does. No row
 *  held, no flag. */
export function railRingFailed(
  row: Pick<Task, "failed" | "status"> | null | undefined,
  status: Task["status"],
): boolean {
  return !!row && ringFailed(row) && ringFailed({ status, failed: true });
}

/** What a pressed ring's row reported at the press. */
export interface ReadMark {
  unread: number;
  happened: number;
}

/** The mark a press on this row leaves, or null when it has nothing to
 *  clear (a second press on a hollow ring posts nothing). */
export function readMark(t: Pick<TaskPulseTask, "unread" | "happened_at">): ReadMark | null {
  return t.unread > 0 ? { unread: t.unread, happened: t.happened_at ?? 0 } : null;
}

/** Is the dot held off by this mark: the row still reports exactly what the
 *  press cleared. */
export function dotCleared(
  mark: ReadMark | undefined,
  t: Pick<TaskPulseTask, "unread" | "happened_at">,
): boolean {
  return !!mark && t.unread === mark.unread && (t.happened_at ?? 0) === mark.happened;
}

/** The marks still worth holding after the rows moved: a mark whose row is
 *  gone, or no longer reports what the press cleared (header), is spent.
 *  Returns the same map when nothing is spent, so a state set is a no-op. */
export function keepMarks(
  marks: ReadonlyMap<string, ReadMark>,
  rows: readonly Pick<TaskPulseTask, "key" | "unread" | "happened_at">[],
): ReadonlyMap<string, ReadMark> {
  if (marks.size === 0) return marks;
  const byKey = new Map(rows.map((t) => [t.key, t]));
  let out: Map<string, ReadMark> | null = null;
  for (const [key, mark] of marks) {
    const t = byKey.get(key);
    if (t && dotCleared(mark, t)) continue;
    if (!out) out = new Map(marks);
    out.delete(key);
  }
  return out ?? marks;
}

/** THE FAVOURITES (owner, 2026-11-03): every starred, un-archived task, from
 *  ANYWHERE — a favourite is not tied to the place the rail stands on, so
 *  `onRail` is deliberately not asked. Newest movement first (`happened_at`),
 *  ties by key so the foot never reshuffles between reads. The rows are the
 *  GLOBAL pulse's; `full` hands each its listing row when it is held. */
export function favSeats(rows: readonly TaskPulseTask[], full: ReadonlyMap<string, Task>): RailRow[] {
  const byKey = (a: TaskPulseTask, b: TaskPulseTask) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const byActivity = (a: TaskPulseTask, b: TaskPulseTask) => (b.happened_at ?? 0) - (a.happened_at ?? 0) || byKey(a, b);
  // THE BLOCKED FIRST (owner, 2026-11-05: "blocked tasks will also be added
  // on top of favourites — even a non-fav task"; rail-peek-lib `favLike`):
  // every blocked, unstarred chat with a door (a row with no session has no
  // ring), newest activity first. A starred blocked chat is a favourite
  // already, in its place among them.
  const blocked = rows
    .filter((t) => isBlockedChat(t) && !t.starred && t.status !== "archived" && !!t.session_id)
    .sort(byActivity);
  // …THEN THE STARRED, NEWEST STAR FIRST (owner, 2026-11-05: "sort order for
  // fav tasks will be new favourites on top"): by when it was starred
  // (`starred_at`, the server's record), the chat's own activity breaking
  // ties — and standing in for an older server that sends no stamp.
  const starred = rows
    .filter((t) => t.starred && t.status !== "archived")
    .sort((a, b) => (b.starred_at ?? 0) - (a.starred_at ?? 0) || byActivity(a, b));
  return [...blocked, ...starred].map((pulse) => ({ pulse, row: full.get(pulse.key) ?? null }));
}

/** THE PINNED BOTS (owner, 2026-11-05: "have the right sidebar go all the
 *  way and have bots below it — pinned bots show up there"): every pinned,
 *  un-hidden bot. In the pulse's order (the Bots page's own: pinned first)
 *  — or, with `footOrder` (owner, 2026-11-08), the Bots
 *  page's order (apps/bots lib/order `botOrder`: waiting on you and not yet
 *  read first, then the bot you last wrote to, then the newest made), top to
 *  bottom as the page reads. The rail draws it bottom-up (ClaudeRail; owner,
 *  2026-11-09: "1st pin bottom right, 2nd pin 2nd to the bottom"), after a
 *  top-down stack on 2026-11-08. An older server's pulse
 *  carries no `pinned`: none; one without `last_user_ts`/`created` sorts by
 *  waiting alone. */
export function pinnedBots<
  B extends { pinned?: boolean; hidden?: boolean; status?: string; seq?: number; news_seq?: number | null; seen_seq?: number | null; last_user_ts?: number; created?: number },
>(bots: readonly B[], o: { footOrder?: boolean } = {}): B[] {
  const out = bots.filter((b) => b.pinned === true && !b.hidden);
  if (!o.footOrder) return out;
  // The page's waiting-first rule (apps/bots lib/unread `waitingUnread`):
  // waiting, and never opened or carrying news past the read mark.
  const waiting = (b: B) => {
    if (b.status !== "waiting") return false;
    if (typeof b.seen_seq !== "number") return true;
    const newest = typeof b.news_seq === "number" ? b.news_seq : (b.seq ?? 0);
    return newest > b.seen_seq;
  };
  const recency = (b: B) => b.last_user_ts || b.created || 0;
  return out.sort((a, b) => Number(waiting(b)) - Number(waiting(a)) || recency(b) - recency(a));
}

/** THE FOOT'S BOT ORDER HOLDS (owner, 2026-11-09: "when you click on bots
 *  that is when it reorders again, which is confusing — it should be set on
 *  mount only"): `pinnedBots`' order is taken once, and after that a bot
 *  keeps its seat whatever its status or last message does — a press marks
 *  it read and writes to it, which used to move it. `held` is the order so
 *  far (ids); bots in it keep their places, a bot not in it (newly pinned)
 *  joins at the end in `sorted`'s order, a bot gone from `sorted` leaves. */
export function holdOrder<B extends { id: string }>(held: readonly string[], sorted: readonly B[]): B[] {
  const byId = new Map(sorted.map((b) => [b.id, b]));
  const out: B[] = [];
  for (const id of held) {
    const b = byId.get(id);
    if (b) {
      out.push(b);
      byId.delete(id);
    }
  }
  for (const b of sorted) if (byId.has(b.id)) out.push(b);
  return out;
}

/** THE HELD ORDER ACROSS THE RAIL'S SWITCHES (CodeRabbit on #2205): `on` is
 *  "the foot draws pinned bots in the held order" (the Bots gate). Off, the held order is dropped, so the next on re-seeds it
 *  from `pinnedBots`' sort instead of restoring seats from before. On,
 *  `holdOrder` decides and its ids are the held order — a bot gone from the
 *  list leaves it. An EMPTY list keeps the held order: it is no answer about
 *  seats (a feeder publishing before its first read), and the faces come
 *  back where they stood. */
export function holdBotOrder<B extends { id: string }>(
  held: readonly string[],
  sorted: readonly B[],
  on: boolean,
): { held: string[]; out: B[] } {
  if (!on) return { held: [], out: [...sorted] };
  const out = holdOrder(held, sorted);
  return { held: out.length > 0 ? out.map((b) => b.id) : [...held], out };
}

/** WHERE A PINNED BOT'S RING GOES (ClaudeRail `ringOf` for bots; owner,
 *  2026-11-05: "a small overlay that just displays the chat exchange of the
 *  bot, the same as the task floating box"): its CARD (BotPeek — a hover
 *  previews, a press pins, as the list's rings do), unless the row left no
 *  room for one (RailPeek's `onNoRoom` rule), or the reader is ON THE BOTS PAGE already — the page
 *  shows the bot itself, and a second mount of its thread beside the page's
 *  own would be two threads on one store; there the ring is the page's door,
 *  as it was. The door is the bot's page (`/bots/<id>`) in every case the
 *  card is not. */
export function botRingRoute(o: { noRoom: boolean }): "door" | "card" {
  // ON THE BOTS PAGE TOO (owner, 2026-11-06: "in the Bots page we should
  // change the view only when we click Open; clicking a bot should open the
  // window, and Open then opens that bot" — the favourites' rule): the ring
  // is a door only with no room for a card.
  return o.noRoom ? "door" : "card";
}

/** THE BOT CARD'S STATUS WORDS (BotPeek's head, the ring's menu and label):
 *  every surface's one vocabulary (platform/lib/bot-status, D1691) — "" for
 *  idle, so a card over a red error the reader ignored does not say "idle". */
export { botStatusWords } from "@platform/lib/bot-status";

/** WHICH RING OF A SECTION WEARS THE ACTIVE WASH (owner, 2026-11-04: "in one
 *  section at a time only one item should be active"): the first of
 *  `wants`, in order, that is one of the section's `keys` — or none. The
 *  favourites ask for their open card's ring, then their last-pressed ring;
 *  the list for the ring its pinned card shows, then its last-pressed ring,
 *  then the session the page's URL names (ClaudeRail). */
export function activeRing(keys: readonly string[], wants: readonly (string | null | undefined)[]): string | null {
  for (const w of wants) if (w && keys.includes(w)) return w;
  return null;
}

/** WHAT ONE RING WEARS, AND WHETHER IT OPENS THE RAIL'S HOVER CARD
 *  (ClaudeRail `ringOf`), pure so the per-section rules are provable:
 *   - `.is-open` on the favourites' ring whose card is open in this window,
 *     which then wears no `.is-last` beside it;
 *   - `.peeked` while the rail's card shows the ring's chat — a hover's
 *     wash, transient — but the PERSISTENT washes never on a favourite: a
 *     favourite's press opens the favourite's own card and never pins this
 *     rail's (`is-pinned`). A press INSIDE the rail's card over a favourite's
 *     ring may still hold that card (typing in it); its ring keeps
 *     `.peeked` only;
 *   - WHILE ANY FAVOURITE'S CARD IS OPEN, NO FAVOURITE RING OPENS A HOVER CARD
 *     (`hovers` false; owner, 2026-11-04: "if one item is open, when we
 *     hover on another it should NOT show another preview — only the tooltip
 *     with the title"): every ring of the favourites' section, and — for a
 *     moment after a star pressed in the rail's card, before the pulse moves
 *     it to the foot — the open one still in the list (rail-peek-lib
 *     `railOpenFav`). Their hover is the caption. With none open they hover
 *     like list rings. List rings are unchanged;
 *   - …AND WITH NONE OPEN, A FAVOURITE'S RING HOVERS IN WINDOW B (owner,
 *     2026-11-05: two sections, two windows): its hover opens the favourites'
 *     card (FavouritePeek's hover mode, `favHoverKey`), never the rail's —
 *     so a card pinned on a list chat is untouched by it, and a list ring's
 *     hover never touches an open favourite's card. A list ring over a pinned
 *     card still shows its caption alone ("click only", `titleOnly`); a
 *     favourite's ring never does for the list's pin. */
export interface RingMarkInput {
  key: string;
  /** In the favourites section. */
  foot: boolean;
  /** The chat the rail's card shows, and whether a press pinned it. */
  peekKey: string | null;
  pinned: boolean;
  /** This window's open favourite as the rail counts it (`railOpenFav`). */
  openFavKey: string | null;
  /** The favourite whose HOVER card (window B) is up: its ring wears the
   *  hover wash (`.peeked`). */
  favHoverKey?: string | null;
  /** WINDOW B IS HELD BY A BOT'S CARD (ClaudeRail `botPinned`; owner,
   *  2026-11-06: "treat fav bots and fav tasks as one window"): a
   *  favourite's ring hovers nothing meanwhile — its caption, as beside an
   *  open favourite's card; a press still takes the window. */
  botHeld?: boolean;
  /** Another of window A's cards is pinned — the + popover, the Tasks card
   *  (ClaudeRail `aHovers`): a list ring's hover shows no card then, so its
   *  caption is its title (Bugbot on #2201; the rule of #2194 kept). */
  windowAHeld?: boolean;
}

export function ringMarks(o: RingMarkInput): {
  classes: string[];
  hovers: boolean;
  favRing: boolean;
  titleOnly: boolean;
} {
  const peeked = o.foot ? o.favHoverKey === o.key : o.peekKey === o.key;
  // THE SECTIONS DO NOT SEE EACH OTHER (owner, 2026-11-05): the open
  // favourite's ring is the one in the FAVOURITES section; a list ring on
  // the same chat is a list ring, whatever window B shows.
  const favRing = o.foot && o.openFavKey === o.key;
  const classes: string[] = [];
  // ONLY AN OPEN WINDOW LIGHTS A RING (owner, 2026-11-09: "let's not show
  // last selected state, only show active state when the window is open, so
  // we know this ring made it open"): neither the URL's session nor the last
  // press marks a ring — only `.peeked` / `.is-pinned` / `.is-open`, which
  // last exactly as long as the ring's card stands.
  if (peeked) classes.push("peeked");
  if (peeked && o.pinned && !o.foot && !favRing) classes.push("is-pinned");
  if (o.foot) classes.push("is-fav");
  if (o.foot && o.openFavKey === o.key) classes.push("is-open");
  // While ANY favourite's card is open — or a bot's card holds window B
  // (`botHeld`) — every favourite-section ring shows its caption only.
  const silenced = (o.openFavKey !== null || !!o.botHeld) && o.foot;
  // Every ring hovers whatever the panel shows (owner, 2026-11-08: a task's
  // ring is the same ring beside the open panel): the chat may stand in the
  // panel and in the card at once (owner, 2026-11-05).
  const hovers = !silenced;
  // The caption alone: the ring's hover shows no card — another LIST ring
  // while the list's card is pinned (a favourite's ring is window B's and is
  // never held back by it), the open favourite's ring, a silenced one.
  const pinnedElsewhere = !o.foot && ((o.pinned && o.peekKey !== null && o.peekKey !== o.key) || !!o.windowAHeld);
  const titleOnly = pinnedElsewhere || favRing || !hovers;
  return { classes, hovers, favRing, titleOnly };
}

/** WHAT A LIST RING'S PLAIN PRESS DOES (ClaudeRail `pressRing`; owner,
 *  2026-11-08: "the behaviour of all the tasks is the same: click a task, the
 *  window opens — we remove the link between a task click and the expanded
 *  sidebar; the only link is Open"): the card pins (`"card"`) where the hover
 *  card has room, else the chat's door (`"door"`). A favourite's ring is not
 *  asked: its press opens the favourite's card. */
export function ringPress(o: { noRoom: boolean }): "card" | "door" {
  return o.noRoom ? "door" : "card";
}

/** AFTER A CLICK, ONLY A CLICK CHANGES WINDOW A (owner, 2026-11-08: "when
 *  clicked on a task, hovering on other items should not make [the window]
 *  be in hover mode … drafts and + and tasks icon change the window of hover,
 *  this shouldn't happen. after a click only a click can change the window").
 *  Window A is one seat with a few doors — the list's rings (its chat card),
 *  the + and the draft rings (the New task popover) and the Tasks count items (the
 *  Tasks card) — each with its own intent machine, and each machine already
 *  ignores a hover while ITS OWN card is pinned. This is the rule across
 *  them: while ANY window A card is pinned (or a draft's modal card is up),
 *  no window A door previews on a hover — a press is what swaps the window.
 *  Window B (a favourite's card, a bot's) is the other section's and never
 *  enters into it. */
export function windowAHovers(o: {
  /** The list's chat card is up and pinned. */
  listPinned: boolean;
  /** The New task popover is up and pinned. */
  popPinned: boolean;
  /** The Tasks card is up and pinned. */
  tasksPinned: boolean;
  /** A draft's modal card (not the popover) is up. */
  modalCard: boolean;
}): boolean {
  return !o.listPinned && !o.popPinned && !o.tasksPinned && !o.modalCard;
}

/** A pointer that arrives on a rail door with a button held is a drag passing
 *  through — a text selection, a resize, a scrollbar — not a hover, so it
 *  opens no card (owner, 2026-11-10: a selection dragged across the rail
 *  popped a card and broke the selection). The next plain arrival, once the
 *  button is up, hovers as ever. */
export function dragging(e: { buttons: number }): boolean {
  return e.buttons !== 0;
}

// A TAB A CARD'S PLACE TAG OPENED (Akshil, 2026-12-05: "click on top left
// project folder tag shouldn't close the click/hover preview"): in a workspace
// the tag opens (or switches to) the place's tab, and the rail follows that
// tab — a hop (the rail's place change, window B's path) and the new tab's
// frame taking the keyboard (the window's blur), each of which closes a temp
// card. The card the tag was pressed in is spared ONE of each: for that chat
// only, within a short while, and each spent once used — a later hop (Back)
// or a later press into a frame closes it as ever (CodeRabbit on #2714).
const TAB_HOLD_MS = 1500;
let tabHold: { key: string; until: number; hop: boolean; blur: boolean } | null = null;

/** The place tag of chat `key`'s card is opening a tab (RailPeek). */
export function holdThroughTab(key: string, now = Date.now()): void {
  tabHold = { key, until: now + TAB_HOLD_MS, hop: true, blur: true };
}

/** Whether chat `key`'s card is spared this `closer` — the hop or the blur the
 *  tab its place tag opened makes (ClaudeRail's place change and frame blur,
 *  FavouritePeek's page hop). A yes spends it. */
export function heldThroughTab(key: string | null, closer: "hop" | "blur", now = Date.now()): boolean {
  const h = tabHold;
  if (!h || key === null || h.key !== key || now >= h.until || !h[closer]) return false;
  tabHold = { ...h, [closer]: false };
  return true;
}
