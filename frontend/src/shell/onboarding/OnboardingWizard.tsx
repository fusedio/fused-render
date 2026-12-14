// The first-run wizard: the `/onboarding` page, every step of it skippable.
// App.tsx renders it ALONE on that route — no sidebar, no status bar — and
// redirects a fresh install there at boot (shell/onboarding/state has the
// rule). Leaving is a navigation like any other.
//
// THE SURFACE ("Quiet + Split", 2026-12-01). The wizard is the whole window,
// near-black, and draws nothing of its own but that surface: no Back/Next
// row. The shell (frame.tsx WizardShell) draws what outlives a step — the
// progress segments, a quiet Back, Close and the right panel; each step
// renders one `StepFrame`, which draws its title, body and key hints, and
// owns its one primary button. Steps move through `useWizard()` — the context this file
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
// THE ORDER (owner, 2026-12-02): Agent first, Disk Access second, the
// question third, then the track's own steps. The question used to come
// first, in product terms ("On this machine" / "Fused Workbench") a
// first-time user could not answer; now a newcomer starts on the steps every
// user has, and the question is a yes/no about them.
//
//   LOCAL:      Agent · Disk Access (macOS) · Question · Tools (Git +
//               Chrome, when this machine has either) · Models (when any is
//               offered) · Updates · Home
//   WORKBENCH:  Agent · Disk Access (macOS) · Question · Sign in (Fused
//               hosted / On-prem) · S3 indexes (which to download here) ·
//               Home
//
// HOME IS THE LAST STEP on both (owner, 2026-12-02): its Finish grows the
// preview into the Home page (handoff.ts). The tracks used to end on a first
// app and a first canvas; those steps are gone.
//
// Until the question is answered only Agent, Disk Access and the question
// can be shown (nav.ts `reachable`); the segments are the preselected
// answer's and follow the selection.
//
// Agent is a step of its own on both tracks: Claude Code is no longer the
// one agent, so which one this app drives is asked, not assumed. The
// Workbench track has no Tools, Models or Updates (progress.ts
// TRACK_STAGES says why each is left out).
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
// Finish (Home) is "complete".
//
// KEYS: Enter presses the screen's primary button and Escape exits setup,
// unless the step's StepFrame says otherwise (a wait has no Enter; a sign-in
// in flight is cancelled by Escape; the last step's Escape finishes); the
// footer names both. Escape's exit (and the diamond mark, but on the last
// step) record a DISMISS — a different flag from complete,
// so a later build can tell the two apart. Both stop the auto-show; neither
// is undone by reopening from Help › Setup wizard, which opens on the first
// step still to do.
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ComponentType } from "react";

import {
  completeOnboarding,
  dismissOnboarding,
  openedOnboarding,
  putCanvasesEnabled,
  type Config,
} from "@platform/lib/api";
import { publishCanvasesEnabled } from "@apps/canvases/feature-flag";
import { isMac as browserIsMac } from "@platform/lib/platform";
import { navigateUrl, pushHistory, replaceSearch } from "@platform/lib/router";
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
import { ONBOARDING_PATH } from "./state";
import {
  arrowBack,
  asStepId,
  openingStep,
  reachable,
  resolveStep,
  STEP_PARAM,
  TRACK_STEPS,
  urlWrite,
  wizardDepth,
} from "./nav";
import { AgentStep } from "./AgentStep";
import { FdaStep } from "./FdaStep";
import { finishIntoHome } from "./handoff";
import { HomeStep } from "./HomeStep";
import { readHome, settleHomeForAnswer } from "./homePick";
import { peekSetupLink, stashSetupLink } from "./setup-link";
import { deploymentSetupOf, SETTINGS_OPEN_EVENT } from "@platform/lib/settings-modal";
import { forgetModelsStep, ModelsStep, useModelPicks } from "./ModelsStep";
import { NewsletterStep } from "./NewsletterStep";
import { StartStep } from "./StartStep";
import { ToolsStep } from "./ToolsStep";

