// Onboarding PROGRESS — one store for every surface that says how far setup
// has got: the sidebar's "Setup 60%" row and the wizard (where a reopen lands,
// which steps this machine has), with the steps themselves as the writers.
// The wizard's progress segments show WHERE the reader is, not these
// statuses.
//
// THE MODEL. Every setup STAGE has a status the step that hosts it decides for
// itself (one step may host several — Tools has git and chrome), from the facts it already checks to draw its own rows:
//
//   stage    pending                partial                      complete
//   about    not yet opened         —                            opened once
//   agent    default agent not      runs, but outdated/signed    the default agent is
//            installed / unknown    out/unknown                  installed, new enough,
//                                                                signed in
//   claude   LEGACY — the stage `agent` replaced. Older builds stored it, so
//            it stays a valid id; no track counts it (server STEPS)
//   git      no usable git          —                            a real git on disk
//                                                                (Tools, Xcode, brew)
//   chrome   no Chrome found        —                            a Chrome (or Chromium,
//                                                                Edge, Brave) on disk
//   fda      not granted            granted, relaunch pending    granted
//   models   none fetched, none     none here, one or more       one or more
//            downloading            downloading                  models here
//   app      nothing built          —                            composer made an
//                                                                app
//
//   signin   no Fused sign-in here  —                            a `fused login` store
//                                                                for hosted or on-prem
//   canvas   no canvas cloned       —                            a canvas clone on disk
//
// TRACKS. The wizard's first screen asks how the app will be used, and the
// answer (`track`, stored server-side) picks which of these stages exist for
// this user: TRACK_STAGES. Everything that reads "how far has setup got" —
// the meter and the first step still to do — counts the
// track's stages only, so a Workbench user is never held at 60% over model
// downloads they were not asked for. No track yet = nothing answered: the
// meter is not shown and every link opens the wizard at its Start screen.
//
// plus `n/a` for a stage this machine does not have (Disk Access and Git off
// macOS, Models when no engine can serve anything, Chrome on Windows, where
// no bot runs) — it leaves the denominator, so a Linux user is
// not stuck at 80% over a pane they cannot open.
//
// The status is written to the server (shell/onboarding.py `stages`) with a
// free-form `meta` note for reference, and read back from `config.onboarding`
// like the flags. Server-side, not localStorage: every port is a new origin
// (the server module's docstring). The server OVERRULES the stored status for
// the stages it can see cheaply (FDA, Chrome, git, first app, models, the
// default agent from its health cache), so a grant made from the Home strip
// moves the meter too.
//
// THE PERCENTAGE: over the stages that count (not `n/a`, not OPTIONAL),
// complete is 1, partial is ½, pending is 0, rounded. A stage nobody has
// written yet is pending — a fresh install starts at 0%.
//
// OPTIONAL STAGES. A stage that is a wizard step with a status but NOT in the
// meter — not in the denominator, not where a click on the meter lands. Only
// the legacy `claude` is listed, from when the Claude Code step was optional;
// it is in no track now, so the list changes nothing today. `agent` is NOT
// optional, on either track: a coding agent is what each track's last step
// (a first app, a first canvas) runs on, so it counts in the meter.
//
// Why a store and not the boot config: `config` is fetched ONCE (main.tsx),
// and the sidebar is unmounted while the wizard is up — so the row would come
// back showing whatever boot said. Every stage write replaces the snapshot
// with the server's reply, and a subscriber mounting re-reads once. Same
// `useSyncExternalStore` shape as platform/lib/fda.ts.
import { useSyncExternalStore } from "react";

import {
  getOnboarding,
  setOnboardingStage,
  setOnboardingTrack,
  type Config,
  type OnboardingStage,
  type OnboardingStageStatus,
  type OnboardingState,
  type OnboardingTrack,
} from "@platform/lib/api";

import { ONBOARDING_PATH } from "./state";

export type StageStatus = OnboardingStageStatus;
export type Stages = Record<string, OnboardingStage>;

/** The stage ids — the server's closed set (STEPS). `claude` is legacy
 *  (header table): still a valid id, in no track. */
export const STAGE_IDS = ["about", "agent", "claude", "git", "chrome", "fda", "models", "app", "signin", "canvas"] as const;
export type StageId = (typeof STAGE_IDS)[number];

export type Track = OnboardingTrack;

/** Each track's stages, in wizard order (server TRACK_STAGES — the reasons
 *  for what Workbench leaves out are there). `about` is the Start screen. */
export const TRACK_STAGES: Record<Track, readonly StageId[]> = {
  local: ["about", "agent", "git", "chrome", "fda", "models", "app"],
  workbench: ["about", "signin", "agent", "canvas"],
};

/** The track a state is on, or null while the Start screen is unanswered. A
 *  server from before the tracks sends no field at all: that wizard was the
 *  local one. */
export function trackOf(state: OnboardingState | null | undefined): Track | null {
  if (!state) return null;
  if (state.track === undefined) return "local";
  return state.track;
}

/** The stages `track` counts; none while there is no track. */
export function stageIdsFor(track: Track | null): readonly StageId[] {
  return track ? TRACK_STAGES[track] : [];
}

