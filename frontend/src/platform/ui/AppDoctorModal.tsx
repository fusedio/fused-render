// App Doctor: the share-readiness checklist for one app folder, grouped into
// sections and, within each section, ordered worst-first (appdoctor-lib.ts's
// `sortByAttention`) so a failing row never has to be scrolled to. Each
// failing row carries its own severity and its own fix action.
//
// It is the app page's "App Doctor" TAB (shell/AppPage.tsx, `AppDoctorPanel`
// below, mounted as `?_tab=doctor`) and a DIALOG in the explorer's entry-page
// topbar (`AppDoctorModal`, apps/explorer/EntryActionsMenu.tsx). Both are the
// same three parts — `useAppDoctorReport`, `AppDoctorChecklist`,
// `AppDoctorFixAllButton` — in a different chassis; and it subsumes the "Migrate to new version" action: the stale
// `fused-api-version` tag is ONE ROW of the checklist rather than a button of
// its own, because it is never the only thing wrong with an app about to be
// shared — a pasted key, a path that only resolves on the author's machine, a
// `__pycache__` swept along and an uncommitted working tree are all invisible
// from the outside and all worth knowing before you send someone a folder.
//
// EVERY ROW IS DETERMINISTIC (fused_render/app_doctor.py, which is the
// authority on what each check means): a row passed, failed, or could not
// run, answered afresh on every GET.
// A FAILING row is not all the same kind of finding, though — `kind: "fact"`
// (a file exists or it does not) is a settled failure with a Fix button;
// `kind: "candidate"` (`secrets`, `device-paths`: a pattern match that only
// LOCATES something to look at, never decides — see app_doctor.py's own
// measurement) reads as "N to review" with a Review button, and never counts
// toward the header dot above warning on its own (appdoctor-lib.ts's
// `effectiveSeverity`). Judging a candidate is the fix session's job, which is
// why its button says Review rather than Fix.
//
// A FAILING row's SEVERITY (critical/warning) is told by the state mark's HUE
// and its SHAPE together — an alert circle for critical, a triangle for
// warning (`StateMark` below) — so colour is never the only carrier, and in
// words by that mark's own `aria-label`. Nothing else in the row changes: no
// fill, no edge, no plate, no tag, so the checklist reads as one surface from
// top to bottom.
//
// That accessible label is deliberately a SEPARATE helper from
// `rowStateDetailText`, which feeds `rowVisibleDetailText` below — the
// visible `.appdoc-detail` line. Folding the two into one string would print
// the severity a second time on screen, inside the detail line ("Critical —
// Failed — <detail>") — see appdoctor-lib.ts's comment on the two functions
// for why they must stay split. The visible line also drops the bare
// "Failed" word a settled fact failure would otherwise carry — the mark's hue
// and shape already say a row failed — and drops
// entirely for a passing row, since every checklist label is already a
// complete statement on its own. `rowVisibleDetailText` only prints
// `rowStateDetailText`'s output when it is a candidate's "N to review"
// count, real information the detail sentence does not otherwise carry.
//
// THE HEADER carries the whole summary in one line (`readinessCount` and
// `readinessSentence`, appdoctor-lib.ts): how many rows want an answer, out
// of how many were asked. That is the only tally in the dialog — a SECTION is
// a muted label sharing the row's left inset and nothing else (no card, no
// disclosure, no count), because a count above rows the reader can see is one
// fact told twice.
//
// A SETTLED row — passed or skipped — is one dim line at body
// weight with 4px less vertical pad, so a run of them reads as a block to
// skip rather than as items to read. The rows that want something keep the
// full box, the label's weight, the detail line, the findings and the action.
// Nothing else about the box differs: one radius, one left inset, one hover
// wash, whatever the state.
//
// Per-row Fix/Review creates ONE task on just that row; the footer's "Fix N
// issues" creates one task covering every currently failing row at once, and
// its note names the candidates in that N, since the task reads those rather
// than rewriting them (`reviewNote`, appdoctor-lib.ts). Both
// share the same one-live-fix-session-per-app rule server-side (409): two
// sessions rewriting one folder is a merge nobody asked for.
//
// THE REPORT IS FETCHED FRESH ON EVERY MOUNT. The dialog is mounted behind
// `{open && …}` and the tab is not `keepMounted`, so opening either again is
// itself a re-run. The tab has no close to reopen, so its footer also offers
// a "Re-run" (the hook's `load`); the dialog does not need one.
//
// Shared by the shell and the explorer, so it spells its own routes rather than
// importing either app's helpers (an app may not import the shell — the same
// reason Preview.tsx spells `/apps/<folder>?_tab=tasks` by hand).
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Check,
  CircleAlert,
  CircleMinus,
  GitPullRequest,
  Info,
  RotateCw,
  TriangleAlert,
  X,
} from "lucide-react";
import {
  getAppDoctor,
  postJson,
  runAppDoctorAll,
  runAppDoctorCheck,
  type AppCheck,
  type AppCheckState,
  type AppDoctorReport,
  type Severity,
} from "@platform/lib/api";
import {
  findingWhere,
  appOverviewUrl,
  gitRowFetchPending,
  groupBySection,
  isClaudeFixable,
  isContribRow,
  rowActionLabel,
  fixButtonLabel,
  readinessCount,
  readinessSentence,
  reviewNote,
  rowStateAccessibleLabel,
  rowVisibleDetailText,
  SECTION_LABEL,
  showsOpenInGitAction,
  showsPullAction,
  sortByAttention,
  splitFindings,
  tasksTabUrl,
} from "./appdoctor-lib";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@platform/shadcn/ui/dialog";
import { Button } from "@platform/shadcn/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@platform/shadcn/ui/alert-dialog";
import {
  SHOWN_PREVIEW_FRAME,
  captureAndSaveAppPreview,
  frameLoaded,
  otherSheetOpen,
  shownElement,
  shownFrameFor,
  type ConfirmReplace,
} from "@platform/lib/app-preview-shot";
import { cn } from "@platform/lib/utils";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { SkeletonLines } from "@platform/ui/Skeleton";
import { appLandingUrl } from "@platform/lib/appLanding";
import { navigate, navigateUrl } from "@platform/lib/router";
import { announceTasksChanged } from "@platform/lib/tasksChanged";

