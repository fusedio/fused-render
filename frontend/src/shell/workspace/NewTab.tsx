// A NEW TAB'S PAGE (SPEC §56 WS-44; owner, 2026-11-29: "follow what Notion
// does"; 2026-11-30: "Notion and we have a different vision, we steal the UI
// though"): what a tab opened by the strip's + or ⌘T shows — a search, the box
// under the reader's hands. It is an ordinary page in the tab's frame
// (`/new-tab`), so whatever is picked loads IN THIS TAB, in place of the
// search, and the tab's own Back comes back to it.
//
//   - The box is the Home card's file search (FilesSearch in its card posture,
//     LeftPeek `CardSearch`): the same ranking, keys and rows, its results
//     laid out below the page's own rows. A result opens here.
//   - While a query is typed, the open tabs whose label it names are listed
//     above the results with "Switch to tab": picking one shows that tab and
//     this empty one closes (the host's `switchToTab`). They are the box's
//     lead rows (FilesSearch `lead`): first in its one keyboard list, the
//     first one pre-selected, Enter on one switches.
//   - With the box empty, one column under it: the SECTIONS BY KIND, laid out
//     as the sidebar lists a kind (owner, 2026-11-30) — Projects ("+ New
//     app", the sidebar's composer in the window's modal), Canvases ("+ New canvas",
//     the catalog), Favourites and Recent files, three rows each; "See more"
//     under the first three lists the whole kind in place (newtab-lib).
//     A click or Enter opens here; Shift (WS-5) opens a new tab; ↑↓
//     walk every row as one list (one tab stop).
//
// Outside a workspace's tab there is no such page (App sends it Home).
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { openCurrentApp, type Config } from "@platform/lib/api";
import { useThemedIconSrc } from "@platform/lib/app-icon-src";
import { allBookmarks, armBookmark, isBookmarkMissing } from "@platform/lib/bookmarks";
import { timeAgo } from "@platform/lib/format";
import { useBookmarksVersion } from "@platform/lib/hooks";
import { useIndexStatus } from "@platform/lib/index-status";
import { navigateUrl, VIEW_PREFIX } from "@platform/lib/router";
import { TAB_VISIBILITY_EVENT } from "@platform/lib/pause-while-hidden";
import { newTabHost, workspaceHost, type OpenGesture, type WsOpenTab } from "@platform/lib/workspace-bridge";
import { AppStar } from "@platform/ui/AppStar";
import { FilesSearch, type SearchLeadRows } from "@apps/explorer/FilesHome";
import { loadRecents, recentFsPath, useRecentsVersion } from "@apps/explorer/lib/recents";
import { ENV_NAMES, canvasNameFromPath, isWorkbenchEnv } from "@apps/canvases/api";
import { useCanvasesFeature } from "@apps/canvases/feature-flag";
import { DESK_CHANGED_KEY, NewAppModal, canvasRowHref, useDeskAppsOrdered } from "@shell/CurrentAppsSection";
import { appPageUrl } from "@shell/current-apps-lib";
import { TabIcon } from "./TabStrip";
import { matchOpenTabs, type TabKind } from "./workspace-lib";
import {
  NEW_TAB_SECTION_MAX,
  addRowKey,
  newTabOrder,
  newTabSections,
  stepNewTab,
  type NewTabFavourite,
  type NewTabIcon,
  type NewTabRow,
  type NewTabSection,
  type NewTabSectionId,
} from "./newtab-lib";

/** A plain click stays here (an in-tab hop); a modified one is the browser's. */
function plainClick(e: MouseEvent): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

