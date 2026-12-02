// Workbench track, after Sign in: which S3 indexes this computer keeps.
//
// Every bucket (or prefix) indexed for the signed-in Fused account has a
// file list the app downloads and keeps up to date, for search and for
// browsing `s3://` without a request per folder. Some are large, so a first
// run picks which ones to keep, seeing each one's download size.
//
// THE HOLD (remote_buckets.py): while a Workbench setup is unfinished and no
// pick is saved, the server reads which indexes exist and starts no FIRST
// download; an index already on disk keeps syncing. Held indexes with no
// copy are reported `selected: false`, so the `s3://` page shows them as
// "Not on this computer", each with its own Sync. Saving the pick here
// (`remoteSelectIndexes`) ends the hold for good.
//
// Drawn in the wizard's "Quiet + Split" language (frame.tsx): the title, one
// muted line, a checkbox row per index (address over Public/Team, download
// size and file count), Continue with the running total beside it.
// Everything starts ticked while the selection is "all" (the server's
// `selected` is then about the hold, not a pick); after a saved pick
// (`selection: "custom"`) the rows show it.
//
// NEVER A DEAD END, AND NEVER A FALSE "NONE":
//   * signed out, or a list that loaded and is empty: one line says nothing
//     is indexed, Continue moves on and writes nothing (stage `n/a`);
//   * the list could not be read (a request error, the server's `error`, a
//     manifest slower than FETCH_WAIT_MS): one line says so, with Try again.
//     Continue there saves an EMPTY pick, so nothing downloads behind a
//     screen that showed nothing; the s3:// page is where to add some later.
//
// THE STAGE (progress.ts `indexes`): complete once a pick is saved (or was
// already), `n/a` when there is nothing to pick, pending otherwise. The server
// observes the same from prefs, so a pick made elsewhere moves the meter too.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { formatSize } from "@platform/lib/format";
import { cn } from "@platform/lib/utils";
import { remoteSelectIndexes, type RemoteBucket } from "@platform/lib/remote";
import { useS3Buckets } from "@shell/home/data";

import {
  Actions,
  Checkbox,
  KEYS,
  PrimaryButton,
  Row,
  Rows,
  RowSkeleton,
  useLoadedFade,
  SteadyLabel,
  StepFrame,
  TextLink,
  useWizard,
} from "./frame";
import { reportStage } from "./progress";

const TITLE = "Your remote data, searchable here";
const LEAD = "Browse and search your remote data in under a second. Your agents find things just as fast.";
const NONE = "No S3 buckets are indexed for your account yet.";
const FAILED = "Could not load your S3 buckets.";

/** Placeholder rows while the list answers. The real count is per account
 *  and not known until it does; a small one, so a short list lands with
 *  little or no shift and a long one grows down past it once. */
const SKELETON_ROWS = 2;

/** How long an empty list that is still being FETCHED reads as loading.
 *  Right after sign-in the server has only just been asked for the manifest
 *  (its first answer is `state: "fetching"` with no buckets), and that is
 *  not "nothing indexed". Past it the step says the list could not be read
 *  (Try again), never "none". */
const FETCH_WAIT_MS = 15_000;

/** How long a save runs before the button says so (Saving…). */
const SAVE_SHOWN_MS = 200;

/** "7.2M files": the count a row has room for. */
function fileCount(n: number): string {
  return `${n.toLocaleString(undefined, { notation: "compact", maximumFractionDigits: 1 })} ${n === 1 ? "file" : "files"}`;
}

/** What one index costs to keep: its download size and file count, from the
 *  server's snapshot. `null` = no snapshot yet (still being indexed; it can be
 *  ticked and downloads once there is one); `undefined` = a server that does
 *  not say. One fixed-width box, so the column lines up row to row. */
