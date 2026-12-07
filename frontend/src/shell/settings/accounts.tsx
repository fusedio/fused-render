// Accounts: every service this app signs in to, in one place. Agent sign-in
// (Claude Code, Copilot) stays with each agent's health under Coding agents,
// where the fix for a broken install sits beside it; a pointer row here finds it.
//
// NO TOKEN PASSES THROUGH THIS FILE in either direction. Each sign-in starts
// the provider's own login (the fused CLI's browser login; huggingface_hub's
// device-code flow), the provider stores the result, and these rows only read
// "signed in / as whom". Each POLLS only while a login it started is in flight
// — the wait is a person finishing a browser round trip — and is otherwise idle.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  FIXED_WORKBENCH_ENVS,
  LEGACY_ENV,
  STAFF_WORKBENCH_ENVS,
  USER_WORKBENCH_ENVS,
  cancelLogin,
  envInfo,
  isEnvSlug,
  isKnownEnv,
  loginBusyEnvOf,
  loginOutcome,
  getCanvasesStatus,
  sameLoginStore,
  getWhoami,
  logout,
  signingInText,
  startLogin,
  type CanvasesStatus,
  type WorkbenchEnv,
} from "@apps/canvases/api";
import { DeploymentDialog } from "@apps/canvases/DeploymentDialog";
import { EnvChip, useWorkbenchEnvs } from "@apps/canvases/EnvChip";
import { FusedSettingsModal } from "@apps/canvases/FusedSettingsModal";
import { publishCanvasesEnabled } from "@apps/canvases/feature-flag";
import {
  cancelHfLogin,
  getHfAuth,
  getPrefs,
  hfLogout,
  putCanvasesEnabled,
  putWorkbenchEnv,
  putWorkbenchEnvsEnabled,
  startHfLogin,
  type HfAuth,
} from "@platform/lib/api";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { GitHubSignIn } from "@platform/ui/GitHubSignIn";
import { getGithubStatus, type GithubStatus } from "@platform/lib/github-setup";
import { Button } from "@platform/shadcn/ui/button";
import { RowSwitch, SettingRow, SettingSelect, usePrefWrite, type PrefControlProps } from "./SettingRow";

const FUSED_LOGIN_POLL_MS = 1500;

// FUSED WORKBENCH (Preferences > Integrations > Fused Workbench): one row per environment a
// person can turn on — Fused prod (prod) and On-prem (custom) — each a
// switch. The internal ones (Unstable, Staging) get the same row, but only
// for a Fused employee signed in to Fused prod (fusedcli.is_staff; the
// registry leaves their rows out otherwise); they ride that sign-in, so
// they carry no sign-in line of their own. An environment that is on shows its own sign-in line under
// the switch; Custom shows its config line first, and its sign-in unlocks
// once ~/.fused/settings.toml names a deployment. The switches write
// `workbench_envs_enabled` (PUT /api/prefs): the canvas catalog's environment
// picker offers only the environments turned on, and is not drawn when there
// is one. Turning an environment off signs nothing out and stops no sync.
//
// The three rows are three components (the registry draws one per id), so
// what they share lives in a small module store: the env-less status (which
// are on, the pin, the CLI, custom's config) and a counter bumped when any
// row's sign-in state changes — prod and unstable share one `fused login`
// store, so signing in on one row is news for the other.
interface WorkbenchShared {
  status: CanvasesStatus | null;
  error: string | null;
  authGen: number;
  /** A switch's write is on the wire. Shared, because each write sends the
   *  whole list: two rows toggled at once would each send a list without the
   *  other's change. */
  toggling: boolean;
}
let workbenchShared: WorkbenchShared = { status: null, error: null, authGen: 0, toggling: false };
const workbenchListeners = new Set<() => void>();
let workbenchLoading: Promise<void> | null = null;

function setWorkbenchShared(patch: Partial<WorkbenchShared>) {
  workbenchShared = { ...workbenchShared, ...patch };
  workbenchListeners.forEach((fn) => fn());
}

// Bumped by every read that must be newer than a write: an answer that left
// before it is dropped rather than stored over the write's result.
let workbenchGen = 0;

/** Read the shared status. `afterWrite` is the read that follows a change (a
 *  switch, a config save): it never rides a read already on the wire, which
 *  may have left before the change and would put the old list back. */
