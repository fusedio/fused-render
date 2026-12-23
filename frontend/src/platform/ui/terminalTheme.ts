// Builds the xterm.js `ITheme` the status-bar terminal paints with, from the
// app's own CSS custom properties (styles/tokens.css) rather than xterm's
// built-in defaults — those default to white-on-Tango, which is unreadable
// once the terminal sits on the light palette's white `.term-drawer`
// background.
//
// A pure function, not a hook: `TerminalView.tsx` (deliberately untested —
// see its own header) supplies the live `getComputedStyle` lookup and calls
// this once at mount and again on every theme change; this module is the one
// piece of that logic worth a unit test on its own, given a fake lookup.
import type { ITheme } from "@xterm/xterm";
import type { Theme } from "@platform/lib/theme";

/** A CSS custom property's resolved value, trimmed — what
 * `getComputedStyle(document.documentElement).getPropertyValue(name)` gives,
 * minus the leading space every browser puts after the colon. */
export type CssVarLookup = (name: string) => string;

/** The real lookup: reads the live cascade off `<html>`, where
 * `styles/tokens.css` defines `--fg`/`--bg`/`--sel`/etc. per `[data-theme]`
 * (platform/lib/theme.ts). */
export function documentCssVarLookup(): CssVarLookup {
  const style = getComputedStyle(document.documentElement);
  return (name: string) => style.getPropertyValue(name).trim();
}

/** Fallbacks for a lookup that comes back empty (a test's fake
 * `getComputedStyle`, or a stylesheet that hasn't loaded yet) — the same
 * hex values `styles/tokens.css` itself carries for `--fg`/`--bg`/`--sel`,
 * so a missing token still resolves to the real palette rather than to
 * xterm's own black-on-white/white-on-black guess. */
const FALLBACK = {
  dark: { fg: "#e8eaed", bg: "#131417", sel: "#2b3a52" },
  light: { fg: "#1f2023", bg: "#ffffff", sel: "#cfe0f7" },
} as const;

/** Two curated 16-color ANSI palettes (GitHub's own light/dark terminal
 * theme), tuned so bright yellow and bright white — the two hues xterm's
 * stock Tango palette gets most wrong against a pale background — stay
 * legible on both `--bg` values rather than only on a dark one. */
const ANSI_DARK: Pick<
  ITheme,
  | "black" | "red" | "green" | "yellow" | "blue" | "magenta" | "cyan" | "white"
  | "brightBlack" | "brightRed" | "brightGreen" | "brightYellow" | "brightBlue"
  | "brightMagenta" | "brightCyan" | "brightWhite"
> = {
  black: "#484f58",
  red: "#ff7b72",
  green: "#3fb950",
  yellow: "#d29922",
  blue: "#58a6ff",
  magenta: "#bc8cff",
  cyan: "#39c5cf",
  white: "#b1bac4",
  brightBlack: "#6e7681",
  brightRed: "#ffa198",
  brightGreen: "#56d364",
  brightYellow: "#e3b341",
  brightBlue: "#79c0ff",
  brightMagenta: "#d2a8ff",
  brightCyan: "#56d4dd",
  brightWhite: "#f0f6fc",
};

const ANSI_LIGHT: typeof ANSI_DARK = {
  black: "#24292f",
  red: "#cf222e",
  green: "#116329",
  yellow: "#4d2d00",
  blue: "#0969da",
  magenta: "#8250df",
  cyan: "#1b7c83",
  white: "#6e7781",
  brightBlack: "#57606a",
  brightRed: "#a40e26",
  brightGreen: "#1a7f37",
  brightYellow: "#633c01",
  brightBlue: "#218bff",
  brightMagenta: "#a475f9",
  brightCyan: "#3192aa",
  brightWhite: "#8c959f",
};

const ANSI_SLOTS = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue",
  "brightMagenta", "brightCyan", "brightWhite",
] as const;

/** Whether a palette preset (Omarchy, Nord, Gruvbox) is painting the shell: they
 * are the only things that define `--palette-color*` (lib/omarchyTheme.ts). */
function paletteActive(lookup: CssVarLookup): boolean {
  return lookup("--palette-color0") !== "";
}

