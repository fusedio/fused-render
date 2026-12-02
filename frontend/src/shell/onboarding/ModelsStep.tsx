// Models, local track — and a head start on downloading them.
//
// The step exists because of a timing problem, not a capability one: a model
// this machine does not have is fetched on FIRST USE — the route answers
// `model_loading` and starts the download rather than refusing (ai_runtime.py
// `api_ai_download`/`_resolve_capability`) — so nothing here is required for
// anything to work. What it buys is that the multi-GB wait happens while the
// user is reading the next step and building their first app, instead of the
// first time they ask an app for a sentence.
//
// So: NOTHING BLOCKS. Download is fire-and-forget (`supervisor.load(...,
// weights_only=True)` returns the instant its thread is up), the screen turns
// into one overall bar with Continue as its primary, and leaving the wizard
// leaves the fetch running — it is a server-owned job, reported in the
// download manager like every other one. Skipping costs the user nothing but
// the wait, later, and the link says so ("Later, on first use") rather
// than implying a penalty.
//
// What it offers is ONE model per capability and WHETHER EACH ONE FITS: the
// `fit` verdict already on every catalog row (fit.py — measured footprint,
// curator's envelope, or the download's own bytes, in that order), drawn with
// `fitNote`'s own words so this step and the Playground's badge cannot come
// to different conclusions about the same machine. Comfortable ones start
// checked; a tight or too-big one is shown, unchecked, with the reason as its
// caption — the selection rule lives in `modelPicks.ts`. Each row is named by
// what the model DOES, with its size at the right edge.
import { useEffect, useMemo, useRef, useState } from "react";

import { fitNote } from "@apps/ai_models/shared/fitNote";
import { modelSizeLabel } from "@apps/ai_models/shared/modelSize";
import { downloadAiModel, getAiCatalog } from "@platform/lib/api";
import { fetchJobs, isRunning, isTerminal, jobFraction, pollInterval, type Job } from "@platform/lib/jobs";
import { isMac } from "@platform/lib/platform";

import { comfortableIds, modelPicks, type ModelPick } from "./modelPicks";
import {
  Actions,
  Checkbox,
  ContinueButton,
  KEYS,
  PrimaryButton,
  ProgressBar,
  Row,
  Rows,
  RowSkeleton,
  useLoadedFade,
  Spinner,
  StepFrame,
  TextLink,
  Tick,
  useWizard,
} from "./frame";
import { reportStage } from "./progress";

/** `null` while the catalog is still answering — the wizard reads that as
 *  "unknown", not "none", and keeps the step in the list meanwhile. */
export type ModelPicks = ModelPick[] | null;

// What this step knows, kept at MODULE level for the reason `state.ts` keeps
// the resume step there: the wizard mounts a step body per navigation, and
// every step is a link in both directions — so Start, Next, Back would come
// back to a step that had forgotten it had started anything. The selection
// would be re-seeded from the fit verdicts (re-checking boxes the user
// cleared), the jobs poll would not be running, and the button would offer
// the whole ~9 GB again. A second Download is harmless server-side (a fetch
// already in flight is JOINED, supervisor.load) but the step's one promise —
// that progress is visible HERE, since the wizard route renders without the
// download manager — would not survive a single Back.
//
// `started` is WHEN each model was asked for, not a flag — see `jobFor`: a
// job row outlives its work (D663 keeps a finished or failed one until it is
// dismissed), so "is this row mine" is a question about time, and a bare
// boolean cannot answer it. It is never the row's state either; that is read
// off the job, so a download that finishes or fails while the step is open
// turns into a tick or a sentence on its own.
let memory: {
  checked: Set<string> | null;
  /** model id -> `Date.now()` when its Download was sent. */
  started: Map<string, number>;
  errors: Record<string, string>;
} = { checked: null, started: new Map(), errors: {} };

/** Forget what the Models step started — called when the wizard completes,
 *  so a reopened wizard in the same page load offers a fresh selection
 *  rather than rows still claiming to be downloading. */
export function forgetModelsStep(): void {
  memory = { checked: null, started: new Map(), errors: {} };
}

// There is deliberately NO slack in the `finished_at` vs `askedAt`
// comparison in `jobFor`. `askedAt` is stamped BEFORE the POST goes out and
// both clocks are this machine's clock (`time.time()` against `Date.now()`,
// float seconds against ms — the same epoch, no rounding to a second), so a
// job this visit caused always finishes strictly after the ask. A tolerance
// only bought the opposite error: for its width, a row that had JUST failed
// still counted as this visit's, so a retry kept the old sentence, kept its
// checkbox and left Download enabled over exactly the gap `STARTING_GRACE_MS`
// exists to cover.

