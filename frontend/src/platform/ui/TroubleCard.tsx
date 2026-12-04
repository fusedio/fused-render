// The card shown when something AROUND the app is broken — Claude Code
// missing, a session that would not start, config that would not load, a
// template registry that will not parse (SPEC §42, lib/trouble).
//
// One component for all of them, because the user's next three questions are
// always the same: what happened, what do I do, and how do I hand this to
// somebody who can help. A bare error string answers only the first, and in our
// vocabulary rather than theirs.
//
// The COPY BUTTON is the part that earns its place. Everything else here is a
// nudge toward a page; the copied block is the thing a user can paste into
// their own AI or into an issue and get an actual answer from, because it
// carries the installation it happened in — which is the fact every diagnosis
// needs and the one nobody can look up for themselves.
import { useState } from "react";
import { FixButton } from "./FixButton";
import type { FixId } from "@platform/lib/fixes";

import {
  CLAUDE_INSTALL_COMMAND,
  CLAUDE_INSTALL_COMMAND_WINDOWS,
  CODEX_INSTALL_COMMAND,
  GEMINI_INSTALL_COMMAND,
  OPENCODE_INSTALL_COMMAND,
  CURSOR_INSTALL_COMMAND,
  isClaudeTrouble,
  troubleHelpUrl,
  troubleInstructions,
  troubleKind,
  type TroubleKind,
  troubleReport,
  type TroubleFacts,
} from "@platform/lib/trouble";
import { isWindows } from "@platform/lib/platform";
import { CommandLine } from "./CommandLine";

// Plain-language headings and explanations, following the download page's
// troubleshooting tabs so the app and the page tell one story. Deliberately
// says what is true rather than what is polite: "the app can't find Claude
// Code" is a fact the user can act on, "an error occurred" is not.
const SAID: Record<string, { title: string; explain: string }> = {
  notfound: {
    title: "The app can't find Claude Code",
    explain:
      "Fused Render uses Claude Code on this computer to build and fix things, " +
      "and it could not find it. Either it was never installed, or it is " +
      "somewhere the app cannot see.",
  },
  login: {
    title: "Claude Code isn't signed in",
    explain:
      "Claude Code is installed but not signed in to your account yet, so " +
      "nothing can run. Signing in happens in a terminal, once.",
  },
  limit: {
    title: "Your Claude usage limit was reached",
    explain:
      "Nothing is broken — your plan includes a set amount of use and it is " +
      "spent for now. The message below says when it resets.",
  },
  // No explanation for `raw`, deliberately: we do not know what this is, and a
  // paragraph saying so in three clauses was reassurance rather than
  // information. The error itself and the two copy buttons are the answer.
  raw: { title: "Something went wrong", explain: "" },
};

