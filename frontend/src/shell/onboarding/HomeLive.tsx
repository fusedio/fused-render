// The Home step's preview, REAL: the user's own Home with the picked layout —
// Home's widgets on their own live data — over the schematic (HomeSketch), in
// the clips' window (`.ob-window`). Home is drawn at the size the Home page
// will have in this window (`homeBox`) and scaled down into the part of the
// window that is on screen, top-left anchored like the clips; a tall layout
// runs off the window's bottom edge and fades there (onboarding.css
// `.ob-home-live`).
//
// THE PAGE'S OWN SIZE, not a desktop stand-in (owner, 2026-12-02): Finish
// grows this picture into the page (handoff.ts) and crossfades it into the
// page's own pixels, so its text must lay out exactly as the page's will —
// a picture laid out at another width shows every label twice mid-move.
//
// A PICTURE, NOT A PAGE. Read-only all the way down: the layout API's
// mutators are no-ops, the layer is `inert` (no focus, no clicks, no keys:
// the step's rows keep ↑/↓/Enter) and has no pointer events, and the search
// widget gets no SearchHost, so it draws its static stand-in instead of the
// live box (which would autofocus and claim typing for itself).
//
// IMMEDIATE (owner, 2026-12-02). ONE Home is mounted, shown from its first
// paint (each tile draws its own loading state, as on Home), and a pick
// swaps the layout inside it, no crossfade: tiles keep their React identity
// by source (`stableIds`), so a pick moves the tiles both layouts share with
// their data already there. The schematic under it is the fallback only.
// Nothing is mounted once the wizard leaves the step: RightPanel holds the
// last panel for its fade-out on a solo step, and the widgets' polls must
// not ride along.
//
// Always dark, like the clips and the wizard: the dark palette (every `:root`
// token rule, read from the loaded stylesheets) is pinned on the layer, so a
// light-theme app does not paint half-light widgets in the dark window.
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { SlidersHorizontal } from "lucide-react";

import { useSidebarState } from "@platform/lib/hooks";
import { NO_SHELL_CHROME } from "@platform/lib/router";
import { SIDEBAR_RAIL_WIDTH, type SidebarState } from "@platform/lib/sidebarstate";
import { isWorkspaceHost } from "@platform/lib/workspace-bridge";
import { hasFocusPosture, sortByPosition, type HomeLayout } from "@shell/home/layout";
import type { HomeLayoutApi } from "@shell/home/useHomeLayout";
import { WidgetGrid } from "@shell/home/WidgetGrid";

import { useWizard } from "./frame";

/** The Claude rail at Home's right edge (claude-rail.css `.claude-rail`):
 *  the shell's FallbackRail stands on every page without a rail of its own. */
const RAIL_W = 48;
/** A WORKSPACE HOST (tabs mode, D1514, on by default since 2026-12-03)
 *  draws Home as a tab: under the tab strip (workspace.css `.ws-strip-bar`),
 *  right of the left icon rail (SIDEBAR_RAIL_WIDTH), in a frame of its own.
 *  The strip is the header line's band in a host (base.css `--chrome-head-h`
 *  under `html.ws-host`, D1584): 43, its rule included. */
const WS_STRIP_H = 43;
/** `.ob-window` is 112% of its half: this share of it is on screen. */
const ON_SCREEN = 100 / 112;

const noop = () => {};

function readOnlyApi(layout: HomeLayout): HomeLayoutApi {
  return {
    layout,
    loaded: true,
    applyPreset: noop,
    restore: noop,
    swap: noop,
    fill: noop,
    add: noop,
    addAt: noop,
    remove: noop,
    reformat: noop,
    resize: noop,
    resort: noop,
    reshow: noop,
  };
}

let palette: CSSProperties | null = null;

/** The app's dark palette: every custom property the bare `:root` rules
 *  declare (styles/tokens.css and tailwind.css; dark is `:root`, light is
 *  `:root[data-theme="light"]`). Read once; an unreadable sheet is skipped. */
function darkPalette(): CSSProperties {
  if (palette) return palette;
  const out: Record<string, string> = {};
  const walk = (rules: CSSRuleList) => {
    for (const r of Array.from(rules)) {
      if (r instanceof CSSStyleRule) {
        if (r.selectorText !== ":root") continue;
        for (let i = 0; i < r.style.length; i++) {
          const name = r.style[i];
          if (name.startsWith("--")) out[name] = r.style.getPropertyValue(name).trim();
        }
      } else if (r instanceof CSSImportRule) {
        if (r.styleSheet) walk(r.styleSheet.cssRules);
      } else if (typeof CSSLayerBlockRule !== "undefined" && r instanceof CSSLayerBlockRule) {
        walk(r.cssRules);
      }
    }
  };
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      walk(sheet.cssRules);
    } catch {
      // A cross-origin sheet (a font's) has no rules to read.
    }
  }
  const found = Object.keys(out).length > 0;
  const style = { ...out, colorScheme: "dark" } as CSSProperties;
  if (found) palette = style;
  return style;
}

