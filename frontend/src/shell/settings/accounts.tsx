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
  STAFF_WORKBENCH_ENVS,
  USER_WORKBENCH_ENVS,
  cancelLogin,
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
import { publishCanvasesEnabled } from "@apps/canvases/feature-flag";
import { announceWorkbenchAuth, onWorkbenchAuth } from "@platform/lib/workbench-auth";
import { useRefreshOnPageReturn } from "@platform/lib/hooks";
import {
  cancelHfLogin,
  getHfAuth,
  getPrefs,
  hfLogout,
  putCanvasesEnabled,
  putWorkbenchEnvsEnabled,
  startHfLogin,
  type HfAuth,
} from "@platform/lib/api";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { GitHubSignIn } from "@platform/ui/GitHubSignIn";
import { getGithubStatus, type GithubStatus } from "@platform/lib/github-setup";
import { Button } from "@platform/shadcn/ui/button";
import { SettingRow, type PrefControlProps } from "./SettingRow";

const FUSED_LOGIN_POLL_MS = 1500;

// FUSED WORKBENCH (Preferences > Integrations > Fused Workbench): the shared
// store and the machines behind the section settings/workbench.tsx draws (a
// card per environment, a page per environment). One environment a person can
// turn on — Fused prod (prod) and each named deployment — each has a switch. The internal ones (Unstable, Staging) get the same row, but only
// for a Fused employee signed in to Fused prod (fusedcli.is_staff; the
// registry leaves their rows out otherwise); they ride that sign-in, so
// they carry no sign-in line of their own. An environment that is on shows its own sign-in line under
// the switch. The switches write
// `workbench_envs_enabled` (PUT /api/prefs): the canvas catalog's environment
// picker offers only the environments turned on, and is not drawn when there
// is one. Turning an environment off signs nothing out and stops no sync.
//
// The rows are separate components (the registry draws one per id), so
// what they share lives in a small module store: the env-less status (which
// are on, the pin, the CLI, the deployments) and a counter bumped when any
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
 *  fixed three, then each named deployment in file order. A write sends the
 *  whole list, so one built without the deployments would switch them off. */
export const switchEnvsOf = (s: CanvasesStatus | null): WorkbenchEnv[] => [
  ...FIXED_WORKBENCH_ENVS,
  ...(s?.deployments ?? []).filter((k) => !FIXED_WORKBENCH_ENVS.includes(k)),
];

/** The environments turned on, as the server resolved them (the internal
 *  ones are in the list only for a Fused employee). An older server answers
 *  without the list: Fused prod counts as on then. */
export const enabledEnvsOf = (s: CanvasesStatus): WorkbenchEnv[] =>
  s.enabled_envs ? s.enabled_envs.filter((e) => isKnownEnv(s, e)) : [...USER_WORKBENCH_ENVS];

export const hostOf = (url: string): string => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
};

/** A sign-in changed outside a sign-in line (a deployment saved with
 *  another credentials file): every line re-reads. */
export function noteWorkbenchAuthChanged(): void {
  setWorkbenchShared({ authGen: workbenchShared.authGen + 1 });
}

// A sign-in started, finished or signed out of in ANOTHER document (the
// Canvases page, the Share dialog, another window): every line here re-reads,
// and a line whose store it is adopts the sign-in still out. One listener
// for the module, armed by the first line.
let authListening = false;
function listenForAuthElsewhere(): void {
  if (authListening) return;
  authListening = true;
  onWorkbenchAuth(() => {
    noteWorkbenchAuthChanged();
    void reloadWorkbenchShared(true);
  });
}

/** One environment's switch: whether it is on, whether it is the last one
 *  on (switching that off is Fused Workbench off), and the write. Shared by
 *  the fixed rows and the deployment rows — one store, one in-flight write,
 *  one list. */