export function reloadWorkbenchShared(afterWrite = false): Promise<void> {
  if (workbenchLoading && !afterWrite) return workbenchLoading;
  const gen = afterWrite ? ++workbenchGen : workbenchGen;
  const p = getCanvasesStatus()
    .then((status) => {
      if (gen === workbenchGen) setWorkbenchShared({ status, error: null });
    })
    .catch((e: Error) => {
      if (gen === workbenchGen) setWorkbenchShared({ error: e.message });
    })
    .finally(() => {
      if (workbenchLoading === p) workbenchLoading = null;
    });
  workbenchLoading = p;
  return p;
}

const subscribeWorkbench = (fn: () => void) => {
  workbenchListeners.add(fn);
  return () => {
    workbenchListeners.delete(fn);
  };
};

export function useWorkbenchShared(): WorkbenchShared {
  const shared = useSyncExternalStore(subscribeWorkbench, () => workbenchShared);
  useEffect(() => {
    // Every mount re-reads: the page may have been away while a pin, the
    // config file or another window's toggle changed the answer.
    void reloadWorkbenchShared();
  }, []);
  return shared;
}

/** Every environment with a switch, in the order a write lists them: the
 *  fixed four, then each named deployment in file order. A write sends the
 *  whole list, so one built without the deployments would switch them off. */
export const switchEnvsOf = (s: CanvasesStatus | null): WorkbenchEnv[] => [
  ...FIXED_WORKBENCH_ENVS,
  ...(s?.deployments ?? []).filter((k) => !FIXED_WORKBENCH_ENVS.includes(k)),
];

/** The environments turned on, as the server resolved them (the internal
 *  ones are in the list only for a Fused employee). An older server answers
 *  without the list: the two everyone has count as on then. */
export const enabledEnvsOf = (s: CanvasesStatus): WorkbenchEnv[] =>
  s.enabled_envs ? s.enabled_envs.filter((e) => isKnownEnv(s, e)) : [...USER_WORKBENCH_ENVS];

export const hostOf = (url: string): string => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
};

/** A sign-in changed outside a sign-in line (a config save that points the
 *  custom env at another credentials file): every line re-reads. */
export function noteWorkbenchAuthChanged(): void {
  setWorkbenchShared({ authGen: workbenchShared.authGen + 1 });
}

/** One environment's switch: whether it is on, whether it is the last one
 *  on (switching that off is Fused Workbench off), and the write. Shared by
 *  the fixed rows and the deployment rows — one store, one in-flight write,
 *  one list. */