// The Pull button's own mutation result — same minimal shape
// shell/RepoUpdatesDock.tsx's own `MutationResult` keeps local rather than
// exported, since neither surface needs the other's. Pull reuses that same
// `POST /api/git-upstream {action: "update", root}` endpoint (never a new
// one): by the time this row can show Pull at all, `behind > 0` was read
// from `git_upstream`'s own state cache, so that root is already a
// "known repo" the endpoint's own allowlist (`is_known_repo`) accepts.
type PullResult = { ok: boolean; reason?: string; message?: string };

// A FAILING state draws by severity, not just by colour: a critical failure
// is an alert circle, a warning is a triangle (the shape everyone already
// reads as "caution"). `severity` is only meaningful (and only passed) for
// `state === "fail"`; every other state ignores it. The mark's hue comes from
// its `.appdoc-state` wrapper (app-doctor.css), which keys off the row's own
// state/severity classes.
function StateMark({ state, severity }: { state: AppCheckState; severity?: Severity }) {
  const common = { size: 16, "aria-hidden": true } as const;
  if (state === "pass") return <Check {...common} />;
  if (state === "fail")
    return severity === "warning" ? (
      <TriangleAlert {...common} />
    ) : severity === "info" ? (
      <Info {...common} />
    ) : (
      <CircleAlert {...common} />
    );
  return <CircleMinus {...common} />;
}

// The one box every row wears — same radius, same inset, same hover wash,
// which says "this is the row your pointer is on" and never "this row
// failed". Only the vertical pad differs, and only by 4px: a row with
// something to do gets the fuller box, and a settled row is drawn tighter so
// a run of them reads as one quiet block the eye can skip.
const ROW_BOX = "flex items-start gap-2.5 rounded-lg px-3 hover:bg-foreground/[0.04]";

