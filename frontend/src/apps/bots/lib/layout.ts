// Column layout (OpenBot live.js "layout" + chat.js glideRows): panel widths and collapsed state are a per-machine
// preference in localStorage; classes on the page root (`.bots-page`, lib/root.ts — FusedBot put them on <body>, which
// here is the shell's) and the width variables on <main> (non-inheriting, bots.css) drive the grid in bots.css.
//   root.lcol / .rcol  the user collapsed the sidebar / hid the preview
//   body.lfit / .rfit  the window is too narrow, so it collapsed / hid itself (with hysteresis)
//   body.lanim / .lfast  the rail is mid-slide (rows morph and glide) / closing (quick slide)
//   root.dragging      a gutter drag is in progress
//   root.stage         the live view is open in the preview column (Stage: icon sidebar, chat rail --bots-chatw, the page takes the rest)
//   root.lstuck        the window is too narrow for the full sidebar even with the preview hidden: the expand toggle hides
//   root.sfull         Stage, but the window is too narrow for it: the live view falls back to a fixed overlay (CSS only)
// This module touches the DOM directly (main, .preview, #botlist, #lcol, #add, the root): it is the plumbing the
// React tree sits on, exactly as in OpenBot. The fit is measured on the page's own <main> (ResizeObserver), never
// window.innerWidth: the shell's sidebar takes width the page cannot use.
import { botsMounted, botsRoot } from "./root";
import { isLanHost } from "@platform/lib/host";
import { onDragLost } from "@platform/lib/dragEnd";

export const LAYOUT_KEY = "browser-bot.layout";
export interface Layout { lw: number; rw: number; cw: number; lcol: boolean; rcol: boolean }
export const LAYOUT_DEF: Layout = { lw: 280, rw: 400, cw: 340, lcol: false, rcol: false };
// Thread (middle column) floor and preview floor; keep in step with --mid / --rmin in the CSS.
export const MID_MIN = 450, R_MIN = 280;
// Stage: the chat rail's floor and the live page's floor; below 72 + 12 + C_MIN + STAGE_MIN the live view goes full-window (sfull).
export const C_MIN = 300, STAGE_MIN = 480;
// Stage: the live page keeps at least half of <main> (keep in step with the 50% in the Stage grid rule in bots.css). That floor is
// also the preview's ceiling: the right gutter drags one browser width (B, see startBrowserDrag) and the mode flips at it. Stage
// closes when the drag comes back STAGE_BAND px under the floor, not at it: the live view would otherwise mount and unmount on jitter.
export const STAGE_HALF = 0.5, STAGE_BAND = 8;
// Widths below snap collapse the panel; neither handle pushes the thread below MID_MIN, except the preview drag may collapse the sidebar to make room.
// The preview has no fixed ceiling: room (the thread floor) is the only one, and it must agree with the grid in bots.css — a lower cap in either
// place leaves the drag collapsing the sidebar for room the pane never takes.
// `c` is the chat rail in Stage (the right gutter resizes it there); it never collapses, and its only ceiling is the room the live page leaves (stageRoom).
export const LIM = { l: { min: 180, max: 560, snap: 130, shut: 72 }, r: { min: R_MIN, max: Infinity, snap: 150, shut: 0 }, c: { min: C_MIN, max: Infinity, snap: 0, shut: 0 } } as const;
export const FIT_HYST = 24;
export type Side = "l" | "r" | "c";

function loadLayout(): Layout {
  try { return { ...LAYOUT_DEF, ...JSON.parse(localStorage.getItem(LAYOUT_KEY) || "{}") }; } catch { return { ...LAYOUT_DEF }; }
}
let layout: Layout = typeof localStorage === "undefined" ? { ...LAYOUT_DEF } : loadLayout();
export const getLayout = (): Layout => layout;

// ------------------------------------------------------------------ pure ----
/** Narrow-window flag with hysteresis: on below 0 px to spare, off from FIT_HYST px, else unchanged. */
export const hyst = (was: boolean, spare: number): boolean => (spare < 0 ? true : spare >= FIT_HYST ? false : was);

/** fitPreview's arithmetic: first the sidebar collapses to icons (lfit), then the preview hides (rfit).
 *  sfull: too narrow for Stage (icon sidebar + chat rail floor + live page floor), so the live view goes full-window. */
