// Add named Fused deployments (`[envs.<key>]` tables in
// ~/.fused/settings.toml), or edit one. The server writes them through the
// fused CLI (`fused env add`, so fused-py stays the one writer of its own
// file); this dialog only gathers the fields.
//
// ONE BOX, LIVE CARDS (owner, 2026-12-07, direction B of the mock canvas
// 7Gbk7ro8xGXH3yMHfKQYBd, plus "users paste the config directly"). Adding is
// a single field that takes whatever the person has: an address, the setup
// link a workbench's Connect Fused Render makes
// (`fused-render://open?deployment=…`, also delivered as `initialSetup`), its
// JSON, or settings.toml text with one or more `[envs.<key>]` tables (or a
// top-level config). A card per deployment fills in under it as it is read
// (links and settings server-side, `deployments/parse`), so the person sees
// the result instead of instructions. Edit turns the one card into fields in
// place. A bare address has no sign-in settings yet: its action opens the
// workbench, whose link fills them in.
//
// Every new deployment opens its canvases through the local proxy (owner,
// 2026-12-11), not after probing for a sign-in gate: the probe answered
// seconds after the address was typed, and a gate it missed could save the
// proxy off. Its card's fields turn it off.
//
// The KEY is the environment's id everywhere (the route, the clone folder
// ~/Fused/canvas/<key>, FUSED_ENV=<key>): suggested from the address, kept
// unique, and locked once the deployment exists.
//
// EDITING shows the one card as fields, prefilled from the table
// (`status.envs[key].auth`), with Remove in the footer.
//
// Shared by Preferences (Fused Workbench), the Canvases catalog (a
// deployment with a problem) and the first-run sign-in step. Preferences
// draws it `inline`, as a page of its own in the settings column (the
// settings modal must not stack a second dialog for it); the others draw it
// as a dialog.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ExternalLink, Pencil } from "lucide-react";
import { Modal } from "@platform/ui/modal/Modal";
import { Button } from "@platform/shadcn/ui/button";
import { Input } from "@platform/shadcn/ui/input";
import { Textarea } from "@platform/shadcn/ui/textarea";
import { cn } from "@platform/lib/utils";
import { SettingHelp } from "@platform/ui/SettingHelp";
import {
  checkDeployment,
  deploymentKeyError,
  envInfo,
  parseDeployments,
  removeDeployment,
  saveDeployment,
  startLogin,
  uniqueDeploymentKey,
  type CanvasesStatus,
  type DeploymentAuth,
  type DeploymentCheck,
  type DeploymentDraft,
} from "./api";
import { envChipStyle } from "./EnvChip";

/** The audience fused's own sign-in asks for (the server's default too). */
const DEFAULT_AUDIENCE = "fused-python-api";

type Proxy = "on" | "off";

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

/** A key from the address that is free and valid (api.ts). */
const uniqueKey = (url: string, existing: readonly string[]) => uniqueDeploymentKey(url, existing);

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

/** The subdomain as the name (owner, 2026-12-11), capitalised: `Acme`
 *  from `acme.fused.io` or `fused.acme.example.com`. */
const labelFromHost = (host: string) => {
  const part = host.split(".").find((p) => p && p !== "fused" && p !== "www" && !/^\d+$/.test(p));
  return part ? part[0].toUpperCase() + part.slice(1).toLowerCase() : host;
};

/** A label that is only a host name (a setup link may send `acme.fused.io`):
 *  dropped, so the name falls back to the subdomain. */
const looksLikeHost = (label: string) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(label.trim());

/** One deployment the dialog will add (or, editing, the one it edits). */
interface Card extends FormState {
  /** Its sign-in is known: read from a link or settings, or typed. False for
   *  a bare address, whose sign-in settings come from its workbench. */
  known: boolean;
}

