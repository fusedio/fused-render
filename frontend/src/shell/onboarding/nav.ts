// WHERE THE WIZARD IS — the pure half of OnboardingWizard's navigation: which
// steps each track has, which step a URL or a stage id names, and where a
// door with no step in it opens. No React, no store: nav.test.ts holds it.
import type { OnboardingState } from "@platform/lib/api";

import type { StepId, WizardStep } from "./frame";
import { openStage, startConfirmed, trackOf, type Track } from "./progress";

// `newsletter` (Updates) is the one step that is NOT a stage: optional, never
// in the meter (progress.ts STAGE_IDS leaves it out). Before First app
// because that step leaves the wizard.
//
// `about` is the Start screen on both tracks (the stage keeps the id it had
// as the About step, so a stored record still reads). `tools` is Git and
// Chrome, local track only: the Workbench track never calls git and runs no
// bots. The labels are the segments' tooltips. The wizard filters these by
// what this machine has (Disk Access off macOS, Models with nothing to offer).
export const TRACK_STEPS: Record<Track, readonly WizardStep[]> = {
  local: [
    { id: "about", label: "Start" },
    { id: "agent", label: "Agent" },
    { id: "tools", label: "Tools" },
    { id: "fda", label: "Disk Access" },
    { id: "models", label: "Models" },
    { id: "newsletter", label: "Updates" },
    { id: "app", label: "First app" },
  ],
  workbench: [
    { id: "about", label: "Start" },
    { id: "signin", label: "Sign in" },
    { id: "agent", label: "Agent" },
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
const STEP_ORDER: readonly StepId[] = ["about", "signin", "agent", "tools", "fda", "models", "newsletter", "app", "canvas"];

/** Where a wanted step id lands among the steps shown. Itself when it is
 *  there; `tools` on Workbench is Agent (a link from when Tools held the
 *  Claude Code checklist); otherwise the nearest LATER step that exists, or
 *  the last one. The same rule covers a step leaving mid-visit (Models once
 *  the catalog comes back empty) and a pick that swaps the list: the reader
 *  moves on, not back to Start. */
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

/** The step the wizard opens on. Start while the Start screen is not
 *  answered for the track stored (progress.ts startConfirmed: no track, or a
 *  card clicked but never confirmed by Continue) — the only step there is
 *  until it is, and a `?step=` cannot skip the question: those steps are a
 *  track's the user has not said yes to. Otherwise the URL's step when it
 *  names one (a refresh, browser Back, a meter link), else the first step
 *  still to do (progress.ts openStage), else, with every stage done, the
 *  track's LAST step: an answered setup reopens where it ends, not on the
 *  question it already answered. */
export function openingStep(state: OnboardingState | null | undefined, urlStep: StepId | null): StepId {
  const track = trackOf(state);
  if (!track || !startConfirmed(state)) return "about";
  if (urlStep) return urlStep;
  const open = openStage(state);
  if (open) return asStepId(open) ?? "about";
  const steps = TRACK_STEPS[track];
  return steps[steps.length - 1].id;
}