export function fitFlags(w: number, l: Layout, was: { lfit: boolean; rfit: boolean; sfull?: boolean }): { lfit: boolean; rfit: boolean; sfull: boolean } {
  const need = 12 + MID_MIN + (l.rcol ? 0 : R_MIN);
  const lfit = !l.lcol && hyst(was.lfit, w - Math.min(l.lw, w * 0.4) - need);
  const sidebar = l.lcol || lfit ? 72 : Math.min(l.lw, w * 0.4);
  return { lfit, rfit: hyst(was.rfit, w - sidebar - 12 - MID_MIN - R_MIN), sfull: hyst(!!was.sfull, w - 72 - 12 - C_MIN - STAGE_MIN) };
}

/** Whether the full sidebar can show at all in a <main> of `w` px: with the preview hidden, the thread still keeps MID_MIN. Below this
 *  the expand toggle hides (root .lstuck): a click could only fold the sidebar straight back. */
export const sidebarFits = (w: number, l: Layout): boolean => w - Math.min(l.lw, w * 0.4) - 12 - MID_MIN >= 0;

/** Stage: the widest the chat rail may go for a <main> of `w` px — the live page keeps STAGE_MIN, and at least half of <main>. */
export const stageRoom = (w: number): number => Math.min(w - 72 - 12 - STAGE_MIN, w * (1 - STAGE_HALF) - 72 - 12);
/** Stage: the narrowest the live page goes (the rail at stageRoom): the browser width at which the preview becomes the live view. */
export const stageFloor = (w: number): number => w - 72 - 12 - stageRoom(w);

/** A gutter drag step: the new layout for a raw width (px) on `side`, given the room left for it. */
export function dragStep(l: Layout, side: Side, raw: number, room: number): Layout {
  if (side === "c") return { ...l, cw: Math.max(LIM.c.min, Math.min(LIM.c.max, raw, room)) };
  const L = LIM[side], key = side === "l" ? "lw" : "rw", col = side === "l" ? "lcol" : "rcol";
  const next = { ...l, [col]: raw < L.snap };
  if (!next[col]) next[key] = Math.max(L.min, Math.min(L.max, raw, room));
  return next;
}

// ------------------------------------------------------------------ DOM ----
const body = botsRoot;
const mainEl = () => body().querySelector(":scope > main") as HTMLElement | null;
const previewEl = () => mainEl()?.querySelector(".preview") as HTMLElement | null;
const listEl = () => body().querySelector("#botlist");
// Header buttons (collapse toggle, +) change slot when the header restacks; FLIP them so they glide instead of hopping.
const railBtns = (): HTMLElement[] => ["#lcol", "#add"].map((id) => body().querySelector<HTMLElement>(id)).filter((x): x is HTMLElement => !!x);

/** Toggle a root class (the side app uses hasapp / sideapp the same way). */
export const bodyClass = (name: string, on: boolean): void => { body().classList.toggle(name, on); };
const staged = (): boolean => body().classList.contains("stage");
export const railShut = (): boolean => body().classList.contains("lcol") || body().classList.contains("lfit") || staged();
export const previewShown = (): boolean => staged() || (!body().classList.contains("rcol") && !body().classList.contains("rfit"));
// In Stage the right gutter sits between the chat rail and the live page: it resizes the rail (`c`), not the preview.
const effSide = (side: Side): Side => (side === "r" && staged() ? "c" : side);

/** Each `.bot` row's offsetTop by data-id (the "before" of a FLIP). */
export function rowOffsets(list: Element | null): Record<string, number> {
  const out: Record<string, number> = {};
  list?.querySelectorAll<HTMLElement>(".bot").forEach((el) => { if (el.dataset.id) out[el.dataset.id] = el.offsetTop; });
  return out;
}

// Rows that changed slot start at their old offset and glide to the new one (FLIP); new rows fade in (.enter).
const glideTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
export function glideRows(list: Element | null, before: Record<string, number>): void {
  if (!list) return;
  const moved: HTMLElement[] = [];
  list.querySelectorAll<HTMLElement>(".bot").forEach((el) => {
    const was = before[el.dataset.id || ""];
    if (was === undefined) { el.classList.add("enter"); return; }
    const d = was - el.offsetTop;
    // A row still carrying .glide from an earlier move would transition *to* the start offset and cancel itself out: snap there with transitions off.
    if (d) { el.classList.remove("glide"); el.style.transition = "none"; el.style.transform = `translateY(${d}px)`; moved.push(el); }
  });
  if (!moved.length) return;
  void (list as HTMLElement).offsetHeight;  // flush layout so the offset lands before the transition is armed
  moved.forEach((el) => {
    el.style.transition = ""; el.classList.add("glide"); el.style.transform = "";
    clearTimeout(glideTimers.get(el)); glideTimers.set(el, setTimeout(() => el.classList.remove("glide"), 360));
  });
}

