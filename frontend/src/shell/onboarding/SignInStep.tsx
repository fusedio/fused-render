import type { ReactNode } from "react";
// Workbench track, step 2 — sign in to Fused. The one hard requirement of the
// track, taken first so the last step can list the user's own canvases.
//
// NOTHING NEW IS BUILT HERE: the rows are Preferences › Integrations › Fused
// Workbench's own (shell/settings/accounts.tsx) — the same sign-in line, the
// same settings.toml editor, the same rule that On-prem's sign-in waits for a
// config that names a deployment. Two differences, both about a first run:
// no Log out button, and no switches (an environment is turned ON by using
// it here: signing in to one enables it, where Preferences asks for the
// switch first).
//
// THE STAGE (progress.ts `signin`): complete once either environment vouches
// for a sign-in. The server observes the same from the credentials files, so
// a sign-in done in a terminal moves the pill too.
import { useCallback, useEffect, useRef, useState } from "react";

import {
  ENV_NAMES,
  USER_WORKBENCH_ENVS,
  getCanvasesStatus,
  isWorkbenchEnv,
  type WorkbenchEnv,
} from "@apps/canvases/api";
import { FusedSettingsModal } from "@apps/canvases/FusedSettingsModal";
import { putWorkbenchEnvsEnabled } from "@platform/lib/api";
import { Button } from "@platform/shadcn/ui/button";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import {
  SWITCH_ENVS,
  WorkbenchEnvSignIn,
  enabledEnvsOf,
  hostOf,
  noteWorkbenchAuthChanged,
  reloadWorkbenchShared,
  useWorkbenchShared,
} from "@shell/settings/accounts";

import { reportStage } from "./progress";
import { StepHeader } from "./StepHeader";

function EnvRow({ title, hint, children }: { title: string; hint: ReactNode; children: ReactNode }) {
  return (
    <li className="flex flex-col gap-2 border-t border-border px-4 py-3 first:border-t-0">
      <div>
        <div className="text-sm font-medium">{title}</div>
        <div className="text-xs text-muted-foreground">{hint}</div>
      </div>
      {children}
    </li>
  );
}

