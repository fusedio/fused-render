// Add or edit one named Fused deployment: an `[envs.<key>]` table in
// ~/.fused/settings.toml. The server writes it through the fused CLI
// (`fused env add`, so fused-py stays the one writer of its own file); this
// dialog only gathers the fields. Two ways in: the Form, or Paste TOML (a
// block from the deployment's admins), which is parsed server-side and fills
// the form — nothing is written until Save.
//
// The KEY is the environment's id everywhere (the route, the clone folder
// ~/Fused/canvas/<key>, FUSED_ENV=<key>): suggested from the URL's host,
// checked live, and locked once the deployment exists.
//
// Editing: the status carries no sign-in fields, so they start empty and an
// empty one is not sent — the save merges (`replace`), so what the file has
// is kept. Remove lives here too, confirmed in place.
//
// Shared by Preferences (Fused Workbench), the Canvases catalog (a
// deployment with a problem) and the first-run sign-in step.
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Modal } from "@platform/ui/modal/Modal";
import { Button } from "@platform/shadcn/ui/button";
import { Input } from "@platform/shadcn/ui/input";
import { Label } from "@platform/shadcn/ui/label";
import { Switch } from "@platform/shadcn/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@platform/shadcn/ui/tabs";
import { Textarea } from "@platform/shadcn/ui/textarea";
import {
  deploymentKeyError,
  envInfo,
  parseDeployments,
  removeDeployment,
  saveDeployment,
  suggestDeploymentKey,
  type CanvasesStatus,
  type DeploymentAuth,
  type DeploymentDraft,
} from "./api";

type AuthField = Exclude<keyof DeploymentAuth, "credentials_path">;

const AUTH_FIELDS: readonly { key: AuthField; label: string; placeholder: string }[] = [
  { key: "authorize_url", label: "Authorize URL", placeholder: "https://login.example.com/authorize" },
  { key: "oauth_token_url", label: "Token URL", placeholder: "https://login.example.com/oauth/token" },
  { key: "logout_url", label: "Log out URL", placeholder: "https://login.example.com/v2/logout" },
  { key: "client_id", label: "Client ID", placeholder: "" },
  { key: "audience", label: "Audience", placeholder: "" },
];

interface FormState {
  url: string;
  label: string;
  key: string;
  /** The key was typed (or pasted), so the URL no longer suggests it. */
  keyTouched: boolean;
  auth: DeploymentAuth;
  embedProxy: boolean;
}

const trimmedAuth = (auth: DeploymentAuth): DeploymentAuth | undefined => {
  const out: DeploymentAuth = {};
  for (const [k, v] of Object.entries(auth) as [keyof DeploymentAuth, string | undefined][]) {
    const t = (v ?? "").trim();
    if (t) out[k] = t;
  }
  return Object.keys(out).length ? out : undefined;
};