// Web Animations rather than a CSS transition, so the +'s own width/height transition keeps running while it glides.
export function flipEls(els: HTMLElement[], before: DOMRect[]): void {
  els.forEach((el, i) => {
    const b = before[i]; if (!b) return;
    const r = el.getBoundingClientRect(), dx = b.x - r.x, dy = b.y - r.y;
    if (dx || dy) el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 300, easing: "cubic-bezier(.22,1,.36,1)" });
  });
}

// Preview open/close: pin the section to its open width (--bots-rwlock) for the slide so its content rides along instead of reflowing (see .preview in
// the CSS). Closing keeps the lock (the hidden panel needs it to slide back in); opening drops it once the slide is done so the handle can resize again.
// The variable is written on .preview itself, the one box that reads it (non-inheriting, bots.css): on the root it restyled the whole page.
let lockT: ReturnType<typeof setTimeout> | undefined;
/** Let the preview go back to its grid track's width (drop the pinned open width). */
const unlockPreview = (): void => { previewEl()?.style.removeProperty("--bots-rwlock"); };
export function lockPreview(fn: () => void): void {
  const was = previewShown(), pv = previewEl();
  if (was && pv) pv.style.setProperty("--bots-rwlock", pv.getBoundingClientRect().width + "px");
  fn();
  const now = previewShown();
  clearTimeout(lockT);
  if (was && now) unlockPreview();  // a plain resize: never hold the width
  else if (now) lockT = setTimeout(unlockPreview, 350);
}

// Rail collapse/expand: rows morph and glide (FLIP, see glideRows) in step with the panel slide. Not during a drag, which must track the pointer.
let glideT: ReturnType<typeof setTimeout> | 0 = 0, glideFinish: (() => void) | null = null;
export function withRailGlide(fn: () => void): void {
  if (glideFinish) glideFinish();  // a toggle mid-slide: settle the previous one first
  const list = listEl(), was = railShut(), before = rowOffsets(list), btns = railBtns().map((el) => el.getBoundingClientRect());
  // Arm lanim before the toggle: fn() reads layout (fitPreview), and a row laid out once in its collapsed form has nothing left to transition.
  // Same for lfast: closing slides 3x faster, and a transition keeps the duration it started with, so the class must be on before the toggle.
  const shutting = !was, cl = body().classList, main = mainEl();
  cl.add("lanim"); cl.toggle("lfast", shutting);
  fn();
  // A drag that snaps the rail shut (or open) animates like the button does; body.dragging.lanim re-enables main's slide for just that stretch.
  if (was === railShut()) { if (!glideT) cl.remove("lanim", "lfast"); return; }
  glideRows(list, before); flipEls(railBtns(), btns);
  // When the panel slide ends, switch to the icon rail (or back); that reflows the header, so glide the rows over it too.
  // transitionend on main's columns is the exact moment; the timer is a fallback for when the transition never fires (e.g. reduced motion).
  const finish = () => {
    if (glideT) clearTimeout(glideT); glideT = 0; glideFinish = null; main?.removeEventListener("transitionend", onEnd);
    const at = rowOffsets(list), b2 = railBtns().map((el) => el.getBoundingClientRect());
    cl.remove("lanim", "lfast");
    glideRows(list, at); flipEls(railBtns(), b2);
  };
  const onEnd = (e: TransitionEvent) => { if (e.target === main && e.propertyName === "grid-template-columns") finish(); };
  main?.addEventListener("transitionend", onEnd);
  glideFinish = finish;
  glideT = setTimeout(finish, shutting ? 240 : 480);
}

// Narrow windows: first the sidebar collapses to icons (lfit), then the preview hides (rfit); each undoes itself with FIT_HYST px to spare so nothing flaps.
// unfolding: a hand expand in progress (toggleLeft). lfit's hysteresis restarts from off, so the sidebar only re-folds when the full
// sidebar + thread cannot fit at all; carried over, a fold within FIT_HYST px of fitting would hold through the expand and the click would do nothing.
let unfolding = false;
export function fitPreview(): void {
  const main = mainEl(); if (!main) return;
  const cl = body().classList;
  // On the phone (lan.css) the page is one column at a time — the full list at /bots, the chat at /bots/<id> — so
  // the narrow-window folds (icon rail, hidden preview, full-window Stage) never apply: at 390px every one of
  // them would fire and the list would be a 72px rail of faces.
  if (isLanHost()) { cl.remove("lfit", "rfit", "sfull", "lstuck"); return; }
  const f = fitFlags(main.clientWidth, layout, { lfit: !unfolding && cl.contains("lfit"), rfit: cl.contains("rfit"), sfull: cl.contains("sfull") });
  cl.toggle("lfit", f.lfit);
  cl.toggle("rfit", f.rfit);
  cl.toggle("sfull", f.sfull);
  cl.toggle("lstuck", !sidebarFits(main.clientWidth, layout));
}

