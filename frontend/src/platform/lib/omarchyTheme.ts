// The palette-driven colour presets (Omarchy, Nord, Gruvbox): a palette, as CSS.
//
// A pure module. A resolved palette (the Omarchy desktop's, from
// `GET /api/omarchy/theme` and fused_render/omarchy_theme.py, or a bundled one
// from bundledPalettes.ts) goes into `omarchyCss`, which turns it into one block
// that sets every token the other presets set, so the whole shell repaints from
// a single injected <style>. Surfaces are the background mixed toward the
// foreground at fixed percentages, the same scale Omarchy's own themed apps use
// (4/8/12/18/40%). Every colour in the output is derived from the palette; no
// literal lives here.
import type { Theme } from "@platform/lib/theme";

/** The server's palette: `mode` plus `#rrggbb` values keyed by Omarchy's names. */
export type OmarchyPalette = {
  mode: Theme;
  colors: Record<string, string>;
  /** true when the UI should wear the desktop's monospace font (the Omarchy
   * preset); a bundled palette keeps the stock sans and sets a mono stack. */
  desktopFont?: boolean;
};

// The monospace stack of a bundled palette: Omarchy's default font first, then
// what the platform has. A desktop palette uses fontconfig's `monospace` alias
// instead, which follows `omarchy font set`.
const FALLBACK_MONO =
  '"JetBrainsMono Nerd Font", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace';

const HEX = /^#[0-9a-fA-F]{6}$/;

/** `start` moved `amount` (0..1) of the way toward `end`. */
export function mix(start: string, end: string, amount: number): string {
  const channel = (hex: string, i: number) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  let out = "#";
  for (let i = 0; i < 3; i++) {
    const v = Math.round(channel(start, i) * (1 - amount) + channel(end, i) * amount);
    out += v.toString(16).padStart(2, "0");
  }
  return out;
}

function rgbTriple(hex: string): string {
  return [0, 1, 2].map((i) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16)).join(", ");
}

