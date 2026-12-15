// One canvas on the catalog page — a port of the hosted workbench home's
// recents card (application client: `CollectionCardComponent` as
// `home-page-home-recent.tsx` configures it), so the two gardens show the same
// card for the same canvas:
//
//   - a 10px-padded plate with a hairline border that brightens on hover, lifts
//     2px and casts a shadow;
//   - a 16:9 thumb: the uploaded preview, else the canvas drawn as the
//     canvas page draws it, from its local canvas.toml (clone or mirror
//     copy) (CanvasSketch; an older-format sketch counts as none), else one dark map tile
//     per UDF in the grid shape the count rounds up into, else "No UDFs
//     present in the canvas";
//   - overlay actions, each fading in on hover: share link + favourite star top
//     right (the star stays up while starred), delete + open-in-new-tab bottom
//     right;
//   - a 14px weight-300 title (underscores shown as spaces) that middle-
//     truncates at rest and marquees back and forth on hover, with the UDF
//     count beside it on hover only;
//   - a spinner scrim while the canvas is being cloned to open.
//
// `readOnly` draws a team or public canvas (the page's Team and Public tabs):
// the same card without delete, star or open-in-new-tab, one "Make a copy"
// hover action in their place, and every open path (click, modified click,
// Enter, the action) is `onOpen` — which copies the canvas into the account
// and opens the copy, as the hosted home's click on such a card does.
//
// The whole card is a link (an anchor under the actions): a plain click opens
// in place, a modified click opens a new window — for a canvas not cloned yet
// the new-window path clones first, since its workspace page cannot open a
// canvas that has no folder.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import previewTile from "@assets/canvas-preview-tile.png";
import { Loader2 } from "lucide-react";
import { isNewTabShift } from "@platform/lib/workspace-bridge";
import type { CanvasEntry } from "./api";
import { CanvasSketch } from "./CanvasSketch";
import { launchCanvasHero } from "./canvas-hero";

const TILE_CAP = 16;

// The gallery's grid shapes, keyed by the layout each count rounds up into: 5
// tiles use the 6 layout with an empty cell, 7 uses the 8, and so on. Copied
// from the client's `getGridTemplateByCount`.
type TileLayout = { gridTemplateColumns: string; gridTemplateRows: string };

const TILE_LAYOUTS: Record<number, TileLayout> = {
  1: { gridTemplateColumns: "1fr", gridTemplateRows: "1fr" },
  2: { gridTemplateColumns: "1fr 1fr", gridTemplateRows: "1fr" },
  3: { gridTemplateColumns: "1fr 1fr", gridTemplateRows: "1fr 1fr" },
  4: { gridTemplateColumns: "1fr 1fr", gridTemplateRows: "1fr 1fr" },
  6: { gridTemplateColumns: "1fr 1fr 1fr", gridTemplateRows: "1fr 1fr" },
  8: { gridTemplateColumns: "1fr 1fr 1fr 1fr", gridTemplateRows: "1fr 1fr" },
  9: { gridTemplateColumns: "1fr 1fr 1fr", gridTemplateRows: "1fr 1fr 1fr" },
  12: { gridTemplateColumns: "1fr 1fr 1fr 1fr", gridTemplateRows: "1fr 1fr 1fr" },
  15: { gridTemplateColumns: "1fr 1fr 1fr 1fr 1fr", gridTemplateRows: "1fr 1fr 1fr" },
  16: { gridTemplateColumns: "1fr 1fr 1fr 1fr", gridTemplateRows: "1fr 1fr 1fr 1fr" },
};

function tileLayout(count: number): TileLayout {
  const size = [1, 2, 3, 4, 6, 8, 9, 12, 15, 16].find((n) => n >= count) ?? 16;
  return TILE_LAYOUTS[size];
}

/** The workbench's display form of a canvas name (`formatCanvasNameForWorkbenchDisplay`). */
export function canvasDisplayName(name: string): string {
  return name.replace(/_/g, " ");
}

