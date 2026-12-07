// An app's icon as a rounded-square tile — the Marketplace's cards, rows and
// detail hero, and (phase 2) the `.fused` install page. Generic on purpose:
// it takes a src and a name, never a catalog entry.
//
// No icon (most community apps ship none), a failed load, or an image still
// decoding: a TINTED TILE WITH INITIALS, its hue hashed from `seed` (the slug)
// so an app keeps its colour across every surface and reload. The hues are the
// `--app-icon-*` tokens, so both themes repaint them. The image fades in over
// the tile once decoded, so a slow icon never flashes an empty square.
//
// A picked-glyph `icon.svg` (data-fused-color) is recoloured for the live
// theme through the same hook every other app-icon surface uses.
import { useState, type CSSProperties } from "react";
import { useThemedIconSrc } from "@platform/lib/app-icon-src";
import { initialsOf, tintIndex } from "./icon-tint";

export { initialsOf, tintIndex };

export interface AppIconProps {
  /** Icon URL (svg or raster), or null/undefined for the initials tile. */
  src?: string | null;
  /** The app's display name — initials and the image's alt text. */
  name: string;
  /** What the tint is hashed from (default: `name`). Pass something stable
   *  like a slug or a path. */
  seed?: string;
  /** Edge length in px (default 44). The corner radius follows (~22.5%, the
   *  Apple squircle proportion) unless `radius` is given. */
  size?: number;
  radius?: number;
  /** Initials size in px (default ~36% of `size`, never under 10) — a tile
   *  smaller than ~24px passes its own, since the 10px floor overflows it. */
  fontSize?: number;
  /** Raised (soft drop shadow) — the detail hero's large icon. */
  raised?: boolean;
  className?: string;
}

export function AppIcon({ src, name, seed, size = 44, radius, fontSize, raised, className }: AppIconProps) {
  const themed = useThemedIconSrc(src ?? null);
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const showImg = !!themed && failed !== themed;
  const style: CSSProperties = {
    width: size,
    height: size,
    borderRadius: radius ?? Math.round(size * 0.225),
    fontSize: fontSize ?? Math.max(10, Math.round(size * 0.36)),
  };
  return (
    <span
      className={
        "as-icon as-tint-" +
        tintIndex(seed ?? name) +
        (raised ? " is-raised" : "") +
        (showImg && loaded === themed ? " has-img" : "") +
        (className ? " " + className : "")
      }
      style={style}
      aria-hidden={showImg ? undefined : true}
    >
      <span className="as-icon-initials">{initialsOf(name)}</span>
      {showImg && (
        <img
          key={themed}
          src={themed}
          alt=""
          draggable={false}
          className={"as-icon-img" + (loaded === themed ? " is-loaded" : "")}
          onLoad={() => setLoaded(themed)}
          onError={() => setFailed(themed)}
        />
      )}
    </span>
  );
}

export default AppIcon;
