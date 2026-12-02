// The Agent step, on both tracks: which coding agent this app works with.
// Claude Code is no longer hard-wired — six agents can run chats and tasks,
// and the one a new chat opens on is the DEFAULT this step writes.
//
// THE SCREEN LISTS ALL SIX, from the first paint, in two groups: "Ready"
// (installed, answering, signed in: the row shows the account and the
// agent's real on/off switch for this app) and "Not set up" (the row shows
// its state in a word or two and a small button for its next move: Install,
// Sign in, Fix). One line each. Only the TITLE says how many are ready
// ("<Agent> is ready" / "Pick your default agent" / "Add a coding agent"; on
// a first run, where this is the wizard's first screen, "Welcome. …").
// Under the list the button and "Check again"; under them ONE line, only
// when it says what the rows do not: what the picked agent's button will run
// or do, an error, or why a locked switch will not move.
//
// PICKING A READY AGENT THAT IS SWITCHED OFF SWITCHES IT ON, there and then
// (owner, 2026-12-01: a default that is off makes no sense) — on a click or
// Space, never as ↑/↓ pass over it (`moveRadio`'s synthetic click: arrows
// move, they do not write; Continue switches the pick on anyway). It stays
// on when the pick moves on. Picking a not-set-up row writes nothing.
//
// DETECTION READS EVERY AGENT, SWITCH ON OR OFF (`detectAgent`): the health
// GET answers a switched-off agent with its cache or null, so without the
// server's `even_if_off` re-measure a switched-off Codex read as "not
// installed". A row whose answer has not come is "Checking", never a guess.
//
// THE OPENING is decided once — when every agent has answered, or after
// OPENING_PATIENCE_MS (a cold probe can take ~15 s; a return on the same
// page load skips it, `openedBefore`) — and sorts the rows
// into their groups (ready, then installed, then the rest) and sets the pick:
// the stored default when it is ready, still unanswered, or merely signed
// out; else the first ready agent; else the nearest to ready. Late answers
// update their rows in place; the rows regroup once, when the last of them
// is in, unless a row has been clicked — and the pick never moves under the
// person reading. "Check again" re-reads all six and regroups.
//
// WRITES. The DEFAULT and a Continue's on-switch are written only for a
// picked agent that is READY (installed, answering, signed in): Continue
// switches it on if it is off, makes it the default (skipped when it already
// is), then reports the `agent` stage — the server reads the stage off the
// default agent's health, so a stage reported before the default is saved
// would be checked against the old one. The switches in the rows are the
// person's own: a READY agent's flips at once (`putAgentEnabled`), with
// Preferences' rule that the last one on and the default stay on — the
// default-to-be, which is the PICKED row once it is ready, so picking
// another ready agent unlocks the old default; switching that one off then
// saves the pick as the default first (on, then default, then the old one
// off). A locked switch still answers a click: the line under the buttons
// says why. Continue and the switches are the ONLY places the step writes
// a switch or the default. "Not now" moves on and
// writes nothing at all (no switch, no default, no stage): a Workbench
// user who wants no agent, or OpenCode on local models alone, is not stuck.
//
// SETTING UP AN AGENT WHOSE SWITCH IS OFF. The server refuses to install or
// sign in a switched-off agent (D17's 400) unless the request carries
// `even_if_off`, which every machine here sends (`useAgentSetup`'s
// `evenIfOff`). So nothing is switched on to set an agent up, and nothing
// has to be put back when the reader leaves, reloads or quits.
//
// TWO THINGS THE STEP CANNOT DO, said as they are:
//   * cancel an install — there is no endpoint. The install screen's way out
//     is "Keep installing, continue" (and Escape): the step moves on, the
//     install keeps running server-side, and coming back to the step picks
//     it up (`continuedInstall`, and any running install the hooks recover);
//   * host OpenCode's sign-in — `opencode auth login` is an interactive
//     picker the server can only run under a pty nobody here can see
//     (agent-setup TERMINAL_SIGN_IN). The step never starts it: it shows the
//     command to run in a terminal, and "Check again" (or coming back to
//     the window) re-reads the health.
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";

import { publishAgentBackendsChanged, useAgentBackends } from "@platform/lib/agent-backends";
import { putAgentEnabled, putDefaultBackend, type ClaudeHealth } from "@platform/lib/api";
import { useAgentSetup, type ClaudeSetup } from "@platform/lib/claude-setup";
import { copyToClipboard } from "@platform/lib/clipboard";
import { Switch } from "@platform/shadcn/ui/switch";

