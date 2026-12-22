// THE LAUNCHER'S VIEW — one implementation for its two hosts (SPEC §57): the native ⌥Space panel's page
// (launcher.ts, hosted in a WKWebView by launcher_panel.py) and the app window's in-app search
// (shell/search/InAppSearch.tsx). It builds the panel (the field, the list with its Bots / Tasks / Files / S3 heads, the rows, the
// empty state, the foot), asks GET /api/launcher (newest query wins), draws the replies, and owns selection, the
// pointer and the keys: ↑/↓, ↩, Esc (clears a query, then closes), ⌥1…9 (the Nth row) and ⌥0 (Home) — Alt off a
// Mac, the view's own keys, never system-wide — Tab held in the field. A host only says what a pick, Home and a close DO, fills the foot's shortcut
// slot, and reports sizes or draws a scrim around it. Its pure parts are launcher-lib; its look is
// styles/launcher-view.css, its colours each host's `--lv-*` variables.
//
// THREE RULES BOTH HOSTS GET:
//   - A row opens only while it was answered for the text in the field: typed ahead of its reply, ↩, a digit or a
//     click would open the OLD query's row, so they do nothing until the reply lands (+0, Home, always opens); a ↩
//     typed ahead is queued and fires when the reply for the field's text lands (any typing cancels it).
//   - The last empty-query list is kept (per document): an opening shows it at once — the field's own requests can
//     wait behind a window's other connections — and the fresh reply replaces it. No empty-state copy is drawn
//     before a reply has said there is nothing.
//   - The field is a combobox over the list (`aria-controls`, `aria-activedescendant` on the selected option).
//
// TYPE FILTERS (both hosts): `:file ` typed first, a chip (the ⌥Space window only), or Tab in the `:` menu narrows the
// search to one type (`type=` on the request); Backspace on the empty field (a held key stops at the token) or a
// click on the token takes it off. Cmd+K draws no chip row: the token in the field shows the filter, `:` lists them.
// PALETTE MODE (`host.palette`, Cmd+K only): single-line rows with the match marked,
// the recents under their heads when empty, the server's one mixed list when typed, no ⌥digits.
import { faceSvg } from "../dock/lib";
import { BOT_DOT_WORDS, botDot } from "../platform/lib/bot-status";
import {
  canvasTile,
  emptyCopy,
  filterChoices,
  fileGlyphKind,
  filterLabel,
  FILTERS,
  formatAge,
  formatSize,
  GLYPH_SVG,
  highlightParts,
  homeIconScale,
  listIsEmpty,
  matchTokens,
  monogramHue,
  monogramLetter,
  orderRows,
  paletteRows,
  webUrlRow,
  parseFilter,
  rowGlyph,
  rowHint,
  rowModifierSymbol,
  rowModsHeld,
  rowSection,
  rowSubtitle,
  SECTION_TITLE,
  typeLabel,
  type FilterType,
  type LauncherReply,
  type LauncherRow,
} from "./launcher-lib";

const ROW_MODS = ["alt"];

export interface LauncherViewHost {
  /** A row was picked: an app, a bot, a task, a file, a canvas, an S3 row — or a bottom row (`home: true`, kind "home" or
   *  "bots"; `+0` hands the Home row, the reply's or a stand-in). */
  onPick(row: LauncherRow): void;
  /** Esc on an empty field. */
  onClose(): void;
  /** After every draw (the native page reports its height to the panel). */
  onRender?(): void;
  /** The artwork the bottom rows wear (an entry's asset URLs: the view imports no images). */
  images: { home: string; bots: string };
  /** The foot's right end: the native page's click-to-record button, the app's shortcut label. Gets `lv-shortcut`. */
  shortcut: HTMLElement;
  /** Where the keys and the pointer are heard: the whole page (native) or the panel (the app's modal). */
  keyTarget?: Document | HTMLElement;
  /** Is this a Mac (row-modifier symbols vs words; ⌘ reads as Ctrl off one)? */
  mac: boolean;
  /** The home folder, for a subtitle's `~` (none: the known home spellings). */
  home?: string | null;
  /** Whether the Bots row is offered (none: always). */
  showBots?: () => boolean;
  /** Palette mode (the app's Cmd+K only): the compact look, recents sections when empty, one mixed ranked list when
   *  typed, match highlight, no ⌥digit keys. The native page leaves it off and keeps its two-line rows. */
  palette?: boolean;
  /** Whether the Canvases and S3 type chips are offered (none: always; the native page cannot read the flag). */
  showCanvases?: () => boolean;
  /** The fetch (a test seam). */
  fetch?: typeof fetch;
}

