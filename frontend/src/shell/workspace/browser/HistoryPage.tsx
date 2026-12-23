// A BROWSER PROFILE'S HISTORY PAGE (D1743, SPEC §58 BT-17; Chrome's ⌘Y): the
// app's own page in a tab, `/browser-history?profile=<id>` — never a web tab.
// Opened from the profile menu's History row and by ⌘Y on a browser tab.
//
// The pages that profile's tabs loaded, newest first, grouped by day: time,
// title, address, site. A search box (address and title), rows to select and
// Delete, Clear browsing data. Read page by page from the server
// (`GET /api/browser/history?profile=&q=&before=&limit=`), the next page as
// the list's end scrolls into view — never thousands of rows at once.
// Pressing a row opens it in a browser tab of the same profile.
//
// ⌘K's rows (`.lv-row` in `.lv-palette.lv-app-tokens`) draw the list, the
// settings pages' header and search draw the top: no colours of its own.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Globe, Search, X } from "lucide-react";
import { forgetBrowserVisit, getBrowserHistoryPage, type BrowserHistoryRow } from "@platform/lib/api";
import { useDocumentTitle } from "@platform/lib/hooks";
import { profileById, profilesOn, useBrowserProfiles } from "@platform/lib/browser-profiles";
import { isMod } from "@platform/lib/platform";
import { useWorkspacePlace } from "@platform/lib/workspace-bridge";
import { Button } from "@platform/shadcn/ui/button";
import { Checkbox } from "@platform/shadcn/ui/checkbox";
import { Input } from "@platform/shadcn/ui/input";
import { ClearBrowsingDataDialog, type ClearOutcome } from "./ClearBrowsingDataDialog";
import { appendPage, groupByDay, historyProfileOf, historyTitle, shownAddress, timeLabel } from "./history-lib";
import { ProfileAvatar } from "./ProfileAvatar";
import { openPageIn } from "./profile-actions";

const PAGE_SIZE = 100;
const SEARCH_DEBOUNCE_MS = 200;
const ICON = { size: 16, strokeWidth: 1.6, "aria-hidden": true } as const;

interface ListState {
  rows: BrowserHistoryRow[];
  next: number | null;
  loading: boolean;
  /** The first page has answered (for this search). */
  known: boolean;
  error: string | null;
}

const EMPTY: ListState = { rows: [], next: null, loading: false, known: false, error: null };

export default function HistoryPage() {
  const store = useBrowserProfiles();
  const id = useMemo(() => historyProfileOf(location.href), []);
  const profile = profileById(id, store);
  useDocumentTitle(historyTitle(profile?.name));
  // It stands on its profile: a chat started here is an ordinary one there.
  useWorkspacePlace(
    profile ? { place: { kind: "folder", dir: profile.path }, newTask: { target: profile.path, waiting: null, on: null }, fileModes: null } : null,
  );

  if (store.status === "idle" || store.status === "loading") return <Frame />;
  if (!profilesOn(store)) return <Frame note={{ title: "Browser profiles are off", text: "History is kept per profile. Turn on Browser in Preferences → Experimental flags." }} />;
  if (!id || !profile) return <Frame note={{ title: "This profile was deleted", text: "Its history went to the Trash with its folder." }} />;
  return <HistoryList key={profile.id} profile={profile} />;
}

function Frame({ note }: { note?: { title: string; text: string } }) {
  return (
    <div className="settings-page browser-history">
      <div className="settings-header">
        <h1 className="settings-title m-0">History</h1>
      </div>
      {note && <Note title={note.title} text={note.text} />}
    </div>
  );
}

/** The browser tab's own note (`.browser-note`, BrowserPage's states). */
function Note({ title, text }: { title: string; text: string }) {
  return (
    <div className="browser-note browser-history-note" role="status">
      <div className="browser-note-title">{title}</div>
      <div className="browser-note-line">{text}</div>
    </div>
  );
}

