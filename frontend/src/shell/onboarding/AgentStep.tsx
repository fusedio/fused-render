// The Agent step, on both tracks: which coding agent this app works with.
// Claude Code is no longer hard-wired — six agents can run chats and tasks,
// and the one a new chat opens on is the DEFAULT this step writes.
//
// THE SCREEN OPENS ON WHAT IS ALREADY HERE, read off each agent's health
// snapshot (the same per-agent machine Preferences mounts, `useAgentSetup`):
//
//   one ready      "<Agent> is ready"        Continue · "Use a different agent"
//   several ready  "Pick your default agent" radio rows · "Add another"
//   none ready     "Add a coding agent"      Claude Code / Codex / Copilot with
//                                            the plan each uses · "Gemini,
//                                            Cursor, OpenCode" · Install <pick>
//
// The opening is decided ONCE, when all six snapshots have answered, and
// held: an install finished on this screen must not re-sort the list under
// the person who started it. The links reveal the remaining agents in the
// same list. Then the picked agent's own setup is drawn inline — installing,
// a browser sign-in, a one-time code (Codex, Copilot), a terminal (OpenCode)
// — through the same install / sign-in / cancel / submit-code actions
// Preferences uses, and "<Agent> is ready" when it lands.
//
// WRITES, ON CONTINUE ONLY, IN THIS ORDER: the pick (and, when several were
// ready, every ready agent) switched ON, the pick made the DEFAULT, then the
// `agent` stage. The server reads the stage off the default agent's health,
// so a stage reported before the default is saved would be checked against
// the old one. Nothing here ever switches an agent OFF: that is Preferences'
// job, and a first-run screen turning off an agent someone set up is a loss
// they would not see happen.
import { useEffect, useState, type FormEvent } from "react";

import { agentLabel, publishAgentBackendsChanged, useAgentBackends } from "@platform/lib/agent-backends";
import { putAgentEnabled, putDefaultBackend } from "@platform/lib/api";
import { useAgentSetup, type ClaudeSetup } from "@platform/lib/claude-setup";

import {
  accountOf,
  AGENT_ORDER,
  AGENT_PLAN,
  agentName,
  blockedLine,
  FIRST_AGENTS,
  installPhase,
  isAgentId,
  isInstalled,
  isReady,
  nextMove,
  openingOf,
  signInIssue,
  stageOf,
  type AgentId,
  type NextMove,
  type Opening,
} from "./agent-setup";
import {
  AgentMark,
  KEYS,
  PrimaryButton,
  ProgressBar,
  QuietButton,
  ReadyDot,
  Row,
  Rows,
  Spinner,
  StepFrame,
  Tag,
  TextLink,
  Tick,
  Todo,
  useWizard,
  Waiting,
  type KeyHint,
} from "./frame";
import { reportStage } from "./progress";

/** The opening, latched: which state, and who was ready then. */
interface Arrival {
  opening: Opening;
  ready: AgentId[];
}

/** The one plain line under the controls when something refused. */
function ErrorLine({ children }: { children: string | null | undefined }) {
  if (!children) return null;
  return (
    <p role="alert" className="m-0 text-[13px] leading-snug text-[var(--destructive)]">
      {children}
    </p>
  );
}

/** Claude's no-browser fallback (WSL, ssh): the CLI printed the sign-in
 *  address instead of opening it, and that page hands out a code to paste
 *  back here (`submitLoginCode`). Only drawn when that address exists. */
function CodeField({ onSubmit }: { onSubmit: (code: string) => void }) {
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const ready = code.trim().length > 0 && !sent;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setSent(true);
    onSubmit(code.trim());
  };
  return (
    <form onSubmit={submit} className="flex items-center gap-2">
      <input
        type="text"
        value={code}
        onChange={(e) => {
          setCode(e.target.value);
          setSent(false);
        }}
        placeholder="Code from the sign-in page"
        aria-label="Code from the sign-in page"
        autoComplete="off"
        spellCheck={false}
        className="h-9 min-w-0 flex-1 rounded-lg border-0 bg-transparent px-3 text-[14px] text-[var(--ob-fg)] shadow-[inset_0_0_0_1px_var(--ob-line)] outline-none placeholder:text-[var(--ob-faint)] focus-visible:shadow-[inset_0_0_0_1px_var(--ob-muted)]"
      />
      <QuietButton size="sm" type="submit" disabled={!ready}>
        {sent ? "Sent" : "Submit"}
      </QuietButton>
    </form>
  );
}