// Material / IcoMoon glyphs, path-for-path what the hosted card draws
// (react-icons MdLink, MdStar, MdStarBorder, MdDelete, ImNewTab).
const IconLink = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden>
    <path d="M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z" />
  </svg>
);
const IconStar = () => (
  <svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden>
    <path d="M12 17.27 18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z" />
  </svg>
);
const IconStarBorder = () => (
  <svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden>
    <path d="m22 9.24-7.19-.62L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21 12 17.27 18.18 21l-1.63-7.03L22 9.24zM12 15.4l-3.76 2.27 1-4.28-3.32-2.88 4.38-.38L12 6.1l1.71 4.04 4.38.38-3.32 2.88 1 4.28L12 15.4z" />
  </svg>
);
const IconDelete = () => (
  <svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden>
    <path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z" />
  </svg>
);
// lucide's Copy, sized like the glyphs above.
const IconCopy = () => (
  <svg
    viewBox="0 0 24 24"
    width="12"
    height="12"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    <rect x="9" y="9" width="12" height="12" rx="2" />
    <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
  </svg>
);
const IconNewTab = () => (
  <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden>
    <path d="M3 1v12h12v-12h-12zM14 12h-10v-10h10v10zM2 14v-10.5l-1-1v12.5h12.5l-1-1h-10.5z" />
    <path d="M5.5 4l2.5 2.5-3 3 1.5 1.5 3-3 2.5 2.5v-6.5z" />
  </svg>
);

// Names this short never marquee (the client's MARQUEE_MAX_CHARS_WITHOUT_ANIMATION).
const MARQUEE_MIN_CHARS = 22;
const MARQUEE_PX_PER_SEC = 45;
// The two slides take this share of a round; the rest is the pause at the
// start (the `canvas-card-marquee` keyframes, canvases.css).
const MARQUEE_SLIDE_SHARE = 0.84;

let measureCtx: CanvasRenderingContext2D | null = null;

/** As much of `text` as fits in `width` px, cut from the MIDDLE (the client's
 *  MiddleTruncatedText): the start and the end of a canvas name are the parts
 *  that tell two copies apart. */
function middleTruncate(text: string, width: number, font: string): string {
  measureCtx ??= document.createElement("canvas").getContext("2d");
  if (!measureCtx || width <= 0) return text;
  measureCtx.font = font;
  const fits = (s: string) => measureCtx!.measureText(s).width <= width;
  if (fits(text)) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const keep = Math.ceil((lo + hi) / 2);
    const head = Math.ceil(keep / 2);
    const cand = text.slice(0, head) + "…" + text.slice(text.length - (keep - head));
    if (fits(cand)) lo = keep;
    else hi = keep - 1;
  }
  const head = Math.ceil(lo / 2);
  return text.slice(0, head) + "…" + text.slice(text.length - (lo - head));
}

/** The title line: middle-truncated at rest; on the card's hover, a name
 *  that overflows (and is long enough to be worth it) slides to its end and
 *  back at a constant speed, pausing per round — the client's
 *  BackAndForthMarqueeText — with the UDF count faded in at its right.
 *
 *  The hover itself runs no JS: both copies of the name and the count are
 *  always in the page, and CSS `:hover` only fades them (opacity) and runs
 *  the slide (transform). What the slide needs (how far, how long) is
 *  measured here at mount and on a resize, never per hover. */