// The Workbench track's own steps, off the main bundle: App.tsx imports
// this file eagerly, and they bring the Fused sign-in rows and the
// deployment dialog with them — code most installs never run.
//
// LOADED BEFORE THEY ARE SHOWN, and then rendered directly. A plain `lazy()`
// suspends on its first render even when its chunk is already in, and the
// <Suspense> it sits in then paints nothing (Question → Sign in: a frame
// with no step) or hides the old step with `display: none` (Sign in → S3
// indexes: a frame of a collapsed column). So the chunks start loading as
// soon as the Workbench answer is picked (`preload`), a move to one still
// loading waits for it (`goTo`), and the loaded component is rendered as
// itself. Only a direct load of one of these steps still suspends once.
function preloadable(load: () => Promise<ComponentType>) {
  let ready: ComponentType | null = null;
  let loading: Promise<void> | null = null;
  const preload = (): Promise<void> =>
    (loading ??= load().then(
      (C) => {
        ready = C;
      },
      (e: unknown) => {
        loading = null; // a failed fetch may be tried again
        throw e;
      },
    ));
  const Lazy = lazy(() => preload().then(() => ({ default: ready as ComponentType })));
  function Step() {
    const C = ready ?? Lazy;
    return <C />;
  }
  return { Step, preload, isReady: () => ready !== null };
}
const LAZY_STEPS: Partial<Record<StepId, ReturnType<typeof preloadable>>> = {
  signin: preloadable(() => import("./SignInStep").then((m) => m.SignInStep)),
  indexes: preloadable(() => import("./IndexesStep").then((m) => m.IndexesStep)),
};
const SignInStep = LAZY_STEPS.signin!.Step;
const IndexesStep = LAZY_STEPS.indexes!.Step;
const preloadWorkbenchSteps = () => {
  for (const s of Object.values(LAZY_STEPS)) s.preload().catch(() => undefined);
};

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
  // (Disk Access, Tools, Models) does not shift the page under the user.
  // Each step moved to is a history entry (owner, 2026-12-02: "the browser
  // back should also work with the onboarding stages"), so the browser's
  // Back and Forward walk the steps visited; see the URL sync below. The
  // wizard's own Back arrow is that same Back while there is a step of ours
  // to go back to (`back` below, nav.ts `arrowBack`).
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
    // The saved Home, read ahead so the Home step draws its rows at once.
    readHome().catch(() => undefined);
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
  // THE URL FOLLOWS THE STEP SHOWN (nav.ts `urlWrite`): a move by an
  // in-wizard door (the Back arrow aside) pushes an entry, so the browser's Back and Forward walk
  // the steps visited (the popstate listener below); every other difference
  // is a correction and replaces. `moved` is set by `show` and read once.
  // Each pushed entry carries its depth (nav.ts `wizardDepth`), which gives a
  // Back/Forward its direction and tells Close how many to collapse.
  const moved = useRef(false);
  const depth = useRef(wizardDepth(history.state));
  const leaving = useRef(false);
  useEffect(() => {
    const move = moved.current;
    moved.current = false;
    // On the way out (Close's collapse below) the URL is no longer ours.
    if (leaving.current) return;
    const url = new URL(location.href);
    const write = urlWrite(url.searchParams.get(STEP_PARAM), step.id, move);
    if (!write) return;
    url.searchParams.set(STEP_PARAM, step.id);
    if (write === "replace") {
      replaceSearch(url.pathname + url.search);
    } else {
      depth.current += 1;
      pushHistory({ obDepth: depth.current }, url.pathname + url.search);
    }
  });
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
  //
  // The answer also settles an untouched HOME (homePick.ts `homeForAnswer`):
  // Yes makes the default Home the Workbench one, so a user who skips the
  // Home step still lands on canvases; No after a Yes takes it back while
  // nobody has touched it. Same moment as the switch, failures silent.
  const leaveQuestion = (track: Track = pick) => {
    const about = getProgress()?.stages?.about;
    const prev = about?.status === "complete" && (about.meta?.track === "local" || about.meta?.track === "workbench") ? about.meta.track : null;
    const stored = chooseTrack(track).catch(() => undefined);
    reportStage("about", "complete", { track, chosen_at: Date.now() / 1000 }, true);
    void stored.then(() => settleHomeForAnswer(track, prev).catch(() => undefined));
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
  // A WORKBENCH'S SETUP LINK, at any step. "Open in Fused Render" in the
  // person's company workbench comes back to this window as a Preferences
  // page (`window_policy.settings_open_script`); the wizard draws no settings
  // modal, and this window's tab host — booted, its layout not mounted while
  // the wizard owns the window — queued it until the wizard ended
  // (2026-12-14: a first run on a company deployment, "Open in Fused Render
  // did nothing"). Taken here instead: the question answered Yes, and the
  // Sign in step, whose Add dialog opens on the link (setup-link.ts). On
  // that step itself the step takes it first (SignInStep, capture phase).
  const onSetupLink = useRef<(setup: string) => void>(() => undefined);
  onSetupLink.current = (setup: string) => {
    stashSetupLink(setup);
    setMovedPick("workbench");
    if (!answered || storedTrack !== "workbench") leaveQuestion("workbench");
    enterFrom.current = 1;
    show("signin");
  };
  useEffect(() => {
    // Opened FOR a setup link (App's boot: the app launched by one on a first
    // run): straight to the Sign in step with it.
    const waiting = peekSetupLink();
    if (waiting) onSetupLink.current(waiting);
    const onOpen = (e: Event) => {
      const setup = deploymentSetupOf((e as CustomEvent).detail);
      if (!setup || e.defaultPrevented) return;
      e.preventDefault();
      onSetupLink.current(setup);
    };
    window.addEventListener(SETTINGS_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(SETTINGS_OPEN_EVENT, onOpen);
  }, []);
  // Which way the last move went, for the new step's entrance (frame.tsx
  // `enterFrom`). Set by the move itself (a door, a Back/Forward), read by
  // the render it causes.
  const enterFrom = useRef<1 | -1>(1);
  // A move that is still waiting on its step's chunk is dropped by any later
  // move (`navSeq`): the last door pressed wins.
  const navSeq = useRef(0);
  // A Back arrow's history Back whose popstate has not come yet (`back`).
  const arrowPending = useRef(false);
  // A MOVE: the URL gets a pushed entry for it (`moved`), or, for the Back
  // arrow with nothing of ours behind it (`arrowBack`), replaces this one. A
  // Workbench step whose chunk is still loading is shown once it is in, never
  // as a blank frame (`preloadable`).
  const show = (id: StepId, write: "push" | "replace" = "push") => {
    const seq = ++navSeq.current;
    const go = () => {
      if (seq !== navSeq.current) return;
      moved.current = write === "push";
      setStepId(id);
    };
    const lazyStep = LAZY_STEPS[id];
    if (lazyStep && !lazyStep.isReady()) lazyStep.preload().then(go, go);
    else go();
  };
  const goTo = (id: StepId, write: "push" | "replace" = "push") => {
    const at = steps.findIndex((s) => s.id === id);
    enterFrom.current = at >= 0 && at < index ? -1 : 1;
    if (step.id === "about" && at > aboutAt) {
      leaveQuestion();
      show(id, write);
    } else {
      // Not from the question: a step past it is the question while it is
      // unanswered (a segment, Continue on Agent).
      show(reachable(id, answered) ? id : "about", write);
    }
  };
  // THE BROWSER'S BACK AND FORWARD between the steps visited (the entries
  // pushed above). The step is read from the URL and shown by the rules of a
  // fresh load (`openingStep`, then `reachable`/`resolveStep` at render), and
  // nothing is written: arriving on the question shows the STORED answer
  // (an ↑/↓ selection that was never stored is dropped) and answers nothing,
  // leaving it forward this way stores nothing either. A Back off the first
  // step visited leaves the route, and App handles that as before.
  useEffect(() => {
    const onPop = () => {
      arrowPending.current = false;
      if (leaving.current || location.pathname !== ONBOARDING_PATH) return;
      navSeq.current += 1; // a move still waiting on a chunk is superseded
      const to = wizardDepth(history.state);
      enterFrom.current = to < depth.current ? -1 : 1;
      depth.current = to;
      const id = openingStep(getProgress(), stepFromUrl());
      LAZY_STEPS[id]?.preload().catch(() => undefined);
      setMovedPick(null);
      setStepId(id);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  // The Workbench steps' chunks, as soon as that answer is the pick (stored,
  // or a row just clicked): by the time Continue is pressed they are in.
  useEffect(() => {
    if (pick === "workbench") preloadWorkbenchSteps();
  }, [pick]);
  const setIndex = (i: number) => goTo(steps[Math.max(0, Math.min(i, steps.length - 1))].id);

  // Fire-and-forget, and at most one flag per visit: the flag is a courtesy
  // to the NEXT launch, and a failed write must not hold the page over the
  // app the user is trying to reach.
  const markComplete = useCallback(() => {
    if (settled.current) return;
    settled.current = true;
    // The Models step's own across-mount memory: a wizard
    // reopened in this page load should offer a fresh selection, not rows
    // still reporting a download that has since finished.
    forgetModelsStep();
    completeOnboarding().catch(() => undefined);
  }, []);
  // LEAVING BY THE WIZARD'S OWN DOORS (Close, Escape, the mark, finishing)
  // TAKES ITS ENTRIES WITH IT. Each step visited is a history entry; left in
  // place, Back from the app would reopen the wizard mid-way and walk every
  // step again. So the entries this run pushed are collapsed first
  // (`history.go(-depth)`, back to the entry the wizard opened on, the step
  // left on screen meanwhile), and that entry is REPLACED by the app's: Back
  // from there goes to wherever the wizard was opened from.
  //
  // Resolves once Home is the route (true), or a leave guard kept the page
  // (false); a second call while one is under way gets the first's answer.
  const exiting = useRef<Promise<boolean> | null>(null);
  const exit = useCallback((): Promise<boolean> => {
    if (leaving.current && exiting.current) return exiting.current;
    const back = depth.current;
    leaving.current = true;
    const leave = () =>
      navigateUrl(EXIT_PATH, { replace: true }).then((ok) => {
        // A leave guard said no: still here, and the URL is ours again (the
        // sync effect re-names the step on the entry collapsed to, at the
        // next render).
        if (!ok) {
          leaving.current = false;
          exiting.current = null;
          depth.current = wizardDepth(history.state);
        }
        return ok;
      });
    if (back <= 0) return (exiting.current = leave());
    return (exiting.current = new Promise<boolean>((resolve) => {
      const onPop = () => {
        window.removeEventListener("popstate", onPop);
        resolve(leave());
      };
      window.addEventListener("popstate", onPop);
      history.go(-back);
    }));
  }, []);
  // `intoHome` (the Home step's Finish): the same exit, played as the
  // preview growing into the page once the layout write has settled
  // (handoff.ts).
  const finish = useCallback(
    (how: "complete" | "dismiss", opts?: { intoHome?: Promise<unknown> }) => {
      if (how === "complete") markComplete();
      else if (!settled.current) {
        settled.current = true;
        dismissOnboarding().catch(() => undefined);
      }
      if (opts?.intoHome) void finishIntoHome(opts.intoHome, exit);
      else void exit();
    },
    [markComplete, exit],
  );

  // ANY WAY OFF THE LAST STEP COMPLETES: Finish, Close, the mark, Escape —
  // and browser Back or a typed link, which leave by this unmount without a
  // word from the wizard.
  const lastRef = useRef(last);
  lastRef.current = last;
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
  // THE BACK ARROW (and its key) is the browser's Back while a step entry
  // of ours sits behind this one (nav.ts `arrowBack`); the popstate listener
  // above shows the step, with the reverse entrance. One history Back at a
  // time: a second press before its popstate would read the same depth and
  // step off the wizard's first entry, out of it (`arrowPending`; the timer
  // only frees a press whose popstate never came).
  const back = () => {
    const how = arrowBack(depth.current, index);
    if (how === "replace") goTo(steps[index - 1].id, "replace");
    if (how !== "history" || arrowPending.current) return;
    arrowPending.current = true;
    window.setTimeout(() => (arrowPending.current = false), 1000);
    history.back();
  };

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
      // A dialog over the wizard (the deployment dialog) owns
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
        // step's button natively, and the next. Only a multi-line field
        // keeps its repeats.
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
    enterFrom: enterFrom.current,
  };

  return (
    <WizardShell wizard={wizard} keys={stepKeys} label={`Set up ${displayName()}`}>
      {step.id === "about" && <StartStep pick={pick} onPick={onPick} />}
      {step.id === "agent" && <AgentStep />}
      <Suspense fallback={null}>
        {step.id === "signin" && <SignInStep />}
        {step.id === "indexes" && <IndexesStep />}
      </Suspense>
      {step.id === "tools" && <ToolsStep stages={stages} showGit={showGit} />}
      {step.id === "fda" && <FdaStep config={config} />}
      {step.id === "models" && <ModelsStep picks={picks} />}
      {step.id === "home" && <HomeStep />}
      {step.id === "newsletter" && <NewsletterStep />}
    </WizardShell>
  );
}

export default OnboardingWizard;
