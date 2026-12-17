// Appearance — System / Light / Dark (SPEC §30, D134).
//
// One preference, one resolved theme:
//   pref  "system" | "light" | "dark"  — what the user chose (persisted)
//   theme "light" | "dark"             — what is actually painted
//
// The resolved theme lives in ONE place: `data-theme` on the shell document's
// <html>. `shell.css` keys its light palette off it, so a repaint is a single
// attribute write — no re-render, and therefore nothing that could touch a
// live iframe (the standing rule in Tabs.tsx / PaneModeMenu.tsx). View
// documents are NOT reached from here: their injected runtime (static/
// runtime.js) resolves the same key itself, so a theme change never re-mounts
// or reloads an iframe.
//
// Persistence is the best-effort localStorage pattern of viewstate.ts /
// sidebarstate.ts: silent on failure, never blocking. A browser profile and
// the desktop app window legitimately hold different choices — this is
// per-browser-profile state, not a server-side preference (there is no
// /api/settings and deliberately none coming).
import { useEffect, useState } from "react";
import { BUNDLED_PALETTES, type BundledPaletteId } from "@platform/lib/bundledPalettes";
import { omarchyCss } from "@platform/lib/omarchyTheme";
import {
  omarchyMode,
  omarchyState,
  probeOmarchy,
  setOmarchyActive,
  subscribeOmarchy,
} from "@platform/lib/omarchyStore";

// Must stay in sync with the pre-paint bootstrap in `frontend/index.html` and
// with `fused_render/static/runtime.js`. Those two can't import this module —
// one is inline in the HTML shell, the other ships into a different document —
// so a test (tests/test_theme.py) pins the three spellings together.
export const THEME_KEY = "fused-render:theme";

const DARK_QUERY = "(prefers-color-scheme: dark)";

// Cross-component "theme changed" signal: the menu that writes the
// preference and any other component reading it are mounted at once, and a
// localStorage write raises no event in its OWN window.
const THEME_EVENT = "fused:themechange";

export type ThemePref = "system" | "light" | "dark";
export type Theme = "light" | "dark";

export const THEME_PREFS: readonly ThemePref[] = ["system", "light", "dark"];

export const THEME_PREF_LABELS: Record<ThemePref, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

// What a first launch gets when nothing is saved: Dark. Only an explicit
// System choice follows the OS. Duplicated in index.html, lan.html and
// static/runtime.js (tests/test_theme.py pins them together).
export const DEFAULT_THEME_PREF: ThemePref = "dark";

function isPref(value: unknown): value is ThemePref {
  return value === "system" || value === "light" || value === "dark";
}

export function loadThemePref(): ThemePref {
  try {
    const raw = localStorage.getItem(THEME_KEY);
    return isPref(raw) ? raw : DEFAULT_THEME_PREF;
  } catch {
    return DEFAULT_THEME_PREF; // private-mode / quota — behave as the default
  }
}

function saveThemePref(pref: ThemePref): void {
  try {
    localStorage.setItem(THEME_KEY, pref);
  } catch {
    // storage unavailable — the choice is best-effort, so a failed write is
    // fine: this session still honors it, the next one starts from the default.
  }
}

// A FRAMED shell (an /explorer/embed pane) must not ask matchMedia: inside an
// iframe the query reflects the parent iframe element's color-scheme, not the
// OS, races the ancestor's paint, and Chrome fires no change event when the
// inherited value settles — a System-pref .fused app landed dark or light at
// random per refresh. Inherit the nearest same-origin ancestor's resolved
// theme instead; ancestors resolve pre-paint, before their iframes exist, so
// the climb never reads an unset one. Returns the resolving window too, so
// subscribeThemePref can observe it for later flips. Mirrors inheritedTheme()
// in static/runtime.js and the index.html bootstrap.
function inheritedTheme(): { theme: Theme; win: Window } | null {
  let w: Window = window;
  try {
    while (w.parent !== w) {
      w = w.parent;
      const el = w.document.documentElement;
      const t = el.getAttribute("data-theme") || el.style.colorScheme;
      if (t === "light" || t === "dark") return { theme: t, win: w };
    }
  } catch {
    // cross-origin ancestor — resolve on our own
  }
  return null;
}

// The OS/browser preference. Defaults to dark when matchMedia is unavailable,
// so a browser that can't answer keeps today's appearance.
export function systemTheme(): Theme {
  const inherited = inheritedTheme();
  if (inherited) return inherited.theme;
  try {
    return window.matchMedia(DARK_QUERY).matches ? "dark" : "light";
  } catch {
    return "dark";
  }
}

