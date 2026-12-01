// THE PLACE TAGS (owner, 2026-11-06): where a chat lives, as one or two
// tags with a chevron between — `telemetry_data › Canvas`, `telemetry_data ›
// udf_1`, `folder › file`, `folder` — drawn in the rail cards' head
// (RailPeek, the small window) and at the chat's own identity row's right
// end (apps/claude ClaudeChat's Topbar, the expanded pane): the same tags in
// both, one component. The words and the doors are claude-rail-lib
// `placeTags`; this file draws them and spends a press:
//  - a tag with a `select` acts IN PLACE on the chat's own canvas
//    (`onSelectNode`: the node selected and zoomed to, or — the Canvas tag's
//    null — everything deselected and the canvas fit in view);
//  - any other door navigates (`onNavigate`, else the router), a modified
//    press opening it in a tab as the link it is;
//  - a tag that goes nowhere (the page stands on it already) is plain text;
//  - IN A WORKSPACE (tabs on), every tag that does not act in place is a tab
//    door (Akshil, 2026-11-29: "if it is present it opens the tab, if not
//    opens it in new tab"), by the host's open rules with `newTab`
//    (workspace-lib `planOpen`: a tab on that page is switched to, else a new
//    tab). The PLACE tag (the canvas's or the folder's name) opens its bare
//    page, so an open tab is kept as it is; the Canvas / node tag keeps its
//    view ask (`focus=`, the node) and only drops the chat's `session_id`
//    (`withoutSession`), so the canvas tab fits or selects and zooms.
//
// TWO SEATS IN THE UNIFIED HEAD (Akshil, 2026-11-16; `part`): the tags no
// longer stand side by side there. The PLACE tag (the canvas's or the
// folder's name) keeps the left seat, and only the rail's cards draw it
// (every one of them since their head became two lines, 2026-11-16 — the
// head puts a chevron between the two itself); the WHERE tag (Canvas, the
// node, the file) sits at a one-row head's right end, before the count slot. A CANVAS's where-tag is an icon and its word —
// the icon alone where the head is short on width (task-head.css folds
// `.place-tag-word`); a folder's file tag is its name alone. No chevron: the
// two are apart. The presses are the same.
import type { MouseEvent as ReactMouseEvent } from "react";
import { ChevronRight } from "lucide-react";
import { navigateUrl, viewUrlForFsPath } from "@platform/lib/router";
import { workspaceHost } from "@platform/lib/workspace-bridge";
import { dirname } from "@platform/lib/format";
import { CanvasIcon, nodeTypeIcon } from "@platform/ui/NodeTypeIcons";
import { useDirMode } from "@apps/explorer/lib/dir-mode";
import { GIT_ICON } from "@shell/nav-icons";
import { gitDoorTitle, gitPullCount, gitPushCount } from "@shell/git-dock-lib";
import type { RailGitRepo } from "@platform/lib/api";
import { useRailGit } from "./rail-git";
import { placeRoot, placeTags, type PlaceTag, type RailPlace, type RailScope } from "./claude-rail-lib";

export interface PlaceTagsProps {
  scope: RailScope;
  at: RailPlace;
  /** The page's own place (claude-rail-lib `placeRoot`): a tag naming it is
   *  plain text, and only on its own canvas do the canvas tags act in place. */
  pageRoot: string | null;
  /** The page can select a node in place (the canvas editor, or its node
   *  pane's frame asking the editor): the second tag selects (or, null,
   *  deselects and fits) instead of navigating. */
  onSelectNode?: (udfName: string | null, sessionId?: string | null) => void;
  /** The chat's session, kept on the canvas tags' hrefs so the chat follows
   *  the reader to the view. */
  sessionId?: string | null;
  /** How a door is walked through (the rail card's leave-guarded hop);
   *  the router's `navigateUrl` otherwise. */
  onNavigate?: (href: string, opts: { isDir?: boolean; keyboard: boolean }) => void;
  /** After a press that acted in place (the card puts the keyboard back). */
  onSelected?: (e: ReactMouseEvent<HTMLAnchorElement>) => void;
  /** Draw nothing when no tag is a door (the explorer's folder sidebar,
   *  whose merged head leaves the folder's own name off). */
  onlyDoor?: boolean;
  /** The LAST tag alone — where in the place (Canvas, the node, the file),
   *  or the place itself when that is all there is (the expanded pane's
   *  head; owner, 2026-11-06: "only the secondary tag there; the two tags
   *  stay in the window"). */
  secondaryOnly?: boolean;
  /** ONE SEAT'S TAGS (the unified head): `"place"` — the place's own name;
   *  `"where"` — where in it, drawn with its icon. Omitted: both, a chevron
   *  between (the two-row head). */
  part?: "place" | "where";
}