// The same three stories told about the OTHER agents, for a card with no text
// overrides: a Codex card that fell back to "The app can't find Claude Code"
// beside "Install Codex" named the wrong agent in the one line the user reads
// first (CodeRabbit on the Codex PR). `raw` is shared — it names nobody.
const SAID_BY_AGENT: Record<string, Record<string, { title: string; explain: string }>> = {
  cursor: {
    notfound: {
      title: "The app can't find Cursor CLI",
      explain:
        "Fused Render uses Cursor's CLI (`cursor-agent`) on this computer for " +
        "this task, and it could not find it. Either it was never installed, " +
        "or it is somewhere the app cannot see.",
    },
    login: {
      title: "Cursor CLI isn't signed in",
      explain:
        "Cursor's CLI is installed but not signed in to your Cursor account " +
        "yet, so nothing can run. Sign in from Preferences → Coding agents " +
        "(it opens the browser), once.",
    },
    limit: {
      title: "Your Cursor usage limit was reached",
      explain:
        "Nothing is broken — your Cursor plan includes a set amount of use " +
        "and it is spent for now. The message below says when it resets.",
    },
  },
  opencode: {
    notfound: {
      title: "The app can't find OpenCode",
      explain:
        "Fused Render uses OpenCode on this computer for this task, " +
        "and it could not find it. Either it was never installed, or it is " +
        "somewhere the app cannot see.",
    },
    login: {
      title: "OpenCode has no usable provider",
      explain:
        "OpenCode is installed but no provider is signed in (and no local " +
        "model is loaded), so nothing can run. Sign in from Preferences → " +
        "Coding agents (it opens a terminal running `opencode auth login`), once.",
    },
    limit: {
      title: "Your OpenCode provider's limit was reached",
      explain:
        "Nothing is broken — the provider behind this model has a set amount " +
        "of use and it is spent for now. The message below says when it resets.",
    },
  },
  gemini: {
    notfound: {
      title: "The app can't find Gemini CLI",
      explain:
        "Fused Render uses Google Gemini CLI on this computer for this task, " +
        "and it could not find it. Either it was never installed, or it is " +
        "somewhere the app cannot see.",
    },
    login: {
      title: "Gemini isn't signed in",
      explain:
        "Gemini CLI is installed but not signed in to your Google account " +
        "(or given an API key) yet, so nothing can run. Sign in from " +
        "Preferences → Coding agents, or in a terminal, once.",
    },
    limit: {
      title: "Your Gemini quota was reached",
      explain:
        "Nothing is broken — your Google account or API key has a set amount " +
        "of Gemini use and it is spent for now. The message below says when it resets.",
    },
  },
  codex: {
    notfound: {
      title: "The app can't find Codex",
      explain:
        "Fused Render uses OpenAI Codex CLI on this computer for this task, " +
        "and it could not find it. Either it was never installed, or it is " +
        "somewhere the app cannot see.",
    },
    login: {
      title: "Codex isn't signed in",
      explain:
        "Codex is installed but not signed in to your ChatGPT or OpenAI " +
        "account yet, so nothing can run. Sign in from Preferences → AI & " +
        "agents, or in a terminal, once.",
    },
    limit: {
      title: "Your Codex usage limit was reached",
      explain:
        "Nothing is broken — your ChatGPT plan includes a set amount of Codex " +
        "use and it is spent for now. The message below says when it resets.",
    },
  },
  copilot: {
    notfound: {
      title: "The app can't find GitHub Copilot CLI",
      explain:
        "Fused Render uses GitHub Copilot CLI on this computer for this task, " +
        "and it could not find it. Either it was never installed, or it is " +
        "somewhere the app cannot see.",
    },
    login: {
      title: "GitHub Copilot isn't signed in",
      explain:
        "Copilot is installed but not signed in to your GitHub account yet, so " +
        "nothing can run. Sign in from Preferences → Coding agents, or run " +
        "`copilot login` in a terminal, once.",
    },
    limit: {
      title: "Your Copilot request budget was reached",
      explain:
        "Nothing is broken — your GitHub Copilot plan includes a set amount of " +
        "requests and it is spent for now. The message below says when it resets.",
    },
  },
};

function CopyLine({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="update-badge-copy"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          // No clipboard permission. Saying nothing would leave the user
          // pressing it again forever; the text is on screen either way.
          return;
        }
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
      }}
    >
      {copied ? "Copied" : label}
    </button>
  );
}