// Under a palette preset (Omarchy, Nord, Gruvbox) the palette owns light/dark:
// its mode wins over System/Light/Dark. Until that mode is known (the Omarchy
// palette with no cache and the first fetch still in flight) the stored
// preference stands in.
export function resolveTheme(pref: ThemePref): Theme {
  const mode = presetMode(loadThemePreset());
  if (mode) return mode;
  return pref === "system" ? systemTheme() : pref;
}

export function applyTheme(theme: Theme): void {
  document.documentElement.setAttribute("data-theme", theme);
}

// Write the choice, repaint this window, and tell every listener. Other
// same-origin windows (a second tab, each `/embed` pane shell, every view
// document) converge on the localStorage `storage` event instead — see
// `useResolvedTheme` below and runtime.js.
export function setThemePref(pref: ThemePref): void {
  saveThemePref(pref);
  applyTheme(resolveTheme(pref));
  window.dispatchEvent(new Event(THEME_EVENT));
}

// Subscribe to everything that can change the resolved theme:
//   * this window's own setThemePref (THEME_EVENT),
//   * another window's setThemePref (`storage`),
//   * the OS flipping while the preference is System — including macOS's
//     automatic sunset switch (matchMedia change).
// Returns an unsubscribe. The callback receives the live preference; callers
// resolve it themselves so a System-mode OS flip is observable too.
function subscribeThemePref(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    // A `storage` clear() reports key === null; treat it as "may have changed".
    if (event.key === null || event.key === THEME_KEY) onChange();
  };
  window.addEventListener(THEME_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  let media: MediaQueryList | null = null;
  try {
    media = window.matchMedia(DARK_QUERY);
    media.addEventListener("change", onChange);
  } catch {
    media = null; // no matchMedia — pinned Light/Dark still works
  }
  // A framed shell inherits its System theme (see inheritedTheme) — an OS
  // flip only reaches the top-level document's matchMedia and raises no
  // `storage` event, so follow the resolving ancestor's attribute writes;
  // every frame does this, cascading the flip down one document at a time.
  let observer: MutationObserver | null = null;
  try {
    const source = inheritedTheme();
    if (source) {
      observer = new MutationObserver(onChange);
      observer.observe(source.win.document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "style"],
      });
    }
  } catch {
    observer = null; // cross-origin parent — matchMedia above is all we have
  }
  return () => {
    window.removeEventListener(THEME_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
    media?.removeEventListener("change", onChange);
    observer?.disconnect();
  };
}

// The live preference plus a setter, for the settings menu.
export function useThemePref(): [ThemePref, (pref: ThemePref) => void] {
  const [pref, setPref] = useState<ThemePref>(loadThemePref);
  useEffect(() => subscribeThemePref(() => setPref(loadThemePref())), []);
  return [pref, setThemePref];
}

// The theme actually painted, live: the preference resolved, re-resolved on
// every signal subscribeThemePref knows (own menu, another window, an OS flip
// under System). For the few places that need the answer as a VALUE rather
// than through CSS — an `<img>` cannot read a token, so the app-icon
// recolouring (app-icon-src.ts) picks the hex for this theme itself.
export function useResolvedTheme(): Theme {
  const [theme, setTheme] = useState<Theme>(() => resolveTheme(loadThemePref()));
  useEffect(
    () => subscribeThemeInputs(() => setTheme(resolveTheme(loadThemePref()))),
    []
  );
  return theme;
}

// A counter that moves on every change to what the shell paints: the
// appearance, the preset, the Omarchy palette. For a consumer that bakes
// colours into something CSS cannot reach (the terminal canvas) and must
// re-read them. The Omarchy style is injected before its listeners run, so a
// reader sees the new palette.
export function useThemeEpoch(): number {
  const [epoch, setEpoch] = useState(0);
  useEffect(() => subscribeThemeInputs(() => setEpoch((n) => n + 1)), []);
  return epoch;
}

// Keep `data-theme` on <html> in step with the preference for the lifetime of
// the app. The FIRST application already happened in index.html's inline
// bootstrap (before paint) — this only handles later changes, so mounting it
// can never cause a flash.
export function useThemeSync(): void {
  useEffect(() => {
    reportNativeTheme(nativePref());
    return subscribeThemeInputs(() => {
      applyTheme(resolveTheme(loadThemePref()));
      reportNativeTheme(nativePref());
    });
  }, []);
}

