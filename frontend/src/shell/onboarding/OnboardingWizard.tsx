// The first-run wizard: the `/onboarding` page, every step of it skippable.
// App.tsx renders it ALONE on that route — no sidebar, no status bar — and
// redirects a fresh install there at boot (shell/onboarding/state has the
// rule). Leaving is a navigation like any other.
//
// TWO TRACKS (owner, 2026-12-01). The first screen asks how the app will be
// used and the answer picks the steps: someone running apps and AI on their
// own machine, and someone here to edit Fused Workbench canvases, share
// almost nothing a first run should say. The pick is stored server-side
// (`track`, progress.ts) and is only ever the user's click — nothing about
// the machine is read to guess it, and the local card starts selected.
//
//   WORKBENCH: 1 Start · 2 Sign in (Fused hosted / On-prem) · 3 Claude Code
//   (the Tools step's first group alone) · 4 First canvas (clone + open).
//   Its "complete" is a canvas opened; no git, Chrome, Disk Access, Models
//   or Updates (progress.ts TRACK_STAGES says why each is left out).
//
//   LOCAL, the wizard as it was:
//
//   1 Start        — the two cards (StartStep; was About: copy + video)
//   2 Tools        — ONE checklist: Claude Code (installed / new enough /
//                    signed in / on PATH), a usable git, a Google Chrome for
//                    bots — three STAGES (claude, git, chrome), one step; was
//                    three steps until the owner asked for a shorter wizard
//   3 Disk Access  — macOS Full Disk Access, why, and the one button there is
//   4 Models       — local models that fit this machine, downloaded in the background
//   5 Updates      — optional newsletter email; not a stage, never in the meter
//   6 First app    — the Home composer
//
// Steps 1–3 write nothing but their STAGE STATUSES for the progress meter
// (progress.ts — the sidebar's "Setup N%" row and the pills in the bar above;
// a reopen lands on the first step still to do; Git's and Chrome's statuses
// are the server's alone, observed on every read). Step 4 starts model
// downloads, which
// are server-owned jobs that outlive the wizard and block nothing in it — a
// head start, since a model is fetched on first use anyway. Step 6's create
// is the only other durable action and doubles as
// "complete". ✕ / Escape
// record a DISMISS — a different flag, so a later build can tell the two
// apart. Both stop the auto-show; neither is undone by reopening from Help ›
// Setup wizard, which resumes where the user left off.
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, X } from "lucide-react";

import {
  completeOnboarding,
  dismissOnboarding,
  openedOnboarding,
  putCanvasesEnabled,
  type Config,
} from "@platform/lib/api";
import { publishCanvasesEnabled } from "@apps/canvases/feature-flag";
import { useClaudeSetup } from "@platform/lib/claude-setup";
import { navigateUrl, replaceSearch } from "@platform/lib/router";
import { Button } from "@platform/shadcn/ui/button";
import { cn } from "@platform/lib/utils";
import { FusedMark } from "@platform/ui/FusedMark";
import { displayName } from "@platform/lib/flavor";

import {
  chooseTrack,
  firstOpenStage,
  getProgress,
  reportStage,
  seedProgress,
  setProgress,
  stageStatus,
  trackOf,
  useOnboardingState,
  type Stages,
  type StageStatus,
  type Track,
} from "./progress";
import { FdaStep } from "./FdaStep";
import { FirstAppStep } from "./FirstAppStep";
import { forgetModelsStep, ModelsStep, useModelPicks } from "./ModelsStep";
import { NewsletterStep } from "./NewsletterStep";
import { StartStep } from "./StartStep";
import { ToolsStep } from "./ToolsStep";

// The Workbench track's two own steps, off the main bundle: App.tsx imports
// this file eagerly, and they bring the Fused sign-in rows, the settings.toml
// editor and the New canvas dialog with them — code most installs never run.
const SignInStep = lazy(() => import("./SignInStep").then((m) => ({ default: m.SignInStep })));
const CanvasStep = lazy(() => import("./CanvasStep").then((m) => ({ default: m.CanvasStep })));

type StepId = "about" | "tools" | "fda" | "models" | "newsletter" | "app" | "signin" | "canvas";