function CheckRow({
  check,
  busy,
  otherTaskLive,
  pulling,
  onFix,
  onPull,
  onDone,
  onOpenGit,
  onPreview,
  previewing,
  appDir,
}: {
  check: AppCheck;
  /** The report's app folder — where a contrib row's "Open app page" goes. */
  appDir: string;
  busy: boolean;
  /** Some OTHER row (or "Fix all") already has a live fix task — the server
   *  allows exactly one at a time, so pressing this row's own button would
   *  just 409. Disabled rather than hidden, with a title saying why. */
  otherTaskLive: boolean;
  /** THIS row's Pull is in flight — `git`-only, never true for another row. */
  pulling: boolean;
  onFix: (check: AppCheck) => void;
  onPull: (check: AppCheck) => void;
  /** Fires after a navigating action — "Open in git" included — the same
   *  idiom `fixRow`/`followLive`/`runFix` already use to dismiss the dialog
   *  once the user has actually landed somewhere else. `undefined` from the
   *  tab, which has nothing to close. */
  onDone?: () => void;
  /** G1: "Open in git" shows the CALLER's own Git view —
   *  the page's Git mode in a workspace tab (SPEC §56 WS-25). Owned by the
   *  caller (Listing.tsx, Preview.tsx, AppPage.tsx) because only it knows how
   *  its page gets there; this component has no Git view of its own.
   *  `undefined` where the surface has none to show (a snapshot or panel
   *  pane), in which case the row navigates to the repo root's Git mode so the
   *  action still does something rather than silently no-op. */
  onOpenGit?: () => void;
  /** The `preview` row's "Set preview" / "Edit preview": photograph the app
   *  as it shows now and save it as preview.png (lib/app-preview-shot.ts).
   *  `undefined` where no app frame can be brought on screen. */
  onPreview?: () => void;
  /** A preview shot is in flight. */
  previewing?: boolean;
}) {
  const { shown, hidden } = splitFindings(check.findings);
  const failing = check.state === "fail";
  const openInGit = showsOpenInGitAction(check);
  const contribRow = isContribRow(check);
  // A failing row takes the fuller box a row with an action wears. So does
  // the `git` row once it has resolved a real repo root: "Open in git" is
  // worth offering even on a PASSING row (there is nothing to fix, but there
  // is still somewhere to look).
  // The `preview` row's shot is offered whatever its state: "Set" while the
  // folder has no preview.png, "Edit" once it has one.
  const previewAction = check.id === "preview" && !!onPreview;
  const hasAction = failing || openInGit || previewAction;
  return (
    <li
      className={cn(
        ROW_BOX,
        hasAction ? "py-[9px]" : "py-[5px]",
        "appdoc-row appdoc-" + check.state,
        failing && "appdoc-row-sev-" + check.severity,
      )}
    >
      <span
        className="appdoc-state"
        role="img"
        aria-label={rowStateAccessibleLabel(check)}
        title={rowStateAccessibleLabel(check)}
      >
        <StateMark state={check.state} severity={failing ? check.severity : undefined} />
      </span>
      <div className="appdoc-text">
        <span className="appdoc-label">{check.label}</span>
        {rowVisibleDetailText(check) !== "" && (
          <span className="appdoc-detail">{rowVisibleDetailText(check)}</span>
        )}
        {shown.length > 0 && (
          // Findings are source lines: one nowrap monospace line each.
          <ul className="appdoc-findings">
            {shown.map((f, i) => (
              <li key={f.rule + f.path + f.line + i}>
                {/* Some rules excerpt the path itself (`git`'s porcelain
                    lines are `M <path>`), so the where-column would print
                    it a second time. Where it repeats, the excerpt says it
                    already. Excerpts are masked server-side when they came
                    off a secret (app_check.py's `_mask`), so both branches
                    are safe to draw. */}
                {!f.excerpt.includes(f.path) && <code>{findingWhere(f)}</code>}
                <span className="appdoc-excerpt">{f.excerpt}</span>
              </li>
            ))}
            {hidden > 0 && (
              <li className="appdoc-more">
                and {hidden} more — the fix task sees all of them
              </li>
            )}
          </ul>
        )}
      </div>
      {/* Row-level sibling of `.appdoc-text`, NOT nested inside the label: a
          button is taller than the label's 20px line box, so nesting it there
          would inflate that line box and a failing row's label-to-detail gap
          would read wider than a passing row's, breaking the shared vertical
          rhythm. As a row-level column its own height never touches the
          label's line box; `.appdoc-row-actions`'s `height: 20px` +
          `align-items: center` (app-doctor.css) instead centres the button on
          the label's first line, the same line-box trick `.appdoc-state`
          uses. `flex: none` keeps it from being squeezed by `.appdoc-text`
          (flex: 1 1 auto, the one element that absorbs width pressure and
          wraps instead — see `.appdoc-label`). A row with no action reserves
          none of this width: `.appdoc-text` simply grows to fill it. */}
      {hasAction && (
        <div className="appdoc-row-actions">
          {/* Prominent and FIRST — a repo behind origin is the one
              finding here a person is likely to act on immediately, and
              unlike Fix/Review it never needs a Claude session: it is a
              fast-forward `git pull`, nothing to judge. Shown alongside
              Fix, not instead of it — being behind origin and having
              uncommitted work are independent facts about the same
              folder (see appdoctor-lib.ts's `showsPullAction`). */}
          {showsPullAction(check) && (
            <Button
              variant="default"
              size="sm"
              disabled={pulling || busy || otherTaskLive}
              title="Fast-forward this repo to match origin"
              onClick={() => onPull(check)}
            >
              <GitPullRequest aria-hidden />
              {pulling ? "Pulling…" : "Pull"}
            </Button>
          )}
          {/* A secondary text button matching Fix's own size/variant,
              sitting BEFORE Fix — "Repo in sync [Open in git] [Fix]".
              Styling unchanged since it was added (the user approved
              this look). Never a fix action: it opens the IN-APP git
              mode (never an external client — out of scope), so it
              draws quietly even on a passing row — there is nothing to
              fix, only somewhere to look. Previously a bare ghost
              icon-only button, which read as a stray mark next to Fix's
              solid pill.

              G1: what "opens". The CALLER's own Git view (`onOpenGit`:
              the page's Git mode in a workspace tab) — the row's
              `gitRoot` already decided WHICH repo this row is about, and
              the page the user is on is in that same repo (Doctor never
              renders for a path outside it). Where the caller has none
              (`onOpenGit` undefined — a snapshot or panel pane), it
              navigates to the repo root in `_mode=git`, so the action
              still does something instead of silently no-op'ing. */}
          {previewAction && (
            <Button
              variant="secondary"
              size="sm"
              disabled={previewing}
              title="Save what the app shows now as its preview.png"
              onClick={onPreview}
            >
              {check.state === "pass" ? "Edit preview" : "Set preview"}
            </Button>
          )}
          {openInGit && check.gitRoot && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                if (onOpenGit) onOpenGit();
                else navigate(check.gitRoot as string, { isDir: true, mode: "git" });
                onDone?.();
              }}
            >
              Open in git
            </Button>
          )}
          {/* A contrib `git` row (appdoctor-lib `isContribRow`): its
              failure is a decision the app page offers — Merge with
              Claude, or signing in — so the row's one action goes there,
              in place of Fix. */}
          {failing && contribRow && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                navigateUrl(appOverviewUrl(appDir));
                onDone?.();
              }}
            >
              Open app page
            </Button>
          )}
          {/* The preview row's own action is Set / Edit preview — a
              screenshot, no Claude session — so it takes no Fix beside it. */}
          {failing &&
            !contribRow &&
            !previewAction &&
            (check.task ? (
              <Button
                variant="secondary"
                size="sm"
                title="An App Doctor task for this row is already running — listed under the app's Tasks tab"
                onClick={() => onFix(check)}
              >
                Fix in progress
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy || otherTaskLive}
                title={
                  otherTaskLive
                    ? "An App Doctor task for this app is already running on another row — listed under the app's Tasks tab"
                    : undefined
                }
                onClick={() => onFix(check)}
              >
                {rowActionLabel(check)}
              </Button>
            ))}
        </div>
      )}
    </li>
  );
}

