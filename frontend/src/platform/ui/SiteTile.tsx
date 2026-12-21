// A SITE FILE'S MARK (D1742, SPEC BT-16): a neutral letter tile with the
// site's first letter — the canvases' soft initials tile (AppIcon drawn
// `canvas-tile`) in grey, so a profile's sites read as a list of sites and
// never borrow a colour that means something else. Nothing saves a favicon
// yet; real site icons are later.
import { AppIcon } from "@platform/ui/appstore/AppIcon";

/** The letter a site shows: its first letter or digit, upper case. */
export function siteLetter(site: string): string {
  const m = /[\p{L}\p{N}]/u.exec(site);
  return m ? m[0].toLocaleUpperCase() : "?";
}

export function SiteTile({ site, size = 16 }: { site: string; size?: number }) {
  return (
    <AppIcon
      name={siteLetter(site)}
      seed={site}
      size={size}
      // AppIcon floors its letters at 10px, which overflows a 14–16px tile.
      fontSize={size < 24 ? Math.round(size * 0.56) : undefined}
      className="canvas-tile site-tile"
    />
  );
}
