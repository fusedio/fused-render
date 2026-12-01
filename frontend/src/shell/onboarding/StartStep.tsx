// Step 1 — the fork. Someone who installed this to run apps and AI on their
// own machine, and someone who came to edit their Fused Workbench canvases,
// need different steps, so the first screen asks which, and the pick is the
// wizard's TRACK (progress.ts TRACK_STAGES).
//
// Two plain choices and Continue ("Quiet + Split", 2026-12-01): the pitch is
// the clip on the right, not paragraphs on the left. The clip follows the
// pick — the composer for "On this machine", a canvas in the editor for
// Workbench — and a new clip plays from the top.
//
// NOTHING IS DETECTED (owner, 2026-12-01): "On this machine" is always the
// pick on a first run, whatever is on the machine, and the user's click is
// the only input. The wizard owns the pick: a click on a card stores it (a
// click then Escape is kept), ↑/↓ only move it (the frame's radio group,
// `moveRadio`), and Continue confirms whatever is selected.
import { displayName } from "@platform/lib/flavor";

import { ContinueButton, KEYS, Radio, Row, Rows, StepFrame } from "./frame";
import type { Track } from "./progress";

const CHOICES: { track: Track; name: string }[] = [
  { track: "local", name: "On this machine" },
  { track: "workbench", name: "Fused Workbench" },
];

export function StartStep({ pick, onPick }: { pick: Track; onPick: (track: Track) => void }) {
  return (
    <StepFrame
      title={`How will you use ${displayName()}?`}
      video={pick === "local" ? "compose" : "canvas"}
      keys={KEYS.pick}
    >
      <Rows role="radiogroup" label="How you will use the app">
        {CHOICES.map((c) => (
          <Row
            key={c.track}
            role="radio"
            selected={pick === c.track}
            onClick={() => onPick(c.track)}
            lead={<Radio on={pick === c.track} />}
            name={c.name}
          />
        ))}
      </Rows>
      <ContinueButton />
    </StepFrame>
  );
}
