// WHAT COVERS A BROWSER TAB'S SLOT (SPEC §58). The native web view sits ABOVE
// the window's web contents, so any of the app's own UI painted over the slot
// — a rail card, a menu, a tooltip, a toast, a modal, the narrow window's
// panel, the page's own tooltip — would be hidden under it. Each frame, while
// a browser tab is shown, the host finds those boxes and native cuts them out
// of the view ("holes"): the app's DOM shows through there and takes the
// pointer, and the web page stays live around them.
//
// Three passes, run when something may have changed (`ScanScheduler`):
//   1. A walk from the candidate roots (the host's portals — every child of
//      <body> that does not hold the tab frames — a few inline overlays, and
//      the frame document's own portals): hidden subtrees skipped, and an
//      element that PAINTS a box over the slot becomes a hole as tight as its
//      border box seen through its clipping ancestors (`Clips`), its children
//      not visited. Media is never walked into (`walksInto`), and the walk is
//      capped in depth and, per root, in nodes: one big root (the inlined
//      task sprite is a thousand shapes) must not keep the roots after it
//      from being looked at — a caption that passes the pointer through is
//      found by this walk alone.
//   2. A SCRIM (a box over the whole slot, background alpha below 1: a modal's
//      overlay, the search's) is no hole: the view is dimmed with its colour
//      and ignores the pointer (`block`), and the walk goes on inside it so
//      the dialog becomes a hole. An opaque cover is one hole for the slot.
//      Either only when a hit test at the slot's centre finds something
//      over the page: a full-window box behind the layout is neither.
//   3. A net under both: points across the slot, densest along its edges,
//      each asked what is on top there; anything of the app's is climbed to
//      its nearest painted box, which becomes a hole.
// Past MAX_HOLES the whole slot is one hole: the app's UI is never covered.
//
// The pure half (what paints, a scrim, the clips, the sample points, when to
// scan) is exported for its test; the DOM half is `scanOcclusion` and
// `ScanScheduler`.
import type { BrowserRgba } from "@platform/lib/browser-native";
import { contains, finishHoles, intersect, type Hole, type Rect } from "./browser-lib";

