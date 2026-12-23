// RECENT CHATS AS A PROJECT VIEW (D1819, amending D1682): on a folder, the
// folder's own chats, then one section per folder below it that has chats of
// its own. Pure, over the rows the list already holds; the cut, the names and
// the order are the Tasks page's (`groupRows`, `sortForList`), not a second set.
import type { Task } from "@platform/lib/api";
import type { ProfilesState } from "@platform/lib/browser-profiles";
import { isSiteFile, maybeProfileDir, profileFace, siteLabel, siteOfPath } from "@platform/lib/web-chat";
import { splitHome, type HomeSplit } from "@shell/claude-rail/claude-rail-lib";
import { activityAt, basename, boardLane, groupRows, inFlight, sortForList, taskColumn } from "@shell/tasks-lib";
import { paneSlashes, taskBelowPane, taskInPane, trimSlash } from "./list-rows";

/** The rows a section shows before its "See more" (Akshil, 2026-12-14: "we
 *  show file associated first with a limit, and see more"). */
export const SECTION_CAP = 5;

/** A project idle for longer starts folded (Akshil, 2026-12-23: "we only show
 *  last week open"). */
export const OPEN_WINDOW_SEC = 7 * 24 * 60 * 60;

export interface RecentSection {
  /** Stable across refreshes: what "See more" is remembered by. */
  key: string;
  /** `ours`: the open file's or selected node's (D1682). `folder`: the
   *  folder's own. `project`: a folder below it. */
  kind: "ours" | "folder" | "project";
  label: string;
  /** `project` only: the parent's path from the current folder, "/apps"; ""
   *  for a direct child and inside a browser profile. A web site seen from
   *  outside its profile: the profile's name. */
  path: string;
  /** `project` only: the folder, in full (a web site's: its site file). */
  folder: string;
  /** Inside a browser profile: the place in names (`Personal/github.com`),
   *  which stands in for the path wherever one would be printed. */
  place: string | null;
  /** In the order given (the List's). */
  rows: Task[];
  /** Open until the reader folds it: every section but a project with nothing
   *  running, nothing waiting on the reader and no activity in the last week,
   *  its archived chats aside. */
  startsOpen: boolean;
}

const NO_PROFILES: ProfilesState = { status: "off", data: null };

/** Could any of these rows live in a browser profile? The gate before the
 *  profiles store is read. */
export function mayNameProfile(rows: readonly Task[]): boolean {
  return rows.some((t) => /\/browser\/[^/]/.test(t.project || ""));
}

/** The browser profile `dir` is or lies in, named as `task` (one of its rows)
 *  or the store names it; null for any other folder. */
function profileAt(dir: string, task: Task | undefined, s: ProfilesState): { dir: string; name: string } | null {
  for (let at = trimSlash(dir); at.includes("/"); at = at.slice(0, at.lastIndexOf("/"))) {
    if (!maybeProfileDir(at)) continue;
    const face = profileFace(at, task?.web, s);
    if (face) return { dir: at, name: face.name };
  }
  return null;
}

/** A web chat still on the search page it began on: no site's yet, so its
 *  profile's own (`web.provisional`; google.com on a row without those facts). */
function onSearchPage(t: Task): boolean {
  const site = siteOfPath(t.target);
  return site !== null && (t.web ? t.web.provisional : site === "google.com");
}

/** THE SITE A WEB CHAT IS FILED UNDER: its origin site file, directly inside
 *  its profile folder, read as that chat's project. Null, so the profile's own:
 *  a chat with no site, or one still on its search page. */
function siteProject(t: Task): string | null {
  const target = trimSlash(t.target || "");
  if (!isSiteFile(target) || target.slice(0, target.lastIndexOf("/")) !== trimSlash(t.project || "")) return null;
  return onSearchPage(t) ? null : target;
}

/**
 * The list's sections, top to bottom, or null when `pane` is no folder and has
 * no split: one plain list, as ever. `rows` are in the List's order
 * (`sortForList`) and stay in it inside each section, so a section reads
 * status first, then newest; the projects are ordered by their top rows under
 * that same sort, ties by name. A row's project is `task.project`, a web chat's
 * its site (`siteProject`); each row is in one section, the archived ones last
 * as the List has them. Empty sections are not returned.
 */