/** Stage on/off (the store's `fast`): the sidebar folds to icons with the same row glide as a collapse, the preview column widens into the live view. */
export function setStage(on: boolean): void {
  if (staged() === on) return;
  // No lockPreview: leaving Stage with the preview hidden would pin --bots-rwlock at the stage's full width for the next open.
  // Never a view transition (slideAsViewTransition): openFull flushes Stage in so #full is laid out in the column before it focuses there.
  withRailGlide(() => bodyClass("stage", on));
}

/** Put the layout on the page: the widths on <main> (bots.css reads them there, non-inheriting), the panel classes on the root, the
 *  narrow-window folds. `unfold`: this write is a hand expand (fitPreview's lfit hysteresis restarts from off; see `unfolding`). Reads
 *  `layout` when it RUNS, which for a view transition is a frame after the click. */
function writeLayout(unfold: boolean): void {
  const main = mainEl();
  if (main) {
    main.style.setProperty("--bots-lw", layout.lw + "px");
    main.style.setProperty("--bots-rw", layout.rw + "px");
    main.style.setProperty("--bots-chatw", layout.cw + "px");
  }
  body().classList.toggle("lcol", !!layout.lcol);
  body().classList.toggle("rcol", !!layout.rcol);
  unfolding = unfold;
  try { fitPreview(); } finally { unfolding = false; }
}

/** Apply the layout. `slide`: a button asked for it (the sidebar toggle, the preview's show / hide, a gutter's reset), so it may run as a
 *  view transition; drags, window resizes and boot never do. `unfold`: see writeLayout. */
export function applyLayout(save: boolean, opts: { slide?: boolean; unfold?: boolean } = {}): void {
  const write = () => writeLayout(!!opts.unfold);
  if (!(opts.slide && slideAsViewTransition(write))) withRailGlide(() => lockPreview(write));
  if (save) try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch { /* storage blocked */ }
}

// ---- a button's layout change, as a view transition ----
//
// WHY. The grid slide above animates grid-template-columns, so every frame re-lays-out the page on the main thread: the chat re-wraps
// its messages (4–6 ms), its ResizeObserver re-pins the scroll and the scroll handler runs (1.5–3 ms). A Chromium trace put a slide frame
// at 4–8 ms against the 8.3 ms a 120 Hz display gives it. A view transition lays the end state out ONCE, then the compositor morphs
// snapshots of the named parts: a slide frame measured 1.2 ms median, 5.9 ms worst, none over budget. The look is the same slide on the
// same clock; the chat shows its final wrap from the first frame while its edge glides (bots.css, "THE BUTTONS' SLIDE").
//
// WHEN NOT. Only for a click: a drag must track the pointer through the grid, and a window resize is continuous. Never in Stage (openFull
// needs the Stage grid laid out synchronously) or its full-window fallback, never on the phone layout, never under reduced motion, never in
// a hidden tab. Not while something is drawn over the columns (a route page, a dialog): the snapshots would be painted above it for the
// 0.3 s. And only where the API takes `types` (Chromium 125+, Safari 18.2+): the chat's anchor rides on one. Everywhere else the grid
// slide runs, as before. For the 0.3 s the page ignores clicks (the transition's own overlay takes them); the transition's default.

/** Writes waiting for the pending transition's update (it runs a frame after the click): a second click in that frame joins it. */
let vtQueue: (() => void)[] | null = null;
/** The newest transition; an older one's cleanup must not strip the names a newer one has just set on the same elements. */
let vtGen = 0;
/** What the newest transition named. A click during a slide starts a new one (the browser skips the old to its end): the old names go
 *  first, or a row named by both under different indexes would collide and the new transition would be dropped. */
let vtNamed: HTMLElement[] = [];
/** Bot rows named for one transition, at most: each is a snapshot of its own on the GPU. */
const VT_ROWS = 40;