export interface LauncherView {
  readonly panel: HTMLElement;
  readonly input: HTMLInputElement;
  /** An opening: the field emptied and focused, the kept list shown, the recents asked for. */
  shown(): void;
  /** The panel went away: a ↩ typed ahead of its reply must not open anything when the reply lands. */
  cancelQueued(): void;
  /** Draw again (the Bots gate changed). */
  refresh(): void;
  focus(): void;
  destroy(): void;
}

const HOME_ROW: LauncherRow = { home: true, kind: "home", path: "", url: "/" };

type Got = {
  rows: LauncherRow[];
  filesReason: string;
  /** The palette's section heads, by the index of the first row under each. */
  sections: Map<number, string>;
  filesTotal: number;
  filesMore: boolean;
};

// The last empty-query reply, per document and per look (the palette's recents are not the native list).
const lastEmpty: { palette: Got | null; plain: Got | null } = { palette: null, plain: null };
const keptFor = (palette: boolean) => (palette ? lastEmpty.palette : lastEmpty.plain);

function fetchRows(text: string, filter: FilterType | null, palette: boolean, f: typeof fetch = fetch): Promise<Got | null> {
  const url = "/api/launcher?q=" + encodeURIComponent(text) + (filter ? "&type=" + filter : "") + (palette ? "&view=palette" : "");
  return f(url, { cache: "no-store" }).then(async (r) => {
    if (!r.ok) return null;
    const data = (await r.json()) as LauncherReply;
    const filesReason = String(data.files_reason || "");
    const o = palette || filter ? paletteRows(data, text, filter) : { rows: orderRows(data, text).rows, sections: new Map<number, string>() };
    // A URL in the field opens a browser tab (cmd+K): offer it as the first row.
    // Prepending shifts every section head down one.
    const urlRow = filter ? null : webUrlRow(text);
    const rows = urlRow ? [urlRow, ...o.rows] : o.rows;
    const sections = urlRow ? new Map([...o.sections].map(([i, s]) => [i + 1, s] as const)) : o.sections;
    const got: Got = {
      rows,
      filesReason,
      sections,
      filesTotal: Number(data.files_total) || 0,
      filesMore: !!data.files_more,
    };
    if (!text.trim() && !filter) lastEmpty[palette ? "palette" : "plain"] = got;
    return got;
  });
}

/** Read the empty-query list ahead of the first opening (the app reads it once its window has drawn). */
export function prefetchLauncherRows(f?: typeof fetch, palette = false): void {
  if (!keptFor(palette)) fetchRows("", null, palette, f).catch(() => undefined);
}

/** Tests only. */
export function resetLauncherViewForTests(): void {
  lastEmpty.palette = null;
  lastEmpty.plain = null;
}

let mounts = 0;

const MARK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
  + '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/></svg>';