/** The preset palette's own 16 colours, ANSI order, when a palette preset is
 * active; null otherwise. */
function paletteAnsi(lookup: CssVarLookup): typeof ANSI_DARK | null {
  if (!paletteActive(lookup)) return null;
  const out: Record<string, string> = {};
  ANSI_SLOTS.forEach((slot, i) => {
    out[slot] = lookup(`--palette-color${i}`);
  });
  return out as typeof ANSI_DARK;
}

/** The xterm theme for the given app theme. Background is the opaque `--bg`
 * value, not "transparent": xterm only honours a transparent background with
 * `allowTransparency` (off by default), and otherwise paints black — which
 * made light mode dark-on-black. Every other slot
 * comes from the app's tokens (`lookup`) with the matching palette's own
 * hex as a fallback when a token resolves empty. */
export function buildTerminalTheme(theme: Theme, lookup: CssVarLookup): ITheme {
  const fallback = FALLBACK[theme];
  const fg = lookup("--fg") || fallback.fg;
  const bg = lookup("--bg") || fallback.bg;
  const selectionBackground = lookup("--sel") || fallback.sel;
  const omarchy = paletteAnsi(lookup);
  const ansi = omarchy ?? (theme === "light" ? ANSI_LIGHT : ANSI_DARK);

  return {
    background: bg,
    foreground: fg,
    // A block cursor's own fill is `cursor`, and the glyph drawn inside it
    // is `cursorAccent` — swapping fg/bg for those two is what keeps the
    // cursor readable as a solid block rather than fg-on-fg.
    cursor: omarchy ? lookup("--palette-color15") || fg : fg,
    cursorAccent: bg,
    selectionBackground,
    ...ansi,
  };
}

/** The bundled JetBrainsMono Nerd Font Mono (SIL OFL 1.1; `@font-face` in
 * styles/notifications.css, files in assets/fonts/). The terminal's own
 * family, deliberately NOT the app-wide `--font-mono`: starship/powerline
 * prompts and `ls` icons use Nerd Font private-use glyphs that no system
 * monospace carries. */
export const TERMINAL_NERD_FONT = "JetBrainsMono Nerd Font Mono";

/** The terminal's font stack: the Nerd Font first, then the app's monospace
 * stack (styles/base.css's `--font-mono` token, with the same system fallback
 * that CSS rule itself falls back to) for anything the Nerd Font lacks and as
 * the stand-in while the web font loads. */
export function terminalFontFamily(lookup: CssVarLookup): string {
  // The Omarchy preset follows the desktop's monospace font, which is
  // whatever fontconfig's `monospace` alias names, so that goes first. The
  // bundled palettes have no desktop font to follow.
  if (paletteActive(lookup) && lookup("--palette-desktop-font") === "1") return `monospace, "${TERMINAL_NERD_FONT}"`;
  const rest = lookup("--font-mono") || "ui-monospace, SFMono-Regular, Menlo, monospace";
  return `"${TERMINAL_NERD_FONT}", ${rest}`;
}

/** Resolves once the terminal's web font (regular + bold) is loaded, so
 * xterm — which measures its cell grid once, at `term.open()` — measures the
 * real font rather than the fallback. Never rejects and never hangs: it
 * resolves `false` after `timeoutMs`, on a load error, or where
 * `document.fonts` does not exist; the caller then re-fits when the load
 * eventually finishes (see `terminalFontSettled`). */
export function loadTerminalFont(timeoutMs = 1500): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    terminalFontSettled().then((ok) => {
      clearTimeout(timer);
      resolve(ok);
    });
  });
}

/** The raw load, with no timeout: `true` when both weights loaded, `false`
 * on error/unsupported. Never rejects. */
export function terminalFontSettled(): Promise<boolean> {
  try {
    const fonts = (globalThis as { document?: { fonts?: { load?: (q: string) => Promise<unknown> } } })
      .document?.fonts;
    if (!fonts?.load) return Promise.resolve(false);
    return Promise.all([
      fonts.load(`12px "${TERMINAL_NERD_FONT}"`),
      fonts.load(`bold 12px "${TERMINAL_NERD_FONT}"`),
    ]).then(
      () => true,
      () => false,
    );
  } catch {
    return Promise.resolve(false);
  }
}
