import type { ReactNode } from "react";
// Workbench track, step 2 — sign in to Fused. The one hard requirement of the
// track, taken first so the last step can list the user's own canvases.
//
// WHO READS THIS SCREEN: someone opening the app for the first time. So it
// is ONE thing to do, said in their words, with what it gets them beside it:
//
//   * the account card — one button while signed out, a waiting state while
//     the browser has the sign-in, and a plain "you're in" once it is done;
//   * three lines on what signing in is FOR (their canvases here, edits
//     saved back, where the sign-in is kept);
//   * the company-deployment path folded away under one line. Most people
//     use Fused hosted and must not have to read about config files to learn
//     that the row was never about them. It opens by itself when a
//     deployment is already configured.
//
// The first build of this step reused Preferences' own rows, and it read
// like a settings page: two equal rows, a file path, a status dot.
//
// THE MACHINE IS PREFERENCES' OWN (settings/accounts.tsx `useWorkbenchSignIn`,
// the settings.toml editor, the rule that On-prem's sign-in waits for a
// config that names a deployment) — only the drawing is different. One more
// difference, about a first run: there are no switches, so an environment is
// turned ON by signing in to it here.
//
// THE STAGE (progress.ts `signin`): complete once either environment vouches
// for a sign-in. The server observes the same from the credentials files, so
// a sign-in done in a terminal moves the pill too.
import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ExternalLink, KeyRound, LayoutGrid, Loader2, RefreshCw } from "lucide-react";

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
import { Button } from "@platform/shadcn/ui/button";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { FusedMark } from "@platform/ui/FusedMark";
import {
  SWITCH_ENVS,
  enabledEnvsOf,
  hostOf,
  noteWorkbenchAuthChanged,
  reloadWorkbenchShared,
  useWorkbenchShared,
  useWorkbenchSignIn,
} from "@shell/settings/accounts";

import { reportStage } from "./progress";
import { StepHeader } from "./StepHeader";

type SignIn = ReturnType<typeof useWorkbenchSignIn>;

const UNLOCKS: { icon: ReactNode; title: string; body: string }[] = [
  {
    icon: <LayoutGrid className="size-4" />,
    title: "Your canvases, listed here",
    body: "Every canvas in your account. You pick one to open two steps from now.",
  },
  {
    icon: <RefreshCw className="size-4" />,
    title: "Edits saved back",
    body: "Change a UDF here and it is saved to the same canvas you open in the browser.",
  },
  {
    icon: <KeyRound className="size-4" />,
    title: "Kept on this machine",
    body: "Your browser does the sign-in, so this app never sees your password.",
  },
];

/** One account's three states, drawn large: sign in / waiting on the browser
 *  / signed in. `compact` is the same thing inside the company-deployment
 *  panel, where it is the second of two things to do, not the screen's one. */
function AccountBlock({
  signIn,
  where,
  compact = false,
}: {
  signIn: SignIn;
  /** What is being signed in to, as a person would name it. */
  where: string;
  compact?: boolean;
}) {
  const { status, handle, signedIn, loggingIn, loginUrl, busy, error, onLogin, onCancel, onLogout } = signIn;
  const mark = (
    <span
      className={cn(
        "grid shrink-0 place-items-center rounded-full",
        compact ? "size-9" : "size-12",
        signedIn
          ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
          : "bg-muted text-[var(--accent)]",
      )}
      aria-hidden
    >
      {signedIn ? (
        <Check className={compact ? "size-4" : "size-6"} strokeWidth={2.5} />
      ) : loggingIn ? (
        <Loader2 className={cn("animate-spin text-muted-foreground", compact ? "size-4" : "size-5")} />
      ) : (
        <FusedMark size={compact ? 18 : 24} />
      )}
    </span>
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-4">
        {mark}
        <div className="min-w-0 flex-1" role="status">
          {!status ? (
            <div className="text-sm text-muted-foreground">{error ? "Couldn't check the sign-in." : "Checking…"}</div>
          ) : signedIn ? (
            <>
              <div className={cn("font-semibold", compact ? "text-sm" : "text-base")}>
                You&rsquo;re signed in{handle ? <> as {handle}</> : null}
              </div>
              <div className="text-sm text-muted-foreground">{where}</div>
            </>
          ) : loggingIn ? (
            <>
              <div className={cn("font-semibold", compact ? "text-sm" : "text-base")}>Finish signing in in your browser</div>
              <div className="text-sm text-muted-foreground">
                This screen updates by itself when you are done.
                {loginUrl && (
                  <>
                    {" "}
                    No window opened?{" "}
                    <a
                      href={loginUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-foreground underline underline-offset-2"
                    >
                      Open the sign-in page
                    </a>
                    .
                  </>
                )}
              </div>
            </>
          ) : (
            <>
              <div className={cn("font-semibold", compact ? "text-sm" : "text-base")}>{where}</div>
              <div className="text-sm text-muted-foreground">
                The account you open Fused Workbench with. Signing in opens your browser.
              </div>
            </>
          )}
        </div>
        {!status ? null : signedIn ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            title="Sign out of Fused on this machine, to sign in as someone else."
            onClick={() => void onLogout()}
          >
            Use another account
          </Button>
        ) : loggingIn ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void onCancel()}>
            Cancel
          </Button>
        ) : (
          <Button variant="accent" size={compact ? "sm" : "default"} disabled={busy} onClick={() => void onLogin()}>
            Sign in
            <ExternalLink data-icon="inline-end" />
          </Button>
        )}
      </div>
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </div>
  );
}