/** The where-tag's icon — CANVASES ONLY (Akshil, 2026-11-16: "the icons for
 *  now let's add only for canvases, not every folder file we have"): the
 *  canvas mark, or the node's type as the workbench draws it. A file under a
 *  folder is its name alone, and so never folds to an icon. */
function whereIcon(tag: PlaceTag) {
  if (tag.kind === "canvas") return <CanvasIcon />;
  if (tag.kind === "node") return nodeTypeIcon(tag.file ?? tag.label);
  return null;
}

/** A door's page alone: its query and hash dropped. */
export function bareHref(href: string): string {
  const cut = href.search(/[?#]/);
  return cut === -1 ? href : href.slice(0, cut);
}

/** A door with the chat's `session_id` taken off: in a workspace a canvas
 *  URL naming a session is a chat door the host opens in the PANEL
 *  (workspace-lib `classifyNav`), so the Canvas / node tag — whose chat the
 *  panel already shows — would go nowhere. Its view ask (`focus=`, the node)
 *  stays: the canvas tab selects and zooms, or fits, on it. */
export function withoutSession(href: string): string {
  const q = href.indexOf("?");
  if (q === -1) return href;
  const hashAt = href.indexOf("#", q);
  const query = hashAt === -1 ? href.slice(q + 1) : href.slice(q + 1, hashAt);
  const params = new URLSearchParams(query);
  if (!params.has("session_id")) return href;
  params.delete("session_id");
  const rest = params.toString();
  return href.slice(0, q) + (rest ? "?" + rest : "") + (hashAt === -1 ? "" : href.slice(hashAt));
}

export function PlaceTags({ scope, at, pageRoot, onSelectNode, sessionId, onNavigate, onSelected, onlyDoor, secondaryOnly, part }: PlaceTagsProps) {
  const here = at.kind === "canvas" && !!onSelectNode && pageRoot === placeRoot(at);
  const all = placeTags(scope, at, { pageRoot, here, sessionId: sessionId ?? null });
  const tags = part
    ? all.filter((t) => (t.kind === "place") === (part === "place"))
    : secondaryOnly
      ? all.slice(-1)
      : all;
  if (!tags.length) return null;
  if (onlyDoor && !tags.some((t) => t.door)) return null;

  const press = (tag: PlaceTag, e: ReactMouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    const door = tag.door;
    if (!door) return;
    if (door.select && onSelectNode) {
      // The chat the tag stands for goes with the select: the node's pane
      // boots on it rather than its own last chat (Bugbot on #2167).
      onSelectNode(door.select.udfName, sessionId ?? null);
      onSelected?.(e);
      return;
    }
    const ws = workspaceHost();
    if (ws) {
      ws.openPage(tag.kind === "place" ? bareHref(door.href) : withoutSession(door.href), { newTab: true });
      return;
    }
    if (onNavigate) onNavigate(door.href, { keyboard: e.detail === 0, ...(door.isDir === undefined ? {} : { isDir: door.isDir }) });
    else void navigateUrl(door.href, door.isDir === undefined ? undefined : { isDir: door.isDir });
  };
  return (
    <span className={"place-tags" + (part ? ` is-${part}` : "")} role="group" aria-label="Where this chat lives">
      {tags.map((tag, i) => {
        const icon = part === "where" ? whereIcon(tag) : null;
        const cls = `place-tag is-${tag.kind}` + (tag.door ? " is-door" : "") + (icon ? " has-icon" : "");
        const face = icon ? (
          <>
            {icon}
            <span className="place-tag-word">{tag.label}</span>
          </>
        ) : (
          tag.label
        );
        return (
          <span key={tag.kind} className="place-tags-seat">
            {i > 0 && !part && (
              <>
                <ChevronRight className="place-tags-sep" size={11} aria-hidden="true" />
                <span className="sr-only">in</span>
              </>
            )}
            {tag.door ? (
              <a
                href={tag.door.href}
                className={cls}
                // A where-tag may be folded to its icon (task-head.css): its
                // NAME comes up at once in the app's hint panel (`data-hint`,
                // no delay; Akshil, 2026-11-16: "when the html/py icon is
                // collapsed and we hover, show the file name, instant
                // tooltip") — in place of the browser's slow `title`, which
                // would only repeat it a second later. What the press does
                // stays in the accessible name.
                data-hint={icon ? tag.label : tag.door.title}
                // A tag that acts in place is a button to the reader, with
                // the link kept for a modified press (a tab).
                {...(tag.door.select && onSelectNode ? { role: "button" } : {})}
                aria-label={tag.door.title}
                onClick={(e) => press(tag, e)}
                // A button answers Space too (a link answers Enter on its own).
                onKeyDown={(e) => {
                  if (e.key !== " " || !tag.door?.select || !onSelectNode) return;
                  e.preventDefault();
                  onSelectNode(tag.door.select.udfName, sessionId ?? null);
                }}
              >
                {face}
              </a>
            ) : (
              <span className={cls} data-hint={icon ? tag.label : tag.path} aria-label={tag.path}>
                {face}
              </span>
            )}
          </span>
        );
      })}
    </span>
  );
}

/** The folder a place's Git is about: a folder place's own, a file's parent;
 *  a canvas has none here. */
export function placeGitDir(at: RailPlace): string | null {
  if (at.kind === "folder") return at.dir.replace(/[/\\]+$/, "") || at.dir;
  if (at.kind === "file") return dirname(at.file) || null;
  return null;
}

/** THE PLACE'S GIT (owner, 2026-12-01: "in the Claude chat's double header,
 *  next to the folder name, add a git icon which opens the Git view on the
 *  left side in a new tab"): an icon right after the place tag in a
 *  workspace panel's chat head. A press opens the folder in its Git mode by
 *  the host's open rules (§56 WS-25) — the tab already on that folder's Git
 *  view is shown, else a NEW tab opens on it (the folder's Git view is a page
 *  of its own, workspace-lib `samePage`: a tab on its listing is left as it
 *  is). Drawn only where the folder is in a
 *  repository (the Git gate's verdict, `useDirMode`): nothing while that is
 *  asked, nothing outside a workspace. */
export function PlaceGitDoor({ at }: { at: RailPlace }) {
  const dir = placeGitDir(at);
  const git = useDirMode(dir, "git");
  if (!dir || git.pending || !git.entry) return null;
  // The facts are read only once the gate said yes: no git read for a chat
  // outside a repository, nor while that is asked. Keyed by the folder, so a
  // chat in another repository never wears the last one's dot.
  return <PlaceGitButton key={dir} dir={dir} />;
}

/** One commit is the least the rail read takes: the button draws counts, not
 *  a list (the rail door keeps its `RAIL_GIT_COMMITS`). */
const HEAD_GIT_COMMITS = 1;

/** The button's dot and words (D1550), from the rail Git door's own read
 *  (`useRailGit`) and words (git-dock-lib): READ ONLY — it never runs a
 *  remote check, so it never says "checking" or "the check failed". A push
 *  dot while the branch has commits to push, else a pull dot while the
 *  remote has updates, else none; named by the door's sentence ("Git — on
 *  main · …"), "Open Git" until that read has named a repository. */
export function placeGitFace(repo: RailGitRepo | null | undefined): { dot: "push" | "unread" | null; title: string } {
  if (!repo) return { dot: null, title: "Open Git" };
  const dot = gitPushCount(repo) > 0 ? "push" : gitPullCount(repo) > 0 ? "unread" : null;
  return { dot, title: gitDoorTitle(repo) };
}

// The rail door's read side only: the same reads it makes (on mount, a beat
// after the tasks pulse moves, on the tab coming back), never a check.
function PlaceGitButton({ dir }: { dir: string }) {
  const { dot, title } = placeGitFace(useRailGit(dir, HEAD_GIT_COMMITS).repo);
  return (
    <button
      type="button"
      className="task-head-btn place-git-door"
      aria-label={title}
      data-hint={title}
      onClick={() => workspaceHost()?.openPage(viewUrlForFsPath(dir, "?_mode=git"), { newTab: true })}
    >
      {GIT_ICON}
      {dot && <span className={`sidebar-rail-dot is-${dot}`} aria-hidden="true" />}
    </button>
  );
}
