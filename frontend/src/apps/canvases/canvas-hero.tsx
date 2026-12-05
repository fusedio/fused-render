// The card -> canvas open transition.
//
// A click on a card lifts its sketch into a "hero" layer on document.body
// (it outlives the catalog's unmount on the SPA route change) and grows it,
// in one motion, from the card's thumb to where the canvas page's workbench
// frame will stand — the camera moving from the card's fit to the fit the
// ghost (canvas.toml view, ghost=1) and the workbench open with, the ghost's
// 48px name bar fading in. It then stands in for the ghost while the sync
// starts and the page mounts, and leaves the moment the ghost has drawn
// (same geometry, so the swap is invisible), or the page says its wait is
// over another way (HERO_RELEASE_EVENT: the workbench said hello, an error,
// another process owns the canvas), or after TIMEOUT_MS.
import { createRoot, type Root } from "react-dom/client";
import { useId } from "react";
import type { CanvasSketch as Sketch } from "./api";
import {
  CARD_DOT_COLOR,
  CARD_DOT_GAP,
  SKETCH_FONT,
  SKETCH_W,
  SketchDefs,
  SketchWorld,
  gridFor,
  sketchCardCamera,
  sketchGhostCamera,
  type SketchCamera,
} from "./CanvasSketch";

export const HERO_ATTR = "data-canvas-hero";
export const FRAME_BOX_ATTR = "data-canvas-frame-box";
/** Dispatched on window by the canvas page when it has something of its own
 *  to show (the workbench, an error, the takeover notice): the hero leaves. */
export const HERO_RELEASE_EVENT = "fused-canvas-hero-release";

const GROW_MS = 480;
const RETARGET_MS = 220;
const LEAVE_MS = 200;
const TIMEOUT_MS = 15000;
const HEAD_PX = 48;
const BOX_KEY = "fused.canvasHero.box";

type Box = { left: number; top: number; width: number; height: number };
type Insets = { top: number; right: number; bottom: number; left: number };

// cubic-bezier(.5, 0, .15, 1): eases out of the card (no jump on the first
// frames), moves decisively mid-way, settles softly.
function bezier(x1: number, y1: number, x2: number, y2: number) {
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const sx = (t: number) => ((ax * t + bx) * t + cx) * t;
  const sy = (t: number) => ((ay * t + by) * t + cy) * t;
  const dx = (t: number) => (3 * ax * t + 2 * bx) * t + cx;
  return (x: number) => {
    let t = x;
    for (let i = 0; i < 8; i++) {
      const e = sx(t) - x;
      const d = dx(t);
      if (Math.abs(e) < 1e-5 || Math.abs(d) < 1e-6) break;
      t -= e / d;
    }
    return sy(Math.min(1, Math.max(0, t)));
  };
}
const ease = bezier(0.5, 0, 0.15, 1);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const lerpCam = (a: SketchCamera, b: SketchCamera, t: number): SketchCamera => ({
  z: lerp(a.z, b.z, t),
  tx: lerp(a.tx, b.tx, t),
  ty: lerp(a.ty, b.ty, t),
});

// Where the workbench frame will be: last seen box's insets from the
// viewport, else a guess (the sync strip above it).
function guessBox(): Box {
  let ins: Insets = { top: 41, right: 0, bottom: 0, left: 0 };
  try {
    const raw = sessionStorage.getItem(BOX_KEY);
    if (raw) ins = JSON.parse(raw) as Insets;
  } catch {
    /* no storage */
  }
  const vw = window.innerWidth, vh = window.innerHeight;
  return { left: ins.left, top: ins.top, width: vw - ins.left - ins.right, height: vh - ins.top - ins.bottom };
}
function rememberBox(b: Box) {
  try {
    const vw = window.innerWidth, vh = window.innerHeight;
    sessionStorage.setItem(
      BOX_KEY,
      JSON.stringify({ top: b.top, left: b.left, right: vw - b.left - b.width, bottom: vh - b.top - b.height }),
    );
  } catch {
    /* no storage */
  }
}
const boxOf = (el: Element): Box => {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
};
const sameBox = (a: Box, b: Box) =>
  Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1 && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;

