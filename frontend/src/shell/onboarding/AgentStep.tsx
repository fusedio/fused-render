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
// A stored default that is installed but not ready (signed out, outdated)
// overrides the first two: the screen opens on IT and its next move, with
// the ready agents in the list beside it — Continue must never quietly move
// the default off an agent someone chose.
//
// The opening is decided ONCE — when all six snapshots have answered, or
// after OPENING_PATIENCE_MS from the ones that have (a cold probe can take
// ~15 s; the rest count as not ready) — and held: a late answer or an
// install finished on this screen updates rows but never re-sorts the list
// or moves the pick under the person reading it. The links reveal the remaining agents in the
// same list. Then the picked agent's own setup is drawn inline — installing,
// a browser sign-in, a one-time code (Codex, Copilot) — through the same
// install / sign-in / cancel / submit-code actions Preferences uses, and
// "<Agent> is ready" when it lands.
//
// TWO THINGS THE STEP CANNOT DO, said as they are:
//   * cancel an install — there is no endpoint. The install screen's way out
//     is "Keep installing, continue" (and Escape): the step moves on, the
//     install keeps running server-side, and coming back to the step picks
//     it up (`continuedInstall`, and any running install the hooks recover);
//   * host OpenCode's sign-in — `opencode auth login` is an interactive
//     picker the server can only run under a pty nobody here can see
//     (agent-setup TERMINAL_SIGN_IN). The step never starts it: it shows the
//     command to run in a terminal, and "Check again" re-reads the health.
//
// WRITES, ON CONTINUE ONLY, IN THIS ORDER: the pick switched ON, the pick
// made the DEFAULT (skipped when it already is), then the `agent` stage. The
// server reads the stage off the default agent's health, so a stage reported
// before the default is saved would be checked against the old one. No OTHER
// agent's switch is touched, either way: on/off is Preferences' job, and a
// first-run screen flipping an agent someone set (on or off) is a change
// they would not see happen.
import { useEffect, useRef, useState, type FormEvent } from "react";