export function DeploymentDialog({
  envKey,
  status,
  onClose,
  onSaved,
  onRemoved,
}: {
  /** The deployment to edit; absent: add a new one. */
  envKey?: string | null;
  /** The status in hand: the existing keys (for the key check) and, when
   *  editing, what to start from. */
  status: CanvasesStatus | null;
  onClose: () => void;
  /** Written; the caller re-reads the status (and prefs: a new key is turned on). */
  onSaved: (key: string) => void;
  /** Removed; the caller re-reads likewise. */
  onRemoved?: (key: string) => void;
}) {
  const editing = !!envKey;
  const existing = useMemo(() => status?.deployments ?? [], [status]);
  const entry = envKey ? status?.envs?.[envKey] : undefined;
  const [form, setForm] = useState<FormState>(() => ({
    url: entry ? (entry.api_url ?? entry.base_url ?? "") : "",
    label: envKey && entry?.label && entry.label !== envKey ? entry.label : "",
    key: envKey ?? "",
    keyTouched: editing,
    // Not even the credentials file: the status's is the expanded default,
    // and sending it back would write it into the table.
    auth: {},
    embedProxy: entry?.embed_proxy ?? true,
  }));
  const [initial] = useState(form);
  const [tab, setTab] = useState<"form" | "toml">("form");
  const [toml, setToml] = useState("");
  const [parseNote, setParseNote] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  // The URL field takes focus: shadcn's Input is a function component that
  // (React 18) passes no ref, so the element is found by its id once the
  // dialog is up, and the Modal told to focus it (`focusSignal`).
  const urlRef = useRef<HTMLElement | null>(null);
  const [focusSignal, setFocusSignal] = useState(0);
  useEffect(() => {
    urlRef.current = document.getElementById("deployment-url");
    if (urlRef.current) setFocusSignal((n) => n + 1);
  }, []);

  const set = (patch: Partial<FormState>) => setForm((f) => ({ ...f, ...patch }));
  const setAuth = (k: keyof DeploymentAuth, v: string) => setForm((f) => ({ ...f, auth: { ...f.auth, [k]: v } }));

  const keyError = editing ? null : deploymentKeyError(form.key, existing);
  const urlMissing = !form.url.trim();
  const dirty = JSON.stringify(form) !== JSON.stringify(initial) || toml.trim() !== "";
  const label = envKey ? envInfo(envKey, status).label : "";
  const clones = entry?.cloned_count ?? 0;

  const onUrl = (url: string) =>
    setForm((f) => ({ ...f, url, ...(f.keyTouched ? {} : { key: suggestDeploymentKey(url) }) }));

  const fill = (d: DeploymentDraft) =>
    setForm((f) => {
      const key = editing ? f.key : d.key || (f.keyTouched ? f.key : suggestDeploymentKey(d.url || f.url));
      return {
        url: d.url || f.url,
        label: d.label && d.label !== d.key ? d.label : f.label,
        key,
        keyTouched: editing || !!d.key || f.keyTouched,
        auth: { ...f.auth, ...(d.auth ?? {}) },
        embedProxy: typeof d.embed_proxy === "boolean" ? d.embed_proxy : f.embedProxy,
      };
    });

  const onParse = async () => {
    if (busy || !toml.trim()) return;
    setBusy(true);
    setErr(null);
    setParseNote(null);
    try {
      const { deployments } = await parseDeployments(toml);
      const first = deployments[0];
      if (!first) {
        setErr("No deployment found in that text.");
        return;
      }
      fill(first);
      if (first.auth?.credentials_path) setAdvanced(true);
      if (deployments.length > 1) {
        setParseNote(
          `Found ${deployments.length} deployments; filled in the first${first.key ? ` (${first.key})` : ""}. Add the others one at a time.`,
        );
      } else if (editing && first.key && first.key !== envKey) {
        setParseNote(`The pasted key "${first.key}" is ignored: a deployment's key cannot change.`);
      }
      setTab("form");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const onSave = async () => {
    if (busy || keyError || urlMissing) return;
    setBusy(true);
    setErr(null);
    try {
      const key = editing ? envKey! : form.key;
      const r = await saveDeployment({
        key,
        // Empty: the table names no label and the key stands in for it.
        label: form.label.trim(),
        url: form.url.trim(),
        auth: trimmedAuth(form.auth),
        embed_proxy: form.embedProxy,
        ...(editing ? { replace: true } : {}),
      });
      onSaved(r.key || key);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };

  const onRemove = async () => {
    if (busy || !envKey) return;
    setBusy(true);
    setErr(null);
    try {
      await removeDeployment(envKey);
      onRemoved?.(envKey);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };

  const field = "flex flex-col gap-1.5";
  const hint = "m-0 text-[12px] text-[var(--fg-muted)]";

  return (
    <Modal
      title={editing ? `Edit ${label}` : "Add deployment"}
      onClose={onClose}
      busy={busy}
      dirty={dirty}
      width={560}
      initialFocus={urlRef}
      focusSignal={focusSignal}
      footer={
        confirmRemove ? (
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
            <span className="mr-auto text-[13px] text-[var(--fg-muted)]">
              Remove {label}?{" "}
              {clones > 0
                ? `Its ${clones === 1 ? "canvas stays" : `${clones} canvases stay`} on disk in ~/Fused/canvas/${envKey}`
                : `Its clones stay on disk in ~/Fused/canvas/${envKey}`}
              , and its sign-in file is kept.
            </span>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirmRemove(false)}>
              Cancel
            </Button>
            <Button variant="destructive" size="sm" disabled={busy} onClick={() => void onRemove()}>
              {busy ? "Removing…" : "Remove"}
            </Button>
          </div>
        ) : (
          <div className="flex w-full items-center justify-end gap-2">
            {editing && (
              <Button
                variant="destructive"
                size="sm"
                className="mr-auto"
                disabled={busy}
                onClick={() => setConfirmRemove(true)}
              >
                Remove deployment
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            {tab === "toml" ? (
              <Button size="sm" disabled={busy || !toml.trim()} onClick={() => void onParse()}>
                {busy ? "Reading…" : "Fill in the form"}
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={busy || !!keyError || urlMissing}
                title={urlMissing ? "Add the deployment URL" : (keyError ?? undefined)}
                onClick={() => void onSave()}
              >
                {busy ? "Saving…" : editing ? "Save" : "Add deployment"}
              </Button>
            )}
          </div>
        )
      }
    >
      <Tabs value={tab} onValueChange={(v) => setTab(v as "form" | "toml")}>
        <TabsList>
          <TabsTrigger value="form">Form</TabsTrigger>
          <TabsTrigger value="toml">Paste TOML</TabsTrigger>
        </TabsList>

        <TabsContent value="form" className="flex flex-col gap-4 pt-2">
          <div className={field}>
            <Label htmlFor="deployment-url">Deployment URL</Label>
            <Input
              id="deployment-url"
              value={form.url}
              placeholder="https://fused.example.com"
              spellCheck={false}
              autoComplete="off"
              disabled={busy}
              onChange={(e) => onUrl(e.target.value)}
            />
            <p className={hint}>The API path /server/v1 is added unless the URL has one.</p>
          </div>

          <div className={field}>
            <Label htmlFor="deployment-label">Name</Label>
            <Input
              id="deployment-label"
              value={form.label}
              placeholder={form.key || "Acme on-prem"}
              autoComplete="off"
              disabled={busy}
              onChange={(e) => set({ label: e.target.value })}
            />
          </div>

          <div className={field}>
            <Label htmlFor="deployment-key">Key</Label>
            <Input
              id="deployment-key"
              className="font-mono"
              value={form.key}
              placeholder="acme"
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
              readOnly={editing}
              disabled={busy || editing}
              aria-invalid={!!keyError && form.key !== "" ? true : undefined}
              onChange={(e) => set({ key: e.target.value.trim().toLowerCase(), keyTouched: true })}
            />
            {!editing && form.key !== "" && keyError && (
              <p className="m-0 text-[12px] text-[var(--destructive)]" role="alert">
                {keyError}
              </p>
            )}
            <p className={hint}>
              Names the clone folder <code>~/Fused/canvas/{form.key || "<key>"}</code> and{" "}
              <code>FUSED_ENV={form.key || "<key>"}</code>. It cannot change later.
            </p>
          </div>

          <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
            <legend className="mb-1 p-0 text-[13px] font-medium">Sign-in</legend>
            <p className={hint}>
              {editing
                ? "From your deployment's admins. Leave a field empty to keep what the file has."
                : "From your deployment's admins. Leave these empty if it uses Fused's own sign-in."}
            </p>
            {AUTH_FIELDS.map((f) => (
              <div key={f.key} className={field}>
                <Label htmlFor={`deployment-${f.key}`}>{f.label}</Label>
                <Input
                  id={`deployment-${f.key}`}
                  value={form.auth[f.key] ?? ""}
                  placeholder={f.placeholder}
                  spellCheck={false}
                  autoComplete="off"
                  disabled={busy}
                  onChange={(e) => setAuth(f.key, e.target.value)}
                />
              </div>
            ))}
            <button
              type="button"
              className="inline-flex w-fit items-center gap-1 border-0 bg-transparent p-0 text-[12.5px] text-[var(--fg-muted)] hover:text-[var(--fg)]"
              aria-expanded={advanced}
              onClick={() => setAdvanced((a) => !a)}
            >
              <ChevronRight className={advanced ? "size-3.5 rotate-90" : "size-3.5"} aria-hidden />
              Advanced
            </button>
            {advanced && (
              <div className={field}>
                <Label htmlFor="deployment-credentials_path">Credentials file</Label>
                <Input
                  id="deployment-credentials_path"
                  className="font-mono"
                  value={form.auth.credentials_path ?? ""}
                  placeholder={entry?.credentials_path || `~/.fused/credentials-${form.key || "<key>"}`}
                  spellCheck={false}
                  autoComplete="off"
                  disabled={busy}
                  onChange={(e) => setAuth("credentials_path", e.target.value)}
                />
              </div>
            )}
          </fieldset>

          <div className="flex items-start justify-between gap-4">
            <div className="flex flex-col gap-0.5">
              <Label htmlFor="deployment-proxy">Open canvases through a local proxy</Label>
              <p className={hint}>For a deployment whose workbench sits behind a sign-in gate.</p>
            </div>
            <Switch
              id="deployment-proxy"
              checked={form.embedProxy}
              disabled={busy}
              onCheckedChange={(c) => set({ embedProxy: !!c })}
            />
          </div>
        </TabsContent>

        <TabsContent value="toml" className="flex flex-col gap-2 pt-2">
          <p className={hint}>
            Paste the block your admins gave you: an <code>[envs.&lt;key&gt;]</code> table, or a whole
            settings file. It fills in the form; nothing is saved until you save there.
          </p>
          <Textarea
            className="min-h-48 font-mono text-[12.5px]"
            value={toml}
            placeholder={'[envs.acme]\nlabel = "Acme on-prem"\nbase_url = "https://fused.acme.internal"\n\n[envs.acme.auth]\nclient_id = "…"'}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            wrap="off"
            disabled={busy}
            aria-label="Deployment TOML"
            onChange={(e) => setToml(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void onParse();
              }
            }}
          />
        </TabsContent>
      </Tabs>
      {parseNote && <p className={hint + " mt-3"}>{parseNote}</p>}
      {err && (
        <p className="canvases-settings-error" role="alert">
          {err}
        </p>
      )}
    </Modal>
  );
}
