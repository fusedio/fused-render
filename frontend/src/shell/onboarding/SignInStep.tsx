// Workbench track, step 2: sign in to Fused. The one hard requirement of the
// track, taken before Agent so the last step can list the user's own
// canvases. The Canvases clip plays beside it in every state.
//
// Drawn in the wizard's "Quiet + Split" language (frame.tsx): a title, at
// most one muted line, and the one thing to do now.
//
//   * Fused hosted: "Sign in" → a waiting ring while the browser has the
//     sign-in (Escape cancels) → "You're in" with the account and Continue.
//   * "My company runs its own Fused" swaps the screen to the company
//     deployment: first its settings (the existing settings.toml editor),
//     then the same three states for that deployment. "Back to Fused hosted"
//     swaps back. Most people use Fused hosted and never see it; it opens by
//     itself only for a machine that already points at a deployment and is
//     not signed in to hosted.
//
// THE MACHINE IS PREFERENCES' OWN (settings/accounts.tsx `useWorkbenchSignIn`,
// the settings.toml editor, the rule that the company sign-in waits for a
// config that names a deployment); only the drawing is different. One more
// difference, about a first run: there are no switches, so an environment is
// turned ON by signing in to it here.
//
// THE STAGE (progress.ts `signin`): complete once either environment vouches
// for a sign-in. The server observes the same from the credentials files, so
// a sign-in done in a terminal moves the meter too.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";

import {
  ENV_NAMES,
  USER_WORKBENCH_ENVS,
  getCanvasesStatus,
  isWorkbenchEnv,
  type WorkbenchEnv,
} from "@apps/canvases/api";
import { FusedSettingsModal } from "@apps/canvases/FusedSettingsModal";
import { putWorkbenchEnvsEnabled } from "@platform/lib/api";
import { cn } from "@platform/lib/utils";
import {
  SWITCH_ENVS,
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
  QuietButton,
  StepFrame,
  TextLink,
  useLoadedFade,
  Waiting,
  type KeyHint,
} from "./frame";
import { getProgress, reportStage } from "./progress";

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

/** The button's row, and on its own line under it (14px, left on the
 *  button's edge) the switch to the other deployment — the owner's layout for
 *  this step, not the Actions row's link-beside-the-button rule. The line is
 *  held while the link is not there yet (`reserve`: the first status read is
 *  out, or the not-known-yet shape), so its arrival moves nothing. */
