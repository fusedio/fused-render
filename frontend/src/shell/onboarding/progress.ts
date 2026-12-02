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
//   agent    default agent not      runs, but outdated/signed    the default agent is
//            installed / unknown    out/unknown                  installed, new enough,
//                                                                signed in
//   about    the question not yet   —                            the question left
//            left forward                                        forward (Continue);
//                                                                the note names the track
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
//   indexes  S3 indexes not picked  —                            a selection saved
//            (n/a: signed out, none                              (`remote_index_selected`)
//            indexed for the account)
//   canvas   no canvas cloned       —                            a canvas clone on disk
//
// TRACKS. The wizard's third screen asks "Do you already use Fused
// Workbench?" (stage `about`), after the steps every user has (`agent`,
// `fda`),
// and the answer (`track`, stored server-side) picks which of these stages
// exist for this user: TRACK_STAGES. Everything that reads "how far has
// setup got" — the meter and the first step still to do — counts the
// track's stages only, so a Workbench user is never held at 60% over model
// downloads they were not asked for. Until the question is answered
// (`startConfirmed`) the meter is not shown and every link opens the wizard
// on Agent, Disk Access or the question, whichever is first still to do
// (`openStage`).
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
  postJson,
  setOnboardingStage,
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
export const STAGE_IDS = ["about", "agent", "claude", "git", "chrome", "fda", "models", "app", "signin", "indexes", "canvas"] as const;
export type StageId = (typeof STAGE_IDS)[number];

export type Track = OnboardingTrack;

/** Each track's stages, in wizard order (server TRACK_STAGES — the reasons
 *  for what Workbench leaves out are there). `agent` first: it is the one
 *  step every user has, so a newcomer starts on something concrete. Then
 *  `fda` (owner, 2026-12-02: Disk Access is asked of every user, before the
 *  question), `about`, the question, and the track's own steps. */
export const TRACK_STAGES: Record<Track, readonly StageId[]> = {
  local: ["agent", "fda", "about", "git", "chrome", "models", "app"],
  workbench: ["agent", "fda", "about", "signin", "indexes", "canvas"],
};

/** The steps before the question, in order: all a user can reach until it
 *  is answered (nav.ts `openingStep`, OnboardingWizard `goTo`). */
export const BEFORE_QUESTION: readonly StageId[] = ["agent", "fda"];

/** The track a state is on, or null while no answer has been picked. A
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

// THE WIRE, behind one seam so the store's ordering rules (`merge`, the track
// queue) are tested without a network (progress.test.ts).
interface Transport {
  read: () => Promise<OnboardingState>;
  writeTrack: (track: Track, signal: AbortSignal) => Promise<OnboardingState>;
  writeStage: (stage: StageId, status: StageStatus, meta?: Record<string, unknown>) => Promise<OnboardingState>;
}
const WIRE: Transport = {
  read: getOnboarding,
  writeTrack: (track, signal) => postJson<OnboardingState>("/api/onboarding/track", { track }, { signal }),
  writeStage: setOnboardingStage,
};
let transport: Transport = WIRE;

/** How long one track write may hold the queue (`chooseTrack`). */
const TRACK_TIMEOUT_MS = 5000;
let trackTimeoutMs = TRACK_TIMEOUT_MS;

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
//     is exactly "not newer than anything the wizard has written since";
//   * the track is not a stamp (it can be picked again), so the newer WRITE
//     wins, not the later reply. A reply is only believed about the track when
//     no pick was made after its request left (`token`, from `trackToken()` at
//     send): a GET or stage write sent before a pick may be answered after
//     that pick's own reply, and would put the old answer back. A reply whose
//     sender kept no token (`NO_TOKEN`) only fills a track the store lacks.
function merge(reply: OnboardingState, token: number): void {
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
    // See above. And a track, once set, is never blanked: no reply the
    // server can send un-picks the question.
    track: reply.track != null && token !== NO_TOKEN && token === trackEpoch && trackStale === 0 ? reply.track : (cur.track ?? reply.track),
    // Like the flags: a subscription only ever gains a value.
    newsletter: reply.newsletter?.subscribed_at != null ? reply.newsletter : (cur.newsletter ?? reply.newsletter),
    stages,
  });
}

/** Track picks still on the wire. While one is, every other reply (a stage
 *  write that left earlier, the mount-time GET) may carry the OLD track. */
let trackStale = 0;
/** Bumped by every pick: the generation a reply's `token` is checked against. */
let trackEpoch = 0;
/** A token no reply can match: "this request left while a pick was on the
 *  wire, or nobody noted when it left". */
const NO_TOKEN = -1;
/** Picks go out ONE AT A TIME, in the order made: two quick clicks (or a
 *  click then Continue) are two POSTs, which the server's threadpool could
 *  store in either order — the last one stored must be the last made. Each
 *  write holds the queue for `trackTimeoutMs` at most: a request that never
 *  answers is given up (aborted, its late reply ignored) so the next pick
 *  still goes out, and the newer pick stays in the store meanwhile. */
let trackChain: Promise<unknown> = Promise.resolve();

/** `p`, or a rejection once `signal` aborts — whichever is first. The
 *  deadline does not trust the sender to honour the signal. */
