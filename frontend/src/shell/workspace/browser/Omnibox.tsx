// THE ADDRESS FIELD'S SUGGESTIONS, THE REACT HALF (SPEC §58 BT-14, D1740):
// `useOmnibox` runs the browser tab's address field while it has the keyboard
// — what it shows (the reader's text, an inline fill selected after the caret,
// a row's text while the arrows are on it), its keys, and the list under it.
// BrowserPage keeps its own focus rules; this only answers the field's
// events and says what was picked.
//
// THE LIST IS A CHILD OF THIS FRAME'S <body>, beside the React root: the
// native web view lies over the slot under the bar, and only what paints a box
// there is cut out of it (occluders.ts). Pass 1 of that scan walks the body's
// children but skips the one holding the slot — a list inside the root would
// be found only by the net's sample points, and could be drawn under the page.
// It paints one opaque box (one hole); its rows paint none of their own but the
// selected one and the hovered one, inside it.
import { useEffect, useLayoutEffect, useReducer, useRef, useState, type ChangeEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Globe, Search } from "lucide-react";
import { isMod } from "@platform/lib/platform";
import { TAB_VISIBILITY_EVENT, isTabHidden } from "@platform/lib/pause-while-hidden";
import { canvasTile, fileGlyphKind, GLYPH_SVG, highlightParts, matchTokens, monogramHue, monogramLetter, typeLabel } from "../../../launcher/launcher-lib";
import { TabIcon } from "../TabStrip";
import type { TabKind } from "../workspace-lib";
import {
  inlineAllowed,
  mergeLanded,
  learnableText,
  learnTarget,
  mergeAsync,
  OMNI_IDLE,
  omniReducer,
  rankLocal,
  carryOver,
  dropStale,
  shownText,
  zeroRows,
  type OmniRow,
} from "./omnibox-lib";
import { forgetVisit, launcherRows, learnShortcut, omniRecents, omniSources, onOmniData, refreshOmniData } from "./omnibox-data";

/** The files' wait after the last key (D1740): the instant rows are already
 *  on screen, so the launcher is asked sooner than the search box's 200 ms
 *  (D705) — still not once per key. */
const FILES_DEBOUNCE_MS = 80;
/** While a text's answer is pending the last rows stay on screen, matching or
 *  not (Chrome's CopyOldMatches); those that no longer match go after this. */
const HOLD_STALE_MS = 400;
const LIST_ID = "browser-omnibox-list";
const optionId = (i: number) => `browser-omnibox-opt-${i}`;
/** The list's gap under the bar. */
const GAP = 4;
/** The list is never narrower than this while the page has the room. */
const MIN_WIDTH = 360;

export interface OmniPick {
  /** ⌘↩ (Ctrl+↩ off a Mac), or a ⌘-click: a new tab. */
  newTab: boolean;
  /** The reader sent a web address from the field (a typed address, a
   *  history row, the inline fill): the visit counts as typed. */
  typed: boolean;
}

export interface OmniboxOptions {
  /** The page has its host's browser api: off, the field is as it was. */
  enabled: boolean;
  /** No web page yet: the empty field lists the most used pages and recents. */
  blank: boolean;
  home: string | null;
  canvasesOn: boolean;
  inputRef: RefObject<HTMLInputElement>;
  onPick(row: OmniRow, how: OmniPick): void;
}

export interface OmniAria {
  role?: "combobox";
  "aria-expanded"?: boolean;
  "aria-controls"?: string;
  "aria-autocomplete"?: "both";
  "aria-activedescendant"?: string;
}

