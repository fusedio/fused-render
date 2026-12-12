// A NEW TAB'S PAGE (SPEC §56 WS-44; owner, 2026-11-29: "follow what Notion
// does"; 2026-11-30: "Notion and we have a different vision, we steal the UI
// though"): what a tab on `/new-tab` shows. NOTHING OPENS IT ANY MORE (owner,
// 2026-12-01; D1550): the strip's + and ⌘T open a menu of the same kinds
// (NewTabMenu), and that menu's Search is the launcher panel, never this page
// ("the new tab thing is gone"). It still answers its address, for a strip or
// a history entry that names it.
// It is an ordinary page in the tab's frame (`/new-tab`), so whatever is
// picked loads IN THIS TAB, and the tab's own Back comes back to it.
//
// THE PAGE (D1618; Akshil, 2026-12-11: "design a + new tab page and show it to
// me"; then, on that design: "can we have a empty path bar copied from file
// explorer view so i can copy address and paste and enter and it works, that
// can also double down as search … and have recent canvas session as well"):
//
//   - THE BAR, on top: the explorer's path bar, empty (NewTabBar). An address
//     pasted or typed opens on Enter; anything else is a search, which the
//     home folder's listing answers. The caret starts in it. (It was Home's
//     file search in a card, with its results and the open tabs a query named
//     listed under it.)
//   - A LAUNCHER under it (it was one column of rows by kind, three each, as
//     the sidebar lists a kind):
//       · START, a row of cards — what a new tab is most often for: New task
//         (the side panel's Claude home, the host's `openClaudeHome`), New
//         app (the sidebar's composer in the window's modal), Canvases (the
//         catalog, only with the canvases feature) and Files (the home
//         folder);
//       · APPS, and RECENT CANVASES with the feature, as cards of the same
//         shape — the icon, the name, where it lives (a canvas: its
//         environment and when it was last open) — six and three before "See
//         more", last used first;
//       · FAVOURITES and RECENT FILES side by side, as rows, five each (one
//         column on a narrow tab).
//     "See more" lists the whole kind in place (newtab-lib). A click or Enter
//     opens here; Shift (WS-5) opens a new tab; the arrows walk every card
//     and row as one list in reading order (one tab stop), ↓ from the empty
//     bar steps into it and Escape steps back.
//
// Outside a workspace's tab there is no such page (App sends it Home).
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Folder, Plus, SquarePen } from "lucide-react";
import type { Config } from "@platform/lib/api";
import { armBookmark } from "@platform/lib/bookmarks";
import { timeAgo } from "@platform/lib/format";
import { navigateUrl, viewUrlForFsPath } from "@platform/lib/router";
import { newTabHost, workspaceHost, type OpenGesture } from "@platform/lib/workspace-bridge";
import { NewAppModal } from "@shell/CurrentAppsSection";
import { NewTabBar } from "./NewTabBar";
import { TabIcon } from "./TabStrip";
import {
  NEW_TAB_PAGE_CAPS,
  NEW_TAB_PAGE_TITLES,
  NEW_TAB_SECTION_MAX,
  addRowKey,
  newTabPageOrder,
  newTabSections,
  stepNewTab,
  type NewTabRow,
  type NewTabSection,
  type NewTabSectionId,
} from "./newtab-lib";
import { RowIcon, useNewTabInput } from "./newtab-rows";

/** A plain click stays here (an in-tab hop); a modified one is the browser's. */
function plainClick(e: MouseEvent): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

/** The kinds drawn as cards (header); the others are rows. */
const CARD_KINDS: ReadonlySet<NewTabSectionId> = new Set<NewTabSectionId>(["projects", "canvases"]);
const START_TASK = "start:task";
const START_FILES = "start:files";
const GLYPH = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;

/** One Start card: a page to open (`href`) or something the host does. */
interface StartCard {
  key: string;
  name: string;
  sub: string;
  icon: ReactNode;
  href: string | null;
  run: () => void;
}

