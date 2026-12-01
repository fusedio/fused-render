// Workbench track, last step — open a first canvas. The track's "First app":
// the user's OWN canvases, newest first, and one click that clones the pick
// to ~/Fused/canvas, arms its sync and lands in the editor. Like the
// composer on the local track it is the only step here that writes anything
// to disk, and the navigation it causes is what completes the wizard
// (OnboardingWizard's unmount on the last step).
//
// It is the Canvases page's own open, in the same order (clone only when
// there is no clone yet — a re-clone would reset local edits — then
// sync/start, then the route), on the same endpoints. What it leaves out is
// everything a catalog has and a first run does not need: previews, search,
// favourites, delete, rename.
//
// THE STAGE (progress.ts `canvas`): complete the moment a canvas is opened
// from here. The server observes the same from the clone folder, so a canvas
// opened from the Canvases page finishes the meter too.
import { useEffect, useMemo, useRef, useState } from "react";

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
import { timeAgo } from "@platform/lib/format";
import { contractHome, useHome } from "@platform/lib/home-path";
import { Input } from "@platform/shadcn/ui/input";
import { navigateUrl } from "@platform/lib/router";
import { Button } from "@platform/shadcn/ui/button";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { cn } from "@platform/lib/utils";
import { useWorkbenchShared } from "@shell/settings/accounts";

import { StepFrame, TextLink, useWizard } from "./frame";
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

/** Past this many canvases the list gets a filter box; under it, a box over
 *  five rows is one more thing to read. */
const FILTER_FROM = 8;

/** The canvas's preview picture, or its initial on a tile when it has none
 *  (or the picture fails to load) — the Canvases page's own fallback. */
function Thumb({ name, url }: { name: string; url: string | null }) {
  const [ok, setOk] = useState(true);
  return (
    <span
      aria-hidden
      className="grid h-10 w-14 shrink-0 place-items-center overflow-hidden rounded-md border border-border bg-muted text-sm font-semibold text-muted-foreground uppercase"
    >
      {url && ok ? (
        <img src={url} alt="" className="size-full object-cover" onError={() => setOk(false)} />
      ) : (
        name.slice(0, 1)
      )}
    </span>
  );
}

