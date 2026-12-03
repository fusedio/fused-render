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
// Workbench?"). Disk Access (`fda`, macOS) is asked of every user too, as
// the second-last step of both tracks, just before Home (owner, 2026-12-03;
// it sat between Agent and the question before): a newcomer meets the app
// before being asked for a system grant. Before the question is answered the
// segments are the preselected answer's (`local`) and nothing past it is
// reachable (`reachable`).
//
// `newsletter` (Updates) and `home` are the steps that are NOT stages:
// optional, never in the meter (progress.ts STAGE_IDS leaves them out).
// `home` (both tracks) picks the Home layout and is the LAST step (owner,
// 2026-12-02): its Finish leaves the wizard for that Home. The tracks used to
// end on a first app (local) and a first canvas (workbench); a link or a
// stored stage still naming one lands on `home` (`asStepId`).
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
    { id: "models", label: "Models" },
    { id: "newsletter", label: "Updates" },
    { id: "fda", label: "Disk Access" },
    { id: "home", label: "Home" },
  ],
  workbench: [
    { id: "agent", label: "Agent" },
    { id: "about", label: "About you" },
    { id: "signin", label: "Sign in" },
    { id: "indexes", label: "S3 indexes" },
    { id: "fda", label: "Disk Access" },
    { id: "home", label: "Home" },
  ],
};
const STEP_IDS = new Set<string>(Object.values(TRACK_STEPS).flatMap((steps) => steps.map((s) => s.id)));

/** A `?step=` value → the step that hosts it. The meter's link and the boot
 *  auto-show build one from progress.ts openStage, which answers in STAGE
 *  ids, and links saved from older builds name stages too: `claude` (it was
 *  the Tools step's first group, now an agent like any other) opens Agent;
 *  `git` and `chrome` open Tools; `app` and `canvas` (the old last steps,
 *  First app and First canvas) open Home, the last step now. */
export function asStepId(v: string | null | undefined): StepId | null {
  if (v === "claude") return "agent";
  if (v === "git" || v === "chrome") return "tools";
  if (v === "app" || v === "canvas") return "home";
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
  "models",
  "newsletter",
  "fda",
  "home",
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

/** Whether a step can be shown yet: the question and the step before it
 *  (Agent) always; anything past it only once it is answered (progress.ts
 *  startConfirmed) — those are a track's steps the user has not said yes to. */
export function reachable(id: StepId, answered: boolean): boolean {
  return answered || id === "about" || (BEFORE_QUESTION as readonly string[]).includes(id);
}

/** The query param that names the step (`/onboarding?step=fda`). App keeps it
 *  out of the route epoch, so a Back between two steps is the wizard's own
 *  business and never remounts it. */
export const STEP_PARAM = "step";

/** How the URL follows the step shown. A MOVE (an in-wizard door: Continue,
 *  the Back arrow, a segment, Skip) to another step than the URL names is a
 *  PUSH, so the browser's Back and Forward walk the steps visited. Anything
 *  else that leaves the URL naming another step than the one shown is a
 *  correction and a REPLACE: the first sync on load, a step this machine or
 *  track does not have (`resolveStep`), one not reachable yet, a re-pick that
 *  renames the step, a Back/Forward that resolved elsewhere. A pushed
 *  correction would be a trap: Back would land on the step that bounced. */
export function urlWrite(urlStep: string | null, shown: StepId, moved: boolean): "push" | "replace" | null {
  if (urlStep === shown) return null;
  return moved ? "push" : "replace";
}

/** What the wizard's own Back arrow does (owner, 2026-12-02: "the steps back
 *  button on the top should do the back from browser history as well").
 *  `history`: a step entry this run pushed sits behind this one (`depth` >
 *  0), so the arrow IS the browser's Back — one stack, Forward returns, and
 *  after a segment jump it goes where the browser's would, not to the
 *  track's previous step. `replace`: nothing of ours behind (a direct load,
 *  a meter link, a refresh), so a history Back would leave the wizard; the
 *  track's previous step REPLACES this entry. Not a push: the pushed entry
 *  would put one of ours behind it, and the arrow on it would go back to
 *  where it came from — two steps trading places forever. Replacing keeps
 *  browser Back leaving the wizard in one press. `none`: the first step. */
export function arrowBack(depth: number, index: number): "history" | "replace" | "none" {
  if (depth > 0) return "history";
  return index > 0 ? "replace" : "none";
}

/** How many step entries the wizard has pushed above the first one it
 *  opened on, read off an entry's `history.state` (each push stamps
 *  `obDepth`). 0 for an entry the wizard did not push: the one it opened on,
 *  a typed URL, another page's state. Closing collapses that many entries
 *  (`history.go(-depth)`) before it leaves, so Back from the app does not
 *  walk the steps again; a Back/Forward compares two depths for its
 *  direction. */
export function wizardDepth(state: unknown): number {
  const d = (state as { obDepth?: unknown } | null)?.obDepth;
  return typeof d === "number" && Number.isInteger(d) && d > 0 ? d : 0;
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
