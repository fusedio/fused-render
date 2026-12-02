// THE HOME STEP'S FINISH: the picture becomes the page (owner, 2026-12-02).
// The step's right half is the user's real Home, scaled into the clips'
// window (HomeLive); Finish grows that window into the Home page itself, in
// one move, and the app is there underneath when it lands.
//
// WHY AN OVERLAY OF CLONES. App.tsx renders the wizard and the shell as two
// different trees, so the route change that brings Home unmounts every node
// the wizard drew. What survives it is a STATIC COPY: at the press, the whole
// wizard is cloned into a body-level cover (identical pixels, the live
// wizard untouched underneath until the route changes), and every motion
// plays on the copies. Web Animations, not CSS: the wizard's reduced-motion
// block (`animation: none !important`) and the app's own would cut a CSS
// version short, while here reduced motion is a decision taken up front.
//
//   press      the cover goes up; the control column slides out left
//              (COLUMN_MS) while the layout write settles (WRITE_DEADLINE_MS)
//   leave      the wizard's own exit (`leave`): history collapsed, /home
//   wait       the real Home under the cover until its grid is loaded and
//              its tiles are out of their skeletons (READY/SETTLE deadlines);
//              it is held invisible meanwhile
//   move       the window (G) flies from its rect to the real Home's box,
//              measured off the page (MOVE_MS, one curve, transform only);
//              its corners, hairline and shadow ease away, the preview
//              crossfades into a copy of the REAL Home taken just now, and
//              the wizard's backdrop fades off the shell's chrome
//   land       the copy sits on the page at identity, so the hold is dropped
//              and the copy fades (HANDOFF_MS) over identical pixels
//
// ONE PICTURE ALL THE WAY. The preview is laid out at the page's own box
// (HomeLive `homeBox`), so the crossfade into the copy is of the same text in
// the same places. Should the page come up another size after all (a shell
// the prediction does not know), the preview is swapped for the copy at the
// move's start instead: a cut, never two layouts overlapping. The copy wears
// the preview's dark palette while it flies, so a light app changes theme
// once, as it lands (THEME_MS), never mid-move.
//
// Reduced motion: no column, no move — the cover fades off the loaded Home.
// No window on screen (a narrow wizard, ≤860px): plain finish, no cover. Esc
// during it lands at once; every wait has a deadline and a watchdog takes
// the cover down whatever happens, so nothing can leave it stuck. Keys and
// clicks never reach the page under the cover.
import { ONBOARDING_PATH } from "./state";