/** Whether a button's layout change may run as a view transition right now (see WHEN NOT above). */
function canViewTransition(): boolean {
  if (typeof document === "undefined" || typeof document.startViewTransition !== "function") return false;
  if (typeof ViewTransition === "undefined" || !("types" in ViewTransition.prototype)) return false;
  const cl = body().classList;
  // `lanim`: a grid slide (a window-resize fold) is still gliding its rows; a transition over it would catch them mid-morph.
  if (!botsMounted() || isLanHost() || ["dragging", "lanim", "stage", "sfull"].some((c) => cl.contains(c))) return false;
  if (document.visibilityState !== "visible") return false;
  if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
  if (body().querySelector(":scope > :is(#bpanel, #apanel)")) return false;
  // A MODAL only: the rail's cards stay in the DOM as hidden role="dialog" boxes, and would turn this off for good.
  if (document.querySelector('[data-slot="dialog-overlay"], .modal-overlay, [aria-modal="true"]')) return false;
  return true;
}

/** Give `el` a view-transition name and class for one slide (inline, so only `el` restyles). */
function nameForSlide(el: HTMLElement, name: string, cls: string): void {
  el.style.setProperty("view-transition-name", name);
  el.style.setProperty("view-transition-class", cls);
}
/** Take a slide's view-transition name and class off `el` again. */
function unnameForSlide(el: HTMLElement): void {
  el.style.removeProperty("view-transition-name");
  el.style.removeProperty("view-transition-class");
}
/** Fully inside the list's scroll box: a named row is painted above everything for the slide, so one half-scrolled out of the list would
 *  float over the header or the footer. */
function inList(row: HTMLElement, box: DOMRect): boolean {
  const r = row.getBoundingClientRect();
  return r.height > 0 && r.top >= box.top && r.bottom <= box.bottom;
}

/** Run `write` as a view transition. False when it cannot (see WHEN NOT): the caller writes through the grid slide instead. */
function slideAsViewTransition(write: () => void): boolean {
  if (vtQueue) { vtQueue.push(write); return true; }
  if (!canViewTransition()) return false;
  const main = mainEl(), chat = main?.querySelector<HTMLElement>(":scope > .chat"), list = listEl() as HTMLElement | null;
  if (!main || !chat) return false;
  for (const el of vtNamed) unnameForSlide(el);
  const named: HTMLElement[] = [];
  vtNamed = named;
  const name = (el: HTMLElement | null | undefined, n: string, cls = "bots-slide") => { if (el) { nameForSlide(el, n, cls); named.push(el); } };
  name(main.querySelector<HTMLElement>(":scope > .bots"), "bots-list");
  name(main.querySelector<HTMLElement>(":scope > .gutter.l"), "bots-gutter-l");
  name(chat, "bots-chat");
  name(main.querySelector<HTMLElement>(":scope > .gutter.r"), "bots-gutter-r");
  name(previewEl(), "bots-preview");
  const rows: HTMLElement[] = [];
  if (list) {
    const box = list.getBoundingClientRect();
    for (const row of list.querySelectorAll<HTMLElement>(".bot")) {
      if (rows.length >= VT_ROWS) break;
      if (!inList(row, box)) continue;
      name(row, `bots-row-${rows.length}`, "bots-slide bots-row");
      rows.push(row);
    }
  }
  // The grid's own transition and the +'s size transition must not run inside the new snapshot as well: inline, so only these two
  // elements restyle (a root class would restyle the page).
  const add = body().querySelector<HTMLElement>("#add");
  const before = chat.getBoundingClientRect();
  const pvWas = previewShown(), pvW = previewEl()?.getBoundingClientRect().width ?? 0;
  const gen = ++vtGen;
  vtQueue = [write];
  let vt: ViewTransition | null = null;
  // The queue must not outlive an update that never comes: every later click would join it and write nothing. The browser runs the
  // update even for a skipped transition, so this is a guard, not a path: past a second, the writes land without the slide.
  const stuck = setTimeout(() => {
    if (gen !== vtGen || !vtQueue) return;
    const writes = vtQueue;
    vtQueue = null;
    for (const w of writes) w();
  }, 1000);
  const update = () => {
    clearTimeout(stuck);
    const writes = gen === vtGen ? vtQueue || [] : [];
    if (gen === vtGen) vtQueue = null;
    main.style.setProperty("transition", "none");
    add?.style.setProperty("transition", "none");
    for (const w of writes) w();
    // lockPreview's rule, kept: a preview that closes holds its open width (pinned, it slides off past the window's edge as one piece,
    // here and in a later grid slide back in); one that is shown holds none, or its gutter could not resize it.
    clearTimeout(lockT);
    const pv = previewEl();
    if (previewShown()) unlockPreview();
    else if (pvWas && pv) pv.style.setProperty("--bots-rwlock", pvW + "px");
    // Rows that end outside the list (the header restacks on a collapse) leave the slide: their old snapshot fades where it was.
    if (list) {
      const box = list.getBoundingClientRect();
      for (const row of rows) if (!inList(row, box)) unnameForSlide(row);
    }
    const after = chat.getBoundingClientRect();
    if (vt && Math.abs(after.right - before.right) < 0.5 && Math.abs(after.left - before.left) >= 0.5) vt.types.add("bots-chat-right");
  };
  try {
    vt = document.startViewTransition({ update, types: ["bots-slide"] });
  } catch {
    clearTimeout(stuck);
    vtQueue = null;
    for (const el of named) unnameForSlide(el);
    vtNamed = [];
    return false;
  }
  const done = () => {
    if (gen !== vtGen) return;
    for (const el of named) unnameForSlide(el);
    vtNamed = [];
    main.style.removeProperty("transition");
    add?.style.removeProperty("transition");
  };
  vt.finished.then(done, done);
  return true;
}