export function CanvasStep() {
  const { goTo, finish } = useWizard();
  // Back to the Sign in step — the only fix for "nobody is signed in".
  const onGoSignIn = () => goTo("signin");
  const { status, error: statusError } = useWorkbenchShared();
  const home = useHome();
  // The environments with a sign-in behind them, in order; null = not known
  // yet. `logged_in` is per environment, so each is asked on its own.
  const [signedEnvs, setSignedEnvs] = useState<WorkbenchEnv[] | null>(null);
  const [env, setEnv] = useState<WorkbenchEnv | null>(null);
  const [canvases, setCanvases] = useState<CanvasEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState("");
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
    setCanvases(null);
    setError(null);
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
          // signed in", and the row below says where to fix that.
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

  const open = async (name: string, make: boolean, cloned: boolean) => {
    if (!env) return;
    if (make) await createCanvas(env, name);
    // Clone only the first time: a pull over an existing clone resets it to
    // the remote state, and it may hold edits not pushed yet.
    if (!cloned) await cloneCanvas(env, name);
    await startSyncForOpen(env, name);
    reportStage("canvas", "complete", { via: "wizard", env, created: make });
    navigateUrl(canvasWorkspacePath(env, name));
  };

  const onOpen = async (c: CanvasEntry) => {
    setBusy(c.name);
    setError(null);
    try {
      await open(c.name, false, c.cloned);
    } catch (e) {
      setError((e as Error).message);
      setBusy(null);
    }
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
  const existingNames = useMemo(() => (canvases ? canvases.map((c) => c.name) : null), [canvases]);
  const canvasesDir = env ? (status?.envs?.[env]?.canvases_dir ?? null) : null;

  const signedOut = signedEnvs !== null && signedEnvs.length === 0;

  return (
    <StepFrame
      title="Open your first canvas"
      lead="Pick one to open. It opens in the editor here, with Claude Code beside it, and what you change is saved back to the same canvas."
      video="canvas"
      // The last step: the wizard's Enter would be "finish", and finishing
      // here without opening anything must be a deliberate click.
      keys={[{ key: "esc", label: "skip" }]}
      onEnter={null}
    >
      {(error || statusError) && <ErrorBanner>{error || statusError}</ErrorBanner>}

      {signedEnvs && signedEnvs.length > 1 && (
        <div className="flex items-center gap-1" role="tablist" aria-label="Environment">
          {signedEnvs.map((e) => (
            <Button
              key={e}
              role="tab"
              aria-selected={e === env}
              variant={e === env ? "secondary" : "ghost"}
              size="sm"
              onClick={() => setEnv(e)}
            >
              {ENV_NAMES[e].tag}
            </Button>
          ))}
        </div>
      )}

      {sorted && sorted.length >= FILTER_FROM && (
        <Input
          id="onboarding-canvas-filter"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={`Find one of your ${sorted.length} canvases`}
          aria-label="Find a canvas"
        />
      )}

      <ol className="m-0 flex max-h-[23rem] list-none flex-col overflow-y-auto rounded-xl border border-border bg-card p-0">
        {signedOut ? (
          <li className="flex items-center justify-between gap-4 px-4 py-3">
            <div>
              <div className="text-sm font-medium">Sign in to see your canvases</div>
              <div className="text-xs text-muted-foreground">Nobody is signed in to Fused on this machine yet.</div>
            </div>
            <Button variant="accent" size="sm" onClick={onGoSignIn}>
              Go to Sign in
            </Button>
          </li>
        ) : !env || sorted === null || shown === null ? (
          !error && <li className="px-4 py-3 text-sm text-muted-foreground">Loading your canvases…</li>
        ) : sorted.length === 0 ? (
          <li className="px-4 py-3 text-sm text-muted-foreground">
            Your account has no canvases yet. Start with an empty one below.
          </li>
        ) : shown.length === 0 ? (
          <li className="px-4 py-3 text-sm text-muted-foreground">No canvas matches &ldquo;{filter.trim()}&rdquo;.</li>
        ) : (
          <>
            {shown.map((c, i) => {
              const n = c.n_code_udfs ?? c.n_udfs;
              const ago = timeAgo(when(c));
              const facts = [n != null ? `${n} UDF${n === 1 ? "" : "s"}` : null, ago ? `edited ${ago}` : null].filter(Boolean);
              return (
                <li key={c.name} className="flex items-center justify-between gap-4 border-t border-border px-4 py-3 first:border-t-0">
                  <div className="flex min-w-0 items-center gap-3">
                    <Thumb name={c.name} url={c.preview_url ?? (c.id ? previews[c.id] : null) ?? null} />
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium" title={c.name}>
                        {displayName(c.name)}
                      </div>
                      {facts.length > 0 && <div className="text-xs text-muted-foreground">{facts.join(" · ")}</div>}
                    </div>
                  </div>
                  <Button
                    // The newest canvas is the suggestion — until a filter
                    // says what the reader is actually after.
                    variant={i === 0 && !needle ? "accent" : "outline"}
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void onOpen(c)}
                  >
                    {busy === c.name ? "Opening…" : "Open"}
                  </Button>
                </li>
              );
            })}
          </>
        )}
      </ol>

      {/* Outside the list: under a long listing it would sit below the
          scroll, and "start from nothing" must not be the hidden option. */}
      {env && sorted !== null && (
        <div className={cn("flex items-center justify-between gap-4 rounded-xl border border-border px-4 py-3")}>
          <div>
            <div className="text-sm font-medium">Start with an empty canvas</div>
            <div className="text-xs text-muted-foreground">
              A new canvas in your account, opened here. Describe what you want and Claude Code builds it.
            </div>
          </div>
          <Button
            variant={sorted.length === 0 ? "accent" : "outline"}
            size="sm"
            disabled={busy !== null}
            onClick={() => setCreating(true)}
          >
            New canvas
          </Button>
        </div>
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
      <TextLink onClick={() => finish("complete")}>Finish without a canvas</TextLink>
    </StepFrame>
  );
}