const HOME_PATH = "/home";
const COLUMN_MS = 200;
const MOVE_MS = 560;
const HANDOFF_MS = 120;
const THEME_MS = 240;
const FADE_MS = 220;
const WRITE_DEADLINE_MS = 1200;
const READY_DEADLINE_MS = 2000;
const SETTLE_DEADLINE_MS = 700;
const WATCHDOG_MS = 6000;
/** The move's one curve: still at the start, a long settle, no overshoot. */
const EASE = "cubic-bezier(0.2, 0, 0, 1)";
/** The window's left corners (onboarding.css `.ob-window`). */
const RADIUS = 16;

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
  if (!root || !shown) {
    await settle(saved, WRITE_DEADLINE_MS);
    await leave();
    return;
  }
  const move = !reduced;
  const h = new Cover();
  try {
    // THE COVER: the wizard as it is, over it. Shown once its images are
    // decoded, so it never paints a frame with an empty icon; the live
    // wizard under it is the same picture meanwhile.
    const wizard = cloneStatic(root);
    wizard.classList.add("ob-handoff-wizard");
    wizard.setAttribute("inert", "");
    h.el.append(wizard);
    h.mount();
    await decoded(wizard);
    h.el.style.visibility = "";
    const column = wizard.querySelector<HTMLElement>(".ob-column");
    const out =
      move && column
        ? h.play(column, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateX(-24px)" }], {
            duration: COLUMN_MS,
            easing: "cubic-bezier(0.4, 0, 1, 1)",
            fill: "forwards",
          })
        : null;

    await settle(saved, WRITE_DEADLINE_MS);
    // Left whatever happened to the cover meanwhile: Finish finishes.
    if (!(await leave()) || h.gone) return; // a guard kept the step: it is live under the cover
    h.watchRoute();

    // THE REAL HOME, under the cover. Held invisible while the window flies
    // (the wizard's backdrop fades off the shell, and the page must not show
    // through it in its final place before the window gets there).
    const home = await h.until(() => document.querySelector<HTMLElement>("#content > .files-home"), READY_DEADLINE_MS);
    if (!home) return;
    const hold = move ? h.play(home, [{ opacity: 0 }, { opacity: 0 }], { duration: WATCHDOG_MS, fill: "forwards" }) : null;
    await h.until(() => home.querySelector(".hw-stage-main"), READY_DEADLINE_MS);
    if (!h.skipped) await h.until(() => !home.querySelector('[aria-busy="true"], .skel-bar'), SETTLE_DEADLINE_MS);
    await frames(2);
    // The column is gone before the window moves: one thing at a time.
    await out?.finished.catch(() => undefined);
    if (h.gone) return;

    if (!move || h.skipped || !win || !winRect) {
      hold?.cancel();
      if (!h.skipped) await h.play(h.el, [{ opacity: 1 }, { opacity: 0 }], { duration: FADE_MS, easing: "ease-out", fill: "forwards" }).finished;
      return;
    }

    // THE MOVE. G is laid out at the real Home's box and starts transformed
    // onto the window's rect (k0: the window's on-screen width over Home's),
    // so where it lands is identity — the page's own pixels, by construction.
    // M clips it to the window's shape (its height, its rounded left corners)
    // and opens to the whole box; K is the window's hairline and shadow.
    const box = home.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return;
    const onScreen = Math.min(winRect.right, window.innerWidth) - winRect.left;
    const k0 = onScreen / box.width;
    const winH = winRect.height / k0;
    const tall = Math.max(box.height, winH);
    const r = RADIUS / k0;
    // Read off the cover's copies: the wizard's own nodes are unmounted now.
    const palette = getComputedStyle(wizard);
    const line = palette.getPropertyValue("--ob-window-line").trim();
    const shadow = palette.getPropertyValue("--ob-shadow-rgb").trim();

    const g = div("ob-handoff-g", { left: px(box.left), top: px(box.top), width: px(box.width), height: px(tall) });
    g.setAttribute("inert", "");
    const k = div("ob-handoff-k", {
      width: px(box.width),
      height: px(winH),
      borderRadius: `${r}px 0 0 ${r}px`,
      boxShadow: `0 ${24 / k0}px ${70 / k0}px rgba(${shadow}, 0.6), 0 0 0 ${1 / k0}px ${line}`,
    });
    // The preview's layer (the dark palette it pins) and its Home frame.
    const winInCover = wizard.querySelector<HTMLElement>(".ob-window");
    const live = winInCover?.querySelector<HTMLElement>(".ob-home-live") ?? null;
    const frame = live?.querySelector<HTMLElement>(".ob-home-live-frame") ?? null;
    const same = !!frame && Math.abs(frame.offsetWidth - box.width) < 0.5 && Math.abs(frame.offsetHeight - box.height) < 0.5;
    const pageBg = pageBackground(home);
    const liveBg = live ? getComputedStyle(live).backgroundColor : pageBg;
    const m = div("ob-handoff-m", { background: liveBg });
    // The real Home, copied now that it has loaded: what G lands as, in the
    // preview's palette (the page's type, the preview's colours).
    const real = div("ob-handoff-real", { width: px(box.width), height: px(box.height) });
    if (live) real.setAttribute("style", live.getAttribute("style") ?? "");
    Object.assign(real.style, { width: px(box.width), height: px(box.height), ...inherited(home.parentElement ?? home) });
    if (frame) Object.assign(real.style, { color: getComputedStyle(frame).color, colorScheme: getComputedStyle(live!).colorScheme });
    real.append(cloneStatic(home));
    // The window as it was at the press, at its own size in G's units (the
    // wizard's palette and `.onboarding` scope come with it).
    const pic = div("onboarding ob-handoff-pic", {});
    pic.setAttribute("style", root.getAttribute("style") ?? "");
    const shot = cloneStatic(winInCover ?? win);
    // Its own hairline and shadow are K's job (M would clip them anyway).
    Object.assign(shot.style, { position: "absolute", left: "0", top: "0", width: px(winRect.width), height: px(winRect.height), transform: `scale(${1 / k0})`, transformOrigin: "0 0", boxShadow: "none" });
    pic.append(shot);
    m.append(real, pic);
    // THE ONE PART DRAWN OTHERWISE: the preview's search box is a static
    // stand-in (the live one claims the page's typing), not the page's box.
    // The page's own is laid over the picture from the first frame — a cut
    // on that one tile, never two boxes crossfading. Another copy of the
    // page, hidden but for that tile, so it keeps every rule its place in
    // Home gives it; its own background hides the stand-in under it.
    const search = same ? cloneStatic(home) : null;
    const box0 = search?.querySelector<HTMLElement>(".hw-widget.is-search");
    if (search && box0) {
      const over = real.cloneNode(false) as HTMLElement;
      over.style.visibility = "hidden";
      Object.assign(box0.style, { visibility: "visible", background: liveBg });
      over.append(search);
      m.append(over);
    }
    g.append(k, m);
    g.style.visibility = "hidden";
    h.el.append(g);
    await decoded(g);
    if (h.gone) return;
    g.style.visibility = "";
    if (winInCover) winInCover.style.visibility = "hidden";

    const timing = { duration: MOVE_MS, easing: EASE, fill: "forwards" as const };
    const flight = h.play(g, [{ transform: `translate(${winRect.left - box.left}px, ${winRect.top - box.top}px) scale(${k0})` }, { transform: "none" }], timing);
    h.play(m, [{ clipPath: `inset(0 0 ${tall - winH}px 0 round ${r}px 0 0 ${r}px)` }, { clipPath: `inset(0 0 ${tall - box.height}px 0 round 0px)` }], timing);
    h.play(k, [{ opacity: 1 }, { opacity: 0 }], { duration: MOVE_MS * 0.35, easing: "ease-out", fill: "forwards" });
    // Early and short (~100ms): the window's own dressing (its bottom fade)
    // gives way to the page. The same layout, so the same text in the same
    // places; laid out otherwise, a cut on the move's first frame.
    const swap = same
      ? [{ opacity: 1 }, { opacity: 1, offset: 0.02 }, { opacity: 0, offset: 0.2 }, { opacity: 0 }]
      : [{ opacity: 0 }, { opacity: 0 }];
    h.play(pic, swap, { duration: MOVE_MS, fill: "forwards" });
    h.play(wizard, [{ opacity: 1 }, { opacity: 0 }], { duration: MOVE_MS * 0.75, easing: "ease-out", fill: "forwards" });
    await flight.finished.catch(() => undefined);
    if (h.gone) return;

    // LANDED: the copy is on the page's own pixels. The page shows, and the
    // copy fades over it (a tile that ticked meanwhile is not a jump); in a
    // light app this is the one change of theme, a little longer.
    hold?.cancel();
    const handoff = liveBg === pageBg ? HANDOFF_MS : THEME_MS;
    if (!h.skipped) await h.play(g, [{ opacity: 1 }, { opacity: 0 }], { duration: handoff, easing: "ease-out", fill: "forwards" }).finished.catch(() => undefined);
  } finally {
    h.remove();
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

/** The first opaque background behind `el`: what the page paints under Home. */
function pageBackground(el: HTMLElement): string {
  for (let e: HTMLElement | null = el; e; e = e.parentElement) {
    const bg = getComputedStyle(e).backgroundColor;
    if (bg && bg !== "transparent" && !/rgba\(.*,\s*0\)$/.test(bg)) return bg;
  }
  return getComputedStyle(document.body).backgroundColor;
}

/** The text styles Home inherits from its place in the shell, for its copy. */
function inherited(el: HTMLElement): Partial<CSSStyleDeclaration> {
  const cs = getComputedStyle(el);
  return {
    color: cs.color,
    fontFamily: cs.fontFamily,
    fontSize: cs.fontSize,
    fontWeight: cs.fontWeight,
    lineHeight: cs.lineHeight,
    letterSpacing: cs.letterSpacing,
    colorScheme: cs.colorScheme,
  };
}

function div(className: string, style: Partial<CSSStyleDeclaration>): HTMLDivElement {
  const d = document.createElement("div");
  d.className = className;
  Object.assign(d.style, style);
  return d;
}

function px(n: number): string {
  return `${n}px`;
}
