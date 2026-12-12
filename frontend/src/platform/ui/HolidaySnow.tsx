// Light snow across the window's header band, Dec 1 – Jan 7 while the
// "Holiday decorations" switch is on (D1628; platform/lib/holiday-flag). Fused
// Workbench's TopBarSnowfall, ported: ~24 tiny dots, 1.5–4px, a random x,
// 5–10s straight down, 0.3–0.8 opaque.
//
// ONE LAYER OVER THE WHOLE BAND (workspace.css `.holiday-snow`): the band is
// four columns' heads (left rail, tab strip, the panel's row 1, right rail),
// so the snow is one fixed strip the band's height, edge to edge, rather than
// a copy in each. It never takes a click (`pointer-events: none`), and it is
// blended (screen on the dark band, multiply on the light one) so a flake
// crossing a tab's label only pushes it further towards its own colour —
// never a lighter dot on light text's ground or the reverse. Reduced motion:
// no snow at all (reduced-motion.css).
import { memo, useMemo, type CSSProperties } from "react";
import { useHolidayDecorations } from "@platform/lib/holiday-flag";

const COUNT = 24;

/** The band's snow, or nothing out of season or with the switch off. */
export function HolidaySnow() {
  return useHolidayDecorations() ? <Snowfall /> : null;
}

const Snowfall = memo(function Snowfall() {
  const flakes = useMemo(
    () =>
      Array.from({ length: COUNT }, (_, i) => {
        const size = Math.random() * 2.5 + 1.5; // 1.5–4px
        return {
          key: i,
          style: {
            left: `${Math.random() * 100}%`,
            width: `${size}px`,
            height: `${size}px`,
            // Read by the fall's keyframes, which fade each flake in and out.
            "--flake-o": String(Math.random() * 0.5 + 0.3), // 0.3–0.8
            animationDuration: `${Math.random() * 5 + 5}s`, // 5–10s
            animationDelay: `${Math.random() * 8}s`,
          } as CSSProperties,
        };
      }),
    [],
  );
  return (
    <div className="holiday-snow" aria-hidden="true">
      {flakes.map((f) => (
        <span key={f.key} className="holiday-snow-flake" style={f.style} />
      ))}
    </div>
  );
});