/** Replace part of the layout and apply it. */
export function setLayout(patch: Partial<Layout>, save = true): void { layout = { ...layout, ...patch }; applyLayout(save); }

/** #lcol: collapse or expand the bot list. The toggle reads the rail as shown (railShut: collapsed by hand, folded by a narrow
 *  window, or folded by Stage), so one click always expands a shut rail. Expanding is measured against the whole of <main>, and the
 *  right section gives way for it: Stage closes back to the preview (the gutter's exit, handBack(true)), and the preview hides when the
 *  full sidebar + thread + preview still cannot fit, rather than lfit snapping the sidebar straight back to icons. Stage folding the
 *  sidebar on open is the other half (the .stage rules in bots.css): the two never show side by side, as Notion's peek and sidebar. */
export function toggleLeft(): void {
  // A view transition writes a frame after the click (slideAsViewTransition): a second click inside that frame reads the layout it
  // queued, not the classes it has not written yet, or it would compute the same toggle and cancel itself.
  const next = { ...layout, lcol: vtQueue ? !layout.lcol : !railShut() };
  if (!next.lcol && !next.rcol) {
    const w = mainEl()?.clientWidth || 0;
    if (w - Math.min(next.lw, w * 0.4) - 12 - MID_MIN - R_MIN < 0) next.rcol = true;
  }
  // Layout first: the Stage grid ignores lcol / rcol, so this moves nothing yet, and the close then glides the rail open in one step.
  layout = next;
  applyLayout(true, { slide: true, unfold: !next.lcol });
  if (!next.lcol && staged() && stageShut) stageShut();
}
/** #rcol: show or hide the preview. */
export function toggleRight(): void { layout = { ...layout, rcol: !layout.rcol }; applyLayout(true, { slide: true }); }
/** #pclose: hide the preview. */
export function closePreview(): void { layout = { ...layout, rcol: true }; applyLayout(true, { slide: true }); }
/** Gutter double-click: that side back to its default width, expanded. */
export function resetSide(side: Side): void {
  side = effSide(side);
  if (side === "c") { layout = { ...layout, cw: LAYOUT_DEF.cw }; applyLayout(true, { slide: true }); return; }
  const key = side === "l" ? "lw" : "rw", col = side === "l" ? "lcol" : "rcol";
  layout = { ...layout, [key]: LAYOUT_DEF[key], [col]: false }; applyLayout(true, { slide: true });
}