export interface Omnibox {
  /** The field's text is this hook's: it has the keyboard, or it lost it
   *  holding text the reader typed and did not send (kept until Esc, the
   *  tab navigating, or the reader clearing it — Chrome's rule, D1740). */
  editing: boolean;
  /** What the field shows while editing. */
  value: string;
  /** The field took the keyboard showing `text` — or, holding unsent text
   *  from before, that text (the list stays down until a key). */
  focus(text: string): void;
  /** The page put the keyboard in the field itself (mount, the tab shown
   *  again, ⌘L) — where the focus event may come late or never (a window
   *  without the system's focus): as a focus if the field was not being
   *  edited; a blank tab's empty field lists its rows; else the list goes. */
  wake(text: string): void;
  change(e: ChangeEvent<HTMLInputElement>): void;
  /** The field lost the keyboard: the list goes; text the reader typed and
   *  did not send stays in the field, anything else goes back to the page. */
  blur(): void;
  /** The tab navigated: unsent text the field kept while it had no keyboard
   *  goes (the field shows the page again). A field being typed in keeps it. */
  discard(): void;
  /** The page sent the field's text (or loaded another page): it is spent,
   *  so losing the keyboard next puts the page's address back. */
  sent(): void;
  /** A key in the field: true when the list used it. */
  key(e: KeyboardEvent<HTMLInputElement>): boolean;
  /** The list goes, the text stays (a pick elsewhere). */
  close(): void;
  /** The field shows `text` again, the list down (the Esc after the list's
   *  own), and it counts as not edited. */
  restore(text: string): void;
  /** The combobox's ARIA, for the input (none while off). */
  aria: OmniAria;
  /** The list, portaled; null while it is down. */
  list: ReactNode;
}

type Handlers = Omit<Omnibox, "editing" | "value" | "aria" | "list">;