function withDeadline<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("timed out"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** What a request about to leave notes, to hand back to `merge` with its
 *  reply: whether it may speak for the track (`merge`). */
export function trackToken(): number {
  return trackStale === 0 ? trackEpoch : NO_TOKEN;
}

/** The question's answer: stored at once (the meter and the wizard's
 *  steps follow the pick, not a round trip), then confirmed by the server's
 *  reply. Written on a CLICK of a row and on leaving the question forward, not on
 *  an arrow-key move (OnboardingWizard `onPick`): a click then Escape is
 *  still the user's answer, browsing the cards is not. */
export function chooseTrack(track: Track): Promise<void> {
  if (snapshot) set({ ...snapshot, track });
  trackStale += 1;
  trackEpoch += 1;
  const token = trackEpoch;
  const sent = trackChain.then(() => {
    // The deadline starts when this write leaves, not while it queues.
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error("track write timed out")), trackTimeoutMs);
    return withDeadline(transport.writeTrack(track, ctl.signal), ctl.signal).finally(() => clearTimeout(timer));
  });
  trackChain = sent.catch(() => undefined);
  return sent.then(
    (s) => {
      trackStale -= 1;
      merge(s, token);
    },
    (e) => {
      trackStale -= 1;
      throw e;
    },
  );
}

/** Adopt a snapshot some other call brought back (the wizard's `opened`
 *  write, complete, dismiss, the newsletter). Merged, like every reply (see
 *  `merge`); pass the `trackToken()` noted when the request left, or the
 *  reply will not replace a track the store already holds. */
export function setProgress(next: OnboardingState, token: number = NO_TOKEN): void {
  merge(next, token);
}

/** Seed from the boot config, once — a first paint that does not wait. The
 *  config is fetched once per page load (main.tsx) while the store lives on
 *  through every wizard mount, so a later call must not hand the store back
 *  to that older answer: it is a no-op once there is a snapshot. */
export function seedProgress(config: Config): void {
  if (snapshot === null && config.onboarding) set(config.onboarding);
}

/** Re-read the server. A failed fetch keeps what we have. */
export function refreshProgress(): Promise<void> {
  if (inflight) return inflight;
  const token = trackToken();
  inflight = transport
    .read()
    .then((s) => merge(s, token))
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
  const token = trackToken();
  transport.writeStage(stage, status, meta).then(
    (s) => merge(s, token),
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
 *  should land. Null when nothing is left, and with no track (before the
 *  question is answered `openStage` decides instead). */
export function firstOpenStage(stages: Stages | undefined, track: Track | null): StageId | null {
  for (const id of stageIdsFor(track)) {
    if (isOptionalStage(id)) continue;
    const s = stageStatus(stages, id);
    if (s !== "complete" && s !== "n/a") return id;
  }
  return null;
}

/** Whether the question was LEFT FORWARD on the track now stored. A pick
 *  is stored when a row is clicked, but only Continue says "this one" (and
 *  turns Fused Workbench on for that track, OnboardingWizard
 *  `leaveQuestion`), which reports the `about` stage complete with the track
 *  in its note. A pick changed and then closed is not an answer yet. A note
 *  from before the tracks names none. */
export function startConfirmed(state: OnboardingState | null | undefined): boolean {
  const track = trackOf(state);
  const about = state?.stages?.about;
  if (!track || about?.status !== "complete") return false;
  const chose = about.meta?.track;
  return typeof chose !== "string" || chose === track;
}

/** The first stage still to do, in wizard order, counting the question's
 *  confirmation (`startConfirmed`). Unanswered: the steps before the question
 *  still to do (Agent, then Disk Access unless `n/a`), then the question — except that a pick
 *  already made (a row clicked, not confirmed) reopens on the question
 *  itself, where the user left off. Answered: `firstOpenStage`. Null =
 *  nothing left. */
export function openStage(state: OnboardingState | null | undefined): StageId | null {
  if (!startConfirmed(state)) {
    if (trackOf(state)) return "about";
    const before = BEFORE_QUESTION.find((id) => {
      const s = stageStatus(state?.stages, id);
      return s !== "complete" && s !== "n/a";
    });
    return before ?? "about";
  }
  return firstOpenStage(state?.stages, trackOf(state));
}

/** The wizard's URL, open on the first step still to do — what the sidebar
 *  meter and the boot auto-show land on (a true first run: Agent). This
 *  REPLACED the stored "last open step" resume point: where the user last
 *  happened to be is a worse answer than what is left to do, and the stages
 *  already know that. Nothing left is the bare path: the wizard works that
 *  out itself (nav.ts `openingStep`), the same way it does for Help › Setup
 *  wizard's plain link. */
export function onboardingUrl(state: OnboardingState | null | undefined): string {
  const open = openStage(state);
  return open ? `${ONBOARDING_PATH}?step=${encodeURIComponent(open)}` : ONBOARDING_PATH;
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
  // The question not answered (no track, or a pick never confirmed): there
  // is no list of steps to be part-way through yet, even when the Agent
  // step before it is already done.
  if (!startConfirmed(state)) return false;
  return trackPercent(state).percent < 100;
}

/** TESTS ONLY (progress.test.ts): swap the wire and the track deadline, and
 *  start from an empty store. Called with nothing, puts the real wire back. */
export function resetProgressForTest(wire?: Partial<Transport>, timeoutMs = TRACK_TIMEOUT_MS): void {
  transport = { ...WIRE, ...(wire ?? {}) };
  trackTimeoutMs = timeoutMs;
  snapshot = null;
  inflight = null;
  trackStale = 0;
  trackEpoch = 0;
  trackChain = Promise.resolve();
  lastWritten.clear();
}