function CardTitle({ text, count }: { text: string; count: string }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const runRef = useRef<HTMLSpanElement>(null);
  const countRef = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState(text);
  const [overflow, setOverflow] = useState(0);
  const [countW, setCountW] = useState(0);

  const measure = useCallback(() => {
    const box = boxRef.current;
    const run = runRef.current;
    if (!box || !run) return;
    const width = box.clientWidth;
    setOverflow(Math.max(0, Math.ceil(run.scrollWidth - width)));
    setCountW(countRef.current?.offsetWidth ?? 0);
    const cs = getComputedStyle(box);
    setShown(middleTruncate(text, width, `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`));
  }, [text]);

  useLayoutEffect(() => {
    measure();
    const box = boxRef.current;
    if (!box) return;
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    return () => ro.disconnect();
  }, [measure, count]);

  const long = overflow > 0 && text.length >= MARQUEE_MIN_CHARS;
  // On hover the count covers the line's right end: slide past it too.
  const shift = overflow + (long ? countW : 0);
  const cycle = (2 * shift) / MARQUEE_PX_PER_SEC / MARQUEE_SLIDE_SHARE;
  const style = long
    ? ({ "--marquee-shift": `-${shift}px`, "--marquee-cycle": `${cycle.toFixed(2)}s` } as React.CSSProperties)
    : undefined;

  return (
    <>
      <span
        ref={boxRef}
        className={"canvas-card-name" + (long ? " is-long" : "")}
        style={style}
        title={overflow > 0 && !long ? text : undefined}
      >
        {/* The full run: what overflow is measured on, and what slides on
            hover. At rest the middle-truncated copy stands in. */}
        <span ref={runRef} className="canvas-card-name-run" aria-hidden>
          {text}
        </span>
        <span className="canvas-card-name-fit">{shown}</span>
      </span>
      <span ref={countRef} className="canvas-card-count">
        {count}
      </span>
    </>
  );
}

/** A card's outline while the first listing loads: same box, nothing in it. */
export function CanvasCardSkeleton() {
  return (
    <div className="canvas-card is-skeleton">
      <div className="canvas-card-thumb canvas-card-bone" />
      <div className="canvas-card-body">
        <span className="canvas-card-bone is-line" />
      </div>
    </div>
  );
}

export interface CanvasCardProps {
  canvas: CanvasEntry;
  href: string;
  /** Preview image URL (listing's public one or the signed one), if any. */
  thumb: string | null;
  /** This canvas is being cloned/opened: spinner scrim, clicks ignored. */
  loading: boolean;
  /** Another card (or the create form) is busy: clicks ignored. */
  disabled: boolean;
  /** The last list check added this canvas: ring + "New" tag for a moment. */
  isNew?: boolean;
  /** Favourite state; undefined hides the star (no id, or favourites unknown). */
  isFavourite: boolean | undefined;
  /** `<workbench origin>/canvas/<token>`, or null when there is no share token. */
  shareUrl: string | null;
  onOpen: () => void;
  /** A team or public canvas: no delete, star or new tab; "Make a copy"
   *  instead, and every open path is `onOpen` (copy, then open the copy). */
  readOnly?: boolean;
  /** What the loading scrim says under its spinner ("Copying…"). */
  loadingLabel?: string | null;
  onOpenInNewTab?: () => void;
  /** In a workspace host (SPEC §56 WS-45): open in a new TAB of the host —
   *  Shift+click, Shift+Enter and the "Open canvas in new tab" button. Left
   *  out (no host), those take `onOpenInNewTab` as before. */
  onOpenInWorkspaceTab?: () => void;
  onDelete?: () => void;
  onToggleFavourite?: () => void;
}

