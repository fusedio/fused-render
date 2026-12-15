// Workbench track: sign in to Fused, right after the question. The one hard
// requirement of the track: the S3 indexes step and the Canvases page both
// read the account. The Canvases clip plays beside it in every state.
//
// Drawn in the wizard's "Quiet + Split" language (frame.tsx): a title, at
// most one muted line, and the one thing to do now.
//
//   * Fused prod: "Sign in" → a waiting ring while the browser has the
//     sign-in (Escape cancels) → "You're in" with the account and Continue.
//   * "Use my company's server" swaps the screen to the company
//     deployments: a list of the named ones (`[envs.<key>]` in
//     ~/.fused/settings.toml), each with its chip, its sign-in state and its
//     own Sign in, and "Add another" (Preferences' Add deployment dialog).
//     With none yet, Add deployment is the one thing to do. "Use Fused prod"
//     swaps back. Most people use Fused prod and never see it; it opens by
//     itself only for a machine that already points at a deployment and is
//     not signed in to hosted.
//
// THE MACHINE IS PREFERENCES' OWN (settings/accounts.tsx `useWorkbenchSignIn`,
// the deployment dialog); only the drawing is different. One more
// difference, about a first run: there are no switches, so an environment is
// turned ON by signing in to it here.
//
// THE STAGE (progress.ts `signin`): complete once either environment vouches
// for a sign-in. The server observes the same from the credentials files, so
// a sign-in done in a terminal moves the meter too.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";

import {
  envInfo,
  getCanvasesStatus,
  isKnownEnv,
  signingInText,
  type CanvasesStatus,
  type WorkbenchEnv,
} from "@apps/canvases/api";
import { DeploymentDialog } from "@apps/canvases/DeploymentDialog";
import { EnvChip } from "@apps/canvases/EnvChip";
import { SignInPageLinks } from "@apps/canvases/SignInPageLinks";
import { putCanvasesEnabled, putWorkbenchEnvsEnabled } from "@platform/lib/api";
import { publishCanvasesEnabled } from "@apps/canvases/feature-flag";
import { deploymentSetupOf, SETTINGS_OPEN_EVENT } from "@platform/lib/settings-modal";
import { cn } from "@platform/lib/utils";
import {
  switchEnvsOf,
  enabledEnvsOf,
  hostOf,
  noteWorkbenchAuthChanged,
  reloadWorkbenchShared,
  useWorkbenchShared,
  useWorkbenchSignIn,
} from "@shell/settings/accounts";

import {
  Actions,
  ContinueButton,
  KEYS,
  PrimaryButton,
  SecondaryButton,
  QuietButton,
  StepFrame,
  TextLink,
  useLoadedFade,
  Waiting,
  type KeyHint,
} from "./frame";
import { getProgress, reportStage } from "./progress";
import { clearSetupLink, peekSetupLink } from "./setup-link";

type SignIn = ReturnType<typeof useWorkbenchSignIn>;

/** A failure, said in one plain line (no banner: the frame has no boxes). */
function Problem({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="m-0 text-[13.5px] text-[var(--destructive)]">
      {children}
    </p>
  );
}

/** The signed-in account: its initial on a round lime-tinted tile, the email
 *  (or handle) and, small under it, where it is signed in. */
function Who({ handle, where, className }: { handle: string | null; where: string; className?: string }) {
  const name = handle || "Signed in";
  return (
    <div className={cn("flex items-center gap-3.5", className)} role="status">
      <span
        aria-hidden
        className="grid size-11 shrink-0 place-items-center rounded-full bg-[linear-gradient(140deg,rgba(var(--accent-rgb),0.28),var(--ob-glow))] text-[15px] font-semibold text-[var(--ob-fg)] uppercase"
      >
        {(handle || where || "F").slice(0, 1)}
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-[var(--ob-fg)]">{name}</span>
        {where && <small className="truncate text-[12.5px] text-[var(--ob-muted)]">{where}</small>}
      </span>
    </div>
  );
}

/** Who is signed in while that read is still out: the account's initial
 *  tile and two lines, empty, at the account row's exact size. */
function WhoPending() {
  return (
    <div aria-hidden className="flex animate-pulse items-center gap-3.5">
      <span className="size-11 shrink-0 rounded-full bg-[var(--ob-surface)]" />
      <span className="flex min-w-0 flex-col">
        <span>{" "}</span>
        <small className="text-[12.5px]">{" "}</small>
      </span>
    </div>
  );
}

