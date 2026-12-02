// Workbench track, last step: open a first canvas. The track's "First app":
// the user's OWN canvases, newest first, and one Open that clones the pick
// to ~/Fused/canvas, arms its sync and lands in the editor. Like the
// composer on the local track it is the only step here that writes anything
// to disk, and the navigation it causes is what completes the wizard
// (OnboardingWizard's unmount on the last step).
//
// Drawn in the wizard's "Quiet + Split" language (frame.tsx), the canvas
// editor's clip beside it:
//
//   * the list: radio rows (thumbnail + name), the newest picked, ↑↓ move
//     the pick, ONE Open and a "New canvas" link. A filter field only from
//     FILTER_FROM canvases up. Several signed-in environments get a small
//     switch above it;
//   * none in the account: "Start your first canvas" and New canvas;
//   * opening: a bar and two glyph rows that follow the real sequence
//     ("Copied to this Mac", or "machine" off macOS, = create/clone;
//     "Starting sync" = sync/start), then the editor. A failure goes back to the list with one plain line;
//   * nobody signed in (or dead credentials): one line and a way back to
//     Sign in.
//
// It is the Canvases page's own open, in the same order (clone only when
// there is no clone yet: a re-clone would reset local edits; then
// sync/start, then the route), on the same endpoints. What it leaves out is
// everything a catalog has and a first run does not need: favourites,
// delete, rename, per-canvas facts.
//
// THE STAGE (progress.ts `canvas`): complete the moment a canvas is opened
// from here. The server observes the same from the clone folder, so a canvas
// opened from the Canvases page finishes the meter too.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import {
  CanvasOwnedError,
  ENV_NAMES,
  canvasWorkspacePath,
  cloneCanvas,
  createCanvas,
  getCanvasPreviews,
  getCanvasesStatus,
  listCanvases,
  startSync,
  type CanvasEntry,
  type WorkbenchEnv,
} from "@apps/canvases/api";
import { NewCanvasDialog } from "@apps/canvases/NewCanvasDialog";
import { contractHome, useHome } from "@platform/lib/home-path";
import { isMac } from "@platform/lib/platform";
import { navigateUrl } from "@platform/lib/router";
import { cn } from "@platform/lib/utils";
import { useWorkbenchShared } from "@shell/settings/accounts";

import {
  Actions,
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
  Todo,
  useWizard,
  type KeyHint,
} from "./frame";
import { reportStage } from "./progress";
import { listableEnvs } from "./SignInStep";

/** sync/start before opening. Another process owning the clone (409 `owned`)
 *  is not a reason to stay here: the workspace shows who owns it. */
async function startSyncForOpen(env: WorkbenchEnv, name: string): Promise<void> {
  try {
    await startSync(env, name);
  } catch (e) {
    if (e instanceof CanvasOwnedError) return;
    throw e;
  }
}

const when = (c: CanvasEntry) => c.updated_at ?? c.mtime ?? 0;

/** The workbench's own display form of a canvas name (CanvasCard
 *  `canvasDisplayName`, not imported: that file is the whole catalog card). */
const displayName = (name: string) => name.replace(/_/g, " ");

/** Past this many canvases the list gets a filter field; under it, a field
 *  over five rows is one more thing to read. */
const FILTER_FROM = 8;

/** Placeholder rows while the list loads: one more than the list's box shows
 *  (`LIST_BOX`), so they fill it exactly as a long list does. */
const SKELETON_ROWS = 6;

/** The list's box: as tall as its rows, up to five and a bit (a sixth row
 *  peeking says "scroll"). The placeholder is drawn in the same box. */
const LIST_BOX = "max-h-[19.5rem]";

/** What the last visit to this step saw, for this page load: who is signed
 *  in, the environment shown and each environment's list. A return to the
 *  step draws them at once and re-reads behind them (the Models step keeps
 *  its memory the same way), instead of a placeholder every time. Only for
 *  the same sign-in (`stamp`, the credentials' `creds_stamp`): after "Use
 *  another account" the old account's list must not show, pressable, until
 *  the re-read lands. */
