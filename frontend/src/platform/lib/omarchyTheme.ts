// The "Omarchy" colour preset: the desktop's current theme, as CSS.
//
// A pure module. `GET /api/omarchy/theme` supplies a resolved palette
// (fused_render/omarchy_theme.py); `omarchyCss` turns it into one block that
// sets every token the other presets set, so the whole shell repaints from a
// single injected <style>. Surfaces are the background mixed toward the
// foreground at fixed percentages, the same scale Omarchy's own themed apps use
// (4/8/12/18/40%). Every colour in the output is derived from the palette; no
// literal lives here.
import type { Theme } from "@platform/lib/theme";

/** The server's palette: `mode` plus `#rrggbb` values keyed by Omarchy's names. */
export type OmarchyPalette = {
  mode: Theme;
  colors: Record<string, string>;
  /** false for the bundled default theme (Tokyo Night) the server answers when
   * there is no desktop theme to follow; anything else is the desktop's own. */
  live?: boolean;
};

// The monospace stack of the bundled default theme. Omarchy's own default font
// first, then what the platform has. A live theme uses fontconfig's
// `monospace` alias instead, which follows `omarchy font set`.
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

/** The palette's colour `key`, else `fallback`, else the foreground. A palette
 * the server resolved always has the base keys; this keeps a hand-built one
 * (a test, a stale cache) from emitting `undefined`. */
function pick(colors: Record<string, string>, key: string, fallback?: string): string {
  const v = colors[key];
  if (v && HEX.test(v)) return v;
  return fallback ?? colors.foreground;
}

// Names exposed as `--omarchy-<name>` for consumers that colour by hue (the
// syntax highlighter, the terminal): underscores become hyphens.
const HUES = [
  "red", "orange", "yellow", "green", "cyan", "blue", "magenta", "brown",
  "bright_red", "bright_yellow", "bright_green", "bright_cyan", "bright_blue", "bright_magenta",
  "dark_foreground", "muted", "selection",
] as const;

// Live: the whole UI follows the desktop's monospace font. Default theme: only
// the monospace surfaces change, and the UI keeps its stock sans stack. The
// `--app-font*` hooks are set nowhere else, so every other preset keeps its
// fonts.
function fontDecls(live: boolean): [string, string][] {
  if (live) {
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

/** One `:root[data-theme-name="omarchy"]` block painting the shell with `palette`.
 * The `[data-theme]` qualifier lifts it above the base `[data-theme="light"]`
 * palette, so the result never depends on stylesheet order. */
export function omarchyCss(palette: OmarchyPalette): string {
  const c = palette.colors;
  const live = palette.live !== false;
  const bg = pick(c, "background", "#000000");
  const fg = pick(c, "foreground", "#ffffff");
  const accent = pick(c, "accent", fg);
  const red = pick(c, "red", fg);
  const yellow = pick(c, "yellow", fg);
  const green = pick(c, "green", fg);
  const cyan = pick(c, "cyan", fg);
  const magenta = pick(c, "magenta", fg);
  const surfaces = (pct: number) => mix(bg, fg, pct);

  // Text levels step from the foreground back toward the background, so they
  // keep their contrast on either mode's ground.
  const fgMuted = mix(fg, bg, 0.12);
  const fgFaint = mix(fg, bg, 0.3);
  const error = mix(red, fg, 0.35);
  const warning = mix(yellow, fg, 0.35);
  const success = mix(green, fg, 0.35);
  const accentWash = mix(bg, accent, 0.16);
  const chrome = pick(c, "dark_background", surfaces(0.04));
  const bright = pick(c, "bright_foreground", fg);
  const alpha = (hex: string, a: number) => `rgba(${rgbTriple(hex)}, ${a})`;
  const onAccent = contrast(accent, bg) >= contrast(accent, fg) ? bg : fg;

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
    ["--accent-soft", mix(accent, bg, 0.2)],
    ["--on-accent", onAccent],
    ["--sel", pick(c, "selection", surfaces(0.18))],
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
    // The tab strip, the left rail and every band painted with them: the
    // palette's own "dark background", so the chrome sits one step off the page.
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
    ["--tour-next-hover", "var(--accent-soft)"],
    ["--am-surface-none", "var(--bg-alt)"],
    ["--am-surface-have", "var(--row-bg-hover)"],
    ["--icon-html", "var(--accent)"],
    ["--app-icon-yellow", "var(--accent)"],
    ["--omarchy-live", live ? "1" : "0"],
    ...fontDecls(live),
  ];
  for (let i = 0; i < 16; i++) decls.push([`--omarchy-color${i}`, pick(c, `color${i}`)]);
  for (const name of HUES) decls.push([`--omarchy-${name.replace(/_/g, "-")}`, pick(c, name)]);

  const body = decls.map(([k, v]) => `  ${k}: ${v};`).join("\n");
  return `:root[data-theme-name="omarchy"][data-theme] {\n${body}\n}\n`;
}
