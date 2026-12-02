// Step 3 — the question, after Agent and Disk Access. Someone who installed this to build
// apps with AI on their own computer, and someone who came to edit their
// Fused Workbench canvases, need different steps, so this screen asks which,
// and the answer is the wizard's TRACK (progress.ts TRACK_STAGES). The stage
// keeps its old id, `about`.
//
// A YES/NO ABOUT THE USER (owner, 2026-12-02): "Do you already use Fused
// Workbench?". It used to ask "How will you use …?" with "On this machine" /
// "Fused Workbench", product terms a first-time user cannot answer; whether
// they already use Workbench is something they know. It sits behind Agent
// (and Disk Access) so a newcomer starts on something concrete.
//
// Two rows and Continue ("Quiet + Split"): the pitch is the clip on the
// right, not paragraphs on the left. The clip follows the selection — the
// composer for "No, I'm new here", a canvas in the editor for "Yes" — and a
// new clip plays from the top.
//
// NOTHING IS DETECTED (owner, 2026-12-01): "No, I'm new here" is always the
// selection on a first run, whatever is on the machine, and the user's click
// is the only input. The wizard owns the pick: a click on a row stores it (a
// click then Escape is kept), ↑/↓ only move it (the frame's radio group,
// `moveRadio`), and Continue confirms whatever is selected.
import { Actions, ContinueButton, KEYS, Radio, Row, Rows, StepFrame } from "./frame";
import type { Track } from "./progress";

const CHOICES: { track: Track; name: string; sub: string }[] = [
  { track: "local", name: "No, I'm new here", sub: "Build apps with AI on this computer." },
  { track: "workbench", name: "Yes", sub: "Sign in and open your canvases." },
];

export function StartStep({ pick, onPick }: { pick: Track; onPick: (track: Track) => void }) {
  return (
    <StepFrame
      title="Do you already use Fused Workbench?"
      video={pick === "local" ? "compose" : "canvas"}
      keys={KEYS.pick}
    >
      <Rows role="radiogroup" label="Do you already use Fused Workbench?">
        {CHOICES.map((c) => (
          <Row
            key={c.track}
            role="radio"
            selected={pick === c.track}
            onClick={() => onPick(c.track)}
            lead={<Radio on={pick === c.track} />}
            name={c.name}
            sub={c.sub}
          />
        ))}
      </Rows>
      <Actions>
        <ContinueButton />
      </Actions>
    </StepFrame>
  );
}