// The state and actions, shared by the tab and the dialog. `onDone` fires
// after a fix task was created (the caller has already been navigated to the
// task or the Tasks tab) and when a row's live task is followed — the dialog
// closes itself on it; the tab has nothing to close and passes nothing.
export function useAppDoctorReport(dir: string, onDone?: () => void) {
  const [report, setReport] = useState<AppDoctorReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pulling, setPulling] = useState<string | null>(null);
  const alive = useRef(true);
  // The `git` row's own async remote fetch: at most one silent retry per
  // mount (see the effect below) — never a poll loop.
  const gitRetried = useRef(false);
  useEffect(() => {
    // Re-arm on every mount: a remount (or React's dev double-invoke under
    // StrictMode) would otherwise leave this false forever, and every
    // setReport/setError below would be skipped — the checklist stuck on
    // SkeletonLines with no error shown.
    alive.current = true;
    gitRetried.current = false;
    return () => {
      alive.current = false;
    };
  }, []);

  // Fetched fresh every time the owner mounts (see the header comment); a
  // re-run is this same call with the old report cleared so the skeleton
  // shows the run is happening.
  const load = useCallback(async () => {
    setError(null);
    setReport(null);
    try {
      const r = await getAppDoctor(dir);
      if (alive.current) setReport(r);
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    }
  }, [dir]);

  useEffect(() => {
    void load();
  }, [load]);

  // Doctor never blocks the initial paint on the `git` row's async remote
  // fetch (git_upstream's own throttled background dispatch) — the panel
  // paints immediately with that row reading SKIP, "not checked yet". This
  // is the one place that notices when the fetch has actually landed,
  // without the person having to press Re-run themselves: a SINGLE delayed
  // re-ask, patching only the `git` row in place (never `load()`'s own
  // reset-to-null, which would re-skeleton the whole panel over one row's
  // late answer). Fires at most once per mount — a repo with no remote at
  // all reads exactly like a fetch still pending (appdoctor-lib.ts's
  // `gitRowFetchPending`), and would never resolve no matter how many times
  // this asked again.
  useEffect(() => {
    if (!report || gitRetried.current || !gitRowFetchPending(report.checks)) return;
    const timer = setTimeout(() => {
      // Set the ref only once the timer actually FIRES — not when the effect
      // merely schedules it. Any `setReport` before it fires (a Re-run's
      // `load`) cancels this timer via the cleanup below and re-runs the
      // effect; setting the ref up front would have already marked the retry
      // "used" on the cancelled attempt, stranding the git row on SKIP
      // forever. Deferring the flag lets the re-armed effect schedule a
      // fresh timer instead.
      gitRetried.current = true;
      void (async () => {
        try {
          const fresh = await getAppDoctor(dir);
          const freshGit = fresh.checks.find((c) => c.id === "git");
          if (alive.current && freshGit) {
            setReport((cur) =>
              cur
                ? {
                    ...cur,
                    checks: cur.checks.map((c) =>
                      c.id === "git" ? { ...freshGit, task: c.task } : c,
                    ),
                  }
                : cur,
            );
          }
        } catch {
          // Silent: the row just keeps its current (SKIP) reading — the
          // tab/dialog's own Re-run still works if the person wants another
          // try right away.
        }
      })();
    }, 2000);
    return () => clearTimeout(timer);
  }, [report, dir]);

  // Any row's live task is the whole app's live task — the server allows
  // exactly one at a time, so whichever row (or "Fix all") is running is the
  // one the footer and every idle row's button must defer to.
  const liveTask = report?.checks.find((c) => c.task)?.task ?? null;

  const runFix = async (action: () => ReturnType<typeof runAppDoctorAll>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await action();
      if (res.task) announceTasksChanged();
      if (res.task_error) throw new Error(res.task_error);
      // The Claude pane can only attach to a run it has the id of; without one
      // the task is stored but not yet running, and the Tasks tab lists it.
      navigateUrl(
        res.task?.run_id ? appLandingUrl(res.entry_html, res.task.run_id) : tasksTabUrl(dir),
      );
      onDone?.();
    } catch (e) {
      if (alive.current) {
        setError((e as Error).message);
        setBusy(false);
      }
    }
  };

  const fixRow = (check: AppCheck) => {
    if (check.task || liveTask) {
      navigateUrl(tasksTabUrl(dir));
      onDone?.();
      return;
    }
    void runFix(() => runAppDoctorCheck(dir, check.id));
  };

  const fixAll = () => void runFix(() => runAppDoctorAll(dir));

  // Pull: a fast-forward-only `git fetch && merge`, not a fix session — no
  // Claude task, no navigation away from the panel. Reuses the SAME
  // `POST /api/git-upstream {action: "update", root}` mutation
  // shell/RepoUpdatesDock.tsx's own Update button calls; that endpoint's
  // allowlist (`git_upstream.is_known_repo`) already accepts this root,
  // since the row could only be showing Pull because `git_upstream` itself
  // just reported it behind. On success (or failure) re-`load()`s the whole
  // report — a pull can change more than the one row (a `.gitignore` that
  // just arrived from origin could turn an uncommitted-path failure into a
  // pass, for instance), so a full reset-and-reload is correct here in a way
  // it would not be for the silent remote-fetch retry above.
  const pullRow = async (check: AppCheck) => {
    if (pulling || !check.gitRoot) return;
    setPulling(check.id);
    setError(null);
    try {
      const res = await postJson<PullResult>("/api/git-upstream", {
        action: "update",
        root: check.gitRoot,
      });
      if (!res.ok) {
        if (alive.current) setError(res.message || "pull failed");
      } else {
        await load();
      }
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    } finally {
      if (alive.current) setPulling(null);
    }
  };

  const followLive = () => {
    navigateUrl(tasksTabUrl(dir));
    onDone?.();
  };

  return {
    report,
    error,
    busy,
    liveTask,
    load,
    fixRow,
    fixAll,
    followLive,
    pulling,
    pullRow,
    onDone,
  };
}

