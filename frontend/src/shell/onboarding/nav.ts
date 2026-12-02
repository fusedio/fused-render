// WHERE THE WIZARD IS — the pure half of OnboardingWizard's navigation: which
// steps each track has, which step a URL or a stage id names, and where a
// door with no step in it opens. No React, no store: nav.test.ts holds it.
import type { OnboardingState } from "@platform/lib/api";

import type { StepId, WizardStep } from "./frame";
import { BEFORE_QUESTION, openStage, startConfirmed, trackOf, type Track } from "./progress";

// THE ORDER (owner, 2026-12-02): Agent, then the question, then the track's
// own steps. The question used to come first, in product terms ("On this
// machine" / "Fused Workbench") a newcomer could not answer; now the one step
// every user has goes first, so a first run starts on something concrete,
// and the question is a yes/no about the user ("Do you already use Fused
// Workbench?"). Before it is answered the segments are the preselected
// answer's (`local`) and nothing past the question is reachable
// (`reachable`).
//
// `newsletter` (Updates) is the one step that is NOT a stage: optional, never
// in the meter (progress.ts STAGE_IDS leaves it out). Before First app
// because that step leaves the wizard.
//
// `about` is the question on both tracks (the stage keeps the id it had as
// the About step, so a stored record still reads). `tools` is Git and
// Chrome, local track only: the Workbench track never calls git and runs no
// bots. `indexes` (Workbench, right after Sign in, which it needs) picks the
// S3 indexes downloaded to this computer: the server holds every download
// until it is picked or setup ends. The labels are the segments' tooltips. The wizard filters these by
// what this machine has (Disk Access off macOS, Models with nothing to offer).
export const TRACK_STEPS: Record<Track, readonly WizardStep[]> = {
  local: [
    { id: "agent", label: "Agent" },
    { id: "about", label: "About you" },
    { id: "tools", label: "Tools" },
    { id: "fda", label: "Disk Access" },
    { id: "models", label: "Models" },
    { id: "newsletter", label: "Updates" },
    { id: "app", label: "First app" },
  ],
  workbench: [
    { id: "agent", label: "Agent" },
    { id: "about", label: "About you" },
    { id: "signin", label: "Sign in" },
    { id: "indexes", label: "S3 indexes" },
    { id: "canvas", label: "First canvas" },
  ],
};
const STEP_IDS = new Set<string>(Object.values(TRACK_STEPS).flatMap((steps) => steps.map((s) => s.id)));

/** A `?step=` value → the step that hosts it. The meter's link and the boot
 *  auto-show build one from progress.ts openStage, which answers in STAGE
 *  ids, and links saved from older builds name stages too: `claude` (it was
 *  the Tools step's first group, now an agent like any other) opens Agent;
 *  `git` and `chrome` open Tools. */
export function asStepId(v: string | null | undefined): StepId | null {
  if (v === "claude") return "agent";
  if (v === "git" || v === "chrome") return "tools";
  return v && STEP_IDS.has(v) ? (v as StepId) : null;
}

// Every step id in one order both tracks agree with (each track's list is
// this order, filtered). It places a step a track or machine does not have.
const STEP_ORDER: readonly StepId[] = [
  "agent",
  "about",
  "signin",
  "indexes",
  "tools",
  "fda",
  "models",
  "newsletter",
  "app",
  "canvas",
];

/** Where a wanted step id lands among the steps shown. Itself when it is
 *  there; `tools` on Workbench is Agent (a link from when Tools held the
 *  Claude Code checklist); otherwise the nearest LATER step that exists, or
 *  the last one. The same rule covers a step leaving mid-visit (Models once
 *  the catalog comes back empty) and a pick that swaps the list: the reader
 *  moves on, not back to the first step. */
export function resolveStep(steps: readonly WizardStep[], id: StepId, track: Track): number {
  const at = steps.findIndex((s) => s.id === id);
  if (at >= 0) return at;
  if (track === "workbench" && id === "tools") {
    const agent = steps.findIndex((s) => s.id === "agent");
    if (agent >= 0) return agent;
  }
  const from = STEP_ORDER.indexOf(id);
  const later = steps.findIndex((s) => STEP_ORDER.indexOf(s.id) > from);
  return later >= 0 ? later : steps.length - 1;
}

/** Whether a step can be shown yet: the question and the steps before it
 *  always; anything past it only once it is answered (progress.ts
 *  startConfirmed) — those are a track's steps the user has not said yes to. */
export function reachable(id: StepId, answered: boolean): boolean {
  return answered || id === "about" || (BEFORE_QUESTION as readonly string[]).includes(id);
}

/** The step the wizard opens on. The URL's step when it names one (a
 *  refresh, browser Back, a meter link) and it is `reachable` — a later
 *  step while the question is unanswered (no track, or a row clicked but
 *  never confirmed) opens ON the question, not before it. With no step in
 *  the URL, the first step still to do (progress.ts openStage: Agent, then
 *  the question, then the track's own), else, with every stage done, the
 *  track's LAST step: an answered setup reopens where it ends, not on a
 *  question it already answered. */
export function openingStep(state: OnboardingState | null | undefined, urlStep: StepId | null): StepId {
  const answered = startConfirmed(state);
  if (urlStep) return reachable(urlStep, answered) ? urlStep : "about";
  const open = openStage(state);
  if (open) return asStepId(open) ?? "about";
  const track = trackOf(state) ?? "local";
  const steps = TRACK_STEPS[track];
  return steps[steps.length - 1].id;
}