/** The button's row, and on its own line under it (12px, left on the
 *  button's edge) the switch to the other deployment, a grey second button — the owner's layout for
 *  this step, not the Actions row's link-beside-the-button rule. The line is
 *  held while the link is not there yet (`reserve`: the first status read is
 *  out, or the not-known-yet shape), so its arrival moves nothing. */
function WithSwitch({ children, link, reserve }: { children: ReactNode; link: ReactNode; reserve: boolean }) {
  return (
    <div className="flex flex-col items-start gap-3">
      {children}
      {/* The held line is the button itself, so its box is the button's to
          the pixel (`invisible`: unseen, unfocusable, unread). */}
      {link ?? (reserve && <SecondaryButton className="invisible" tabIndex={-1} aria-hidden>{"\u00a0"}</SecondaryButton>)}
    </div>
  );
}

// SIGNING IN TO AN ENVIRONMENT TURNS IT ON (see the effect in SignInStep).
// One write at a time, each from a fresh read: the write sends the whole
// list, so two at once would each drop the other's addition.
let enabling: Promise<void> = Promise.resolve();
function turnOn(envs: readonly WorkbenchEnv[]): Promise<void> {
  const next = enabling
    .catch(() => undefined)
    .then(async () => {
      if (envs.length === 0) return;
      const s = await getCanvasesStatus();
      const enabled = enabledEnvsOf(s);
      const add = envs.filter((e) => isKnownEnv(s, e) && !enabled.includes(e));
      if (add.length === 0) return;
      await putWorkbenchEnvsEnabled(switchEnvsOf(s).filter((e) => enabled.includes(e) || add.includes(e)));
      await reloadWorkbenchShared(true);
    });
  enabling = next;
  return next;
}

/** One deployment of the company list: its chip, name and sign-in state,
 *  and the one button that applies (Sign in, Cancel, or Edit for a
 *  deployment whose settings have a problem). Its own sign-in machine —
 *  Preferences' — so each line is a component (a hook per line). */
function DeploymentLine({
  env,
  status,
  onEdit,
  onError,
}: {
  env: WorkbenchEnv;
  status: CanvasesStatus;
  onEdit: () => void;
  onError: (message: string) => void;
}) {
  const entry = status.envs?.[env];
  const info = envInfo(env, status);
  const problem = entry?.problem ?? null;
  const usable = !!entry?.available && status.named_envs_supported !== false && !problem;
  const signIn = useWorkbenchSignIn(env, !usable);
  useEffect(() => {
    if (signIn.signedIn) turnOn([env]).catch((e: Error) => onError(e.message));
  }, [signIn.signedIn, env, onError]);
  const state = problem
    ? problem
    : status.named_envs_supported === false
      ? "Needs a newer fused CLI"
      : signIn.loggingIn
        ? "Waiting for your browser"
        : signIn.signedIn
          ? `Signed in${signIn.handle ? ` as ${signIn.handle}` : ""}`
          : signIn.waitingOn
            ? signingInText(signIn.waitingOn, status)
            : !signIn.status
              ? "Checking…"
              : "Not signed in";
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-3">
        <EnvChip env={env} status={status} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[var(--ob-fg)]">{info.label}</span>
          <small
            className={cn(
              "truncate text-[12.5px]",
              problem ? "text-[var(--destructive)]" : "text-[var(--ob-muted)]",
            )}
          >
            {state}
            {!problem && info.host ? ` · ${info.host}` : ""}
          </small>
        </span>
        {problem ? (
          <QuietButton size="sm" onClick={onEdit}>
            Edit
          </QuietButton>
        ) : signIn.loggingIn ? (
          <QuietButton size="sm" disabled={signIn.busy} onClick={() => void signIn.onCancel()}>
            Cancel
          </QuietButton>
        ) : signIn.signedIn ? null : (
          <PrimaryButton
            size="sm"
            // Another deployment's sign-in waiting does not hold this one:
            // the press takes over (`startLogin`).
            disabled={!signIn.status || signIn.busy || !usable}
            onClick={() => void signIn.onLogin()}
          >
            Sign in
          </PrimaryButton>
        )}
      </div>
      {signIn.loggingIn && signIn.loginUrl && (
        <SignInPageLinks className="ml-[30px] text-[12.5px] text-[var(--ob-muted)]" url={signIn.loginUrl} />
      )}
      {signIn.error && <Problem>{signIn.error}</Problem>}
    </div>
  );
}

type View = "hosted" | "company";