import {
  AGENT_ORDER,
  agentName,
  detailOf,
  detectAgent,
  installPhase,
  isAgentId,
  isReady,
  lineOf,
  manualCommand,
  moveOf,
  newer,
  recheckAgent,
  rowDetail,
  rowMoveWord,
  signInIssue,
  stageOf,
  stateOf,
  TERMINAL_SIGN_IN,
  tierOf,
  type AgentId,
  type AgentState,
  type Move,
} from "./agent-setup";
import {
  Actions,
  AgentTile,
  KEYS,
  PrimaryButton,
  pressPrimary,
  ProgressBar,
  QuietButton,
  Row,
  Rows,
  Spinner,
  SteadyLabel,
  StepFrame,
  Tag,
  TextLink,
  Tick,
  Todo,
  useWizard,
  Waiting,
} from "./frame";
import { reportStage } from "./progress";

/** The agent whose install was left running by "Keep installing, continue".
 *  Module level, like the Models step's memory: the step unmounts on the way
 *  out, and its return must open on that install, not on the list. Read once
 *  by the next opening. */
let continuedInstall: AgentId | null = null;

/** The step's own detection answers, for this page load. A return to the
 *  step starts from them (and re-reads behind them), so with every agent
 *  already answered the opening is settled before the first paint: the
 *  first title drawn is the real one, never "Looking for coding agents"
 *  for a few frames. */
let detectedMemory: Partial<Record<AgentId, ClaudeHealth | null>> = {};

/** An opening already happened on this page load. A first opening that ran
 *  out of patience leaves probes still out, so `detectedMemory` alone would
 *  make the return wait the patience again under "Looking…"; a return opens
 *  at once on what is known instead, and the stragglers regroup as usual. */
let openedBefore = false;

/** How long the opening may take before the title says it is looking. A
 *  first probe usually answers well inside it, and its title then replaces
 *  an empty line rather than a "Looking…" that was up for three frames. */
const LOOKING_AFTER_MS = 500;

/** Every machine's opt-in past the D17 switch (see the header). */
const SETUP_OPTS = { evenIfOff: true } as const;

/** How long the opening waits for every agent's first health answer before
 *  it opens on the ones that have answered. Enter is dead until it opens. */
const OPENING_PATIENCE_MS = 4000;

// The switch column, shared by the Ready group's "On" label and its rows so
// they line up.
const SWITCH_COL = "flex w-8 shrink-0 items-center justify-center";
/** Both group labels' room: 24px each and the 8px between the groups. */
const LABELS_PX = 56;
/** A group's label: the mono key-hint style, muted. */
const GROUP_LABEL = "font-mono text-[10.5px] tracking-[0.06em] text-[var(--ob-faint)] uppercase";

/** The pick at the opening (see the header). `states` are the six as they
 *  stand at that moment. */
function openingPick(states: Record<AgentId, AgentState>, dflt: AgentId | null): AgentId {
  if (dflt && (states[dflt] === "ready" || states[dflt] === "checking" || states[dflt] === "signed-out")) return dflt;
  const ready = AGENT_ORDER.find((id) => states[id] === "ready");
  if (ready) return ready;
  if (dflt && tierOf(states[dflt]) === 1) return dflt;
  return AGENT_ORDER.find((id) => tierOf(states[id]) === 1) ?? dflt ?? "claude";
}

/** Ready first, then installed, then the rest; the step's order within. */
function sortByTier(states: Record<AgentId, AgentState>): AgentId[] {
  return [...AGENT_ORDER].sort((a, b) => tierOf(states[a]) - tierOf(states[b]));
}

/** One agent, one line (~44px): a small mark, the name, the detail in muted
 *  text on the same line, and the row's control at the right. Frame's `Row`
 *  is a two-line row with a 40px mark; this list needs six in a column that
 *  also fits a title and the buttons at 900px. The radio semantics are
 *  Row's: not a <button>, so plain Enter stays the wizard's; Space picks.
 *  The pick's surface and hairline are a background and an inset shadow, so
 *  a picked row is exactly as big as the others. */
function AgentLine({
  id,
  selected,
  onPick,
  name,
  tag,
  detail,
  detailTitle,
  alarm,
  checking,
  control,
}: {
  id: AgentId;
  selected: boolean;
  /** `write`: the reader's own click or Space, not an arrow's move. */
  onPick: (write: boolean) => void;
  name: string;
  tag?: ReactNode;
  detail: string;
  detailTitle: string;
  alarm?: boolean;
  checking?: boolean;
  control?: ReactNode;
}) {
  return (
    <div
      role="radio"
      aria-checked={selected}
      tabIndex={selected ? 0 : -1}
      // ↑/↓ arrive as `moveRadio`'s synthetic click, which is not trusted:
      // a move, not a write.
      onClick={(e) => onPick(e.nativeEvent.isTrusted)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || e.key !== " ") return;
        e.preventDefault();
        onPick(true);
      }}
      title={detailTitle}
      className={
        "flex h-11 min-w-0 cursor-pointer items-center gap-3 rounded-lg px-3.5 text-[var(--ob-muted)] outline-none transition-colors hover:text-[var(--ob-fg)] focus-visible:ring-2 focus-visible:ring-[var(--ob-faint)]" +
        (selected ? " bg-[var(--ob-surface)] text-[var(--ob-fg)] shadow-[inset_0_0_0_1px_var(--ob-line)]" : "")
      }
    >
      {checking ? (
        <span className="grid size-7 shrink-0 place-items-center">
          <Spinner size="sm" />
        </span>
      ) : (
        // AgentTile at 28px: its tile, scaled down by a more specific rule
        // (the logo inside is a share of the tile, so it follows).
        <span className="flex shrink-0 [&>span]:size-7 [&>span]:rounded-[8px] [&>span]:text-[11px]">
          <AgentTile id={id} on={selected} />
        </span>
      )}
      <span className="shrink-0 text-[14.5px]">{name}</span>
      {tag}
      <span
        className={
          "min-w-0 flex-1 truncate text-[13px] " + (alarm ? "text-[var(--destructive)]" : "text-[var(--ob-faint)]")
        }
      >
        {detail}
      </span>
      {control}
    </div>
  );
}

