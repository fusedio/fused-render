// THE HOME STEP'S FINISH: the picture becomes the page (owner, 2026-12-02).
// The step's right half is the user's real Home, scaled into the clips'
// window (HomeLive); Finish grows that window into the Home page itself, in
// one move, and the app is there underneath when the cover lifts.
//
// ONE THING AT A TIME, so the move never drops a frame:
//
//   move       the LIVE window grows from its rect onto the Home page's box
//              (HomeLive `homeRect`) while the control column slides out:
//              transform and opacity only, both on the compositor, and
//              nothing else runs meanwhile — no route change, no mount, no
//              clip or paint animated
//   cover      the moved wizard is copied into a body-level cover (App.tsx
//              renders the wizard and the shell as two trees, so the route
//              change unmounts every node the wizard drew): a still frame
//   leave      the wizard's own exit (`leave`): history collapsed, /home.
//              The shell mounts and loads UNDER the still frame, where a
//              busy main thread costs nothing visible
//   lift       once Home's grid is loaded and out of its skeletons (each
//              wait has a deadline), the cover fades off it (FADE_MS). The
//              preview was laid out at the page's own box, so the fade is of
//              the same tiles in the same places; a light app changes theme
//              here, once.
//
// Web Animations, not CSS: the wizard's reduced-motion block (`animation:
// none !important`) would cut a CSS version short, while here reduced motion
// is a decision taken up front — no move, the cover fades off the loaded
// Home. No window on screen (a narrow wizard, ≤860px): plain finish. Esc
// lands at once; a watchdog takes the cover down whatever happens. Keys never
// reach the page while it runs, and the wizard is inert from the press.
import { homeRect } from "./HomeLive";
import { ONBOARDING_PATH } from "./state";

const HOME_PATH = "/home";
const COLUMN_MS = 220;
const MOVE_MS = 520;
const FADE_MS = 240;
const WRITE_DEADLINE_MS = 1200;
const READY_DEADLINE_MS = 2000;
const SETTLE_DEADLINE_MS = 700;
const WATCHDOG_MS = 6000;
/** How finely the move's curve is sampled into keyframes. */
const SAMPLES = 48;

/** The move's one curve, cubic-bezier(0.2, 0, 0, 1): quick off the mark, a
 *  long settle, no overshoot. Progress at time `x` (0..1). */
function ease(x: number): number {
  const X1 = 0.2, Y1 = 0, X2 = 0, Y2 = 1;
  const at = (t: number, a: number, b: number) => 3 * (1 - t) * (1 - t) * t * a + 3 * (1 - t) * t * t * b + t * t * t;
  let lo = 0, hi = 1;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    if (at(mid, X1, X2) < x) lo = mid;
    else hi = mid;
  }
  return at((lo + hi) / 2, Y1, Y2);
}

/** What a finished leave reports: the wizard's exit, false when a leave guard
 *  kept the page. */
export type Leave = () => Promise<boolean>;

let running = false;

/** Finish setup INTO Home: `saved` is the layout write (Home must read the
 *  picked layout), `leave` the wizard's exit. Resolves once the cover is
 *  gone. A second call while one runs does nothing. */
export async function finishIntoHome(saved: Promise<unknown>, leave: Leave): Promise<void> {
  if (running) return;
  running = true;
  try {
    await run(saved, leave);
  } finally {
    running = false;
  }
}

