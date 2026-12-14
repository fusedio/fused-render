// Preferences › Integrations › Fused Workbench: a card per environment, and a
// page per environment that the card opens IN the settings column.
//
// THE DESIGN (owner, 2026-12-11; direction 4 of the mock canvas
// claude.ai/artifact/TxB7JnTFPye7DtNoAfjX1Y). The old section was a tree of
// rows: a switch per environment under the Workbench switch, two headings,
// a sign-in line and a red Log out under each, a separate Default
// environment row, and Add deployment / Edit file buttons in a heading. Now:
// - the Workbench switch (the `canvases` row), then the environments as cards
//   in the Connectors grid's look: Fused prod and each deployment, the
//   internal ones (staff only) behind a link, and an Add deployment card;
// - a card shows where it points and who is signed in, with Sign in on it
//   when nobody is; everything else is on its page;
// - the page (Edit and Remove icons in its head, switch "Show in Canvases",
//   the sign-in, Make default, address, connection, canvas folder) REPLACES the settings column,
//   with a back link. Not a side sheet and not a second dialog: Preferences
//   itself opens as a modal from the Settings menu (D1582), and a panel over
//   the modal looked wrong (owner). Escape goes back before it closes.
//
// WHERE THE PAGE IS: `?wb=<key>` (an environment), `?wb=+add`, or
// `?wb=<key>+edit`, owned by Preferences.tsx so a reload keeps it. A
// registry row's `?s=` (search, the Canvases catalog's links) opens the
// matching page: see `pageForSetting`.
//
// The machines behind it are unchanged and live in accounts.tsx: the shared
// status store, `useWorkbenchToggle` (last one off = Workbench off) and
// `useWorkbenchSignIn` (one sign-in at a time). Adding and editing a
// deployment is the DeploymentDialog body, drawn `inline`.
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, Pencil, Plus, Trash2 } from "lucide-react";
import {
  STAFF_WORKBENCH_ENVS,
  envInfo,
  orderedEnvs,
  removeDeployment,
  signingInText,
  takeoverTitle,
  type CanvasesStatus,
  type WorkbenchEnv,
} from "@apps/canvases/api";
import { DeploymentDialog } from "@apps/canvases/DeploymentDialog";
import { EnvChip } from "@apps/canvases/EnvChip";
import { FusedSettingsModal } from "@apps/canvases/FusedSettingsModal";
import { SignInPageLinks } from "@apps/canvases/SignInPageLinks";
import { getPrefs, putCanvasesEnabled, putWorkbenchEnv } from "@platform/lib/api";
import { publishCanvasesEnabled } from "@apps/canvases/feature-flag";
import { frameHoldsEscape } from "@platform/lib/settings-modal";
import { cn } from "@platform/lib/utils";
import { anyModalOpen } from "@platform/ui/modal/esc-stack";
import { ErrorBanner } from "@platform/ui/ErrorBanner";
import { Button } from "@platform/shadcn/ui/button";
import {
  CliMissingLine,
  CliOutdatedLine,
  afterDeploymentChange,
  enabledEnvsOf,
  reloadWorkbenchShared,
  useWorkbenchShared,
  useWorkbenchSignIn,
  useWorkbenchToggle,
} from "./accounts";
import { PointerRow } from "./ai";
import { hasEnvChoice, type SettingId } from "./registry";
import { RowSwitch, SettingsViewContext, labelId, rowId, usePrefWrite, type PrefControlProps } from "./SettingRow";
import { CanvasesControl } from "./toggles";

// ── Where the page is ───────────────────────────────────────────────────────

/** The environment page `?s=workbench-default` lands on: the default, read
 *  from the prefs once they are in. */
const DEFAULT_ENV = "@default";

export type WorkbenchPage =
  | { kind: "env"; env: WorkbenchEnv }
  | { kind: "edit"; env: WorkbenchEnv }
  /** `setup`: a workbench's Connect Fused Render link to start from (the
   *  `?add-deployment=` deep link, consumed once, never in the URL). */
  | { kind: "add"; setup?: string };

export const WB_PAGE_PARAM = "wb";

export function encodeWorkbenchPage(p: WorkbenchPage): string {
  if (p.kind === "add") return "+add";
  return p.kind === "edit" ? `${p.env}+edit` : p.env;
}