function HistoryList({ profile }: { profile: NonNullable<ReturnType<typeof profileById>> }) {
  const [query, setQuery] = useState("");
  const [q, setQ] = useState("");
  const [list, setList] = useState<ListState>(EMPTY);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [clearing, setClearing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const listRef = useRef(list);
  listRef.current = list;
  // Bumped per search and per reload: an answer for an older one is dropped.
  const gen = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // The search box asks after the reader pauses.
  useEffect(() => {
    const t = window.setTimeout(() => setQ(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [query]);

  const load = useCallback(
    (fresh: boolean) => {
      const cur = listRef.current;
      if (!fresh && (cur.loading || cur.next === null)) return;
      if (fresh) {
        gen.current += 1;
        abort.current?.abort();
      }
      const mine = gen.current;
      const ac = new AbortController();
      abort.current = ac;
      setList((s) => (fresh ? { ...EMPTY, loading: true } : { ...s, loading: true }));
      getBrowserHistoryPage(profile.id, { q, before: fresh ? null : cur.next, limit: PAGE_SIZE, signal: ac.signal })
        .then((page) => {
          if (gen.current !== mine) return;
          setList((s) => ({
            rows: fresh ? page.visits : appendPage(s.rows, page.visits),
            next: page.next,
            loading: false,
            known: true,
            error: null,
          }));
        })
        .catch((err: unknown) => {
          if (gen.current !== mine || (err as Error)?.name === "AbortError") return;
          setList((s) => ({ ...s, loading: false, known: true, error: "Couldn't read the history." }));
        });
    },
    [profile.id, q],
  );

  // A new search (or the first read): from the top, nothing selected.
  useEffect(() => {
    setSelected(new Set());
    load(true);
    return () => abort.current?.abort();
  }, [load]);

  // The next page when the list's end comes into view.
  useEffect(() => {
    const el = endRef.current;
    if (!el || typeof IntersectionObserver !== "function") return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) load(false);
    });
    io.observe(el);
    return () => io.disconnect();
  }, [load, list.known, list.rows.length]);

  const groups = useMemo(() => groupByDay(list.rows, Date.now()), [list.rows]);

  const toggle = (url: string, on: boolean) =>
    setSelected((s) => {
      const next = new Set(s);
      if (on) next.add(url);
      else next.delete(url);
      return next;
    });

  const removeSelected = async () => {
    const urls = Array.from(selected);
    if (!urls.length) return;
    const gone = new Set(urls);
    setList((s) => ({ ...s, rows: s.rows.filter((r) => !gone.has(r.url)) }));
    setSelected(new Set());
    const results = await Promise.allSettled(urls.map((u) => forgetBrowserVisit(u, profile.id)));
    const failed = results.filter((r) => r.status === "rejected").length;
    setNotice(failed ? `Couldn't delete ${failed} of ${urls.length}.` : `Deleted ${urls.length === 1 ? "1 page" : `${urls.length} pages`}.`);
    if (failed) load(true);
  };

  const onCleared = (done?: ClearOutcome) => {
    setClearing(false);
    if (!done) return;
    if (done.kind === "history") {
      setNotice(done.removed === 1 ? "Cleared 1 page." : `Cleared ${done.removed} pages.`);
      load(true);
    } else {
      setNotice(done.store === "removed" ? `Signed out of everything in ${profile.name}.` : `${profile.name} is signed out at the next start of the app.`);
    }
  };

  // Delete (or Backspace) with rows selected, outside the search box.
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!selected.size || (e.key !== "Delete" && e.key !== "Backspace")) return;
    if ((e.target as HTMLElement | null)?.closest("input, textarea, [contenteditable]")) return;
    e.preventDefault();
    void removeSelected();
  };

  const empty = list.known && !list.loading && list.rows.length === 0 && !list.error;

  return (
    <div className="settings-page browser-history" onKeyDown={onKey}>
      <div className="settings-header">
        <h1 className="settings-title m-0 inline-flex items-center gap-2">
          <ProfileAvatar name={profile.name} colour={profile.colour} />
          History
          <span className="browser-history-of">{profile.name}</span>
        </h1>
        <div className="settings-search" role="search">
          <Search aria-hidden="true" className="settings-search-icon" />
          <Input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search history"
            aria-label="Search history"
            className="settings-search-input"
            autoComplete="off"
            spellCheck={false}
          />
          {query && (
            <Button variant="ghost" size="icon-sm" aria-label="Clear search" className="settings-search-clear" onClick={() => setQuery("")}>
              <X />
            </Button>
          )}
        </div>
        {selected.size > 0 ? (
          <div className="browser-history-actions" role="toolbar" aria-label="Selected pages">
            <span className="browser-history-count">{selected.size} selected</span>
            <Button variant="outline" onClick={() => setSelected(new Set())}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => void removeSelected()}>
              Delete
            </Button>
          </div>
        ) : (
          <Button variant="outline" onClick={() => setClearing(true)}>
            Clear browsing data
          </Button>
        )}
      </div>
      <div className="settings-body">
        <main className="settings-main lv-palette lv-app-tokens">
          {notice && (
            <p role="status" className="browser-history-notice">
              {notice}
            </p>
          )}
          {list.error && (
            <p role="alert" className="browser-history-notice">
              {list.error}
            </p>
          )}
          {empty ? (
            <Note
              title={q ? "No pages match" : "No history yet"}
              text={q ? `Nothing in ${profile.name}'s history has “${q}” in its title or address.` : `Pages you open in ${profile.name} show here.`}
            />
          ) : (
            <ul className="lv-list" aria-label={`History of ${profile.name}`} aria-busy={list.loading}>
              {groups.map((g) => (
                <li key={g.day} className="browser-history-day">
                  <div className="lv-sect" role="heading" aria-level={2}>
                    {g.label}
                  </div>
                  <ul className="browser-history-rows">
                    {g.rows.map((r) => (
                      <HistoryRow key={r.url} row={r} checked={selected.has(r.url)} onCheck={(on) => toggle(r.url, on)} profile={profile.id} />
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
          {list.loading && <p className="browser-history-more">Loading…</p>}
          <div ref={endRef} className="browser-history-end" aria-hidden="true" />
        </main>
      </div>
      {clearing && <ClearBrowsingDataDialog profile={profile} onClose={onCleared} />}
    </div>
  );
}

function HistoryRow({ row, checked, onCheck, profile }: { row: BrowserHistoryRow; checked: boolean; onCheck: (on: boolean) => void; profile: string }) {
  const title = row.title || shownAddress(row.url);
  const open = () => openPageIn(row.url, profile);
  return (
    <li
      className={"lv-row browser-history-row" + (checked ? " lv-sel" : "")}
      data-url={row.url}
      tabIndex={0}
      aria-label={`${title}, ${row.site}`}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("[data-slot=checkbox]")) return;
        // ⌘-click selects, as in a list of files.
        if (isMod(e)) return onCheck(!checked);
        open();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          open();
        } else if (e.key === " ") {
          e.preventDefault();
          onCheck(!checked);
        }
      }}
    >
      <Checkbox checked={checked} onCheckedChange={(v) => onCheck(!!v)} aria-label={`Select ${title}`} />
      <span className="lv-meta browser-history-time">{timeLabel(row.last)}</span>
      <div className="lv-icon" aria-hidden="true">
        <div className="lv-glyph">
          <Globe {...ICON} />
        </div>
      </div>
      <div className="lv-name">{title}</div>
      <div className="lv-sub">{shownAddress(row.url)}</div>
      <div className="lv-meta">{row.site}</div>
    </li>
  );
}