// `tools` is one step over THREE stages (claude, git, chrome — the server's
// closed set stays; ToolsStep says why). `newsletter` (Updates) is the one
// step that is NOT a stage: optional, never in the meter (progress.ts
// STAGE_IDS leaves it out). Before First app because that step leaves the
// wizard.
//
// `about` is the Start screen on both tracks (the stage keeps the id it had
// as the About step, so a stored record still reads). On the Workbench track
// `tools` is the Claude Code group alone, and is labelled as that.
const TRACK_STEPS: Record<Track, { id: StepId; label: string }[]> = {
  local: [
    { id: "about", label: "Start" },
    { id: "tools", label: "Tools" },
    { id: "fda", label: "Disk Access" },
    { id: "models", label: "Models" },
    { id: "newsletter", label: "Updates" },
    { id: "app", label: "First app" },
  ],
  workbench: [
    { id: "about", label: "Start" },
    { id: "signin", label: "Sign in" },
    { id: "tools", label: "Claude Code" },
    { id: "canvas", label: "First canvas" },
  ],
};
const STEP_IDS = new Set<string>(Object.values(TRACK_STEPS).flatMap((steps) => steps.map((s) => s.id)));

/** The stages the Tools step hosts — a `?step=` naming any of them (the
 *  meter's link and the boot auto-show build one from progress.ts
 *  firstOpenStage, which answers in STAGE ids; a link saved from the
 *  three-step days) opens Tools. */
const TOOLS_STAGES = ["claude", "git", "chrome"] as const;

// The step id rides in the query so a refresh and a link both land on it.
const STEP_PARAM = "step";
function asStepId(v: string | null | undefined): StepId | null {
  if ((TOOLS_STAGES as readonly string[]).includes(v ?? "")) return "tools";
  return v && STEP_IDS.has(v) ? (v as StepId) : null;
}

/** The Tools pill's mark, from all three stages it hosts — Claude Code
 *  included (owner: it is not optional; progress.ts OPTIONAL_STAGES keeps it
 *  out of the sidebar METER, which is a different question). Complete when
 *  every one the machine has is complete, partial when any has moved,
 *  pending otherwise. */
function toolsStatus(stages: Stages | undefined, track: Track): StageStatus {
  // The Workbench track's Tools step is Claude Code alone.
  const have = (track === "workbench" ? (["claude"] as const) : TOOLS_STAGES)
    .map((id) => stageStatus(stages, id))
    .filter((s) => s !== "n/a");
  if (have.length === 0) return "pending";
  if (have.every((s) => s === "complete")) return "complete";
  if (have.some((s) => s === "complete" || s === "partial")) return "partial";
  return "pending";
}
function stepFromUrl(): StepId | null {
  return asStepId(new URLSearchParams(location.search).get(STEP_PARAM));
}

// Where the wizard lets go: the front door.
const EXIT_PATH = "/home";

// Full Disk Access is a macOS concept. The server says which platform it is
// on (claude health carries `platform`); until that lands, the browser's own
// hint decides so the strip does not jump when the probe answers.
function isMac(platform: string | null | undefined): boolean {
  if (platform) return platform === "darwin";
  return /Mac/i.test(navigator.platform || navigator.userAgent);
}