import { agentLabel, publishAgentBackendsChanged, useAgentBackends } from "@platform/lib/agent-backends";
import { putAgentEnabled, putDefaultBackend } from "@platform/lib/api";
import { useAgentSetup, type ClaudeSetup } from "@platform/lib/claude-setup";
import { copyToClipboard } from "@platform/lib/clipboard";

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
  TERMINAL_SIGN_IN,
  type AgentId,
  type NextMove,
  type Opening,
} from "./agent-setup";
import {
  AgentMark,
  KEYS,
  PrimaryButton,
  pressPrimary,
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

/** The agent whose install was left running by "Keep installing, continue".
 *  Module level, like the Models step's memory: the step unmounts on the way
 *  out, and its return must open on that install, not on the list. Read once
 *  by the next opening. */
let continuedInstall: AgentId | null = null;

/** How long the opening waits for every agent's first health answer before
 *  it opens on the ones that have answered. Enter is dead until it opens. */
const OPENING_PATIENCE_MS = 4000;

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
  const [patienceOver, setPatienceOver] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setPatienceOver(true), OPENING_PATIENCE_MS);
    return () => window.clearTimeout(t);
  }, []);

  const [arrival, setArrival] = useState<Arrival | null>(null);
  const [expanded, setExpanded] = useState(false);
  // The agent whose setup was STARTED on this screen (or picked up from a
  // running install): its "<Agent> is ready" is a result to show; an agent
  // that was ready on arrival is not.
  const [flowFor, setFlowFor] = useState<AgentId | null>(null);
  // The agent whose terminal sign-in screen is up (TERMINAL_SIGN_IN).
  const [terminalFor, setTerminalFor] = useState<AgentId | null>(null);
  const [copied, setCopied] = useState(false);
  // A row was clicked: a running install found late no longer moves the pick.
  const touched = useRef(false);
  const [saving, setSaving] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  // An install started here flows into its sign-in, once: the checklist's
  // third item. State, not a ref: while it is armed the screen holds a wait
  // view rather than flash the list between the install and the sign-in.
  const [chain, setChain] = useState<AgentId | null>(null);

  // THE OPENING, decided once every snapshot (and the catalog, for the
  // stored default) has answered — a failed probe answers too, `loaded`, and
  // reads as not ready — or once patience runs out, from what has answered.
  useEffect(() => {
    if (arrival || !((allLoaded && catalog.loaded) || patienceOver)) return;
    const ready = AGENT_ORDER.filter((id) => isReady(setups[id].health));
    const opening = openingOf(ready);
    const dflt = catalog.loaded && isAgentId(catalog.default) ? catalog.default : null;
    // The stored default, installed but not ready: where the screen opens.
    const dfltPending = dflt && isInstalled(setups[dflt].health) && !isReady(setups[dflt].health) ? dflt : null;
    // AN INSTALL STILL RUNNING is where the screen picks up: the one this
    // step was left on, else — only when nobody is ready, so a ready agent's
    // screen is never taken over by an install started in Preferences — any
    // the hooks have already recovered.
    const left = continuedInstall;
    continuedInstall = null;
    const resume =
      (left && !isReady(setups[left].health) ? left : null) ??
      (opening === "none" ? AGENT_ORDER.find((id) => setups[id].install?.state === "running") : null) ??
      null;
    let pick: AgentId;
    if (resume) {
      pick = resume;
      setFlowFor(resume);
      if (!(opening === "none" ? FIRST_AGENTS : ready).includes(resume)) setExpanded(true);
    } else if (dfltPending && opening !== "none") {
      // Its row is not among the ready ones: the full list shows it.
      pick = dfltPending;
      setExpanded(true);
    } else if (opening === "one") pick = ready[0];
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
    // `setups` is a fresh object every render; the flags are the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allLoaded, catalog.loaded, patienceOver, arrival]);

  // A running install whose record arrived AFTER the opening (the hooks
  // fetch it apart from the health probe): adopt it on a none-ready screen
  // (the opening's rule), unless the reader has already started something or
  // clicked a row.
  const runningId = AGENT_ORDER.find((id) => setups[id].install?.state === "running") ?? null;
  useEffect(() => {
    if (!arrival || arrival.opening !== "none" || !runningId || flowFor || touched.current) return;
    setPicked(runningId);
    setFlowFor(runningId);
    const shown = arrival.opening === "none" ? FIRST_AGENTS : arrival.ready;
    if (!shown.includes(runningId)) setExpanded(true);
  }, [arrival, runningId, flowFor]);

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
    if (!issue) return;
    if (TERMINAL_SIGN_IN[picked]) setTerminalFor(picked);
    else s.act(issue);
  }, [chain, picked, s, health]);

  // AN INSTALL THAT ANSWERS "DONE" AT ONCE (already installed) never runs, so
  // the hook's poll — which re-probes when a RUNNING install finishes — never
  // fires, and the list would still offer Install. A record first seen
  // already done gets one forced re-read; one seen running is the poll's.
  const installSeen = useRef(new Map<string, string>());
  useEffect(() => {
    for (const id of AGENT_ORDER) {
      const rec = setups[id].install;
      if (!rec) continue;
      const key = `${id}:${rec.started_at ?? ""}`;
      const before = installSeen.current.get(key);
      installSeen.current.set(key, rec.state);
      if (rec.state === "done" && before === undefined) setups[id].load(true);
    }
  });

  const start = (m: NextMove) => {
    // Enter reaches here past the disabled button: one POST at a time.
    if (s.acting) return;
    setWriteError(null);
    setFlowFor(picked);
    // A sign-in only a terminal can host is never started from here.
    if (m.kind === "login" && TERMINAL_SIGN_IN[picked]) {
      setTerminalFor(picked);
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
      // The pick only: every other agent's switch is the person's, as set.
      await putAgentEnabled(picked, true);
      if (!(catalog.loaded && catalog.default === picked)) await putDefaultBackend(picked);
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
  if (install?.state === "running") {
    const phase = installPhase(install);
    // NO CANCEL: there is no endpoint for one. Moving on is the honest way
    // out; the install keeps going, and the next visit opens on it.
    const goOn = () => {
      continuedInstall = picked;
      next();
    };
    return (
      <StepFrame
        title={`Installing ${name}`}
        video="tasks"
        keys={[{ key: "esc", label: "continue" }]}
        onEnter={null}
        onEscape={goOn}
      >
        {/* No percentage exists (installPhase): the bar marks the phase. */}
        <ProgressBar value={phase === "download" ? 28 : 64} label={`Installing ${name}`} />
        <Rows role="list" label="Setup">
          <Row lead={phase === "download" ? <Spinner size="sm" /> : <Tick />} name="Download" selected={phase === "download"} />
          <Row lead={phase === "install" ? <Spinner size="sm" /> : <Todo />} name="Install" selected={phase === "install"} />
          <Row lead={<Todo />} name="Sign in" />
        </Rows>
        <TextLink onClick={goOn}>Keep installing, continue</TextLink>
      </StepFrame>
    );
  }

  // The terminal sign-in (TERMINAL_SIGN_IN): the command to run, a re-read of
  // the health ("Check again"; a return to the window re-reads it too), and
  // the local-model way past. No primary, so Enter does nothing.
  const terminalView = (command: string, onEscape: () => void) => (
    <StepFrame title="Finish in a terminal" video="tasks" keys={KEYS.wait} onEnter={null} onEscape={onEscape}>
      <Rows>
        <Row
          selected
          name={<span className="font-mono text-[14px] select-all">{command}</span>}
          end={
            <QuietButton
              size="sm"
              onClick={() =>
                void copyToClipboard(command).then((ok) => {
                  if (!ok) return;
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1500);
                })
              }
            >
              {copied ? "Copied" : "Copy"}
            </QuietButton>
          }
        />
      </Rows>
      <QuietButton onClick={() => s.load(true)} disabled={s.busy}>
        Check again
      </QuietButton>
      {/* A local model needs no provider: go on with this agent. The
          composer offers the `fused/…` models with no sign-in. */}
      <TextLink
        onClick={() => {
          if (s.login?.in_flight) s.cancelLogin();
          void commit();
        }}
      >
        Using a local model? No sign-in needed
      </TextLink>
      <ErrorLine>{s.actionError ?? writeError}</ErrorLine>
    </StepFrame>
  );

  const login = s.login;
  if (login?.in_flight) {
    // `detail` is a device code's {code, url} (Codex, Copilot) or OpenCode's
    // {kind: "terminal", command, …}; the record's TS type names only the first.
    const detail = login.detail as { code?: string; url?: string; kind?: string; command?: string } | null | undefined;
    const cancel = () => s.cancelLogin();
    if (detail?.code && detail.url) {
      return (
        <StepFrame
          title="Enter this code"
          video="tasks"
          keys={[{ key: "⏎", label: "open sign-in page" }, ...KEYS.wait]}
          // The lime link, clicked as a pointer would (the native window
          // hands an external link to the browser).
          onEnter={() => void pressPrimary()}
          onEscape={cancel}
        >
          <span className="self-start rounded-2xl bg-[var(--ob-surface)] px-5 py-3 font-mono text-[clamp(26px,3vw,42px)] font-medium tracking-[0.14em] text-[var(--ob-fg)] shadow-[inset_0_0_0_1px_var(--ob-line)] select-all">
            {detail.code}
          </span>
          <PrimaryButton nativeButton={false} render={<a href={detail.url} target="_blank" rel="noopener noreferrer" />}>
            Open sign-in page ↗
          </PrimaryButton>
          <Waiting>Waiting for the code</Waiting>
          <QuietButton onClick={cancel}>Cancel</QuietButton>
          <ErrorLine>{s.actionError}</ErrorLine>
        </StepFrame>
      );
    }
    // A terminal sign-in already running server-side (started from
    // Preferences): the same honest screen. Escape calls that one off.
    if (detail?.kind === "terminal" || TERMINAL_SIGN_IN[picked]) {
      return terminalView(detail?.command ?? TERMINAL_SIGN_IN[picked] ?? "", () => {
        cancel();
        setTerminalFor(null);
      });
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
  // A terminal sign-in, waiting on the reader (never started here)
  // ---------------------------------------------------------------------
  const terminalCommand = TERMINAL_SIGN_IN[picked];
  if (terminalFor === picked && terminalCommand) {
    return terminalView(terminalCommand, () => setTerminalFor(null));
  }

  // ---------------------------------------------------------------------
  // Between the steps of a setup started here: an install finished and its
  // re-probe (or the sign-in it leads to) is in flight, or a sign-in ended
  // and is being re-measured. Without this the list, with its live button,
  // flashes up for a second in the middle of the flow.
  // ---------------------------------------------------------------------
  if (flowFor === picked && (chain === picked || s.busy || s.acting)) {
    return (
      <StepFrame title={`Setting up ${name}`} video="tasks" keys={[KEYS.go[1]]} onEnter={null}>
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
  const primary = move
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
                touched.current = true;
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