// What the window chrome follows: the stored preference, or the palette's own
// mode when a palette preset forces it.
function nativePref(): ThemePref {
  return presetMode(loadThemePreset()) ?? loadThemePref();
}

// Tell the native macOS window the PREFERENCE (system/light/dark) so its
// titlebar can follow the in-app theme, not just the OS. A no-op in a browser
// (no handler) and in any frame but the top one — an embed must not drive the
// window chrome. index.html's bootstrap posts the same message pre-paint.
function reportNativeTheme(pref: ThemePref): void {
  try {
    if (window.parent !== window) return;
    const w = window as unknown as {
      webkit?: { messageHandlers?: { fusedTheme?: { postMessage(m: string): void } } };
    };
    w.webkit?.messageHandlers?.fusedTheme?.postMessage(pref);
  } catch {
    // best-effort chrome tint
  }
}

// ---------------------------------------------------------------- colour presets
//
// A preset is ORTHOGONAL to the Appearance pref above: each preset carries a
// dark and a light variant, so `data-theme` keeps meaning the light/dark BASE
// for every existing consumer (Tailwind's dark variant, runtime.js, templates).
// The preset is a second attribute, `data-theme-name`, on the top-level shell
// <html>; tokens.css keys its per-preset palettes off it. Views never see it.
//
// A PALETTE preset (Omarchy, Nord, Gruvbox) has no tokens.css block: its tokens
// are generated from a palette (lib/omarchyTheme.ts) into an injected <style>,
// and its light/dark mode comes from that palette. Such a preset also carries
// `data-theme-palette` on <html>, the one hook the per-app CSS (chat, bots,
// hljs) keys off.

// Must stay in sync with the pre-paint bootstrap in `frontend/index.html`
// (tests/test_theme.py pins the two spellings together).
export const PRESET_KEY = "fused-render:theme-preset";

const PRESET_EVENT = "fused:themepresetchange";

export type ThemePreset =
  | "default"
  | "high-contrast"
  | "midnight"
  | "nord"
  | "gruvbox"
  | "omarchy";

// Every OS offers these. Nord and Gruvbox are palette presets with bundled
// palettes (lib/bundledPalettes.ts).
export const THEME_PRESETS: readonly { id: ThemePreset; label: string }[] = [
  { id: "default", label: "Default" },
  { id: "high-contrast", label: "High contrast" },
  { id: "midnight", label: "Midnight" },
  { id: "nord", label: "Nord" },
  { id: "gruvbox", label: "Gruvbox" },
];

// Offered only where the server answers with an Omarchy theme (an Omarchy
// desktop; see `presetOptions`): its colours, light/dark mode and font come
// from the desktop's current theme, not from tokens.css.
export const OMARCHY_PRESET = { id: "omarchy", label: "Omarchy" } as const;

function isBundledPreset(id: string): id is BundledPaletteId {
  return Object.prototype.hasOwnProperty.call(BUNDLED_PALETTES, id);
}

/** Whether `id` is a palette-driven preset: its tokens come from a palette, not
 * from tokens.css. */
export function isPalettePreset(id: string): boolean {
  return id === OMARCHY_PRESET.id || isBundledPreset(id);
}

/** The light/dark mode a palette preset dictates, or null when the preset has
 * none (a tokens.css preset) or it is not known yet (the Omarchy palette before
 * its first answer). */
export function presetMode(id: ThemePreset): Theme | null {
  if (isBundledPreset(id)) return BUNDLED_PALETTES[id].mode;
  return id === OMARCHY_PRESET.id ? omarchyMode() : null;
}

function isPreset(value: unknown): value is ThemePreset {
  return value === OMARCHY_PRESET.id || THEME_PRESETS.some((p) => p.id === value);
}

export function loadThemePreset(): ThemePreset {
  try {
    const raw = localStorage.getItem(PRESET_KEY);
    return isPreset(raw) ? raw : "default";
  } catch {
    return "default"; // private-mode / quota — behave as the default
  }
}

function saveThemePreset(id: ThemePreset): void {
  try {
    localStorage.setItem(PRESET_KEY, id);
  } catch {
    // best-effort, like the appearance pref: this session still honors it.
  }
}

export const PALETTE_STYLE_ID = "fused-palette-theme";