export function CanvasCard({
  canvas,
  href,
  thumb,
  loading,
  disabled,
  isNew = false,
  isFavourite,
  shareUrl,
  onOpen,
  readOnly = false,
  loadingLabel = null,
  onOpenInNewTab,
  onOpenInWorkspaceTab,
  onDelete,
  onToggleFavourite,
}: CanvasCardProps) {
  const [brokenThumb, setBrokenThumb] = useState<string | null>(null);
  const title = canvasDisplayName(canvas.name);
  // The clone's own *.py count wins when we have one (it sees local edits not
  // pushed yet); otherwise the listing's count. Null only on the bare-name CLI
  // fallback — that card still gets one tile, standing for "a canvas".
  const nUdfs = canvas.n_udfs ?? canvas.n_code_udfs ?? null;
  const udfCount = nUdfs ?? 0;
  const tiles = nUdfs === null ? 1 : Math.min(nUdfs, TILE_CAP);
  const inert = loading || disabled;
  // Only a cloned canvas of the account's own gets a real href (see the
  // anchor); everything else opens through this page's JS.
  const linked = canvas.cloned && !readOnly;
  // A plain open of a drawn card grows the drawing into the canvas page
  // (canvas-hero.tsx), which then stands for the wait: no spinner scrim
  // while it does. An open that fails (busy drops) or outlasts the hero
  // brings the scrim back. Only a card showing its drawing (no preview
  // image) grows: the hero lifts what the card shows.
  const thumbRef = useRef<HTMLDivElement>(null);
  const [heroing, setHeroing] = useState(false);
  useEffect(() => {
    if (!loading) setHeroing(false);
  }, [loading]);
  const showsImage = !!thumb && thumb !== brokenThumb;
  // A read-only card has one open path: every modified open is a plain one.
  const openNewTab = readOnly ? onOpen : (onOpenInNewTab ?? onOpen);

  // Both anchors' open (the card's overlay link and the drawing's, see the
  // thumb): the same rule for a plain, modified and middle click.
  const onLinkClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (inert) {
      e.preventDefault();
      return;
    }
    const modified = e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0;
    // Shift alone in a workspace host: a new tab of the host (WS-45),
    // not a browser window. Cmd/Ctrl/middle stay the browser's.
    if (readOnly) {
      e.preventDefault();
      onOpen();
      return;
    }
    if (onOpenInWorkspaceTab && isNewTabShift(e)) {
      e.preventDefault();
      onOpenInWorkspaceTab();
      return;
    }
    if (modified) {
      // A cloned canvas's workspace opens as-is: let the browser (or
      // the native shell's new-window policy; in a workspace the host's
      // link rule, a tab — §56 WS-51) take the link. An uncloned one
      // (no href) is cloned first.
      if (!linked) {
        e.preventDefault();
        openNewTab();
      }
      return;
    }
    e.preventDefault();
    if (linked && !showsImage && canvas.sketch?.v === 2 && thumbRef.current) {
      launchCanvasHero({
        thumb: thumbRef.current,
        sketch: canvas.sketch,
        name: canvas.name,
        onDone: () => setHeroing(false),
      });
      setHeroing(true);
    }
    onOpen();
  };
  // Middle click never reaches onClick; same rule as a modified click.
  const onLinkAuxClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 1) return;
    if (inert || !linked) e.preventDefault();
    if (!inert && !linked) openNewTab();
  };

  const stop = (fn?: () => void) => (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!inert) fn?.();
  };

  return (
    <div
      // The whole hover — lift, ring, actions, title slide, count, drawing
      // zoom — is CSS `:hover` on compositor-only properties (canvases.css):
      // no JS, no layout and no repaint per hover. A drawing's node hover is
      // CSS too, but repaints that one drawing while it moves (SVG children
      // get no layers of their own).
      className={"canvas-card" + (inert ? " is-inert" : "") + (isNew ? " is-new" : "")}
    >
      {isNew && <span className="canvas-card-new">New</span>}
      <a
        className="canvas-card-link"
        // Only a cloned canvas gets a real href: anything that follows one
        // without this page's JS (the context menu's "Open in New Window",
        // a drag to the tab bar) lands on the workspace directly, and an
        // uncloned canvas's workspace cannot open — it has no folder yet.
        // The uncloned card stays a keyboard-reachable link (role + tabIndex
        // + Enter) whose every open path clones first.
        href={linked ? href : undefined}
        role={linked ? undefined : "link"}
        tabIndex={linked ? undefined : 0}
        onKeyDown={(e) => {
          if (linked || e.key !== "Enter" || inert) return;
          e.preventDefault();
          if (readOnly) onOpen();
          else if (onOpenInWorkspaceTab && isNewTabShift(e)) onOpenInWorkspaceTab();
          else if (e.metaKey || e.ctrlKey || e.shiftKey) openNewTab();
          else onOpen();
        }}
        aria-label={readOnly ? `Make a copy of ${title}` : `Open ${title}`}
        onClick={onLinkClick}
        onAuxClick={onLinkAuxClick}
      />
      <div className="canvas-card-thumb" ref={thumbRef}>
        {showsImage ? (
          <img
            className="canvas-card-img"
            src={thumb}
            alt=""
            loading="lazy"
            onError={() => setBrokenThumb(thumb)}
          />
        ) : canvas.sketch?.v === 2 ? (
          // The drawing's own link, over the card's: its nodes take the
          // pointer (their hover is CSS, canvases.css) and a click on one is
          // a real click on this link — new tab, context menu, drag — with
          // the card link's rule. Off the nodes the pointer falls through to
          // the card link. Not focusable: the card link is the one stop.
          <a
            className="canvas-card-sketch-link"
            href={linked ? href : undefined}
            tabIndex={-1}
            aria-hidden
            onClick={onLinkClick}
            onAuxClick={onLinkAuxClick}
          >
            <CanvasSketch sketch={canvas.sketch} />
          </a>
        ) : tiles > 0 ? (
          <span className="canvas-card-tiles" style={tileLayout(tiles)}>
            {Array.from({ length: tiles }, (_, i) => (
              <img key={i} className="canvas-card-tile" src={previewTile} alt="" />
            ))}
          </span>
        ) : (
          <span className="canvas-card-noshot">No UDFs present in the canvas</span>
        )}
        {((isFavourite !== undefined && !readOnly) || shareUrl) && (
          <span className="canvas-card-actions is-top">
            {shareUrl && (
              <button
                type="button"
                className="canvas-card-action is-hover-only is-secondary"
                title="Open share link"
                aria-label="Open share link"
                onClick={stop(() => window.open(shareUrl, "_blank", "noopener,noreferrer"))}
              >
                <IconLink />
              </button>
            )}
            {isFavourite !== undefined && !readOnly && (
              <button
                type="button"
                className={
                  "canvas-card-action is-secondary" +
                  (isFavourite ? " is-starred" : " is-hover-only")
                }
                title={isFavourite ? "Remove from favourites" : "Add to favourites"}
                aria-label={isFavourite ? "Remove from favourites" : "Add to favourites"}
                aria-pressed={isFavourite}
                onClick={stop(onToggleFavourite)}
              >
                {isFavourite ? <IconStar /> : <IconStarBorder />}
              </button>
            )}
          </span>
        )}
        <span className="canvas-card-actions is-bottom">
          {readOnly ? (
            <button
              type="button"
              className="canvas-card-action is-hover-only is-labelled"
              title="Copy this canvas into your account and open it"
              onClick={stop(onOpen)}
            >
              <IconCopy />
              Make a copy
            </button>
          ) : (
            <>
              <button
                type="button"
                className="canvas-card-action is-hover-only"
                title="Delete canvas"
                aria-label="Delete canvas"
                onClick={stop(onDelete)}
              >
                <IconDelete />
              </button>
              <button
                type="button"
                className="canvas-card-action is-hover-only"
                title="Open canvas in new tab"
                aria-label="Open canvas in new tab"
                onClick={stop(onOpenInWorkspaceTab ?? openNewTab)}
              >
                <IconNewTab />
              </button>
            </>
          )}
        </span>
      </div>
      <div className="canvas-card-body">
        <CardTitle text={title} count={`${udfCount} UDF${udfCount === 1 ? "" : "s"}`} />
      </div>
      {loading && !heroing && (
        <div
          className="canvas-card-scrim"
          aria-busy="true"
          aria-label={loadingLabel ?? "Opening canvas"}
        >
          <Loader2 className="canvas-card-spinner" aria-hidden />
          {loadingLabel && <span className="canvas-card-scrim-label">{loadingLabel}</span>}
        </div>
      )}
    </div>
  );
}
