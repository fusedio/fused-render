// The first-run wizard: the `/onboarding` page, every step of it skippable.
// App.tsx renders it ALONE on that route — no sidebar, no status bar — and
// redirects a fresh install there at boot (shell/onboarding/state has the
// rule). Leaving is a navigation like any other.
//
// THE SURFACE ("Quiet + Split", 2026-12-01). The wizard is the whole window,
// near-black, and draws nothing of its own but that surface: no top bar, no
// Back/Next row. Each step renders one `StepFrame` (frame.tsx), which draws
// the progress segments, a quiet Back and the key hints, and owns its one
// primary button. Steps move through `useWizard()` — the context this file
// provides — and never import it.
//
// TWO TRACKS (owner, 2026-12-01). Someone running apps and AI on their own
// machine and someone here to edit Fused Workbench canvases share almost
// nothing a first run should say, so a question picks the steps: "Do you
// already use Fused Workbench?" — No, I'm new here (`local`, preselected) /
// Yes (`workbench`). The pick is stored server-side when a row is clicked or
// the question is left forward (`track`, progress.ts) and is only ever the
// user's click — nothing about the machine is read to guess it.
//
// THE ORDER (owner, 2026-12-02): Agent first, the question second, then the
// track's own steps. The question used to come first, in product terms ("On
// this machine" / "Fused Workbench") a first-time user could not answer; now
// a newcomer starts on the one concrete step every user has, and the
// question is a yes/no about them.
//
//   LOCAL:      Agent · Question · Tools (Git + Chrome, when this machine
//               has either) · Disk Access (macOS) · Models (when any is
//               offered) · Updates · First app
//   WORKBENCH:  Agent · Question · Sign in (Fused hosted / On-prem) · S3
//               indexes (which to download here) · First canvas (clone +
//               open)
//
// Until the question is answered only Agent and the question can be shown
// (nav.ts `reachable`); the segments are the preselected answer's and follow
// the selection.
//
// Agent is a step of its own on both tracks: Claude Code is no longer the
// one agent, so which one this app drives is asked, not assumed. The
// Workbench track has no Tools, Disk Access, Models or Updates (progress.ts
// TRACK_STAGES says why each is left out); its "complete" is a canvas opened.
// Which local steps this MACHINE has comes from facts the server observes
// on every read (the `git` and `chrome` stages) and the model catalog — no
// agent probe of the wizard's own.
//
// Most steps write nothing but their STAGE STATUSES for the progress meter
// (progress.ts — the sidebar's "Setup N%" row; a reopen lands on the first
// step still to do; Git's and Chrome's statuses are the server's alone,
// observed on every read). Agent saves the default agent and Sign in turns
// on the environment it signed in to; S3 indexes saves which indexes this
// computer downloads (the server holds them until then). Models starts downloads, which are
// server-owned jobs that outlive the wizard and block nothing in it — a head
// start, since a model is fetched on first use anyway. The last step's
// action (the composer's create, a canvas opened) doubles as "complete".
//
// KEYS: Enter presses the screen's primary button and Escape exits setup,
// unless the step's StepFrame says otherwise (a wait has no Enter; a sign-in
// in flight is cancelled by Escape; the last step's Escape finishes); the
// footer names both. Escape's exit (and the diamond mark, but on the last
// step) record a DISMISS — a different flag from complete,
// so a later build can tell the two apart. Both stop the auto-show; neither
// is undone by reopening from Help › Setup wizard, which opens on the first
// step still to do.
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";

import {
  completeOnboarding,
  dismissOnboarding,
  openedOnboarding,
  putCanvasesEnabled,
  type Config,
} from "@platform/lib/api";
import { publishCanvasesEnabled } from "@apps/canvases/feature-flag";
import { isMac as browserIsMac } from "@platform/lib/platform";
import { navigateUrl, replaceSearch } from "@platform/lib/router";
import { displayName } from "@platform/lib/flavor";

import {
  chooseTrack,
  getProgress,
  reportStage,
  seedProgress,
  setProgress,
  startConfirmed,
  trackOf,
  trackToken,
  useOnboardingState,
  type Stages,
  type Track,
} from "./progress";
import { moveRadio, WizardShell, type StepId, type StepKeys, type Wizard } from "./frame";
import { asStepId, openingStep, reachable, resolveStep, TRACK_STEPS } from "./nav";
import { AgentStep } from "./AgentStep";
import { FdaStep } from "./FdaStep";
import { FirstAppStep } from "./FirstAppStep";
import { forgetModelsStep, ModelsStep, useModelPicks } from "./ModelsStep";
import { NewsletterStep } from "./NewsletterStep";
import { StartStep } from "./StartStep";
import { ToolsStep } from "./ToolsStep";