/** WCAG relative luminance. */
function luminance(hex: string): number {
  const lin = [0, 1, 2].map((i) => {
    const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

/** WCAG contrast ratio between two `#rrggbb` colours. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const BLACK = "#000000";
const WHITE = "#ffffff";

/** The worst contrast `color` has against any of `grounds`. */
function worstContrast(color: string, grounds: string[]): number {
  return Math.min(...grounds.map((g) => contrast(color, g)));
}

/** `color`, moved in small steps toward a readable extreme until it holds
 * `min`:1 against every ground (a lone ground or a list, judged by the worst).
 * It heads for `toward` (the theme's foreground) first, then for black or
 * white, whichever reads better on the grounds. A colour that already passes
 * comes back unchanged; when nothing reaches `min`, the candidate with the best
 * worst-case contrast comes back (the original, any step, or an extreme). */
export function ensureContrast(
  color: string,
  ground: string | string[],
  min: number,
  toward?: string,
): string {
  const grounds = Array.isArray(ground) ? ground : [ground];
  if (worstContrast(color, grounds) >= min) return color;
  const extreme = worstContrast(BLACK, grounds) >= worstContrast(WHITE, grounds) ? BLACK : WHITE;
  let best = color;
  let bestScore = worstContrast(color, grounds);
  for (const target of toward ? [toward, extreme] : [extreme]) {
    for (let step = 1; step <= 20; step++) {
      const candidate = mix(color, target, step / 20);
      const score = worstContrast(candidate, grounds);
      if (score >= min) return candidate;
      if (score > bestScore) [best, bestScore] = [candidate, score];
    }
  }
  return best;
}

/** `ensureContrast` for grounds of two ranks. `primary` grounds (the page, the
 * strip) must always be readable; `secondary` ones are honoured only when a
 * colour can hold `min` on all of them together. Otherwise the result is
 * judged against `primary` alone, so an incompatible secondary ground never
 * drags the colour off the page. */
export function ensureContrastTiered(
  color: string,
  primary: string[],
  secondary: string[],
  min: number,
): string {
  const all = ensureContrast(color, [...primary, ...secondary], min);
  if (worstContrast(all, [...primary, ...secondary]) >= min) return all;
  return ensureContrast(color, primary, min);
}

/** The palette's colour `key`, else `fallback`, else the foreground. A palette
 * the server resolved always has the base keys; this keeps a hand-built one
 * (a test, a stale cache) from emitting `undefined`. */
function pick(colors: Record<string, string>, key: string, fallback?: string): string {
  const v = colors[key];
  if (v && HEX.test(v)) return v;
  return fallback ?? colors.foreground;
}

// Names exposed as `--palette-<name>` for consumers that colour by hue (the
// syntax highlighter, the terminal): underscores become hyphens.
const HUES = [
  "red", "orange", "yellow", "green", "cyan", "blue", "magenta", "brown",
  "bright_red", "bright_yellow", "bright_green", "bright_cyan", "bright_blue", "bright_magenta",
  "dark_foreground", "muted", "selection",
] as const;

// Desktop palette: the whole UI follows the desktop's monospace font. Bundled
// palette: only the monospace surfaces change, and the UI keeps its stock sans stack. The
// `--app-font*` hooks are set nowhere else, so every other preset keeps its
// fonts.
function fontDecls(desktop: boolean): [string, string][] {
  if (desktop) {
    return [
      ["--font-sans", "monospace, monospace"],
      ["--font-mono", "monospace, monospace"],
      ["--app-font", "monospace, monospace"],
      ["--app-font-mono", "monospace, monospace"],
    ];
  }
  return [
    ["--font-mono", FALLBACK_MONO],
    ["--app-font-mono", FALLBACK_MONO],
  ];
}

/** One `:root[data-theme-name="<name>"]` block painting the shell with
 * `palette`. The `[data-theme]` qualifier lifts it above the base
 * `[data-theme="light"]` palette, so the result never depends on stylesheet
 * order. */
export function omarchyCss(palette: OmarchyPalette, name = "omarchy"): string {
  const c = palette.colors;
  const desktop = palette.desktopFont === true;
  const bg = pick(c, "background", "#000000");
  const rawFg = pick(c, "foreground", "#ffffff");
  // Body text itself is held to a floor first (a little above 4.5, so the
  // lightest strip still carries it); every text level and surface
  // below steps from this adjusted foreground.
  const fg = ensureContrast(rawFg, bg, 5);
  const accent = pick(c, "accent", rawFg);
  const red = pick(c, "red", rawFg);
  const yellow = pick(c, "yellow", rawFg);
  const green = pick(c, "green", rawFg);
  const cyan = pick(c, "cyan", rawFg);
  const magenta = pick(c, "magenta", rawFg);
  const surfaces = (pct: number) => mix(bg, fg, pct);

  // Text levels step from the foreground back toward the background, then are
  // held to a floor so a pastel theme's text never fades into its ground.
  const fgMuted = ensureContrast(mix(fg, bg, 0.12), bg, 4.5, fg);
  const fgFaint = ensureContrast(mix(fg, bg, 0.2), bg, 3, fg);

  // The tab strip, the rail and every band painted with them. A light theme
  // darkens its background a touch, as the stock light strip does; a dark one
  // uses the palette's "dark background". Either must carry the text that
  // renders on it, so the first candidate that does wins, and the page
  // background itself is the last resort.
  const stripReadable = (ground: string) =>
    contrast(fg, ground) >= 4.5 && contrast(fgMuted, ground) >= 3.5;
  const stripCandidates =
    palette.mode === "light"
      ? [0.07, 0.05, 0.03].map((amount) => mix(bg, BLACK, amount))
      : [pick(c, "dark_background", surfaces(0.04)), mix(bg, BLACK, 0.2)];
  const chrome = stripCandidates.find(stripReadable) ?? bg;

  // Coloured text: each hue is lifted until it reads on every surface it
  // renders on. Accent text lands on the page, the strip, the active-row wash,
  // both selection greys, the accent-tinted pill over the page and the header
  // door pill over the strip (accent at 14%, and 22% on hover).
  const accentWash = mix(bg, accent, 0.16);
  const selection = pick(c, "selection", surfaces(0.18));
  // The page and the strip are primary grounds; the washes and greys are
  // secondary and give way when no colour reads on all of them.
  const accentText = ensureContrastTiered(
    accent,
    [bg, chrome],
    [
      accentWash, surfaces(0.18), selection,
      mix(bg, accent, 0.22), mix(chrome, accent, 0.14), mix(chrome, accent, 0.22),
    ],
    4.5,
  );
  // Hued text heads straight for black or white rather than toward the
  // foreground, which on a pastel theme is itself barely readable and would
  // pull every hue to the same grey.
  // The page is the primary ground; `extra` surfaces are secondary.
  const onBg = (hex: string, ...extra: string[]) => ensureContrastTiered(hex, [bg], extra, 4.5);
  // The error also paints on the tinted error page.
  const error = onBg(mix(red, fg, 0.35), mix(bg, red, 0.15));
  const warning = onBg(mix(yellow, fg, 0.35));
  const success = onBg(mix(green, fg, 0.35));
  // Links sit on the page and inside cards and pre blocks; inline code sits on
  // the panel surface.
  const linkText = onBg(mix(cyan, fg, 0.15), surfaces(0.04), surfaces(0.12));
  const codeText = onBg(mix(pick(c, "orange", yellow), fg, 0.2), surfaces(0.08));
  const bright = pick(c, "bright_foreground", fg);
  const alpha = (hex: string, a: number) => `rgba(${rgbTriple(hex)}, ${a})`;
  // On-accent is judged against the accent fill alone. The tour's next button
  // hovers to the accent drawn toward the page; the hover fill is the first
  // candidate the label reads on, else the one it reads on best.
  const onAccentPick = contrast(accent, bg) >= contrast(accent, fg) ? bg : fg;
  const onAccent = ensureContrast(onAccentPick, accent, 4.5);
  const hoverCandidates = [mix(accent, bg, 0.2), mix(accent, bg, 0.1), mix(accent, bg, 0.05), accent];
  const accentHover =
    hoverCandidates.find((h) => contrast(onAccent, h) >= 4.5) ??
    hoverCandidates.reduce((a, b) => (contrast(onAccent, b) > contrast(onAccent, a) ? b : a));

  const decls: [string, string][] = [
    ["color-scheme", palette.mode],
    ["--bg", bg],
    ["--bg-alt", surfaces(0.04)],
    ["--bg-panel", surfaces(0.08)],
    ["--bg-popover", surfaces(0.04)],
    ["--fg", fg],
    ["--fg-muted", fgMuted],
    ["--fg-faint", fgFaint],
    ["--border", surfaces(0.12)],
    ["--accent", accent],
    ["--accent-rgb", rgbTriple(accent)],
    // The accent as text: any consumer that paints `--accent-soft` or
    // `--palette-accent-text` over the page, the strip or an accent wash can
    // read it. (`--accent-text` itself is left to the consumers that define it.)
    ["--accent-soft", accentText],
    ["--palette-accent-text", accentText],
    ["--palette-link", linkText],
    ["--palette-code", codeText],
    ["--on-accent", onAccent],
    ["--sel", selection],
    ["--row-bg-hover", surfaces(0.08)],
    ["--row-bg-active", accentWash],
    ["--row-bg-selected", surfaces(0.18)],
    ["--tint", rgbTriple(fg)],
    ["--fg-muted-rgb", rgbTriple(fgMuted)],
    ["--peek-halo", accent],
    ["--peek-halo-rgb", rgbTriple(accent)],
    ["--error", error],
    ["--error-rgb", rgbTriple(error)],
    ["--warning", warning],
    ["--warning-rgb", rgbTriple(warning)],
    ["--success", success],
    ["--ws-strip-bg", chrome],
    ["--on-fg", bright],
    ["--ctl-quiet-border-hover", surfaces(0.3)],
    ["--nt-card-border-strong", surfaces(0.3)],
    ["--pg-card-bg-hover", surfaces(0.08)],
    ["--canvas-sketch-bg", bg],
    ["--store-header-bg", alpha(bg, 0.86)],
    ["--store-scrim", alpha(chrome, 0.86)],
    ["--search-panel", alpha(mix(bg, fg, 0.08), 0.9)],
    ["--search-fg", fg],
    ["--search-fg-dim", alpha(fg, 0.6)],
    ["--search-fg-faint", alpha(fg, 0.4)],
    ["--search-sel-fg", bright],
    ["--search-dot-ring", alpha(bg, 0.95)],
    ["--tour-fg", fg],
    ["--tour-desc", fgMuted],
    ["--tour-dim", fgFaint],
    ["--error-page-bg", alpha(mix(bg, red, 0.15), 0.9)],
    ["--error-page-border", red],
    ["--error-page-fg", error],
    ["--success-bright", green],
    ["--success-soft", success],
    ["--warning-soft", warning],
    ["--warning-strong", yellow],
    ["--status-done", green],
    ["--status-failed", red],
    // In-progress is the palette's yellow (the stock accent is yellow, a theme
    // accent often is not); queued follows it through its own var(). Background
    // takes cyan, clear of yellow, green and red; archived takes magenta.
    ["--status-progress", yellow],
    ["--status-background", cyan],
    ["--status-archived", magenta],
    // The shadcn vocabulary (styles/tailwind.css) behind dialogs, menus, selects
    // and buttons: neutral roles over the same surface scale.
    ["--background", "var(--bg)"],
    ["--foreground", "var(--fg)"],
    ["--card", "var(--bg-alt)"],
    ["--card-foreground", "var(--fg)"],
    ["--popover", "var(--bg-popover)"],
    ["--popover-foreground", "var(--fg)"],
    ["--primary", "var(--fg)"],
    ["--primary-foreground", "var(--bg)"],
    ["--secondary", "var(--bg-panel)"],
    ["--secondary-foreground", "var(--fg)"],
    ["--muted", "var(--bg-panel)"],
    ["--muted-foreground", "var(--fg-muted)"],
    ["--sh-accent", "var(--bg-panel)"],
    ["--accent-foreground", "var(--fg)"],
    ["--destructive", "var(--error)"],
    ["--sh-border", "var(--border)"],
    ["--input", "var(--border)"],
    ["--ring", "var(--fg-faint)"],
    ["--tasks-lane-bg", "var(--bg-alt)"],
    ["--tasks-card-bg", "var(--row-bg-hover)"],
    ["--pg-card-bg", "var(--bg-alt)"],
    ["--ctl-quiet-border", "var(--border)"],
    ["--status-item-hover", "var(--row-bg-hover)"],
    ["--tour-next-hover", accentHover],
    ["--am-surface-none", "var(--bg-alt)"],
    ["--am-surface-have", "var(--row-bg-hover)"],
    ["--icon-html", "var(--accent)"],
    ["--app-icon-yellow", "var(--accent)"],
    ["--palette-desktop-font", desktop ? "1" : "0"],
    ...fontDecls(desktop),
  ];
  for (let i = 0; i < 16; i++) decls.push([`--palette-color${i}`, pick(c, `color${i}`)]);
  for (const name of HUES) decls.push([`--palette-${name.replace(/_/g, "-")}`, pick(c, name)]);

  const body = decls.map(([k, v]) => `  ${k}: ${v};`).join("\n");
  return `:root[data-theme-name="${name}"][data-theme] {\n${body}\n}\n`;
}