// A bundled palette preset's tokens, injected the moment it is applied; any
// other preset removes the style. (The Omarchy preset's style is the store's.)
function paintBundledStyle(id: ThemePreset): void {
  const doc = document;
  if (!doc.head) return;
  const el = doc.getElementById(PALETTE_STYLE_ID);
  if (!isBundledPreset(id)) {
    el?.remove();
    return;
  }
  const css = omarchyCss(BUNDLED_PALETTES[id], id);
  if (el) {
    if (el.textContent !== css) el.textContent = css;
    return;
  }
  const style = doc.createElement("style");
  style.id = PALETTE_STYLE_ID;
  style.textContent = css;
  doc.head.appendChild(style);
}

// `default` is the absence of the attribute, so a document with no preset
// renders exactly as it always did.
export function applyPreset(id: ThemePreset): void {
  const el = document.documentElement;
  // The tokens go in before the attributes that select them.
  paintBundledStyle(id);
  if (id === "default") el.removeAttribute("data-theme-name");
  else el.setAttribute("data-theme-name", id);
  if (isPalettePreset(id)) el.setAttribute("data-theme-palette", "");
  else el.removeAttribute("data-theme-palette");
}

export function setThemePreset(id: ThemePreset): void {
  saveThemePreset(id);
  applyPreset(id);
  window.dispatchEvent(new Event(PRESET_EVENT));
}

function subscribeThemePreset(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === PRESET_KEY) onChange();
  };
  window.addEventListener(PRESET_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(PRESET_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

// Everything that can change the resolved theme or the painted palette: the
// appearance inputs, the preset, and the Omarchy palette.
function subscribeThemeInputs(onChange: () => void): () => void {
  const offs = [
    subscribeThemePref(onChange),
    subscribeThemePreset(onChange),
    subscribeOmarchy(onChange),
  ];
  return () => offs.forEach((off) => off());
}

/** The presets the settings menu offers: the static list, plus Omarchy where it
 * is available (or while it is the stored choice, so the select has a row to
 * show). */
export function presetOptions(
  omarchyAvailable: boolean,
  stored: ThemePreset,
): readonly { id: ThemePreset; label: string }[] {
  return omarchyAvailable || stored === OMARCHY_PRESET.id ? [...THEME_PRESETS, OMARCHY_PRESET] : THEME_PRESETS;
}

// The settings list's presets. Omarchy joins once the server answers with a
// theme (the probe answers once on mount).
export function usePresetOptions(): readonly { id: ThemePreset; label: string }[] {
  const [available, setAvailable] = useState(omarchyState().available === true);
  const [preset] = useThemePreset();
  useEffect(() => {
    let live = true;
    void probeOmarchy().then((s) => live && setAvailable(s.available === true));
    const off = subscribeOmarchy(() => setAvailable(omarchyState().available === true));
    return () => {
      live = false;
      off();
    };
  }, []);
  return presetOptions(available, preset);
}

/** The mode the active palette preset dictates, once known, live; null when the
 * appearance preference decides. */
export function usePresetMode(): Theme | null {
  const [mode, setMode] = useState(() => presetMode(loadThemePreset()));
  useEffect(
    () => subscribeThemeInputs(() => setMode(presetMode(loadThemePreset()))),
    [],
  );
  return mode;
}

// The live preset plus a setter, for the settings menu.
export function useThemePreset(): [ThemePreset, (id: ThemePreset) => void] {
  const [preset, setPreset] = useState<ThemePreset>(loadThemePreset);
  useEffect(() => subscribeThemePreset(() => setPreset(loadThemePreset())), []);
  return [preset, setThemePreset];
}

// Keep `data-theme-name` (and a palette preset's tokens) in step with the stored
// preset (another tab's change arrives via `storage`). The first application is
// index.html's bootstrap, then main.tsx's `applyPreset` before the first render.
export function useThemePresetSync(): void {
  useEffect(() => {
    const sync = () => {
      const id = loadThemePreset();
      applyPreset(id);
      setOmarchyActive(id === OMARCHY_PRESET.id);
    };
    sync();
    const offPreset = subscribeThemePreset(sync);
    // The stored preset is Omarchy but the server says there is no Omarchy
    // theme (another desktop, or Omarchy removed): go back to the default. The
    // store reports "unavailable" only for a first answer or a repeated one, so
    // a theme switch caught mid-write does not land here.
    const offOmarchy = subscribeOmarchy(() => {
      if (loadThemePreset() === "omarchy" && omarchyState().available === false) {
        setThemePreset("default");
      }
    });
    return () => {
      offPreset();
      offOmarchy();
      setOmarchyActive(false);
    };
  }, []);
}