/** What a sign-in machine last said, for one deployment. */
type Facts = { signedIn: boolean; handle: string | null };

/** THE LAST ANSWER, for this page load (2026-12-02: the step painted "Sign in
 *  to Fused" for a frame or three before "You're in", every time it opened).
 *  Each mount's sign-in machines start from nothing and read again, so until
 *  their reads land the screen is drawn from what the last mount learned —
 *  stepping back and forth never re-asks on screen. */
const remembered: { main?: Facts } = {};

export function SignInStep() {
  const { status, error: loadError } = useWorkbenchShared();
  // The Add/Edit deployment dialog: `null` key adds one; `setup`, the
  // workbench's setup link it starts from; `n` re-mounts it on a new one.
  const [deploymentDialog, setDeploymentDialog] = useState<
    { key: string | null; setup?: string; n?: number } | null
  >(() => {
    // The wizard moved here for a setup link (OnboardingWizard).
    const setup = peekSetupLink();
    return setup ? { key: null, setup, n: 1 } : null;
  });
  useEffect(() => clearSetupLink(), []);
  // THE WORKBENCH'S SETUP LINK COMES BACK HERE. "Continue in workbench" sends
  // the person to their workbench, whose "Open in Fused Render" link the
  // native side hands this window as a settings page
  // (`window_policy.settings_open_script`). The wizard draws no settings
  // modal, so unheard the event fell through to a navigation that LEFT the
  // wizard for Home (2026-12-14, a first run on a company deployment). Taken
  // here, in the capture phase, it fills the step's own Add dialog.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const setup = deploymentSetupOf((e as CustomEvent).detail);
      if (!setup) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setPicked("company");
      setDeploymentDialog((d) => ({ key: null, setup, n: (d?.n ?? 0) + 1 }));
    };
    window.addEventListener(SETTINGS_OPEN_EVENT, onOpen, { capture: true });
    return () => window.removeEventListener(SETTINGS_OPEN_EVENT, onOpen, { capture: true });
  }, []);
  const [error, setError] = useState<string | null>(null);

  // The named deployments, in file order: the company list's lines.
  const deployments = status?.deployments ?? [];
  const namedSupported = status?.named_envs_supported !== false;
  // A deployment line vouches for a sign-in by its store (the status's own
  // `signed_in`), as the server's `signin` stage does.
  const signedDeployments = deployments.filter(
    (k) => status?.envs?.[k]?.signed_in === true && status.envs[k]?.available === true,
  );
  const deploymentSigned = signedDeployments.length > 0;
  // A string, so the stage effect below runs when the set changes, not on
  // every status read.
  const signedDeploymentKeys = signedDeployments.join(",");
  // FUSED_RENDER_WORKBENCH_ENV pins one environment (a dev server): the
  // server refuses every other, so there is one sign-in, the pinned one's
  // (`env` null = the server's own auth env), and no company deployment.
  const pinned = status?.locked === true;
  const main = useWorkbenchSignIn(pinned ? null : "prod", false);

  // The machine's answer once read, else the last one. `null`: not known yet.
  const mainFacts: Facts | null =
    main.status !== null ? { signedIn: main.signedIn, handle: main.handle } : (remembered.main ?? null);
  useEffect(() => {
    if (main.status !== null) remembered.main = { signedIn: main.signedIn, handle: main.handle };
  }, [main.status, main.signedIn, main.handle]);

  // Which deployment the screen is about. Until someone picks, the company
  // one only for a machine that already points at a deployment AND is not
  // signed in to hosted: someone signed in to hosted must land on "You're in",
  // not on a deployment they may have set up once and forgotten.
  const [picked, setPicked] = useState<View | null>(() => (deploymentDialog?.setup ? "company" : null));
  const companyRelevant = !!status && !pinned && deployments.some((k) => status.envs?.[k]?.available);
  const view: View = pinned
    ? "hosted"
    : (picked ?? (companyRelevant && mainFacts !== null && !mainFacts.signedIn ? "company" : "hosted"));

  const anySigned = main.signedIn || (!pinned && deploymentSigned);
  const known = main.status !== null;
  useEffect(() => {
    if (!known) return;
    reportStage("signin", anySigned ? "complete" : "pending", {
      envs: [
        main.signedIn ? (pinned ? "pinned" : "prod") : null,
        ...(pinned || !signedDeploymentKeys ? [] : signedDeploymentKeys.split(",")),
      ].filter(Boolean),
    });
  }, [known, anySigned, main.signedIn, pinned, signedDeploymentKeys]);

  // SIGNING IN TO AN ENVIRONMENT TURNS IT ON. The Canvases page lists
  // canvases from the environments that are on, so hosted on an install
  // where only a deployment was on would otherwise show none (each
  // deployment line turns its own on). One write at a time, each from a
  // fresh read: the write sends the whole list.
  const signedProd = !pinned && main.signedIn;
  useEffect(() => {
    if (!signedProd) return;
    turnOn(["prod"]).catch((e: Error) => setError(e.message));
  }, [signedProd]);
  const onLineError = useCallback((message: string) => setError(message), []);

  const onDeploymentChanged = async () => {
    setDeploymentDialog(null);
    setError(null);
    try {
      await reloadWorkbenchShared(true);
      noteWorkbenchAuthChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const hostedHost = hostOf(status?.envs?.prod?.base_url ?? "");
  const pinnedTag = !status
    ? ""
    : isKnownEnv(status, status.workbench_env)
      ? envInfo(status.workbench_env, status).tag
      : status.workbench_env;

  // Fused's own sign-in; the company view draws its deployments' own.
  const signIn: SignIn = main;
  const facts = mainFacts;
  const where = pinned ? pinnedTag : hostedHost;
  // The company view draws the deployments' list; with none, adding one is
  // the one thing to do.
  const companyList = view === "company" && deployments.length > 0;
  const companyEmpty = view === "company" && !companyList;

  let title: ReactNode = view === "company" ? "Your company’s Fused" : "Sign in to Fused";
  let lead: ReactNode = undefined;
  let keys: readonly KeyHint[] = KEYS.go;
  let onEnter: (() => void) | null | undefined = undefined;
  let onEscape: (() => void) | null | undefined = undefined;
  let body: ReactNode;

  const problem = error || loadError || signIn.error;
  // The account row fades in over its placeholder, when there was one.
  const whoFade = useLoadedFade(facts === null);
  // Leaving for the other deployment. Hidden while a sign-in is in flight:
  // the cancel takes no environment, so two sign-ins must never overlap.
  const switchLink =
    !status || pinned || signIn.loggingIn || (companyList && !!status.login_env) ? null : view === "hosted" ? (
      <SecondaryButton onClick={() => setPicked("company")}>Use my company's server</SecondaryButton>
    ) : (
      <SecondaryButton onClick={() => setPicked("hosted")}>Use Fused prod</SecondaryButton>
    );

  if (status && !status.cli_found) {
    // Nothing on this screen can work without the CLI; a quiet way on keeps
    // the rest of the track reachable.
    lead = (
      <>
        Signing in needs the Fused command line: <code>pip install &quot;fused-render[fused]&quot;</code>
      </>
    );
    body = (
      <Actions>
        <ContinueButton quiet />
      </Actions>
    );
  } else if (companyList && status) {
    // THE COMPANY LIST: a line per deployment, each with its own Sign in;
    // Continue once any is signed in.
    lead = "Sign in to the deployments you use.";
    keys = deploymentSigned ? KEYS.go : [KEYS.go[1]];
    onEnter = deploymentSigned ? undefined : null;
    body = (
      <>
        <div className="flex w-full max-w-[460px] flex-col gap-3.5">
          {deployments.map((k) => (
            <DeploymentLine
              key={k}
              env={k}
              status={status}
              onEdit={() => setDeploymentDialog({ key: k })}
              onError={onLineError}
            />
          ))}
        </div>
        <WithSwitch link={switchLink} reserve={!pinned}>
          <Actions>
            {deploymentSigned && <ContinueButton />}
            {namedSupported && (
              <SecondaryButton onClick={() => setDeploymentDialog({ key: null })}>Add another</SecondaryButton>
            )}
          </Actions>
        </WithSwitch>
      </>
    );
  } else if (companyEmpty && namedSupported) {
    // No deployment yet: add one by its URL (or a pasted block).
    lead = "Add the deployment your admin gave you";
    keys = [{ key: "⏎", label: "add deployment" }, KEYS.go[1]];
    onEnter = () => setDeploymentDialog({ key: null });
    body = (
      <WithSwitch link={switchLink} reserve={!pinned}>
        <Actions>
          <PrimaryButton onClick={() => setDeploymentDialog({ key: null })}>Add deployment</PrimaryButton>
        </Actions>
      </WithSwitch>
    );
  } else if (companyEmpty) {
    lead = (
      <>
        Company deployments need a newer fused CLI: <code>pip install -U &quot;fused-render[fused]&quot;</code>
      </>
    );
    body = (
      <WithSwitch link={switchLink} reserve={!pinned}>
        <Actions>
          <ContinueButton quiet />
        </Actions>
      </WithSwitch>
    );
  } else if (facts === null && !signIn.loggingIn && !problem) {
    // NOT KNOWN YET (the first read of this page load): no title and no
    // form, in the shape the answer will most likely take, so its arrival
    // changes words and not the layout. The likely answer is the server's
    // own: the `signin` stage, which it observes from the credentials file
    // on every read. Signed in → the account row's room and Continue (the
    // same button as "You're in"); otherwise Sign in, not yet pressable.
    // Never the signed-out form for someone who is signed in. A read that
    // failed (`problem`) is no answer to wait for: the form below, with the
    // failure under it.
    title = " ";
    if (getProgress()?.stages?.signin?.status === "complete") {
      body = (
        <>
          <WhoPending />
          <Actions>
            <ContinueButton />
          </Actions>
        </>
      );
    } else {
      keys = [KEYS.go[1]];
      onEnter = null;
      // The signed-out form's shape exactly: its switch line included.
      body = (
        <WithSwitch link={null} reserve={!pinned}>
          <Actions>
            <PrimaryButton disabled>
              Sign in
              <ExternalLink data-icon="inline-end" />
            </PrimaryButton>
          </Actions>
        </WithSwitch>
      );
    }
  } else if (facts?.signedIn) {
    title = "You’re in";
    body = (
      <>
        <Who
          className={whoFade}
          handle={facts.handle}
          where={pinned ? `${where}, pinned by FUSED_RENDER_WORKBENCH_ENV` : where}
        />
        <Actions>
          <ContinueButton />
          <TextLink onClick={() => void signIn.onLogout()}>Use another account</TextLink>
        </Actions>
      </>
    );
  } else if (signIn.loggingIn) {
    keys = KEYS.wait;
    onEnter = null;
    onEscape = () => void signIn.onCancel();
    body = (
      <>
        <Waiting>Waiting for your browser</Waiting>
        {/* The button first, its link beside it (the Actions rule). The ring
            stays ABOVE the row, as drawn: below it, Cancel would land exactly
            where Sign in was, and a double click would sign in and cancel. */}
        <Actions>
          <QuietButton disabled={signIn.busy} onClick={() => void signIn.onCancel()}>
            Cancel
          </QuietButton>
          {signIn.loginUrl && <SignInPageLinks className="text-[var(--ob-muted)]" url={signIn.loginUrl} />}
        </Actions>
      </>
    );
  } else {
    if (pinned && where) lead = `${where}, pinned by FUSED_RENDER_WORKBENCH_ENV`;
    // Enter is Sign in, under the button's own rule: nothing until the first
    // read says who is signed in, or while a call is out.
    const canSignIn = !!signIn.status && !signIn.busy;
    keys = canSignIn ? [{ key: "⏎", label: "sign in" }, KEYS.go[1]] : [KEYS.go[1]];
    onEnter = canSignIn ? () => void signIn.onLogin() : null;
    body = (
      // The switch arrives with the first status read, on a line already held.
      <WithSwitch link={switchLink} reserve={!pinned}>
        <Actions>
          <PrimaryButton
            // Disabled only until the first read says who is signed in.
            disabled={!canSignIn}
            onClick={() => void signIn.onLogin()}
          >
            Sign in
            <ExternalLink data-icon="inline-end" />
          </PrimaryButton>
        </Actions>
      </WithSwitch>
    );
  }

  return (
    <StepFrame title={title} lead={lead} video="canvases" keys={keys} onEnter={onEnter} onEscape={onEscape}>
      {body}
      {problem && <Problem>{problem}</Problem>}

      {deploymentDialog && (
        <DeploymentDialog
          key={deploymentDialog.n ?? 0}
          envKey={deploymentDialog.key}
          initialSetup={deploymentDialog.setup}
          status={status}
          onClose={() => setDeploymentDialog(null)}
          onSaved={() => {
            // Adding one is asking for Fused Workbench, as in Preferences: the
            // switch may be off (a wizard reopened after it was turned off).
            if (!deploymentDialog.key) {
              void putCanvasesEnabled(true).then(
                (saved) => publishCanvasesEnabled(saved.canvases.enabled),
                () => undefined,
              );
            }
            void onDeploymentChanged();
          }}
          onRemoved={() => void onDeploymentChanged()}
        />
      )}
    </StepFrame>
  );
}