function Cost({ b }: { b: RemoteBucket }) {
  let body: ReactNode = null;
  if (b.download_bytes === null) body = <span>Being indexed</span>;
  else if (typeof b.download_bytes === "number") {
    body = (
      <>
        <span>{formatSize(b.download_bytes)}</span>
        {typeof b.download_rows === "number" && <span className="w-[5.5rem] text-right">{fileCount(b.download_rows)}</span>}
      </>
    );
  }
  return <span className="flex w-[10rem] shrink-0 justify-end gap-4 text-[13px] tabular-nums">{body}</span>;
}

/** ↑/↓ move focus between the checkbox rows (Space ticks the focused one,
 *  Row's own rule). Rows moves a radio group only, and the wizard's listener
 *  leaves a checkbox list alone, so the list carries its own. */
function moveFocus(e: KeyboardEvent<HTMLDivElement>) {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
  const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="checkbox"]'));
  const at = rows.findIndex((r) => r === document.activeElement);
  if (at < 0) return;
  e.preventDefault();
  rows[(at + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length].focus();
}

export function IndexesStep() {
  const { next } = useWizard();
  // The S3 page's own hook: polls quickly while the manifest is being
  // fetched, slowly after. `retry` clears what it holds and reads again.
  const { data, error, retry } = useS3Buckets();
  // The wait for a slow manifest, restarted by Try again.
  const [attempt, setAttempt] = useState(0);
  const [waitedOut, setWaitedOut] = useState(false);
  useEffect(() => {
    setWaitedOut(false);
    const t = window.setTimeout(() => setWaitedOut(true), FETCH_WAIT_MS);
    return () => window.clearTimeout(t);
  }, [attempt]);

  // The user's own clicks, over the server's answer. Not a set seeded once:
  // the list is re-read while the step is up, and an index arriving late
  // (the manifest landing after the first read) must start in the server's
  // default rather than unticked.
  const [clicked, setClicked] = useState<ReadonlyMap<string, boolean>>(new Map());
  // A save in flight. The ref turns a second press away at once; the button
  // shows it (Saving…, disabled) only once the save has taken SAVE_SHOWN_MS:
  // the usual save is quicker, and a label and colour swapped for the one
  // frame before the next step drew read as a flicker.
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [savingShown, setSavingShown] = useState(false);
  useEffect(() => {
    if (!saving) {
      setSavingShown(false);
      return;
    }
    const t = window.setTimeout(() => setSavingShown(true), SAVE_SHOWN_MS);
    return () => window.clearTimeout(t);
  }, [saving]);
  const [problem, setProblem] = useState<string | null>(null);

  const custom = data?.selection === "custom";
  const buckets = data?.signed_in ? data.buckets : [];
  // While the selection is "all", every row starts ticked whatever its
  // `selected` says (held rows read false: not downloaded yet, not left out).
  const ticked = (b: RemoteBucket) => clicked.get(b.id) ?? (custom ? b.selected !== false : true);

  type Phase = "loading" | "list" | "none" | "error";
  let phase: Phase;
  if (!data) phase = error || waitedOut ? "error" : "loading";
  else if (!data.signed_in) phase = "none";
  else if (buckets.length > 0) phase = "list";
  else if (data.state === "error" || data.error) phase = "error";
  else if (data.state === "fetching") phase = waitedOut ? "error" : "loading";
  else phase = "none";
  // The rows fade in over their placeholders, when there were any.
  const loadedFade = useLoadedFade(phase === "loading");

  useEffect(() => {
    if (phase === "list") reportStage("indexes", custom ? "complete" : "pending");
    // Nothing to pick here. A list that could not be read says nothing.
    else if (phase === "none") reportStage("indexes", "n/a", { signed_in: !!data?.signed_in });
  }, [phase, custom, data?.signed_in]);

  const picked = phase === "list" ? buckets.filter(ticked) : [];
  const total = picked.reduce((sum, b) => sum + (typeof b.download_bytes === "number" ? b.download_bytes : 0), 0);
  const anySize = picked.some((b) => typeof b.download_bytes === "number");

  // Save the pick, then move on. From the error face the pick is empty
  // (nothing downloads until the user adds some on the s3:// page).
  const save = () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setProblem(null);
    const ids = picked.map((b) => b.id);
    remoteSelectIndexes(ids).then(
      () => {
        reportStage("indexes", "complete", { selected: ids.length });
        next();
      },
      (e: unknown) => {
        savingRef.current = false;
        setSaving(false);
        setProblem(`Could not save your pick: ${e instanceof Error && e.message ? e.message : "the request failed"}`);
      },
    );
  };
  const tryAgain = () => {
    setProblem(null);
    setAttempt((n) => n + 1);
    retry();
  };

  const toggle = (id: string, on: boolean) => setClicked((m) => new Map(m).set(id, on));

  // Enter presses the primary, under its own rule: nothing while the list
  // loads or a save is out.
  const primary = phase === "none" ? next : save;
  const canPress = phase !== "loading" && !savingShown;
  // The lead as long as what it says: "none" and the error have no list
  // under them either, so their phase change moves Continue whatever the
  // lead holds, and a held second line would only be a blank above it.
  const lead = phase === "none" ? NONE : phase === "error" ? FAILED : LEAD;

  return (
    <StepFrame
      title={TITLE}
      lead={lead}
      video="canvases"
      keys={canPress ? KEYS.go : [KEYS.go[1]]}
      onEnter={canPress ? primary : null}
    >
      {/* THE LIST IS AS TALL AS ITS ROWS, up to four (252px). Four, not
          more: with the title and the lead both on two (the title at worst
          three) lines, the column still fits a 900px-tall window above the
          key hints. More than four scroll inside it, and a short window
          shrinks it (Rows `scroll`). None at all ("none", the error) draws
          no list, so Continue follows the lead at the column's own gap.
          Focus opens on the first row (`autoFocus`), so ↑/↓ move through
          the rows at once. */}
      {(phase === "loading" || phase === "list") && (
        <div className="contents" onKeyDown={moveFocus}>
          <Rows role="group" label="S3 indexes" scroll className={cn("max-h-[252px]", loadedFade)}>
            {phase === "loading"
              ? Array.from({ length: SKELETON_ROWS }, (_, i) => <RowSkeleton key={i} sub lead={<Checkbox on={false} />} />)
              : buckets.map((b, i) => {
                  const on = ticked(b);
                  return (
                    <Row
                      key={b.id}
                      role="checkbox"
                      autoFocus={i === 0}
                      selected={on}
                      onClick={() => toggle(b.id, !on)}
                      lead={<Checkbox on={on} />}
                      name={
                        <span className="font-mono text-[13.5px]" title={b.url}>
                          {b.url}
                        </span>
                      }
                      // Who can read it, as the row's small second line: the
                      // address needs the row's width more than the tag does.
                      sub={
                        <span title={b.is_public ? "A public bucket: anyone can read it" : "Readable by your Fused team"}>
                          {b.is_public ? "Public" : "Team"}
                        </span>
                      }
                      end={<Cost b={b} />}
                    />
                  );
                })}
          </Rows>
        </div>
      )}
      <Actions>
        <PrimaryButton onClick={primary} disabled={!canPress}>
          <SteadyLabel current={savingShown ? "Saving…" : "Continue"} all={["Continue", "Saving…"]} />
        </PrimaryButton>
        {phase === "error" && <TextLink onClick={tryAgain}>Try again</TextLink>}
        {/* The running total, beside the button it is about. A fixed width
            and no wrap, so a tick changing it moves nothing. */}
        {phase === "list" && (
          <span className="w-[13rem] text-[13.5px] whitespace-nowrap text-[var(--ob-faint)] tabular-nums" role="status">
            {`${picked.length} selected${anySize ? ` · ${formatSize(total)}` : ""}`}
          </span>
        )}
      </Actions>
      {/* A failed save: one line under the Actions row, its height always
          held, so in a short window its arrival does not shrink the list
          above and lift Continue. */}
      <p role="alert" className="m-0 h-5 truncate text-[13.5px] leading-5 text-[var(--destructive)]" title={problem ?? undefined}>
        {problem}
      </p>
    </StepFrame>
  );
}