/** How long a sent Download reads as busy before its job row has appeared —
 *  the gap between the POST returning and the next poll seeing the row. A
 *  bound, not a timeout: nothing is cancelled when it lapses, the row simply
 *  becomes one the user can Download again. */
const STARTING_GRACE_MS = 30_000;

/** Placeholder rows while the catalog answers. The real count is per machine
 *  (one per capability it can run); four is an Apple Silicon Mac's (chat,
 *  images, speech to text, search), and the wizard has usually fetched the
 *  answer long before this step mounts. */
const SKELETON_ROWS = 4;

/** The job that is telling the truth about `id` right now, or none.
 *
 *  Two rules, and the second one is the whole reason this function exists.
 *  A job still in flight is shown whoever started it: an app or another page
 *  pulling the same repo IS this model downloading, and `supervisor.load`
 *  joins rather than races, so reporting it is accurate and hiding it would
 *  leave the row looking idle while bytes move.
 *
 *  A TERMINAL job is shown only when it belongs to this visit — the step
 *  asked for the model, and the row finished after it asked. Without that,
 *  every catalog row was matched against the whole server job list: a `done`
 *  row from last week (kept until dismissed, D663) drew a tick on a model the
 *  user had not chosen and took its checkbox away, and an old failure drew a
 *  sentence about something that happened days ago.
 *
 *  "After it asked" is exact, with no tolerance — see the note above the
 *  constants: a retry re-stamps the ask, so the row it is retrying stops
 *  counting the instant Download is pressed, which is what lets `awaiting` take
 *  over from a failure the user has just acted on. */
function jobFor(
  id: string,
  jobs: Map<string, Job>,
  started: Map<string, number>,
): Job | undefined {
  const job = jobs.get(id);
  if (!job) return undefined;
  if (!isTerminal(job)) return job;
  const askedAt = started.get(id);
  if (askedAt === undefined) return undefined;
  if (job.finished_at == null) return undefined;
  return job.finished_at * 1000 >= askedAt ? job : undefined;
}

/** The catalog, once, as picks. Lives at the WIZARD level because the step
 *  list itself depends on the answer: a
 *  machine no engine serves has no Models step at all, and a hook per step
 *  would fetch twice to tell the same thing to two places. */
export function useModelPicks(): ModelPicks {
  const [picks, setPicks] = useState<ModelPicks>(null);
  useEffect(() => {
    let alive = true;
    getAiCatalog().then(
      ({ capabilities }) => {
        if (alive) setPicks(modelPicks(capabilities));
      },
      // A catalog that cannot be read is an empty offer, not an error face:
      // the step drops out and the user loses nothing they needed.
      () => {
        if (alive) setPicks([]);
      },
    );
    return () => {
      alive = false;
    };
  }, []);
  return picks;
}

/** Jobs, polled for as long as this step is on screen, at `pollInterval`'s
 *  own cadence (fast while anything runs, slow when nothing does). The wizard
 *  has no status bar and no download manager on screen (App.tsx renders this
 *  route alone), so progress has to be drawn in the step or it is invisible
 *  until the user leaves — including progress that was already running when
 *  the step opened, which is what a return to it after a Next looks like.
 *
 *  `refresh` is the out-of-band tick a click needs: the cadence is right for
 *  watching, and wrong for the moment a Download has just been sent, when the
 *  next scheduled poll may be `POLL_IDLE_MS` away. It drops the pending timer
 *  and asks now, and a reply that lands after an unmount is discarded — the
 *  epoch, not the `alive` flag of a closure a caller could be holding. */