export default function NewTab({ config }: { config: Config }) {
  const home = config.home;
  const host = workspaceHost();

  // ---- the launcher: the sections by kind -----------------------------------
  // A kind shows the rest of its rows in place once its "See more" is
  // pressed, for as long as this page stands.
  const [expanded, setExpanded] = useState<ReadonlySet<NewTabSectionId>>(() => new Set());
  // "+ New app": the sidebar's composer in its modal. The HOST draws it, over
  // the whole window as the sidebar's own is (`openNewApp`); only where no
  // host takes it does this document draw it itself.
  const [composing, setComposing] = useState(false);
  const newApp = () => {
    // Closed with no app made, the keyboard comes back to the row it left.
    if (!host?.openNewApp?.(() => els.get(addRowKey("projects"))?.focus())) setComposing(true);
  };
  const sections = newTabSections(useNewTabInput(home), expanded, NEW_TAB_PAGE_CAPS);

  // START (header). A kind's "+" is its Start card here, under the key its
  // row had: the composer's close hands the keyboard back to it by that key.
  const appAdd = sections.find((s) => s.id === "projects")?.add ?? null;
  const canvases = sections.find((s) => s.id === "canvases") ?? null;
  const filesHref = viewUrlForFsPath(home);
  const start: StartCard[] = [
    ...(host
      ? [
          {
            key: START_TASK,
            name: "New task",
            sub: "Ask Claude",
            icon: <SquarePen {...GLYPH} />,
            href: null,
            run: () => host.openClaudeHome?.(),
          },
        ]
      : []),
    ...(appAdd
      ? [{ key: appAdd.key, name: appAdd.label, sub: "Build with Claude", icon: <Plus {...GLYPH} />, href: null, run: () => newApp() }]
      : []),
    ...(canvases?.add?.href
      ? [
          {
            key: canvases.add.key,
            name: canvases.title,
            sub: "Open the catalog",
            icon: <TabIcon tab={{ kind: "canvas", icon: null, canvas: null, home: false }} />,
            href: canvases.add.href,
            run: () => undefined,
          },
        ]
      : []),
    { key: START_FILES, name: "Files", sub: "Browse folders", icon: <Folder {...GLYPH} />, href: filesHref, run: () => undefined },
  ];
  const cardSections = sections.filter((s) => CARD_KINDS.has(s.id) && s.rows.length > 0);
  // Recent files, then Favourites (D1618: the picture's order), straight under
  // Start; the card kinds follow.
  const rowSections = sections
    .filter((s) => !CARD_KINDS.has(s.id))
    .sort((a, b) => Number(b.id === "recent") - Number(a.id === "recent"));

  const order = newTabPageOrder(
    start.map((c) => c.key),
    [...rowSections, ...cardSections],
  );

  // ONE TAB STOP, ROVING (TabStrip's posture): the item the arrows last
  // reached takes Tab; the others are reached by the arrows only.
  const [cur, setCur] = useState<string | null>(null);
  const stop = cur !== null && order.includes(cur) ? cur : (order[0] ?? null);
  const els = useRef(new Map<string, HTMLElement>()).current;
  const barInput = useRef<HTMLInputElement>(null);
  const focusKey = (key: string | null) => {
    if (key === null) barInput.current?.focus();
    else els.get(key)?.focus();
  };
  const reg = (key: string) => (el: HTMLElement | null) => {
    if (el) els.set(key, el);
    else els.delete(key);
  };
  // "See more": the rest of the rows are drawn in place and the keyboard
  // lands on the first of them (the row "See more" stood in for) — but only
  // when the keys were on it; a mouse press moves no focus.
  const [landOn, setLandOn] = useState<number | null>(null);
  const landSection = useRef<NewTabSectionId | null>(null);
  const showAll = (s: NewTabSection, viaKeys: boolean) => {
    setExpanded((prev) => new Set(prev).add(s.id));
    if (viaKeys) {
      landSection.current = s.id;
      setLandOn(Date.now());
    }
  };
  useEffect(() => {
    if (landOn === null) return;
    const landed = landSection.current;
    const first = sections.find((s) => s.id === landed)?.rows[(landed && NEW_TAB_PAGE_CAPS[landed]) ?? NEW_TAB_SECTION_MAX];
    if (first) els.get(first.key)?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per press, after its rows are drawn
  }, [landOn]);

  /** Open `href` here, or (Shift: WS-5) in a new tab of the host. An app or
   *  canvas opened is stamped on the desk by the host, which sees every open
   *  (WorkspaceHost, workspace-lib `deskOpenStamp`), not here. */
  const go = (href: string, newTab: boolean, bookmark?: { id: string; url: string }) => {
    if (newTab && host) {
      // The arm stays with the tab that follows it (WS-38); this document is
      // not that tab, so a Shift-opened favourite is opened unarmed.
      host.openPage(href, { newTab: true });
      return;
    }
    if (bookmark) armBookmark(bookmark.id, bookmark.url);
    void navigateUrl(href);
  };
  const gesture = (e: OpenGesture) => newTabHost(e, host) !== null;
  const onLinkClick = (e: MouseEvent, href: string, bookmark?: { id: string; url: string }) => {
    const newTab = gesture(e);
    if (!newTab && !plainClick(e)) return; // Cmd/Ctrl/middle: the browser's
    e.preventDefault();
    go(href, newTab, bookmark);
  };
  const itemProps = (key: string, open: (newTab: boolean) => void) => ({
    ref: reg(key),
    tabIndex: key === stop ? 0 : -1,
    onFocus: () => setCur(key),
    onKeyDown: (e: KeyboardEvent) => {
      // One list in reading order (header): → and ← step as ↓ and ↑ do, so a
      // row of cards is walked along as well as down.
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        focusKey(stepNewTab(order, key, e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : -1));
      } else if (e.key === "Enter") {
        e.preventDefault();
        open(gesture(e));
      } else if (e.key === "Escape") {
        e.preventDefault();
        focusKey(null);
      }
    },
  });

  const row = (r: NewTabRow) => (
    <a
      key={r.key}
      href={r.href}
      className="ws-newtab-row ws-newtab-item"
      title={r.location ? `${r.name} — ${r.location}` : r.name}
      {...itemProps(r.key, (newTab) => go(r.href, newTab, r.bookmark))}
      onClick={(e) => onLinkClick(e, r.href, r.bookmark)}
    >
      <RowIcon icon={r.icon} />
      <span className="ws-newtab-name">{r.name}</span>
      {r.location && <span className="ws-newtab-place">{r.location}</span>}
      {r.at !== null && <span className="ws-newtab-time">{timeAgo(r.at)}</span>}
    </a>
  );

  // A CARD (header): Start's and a card kind's are one shape — the glyph on
  // its plate, the name, a dim line under it.
  const cardBody = (icon: ReactNode, name: string, sub: string) => (
    <>
      <span className="ws-newtab-card-ico" aria-hidden="true">
        {icon}
      </span>
      <span className="ws-newtab-card-text">
        <span className="ws-newtab-card-name">{name}</span>
        {sub && <span className="ws-newtab-card-sub">{sub}</span>}
      </span>
    </>
  );
  /** A card's dim line: where it lives — and, for a canvas, when it was last
   *  open (header: RECENT CANVASES). */
  const cardSub = (r: NewTabRow) =>
    "kind" in r.icon && r.icon.kind === "canvas" && r.at !== null
      ? [r.location, timeAgo(r.at)].filter(Boolean).join(" · ")
      : r.location;
  const startCard = (c: StartCard) =>
    c.href === null ? (
      // Something the host does, over this page: Shift is the same click.
      <button key={c.key} type="button" className="ws-newtab-card ws-newtab-item" {...itemProps(c.key, c.run)} onClick={c.run}>
        {cardBody(c.icon, c.name, c.sub)}
      </button>
    ) : (
      <a
        key={c.key}
        href={c.href}
        className="ws-newtab-card ws-newtab-item"
        {...itemProps(c.key, (newTab) => go(c.href!, newTab))}
        onClick={(e) => onLinkClick(e, c.href!)}
      >
        {cardBody(c.icon, c.name, c.sub)}
      </a>
    );
  const card = (r: NewTabRow) => (
    <a
      key={r.key}
      href={r.href}
      className="ws-newtab-card ws-newtab-item"
      title={r.location ? `${r.name} — ${r.location}` : r.name}
      {...itemProps(r.key, (newTab) => go(r.href, newTab, r.bookmark))}
      onClick={(e) => onLinkClick(e, r.href, r.bookmark)}
    >
      {cardBody(<RowIcon icon={r.icon} />, r.name, cardSub(r))}
    </a>
  );
  const more = (s: NewTabSection) =>
    s.more && (
      // The rest of the kind, in place: Shift is the same click.
      <button
        type="button"
        className="ws-newtab-row ws-newtab-item ws-newtab-more"
        aria-label={`See more ${s.title.toLowerCase()}`}
        {...itemProps(s.more.key, () => showAll(s, true))}
        onClick={(e) => showAll(s, e.detail === 0)}
      >
        See more <span aria-hidden="true">→</span>
      </button>
    );

  const title = (s: NewTabSection) => NEW_TAB_PAGE_TITLES[s.id] ?? s.title;

  return (
    <>
      <NewTabBar
        home={home}
        inputRef={barInput}
        onLeaveDown={() => {
          const first = stepNewTab(order, null, 1);
          if (first === null) return false;
          focusKey(first);
          return true;
        }}
      />
      <div className="ws-newtab">
        <div className="ws-newtab-col">
          <section className="ws-newtab-section" aria-label="Start">
            <h2 className="ws-newtab-heading">Start</h2>
            <div className="ws-newtab-cards is-start">{start.map(startCard)}</div>
          </section>
          {rowSections.length > 0 && (
            <div className="ws-newtab-lists">
              {rowSections.map((s) => (
                <section key={s.id} className="ws-newtab-section" aria-label={title(s)}>
                  <h2 className="ws-newtab-heading">{title(s)}</h2>
                  {s.rows.map(row)}
                  {more(s)}
                </section>
              ))}
            </div>
          )}
          {cardSections.map((s) => (
            <section key={s.id} className="ws-newtab-section" aria-label={title(s)}>
              <h2 className="ws-newtab-heading">{title(s)}</h2>
              <div className="ws-newtab-cards">{s.rows.map(card)}</div>
              {more(s)}
            </section>
          ))}
        </div>
        {composing && <NewAppModal onClose={() => setComposing(false)} />}
      </div>
    </>
  );
}
