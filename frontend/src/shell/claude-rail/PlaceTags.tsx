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
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { navigateUrl } from "@platform/lib/router";
import { workspaceHost } from "@platform/lib/workspace-bridge";
import { CanvasIcon, nodeTypeIcon } from "@platform/ui/NodeTypeIcons";
import { gitDoorTitle, gitPullCount, gitPushCount } from "@shell/git-dock-lib";
import type { RailGitRepo, TaskWeb } from "@platform/lib/api";
import { profileHue } from "@shell/workspace/browser/ProfileAvatar";
import { profileDoor, siteDoor, useProfileFace, webPlaceWords, type ProfileFace } from "@platform/lib/web-chat";
import { placeRoot, placeTags, webChatHref, type PlaceTag, type RailPlace, type RailScope } from "./claude-rail-lib";
import { midSplit, SITE_CUT_FROM } from "@platform/lib/mid-split";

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
  /** IN A WORKSPACE, just before a tag opens (or switches to) a tab: the
   *  rail's card is held through the place change that tab makes (Akshil,
   *  2026-12-05: "click on top left project folder tag shouldn't close the
   *  click/hover preview"; claude-rail-lib `holdThroughTab`). */
  onTabDoor?: () => void;
  /** The LAST tag alone — where in the place (Canvas, the node, the file),
   *  or the place itself when that is all there is (the expanded pane's
   *  head; owner, 2026-11-06: "only the secondary tag there; the two tags
   *  stay in the window"). */
  secondaryOnly?: boolean;
  /** ONE SEAT'S TAGS (the unified head): `"place"` — the place's own name;
   *  `"where"` — where in it, drawn with its icon. Omitted: both, a chevron
   *  between (the two-row head). `"joined"` — ONE pill, `folder/file`, whose
   *  press opens the deepest tag with a door (the file, the node) — the panel
   *  composer's place-switch row (D1689). */
  part?: "place" | "where" | "joined";
  /** `part="joined"` only: draw the door with THIS face instead of the
   *  folder/file pill (the composer's "Switch back" verb; the door, its hint
   *  and its press are unchanged). Without a door nothing is drawn. */
  doorFace?: ReactNode;
  /** `doorFace` only: the face's visible words, so the accessible name starts with them. */
  doorFaceLabel?: string;
  /** A WEB CHAT'S FACTS (`Task.web`, D1742, BT-16): its tags name the
   *  profile (a dot in its colour) and the site, and open the chat's tab. A
   *  folder that is a profile shows the dot without them too. */
  web?: TaskWeb | null;
}

/** THE PROFILE'S DOT (D1742): a small disc in the profile's colour before its
 *  name — what tells a profile from a plain folder of the same name. */