function useJobs(): { jobs: Job[]; refresh: () => void } {
  const [jobs, setJobs] = useState<Job[]>([]);
  const lastRunning = useRef(Date.now());
  const refresh = useRef(() => {});
  useEffect(() => {
    let epoch = 0;
    let alive = true;
    let timer: number | undefined;
    const tick = () => {
      const mine = ++epoch;
      fetchJobs().then(
        ({ jobs: next }) => {
          if (!alive || mine !== epoch) return;
          setJobs(next);
          if (next.some(isRunning)) lastRunning.current = Date.now();
          timer = window.setTimeout(tick, pollInterval(next, Date.now() - lastRunning.current));
        },
        () => {
          if (alive && mine === epoch) timer = window.setTimeout(tick, 4000);
        },
      );
    };
    refresh.current = () => {
      if (!alive) return;
      if (timer !== undefined) window.clearTimeout(timer);
      tick();
    };
    tick();
    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, []);
  return { jobs, refresh: () => refresh.current() };
}

export function ModelsStep({ picks }: { picks: ModelPicks }) {
  const wizard = useWizard();
  // Each of the three is React state for THIS mount and module memory across
  // mounts — the setters below write both, so a remount seeds from what the
  // last one left rather than from scratch.
  const [checked, setCheckedState] = useState<Set<string> | null>(memory.checked);
  const [started, setStartedState] = useState<Map<string, number>>(memory.started);
  const [errors, setErrorsState] = useState<Record<string, string>>(memory.errors);
  const setChecked = (next: Set<string>) => {
    memory.checked = next;
    setCheckedState(next);
  };
  const setStarted = (next: Map<string, number>) => {
    memory.started = next;
    setStartedState(next);
  };
  const setErrors = (next: Record<string, string>) => {
    memory.errors = next;
    setErrorsState(next);
  };

  // The preselection is seeded ONCE, from the first picks that arrive: neither
  // a later render nor a return to this step may re-check a box the user has
  // cleared, which is why `null` (never seeded) and an empty set (seeded, then
  // emptied) are different states here.
  useEffect(() => {
    if (picks && checked === null) setChecked(new Set(comfortableIds(picks)));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `setChecked` is a per-render closure
  }, [picks, checked]);

  const { jobs, refresh } = useJobs();
  // The rows fade in over their placeholders, when there were any.
  const loadedFade = useLoadedFade(picks === null);
  // Deliberately NOT `activeJobByModel`: that map drops a terminal row (the
  // stale-busy fix for pages that gate on mere presence), and this step reads
  // the STATE — a `done` row is how a finished download turns into a tick, an
  // `error` row is the only place the failure's sentence exists. Same key
  // (`job.title` is the repo id, `supervisor.load`'s own `title=model`) and
  // the same server-owned filter. Which of those rows this step may believe
  // is `jobFor`'s question, not this map's.
  const jobByModel = useMemo(
    () => new Map(jobs.filter((j) => j.owner === "server").map((j) => [j.title, j])),
    [jobs],
  );

  const selection = checked ?? new Set<string>();

  // Every row's state, read off its job rather than off what was clicked — so
  // a download that finishes turns into a tick, one that fails gives its
  // checkbox back with the reason beside it, and neither needs the step to
  // still be mounted at the moment it happened. `pending` is what Download would
  // act on: selected, not here already, and nothing in flight for it.
  const rows = (picks ?? []).map((pick) => {
    const job = jobFor(pick.model.id, jobByModel, started);
    const here = pick.model.downloaded || job?.state === "done";
    // A Download that has been SENT is busy before its job row exists: the
    // POST returns as soon as the worker thread is up, and the row only
    // appears on the next poll. Without this the button stayed enabled and
    // the checkbox stayed put for that gap — long enough to send the same
    // downloads twice. Bounded, so a request that somehow never produces a
    // row does not leave the model unfetchable: after the grace it reads as
    // pending again and Download can be pressed.
    const askedAt = started.get(pick.model.id);
    const awaiting =
      askedAt !== undefined && job === undefined && !here && Date.now() - askedAt < STARTING_GRACE_MS;
    const busy = awaiting || (job !== undefined && !isTerminal(job));
    return {
      pick,
      job,
      busy,
      here,
      pending: selection.has(pick.model.id) && !busy && !here,
    };
  });
  const pending = rows.filter((r) => r.pending);
  const busyCount = rows.filter((r) => r.busy).length;
  // THE STAGE (progress.ts): ANY offered model here = complete (one local
  // model is a working machine; the rest are a choice, not a chore); none here
  // but a download in flight = partial; nothing = pending. Nothing until the
  // catalog has answered (an empty catalog is the wizard's `n/a`, not ours).
  // Keyed on the counts, so the jobs poll does not re-send the same verdict.
  const hereCount = rows.filter((r) => r.here).length;
  const rowCount = rows.length;
  useEffect(() => {
    if (picks === null || rowCount === 0) return;
    const status = hereCount > 0 ? "complete" : busyCount > 0 ? "partial" : "pending";
    reportStage("models", status, {
      offered: rows.map((r) => r.pick.model.id),
      here: rows.filter((r) => r.here).map((r) => r.pick.model.id),
      downloading: rows.filter((r) => r.busy).map((r) => r.pick.model.id),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `rows` is a per-render array; the counts are its signal
  }, [picks, rowCount, hereCount, busyCount]);

  // The row reports the value it is turning to; the set is written from that.
  const setRow = (id: string, on: boolean) => {
    const next = new Set(checked ?? []);
    if (on) next.add(id);
    else next.delete(id);
    setChecked(next);
  };

  const start = () => {
    const wanted = pending.map((r) => r.pick);
    if (wanted.length === 0) return;
    // The timestamp is what makes a job row believable afterwards (`jobFor`):
    // a retry rewrites it, so the failed row it replaces stops counting.
    const asked = new Map(started);
    const now = Date.now();
    for (const p of wanted) asked.set(p.model.id, now);
    setStarted(asked);
    // A retry drops the previous sentence for the rows it retries: an old 409
    // printed beside a fresh progress bar reads as a failure that just
    // happened.
    const cleared = { ...errors };
    for (const p of wanted) delete cleared[p.model.id];
    setErrors(cleared);
    // One request per model, each caught on its own: a 409 on one ("needs
    // Apple Silicon", a partly-fetched cache another page is already pulling)
    // must not take the others down with it. Each call starts its own worker
    // thread server-side and returns immediately, and a model already being
    // fetched JOINS that fetch rather than racing it (supervisor.load).
    for (const p of wanted) {
      // `refresh` on the way OUT of each request, not once at the end: the
      // reply is the first moment the row it opened can be read back, and the
      // scheduled poll may be a whole idle interval away.
      downloadAiModel(p.model.id, p.capability).then(refresh).catch((e: unknown) => {
        // Through `memory` rather than the wrappers above: this lands after an
        // await, so the closure's `errors`/`started` are a snapshot from
        // before the other requests in this same batch reported.
        const message = e instanceof Error ? e.message : String(e);
        memory.errors = { ...memory.errors, [p.model.id]: message };
        setErrorsState(memory.errors);
        // The ask is withdrawn as well as reported: no job was opened, so the
        // row goes back to being one the user can check and Download again.
        const remaining = new Map(memory.started);
        remaining.delete(p.model.id);
        memory.started = remaining;
        setStartedState(remaining);
      });
    }
  };

  // THE DOWNLOADING FACE: everything selected has been sent and something is
  // still moving. Its count and bar cover the rows in flight AND the ones this
  // visit asked for that have since landed (at 100%), so the bar only ever
  // moves forward as downloads finish, instead of jumping back when a fast
  // one drops out of the "busy" set.
  const downloading = busyCount > 0 && pending.length === 0;
  const tracked = rows.filter((r) => r.busy || (r.here && started.has(r.pick.model.id)));
  // Weighted by size where the catalog publishes one (a 4 GB model at 50% is
  // more of the wait than a 0.2 GB one at 50%); a model without a size counts
  // as one unit so it is not dropped from the figure.
  let weight = 0;
  let moved = 0;
  for (const r of tracked) {
    const w = r.pick.model.size_gb ?? 1;
    const f = r.here ? 1 : r.job ? (jobFraction(r.job) ?? 0) : 0;
    weight += w;
    moved += w * f;
  }
  const overall = weight > 0 ? (moved / weight) * 100 : 0;
  const plural = (n: number) => `${n} model${n === 1 ? "" : "s"}`;

  if (downloading) {
    return (
      <StepFrame title={`Downloading ${plural(tracked.length)}`} video="play">
        <ProgressBar value={overall} label="Model downloads" />
        <p className="m-0 text-[var(--ob-muted)]">Keeps going while you continue</p>
        <Actions>
          <ContinueButton />
        </Actions>
      </StepFrame>
    );
  }

  // Once something is here and nothing new is selected, the step's work is
  // done: Continue holds the lime, not a dead "Download 0".
  const finished = pending.length === 0 && hereCount > 0;

  return (
    <StepFrame
      // What it is FOR and why here, before the sizes ask for anything: these
      // serve the apps the user builds, at no cost, with nothing leaving the
      // machine (owner, 2026-12-02: the old "AI models on this Mac" said
      // neither).
      title="Local AI for your apps"
      lead="Free, private, works offline."
      video="play"
      // Enter presses the screen's primary: Download while there is something
      // to download, Continue once the work is done, and nothing while
      // Download is disabled (the catalog still answering, every box cleared).
      onEnter={finished ? undefined : pending.length > 0 ? start : null}
      keys={
        finished
          ? undefined
          : pending.length > 0
            ? [
                { key: "⏎", label: "download" },
                KEYS.go[1],
              ]
            : [KEYS.go[1]]
      }
    >
      {picks === null ? (
        // The catalog still answering: rows of the real rows' height (a
        // checkbox lead, a name and the model's line under it), so the list
        // and the Actions row under it do not move when it lands. The second
        // line in the real line's mono face, which sets its height.
        <Rows>
          {Array.from({ length: SKELETON_ROWS }, (_, i) => (
            <RowSkeleton key={i} sub={<span className="font-mono text-[12px]">{" "}</span>} lead={<Checkbox on={false} />} />
          ))}
        </Rows>
      ) : (
        <Rows role="group" label="Models" scroll className={loadedFade}>
          {rows.map((r) => (
            <ModelRow
              key={r.pick.model.id}
              pick={r.pick}
              checked={selection.has(r.pick.model.id)}
              busy={r.busy}
              here={r.here}
              job={r.job}
              error={errors[r.pick.model.id]}
              onToggle={(on) => setRow(r.pick.model.id, on)}
            />
          ))}
        </Rows>
      )}
      <Actions>
        {finished ? (
          <ContinueButton />
        ) : (
          <>
            {/* One word: each row already carries its own size, and a count
                ("Download 1") read as noise (owner, 2026-12-02). */}
            <PrimaryButton onClick={start} disabled={pending.length === 0}>
              Download
            </PrimaryButton>
            <TextLink onClick={wizard.next}>Later, on first use</TextLink>
          </>
        )}
      </Actions>
    </StepFrame>
  );
}

function ModelRow({
  pick,
  checked,
  busy,
  here,
  job,
  error,
  onToggle,
}: {
  pick: ModelPick;
  checked: boolean;
  /** A job of this model's is in flight — a ring, not a checkbox. */
  busy: boolean;
  /** It is on this disk: the catalog said so, or this visit's download said
      `done`. A tick either way. */
  here: boolean;
  job: Job | undefined;
  error: string | undefined;
  onToggle: (on: boolean) => void;
}) {
  const { model } = pick;
  // `modelSizeLabel`, not a local formatting of `size_gb`: it is the same
  // never-understate reading /ai-models prints (a live download's own total
  // may raise the catalog's constant, a `phase` total may not lower it), and
  // the same em-dash for a model that publishes no size.
  const size = modelSizeLabel(model.size_gb, job);
  // A row shows its failure whether the REQUEST failed (no job was ever
  // opened) or the JOB did — and only for a job this visit is entitled to
  // read, which is `jobFor`'s filter upstream, not a state check here. Its
  // own wrapping line under the row: a row's caption truncates, and a
  // failure cut mid-sentence says nothing.
  const failure = error || (job?.state === "error" ? job.message || "The download failed." : null);
  // The fit verdict speaks only when it is a reason: a comfortable model
  // starts checked and needs no caption, a tight or too-big one starts
  // unchecked and the row says why (`fitNote`'s words, the Playground's own).
  const fit = !here && model.fit && model.fit.verdict !== "easy" ? fitNote(model.fit) : null;
  const selectable = !busy && !here;
  // The NAME is what the model DOES ("Chat and writing", modelPicks'
  // capability label). WHICH model it is sits under it, small: the download
  // is several GB of something, and naming it is what makes that accountable
  // (owner, 2026-12-02, reversing 2026-09-04's tooltip-only). The full
  // catalog label stays the tooltip.
  const which = model.nickname || model.label;
  return (
    <div title={model.label}>
      <Row
        role={selectable ? "checkbox" : undefined}
        selected={selectable && checked}
        onClick={selectable ? () => onToggle(!checked) : undefined}
        lead={here ? <Tick label="Downloaded" /> : busy ? <Spinner size="sm" label="Downloading" /> : <Checkbox on={checked} />}
        name={pick.capabilityLabel}
        sub={
          <>
            <span className="font-mono text-[12px]">{which}</span>
            {fit && <> · {fit.text}</>}
          </>
        }
        // The size is the number this step is ASKING FOR — disk space and a
        // wait — so it gets the right edge. Tabular figures so a column of
        // them lines up.
        end={
          here ? (
            <span className="shrink-0 text-[13px] text-[var(--ob-ok,#5fd38d)]">On this {isMac ? "Mac" : "machine"}</span>
          ) : (
            <span className="shrink-0 text-[13px] tabular-nums">{size}</span>
          )
        }
      />
      {failure && (
        <p className="m-0 px-3.5 pb-1 text-[13px] text-[var(--destructive)]" role="alert">
          {failure}
        </p>
      )}
    </div>
  );
}