export function SignInStep({ eyebrow, onWork }: { eyebrow: ReactNode; onWork: (busy: boolean) => void }) {
  const { status, error: loadError } = useWorkbenchShared();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Each line's own vouched verdict; null until that line has answered.
  const [signed, setSigned] = useState<Partial<Record<WorkbenchEnv | "pinned", boolean>>>({});
  const note = useCallback(
    (key: WorkbenchEnv | "pinned") => (v: boolean) => setSigned((s) => (s[key] === v ? s : { ...s, [key]: v })),
    [],
  );
  // Stable per row: WorkbenchEnvSignIn re-runs its effect on a new callback.
  const [noteProd] = useState(() => note("prod"));
  const [noteCustom] = useState(() => note("custom"));
  const [notePinned] = useState(() => note("pinned"));

  const configured = status?.envs?.custom?.available !== false;
  // FUSED_RENDER_WORKBENCH_ENV pins one environment (a dev server): the
  // server refuses every other, so there is one sign-in, the pinned one's.
  const pinned = status?.locked === true;

  const anySigned = Object.values(signed).some(Boolean);
  const known = Object.keys(signed).length > 0;
  useEffect(() => {
    if (!known) return;
    reportStage("signin", anySigned ? "complete" : "pending", {
      envs: Object.entries(signed)
        .filter(([, v]) => v)
        .map(([k]) => k),
    });
  }, [known, anySigned, signed]);
  // The Sign in button owns the yellow until someone is signed in.
  useEffect(() => onWork(known && !anySigned), [onWork, known, anySigned]);

  // SIGNING IN TO AN ENVIRONMENT TURNS IT ON. Only Fused hosted is on by
  // default (fusedcli `_enabled_envs_from`), and the last step lists canvases
  // from the environments that are on — so someone who signs in to On-prem
  // here (their settings.toml may predate this app) would otherwise reach
  // "nobody is signed in" one step later. Same for hosted on an install where
  // only On-prem was on. One write at a time, each from a fresh read: the
  // write sends the whole list.
  const enablingRef = useRef(false);
  const signedProd = signed.prod === true;
  const signedCustom = signed.custom === true;
  useEffect(() => {
    if (pinned || enablingRef.current || (!signedProd && !signedCustom)) return;
    enablingRef.current = true;
    void (async () => {
      try {
        const enabled = enabledEnvsOf(await getCanvasesStatus());
        const add: WorkbenchEnv[] = USER_WORKBENCH_ENVS.filter(
          (e) => (e === "prod" ? signedProd : signedCustom) && !enabled.includes(e),
        );
        if (add.length > 0) {
          await putWorkbenchEnvsEnabled(SWITCH_ENVS.filter((e) => enabled.includes(e) || add.includes(e)));
          await reloadWorkbenchShared(true);
        }
      } catch (e) {
        setError((e as Error).message);
      } finally {
        enablingRef.current = false;
      }
    })();
  }, [pinned, signedProd, signedCustom]);

  const onConfigSaved = async () => {
    setEditing(false);
    setError(null);
    try {
      await reloadWorkbenchShared(true);
      // custom's `[auth]` may name another credentials file.
      noteWorkbenchAuthChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <StepHeader
        eyebrow={eyebrow}
        title="Sign in to Fused"
        lead="The account you use for Fused Workbench in the browser. Sign-in happens in your browser and stays on this machine."
      />

      {(error || loadError) && <ErrorBanner>{error || loadError}</ErrorBanner>}

      {status && !status.cli_found ? (
        <p className="rounded-xl border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
          The fused CLI is not available in this server&rsquo;s environment, so there is nothing to sign in with yet.
          Install it with <code>pip install &quot;fused-render[fused]&quot;</code> or set{" "}
          <code>FUSED_RENDER_FUSED_BIN</code>, then come back to this step.
        </p>
      ) : (
        <ol className="m-0 flex list-none flex-col rounded-xl border border-border bg-card p-0">
          {!status ? (
            <li className="px-4 py-3 text-sm text-muted-foreground">Checking…</li>
          ) : pinned ? (
            <EnvRow
              title={isWorkbenchEnv(status.workbench_env) ? ENV_NAMES[status.workbench_env].tag : status.workbench_env}
              hint={
                <>
                  Pinned by <code>FUSED_RENDER_WORKBENCH_ENV</code>.
                </>
              }
            >
              <WorkbenchEnvSignIn env={null} locked={false} noLogout onSignedIn={notePinned} />
            </EnvRow>
          ) : (
            <>
              <EnvRow title="Fused hosted" hint={hostOf(status.envs?.prod?.base_url ?? "") || "The Fused cloud"}>
                <WorkbenchEnvSignIn env="prod" locked={false} noLogout onSignedIn={noteProd} />
              </EnvRow>
              <EnvRow title="On-prem" hint="Your company's own Fused deployment. Skip this row if you use Fused hosted.">
                <div className="settings-subrow">
                  <span className="settings-subrow-main">
                    {configured ? (
                      <span className="settings-dot settings-dot-ok">
                        Config points at <code>{hostOf(status.envs.custom.base_url)}</code>
                      </span>
                    ) : (
                      <span className="settings-dot settings-dot-idle">
                        No config yet. Needs a <code>base_url</code> in <code>{status.settings_path}</code>
                      </span>
                    )}
                  </span>
                  <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
                    {configured ? "Edit config" : "Add config"}
                  </Button>
                </div>
                {/* Sign-in only once a deployment is named: before that a
                    custom sign-in is a hosted one under another name. */}
                {configured && <WorkbenchEnvSignIn env="custom" locked={false} noLogout onSignedIn={noteCustom} />}
              </EnvRow>
            </>
          )}
        </ol>
      )}

      {editing && (
        <FusedSettingsModal
          onClose={() => {
            setEditing(false);
            // A save that left no `base_url` keeps the editor open and never
            // reaches `onSaved`; closing after it must still re-read.
            void reloadWorkbenchShared(true);
          }}
          onSaved={() => void onConfigSaved()}
        />
      )}
    </div>
  );
}

/** The environments the last step may list canvases from: the pinned one, or
 *  the ones a person can turn on that are on. */
export function listableEnvs(status: {
  locked: boolean;
  workbench_env: string;
  enabled_envs?: string[];
}): WorkbenchEnv[] {
  if (status.locked) return isWorkbenchEnv(status.workbench_env) ? [status.workbench_env] : [];
  const on = status.enabled_envs ? status.enabled_envs.filter(isWorkbenchEnv) : [...USER_WORKBENCH_ENVS];
  return on.filter((e) => USER_WORKBENCH_ENVS.includes(e));
}