export function recentSections(
  rows: readonly Task[],
  pane: string | null,
  split: HomeSplit | null,
  now: number = Date.now(),
  profiles: ProfilesState = NO_PROFILES,
): RecentSection[] | null {
  // On the search site's own tab too, a chat still on that page is the profile's.
  const ours = split ? splitHome(rows, split).ours.filter((t) => !onSearchPage(t)) : [];
  const inOurs = new Set(ours);
  const at = trimSlash(split?.wide ?? pane ?? "");
  if (!at) return null;
  // A FOLDER, BY ITS ROWS: only a folder is a task's project or has one below
  // it, so a file's own pane stays the plain list with nothing to stat.
  if (!split && !rows.some((t) => trimSlash(t.project || "") === at || taskBelowPane(t, at))) return null;

  const own: Task[] = [];
  // The rows as `groupRows` files them: a web chat stands in with its site for
  // a project, and `real` gives its own row back.
  const below: Task[] = [];
  const real = new Map<Task, Task>();
  for (const t of rows) {
    if (inOurs.has(t)) continue;
    const site = siteProject(t);
    const filed = site ? { ...t, project: site } : t;
    if (site) real.set(filed, t);
    if (taskBelowPane(filed, at) && (site || !taskInPane(t, at))) below.push(filed);
    // A row of neither this folder nor one below it (a sibling that only shares the prefix) is in no section.
    else if (taskInPane(t, at)) own.push(t);
  }
  const out: RecentSection[] = [];
  const plain = { path: "", folder: "", place: null, startsOpen: true };
  if (split && ours.length) {
    out.push({ ...plain, key: "ours", kind: "ours", label: split.ours, rows: ours });
  }
  if (own.length) {
    const profile = profileAt(at, own[0], profiles);
    const label = profile?.dir === at ? profile.name : (split?.rest ?? basename(at));
    out.push({ ...plain, key: "folder", kind: "folder", label, rows: own });
  }
  // The heads through the List's own sort. It keeps the incoming order on a
  // tie, so they are handed over as the server orders rows (newest activity
  // first), then by name.
  const groups = groupRows(below, "project", "", now).sort(
    (a, b) =>
      b.rows[0]!.last_active - a.rows[0]!.last_active || a.label.localeCompare(b.label) || a.key.localeCompare(b.key),
  );
  const byHead = new Map(groups.map((g) => [g.rows[0]!, g]));
  for (const head of sortForList([...byHead.keys()], now)) {
    const g = byHead.get(head)!;
    const folder = trimSlash(g.folder ?? g.key);
    const profile = profileAt(folder, head, profiles);
    const rest = profile ? folder.slice(profile.dir.length) : "";
    out.push({
      key: `project:${folder}`,
      kind: "project",
      label: profile && !rest ? profile.name : g.label,
      path: profile ? (isSiteFile(folder) && profile.dir !== at ? profile.name : "") : folder.slice(at === "/" ? 0 : at.length, folder.lastIndexOf("/")),
      folder: paneSlashes(g.folder ?? g.key),
      place: profile ? profile.name + rest.split("/").map(siteLabel).join("/") : null,
      rows: g.rows.map((t) => real.get(t) ?? t),
      startsOpen: g.rows.some(
        (t) =>
          taskColumn(t) !== "archived" &&
          (activityAt(t, now) >= now / 1000 - OPEN_WINDOW_SEC || inFlight(taskColumn(t)) || boardLane(t) === "in_progress"),
      ),
    });
  }
  return out;
}

/** What the reader did to the sections of the place on screen. */
export interface SectionChoices {
  /** Sections whose "See more" was pressed. */
  more: ReadonlySet<string>;
  /** Projects folded (false) or unfolded (true) by hand. */
  folds: ReadonlyMap<string, boolean>;
}

/** A section as drawn: open or folded, its rows on screen, and whether "See
 *  more" stands under them. */
export interface DrawnSection extends RecentSection {
  open: boolean;
  shown: Task[];
  more: boolean;
}

/** What is on screen: a folded project no rows, any other section
 *  `SECTION_CAP` of them until its "See more" — but the place's own section
 *  alone on the list all of its rows, there being nothing below to make room
 *  for (Akshil, 2026-12-23: "no need for see more when there is only one"). */
export function drawnSections(sections: readonly RecentSection[], choices: SectionChoices): DrawnSection[] {
  const alone = sections.length === 1 && sections[0]!.kind !== "project";
  return sections.map((s) => {
    const open = s.kind !== "project" || (choices.folds.get(s.key) ?? s.startsOpen);
    const more = open && !alone && s.rows.length > SECTION_CAP && !choices.more.has(s.key);
    return { ...s, open, shown: !open ? [] : more ? s.rows.slice(0, SECTION_CAP) : s.rows, more };
  });
}