function WithSwitch({ children, link, reserve }: { children: ReactNode; link: ReactNode; reserve: boolean }) {
  return (
    <div className="flex flex-col items-start gap-3.5">
      {children}
      {/* The held line is a TextLink itself, so its box is the link's to
          the pixel (`invisible`: unseen, unfocusable, unread). */}
      {link ?? (reserve && <TextLink className="invisible">{"\u00a0"}</TextLink>)}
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
const remembered: { main?: Facts; company?: Facts } = {};

export function SignInStep() {
  const { status, error: loadError } = useWorkbenchShared();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const configured = status?.envs?.custom?.available !== false;
  // FUSED_RENDER_WORKBENCH_ENV pins one environment (a dev server): the
  // server refuses every other, so there is one sign-in, the pinned one's
  // (`env` null = the server's own auth env), and no company deployment.
  const pinned = status?.locked === true;
  const main = useWorkbenchSignIn(pinned ? null : "prod", false);
  // Locked until a deployment is named: before that a custom sign-in is a
  // hosted one under another name.
  const company = useWorkbenchSignIn("custom", !status || !configured);

  // Each deployment's answer: its machine's once read, else the last one.
  // `null`: not known yet.
  const mainFacts: Facts | null =
    main.status !== null ? { signedIn: main.signedIn, handle: main.handle } : (remembered.main ?? null);
  const companyFacts: Facts | null =
    company.status !== null ? { signedIn: company.signedIn, handle: company.handle } : (remembered.company ?? null);
  useEffect(() => {
    if (main.status !== null) remembered.main = { signedIn: main.signedIn, handle: main.handle };
  }, [main.status, main.signedIn, main.handle]);
  useEffect(() => {
    if (company.status !== null) remembered.company = { signedIn: company.signedIn, handle: company.handle };
  }, [company.status, company.signedIn, company.handle]);

  // Which deployment the screen is about. Until someone picks, the company
  // one only for a machine that already points at a deployment AND is not
  // signed in to hosted: someone signed in to hosted must land on "You're in",
  // not on a deployment they may have set up once and forgotten.
  const [picked, setPicked] = useState<View | null>(null);
  const companyRelevant = !!status && !pinned && status.envs?.custom?.available === true;
  const view: View = pinned
    ? "hosted"
    : (picked ?? (companyRelevant && mainFacts !== null && !mainFacts.signedIn ? "company" : "hosted"));

  const companySigned = !pinned && company.signedIn;
  const anySigned = main.signedIn || companySigned;
  const known = main.status !== null;
  useEffect(() => {
    if (!known) return;
    reportStage("signin", anySigned ? "complete" : "pending", {
      envs: [main.signedIn ? (pinned ? "pinned" : "prod") : null, companySigned ? "custom" : null].filter(Boolean),
    });
  }, [known, anySigned, main.signedIn, companySigned, pinned]);

  // SIGNING IN TO AN ENVIRONMENT TURNS IT ON. Only Fused hosted is on by
  // default (fusedcli `_enabled_envs_from`), and the last step lists canvases
  // from the environments that are on, so someone who signs in to their
  // company's deployment here (their settings.toml may predate this app)
  // would otherwise reach "nobody is signed in" two steps later. Same for
  // hosted on an install where only the deployment was on. One write at a
  // time, each from a fresh read: the write sends the whole list.
  const enablingRef = useRef(false);
  const signedProd = !pinned && main.signedIn;
  useEffect(() => {
    if (pinned || enablingRef.current || (!signedProd && !companySigned)) return;
    enablingRef.current = true;
    void (async () => {
      try {
        const enabled = enabledEnvsOf(await getCanvasesStatus());
        const add: WorkbenchEnv[] = USER_WORKBENCH_ENVS.filter(
          (e) => (e === "prod" ? signedProd : companySigned) && !enabled.includes(e),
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
  }, [pinned, signedProd, companySigned]);

  const onConfigSaved = async () => {
    setEditing(false);
    setError(null);
    try {
      await reloadWorkbenchShared(true);
      // The deployment's `[auth]` may name another credentials file.
      noteWorkbenchAuthChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const hostedHost = hostOf(status?.envs?.prod?.base_url ?? "");
  const pinnedTag = !status
    ? ""
    : isWorkbenchEnv(status.workbench_env)
      ? ENV_NAMES[status.workbench_env].tag
      : status.workbench_env;
  const companyHost = status && configured ? hostOf(status.envs.custom.base_url) : "";

  // The screen, from the active deployment's machine.
  const signIn: SignIn = view === "company" ? company : main;
  const facts = view === "company" ? companyFacts : mainFacts;
  const where = view === "company" ? companyHost : pinned ? pinnedTag : hostedHost;
  const needsSettings = view === "company" && !configured;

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
    !status || pinned || signIn.loggingIn ? null : view === "hosted" ? (
      <TextLink onClick={() => setPicked("company")}>My company runs its own Fused</TextLink>
    ) : (
      <TextLink onClick={() => setPicked("hosted")}>Back to Fused hosted</TextLink>
    );
  const settingsLink =
    view === "company" && configured && !signIn.loggingIn ? (
      <TextLink onClick={() => setEditing(true)}>Edit settings</TextLink>
    ) : null;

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
  } else if (needsSettings) {
    lead = "Add the settings your admin gave you";
    keys = [{ key: "⏎", label: "add settings" }, KEYS.go[1]];
    onEnter = () => setEditing(true);
    body = (
      <WithSwitch link={switchLink} reserve={!pinned}>
        <Actions>
          <PrimaryButton onClick={() => setEditing(true)}>Add settings</PrimaryButton>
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
          {signIn.loginUrl && <TextLink href={signIn.loginUrl}>Open sign-in page</TextLink>}
        </Actions>
      </>
    );
  } else {
    if (view === "company") lead = companyHost;
    else if (pinned && where) lead = `${where}, pinned by FUSED_RENDER_WORKBENCH_ENV`;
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
          {settingsLink}
        </Actions>
      </WithSwitch>
    );
  }

  return (
    <StepFrame title={title} lead={lead} video="canvases" keys={keys} onEnter={onEnter} onEscape={onEscape}>
      {body}
      {problem && <Problem>{problem}</Problem>}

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
    </StepFrame>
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
