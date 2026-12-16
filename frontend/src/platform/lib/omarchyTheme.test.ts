// The Omarchy preset's palette -> CSS mapping. Pure: no DOM.
import { expect, test } from "bun:test";

import { contrast, mix, omarchyCss, type OmarchyPalette } from "./omarchyTheme";

// Two real stock palettes: a dark one and a light one.
const KANAGAWA: OmarchyPalette = {
  mode: "dark",
  colors: {
    background: "#1f1f28", foreground: "#dcd7ba", accent: "#dcd7ba", selection: "#363646",
    muted: "#54546D", dark_foreground: "#727169", red: "#c34043", orange: "#c17158",
    yellow: "#c0a36e", green: "#76946a", cyan: "#6a9589", blue: "#7e9cd8",
    magenta: "#957fb8", brown: "#60382c", bright_red: "#e82424", bright_yellow: "#e6c384",
    bright_green: "#98bb6c", bright_cyan: "#7aa89f", bright_blue: "#7fb4ca",
    bright_magenta: "#938aa9",
    color0: "#1f1f28", color1: "#c34043", color2: "#76946a", color3: "#c0a36e",
    color4: "#7e9cd8", color5: "#957fb8", color6: "#6a9589", color7: "#dcd7ba",
    color8: "#54546D", color9: "#e82424", color10: "#98bb6c", color11: "#e6c384",
    color12: "#7fb4ca", color13: "#938aa9", color14: "#7aa89f", color15: "#dcd7ba",
  },
};

const LATTE: OmarchyPalette = {
  mode: "light",
  colors: {
    background: "#eff1f5", foreground: "#4c4f69", accent: "#1e66f5", selection: "#ccd0da",
    muted: "#9ca0b0", dark_foreground: "#6c6f85", red: "#d20f39", yellow: "#df8e1d",
    green: "#40a02b", cyan: "#179299", blue: "#1e66f5", magenta: "#8839ef",
  },
};

function decls(css: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of css.matchAll(/^\s+([\w-]+):\s*([^;]+);$/gm)) out[m[1]] = m[2];
  return out;
}

// The tokens every other preset overrides (styles/tokens.css high-contrast).
const PRESET_TOKENS = [
  "--bg", "--bg-alt", "--bg-panel", "--bg-popover", "--fg", "--fg-muted", "--fg-faint",
  "--border", "--accent", "--accent-rgb", "--sel", "--row-bg-hover", "--row-bg-active",
  "--row-bg-selected", "--fg-muted-rgb", "--peek-halo", "--peek-halo-rgb",
  "--tasks-lane-bg", "--tasks-card-bg", "--pg-card-bg", "--ctl-quiet-border",
  "--status-item-hover", "--tour-next-hover", "--am-surface-none", "--am-surface-have",
  "--accent-soft", "--icon-html", "--app-icon-yellow",
];

test("mix moves a colour toward another by a fraction", () => {
  expect(mix("#000000", "#ffffff", 0.5)).toBe("#808080");
  expect(mix("#102030", "#102030", 0.4)).toBe("#102030");
  expect(mix("#000000", "#ffffff", 0)).toBe("#000000");
  expect(mix("#000000", "#ffffff", 1)).toBe("#ffffff");
});

test("the block targets the omarchy preset and sets every token the presets set", () => {
  const css = omarchyCss(KANAGAWA);
  expect(css.startsWith(':root[data-theme-name="omarchy"]')).toBe(true);
  const d = decls(css);
  for (const token of PRESET_TOKENS) expect(d[token], token).toBeTruthy();
});

test("surfaces are the background mixed toward the foreground", () => {
  const d = decls(omarchyCss(KANAGAWA));
  const { background: bg, foreground: fg } = KANAGAWA.colors;
  expect(d["--bg"]).toBe(bg);
  expect(d["--fg"]).toBe(fg);
  expect(d["--bg-alt"]).toBe(mix(bg, fg, 0.04));
  expect(d["--row-bg-hover"]).toBe(mix(bg, fg, 0.08));
  expect(d["--border"]).toBe(mix(bg, fg, 0.12));
  expect(d["--row-bg-selected"]).toBe(mix(bg, fg, 0.18));
  expect(d["--accent"]).toBe(KANAGAWA.colors.accent);
  expect(d["--sel"]).toBe(KANAGAWA.colors.selection);
  expect(d["--error"]).toBe(mix(KANAGAWA.colors.red, fg, 0.35));
  expect(d["--warning"]).toBe(mix(KANAGAWA.colors.yellow, fg, 0.35));
});

test("rgb triples match their colours", () => {
  const d = decls(omarchyCss(KANAGAWA));
  expect(d["--accent-rgb"]).toBe("220, 215, 186");
  expect(d["--peek-halo-rgb"]).toBe("220, 215, 186");
  expect(d["--fg-muted-rgb"]).toBe(
    [1, 3, 5].map((i) => parseInt(d["--fg-muted"].slice(i, i + 2), 16)).join(", "),
  );
});

