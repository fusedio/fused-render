import type { ReactNode } from "react";
// Step 1 — the pitch and the fork in one screen. It replaced About (one hero
// and one sentence for everybody) when the wizard became two: someone who
// installed this to run apps and AI on their own machine, and someone who
// came to edit their Fused Workbench canvases, need different steps, and the
// old first screen told the second of them "no account, no cloud".
//
// Two cards, each the pitch for one of them, and the pick is the wizard's
// TRACK (progress.ts TRACK_STAGES). NOTHING IS DETECTED (owner, 2026-12-01):
// the local card is always the one selected on a first run, whatever is on
// the machine, and the user's click is the only input. The wizard owns the
// pick and writes it when this step is left.
//
// The hero video is the old About step's, and it shows local apps, so it
// plays inside the local card. It streams from the download page's origin
// rather than riding in the wheel (3.9 MB); a failed load hides the frame —
// an offline first run gets the words alone.
import { useState } from "react";

import { displayName } from "@platform/lib/flavor";
import { cn } from "@platform/lib/utils";

import type { Track } from "./progress";
import { StepHeader } from "./StepHeader";

// Versioned filename: the asset ships with a one-day browser cache and
// CloudFront ignores query strings, so a new cut has to ship under a new name
// or an app that already played the old one keeps showing it. Rename here AND
// in scripts/download_page/index.html together.
const HERO_VIDEO = "https://render.fused.io/assets/showcase/hero-v3.mp4";

const CARDS: { track: Track; title: string; pitch: string; points: string[]; ends: string }[] = [
  {
    track: "local",
    title: "On this machine",
    pitch:
      "Turn any folder into an app: a web page you see, a Python file that does the work, and Claude Code to write both. No account, no cloud.",
    points: ["Frontier AI models", "AI models on device", "Local Python", "Native APIs"],
    ends: "ends on your first app",
  },
  {
    track: "workbench",
    title: "With Fused Workbench",
    pitch:
      "Open your canvases here. Every UDF is a file you can edit and run, and Claude Code works across the whole canvas.",
    points: ["Your Fused hosted or on-prem account", "Edits sync back to the canvas", "Local apps stay available"],
    ends: "ends on your first canvas",
  },
];

/** The Workbench card's picture, the same shape as the local card's video so
 *  the two cards weigh the same: a canvas as this app shows it — UDFs as
 *  files, wired together, with Claude beside them. A drawing, not a
 *  screenshot: it has to read in both themes and never go stale. */
function CanvasSketch() {
  const node = "fill-card stroke-border";
  const label = "fill-muted-foreground font-mono text-[9px]";
  return (
    <svg viewBox="0 0 320 180" className="block aspect-video w-full" aria-hidden>
      <path d="M106 52 H124 V90 H138 M106 128 H124 V90" className="fill-none stroke-muted-foreground/50" strokeWidth="1.5" />
      <rect x="12" y="38" width="94" height="28" rx="6" className={node} />
      <text x="21" y="56" className={label}>load_fields.py</text>
      <rect x="12" y="114" width="94" height="28" rx="6" className={node} />
      <text x="21" y="132" className={label}>weather.py</text>
      <rect x="138" y="76" width="78" height="28" rx="6" className="fill-card stroke-[var(--accent)]" strokeWidth="1.5" />
      <text x="146" y="94" className={label}>yield_map.py</text>
      <rect x="228" y="16" width="80" height="148" rx="8" className="fill-card stroke-border" />
      <text x="237" y="34" className="fill-muted-foreground text-[8px] font-medium tracking-wide uppercase">Claude Code</text>
      <rect x="254" y="46" width="44" height="14" rx="5" className="fill-[var(--accent)] opacity-25" />
      <rect x="237" y="68" width="54" height="8" rx="4" className="fill-muted-foreground/30" />
      <rect x="237" y="82" width="61" height="8" rx="4" className="fill-muted-foreground/30" />
      <rect x="237" y="96" width="38" height="8" rx="4" className="fill-muted-foreground/30" />
      <rect x="237" y="140" width="61" height="14" rx="5" className="fill-none stroke-border" />
    </svg>
  );
}

export function StartStep({
  eyebrow,
  pick,
  onPick,
  stepCounts,
}: {
  eyebrow: ReactNode;
  pick: Track;
  onPick: (track: Track) => void;
  /** How many steps each track has ON THIS MACHINE (no Disk Access off
   *  macOS, no Models where no engine runs) — the card's footer. */
  stepCounts: Record<Track, number>;
}) {
  const [videoOk, setVideoOk] = useState(true);
  return (
    <div className="flex flex-col gap-6">
      <StepHeader
        eyebrow={eyebrow}
        title={`How will you use ${displayName()}?`}
        lead="Pick where to start. You can use both; this only decides what setup walks you through."
      />

      <div role="radiogroup" aria-label="How you will use the app" className="grid items-stretch gap-4 sm:grid-cols-2">
        {CARDS.map((c) => {
          const selected = pick === c.track;
          return (
            <button
              key={c.track}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onPick(c.track)}
              className={cn(
                "flex cursor-pointer appearance-none flex-col gap-3 rounded-xl border bg-card p-4 text-left text-foreground [font-family:inherit] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                selected
                  ? "border-[var(--accent)] shadow-[0_0_0_1px_var(--accent)]"
                  : "border-border hover:border-muted-foreground/50",
              )}
            >
              <span className="flex items-center justify-between gap-3">
                <span className="text-base font-semibold">{c.title}</span>
                <span
                  aria-hidden
                  className={cn(
                    "grid size-4 shrink-0 place-items-center rounded-full border-[1.5px]",
                    selected ? "border-[var(--accent)]" : "border-muted-foreground/50",
                  )}
                >
                  {selected && <span className="size-2 rounded-full bg-[var(--accent)]" />}
                </span>
              </span>
              {c.track === "local" && videoOk && (
                <span className="block overflow-hidden rounded-lg border border-border bg-muted">
                  <video
                    src={HERO_VIDEO}
                    autoPlay
                    muted
                    loop
                    playsInline
                    preload="metadata"
                    aria-label={`${displayName()} in use`}
                    className="block aspect-video w-full object-cover"
                    onError={() => setVideoOk(false)}
                  />
                </span>
              )}
              {c.track === "workbench" && (
                <span className="block overflow-hidden rounded-lg border border-border bg-muted">
                  <CanvasSketch />
                </span>
              )}
              <span className="text-sm leading-relaxed text-muted-foreground">{c.pitch}</span>
              <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
                {c.points.map((p) => (
                  <li key={p} className="flex items-baseline gap-2">
                    <span aria-hidden className="text-muted-foreground">
                      ·
                    </span>
                    {p}
                  </li>
                ))}
              </ul>
              <span className="mt-auto border-t border-border pt-3 text-xs text-muted-foreground">
                {stepCounts[c.track]} steps · {c.ends}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