// The Workbench track's own steps, off the main bundle: App.tsx imports
// this file eagerly, and they bring the Fused sign-in rows, the settings.toml
// editor and the New canvas dialog with them — code most installs never run.
const SignInStep = lazy(() => import("./SignInStep").then((m) => ({ default: m.SignInStep })));
const IndexesStep = lazy(() => import("./IndexesStep").then((m) => ({ default: m.IndexesStep })));
const CanvasStep = lazy(() => import("./CanvasStep").then((m) => ({ default: m.CanvasStep })));

// The step id rides in the query so a refresh and a link both land on it.
const STEP_PARAM = "step";

/** The step `?step=` names (a stage id from a meter link maps to its step:
 *  nav.ts `asStepId`), or null. */
function stepFromUrl(): StepId | null {
  return asStepId(new URLSearchParams(location.search).get(STEP_PARAM));
}

// Where the wizard lets go: the front door.
const EXIT_PATH = "/home";

// Whether the SERVER is on macOS, for the macOS-only step (Disk Access) and
// row (Git). Read off the `git` stage, which the server observes on every
// read and marks `n/a` exactly off darwin (shell/git_tools `offered`), so the
// boot config already carries the answer. Until a snapshot has that record,
// the browser's own hint (platform.ts) decides, so the step list does not
// jump when the store answers.
function serverIsMac(stages: Stages | undefined): boolean {
  const git = stages?.git?.status;
  if (git) return git !== "n/a";
  return browserIsMac;
}

/** Focus where plain Enter (or an arrow) already means something: typing, or
 *  activating the focused control. ⌘/Ctrl+Enter still advances from there.
 *  A radio is not such a place — Space picks it, and Enter after picking is
 *  "continue with that", even when the radio is drawn as a <button>. */
function keyBelongsToFocus(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.closest('[role="radio"], [role="checkbox"]')) return false;
  if (t.isContentEditable) return true;
  return t.closest("input, textarea, select, button, a[href]") !== null;
}