export function decodeWorkbenchPage(v: string | null): WorkbenchPage | null {
  if (!v) return null;
  if (v === "+add") return { kind: "add" };
  if (v.endsWith("+edit")) return v.length > 5 ? { kind: "edit", env: v.slice(0, -5) } : null;
  return { kind: "env", env: v };
}

/** A registry row that names one environment opens its page (a search hit,
 *  `DEFAULT_ENV_PREFS_URL`); the others land on the grid. */
export function pageForSetting(id: string): WorkbenchPage | null {
  switch (id) {
    case "workbench-prod":
      return { kind: "env", env: "prod" };
    case "workbench-unstable":
      return { kind: "env", env: "unstable" };
    case "workbench-staging":
      return { kind: "env", env: "staging" };
    case "workbench-default":
      return { kind: "env", env: DEFAULT_ENV };
    default:
      return null;
  }
}

// ── The section ─────────────────────────────────────────────────────────────

export function WorkbenchSection({
  prefs,
  onChange,
  onOpen,
}: PrefControlProps & { onOpen: (page: WorkbenchPage) => void }) {
  const { status, error: loadError } = useWorkbenchShared();
  const view = useContext(SettingsViewContext);
  const [showInternal, setShowInternal] = useState(false);
  const [editingFile, setEditingFile] = useState(false);
  const on = prefs.canvases?.enabled === true;

  // The staff verdict comes from a whoami (a sign-in on this page, or the
  // server's background check), after the page read its preferences: when
  // the status disagrees with them, re-read so the internal cards appear (or
  // go) without a reload. Once per verdict.
  const staff = status?.staff;
  const staffSeenRef = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    if (staff === undefined || staffSeenRef.current === staff) return;
    staffSeenRef.current = staff;
    if (staff !== (prefs.workbench?.staff === true)) void getPrefs().then(onChange, () => {});
  }, [staff, prefs.workbench?.staff, onChange]);

  const all = orderedEnvs(status);
  const internal = prefs.workbench?.staff === true ? all.filter((e) => STAFF_WORKBENCH_ENVS.includes(e)) : [];
  const shown = [...all.filter((e) => !STAFF_WORKBENCH_ENVS.includes(e)), ...(showInternal ? internal : [])];
  const supported = status?.named_envs_supported !== false;
  const pinned = status?.locked === true;
  const defaultEnv = prefs.workbench?.env ?? "";

  return (
    <section className="settings-section wb-section" aria-label="Fused Workbench">
      <h3 className="settings-section-title">Fused Workbench</h3>
      <div className="settings-card">
        <CanvasesControl prefs={prefs} onChange={onChange} />
      </div>
      {on && (
        <>
          {loadError && <ErrorBanner>{loadError}</ErrorBanner>}
          {status && (!status.cli_found || !supported || pinned) && (
            <div className="settings-card wb-notice">
              {!status.cli_found && <CliMissingLine />}
              {status.cli_found && !supported && <CliOutdatedLine />}
              {pinned && (
                <div className="settings-subrow">
                  <span className="settings-subrow-main">
                    Pinned to <b>{status.workbench_env}</b> by <code>FUSED_RENDER_WORKBENCH_ENV</code>.
                  </span>
                </div>
              )}
            </div>
          )}
          <div className="settings-connect-grid wb-grid" id={rowId("workbench-hosted")}>
            {shown.map((env) => (
              <EnvCard
                key={env}
                env={env}
                status={status}
                isDefault={env === defaultEnv && (prefs.workbench?.enabled ?? []).includes(env)}
                onOpen={() => onOpen({ kind: "env", env })}
              />
            ))}
            <button
              type="button"
              id={rowId("workbench-deployments")}
              className={cn("wb-card-add", view.flashId === "workbench-deployments" && "is-flash")}
              disabled={!status || !supported}
              title={!supported ? "Needs a newer fused CLI" : undefined}
              onClick={() => onOpen({ kind: "add" })}
            >
              <Plus aria-hidden="true" />
              Add deployment
            </button>
          </div>
          <div className="wb-links">
            {internal.length > 0 && (
              <button type="button" aria-expanded={showInternal} onClick={() => setShowInternal((v) => !v)}>
                {showInternal ? "Hide internal environments" : `Internal environments (${internal.length})`}
              </button>
            )}
            <button type="button" disabled={!status} onClick={() => setEditingFile(true)}>
              Edit settings.toml
            </button>
          </div>
          {editingFile && (
            <FusedSettingsModal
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
      )}
    </section>
  );
}

function EnvCard({
  env,
  status,
  isDefault,
  onOpen,
}: {
  env: WorkbenchEnv;
  status: CanvasesStatus | null;
  isDefault: boolean;
  onOpen: () => void;
}) {
  const view = useContext(SettingsViewContext);
  const info = envInfo(env, status);
  const entry = status?.envs?.[env];
  const internal = STAFF_WORKBENCH_ENVS.includes(env);
  const enabled = status ? enabledEnvsOf(status).includes(env) : false;
  const problem = entry?.problem ?? null;
  const supported = status?.named_envs_supported !== false;
  const usable = info.kind === "hosted" || (!!entry?.available && supported && !problem);

  let foot: ReactNode;
  if (!status) foot = <span className="wb-card-status">Checking…</span>;
  else if (problem) foot = <span className="wb-card-status settings-dot settings-dot-warn">Needs fixing</span>;
  else if (!enabled) foot = <span className="wb-card-status settings-dot settings-dot-idle">Off</span>;
  else if (internal) foot = <span className="wb-card-status">Uses your Fused prod sign-in</span>;
  else if (!status.cli_found) foot = <span className="wb-card-status">The fused CLI is missing</span>;
  else foot = <CardSignIn env={env} locked={!usable} />;

  return (
    <div
      className={cn(
        "settings-card wb-card",
        isDefault && "is-default",
        status && !enabled && "is-off",
        view.flashId === `workbench-${env}` && "is-flash",
      )}
    >
      <button type="button" className="wb-card-cover" aria-label={`Open ${info.label}`} onClick={onOpen} />
      <div className="wb-card-head">
        <EnvChip env={env} status={status} className="wb-chip" />
        <div className="wb-card-title">
          <div className="wb-card-name">{info.label}</div>
          <div className="wb-card-host">
            {info.host || "No URL"}
            {entry?.embed_proxy ? " · local proxy" : ""}
          </div>
          {(isDefault || internal) && (
            <div className="wb-card-tags">
              {isDefault && <span className="wb-tag wb-tag-default">Default</span>}
              {internal && <span className="wb-tag">Internal</span>}
            </div>
          )}
        </div>
      </div>
      <div className="wb-card-foot">{foot}</div>
    </div>
  );
}

/** The card's sign-in: who, or a Sign in. Signing out is on the page. */
function CardSignIn({ env, locked }: { env: WorkbenchEnv; locked: boolean }) {
  const si = useWorkbenchSignIn(env, locked);
  if (!si.status) {
    return <span className="wb-card-status">{si.error ? "Couldn't check the sign-in" : "Checking…"}</span>;
  }
  if (si.loggingIn) {
    return (
      <>
        {/* The sign-in page's links are on the environment's page (the card
            opens it): in the card's foot they were cut to an ellipsis. */}
        <span className="wb-card-status">Finish in your browser…</span>
        <Button variant="outline" size="sm" disabled={si.busy} onClick={() => void si.onCancel()}>
          Cancel
        </Button>
      </>
    );
  }
  if (si.signedIn) {
    return (
      <span className="wb-card-status settings-dot">
        {si.handle ? <b>{si.handle}</b> : "Signed in"}
      </span>
    );
  }
  // Another env's sign-in waits in the browser: said, and Sign in stays
  // pressable — pressing it stops that one (`startLogin` takes over), so a
  // sign-in someone walked away from never holds this card.
  return (
    <>
      {si.waitingOn ? (
        <span className="wb-card-status settings-dot settings-dot-warn">{signingInText(si.waitingOn, si.shared)}</span>
      ) : (
        <span className="wb-card-status settings-dot settings-dot-idle" title={si.error ?? undefined}>
          {si.error ? "Sign-in failed" : "Not signed in"}
        </span>
      )}
      <Button
        variant={si.waitingOn ? "outline" : "accent"}
        size="sm"
        disabled={si.busy || locked}
        title={si.waitingOn ? takeoverTitle(si.waitingOn, si.shared) : undefined}
        onClick={() => void si.onLogin()}
      >
        Sign in
      </Button>
    </>
  );
}

// ── The pages ───────────────────────────────────────────────────────────────

/** One of the section's pages, drawn by Preferences in place of the column.
 *  Escape goes back a level, unless a menu, a dialog or a field holds it:
 *  the settings modal (platform/lib/settings-modal) closes on an Escape that
 *  reaches its window un-spent, so this one is spent on the document first. */
export function WorkbenchPageView({
  page,
  prefs,
  onChange,
  onOpen,
  onBack,
}: PrefControlProps & {
  page: WorkbenchPage;
  onOpen: (page: WorkbenchPage) => void;
  onBack: () => void;
}) {
  const { status } = useWorkbenchShared();
  const env = page.kind === "add" ? null : page.env === DEFAULT_ENV ? prefs.workbench?.env || "prod" : page.env;
  const back = page.kind === "edit" && env ? () => onOpen({ kind: "env", env }) : onBack;

  const backRef = useRef(back);
  backRef.current = back;
  useEffect(() => {
    let held = false;
    const capture = (e: KeyboardEvent) => {
      if (e.key === "Escape") held = frameHoldsEscape(document, anyModalOpen());
    };
    const bubble = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || held) return;
      const t = e.target as HTMLElement | null;
      // A field keeps its first Escape (the modal blurs it; a page does nothing).
      if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable)) return;
      e.preventDefault();
      backRef.current();
    };
    document.addEventListener("keydown", capture, true);
    document.addEventListener("keydown", bubble);
    return () => {
      document.removeEventListener("keydown", capture, true);
      document.removeEventListener("keydown", bubble);
    };
  }, []);

  // A page for an environment that is not there (removed, a stale link):
  // back to the grid once the status says so.
  const gone = !!env && !!status && !orderedEnvs(status).includes(env);
  useEffect(() => {
    if (gone) onBack();
  }, [gone, onBack]);
  if (gone) return null;

  if (page.kind === "add") {
    return (
      <div className="wb-page">
        <BackLink label="Integrations" onClick={onBack} />
        <div className="wb-page-head">
          <div>
            <h2>Add deployment</h2>
            <p>Your company&rsquo;s own Fused, with its own sign-in and canvases.</p>
          </div>
        </div>
        <DeploymentDialog
          inline
          status={status}
          initialSetup={page.setup}
          onClose={onBack}
          onSaved={async (key) => {
            // Adding a company's deployment is asking for Fused Workbench:
            // the master switch comes on with it (2026-12-14: a setup link
            // added and signed in a deployment on an install whose switch was
            // off, and no Canvases page appeared).
            if (!prefs.canvases.enabled) {
              try {
                publishCanvasesEnabled((await putCanvasesEnabled(true)).canvases.enabled);
              } catch {
                // The switch stays where it was; the row below still says so.
              }
            }
            // After the status names it, or the page's gone-check sends it
            // straight back to the grid.
            await afterDeploymentChange(onChange);
            onOpen({ kind: "env", env: key });
          }}
        />
      </div>
    );
  }

  if (page.kind === "edit") {
    const info = envInfo(env!, status);
    return (
      <div className="wb-page">
        <BackLink label={info.label} onClick={back} />
        <div className="wb-page-head">
          <EnvChip env={env!} status={status} className="wb-chip wb-chip-lg" />
          <div>
            <h2>Edit {info.label}</h2>
            <p>{info.host || "No URL"}</p>
          </div>
        </div>
        {status && (
          <DeploymentDialog
            inline
            envKey={env}
            status={status}
            onClose={back}
            onSaved={() => {
              void afterDeploymentChange(onChange);
              back();
            }}
            onRemoved={() => {
              void afterDeploymentChange(onChange);
              onBack();
            }}
          />
        )}
      </div>
    );
  }

  return <EnvPage env={env!} prefs={prefs} onChange={onChange} onBack={onBack} onEdit={() => onOpen({ kind: "edit", env: env! })} />;
}

function BackLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="wb-back" onClick={onClick}>
      <ChevronLeft aria-hidden="true" />
      {label}
    </button>
  );
}

function EnvPage({
  env,
  prefs,
  onChange,
  onBack,
  onEdit,
}: PrefControlProps & { env: WorkbenchEnv; onBack: () => void; onEdit: () => void }) {
  const { status, error: loadError, toggling } = useWorkbenchShared();
  const { on, lastOn, internal, error, onToggle } = useWorkbenchToggle(env, onChange);
  const def = usePrefWrite(onChange);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const info = envInfo(env, status);
  const entry = status?.envs?.[env];
  const deployment = info.kind === "deployment";
  const supported = status?.named_envs_supported !== false;
  const pinned = status?.locked === true;
  const problem = entry?.problem ?? null;
  const usable = !deployment || (!!entry?.available && supported && !problem);
  const isDefault = prefs.workbench?.env === env;
  const workbenchOn = prefs.canvases?.enabled === true;

  const onRemove = async () => {
    setRemoving(true);
    setRemoveError(null);
    try {
      await removeDeployment(env);
      await afterDeploymentChange(onChange);
      onBack();
    } catch (e) {
      setRemoveError((e as Error).message);
      setRemoving(false);
    }
  };

  return (
    <div className="wb-page">
      <BackLink label="Integrations" onClick={onBack} />
      <div className="wb-page-head">
        <EnvChip env={env} status={status} className="wb-chip wb-chip-lg" />
        <div className="wb-page-title">
          <h2>{info.label}</h2>
          <p>{info.host || "No URL"}</p>
        </div>
        {isDefault && on && <span className="wb-tag wb-tag-default">Default</span>}
        {deployment && (
          <div className="wb-page-actions">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Edit ${info.label}`}
              title="Edit"
              disabled={!status || !supported}
              onClick={onEdit}
            >
              <Pencil />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              className="wb-page-delete"
              aria-label={`Remove ${info.label}`}
              title="Remove"
              disabled={!status || !supported || removing}
              onClick={() => setConfirmRemove(true)}
            >
              <Trash2 />
            </Button>
          </div>
        )}
      </div>

      {confirmRemove && (
        <div className="settings-card wb-confirm">
          <span>
            Remove {info.label}? Its canvases stay in <code>~/Fused/canvas/{env}</code>.
          </span>
          <Button variant="outline" size="sm" disabled={removing} onClick={() => setConfirmRemove(false)}>
            Cancel
          </Button>
          <Button variant="destructive" size="sm" disabled={removing} onClick={() => void onRemove()}>
            {removing ? "Removing…" : "Remove"}
          </Button>
        </div>
      )}
      {removeError && <ErrorBanner>{removeError}</ErrorBanner>}

      {(loadError || error) && <ErrorBanner>{loadError || error}</ErrorBanner>}
      {problem && <ErrorBanner>{problem}</ErrorBanner>}

      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-row-main">
            <div className="settings-row-label" id={labelId(`wb-${env}`)}>
              Show in Canvases
            </div>
            <div className="settings-row-status">
              {pinned
                ? "Pinned by FUSED_RENDER_WORKBENCH_ENV."
                : lastOn
                  ? "The only one on: turning it off turns Fused Workbench off."
                  : isDefault && on && hasEnvChoice(prefs)
                    ? "The default: turning it off makes the next one on the default."
                    : internal
                      ? "Internal. Uses your Fused prod sign-in."
                      : "Its canvases in the Canvases list."}
            </div>
          </div>
          <div className="settings-row-control">
            <RowSwitch
              id={`wb-${env}`}
              checked={on}
              disabled={!status || toggling || pinned || !workbenchOn || (deployment && !supported)}
              title={deployment && !supported ? "Needs a newer fused CLI" : undefined}
              onChange={(v) => void onToggle(v)}
            />
          </div>
        </div>
        {status && on && !internal && !status.cli_found && (
          <div className="settings-row">
            <CliMissingLine />
          </div>
        )}
        {status && on && !internal && status.cli_found && (!deployment || supported) && !problem && (
          <SignInRow env={env} locked={!usable} />
        )}
      </div>

      <div className="settings-card">
        {hasEnvChoice(prefs) && (
          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-row-label">Default environment</div>
              <div className="settings-row-status">
                Where the canvas list starts, and what the fused command line, sharing and S3 buckets use.
              </div>
            </div>
            <div className="settings-row-control">
              {isDefault ? (
                <span className="wb-row-value">This one</span>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={def.busy || !on || pinned}
                  title={!on ? "Turn it on first" : pinned ? "Pinned by FUSED_RENDER_WORKBENCH_ENV" : undefined}
                  onClick={() => void def.run(() => putWorkbenchEnv(env))}
                >
                  Make default
                </Button>
              )}
            </div>
            {def.error && (
              <div className="settings-row-extra">
                <ErrorBanner>{def.error}</ErrorBanner>
              </div>
            )}
          </div>
        )}
        {deployment && (
          <>
            <div className="settings-row">
              <div className="settings-row-main">
                <div className="settings-row-label">Address</div>
                <div className="settings-row-status">{entry?.api_url || entry?.base_url || "No URL"}</div>
              </div>
            </div>
            <div className="settings-row">
              <div className="settings-row-main">
                <div className="settings-row-label">Connection</div>
                <div className="settings-row-status">{entry?.embed_proxy ? "Through a local proxy" : "Directly"}</div>
              </div>
            </div>
          </>
        )}
        <div className="settings-row">
          <div className="settings-row-main">
            <div className="settings-row-label">Canvas folder</div>
            <div className="settings-row-status">
              <code>{entry?.canvases_dir || `~/Fused/canvas/${env}`}</code>
            </div>
          </div>
        </div>
      </div>

    </div>
  );
}

/** The page's sign-in row: who, and Sign out; or Sign in. */
function SignInRow({ env, locked }: { env: WorkbenchEnv; locked: boolean }) {
  const si = useWorkbenchSignIn(env, locked);
  let text: ReactNode;
  let control: ReactNode = null;
  if (!si.status) {
    text = si.error ? null : "Checking…";
  } else if (si.loggingIn) {
    text = (
      <>
        Finish signing in in the browser window that just opened.
        {si.loginUrl && (
          <>
            {" "}No window, or the wrong browser?{" "}
            <SignInPageLinks url={si.loginUrl} />
          </>
        )}
      </>
    );
    control = (
      <Button variant="outline" size="sm" disabled={si.busy} onClick={() => void si.onCancel()}>
        Cancel
      </Button>
    );
  } else if (si.signedIn) {
    text = <span className="settings-dot">Signed in{si.handle ? <> as <b>{si.handle}</b></> : null}</span>;
    control = (
      <Button
        variant="outline"
        size="sm"
        disabled={si.busy}
        title="Sign out of Fused on this machine. Canvas sync stops until you sign in again."
        onClick={() => void si.onLogout()}
      >
        Sign out
      </Button>
    );
  } else {
    text = si.waitingOn ? (
      <span className="settings-dot settings-dot-warn">{signingInText(si.waitingOn, si.shared)}</span>
    ) : (
      <span className="settings-dot settings-dot-idle">Not signed in</span>
    );
    control = (
      <Button
        variant={locked || si.waitingOn ? "outline" : "accent"}
        size="sm"
        disabled={si.busy || locked}
        title={
          locked
            ? "Fix the deployment's settings first"
            : si.waitingOn
              ? takeoverTitle(si.waitingOn, si.shared)
              : undefined
        }
        onClick={() => void si.onLogin()}
      >
        Sign in
      </Button>
    );
  }
  return (
    <div className="settings-row">
      <div className="settings-row-main">
        <div className="settings-row-label">Account</div>
        <div className="settings-row-status">{text}</div>
      </div>
      {control && <div className="settings-row-control">{control}</div>}
      {si.error && (
        <div className="settings-row-extra">
          <ErrorBanner>{si.error}</ErrorBanner>
        </div>
      )}
    </div>
  );
}

// ── Search ──────────────────────────────────────────────────────────────────

/** A search hit for one of the section's registry rows: a door to its page
 *  (an environment) or to the section. */
function pointerTo(id: SettingId, label: string) {
  return function WorkbenchPointer() {
    const view = useContext(SettingsViewContext);
    return <PointerRow id={id} to={() => view.jump(id)} label={label} />;
  };
}

export const WorkbenchHostedPointer = pointerTo("workbench-hosted", "Show");
export const WorkbenchProdPointer = pointerTo("workbench-prod", "Open");
export const WorkbenchUnstablePointer = pointerTo("workbench-unstable", "Open");
export const WorkbenchStagingPointer = pointerTo("workbench-staging", "Open");
export const WorkbenchDeploymentsPointer = pointerTo("workbench-deployments", "Show");
export const WorkbenchDefaultPointer = pointerTo("workbench-default", "Open");