function useWorkbenchToggle(env: WorkbenchEnv, onChange: PrefControlProps["onChange"]) {
  const { status } = useWorkbenchShared();
  const [error, setError] = useState<string | null>(null);
  const enabled = status ? enabledEnvsOf(status) : [];
  const on = enabled.includes(env);
  const internal = STAFF_WORKBENCH_ENVS.includes(env);
  // The last of the ones everyone has (the fixed two and every deployment):
  // an internal one never counts, and switching one off is never "Workbench off".
  const lastOn = on && !internal && enabled.filter((e) => !STAFF_WORKBENCH_ENVS.includes(e)).length === 1;

  const onToggle = async (next: boolean) => {
    if (!status || workbenchShared.toggling) return;
    setWorkbenchShared({ toggling: true });
    setError(null);
    try {
      if (!next && lastOn) {
        // BOTH OFF IS WORKBENCH OFF (owner, 2026-11-26): the last environment
        // is not switched off — Fused Workbench is, and this environment
        // stays the one on for when it comes back. The list is never empty.
        const saved = await putCanvasesEnabled(false);
        publishCanvasesEnabled(saved.canvases.enabled);
        onChange(saved);
        return;
      }
      // From the freshest status: a deployment added since this row drew
      // must stay in the list.
      const current = workbenchShared.status ?? status;
      const now = enabledEnvsOf(current);
      const want = switchEnvsOf(current).filter((e) => (e === env ? next : now.includes(e)));
      const saved = await putWorkbenchEnvsEnabled(want);
      // The page's own copy too: the proxy row under On-prem shows with it.
      onChange(saved);
      // The write's own answer first: if the read below fails, the next
      // switch must still build its list from what is now stored.
      const confirmed = saved.workbench?.enabled;
      if (confirmed && workbenchShared.status) {
        workbenchGen += 1;
        setWorkbenchShared({ status: { ...workbenchShared.status, enabled_envs: confirmed } });
      }
      await reloadWorkbenchShared(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setWorkbenchShared({ toggling: false });
    }
  };
  return { on, lastOn, internal, error, onToggle };
}

/** The legacy custom row is drawn only while it means something: it is on,
 *  the settings file's top level names a deployment, or clones of it are on
 *  disk. Anyone else adds a named deployment instead. */
export const legacyCustomShown = (s: CanvasesStatus): boolean => {
  const c = s.envs?.[LEGACY_ENV];
  // Copied into `[envs.custom]`: an ordinary deployment row in the list.
  if (c?.kind === "deployment") return false;
  if (!c) return enabledEnvsOf(s).includes(LEGACY_ENV);
  return enabledEnvsOf(s).includes(LEGACY_ENV) || c.available || c.cloned_count > 0;
};

function WorkbenchEnvRow({ env, prefs, onChange }: { env: WorkbenchEnv } & PrefControlProps) {
  const { status, error: loadError, toggling: busy } = useWorkbenchShared();
  const { on, lastOn, internal, error, onToggle } = useWorkbenchToggle(env, onChange);
  const [editing, setEditing] = useState(false);
  const id = `workbench-${env}`;

  const enabled = status ? enabledEnvsOf(status) : [];
  const pinned = status?.locked === true;

  // The staff verdict comes from a whoami (a sign-in on this page, or the
  // server's background check), after the page read its preferences: when
  // the status disagrees with them, re-read so the internal rows appear (or
  // go) without a reload. One row does it, once per verdict.
  const staff = status?.staff;
  const staffSeenRef = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    if (env !== "prod" || staff === undefined || staffSeenRef.current === staff) return;
    staffSeenRef.current = staff;
    if (staff !== (prefs.workbench?.staff === true)) void getPrefs().then(onChange, () => {});
  }, [env, staff, prefs.workbench?.staff, onChange]);
  const configured = env !== LEGACY_ENV || status?.envs?.[LEGACY_ENV]?.available !== false;

  // FUSED_RENDER_WORKBENCH_ENV pins an environment that is none of the three
  // (stg, dev, a PR): every switch is off and locked, and the Production row
  // carries the one sign-in there is, the pinned environment's.
  const pinnedElsewhere = pinned && enabled.length === 0 && env === "prod";

  // The legacy On-prem row stands aside for named deployments (Add
  // deployment) unless it is in use.
  if (env === LEGACY_ENV && status && !legacyCustomShown(status)) return null;

  return (
    <SettingRow
      id={id}
      off={!!status && !on}
      status={
        !status ? (
          loadError ? undefined : "Checking…"
        ) : (pinned && on) || pinnedElsewhere ? (
          <>
            Pinned to <b>{status.workbench_env}</b> by <code>FUSED_RENDER_WORKBENCH_ENV</code>.
          </>
        ) : env === LEGACY_ENV ? (
          <>
            {configured ? `${hostOf(status.envs?.[LEGACY_ENV]?.base_url ?? "")} · ` : ""}
            <code>base_url</code> at the top of ~/.fused/settings.toml
          </>
        ) : (
          hostOf(status.envs?.[env]?.base_url ?? "")
        )
      }
      control={
        status ? (
          <RowSwitch
            id={id}
            checked={on}
            disabled={busy || pinned || !prefs.canvases?.enabled}
            title={
              pinned
                ? "Pinned by FUSED_RENDER_WORKBENCH_ENV"
                : lastOn
                  ? "Switching this off turns Fused Workbench off"
                  : undefined
            }
            onChange={(v) => void onToggle(v)}
          />
        ) : undefined
      }
    >
      {(error || loadError) && <ErrorBanner>{error || loadError}</ErrorBanner>}
      {status && on && !status.cli_found && <CliMissingLine />}
      {status && on && status.cli_found && env === LEGACY_ENV && (
        <div className="settings-subrow">
          <span className="settings-subrow-main">
            {configured ? (
              <span className="settings-dot settings-dot-ok">
                Config points at <code>{hostOf(status.envs[LEGACY_ENV]?.base_url ?? "")}</code>
              </span>
            ) : (
              <span className="settings-dot settings-dot-idle">
                No config yet. Needs a <code>base_url</code> in <code>{status.settings_path}</code>
              </span>
            )}
          </span>
          <Button variant={configured ? "outline" : "accent"} size="sm" onClick={() => setEditing(true)}>
            {configured ? "Edit config" : "Add config"}
          </Button>
        </div>
      )}
      {status && on && status.cli_found && !internal && <WorkbenchEnvSignIn env={env} locked={!configured} />}
      {status && pinnedElsewhere && status.cli_found && <WorkbenchEnvSignIn env={null} locked={false} />}
      {editing && (
        <FusedSettingsModal
          onClose={() => {
            setEditing(false);
            // A save that left no `base_url` keeps the editor open and never
            // reaches `onSaved`; closing after it must still re-read.
            void reloadWorkbenchShared(true);
          }}
          onSaved={() => {
            setEditing(false);
            // The deployment may have changed under a signed-in line: custom's
            // `[auth]` can name another credentials file.
            void reloadWorkbenchShared(true).then(() =>
              setWorkbenchShared({ authGen: workbenchShared.authGen + 1 }),
            );
          }}
        />
      )}
    </SettingRow>
  );
}