export function OnboardingWizard({ config }: { config: Config }) {
  // The step is named in the URL (`/onboarding?step=fda`): a refresh stays
  // put, a link can point at one step, and the id — not a position — is what
  // is held, so a step appearing or leaving once the server's facts arrive
  // (Disk Access, Tools, Models) does not shift the page under the user. Mirrored with replaceState: steps are not
  // history entries, Back leaves the wizard.
  //
  // Without a step in the URL (Help › Setup wizard is a plain link) the wizard
  // opens on the FIRST STEP STILL TO DO, read off the stage statuses — the
  // same answer the sidebar meter and the boot auto-show link to — and on
  // the track's last step once nothing is left (nav.ts `openingStep`). This
  // replaced a stored "last open step": what is left to do is a better place
  // to land than wherever the user last was.
  const [stepId, setStepId] = useState<StepId>(() => {
    seedProgress(config); // before the first read, and before any subscriber
    return openingStep(getProgress(), stepFromUrl());
  });
  // PROGRESS (progress.ts): seeded from the config we hold, then live.
  const progress = useOnboardingState();
  const stages = progress?.stages;
  // The stored pick, and whether the question is ANSWERED (left forward on
  // that pick, progress.ts startConfirmed). Until it is, nothing past the
  // question is shown or linked. A store with no snapshot at all is a server
  // too old to know tracks: nothing is held back there.
  const storedTrack = trackOf(progress);
  const answered = progress === null || startConfirmed(progress);
  // THE PICK on the question. Until the rows are touched it is the stored
  // track, and `local` ("No, I'm new here") before there is one — always,
  // whatever is on the machine (owner: no detection). A CLICK on a row (or
  // Space on it) is the user's word and is stored at once (`chooseTrack`),
  // so Escape, the mark or a reload right after it keep it and a reopen by
  // any door shows it. ↑/↓ only MOVE the selection, held or not: someone
  // looking at the other row and leaving must not be moved to its track.
  // Continue stores whatever is selected (`leaveQuestion`). The steps below
  // follow the pick, so the progress segments are those of the track
  // selected — the preselected one's while nothing is answered.
  const [movedPick, setMovedPick] = useState<Track | null>(null);
  const pick = movedPick ?? storedTrack ?? "local";
  // True for the length of an ↑/↓ keydown's dispatch: the radio group moves
  // by clicking the next row (frame.tsx `moveRadio`), and that click is not
  // a pick. Captured on the window so it is set before the group's handler.
  const arrowing = useRef(false);
  useEffect(() => {
    const onArrow = (e: KeyboardEvent) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      arrowing.current = true;
      setTimeout(() => {
        arrowing.current = false;
      }, 0);
    };
    window.addEventListener("keydown", onArrow, true);
    return () => window.removeEventListener("keydown", onArrow, true);
  }, []);
  const onPick = (track: Track) => {
    setMovedPick(track);
    if (!arrowing.current && track !== storedTrack) chooseTrack(track).catch(() => undefined);
  };
  const settled = useRef(false);
  // Being on screen is the one fact the server needs from a visit: it is the
  // auto-show's "never opened" leg (shell/onboarding/state). Once per mount.
  useEffect(() => {
    const token = trackToken();
    openedOnboarding().then(
      (s) => setProgress(s, token),
      () => undefined,
    );
  }, []);
  // The catalog, once, for the whole wizard: the Models step's own contents AND
  // whether it exists at all come from it (a machine no local engine serves has
  // nothing to offer, so it gets no step).
  const picks = useModelPicks();
  // The Models stage leaves the meter once the catalog has said "nothing to
  // offer". (Disk Access, Git and Chrome need no word from here: the server
  // observes their `n/a` itself on every read.)
  useEffect(() => {
    if (picks !== null && picks.length === 0) reportStage("models", "n/a", { offered: 0 });
  }, [picks]);
  const mac = serverIsMac(stages);
  // The Git ROW of the Tools step: macOS only (its probe + Install button
  // are built for the Mac's Command Line Tools alone, server git_tools —
  // elsewhere the server counts the stage `n/a`).
  const showGit = mac;
  // The Chrome row, everywhere but where the server has said `n/a` (Windows
  // runs no bots). Unknown keeps it.
  const showChrome = stages?.chrome?.status !== "n/a";
  const stepsFor = (track: Track) =>
    TRACK_STEPS[track].filter((s) => {
      // macOS only: Full Disk Access is a macOS grant.
      if (s.id === "fda") return mac;
      // A Tools step with no row (Windows: no Git, Chrome `n/a`) has nothing
      // to ask. Both facts are the server's; until it has said, the step
      // stays.
      if (s.id === "tools") return showGit || showChrome;
      // Kept while the answer is UNKNOWN (`null`), unlike the FDA step's
      // hidden-until-known: this is the only step a `?step=` resume is likely
      // to name while its own fetch is still in flight, and dropping it for
      // those few hundred milliseconds would render step 1 under a user who
      // asked for Models. A segment that disappears on the rare no-engine
      // machine is the cheaper wrong.
      if (s.id === "models") return picks === null || picks.length > 0;
      return true;
    });
  const steps = stepsFor(pick);
  // A URL naming a step this machine or track does not have (`fda` off
  // macOS, `tools` on Workbench) lands where `resolveStep` says. The wanted
  // id stays held (a step that appears once its fact arrives is still
  // honoured); the URL names the step actually shown.
  // Past the question before it is answered (a step held from before a
  // re-pick, a track changed in another window) shows the question.
  const index = resolveStep(steps, reachable(stepId, answered) ? stepId : "about", pick);
  const step = steps[index];
  useEffect(() => {
    const url = new URL(location.href);
    if (url.searchParams.get(STEP_PARAM) === step.id) return;
    url.searchParams.set(STEP_PARAM, step.id);
    replaceSearch(url.pathname + url.search);
  }, [step.id]);
  const last = index >= steps.length - 1;
  // LEAVING THE QUESTION FORWARD IS ANSWERING IT, by whichever door
  // (Continue, Enter, a later segment): the pick is the track, and the
  // `about` stage is done with that track in its note (progress.ts
  // `startConfirmed` reads it). Both are optimistic, in this order, so the
  // very next render already counts the question answered. The track is
  // sent again even when the store already holds it — the store can be
  // behind the server (another window picked since), and Continue is the
  // user's word on it. Going BACK to Agent answers nothing.
  //
  // Answering Yes also turns Fused Workbench ON (the one switch under
  // Preferences › Integrations), every time — on Continue only, never on a
  // mere pick: the sidebar's Canvases entry is there when the wizard ends,
  // even for someone who closes it right after.
  //
  // The switch goes on only AFTER the track write has settled: turning
  // Workbench on starts the S3 index sync, and the server must already know
  // this is a Workbench first run, or it downloads every index before the
  // S3 indexes step can ask (remote_buckets.py, the hold). Settled either
  // way: a track write that fails or times out (chooseTrack's own deadline)
  // still turns the switch on, as before.
  const leaveQuestion = () => {
    const track = pick;
    const stored = chooseTrack(track).catch(() => undefined);
    reportStage("about", "complete", { track, chosen_at: Date.now() / 1000 }, true);
    if (track === "workbench") {
      void stored.then(() =>
        putCanvasesEnabled(true).then(
          (saved) => publishCanvasesEnabled(saved.canvases.enabled),
          () => undefined,
        ),
      );
    }
  };
  const aboutAt = steps.findIndex((s) => s.id === "about");
  const goTo = (id: StepId) => {
    const at = steps.findIndex((s) => s.id === id);
    if (step.id === "about" && at > aboutAt) {
      leaveQuestion();
      setStepId(id);
    } else {
      // Not from the question: a step past it is the question while it is
      // unanswered (a segment, Continue on Agent).
      setStepId(reachable(id, answered) ? id : "about");
    }
  };
  const setIndex = (i: number) => goTo(steps[Math.max(0, Math.min(i, steps.length - 1))].id);

  // Fire-and-forget, and at most one flag per visit: the flag is a courtesy
  // to the NEXT launch, and a failed write must not hold the page over the
  // app the user is trying to reach.
  // `via` names the ACTION that finished it — the composer made an app —
  // and is what marks the First-app STAGE complete. A plain finish passes
  // none: it ends the wizard but builds nothing, and the meter must say so.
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

  // The last step's action (the composer's create, a canvas opened)
  // NAVIGATES — App swaps this page out on the route change, not when the
  // action starts, so the composer's own `task_error` ("folder created,
  // Claude didn't start") lands in a composer that is still on screen where
  // the user can read it.
  //
  // A navigation off the last step IS completion (the composer landed on the
  // new app, the canvas opened in its editor). The unmount is that
  // navigation.
  const lastRef = useRef(last);
  lastRef.current = last;
  // The FLAG only: this unmount also fires on browser Back from the last
  // step, where nothing was built. The First-app STAGE is claimed by the
  // composer's own `onComplete`.
  //
  // Any OTHER way out is a close, and a close is dismissed — Escape and the
  // diamond mark say so already, but browser Back or a link typed into the
  // address bar leave the same way (this unmount) without a word to the
  // server, and the auto-show then had only `opened_at` to go on. `settled`
  // keeps a dismiss from stamping twice.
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

  // THE KEYS. One listener for the whole wizard; the current step says what
  // Enter and Escape mean through its StepFrame (`stepKeys`, frame.tsx
  // StepKeys), and by default Escape dismisses and Enter advances. Plain
  // Enter only when focus is not somewhere Enter already means something (a
  // field, a button, a link); ⌘/Ctrl+Enter advances from anywhere.
  const stepKeys = useRef<StepKeys>({});
  const nextRef = useRef(next);
  nextRef.current = next;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      // A dialog over the wizard (the settings.toml editor, New canvas) owns
      // both keys while it is up: its Escape closes IT, not the wizard.
      if (document.querySelector('[role="dialog"]')) return;
      const { onEnter, onEscape } = stepKeys.current;
      if (e.key === "Escape") {
        if (onEscape === null) return;
        e.preventDefault();
        (onEscape ?? (() => finish("dismiss")))();
      } else if (e.key === "Enter") {
        // A HELD Enter must not walk the wizard. Focus lands on each step's
        // primary (frame.tsx), so a repeat left alone would press the next
        // step's button natively, and the next. Only a multi-line field (the
        // composer) keeps its repeats.
        if (e.repeat) {
          const t = e.target;
          if (!(t instanceof HTMLElement && (t.isContentEditable || t.closest("textarea")))) e.preventDefault();
          return;
        }
        if (e.shiftKey || e.altKey || onEnter === null) return;
        if (!(e.metaKey || e.ctrlKey) && keyBelongsToFocus(e.target)) return;
        e.preventDefault();
        (onEnter ?? nextRef.current)();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        // `↑↓ choose` from the moment a screen opens, before anything has
        // focus: the step's radio group moves. (With focus inside the group,
        // Rows handled it and the event arrives defaultPrevented.)
        if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || keyBelongsToFocus(e.target)) return;
        const group = document.querySelector('.onboarding [role="radiogroup"]');
        if (group && moveRadio(group, e.key === "ArrowDown" ? 1 : -1)) e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [finish]);

  const wizard: Wizard = {
    track: pick,
    stepId: step.id,
    stepIndex: index,
    stepCount: steps.length,
    steps,
    answered,
    next,
    back,
    goTo,
    finish,
  };

  return (
    <WizardShell wizard={wizard} keys={stepKeys} label={`Set up ${displayName()}`}>
      {step.id === "about" && <StartStep pick={pick} onPick={onPick} />}
      {step.id === "agent" && <AgentStep />}
      <Suspense fallback={null}>
        {step.id === "signin" && <SignInStep />}
        {step.id === "indexes" && <IndexesStep />}
        {step.id === "canvas" && <CanvasStep />}
      </Suspense>
      {step.id === "tools" && <ToolsStep stages={stages} showGit={showGit} />}
      {step.id === "fda" && <FdaStep config={config} />}
      {step.id === "models" && <ModelsStep picks={picks} />}
      {step.id === "newsletter" && <NewsletterStep />}
      {step.id === "app" && <FirstAppStep onComplete={() => markComplete("composer")} />}
    </WizardShell>
  );
}

export default OnboardingWizard;