/** An sRGB channel (0–1) from a linear one. */
function gammaOf(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** OKLab (L 0–1) as sRGB 0–255 (Björn Ottosson's matrices). */
function oklabToRgb(L: number, a: number, b: number): [number, number, number] {
  const l = Math.pow(L + 0.3963377774 * a + 0.2158037573 * b, 3);
  const m = Math.pow(L - 0.1055613458 * a - 0.0638541728 * b, 3);
  const s = Math.pow(L - 0.0894841775 * a - 1.291485548 * b, 3);
  const lin = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  return lin.map((c) => Math.round(Math.min(1, Math.max(0, gammaOf(c))) * 255)) as [number, number, number];
}

/** An `oklab(…)` / `oklch(…)` body (what a `color-mix(in oklab, …)` computes
 *  to — the shadcn dialogs' and menus' scrims) as `[r, g, b, a]`, or null. */
function parseOk(space: "oklab" | "oklch", body: string): BrowserRgba | null {
  const parts = body.split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const read = (p: string, pctScale: number) => (p === "none" ? 0 : p.endsWith("%") ? (parseFloat(p) / 100) * pctScale : parseFloat(p));
  const L = read(parts[0], 1);
  let a: number;
  let b: number;
  if (space === "oklab") {
    a = read(parts[1], 0.4);
    b = read(parts[2], 0.4);
  } else {
    const c = read(parts[1], 0.4);
    const h = (parseFloat(parts[2] === "none" ? "0" : parts[2]) * Math.PI) / 180;
    a = c * Math.cos(h);
    b = c * Math.sin(h);
  }
  const alpha = parts.length > 3 ? read(parts[3], 1) : 1;
  if (![L, a, b, alpha].every(Number.isFinite)) return null;
  const [r, g, bl] = oklabToRgb(L, a, b);
  return [r, g, bl, Math.round(Math.min(1, Math.max(0, alpha)) * 1000) / 1000];
}

/** A computed colour as `[r, g, b, a]`, or null when it cannot be read. */
export function parseRgba(css: string): BrowserRgba | null {
  const s = (css || "").trim().toLowerCase();
  if (!s) return null;
  if (s === "transparent") return [0, 0, 0, 0];
  const ok = s.match(/^(oklab|oklch)\((.*)\)$/);
  if (ok) return parseOk(ok[1] as "oklab" | "oklch", ok[2]);
  const fn = s.match(/^(rgba?|color)\((.*)\)$/);
  if (!fn) return null;
  let body = fn[2];
  let space: string | null = null;
  if (fn[1] === "color") {
    const m = body.match(/^(srgb|srgb-linear|display-p3)\s+(.*)$/);
    if (!m) return null;
    space = m[1];
    body = m[2];
  }
  const parts = body.split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const read = (p: string, scale: number) => (p.endsWith("%") ? (parseFloat(p) / 100) * scale : parseFloat(p));
  const channel = (p: string) => (space ? read(p, 1) * 255 : read(p, 255));
  const r = channel(parts[0]);
  const g = channel(parts[1]);
  const b = channel(parts[2]);
  const a = parts.length > 3 ? read(parts[3], 1) : 1;
  if (![r, g, b, a].every(Number.isFinite)) return null;
  const clamp = (n: number, hi: number) => Math.min(hi, Math.max(0, n));
  return [Math.round(clamp(r, 255)), Math.round(clamp(g, 255)), Math.round(clamp(b, 255)), Math.round(clamp(a, 1) * 1000) / 1000];
}

/** The computed values the paint test reads (a CSSStyleDeclaration fits). */
export interface PaintStyle {
  backgroundColor: string;
  backgroundImage: string;
  borderTopWidth: string;
  borderRightWidth: string;
  borderBottomWidth: string;
  borderLeftWidth: string;
  borderTopStyle: string;
  borderRightStyle: string;
  borderBottomStyle: string;
  borderLeftStyle: string;
  boxShadow: string;
  backdropFilter?: string;
}

const MEDIA_TAGS = new Set(["IMG", "CANVAS", "VIDEO", "SVG", "IFRAME", "PICTURE", "OBJECT", "EMBED"]);

/** The background's alpha (0 when none; an image counts as opaque). */
export function backgroundAlpha(cs: PaintStyle): number {
  if (cs.backgroundImage && cs.backgroundImage !== "none") return 1;
  const c = parseRgba(cs.backgroundColor);
  // A colour this cannot read is still a colour: painted.
  return c ? c[3] : 1;
}

/** Does an element with this style paint a box of its own: a background, a
 *  border, a shadow, a backdrop blur — or is it media (`tag`, upper case)? */
export function paintsBox(cs: PaintStyle, tag: string): boolean {
  if (MEDIA_TAGS.has(tag.toUpperCase())) return true;
  if (backgroundAlpha(cs) > 0) return true;
  const sides: [string, string][] = [
    [cs.borderTopWidth, cs.borderTopStyle],
    [cs.borderRightWidth, cs.borderRightStyle],
    [cs.borderBottomWidth, cs.borderBottomStyle],
    [cs.borderLeftWidth, cs.borderLeftStyle],
  ];
  if (sides.some(([w, s]) => parseFloat(w) > 0 && s !== "none" && s !== "hidden")) return true;
  if (cs.boxShadow && cs.boxShadow !== "none") return true;
  return !!cs.backdropFilter && cs.backdropFilter !== "none";
}

/** Is an element with this tag walked into? Media is one box at most: what
 *  is inside it (an inline SVG's shapes, a video's tracks, an object's
 *  fallback) is no box of the app's UI. */
export function walksInto(tag: string): boolean {
  return !MEDIA_TAGS.has(tag.toUpperCase());
}

/** What a painted box over the slot is: a SCRIM (covers the whole slot, see-
 *  through), a COVER (covers it, opaque), or a plain BOX (a hole). */
export type BoxRole = "scrim" | "cover" | "box";
export function boxRole(box: Rect, slot: Rect, alpha: number): BoxRole {
  if (!contains(box, slot)) return "box";
  if (alpha >= 1) return "cover";
  return alpha > 0 ? "scrim" : "box";
}

/** A corner radius in px from a computed `border-top-left-radius` (px or %,
 *  the first of two values), at most half the box's short side. */
export function radiusOf(css: string, box: Rect): number {
  const first = (css || "").trim().split(/\s+/)[0] ?? "";
  const short = Math.min(box.width, box.height);
  const n = first.endsWith("%") ? (parseFloat(first) / 100) * short : parseFloat(first);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, short / 2);
}

/** The net's density: an interior grid about every NET_GRID px, and points
 *  along all four edges about every NET_EDGE px at each of NET_INSETS (an
 *  overlay is likeliest to hang in from an edge: a menu from the bar above,
 *  a toast from a corner, a panel from a side) — at most NET_MAX_POINTS. */
export const NET_GRID = 96;
export const NET_EDGE = 48;
export const NET_INSETS = [2, 16] as const;
export const NET_MAX_POINTS = 240;

/** The safety net's points, every one inside the slot (see NET_*). A slot too
 *  big for the cap is sampled more sparsely, evenly. */
export function samplePoints(slot: Rect): { x: number; y: number }[] {
  if (slot.width < 2 || slot.height < 2) return [];
  for (let k = 1; ; k *= 1.25) {
    const pts = netPoints(slot, NET_GRID * k, NET_EDGE * k);
    if (pts.length <= NET_MAX_POINTS) return pts;
  }
}

function netPoints(slot: Rect, gridStep: number, edgeStep: number): { x: number; y: number }[] {
  const pts: { x: number; y: number }[] = [];
  const seen = new Set<string>();
  const add = (x: number, y: number) => {
    const key = x + "," + y;
    if (seen.has(key)) return;
    seen.add(key);
    pts.push({ x, y });
  };
  // From `a` to `b`, both ends, about every `step`.
  const along = (a: number, b: number, step: number) => {
    const n = Math.max(1, Math.ceil((b - a) / step));
    return Array.from({ length: n + 1 }, (_, i) => a + ((b - a) * i) / n);
  };
  const right = slot.x + slot.width;
  const bottom = slot.y + slot.height;
  for (const inset of NET_INSETS) {
    // A slot narrower than two insets: its middle (still inside).
    const dx = Math.min(inset, slot.width / 2);
    const dy = Math.min(inset, slot.height / 2);
    for (const x of along(slot.x + dx, right - dx, edgeStep)) {
      add(x, slot.y + dy);
      add(x, bottom - dy);
    }
    for (const y of along(slot.y + dy, bottom - dy, edgeStep)) {
      add(slot.x + dx, y);
      add(right - dx, y);
    }
  }
  const cols = Math.max(1, Math.round(slot.width / gridStep));
  const rows = Math.max(1, Math.round(slot.height / gridStep));
  for (let i = 0; i < cols; i += 1) {
    for (let j = 0; j < rows; j += 1) add(slot.x + ((i + 0.5) * slot.width) / cols, slot.y + ((j + 0.5) * slot.height) / rows);
  }
  return pts;
}

export function pointIn(p: { x: number; y: number }, r: Rect): boolean {
  return p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
}

// ---- clipping ancestors -----------------------------------------------------

/**
 * The overflow clips a walked element is under, in host px (null: none). A
 * box an ancestor clips away paints nothing there, and a hole for it would be
 * a dead, unclickable patch of the page (a collapsed panel whose content
 * keeps its height). Three, because positioned boxes escape some clips:
 *   - `flow`: an in-flow (static, relative, sticky) box's;
 *   - `abs`: an absolutely positioned box's — its containing block's (the
 *     nearest positioned ancestor), not an unpositioned clipper's between;
 *   - `fixed`: a fixed box's — none (the viewport), unless an ancestor's
 *     transform / filter / containment makes it the containing block.
 * An empty clip is a zero-sized rect.
 */
export interface Clips {
  flow: Rect | null;
  abs: Rect | null;
  fixed: Rect | null;
}

export const NO_CLIPS: Clips = { flow: null, abs: null, fixed: null };

/** The computed values the clip carry reads (a CSSStyleDeclaration fits). */
export interface ClipStyle {
  position: string;
  display: string;
  overflowX: string;
  overflowY: string;
  transform: string;
  filter: string;
  perspective: string;
  contain: string;
  willChange: string;
}

/** The clip a box with this `position` is under. */
export function ownClip(clips: Clips, position: string): Rect | null {
  return position === "fixed" ? clips.fixed : position === "absolute" ? clips.abs : clips.flow;
}

/** `box` seen through `clip`: its visible part, or null when none is. */
export function clipBox(box: Rect, clip: Rect | null): Rect | null {
  return clip ? intersect(box, clip) : box;
}

const isEmpty = (r: Rect | null) => r !== null && (r.width <= 0 || r.height <= 0);
/** Is nothing below a box with these clips visible at all? */
export function clipsEmpty(c: Clips): boolean {
  return isEmpty(c.flow) && isEmpty(c.abs) && isEmpty(c.fixed);
}

// Far enough to stand for "unbounded" on an axis that does not clip.
const FAR = 1e9;

function narrow(clip: Rect | null, by: Rect): Rect {
  return clip ? (intersect(clip, by) ?? { x: by.x, y: by.y, width: 0, height: 0 }) : by;
}

/** What a box (its border box `box` in host px — the padding box would be
 *  tighter by the border, which is painted anyway) hands its children. */
export function childClips(clips: Clips, cs: ClipStyle, box: Rect): Clips {
  const own = ownClip(clips, cs.position);
  const contain = cs.contain || "";
  const paint = /\b(paint|strict|content)\b/.test(contain);
  const cx = paint || (!!cs.overflowX && cs.overflowX !== "visible");
  const cy = paint || (!!cs.overflowY && cs.overflowY !== "visible");
  // `overflow` does nothing on an inline box.
  const clips_ = (cx || cy) && cs.display !== "inline";
  const flow = clips_
    ? narrow(own, {
        x: cx ? box.x : -FAR,
        y: cy ? box.y : -FAR,
        width: cx ? box.width : 2 * FAR,
        height: cy ? box.height : 2 * FAR,
      })
    : own;
  const set = (v: string) => !!v && v !== "none";
  const holdsFixed =
    set(cs.transform) || set(cs.filter) || set(cs.perspective) || paint || /\blayout\b/.test(contain) || /transform|perspective|filter/.test(cs.willChange || "");
  return {
    flow,
    abs: (cs.position && cs.position !== "static") || holdsFixed ? flow : clips.abs,
    fixed: holdsFixed ? flow : clips.fixed,
  };
}

// ---- the DOM half -----------------------------------------------------------

/** Overlays the host draws INLINE (not portaled), fixed over its layout: the
 *  in-app search, the toasts (each card; their container passes the pointer
 *  through and must not become a hole), the narrow window's panel, the status
 *  bar's popovers. */
const HOST_INLINE = ".inapp-search-scrim, .notif-host > *, .ws-panel.is-overlay, .dl-panel";

const MAX_DEPTH = 24;
const MAX_NODES = 600;

export interface OcclusionInput {
  /** The host document. */
  doc: Document;
  /** The browser tab's frame (its ancestors are never holes). */
  iframe: HTMLIFrameElement;
  /** The slot, in HOST viewport px. */
  slot: Rect;
  /** The frame's content origin in host viewport px. */
  frameOrigin: { x: number; y: number };
  /** The page's slot element in the frame document (what may be on top
   *  inside the slot). */
  slotEl: Element | null;
}

export interface Occlusion {
  holes: Hole[];
  block: boolean;
  dim: BrowserRgba | null;
}

/** Does this result put anything over the page (a hole, a block, a dim)? */
export function covers(o: Occlusion): boolean {
  return o.holes.length > 0 || o.block || o.dim !== null;
}

/** Every box of the app's own painted over the slot, as holes (see header). */
export function scanOcclusion(input: OcclusionInput): Occlusion {
  const { doc, iframe, slot, frameOrigin, slotEl } = input;
  const holes: Hole[] = [];
  let block = false;
  let dim: BrowserRgba | null = null;
  let full = false;
  let nodes = 0;
  const seen = new Set<Element>();
  const fdoc = slotEl?.ownerDocument ?? null;
  const fview = fdoc?.defaultView ?? null;

  // IS SOMETHING REALLY OVER THE PAGE? One hit test at the slot's centre per
  // document, asked only when a box would cover or dim the whole slot (or
  // catch its presses): a full-window box BEHIND the layout (an app shell's
  // opaque background) must not hide the web page for good.
  const cx = slot.x + slot.width / 2;
  const cy = slot.y + slot.height / 2;
  let hostOver: boolean | null = null;
  let frameOver: boolean | null = null;
  const overInHost = () => {
    if (hostOver === null) {
      const top = typeof doc.elementFromPoint === "function" ? doc.elementFromPoint(cx, cy) : null;
      hostOver = !!top && top !== iframe && !top.contains(iframe);
    }
    return hostOver;
  };
  const overInFrame = () => {
    if (frameOver === null) {
      const top = fdoc && slotEl && typeof fdoc.elementFromPoint === "function" ? fdoc.elementFromPoint(cx - frameOrigin.x, cy - frameOrigin.y) : null;
      frameOver = !!top && !!slotEl && top !== slotEl && !slotEl.contains(top) && !top.contains(slotEl);
    }
    return frameOver;
  };

  const addHole = (r: Rect, radius: number) => {
    if (intersect(r, slot)) holes.push({ ...r, r: radius });
  };

  const walk = (el: Element, view: Window, dx: number, dy: number, depth: number, avoid: Element | null, clips: Clips, over: () => boolean) => {
    if (full || depth > MAX_DEPTH || nodes >= MAX_NODES || seen.has(el)) return;
    seen.add(el);
    nodes += 1;
    if (avoid && el.contains(avoid)) return;
    const cs = view.getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return;
    const opacity = parseFloat(cs.opacity);
    if (opacity === 0) return;
    let next = clips;
    if (cs.display !== "contents") {
      const b = el.getBoundingClientRect();
      const box = { x: b.left + dx, y: b.top + dy, width: b.width, height: b.height };
      // What of it its clipping ancestors let show.
      const vis = box.width > 0 && box.height > 0 ? clipBox(box, ownClip(clips, cs.position)) : null;
      if (vis && paintsBox(cs, el.tagName)) {
        const role = boxRole(vis, slot, backgroundAlpha(cs));
        if (role === "box") {
          if (intersect(vis, slot)) {
            // Cut by a clipper: its corners there are square.
            const whole = vis.width === box.width && vis.height === box.height;
            addHole(vis, whole ? radiusOf(cs.borderTopLeftRadius, box) : 0);
            return;
          }
        } else if (over()) {
          if (role === "cover") {
            full = true;
            return;
          }
          block = true;
          const c = parseRgba(cs.backgroundColor);
          if (c && (!dim || c[3] * opacity > dim[3])) dim = [c[0], c[1], c[2], Math.round(c[3] * (Number.isFinite(opacity) ? opacity : 1) * 1000) / 1000];
        }
        // Not really over the page: walked on as an unpainted box.
      } else if (vis && contains(vis, slot) && cs.pointerEvents !== "none" && (cs.position === "fixed" || cs.position === "absolute") && over()) {
        // An invisible catcher over the whole slot (a menu's backdrop): the
        // view must let its press through, or the menu would never close.
        block = true;
      }
      next = childClips(clips, cs, box);
      // Clipped away entirely: nothing below can show.
      if (clipsEmpty(next)) return;
    }
    if (!walksInto(el.tagName)) return;
    for (const child of Array.from(el.children)) walk(child, view, dx, dy, depth + 1, avoid, next, over);
  };
  // Each root has the node budget to itself (header).
  const walkRoot = (el: Element, view: Window, dx: number, dy: number, avoid: Element | null, over: () => boolean) => {
    nodes = 0;
    walk(el, view, dx, dy, 0, avoid, NO_CLIPS, over);
  };

  // A box the net found: a hole — but an unpainted one over the whole slot
  // is a catcher, which blocks rather than swallowing the page.
  const netHit = (hit: { box: Rect; r: number; painted: boolean }) => {
    if (!hit.painted && contains(hit.box, slot)) block = true;
    // A box over the whole slot while a scrim is already recognised IS that
    // scrim (the sample fell beside its dialog): the page is dimmed, not cut
    // out whole.
    else if (block && dim && contains(hit.box, slot)) return;
    else addHole(hit.box, hit.r);
  };

  const hostView = doc.defaultView;
  if (hostView && doc.body) {
    for (const el of Array.from(doc.body.children)) {
      if (el.contains(iframe)) continue;
      walkRoot(el, hostView, 0, 0, iframe, overInHost);
    }
    for (const el of Array.from(doc.querySelectorAll(HOST_INLINE))) walkRoot(el, hostView, 0, 0, iframe, overInHost);
  }
  if (!full && fdoc?.body && fview) {
    for (const el of Array.from(fdoc.body.children)) {
      if (slotEl && el.contains(slotEl)) continue;
      walkRoot(el, fview, frameOrigin.x, frameOrigin.y, slotEl, overInFrame);
    }
  }

  // The net: what is on top at each point, where no hole is yet.
  if (!full && hostView) {
    for (const p of samplePoints(slot)) {
      if (holes.some((h) => pointIn(p, h))) continue;
      const top = doc.elementFromPoint(p.x, p.y);
      if (!top || top === iframe) {
        if (top !== iframe || !fdoc) continue;
        const inner = fdoc.elementFromPoint(p.x - frameOrigin.x, p.y - frameOrigin.y);
        if (!inner || !slotEl || slotEl.contains(inner) || inner.contains(slotEl)) continue;
        const hit = paintedAncestor(inner, fview, slotEl);
        if (hit) netHit({ ...hit, box: translateRect(hit.box, frameOrigin.x, frameOrigin.y) });
        continue;
      }
      if (top.contains(iframe)) continue;
      const hit = paintedAncestor(top, hostView, iframe);
      if (hit) netHit(hit);
    }
  }

  if (full) return { holes: finishHoles([{ ...slot, r: 0 }], slot), block, dim };
  return { holes: finishHoles(holes, slot), block, dim };
}

function translateRect(r: Rect, dx: number, dy: number): Rect {
  return { x: r.x + dx, y: r.y + dy, width: r.width, height: r.height };
}

/** From `el` up, the first element that paints a box and does not hold
 *  `avoid` (the frame, or the slot) — else `el`'s own box, unpainted. */
function paintedAncestor(el: Element, view: Window | null, avoid: Element): { box: Rect; r: number; painted: boolean } | null {
  if (!view) return null;
  let cur: Element | null = el;
  while (cur && !cur.contains(avoid)) {
    const cs = view.getComputedStyle(cur);
    if (paintsBox(cs, cur.tagName)) {
      const b = cur.getBoundingClientRect();
      const box = { x: b.left, y: b.top, width: b.width, height: b.height };
      return { box, r: radiusOf(cs.borderTopLeftRadius, box), painted: true };
    }
    cur = cur.parentElement;
  }
  const b = el.getBoundingClientRect();
  return b.width > 0 && b.height > 0 ? { box: { x: b.left, y: b.top, width: b.width, height: b.height }, r: 0, painted: false } : null;
}

// ---- when to scan -------------------------------------------------------------

/** Frames the scan keeps running after the last change: an overlay animates
 *  in or out on a transition no DOM mutation marks. */
export const SCAN_SETTLE_FRAMES = 30;

/**
 * SCAN THIS FRAME, or reuse the last result? Scanned when something may have
 * changed — the DOM (`dirty`: a mutation, a resize, a scroll, the pointer,
 * a key), the slot (`rectChanged`) — while the last scan found anything over
 * the page (`lastCovered`: overlays move), and for SCAN_SETTLE_FRAMES frames
 * after the last of those (`quietFrames`: frames since, this one counted).
 */
export function shouldScan(s: { dirty: boolean; rectChanged: boolean; lastCovered: boolean; quietFrames: number; animating?: boolean }): boolean {
  return !!s.animating || s.dirty || s.rectChanged || s.lastCovered || s.quietFrames <= SCAN_SETTLE_FRAMES;
}

// The attributes that open, close and move the app's overlays.
const WATCHED_ATTRS = ["class", "style", "hidden", "open", "aria-hidden", "data-state", "data-open"];
const HOST_INPUT_EVENTS = ["pointermove", "pointerdown", "keydown"] as const;
// An overlay that fades or slides (a tooltip, hint, menu, toast) animates over
// many frames WITHOUT a mutation each frame, so the walk would cut its hole
// once at the start and then miss it moving into place — a stale cut, the
// "streak" left behind a tooltip. While a transition or animation is running
// (and focus moves, which opens hints), keep scanning: any of these refreshes
// a frame budget that forces a scan until the motion settles.
const HOST_MOTION_EVENTS = [
  "transitionrun", "transitionstart", "transitionend", "transitioncancel",
  "animationstart", "animationiteration", "animationend", "animationcancel",
  "focusin", "focusout",
] as const;
//: Frames to keep scanning after the last motion event (~1.5 s at 60 fps):
//: covers a long animation and its settle, and self-limits if an end is lost.
export const MOTION_SCAN_FRAMES = 90;

/**
 * THE SCAN ON CHANGE, NOT EVERY FRAME (the controller's `tick`): the full scan
 * (the walk and a net of up to NET_MAX_POINTS hit tests) runs only when
 * `shouldScan` says; otherwise the last result stands. It watches while a
 * browser tab is shown (`watch`, each frame, with the shown frame's document:
 * a new one — the frame navigated — gets a fresh observer) and stops when none
 * is (`unwatch`). Where it cannot observe (no MutationObserver) every frame
 * scans.
 */
export class ScanScheduler {
  private dirty = true;
  private key = "";
  private quiet = 0;
  private motion = 0; // frames left of forced scanning while overlays animate
  private last: Occlusion | null = null;
  private watching = false;
  private observing = false;
  private hostObs: MutationObserver | null = null;
  private frameObs: MutationObserver | null = null;
  private frameDoc: Document | null = null;
  private readonly mark = () => {
    this.dirty = true;
  };
  private readonly markMotion = () => {
    this.dirty = true;
    this.motion = MOTION_SCAN_FRAMES;
  };

  constructor(private readonly doc: Document) {}

  /** Watch the host and the shown frame's document `frameDoc`. */
  watch(frameDoc: Document | null): void {
    if (!this.watching) {
      this.watching = true;
      this.dirty = true;
      const view = this.doc.defaultView;
      view?.addEventListener("resize", this.mark);
      this.doc.addEventListener("scroll", this.mark, { capture: true, passive: true });
      for (const t of HOST_INPUT_EVENTS) this.doc.addEventListener(t, this.mark, { capture: true, passive: true });
      for (const t of HOST_MOTION_EVENTS) this.doc.addEventListener(t, this.markMotion, { capture: true, passive: true });
      this.hostObs = this.observe(this.doc);
      this.observing = this.hostObs !== null;
    }
    if (frameDoc !== this.frameDoc) {
      this.frameObs?.disconnect();
      this.frameDoc = frameDoc;
      this.frameObs = frameDoc ? this.observe(frameDoc) : null;
      this.dirty = true;
    }
  }

  /** No browser tab shown: every listener and observer goes. */
  unwatch(): void {
    if (!this.watching) return;
    this.watching = false;
    const view = this.doc.defaultView;
    view?.removeEventListener("resize", this.mark);
    this.doc.removeEventListener("scroll", this.mark, { capture: true });
    for (const t of HOST_INPUT_EVENTS) this.doc.removeEventListener(t, this.mark, { capture: true });
    for (const t of HOST_MOTION_EVENTS) this.doc.removeEventListener(t, this.markMotion, { capture: true });
    this.motion = 0;
    this.hostObs?.disconnect();
    this.frameObs?.disconnect();
    this.hostObs = null;
    this.frameObs = null;
    this.frameDoc = null;
    this.observing = false;
    this.last = null;
  }

  /** This frame's occlusion of the shown view: `scan()` run, or the last
   *  result again. `key` names the view and its slot rect: a change scans. */
  next(key: string, scan: () => Occlusion): Occlusion {
    const rectChanged = key !== this.key;
    const dirty = this.dirty || !this.observing || this.last === null;
    const lastCovered = this.last !== null && covers(this.last);
    const animating = this.motion > 0;
    if (this.motion > 0) this.motion -= 1;
    this.quiet = dirty || rectChanged || lastCovered || animating ? 0 : this.quiet + 1;
    if (this.last && !shouldScan({ dirty, rectChanged, lastCovered, quietFrames: this.quiet, animating })) return this.last;
    this.dirty = false;
    this.key = key;
    this.last = scan();
    return this.last;
  }

  private observe(target: Document): MutationObserver | null {
    const root = target.documentElement;
    if (typeof MutationObserver !== "function" || !root) return null;
    const obs = new MutationObserver(this.mark);
    obs.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: WATCHED_ATTRS });
    return obs;
  }
}