export function useWorkbenchToggle(env: WorkbenchEnv, onChange: PrefControlProps["onChange"]) {
  const { status } = useWorkbenchShared();
  const [error, setError] = useState<string | null>(null);
  const enabled = status ? enabledEnvsOf(status) : [];
  const on = enabled.includes(env);
  const internal = STAFF_WORKBENCH_ENVS.includes(env);
  // The last of the ones everyone has (Fused prod and every deployment):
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
      // The page's own copy too: the registry's rows read it.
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

export function CliMissingLine() {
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
export function CliOutdatedLine() {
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

/** After a deployment was added, edited or removed: the status (rows, chips)
 *  and the prefs (a new key is turned on, which the registry's rows read). */
export async function afterDeploymentChange(onChange: PrefControlProps["onChange"]): Promise<void> {
  await reloadWorkbenchShared(true);
  noteWorkbenchAuthChanged();
  try {
    onChange(await getPrefs());
  } catch {
    // The rows already follow the status; the prefs catch up on the next read.
  }
}

// One environment's sign-in line: the `fused login` store that environment
// reads (prod and unstable share one; each deployment has its own). Sign out
// also stops canvas sync — said in the button's title, the one consequence a
// reader would not expect. `locked`: the env is not usable yet, so the
// button waits.
// `env` null is the env-less login: the server answers in its auth env.
//
// THE MACHINE IS A HOOK, drawn three ways: an environment's card and its page
// in Preferences (settings/workbench.tsx), and the first-run wizard's Sign in
// step (shell/onboarding/SignInStep), so there is one sign-in flow.
export function useWorkbenchSignIn(env: WorkbenchEnv | null, locked: boolean) {
  const { authGen, status: shared } = useSyncExternalStore(subscribeWorkbench, () => workbenchShared);
  const [status, setStatus] = useState<CanvasesStatus | null>(null);
  const [handle, setHandle] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loggingIn, setLoggingIn] = useState(false);
  // A cancel is out: see `adoptable`.
  const [cancelling, setCancelling] = useState(false);
  // `loggingIn` for `refresh`, which must not re-adopt a sign-in this line
  // already watches.
  const loggingInRef = useRef(false);
  loggingInRef.current = loggingIn;
  // The raw poll tick's sign-in address (the "browser did not open?" link).
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loginStampRef = useRef<number | null>(null);
  const loginStartedRef = useRef<number | null>(null);
  const aliveRef = useRef(true);
  // Reads overlap (mount, focus, after a logout): only the newest may write,
  // or a read that left while signed in lands over the signed-out one.
  const refreshGenRef = useRef(0);

  useEffect(listenForAuthElsewhere, []);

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
    // Not while this line already watches it (its own Sign in): that one
    // knows when it began, which tells a timeout from an early end.
    if (!s.logged_in && s.login_in_flight && !locked && !loggingInRef.current) {
      // THIS env's browser sign-in is out, started somewhere that is not
      // this line: the Add deployment dialog's "Add and sign in", another
      // window, the Canvases page. Watch it as our own (the Canvases page
      // does the same): before, the line said "Not signed in" while the
      // browser waited, with no Cancel and no link to the sign-in page, and
      // every other line sat on "Signing in to …" until it timed out.
      // When it began is unknown, so an early end is not called a timeout.
      loginStampRef.current = s.creds_stamp;
      loginStartedRef.current = null;
      setLoginUrl(s.login_url ?? null);
      setLoggingIn(true);
    } else if (!s.logged_in && s.login_error && !locked) {
      // The last sign-in for this store ended without one, and said why
      // (started by the Add dialog and failed before any line watched it).
      setError(s.login_error);
    }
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

  // Coming back to the page re-reads: a sign-in finishes in the browser,
  // and one whose watch ended early (the child gone before the credentials
  // landed) or started in a terminal has nobody polling for it here.
  // Settings is a frame: its own window gets no `focus` when the reader comes
  // back to the host, so the top window's focus and visibility count too.
  useRefreshOnPageReturn(() => void refresh().catch(() => undefined));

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
                // Every sign-in line, here and in other documents, re-reads;
                // the shared status's `login_env` holds the other lines'
                // buttons while a round trip is out.
                announceWorkbenchAuth();
              });
          } else if (!s.login_in_flight) {
            setLoggingIn(false);
            setError(s.login_error || loginOutcome(loginStartedRef.current));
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
      // A read already on the wire may still say the sign-in is out: it must
      // not adopt the one being cancelled (and then call it a failure).
      refreshGenRef.current += 1;
      // Until the shared status stops naming this store, `adoptable` stays
      // false: the cancelled sign-in is not one to pick back up.
      setCancelling(true);
      try {
        await cancelLogin();
        await reloadWorkbenchShared(true);
      } finally {
        setCancelling(false);
      }
    });

  const onLogout = () =>
    act(async () => {
      // `logout` announces to every line; this one re-reads while its button
      // is still held.
      await logout(env);
      await refresh();
    });

  const signedIn = !!status?.logged_in && !locked;
  const loginEnv = shared?.login_env ?? null;
  // THIS store's sign-in is out and this line is not watching it (started
  // by another line, dialog or document): re-read, which adopts it.
  const adoptable = !loggingIn && !cancelling && !locked && !!env && !!loginEnv && sameLoginStore(loginEnv, env);
  useEffect(() => {
    if (adoptable) refresh().catch(() => undefined);
  }, [adoptable, refresh]);
  // Another env's sign-in is out (the shared status's `login_env`): this one
  // waits. Prod and unstable share one store, so an unstable sign-in is not
  // another's for the prod line, and the env-less line waits on nobody.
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