/** Text that is more than an address: a setup link, its JSON, or settings.
 *  The link is looked for ANYWHERE, encoded or not: a company's gateway
 *  hands it on inside its own address (`https://<gateway>/fused-render://…`,
 *  `…?u=fused-render%3A%2F%2F…`), which must not read as that gateway's
 *  host. The server unwraps it (`canvases.setup_from_text`). */
const looksLikeSetup = (text: string) => {
  const t = text.trim();
  return (
    /\n/.test(t) ||
    /fused-render(:|%3a|%253a)/i.test(t) ||
    /deployment(=|%3d|%253d)/i.test(t) ||
    /^[[{]/.test(t) ||
    /\bbase_url\b/.test(t)
  );
};

const cardFromAddress = (url: string, existing: readonly string[]): Card => ({
  url,
  label: "",
  key: uniqueKey(url, existing),
  keyTouched: false,
  auth: {},
  proxy: "on",
  fromLink: false,
  known: false,
});

const cardFromDraft = (d: DeploymentDraft, taken: readonly string[]): Card => {
  const key = d.key && deploymentKeyError(d.key, taken) === null ? d.key : uniqueKey(d.url, taken);
  return {
    url: d.url,
    label: d.label && d.label !== d.key && !looksLikeHost(d.label) ? d.label : "",
    key,
    keyTouched: true,
    auth: { ...(d.auth ?? {}) },
    proxy: typeof d.embed_proxy === "boolean" && d.source !== "link" && !d.embed_proxy ? "off" : "on",
    fromLink: d.source === "link",
    known: true,
  };
};

export function DeploymentDialog({
  envKey,
  status,
  initialSetup,
  onClose,
  onSaved,
  onRemoved,
  inline = false,
}: {
  /** Drawn in the page (Preferences' Add / Edit page), not as a dialog: the
   *  same box, cards and buttons, with Cancel going back. */
  inline?: boolean;
  /** The deployment to edit; absent: add new ones. */
  envKey?: string | null;
  /** The status in hand: the existing keys (for the key check) and, when
   *  editing, what to start from. */
  status: CanvasesStatus | null;
  /** A setup link (or its JSON) to start from: a workbench's Connect Fused
   *  Render, delivered as `fused-render://open?deployment=…`. */
  initialSetup?: string | null;
  onClose: () => void;
  /** Written (and, adding one, a sign-in started); the caller re-reads the
   *  status (and prefs: a new key is turned on). */
  onSaved: (key: string) => void;
  /** Removed; the caller re-reads likewise. */
  onRemoved?: (key: string) => void;
}) {
  const editing = !!envKey;
  const existing = useMemo(() => status?.deployments ?? [], [status]);
  // A status re-read must not re-read the box (and undo edits in a card).
  const existingKey = existing.join(",");
  const entry = envKey ? status?.envs?.[envKey] : undefined;

  const [text, setText] = useState(initialSetup ?? "");
  const [cards, setCards] = useState<Card[]>(() =>
    editing
      ? [
          {
            url: entry ? (entry.api_url ?? entry.base_url ?? "") : "",
            label: envKey && entry?.label && entry.label !== envKey ? entry.label : "",
            key: envKey!,
            keyTouched: true,
            // Not the credentials file: the status's is the expanded default,
            // and sending it back would write it into the table.
            auth: { ...(entry?.auth ?? {}) },
            proxy: entry?.embed_proxy === false ? "off" : "on",
            fromLink: false,
            known: true,
          },
        ]
      : [],
  );
  const [initialCards] = useState(cards);
  const [parseError, setParseError] = useState<string | null>(null);
  const [open, setOpen] = useState(editing);
  const [opened, setOpened] = useState(false);
  // The workbench's link has not come back 10 s after opening it: offer a
  // field to paste it by hand (a browser that does not hand fused-render://
  // links over, or a person who copied it instead).
  const [stale, setStale] = useState(false);
  useEffect(() => {
    setStale(false);
    if (!opened) return;
    const timer = window.setTimeout(() => setStale(true), 10_000);
    return () => window.clearTimeout(timer);
  }, [opened]);
  const [check, setCheck] = useState<{ url: string; result: DeploymentCheck | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  // The box takes focus: shadcn's Textarea passes no ref (React 18), so the
  // element is found by its id once the dialog is up.
  const boxRef = useRef<HTMLElement | null>(null);
  const [focusSignal, setFocusSignal] = useState(0);
  useEffect(() => {
    boxRef.current = document.getElementById(editing ? "deployment-label" : "deployment-input");
    if (!boxRef.current) return;
    // A page has no dialog to hand the focus over: the box takes it here.
    if (inline) boxRef.current.focus();
    else setFocusSignal((n) => n + 1);
  }, [editing, inline]);

  // The box grows with what is in it: one line for an address, the whole
  // block for pasted settings (up to a cap, then it scrolls).
  useEffect(() => {
    const el = document.getElementById("deployment-input") as HTMLTextAreaElement | null;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight + 2, 220)}px`;
  }, [text]);

  // What the box holds, read as it changes: a bare address makes one card at
  // once; a link or settings go to the server (`deployments/parse`).
  useEffect(() => {
    if (editing) return;
    const t = text.trim();
    setParseError(null);
    if (!t) {
      setCards([]);
      return;
    }
    if (!looksLikeSetup(t)) {
      setCards(validUrl(t) ? [cardFromAddress(t, existing)] : []);
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      parseDeployments(t)
        .then(({ deployments }) => {
          if (!live) return;
          if (!deployments.length) throw new Error("No deployment found in that text.");
          const taken = [...existing];
          setCards(
            deployments.map((d) => {
              const c = cardFromDraft(d, taken);
              taken.push(c.key);
              return c;
            }),
          );
          setOpen(false);
        })
        .catch((e) => {
          if (!live) return;
          setCards([]);
          setParseError((e as Error).message);
        });
    }, 300);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, editing, existingKey]);

  const one = cards.length === 1 ? cards[0] : null;
  const setOne = (patch: Partial<Card>) => setCards((cs) => (cs.length === 1 ? [{ ...cs[0], ...patch }] : cs));
  const setAuth = (patch: DeploymentAuth) =>
    setCards((cs) => (cs.length === 1 ? [{ ...cs[0], auth: { ...cs[0].auth, ...patch }, known: true }] : cs));

  // Ask what the one address points at once typing pauses: its workbench's
  // address (a dev API names another origin).
  const oneUrl = one && validUrl(one.url) ? withScheme(one.url) : "";
  useEffect(() => {
    if (!oneUrl) return;
    let live = true;
    const timer = window.setTimeout(() => {
      checkDeployment(oneUrl)
        .then((result) => live && setCheck({ url: oneUrl, result }))
        .catch(() => live && setCheck({ url: oneUrl, result: null }));
    }, 500);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [oneUrl]);
  const webUrl = (check && check.url === oneUrl && check.result?.web_url) || (oneUrl ? new URL(oneUrl).origin : "");

  const proxyOf = (c: Card) => c.proxy === "on";
  const labelOf = (c: Card) => c.label.trim() || (hostOf(c.url) ? labelFromHost(hostOf(c.url)) : c.key);
  const keyErrors = cards.map((c, i) =>
    editing ? null : deploymentKeyError(c.key, [...existing, ...cards.slice(0, i).map((o) => o.key)]),
  );
  const anyKeyError = keyErrors.find((e) => e) ?? null;
  const allValid = cards.length > 0 && cards.every((c) => validUrl(c.url)) && !anyKeyError;
  // A bare address with no sign-in typed: its workbench has the settings.
  const needsWorkbench = !editing && !!one && !one.known && !domainOf(one.auth) && !one.auth.client_id;
  const dirty = !!text.trim() || JSON.stringify(cards) !== JSON.stringify(initialCards);

  const onAdd = async () => {
    if (!allValid || busy) return;
    setBusy(true);
    setErr(null);
    try {
      let first = "";
      for (const c of cards) {
        const auth = trimmedAuth({
          ...c.auth,
          ...(c.auth.client_id && !c.auth.audience && !editing ? { audience: DEFAULT_AUDIENCE } : {}),
        });
        const r = await saveDeployment({
          key: c.key,
          label: editing ? c.label.trim() : labelOf(c),
          url: withScheme(c.url),
          auth,
          embed_proxy: proxyOf(c),
          ...(editing ? { replace: true } : {}),
        });
        first ||= r.key || c.key;
      }
      // Adding one ends in the browser's sign-in; several sign in from their
      // rows. The sign-in takes over one left waiting for another env
      // (`startLogin`), and the deployment's own lines pick this one up as
      // theirs (`useWorkbenchSignIn` adopts a sign-in in flight), with its
      // Cancel and its sign-in page link. One that cannot start (its callback
      // port held) says why on the line's own Sign in.
      if (!editing && cards.length === 1) await startLogin(first).catch(() => undefined);
      onSaved(first);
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

  const title = editing ? `Edit ${envInfo(envKey!, status).label}` : "Add deployment";
  const clones = entry?.cloned_count ?? 0;

  // ── A deployment, as read: one row of the list under the box ───────────
  const meta = "text-[12.5px] leading-[18px] text-[var(--fg-muted)]";
  const cardView = (c: Card, i: number) => {
    const label = labelOf(c);
    const domain = domainOf(c.auth);
    const facts: [string, ReactNode][] = [
      ["Sign-in", domain || (c.known ? "Fused" : "Through its workbench")],
      ["Canvases", <span className="font-mono text-[12px]">~/Fused/canvas/{c.key}</span>],
      ["Opens", proxyOf(c) ? "Through a local proxy" : "Directly"],
    ];
    return (
      <li key={i} className="flex gap-3 px-4 py-3.5">
        <span className="env-chip env-chip-deployment mt-px" style={envChipStyle(hueOf(c.key))} aria-hidden>
          {chipLetters(label, c.key)}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[14px] font-medium leading-5">{label}</div>
              <div className={cn(meta, "truncate")}>{hostOf(c.url)}</div>
            </div>
            {cards.length === 1 && (
              <button
                type="button"
                className="dd-icon"
                aria-label={`Edit ${label}`}
                title="Edit"
                onClick={() => setOpen(true)}
              >
                <Pencil size={14} aria-hidden />
              </button>
            )}
          </div>
          <dl className="m-0 grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12.5px] leading-[18px]">
            {facts.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-[var(--fg-muted)]">{k}</dt>
                <dd className="m-0 min-w-0 truncate text-[var(--fg)]">{v}</dd>
              </div>
            ))}
          </dl>
          {keyErrors[i] && (
            <p className="m-0 text-[12px] text-[var(--destructive)]" role="alert">
              {keyErrors[i]}
            </p>
          )}
        </div>
      </li>
    );
  };

  // ── The same deployment, as fields (Edit, and editing one) ─────────────
  const lbl = "text-[12px] font-normal text-[var(--fg-muted)]";
  // The ⓘ sits beside the label, not inside it: a press on it must open the
  // help, not focus the field.
  const fieldBox = (id: string, text: string, input: ReactNode, help?: ReactNode) => (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex items-center gap-1">
        <label htmlFor={id} className={lbl}>
          {text}
        </label>
        {help && <SettingHelp label={text} text={help} />}
      </div>
      {input}
    </div>
  );
  const input = (
    id: string,
    value: string,
    onChange: (v: string) => void,
    opts: { mono?: boolean; placeholder?: string; readOnly?: boolean; invalid?: boolean } = {},
  ) => (
    <Input
      id={id}
      className={cn("h-8 text-[13px]", opts.mono && "font-mono text-[12.5px]")}
      value={value}
      placeholder={opts.placeholder}
      spellCheck={false}
      autoComplete="off"
      autoCapitalize="off"
      readOnly={opts.readOnly}
      disabled={busy || opts.readOnly}
      aria-invalid={opts.invalid || undefined}
      onChange={(e) => onChange(e.target.value)}
    />
  );
  const proxyChoices = ["on", "off"] as const;
  const cardFields = (c: Card) => (
    <div className="flex flex-col gap-4 px-4 py-4">
      <div className="grid grid-cols-2 gap-3">
        {fieldBox(
          "deployment-label",
          "Name",
          input("deployment-label", c.label, (v) => setOne({ label: v }), { placeholder: labelOf(c) }),
          "Display name shown in the app. Change it any time.",
        )}
        {fieldBox(
          "deployment-key",
          "Key",
          input("deployment-key", c.key, (v) => setOne({ key: v.trim().toLowerCase(), keyTouched: true }), {
            mono: true,
            readOnly: editing,
            invalid: !!keyErrors[0],
          }),
          "Short id used in folder names and the fused CLI. Can't be changed later.",
        )}
      </div>
      {fieldBox("deployment-url", "Address", input("deployment-url", c.url, (v) => setOne({ url: v }), { placeholder: "https://fused.yourcompany.com" }))}
      <div className="grid grid-cols-2 gap-3">
        {fieldBox(
          "deployment-domain",
          "Sign-in domain",
          input(
            "deployment-domain",
            domainOf(c.auth),
            (v) => setCards((cs) => [{ ...cs[0], auth: authForDomain(cs[0].auth, v), known: true }]),
            { placeholder: "acme.us.auth0.com" },
          ),
        )}
        {fieldBox("deployment-client_id", "Client ID", input("deployment-client_id", c.auth.client_id ?? "", (v) => setAuth({ client_id: v }), { mono: true }))}
      </div>
      {(editing || c.auth.audience || c.auth.credentials_path) && (
        <div className="grid grid-cols-2 gap-3">
          {fieldBox("deployment-audience", "Audience", input("deployment-audience", c.auth.audience ?? "", (v) => setAuth({ audience: v }), { mono: true, placeholder: DEFAULT_AUDIENCE }))}
          {fieldBox(
            "deployment-credentials_path",
            "Credentials file",
            input("deployment-credentials_path", c.auth.credentials_path ?? "", (v) => setAuth({ credentials_path: v }), {
              mono: true,
              placeholder: entry?.credentials_path || `~/.fused/credentials-${c.key || "<key>"}`,
            }),
          )}
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <span id="deployment-proxy-label" className={lbl}>
          Open canvases
        </span>
        <div
          className="inline-flex w-fit rounded-lg bg-[color-mix(in_srgb,var(--fg)_6%,transparent)] p-0.5"
          role="radiogroup"
          aria-labelledby="deployment-proxy-label"
        >
          {proxyChoices.map((p) => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={c.proxy === p}
              disabled={busy}
              className="dd-seg"
              onClick={() => setOne({ proxy: p })}
            >
              {p === "on" ? "Through a proxy" : "Directly"}
            </button>
          ))}
        </div>
      </div>
      {keyErrors[0] && (
        <p className="m-0 text-[12px] text-[var(--destructive)]" role="alert">
          {keyErrors[0]}
        </p>
      )}
      {!editing && (
        <button type="button" className="dd-link -ml-1.5 w-fit" onClick={() => setOpen(false)}>
          Done
        </button>
      )}
    </div>
  );

  const primary = editing ? (
    <Button variant="accent" size="sm" disabled={!allValid || busy} onClick={() => void onAdd()}>
      {busy ? "Saving…" : "Save"}
    </Button>
  ) : needsWorkbench ? (
    <Button
      variant="accent"
      size="sm"
      onClick={() => {
        window.open(`${webUrl}/workbench?connect-fused-render=1`, "_blank", "noopener");
        setOpened(true);
      }}
    >
      {opened ? "Open again" : "Continue in workbench"}
      <ExternalLink className="size-3.5" aria-hidden />
    </Button>
  ) : (
    <Button
      variant="accent"
      size="sm"
      disabled={!allValid || busy}
      title={anyKeyError ?? undefined}
      onClick={() => void onAdd()}
    >
      {busy ? "Adding…" : cards.length > 1 ? `Add ${cards.length} deployments` : "Add and sign in"}
    </Button>
  );

  const setup = looksLikeSetup(text);

  const footer = (
    confirmRemove ? (
      <div className="flex w-full flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-[13px] text-[var(--fg-muted)]">
          Remove {envInfo(envKey!, status).label}? Its{" "}
          {clones === 1 ? "canvas stays" : clones > 1 ? `${clones} canvases stay` : "canvases stay"} in
          ~/Fused/canvas/{envKey}.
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
            variant="ghost"
            size="sm"
            className="mr-auto text-[var(--destructive)] hover:text-[var(--destructive)]"
            disabled={busy}
            onClick={() => setConfirmRemove(true)}
          >
            Remove
          </Button>
        )}
        <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        {primary}
      </div>
    )
  );

  const body = (
    <div className="flex flex-col gap-3">
      {!editing && (
        <Textarea
          id="deployment-input"
          aria-label="Address, setup link or settings"
          rows={1}
          className={cn(
            "min-h-[40px] resize-none overflow-y-auto px-3 py-[9px] text-[14px] leading-5 [scrollbar-width:thin]",
            setup && "font-mono text-[12px] leading-[19px]",
            parseError && "border-[color-mix(in_srgb,var(--destructive)_55%,transparent)]",
          )}
          value={text}
          placeholder="fused.yourcompany.com, a setup link, or settings"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          disabled={busy}
          onChange={(e) => {
            setText(e.target.value);
            setOpened(false);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || setup) return;
            e.preventDefault();
            if (!needsWorkbench) void onAdd();
          }}
        />
      )}
      {parseError && (
        <p className="m-0 text-[12.5px] leading-[18px] text-[var(--destructive)]" role="alert">
          {parseError}
        </p>
      )}
      {cards.length > 0 && (
        <div className="overflow-hidden rounded-[10px] border border-[color-mix(in_srgb,var(--fg)_10%,transparent)] bg-[color-mix(in_srgb,var(--fg)_3%,transparent)]">
          {one && open ? (
            cardFields(one)
          ) : (
            <ul className="m-0 list-none divide-y divide-[color-mix(in_srgb,var(--fg)_8%,transparent)] p-0">
              {cards.map(cardView)}
            </ul>
          )}
        </div>
      )}
      {needsWorkbench && opened && !stale && (
        <p className={meta}>Finish in the workbench. This fills in once it sends the settings back.</p>
      )}
      {needsWorkbench && opened && stale && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor="deployment-link" className={meta}>
            Not back yet? Paste the link the workbench gave you.
          </label>
          <Input
            id="deployment-link"
            className="h-8 font-mono text-[12px]"
            placeholder="fused-render://open?deployment=…"
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            disabled={busy}
            onChange={(e) => {
              const v = e.target.value.trim();
              if (v) {
                setText(v);
                setOpened(false);
              }
            }}
          />
        </div>
      )}
      {err && (
        <p className="canvases-settings-error" role="alert">
          {err}
        </p>
      )}
    </div>
  );

  if (inline) {
    return (
      <div className="flex flex-col gap-4">
        {/* dd-inline: the dd-* skins the modal keys off .deploy-body
            (canvases.css), without its generic button skin. */}
        <div className="dd-inline">{body}</div>
        {footer}
      </div>
    );
  }

  return (
    <Modal
      title={title}
      onClose={onClose}
      busy={busy}
      dirty={dirty}
      width={editing || open ? 500 : 460}
      initialFocus={boxRef}
      focusSignal={focusSignal}
      footer={footer}
    >
      {body}
    </Modal>
  );
}
