// The palettes of the Nord and Gruvbox colour presets, bundled so they paint
// with no fetch and no flash on every OS.
//
// Each one is Omarchy's own theme of that name (`themes/<name>/colors.toml` in
// the Omarchy repo), resolved once through `fused_render.omarchy_theme._resolve`
// (every alias and derived shade filled in, the same cascade the server runs on
// an Omarchy desktop) and pasted here as constants. They go through the same
// generator as the Omarchy preset (`omarchyCss`), so they get its contrast work.
// Both are dark; under a palette preset the palette's mode decides light or dark.
import type { OmarchyPalette } from "@platform/lib/omarchyTheme";

export type BundledPaletteId = "nord" | "gruvbox";

export const BUNDLED_PALETTES: Record<BundledPaletteId, OmarchyPalette> = {
  nord: {
    mode: "dark",
    colors: {
      accent: "#81a1c1", selection: "#434c5e", muted: "#4c566a", background: "#2e3440",
      dark_background: "#222730", darker_background: "#191c23", lighter_background: "#3b4252",
      foreground: "#d8dee9", dark_foreground: "#667080", light_foreground: "#adb5c4",
      bright_foreground: "#d8dee9", red: "#bf616a", yellow: "#ebcb8b", orange: "#d5967a",
      green: "#a3be8c", cyan: "#88c0d0", blue: "#81a1c1", magenta: "#b48ead", brown: "#6a4b3d",
      bright_red: "#bf616a", bright_yellow: "#ebcb8b", bright_green: "#a3be8c",
      bright_cyan: "#8fbcbb", bright_blue: "#81a1c1", bright_magenta: "#b48ead",
      color0: "#2e3440", color1: "#bf616a", color2: "#a3be8c", color3: "#ebcb8b",
      color4: "#81a1c1", color5: "#b48ead", color6: "#88c0d0", color7: "#d8dee9",
      color8: "#4c566a", color9: "#bf616a", color10: "#a3be8c", color11: "#ebcb8b",
      color12: "#81a1c1", color13: "#b48ead", color14: "#8fbcbb", color15: "#d8dee9",
      cursor: "#d8dee9",
    },
  },
  gruvbox: {
    mode: "dark",
    colors: {
      accent: "#7daea3", selection: "#504945", muted: "#665c54", background: "#282828",
      dark_background: "#1e1e1e", darker_background: "#161616", lighter_background: "#3c3836",
      foreground: "#d4be98", dark_foreground: "#7c6f64", light_foreground: "#bdae93",
      bright_foreground: "#d4be98", red: "#ea6962", yellow: "#d8a657", orange: "#e1875c",
      green: "#a9b665", cyan: "#89b482", blue: "#7daea3", magenta: "#d3869b", brown: "#70432e",
      bright_red: "#ea6962", bright_yellow: "#d8a657", bright_green: "#a9b665",
      bright_cyan: "#89b482", bright_blue: "#7daea3", bright_magenta: "#d3869b",
      color0: "#282828", color1: "#ea6962", color2: "#a9b665", color3: "#d8a657",
      color4: "#7daea3", color5: "#d3869b", color6: "#89b482", color7: "#d4be98",
      color8: "#665c54", color9: "#ea6962", color10: "#a9b665", color11: "#d8a657",
      color12: "#7daea3", color13: "#d3869b", color14: "#89b482", color15: "#d4be98",
      cursor: "#d4be98",
    },
  },
};