async function run(saved: Promise<unknown>, leave: Leave): Promise<void> {
  const root = document.querySelector<HTMLElement>(".onboarding");
  const win = root?.querySelector<HTMLElement>(".ob-window") ?? null;
  const winRect = win?.getBoundingClientRect();
  const shown = !!winRect && winRect.width > 0 && winRect.height > 0;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  if (!root || !win || !winRect || !shown) {
    await settle(saved, WRITE_DEADLINE_MS);
    await leave();
    return;
  }
  const h = new Cover();
  // Inline styles the move pins on the wizard's own nodes, put back should a
  // leave guard keep the step.
  const pinned: [HTMLElement, string | null][] = [];
  const pin = (el: HTMLElement, style: Partial<CSSStyleDeclaration>) => {
    if (!pinned.some(([e]) => e === el)) pinned.push([el, el.getAttribute("style")]);
    Object.assign(el.style, style);
  };
  let left = false;
  try {
    h.mount();
    root.setAttribute("inert", "");

    // THE MOVE, on the live nodes. The window's frame is the Home page at
    // scale k; scaled by 1/k about the window's corner and moved so the
    // frame sits on the page's box, it IS the page, at the page's size.
    const column = root.querySelector<HTMLElement>(".ob-column");
    const right = root.querySelector<HTMLElement>(".ob-right");
    const frame = win.querySelector<HTMLElement>(".ob-home-live-frame");
    if (!reduced && right && frame && frame.offsetWidth > 0) {
      const fr = frame.getBoundingClientRect();
      const s = frame.offsetWidth / fr.width;
      const to = homeRect(frame.offsetWidth);
      const dx = to.left - winRect.left - s * (fr.left - winRect.left);
      const dy = to.top - winRect.top - s * (fr.top - winRect.top);
      // The window is the clip, and its shape is not the page's (it is the
      // clips' box): it lands as the whole page on any window by scaling to
      // the page's height too (sy), while the frame inside is scaled back by
      // the difference, so the picture itself only ever grows evenly. Both
      // are transforms — no layout, no repaint — and the two must agree at
      // every instant, not just at the ends, so the curve is sampled into
      // keyframes that both play linearly.
      const sy = frame.offsetHeight / winRect.height;
      const k = fr.width / frame.offsetWidth;
      const winFrames: Keyframe[] = [];
      const frameFrames: Keyframe[] = [];
      for (let i = 0; i <= SAMPLES; i++) {
        const e = ease(i / SAMPLES);
        const u = 1 + (s - 1) * e;
        const v = 1 + (sy - 1) * e;
        winFrames.push({ transform: `translate(${dx * e}px, ${dy * e}px) scale(${u}, ${v})` });
        frameFrames.push({ transform: `scale(${k}, ${(k * u) / v})` });
      }
      const end = `translate(${dx}px, ${dy}px) scale(${s}, ${sy})`;
      const frameEnd = `scale(${k}, ${(k * s) / sy})`;
      // The right half clips to itself and sits under the column: neither,
      // while its window crosses the whole wizard.
      pin(right, { overflow: "visible", zIndex: "5" });
      pin(win, { transformOrigin: "0 0", willChange: "transform" });
      pin(frame, { willChange: "transform" });
      if (column) pin(column, { willChange: "transform, opacity" });
      // The window's own dressing (corners, hairline, shadow, the fade at
      // its foot) goes as it leaves (onboarding.css `data-ob-flying`).
      root.setAttribute("data-ob-flying", "");
      await frames(1);
      const timing = { duration: MOVE_MS, easing: "linear", fill: "forwards" as const };
      const flight = h.play(win, winFrames, timing);
      h.play(frame, frameFrames, timing);
      if (column) {
        h.play(column, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateX(-32px)" }], {
          duration: COLUMN_MS,
          easing: "cubic-bezier(0.4, 0, 1, 1)",
          fill: "forwards",
        });
      }
      await flight.finished.catch(() => undefined);
      if (h.gone) return;
      // Where the animations left them, as plain styles: the copy below
      // takes styles, not running effects.
      pin(win, { transform: end, willChange: "" });
      pin(frame, { transform: frameEnd, willChange: "" });
      if (column) pin(column, { opacity: "0", willChange: "" });
    }

    await settle(saved, WRITE_DEADLINE_MS);
    if (h.gone) return;

    // THE COVER: the wizard as it stands, over it — the same pixels.
    const copy = cloneStatic(root);
    copy.classList.add("ob-handoff-wizard");
    copy.setAttribute("inert", "");
    h.el.append(copy);
    await decoded(copy);
    h.el.style.visibility = "";
    await frames(1);
    if (h.gone) return;

    // Left whatever happened to the cover meanwhile: Finish finishes.
    left = await leave();
    if (!left || h.gone) return; // a guard kept the step: it is live again (finally)
    h.watchRoute();

    // THE REAL HOME, loading under the still frame.
    const home = await h.until(() => document.querySelector<HTMLElement>("#content > .files-home"), READY_DEADLINE_MS);
    if (!home) return;
    await h.until(() => home.querySelector(".hw-stage-main"), READY_DEADLINE_MS);
    if (!h.skipped) await h.until(() => !home.querySelector('[aria-busy="true"], .skel-bar'), SETTLE_DEADLINE_MS);
    await frames(2);
    if (h.gone || h.skipped) return;

    await h.play(h.el, [{ opacity: 1 }, { opacity: 0 }], { duration: FADE_MS, easing: "ease-out", fill: "forwards" }).finished.catch(() => undefined);
  } finally {
    h.remove();
    if (!left && root.isConnected) {
      root.removeAttribute("inert");
      root.removeAttribute("data-ob-flying");
      for (const [el, style] of pinned) {
        if (style === null) el.removeAttribute("style");
        else el.setAttribute("style", style);
      }
    }
  }
}

/** The cover and everything that keeps it honest: its animations, the keys
 *  it swallows, the watchdog, and the one teardown. */
