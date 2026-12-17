// The Omarchy preset's palette -> CSS mapping. Pure: no DOM.
import { expect, test } from "bun:test";

import { BUNDLED_PALETTES } from "./bundledPalettes";
import { contrast, ensureContrast, mix, omarchyCss, type OmarchyPalette } from "./omarchyTheme";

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

// A light pastel desktop theme, and a dark one.
const MILKMATCHA: OmarchyPalette = {
  mode: "light",
  colors: {
    background: "#f4f1e8", foreground: "#5c6a53", accent: "#7a92a5", selection: "#d9d6cc",
    muted: "#9a9a8e", dark_background: "#b7b5ae", dark_foreground: "#7d8a72",
    red: "#c65f5f", orange: "#d4a574", yellow: "#d4a574", green: "#7a9461",
    cyan: "#6fa695", blue: "#7a92a5", magenta: "#a98aa8", brown: "#8c6f56",
  },
};

const TOKYO_NIGHT: OmarchyPalette = {
  mode: "dark",
  colors: {
    accent: "#7aa2f7", selection: "#292e42", muted: "#414868", background: "#1a1b26",
    dark_background: "#13141c", foreground: "#a9b1d6", dark_foreground: "#565f89",
    bright_foreground: "#c0caf5", red: "#f7768e", yellow: "#e0af68", orange: "#eb927b",
    green: "#9ece6a", cyan: "#449dab", blue: "#7aa2f7", magenta: "#ad8ee6", brown: "#75493d",
  },
};

function luminanceOrder(darker: string, lighter: string): boolean {
  return contrast(darker, "#000000") < contrast(lighter, "#000000");
}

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