function CliMissingLine() {
  return (
    <div className="settings-subrow">
      <span className="settings-subrow-main">
        The fused CLI is not available in this server&rsquo;s environment. Install it with{" "}
        <code>pip install &quot;fused-render[fused]&quot;</code> or set <code>FUSED_RENDER_FUSED_BIN</code>.
      </span>
    </div>
  );
}

/** The fused CLI predates named deployments (`status.named_envs_supported`). */
function CliOutdatedLine() {
  return (
    <div className="settings-subrow">
      <span className="settings-subrow-main">
        <span className="settings-dot settings-dot-warn">
          Named deployments need a newer fused CLI. Update it with{" "}
          <code>pip install -U &quot;fused-render[fused]&quot;</code>.
        </span>
      </span>
    </div>
  );
}

// NAMED DEPLOYMENTS: one row per `[envs.<key>]` table in
// ~/.fused/settings.toml (`status.deployments`, in file order, valid or not),
// each the fixed rows' twin — the switch writes the same list, the sign-in
// line is the same machine — plus its chip, its key, an Edit button (the
// Add/Edit dialog, which also removes) and its config problem. Under them,
// Add deployment and the raw file editor.
function DeploymentRow({
  env,
  prefs,
  onChange,
  onEdit,
}: { env: WorkbenchEnv; onEdit: () => void } & PrefControlProps) {
  const { status, toggling: busy } = useWorkbenchShared();
  const { on, lastOn, error, onToggle } = useWorkbenchToggle(env, onChange);
  const id = `workbench-env-${env}`;
  const entry = status?.envs?.[env];
  const info = envInfo(env, status);
  const supported = status?.named_envs_supported !== false;
  const pinned = status?.locked === true;
  const problem = entry?.problem ?? null;
  const usable = !!entry?.available && supported && !problem;
  return (
    <SettingRow
      id={id}
      entry={{
        id,
        group: "integrations",
        section: "Fused Workbench",
        label: info.label,
        description: "",
        child: true,
        keywords: `${env} ${info.host} deployment on-prem fused workbench sign in`,
      }}
      off={!!status && !on}
      labelLead={<EnvChip env={env} status={status} />}
      labelAside={<code className="text-[12px] font-normal text-[var(--fg-muted)]">{env}</code>}
      status={
        <>
          {info.host || "No URL"}
          {entry?.embed_proxy ? " · through a local proxy" : ""}
        </>
      }
      control={
        <>
          <Button variant="outline" size="sm" onClick={onEdit}>
            Edit
          </Button>
          <RowSwitch
            id={id}
            checked={on}
            disabled={busy || pinned || !prefs.canvases?.enabled || !supported}
            title={
              pinned
                ? "Pinned by FUSED_RENDER_WORKBENCH_ENV"
                : !supported
                  ? "Needs a newer fused CLI"
                  : lastOn
                    ? "Switching this off turns Fused Workbench off"
                    : undefined
            }
            onChange={(v) => void onToggle(v)}
          />
        </>
      }
    >
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {problem && (
        <ErrorBanner>
          {env}: {problem}
        </ErrorBanner>
      )}
      {status && on && !status.cli_found && <CliMissingLine />}
      {status && on && status.cli_found && supported && !problem && (
        <WorkbenchEnvSignIn env={env} locked={!usable} lockedTitle="Fix the deployment's settings first" />
      )}
    </SettingRow>
  );
}

/** After a deployment was added, edited or removed: the status (rows, chips)
 *  and the prefs (a new key is turned on, which the registry's rows read). */
async function afterDeploymentChange(onChange: PrefControlProps["onChange"]): Promise<void> {
  await reloadWorkbenchShared(true);
  noteWorkbenchAuthChanged();
  try {
    onChange(await getPrefs());
  } catch {
    // The rows already follow the status; the prefs catch up on the next read.
  }
}

