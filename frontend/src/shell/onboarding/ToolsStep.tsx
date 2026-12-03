// Tools, local track only. ONE CHECKLIST for the two things the app needs
// installed besides an agent — git and Google Chrome — where there used to be
// a step each. Claude Code was this checklist's first group until the Agent
// step (AgentStep) took it over with every other agent. Two STAGES (progress.ts:
// `git`, `chrome` — the server's own to observe, its `_observe` overruling
// them on every read, Home/Apps cards reading them one by one), one STEP:
// `?step=` takes either id as an alias.
//
// A row per tool this machine has, its state a glyph (frame.tsx): a Tick when
// the server found it, an empty ring when it did not — with a small Install
// button in the row — and an empty ring with no button while the server has
// not answered yet (never a gate; flow's wizard blocked Next on an unknown and
// had a state with no way through).
//
//   Git          macOS only, Render only. Every Mac ships /usr/bin/git, but
//                without the developer tools it is an xcode-select SHIM that
//                pops Apple's dialog when run, so the server (shell/git_tools)
//                never runs it: it walks where a REAL git lives (the Tools,
//                Xcode, Homebrew) on every read and writes the stage itself.
//                Install = POST git/install = `xcode-select --install`, which
//                opens Apple's Software Update dialog and returns at once;
//                the download happens outside this window. `brew install git`
//                is offered to copy, never run.
//   Chrome       Bots drive a real Chrome over CDP
//                (bots/browser.py); the server walks the bots' own candidate
//                list on every read (Chromium / Edge / Brave count). macOS
//                has no API to install a browser: a download link is the
//                whole affordance.
//
// Both are the server's to observe, so this step WRITES no stage; it reads
// them, fresh on arrival and whenever the window comes back from an installer
// (focus — visibilitychange alone does not fire when a native window merely
// regains focus).
//
// Enter is Continue (the footer's `⏎ continue`), even while a row's own
// Install holds the lime: those are the rows' actions, and Apple's installer
// is not something a stray Enter should open. A machine with neither row
// (Windows) never gets this step: the wizard leaves it out.
import { useEffect, useState } from "react";

import { installGit, type ClaudeHealth, type GitInstallResult } from "@platform/lib/api";

import { Actions, ContinueButton, PrimaryButton, Row, Rows, StepFrame, TextLink, Tick, Todo } from "./frame";
import { refreshProgress, type Stages } from "./progress";

// Preferences' agent rows (settings/ai.tsx) read this; it was the Claude
// group's signed-in line here. WHO is signed in, when the CLI said: "as
// <email> · <org> (<plan>)" for a claude.ai login, "Using an API key" for a key, the generic line otherwise —
// so the green check names the account it is vouching for.
export function signedInHint(h: ClaudeHealth): string {
  const a = h.account;
  if (h.signed_in !== true || !a) return "Uses your existing Claude subscription — no key to paste.";
  if (a.method === "apiKey") return "Using an API key from the environment (ANTHROPIC_API_KEY).";
  if (a.email) {
    const where = [a.org, a.plan].filter(Boolean).join(" · ");
    return `Signed in as ${a.email}${where ? ` (${where})` : ""}.`;
  }
  if (a.method === "oauthToken") return "Using an OAuth token from the environment.";
  return a.method ? `Signed in via ${a.method}.` : "Signed in.";
}

// Mirrors shell/git_tools.BREW_COMMAND. A line to copy, never run here.
const BREW_COMMAND = "brew install git";
// An external http(s) link: the native window hands it to the default
// browser (mac_window.py), a browser tab opens a new tab.
const CHROME_URL = "https://www.google.com/chrome/";