/** Gutter pointerdown: track the pointer until release (pointer capture on the gutter itself). */
export function startGutterDrag(side: Side, g: HTMLElement, e: PointerEvent): void {
  const main = mainEl(); if (!main) return;
  if (side !== "l") { startBrowserDrag(main, g, e); return; }
  const other = main.querySelector(".preview");
  // Width the preview takes. A hidden preview still measures its last open width (--bots-rwlock keeps it for the slide back in) although its track is 0: count it as 0.
  const otherW = () => previewShown() && other ? other.getBoundingClientRect().width : 0;
  // The sidebar's track is min(--bots-lw, 40%): cap its room the same way, or a drag saves a width the track never shows.
  const roomFor = () => Math.min(main.clientWidth - otherW() - 12 - MID_MIN, main.clientWidth * 0.4);
  e.preventDefault(); g.setPointerCapture(e.pointerId); g.classList.add("drag"); body().classList.add("dragging");
  const x0 = e.clientX, w0 = layout.lcol ? LIM.l.shut : shownWidth(main.querySelector(".bots"), layout.lw, LIM.l.min);
  const move = (ev: PointerEvent) => {
    layout = dragStep(layout, "l", w0 + ev.clientX - x0, roomFor());
    applyLayout(false);
  };
  // A release outside the window sends no pointerup: `onDragLost` ends it anyway (platform/lib/dragEnd.ts).
  const up = () => {
    detachLost(); g.removeEventListener("pointermove", move); g.removeEventListener("pointerup", up); g.removeEventListener("pointercancel", up);
    g.classList.remove("drag"); body().classList.remove("dragging"); applyLayout(true); dragEnd?.();
  };
  const detachLost = onDragLost(g, e.pointerId, up);
  g.addEventListener("pointermove", move);
  g.addEventListener("pointerup", up); g.addEventListener("pointercancel", up);
}

/** Where a drag starts: the width the grid shows for the panel, not the saved one. The saved width has no ceiling but the
 *  window's room at the time, so after the window shrinks the track is clamped below it; a drag counted from the saved
 *  value would then spend its first stretch inside that gap, moving nothing. A panel shown below its floor was not resized
 *  there (dragStep never saves less than min): the fit hid it (lfit / rfit) or it is the forced icon rail, so the drag starts from
 *  the saved width and reopens it from there as before. The floor, not the shut width, is the bar: a 72px track measures 72.0001. */
function shownWidth(panel: Element | null, saved: number, min: number): number {
  const w = panel?.getBoundingClientRect().width || 0;
  return w >= min && w < saved ? Math.round(w) : saved;
}

// The right gutter crosses between the preview and Stage. App registers both ends (lib/cdp.ts: openFull opens the live view in
// watch mode, handBack(true) gives control back if you drive and leaves Stage) — this module cannot import it without a cycle.
let stageOpen: (() => void) | null = null, stageShut: (() => void) | null = null, dragEnd: (() => void) | null = null;
export function onStageOpen(fn: (() => void) | null): void { stageOpen = fn; }
export function onStageShut(fn: (() => void) | null): void { stageShut = fn; }
/** The pointer let go of a gutter and the final layout is applied: App refits the live page's viewport here, once (lib/live-page.ts
 *  fitViewport skips every resize while root.dragging is on, or each pause of the pointer would send Chrome a window resize). */
export function onDragEnd(fn: (() => void) | null): void { dragEnd = fn; }

/** The right gutter drags one quantity in both modes: B, the width of the `.preview` column (the thumbnail preview, or the live page in
 *  Stage). Sidebar + gutter + chat always sum to main − 12 − B, so the gutter sits at the same x for a given B whichever grid is up and
 *  the flip moves nothing under the pointer. Preview: rw = B, ceiling min(room, stageFloor) — reaching it opens Stage (through
 *  openFull, so the socket, wake and side-app swap happen as for a thumbnail click; no bot selected or an sfull window: it just caps).
 *  Stage: cw = main − 84 − B, the rail clamps at stageRoom; STAGE_BAND px under the floor closes Stage (handBack(true): with control held
 *  that awaits the giveback, so the gutter waits at the floor for one round trip; `switching` drops the repeat calls meanwhile). Pointer
 *  capture stays on the gutter across either flip, so a drag that started in one mode ends wherever the pointer is let go. */