export function ProfileDot({ face }: { face: ProfileFace }) {
  return <span className="place-profile-dot" style={{ background: profileHue(face.colour) }} aria-hidden="true" />;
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

export { midSplit, SITE_CUT_FROM };

/** A name that, short of room, ellipsises in its middle (`midSplit`; not
 *  split at all up to `cutFrom` letters). */
export function MidName({ name, cutFrom }: { name: string; cutFrom?: number }) {
  const [head, tail] = midSplit(name, cutFrom);
  if (!tail) return <span className="mid-name">{name}</span>;
  return (
    <span className="mid-name">
      <span className="mid-name-head">{head}</span>
      <span className="mid-name-tail">{tail}</span>
    </span>
  );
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

export function PlaceTags({ scope, at, pageRoot, onSelectNode, sessionId, onNavigate, onSelected, onlyDoor, onTabDoor, secondaryOnly, part, doorFace, doorFaceLabel, web }: PlaceTagsProps) {
  const here = at.kind === "canvas" && !!onSelectNode && pageRoot === placeRoot(at);
  const face = useProfileFace(at.kind === "folder" ? at.dir : null, web);
  const webHref = web ? webChatHref({ web, session_id: sessionId ?? null }) : null;
  // A web place's hints say the profile and the site, never their paths.
  const all = placeTags(scope, at, { pageRoot, here, sessionId: sessionId ?? null, webHref }).map((t) => {
    if (!face) return t;
    // (A file's tag stands after its folder: a site's, or the profile's.)
    const at_ = at.kind === "folder" && scope.kind !== "site" ? (webPlaceWords(at.dir) ?? face.name) : face.name;
    const words = t.kind === "place" ? at_ : `${at_} / ${t.label}`;
    if (!t.door || t.door.web) return { ...t, path: words };
    // With no chat's tab to open, a profile opens its start page and a site
    // the site, never their folders (`t.path`).
    const web_ = t.kind === "place" ? profileDoor(t.path) : t.kind === "site" ? siteDoor(t.path) : null;
    return { ...t, path: words, door: { ...t.door, ...(web_ ? { href: web_, web: true } : {}), title: `Open ${words}` } };
  });
  const dot = face ? <ProfileDot face={face} /> : null;
  const tags = part && part !== "joined"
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
      onTabDoor?.();
      ws.openPage(door.web ? door.href : tag.kind === "place" ? bareHref(door.href) : withoutSession(door.href), { newTab: true });
      return;
    }
    if (onNavigate) onNavigate(door.href, { keyboard: e.detail === 0, ...(door.isDir === undefined ? {} : { isDir: door.isDir }) });
    else void navigateUrl(door.href, door.isDir === undefined ? undefined : { isDir: door.isDir });
  };
  if (part === "joined") {
    if (doorFace !== undefined) {
      const door = [...tags].reverse().find((t) => t.door) ?? null;
      if (!door?.door) return null;
      return (
        <span className="place-tags is-joined is-verb" role="group" aria-label="Where this chat lives">
          <a
            href={door.door.href}
            className="place-tag is-joined is-door is-verb"
            data-hint={door.door.title}
            aria-label={doorFaceLabel ? `${doorFaceLabel}: ${door.door.title}` : door.door.title}
            onClick={(e) => press(door, e)}
          >
            {doorFace}
          </a>
        </span>
      );
    }
    // The deepest tag that goes somewhere: the file over its folder.
    const target = [...tags].reverse().find((t) => t.door) ?? null;
    const leaf = tags.length > 1 ? tags[tags.length - 1]! : null;
    const icon = leaf ? whereIcon(leaf) : null;
    const face = (
      <>
        <span className="place-tag-dir">
          {tags[0]!.kind === "place" ? dot : null}
          <MidName name={tags[0]!.label} />
        </span>
        {leaf ? (
          <>
            <span className="place-tag-slash" aria-hidden="true">
              /
            </span>
            {icon}
            <span className={`place-tag-leaf is-${leaf.kind}`}>
              <MidName name={leaf.label} {...(web ? { cutFrom: SITE_CUT_FROM } : {})} />
            </span>
          </>
        ) : null}
      </>
    );
    const path = tags.map((t) => t.label).join("/");
    return (
      <span className="place-tags is-joined" role="group" aria-label="Where this chat lives">
        {target?.door ? (
          <a
            href={target.door.href}
            className={"place-tag is-joined is-door" + (icon ? " has-icon" : "")}
            data-hint={target.door.title}
            aria-label={target.door.title}
            onClick={(e) => press(target, e)}
          >
            {face}
          </a>
        ) : (
          <span className={"place-tag is-joined" + (icon ? " has-icon" : "")} aria-label={path}>
            {face}
          </span>
        )}
      </span>
    );
  }
  return (
    <span className={"place-tags" + (part ? ` is-${part}` : "")} role="group" aria-label="Where this chat lives">
      {tags.map((tag, i) => {
        const icon = part === "where" ? whereIcon(tag) : null;
        const cls = `place-tag is-${tag.kind}` + (tag.door ? " is-door" : "") + (icon ? " has-icon" : "");
        const face = icon ? (
          <>
            {icon}
            <span className="place-tag-word">
              <MidName name={tag.label} />
            </span>
          </>
        ) : tag.kind === "place" && dot ? (
          <>
            {dot}
            <MidName name={tag.label} />
          </>
        ) : (
          <MidName name={tag.label} {...(web && tag.kind !== "place" ? { cutFrom: SITE_CUT_FROM } : {})} />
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

/** THE HEAD'S GIT ICON'S dot and words (D1551; the place's git door until
 *  2026-12-02, the task head's git menu since — shell/TaskGitMenu), from the
 *  rail Git door's own read (`useRailGit`) and words (git-dock-lib): READ
 *  ONLY — it never runs a remote check, so it never says "checking" or "the
 *  check failed". A push dot while the branch has commits to push, else a
 *  pull dot while the remote has updates, else none; named by the door's
 *  sentence ("Git — on main · …"), "Open Git" until that read has named a
 *  repository. */
export function placeGitFace(repo: RailGitRepo | null | undefined): { dot: "push" | "unread" | null; title: string } {
  if (!repo) return { dot: null, title: "Open Git" };
  const dot = gitPushCount(repo) > 0 ? "push" : gitPullCount(repo) > 0 ? "unread" : null;
  return { dot, title: gitDoorTitle(repo) };
}