// `stages` carries the server-observed git and chrome records. `showGit` is
// the wizard's call (the server is a Mac) — off a Mac the row is simply not
// there, and the server counts the stage `n/a`.
export function ToolsStep({ stages, showGit }: { stages: Stages | undefined; showGit: boolean }) {
  // ---- Git ----------------------------------------------------------------
  const git = stages?.git;
  const gitFound = git?.status === "complete";
  const [installing, setInstalling] = useState(false);
  const [gitResult, setGitResult] = useState<GitInstallResult | null>(null);
  const installGitTools = () => {
    setInstalling(true);
    setGitResult(null);
    installGit()
      .then((r) => {
        setGitResult(r.install);
        // The reply IS a snapshot too, but refreshProgress merges by the
        // store's rules; one more GET is the cheap, consistent way in.
        return refreshProgress();
      })
      .catch((e: unknown) =>
        setGitResult({ ok: false, already: false, message: e instanceof Error ? e.message : String(e) }),
      )
      .finally(() => setInstalling(false));
  };
  const [copied, setCopied] = useState(false);
  const copyBrew = () => {
    navigator.clipboard?.writeText(BREW_COMMAND).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      },
      () => undefined,
    );
  };

  // ---- Chrome -------------------------------------------------------------
  const chrome = stages?.chrome;
  const chromeFound = chrome?.status === "complete";
  // Windows runs no bots, so the server answers `n/a` and the row has nothing
  // to say; any other answer (or none yet) keeps it.
  const chromeApplies = chrome?.status !== "n/a";

  // ---- The step -----------------------------------------------------------
  // A row is OPEN (ring + Install) only once the server has answered that the
  // tool is missing; before that there is no record and no button to offer.
  const gitOpen = showGit && !!git && !gitFound;
  const chromeOpen = chromeApplies && !!chrome && !chromeFound;
  // While a row still has a button of its own to press, Continue is not the
  // lime one.
  const work = gitOpen || chromeOpen;
  const rowCount = (showGit ? 1 : 0) + (chromeApplies ? 1 : 0);
  // Zero rows is Windows (no Git row, Chrome `n/a`), which the wizard leaves
  // this step out for; the words are for a store that changed under an open
  // step.
  const title = rowCount === 2 ? "Two more tools" : rowCount === 1 ? "One more tool" : "Nothing to install";

  // Fresh on arrival, and again whenever the window comes back from an
  // installer (Apple's, Chrome's) or the browser the download link opened.
  useEffect(() => {
    void refreshProgress();
    const onFocus = () => void refreshProgress();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  // `installGit`'s own sentence ("Apple's installer is open", or why it could
  // not be): the one line this screen has to say, under the Actions row,
  // wrapping (a row's caption truncates).
  const gitNote = gitOpen && gitResult ? gitResult.message : null;

  return (
    <StepFrame title={title} video="community">
      {rowCount > 0 && (
        <Rows role="group" label="Tools">
          {showGit && (
            <Row
              selected={gitOpen}
              lead={gitFound ? <Tick label="Installed" /> : <Todo label="Not installed" />}
              name="Git"
              sub="for Community apps"
              end={
                gitOpen && (
                  <PrimaryButton size="sm" onClick={installGitTools} disabled={installing}>
                    Install
                  </PrimaryButton>
                )
              }
            />
          )}
          {chromeApplies && (
            <Row
              selected={chromeOpen && !gitOpen}
              lead={chromeFound ? <Tick label="Installed" /> : <Todo label="Not installed" />}
              name="Chrome"
              sub="for bots"
              end={
                chromeOpen && (
                  <PrimaryButton
                    size="sm"
                    nativeButton={false}
                    render={<a href={CHROME_URL} target="_blank" rel="noreferrer" />}
                  >
                    Install
                  </PrimaryButton>
                )
              }
            />
          )}
        </Rows>
      )}
      <Actions>
        <ContinueButton quiet={work} />
        {/* The Homebrew route for someone who would rather not take Apple's
            Command Line Tools: one line to copy, never run here. Last in the
            row, so "Copied" changing its width moves nothing. */}
        {gitOpen && (
          <TextLink onClick={copyBrew}>{copied ? "Copied" : `Or copy “${BREW_COMMAND}”`}</TextLink>
        )}
      </Actions>
      {/* After the Actions row: it arrives with Install's reply and must not
          push Continue down under the pointer. */}
      {gitNote && (
        <p className="m-0 text-[var(--ob-muted)]" role="status">
          {gitNote}
        </p>
      )}
    </StepFrame>
  );
}