export function WorkbenchDeploymentsControl({ prefs, onChange }: PrefControlProps) {
  const { status, error: loadError } = useWorkbenchShared();
  // A workbench's Connect Fused Render link lands here as
  // `?add-deployment=<setup>` (deeplink.py): the Add dialog opens on it, and
  // the param is dropped so a reload does not open it again.
  const [dialog, setDialog] = useState<{ key: string | null; setup?: string } | null>(() => {
    const setup = new URLSearchParams(window.location.search).get("add-deployment");
    if (!setup) return null;
    const url = new URL(window.location.href);
    url.searchParams.delete("add-deployment");
    window.history.replaceState(window.history.state, "", url.toString());
    return { key: null, setup: `fused-render://open?deployment=${setup}` };
  });
  const [editingFile, setEditingFile] = useState(false);
  const keys = status?.deployments ?? [];
  const supported = status?.named_envs_supported !== false;
  return (
    <>
      <SettingRow
        id="workbench-deployments"
        status={
          !status
            ? loadError
              ? undefined
              : "Checking…"
            : keys.length === 0
              ? "Your company's own Fused. Add one by its URL."
              : "Your company's own Fused. Each has its own sign-in and canvases."
        }
        control={
          <>
            <Button
              variant="accent"
              size="sm"
              disabled={!status || !supported || !prefs.canvases?.enabled}
              title={!supported ? "Needs a newer fused CLI" : undefined}
              onClick={() => setDialog({ key: null })}
            >
              Add deployment
            </Button>
            <Button variant="outline" size="sm" disabled={!status} onClick={() => setEditingFile(true)}>
              Edit file
            </Button>
          </>
        }
      >
        {status && !supported && <CliOutdatedLine />}
      </SettingRow>
      {keys.map((k) => (
        <DeploymentRow key={k} env={k} prefs={prefs} onChange={onChange} onEdit={() => setDialog({ key: k })} />
      ))}
      {dialog && (
        <DeploymentDialog
          envKey={dialog.key}
          status={status}
          initialSetup={dialog.setup}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            void afterDeploymentChange(onChange);
          }}
          onRemoved={() => {
            setDialog(null);
            void afterDeploymentChange(onChange);
          }}
        />
      )}
      {editingFile && (
        <FusedSettingsModal
          wholeFile
          onClose={() => {
            setEditingFile(false);
            void reloadWorkbenchShared(true);
          }}
          onSaved={() => {
            setEditingFile(false);
            void afterDeploymentChange(onChange);
          }}
        />
      )}
    </>
  );
}

