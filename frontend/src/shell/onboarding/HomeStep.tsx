// The Home step, both tracks, after the setup steps: which layout Home opens
// with. Three rows, quiet to full (homePick.ts TRACK_HOMES), each with its
// layout's thumbnail; the right half shows the selected one as the user's
// real Home, read-only (HomeLive, over HomeSketch's schematic while it
// loads). Customize on Home changes it later, which the one muted line
// says. OPTIONAL and NOT A STAGE, like Updates: never in the meter.
//
// A row only changes the picture. CONTINUE writes the layout (and nothing
// when the pick is what Home already has); Back, a segment or Escape write
// nothing. A Home customized into none of the three gets a fourth row, "Keep
// my current Home", selected, which writes nothing (homePick.ts
// `preselectHome`). A failed write moves on all the same: the step is a
// preference, and Home shows whatever was saved.
import { useEffect, useMemo, useState } from "react";

import { presetLayout } from "@shell/home/layout";

import { Actions, KEYS, PrimaryButton, Radio, Row, Rows, StepFrame, useLoadedFade, useWizard } from "./frame";
import { HomePreview, LayoutThumb } from "./HomeSketch";
import {
  balancedFor,
  cachedHome,
  homeToWrite,
  preselectHome,
  readHome,
  TRACK_HOMES,
  writeHome,
  type HomePick,
  type SavedHome,
} from "./homePick";

const TITLE = "Pick your Home";
const KEEP = "Keep my current Home";

export function HomeStep() {
  const { track, next } = useWizard();
  // The saved Home: `undefined` while the first read is out (no rows yet, so
  // focus never lands on a row the answer then moves), `null` when it failed.
  // A read already made this page load (the wizard reads on open) draws the
  // rows at once; the fresh read still runs.
  const [saved, setSaved] = useState<SavedHome | null | undefined>(() => cachedHome() ?? undefined);
  const [picked, setPicked] = useState<HomePick | null>(null);
  useEffect(() => {
    let live = true;
    readHome().then(
      (s) => live && setSaved(s),
      () => live && setSaved((cur) => (cur === undefined ? null : cur)),
    );
    return () => {
      live = false;
    };
  }, []);

  const loading = saved === undefined;
  const preselect = preselectHome(track, saved ?? null);
  const pick = picked ?? preselect;
  const keep = !loading && preselect === "keep";
  const rows = useMemo(
    () => [
      ...TRACK_HOMES[track].map((h) => ({ key: h.preset as HomePick, name: h.tier, layout: presetLayout(h.preset) })),
      ...(keep && saved ? [{ key: "keep" as HomePick, name: KEEP, layout: saved.layout }] : []),
    ],
    [track, keep, saved],
  );
  // Until the read settles the picture is Balanced, the usual answer.
  const shown = loading ? balancedFor(track) : pick;
  const panel = useMemo(() => <HomePreview layers={rows} shown={shown} />, [rows, shown]);
  const fade = useLoadedFade(loading);

  const go = () => {
    const layout = homeToWrite(track, pick, saved ?? null);
    if (layout) writeHome(layout).catch(() => undefined);
    next();
  };

  return (
    <StepFrame title={TITLE} lead="Change it any time from Customize." panel={panel} keys={KEYS.pick} onEnter={loading ? null : go}>
      <Rows role="radiogroup" label={TITLE} className={fade}>
        {loading
          ? TRACK_HOMES[track].map((h) => (
              <div key={h.preset} aria-hidden className="animate-pulse">
                <Row className="bg-[var(--ob-surface)]" name={"\u00a0"} end={<span className="block h-9 w-[52px]" />} />
              </div>
            ))
          : rows.map((r) => (
              <Row
                key={r.key}
                role="radio"
                selected={pick === r.key}
                onClick={() => setPicked(r.key)}
                lead={<Radio on={pick === r.key} />}
                name={r.name}
                end={<LayoutThumb layout={r.layout} on={pick === r.key} />}
              />
            ))}
      </Rows>
      <Actions>
        {/* Disabled for the read's few milliseconds, so focus lands on the
            picked row once there is one (StepFrame), not on the button,
            where ↑/↓ would not choose. */}
        <PrimaryButton onClick={go} disabled={loading}>
          Continue
        </PrimaryButton>
      </Actions>
    </StepFrame>
  );
}