export function mountLauncherView(root: HTMLElement, host: LauncherViewHost): LauncherView {
  const doc = root.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string): HTMLElementTagNameMap[K] => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    return n;
  };
  const listId = "lv" + ++mounts + "-list";
  const optId = (i: number) => listId + "-opt-" + i;

  // PALETTE MODE is the Cmd+K look (D1653).
  const palette = !!host.palette;
  const offersCanvases = () => (host.showCanvases ? host.showCanvases() : true);
  // The type filters this host offers: every one (Tasks too, in Cmd+K as in the native page, D1664); Canvases off hides canvas and S3.
  // Pages is Cmd+K's filter (D1666): the native panel offers no `page` filter.
  const offers = (f: FilterType) => (f === "page" ? palette : f === "canvas" || f === "s3" ? offersCanvases() : true);
  const panel = el("div", "lv-panel" + (palette ? " lv-palette" : ""));
  const field = el("div", "lv-field");
  const q = el("input", "lv-q");
  q.type = "text";
  q.autocomplete = "off";
  q.setAttribute("autocorrect", "off");
  q.setAttribute("autocapitalize", "off");
  q.spellcheck = false;
  q.setAttribute("role", "combobox");
  q.setAttribute("aria-controls", listId);
  q.setAttribute("aria-autocomplete", "list");
  q.setAttribute("aria-expanded", "false");
  const mark = el("div", "lv-mark");
  mark.setAttribute("aria-hidden", "true");
  mark.innerHTML = MARK_SVG;
  // The filter in force, shown inside the field so it stays in view after `:file ` is consumed; a click takes it off.
  const token = el("button", "lv-token");
  token.type = "button";
  token.tabIndex = -1;
  token.setAttribute("tabindex", "-1");
  token.hidden = true;
  token.addEventListener("click", () => {
    setFilter(null);
    q.focus();
  });
  field.append(token, q, mark);
  const filters = el("div", "lv-filters");
  filters.setAttribute("role", "group");
  filters.setAttribute("aria-label", "Filter by type");
  const chips = new Map<FilterType | "all", HTMLElement>();
  for (const c of [{ type: "all" as const, label: "All" }, ...FILTERS.filter((f) => f.type !== "page")]) {
    const b = el("button", "lv-chip");
    b.type = "button";
    b.tabIndex = -1;
    b.setAttribute("tabindex", "-1");
    b.setAttribute("aria-pressed", "false");
    b.textContent = c.label;
    b.addEventListener("click", () => {
      setFilter(c.type === "all" || state.filter === c.type ? null : c.type);
      q.focus();
    });
    chips.set(c.type, b);
    filters.appendChild(b);
  }
  const empty = el("div", "lv-empty");
  const list = el("ul", "lv-list");
  list.id = listId;
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Results");
  const foot = el("div", "lv-foot");
  const keys = el("div", "lv-keys");
  const count = el("span", "lv-count");
  host.shortcut.classList.add("lv-shortcut");
  foot.append(keys, count, host.shortcut);
  panel.append(...(palette ? [field] : [field, filters]), empty, list, foot); // Cmd+K: the token in the field is the filter's display
  root.appendChild(panel);

  const state = {
    rows: [] as LauncherRow[], // the reply, as ordered
    shown: [] as LauncherRow[], // what is drawn (the Bots gate applied)
    els: [] as HTMLElement[],
    sel: 0,
    seq: 0,
    filesReason: "",
    answered: false, // has a reply landed for this opening's list (the kept one counts)?
    rowsFor: null as string | null, // the text the rows were answered for …
    rowsFilter: null as FilterType | null, // … and the filter
    filter: null as FilterType | null, // the type filter in force (`:file `, the menu or a chip)
    stash: null as string | null, // the field's text while the footer's ":" hint has the filter menu open
    queuedEnter: false, // a ↩ typed ahead of its reply: fired when the reply for the field's text lands
    pending: null as FilterType | null, // a filter word still being typed (`:fi`): the one choice left in the menu
    choices: null as FilterType[] | null, // the filter menu (the field is `:` + a word, no space), else null
    sections: new Map<number, string>(), // the palette's heads, by first-row index
    filesTotal: 0,
    filesMore: false,
    live: true,
  };
  const current = () => state.rowsFor === q.value && state.rowsFilter === state.filter;

  function drawChrome() {
    const f = state.filter;
    for (const [type, b] of chips) {
      b.setAttribute("aria-pressed", String(type === "all" ? !f : type === f));
      b.classList.toggle("lv-pending", type !== "all" && type === state.pending && type !== f);
      b.hidden = type !== "all" && !offers(type);
    }
    token.hidden = !f;
    token.textContent = f ? filterLabel(f) : "";
    if (f) token.setAttribute("aria-label", `${filterLabel(f)} filter, click to clear`);
    else token.removeAttribute("aria-label");
    if (f) {
      q.placeholder = `Search ${filterLabel(f).toLowerCase()}…`;
      q.setAttribute("aria-label", `Search ${filterLabel(f).toLowerCase()}`);
    } else if (palette) {
      q.placeholder = "Search canvases, files, apps…";
      q.setAttribute("aria-label", "Search canvases, files, apps");
    } else {
      q.placeholder = "Search apps, tasks, bots and files…";
      q.setAttribute("aria-label", "Search apps, tasks, bots and files");
    }
    const hints = ["<span><kbd>↑↓</kbd>select</span>", state.choices ? "<span><kbd>⇥</kbd>apply filter</span>" : "<span><kbd>↩</kbd>open</span>"];
    if (f) hints.push("<span><kbd>⌫</kbd>clear filter</span>");
    else if (palette) hints.push('<button type="button" class="lv-hint-btn" tabindex="-1"><kbd>:</kbd>filter by type</button>');
    keys.innerHTML = hints.join("");
    const shown = state.shown.length;
    count.textContent = palette && f === "file" && state.filesTotal > shown && shown
      ? `Top ${shown} of ${state.filesMore ? state.filesTotal + "+" : state.filesTotal}`
      : "";
  }
  // The in-panel row keys: ⌥ (Alt off a Mac), fixed — the page's own keys, not a system-wide binding.
  const ROW_SYM = rowModifierSymbol(ROW_MODS, undefined, host.mac);
  const hintText = (i: number) => (i === state.sel ? "↩" : rowHint(state.shown, i, q.value, ROW_SYM));
  const hintOf = (li: HTMLElement) => li.querySelector(".lv-hint") as HTMLElement;

  function monogram(name: string) {
    const d = el("div", "lv-mono");
    d.style.background = `hsl(${monogramHue(name)} 45% 48%)`;
    d.textContent = monogramLetter(name);
    return d;
  }

  function iconFor(row: LauncherRow): HTMLElement {
    const icon = el("div", "lv-icon");
    if (row.home) {
      icon.classList.add("lv-home");
      icon.style.setProperty("--home-scale", homeIconScale(row));
      const img = el("img");
      img.alt = "";
      img.draggable = false;
      img.src = row.kind === "bots" ? host.images.bots : host.images.home;
      icon.appendChild(img);
    } else if (row.kind === "bot") {
      icon.innerHTML = faceSvg({ id: row.id || row.path, name: row.name, face: row.face });
    } else if (canvasTile(row)) {
      const t = canvasTile(row)!;
      const d = el("div", "lv-canvas-tile");
      d.style.setProperty("--lv-tint", `var(--lv-tint-${t.tint})`);
      d.textContent = t.initials;
      icon.appendChild(d);
    } else if (palette && (row.kind === "file" || row.kind === "folder")) {
      const kind = fileGlyphKind(row.name || row.path, row.kind === "folder");
      const g = el("div", "lv-glyph lv-glyph-" + kind);
      g.innerHTML = GLYPH_SVG[kind];
      icon.appendChild(g);
    } else if (row.kind === "weburl") {
      const g = el("div", "lv-glyph");
      g.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 2.5 15 0 18M12 3c-2.5 2.5-2.5 15 0 18"/></svg>';
      icon.appendChild(g);
    } else if (rowGlyph(row)) {
      const g = el("div", "lv-glyph");
      g.innerHTML = rowGlyph(row)!;
      icon.appendChild(g);
    } else if (row.icon) {
      const img = el("img");
      img.alt = "";
      img.src = row.icon;
      img.onerror = () => {
        icon.textContent = "";
        icon.appendChild(monogram(row.name || "?"));
      };
      icon.appendChild(img);
    } else icon.appendChild(monogram(row.name || "?"));
    if (row.kind === "bot") {
      // A BOT WEARS THE ONE BOT DOT (D1639, D1691): blinking yellow while it works, red when it waits on you or
      // ended in an error or handed you its browser (`needs_you`) — never the apps' green "open" dot, which read an
      // errored bot as running. No unread here.
      const kind = botDot(row.status, false, row.needs_you === true);
      if (kind) {
        const dot = el("span", "bot-dot is-" + kind);
        dot.setAttribute("data-bot-dot", kind);
        dot.title = BOT_DOT_WORDS[kind];
        icon.appendChild(dot);
      }
    } else if (row.running) {
      const dot = el("span", "lv-dot");
      dot.title = "open";
      icon.appendChild(dot);
    }
    return icon;
  }

  // Text with the query's words picked out as <mark>: text nodes only, never row data as markup.
  function marked(into: HTMLElement, text: string, tokens: readonly string[]) {
    for (const part of highlightParts(text, tokens)) {
      if (part.hit) {
        const m = el("mark", "lv-hl");
        m.textContent = part.text;
        into.appendChild(m);
      } else into.appendChild(doc.createTextNode(part.text));
    }
  }

  // The palette's meta column: how long ago (nothing typed), the row's type (typed), a file's size (`:file`).
  function metaOf(row: LauncherRow, text: string): string {
    if (state.filter) return state.filter === "file" && row.kind !== "folder" ? formatSize(row.size) : "";
    if (!text) return row.kind === "canvas" ? row.env || "" : formatAge(row.opened_at, Date.now());
    return typeLabel(row);
  }

  function paletteRow(li: HTMLElement, row: LauncherRow, text: string) {
    const tokens = matchTokens(text);
    const name = el("div", "lv-name");
    marked(name, row.title || row.name || "", tokens);
    const sub = el("div", "lv-sub");
    const subText = rowSubtitle(row, host.home);
    if (row.kind === "file" || row.kind === "folder" || row.kind === "s3") {
      subText.split("/").forEach((seg, k) => {
        if (k) {
          const sep = el("span", "lv-sep");
          sep.textContent = "/";
          sub.appendChild(sep);
        }
        marked(sub, seg, tokens);
      });
    } else marked(sub, subText, tokens);
    const meta = el("div", "lv-meta");
    meta.textContent = metaOf(row, text);
    li.append(iconFor(row), name, sub, meta);
  }

  // The filter menu: one row per matching filter, drawn like the result rows.
  function renderChoices(choices: FilterType[]) {
    list.textContent = "";
    empty.textContent = "";
    state.shown = [];
    state.els = [];
    if (state.sel >= choices.length) state.sel = 0;
    choices.forEach((type, i) => {
      const li = el("li", "lv-row" + (i === state.sel ? " lv-sel" : ""));
      li.id = optId(i);
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(i === state.sel));
      li.dataset.i = String(i);
      const name = el("div", "lv-name");
      name.textContent = filterLabel(type);
      const sub = el("div", "lv-sub");
      sub.textContent = ":" + type;
      if (palette) {
        const meta = el("div", "lv-meta");
        meta.textContent = "Filter";
        li.append(name, sub, meta);
      } else {
        const textEl = el("div", "lv-text");
        textEl.append(name, sub);
        const hint = el("div", "lv-hint");
        hint.textContent = i === state.sel ? "↩" : "Filter";
        li.append(textEl, hint);
      }
      li.addEventListener("pointermove", () => select(i));
      li.addEventListener("click", () => {
        if (state.choices?.includes(type)) applyChoice(type);
      });
      list.appendChild(li);
      state.els.push(li);
    });
    q.setAttribute("aria-expanded", "true");
    q.setAttribute("aria-activedescendant", optId(state.sel));
    drawChrome();
    host.onRender?.();
  }

  function applyChoice(type: FilterType) {
    q.value = state.stash ?? "";
    state.stash = null;
    setFilter(type);
    q.focus();
  }

  function render() {
    if (state.choices) return renderChoices(state.choices);
    const offersBots = host.showBots ? host.showBots() : true;
    state.shown = offersBots || palette ? state.rows : state.rows.filter((r) => r.kind !== "bots");
    if (state.sel >= state.shown.length) state.sel = 0;
    list.textContent = "";
    empty.textContent = "";
    state.els = [];
    const rows = state.shown;
    const text = q.value.trim();
    if (state.answered && listIsEmpty(rows, text)) {
      const { line, tip } = emptyCopy(text, state.filesReason, { filter: state.filter, palette });
      empty.textContent = line;
      if (tip) {
        const span = el("span", "lv-tip");
        span.textContent = tip;
        empty.appendChild(span);
      }
    }
    let sect = "";
    rows.forEach((row, i) => {
      const kind = rowSection(row);
      const head = palette ? state.sections.get(i) : kind && kind !== sect ? SECTION_TITLE[kind] : "";
      if (head) {
        const h = el("li", "lv-sect");
        h.setAttribute("aria-hidden", "true");
        h.textContent = head;
        list.appendChild(h);
      }
      if (kind) sect = kind;
      const li = el(
        "li",
        "lv-row" + (i === state.sel ? " lv-sel" : "") + (kind === "files" || kind === "remote" || kind === "tasks" ? " lv-file" : "")
          + (row.kind === "bot" ? " lv-bot" : ""),
      );
      li.id = optId(i);
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(i === state.sel));
      li.dataset.i = String(i);
      if (palette) paletteRow(li, row, text);
      else {
        const textEl = el("div", "lv-text");
        const name = el("div", "lv-name");
        name.textContent = row.title || row.name || "";
        const sub = el("div", "lv-sub");
        sub.textContent = rowSubtitle(row, host.home);
        textEl.append(name, sub);
        const hint = el("div", "lv-hint");
        hint.textContent = hintText(i);
        li.append(iconFor(row), textEl, hint);
      }
      li.addEventListener("pointermove", () => select(i));
      li.addEventListener("click", () => {
        if (current()) pick(row);
      });
      list.appendChild(li);
      state.els.push(li);
    });
    q.setAttribute("aria-expanded", String(rows.length > 0));
    if (rows[state.sel]) q.setAttribute("aria-activedescendant", optId(state.sel));
    else q.removeAttribute("aria-activedescendant");
    drawChrome();
    host.onRender?.();
  }

  const listLen = () => (state.choices ? state.choices.length : state.shown.length);
  function select(i: number) {
    if (i === state.sel || i < 0 || i >= listLen()) return;
    const els = state.els;
    const was = els[state.sel];
    const prev = state.sel;
    state.sel = i;
    if (was) {
      was.classList.remove("lv-sel");
      was.setAttribute("aria-selected", "false");
      if (!palette) hintOf(was).textContent = state.choices ? "Filter" : hintText(prev);
    }
    els[i].classList.add("lv-sel");
    els[i].setAttribute("aria-selected", "true");
    if (!palette) hintOf(els[i]).textContent = "↩";
    q.setAttribute("aria-activedescendant", optId(i));
    // The list scrolls only where a host lets it (the app's short window): keep the row in view there.
    if (list.scrollHeight > list.clientHeight) els[i].scrollIntoView({ block: "nearest" });
  }

  function pick(row: LauncherRow | undefined) {
    state.stash = null;
    state.queuedEnter = false; // any pick settles the ↩: a late reply must not open a second one
    if (!row || (!row.home && !row.url && !row.path)) return;
    host.onPick(row);
  }

  function land(got: Got, text: string, filter: FilterType | null) {
    state.rows = got.rows;
    state.filesReason = got.filesReason;
    state.sections = got.sections;
    state.filesTotal = got.filesTotal;
    state.filesMore = got.filesMore;
    state.rowsFor = text;
    state.rowsFilter = filter;
    state.answered = true;
    state.sel = 0;
    render();
    if (state.queuedEnter) {
      state.queuedEnter = false;
      if (current()) pick(state.shown[state.sel]);
    }
  }

  // Newest query wins: a slow reply for an older query (or filter) is dropped.
  function query(text: string, filter: FilterType | null) {
    const mine = ++state.seq;
    fetchRows(text, filter, palette, host.fetch)
      .then((got) => {
        if (!got || !state.live || mine !== state.seq) return;
        land(got, text, filter);
      })
      .catch((e) => console.warn("launcher query failed", e));
  }

  // The field or the filter changed. Back to an empty field: the kept list at once (the fresh reply still replaces
  // it). A filter with nothing typed: the palette asks for that type's recents, the native panel nothing (a hint to type).
  function queryChanged() {
    const text = q.value;
    drawChrome(); // the chips and the placeholder follow at once; the rows follow the reply
    const f = state.filter;
    if (state.choices) { // the filter menu asks nothing; a reply for earlier text is dropped
      state.seq++;
      state.sel = 0;
      render();
      return;
    }
    if (f && !text.trim()) {
      // A chip with nothing typed asks the palette for that type's recents (the hint stays when it has none, and
      // always for S3, which has none); the native panel asks nothing.
      const empty: Got = { rows: [], filesReason: "", sections: new Map(), filesTotal: 0, filesMore: false };
      state.seq++;
      if (palette && f !== "s3") {
        // A query will be sent (recents; for Pages, every page): show the empty state WITHOUT marking it answered, so
        // an early ↩ queues for the reply instead of opening nothing. Pages is a blank (not "Type to search pages…").
        state.rows = [];
        state.sections = new Map();
        state.rowsFor = null;
        state.rowsFilter = null;
        state.answered = false;
        render();
        query(text, f);
        return;
      }
      land(empty, text, f);
      return;
    }
    const kept = keptFor(palette);
    if (text === "" && !f && kept) land(kept, "", null);
    query(text, f);
  }

  function setFilter(f: FilterType | null) {
    state.queuedEnter = false;
    state.filter = f;
    state.pending = null;
    state.choices = null;
    queryChanged();
  }

  // `:file ` typed at the start becomes the filter (and leaves the rest in the field).
  const onInput = () => {
    state.queuedEnter = false; // any typing cancels a queued ↩
    const hadChoices = !!state.choices;
    // A filter the host does not offer (Canvases off; Tasks in Cmd+K) stays plain text, and a prefix is
    // resolved among the offered ones only.
    const p = parseFilter(q.value, FILTERS.map((f) => f.type).filter(offers));
    if (p.filter) {
      state.filter = p.filter;
      q.value = p.rest;
    }
    state.choices = filterChoices(q.value, FILTERS.map((f) => f.type).filter(offers));
    state.pending = state.choices?.length === 1 ? state.choices[0] : null;
    if (!state.choices) state.stash = null; // an edit that left the menu forgets the text kept for it
    if (hadChoices && !state.choices) {
      // Left the filter menu: its rows must not stay clickable while the next reply is in flight.
      state.rows = [];
      state.sections = new Map();
      state.rowsFor = null;
      state.rowsFilter = null;
      state.answered = false;
      render();
    }
    queryChanged();
  };

  const onKey = (ev: Event) => {
    const e = ev as KeyboardEvent;
    const n = listLen();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (n) select(Math.min(state.sel + 1, n - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (n) select(Math.max(state.sel - 1, 0));
    } else if (e.key === "Enter") {
      if (e.isComposing) return;
      e.preventDefault();
      if (state.choices) {
        const c = state.choices[state.sel];
        if (c) applyChoice(c);
      } else if (current()) pick(state.shown[state.sel]);
      else state.queuedEnter = true; // typed ahead of the reply: opens its first row when it lands
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      state.queuedEnter = false;
      state.stash = null;
      if (q.value) {
        q.value = "";
        state.pending = null;
        state.choices = null;
        queryChanged();
      } else {
        state.queuedEnter = false;
        host.onClose();
      }
    } else if (e.key === "Backspace" && !q.value && state.filter && !e.isComposing && !e.repeat) {
      e.preventDefault();
      setFilter(null);
    } else if (!palette && rowModsHeld(e, ROW_MODS, host.mac) && e.code === "Digit0") {
      e.preventDefault();
      pick(state.shown.find((r) => r.home && r.kind === "home") ?? HOME_ROW);
    } else if (!palette && rowModsHeld(e, ROW_MODS, host.mac) && /^Digit[1-9]$/.test(e.code)) {
      // ⌥1 arrives as e.key "¡": match the physical key, not the character.
      e.preventDefault();
      if (current()) pick(state.shown[Number(e.code.slice(5)) - 1]);
    } else if (e.key === "Tab") {
      // Tab completes the filter being typed (`:f` → Files), like ↩ in the filter menu; otherwise it stays inert.
      e.preventDefault();
      if (state.choices && !e.isComposing && !e.shiftKey) {
        const c = state.choices[state.sel];
        if (c) applyChoice(c);
      }
    }
  };
  // Anything typed while a row has the pointer still lands in the field.
  const onPointer = (ev: Event) => {
    if (!(ev.target as Element | null)?.closest?.(".lv-shortcut")) setTimeout(() => q.focus(), 0);
  };
  // The footer's ":" hint: the discoverable way into the filter menu. The foot is re-rendered, so the click is
  // delegated; the field's text waits in `stash` and comes back when a filter is chosen.
  keys.addEventListener("click", (ev) => {
    if (!(ev.target as Element | null)?.closest?.(".lv-hint-btn")) return;
    state.stash = q.value;
    q.value = ":";
    q.focus();
    onInput();
  });
  const target = host.keyTarget ?? root;
  target.addEventListener("keydown", onKey);
  target.addEventListener("pointerdown", onPointer);
  q.addEventListener("input", onInput);
  drawChrome();

  return {
    panel,
    input: q,
    cancelQueued() {
      state.queuedEnter = false;
    },
    shown() {
      q.value = "";
      state.stash = null;
      state.queuedEnter = false;
      state.sel = 0;
      state.filter = null;
      state.pending = null;
      state.choices = null;
      state.seq++; // a reply for the previous opening's text is no answer now
      const kept = keptFor(palette);
      if (kept) {
        state.rows = kept.rows;
        state.filesReason = kept.filesReason;
        state.sections = kept.sections;
        state.filesTotal = 0;
        state.filesMore = false;
        state.rowsFor = "";
        state.rowsFilter = null;
        state.answered = true;
      } else {
        // Nothing to show yet: until the recents arrive, nothing to open and no empty-state copy.
        state.rows = [];
        state.sections = new Map();
        state.rowsFor = null;
        state.rowsFilter = null;
        state.answered = false;
      }
      render();
      query("", null);
      q.focus();
    },
    refresh() {
      if (state.choices) {
        state.choices = filterChoices(q.value, FILTERS.map((f) => f.type).filter(offers));
        state.pending = state.choices?.length === 1 ? state.choices[0] : null;
      }
      // The Canvases chips went away under a filter that needs them: drop the filter.
      if (state.filter && !offers(state.filter)) setFilter(null);
      else render();
    },
    focus() {
      q.focus();
    },
    destroy() {
      state.live = false;
      state.queuedEnter = false;
      target.removeEventListener("keydown", onKey);
      target.removeEventListener("pointerdown", onPointer);
      q.removeEventListener("input", onInput);
      panel.remove();
    },
  };
}