const seen: {
  stamp: string | number | null | undefined;
  signedEnvs: WorkbenchEnv[] | null;
  env: WorkbenchEnv | null;
  lists: Partial<Record<WorkbenchEnv, CanvasEntry[]>>;
} = { stamp: undefined, signedEnvs: null, env: null, lists: {} };

/** Where an open is. "copy" = create (a new canvas) and clone; "sync" =
 *  sync/start; "done" = the route is changing. */
type Phase = "copy" | "sync" | "done";
const PHASE_PERCENT: Record<Phase, number> = { copy: 30, sync: 70, done: 100 };

/** The esc hint on every screen of this step but the opening one. */
const ESC_FINISH: KeyHint = { key: "esc", label: "finish without a canvas" };

/** The canvas's preview picture, or its initial on a tile when it has none
 *  (or the picture fails to load): the Canvases page's own fallback. A local
 *  part (frame.tsx has no thumbnail tile). */
function Thumb({ name, url }: { name: string; url: string | null }) {
  const [ok, setOk] = useState(true);
  return (
    <span
      aria-hidden
      className="grid h-9 w-[54px] shrink-0 place-items-center overflow-hidden rounded-md bg-[var(--ob-window)] text-[13px] font-semibold text-[var(--ob-faint)] uppercase shadow-[inset_0_0_0_1px_var(--ob-line)]"
    >
      {url && ok ? (
        <img src={url} alt="" className="size-full object-cover" onError={() => setOk(false)} />
      ) : (
        name.slice(0, 1)
      )}
    </span>
  );
}

/** A failure or a dead end, said in one plain line. */
function Line({ alert, className, children }: { alert?: boolean; className?: string; children: ReactNode }) {
  return (
    <p
      role={alert ? "alert" : undefined}
      className={cn("m-0 text-[13.5px] leading-5", alert ? "text-[var(--destructive)]" : "text-[var(--ob-muted)]", className)}
    >
      {children}
    </p>
  );
}