export function AgentStep() {
  const { next } = useWizard();
  const catalog = useAgentBackends();
  const [picked, setPicked] = useState<AgentId>("claude");
  // ONE MACHINE PER AGENT, in a fixed order (hooks). Only the picked one
  // re-checks on window focus: every forced check is a process spawn, and a
  // person tabbing back from an installer was fixing the agent they picked.
  const setups: Record<AgentId, ClaudeSetup> = {
    claude: useAgentSetup("claude", picked === "claude"),
    codex: useAgentSetup("codex", picked === "codex"),
    copilot: useAgentSetup("copilot", picked === "copilot"),
    gemini: useAgentSetup("gemini", picked === "gemini"),
    cursor: useAgentSetup("cursor", picked === "cursor"),
    opencode: useAgentSetup("opencode", picked === "opencode"),
  };
  const allLoaded = AGENT_ORDER.every((id) => setups[id].loaded);

  const [arrival, setArrival] = useState<Arrival | null>(null);
  const [expanded, setExpanded] = useState(false);
  // The agent whose setup was STARTED on this screen: its "<Agent> is
  // ready" is a result to show; an agent that was ready on arrival is not.
  const [flowFor, setFlowFor] = useState<AgentId | null>(null);
  // THERE IS NO INSTALL CANCEL ENDPOINT. Cancel (and Escape) take the
  // screen back to the list and leave the install running on the server;
  // the record it hid is named by its start time, so the next install shows.
  const [hiddenInstall, setHiddenInstall] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  // An install started here flows into its sign-in, once: the checklist's
  // third item. State, not a ref: while it is armed the screen holds a wait
  // view rather than flash the list between the install and the sign-in.
  const [chain, setChain] = useState<AgentId | null>(null);

  // THE OPENING, decided once every snapshot has answered (a failed probe
  // answers too — `loaded` — and reads as not ready).
  useEffect(() => {
    if (arrival || !allLoaded) return;
    const ready = AGENT_ORDER.filter((id) => isReady(setups[id].health));
    const opening = openingOf(ready);
    const dflt = isAgentId(catalog.default) ? catalog.default : null;
    let pick: AgentId;
    if (opening === "one") pick = ready[0];
    else if (opening === "several") pick = dflt && ready.includes(dflt) ? dflt : ready[0];
    else {
      // Nobody is ready: an agent already INSTALLED (signed out) is the
      // nearer finish — the stored default first — else Claude Code.
      const installed = AGENT_ORDER.filter((id) => setups[id].health?.found);
      pick = dflt && installed.includes(dflt) ? dflt : installed[0] ?? "claude";
      if (!FIRST_AGENTS.includes(pick)) setExpanded(true);
    }
    setPicked(pick);
    setArrival({ opening, ready });
    // `setups` is a fresh object every render; `allLoaded` is the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allLoaded, arrival]);

  // THE STAGE, on mount and on every change: the DEFAULT agent's state (the
  // catalog's, which a Continue below rewrites). Never before the catalog
  // and that agent's snapshot have answered — a guess here would move the
  // meter backwards for a frame.
  const dflt = catalog.loaded && isAgentId(catalog.default) ? catalog.default : null;
  const dfltStage = dflt ? stageOf(setups[dflt].health) : null;
  useEffect(() => {
    if (dflt && dfltStage) reportStage("agent", dfltStage, { backend: dflt });
  }, [dflt, dfltStage]);

  const s = setups[picked];
  const health = s.health;
  const name = agentName(picked);
  const move = nextMove(health, picked);

  // Straight from install into sign-in. Waits out the install and the
  // re-probe the hook runs when it finishes (`busy`); then disarms, and
  // signs in only if that snapshot says installed and signed out. A failed
  // install disarms too, and the list shows its error.
  useEffect(() => {
    if (chain !== picked) return;
    const st = s.install?.state;
    if (st === "running" || s.busy || s.acting) return;
    setChain(null);
    if (st !== "done" || !isInstalled(health) || s.login?.in_flight) return;
    const issue = signInIssue(health, picked);
    if (issue) s.act(issue);
  }, [chain, picked, s, health]);

  const start = (m: NextMove) => {
    // Enter reaches here past the disabled button: one POST at a time.
    if (s.acting) return;
    setWriteError(null);
    setFlowFor(picked);
    // A running install for this agent that Cancel hid: show it again
    // rather than start a second one (the server would refuse it).
    if (s.install?.state === "running") {
      setHiddenInstall(null);
      return;
    }
    setChain(m.kind === "install" ? picked : null);
    s.act(m.issue);
  };

  const commit = async () => {
    if (saving || !arrival) return;
    setSaving(true);
    setWriteError(null);
    try {
      // Several ready: all of them on, so the ones not picked are one pill
      // away in the composer. One at a time — each is a prefs write.
      const on = arrival.opening === "several" ? Array.from(new Set([...arrival.ready, picked])) : [picked];
      for (const id of on) await putAgentEnabled(id, true);
      await putDefaultBackend(picked);
      // Published, not just saved: the composer's agent pill and every
      // picker read the catalog, which is cached per page (as Preferences).
      publishAgentBackendsChanged();
      const stage = stageOf(health);
      // Forced: the mount-time report may have written the same status for
      // the OLD default, and the dedupe would swallow this one.
      if (stage) reportStage("agent", stage, { backend: picked }, true);
      next();
    } catch (e) {
      setWriteError(String((e as Error)?.message || e));
      setSaving(false);
    }
  };

  // ---------------------------------------------------------------------
  // Before every snapshot has answered
  // ---------------------------------------------------------------------
  if (!arrival) {
    return (
      <StepFrame title="Looking for coding agents" video="tasks" keys={[KEYS.go[1]]} onEnter={null}>
        <Spinner label="Checking" />
      </StepFrame>
    );
  }

  // ---------------------------------------------------------------------
  // The picked agent's setup, while it runs
  // ---------------------------------------------------------------------
  const install = s.install;
  if (install?.state === "running" && hiddenInstall !== (install.started_at ?? -1)) {
    const phase = installPhase(install);
    const hide = () => {
      setHiddenInstall(install.started_at ?? -1);
      setChain(null);
    };
    return (
      <StepFrame title={`Installing ${name}`} video="tasks" keys={KEYS.wait} onEnter={null} onEscape={hide}>
        {/* No percentage exists (installPhase): the bar marks the phase. */}
        <ProgressBar value={phase === "download" ? 28 : 64} label={`Installing ${name}`} />
        <Rows role="list" label="Setup">
          <Row lead={phase === "download" ? <Spinner size="sm" /> : <Tick />} name="Download" selected={phase === "download"} />
          <Row lead={phase === "install" ? <Spinner size="sm" /> : <Todo />} name="Install" selected={phase === "install"} />
          <Row lead={<Todo />} name="Sign in" />
        </Rows>
        <QuietButton onClick={hide}>Cancel</QuietButton>
      </StepFrame>
    );
  }

  const login = s.login;
  if (login?.in_flight) {
    // `detail` is a device code's {code, url} (Codex, Copilot) or OpenCode's
    // {kind: "terminal", …}; the record's TS type names only the first.
    const detail = login.detail as { code?: string; url?: string; kind?: string } | null | undefined;
    const cancel = () => s.cancelLogin();
    if (detail?.code && detail.url) {
      return (
        <StepFrame title="Enter this code" video="tasks" keys={KEYS.wait} onEnter={null} onEscape={cancel}>
          <span className="self-start rounded-2xl bg-[var(--ob-surface)] px-5 py-3 font-mono text-[clamp(26px,3vw,42px)] font-medium tracking-[0.14em] text-[var(--ob-fg)] shadow-[inset_0_0_0_1px_var(--ob-line)] select-all">
            {detail.code}
          </span>
          <PrimaryButton nativeButton={false} render={<a href={detail.url} target="_blank" rel="noopener noreferrer" />}>
            Open sign-in page ↗
          </PrimaryButton>
          <Waiting>Waiting for the code</Waiting>
          <ErrorLine>{s.actionError}</ErrorLine>
        </StepFrame>
      );
    }
    if (detail?.kind === "terminal" || picked === "opencode") {
      return (
        <StepFrame title="Finish in the terminal" video="tasks" keys={KEYS.wait} onEnter={null} onEscape={cancel}>
          <Waiting>Waiting for a provider</Waiting>
          {/* A local model needs no provider: stop waiting and go on. The
              composer offers the `fused/…` models with no sign-in. */}
          <TextLink
            onClick={() => {
              cancel();
              void commit();
            }}
          >
            Using a local model? No sign-in needed
          </TextLink>
          <QuietButton onClick={cancel}>Cancel</QuietButton>
          <ErrorLine>{s.actionError ?? writeError}</ErrorLine>
        </StepFrame>
      );
    }
    return (
      <StepFrame title={`Sign in to ${name}`} video="tasks" keys={KEYS.wait} onEnter={null} onEscape={cancel}>
        <Waiting>Waiting for your browser</Waiting>
        {/* Only when the CLI could not open a browser itself and printed the
            address instead; that page shows a code to paste back. */}
        {login.url && (
          <>
            <TextLink href={login.url}>Open sign-in page</TextLink>
            <CodeField onSubmit={s.submitLoginCode} />
          </>
        )}
        <QuietButton onClick={cancel}>Cancel</QuietButton>
        <ErrorLine>{s.actionError}</ErrorLine>
      </StepFrame>
    );
  }

  // ---------------------------------------------------------------------
  // Done: the setup started here landed
  // ---------------------------------------------------------------------
  if (flowFor === picked && isReady(health)) {
    return (
      <StepFrame title={`${name} is ready`} video="tasks" onEnter={() => void commit()}>
        <Rows>
          <Row selected lead={<AgentMark id={picked} on />} name={name} sub={accountOf(health)} end={<Tick label="Ready" />} />
        </Rows>
        <PrimaryButton onClick={() => void commit()} disabled={saving}>
          Continue
        </PrimaryButton>
        <ErrorLine>{writeError}</ErrorLine>
      </StepFrame>
    );
  }

  // ---------------------------------------------------------------------
  // Between the steps of a setup started here: an install finished and its
  // re-probe (or the sign-in it leads to) is in flight, or a sign-in ended
  // and is being re-measured. Without this the list, with its live button,
  // flashes up for a second in the middle of the flow.
  // ---------------------------------------------------------------------
  if (flowFor === picked && (chain === picked || s.busy || s.acting)) {
    return (
      <StepFrame title={`Setting up ${name}`} video="tasks" keys={KEYS.none} onEnter={null}>
        <Spinner label="Checking" />
      </StepFrame>
    );
  }

  // ---------------------------------------------------------------------
  // The list
  // ---------------------------------------------------------------------
  const { opening, ready } = arrival;
  const collapsedIds: readonly AgentId[] = opening === "none" ? FIRST_AGENTS : ready;
  // Revealed, the rest join the SAME list: ready ones first (as they
  // opened), then the others in the step's order.
  const ids: AgentId[] = expanded
    ? [...collapsedIds, ...AGENT_ORDER.filter((id) => !collapsedIds.includes(id))]
    : [...collapsedIds];
  const single = opening === "one" && !expanded;
  const title = single ? `${name} is ready` : opening === "none" ? "Add a coding agent" : "Pick your default agent";
  const moreLink =
    opening === "one"
      ? "Use a different agent"
      : opening === "several"
        ? "Add another"
        : AGENT_ORDER.filter((id) => !FIRST_AGENTS.includes(id)).map((id) => agentLabel(id)).join(", ");

  // The install record speaks for the agent whose setup started here.
  const mine = flowFor === picked;
  const installError = mine && install?.state === "error" ? install.error || "The install did not finish." : null;
  const error =
    writeError ?? s.actionError ?? installError ?? (mine ? login?.error : null) ?? blockedLine(health, picked);
  const installing = install?.state === "running";
  const primary = installing
    ? { label: `Installing ${name}…`, run: () => setHiddenInstall(null), key: "show" }
    : move
      ? { label: move.label, run: () => start(move), key: move.key }
      : { label: "Continue", run: () => void commit(), key: "continue" };
  const keys: KeyHint[] = single
    ? [{ key: "⏎", label: primary.key }, KEYS.go[1]]
    : [KEYS.pick[0], { key: "⏎", label: primary.key }, KEYS.pick[2]];

  return (
    <StepFrame title={title} video="tasks" keys={keys} onEnter={primary.run}>
      <Rows role="radiogroup" label="Coding agents">
        {ids.map((id) => {
          const on = id === picked;
          const isOk = isReady(setups[id].health);
          return (
            <Row
              key={id}
              role="radio"
              selected={on}
              onClick={() => {
                setPicked(id);
                setWriteError(null);
              }}
              lead={<AgentMark id={id} on={on || isOk} />}
              name={agentName(id)}
              sub={isOk ? undefined : AGENT_PLAN[id]}
              end={
                <>
                  {on && !single && opening !== "none" && <Tag>Default</Tag>}
                  {isOk && <ReadyDot label="Ready" />}
                </>
              }
            />
          );
        })}
      </Rows>
      <PrimaryButton onClick={primary.run} disabled={saving || s.acting}>
        {primary.label}
      </PrimaryButton>
      {!expanded && <TextLink onClick={() => setExpanded(true)}>{moreLink}</TextLink>}
      {/* Copilot only: GitHub said yes and there was no keychain to keep the
          token in. A plain file is the person's call, never a retry's. */}
      {mine && login?.needs === "plaintext" && move?.kind === "login" && (
        <TextLink onClick={() => s.act(move.issue, { plaintext: true })}>Keep the sign-in in a file instead</TextLink>
      )}
      <ErrorLine>{error}</ErrorLine>
    </StepFrame>
  );
}