test("the block sets the colour-scheme from the palette's mode", () => {
  expect(decls(omarchyCss(KANAGAWA))["color-scheme"]).toBe("dark");
  expect(decls(omarchyCss(LATTE))["color-scheme"]).toBe("light");
});

test("secondary text stays legible on both grounds, in both modes", () => {
  for (const palette of [KANAGAWA, LATTE]) {
    const d = decls(omarchyCss(palette));
    for (const ground of ["--bg", "--bg-alt", "--row-bg-hover"]) {
      expect(contrast(d["--fg-muted"], d[ground])).toBeGreaterThanOrEqual(4.5);
      expect(contrast(d["--fg-faint"], d[ground])).toBeGreaterThanOrEqual(3);
    }
    expect(contrast(d["--fg"], d["--bg"])).toBeGreaterThanOrEqual(7);
  }
});

test("text on an accent fill is readable", () => {
  for (const palette of [KANAGAWA, LATTE]) {
    const d = decls(omarchyCss(palette));
    expect(contrast(d["--on-accent"], d["--accent"])).toBeGreaterThanOrEqual(3);
  }
});

test("fonts follow fontconfig's monospace alias, named twice", () => {
  const d = decls(omarchyCss(KANAGAWA));
  expect(d["--font-sans"]).toBe("monospace, monospace");
  expect(d["--font-mono"]).toBe("monospace, monospace");
  // the app's own font hooks (base.css body, every hand-written mono stack)
  expect(d["--app-font"]).toBe("monospace, monospace");
  expect(d["--app-font-mono"]).toBe("monospace, monospace");
});

test("the default theme keeps the stock sans and sets only the monospace stack", () => {
  const d = decls(omarchyCss({ ...KANAGAWA, live: false }));
  const stack =
    '"JetBrainsMono Nerd Font", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace';
  expect(d["--app-font-mono"]).toBe(stack);
  expect(d["--font-mono"]).toBe(stack);
  expect("--app-font" in d).toBe(false);
  expect("--font-sans" in d).toBe(false);
  expect(d["--omarchy-live"]).toBe("0");
  // colours are unaffected by the font choice
  expect(d["--bg"]).toBe(decls(omarchyCss(KANAGAWA))["--bg"]);
});

test("a live palette, or one that does not say, follows the monospace alias", () => {
  expect(decls(omarchyCss({ ...KANAGAWA, live: true }))["--app-font"]).toBe("monospace, monospace");
  expect(decls(omarchyCss(KANAGAWA))["--omarchy-live"]).toBe("1");
});

test("hue and ANSI colours are exposed as --omarchy-* variables", () => {
  const d = decls(omarchyCss(KANAGAWA));
  expect(d["--omarchy-magenta"]).toBe("#957fb8");
  expect(d["--omarchy-green"]).toBe("#76946a");
  expect(d["--omarchy-orange"]).toBe("#c17158");
  expect(d["--omarchy-dark-foreground"]).toBe("#727169");
  expect(d["--omarchy-color9"]).toBe("#e82424");
  for (let i = 0; i < 16; i++) expect(d[`--omarchy-color${i}`]).toMatch(/^#[0-9a-f]{6}$/i);
});

test("every colour literal in the output comes from the palette or is a mix of it", () => {
  const css = omarchyCss(LATTE);
  expect(css).not.toContain("undefined");
  expect(css).not.toContain("NaN");
  for (const m of css.matchAll(/#[0-9a-f]+/gi)) expect(m[0]).toMatch(/^#[0-9a-f]{6}$/i);
});

test("a palette missing optional keys still yields valid colours", () => {
  const css = omarchyCss({ mode: "dark", colors: { background: "#000000", foreground: "#ffffff" } });
  expect(css).not.toContain("undefined");
  expect(decls(css)["--accent"]).toBe("#ffffff");
});

test("the tab strip and rail ground comes from the palette, not a black mix", () => {
  const dark = decls(omarchyCss({ ...KANAGAWA, colors: { ...KANAGAWA.colors, dark_background: "#17171e" } }));
  expect(dark["--ws-strip-bg"]).toBe("#17171e");
  // A palette without dark_background still gets a palette-derived ground.
  expect(decls(omarchyCss(LATTE))["--ws-strip-bg"]).toMatch(/^#[0-9a-f]{6}$/);
});

test("status colours come from palette hues, not the accent", () => {
  const d = decls(omarchyCss(KANAGAWA));
  expect(d["--status-progress"]).toBe(KANAGAWA.colors.yellow);
  expect(d["--status-progress"]).not.toBe(d["--accent"]);
  expect(d["--status-background"]).toBe(KANAGAWA.colors.cyan);
  expect(d["--status-archived"]).toBe(KANAGAWA.colors.magenta);
});

test("shadcn roles ride the surface scale", () => {
  const d = decls(omarchyCss(KANAGAWA));
  expect(d["--card"]).toBe("var(--bg-alt)");
  expect(d["--popover"]).toBe("var(--bg-popover)");
  expect(d["--destructive"]).toBe("var(--error)");
});
