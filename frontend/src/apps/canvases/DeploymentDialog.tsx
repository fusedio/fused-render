// Add or edit one named Fused deployment: an `[envs.<key>]` table in
// ~/.fused/settings.toml. The server writes it through the fused CLI
// (`fused env add`, so fused-py stays the one writer of its own file); this
// dialog only gathers the fields.
//
// ADDING IS ADDRESS-FIRST (owner, 2026-12-07: the old form of eight fields
// and a TOML tab "needed someone from Fused on a call"). One required field,
// the address the person opens the workbench at, then the sign-in settings
// from the easiest source there is:
//   1. the workbench itself — "Open workbench" lands on its Connect Fused
//      Render dialog, whose link (`fused-render://open?deployment=…`) opens
//      this dialog already filled in (`initialSetup`);
//   2. a paste — that link, its JSON, or a settings block from an admin, read
//      as it is pasted (server-side, `deployments/parse`);
//   3. by hand — the sign-in domain and client ID; the three sign-in URLs are
//      always `https://<domain>/authorize`, `/oauth/token`, `/v2/logout`.
// Everything else (name, key, audience, credentials file, proxy) is
// prefilled and folded under More options. A confirm screen then says in
// plain words what will happen, and one click adds the deployment and opens
// the browser to sign in.
//
// The proxy is detected, not asked: an anonymous request to the workbench
// that is redirected to a sign-in page means a gate only the local proxy
// gets through (`deployments/check`).
//
// The KEY is the environment's id everywhere (the route, the clone folder
// ~/Fused/canvas/<key>, FUSED_ENV=<key>): suggested from the address, kept
// unique, and locked once the deployment exists.
//
// EDITING is one screen with the same fields, prefilled from the table
// (`status.envs[key].auth`), with Remove at the bottom.
//
// Shared by Preferences (Fused Workbench), the Canvases catalog (a
// deployment with a problem) and the first-run sign-in step.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, ExternalLink } from "lucide-react";
import { Modal } from "@platform/ui/modal/Modal";
import { Button } from "@platform/shadcn/ui/button";
import { Input } from "@platform/shadcn/ui/input";
import { Label } from "@platform/shadcn/ui/label";
import { Textarea } from "@platform/shadcn/ui/textarea";
import { cn } from "@platform/lib/utils";
import {
  checkDeployment,
  deploymentKeyError,
  envInfo,
  parseDeployments,
  removeDeployment,
  saveDeployment,
  startLogin,
  suggestDeploymentKey,
  type CanvasesStatus,
  type DeploymentAuth,
  type DeploymentCheck,
  type DeploymentDraft,
} from "./api";
import { envChipStyle } from "./EnvChip";

/** The audience fused's own sign-in asks for (the server's default too). */
const DEFAULT_AUDIENCE = "fused-python-api";

type Proxy = "auto" | "on" | "off";

interface FormState {
  url: string;
  label: string;
  key: string;
  /** The key was typed, so the address no longer suggests it. */
  keyTouched: boolean;
  auth: DeploymentAuth;
  proxy: Proxy;
  /** Read from a workbench setup link. */
  fromLink: boolean;
}

/** `https://` added to a bare host, so `fused.acme.example.com` works. */
const withScheme = (url: string) => {
  const t = url.trim();
  return !t || /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`;
};

const validUrl = (url: string) => {
  try {
    const u = new URL(withScheme(url));
    return (u.protocol === "https:" || u.protocol === "http:") && !!u.hostname;
  } catch {
    return false;
  }
};

const hostOf = (url: string | undefined) => {
  if (!url) return "";
  try {
    return new URL(withScheme(url)).hostname;
  } catch {
    return "";
  }
};

/** The sign-in domain the three URLs share, when they follow the pattern. */
const domainOf = (auth: DeploymentAuth) => hostOf(auth.authorize_url || auth.oauth_token_url || auth.logout_url);

const authForDomain = (auth: DeploymentAuth, domain: string): DeploymentAuth => {
  const d = domain.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  if (!d) {
    const { authorize_url: _a, oauth_token_url: _t, logout_url: _l, ...rest } = auth;
    return rest;
  }
  return {
    ...auth,
    authorize_url: `https://${d}/authorize`,
    oauth_token_url: `https://${d}/oauth/token`,
    logout_url: `https://${d}/v2/logout`,
  };
};