function startBrowserDrag(main: HTMLElement, g: HTMLElement, e: PointerEvent): void {
  const pv = main.querySelector(".preview");
  const sidebarW = (lcol: boolean) => (lcol ? 72 : Math.min(layout.lw, main.clientWidth * 0.4));
  // Preview room: the thread keeps MID_MIN; computed from layout so it can be asked "what if the sidebar were collapsed?".
  const roomFor = (lcol = layout.lcol) => main.clientWidth - sidebarW(lcol) - 12 - MID_MIN;
  const sfull = () => body().classList.contains("sfull");
  e.preventDefault(); g.setPointerCapture(e.pointerId); g.classList.add("drag"); body().classList.add("dragging");
  const cap = () => Math.min(roomFor(), stageFloor(main.clientWidth));
  // B starts at the column's measured width, not a saved one: the saved cw / rw has no ceiling but the room at the time it was saved,
  // so the track may clamp it (Stage never shows the live page under 50%; a preview saved before the floor existed may show above it).
  // A preview above the cap starts at the cap and snaps to it on the first move, so a drag can only open Stage by crossing the floor.
  const shown = pv ? pv.getBoundingClientRect().width : 0;
  const x0 = e.clientX, b0 = staged() ? Math.round(shown) : layout.rcol ? LIM.r.shut : Math.min(Math.round(shown), cap());
  let autoShut = false;
  const stageStep = (b: number) => { layout = dragStep(layout, "c", main.clientWidth - 72 - 12 - b, stageRoom(main.clientWidth)); };
  // Preview: the sidebar folds for room only when the thread floor, not the Stage floor, is the ceiling: past the Stage floor the mode flips (or caps).
  const previewStep = (b: number) => {
    const floor = stageFloor(main.clientWidth);
    if (!layout.lcol && b > roomFor() && roomFor() < floor) { layout = { ...layout, lcol: true }; autoShut = true; }
    else if (autoShut && b <= roomFor(false)) { layout = { ...layout, lcol: false }; autoShut = false; }
    layout = dragStep(layout, "r", b, cap());
  };
  // The flip point, both ways: the Stage floor, or the preview's ceiling with the sidebar folded when that comes first (a narrow
  // <main>: the thread floor stops the preview under half, so the mode flips there instead; Stage then caps the page at its floor).
  // Closing must measure from the same point: closing at the floor while opening under it flipped Stage on and off on every move.
  const flipAt = () => Math.min(stageFloor(main.clientWidth), roomFor(true));
  const move = (ev: PointerEvent) => {
    const b = b0 + x0 - ev.clientX;
    if (staged()) {
      stageStep(b);
      if (b < flipAt() - STAGE_BAND && stageShut) {
        // The preview step first (rw and the sidebar fold it needs for room): with control held the close resolves after the giveback,
        // maybe after the pointer is up, and the preview must then show at the dragged width, not the one saved before Stage opened.
        // --bots-rw and lcol are unused while the Stage grid is up, so this costs nothing.
        previewStep(b);
        stageShut();
      }
      if (staged()) { applyLayout(false); return; }
    } else if (b >= flipAt() && stageOpen && !sfull()) {
      stageOpen();
      if (staged()) { stageStep(b); applyLayout(false); return; }
    }
    previewStep(b);
    applyLayout(false);
  };
  // A release outside the window sends no pointerup: `onDragLost` ends it anyway (platform/lib/dragEnd.ts).
  const up = () => {
    detachLost(); g.removeEventListener("pointermove", move); g.removeEventListener("pointerup", up); g.removeEventListener("pointercancel", up);
    g.classList.remove("drag"); body().classList.remove("dragging"); applyLayout(true); dragEnd?.();
  };
  const detachLost = onDragLost(g, e.pointerId, up);
  g.addEventListener("pointermove", move);
  g.addEventListener("pointerup", up); g.addEventListener("pointercancel", up);
}

/** Whether fitPreview would flip a fold at <main>'s current width. Read in the resize observer, where layout is clean, so free. */
function foldsWouldChange(): boolean {
  const main = mainEl(); if (!main) return false;
  const cl = body().classList, on = (c: string) => cl.contains(c);
  if (isLanHost()) return ["lfit", "rfit", "sfull", "lstuck"].some(on);
  const w = main.clientWidth;
  const f = fitFlags(w, layout, { lfit: on("lfit"), rfit: on("rfit"), sfull: on("sfull") });
  return f.lfit !== on("lfit") || f.rfit !== on("rfit") || f.sfull !== on("sfull") || sidebarFits(w, layout) === on("lstuck");
}

/** Boot: apply the saved layout and refit on every resize of <main>. Returns the teardown. */
export function initLayout(): () => void {
  const main = mainEl();
  applyLayout(false);
  if (!main) return () => {};
  // Only a resize that flips a fold goes through the glide and the preview lock. A plain one (every frame of a window
  // resize, of the workspace panel's seam drag) has nothing to glide, and the lock wrote --bots-rwlock on .preview and read
  // <main> straight after: a forced restyle (~360 elements) and layout of the page per frame, the bulk of a drag's frame.
  const ro = new ResizeObserver(() => { if (foldsWouldChange()) withRailGlide(() => lockPreview(fitPreview)); });
  ro.observe(main);
  return () => ro.disconnect();
}