export function SignInStep({ eyebrow, onWork }: { eyebrow: ReactNode; onWork: (busy: boolean) => void }) {
  const { status, error: loadError } = useWorkbenchShared();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const configured = status?.envs?.custom?.available !== false;
  // FUSED_RENDER_WORKBENCH_ENV pins one environment (a dev server): the
  // server refuses every other, so there is one sign-in, the pinned one's
  // (`env` null = the server's own auth env), and no deployment panel.
  const pinned = status?.locked === true;
  const main = useWorkbenchSignIn(pinned ? null : "prod", false);
  // Locked until a deployment is named: before that a custom sign-in is a
  // hosted one under another name.
  const company = useWorkbenchSignIn("custom", !status || !configured);

  // The deployment panel: shut for the many who use Fused hosted, open by
  // itself for someone whose machine already points at a deployment.
  const [openCompany, setOpenCompany] = useState<boolean | null>(null);
  const companyRelevant = !!status && !pinned && status.envs?.custom?.available === true;
  const showCompany = openCompany ?? companyRelevant;

  const companySigned = !pinned && company.signedIn;
  const anySigned = main.signedIn || companySigned;
  const known = main.status !== null;
  useEffect(() => {
    if (!known) return;
    reportStage("signin", anySigned ? "complete" : "pending", {
      envs: [main.signedIn ? (pinned ? "pinned" : "prod") : null, companySigned ? "custom" : null].filter(Boolean),
    });
  }, [known, anySigned, main.signedIn, companySigned, pinned]);
  // The Sign in button owns the yellow until someone is signed in.
  useEffect(() => onWork(known && !anySigned), [onWork, known, anySigned]);

  // SIGNING IN TO AN ENVIRONMENT TURNS IT ON. Only Fused hosted is on by
  // default (fusedcli `_enabled_envs_from`), and the last step lists canvases
  // from the environments that are on — so someone who signs in to their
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
  const mainWhere = !status
    ? "Fused"
    : pinned
      ? `${isWorkbenchEnv(status.workbench_env) ? ENV_NAMES[status.workbench_env].tag : status.workbench_env} (pinned by FUSED_RENDER_WORKBENCH_ENV)`
      : hostedHost
        ? `Fused, at ${hostedHost}`
        : "Fused";
  const companyHost = status && configured ? hostOf(status.envs.custom.base_url) : "";

  return (
    <div className="flex flex-col gap-6">
      <StepHeader
        eyebrow={eyebrow}
        title="Sign in to Fused"
        lead="Your canvases live in your Fused account. Sign in once and they show up here, ready to open."
      />

      {(error || loadError) && <ErrorBanner>{error || loadError}</ErrorBanner>}

      {status && !status.cli_found ? (
        <p className="rounded-xl border border-border bg-card px-5 py-4 text-sm leading-relaxed text-muted-foreground">
          This install is missing the Fused command line, which is what signs you in. Install it with{" "}
          <code>pip install &quot;fused-render[fused]&quot;</code> or set <code>FUSED_RENDER_FUSED_BIN</code>, then
          come back to this step.
        </p>
      ) : (
        <>
          <div className="rounded-xl border border-border bg-card p-5">
            <AccountBlock signIn={main} where={mainWhere} />
          </div>

          <ul className="m-0 grid list-none gap-3 p-0 sm:grid-cols-3">
            {UNLOCKS.map((u) => (
              <li key={u.title} className="flex flex-col gap-2 rounded-xl border border-border p-4">
                <span className="grid size-8 place-items-center rounded-md bg-muted text-muted-foreground">{u.icon}</span>
                <div className="text-sm font-medium">{u.title}</div>
                <div className="text-xs leading-relaxed text-muted-foreground">{u.body}</div>
              </li>
            ))}
          </ul>

          {status && !pinned && (
            <div className="rounded-xl border border-border">
              <button
                type="button"
                aria-expanded={showCompany}
                onClick={() => setOpenCompany(!showCompany)}
                className="flex w-full cursor-pointer appearance-none items-center justify-between gap-4 rounded-xl border-0 bg-transparent px-5 py-3 text-left text-sm text-foreground [font-family:inherit] outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span>
                  <span className="font-medium">My company runs its own Fused</span>
                  <span className="text-muted-foreground">
                    {" "}
                    {companySigned
                      ? `· signed in at ${companyHost}`
                      : configured
                        ? `· set up for ${companyHost}`
                        : "· most people can skip this"}
                  </span>
                </span>
                <ChevronDown
                  className={cn("size-4 shrink-0 text-muted-foreground transition-transform", showCompany && "rotate-180")}
                />
              </button>
              {showCompany && (
                <div className="flex flex-col gap-4 border-t border-border px-5 py-4">
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="min-w-0 flex-1 text-sm">
                      {configured ? (
                        <>
                          <div className="font-medium">Connected to {companyHost}</div>
                          <div className="text-muted-foreground">
                            Canvases from your company&rsquo;s Fused are opened from that address.
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="font-medium">First, tell the app where it is</div>
                          <div className="text-muted-foreground">
                            Some companies run Fused on their own servers. Whoever looks after it can give you its
                            settings; paste them in and the sign-in appears below.
                          </div>
                        </>
                      )}
                    </div>
                    <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
                      {configured ? "Edit settings" : "Add settings"}
                    </Button>
                  </div>
                  {configured && (
                    <AccountBlock signIn={company} where={`Your company's Fused, at ${companyHost}`} compact />
                  )}
                </div>
              )}
            </div>
          )}
        </>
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