const trimmedAuth = (auth: DeploymentAuth): DeploymentAuth | undefined => {
  const out: DeploymentAuth = {};
  for (const [k, v] of Object.entries(auth) as [keyof DeploymentAuth, string | undefined][]) {
    const t = (v ?? "").trim();
    if (t) out[k] = t;
  }
  return Object.keys(out).length ? out : undefined;
};

/** A key from the address that no existing deployment has. */
const uniqueKey = (url: string, existing: readonly string[]) => {
  const base = suggestDeploymentKey(url);
  if (!base || !existing.includes(base)) return base;
  for (let n = 2; n < 100; n += 1) {
    const k = `${base.slice(0, 28)}-${n}`;
    if (!existing.includes(k)) return k;
  }
  return base;
};

const chipLetters = (label: string, key: string) => {
  const words = label.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return (words[0] ?? key).slice(0, 2).toUpperCase();
};

const hueOf = (key: string) => {
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
};

/** "Acme" from `fused.acme.example.com`. */
const labelFromHost = (host: string) => {
  const part = host.split(".").find((p) => p && p !== "fused" && p !== "www" && !/^\d+$/.test(p));
  return part ? part[0].toUpperCase() + part.slice(1) : host;
};

export function DeploymentDialog({
  envKey,
  status,
  initialSetup,
  onClose,
  onSaved,
  onRemoved,
}: {
  /** The deployment to edit; absent: add a new one. */
  envKey?: string | null;
  /** The status in hand: the existing keys (for the key check) and, when
   *  editing, what to start from. */
  status: CanvasesStatus | null;
  /** A setup link (or its JSON) to start from: a workbench's Connect Fused
   *  Render, delivered as `fused-render://open?deployment=…`. */
  initialSetup?: string | null;
  onClose: () => void;
  /** Written (and, when adding, a sign-in started); the caller re-reads the
   *  status (and prefs: a new key is turned on). */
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
    // Not the credentials file: the status's is the expanded default, and
    // sending it back would write it into the table.
    auth: { ...(entry?.auth ?? {}) },
    proxy: editing ? (entry?.embed_proxy === false ? "off" : "on") : "auto",
    fromLink: false,
  }));
  const [initial] = useState(form);
  const [step, setStep] = useState<"enter" | "confirm">("enter");
  const [paste, setPaste] = useState("");
  const [pasteNote, setPasteNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [manual, setManual] = useState(() => editing || !!domainOf(form.auth) || !!form.auth.client_id);
  const [more, setMore] = useState(false);
  const [check, setCheck] = useState<{ url: string; result: DeploymentCheck | null; busy: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  // The address field takes focus: shadcn's Input is a function component
  // that (React 18) passes no ref, so the element is found by its id once
  // the dialog is up, and the Modal told to focus it (`focusSignal`).
  const urlRef = useRef<HTMLElement | null>(null);
  const [focusSignal, setFocusSignal] = useState(0);
  useEffect(() => {
    urlRef.current = document.getElementById("deployment-url");
    if (urlRef.current) setFocusSignal((n) => n + 1);
  }, []);

  const set = (patch: Partial<FormState>) => setForm((f) => ({ ...f, ...patch }));
  const setAuth = (patch: DeploymentAuth) => setForm((f) => ({ ...f, auth: { ...f.auth, ...patch } }));

  const urlOk = validUrl(form.url);
  const keyError = editing ? null : deploymentKeyError(form.key, existing);
  const dirty = JSON.stringify(form) !== JSON.stringify(initial) || paste.trim() !== "";
  const title = envKey ? envInfo(envKey, status).label : "";
  const clones = entry?.cloned_count ?? 0;
  const domain = domainOf(form.auth);
  const host = hostOf(form.url);
  const label = form.label.trim() || (host ? labelFromHost(host) : form.key);

  const onUrl = (url: string) =>
    setForm((f) => ({ ...f, url, ...(f.keyTouched ? {} : { key: uniqueKey(url, existing) }) }));

  // Ask what the address points at once typing pauses: reachable, and
  // whether a sign-in gate stands in front of its workbench.
  useEffect(() => {
    if (!urlOk) {
      setCheck(null);
      return;
    }
    const url = withScheme(form.url);
    let live = true;
    const timer = window.setTimeout(() => {
      setCheck({ url, result: null, busy: true });
      checkDeployment(url)
        .then((result) => live && setCheck({ url, result, busy: false }))
        .catch(() => live && setCheck({ url, result: null, busy: false }));
    }, 500);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [form.url, urlOk]);

  const fill = (d: DeploymentDraft) =>
    setForm((f) => {
      const url = d.url || f.url;
      const key = editing ? f.key : d.key && !existing.includes(d.key) ? d.key : f.keyTouched ? f.key : uniqueKey(url, existing);
      return {
        url,
        label: d.label && d.label !== d.key ? d.label : f.label,
        key,
        keyTouched: editing || f.keyTouched || (!!d.key && key === d.key),
        auth: { ...f.auth, ...(d.auth ?? {}) },
        proxy: typeof d.embed_proxy === "boolean" && d.source !== "link" ? (d.embed_proxy ? "on" : "off") : f.proxy,
        fromLink: d.source === "link",
      };
    });

  // A paste is read as it lands: a setup link, its JSON, or a settings block.
  const readPaste = async (text: string, goOn: boolean) => {
    if (!text.trim()) {
      setPasteNote(null);
      return;
    }
    try {
      const { deployments } = await parseDeployments(text);
      const first = deployments[0];
      if (!first) throw new Error("No deployment found in that text.");
      fill(first);
      setPasteNote({
        ok: true,
        text:
          first.source === "link"
            ? "Setup read from your workbench."
            : deployments.length > 1
              ? `Found ${deployments.length} deployments; filled in the first. Add the others one at a time.`
              : "Settings read.",
      });
      if (goOn && !editing) setStep("confirm");
      else setManual(true);
    } catch (e) {
      setPasteNote({ ok: false, text: (e as Error).message });
    }
  };

  useEffect(() => {
    if (!paste.trim()) {
      setPasteNote(null);
      return;
    }
    const timer = window.setTimeout(() => void readPaste(paste, true), 350);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paste]);

  // Opened from a setup link: straight to the confirm screen.
  useEffect(() => {
    if (initialSetup) void readPaste(initialSetup, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSetup]);

  const checked = check && check.url === withScheme(form.url) ? check : null;
  const gated = checked?.result?.gated ?? null;
  const embedProxy = form.proxy === "auto" ? gated !== false : form.proxy === "on";
  const webUrl = checked?.result?.web_url ?? (urlOk ? `${new URL(withScheme(form.url)).origin}` : "");

  const canContinue = urlOk && !keyError && !busy;

  const onSave = async () => {
    if (!canContinue) return;
    setBusy(true);
    setErr(null);
    try {
      const key = editing ? envKey! : form.key;
      const auth = trimmedAuth({
        ...form.auth,
        ...(form.auth.client_id && !form.auth.audience && !editing ? { audience: DEFAULT_AUDIENCE } : {}),
      });
      const r = await saveDeployment({
        key,
        label: editing ? form.label.trim() : label,
        url: withScheme(form.url),
        auth,
        embed_proxy: embedProxy,
        ...(editing ? { replace: true } : {}),
      });
      const saved = r.key || key;
      if (!editing) {
        // Adding ends in the browser's sign-in; another sign-in already in
        // flight is not an error here — the row offers Sign in afterwards.
        await startLogin(saved).catch(() => undefined);
      }
      onSaved(saved);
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

  const addressStatus: ReactNode = !urlOk ? null : !checked || checked.busy ? (
    <span className="text-[var(--fg-muted)]">Checking…</span>
  ) : checked.result?.reachable ? (
    <span className="settings-dot settings-dot-ok">Found</span>
  ) : (
    <span className="settings-dot settings-dot-warn">No answer from this address. Check it, or carry on if you are off its network.</span>
  );

  const fold = (open: boolean, toggle: () => void, text: string, id: string) => (
    <button
      type="button"
      className="inline-flex w-fit items-center gap-1 border-0 bg-transparent p-0 text-[13px] text-[var(--fg-muted)] hover:text-[var(--fg)]"
      aria-expanded={open}
      aria-controls={id}
      onClick={toggle}
    >
      <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} aria-hidden />
      {text}
    </button>
  );

  const signInFields = (
    <div id="deployment-signin" className="flex flex-col gap-3">
      <div className={field}>
        <Label htmlFor="deployment-domain">Sign-in domain</Label>
        <Input
          id="deployment-domain"
          value={domain}
          placeholder="yourcompany.us.auth0.com"
          spellCheck={false}
          autoComplete="off"
          disabled={busy}
          onChange={(e) => setForm((f) => ({ ...f, auth: authForDomain(f.auth, e.target.value) }))}
        />
        <p className={hint}>The address of your company&rsquo;s sign-in page.</p>
      </div>
      <div className={field}>
        <Label htmlFor="deployment-client_id">Client ID</Label>
        <Input
          id="deployment-client_id"
          className="font-mono"
          value={form.auth.client_id ?? ""}
          placeholder="From your Fused admin"
          spellCheck={false}
          autoComplete="off"
          disabled={busy}
          onChange={(e) => setAuth({ client_id: e.target.value })}
        />
      </div>
      <p className={hint}>Leave both empty if this Fused uses Fused&rsquo;s own sign-in.</p>
    </div>
  );

  const moreFields = (
    <div id="deployment-more" className="flex flex-col gap-3">
      <div className={field}>
        <Label htmlFor="deployment-label">Name</Label>
        <Input
          id="deployment-label"
          value={form.label}
          placeholder={host ? labelFromHost(host) : "Acme"}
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
        <p className={hint}>
          Names the canvas folder <code>~/Fused/canvas/{form.key || "<key>"}</code>
          {editing ? "." : ". It cannot change later."}
        </p>
      </div>
      <div className={field}>
        <Label htmlFor="deployment-audience">Audience</Label>
        <Input
          id="deployment-audience"
          className="font-mono"
          value={form.auth.audience ?? ""}
          placeholder={DEFAULT_AUDIENCE}
          spellCheck={false}
          autoComplete="off"
          disabled={busy}
          onChange={(e) => setAuth({ audience: e.target.value })}
        />
      </div>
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
          onChange={(e) => setAuth({ credentials_path: e.target.value })}
        />
      </div>
      <div className={field}>
        <Label id="deployment-proxy-label">Open canvases through a local proxy</Label>
        <div className="flex gap-1.5" role="radiogroup" aria-labelledby="deployment-proxy-label">
          {(editing ? (["on", "off"] as const) : (["auto", "on", "off"] as const)).map((p) => (
            <Button
              key={p}
              type="button"
              size="sm"
              variant={form.proxy === p ? "accent" : "outline"}
              role="radio"
              aria-checked={form.proxy === p}
              disabled={busy}
              onClick={() => set({ proxy: p })}
            >
              {p === "auto" ? "Automatic" : p === "on" ? "On" : "Off"}
            </Button>
          ))}
        </div>
        <p className={hint}>
          {form.proxy === "auto"
            ? gated === true
              ? "Automatic: its workbench sits behind a sign-in page, so the proxy goes on."
              : gated === false
                ? "Automatic: its workbench opens directly, so no proxy."
                : "Automatic: on unless its workbench turns out to open directly."
            : "For a workbench that sits behind a sign-in page."}
        </p>
      </div>
    </div>
  );

  // ── Confirm (adding) ──────────────────────────────────────────────────
  if (!editing && step === "confirm") {
    return (
      <Modal
        title="Add an on-prem Fused"
        onClose={onClose}
        busy={busy}
        dirty
        width={520}
        footer={
          <div className="flex w-full items-center justify-end gap-2">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setStep("enter")}>
              Back
            </Button>
            <Button
              variant="accent"
              size="sm"
              disabled={!canContinue}
              title={keyError ?? undefined}
              onClick={() => void onSave()}
            >
              {busy ? "Adding…" : "Add and sign in"}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-3 rounded-lg border border-[var(--border)] p-3">
            <span className="env-chip env-chip-deployment" style={envChipStyle(hueOf(form.key))} aria-hidden>
              {chipLetters(label, form.key)}
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[14px] font-medium">{label}</div>
              <div className="truncate text-[12.5px] text-[var(--fg-muted)]">
                {host}
                {domain ? ` · sign-in via ${domain}` : " · Fused sign-in"}
              </div>
            </div>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setStep("enter")}>
              Change
            </Button>
          </div>
          {form.fromLink && <p className={hint}>Set up from your workbench&rsquo;s Connect Fused Render link.</p>}
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[13px]">
            <li className="settings-dot settings-dot-ok">
              Canvases go in&nbsp;<code>~/Fused/canvas/{form.key}/</code>
            </li>
            <li className={cn("settings-dot", embedProxy ? "settings-dot-ok" : "settings-dot-idle")}>
              {embedProxy
                ? "Its workbench sits behind a sign-in page: it opens through a local proxy"
                : "Its workbench opens directly"}
            </li>
            <li className="settings-dot settings-dot-idle">Next: your browser opens so you can sign in</li>
          </ul>
          {keyError && (
            <p className="m-0 text-[12px] text-[var(--destructive)]" role="alert">
              {keyError} Change it under More options.
            </p>
          )}
          {err && (
            <p className="canvases-settings-error" role="alert">
              {err}
            </p>
          )}
        </div>
      </Modal>
    );
  }

  // ── Enter (adding) / Edit ─────────────────────────────────────────────
  return (
    <Modal
      title={editing ? `Edit ${title}` : "Add an on-prem Fused"}
      onClose={onClose}
      busy={busy}
      dirty={dirty}
      width={540}
      initialFocus={urlRef}
      focusSignal={focusSignal}
      footer={
        confirmRemove ? (
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
            <span className="mr-auto text-[13px] text-[var(--fg-muted)]">
              Remove {title}?{" "}
              {clones > 0
                ? `Its ${clones === 1 ? "canvas stays" : `${clones} canvases stay`} on disk in ~/Fused/canvas/${envKey}`
                : `Its canvases stay on disk in ~/Fused/canvas/${envKey}`}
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
                Remove
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="accent"
              size="sm"
              disabled={!canContinue}
              title={!urlOk ? "Enter its address" : (keyError ?? undefined)}
              onClick={() => (editing ? void onSave() : setStep("confirm"))}
            >
              {busy ? "Saving…" : editing ? "Save" : "Continue"}
            </Button>
          </div>
        )
      }
    >
      <div className="flex flex-col gap-4">
        <div className={field}>
          <Label htmlFor="deployment-url">Your company&rsquo;s Fused address</Label>
          <Input
            id="deployment-url"
            value={form.url}
            placeholder="https://fused.yourcompany.com"
            spellCheck={false}
            autoComplete="off"
            disabled={busy}
            onChange={(e) => onUrl(e.target.value)}
          />
          <p className={cn(hint, "flex flex-wrap gap-x-2")}>
            <span>The address you open the workbench at.</span>
            {addressStatus}
          </p>
        </div>

        {!editing && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-[var(--bg-alt)] p-3 text-[13px]">
            <span className="min-w-[220px] flex-1">
              <b className="font-medium">Easiest:</b> connect from your workbench. It fills in everything below.
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={!urlOk}
              title={urlOk ? undefined : "Enter the address first"}
              onClick={() => window.open(`${webUrl}/workbench?connect-fused-render=1`, "_blank", "noopener")}
            >
              Open workbench
              <ExternalLink className="size-3.5" aria-hidden />
            </Button>
          </div>
        )}

        {!editing && (
          <div className={field}>
            <Label htmlFor="deployment-paste">Or paste the setup your admin sent</Label>
            <Textarea
              id="deployment-paste"
              className="min-h-[64px] font-mono text-[12.5px]"
              value={paste}
              placeholder="A setup link, or a settings block"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              disabled={busy}
              onChange={(e) => setPaste(e.target.value)}
            />
            {pasteNote && (
              <p
                className={cn("m-0 text-[12px]", pasteNote.ok ? "text-[var(--fg-muted)]" : "text-[var(--destructive)]")}
                role={pasteNote.ok ? undefined : "alert"}
              >
                {pasteNote.text}
              </p>
            )}
          </div>
        )}

        {editing ? (
          signInFields
        ) : (
          <div className="flex flex-col gap-3">
            {fold(manual, () => setManual((m) => !m), "Enter sign-in details by hand", "deployment-signin")}
            {manual && signInFields}
          </div>
        )}

        <div className="flex flex-col gap-3">
          {fold(more || (!!keyError && form.key !== ""), () => setMore((m) => !m), "More options", "deployment-more")}
          {(more || (!!keyError && form.key !== "")) && moreFields}
        </div>

        {!editing && keyError && form.key !== "" && (
          <p className="m-0 text-[12px] text-[var(--destructive)]" role="alert">
            {keyError}
          </p>
        )}
        {err && (
          <p className="canvases-settings-error" role="alert">
            {err}
          </p>
        )}
      </div>
    </Modal>
  );
}