type Report = ReturnType<typeof useAppDoctorReport>;

/** This dialog's own sheet — and its "Replace preview?" question nested in
 *  it — which a shot may find still fading out; any OTHER sheet is in the way. */
const APPDOC_SHEET = "[data-appdoc-sheet]";

// "Replace preview?" — the same question the explorer's "Set Current View as
// Preview" asks, as a promise the shared shot (lib/app-preview-shot.ts) awaits.
function useConfirmReplace(): { ask: ConfirmReplace; node: ReactNode } {
  type Q = Parameters<ConfirmReplace>[0] & { resolve: (yes: boolean) => void };
  const [q, setQ] = useState<Q | null>(null);
  const [open, setOpen] = useState(false);
  // A question asked after (or still open at) unmount has no dialog to show:
  // answer it "no", or the shot awaiting it never settles.
  const pending = useRef<((yes: boolean) => void) | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pending.current?.(false);
      pending.current = null;
    };
  }, []);
  const ask = useCallback<ConfirmReplace>(
    (x) =>
      new Promise<boolean>((resolve) => {
        if (!mounted.current) return resolve(false);
        pending.current?.(false);
        pending.current = resolve;
        setQ({ ...x, resolve });
        setOpen(true);
      }),
    [],
  );
  const answer = (yes: boolean) => {
    q?.resolve(yes);
    if (pending.current === q?.resolve) pending.current = null;
    setOpen(false);
  };
  const node: ReactNode = q ? (
    <AlertDialog
      open={open}
      onOpenChange={(o) => {
        if (!o) answer(false);
      }}
    >
      <AlertDialogContent data-appdoc-sheet="">
        <AlertDialogHeader>
          <AlertDialogTitle>{q.title}</AlertDialogTitle>
          <AlertDialogDescription>{q.message}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => answer(true)}>{q.confirmLabel}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  ) : null;
  return { ask, node };
}