class Cover {
  readonly el = document.createElement("div");
  gone = false;
  /** Esc: land now. */
  skipped = false;
  private anims: Animation[] = [];
  private timer = 0;
  private onKey = (e: KeyboardEvent) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === "keydown" && e.key === "Escape") this.skip();
  };
  private onPop = () => this.remove();

  constructor() {
    // Not inert itself: an inert cover would let clicks through to the page.
    // Its contents are (the copies' buttons and links), so every click lands
    // on the cover and does nothing.
    this.el.className = "ob-handoff";
    this.el.setAttribute("aria-hidden", "true");
    this.el.style.visibility = "hidden";
  }

  mount() {
    document.body.append(this.el);
    // The wizard's own keys (Enter = Finish again, Escape = exit) and the
    // page's under it are off while the cover is up.
    window.addEventListener("keydown", this.onKey, true);
    window.addEventListener("keyup", this.onKey, true);
    (document.activeElement as HTMLElement | null)?.blur?.();
    this.timer = window.setTimeout(() => this.remove(), WATCHDOG_MS);
  }

  /** Once Home is the page: a Back or Forward from here is the reader
   *  leaving, and the cover goes with them. */
  watchRoute() {
    if (!this.gone) window.addEventListener("popstate", this.onPop);
  }

  play(el: Element, frames: Keyframe[], timing: KeyframeAnimationOptions): Animation {
    const a = el.animate(frames, timing);
    this.anims.push(a);
    if (this.skipped || this.gone) a.finish();
    return a;
  }

  skip() {
    this.skipped = true;
    for (const a of this.anims) if (a.playState === "running") a.finish();
  }

  /** `test()`'s first truthy answer, polled each frame, or null at the
   *  deadline, on Esc for a settle-wait, or once the cover is gone or the
   *  route is neither the wizard nor Home. */
  async until<T>(test: () => T, deadline: number): Promise<T | null> {
    const end = performance.now() + deadline;
    for (;;) {
      if (this.gone) return null;
      if (location.pathname !== ONBOARDING_PATH && location.pathname !== HOME_PATH) {
        this.remove();
        return null;
      }
      const v = test();
      if (v) return v;
      if (performance.now() >= end) return null;
      await frames(1);
    }
  }

  remove() {
    if (this.gone) return;
    this.gone = true;
    window.clearTimeout(this.timer);
    window.removeEventListener("keydown", this.onKey, true);
    window.removeEventListener("keyup", this.onKey, true);
    window.removeEventListener("popstate", this.onPop);
    for (const a of this.anims) a.cancel();
    this.el.remove();
  }
}

/** `p` settled, or `ms` gone — whichever is first. Never rejects. */
function settle(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = window.setTimeout(resolve, ms);
    p.then(
      () => resolve(),
      () => resolve(),
    ).finally(() => window.clearTimeout(t));
  });
}

function frames(n: number): Promise<void> {
  return new Promise((resolve) => {
    const step = () => (--n <= 0 ? resolve() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  });
}

/** The copy's images that the original had painted, decoded (or 100ms): a
 *  copy must not paint a frame with a blank icon where the original had one.
 *  One the original never loaded (lazy, broken) is not waited for. */
function decoded(el: Element): Promise<void> {
  const imgs = Array.from(el.querySelectorAll<HTMLImageElement>("img[data-ob-painted]"));
  return settle(Promise.all(imgs.map((i) => i.decode().catch(() => undefined))), 100);
}

/** A deep copy that is a PICTURE: no ids (the page's own stay unique), no
 *  focus targets, field values and scroll offsets as they were, a canvas's
 *  pixels copied, and a frame or video (which would load again) left as its
 *  box. */
function cloneStatic(src: HTMLElement): HTMLElement {
  const out = src.cloneNode(true) as HTMLElement;
  const from = [src, ...Array.from(src.querySelectorAll<HTMLElement>("*"))];
  const to = [out, ...Array.from(out.querySelectorAll<HTMLElement>("*"))];
  for (let i = 0; i < to.length; i++) {
    const a = from[i];
    const b = to[i];
    b.removeAttribute("id");
    b.removeAttribute("autofocus");
    if (a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement) (b as HTMLInputElement).value = a.value;
    if (a instanceof HTMLImageElement && a.complete && a.naturalWidth > 0) {
      b.setAttribute("data-ob-painted", "");
      b.setAttribute("loading", "eager");
    }
    if (a instanceof HTMLCanvasElement && b instanceof HTMLCanvasElement) {
      try {
        b.getContext("2d")?.drawImage(a, 0, 0);
      } catch {
        // A tainted canvas stays blank.
      }
    } else if (a instanceof HTMLIFrameElement || a instanceof HTMLVideoElement) {
      const stand = document.createElement("div");
      stand.className = b.className;
      stand.setAttribute("style", b.getAttribute("style") ?? "");
      const r = a.getBoundingClientRect();
      Object.assign(stand.style, { width: px(r.width), height: px(r.height) });
      b.replaceWith(stand);
    }
  }
  // Offsets apply once the copy is in the document: restored a frame later.
  const scrolled = from.flatMap((a, i) => (a.scrollTop || a.scrollLeft ? [[to[i], a.scrollTop, a.scrollLeft] as const] : []));
  if (scrolled.length) {
    requestAnimationFrame(() => {
      for (const [b, top, left] of scrolled) {
        b.scrollTop = top;
        b.scrollLeft = left;
      }
    });
  }
  return out;
}

function px(n: number): string {
  return `${n}px`;
}