export function CanvasStep() {
  const { goTo, finish } = useWizard();
  // Back to the Sign in step: the only fix for "nobody is signed in".
  const onGoSignIn = () => goTo("signin");
  // This is the last step, so Enter's default would complete setup and the
  // wizard's Escape would record a skip. Finishing here without a canvas is
  // what the old "Finish without a canvas" link did, so Escape does that.
  const onFinish = () => finish("complete");
  const { status, error: statusError } = useWorkbenchShared();
  const home = useHome();
  // The environments with a sign-in behind them, in order; null = not known
  // yet. `logged_in` is per environment, so each is asked on its own.
  // The last visit's answers, when they were for this same sign-in.
  const [mem] = useState(() => (status && seen.stamp === status.creds_stamp ? seen : null));
  const [signedEnvs, setSignedEnvs] = useState<WorkbenchEnv[] | null>(mem?.signedEnvs ?? null);
  const [env, setEnv] = useState<WorkbenchEnv | null>(mem?.env ?? null);
  const [canvases, setCanvases] = useState<CanvasEntry[] | null>(() => (mem?.env ? (mem.lists[mem.env] ?? null) : null));
  const stamp = status?.creds_stamp;
  useEffect(() => {
    if (stamp === undefined) return;
    if (seen.stamp !== stamp) seen.lists = {};
    seen.stamp = stamp;
    seen.signedEnvs = signedEnvs;
    seen.env = env;
  }, [stamp, signedEnvs, env]);
  useEffect(() => {
    if (env && canvases && seen.stamp === stamp) seen.lists[env] = canvases;
  }, [env, canvases, stamp]);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState<{ name: string; phase: Phase } | null>(null);
  const openingRef = useRef(false);
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState("");
  // The picked row by name; null (or a name the filter hides) = the newest
  // shown. Derived on render, so a filter or an env switch re-picks by itself.
  const [picked, setPicked] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  // Signed preview URLs by canvas id, for previews kept in the private
  // bucket (the listing carries only the public ones; signing is a round
  // trip per canvas, so it follows the list instead of holding it up).
  const [previews, setPreviews] = useState<Record<string, string | null>>({});

  const candidates = useMemo(() => (status ? listableEnvs(status) : null), [status]);
  const candidateKey = candidates?.join(",") ?? null;
  useEffect(() => {
    if (!status || !candidates) return;
    let alive = true;
    Promise.all(
      candidates.map((e) =>
        getCanvasesStatus(e).then(
          (s) => (s.logged_in && s.envs?.[e]?.available !== false ? e : null),
          () => null,
        ),
      ),
    ).then((found) => {
      if (!alive) return;
      const signed = found.filter((e): e is WorkbenchEnv => e !== null);
      setSignedEnvs(signed);
      setEnv((cur) => (cur && signed.includes(cur) ? cur : (signed[0] ?? null)));
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `candidateKey` is `candidates` by value
  }, [candidateKey, status?.creds_stamp]);

  // The listing: the server's on-disk baseline first (milliseconds, flagged
  // stale), then the real one. A reply for an environment since switched
  // away from is dropped.
  const envRef = useRef(env);
  envRef.current = env;
  useEffect(() => {
    // The list this environment showed last, if any, until the read lands.
    setCanvases(env ? (seen.lists[env] ?? null) : null);
    setError(null);
    setPicked(null);
    if (!env) return;
    let alive = true;
    const current = () => alive && envRef.current === env;
    listCanvases(env)
      .then(async (first) => {
        if (!current()) return;
        setCanvases(first.canvases);
        if (!first.stale) return;
        const fresh = await listCanvases(env, true);
        if (current()) setCanvases(fresh.canvases);
      })
      .catch((e: Error & { status?: number }) => {
        if (!current()) return;
        if (e.status === 401) {
          // `logged_in` is the credentials FILE existing; the listing is the
          // first call that needs them to work. Dead credentials are "not
          // signed in", and the screen says where to fix that.
          setSignedEnvs((prev) => {
            const rest = (prev ?? []).filter((x) => x !== env);
            setEnv(rest[0] ?? null);
            return rest;
          });
          return;
        }
        setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [env]);

  // The open, with its phases on screen. Throws on failure (after dropping
  // the opening screen): the New canvas dialog shows a throw under its field,
  // the list's Open catches it into one line.
  const open = async (name: string, make: boolean, cloned: boolean) => {
    if (!env || openingRef.current) return;
    openingRef.current = true;
    setError(null);
    setOpening({ name, phase: "copy" });
    try {
      if (make) await createCanvas(env, name);
      // Clone only the first time: a pull over an existing clone resets it to
      // the remote state, and it may hold edits not pushed yet.
      if (!cloned) await cloneCanvas(env, name);
      setOpening({ name, phase: "sync" });
      await startSyncForOpen(env, name);
      setOpening({ name, phase: "done" });
      reportStage("canvas", "complete", { via: "wizard", env, created: make });
      navigateUrl(canvasWorkspacePath(env, name));
    } catch (e) {
      openingRef.current = false;
      setOpening(null);
      throw e;
    }
  };

  const onOpen = (c: CanvasEntry) => {
    open(c.name, false, c.cloned).catch((e: Error) => setError(e.message));
  };

  const sorted = useMemo(() => (canvases ? [...canvases].sort((a, b) => when(b) - when(a)) : null), [canvases]);
  const pendingKey = useMemo(
    () =>
      (sorted ?? [])
        .filter((c) => c.preview_pending && c.id && !c.preview_url)
        .slice(0, 40)
        .map((c) => c.id as string)
        .join(","),
    [sorted],
  );
  useEffect(() => {
    if (!env || !pendingKey) return;
    let alive = true;
    getCanvasPreviews(env, pendingKey.split(",")).then(
      (r) => alive && setPreviews((prev) => ({ ...prev, ...r.previews })),
      () => undefined, // a picture that does not arrive is a letter tile
    );
    return () => {
      alive = false;
    };
  }, [env, pendingKey]);
  const needle = filter.trim().toLowerCase();
  const shown = useMemo(
    () =>
      sorted && needle
        ? sorted.filter((c) => c.name.toLowerCase().includes(needle) || displayName(c.name).toLowerCase().includes(needle))
        : sorted,
    [sorted, needle],
  );
  const pick = shown ? (shown.find((c) => c.name === picked) ?? shown[0] ?? null) : null;
  const existingNames = useMemo(() => (canvases ? canvases.map((c) => c.name) : null), [canvases]);
  const canvasesDir = env ? (status?.envs?.[env]?.canvases_dir ?? null) : null;

  const signedOut = signedEnvs !== null && signedEnvs.length === 0;
  // Still asking who is signed in, or for the list.
  const loading = !env || sorted === null || shown === null;
  // The rows fade in over their placeholders, when there were any.
  const loadedFade = useLoadedFade(loading && !signedOut);

  // ↑↓ and Enter from the filter field. The wizard leaves keys alone while a
  // field has focus, and moving focus to a row would end the typing.
  const onFilterKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!shown || shown.length === 0) return;
    if (e.key === "Enter" && pick) {
      e.preventDefault();
      onOpen(pick);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const at = pick ? shown.indexOf(pick) : 0;
      const to = (at + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length;
      setPicked(shown[to].name);
      listRef.current?.querySelectorAll('[role="radio"]')[to]?.scrollIntoView({ block: "nearest" });
    }
  };

  // Several signed-in environments: a small switch above the list. Plain
  // pressed buttons, NOT a radiogroup: the wizard's ↑↓ drive the first
  // radiogroup on the screen, and that must be the canvas list.
  const envSwitch =
    signedEnvs && signedEnvs.length > 1 ? (
      <div
        className="inline-flex self-start rounded-lg p-0.5 shadow-[inset_0_0_0_1px_var(--ob-line)]"
        aria-label="Environment"
        role="group"
      >
        {signedEnvs.map((e) => (
          <button
            key={e}
            type="button"
            aria-pressed={e === env}
            onClick={() => setEnv(e)}
            className={cn(
              "h-6 cursor-pointer appearance-none rounded-md border-0 bg-transparent px-2.5 text-[12.5px] [font-family:inherit] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[var(--ob-faint)]",
              e === env ? "bg-[var(--ob-surface)] text-[var(--ob-fg)]" : "text-[var(--ob-muted)] hover:text-[var(--ob-fg)]",
            )}
          >
            {ENV_NAMES[e].tag}
          </button>
        ))}
      </div>
    ) : null;

  const problem = error || statusError;

  let title: ReactNode = "Open your first canvas";
  let lead: ReactNode = undefined;
  let keys: readonly KeyHint[] = [ESC_FINISH];
  let onEnter: (() => void) | null = null;
  let onEscape: (() => void) | null = onFinish;
  let body: ReactNode;

  if (opening) {
    title = `Opening ${displayName(opening.name)}`;
    keys = [];
    onEscape = null; // a clone half done is not left by a key
    const copied = opening.phase !== "copy";
    const synced = opening.phase === "done";
    body = (
      <>
        <ProgressBar value={PHASE_PERCENT[opening.phase]} label={`Opening ${displayName(opening.name)}`} />
        <Rows>
          <Row lead={copied ? <Tick /> : <Spinner size="sm" />} name={`Copied to this ${isMac ? "Mac" : "machine"}`} selected={!copied} />
          <Row
            lead={synced ? <Tick /> : copied ? <Spinner size="sm" /> : <Todo />}
            name="Starting sync"
            selected={copied && !synced}
          />
        </Rows>
      </>
    );
  } else if (signedOut) {
    keys = [{ key: "⏎", label: "sign in" }, ESC_FINISH];
    onEnter = onGoSignIn;
    lead = "Nobody is signed in to Fused on this machine.";
    body = (
      <Actions>
        <PrimaryButton onClick={onGoSignIn}>Go to Sign in</PrimaryButton>
      </Actions>
    );
  } else if (loading && problem) {
    // A failed listing: the `problem` line below says so, and nothing else.
    body = envSwitch;
  } else if (!loading && sorted.length === 0) {
    title = "Start your first canvas";
    keys = [{ key: "⏎", label: "new canvas" }, ESC_FINISH];
    onEnter = () => setCreating(true);
    body = (
      <>
        {envSwitch}
        <Actions>
          <PrimaryButton onClick={() => setCreating(true)}>New canvas</PrimaryButton>
        </Actions>
      </>
    );
  } else {
    // THE LIST, OR ITS PLACEHOLDER IN THE SAME SHAPE (still asking who is
    // signed in, or for the list). A first-run Workbench user's account is
    // most likely a long one, so the placeholder is that: the filter field
    // (the same element, disabled and empty), placeholder rows filling the
    // list's own box, and the Actions row with Open not yet pressable. The
    // list then lands in place and Open stays where it is. A short account's
    // list is shorter than the placeholder (one shift, once per page load:
    // `seen` draws it at once after that).
    const count = sorted?.length ?? 0;
    // A filter that hides every row leaves nothing to choose or open.
    keys = pick ? [{ key: "↑↓", label: "choose" }, { key: "⏎", label: "open" }, ESC_FINISH] : [ESC_FINISH];
    onEnter = pick ? () => onOpen(pick) : null;
    body = (
      <>
        {envSwitch}
        {(loading || count >= FILTER_FROM) && (
          <input
            id="onboarding-canvas-filter"
            // Focus starts here once it works: it already drives ↑↓ and
            // Enter (onFilterKey).
            data-ob-autofocus={loading ? undefined : ""}
            disabled={loading}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={onFilterKey}
            placeholder={loading ? "" : `Find one of ${count}`}
            aria-label="Find a canvas"
            autoComplete="off"
            spellCheck={false}
            className="h-10 w-full rounded-xl border-0 bg-[var(--ob-window)] px-3.5 text-[14px] text-[var(--ob-fg)] [font-family:inherit] shadow-[inset_0_0_0_1px_var(--ob-line)] outline-none placeholder:text-[var(--ob-faint)] focus-visible:shadow-[inset_0_0_0_1px_var(--ob-faint)]"
          />
        )}
        {loading ? (
          <div role="status" aria-label="Loading your canvases" className="contents">
            {/* The list's box, clipped (not scrolled): the rows past it are
                only there to fill it. */}
            <Rows scroll className={cn(LIST_BOX, "overflow-hidden!")}>
              {Array.from({ length: SKELETON_ROWS }, (_, i) => (
                <RowSkeleton key={i} lead={<Thumb name="" url={null} />} />
              ))}
            </Rows>
          </div>
        ) : !shown || shown.length === 0 ? (
          <Line>No canvas matches &ldquo;{filter.trim()}&rdquo;.</Line>
        ) : (
          <div ref={listRef} className="contents">
            <Rows role="radiogroup" label="Your canvases" scroll className={cn(LIST_BOX, loadedFade)}>
              {shown.map((c) => (
                <Row
                  key={c.name}
                  role="radio"
                  selected={c === pick}
                  onClick={() => setPicked(c.name)}
                  lead={<Thumb name={c.name} url={c.preview_url ?? (c.id ? previews[c.id] : null) ?? null} />}
                  name={<span title={c.name}>{displayName(c.name)}</span>}
                />
              ))}
            </Rows>
          </div>
        )}
        <Actions>
          <PrimaryButton disabled={!pick} onClick={() => pick && onOpen(pick)}>
            Open
          </PrimaryButton>
          {/* Last in the row: its arrival with the list moves nothing. */}
          {!loading && <TextLink onClick={() => setCreating(true)}>New canvas</TextLink>}
        </Actions>
      </>
    );
  }

  return (
    <StepFrame title={title} lead={lead} video="canvas" keys={keys} onEnter={onEnter} onEscape={onEscape}>
      {body}
      {/* Last in the column (under the Actions row where there is one), one
          line of it always held: a failed Open lands here, and in a short
          window a line arriving would otherwise shrink the list above and
          lift Open. */}
      {!opening && (
        <Line alert className="min-h-5">
          {problem}
        </Line>
      )}

      {creating && env && (
        <NewCanvasDialog
          envLabel={ENV_NAMES[env].tag}
          canvasesDir={canvasesDir ? contractHome(canvasesDir, home) : null}
          existingNames={existingNames}
          // A throw lands under the dialog's field and leaves it open.
          onCreate={(name) => open(name, true, false)}
          onClose={() => setCreating(false)}
        />
      )}
    </StepFrame>
  );
}