// One environment's sign-in line: the `fused login` store that environment
// reads (prod and unstable share one; custom has its own `[auth]`). Log out
// also stops canvas sync — said in the button's title, the one consequence a
// reader would not expect. `locked` is custom with no config: a sign-in then
// would be a hosted-prod sign-in under another name, so the button waits.
// `env` null is the env-less login: the server answers in its auth env.
//
// THE MACHINE IS A HOOK, the row below is one drawing of it: the first-run
// wizard's Sign in step (shell/onboarding/SignInStep) draws the same machine
// as a first-run screen, so there is one sign-in flow and two looks.
export function useWorkbenchSignIn(env: WorkbenchEnv | null, locked: boolean) {
  const { authGen, status: shared } = useSyncExternalStore(subscribeWorkbench, () => workbenchShared);
  const [status, setStatus] = useState<CanvasesStatus | null>(null);
  const [handle, setHandle] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loggingIn, setLoggingIn] = useState(false);
  // The raw poll tick's sign-in address (the "browser did not open?" link).
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loginStampRef = useRef<number | null>(null);
  const loginStartedRef = useRef<number | null>(null);
  const aliveRef = useRef(true);
  // Reads overlap (mount, focus, after a logout): only the newest may write,
  // or a read that left while signed in lands over the signed-out one.
  const refreshGenRef = useRef(0);

  const refresh = useCallback(async () => {
    const gen = ++refreshGenRef.current;
    const current = () => aliveRef.current && gen === refreshGenRef.current;
    let s = await getCanvasesStatus(env);
    if (!current()) return s;
    if (s.logged_in && !locked) {
      // `logged_in` is the credentials FILE existing; whoami tells a live
      // store from a dead one. A 401 is DOWNGRADED to signed-out before
      // anything is shown — the Canvases page's verdict — so the line offers
      // Sign in rather than a Log out that would change nothing.
      try {
        const who = await getWhoami(env ?? undefined);
        if (!current()) return s;
        // The email when the account has one: it is what decides whether
        // unstable joins the Canvases picker, so it is what the line shows.
        setHandle(who.email || who.handle);
      } catch (e) {
        if (!current()) return s;
        setHandle(null);
        if ((e as Error & { status?: number }).status === 401) {
          s = { ...s, logged_in: false };
        } else {
          // A blip, not a verdict: still signed in, just nameless for now.
          setError((e as Error).message);
        }
      }
    } else {
      setHandle(null);
    }
    setStatus(s);
    // The whoami above is what settles whether this is a Fused employee's
    // sign-in: the shared status is re-read so the internal rows follow it.
    if (env === "prod") void reloadWorkbenchShared(true);
    return s;
  }, [env, locked]);

  // Also re-read when another row's sign-in changed (`authGen`).
  useEffect(() => {
    aliveRef.current = true;
    refresh().catch((e) => aliveRef.current && setError((e as Error).message));
    return () => {
      aliveRef.current = false;
    };
  }, [refresh, authGen]);

  // The shared status is re-read too: its `login_env` is what holds every
  // OTHER sign-in button while this one's browser round trip is out.
  const announce = () => {
    setWorkbenchShared({ authGen: workbenchShared.authGen + 1 });
    void reloadWorkbenchShared(true);
  };

  // Coming back to the window re-reads: a sign-in finishes in the browser,
  // and one started on a row since switched off (or in another window, or a
  // terminal) has nobody polling for it here.
  useEffect(() => {
    const onFocus = () => {
      refresh().catch(() => undefined);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  // Ends when the credentials file's stamp changes (a completed login), or
  // when the browser child exits without one (closed tab, denied).
  useEffect(() => {
    if (!loggingIn) return;
    let cancelled = false;
    // Set once the completed login is seen, so later ticks neither re-run
    // the completion nor fall into the "child gone" branch.
    let completing = false;
    const timer = window.setInterval(() => {
      if (completing) return;
      void getCanvasesStatus(env)
        .then((s) => {
          if (cancelled || completing) return;
          setLoginUrl(s.login_url ?? null);
          if (s.logged_in && s.creds_stamp !== loginStampRef.current) {
            // `loggingIn` drops only AFTER `refresh` wrote the vouched status:
            // dropping it first showed an enabled Sign in for the round trip.
            completing = true;
            setError(null);
            refresh()
              .catch((e) => !cancelled && setError((e as Error).message))
              .finally(() => {
                if (cancelled) return;
                setLoggingIn(false);
                // The other sign-in lines re-read too.
                announce();
              });
          } else if (!s.login_in_flight) {
            setLoggingIn(false);
            setError(loginOutcome(loginStartedRef.current));
            void reloadWorkbenchShared(true);
          }
        })
        .catch(() => undefined); // a blip mid-login is not worth a banner
    }, FUSED_LOGIN_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [loggingIn, env, refresh]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // ONE SIGN-IN AT A TIME (every tenant calls back on the same localhost
  // ports): the server answers 409 `login_busy` naming the env whose sign-in
  // is out, said here in its words.
  const onLogin = () =>
    act(async () => {
      loginStampRef.current = status?.creds_stamp ?? null;
      setLoginUrl(null);
      try {
        await startLogin(env);
      } catch (e) {
        const other = loginBusyEnvOf(e);
        if (other) {
          void reloadWorkbenchShared(true);
          throw new Error(signingInText(other, workbenchShared.status));
        }
        throw e;
      }
      loginStartedRef.current = Date.now();
      setLoggingIn(true);
      // The other rows learn this one's sign-in is out (`login_env`).
      void reloadWorkbenchShared(true);
    });

  // Drop `loggingIn` FIRST: once the child is cancelled a still-armed tick
  // would report "Sign-in was not completed" for a cancel the reader asked for.
  const onCancel = () =>
    act(async () => {
      setLoggingIn(false);
      await cancelLogin();
      void reloadWorkbenchShared(true);
    });

  const onLogout = () =>
    act(async () => {
      await logout(env);
      // This line first, while the button is still held; then the others.
      await refresh();
      announce();
    });

  const signedIn = !!status?.logged_in && !locked;
  // Another env's sign-in is out (the shared status's `login_env`): this one
  // waits. Prod and unstable share one store, so an unstable sign-in is not
  // another's for the prod line, and the env-less line waits on nobody.
  const loginEnv = shared?.login_env ?? null;
  const waitingOn = !loggingIn && env && loginEnv && !sameLoginStore(loginEnv, env) ? loginEnv : null;
  // Nobody here announces the end of ANOTHER line's sign-in (a terminal, a
  // window, a timeout): while waiting on one, re-read the shared status so
  // this Sign in comes back by itself. Rows share the in-flight read.
  useEffect(() => {
    if (!waitingOn) return;
    const timer = window.setInterval(() => void reloadWorkbenchShared(), FUSED_LOGIN_POLL_MS);
    return () => window.clearInterval(timer);
  }, [waitingOn]);
  return { status, handle, signedIn, loggingIn, loginUrl, busy, error, waitingOn, shared, onLogin, onCancel, onLogout };
}

/** One environment's sign-in line (any env: the fixed ones and every named
 *  deployment). `locked`: the env is not usable yet (custom with no config,
 *  a deployment with a problem); `lockedTitle` says why. */
export function WorkbenchEnvSignIn({
  env,
  locked,
  lockedTitle = "Add the config first",
}: {
  env: WorkbenchEnv | null;
  locked: boolean;
  lockedTitle?: string;
}) {
  const { status, handle, signedIn, loggingIn, loginUrl, busy, error, waitingOn, shared, onLogin, onCancel, onLogout } =
    useWorkbenchSignIn(env, locked);
  return (
    <>
      <div className="settings-subrow">
        <span className="settings-subrow-main">
          {!status ? (
            error ? null : "Checking…"
          ) : loggingIn ? (
            <>
              Complete the sign-in in the browser window that just opened.
              {loginUrl && (
                <>
                  {" "}No window?{" "}
                  <a href={loginUrl} target="_blank" rel="noreferrer">
                    Open the sign-in page
                  </a>
                  .
                </>
              )}
            </>
          ) : signedIn ? (
            <span className="settings-dot settings-dot-ok">Signed in{handle ? <> as <b>{handle}</b></> : null}</span>
          ) : waitingOn ? (
            <span className="settings-dot settings-dot-warn">{signingInText(waitingOn, shared)}</span>
          ) : (
            <span className="settings-dot settings-dot-idle">Not signed in</span>
          )}
        </span>
        {!status ? null : loggingIn ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void onCancel()}>
            Cancel
          </Button>
        ) : signedIn ? (
          <Button
            variant="destructive"
            size="sm"
            disabled={busy}
            title="Sign out of Fused on this machine. Canvas sync stops until you sign in again."
            onClick={() => void onLogout()}
          >
            Log out
          </Button>
        ) : (
          <Button
            variant={locked || waitingOn ? "outline" : "accent"}
            size="sm"
            disabled={busy || locked || !!waitingOn}
            title={locked ? lockedTitle : waitingOn ? "One sign-in at a time" : undefined}
            onClick={() => void onLogin()}
          >
            Sign in
          </Button>
        )}
      </div>
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </>
  );
}

/** The "Fused" heading over prod and the internal environments. */
export const WorkbenchHostedHeading = () => <SettingRow id="workbench-hosted" />;
export const WorkbenchProdControl = (props: PrefControlProps) => <WorkbenchEnvRow env="prod" {...props} />;
export const WorkbenchCustomControl = (props: PrefControlProps) => <WorkbenchEnvRow env="custom" {...props} />;
export const WorkbenchUnstableControl = (props: PrefControlProps) => <WorkbenchEnvRow env="unstable" {...props} />;
export const WorkbenchStagingControl = (props: PrefControlProps) => <WorkbenchEnvRow env="staging" {...props} />;

// DEFAULT ENVIRONMENT (owner, 2026-12-01): the one writer of `workbench_env`.
// The canvas catalog's picker used to write it on every pick, which moved
// the `fused` command line's env, sharing's target and S3's buckets (a full
// re-sync) as a side effect of browsing; the pick is now that page's own
// view state (apps/canvases/Canvases.tsx). The registry draws this row only
// with two or more environments on (`hasEnvChoice`), from the page's prefs,
// which the switches above update with each write's answer — so it comes and
// goes as they are toggled. Open S3 pages follow the write through the prefs
// broadcast (shell/home/data.ts `useS3Buckets`).
export function WorkbenchDefaultControl({ prefs, onChange }: PrefControlProps) {
  const { busy, error, run } = usePrefWrite(onChange);
  // Deployments are named by their labels once any status read says them.
  useWorkbenchEnvs();
  const wb = prefs.workbench;
  const pinned = wb?.locked === true;
  const options = (wb?.enabled ?? []).filter(isEnvSlug).map((e) => ({ key: e, label: envInfo(e).tag }));
  return (
    <SettingRow
      id="workbench-default"
      status="Where the canvas list starts, and what the fused command line, sharing and S3 buckets use."
      control={
        <span title={pinned ? "Pinned by FUSED_RENDER_WORKBENCH_ENV" : undefined} className="inline-flex">
          <SettingSelect
            id="workbench-default"
            value={wb?.env ?? ""}
            options={options}
            disabled={busy || pinned}
            onChange={(v) => {
              if (isEnvSlug(v) && v !== wb?.env) void run(() => putWorkbenchEnv(v));
            }}
          />
        </span>
      }
    >
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </SettingRow>
  );
}

// GitHub (server/routers/github.py): where the `github` fix lands
// (platform/lib/fixes). Signed in → the account; otherwise the Community
// dialogs' own GitHubSignIn step — install gh, then the device-code sign-in —
// so this row adds no second implementation of either. Signing OUT is gh's
// (`gh auth logout`); nothing in the app signs out of GitHub.
export function GitHubControl() {
  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const read = useCallback(() => {
    getGithubStatus()
      .then((s) => {
        setStatus(s);
        setError(null);
      })
      .catch((e) => setError((e as Error).message));
  }, []);
  useEffect(read, [read]);

  const signedIn = status?.found && status.signed_in;
  return (
    <SettingRow
      id="github"
      status={
        !status ? (
          error ? undefined : "Checking…"
        ) : signedIn ? (
          <span className="settings-dot settings-dot-ok">
            Signed in{status.account ? <> as <b>{status.account}</b></> : null}
          </span>
        ) : status.found ? (
          "The GitHub CLI is installed but not signed in."
        ) : (
          "The GitHub CLI isn't installed."
        )
      }
    >
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {status && !signedIn && (
        <GitHubSignIn
          recheck
          prompt="Sign in to GitHub so installs of private apps, publishing and pushes can reach it."
          onSignedIn={() => read()}
        />
      )}
    </SettingRow>
  );
}

// Hugging Face (server/routers/hf_auth.py, D402): huggingface_hub's own
// device-code login. Someone who needs a specific fine-grained token exports
// HF_TOKEN instead, which hf reads ahead of its own store and which this row
// reports as being in force. The row POLLS while a login is pending: hf's
// device code lives ~15 minutes, and the wait is a person in another tab.
// This is the only place to log OUT — AI Models offers sign-in alone, inside
// a gated model's drawer.
export function HuggingFaceControl() {
  const [auth, setAuth] = useState<HfAuth | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    getHfAuth()
      .then((a) => alive && setAuth(a))
      .catch((e) => alive && setError((e as Error).message));
    return () => {
      alive = false;
    };
  }, []);

  const pending = auth?.pending ?? null;
  useEffect(() => {
    if (!pending) return;
    let alive = true;
    const id = setInterval(() => {
      getHfAuth()
        .then((a) => alive && setAuth(a))
        .catch(() => undefined); // a blip mid-login is not worth a banner
    }, 2000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [pending !== null]);

  const act = async (fn: () => Promise<HfAuth>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setAuth(await fn());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const locked = auth?.forcedByVar != null;
  return (
    <SettingRow
      id="huggingface"
      status={
        !auth ? (
          error ? undefined : "Checking…"
        ) : auth.pending ? (
          // The code is shown as well as carried in the link: the Hub asks for
          // confirmation, and a reader in a different browser has to type it.
          <>
            Waiting for you to authorize. If asked for a code, enter <code>{auth.pending.userCode}</code>. It expires in{" "}
            {Math.max(1, Math.round(auth.pending.secondsLeft / 60))} min.
          </>
        ) : auth.signedIn ? (
          <span className="settings-dot settings-dot-ok">
            Signed in{auth.account ? <> as <b>{auth.account}</b></> : null}
          </span>
        ) : (
          "Not signed in. Downloads are anonymous: a lower rate limit, and no gated or private repos."
        )
      }
      control={
        !auth ? undefined : auth.pending ? (
          <>
            {/* An <a>, not a button: it opens the Hub in a new tab and must
                survive a middle-click and a copy-link. */}
            <Button
              variant="accent"
              size="sm"
              nativeButton={false}
              render={<a href={auth.pending.url} target="_blank" rel="noopener noreferrer" />}
            >
              Authorize on huggingface.co
            </Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void act(cancelHfLogin)}>
              Cancel
            </Button>
          </>
        ) : auth.signedIn ? (
          <Button variant="destructive" size="sm" disabled={busy || locked} onClick={() => void act(hfLogout)}>
            Log out
          </Button>
        ) : (
          <Button variant="accent" size="sm" disabled={busy || locked} onClick={() => void act(() => startHfLogin())}>
            Log in to Hugging Face
          </Button>
        )
      }
    >
      {/* The one state no control can show: a variable overriding hf's store,
          where the button is present and would change nothing. */}
      {locked && (
        <p className="settings-row-desc">
          Using the token in <code>{auth!.forcedByVar}</code> from this app&apos;s environment — hf reads that ahead of
          its own store, so signing in here would change nothing until the variable is removed.
        </p>
      )}
      {/* The last attempt's failure (denied, expired, network), kept until the
          next attempt replaces it. */}
      {auth?.error && <ErrorBanner>{auth.error}</ErrorBanner>}
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </SettingRow>
  );
}