/** The environment label of a canvas address, else null. */
function canvasEnvLabel(url: string): string | null {
  const q = url.search(/[?#]/);
  const c = canvasNameFromPath(q === -1 ? url : url.slice(0, q));
  return c ? ENV_NAMES[c.env].tag : null;
}

function RowIcon({ icon }: { icon: NewTabIcon }) {
  // An app's own icon.svg follows the theme as the sidebar's does.
  const src = useThemedIconSrc("kind" in icon ? icon.src : null);
  return (
    <span className="ws-newtab-ico" aria-hidden="true">
      {"emoji" in icon ? (
        <span className="ws-newtab-emoji">{icon.emoji}</span>
      ) : icon.kind === "app" && !src ? (
        // A project with no icon of its own: the sidebar row's generic mark
        // (CurrentAppRow's AppStar), not the strip's window glyph.
        <AppStar className="ws-newtab-star" />
      ) : (
        <TabIcon tab={{ kind: icon.kind, icon: src, home: false }} />
      )}
    </span>
  );
}

export default function NewTab({ config }: { config: Config }) {
  useRecentsVersion();
  useBookmarksVersion();
  const home = config.home;
  // THE BOX: FilesSearch keeps its query to itself, so the page reads what is
  // typed off the input (as the Home card does) and hears it cleared.
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [nonce, setNonce] = useState(0);
  const indexScan = useIndexStatus(searching, nonce);
  const [resultsEl, setResultsEl] = useState<HTMLDivElement | null>(null);
  const onActive = useCallback((active: boolean) => {
    setSearching(active);
    if (!active) setQuery("");
  }, []);

  // THE OPEN TABS, read from the host whenever this tab is shown again (they
  // change only while it is not) and at every render the query makes.
  const [, setShownAt] = useState(0);
  useEffect(() => {
    const again = () => setShownAt((n) => n + 1);
    window.addEventListener(TAB_VISIBILITY_EVENT, again);
    return () => window.removeEventListener(TAB_VISIBILITY_EVENT, again);
  }, []);
  const host = workspaceHost();
  let tabs: WsOpenTab[] = [];
  try {
    tabs = host?.openTabs?.(window) ?? [];
  } catch {
    /* the host went away */
  }
  const matches = searching ? matchOpenTabs(tabs, query) : [];
  const switchTo = (id: string) => host?.switchToTab?.(window, id);
  const lead: SearchLeadRows = {
    keys: matches.map((t) => t.id),
    onPick: switchTo,
    render: ({ listId, activeKey, idOf, onHover }) => (
      <section className="ws-newtab-section ws-newtab-tabs" aria-label="Open tabs">
        <h2 className="ws-newtab-heading">Open tabs</h2>
        <ul id={listId} role="listbox" aria-label="Open tabs" className="ws-newtab-list">
          {matches.map((t) => (
            <li key={t.id} role="option" id={idOf(t.id)} aria-selected={activeKey === t.id}>
              <button
                type="button"
                tabIndex={-1}
                className={"ws-newtab-row" + (activeKey === t.id ? " is-active" : "")}
                onMouseMove={() => onHover(t.id)}
                onClick={() => switchTo(t.id)}
              >
                <TabIcon tab={{ kind: t.kind as TabKind, icon: t.icon, home: t.home }} />
                <span className="ws-newtab-name">{t.label}</span>
                <span className="ws-newtab-hint">Switch to tab</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    ),
  };

  // ---- the empty box: the sections by kind ---------------------------------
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
  const canvasesOn = useCanvasesFeature();
  const desk = useDeskAppsOrdered(true);
  const favourites: NewTabFavourite[] = allBookmarks().map((b) => ({
    id: b.id,
    name: b.name,
    url: b.url,
    icon: b.icon,
    fsPath: b.url.startsWith(VIEW_PREFIX) ? recentFsPath(b.url) : null,
    envLabel: canvasEnvLabel(b.url),
    missing: isBookmarkMissing(b.id),
  }));
  const sections = newTabSections(
    {
      home,
      canvasesOn,
      desk: desk.map((a) => ({
        path: a.path,
        name: a.name,
        href: canvasRowHref(a) ?? appPageUrl(a.path),
        iconUrl: a.iconUrl,
        at: a.at ?? null,
        exists: a.exists,
        canvas: a.canvas ? { envLabel: isWorkbenchEnv(a.canvas.env) ? ENV_NAMES[a.canvas.env].tag : a.canvas.env } : null,
      })),
      favourites,
      recents: loadRecents().entries.map((r) => ({ url: r.url, fsPath: recentFsPath(r.url), title: r.title, openedAt: r.openedAt })),
    },
    expanded,
  );

  const order = newTabOrder(sections);

  // ONE TAB STOP, ROVING (TabStrip's posture): the item the arrows last
  // reached takes Tab; the others are reached by the arrows only.
  const [cur, setCur] = useState<string | null>(null);
  const stop = cur !== null && order.includes(cur) ? cur : (order[0] ?? null);
  const els = useRef(new Map<string, HTMLElement>()).current;
  const boxWrap = useRef<HTMLDivElement | null>(null);
  const focusKey = (key: string | null) => {
    if (key === null) boxWrap.current?.querySelector("input")?.focus();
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
    const first = sections.find((s) => s.id === landSection.current)?.rows[NEW_TAB_SECTION_MAX];
    if (first) els.get(first.key)?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per press, after its rows are drawn
  }, [landOn]);

  /** Open `href` here, or (Shift: WS-5) in a new tab of the host. */
  const go = (href: string, newTab: boolean, bookmark?: { id: string; url: string }, deskPath?: string) => {
    // A project or canvas opened from here is opened on the desk too, as the
    // sidebar's row does it: the stamp is what orders these lists (and it
    // clears the row's unread dot). The other documents' sidebars hear it.
    if (deskPath) {
      void openCurrentApp(deskPath).then(
        (r) => {
          try {
            localStorage.setItem(DESK_CHANGED_KEY, String(r.opened_at));
          } catch {
            /* no store: the sidebars catch up on their own */
          }
        },
        () => undefined,
      );
    }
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
  const onLinkClick = (e: MouseEvent, href: string, bookmark?: { id: string; url: string }, deskPath?: string) => {
    const newTab = gesture(e);
    if (!newTab && !plainClick(e)) return; // Cmd/Ctrl/middle: the browser's
    e.preventDefault();
    go(href, newTab, bookmark, deskPath);
  };
  const itemProps = (key: string, open: (newTab: boolean) => void) => ({
    ref: reg(key),
    tabIndex: key === stop ? 0 : -1,
    onFocus: () => setCur(key),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        focusKey(stepNewTab(order, key, e.key === "ArrowDown" ? 1 : -1));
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
      {...itemProps(r.key, (newTab) => go(r.href, newTab, r.bookmark, r.deskPath))}
      onClick={(e) => onLinkClick(e, r.href, r.bookmark, r.deskPath)}
    >
      <RowIcon icon={r.icon} />
      <span className="ws-newtab-name">{r.name}</span>
      {r.location && <span className="ws-newtab-place">{r.location}</span>}
      {r.at !== null && <span className="ws-newtab-time">{timeAgo(r.at)}</span>}
    </a>
  );

  const plus = (
    <span className="ws-newtab-ico ws-newtab-plus" aria-hidden="true">
      +
    </span>
  );

  return (
    <div className="ws-newtab">
      <div className="ws-newtab-col">
        <div
          ref={boxWrap}
          className="ws-newtab-search"
          onInput={(e) => setQuery((e.target as HTMLInputElement).value ?? "")}
          // SHIFT ON A SEARCH RESULT opens it in a new tab of the host, as it
          // does on the page's own rows (WS-5): Shift+click on a result, or
          // Shift+Enter on the result the keys are on. Capture phase, so the
          // box's own Enter and the row's own link never see it; the results
          // are drawn in `resultsEl` but stay this element's React children.
          // A lead row (Switch to tab) is not a page to open: left alone.
          onClickCapture={(e) => {
            const h = searching ? newTabHost(e, host) : null;
            const href = h ? (e.target as Element).closest?.("a[href]")?.getAttribute("href") : null;
            if (!h || !href) return;
            e.preventDefault();
            e.stopPropagation();
            h.openPage(href, { newTab: true });
          }}
          onKeyDownCapture={(e) => {
            if (!searching || e.key !== "Enter") return;
            const h = newTabHost(e, host);
            const href = h
              ? resultsEl?.querySelector('[role="option"][aria-selected="true"] a[href]')?.getAttribute("href")
              : null;
            if (!h || !href) return;
            e.preventDefault();
            e.stopPropagation();
            h.openPage(href, { newTab: true });
          }}
          onKeyDown={(e) => {
            // The box empty: ↓ leaves it for the sections' rows. While a query
            // is typed the box's own list owns the arrows (FilesSearch).
            if (searching || e.key !== "ArrowDown" || e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey) return;
            if ((e.target as HTMLElement).tagName !== "INPUT") return;
            const first = stepNewTab(order, null, 1);
            if (first === null) return;
            e.preventDefault();
            focusKey(first);
          }}
        >
          <FilesSearch
            home={home}
            initialQuery=""
            indexScan={indexScan}
            onActiveChange={onActive}
            onScanRequested={() => setNonce((n) => n + 1)}
            resultsHost={resultsEl}
            lead={lead}
          />
        </div>
        <div ref={setResultsEl} className="ws-newtab-results" hidden={!searching} />
        {!searching && (
          <>
            {sections.map((s) => (
              <section key={s.id} className="ws-newtab-section" aria-label={s.title}>
                <h2 className="ws-newtab-heading">{s.title}</h2>
                {s.add &&
                  (s.add.href === null ? (
                    // The composer opens over this page: Shift is the same click.
                    <button
                      type="button"
                      className="ws-newtab-row ws-newtab-item ws-newtab-add"
                      {...itemProps(s.add.key, newApp)}
                      onClick={newApp}
                    >
                      {plus}
                      <span className="ws-newtab-name">{s.add.label}</span>
                    </button>
                  ) : (
                    <a
                      href={s.add.href}
                      className="ws-newtab-row ws-newtab-item ws-newtab-add"
                      {...itemProps(s.add.key, (newTab) => go(s.add!.href!, newTab))}
                      onClick={(e) => onLinkClick(e, s.add!.href!)}
                    >
                      {plus}
                      <span className="ws-newtab-name">{s.add.label}</span>
                    </a>
                  ))}
                {s.rows.map(row)}
                {s.more && (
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
                )}
              </section>
            ))}
          </>
        )}
      </div>
      {composing && <NewAppModal onClose={() => setComposing(false)} />}
    </div>
  );
}