function HeroArt({ sketch, name, box, zoom }: { sketch: Sketch; name: string; box: Box; zoom: number }) {
  const uid = "hero" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  return (
    <>
      <svg
        className="hero-svg"
        width={box.width}
        height={box.height}
        style={{ position: "absolute", left: 0, top: 0, display: "block" }}
        aria-hidden
      >
        <defs>
          <pattern id={`${uid}-d`} patternUnits="userSpaceOnUse">
            <circle fill="rgba(255,255,255,0.15)" />
          </pattern>
          <pattern id={`${uid}-l`} patternUnits="userSpaceOnUse">
            <path stroke="rgba(255,255,255,0.10)" strokeWidth={1} fill="none" />
          </pattern>
          {/* The card's fixed dot grid: the hero starts on it and lets it go
              as the page's own backgrounds come in. */}
          <pattern id={`${uid}-c`} patternUnits="userSpaceOnUse">
            <circle fill={CARD_DOT_COLOR} />
          </pattern>
          <SketchDefs uid={uid} shimmer />
        </defs>
        <rect className="hero-card-dots" width="100%" height="100%" fill={`url(#${uid}-c)`} />
        <g className="hero-page-grid" opacity={0}>
          <rect width="100%" height="100%" fill={`url(#${uid}-d)`} />
          <rect width="100%" height="100%" fill={`url(#${uid}-l)`} />
        </g>
        <g className="hero-world" fontFamily={SKETCH_FONT}>
          <SketchWorld sketch={sketch} uid={uid} zoom={zoom} shimmer />
        </g>
      </svg>
      <div
        className="hero-head"
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          right: 0,
          height: HEAD_PX,
          display: "flex",
          alignItems: "center",
          padding: "0 16px 0 74px",
          boxSizing: "border-box",
          background: "#141414",
          color: "rgba(255, 255, 255, 0.85)",
          fontFamily: SKETCH_FONT,
          fontSize: 20,
          fontWeight: 300,
          whiteSpace: "nowrap",
          overflow: "hidden",
          opacity: 0,
        }}
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{name.replace(/_/g, " ")}</span>
      </div>
    </>
  );
}

let active: { cancel: () => void; name: string; up: () => boolean } | null = null;

/** Drop the hero, if one is up (an open that failed, or one that went to
 *  another tab). */
export function cancelCanvasHero() {
  active?.cancel();
}

/** A hero is growing into (or standing for) canvas `name`: its open should
 *  stay in this tab (router `navigateUrl` `stay`), where the hero is. */
export function canvasHeroFor(name: string): boolean {
  return active !== null && active.name === name && active.up();
}

/** Lift `thumb`'s sketch into the hero and grow it to the canvas frame.
 *  Returns a cancel (an open that failed: the hero fades out). `onDone`:
 *  the hero is gone, for whatever reason. */
