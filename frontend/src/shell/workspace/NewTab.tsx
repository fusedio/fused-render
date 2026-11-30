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
//   - With the box empty, one column under it: the QUICK LINKS (Home, the
//     home folder, Canvases, a new Claude chat), then the SECTIONS BY KIND
//     (Projects, Canvases, Favourites, Recent files — newtab-lib), then a
//     line of key hints. A click or Enter opens here; Shift (WS-5) opens a
//     new tab; ↑↓ walk the links and rows as one list (one tab stop).
//
// Outside a workspace's tab there is no such page (App sends it Home).
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { openCurrentApp, type Config } from "@platform/lib/api";
import { useThemedIconSrc } from "@platform/lib/app-icon-src";
import { allBookmarks, armBookmark, isBookmarkMissing } from "@platform/lib/bookmarks";
import { basename, timeAgo } from "@platform/lib/format";
import { useBookmarksVersion } from "@platform/lib/hooks";
import { useIndexStatus } from "@platform/lib/index-status";
import { navigateUrl, VIEW_PREFIX, viewUrlForFsPath } from "@platform/lib/router";
import { TAB_VISIBILITY_EVENT } from "@platform/lib/pause-while-hidden";
import { newTabHost, workspaceHost, type OpenGesture, type WsOpenTab } from "@platform/lib/workspace-bridge";
import { ClaudeMark } from "@platform/ui/ClaudeMark";
import { FilesSearch, type SearchLeadRows } from "@apps/explorer/FilesHome";
import { loadRecents, recentFsPath, useRecentsVersion } from "@apps/explorer/lib/recents";
import { ENV_NAMES, canvasNameFromPath, isWorkbenchEnv } from "@apps/canvases/api";
import { useCanvasesFeature } from "@apps/canvases/feature-flag";
import { DESK_CHANGED_KEY, canvasRowHref, useDeskAppsOrdered } from "@shell/CurrentAppsSection";
import { appPageUrl } from "@shell/current-apps-lib";
import { TabIcon } from "./TabStrip";
import { matchOpenTabs, type TabKind } from "./workspace-lib";
import {
  allLinkKey,
  newTabOrder,
  newTabSections,
  stepNewTab,
  type NewTabFavourite,
  type NewTabIcon,
  type NewTabRow,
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

  // ---- the empty box: quick links and the sections by kind ----------------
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
  const sections = newTabSections({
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
  });

  // Fixed order, never reflowed by data; Canvases only where the feature is on.
  const userName = basename(home);
  const links: { key: string; label: string; icon: ReactNode; href: string | null }[] = [
    { key: "link:home", label: "Home", icon: <TabIcon tab={{ kind: "home", icon: null, home: true }} />, href: "/home" },
    { key: "link:folder", label: userName, icon: <TabIcon tab={{ kind: "folder", icon: null, home: false }} />, href: viewUrlForFsPath(home) },
    ...(canvasesOn
      ? [{ key: "link:canvases", label: "Canvases", icon: <TabIcon tab={{ kind: "canvas", icon: null, home: false }} />, href: "/canvases" }]
      : []),
    {
      key: "link:claude",
      label: "New chat with Claude",
      icon: (
        <span className="ws-newtab-claude">
          <ClaudeMark />
        </span>
      ),
      href: null,
    },
  ];
  const order = newTabOrder(
    links.map((l) => l.key),
    sections,
  );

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
            // The box empty: ↓ leaves it for the links and rows. While a query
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
            <nav className="ws-newtab-links" aria-label="Quick links">
              {links.map((l) => {
                const open = (newTab: boolean) => (l.href === null ? host?.openClaudeHome?.() : go(l.href, newTab));
                const body = (
                  <>
                    <span className="ws-newtab-ico" aria-hidden="true">
                      {l.icon}
                    </span>
                    <span className="ws-newtab-link-label">{l.label}</span>
                  </>
                );
                // A new chat opens in the panel, not a page: Shift is the same click.
                return l.href === null ? (
                  <button key={l.key} type="button" className="ws-newtab-link ws-newtab-item" {...itemProps(l.key, open)} onClick={() => open(false)}>
                    {body}
                  </button>
                ) : (
                  <a
                    key={l.key}
                    href={l.href}
                    className="ws-newtab-link ws-newtab-item"
                    title={l.key === "link:folder" ? home : undefined}
                    {...itemProps(l.key, open)}
                    onClick={(e) => onLinkClick(e, l.href!)}
                  >
                    {body}
                  </a>
                );
              })}
            </nav>
            {sections.map((s) => (
              <section key={s.id} className="ws-newtab-section" aria-label={s.title}>
                <div className="ws-newtab-head">
                  <h2 className="ws-newtab-heading">{s.title}</h2>
                  {s.all && (
                    <a
                      href={s.all}
                      className="ws-newtab-all ws-newtab-item"
                      aria-label={`All ${s.title.toLowerCase()}`}
                      {...itemProps(allLinkKey(s.id), (newTab) => go(s.all!, newTab))}
                      onClick={(e) => onLinkClick(e, s.all!)}
                    >
                      All
                    </a>
                  )}
                </div>
                {s.rows.map(row)}
              </section>
            ))}
            <p className="ws-newtab-keys" aria-hidden="true">
              <span>
                <kbd>↑</kbd>
                <kbd>↓</kbd> move
              </span>
              <span>
                <kbd>↵</kbd> open
              </span>
              {host && (
                <span>
                  <kbd>⇧</kbd>
                  <kbd>↵</kbd> open in new tab
                </span>
              )}
            </p>
          </>
        )}
      </div>
    </div>
  );
}
