// THE IN-APP SEARCH (SPEC §57; owner, 2026-12-02): the native ⌥Space launcher's panel, copied into the app window
// — "copy paste UI" — so search exists where the native panel does not (Windows, Linux, a browser) and opens in the
// middle of the window the reader is in. Same layout and sizes, same rows (an app's icon, a bot's face, the
// file / folder / canvas glyphs, the running dot, the Files and S3 heads, Home and Bots at the foot), same order,
// same keys, same API (GET /api/launcher?q=, newest query wins). Its pure parts are the panel's own
// (src/launcher/launcher-lib); its colours are the app's tokens (styles/inapp-search.css), so it follows the app's
// light/dark, not the OS's.
//
// ONE PER WINDOW, drawn by the document that owns the window's chrome: a workspace host (WorkspaceHost — a modal
// inside a tab's frame would cover only the tab) or a plain shell window (App). Whether it is up is the document's
// search store (./search-store); the mount site says what a pick does (`onPick`: a tab by the host's open rules,
// or this window's navigation) and where the keyboard goes after one (`afterPick`). Closed with nothing picked,
// the keyboard goes back to what had it when the search opened (`fallbackFocus` when that is gone).
//
// While it is up it holds the overlay lock (the page's own keys stand down) and a modal token (another surface's
// Esc stands down), and — in the Mac app, where the launcher's row shortcuts are system-wide hotkeys that would
// take ⌥1…9 before this page heard them — the launcher's live shortcuts are suspended, as the Preferences
// recorder suspends them, and given back on close.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getPrefsShared, postLauncherSuspend } from "@platform/lib/api";
import { useBotsAvailable, useLauncherAvailable } from "@platform/lib/bots-available";
import { useExpertsEnabled } from "@platform/lib/experts-flag";
import { isMac } from "@platform/lib/platform";
import { useSearchKeyLabel } from "@platform/lib/search-key";
import { acquireOverlay, releaseOverlay } from "@platform/lib/ui-overlay";
import { popModal, pushModal } from "@platform/ui/modal/esc-stack";
import { faceSvg } from "../../dock/lib";
import {
  emptyCopy,
  homeIconScale,
  listIsEmpty,
  monogramHue,
  monogramLetter,
  orderRows,
  rowGlyph,
  rowHint,
  rowModifierSymbol,
  rowModsHeld,
  rowSection,
  rowSubtitle,
  type LauncherReply,
  type LauncherRow,
} from "../../launcher/launcher-lib";
import botHomeImg from "@assets/fusedbot-icon-1024.png";
import renderHomeImg from "@assets/fusedrender-icon-1024.png";
import { closeSearch, frameChain, frameHidden, lastCloseWasPick, takeSearchReturn, useSearchOpen } from "./search-store";

const HOME_ROW: LauncherRow = { home: true, kind: "home", path: "", url: "/" };

// THE LAST EMPTY-QUERY LIST, kept for the next opening. The server answers in well under a second, but a window's
// requests share six connections with every frame's long polls, so an opening's first reply can wait in the
// browser's queue. Opening shows this list at once (nothing, before any reply ever came — never the empty-state
// copy) and the fresh reply replaces it; the mount reads it once in the background so even the first opening has it.
let lastEmpty: { rows: LauncherRow[]; filesReason: string } | null = null;
const PREFETCH_MS = 1500;
// Re-asserting the launcher hold, well inside its server-side expiry (launcher.py SUSPEND_TTL_S, 45 s).
const SUSPEND_KEEP_MS = 15_000;

function fetchRows(text: string): Promise<{ rows: LauncherRow[]; filesReason: string } | null> {
  return fetch("/api/launcher?q=" + encodeURIComponent(text), { cache: "no-store" }).then(async (r) => {
    if (!r.ok) return null;
    const o = orderRows((await r.json()) as LauncherReply, text);
    const got = { rows: o.rows, filesReason: o.filesReason };
    if (!text.trim()) lastEmpty = got;
    return got;
  });
}

export default function InAppSearch(props: {
  /** The home folder (`config.home`): a subtitle's `~`. */
  home: string;
  /** Open a picked row: its `url` is a shell page (`/` for Home, `/bots…` for Bots and a bot). */
  onPick: (row: LauncherRow) => void;
  /** After a pick, once the search is gone: where the keyboard goes (a host: the tab on screen). */
  afterPick?: () => void;
  /** Closed with nothing picked and what had the keyboard is gone: where it goes instead. */
  fallbackFocus?: () => void;
}) {
  const open = useSearchOpen();
  useEffect(() => {
    const t = window.setTimeout(() => {
      if (!lastEmpty) fetchRows("").catch(() => undefined);
    }, PREFETCH_MS);
    return () => window.clearTimeout(t);
  }, []);
  if (!open) return null;
  return <SearchPanel {...props} />;
}