/** The Home page's box in this window: the window less the sidebar (its
 *  live width, or its rail while collapsed; a workspace host has only the
 *  rail), the Claude rail, the status bar (`--status-bar-h`) and, in a
 *  workspace host, the tab strip. The handoff lands on it (handoff.ts). */
function homeBox(sidebar: SidebarState): { width: number; height: number } {
  if (NO_SHELL_CHROME) return { width: window.innerWidth, height: window.innerHeight };
  const bar = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--status-bar-h")) || 0;
  const ws = isWorkspaceHost();
  const side = ws || sidebar.collapsed ? SIDEBAR_RAIL_WIDTH : sidebar.width;
  const strip = ws ? WS_STRIP_H : 0;
  return { width: Math.max(1, window.innerWidth - side - RAIL_W), height: Math.max(1, window.innerHeight - bar - strip) };
}

/** Where the Home page's box (`width` wide) sits in this window: after the
 *  sidebar, before the Claude rail, from the top (under the tab strip in a
 *  workspace host). Where the Finish move lands the preview (handoff.ts). */
export function homeRect(width: number): { left: number; top: number } {
  if (NO_SHELL_CHROME) return { left: 0, top: 0 };
  return { left: Math.max(0, window.innerWidth - RAIL_W - width), top: isWorkspaceHost() ? WS_STRIP_H : 0 };
}

/** Every tile's id is its source and its place among that source's tiles
 *  (`tasks-0`), so a tile a new pick keeps (search, tasks, apps, bots ...)
 *  is the SAME React element across picks: it moves and resizes with its
 *  data already loaded, instead of remounting and fetching again. */
function stableIds(layout: HomeLayout): HomeLayout {
  const seen = new Map<string, number>();
  const widgets = sortByPosition(layout.widgets).map((w) => {
    const n = seen.get(w.source) ?? 0;
    seen.set(w.source, n + 1);
    return { ...w, id: `${w.source}-${n}` };
  });
  return { ...layout, widgets };
}

/** The real Home over the schematic: ONE Home, the shown layout swapped
 *  into it, so a pick is instant. */
export function LiveHomes({ layers, shown }: { layers: readonly { key: string; layout: HomeLayout }[]; shown: string }) {
  const { stepId } = useWizard();
  const layout = layers.find((l) => l.key === shown)?.layout;
  const stable = useMemo(() => (layout ? stableIds(layout) : null), [layout]);
  if (stepId !== "home" || !stable) return null;
  return <LiveHome layout={stable} />;
}

function LiveHome({ layout }: { layout: HomeLayout }) {
  const ref = useRef<HTMLDivElement>(null);
  const api = useMemo(() => readOnlyApi(layout), [layout]);
  const tokens = useMemo(darkPalette, []);
  // The Home page's box (both sides: the focus posture centres in its
  // height), scaled to the window's on-screen width. The window resizes with
  // the viewport, so one observer on it keeps both current.
  const sidebar = useSidebarState();
  const [fit, setFit] = useState<{ scale: number; width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Before any widget's effects run: nothing in here can take focus.
    el.setAttribute("inert", "");
    const measure = () => {
      const box = homeBox(sidebar);
      const scale = (el.clientWidth * ON_SCREEN) / box.width;
      if (scale > 0) setFit((f) => (f && f.scale === scale && f.width === box.width && f.height === box.height ? f : { scale, ...box }));
    };
    measure();
    window.addEventListener("resize", measure);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    return () => {
      window.removeEventListener("resize", measure);
      ro?.disconnect();
    };
  }, [sidebar]);
  return (
    <div ref={ref} className="ob-home-live" data-shown={fit !== null || undefined} style={tokens}>
      <div
        className="ob-home-live-frame"
        style={{ width: fit?.width, height: fit?.height, transform: fit ? `scale(${fit.scale})` : undefined }}
      >
        {/* Home.tsx's wrappers, in view mode; the Customize bar is drawn
            because the step's line points at it. */}
        <div className={"files-home" + (hasFocusPosture(layout) ? " is-focus" : "")}>
          <div className="files-home-inner home-wide">
            <div className="home-strips">
              <div className="hw-toolbar">
                <button type="button" className="hw-customize" tabIndex={-1}>
                  <SlidersHorizontal size={13} aria-hidden="true" />
                  Customize
                </button>
              </div>
              <div className="hw-stage">
                <div className="hw-stage-main">
                  <WidgetGrid api={api} edit={false} onAdd={noop} onAddAt={noop} onRequestPanel={noop} />
                  {!layout.widgets.length ? <p className="fh-empty">Your Home is empty. Choose Customize to add widgets.</p> : null}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