/** Stages that are wizard steps but NOT setup work (header: OPTIONAL
 *  STAGES). They keep their status, and leave the meter and the "first
 *  thing still to do" alone. Legacy only: `claude` is in no track. */
export const OPTIONAL_STAGES: readonly StageId[] = ["claude"];

export function isOptionalStage(id: string): boolean {
  return (OPTIONAL_STAGES as readonly string[]).includes(id);
}

let snapshot: OnboardingState | null = null;
const listeners = new Set<() => void>();
let inflight: Promise<void> | null = null;

function emit() {
  for (const l of listeners) l();
}

function set(next: OnboardingState | null) {
  if (next === snapshot) return;
  snapshot = next;
  emit();
}

// EVERY REPLY IS THE WHOLE STATE, AND REPLIES DO NOT ARRIVE IN ORDER. Two
// stage POSTs in one tick, or the sidebar's mount-time GET racing the last
// write the wizard made on its way out — whichever lands LAST would win, and a
// stale one would put a stage back to what it was. So a reply is MERGED, not
// adopted:
//   * flags (completed/dismissed/opened) only ever gain a value — a stamp the
//     server has made cannot be un-made by an older reply;
//   * each stage keeps whichever record is NEWER by `updated_at`. An optimistic
//     local write stamps `now`; the server's own stamp for that write is later
//     still, so the reply replaces it, while a reply from BEFORE the write
//     (older stamp, or no stage at all) leaves the local record standing.
//     A server observation carries the stored record's stamp (or null), which
//     is exactly "not newer than anything the wizard has written since".
function merge(reply: OnboardingState): void {
  const cur = snapshot;
  if (!cur) return set(reply);
  const stages: Stages = { ...(reply.stages ?? {}) };
  for (const [id, mine] of Object.entries(cur.stages ?? {})) {
    const theirs = stages[id];
    if (!theirs || (mine.updated_at ?? -1) > (theirs.updated_at ?? -1)) stages[id] = mine;
  }
  set({
    ...reply,
    completed_at: reply.completed_at ?? cur.completed_at,
    dismissed_at: reply.dismissed_at ?? cur.dismissed_at,
    opened_at: reply.opened_at ?? cur.opened_at,
    // The track is not a stamp (it can be picked again), so the newer WRITE
    // wins, not the later reply: while a pick made here is still on the wire
    // (`trackStale`), any other reply carries the old track and is ignored.
    // And a track, once set, is never blanked: no reply the server can send
    // un-answers the Start screen.
    track: reply.track != null && trackStale === 0 ? reply.track : (cur.track ?? reply.track),
    // Like the flags: a subscription only ever gains a value.
    newsletter: reply.newsletter?.subscribed_at != null ? reply.newsletter : (cur.newsletter ?? reply.newsletter),
    stages,
  });
}

/** Track picks still on the wire. While one is, every other reply (a stage
 *  write that left earlier, the mount-time GET) carries the OLD track. */
let trackStale = 0;

/** The Start screen's answer: stored at once (the meter follows the pick,
 *  not a round trip), then confirmed by the server's reply. */
export function chooseTrack(track: Track): Promise<void> {
  if (snapshot) set({ ...snapshot, track });
  trackStale += 1;
  return setOnboardingTrack(track).then(
    (s) => {
      trackStale -= 1;
      merge(s);
    },
    (e) => {
      trackStale -= 1;
      throw e;
    },
  );
}

/** Adopt a snapshot some other call brought back (the wizard's `opened`
 *  write, complete, dismiss). Merged, like every reply (see `merge`). */
export function setProgress(next: OnboardingState): void {
  merge(next);
}

/** Seed from the boot config, once — a first paint that does not wait. */
export function seedProgress(config: Config): void {
  if (snapshot === null && config.onboarding) set(config.onboarding);
}

/** Re-read the server. A failed fetch keeps what we have. */
export function refreshProgress(): Promise<void> {
  if (inflight) return inflight;
  inflight = getOnboarding()
    .then((s) => merge(s))
    .catch(() => undefined)
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

export function getProgress(): OnboardingState | null {
  return snapshot;
}

// WHEN THE STORE RE-READS. The server overrules stored statuses with what it
// can observe (a grant, a folder under local/, a cached model), but only on a
// read — and a store that read once at mount would show a download finished
// an hour ago as still pending. So, while anyone is subscribed: on every
// return to the tab (the DownloadManager's own pattern), and whenever the
// Activity dock sees a job reach a terminal state (`noteProgressMayHaveMoved`,
// called from ActivityDock). No timer of its own: the dock's poll already runs at
// the right cadence, and finishing a job is the moment a stage can change.
const onVisible = () => {
  if (document.visibilityState === "visible") void refreshProgress();
};

export function subscribeProgress(cb: () => void): () => void {
  listeners.add(cb);
  if (listeners.size === 1) {
    void refreshProgress();
    document.addEventListener("visibilitychange", onVisible);
  }
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) document.removeEventListener("visibilitychange", onVisible);
  };
}