function SearchPanel({ home, onPick, afterPick, fallbackFocus }: Parameters<typeof InAppSearch>[0]) {
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<LauncherRow[]>(() => lastEmpty?.rows ?? []);
  const [filesReason, setFilesReason] = useState(() => lastEmpty?.filesReason ?? "");
  // Has any reply landed for this opening's list (the kept one counts)? Until then, no empty-state copy.
  const [answered, setAnswered] = useState(() => lastEmpty !== null);
  // The query the rows on screen were answered for (null: none yet). A row opens only while it is the query in
  // the field: typed ahead of its reply, ↩ / a digit / a click would open the OLD query's row — so they do
  // nothing until the reply lands (the kept empty-query list stands for an empty field).
  const [rowsFor, setRowsFor] = useState<string | null>(() => (lastEmpty !== null ? "" : null));
  const [sel, setSel] = useState(0);
  const [rowMods, setRowMods] = useState<string[]>(["alt"]);
  const [rowDisplay, setRowDisplay] = useState<string | undefined>(undefined);
  const seq = useRef(0);
  const input = useRef<HTMLInputElement | null>(null);
  const list = useRef<HTMLUListElement | null>(null);
  const shortcut = useSearchKeyLabel();
  const launcherOn = useLauncherAvailable(true);
  // The Bots row only where the app offers Bots (the + menu's gate, WS-50): the server sends it everywhere, but
  // without Bots it opens a page that is not there.
  const botsOn = useBotsAvailable(true);
  const expertsOn = useExpertsEnabled();
  const offersBots = botsOn || expertsOn;
  const shown = useMemo(() => (offersBots ? rows : rows.filter((r) => r.kind !== "bots")), [rows, offersBots]);

  // Newest query wins: a slow reply for an older query is dropped.
  const search = useCallback((text: string) => {
    const mine = ++seq.current;
    fetchRows(text)
      .then((got) => {
        if (!got || mine !== seq.current) return;
        setRows(got.rows);
        setFilesReason(got.filesReason);
        setRowsFor(text);
        setAnswered(true);
        setSel(0);
      })
      .catch((e) => console.warn("in-app search query failed", e));
  }, []);

  // Opening: the recents, the row modifier as Preferences has it, the keyboard in the field.
  useEffect(() => {
    search("");
    input.current?.focus();
    let live = true;
    getPrefsShared().then(
      (p) => {
        const l = p.launcher;
        if (!live || !l?.row_modifier) return;
        setRowMods(l.row_modifier.split("+"));
        setRowDisplay(l.row_modifier_display);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [search]);

  // Where the keyboard goes when it closes, however it closes (Esc, the scrim, the shortcut again, a pick): after
  // a pick, where the mount says; else back to what had it when it opened, still there and shown.
  const focusAfter = useRef({ afterPick, fallbackFocus });
  focusAfter.current = { afterPick, fallbackFocus };
  useLayoutEffect(() => {
    const token = {};
    acquireOverlay();
    pushModal(token);
    return () => {
      popModal(token);
      releaseOverlay();
      const back = takeSearchReturn();
      const { afterPick: after, fallbackFocus: fallback } = focusAfter.current;
      if (lastCloseWasPick()) {
        if (after) requestAnimationFrame(after);
        return;
      }
      if (!back || !back.isConnected || back === document.body || !restoreFocus(back)) fallback?.();
    };
  }, []);

  // The Mac app's launcher hotkeys are system-wide: while this is up they would take ⌥1…9 (and ⌥Space) first.
  // The hold is this opening's own (`holder`): the server binds them again only when the last hold goes — another
  // window's search, or the Preferences recorder, keeps them off — and re-asserted inside its expiry, so a window
  // that dies holding lets go on its own (launcher.py `suspend_hold`).
  useEffect(() => {
    if (!launcherOn) return;
    const holder = "search-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    // The give-back is sent after the suspend has been answered, so a quick open-and-close can never land them
    // in the wrong order; a page going away sends it at once (keepalive outlives the page).
    const suspended = postLauncherSuspend(true, holder).catch(() => undefined);
    const keep = window.setInterval(() => void postLauncherSuspend(true, holder).catch(() => undefined), SUSPEND_KEEP_MS);
    const resume = () =>
      fetch("/api/launcher/suspend", {
        method: "POST",
        keepalive: true,
        headers: { "X-Fused": "1", "Content-Type": "application/json" },
        body: JSON.stringify({ on: false, holder }),
      }).catch(() => undefined);
    window.addEventListener("pagehide", resume);
    return () => {
      window.clearInterval(keep);
      window.removeEventListener("pagehide", resume);
      void suspended.then(resume);
    };
  }, [launcherOn]);

  const sym = rowModifierSymbol(rowMods, rowDisplay, isMac);

  const dismiss = () => closeSearch();

  const pick = (row: LauncherRow | undefined) => {
    if (!row || (!row.home && !row.url)) return;
    closeSearch("pick");
    onPick(row);
  };

  const current = rowsFor === query;
  // Back to an empty field: the kept empty-query list at once (the fresh reply still replaces it).
  const queryChanged = (next: string) => {
    setQuery(next);
    if (next === "" && lastEmpty) {
      setRows(lastEmpty.rows);
      setFilesReason(lastEmpty.filesReason);
      setRowsFor("");
      setSel(0);
    }
    search(next);
  };
  const listId = useId();
  const optId = (i: number) => listId + "-opt-" + i;

  const select = (i: number) => {
    if (i < 0 || i >= shown.length) return;
    setSel(i);
  };

  // The selected row stays in view (the list scrolls where the window is short).
  useEffect(() => {
    list.current?.querySelector(".inapp-search-row.is-sel")?.scrollIntoView({ block: "nearest" });
  }, [sel, shown]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const n = shown.length;
    const ne = e.nativeEvent;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (n) select(Math.min(sel + 1, n - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (n) select(Math.max(sel - 1, 0));
    } else if (e.key === "Enter") {
      if (ne.isComposing) return;
      e.preventDefault();
      // Typed ahead of the reply: ignored (the reply then selects its first row for the next ↩).
      if (current) pick(shown[sel]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (query) queryChanged("");
      else dismiss();
    } else if (rowModsHeld(ne, rowMods, isMac) && e.code === "Digit0") {
      e.preventDefault();
      pick(shown.find((r) => r.home && r.kind === "home") ?? HOME_ROW);
    } else if (rowModsHeld(ne, rowMods, isMac) && /^Digit[1-9]$/.test(e.code)) {
      // ⌥1 arrives as e.key "¡": match the physical key, not the character.
      e.preventDefault();
      if (current) pick(shown[Number(e.code.slice(5)) - 1]);
    } else if (e.key === "Tab") e.preventDefault();
  };

  const text = query.trim();
  const empty = answered && listIsEmpty(shown, text) ? emptyCopy(text, filesReason) : null;
  let sect = "";
  const items: React.ReactNode[] = [];
  shown.forEach((row, i) => {
    const kind = rowSection(row);
    if (kind && kind !== sect && (kind === "files" || kind === "remote")) {
      items.push(
        <li key={"sect-" + kind} className="inapp-search-sect" aria-hidden="true">
          {kind === "remote" ? "S3" : "Files"}
        </li>,
      );
    }
    if (kind) sect = kind;
    const isSel = i === sel;
    items.push(
      <li
        key={i + ":" + (row.kind || "") + ":" + (row.path || row.url || "")}
        id={optId(i)}
        role="option"
        aria-selected={isSel}
        className={
          "inapp-search-row" +
          (isSel ? " is-sel" : "") +
          (kind === "files" || kind === "remote" ? " is-file" : "") +
          (row.kind === "bot" ? " is-bot" : "")
        }
        onPointerMove={() => {
          if (i !== sel) select(i);
        }}
        onClick={() => {
          if (current) pick(row);
        }}
      >
        <RowIcon row={row} />
        <div className="inapp-search-text">
          <div className="inapp-search-name">{row.title || row.name || ""}</div>
          <div className="inapp-search-sub">{rowSubtitle(row, home)}</div>
        </div>
        <div className="inapp-search-hint">{isSel ? "↩" : rowHint(shown, i, query, sym)}</div>
      </li>,
    );
  });

  return (
    <div
      className="inapp-search-scrim"
      onPointerDown={(e) => {
        // The scrim closes it; a press inside keeps the keyboard in the field (typing still lands there).
        if (e.target === e.currentTarget) {
          e.preventDefault();
          dismiss();
          return;
        }
        if (e.target !== input.current) setTimeout(() => input.current?.focus(), 0);
      }}
    >
      <div className="inapp-search" role="dialog" aria-modal="true" aria-label="Search" onKeyDown={onKeyDown}>
        <div className="inapp-search-field">
          <input
            ref={input}
            className="inapp-search-q"
            type="text"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="Search apps, bots and files…"
            aria-label="Search apps, bots and files"
            role="combobox"
            aria-expanded={shown.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={shown[sel] ? optId(sel) : undefined}
            value={query}
            onChange={(e) => queryChanged(e.target.value)}
          />
          <div className="inapp-search-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="11" cy="11" r="6.5" />
              <path d="M20 20l-4.2-4.2" />
            </svg>
          </div>
        </div>
        {empty && (
          <div className="inapp-search-empty">
            {empty.line}
            {empty.tip && <span className="inapp-search-tip">{empty.tip}</span>}
          </div>
        )}
        <ul ref={list} id={listId} className="inapp-search-list" role="listbox" aria-label="Results">
          {items}
        </ul>
        <div className="inapp-search-foot">
          <div className="inapp-search-keys">
            <span>
              <kbd>↑↓</kbd>select
            </span>
            <span>
              <kbd>↩</kbd>open
            </span>
          </div>
          <span className="inapp-search-shortcut" title="Change it in Settings › Preferences › Keyboard">
            {shortcut}
          </span>
        </div>
      </div>
    </div>
  );
}

/** Give the keyboard back to `el`, which may sit in a page nested in this document (noted where the key was
 *  pressed): down every frame between, outermost first — the tab's frame, the app page in it — then the element
 *  itself (a page's <body> only takes its window's focus). False when there is no way back to it. */
function restoreFocus(el: Element): boolean {
  const chain = frameChain(el, document);
  // The target itself a frame — the tab the key was pressed in — hidden by now (another tab shown): no way back.
  if (!chain || (el.tagName === "IFRAME" && frameHidden(el))) return false;
  try {
    for (const frame of chain) {
      (frame as HTMLElement).focus({ preventScroll: true });
      (frame as HTMLIFrameElement).contentWindow?.focus();
    }
    if (el.tagName === "IFRAME") refocusDeep(el as HTMLElement);
    else if (el !== el.ownerDocument.body) (el as HTMLElement).focus?.({ preventScroll: true });
    return true;
  } catch {
    return false;
  }
}

/** Give the keyboard back to `el` — and, when it is a frame, down through the frames it was in (a tab's frame, the
 *  app page inside it, …) to the element that had it: each document keeps its own `activeElement` while the window
 *  is elsewhere, so the chain is still there to follow. Same-origin only; a frame that cannot be read ends it. */
function refocusDeep(el: HTMLElement) {
  el.focus({ preventScroll: true });
  let cur: Element | null = el;
  for (let depth = 0; cur && cur.tagName === "IFRAME" && depth < 8; depth++) {
    const frame = cur as HTMLIFrameElement;
    let inner: Element | null = null;
    try {
      frame.contentWindow?.focus();
      inner = frame.contentDocument?.activeElement ?? null;
    } catch {
      return;
    }
    if (!inner || inner === frame.contentDocument?.body) return;
    try {
      (inner as HTMLElement).focus?.({ preventScroll: true });
    } catch {
      return;
    }
    cur = inner;
  }
}

function RowIcon({ row }: { row: LauncherRow }) {
  const [broken, setBroken] = useState(false);
  const glyph = rowGlyph(row);
  const dot = row.running ? <span className="inapp-search-dot" title="open" /> : null;
  const name = row.name || "?";
  const mono = (
    <div className="inapp-search-mono" style={{ background: `hsl(${monogramHue(name)} 45% 48%)` }}>
      {monogramLetter(name)}
    </div>
  );
  if (row.home) {
    return (
      <div className="inapp-search-icon is-home" style={{ "--home-scale": homeIconScale(row) } as React.CSSProperties}>
        <img alt="" draggable={false} src={row.kind === "bots" ? botHomeImg : renderHomeImg} />
        {dot}
      </div>
    );
  }
  if (row.kind === "bot") {
    return (
      <div className="inapp-search-icon">
        <span
          style={{ display: "contents" }}
          dangerouslySetInnerHTML={{ __html: faceSvg({ id: row.id || row.path, name: row.name, face: row.face }) }}
        />
        {dot}
      </div>
    );
  }
  if (glyph) {
    return (
      <div className="inapp-search-icon">
        <div className="inapp-search-glyph" dangerouslySetInnerHTML={{ __html: glyph }} />
        {dot}
      </div>
    );
  }
  return (
    <div className="inapp-search-icon">
      {row.icon && !broken ? <img alt="" src={row.icon} onError={() => setBroken(true)} /> : mono}
      {dot}
    </div>
  );
}
