// A NEW TAB'S PAGE (SPEC §56 WS-42; owner, 2026-11-29: "follow what Notion
// does"): what a tab opened by the strip's + or ⌘T shows — a search, the box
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
//   - With the box empty: a new Claude chat — what the rail's + opens, the
//     Claude home in the right panel — and the recent files (Home's own
//     recents, `apps/explorer/lib/recents`), each opening here.
//
// Outside a workspace's tab there is no such page (App sends it Home).
import { useCallback, useEffect, useState, type MouseEvent } from "react";
import type { Config } from "@platform/lib/api";
import { basename } from "@platform/lib/format";
import { useIndexStatus } from "@platform/lib/index-status";
import { navigateUrl } from "@platform/lib/router";
import { TAB_VISIBILITY_EVENT } from "@platform/lib/pause-while-hidden";
import { workspaceHost, type WsOpenTab } from "@platform/lib/workspace-bridge";
import { ClaudeMark } from "@platform/ui/ClaudeMark";
import { FilesSearch, type SearchLeadRows } from "@apps/explorer/FilesHome";
import { loadRecents, recentFsPath, useRecentsVersion } from "@apps/explorer/lib/recents";
import { TabIcon } from "./TabStrip";
import { matchOpenTabs, tabKind, type TabKind } from "./workspace-lib";

const MAX_RECENTS = 8;

/** `~` for the home folder, as the sidebar spells a path. */
function shortPath(fsPath: string, home: string): string {
  if (home && (fsPath === home || fsPath.startsWith(home + "/"))) return "~" + fsPath.slice(home.length);
  return fsPath;
}

/** A plain click stays here (an in-tab hop); a modified one is the browser's. */
function plainClick(e: MouseEvent): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

export default function NewTab({ config }: { config: Config }) {
  useRecentsVersion();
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

  const recents = loadRecents().entries.slice(0, MAX_RECENTS);

  return (
    <div className="ws-newtab">
      <div className="ws-newtab-col">
        <div className="ws-newtab-search" onInput={(e) => setQuery((e.target as HTMLInputElement).value ?? "")}>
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
            <section className="ws-newtab-section" aria-label="Start">
              <button type="button" className="ws-newtab-row" onClick={() => host?.openClaudeHome?.()}>
                <span className="ws-newtab-claude" aria-hidden="true">
                  <ClaudeMark />
                </span>
                <span className="ws-newtab-name">New chat with Claude</span>
              </button>
            </section>
            {recents.length > 0 && (
              <section className="ws-newtab-section" aria-label="Recent">
                <h2 className="ws-newtab-heading">Recent</h2>
                {recents.map((r) => {
                  const fsPath = recentFsPath(r.url);
                  return (
                    <a
                      key={fsPath}
                      href={r.url}
                      className="ws-newtab-row"
                      onClick={(e) => {
                        if (!plainClick(e)) return;
                        e.preventDefault();
                        void navigateUrl(r.url);
                      }}
                    >
                      <TabIcon tab={{ kind: tabKind(r.url), icon: null, home: false }} />
                      <span className="ws-newtab-name">{r.title || basename(fsPath)}</span>
                      <span className="ws-newtab-sub">{shortPath(fsPath, home)}</span>
                    </a>
                  );
                })}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