/** Something that could move a stage just happened elsewhere in the shell (a
 *  download finished, a task ended). Re-read if anyone is looking; a store
 *  with no subscriber re-reads at its next mount anyway. */
export function noteProgressMayHaveMoved(): void {
  if (listeners.size > 0) void refreshProgress();
}

export function useOnboardingState(): OnboardingState | null {
  return useSyncExternalStore(subscribeProgress, getProgress, getProgress);
}

// What each stage last wrote — so a step reporting the same status on every
// poll (Models, every few seconds) writes once, not on every tick. Keyed by
// stage; the meta is not compared (a note may change without a status change,
// and re-sending it is harmless but is not what this dedupes).
const lastWritten = new Map<string, StageStatus>();

/** A step reports its status. Fire-and-forget; the server's reply is the new
 *  snapshot. `force` re-sends even when the status has not changed (a step
 *  with a NEW note to leave). */
export function reportStage(
  stage: StageId,
  status: StageStatus,
  meta?: Record<string, unknown>,
  force = false,
): void {
  if (!force && lastWritten.get(stage) === status && snapshot?.stages?.[stage]?.status === status) return;
  lastWritten.set(stage, status);
  // Optimistic: the meter should move as the step does, not a round trip later.
  if (snapshot) {
    const prev = snapshot.stages?.[stage];
    set({
      ...snapshot,
      stages: {
        ...(snapshot.stages ?? {}),
        [stage]: { status, meta: { ...(prev?.meta ?? {}), ...(meta ?? {}) }, updated_at: Date.now() / 1000 },
      },
    });
  }
  setOnboardingStage(stage, status, meta).then(
    (s) => merge(s),
    () => undefined,
  );
}

export function stageStatus(stages: Stages | undefined, id: string): StageStatus {
  return stages?.[id]?.status ?? "pending";
}

const WEIGHT: Record<StageStatus, number> = { pending: 0, partial: 0.5, complete: 1, "n/a": 0 };

/** The meter. `counted` is the denominator (stages that are not `n/a` and
 *  not optional);
 *  `percent` is rounded 0..100, and 100 only when every counted stage is
 *  complete. `ids` is the stages counted — a track's (`stageIdsFor`). */
export function progressPercent(
  stages: Stages | undefined,
  ids: readonly string[],
): { percent: number; counted: number; complete: number; partial: number } {
  let counted = 0;
  let sum = 0;
  let complete = 0;
  let partial = 0;
  for (const id of ids) {
    if (isOptionalStage(id)) continue;
    const s = stageStatus(stages, id);
    if (s === "n/a") continue;
    counted += 1;
    sum += WEIGHT[s];
    if (s === "complete") complete += 1;
    if (s === "partial") partial += 1;
  }
  if (counted === 0) return { percent: 0, counted, complete, partial };
  const raw = (sum / counted) * 100;
  // Never round up to 100 over a stage that is only half done.
  const percent = complete === counted ? 100 : Math.min(99, Math.round(raw));
  return { percent, counted, complete, partial };
}

/** The first stage that still needs doing (not complete, not `n/a`, not
 *  optional), in the track's wizard order — where a click on the meter
 *  should land. Null when nothing is left, and with no track (the Start
 *  screen is then the first thing to do; `onboardingUrl` opens there). */
export function firstOpenStage(stages: Stages | undefined, track: Track | null): StageId | null {
  for (const id of stageIdsFor(track)) {
    if (isOptionalStage(id)) continue;
    const s = stageStatus(stages, id);
    if (s !== "complete" && s !== "n/a") return id;
  }
  return null;
}

/** The wizard's URL, open on the first step still to do — what the sidebar
 *  meter, Help › Setup wizard and the boot auto-show all land on. This
 *  REPLACED the stored "last open step" resume point: where the user last
 *  happened to be is a worse answer than what is left to do, and the stages
 *  already know that. Nothing left (or nothing known) opens at the top. */
export function onboardingUrl(state: OnboardingState | null | undefined): string {
  const open = firstOpenStage(state?.stages, trackOf(state));
  return open && open !== "about" ? `${ONBOARDING_PATH}?step=${encodeURIComponent(open)}` : ONBOARDING_PATH;
}

/** The meter over the stages this state's track counts. */
export function trackPercent(state: OnboardingState | null | undefined) {
  return progressPercent(state?.stages, stageIdsFor(trackOf(state)));
}

/** Whether the sidebar shows the meter at all. Not before anything has been
 *  written (an install upgrading into this build was seeded `completed` with
 *  no stages — it must not wake to "Setup 0%"), and not once it reads 100
 *  (the wizard stays one click away under Help › Setup wizard). */
export function meterVisible(state: OnboardingState | null): boolean {
  if (!state?.stages) return false;
  // `updated_at` is stamped by a WIZARD write only; the server's own
  // observations leave it null (shell/onboarding.py `_observe`).
  const written = Object.values(state.stages).some((s) => s.updated_at != null);
  if (!written) return false;
  // No track = the Start screen was never answered: there is no list of
  // steps to be part-way through yet.
  if (!trackOf(state)) return false;
  return trackPercent(state).percent < 100;
}