export function launchCanvasHero(opts: { thumb: HTMLElement; sketch: Sketch; name: string; onDone?: () => void }) {
  active?.cancel();
  const { thumb, sketch, name, onDone } = opts;
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

  const host = document.createElement("div");
  host.setAttribute(HERO_ATTR, "grow");
  host.style.cssText = "position:fixed;inset:0;z-index:2147483000;pointer-events:none;";
  // The page behind fades to the canvas page's ground, so nothing of the
  // catalog shows round the growing canvas; it lifts once the canvas page
  // has mounted (its strip must show).
  const backdrop = document.createElement("div");
  const pageBg = getComputedStyle(document.body).backgroundColor || "#141414";
  // It takes the pointer while the catalog is under it: the cards it hides
  // must not take clicks.
  backdrop.style.cssText = `position:absolute;inset:0;background:${pageBg};opacity:0;pointer-events:auto;`;
  // Once the canvas page is under the hero, its frame box (the ghost, the
  // frame's loading line) stays covered until the clip has grown over all
  // of it.
  const cover = document.createElement("div");
  cover.style.cssText = `position:absolute;background:${pageBg};display:none;`;
  const hero = document.createElement("div");
  hero.style.cssText = "position:absolute;overflow:hidden;background:#141414;will-change:clip-path;";
  host.append(backdrop, cover, hero);
  document.body.append(host);

  const svgEl = thumb.querySelector("svg") ?? thumb;
  const from = boxOf(svgEl);
  let box = guessBox();
  const place = (b: Box) => {
    hero.style.left = `${b.left}px`;
    hero.style.top = `${b.top}px`;
    hero.style.width = `${b.width}px`;
    hero.style.height = `${b.height}px`;
  };
  place(box);

  const ghostCam = (b: Box): SketchCamera => {
    const c = sketchGhostCamera(sketch, b.width, b.height - HEAD_PX);
    return { z: c.z, tx: c.tx, ty: c.ty + HEAD_PX };
  };
  let endCam = ghostCam(box);
  const card = sketchCardCamera(sketch);
  const s = from.width / SKETCH_W;
  const cardCam = (b: Box): SketchCamera => ({
    z: card.z * s,
    tx: from.left - b.left + card.tx * s,
    ty: from.top - b.top + card.ty * s,
  });

  const root: Root = createRoot(hero);
  const render = (b: Box, zoom: number) =>
    root.render(<HeroArt sketch={sketch} name={name} box={b} zoom={zoom} />);
  render(box, endCam.z);

  // One frame of the morph: clip, camera, grid, bar, shimmer.
  // `e`: how far along the grid's origin is, from the card's svg corner to
  // the ghost stage's (below its bar): each draws its backgrounds from its
  // own corner.
  const setFrame = (b: Box, cam: SketchCamera, clip: number, head: number, shim: number, e = clip) => {
    const svg = hero.querySelector("svg.hero-svg");
    if (!svg) return;
    const world = svg.querySelector("g.hero-world");
    world?.setAttribute("transform", `translate(${cam.tx} ${cam.ty}) scale(${cam.z})`);
    const ox = lerp(from.left - b.left, 0, e);
    const oy = lerp(from.top - b.top, HEAD_PX, e);
    const g0 = gridFor({ z: cam.z, tx: cam.tx - ox, ty: cam.ty - oy });
    const g = { ...g0, dx: g0.dx + ox, dy: g0.dy + oy, lx: g0.lx + ox, ly: g0.ly + oy };
    const [dots, lines, cardDots] = svg.querySelectorAll("pattern");
    // The card's grid, pinned to the card's svg corner at the card's scale.
    const cg = CARD_DOT_GAP * s;
    cardDots.setAttribute("x", String(from.left - b.left));
    cardDots.setAttribute("y", String(from.top - b.top));
    cardDots.setAttribute("width", String(cg));
    cardDots.setAttribute("height", String(cg));
    const cc = cardDots.querySelector("circle")!;
    cc.setAttribute("cx", String(s));
    cc.setAttribute("cy", String(s));
    cc.setAttribute("r", String(0.8 * s));
    svg.querySelector(".hero-card-dots")?.setAttribute("opacity", String(1 - e));
    svg.querySelector(".hero-page-grid")?.setAttribute("opacity", String(e));
    dots.setAttribute("x", String(g.dx));
    dots.setAttribute("y", String(g.dy));
    dots.setAttribute("width", String(g.gap));
    dots.setAttribute("height", String(g.gap));
    dots.setAttribute("patternTransform", `translate(-${g.dotOff},-${g.dotOff})`);
    const c = dots.querySelector("circle")!;
    c.setAttribute("cx", String(g.dotR));
    c.setAttribute("cy", String(g.dotR));
    c.setAttribute("r", String(g.dotR));
    lines.setAttribute("x", String(g.lx));
    lines.setAttribute("y", String(g.ly));
    lines.setAttribute("width", String(g.lineGap));
    lines.setAttribute("height", String(g.lineGap));
    lines.setAttribute("patternTransform", `translate(-${g.lineOff},-${g.lineOff})`);
    lines
      .querySelector("path")!
      .setAttribute("d", `M${g.lineGap / 2} 0 V${g.lineGap} M0 ${g.lineGap / 2} H${g.lineGap}`);
    // clip: 0 = the card's thumb, 1 = the whole box.
    const t = from.top - b.top, l = from.left - b.left;
    const r = b.left + b.width - (from.left + from.width);
    const bt = b.top + b.height - (from.top + from.height);
    const k = 1 - clip;
    hero.style.clipPath = `inset(${t * k}px ${r * k}px ${bt * k}px ${l * k}px round ${4 * k}px)`;
    const headEl = hero.querySelector<HTMLElement>(".hero-head");
    if (headEl) headEl.style.opacity = String(head);
    (svg as SVGElement).style.setProperty("--sketch-shimmer", String(shim));
  };

  // Hide the card's own thumb: the hero stands exactly on it.
  const thumbVis = thumb.style.visibility;
  thumb.style.visibility = "hidden";

  let raf = 0;
  let done = false;
  let grown = false;
  const start = performance.now();
  const grow = (now: number) => {
    const p = reduce ? 1 : Math.min(1, (now - start) / GROW_MS);
    const e = ease(p);
    setFrame(box, lerpCam(cardCam(box), endCam, e), e, Math.max(0, (p - 0.45) / 0.55), Math.max(0, (p - 0.3) / 0.7));
    if (!mounted) backdrop.style.opacity = String(Math.min(1, p * 3));
    if (p < 1) raf = requestAnimationFrame(grow);
    else {
      grown = true;
      if (!done) host.setAttribute(HERO_ATTR, "hold");
      if (pendingBox) retarget(pendingBox);
    }
  };
  // createRoot renders asynchronously: wait a frame for the SVG, then run.
  requestAnimationFrame(() => {
    setFrame(box, cardCam(box), 0, 0, 0);
    raf = requestAnimationFrame(grow);
  });

  // The canvas page mounted: its frame box is the real target.
  let pendingBox: Box | null = null;
  let retargetRaf = 0;
  // A retarget is easing the hero to the real box: it does not cover that
  // box yet (the cover stays, the hero does not leave).
  let retargeting = false;
  const retarget = (to: Box) => {
    pendingBox = null;
    cancelAnimationFrame(retargetRaf);
    retargeting = false;
    if (sameBox(to, box)) return;
    retargeting = true;
    const fromBox = box;
    const toCam = ghostCam(to);
    const t0 = performance.now();
    // The svg is drawn at the larger of the two sizes for the move.
    box = to;
    endCam = toCam;
    render(
      { ...to, width: Math.max(fromBox.width, to.width), height: Math.max(fromBox.height, to.height) },
      toCam.z,
    );
    const step = (now: number) => {
      const p = reduce ? 1 : Math.min(1, (now - t0) / RETARGET_MS);
      const e = ease(p);
      const b: Box = {
        left: lerp(fromBox.left, to.left, e),
        top: lerp(fromBox.top, to.top, e),
        width: lerp(fromBox.width, to.width, e),
        height: lerp(fromBox.height, to.height, e),
      };
      place(b);
      setFrame(b, p < 1 ? ghostCam(b) : toCam, 1, 1, 1);
      if (p < 1) retargetRaf = requestAnimationFrame(step);
      else {
        render(to, toCam.z);
        retargeting = false;
      }
    };
    retargetRaf = requestAnimationFrame(step);
  };

  let mounted = false;
  let lifted = false;
  // Every frame: a slower poll lets the frame box show uncovered for a frame.
  let watchRaf = 0;
  const watch = () => {
    watchRaf = requestAnimationFrame(watch);
    if (done) return;
    const el = document.querySelector(`[${FRAME_BOX_ATTR}]`);
    // The canvas page came and went (its Back before it was ready): there
    // is nothing left to stand in for.
    if (!el) {
      if (mounted) leave("gone");
      return;
    }
    const b = boxOf(el);
    if (b.width < 10 || b.height < 10) return;
    if (!mounted) {
      // The catalog is gone: the backdrop has nothing left to hide, and the
      // page's strip should show at once (only its frame box stays covered).
      mounted = true;
      rememberBox(b);
      backdrop.style.pointerEvents = "none";
      if (reduce) backdrop.style.opacity = "0";
      else
        backdrop.animate([{ opacity: backdrop.style.opacity }, { opacity: 0 }], {
          duration: 120,
          easing: "ease-out",
          fill: "forwards",
        });
    }
    if (!lifted) {
      cover.style.display = "block";
      cover.style.left = `${b.left}px`;
      cover.style.top = `${b.top}px`;
      cover.style.width = `${b.width}px`;
      cover.style.height = `${b.height}px`;
    }
    if (!sameBox(b, box)) {
      if (grown) retarget(b);
      else pendingBox = b;
    }
    // The cover goes once the hero covers the whole frame box: grown, and
    // at that box (not still easing to it).
    if (grown && !retargeting && !pendingBox && sameBox(b, box) && !lifted) {
      lifted = true;
      cover.remove();
    }
  };
  watchRaf = requestAnimationFrame(watch);

  const leave = (why: string) => {
    if (done) return;
    done = true;
    host.setAttribute(HERO_ATTR, `leave:${why}`);
    const finish = () => {
      cancelAnimationFrame(raf);
      cancelAnimationFrame(retargetRaf);
      cancelAnimationFrame(watchRaf);
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      window.removeEventListener(HERO_RELEASE_EVENT, onRelease);
      root.unmount();
      host.remove();
      if (thumb.isConnected) thumb.style.visibility = thumbVis;
      if (active?.cancel === cancel) active = null;
      onDone?.();
    };
    const run = () => {
      if (reduce) return finish();
      host.animate([{ opacity: 1 }, { opacity: 0 }], { duration: LEAVE_MS, easing: "ease-out", fill: "forwards" })
        .finished.then(finish, finish);
    };
    // Never leave mid-grow or mid-retarget: the swap would show a jump.
    // (A page gone has nothing to swap with: go now.)
    const ready = () => why === "gone" || (grown && !retargeting);
    const wait = () => (ready() ? requestAnimationFrame(() => requestAnimationFrame(run)) : requestAnimationFrame(wait));
    wait();
  };

  const suffix = `/${name}/canvas.toml`;
  const onMessage = (ev: MessageEvent) => {
    if (ev.origin !== window.location.origin) return;
    const d = ev.data as { type?: string; state?: string; file?: string } | null;
    if (!d || d.type !== "fused-canvas-ghost" || typeof d.file !== "string" || !d.file.endsWith(suffix)) return;
    if (d.state === "ready") leave("ghost");
    else if (d.state === "failed") leave("ghost-failed");
  };
  const onRelease = () => leave("release");
  window.addEventListener("message", onMessage);
  window.addEventListener(HERO_RELEASE_EVENT, onRelease);
  const timer = window.setTimeout(() => leave("timeout"), TIMEOUT_MS);

  const cancel = () => leave("cancel");
  active = { cancel, name, up: () => !done };
  return cancel;
}