export function TroubleCard({
  what,
  error,
  facts,
  onRetry,
  retryLabel,
  compact,
  title,
  explain,
  kind: kindProp,
  backend,
  quoteError = true,
  fix: fixProp,
  children,
}: {
  /** What the app was doing, in the user's terms — goes in the report. */
  what: string;
  /** The failure, verbatim. */
  error: string;
  /** Whatever the caller could learn about this installation; all optional,
      because the boot failure is exactly the case that knows none of it. */
  facts?: TroubleFacts;
  onRetry?: () => void;
  /** What the retry button SAYS, when "Try again" is the wrong promise. The
      chat's boot failure is usually a server that has gone away, so its own
      sentence asks the reader to reload the page — and a button labelled "Try
      again" beside it reads as a second, different action. Defaults to "Try
      again", which is right wherever re-running the same request can work. */
  retryLabel?: string;
  /** The notification-stack variant: 340px wide, stacked under a failed row.
      Says WHICH failure and where to go, and leaves the explaining to the
      Preferences tab — a full card in a corner popup is a wall, and the
      surface it sits in is a notification rather than a page. */
  compact?: boolean;
  /** Words for a caller that knows more than the classifier can. The template
      registry is the case: it is not one of the download page's four, so it
      classifies as `raw` and gets "Something went wrong" — true, useless, and
      wrong about a fault we can name exactly. The LINK still follows the
      classification, because `raw` is genuinely the right tab for it. */
  title?: string;
  explain?: string;
  /**
   * The classification, for a caller that has ALREADY made it. Optional and
   * defaulting to `troubleKind(error)`, so every existing caller behaves
   * exactly as before.
   *
   * The chat is the case: `protocol/trouble.ts` classifies the failure when it
   * arrives and keeps its own vocabulary (`cli-missing` for `notfound`), and
   * `platformKindOf` already exists to translate back — but the string it hands
   * this component as `error` is the SLICED verbatim part (`lines.raw`), which
   * need not still match the regex the whole message did. Re-deriving from it
   * meant the install box could turn up for one rendering of a failure and not
   * for another, which is the wrong thing to hang a duplicate-detection fix on.
   */
  kind?: TroubleKind;
  /** Which agent failed — "claude" when absent (docs/COPILOT_BACKEND.md D13).
   *  Picks the classifier's subject and the brief's steps, and the install
   *  line: Claude's, Codex's own (docs/CODEX_BACKEND.md D10), Gemini's own
   *  (docs/GEMINI_BACKEND.md D10), OpenCode's own (docs/OPENCODE_BACKEND.md
   *  D10), Cursor's own (docs/CURSOR_BACKEND.md D10), none on a Copilot card. */
  backend?: string;
  /** Whether the card prints `error` in its own verbatim box. A caller whose
   *  surface already shows the same text right above passes false: the report
   *  behind "Copy the details" still carries it in full. */
  quoteError?: boolean;
  /** The button to the screen that fixes the cause (platform/lib/fixes).
   *  Absent: derived from the kind — the agent's Preferences row installs a
   *  missing CLI and signs a signed-out one in. `null`: none (a caller that
   *  draws its own, like the chat's terminal Sign in). */
  fix?: FixId | null;
  /** Extra actions belonging to the calling surface (e.g. "Fix this"). */
  children?: React.ReactNode;
}) {
  const kind = kindProp ?? troubleKind(error, backend);
  const fix = fixProp !== undefined
    ? fixProp
    : kind === "notfound" ? `agent-install:${backend || "claude"}`
      : kind === "login" ? `agent-login:${backend || "claude"}` : null;
  const fallback = (backend ? SAID_BY_AGENT[backend]?.[kind] : undefined) ?? SAID[kind] ?? SAID.raw;
  // With the message printed elsewhere (`quoteError` off) it sits above the
  // card, not below it.
  const direct = (text: string) => (quoteError ? text : text.replace(/\bmessage below\b/g, "message above"));
  const said = { title: title ?? fallback.title, explain: direct(explain ?? fallback.explain) };
  const ctx = { what, error, ...(facts ?? {}), ...(backend ? { backend } : {}) };
  const report = troubleReport(ctx);
  const instructions = troubleInstructions(ctx);
  const install = backend === "codex"
    ? { name: "Codex", command: CODEX_INSTALL_COMMAND }
    : backend === "gemini"
      ? { name: "Gemini CLI", command: GEMINI_INSTALL_COMMAND }
      : backend === "opencode"
        ? { name: "OpenCode", command: OPENCODE_INSTALL_COMMAND }
        : backend === "cursor"
          ? { name: "Cursor CLI", command: CURSOR_INSTALL_COMMAND }
          : backend === "copilot"
            ? null
            : { name: "Claude Code", command: isWindows ? CLAUDE_INSTALL_COMMAND_WINDOWS : CLAUDE_INSTALL_COMMAND };
  // The brief behind the second copy button is written for THIS agent
  // (`troubleInstructions`), so the button names that agent — a Codex card
  // labelling its brief "Claude Code instructions" hands the wrong agent's
  // name to whoever gets the paste.
  const agentName = backend === "codex" ? "Codex"
    : backend === "gemini" ? "Gemini"
      : backend === "opencode" ? "OpenCode"
        : backend === "cursor" ? "Cursor"
          : backend === "copilot" ? "Copilot" : "Claude Code";
  const copyBriefLabel = `Copy ${agentName} instructions`;

  if (compact) {
    return (
      <div className="trouble-compact" role="alert">
        <div className="trouble-title">{said.title}</div>
        <div className="trouble-compact-error">{String(error || "").trim()}</div>
        <div className="trouble-actions">
          <CopyLine text={report} label="Copy the details" />
          <CopyLine text={instructions} label={copyBriefLabel} />
          <a
            className="version-panel-link"
            href={troubleHelpUrl(kind)}
            target="_blank"
            rel="noreferrer"
          >
            How to fix this ↗
          </a>
          <FixButton fix={fix} />
          {children}
        </div>
      </div>
    );
  }

  return (
    <div className="trouble-card" role="alert">
      <div className="trouble-title">{said.title}</div>
      {said.explain && <p className="trouble-explain">{said.explain}</p>}

      {/* Verbatim, in a box, scrollable. Rewording it would make it
          unsearchable, and searching it is the first thing anyone does.

          AN EMPTY `error` DRAWS NO BOX (P3R1-8). It used to print
          "(no message)" — a monospace box whose whole content was a note that
          there was nothing to put in it, which reads as a broken card rather
          than as a card with nothing verbatim to show. A caller whose failure
          has no machine words to quote (the chat's boot failure: there is no
          CLI output, only our own two sentences above) now passes `""` and gets
          the title, the explanation and the actions with no dead box between
          them. Every caller that has real bytes is unaffected. */}
      {quoteError && String(error || "").trim() ? (
        <pre className="trouble-error">{String(error).trim()}</pre>
      ) : null}

      {kind === "notfound" && install && (
        <div className="trouble-install">
          <div className="trouble-label">Install {install.name}</div>
          <CommandLine command={install.command} />
          {/* "try again below" points at the retry button, which only some
              callers offer (the chat's boot failure has none — reloading the
              page is its own retry) — said only where that button exists, so
              the sentence never promises a control the card does not have. */}
          <p className="deploy-muted">
            {onRetry
              ? "Run it, then try again below — no need to restart Fused Render."
              : "Run it — no need to restart Fused Render."}
          </p>
        </div>
      )}

      <div className="trouble-actions">
        {/* THE FIX ITSELF leads when the app has a screen for it. */}
        <FixButton fix={fix} />
        {/* FIRST, and labelled for what it is FOR rather than what it does:
            this is the one action that helps whether the user fixes it
            themselves or asks someone else. */}
        <CopyLine text={report} label="Copy the details" />
        {/* The other reader. `report` describes the problem to a PERSON; this
            is a brief for an agent that can act on it — the goal, the checks
            worth running first, and what "fixed" looks like. Pasting an error
            alone gets a guess back. */}
        <CopyLine text={instructions} label={copyBriefLabel} />
        <a
          className="version-panel-link"
          href={troubleHelpUrl(kind)}
          target="_blank"
          rel="noreferrer"
        >
          {isClaudeTrouble(kind) ? "How to fix this" : "Troubleshooting"} ↗
        </a>
        {onRetry && (
          <button type="button" className="version-panel-link" onClick={onRetry}>
            {retryLabel ?? "Try again"}
          </button>
        )}
        {children}
      </div>
    </div>
  );
}

export default TroubleCard;