export function useOmnibox(opts: OmniboxOptions): Omnibox {
  const [st, dispatch] = useReducer(omniReducer, OMNI_IDLE);
  const [rows, setRows] = useState<OmniRow[]>([]);
  const [editing, setEditing] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);

  // The handlers below are made once; what they read is kept current here.
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const stRef = useRef(st);
  stRef.current = st;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const editingRef = useRef(editing);
  editingRef.current = editing;
  // The text the last ranking was for.
  const typedRef = useRef("");
  const timer = useRef(0);
  // Rows held over from the last text leave if its answer is this late.
  const staleTimer = useRef(0);
  const inflight = useRef<AbortController | null>(null);
  // The caret goes to the end after the next render (an accepted fill).
  const caretEnd = useRef(false);
  // The list was put away (Esc, ⌘L, the window losing the keyboard): data
  // arriving later never brings it back — only a key or a focus does.
  const held = useRef(false);
  // The pointer is over the list: rows landing then only append.
  const hovering = useRef(false);
  // The text the field began with (the page's address): typed text that is
  // still this is not the reader's own.
  const began = useRef("");
  // The field lost the keyboard holding the reader's unsent text (`blur`).
  const kept = useRef(false);
  // Made with the handlers (below), once.
  const pickRef = useRef<(row: OmniRow, newTab: boolean) => void>(() => {});
  const dataArrived = useRef<() => void>(() => {});
  const reopen = useRef<() => void>(() => {});
  const stop = useRef<() => void>(() => {});

  const handlers = useRef<Handlers | null>(null);
  if (!handlers.current) {
    const stopFiles = () => {
      window.clearTimeout(timer.current);
      window.clearTimeout(staleTimer.current);
      inflight.current?.abort();
      inflight.current = null;
    };

    // The held rows that no longer match leave (the answer landed, failed or
    // is late); the one the arrows are on stays.
    const shedStale = (text: string) => {
      window.clearTimeout(staleTimer.current);
      if (typedRef.current !== text || !editingRef.current) return;
      const next = dropStale(rowsRef.current, text, stRef.current.selKey);
      if (next.length !== rowsRef.current.length) merged(next);
    };

    // THE LIST CHANGED UNDER THE READER (an async answer): the rows as
    // merged, the selection following its row (by key).
    const merged = (next: OmniRow[], open?: boolean) => {
      rowsRef.current = next;
      setRows(next);
      dispatch({ type: "rows", rows: next, ...(open !== undefined ? { open } : {}) });
    };

    // THE EMPTY FIELD OF A BLANK TAB: its rows from what is in memory; up
    // unless the reader put it away.
    const zeroList = () => {
      const { home, canvasesOn } = optsRef.current;
      const zero = zeroRows(omniSources(home, canvasesOn), Date.now() / 1000, omniRecents(canvasesOn));
      rowsRef.current = zero;
      setRows(zero);
      dispatch({ type: "type", text: "", fill: null, open: zero.length > 0 && !held.current, zero: true });
    };

    // ONE ANSWER FROM THE LAUNCHER for `text`, `FILES_DEBOUNCE_MS` after the
    // last key; dropped when the text has moved on. Merged in stably.
    const askFiles = (text: string) => {
      stopFiles();
      staleTimer.current = window.setTimeout(() => shedStale(text), HOLD_STALE_MS);
      timer.current = window.setTimeout(() => {
        const ac = new AbortController();
        inflight.current = ac;
        const { home, canvasesOn } = optsRef.current;
        launcherRows(text, home, canvasesOn, ac.signal)
          .then((incoming) => {
            if (ac.signal.aborted || typedRef.current !== text || !editingRef.current) return;
            // Not in the list yet: rows 2..n re-rank by relevance; in it
            // (an arrow pressed, the pointer over it): append-only.
            window.clearTimeout(staleTimer.current);
            const st = stRef.current;
            const inList = st.selKey !== null || st.temp !== null || hovering.current;
            const current = dropStale(rowsRef.current, text, st.selKey);
            merged(mergeLanded(current, incoming, text, { inlined: st.fill !== null, inList, keepKey: st.selKey }));
          })
          // Failed (not overtaken by a newer ask): nothing more is coming.
          .catch(() => {
            if (!ac.signal.aborted) shedStale(text);
          });
      }, FILES_DEBOUNCE_MS);
    };

    // THE LIST FOR `text`, ranked now from what is in memory. A key always
    // brings the list back.
    const rank = (text: string, inline: boolean, accepted = false) => {
      typedRef.current = text;
      held.current = false;
      const { home, canvasesOn, blank } = optsRef.current;
      if (!text.trim()) {
        stopFiles();
        if (blank) return zeroList();
        rowsRef.current = [];
        setRows([]);
        dispatch({ type: "type", text, fill: null, open: false });
        return;
      }
      const r = rankLocal(text, omniSources(home, canvasesOn), Date.now() / 1000, { inline, accepted });
      // The rows on screen are held while this text's answer is on its way
      // (row 1 is the new text's at once): the list never shrinks per key.
      const next = carryOver(rowsRef.current, r.rows, text);
      rowsRef.current = next;
      setRows(next);
      dispatch({ type: "type", text, fill: r.fill, open: true });
      askFiles(text);
    };

    const close = () => dispatch({ type: "close" });

    function discard() {
      if (!kept.current) return;
      kept.current = false;
      stopFiles();
      setEditing(false);
      editingRef.current = false;
      close();
    }

    const begin = (text: string) => {
      setEditing(true);
      editingRef.current = true;
      held.current = false;
      began.current = text;
      kept.current = false;
      const { home, canvasesOn, blank } = optsRef.current;
      refreshOmniData(home, canvasesOn);
      // Now, not at the next render: a wake right after reads it.
      typedRef.current = text;
      // A page's address on focus lists nothing until the reader edits it;
      // a blank tab's empty field lists its zero-text rows.
      if (!text && blank) return zeroList();
      rowsRef.current = [];
      setRows([]);
      dispatch({ type: "type", text, fill: null, open: false });
    };

    handlers.current = {
      focus: (text) => {
        if (!optsRef.current.enabled) return;
        // Back to text it kept: that text, the list down until a key.
        if (kept.current && editingRef.current) {
          kept.current = false;
          held.current = true;
          refreshOmniData(optsRef.current.home, optsRef.current.canvasesOn);
          return;
        }
        begin(text);
      },
      wake: (text) => {
        if (!optsRef.current.enabled) return;
        if (!editingRef.current) return begin(text);
        kept.current = false;
        // ⌘L on a blank tab's empty field: its list; with text, the list goes.
        // (The text as last set, not as last rendered: a focus just before
        // may not have rendered yet.)
        if (!typedRef.current.trim() && optsRef.current.blank) {
          held.current = false;
          refreshOmniData(optsRef.current.home, optsRef.current.canvasesOn);
          return zeroList();
        }
        held.current = true;
        close();
      },
      change: (e) => {
        const input = e.currentTarget;
        const text = input.value;
        const ne = e.nativeEvent as InputEvent;
        rank(text, inlineAllowed({ inputType: ne.inputType, isComposing: ne.isComposing }, input.selectionStart, text.length));
      },
      blur: () => {
        stopFiles();
        const typed = stRef.current.typed;
        // Typed and not sent: it stays, without its fill or a row's text.
        if (editingRef.current && typed.trim() && typed !== began.current) {
          kept.current = true;
          held.current = true;
          dispatch({ type: "blur" });
          return;
        }
        kept.current = false;
        setEditing(false);
        editingRef.current = false;
        close();
      },
      discard,
      sent: () => {
        if (kept.current) return discard();
        began.current = stRef.current.typed;
      },
      key: (e) => {
        if (!optsRef.current.enabled) return false;
        const s = stRef.current;
        const list = rowsRef.current;
        const up = s.open && list.length > 0;
        const plain = !e.altKey && !e.ctrlKey && !e.metaKey;
        if ((e.key === "ArrowDown" || e.key === "ArrowUp") && up && plain && !e.shiftKey) {
          e.preventDefault();
          dispatch({ type: "arrow", dir: e.key === "ArrowDown" ? 1 : -1, rows: list });
          return true;
        }
        // Tab (or → at the end) takes the inline fill; with none, Tab walks.
        const fillShown = s.fill !== null && s.temp === null && s.fill.length > s.typed.length;
        const atEnd = (e.currentTarget.selectionEnd ?? 0) >= e.currentTarget.value.length;
        if (((e.key === "Tab" && !e.shiftKey) || (e.key === "ArrowRight" && !e.shiftKey && atEnd)) && plain && up && fillShown) {
          e.preventDefault();
          caretEnd.current = true;
          // Its row stays row 1, nothing more fills in.
          rank(s.fill!, false, true);
          return true;
        }
        if (e.key === "Tab" && plain && up) {
          e.preventDefault();
          dispatch({ type: "arrow", dir: e.shiftKey ? -1 : 1, rows: list });
          return true;
        }
        if (e.key === "Enter" && up && !e.altKey && !e.shiftKey) {
          e.preventDefault();
          const row = s.sel >= 0 ? list[s.sel] : undefined;
          if (row) pick(row, isMod(e));
          return true;
        }
        // Esc: a row's text the arrows put in the field goes first (the
        // list stays), then the list; the rest of the ladder is the page's.
        if (e.key === "Escape" && (s.open || s.temp !== null)) {
          e.preventDefault();
          if (s.temp === null) held.current = true;
          dispatch({ type: "escape" });
          return true;
        }
        // Shift+Delete forgets the history row the keys are on; the list
        // stays up, the selection on the same place.
        if (e.key === "Delete" && e.shiftKey && up && s.sel >= 0 && list[s.sel]?.canForget) {
          e.preventDefault();
          const gone = list[s.sel];
          forgetVisit(gone.href);
          const next = list.filter((r) => r !== gone);
          rowsRef.current = next;
          // Row 1 forgotten: row 1 is ranked again (what Enter does now), with
          // no fill, as after a deletion — never the next row moved up (D1740).
          if (s.sel === 0 && s.typed.trim()) {
            rank(s.typed, false);
            return true;
          }
          setRows(next);
          dispatch({ type: "removed", rows: next });
          return true;
        }
        return false;
      },
      close,
      restore: (text) => {
        stopFiles();
        typedRef.current = text;
        began.current = text;
        kept.current = false;
        held.current = true;
        rowsRef.current = [];
        setRows([]);
        dispatch({ type: "type", text, fill: null, open: false });
      },
    };

    // A picked row: learned for what the reader TYPED (not the filled or
    // arrowed text), then handed to the page.
    function pick(row: OmniRow, newTab: boolean) {
      const s = stRef.current;
      if (learnableText(s.typed)) {
        // A "Switch to tab" row teaches the item that tab shows.
        const { home, canvasesOn } = optsRef.current;
        const target = learnTarget(row, omniSources(home, canvasesOn));
        if (target) learnShortcut({ text: s.typed, ...target });
      }
      stopFiles();
      close();
      // Picked is sent: the field's text is spent.
      began.current = s.typed;
      optsRef.current.onPick(row, { newTab, typed: row.kind === "go" || row.kind === "url" });
    }
    pickRef.current = pick;

    // What the list ranks on arrived (a read after a focus): the empty
    // field's rows again (stably); a typed list's new rows join below —
    // never while the reader is on a row with the arrows.
    dataArrived.current = () => {
      if (!editingRef.current) return;
      const s = stRef.current;
      const { home, canvasesOn, blank } = optsRef.current;
      const src = omniSources(home, canvasesOn);
      const now = Date.now() / 1000;
      if (!typedRef.current.trim()) {
        if (!blank) return;
        const zero = zeroRows(src, now, omniRecents(canvasesOn));
        const next = mergeAsync(s.open ? rowsRef.current : [], zero, { inlined: true });
        if (s.open) return merged(next);
        if (held.current || !next.length) return;
        rowsRef.current = next;
        setRows(next);
        dispatch({ type: "type", text: "", fill: null, open: true, zero: true });
        return;
      }
      if (!s.open || s.temp !== null) return;
      const fresh = rankLocal(typedRef.current, src, now, { inline: false }).rows.filter((r) => r.kind !== "search" && r.kind !== "go");
      merged(mergeAsync(rowsRef.current, fresh, { inlined: true }));
    };
    reopen.current = () => {
      // The window has the keyboard again with the field still focused: a
      // blank tab's empty field lists its rows once more.
      const input = optsRef.current.inputRef.current;
      if (!editingRef.current || !input || document.activeElement !== input) return;
      if (optsRef.current.blank && !typedRef.current.trim()) {
        held.current = false;
        zeroList();
      }
    };
    stop.current = stopFiles;
  }

  // INLINE FILL, selected after the caret (or the caret at the end of an
  // accepted one) once React has written the text — after EVERY edit, so
  // typing back over the selected rest selects it again.
  useLayoutEffect(() => {
    const input = opts.inputRef.current;
    if (!editing || !input || document.activeElement !== input) return;
    if (caretEnd.current) {
      caretEnd.current = false;
      const n = input.value.length;
      input.setSelectionRange(n, n);
      return;
    }
    if (st.temp === null && st.fill !== null && st.fill.length > st.typed.length && input.value === st.fill) {
      input.setSelectionRange(st.typed.length, st.fill.length);
    }
  }, [editing, st.edits, st.fill, st.typed, st.temp, opts.inputRef]);

  // Everything below only with the host's browser api: without it nothing
  // is read and nothing listens.
  useEffect(() => {
    if (!opts.enabled) return;
    return onOmniData(() => dataArrived.current());
  }, [opts.enabled]);

  // The list goes when the keyboard leaves the window (a press on the web
  // page hands it to the native view, which may say so only by a window
  // blur) or the tab is hidden; it is held down until a key or a focus.
  useEffect(() => {
    if (!opts.enabled) return;
    const onBlur = () => {
      held.current = true;
      dispatch({ type: "close" });
    };
    const onFocus = () => reopen.current();
    const onVisibility = () => {
      if (isTabHidden()) onBlur();
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    window.addEventListener(TAB_VISIBILITY_EVENT, onVisibility);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(TAB_VISIBILITY_EVENT, onVisibility);
      stop.current();
    };
  }, [opts.enabled]);

  // WHERE IT STANDS: its left edge on the field's, its top 4px under the bar —
  // never over the bar. Measured when it opens and on a resize.
  const up = opts.enabled && editing && st.open && rows.length > 0;
  useLayoutEffect(() => {
    if (!up) return;
    const measure = () => {
      const input = opts.inputRef.current;
      if (!input) return;
      const field = input.getBoundingClientRect();
      const bar = input.closest("#breadcrumb")?.getBoundingClientRect() ?? field;
      setPos((was) => {
        // A squeezed field (the side panel open) keeps readable rows: at least
        // MIN_WIDTH, moved left only as far as the page's edge asks.
        const room = document.documentElement.clientWidth - 2 * GAP;
        const width = Math.max(field.width, Math.min(MIN_WIDTH, room));
        const next = { left: Math.max(GAP, Math.min(field.left, GAP + room - width)), top: bar.bottom + GAP, width };
        return was && was.left === next.left && was.top === next.top && was.width === next.width ? was : next;
      });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [up, opts.inputRef]);

  const tokens = matchTokens(st.typed);

  // ⌘K's own row (launcher-view `paletteRow`), item for item: the icon tile,
  // the name and the dim subtitle with the typed words marked, the type at
  // the right end. Its classes and its `--lv-*` colours (`.lv-app-tokens`,
  // inapp-search.css) are ⌘K's; nothing here restyles ⌘K.
  const list =
    up && pos
      ? createPortal(
          <div
            className="ws-newmenu browser-omnibox lv-palette lv-app-tokens"
            style={{ left: pos.left, top: pos.top, width: pos.width }}
            // The field keeps the keyboard: a press here must not blur it
            // (its blur would close the list before the click lands).
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => {
              hovering.current = true;
            }}
            onMouseLeave={() => {
              hovering.current = false;
            }}
          >
            <ul id={LIST_ID} role="listbox" aria-label="Suggestions" className="lv-list">
              {rows.map((r, i) => (
                <li
                  key={r.key}
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === st.sel}
                  data-kind={r.kind}
                  className={"lv-row" + (r.kind === "file" || r.kind === "folder" ? " lv-file" : "") + (i === st.sel ? " lv-sel" : "")}
                  onClick={(e) => pickRef.current(r, isMod(e))}
                >
                  <RowIconTile row={r} />
                  <div className="lv-name">
                    {r.kind === "search" ? (
                      <>
                        Search Google for “<Marked text={r.name} tokens={[]} />”
                      </>
                    ) : (
                      <Marked text={r.name} tokens={tokens} />
                    )}
                  </div>
                  <div className="lv-sub">
                    {r.kind === "file" || r.kind === "folder" ? (
                      r.sub.split("/").map((seg, k) => (
                        <span key={k}>
                          {k > 0 && <span className="lv-sep">/</span>}
                          <Marked text={seg} tokens={tokens} />
                        </span>
                      ))
                    ) : (
                      <Marked text={r.sub} tokens={tokens} />
                    )}
                  </div>
                  {r.kind === "tab" ? (
                    <div className="lv-meta" data-switch-tab="">
                      Switch to tab
                    </div>
                  ) : (
                    typeWord(r) && <div className="lv-meta">{typeWord(r)}</div>
                  )}
                </li>
              ))}
            </ul>
          </div>,
          document.body,
        )
      : null;

  const h = handlers.current;
  return {
    editing,
    value: shownText(st),
    ...h,
    aria: opts.enabled
      ? {
          role: "combobox",
          "aria-expanded": up,
          "aria-controls": LIST_ID,
          "aria-autocomplete": "both",
          "aria-activedescendant": up && st.sel >= 0 ? optionId(st.sel) : undefined,
        }
      : {},
    list,
  };
}