/** A not-set-up row's small button: its next move in a word. */
function MoveButton({
  children,
  disabled,
  onClick,
}: {
  children: string;
  disabled: boolean;
  onClick: (e: MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      onKeyDown={(e) => e.stopPropagation()}
      className="h-7 shrink-0 cursor-pointer appearance-none rounded-md border-0 bg-transparent px-2.5 text-[12.5px] font-medium text-[var(--ob-muted)] [font-family:inherit] outline-none transition-colors hover:bg-[var(--ob-tile)] hover:text-[var(--ob-fg)] focus-visible:ring-2 focus-visible:ring-[var(--ob-faint)] disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  );
}

/** The agent's real on/off switch for this app, restyled for the wizard.
 *  LOCKED (the default-to-be, or the last one on) it still answers a click
 *  or a key — it does not flip, it says why (`onLocked`) — so it is
 *  `aria-disabled`, focusable and announced, never `disabled`; and it reads
 *  as "on and locked": the accent, dimmed. */
function OnSwitch({
  name,
  checked,
  disabled,
  locked,
  title,
  onChange,
  onLocked,
}: {
  name: string;
  checked: boolean;
  disabled: boolean;
  /** The reason it cannot be switched off, or null. */
  locked: string | null;
  title: string;
  onChange: (v: boolean) => void;
  onLocked: (why: string) => void;
}) {
  return (
    // Its own clicks and keys stay here: flipping a switch is not picking
    // the row it sits in.
    <span
      className={SWITCH_COL}
      title={locked ?? title}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <Switch
        size="sm"
        aria-label={`${name} on in this app`}
        aria-disabled={locked ? true : undefined}
        aria-description={locked ?? undefined}
        checked={checked}
        disabled={disabled}
        // Controlled: a locked switch's click changes nothing and says why.
        onCheckedChange={(c) => (locked ? onLocked(locked) : onChange(!!c))}
        className={
          "data-checked:bg-[var(--accent)] data-unchecked:bg-[var(--ob-line)] dark:data-unchecked:bg-[var(--ob-line)] [&_[data-slot=switch-thumb]]:bg-[var(--ob-fg)]! data-checked:[&_[data-slot=switch-thumb]]:bg-[var(--on-accent)]!" +
          (locked ? " cursor-default opacity-60" : "")
        }
      />
    </span>
  );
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
  const { next, answered: questionAnswered } = useWizard();
  const catalog = useAgentBackends();
  const [picked, setPicked] = useState<AgentId>("claude");
  // ONE MACHINE PER AGENT, in a fixed order (hooks): install, sign-in and
  // their polls, exactly as Preferences drives them, plus `even_if_off`. Only the picked one
  // re-checks on window focus: every forced check is a process spawn, and a
  // person tabbing back from an installer was fixing the agent they picked.
  const setups: Record<AgentId, ClaudeSetup> = {
    claude: useAgentSetup("claude", picked === "claude", SETUP_OPTS),
    codex: useAgentSetup("codex", picked === "codex", SETUP_OPTS),
    copilot: useAgentSetup("copilot", picked === "copilot", SETUP_OPTS),
    gemini: useAgentSetup("gemini", picked === "gemini", SETUP_OPTS),
    cursor: useAgentSetup("cursor", picked === "cursor", SETUP_OPTS),
    opencode: useAgentSetup("opencode", picked === "opencode", SETUP_OPTS),
  };

  // ---------------------------------------------------------------------
  // Detection: the step's own read of all six, switch on or off
  // ---------------------------------------------------------------------
  // `undefined` = not answered yet; `null` = the read failed.
  const [detected, setDetected] = useState<Partial<Record<AgentId, ClaudeHealth | null>>>(detectedMemory);
  useEffect(() => {
    detectedMemory = detected;
  }, [detected]);
  const [rechecking, setRechecking] = useState<ReadonlySet<AgentId>>(() => new Set());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const record = (id: AgentId, h: ClaudeHealth | null) => {
    if (alive.current) setDetected((d) => ({ ...d, [id]: h }));
  };
  useEffect(() => {
    for (const id of AGENT_ORDER) detectAgent(id).then((h) => record(id, h), () => record(id, null));
    // Once, on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // A forced re-measure; a failed one keeps what was known.
  const recheck = (ids: readonly AgentId[]) => {
    setRechecking((prev) => new Set([...prev, ...ids]));
    return Promise.all(
      ids.map((id) =>
        recheckAgent(id)
          .then(
            (h) => record(id, h),
            () => {},
          )
          .finally(() => {
            if (!alive.current) return;
            setRechecking((prev) => {
              const n = new Set(prev);
              n.delete(id);
              return n;
            });
          }),
      ),
    );
  };

  // Every reader goes through these two: the newer of the hook's snapshot
  // (it re-measures after an install or sign-in it watched) and the step's.
  const healthOf = (id: AgentId) => newer(setups[id].health, detected[id]);
  const answered = (id: AgentId) => detected[id] !== undefined || !!setups[id].health;
  const states = Object.fromEntries(AGENT_ORDER.map((id) => [id, stateOf(healthOf(id), answered(id))])) as Record<
    AgentId,
    AgentState
  >;
  const enabled = (id: AgentId) => catalog.backends.some((b) => b.id === id);
  const dflt = catalog.loaded && isAgentId(catalog.default) ? catalog.default : null;

  const allAnswered = AGENT_ORDER.every(answered) && catalog.loaded;
  const [patienceOver, setPatienceOver] = useState(openedBefore);
  useEffect(() => {
    if (openedBefore) return;
    const t = window.setTimeout(() => setPatienceOver(true), OPENING_PATIENCE_MS);
    return () => window.clearTimeout(t);
  }, []);

  // The opening, latched: the rows' order, and whether anyone was ready.
  // `partial`: it opened on patience, with rows still checking — they
  // regroup once, when the last answers (unless a row was clicked).
  // `ready`: who is in the Ready group, as of the opening or the last regroup.
  const [arrival, setArrival] = useState<{
    order: AgentId[];
    ready: AgentId[];
    anyReady: boolean;
    partial: boolean;
  } | null>(null);
  const readyIds = () => AGENT_ORDER.filter((id) => states[id] === "ready");
  // The agent whose setup was STARTED on this screen (or picked up from a
  // running install): its "<Agent> is ready" is a result to show; an agent
  // that was ready on arrival is not.
  const [flowFor, setFlowFor] = useState<AgentId | null>(null);
  // The agent whose terminal sign-in screen is up (TERMINAL_SIGN_IN).
  const [terminalFor, setTerminalFor] = useState<AgentId | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  // A row was clicked: neither the opening nor a running install found late
  // moves the pick after that.
  const touched = useRef(false);
  const [saving, setSaving] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  // An install started here flows into its sign-in, once: the checklist's
  // third item. State, not a ref: while it is armed the screen holds a wait
  // view rather than flash the list between the install and the sign-in.
  const [chain, setChain] = useState<AgentId | null>(null);
  // "Check again" over all six re-sorts the rows once they have answered.
  const [resort, setResort] = useState(false);

  // The "Looking for coding agents" title, only for an opening that is slow.
  const [lookingShown, setLookingShown] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setLookingShown(true), LOOKING_AFTER_MS);
    return () => window.clearTimeout(t);
  }, []);

  // THE OPENING (see the header). A layout effect: when every answer is
  // already in (a return to the step, `detectedMemory`), the opening lands
  // before the first paint, and so does every later one before its own.
  useLayoutEffect(() => {
    if (arrival || !(allAnswered || patienceOver)) return;
    const anyReady = AGENT_ORDER.some((id) => states[id] === "ready");
    // AN INSTALL STILL RUNNING is where the screen picks up: the one this
    // step was left on, else — only when nobody is ready, so a ready agent's
    // screen is never taken over by an install started in Preferences — any
    // the hooks have already recovered.
    const left = continuedInstall;
    continuedInstall = null;
    const resume =
      (left && states[left] !== "ready" ? left : null) ??
      (!anyReady ? AGENT_ORDER.find((id) => setups[id].install?.state === "running") : null) ??
      null;
    if (resume) {
      setPicked(resume);
      setFlowFor(resume);
    } else if (!touched.current) {
      setPicked(openingPick(states, dflt));
    }
    openedBefore = true;
    setArrival({ order: sortByTier(states), ready: readyIds(), anyReady, partial: !allAnswered });
    // `states` and `setups` are fresh objects every render; the flags are
    // the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allAnswered, patienceOver, arrival]);

  useEffect(() => {
    if (!arrival) return;
    if (resort && rechecking.size === 0) {
      setResort(false);
      setArrival({ ...arrival, order: sortByTier(states), ready: readyIds(), partial: false });
    } else if (arrival.partial && allAnswered) {
      // The stragglers are in: one regroup, unless the reader is already
      // working the list. The pick never moves.
      setArrival(
        touched.current
          ? { ...arrival, partial: false }
          : { ...arrival, order: sortByTier(states), ready: readyIds(), partial: false },
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resort, rechecking, arrival, allAnswered]);
  const checkAgain = () => {
    setWriteError(null);
    void recheck(AGENT_ORDER).then(() => alive.current && setResort(true));
  };

  // A running install whose record arrived AFTER the opening (the hooks
  // fetch it apart from the health probe): adopt it on a none-ready screen
  // (the opening's rule), unless the reader has already started something or
  // clicked a row.
  const runningId = AGENT_ORDER.find((id) => setups[id].install?.state === "running") ?? null;
  useEffect(() => {
    if (!arrival || arrival.anyReady || !runningId || flowFor || touched.current) return;
    setPicked(runningId);
    setFlowFor(runningId);
  }, [arrival, runningId, flowFor]);

  // THE STAGE, on mount and on every change: the DEFAULT agent's state (the
  // catalog's, which a Continue below rewrites). Never before the catalog
  // and that agent's snapshot have answered — a guess here would move the
  // meter backwards for a frame. A read that failed (`unknown`) is no
  // answer either: it reports nothing, never `pending`.
  const dfltKnown = !!dflt && states[dflt] !== "checking" && states[dflt] !== "unknown";
  const dfltStage = dflt && dfltKnown ? stageOf(healthOf(dflt)) : null;
  useEffect(() => {
    if (dflt && dfltStage) reportStage("agent", dfltStage, { backend: dflt });
  }, [dflt, dfltStage]);

  // ---------------------------------------------------------------------
  // The switches in the rows: the person's own writes
  // ---------------------------------------------------------------------
  const [switchBusy, setSwitchBusy] = useState(false);
  // What a write just set, until the re-read catalog agrees.
  const [onOverride, setOnOverride] = useState<Partial<Record<AgentId, boolean>>>({});
  const isOn = (id: AgentId) => onOverride[id] ?? enabled(id);
  useEffect(() => {
    setOnOverride((o) => {
      const keep = Object.fromEntries(Object.entries(o).filter(([id, v]) => enabled(id as AgentId) !== v));
      return Object.keys(keep).length === Object.keys(o).length ? o : keep;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalog]);

  // Why a locked switch would not move, in the line under the list, until
  // another row is picked or another switch flipped.
  const [lockNote, setLockNote] = useState<string | null>(null);
  const flip = async (id: AgentId, v: boolean) => {
    if (switchBusy || !catalog.loaded) return;
    setSwitchBusy(true);
    setWriteError(null);
    setLockNote(null);
    try {
      // The STORED default switched off while another READY agent is
      // picked (its lock has moved to the pick): the pick becomes the
      // default first — switched on, then saved — so the server never has
      // to choose a default by itself.
      if (!v && id === dflt && picked !== id && states[picked] === "ready") {
        await putAgentEnabled(picked, true);
        setOnOverride((o) => ({ ...o, [picked]: true }));
        await putDefaultBackend(picked);
      }
      await putAgentEnabled(id, v);
      setOnOverride((o) => ({ ...o, [id]: v }));
      publishAgentBackendsChanged();
    } catch (e) {
      setWriteError(String((e as Error)?.message || e));
    } finally {
      setSwitchBusy(false);
    }
  };

  const s = setups[picked];
  const health = healthOf(picked);
  const name = agentName(picked);
  const pickedState = states[picked];

  // Straight from install into sign-in. Waits out the install and the
  // re-probe the hook runs when it finishes (`busy`); then disarms, and
  // signs in only if that snapshot says installed and signed out. A failed
  // install disarms too, and the list shows its error.
  useEffect(() => {
    if (chain !== picked) return;
    const st = s.install?.state;
    if (st === "running" || s.busy || s.acting) return;
    setChain(null);
    if (st !== "done" || pickedState !== "signed-out" || s.login?.in_flight) return;
    const issue = signInIssue(health, picked);
    if (!issue) return;
    if (TERMINAL_SIGN_IN[picked]) setTerminalFor(picked);
    else s.act(issue);
  }, [chain, picked, s, health, pickedState]);

  // AN INSTALL THAT FINISHES, or answers "done" at once (already installed:
  // it never runs, so the hook's poll never re-probes), is re-measured here
  // with the step's own read.
  const installSeen = useRef(new Map<string, string>());
  useEffect(() => {
    for (const id of AGENT_ORDER) {
      const rec = setups[id].install;
      if (!rec) continue;
      const key = `${id}:${rec.started_at ?? ""}`;
      const before = installSeen.current.get(key);
      installSeen.current.set(key, rec.state);
      if (rec.state === "done" && before !== "done") void recheck([id]);
    }
  });

  // A READY pick that is switched off goes on as it is picked: optimistic,
  // put back with the error if the write is refused. Behind the same guards
  // as a switch, so a pick and a flip never race.
  const switchOnPicked = (id: AgentId) => {
    if (states[id] !== "ready" || isOn(id) || switchBusy || !catalog.loaded) return;
    setSwitchBusy(true);
    setOnOverride((o) => ({ ...o, [id]: true }));
    putAgentEnabled(id, true).then(
      () => {
        publishAgentBackendsChanged();
        setSwitchBusy(false);
      },
      (e) => {
        setOnOverride((o) => {
          const n = { ...o };
          delete n[id];
          return n;
        });
        setWriteError(String((e as Error)?.message || e));
        setSwitchBusy(false);
      },
    );
  };

  const pick = (id: AgentId, write = false) => {
    touched.current = true;
    if (write) switchOnPicked(id);
    if (id === picked) return;
    // Another agent picked: the old pick's errors go with it (the hook's are
    // shown only for `flowFor`), and so does a lock's reason.
    setPicked(id);
    setWriteError(null);
    setLockNote(null);
    setFlowFor((f) => (f === id ? f : null));
  };

  // `id`: the row whose own button was pressed (it is picked in the same
  // click); the screen's primary passes none.
  const start = (m: Move, id: AgentId = picked) => {
    const setup = setups[id];
    // Enter reaches here past the disabled button: one action at a time.
    // Nothing acts before the catalog has loaded (the buttons are drawn
    // disabled until then).
    if (setup.acting || saving || switchBusy || !catalog.loaded) return;
    setWriteError(null);
    if (m.kind === "recheck") {
      checkAgain();
      return;
    }
    if (m.kind === "continue") {
      void commit();
      return;
    }
    if (m.kind === "wait") return;
    const act = setup.act;
    setFlowFor(id);
    // A sign-in only a terminal can host is never started from here.
    if (m.kind === "login" && TERMINAL_SIGN_IN[id]) {
      setTerminalFor(id);
      return;
    }
    // Switch on or off: the machine sends `even_if_off`, so nothing is
    // switched on to install or sign in.
    setChain(m.kind === "install" ? id : null);
    act(m.issue);
  };

  // ONLY FOR A READY PICK: switch it on, make it the default if it is not,
  // then the stage.
  const commit = async () => {
    if (saving || !isReady(health)) return;
    setSaving(true);
    setWriteError(null);
    try {
      // Always sent (it is idempotent): the catalog may lag a switch the
      // reader flipped a moment ago.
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

  const copy = (text: string) =>
    void copyToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(text);
      window.setTimeout(() => setCopied(null), 1500);
    });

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
        <Actions>
          <TextLink onClick={goOn}>Keep installing, continue</TextLink>
        </Actions>
      </StepFrame>
    );
  }

  // The terminal sign-in (TERMINAL_SIGN_IN): the command to run and a
  // re-read of the health ("Check again"; a return to the window re-reads it
  // too, the picked machine's focus check). No primary, so Enter does
  // nothing; Escape goes back to the list; "Not now" moves on, writing
  // nothing.
  const terminalView = (command: string, onEscape: () => void) => (
    <StepFrame title="Finish in a terminal" video="tasks" keys={KEYS.wait} onEnter={null} onEscape={onEscape}>
      <Rows>
        <Row
          selected
          name={<span className="font-mono text-[14px] select-all">{command}</span>}
          end={
            <QuietButton size="sm" onClick={() => copy(command)}>
              {copied === command ? "Copied" : "Copy"}
            </QuietButton>
          }
        />
      </Rows>
      <Actions>
        <QuietButton onClick={() => void recheck([picked])} disabled={rechecking.has(picked)}>
          <SteadyLabel current={rechecking.has(picked) ? "Checking…" : "Check again"} all={["Check again", "Checking…"]} />
        </QuietButton>
        <TextLink onClick={onEscape}>Back to the list</TextLink>
        {/* OpenCode on local models alone never signs in: the way past. */}
        <TextLink onClick={next}>Not now</TextLink>
      </Actions>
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
          <Waiting>Waiting for the code</Waiting>
          <Actions>
            <PrimaryButton nativeButton={false} render={<a href={detail.url} target="_blank" rel="noopener noreferrer" />}>
              Open sign-in page ↗
            </PrimaryButton>
            <TextLink onClick={cancel}>Cancel</TextLink>
          </Actions>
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
        {login.url && <CodeField onSubmit={s.submitLoginCode} />}
        <Actions>
          <QuietButton onClick={cancel}>Cancel</QuietButton>
          {login.url && <TextLink href={login.url}>Open sign-in page</TextLink>}
        </Actions>
        <ErrorLine>{s.actionError}</ErrorLine>
      </StepFrame>
    );
  }

  // ---------------------------------------------------------------------
  // Done: the setup started here landed
  // ---------------------------------------------------------------------
  if (flowFor === picked && pickedState === "ready") {
    return (
      <StepFrame title={`${name} is ready`} video="tasks" onEnter={() => void commit()}>
        <Rows>
          <Row
            selected
            lead={<AgentTile id={picked} on />}
            name={name}
            sub={detailOf("ready", health, picked)}
            end={<Tick label="Ready" />}
          />
        </Rows>
        <Actions>
          <PrimaryButton onClick={() => void commit()} disabled={saving}>
            Continue
          </PrimaryButton>
        </Actions>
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
  // The list: Ready, then Not set up
  // ---------------------------------------------------------------------
  const order = arrival?.order ?? [...AGENT_ORDER];
  const readyNow = AGENT_ORDER.filter((id) => states[id] === "ready");
  // WELCOME: this is the wizard's FIRST screen on a first run (nothing
  // answered yet), so its opening title greets; a returning visit (a track
  // confirmed) keeps the plain titles.
  const title = !arrival
    ? lookingShown
      ? "Looking for coding agents"
      : " "
    : readyNow.length === 1
      ? questionAnswered
        ? `${agentName(readyNow[0])} is ready`
        : `Welcome. ${agentName(readyNow[0])} is ready.`
      : !questionAnswered
        ? "Welcome. Pick your coding agent."
        : readyNow.length > 1
          ? "Pick your default agent"
          : "Add a coding agent";
  // The groups are the opening's (and each regroup's), not the live states,
  // so a late answer never moves a row between them; before the opening all
  // six sit in one unlabelled group.
  const readyGroup = arrival ? order.filter((id) => arrival.ready.includes(id)) : [];
  const restGroup = arrival ? order.filter((id) => !arrival.ready.includes(id)) : order;
  // The label room drawn above (see the spacer at the list's end).
  const labelRoom = !arrival
    ? 24
    : (readyGroup.length ? 24 : 0) + (restGroup.length ? (readyGroup.length ? 32 : 24) : 0);
  const onCount = AGENT_ORDER.filter(isOn).length;
  const pickedReady = pickedState === "ready";
  // Selection is the default new tasks start with, once it can be: a pick
  // that is not ready yet leaves the tag on the stored default.
  const defaultRow = pickedReady ? picked : dflt;
  // No row is drawn picked before the opening (or a click) has chosen one,
  // so the frame's focus lands on the real pick.
  const showPick = !!arrival || touched.current;

  const waiting = !arrival || rechecking.has(picked);
  const move: Move = waiting ? { kind: "wait", label: "Continue", key: "continue" } : moveOf(pickedState, health, picked);
  const primaryDisabled =
    move.kind === "wait" || saving || s.acting || switchBusy || (move.kind !== "recheck" && !catalog.loaded);

  // The install record and the sign-in speak only for the agent whose
  // setup started here, and only while it is still the pick.
  const mine = flowFor === picked;
  const installError = mine && install?.state === "error" ? install.error || "The install did not finish." : null;
  const error = writeError ?? (mine ? (s.actionError ?? installError ?? login?.error ?? null) : null);
  // A locked switch's reason, asked for by a click on it.
  const note = error ? null : lockNote;
  const line = waiting ? null : lineOf(pickedState, health, picked);
  // A command the person runs themselves: one the app will not run, or the
  // install line after the app's own install failed.
  const copyCmd = manualCommand(pickedState, health, picked) ?? (installError && line?.code ? line.code : null);
  const checkingAll = rechecking.size > 0;

  let lineBody: ReactNode = null;
  if (error) lineBody = <span className="text-[var(--destructive)]">{error}</span>;
  else if (note) lineBody = note;
  else if (line)
    lineBody = (
      <>
        {line.text}
        {line.code && <code className="font-mono text-[12.5px] text-[var(--ob-fg)]">{line.code}</code>}
        {line.tail}
      </>
    );
  const lineTitle = error ?? note ?? (line ? `${line.text}${line.code ?? ""}${line.tail ?? ""}` : undefined);

  // THE LOCKS FOLLOW THE PICK: the default-to-be is the picked row when it
  // is ready (Continue will make it the default), else the stored default.
  // So picking another ready agent unlocks the old default's switch at once.
  // A ready pick that is off counts as on for the last-one rule: switching
  // the old default off writes the pick on first (`flip`).
  const lockedDefault = pickedReady ? picked : dflt;
  const lockOf = (id: AgentId): string | null => {
    if (!isOn(id)) return null;
    if (id === lockedDefault) {
      return `${agentName(id)} is the default. Pick another agent to switch it off.`;
    }
    const others = onCount - 1 + (pickedReady && picked !== id && !isOn(picked) ? 1 : 0);
    return others < 1 ? "At least one agent has to stay on." : null;
  };
  const switchFor = (id: AgentId) => {
    const on = isOn(id);
    const n = agentName(id);
    return (
      <OnSwitch
        name={n}
        checked={on}
        disabled={switchBusy || !catalog.loaded}
        locked={lockOf(id)}
        title={on ? `Turn ${n} off in this app` : `Turn ${n} on in this app`}
        onChange={(v) => void flip(id, v)}
        onLocked={setLockNote}
      />
    );
  };

  const rowFor = (id: AgentId) => {
    const st = states[id];
    const h = healthOf(id);
    const checking = st === "checking" || rechecking.has(id);
    const d = rowDetail(st, h, id);
    const rowMove = moveOf(st, h, id);
    let control: ReactNode = null;
    if (st === "ready") control = switchFor(id);
    else if (!checking && rowMove.kind !== "wait" && rowMove.kind !== "continue") {
      control = (
        <MoveButton
          disabled={!catalog.loaded || saving || switchBusy}
          onClick={(e) => {
            // Picks the row and does what its primary would, in one press.
            e.stopPropagation();
            pick(id);
            start(rowMove, id);
          }}
        >
          {rowMoveWord(rowMove)}
        </MoveButton>
      );
    }
    return (
      <AgentLine
        key={id}
        id={id}
        selected={showPick && id === picked}
        onPick={(write) => pick(id, write)}
        name={agentName(id)}
        tag={id === defaultRow && showPick ? <Tag>Default</Tag> : undefined}
        detail={checking && st !== "checking" ? "Checking…" : d.text}
        // The version and the whole finding live in the tooltip.
        detailTitle={d.full}
        alarm={d.alarm && !checking}
        checking={checking}
        control={control}
      />
    );
  };

  return (
    <StepFrame
      // Two lines held for every title, so the list never moves when the
      // title changes between its variants.
      title={<span className="block min-h-[2.16em]">{title}</span>}
      video="tasks"
      keys={[KEYS.pick[0], { key: "⏎", label: move.key }, KEYS.pick[2]]}
      onEnter={primaryDisabled ? null : () => start(move)}
    >
      <Rows role="radiogroup" label="Coding agents" scroll className="gap-0 [&>*]:shrink-0">
        {/* Before the opening: the first label's room, empty, so the rows
            do not drop when it arrives. */}
        {!arrival && <div aria-hidden className="h-6" />}
        {readyGroup.length > 0 && (
          <div aria-hidden className={`flex h-6 items-center px-3.5 ${GROUP_LABEL}`}>
            <span className="flex-1">Ready</span>
            <span className={SWITCH_COL}>On</span>
          </div>
        )}
        {readyGroup.map(rowFor)}
        {arrival && restGroup.length > 0 && (
          <div aria-hidden className={`flex h-6 items-end px-3.5 ${GROUP_LABEL} ${readyGroup.length ? "mt-2" : ""}`}>
            Not set up
          </div>
        )}
        {restGroup.map(rowFor)}
        {/* BEFORE THE OPENING the list is as tall as six rows and both
            labels' room (24 + 8 + 24 px), the room not yet drawn held here,
            so an opening in two groups moves nothing below. From the opening
            on it is as tall as what it draws: a single group would otherwise
            leave a blank above Continue that no other step has, so it costs
            one shift at the opening instead (and a regroup that changes the
            number of groups moves Continue by a label's room). */}
        {!arrival && <div aria-hidden style={{ height: LABELS_PX - labelRoom }} />}
      </Rows>
      <Actions>
        <PrimaryButton onClick={() => start(move)} disabled={primaryDisabled}>
          {move.label}
        </PrimaryButton>
        {move.kind !== "recheck" && (
          <TextLink onClick={checkingAll ? undefined : checkAgain}>
            <SteadyLabel current={checkingAll ? "Checking…" : "Check again"} all={["Check again", "Checking…"]} />
          </TextLink>
        )}
        {move.kind !== "continue" && <TextLink onClick={next}>Not now</TextLink>}
        {copyCmd && (
          <TextLink onClick={() => copy(copyCmd)}>{copied === copyCmd ? "Copied" : "Copy command"}</TextLink>
        )}
        {/* Copilot only: GitHub said yes and there was no keychain to keep the
            token in. A plain file is the person's call, never a retry's. */}
        {mine && login?.needs === "plaintext" && move.kind === "login" && (
          <TextLink onClick={() => s.act(move.issue, { plaintext: true })}>Keep the sign-in in a file instead</TextLink>
        )}
      </Actions>
      {/* The picked row's one line, only when it says what the rows do not.
          Under the Actions row, so it moves nothing the reader is about to
          press; its one line of height is always held, so in a short window
          its arrival does not shrink the list above (and lift the buttons)
          either. */}
      <p
        role={error ? "alert" : "status"}
        title={lineTitle}
        className="m-0 h-5 truncate text-[13.5px] leading-5 text-[var(--ob-muted)]"
      >
        {lineBody}
      </p>
    </StepFrame>
  );
}