/** Runs one preview shot for the `preview` row: `run` is the caller's way of
 *  getting its app frame on screen and photographing it. Resolves true when
 *  a preview.png was written. */
export type RunPreviewShot = (confirmReplace: ConfirmReplace) => Promise<boolean>;

// The `preview` row's button state: the confirm, the in-flight flag, and a
// re-run of the checks once a file was written so the row turns over.
function usePreviewShot(run: RunPreviewShot | undefined, reload: () => Promise<void>) {
  const confirm = useConfirmReplace();
  const [previewing, setPreviewing] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const onPreview = run
    ? () => {
        if (previewing) return;
        setPreviewing(true);
        void run(confirm.ask).then(
          (saved) => {
            if (!alive.current) return;
            setPreviewing(false);
            if (saved) void reload();
          },
          () => {
            if (alive.current) setPreviewing(false);
          },
        );
      }
    : undefined;
  return { onPreview, previewing, confirmNode: confirm.node };
}

// The one-line summary: what the report amounts to, with the count at full
// foreground because it is the part worth finding again on a second look.
// The dialog renders it as its `DialogDescription` (so a screen reader hears
// it with the title); the tab renders it as a plain paragraph.
function SummaryText({ report }: { report: AppDoctorReport }) {
  return (
    <>
      <b>{readinessCount(report.checks)}</b> {readinessSentence(report.checks)}
    </>
  );
}

// The grouped checklist, skeleton while loading, error banner above.
function AppDoctorChecklist({
  report,
  error,
  busy,
  liveTask,
  fixRow,
  pulling,
  pullRow,
  onDone,
  onOpenGit,
  onPreview,
  previewing,
}: Report & {
  /** G1 — see CheckRow's own doc comment. Not part of `useAppDoctorReport`'s
   *  state (it knows nothing about any sidebar); threaded in separately by
   *  each caller of `AppDoctorChecklist`. */
  onOpenGit?: () => void;
  /** The `preview` row's shot — see CheckRow's own doc comment. */
  onPreview?: () => void;
  previewing?: boolean;
}) {
  return (
    <>
      <ErrorBanner>{error}</ErrorBanner>
      {report === null ? (
        <SkeletonLines rows={6} />
      ) : (
        groupBySection(report.checks).map((group) => (
          // A heading and its list, nothing around them. The heading shares
          // the row's left inset, so it sits on one edge with the rows under
          // it, and the gap the owner puts between the sections does the
          // grouping a box would otherwise be drawn for.
          <section key={group.section} className="flex min-w-0 flex-col">
            <h3 className="appdoc-section-label">
              {SECTION_LABEL[group.section] ?? group.section}
            </h3>
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {sortByAttention(group.checks).map((c) => (
                <CheckRow
                  key={c.id}
                  check={c}
                  appDir={report.path}
                  busy={busy}
                  otherTaskLive={!!liveTask && !c.task}
                  pulling={pulling === c.id}
                  onFix={fixRow}
                  onPull={(check) => void pullRow(check)}
                  onDone={onDone}
                  onOpenGit={onOpenGit}
                  onPreview={onPreview}
                  previewing={previewing}
                />
              ))}
            </ul>
          </section>
        ))
      )}
    </>
  );
}