/** The type a row is, at its right end: ⌘K's words (launcher-lib
 *  `typeLabel`) and "Site" for a web page; none for the typed address or the
 *  search. */
function typeWord(r: OmniRow): string {
  if (r.kind === "url") return "Site";
  if (r.kind === "go" || r.kind === "search" || r.kind === "tab") return "";
  return typeLabel({ kind: r.kind, path: r.path ?? "" });
}

/** Text with the typed words as ⌘K marks them (`lv-hl`): text nodes only,
 *  never a page's title as markup. */
function Marked({ text, tokens }: { text: string; tokens: readonly string[] }) {
  return (
    <>
      {highlightParts(text, tokens).map((p, i) =>
        p.hit ? (
          <mark key={i} className="lv-hl">
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

/** ⌘K's letter tile for an app with no icon of its own. */
function Monogram({ name }: { name: string }) {
  return (
    <div className="lv-mono" style={{ background: `hsl(${monogramHue(name)} 45% 48%)` }}>
      {monogramLetter(name)}
    </div>
  );
}

/** An app's own icon; ⌘K's letter tile if it will not load. */
function AppImage({ src, name }: { src: string; name: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) return <Monogram name={name} />;
  return <img alt="" src={src} draggable={false} onError={() => setBroken(true)} />;
}

const LINE_ICON = { size: 16, strokeWidth: 1.6, "aria-hidden": true } as const;

/** A row's icon in ⌘K's tile (launcher-view `iconFor`, palette mode): an
 *  app's image or letter tile, a canvas's initials tile, a file's or folder's
 *  line glyph by kind; a site's globe and the search's glass in the same box;
 *  an open tab as the strip draws it. Never a favicon fetched here. */
function RowIconTile({ row }: { row: OmniRow }) {
  const icon = row.icon;
  let body: ReactNode;
  if ("glyph" in icon) {
    body = <div className="lv-glyph">{icon.glyph === "web" ? <Globe {...LINE_ICON} /> : <Search {...LINE_ICON} />}</div>;
  } else if (row.kind === "tab") {
    body = (
      <div className="lv-glyph">
        <TabIcon tab={{ kind: icon.page as TabKind, icon: icon.src, canvas: icon.canvas ?? null, home: !!icon.home }} />
      </div>
    );
  } else if (row.kind === "canvas") {
    const t = canvasTile({ kind: "canvas", name: icon.canvas || row.name, path: row.path ?? "" });
    body = t ? (
      <div className="lv-canvas-tile" style={{ ["--lv-tint" as string]: `var(--lv-tint-${t.tint})` }}>
        {t.initials}
      </div>
    ) : null;
  } else if (row.kind === "file" || row.kind === "folder") {
    const kind = fileGlyphKind(row.name || row.path || "", row.kind === "folder");
    // A constant drawing of launcher-lib's (GLYPH_SVG), never row data.
    body = <div className={"lv-glyph lv-glyph-" + kind} dangerouslySetInnerHTML={{ __html: GLYPH_SVG[kind] }} />;
  } else if (icon.src) {
    body = <AppImage key={icon.src} src={icon.src} name={row.alt || row.name} />;
  } else {
    // ⌘K draws the tile from the row's raw name (`row.name`, an app's
    // folder), not its title: the same letter and hue here.
    body = <Monogram name={row.alt || row.name} />;
  }
  return (
    <div className="lv-icon" aria-hidden="true">
      {body}
    </div>
  );
}
