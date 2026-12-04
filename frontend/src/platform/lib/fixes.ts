// The one button beside an error whose cause the app already knows how to fix.
//
// An error names its fix as `fix: "<id>"` (fused_render/fixes.py — set at the
// raise site, where the cause is known). This module turns the id into a
// label and a DESTINATION: the screen that already fixes it — the onboarding
// Tools step for git, the agent's Preferences row for an install or a
// sign-in, System Settings for Full Disk Access. The owner's call: the button
// takes the user to the fix's own screen rather than running it inline, so
// each fix keeps exactly one home and its progress/device-code/paste
// fallbacks are never re-implemented beside an error.
//
// Not a text classifier. SPEC §42 TR-2a is why: "not found" and "not signed
// in" turn up in this app about files, mounts and accounts that have nothing
// to do with the fix a text match would offer. Codes that predate the `fix`
// field (`owned`, `not_logged_in`, `signed_out`, …) map onto ids in
// `LEGACY_CODES`, so those servers need no change.
//
// KEEP IN SYNC BY HAND with fused_render/fixes.py (ids) and the runPython
// overlay in fused_render/static/runtime.js (`FIX_LINKS`).
import { agentLabel } from "./agent-backends";
import { openFdaSettings } from "./api";
import { isMac } from "./platform";
import { navigateUrl } from "./router";
import { checkForUpdates } from "./update-status";

/** `git`, `github`, `fused-login`, `agent-install:codex`, `connect:notion`, … */
export type FixId = string;

export interface FixTarget {
  /** The button's words — names the fix, never "Fix". */
  label: string;
  /** Tooltip: where the button goes and what the user does there. */
  title: string;
  /** Takes the user to the screen that fixes it. */
  open: () => void;
}

function go(url: string): () => void {
  return () => void navigateUrl(url);
}

function agentTarget(kind: "install" | "login", backend: string): FixTarget {
  const name = agentLabel(backend);
  const url = `/preferences?s=agent-${encodeURIComponent(backend || "claude")}`;
  return kind === "install"
    ? { label: `Install ${name}`, title: `Opens ${name}'s row in Preferences, which installs it.`, open: go(url) }
    : { label: `Sign in to ${name}`, title: `Opens ${name}'s row in Preferences, which signs you in.`, open: go(url) };
}

/** What a fix id resolves to here, or null when there is no button: an
    unknown id, or a fix this platform does not offer (git install and Full
    Disk Access are macOS-only — a button that leads to an "n/a" row is worse
    than none). */
export function fixTarget(fix: FixId | null | undefined): FixTarget | null {
  if (!fix || typeof fix !== "string") return null;
  const [kind, arg = ""] = fix.split(/:(.*)/s, 2);
  switch (kind) {
    case "git":
      if (!isMac) return null;
      return {
        label: "Install git",
        title: "Opens the setup step that installs Apple's Command Line Tools, which bring git.",
        open: go("/onboarding?step=git"),
      };
    case "github":
      return {
        label: "Sign in to GitHub",
        title: "Opens GitHub in Preferences → Integrations, which installs the GitHub CLI and signs you in.",
        open: go("/preferences?s=github"),
      };
    case "agent-install":
      return agentTarget("install", arg);
    case "agent-login":
      return agentTarget("login", arg);
    case "fused-login":
      return {
        label: "Sign in to Fused",
        title: "Opens Preferences → Integrations, where you sign in to your Fused account.",
        open: go("/preferences?tab=integrations"),
      };
    case "hf-login":
      return {
        label: "Sign in to Hugging Face",
        title: "Opens Hugging Face in Preferences → Integrations.",
        open: go("/preferences?s=huggingface"),
      };
    case "connect":
      return {
        label: "Reconnect",
        title: "Opens Connectors in Preferences → Integrations, where you reconnect it.",
        open: go("/preferences?s=connections"),
      };
    case "fda":
      if (!isMac) return null;
      return {
        label: "Open Full Disk Access",
        title: "Opens System Settings → Privacy & Security → Full Disk Access. Turn Fused Render on there.",
        open: () => void openFdaSettings().catch(() => undefined),
      };
    case "registry":
      return {
        label: "Repair template registry",
        title: "Opens Templates, which repairs the registry file that will not load.",
        open: go("/templates"),
      };
    case "screen-recording":
      return {
        label: "Screen Recording settings",
        title: "Opens the canvas screenshot settings, which grant Screen Recording or switch to the slower way.",
        open: go("/preferences?s=canvas-screenshots"),
      };
    case "update":
      return {
        label: "Check for update",
        title: "Looks for a newer Fused Render; the Updates chip in the status bar installs it.",
        open: () => void checkForUpdates().catch(() => undefined),
      };
    case "engine":
      return {
        label: "Choose engine",
        title: "Opens AI Models → Engines, where you pick which engine runs this kind of model.",
        open: go("/ai-models/engines"),
      };
    case "canvas-owned":
      if (!arg) return null;
      return {
        label: "Open canvas",
        title: "Opens the canvas, which can take over sync from the other Fused Render or quit it.",
        // `canvas-owned:<env>/<name>` — the workspace route's own two segments.
        open: go(`/canvases/${arg.split("/").map(encodeURIComponent).join("/")}`),
      };
    default:
      return null;
  }
}

// Codes the server sent before `fix` existed, and what they mean here. Only
// codes whose cause is unambiguous: `unsupported_bucket` (signed out OR no
// index) and `ai_unavailable` (missing OR signed out OR off) are not here —
// the server splits them first (`signed_out` / `ai_missing` / …).
const LEGACY_CODES: Record<string, FixId> = {
  not_logged_in: "fused-login",
  signed_out: "fused-login",
};

function pick(o: unknown): FixId | null {
  if (!o || typeof o !== "object") return null;
  const rec = o as Record<string, unknown>;
  if (typeof rec.fix === "string" && rec.fix) return rec.fix;
  for (const key of ["code", "reason"]) {
    const v = rec[key];
    if (typeof v === "string" && LEGACY_CODES[v]) return LEGACY_CODES[v];
  }
  return null;
}

/** The fix an error, a job record or a response body names, if any. Reads
    `fix` on the thing itself, on an `HttpError`'s `.body`, and on a nested
    `{error: {…}}`, then falls back to the legacy codes. */
export function fixOf(err: unknown): FixId | null {
  if (!err || typeof err !== "object") return null;
  const rec = err as Record<string, unknown>;
  return pick(rec) ?? pick(rec.body) ?? pick((rec.body as Record<string, unknown> | undefined)?.error) ?? pick(rec.error);
}