// The primary action: "Fix N issues" / "Fix in progress" / "Nothing to fix".
function AppDoctorFixAllButton({ report, busy, liveTask, fixAll, followLive }: Report) {
  if (liveTask) {
    return (
      <Button
        variant="default"
        size="sm"
        title="An App Doctor task for this app is still running — listed under the app's Tasks tab"
        onClick={followLive}
      >
        Fix in progress
      </Button>
    );
  }
  return (
    <Button
      variant="default"
      size="sm"
      onClick={fixAll}
      disabled={
        busy ||
        report === null ||
        !report.entry ||
        // A contrib row's failure is the app page's to settle, and the
        // preview row is Set preview's — never Fix all's.
        !report.checks.some((c) => c.state === "fail" && isClaudeFixable(c))
      }
      title={
        report && !report.entry
          ? "A task has to land on a page, and this folder has no entry page yet"
          : "Creates one task on the app's entry page covering every failing row: triages candidates and fixes what is safe to fix"
      }
    >
      {busy
        ? "Creating task…"
        : report
          ? fixButtonLabel(report.checks)
          : "Nothing to fix"}
    </Button>
  );
}

// The app page's tab body (shell/AppPage.tsx, `?_tab=doctor`). Same three
// rows as the dialog — summary, scrolling checklist, pinned footer — on the
// page's own ground with no box around it, the way the page's other panels
// sit. It always checks the LIVE folder: the version picker's snapshot is an
// extracted read-only tree, and there is nothing a fix task could do to it,
// so this panel ignores `_snapshot` rather than reporting on a copy.
export function AppDoctorPanel({
  dir,
  onOpenGit,
  onSetPreview,
}: {
  dir: string;
  /** Opens the app page's OWN right-hand git column (AppPage.tsx), the way
   *  the explorer's surfaces open theirs. It used not to exist: this page was
   *  read-only about git and carried no git surface at all, so the row fell
   *  through to CheckRow's cross-page navigate. The page hosts the `git`
   *  template in a sidebar now, so the row stays on the page like everywhere
   *  else. Still optional — a caller that mounts this panel without a column
   *  of its own gets the navigating fallback, unchanged. */
  onOpenGit?: () => void;
  /** The app page's preview shot: it shows its Overview frame, photographs
   *  it and comes back (AppPage.tsx). `undefined` = no button. */
  onSetPreview?: RunPreviewShot;
}) {
  const r = useAppDoctorReport(dir);
  const shot = usePreviewShot(onSetPreview, r.load);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-5 overflow-x-hidden overflow-y-auto">
        {r.report !== null && (
          <p className="appdoc-summary">
            <SummaryText report={r.report} />
          </p>
        )}
        <AppDoctorChecklist
          {...r}
          onOpenGit={onOpenGit}
          onPreview={shot.onPreview}
          previewing={shot.previewing}
        />
      </div>
      {shot.confirmNode}
      <div className="mt-4 flex flex-none items-center justify-between gap-3 border-t border-t-[var(--border)] pt-4">
        <span className="appdoc-foot-note">
          {r.report === null ? "" : reviewNote(r.report.checks)}
        </span>
        <div className="flex flex-none gap-2">
          <Button
            variant="outline"
            size="sm"
            // In flight = no report AND no error yet. A FAILED fetch also
            // leaves `report` null, and that is exactly when this button
            // is needed — so it is never gated on the report alone.
            disabled={r.busy || (r.report === null && r.error === null)}
            title="Run the checks again"
            onClick={() => void r.load()}
          >
            <RotateCw data-icon="inline-start" />
            Re-run
          </Button>
          <AppDoctorFixAllButton {...r} />
        </div>
      </div>
    </div>
  );
}