export function OnboardingWizard({ config }: { config: Config }) {
  // The step is named in the URL (`/onboarding?step=claude`): a refresh stays
  // put, a link can point at one step, and the id — not a position — is what
  // is held, so the FDA step appearing once health answers "darwin" does not
  // shift the page under the user. Mirrored with replaceState: steps are not
  // history entries, Back leaves the wizard.
  //
  // Without a step in the URL (Help › Setup wizard is a plain link) the wizard
  // opens on the FIRST STEP STILL TO DO, read off the stage statuses
  // (progress.ts firstOpenStage) — the same answer the sidebar meter and the
  // boot auto-show link to. This replaced a stored "last open step": what is
  // left to do is a better place to land than wherever the user last was.
  const [stepId, setStepId] = useState<StepId>(() => {
    seedProgress(config); // before the first read, and before any subscriber
    const state = getProgress();
    const track = trackOf(state);
    // No track = the Start screen is unanswered, and it is the only step
    // there is until it is: a `?step=` cannot skip the question.
    if (!track) return "about";
    return stepFromUrl() ?? asStepId(firstOpenStage(state?.stages, track)) ?? "about";
  });
  // THE PICK on the Start screen. It is the stored track once there is one,
  // and `local` on a first run — always, whatever is on the machine (owner:
  // no detection). The steps below follow the pick, so the cards' own step
  // counts and the pills are those of the card selected; it is WRITTEN when
  // the Start step is left (`leaveStart`).
  const [pick, setPick] = useState<Track>(() => trackOf(getProgress()) ?? "local");
  const settled = useRef(false);
  // Being on screen is the one fact the server needs from a visit: it is the
  // auto-show's "never opened" leg (shell/onboarding/state). Once per mount.
  useEffect(() => {
    openedOnboarding().then(
      (s) => setProgress(s),
      () => undefined,
    );
  }, []);
  useEffect(() => {
    const url = new URL(location.href);
    if (url.searchParams.get(STEP_PARAM) === stepId) return;
    url.searchParams.set(STEP_PARAM, stepId);
    replaceSearch(url.pathname + url.search);
  }, [stepId]);
  // ONE setup machine for the whole wizard, not one per step: a sign-in done
  // on step 2 must be what step 6 reads, and two hook instances would each
  // hold their own snapshot. Focus re-checks only while the Tools step is up.
  const setup = useClaudeSetup(stepId === "tools");
  const { health } = setup;
  // The catalog, once, for the whole wizard: the Models step's own contents AND
  // whether it exists at all come from it (a machine no local engine serves has
  // nothing to offer, so it gets no step).
  const picks = useModelPicks();
  // PROGRESS (progress.ts): seeded from the config we hold, then live. The
  // pills read a step's STATUS from it, not its position — a skipped Claude
  // step is not a green tick because the user walked past it.
  const progress = useOnboardingState();
  const stages = progress?.stages;
  // Stages this machine does not have leave the meter: `n/a` once the answer
  // is KNOWN (health said the platform; the catalog said "nothing to offer").
  useEffect(() => {
    if (health?.platform && health.platform !== "darwin") reportStage("fda", "n/a", { platform: health.platform });
  }, [health?.platform]);
  useEffect(() => {
    if (picks !== null && picks.length === 0) reportStage("models", "n/a", { offered: 0 });
  }, [picks]);
  // The Git ROW of the Tools step: macOS only (its probe + Install button
  // are built for the Mac's Command Line Tools alone, server git_tools —
  // elsewhere the server counts the stage `n/a`). Chrome is always shown: it
  // is the one place that says what bots need.
  const showGit = isMac(health?.platform);
  const stepsFor = (track: Track) => TRACK_STEPS[track].filter((s) => {
    // macOS only, both: Full Disk Access is a macOS grant.
    if (s.id === "fda") return isMac(health?.platform);
    // Kept while the answer is UNKNOWN (`null`), unlike the FDA step's
    // hidden-until-known: this is the only step a `?step=` resume is likely to
    // name while its own fetch is still in flight, and dropping it for those
    // few hundred milliseconds would render step 1 under a user who asked for
    // step 4 (Models). A pill that disappears on the rare no-engine machine is the
    // cheaper wrong.
    if (s.id === "models") return picks === null || picks.length > 0;
    return true;
  });
  const steps = stepsFor(pick);
  // The stored answer. Until there is one the bar shows no pills: the wizard
  // does not know its steps before the question is answered.
  const storedTrack = trackOf(progress);
  // A URL naming a step this machine does not have (`fda` off macOS) lands on
  // the first one rather than nowhere.
  const found = steps.findIndex((s) => s.id === stepId);
  const index = found < 0 ? 0 : found;
  const step = steps[index];
  const last = index >= steps.length - 1;
  // LEAVING THE START STEP IS ANSWERING IT, by whichever door (Continue, a
  // pill, ⌘Enter): the pick becomes the track, and the Start stage is done.
  // In that order, one after the other — the stage write's reply carries the
  // track the server held when it was handled, and one that overtook the
  // track write would put the old answer back in the store.
  //
  // Picking Workbench also turns Fused Workbench ON (the one switch under
  // Preferences › Integrations), every time: the sidebar's Canvases entry is
  // there when the wizard ends, even for someone who closes it right here.
  const leaveStart = () => {
    const track = pick;
    const report = () => reportStage("about", "complete", { track, chosen_at: Date.now() / 1000 }, true);
    if (trackOf(getProgress()) === track) report();
    else chooseTrack(track).then(report, report);
    if (track === "workbench") {
      putCanvasesEnabled(true).then(
        (saved) => publishCanvasesEnabled(saved.canvases.enabled),
        () => undefined,
      );
    }
  };
  const goTo = (id: StepId) => {
    if (step.id === "about" && id !== "about") leaveStart();
    setStepId(id);
  };
  const setIndex = (i: number) => goTo(steps[Math.max(0, Math.min(i, steps.length - 1))].id);
  // Counted over the steps this machine actually has (no FDA off macOS).
  // Before the question is answered there is no count to show.
  const eyebrowText = storedTrack || step.id !== "about" ? `Step ${index + 1} of ${steps.length}` : "Start";
  // One yellow button per screen. A step with its own work to do (install,
  // grant, download) owns the colour while that work is open and Next goes
  // quiet; the moment it is done — or on a step with nothing to do — Next
  // is the yellow one. Steps report through `onWork`, and the report is
  // TAGGED with the step it came from: a fresh step never inherits the last
  // one's verdict, and no reset effect is needed. (A reset effect was tried
  // and lost the race — a child's effect runs before its parent's, so the new
  // step's `onWork(true)` landed first and the reset then wiped it, leaving
  // Download AND Next both yellow.)
  const [work, setWork] = useState<{ id: string; busy: boolean } | null>(null);
  const stepHasWork = work?.id === step.id && work.busy;
  const onWork = useCallback((busy: boolean) => setWork({ id: step.id, busy }), [step.id]);

  // Fire-and-forget, and at most one flag per visit: the flag is a courtesy
  // to the NEXT launch, and a failed write must not hold the page over the
  // app the user is trying to reach. (`settled` is declared above, by the
  // step effect that reads it.)
  // `via` names the ACTION that finished it — the composer made an app —
  // and is what marks the First-app STAGE complete. "Finish setup" passes none: it ends the wizard but
  // builds nothing, and the meter must say so.
  const markComplete = useCallback((via?: "composer") => {
    if (via) reportStage("app", "complete", { via });
    if (settled.current) return;
    settled.current = true;
    // The Models step's own across-mount memory: a wizard
    // reopened in this page load should offer a fresh selection, not rows
    // still reporting a download that has since finished.
    forgetModelsStep();
    completeOnboarding().catch(() => undefined);
  }, []);
  const finish = useCallback(
    (how: "complete" | "dismiss") => {
      if (how === "complete") markComplete();
      else if (!settled.current) {
        settled.current = true;
        dismissOnboarding().catch(() => undefined);
      }
      navigateUrl(EXIT_PATH);
    },
    [markComplete],
  );

  // Step 6's action (the composer's create) NAVIGATES — App
  // swaps this page out on the route change, not when the action starts, so
  // the composer's own `task_error` ("folder created, Claude didn't start")
  // lands in a composer that is still on screen where the user can read it.
  //
  // A navigation off the last step IS completion (the composer landed on the
  // new app). The unmount is that navigation.
  const lastRef = useRef(last);
  lastRef.current = last;
  // The FLAG only: this unmount also fires on browser Back from the last
  // step, where nothing was built. The First-app STAGE is claimed by the
  // composer's own `onComplete`.
  //
  // Any OTHER way out is a close, and a close is dismissed — the ✕ and
  // Escape said so already, but browser Back, the brand link, the sidebar
  // meter, a Models row opening the Playground all leave the same way (this
  // unmount) without a word to the server, and the auto-show then had only
  // `opened_at` to go on. `settled` keeps a ✕ press from stamping twice.
  useEffect(
    () => () => {
      if (lastRef.current) markComplete();
      else if (!settled.current) {
        settled.current = true;
        dismissOnboarding().catch(() => undefined);
      }
    },
    [markComplete],
  );

  const next = () => {
    if (last) finish("complete");
    else setIndex(index + 1);
  };
  const back = () => setIndex(index - 1);

  // THE COMPOSER STEP owns its own keys and its own way out.
  const composerStep = step.id === "app";

  // Escape dismisses; ⌘/Ctrl+Enter advances. Neither on the composer step: it
  // owns both there (Escape cancels its name prompt, Enter sends).
  useEffect(() => {
    if (composerStep) return;
    const onKey = (e: KeyboardEvent) => {
      // A dialog over the wizard (the settings.toml editor, New canvas) owns
      // both keys while it is up: its Escape closes IT, not the wizard.
      if (document.querySelector('[role="dialog"]')) return;
      if (e.key === "Escape") {
        e.preventDefault();
        finish("dismiss");
      } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        next();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `next` is a per-render closure over index
  }, [finish, composerStep, index, steps.length]);

  // Step counter on the left, Back/Next hugging the right edge of the content
  // column: the pair reads as one control, so they sit together.
  const eyebrow = (
    <>
      <span>{eyebrowText}</span>
      <div className="flex items-center gap-2 normal-case tracking-normal">
        <Button variant="outline" size="sm" onClick={back} disabled={index === 0}>
          <ArrowLeft data-icon="inline-start" />
          Back
        </Button>
        {composerStep ? (
          <Button key="explore" variant="outline" size="sm" onClick={() => finish("complete")}>
            Finish setup
            <ArrowRight data-icon="inline-end" />
          </Button>
        ) : (
          <Button
            key="next"
            variant={stepHasWork ? "outline" : "accent"}
            size="sm"
            onClick={next}
            title="⌘/Ctrl + Enter"
          >
            {last ? "Finish" : step.id === "about" ? "Continue" : "Next"}
            {!last && <ArrowRight data-icon="inline-end" />}
          </Button>
        )}
      </div>
    </>
  );

  return (
    <div
      className="onboarding flex min-h-0 flex-1 flex-col bg-background text-foreground"
      aria-label={`Set up ${displayName()}`}
    >
      {/* Top bar: brand · steps · close. Three tracks, the outer two an equal
          `1fr`, so the middle one is centred on the BAR — not on whatever the
          brand and the ✕ leave over, which is what `mx-auto` in a flex row
          gives and which reads as pushed-right (the brand is far wider than
          the ✕). In flow, so a squeeze shrinks the side tracks instead of
          painting the pills over the wordmark. */}
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-4 border-b border-border px-5 py-3">
        {/* The sidebar's brand row, verbatim (platform/ui/sidebar/SidebarFrame
            + styles/sidebar.css .sidebar-brand): same mark, same "Render"
            title, same 9px gap / 13.5px / 650 weight, one click target that
            goes Home, title turning --accent-soft on hover. Leaving this way
            is a CLOSE, so it goes through `finish("dismiss")` like the ✕ —
            not a bare navigate, which on the last step the unmount would
            read as completion (a navigation off step 5 is how a built app
            reports itself; bugbot). */}
        <a
          href={EXIT_PATH}
          title="Home"
          onClick={(e) => {
            e.preventDefault();
            finish("dismiss");
          }}
          className="group flex min-w-0 items-center gap-[9px] text-[13.5px] font-[650] tracking-[0.01em] text-foreground no-underline"
        >
          <span className="flex shrink-0 items-center text-[var(--accent)]">
            <FusedMark size={20} />
          </span>
          {/* Only where the pills are actually competing for the row: from
              `sm` (where they appear) up to 760px (measured as the width at
              which the centred pills stop leaving the side track room for the
              wordmark) the mark alone says it better. Under `sm` the pills are
              hidden, so the wordmark has the row to itself and stays. */}
          <span className="truncate transition-colors group-hover:text-[var(--accent-soft)] sm:max-[760px]:hidden">
            Render
          </span>
        </a>

        {/* Every step is a link, in both directions: nothing before the last
            step gates anything after it, so a user who knows what they want can go
            straight there. */}
        <ol
          className={cn(
            "my-0 hidden list-none items-center gap-0.5 rounded-lg bg-muted/60 p-0.5",
            // No pills until the Start screen is answered (see `storedTrack`).
            storedTrack && "sm:flex",
          )}
          aria-label="Setup steps"
        >
          {/* The mark is the stage's STATUS (progress.ts), not its position:
              green check = complete, half-filled amber = partial, the number
              = pending. Walking past a step earns it nothing. */}
          {steps.map((s, i) => {
            // Updates has no stage: its tick is "subscribed", from its own
            // record. Tools hosts three stages: `toolsStatus` combines them.
            const status =
              s.id === "newsletter"
                ? progress?.newsletter?.subscribed_at != null
                  ? "complete"
                  : "pending"
                : s.id === "tools"
                  ? toolsStatus(stages, pick)
                  : stageStatus(stages, s.id);
            const done = status === "complete";
            const partial = status === "partial";
            const current = i === index;
            const statusWord = done ? "complete" : partial ? "partly done" : "not done";
            return (
              <li key={s.id} className="flex items-center">
                <button
                  type="button"
                  onClick={() => goTo(s.id)}
                  aria-current={current ? "step" : undefined}
                  title={`${s.label} — ${statusWord}`}
                  className={cn(
                    "flex cursor-pointer appearance-none items-center gap-1.5 rounded-md border-0 bg-transparent px-3 py-1.5 text-xs leading-none [font-family:inherit] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    current
                      ? "bg-background font-medium text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "grid size-4 place-items-center rounded-full text-[10px] font-semibold tabular-nums",
                      done && "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
                      partial && "bg-amber-500/15 text-amber-600 dark:text-amber-400",
                      !done && !partial && current && "bg-foreground text-background",
                      !done && !partial && !current && "bg-muted-foreground/15 text-muted-foreground",
                    )}
                    aria-hidden
                  >
                    {done ? (
                      <Check className="size-2.5" strokeWidth={3} />
                    ) : partial ? (
                      <span className="size-2 rounded-full border-[1.5px] border-current [background:linear-gradient(90deg,currentColor_50%,transparent_50%)]" />
                    ) : (
                      i + 1
                    )}
                  </span>
                  {s.label}
                </button>
              </li>
            );
          })}
        </ol>

        <button
          type="button"
          onClick={() => finish("dismiss")}
          aria-label="Close setup"
          title="Skip for now"
          className="col-start-3 grid size-8 cursor-pointer justify-self-end appearance-none place-items-center rounded-md border-0 bg-transparent text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="size-4" />
        </button>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-6 py-10">
          {step.id === "about" && (
            <StartStep
              eyebrow={eyebrow}
              pick={pick}
              onPick={setPick}
              stepCounts={{ local: stepsFor("local").length, workbench: stepsFor("workbench").length }}
            />
          )}
          <Suspense fallback={null}>
            {step.id === "signin" && <SignInStep eyebrow={eyebrow} onWork={onWork} />}
            {step.id === "canvas" && (
              <CanvasStep eyebrow={eyebrow} onWork={onWork} onGoSignIn={() => goTo("signin")} />
            )}
          </Suspense>
          {step.id === "tools" && (
            <ToolsStep
              setup={setup}
              stages={stages}
              showGit={showGit}
              claudeOnly={pick === "workbench"}
              eyebrow={eyebrow}
              onWork={onWork}
            />
          )}
          {step.id === "fda" && <FdaStep config={config} eyebrow={eyebrow} onWork={onWork} />}
          {step.id === "models" && <ModelsStep picks={picks} eyebrow={eyebrow} onWork={onWork} />}
          {step.id === "newsletter" && <NewsletterStep eyebrow={eyebrow} onWork={onWork} />}
          {step.id === "app" && (
            <FirstAppStep
              health={health}
              eyebrow={eyebrow}
              onComplete={() => markComplete("composer")}
            />
          )}
        </div>
      </div>

    </div>
  );
}

export default OnboardingWizard;