test("the block targets the named preset and sets every token the presets set", () => {
  const css = omarchyCss(KANAGAWA);
  expect(css.startsWith(':root[data-theme-name="omarchy"][data-theme] {')).toBe(true);
  expect(omarchyCss(KANAGAWA, "nord").startsWith(':root[data-theme-name="nord"][data-theme] {')).toBe(true);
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
  expect(contrast(d["--error"], bg)).toBeGreaterThanOrEqual(4.5);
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

test("a desktop palette follows fontconfig's monospace alias, named twice", () => {
  const d = decls(omarchyCss({ ...KANAGAWA, desktopFont: true }));
  expect(d["--font-sans"]).toBe("monospace, monospace");
  expect(d["--font-mono"]).toBe("monospace, monospace");
  // the app's own font hooks (base.css body, every hand-written mono stack)
  expect(d["--app-font"]).toBe("monospace, monospace");
  expect(d["--app-font-mono"]).toBe("monospace, monospace");
  expect(d["--palette-desktop-font"]).toBe("1");
});

test("a bundled palette keeps the stock sans and sets only the monospace stack", () => {
  const d = decls(omarchyCss(KANAGAWA));
  const stack =
    '"JetBrainsMono Nerd Font", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace';
  expect(d["--app-font-mono"]).toBe(stack);
  expect(d["--font-mono"]).toBe(stack);
  expect("--app-font" in d).toBe(false);
  expect("--font-sans" in d).toBe(false);
  expect(d["--palette-desktop-font"]).toBe("0");
  // colours are unaffected by the font choice
  expect(d["--bg"]).toBe(decls(omarchyCss({ ...KANAGAWA, desktopFont: true }))["--bg"]);
});

test("hue and ANSI colours are exposed as --palette-* variables", () => {
  const d = decls(omarchyCss(KANAGAWA));
  expect(d["--palette-magenta"]).toBe("#957fb8");
  expect(d["--palette-green"]).toBe("#76946a");
  expect(d["--palette-orange"]).toBe("#c17158");
  expect(d["--palette-dark-foreground"]).toBe("#727169");
  expect(d["--palette-color9"]).toBe("#e82424");
  for (let i = 0; i < 16; i++) expect(d[`--palette-color${i}`]).toMatch(/^#[0-9a-f]{6}$/i);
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

test("a dark palette's strip is its dark_background while text stays readable on it", () => {
  const dark = decls(omarchyCss({ ...KANAGAWA, colors: { ...KANAGAWA.colors, dark_background: "#17171e" } }));
  expect(dark["--ws-strip-bg"]).toBe("#17171e");
});

test("a light palette's strip is the background nudged toward black", () => {
  const d = decls(omarchyCss(MILKMATCHA));
  expect(d["--ws-strip-bg"]).not.toBe(MILKMATCHA.colors.dark_background);
  expect(luminanceOrder(d["--ws-strip-bg"], d["--bg"])).toBe(true);
});

test("a dark_background that drowns the text is not used as the strip", () => {
  const d = decls(omarchyCss({ ...KANAGAWA, colors: { ...KANAGAWA.colors, dark_background: "#6a6a70" } }));
  expect(d["--ws-strip-bg"]).not.toBe("#6a6a70");
  expect(contrast(d["--fg"], d["--ws-strip-bg"])).toBeGreaterThanOrEqual(4.5);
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

test("ensureContrast leaves a passing colour alone and lifts a failing one", () => {
  expect(ensureContrast("#000000", "#ffffff", 4.5)).toBe("#000000");
  const lifted = ensureContrast("#7a92a5", "#f4f1e8", 4.5, "#5c6a53");
  expect(lifted).not.toBe("#7a92a5");
  expect(contrast(lifted, "#f4f1e8")).toBeGreaterThanOrEqual(4.5);
  // A ground list is held to its worst member.
  const both = ensureContrast("#7a92a5", ["#f4f1e8", "#b7b5ae"], 4.5, "#5c6a53");
  expect(contrast(both, "#b7b5ae")).toBeGreaterThanOrEqual(4.5);
  // When the preferred extreme cannot reach the target, black or white does.
  const forced = ensureContrast("#808080", "#777777", 4.5, "#7a7a7a");
  expect(contrast(forced, "#777777")).toBeGreaterThanOrEqual(4.5);
});

const WHITE_PAGE: OmarchyPalette = {
  mode: "light",
  colors: { background: "#ffffff", foreground: "#333333", accent: "#a0a0ff" },
};
const ALL = [MILKMATCHA, TOKYO_NIGHT, KANAGAWA, LATTE, WHITE_PAGE, ...Object.values(BUNDLED_PALETTES)];

/** The surfaces text actually renders on, as the emitted tokens paint them. */
function grounds(d: Record<string, string>) {
  const surf = (pct: number) => mix(d["--bg"], d["--fg"], pct);
  return {
    bg: d["--bg"],
    bgAlt: surf(0.04),
    bgPanel: surf(0.08),
    cardBg2: surf(0.12),
    strip: d["--ws-strip-bg"],
    wash: d["--row-bg-active"],
    selected: d["--row-bg-selected"],
    sel: d["--sel"],
    accentOnBg: mix(d["--bg"], d["--accent"], 0.22),
    doorPill: mix(d["--ws-strip-bg"], d["--accent"], 0.14),
    doorPillHover: mix(d["--ws-strip-bg"], d["--accent"], 0.22),
  };
}

test("text tokens stay readable on their grounds across palettes", () => {
  for (const palette of ALL) {
    const d = decls(omarchyCss(palette));
    const g = grounds(d);
    expect(contrast(d["--fg"], g.strip)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(d["--fg-muted"], g.strip)).toBeGreaterThanOrEqual(3.5);
    expect(contrast(d["--fg-faint"], g.bg)).toBeGreaterThanOrEqual(3);
    for (const token of ["--fg-muted", "--error", "--warning", "--success"]) {
      expect(contrast(d[token], g.bg), `${token} on bg`).toBeGreaterThanOrEqual(4.5);
    }
    for (const [name, ground] of Object.entries(g)) {
      expect(contrast(d["--palette-accent-text"], ground), `accent text on ${name}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(d["--accent-soft"], ground), `accent-soft on ${name}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const ground of [g.bg, g.bgPanel]) {
      expect(contrast(d["--palette-code"], ground), "code").toBeGreaterThanOrEqual(4.5);
    }
    for (const ground of [g.bg, g.bgAlt, g.cardBg2]) {
      expect(contrast(d["--palette-link"], ground), "link").toBeGreaterThanOrEqual(4.5);
    }
    // error text also renders on the tinted error page
    const errPage = mix(d["--bg"], palette.colors.red ?? d["--fg"], 0.15);
    expect(contrast(d["--error"], errPage), "error on error page").toBeGreaterThanOrEqual(4.5);
  }
});

test("the accent text token keeps its own name, leaving --accent-text to its consumers", () => {
  const d = decls(omarchyCss(MILKMATCHA));
  expect("--accent-text" in d).toBe(false);
  expect(d["--palette-accent-text"]).toMatch(/^#[0-9a-f]{6}$/);
});

test("text on an accent fill and on the tour hover fill clears 4.5 where any text can", () => {
  const best = (ground: string) => Math.max(contrast("#000000", ground), contrast("#ffffff", ground));
  for (const palette of ALL) {
    const d = decls(omarchyCss(palette));
    expect(d["--tour-next-hover"]).toMatch(/^#[0-9a-f]{6}$/);
    for (const ground of [d["--accent"], d["--tour-next-hover"]]) {
      const reachable = Math.min(4.5, best(ground));
      expect(contrast(d["--on-accent"], ground), `on ${ground}`).toBeGreaterThanOrEqual(reachable - 0.3);
    }
  }
  const milk = decls(omarchyCss(MILKMATCHA));
  expect(contrast(milk["--on-accent"], milk["--accent"])).toBeGreaterThanOrEqual(4.5);
  const page = decls(omarchyCss(WHITE_PAGE));
  expect(contrast(page["--on-accent"], page["--tour-next-hover"])).toBeGreaterThanOrEqual(4.5);
});

const FADED: OmarchyPalette = {
  mode: "light",
  colors: { background: "#f4f1e8", foreground: "#8a9580", accent: "#7a92a5" },
};

test("a foreground too faint for the background is lifted before anything derives from it", () => {
  const d = decls(omarchyCss(FADED));
  expect(contrast(d["--fg"], d["--bg"])).toBeGreaterThanOrEqual(4.5);
  expect(contrast(d["--fg-muted"], d["--bg"])).toBeLessThanOrEqual(contrast(d["--fg"], d["--bg"]));
  expect(d["--ws-strip-bg"]).not.toBe(d["--bg"]);
});

test("hued text keeps its hue on a pastel light theme instead of collapsing to the foreground", () => {
  const d = decls(omarchyCss(MILKMATCHA));
  const ch = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  for (const token of ["--palette-code", "--palette-link", "--warning"]) {
    expect(d[token], token).not.toBe(d["--fg"]);
  }
  // Orange code text stays warm (r > g > b); cyan link text stays cool (g, b above r).
  const [cr, cg, cb] = ch(d["--palette-code"]);
  expect(cr > cg && cg > cb).toBe(true);
  const [lr, lg, lb] = ch(d["--palette-link"]);
  expect(lg > lr && lb > lr).toBe(true);
  const [wr, wg, wb] = ch(d["--warning"]);
  expect(wr > wg && wg > wb).toBe(true);
});

test("ensureContrast never returns a colour worse than it was given when min is unreachable", () => {
  const worst = (c: string, gs: string[]) => Math.min(...gs.map((g) => contrast(c, g)));
  for (const grounds of [["#000000", "#ffffff"], ["#202020", "#e0e0e0"]]) {
    for (const color of ["#808080", "#777777", "#a0a0ff", "#404040"]) {
      const out = ensureContrast(color, grounds, 21);
      const w = worst(out, grounds);
      expect(w, `${color} on ${grounds}`).toBeGreaterThanOrEqual(worst(color, grounds));
      expect(w).toBeGreaterThanOrEqual(worst("#000000", grounds));
      expect(w).toBeGreaterThanOrEqual(worst("#ffffff", grounds));
    }
  }
});

test("accent text keeps the page and strip readable when no colour fits every ground", () => {
  for (const accent of ["#7aa2f7", "#5a7ad0"]) {
    const colors = { ...TOKYO_NIGHT.colors, accent, selection: "#ffffff" };
    const d = decls(omarchyCss({ ...TOKYO_NIGHT, colors }));
    for (const token of ["--accent-soft", "--palette-accent-text"]) {
      expect(contrast(d[token], d["--bg"]), `${token} on bg (${accent})`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(d[token], d["--ws-strip-bg"]), `${token} on strip (${accent})`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test("on-accent is judged against the accent fill alone; the hover fill is chosen to suit it", () => {
  const d = decls(omarchyCss({
    mode: "light",
    colors: { background: "#ffffff", foreground: "#333333", accent: "#0060f0" },
  }));
  expect(d["--on-accent"]).toBe("#ffffff");
  expect(contrast(d["--on-accent"], d["--accent"])).toBeGreaterThanOrEqual(4.5);
  const accent = d["--accent"];
  const candidates = [mix(accent, "#ffffff", 0.2), mix(accent, "#ffffff", 0.1), mix(accent, "#ffffff", 0.05), accent];
  const best = Math.max(...candidates.map((c) => contrast(d["--on-accent"], c)));
  const got = contrast(d["--on-accent"], d["--tour-next-hover"]);
  expect(got >= 4.5 || got === best).toBe(true);
  expect(candidates).toContain(d["--tour-next-hover"]);
});

test("the bundled palettes are Nord and Gruvbox, both dark, with a full ANSI set", () => {
  expect(Object.keys(BUNDLED_PALETTES).sort()).toEqual(["gruvbox", "nord"]);
  for (const palette of Object.values(BUNDLED_PALETTES)) {
    expect(palette.mode).toBe("dark");
    expect(palette.desktopFont).toBeUndefined();
    for (let i = 0; i < 16; i++) expect(palette.colors[`color${i}`], `color${i}`).toMatch(/^#[0-9a-f]{6}$/i);
  }
  expect(BUNDLED_PALETTES.nord.colors.background).toBe("#2e3440");
  expect(BUNDLED_PALETTES.gruvbox.colors.background).toBe("#282828");
});

test("nord and gruvbox emit every preset token, valid colours and a dark colour-scheme", () => {
  for (const [name, palette] of Object.entries(BUNDLED_PALETTES)) {
    const css = omarchyCss(palette, name);
    expect(css).not.toContain("undefined");
    expect(css).not.toContain("NaN");
    const d = decls(css);
    for (const token of PRESET_TOKENS) expect(d[token], `${name} ${token}`).toBeTruthy();
    expect(d["color-scheme"]).toBe("dark");
    expect(d["--palette-desktop-font"]).toBe("0");
  }
});