// The explorer's dialog (apps/explorer/EntryActionsMenu.tsx).
export function AppDoctorModal({
  dir,
  onClose,
  onOpenGit,
}: {
  /** The app FOLDER (canonical forward-slash), not its entry page. */
  dir: string;
  onClose: () => void;
  /** G1 — see CheckRow's own doc comment. Handed down by
   *  `useAppActionRows` (EntryActionsMenu.tsx), which gets it from whichever
   *  of Listing.tsx/Preview.tsx mounted it — each knows its own page's Git
   *  view, this dialog owns none. `undefined` on a surface with none (a
   *  snapshot/panel pane), where the row falls back to navigating instead. */
  onOpenGit?: () => void;
}) {
  const r = useAppDoctorReport(dir, onClose);
  // The preview row's shot photographs the explorer's shown frame — offered
  // only when, as the dialog opens, that frame is on screen showing THIS app
  // (live, not a snapshot) and no other sheet is open: nested in another
  // dialog (Share…), hiding only this one would photograph the other. Both
  // are checked again as the shot is taken. The dialog steps aside while the
  // shot is taken (`hidden`), or it would be in the picture, and comes back
  // for the re-run.
  const [offerShot] = useState(() => !!shownFrameFor(dir) && !otherSheetOpen());
  const [hidden, setHidden] = useState(false);
  const runShot: RunPreviewShot | undefined = offerShot
    ? async (confirmReplace) => {
        try {
          return await captureAndSaveAppPreview(
            dir,
            async () => {
              setHidden(true);
              await shownElement(SHOWN_PREVIEW_FRAME, { settleMs: 250 });
              // Null = refused ("Preview not captured") rather than a
              // picture of the wrong app, of a sheet over it, or of a frame
              // whose document is still loading.
              const el = shownFrameFor(dir);
              if (!el || !(await frameLoaded(el))) return null;
              return otherSheetOpen(APPDOC_SHEET) || shownFrameFor(dir) !== el ? null : el;
            },
            { confirmReplace },
          );
        } finally {
          setHidden(false);
        }
      }
    : undefined;
  const shot = usePreviewShot(runShot, r.load);
  return (
    // Always open while mounted: the caller renders this behind
    // `{open && …}`, so the only close this dialog can report is the user's.
    // The fix task keeps running server-side whether or not the dialog is
    // open, so closing mid-create abandons nothing.
    <Dialog
      open={!hidden}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {/* Three grid rows — head, scrolling checklist, footer — so the title
          and "Fix all" stay put while a long report scrolls between them.
          `minmax(0, 1fr)` on the middle row is what lets it actually shrink
          to the 80vh cap instead of pushing the footer off-screen. */}
      <DialogContent
        data-appdoc-sheet=""
        className="grid-rows-[auto_minmax(0,1fr)_auto] gap-4 overflow-hidden p-6 sm:max-w-[620px] max-h-[80vh]"
        showCloseButton={false}
      >
        {/* The close control is rendered here, inside the header row, rather
            than taken from `DialogContent`'s own absolutely-positioned one:
            in the header it sits ON the title's line, so the two read as one
            title bar instead of a heading with a button floating over the
            dialog's top corner. */}
        <DialogHeader className="gap-2">
          <div className="flex items-start justify-between gap-2">
            <DialogTitle className="font-semibold">App Doctor</DialogTitle>
            <DialogClose
              render={<Button variant="ghost" size="icon-sm" className="-mt-1 -mr-1" />}
            >
              <X aria-hidden />
              <span className="sr-only">Close</span>
            </DialogClose>
          </div>
          {r.report !== null && (
            <DialogDescription className="appdoc-summary">
              <SummaryText report={r.report} />
            </DialogDescription>
          )}
        </DialogHeader>
        <div className="flex min-h-0 min-w-0 flex-col gap-5 overflow-x-hidden overflow-y-auto">
          <AppDoctorChecklist
            {...r}
            onOpenGit={onOpenGit}
            onPreview={shot.onPreview}
            previewing={shot.previewing}
          />
        </div>
        {/* The footer's hairline is the dialog's own border colour, not the
            button ground's — it separates the list from the action without
            drawing a bright line across the dialog. */}
        <DialogFooter className="-mx-6 -mb-6 items-center gap-3 border-t border-t-[var(--border)] bg-transparent px-6 py-4 sm:justify-between">
          <span className="appdoc-foot-note">
            {r.report === null ? "" : reviewNote(r.report.checks)}
          </span>
          <div className="flex flex-none gap-2">
            <Button variant="outline" size="sm" onClick={onClose}>
              Close
            </Button>
            <AppDoctorFixAllButton {...r} />
          </div>
        </DialogFooter>
        {/* Inside the dialog's tree, so the question nests in it: a click
            on it is not an outside press that would close App Doctor. */}
        {shot.confirmNode}
      </DialogContent>
    </Dialog>
  );
}

export default AppDoctorModal;
