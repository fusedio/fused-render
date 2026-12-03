// A canvas's mark wherever it is listed by name: the Marketplace's initials
// tile (AppIcon) drawn SOFT — a pale wash of its hue with the initials in that
// hue (canvases.css `.canvas-tile`), so a list of canvases is not a list of one
// glyph and a canvas never reads as a loud app icon. The hue is hashed from
// the canvas NAME, the one key every surface has (the Home widget's icons
// grid, the sidebar's Canvases rows and rail, the tab strip), so a canvas
// wears the same colour everywhere.
import { AppIcon } from "@platform/ui/appstore/AppIcon";

export function CanvasTile({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <AppIcon
      name={name}
      seed={name}
      size={size}
      // AppIcon floors its initials at 10px, which overflows a 14–16px tile.
      fontSize={size < 24 ? Math.round(size * 0.5) : undefined}
      className="canvas-tile"
    />
  );
}
