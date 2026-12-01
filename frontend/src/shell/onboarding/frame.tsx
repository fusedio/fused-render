// The wizard's FRAME and the small parts every step is drawn from ("Quiet +
// Split", 2026-12-01). A step file renders ONE `StepFrame` and fills it with
// the parts below; it never draws its own title, progress, Back or key hints,
// and it never imports OnboardingWizard — `useWizard()` is how it moves.
//
//   ┌──────────── left 41% ────────────┬─────────── right 59% ───────────┐
//   │ ◆ ▬▬▬▬▬ ←                        │  faint lime radial              │
//   │                                  │      ┌──────────────────────────┼─
//   │ Title                            │      │ the step's product clip  │
//   │ one muted line                   │      │ (StepVideo)              │
//   │ [rows / glyphs / one primary]    │      └──────────────────────────┼─
//   │ ⏎ continue · esc exit setup      │                                 │
//   └──────────────────────────────────┴─────────────────────────────────┘
//
// No `video` = SOLO: one centred column, no right half (Updates, First app).
// Under ~860px wide the right half drops away and every step is solo.
//
// The rules the parts encode (owner): one line of text besides the title at
// most; one primary button; state is a glyph (Tick / Todo / Spinner /
// ReadyDot), never a sentence; rows have no border, the selected one gets a
// surface and a hairline; no nested bordered boxes.
//
// Keys and focus: Enter presses the state's primary (StepFrame `onEnter`;
// `pressPrimary` for a primary that is a link) and the footer names what
// Enter and Escape do. Focus lands once per step on its field, its picked
// radio or its primary (`data-ob-primary`).
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { ArrowLeft, Check } from "lucide-react";

import { cn } from "@platform/lib/utils";
import { Button } from "@platform/shadcn/ui/button";

import type { Track } from "./progress";
import type { VideoName } from "./media";
import { StepVideo } from "./StepVideo";

// ---------------------------------------------------------------------------
// The wizard, as a step sees it
// ---------------------------------------------------------------------------

/** Every step the wizard has, across both tracks. `about` is the Start screen
 *  (the stage kept the id it had as the About step). */
export type StepId = "about" | "agent" | "tools" | "fda" | "models" | "newsletter" | "app" | "signin" | "canvas";

export interface WizardStep {
  id: StepId;
  /** For the progress segments' tooltips and screen readers only. */
  label: string;
}

export interface Wizard {
  /** The track being walked: the Start screen's current pick until it is
   *  left, then the stored answer. */
  track: Track;
  stepId: StepId;
  /** 0-based, over the steps THIS machine has (no Disk Access off macOS). */
  stepIndex: number;
  stepCount: number;
  /** The track's steps on this machine, in order. */
  steps: readonly WizardStep[];
  /** A track is stored: the Start screen has been answered once. Until then
   *  the progress segments are not links (the steps are not known yet). */
  answered: boolean;
  /** Forward one step; on the last step this is `finish("complete")`. */
  next: () => void;
  /** Back one step (a no-op on the first). */
  back: () => void;
  goTo: (id: StepId) => void;
  /** Leave the wizard for the app. "complete" stops the auto-show as done;
   *  "dismiss" as skipped. Either way it navigates away. */
  finish: (how: "complete" | "dismiss") => void;
}

const WizardContext = createContext<Wizard | null>(null);

export function useWizard(): Wizard {
  const w = useContext(WizardContext);
  if (!w) throw new Error("useWizard() outside the onboarding wizard");
  return w;
}

/** What the current step wants Enter and Escape to do. `undefined` = the
 *  wizard default (Enter = next, Escape = dismiss); `null` = nothing, the step
 *  (or a field in it) owns the key. Written by StepFrame, read by the wizard's
 *  one window listener — so no step ever adds a listener of its own and a
 *  step's Escape (cancel a sign-in) never also dismisses the wizard. */
export interface StepKeys {
  onEnter?: (() => void) | null;
  onEscape?: (() => void) | null;
}

const KeysContext = createContext<MutableRefObject<StepKeys> | null>(null);

// THE WIZARD'S OWN PALETTE. The surface is near-black in BOTH themes, so its
// colours are pinned here, on the root, rather than following the app's
// theme. They are an inline style and not a stylesheet block because a colour
// literal in styles/*.css fails the no-literals rule (tests/test_theme.py);
// styles/onboarding.css reads only these `var()`s.
//
// The second half re-pins the theme tokens the step bodies and the shadcn
// Button read (`text-foreground`, `bg-card`, `border-border`, `--accent`) to
// their DARK values: in light theme they would otherwise paint light-theme
// ink (and an olive accent) on the near-black page.
const WIZARD_PALETTE = {
  "--ob-bg": "#090a0b",
  "--ob-fg": "#f2f3f0",
  "--ob-muted": "#8c8f95",
  "--ob-faint": "#4a4d53",
  "--ob-surface": "#131416",
  "--ob-line": "#222427",
  "--ob-tile": "#17181b",
  "--ob-ok": "#5fd38d",
  "--ob-on-ok": "#06130b",
  "--ob-glow": "#1c2014",
  "--ob-panel": "#0e0f10",
  "--ob-window": "#0b0c0d",
  "--ob-window-line": "#26282c",
  "--ob-shadow-rgb": "0, 0, 0",
  colorScheme: "dark",
  // Theme tokens, dark values (styles/tokens.css + styles/tailwind.css).
  "--accent": "#E5FF44",
  "--accent-rgb": "229, 255, 68",
  "--on-accent": "#0b0c08",
  "--accent-soft": "#c9d95e",
  "--fg": "#e8eaed",
  "--fg-muted": "#9aa0a6",
  "--fg-faint": "#7a7e83",
  "--bg": "#131417",
  "--bg-alt": "#1b1d21",
  "--border": "#2a2d33",
  "--background": "#090a0b",
  "--foreground": "oklch(0.985 0 0)",
  "--card": "#0f1013",
  "--card-foreground": "oklch(0.985 0 0)",
  "--popover": "oklch(0.205 0 0)",
  "--popover-foreground": "oklch(0.985 0 0)",
  "--primary": "oklch(0.922 0 0)",
  "--primary-foreground": "oklch(0.205 0 0)",
  "--secondary": "oklch(0.269 0 0)",
  "--secondary-foreground": "oklch(0.985 0 0)",
  "--muted": "oklch(0.269 0 0)",
  "--muted-foreground": "oklch(0.708 0 0)",
  "--sh-accent": "oklch(0.269 0 0)",
  "--accent-foreground": "oklch(0.985 0 0)",
  "--destructive": "oklch(0.704 0.191 22.216)",
  "--sh-border": "oklch(1 0 0 / 10%)",
  "--input": "oklch(1 0 0 / 15%)",
  "--ring": "oklch(0.556 0 0)",
} as CSSProperties;

/** The wizard's root: the full-window dark surface, and the context every
 *  step reads. OnboardingWizard renders exactly one, around the current step. */
export function WizardShell({
  wizard,
  keys,
  label,
  children,
}: {
  wizard: Wizard;
  keys: MutableRefObject<StepKeys>;
  label: string;
  children: ReactNode;
}) {
  return (
    <WizardContext.Provider value={wizard}>
      <KeysContext.Provider value={keys}>
        <div
          className="onboarding flex min-h-0 flex-1 flex-col bg-[var(--ob-bg)] text-[15px] leading-[1.4] text-[var(--ob-fg)]"
          style={WIZARD_PALETTE}
          // A landmark, so the label is read (a plain div's is ignored).
          role="region"
          aria-label={label}
        >
          {children}
        </div>
      </KeysContext.Provider>
    </WizardContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// The frame
// ---------------------------------------------------------------------------

/** One key hint in the frame's footer: `⏎ continue`. */
export interface KeyHint {
  key: string;
  label: string;
}

/** The mockup's footers. A step whose Enter/Escape mean something else
 *  writes its own list (and passes the matching onEnter/onEscape).
 *  `esc exit setup`, not "skip": Escape's default leaves the WIZARD, while an
 *  on-screen Skip or Not now only moves to the next step. `KEYS.go[1]` is that
 *  hint on its own. */
export const KEYS = {
  go: [
    { key: "⏎", label: "continue" },
    { key: "esc", label: "exit setup" },
  ],
  pick: [
    { key: "↑↓", label: "choose" },
    { key: "⏎", label: "continue" },
    { key: "esc", label: "exit setup" },
  ],
  /** Waiting on something outside the window: Escape cancels it (pass
   *  `onEscape`), Enter does nothing (pass `onEnter={null}`). */
  wait: [{ key: "esc", label: "cancel" }],
  none: [],
} satisfies Record<string, KeyHint[]>;

const COLUMN_X = "px-14 max-[860px]:px-8";

/** The lime diamond, the progress segments (one per step of the track,
 *  filled up to the current one) and a quiet Back. The diamond is the old
 *  brand link: leaving by it is a dismiss, like Escape — a complete on the
 *  last step. */
function TopBar() {
  const { steps, stepIndex, answered, goTo, back, finish } = useWizard();
  // On the last step every way out is "complete" (OnboardingWizard's unmount
  // rule, the steps' own Escape), and the mark agrees.
  const last = stepIndex >= steps.length - 1;
  const markLabel = last ? "Finish setup" : "Exit setup";
  return (
    <div className={cn("flex shrink-0 items-center gap-4 pt-9", COLUMN_X)}>
      <button
        type="button"
        onClick={() => finish(last ? "complete" : "dismiss")}
        title={markLabel}
        aria-label={markLabel}
        className="grid size-5 shrink-0 cursor-pointer appearance-none place-items-center rounded border-0 bg-transparent p-0 outline-none focus-visible:ring-2 focus-visible:ring-[var(--ob-faint)]"
      >
        <span className="block size-3 rotate-45 rounded-[3px] bg-[var(--accent)]" />
      </button>
      {/* The list's label is where the reader is ("Step 2 of 7"); each
          segment says which step it opens. */}
      <ol
        className="m-0 flex flex-1 list-none items-center gap-1.5 p-0"
        aria-label={`Step ${stepIndex + 1} of ${steps.length}`}
      >
        {steps.map((s, i) => (
          <li key={s.id} className="flex max-w-8 flex-1">
            <button
              type="button"
              // Every segment is a link, both ways, once the track is known:
              // nothing before the last step gates anything after it.
              disabled={!answered}
              onClick={() => goTo(s.id)}
              title={s.label}
              aria-label={`${s.label}, step ${i + 1} of ${steps.length}`}
              aria-current={i === stepIndex ? "step" : undefined}
              className="block h-3 w-full cursor-pointer appearance-none border-0 bg-transparent p-0 outline-none disabled:cursor-default focus-visible:ring-2 focus-visible:ring-[var(--ob-faint)]"
            >
              <span
                className={cn(
                  "block h-[3px] w-full rounded-full",
                  i <= stepIndex ? "bg-[var(--accent)]" : "bg-[var(--ob-line)]",
                )}
              />
            </button>
          </li>
        ))}
      </ol>
      {stepIndex > 0 && (
        <button
          type="button"
          onClick={back}
          title="Back"
          aria-label="Back"
          className="grid size-6 shrink-0 cursor-pointer appearance-none place-items-center rounded-md border-0 bg-transparent p-0 text-[var(--ob-faint)] outline-none transition-colors hover:text-[var(--ob-fg)] focus-visible:ring-2 focus-visible:ring-[var(--ob-faint)]"
        >
          <ArrowLeft className="size-3.5" />
        </button>
      )}
    </div>
  );
}

export function StepFrame({
  title,
  lead,
  video,
  keys = KEYS.go,
  onEnter,
  onEscape,
  children,
}: {
  title: ReactNode;
  /** ONE short muted line under the title, at most. */
  lead?: ReactNode;
  /** The right half's clip. Omit for the solo (one centred column) frame. */
  video?: VideoName | null;
  /** The footer's hints. Default `KEYS.go`. */
  keys?: readonly KeyHint[];
  /** Plain Enter (focus not in a field or on a button) and ⌘/Ctrl+Enter.
   *  THE RULE: Enter presses the state's primary button, under that button's
   *  own disabled rule, and the footer says what it does. Default: `next()`,
   *  for a state whose primary is Continue. `null`: no primary (a wait) or
   *  it is disabled — Enter does nothing here. */
  onEnter?: (() => void) | null;
  /** Default: `finish("dismiss")`. `null`: Escape does nothing here. */
  onEscape?: (() => void) | null;
  /** The controls: rows, glyph lines, ONE primary button. Stacked with a
   *  20px gap; a button keeps its own width. */
  children?: ReactNode;
}) {
  const keysRef = useContext(KeysContext);
  const { stepId } = useWizard();
  // Every render, so the wizard's listener always holds this render's
  // closures; cleared on unmount so the next step starts from the defaults.
  useEffect(() => {
    if (!keysRef) return;
    keysRef.current = { onEnter, onEscape };
    return () => {
      keysRef.current = {};
    };
  });
  // FOCUS LANDS ON THE STEP'S CONTROL, once per step: a field marked
  // `data-ob-autofocus`, else the picked radio, else the enabled primary
  // (`data-ob-primary`). Not the primary on a radio screen: a focused button
  // owns Enter and the arrows (OnboardingWizard keyBelongsToFocus), and
  // `↑↓ choose` must keep working. Retried on every render until something
  // takes it — a step's control may arrive late (the Agent list after its
  // probes) or start disabled (Sign in before its first read). Never taken
  // from somewhere the reader put it (a field, a dialog, the composer).
  const sectionRef = useRef<HTMLElement | null>(null);
  const focusedFor = useRef<StepId | null>(null);
  useEffect(() => {
    const root = sectionRef.current;
    if (!root || focusedFor.current === stepId) return;
    const active = document.activeElement;
    if (active && active !== document.body) {
      if (root.contains(active)) focusedFor.current = stepId;
      return;
    }
    const target =
      root.querySelector<HTMLElement>("[data-ob-autofocus]") ??
      root.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ??
      root.querySelector<HTMLElement>('[data-ob-primary]:not(:disabled):not([aria-disabled="true"])');
    if (!target) return;
    target.focus({ preventScroll: true });
    focusedFor.current = stepId;
  });
  const solo = !video;
  return (
    <div className="flex min-h-0 flex-1">
      <section
        ref={sectionRef}
        className={cn("flex min-h-0 min-w-0 flex-col", solo ? "w-full" : "w-[41%] max-[860px]:w-full")}
      >
        <TopBar />
        {/* Tall content scrolls inside the column; short content sits in its
            vertical middle (`min-h-full` + `justify-center`). */}
        <div className={cn("min-h-0 flex-1 overflow-y-auto", COLUMN_X)}>
          <div
            className={cn(
              "flex min-h-full flex-col justify-center gap-5 py-10 [&>button]:self-start [&>a]:self-start",
              solo && "mx-auto w-full max-w-[640px]",
            )}
          >
            <h1 className="m-0 text-[clamp(28px,3vw,42px)] leading-[1.08] font-medium tracking-[-0.03em] text-[var(--ob-fg)]">
              {title}
            </h1>
            {lead && <p className="m-0 -mt-2 text-[var(--ob-muted)]">{lead}</p>}
            {children}
          </div>
        </div>
        {keys.length > 0 && (
          <div
            className={cn(
              "flex shrink-0 gap-5 pb-8 font-mono text-[11.5px] whitespace-nowrap text-[var(--ob-faint)]",
              COLUMN_X,
            )}
            aria-hidden
          >
            {keys.map((k) => (
              <span key={k.key + k.label}>
                <b className="font-medium text-[var(--ob-muted)]">{k.key}</b> {k.label}
              </span>
            ))}
          </div>
        )}
      </section>
      {!solo && (
        <div className="ob-right flex min-w-0 flex-1 items-center overflow-hidden py-12 pl-10 max-[860px]:hidden">
          <StepVideo name={video} />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Rows: choices, agents, checklist items
// ---------------------------------------------------------------------------

/** Move a radio group's pick one row (`dir` 1 = down): focus and click the
 *  neighbouring `role="radio"`. False when the group has none. Rows uses it
 *  with focus inside the group; the wizard's listener uses it on the step's
 *  first radiogroup when focus is nowhere in particular, so `↑↓ choose`
 *  works the moment a screen opens. */
export function moveRadio(group: Element, dir: 1 | -1): boolean {
  const radios = Array.from(group.querySelectorAll<HTMLElement>('[role="radio"]:not([aria-disabled="true"])'));
  if (radios.length === 0) return false;
  const at = radios.findIndex((r) => r === document.activeElement);
  const from = at >= 0 ? at : radios.findIndex((r) => r.getAttribute("aria-checked") === "true");
  const to = radios[(Math.max(from, 0) + (dir === 1 ? 1 : radios.length - 1)) % radios.length];
  to.focus();
  to.click();
  return true;
}

/** A stack of `Row`s. With `role="radiogroup"`, ↑/↓ move the pick
 *  (`moveRadio`), which is what `KEYS.pick` promises. Bleeds 14px left so a
 *  row's text lines up with the title. */
export function Rows({
  role,
  label,
  className,
  children,
}: {
  role?: "radiogroup" | "group" | "list";
  label?: string;
  className?: string;
  children: ReactNode;
}) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (role !== "radiogroup" || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    if (moveRadio(e.currentTarget, e.key === "ArrowDown" ? 1 : -1)) e.preventDefault();
  };
  return (
    <div role={role} aria-label={label} onKeyDown={onKeyDown} className={cn("-mx-3.5 flex flex-col gap-1", className)}>
      {children}
    </div>
  );
}

/** One row. Not a <button>: a row that is a radio or a checkbox must leave
 *  plain Enter to the wizard (Enter = continue), and a row may hold buttons
 *  of its own in `end`. Space selects; Enter on a `role="button"` row clicks.
 *
 *  `role`: "radio" / "checkbox" (aria-checked = `selected`), or "button" for
 *  a row that acts. No `role` and no `onClick` = a plain display row. */
export function Row({
  lead,
  name,
  sub,
  end,
  selected = false,
  onClick,
  role,
  disabled = false,
  className,
}: {
  /** Left slot: a glyph, a Radio/Checkbox mark, an AgentMark, a thumbnail. */
  lead?: ReactNode;
  name: ReactNode;
  /** A small second line (an account, a plan, what it is for). */
  sub?: ReactNode;
  /** Right slot: a ReadyDot, a Tag, a size, a small button. */
  end?: ReactNode;
  selected?: boolean;
  onClick?: () => void;
  role?: "radio" | "checkbox" | "button";
  disabled?: boolean;
  className?: string;
}) {
  const interactive = !!onClick && !disabled;
  const r = role ?? (onClick ? "button" : undefined);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!interactive || e.target !== e.currentTarget) return;
    if (e.key === " " || (e.key === "Enter" && r === "button")) {
      e.preventDefault();
      onClick?.();
    }
  };
  return (
    <div
      role={r}
      aria-checked={r === "radio" || r === "checkbox" ? selected : undefined}
      aria-disabled={disabled || undefined}
      // A radio group is one tab stop (the picked row); anything else, each.
      tabIndex={interactive ? (r === "radio" && !selected ? -1 : 0) : undefined}
      onClick={interactive ? onClick : undefined}
      onKeyDown={onKeyDown}
      className={cn(
        "flex min-w-0 items-center gap-3.5 rounded-xl px-3.5 py-2.5 text-[var(--ob-muted)] outline-none transition-colors",
        selected && "bg-[var(--ob-surface)] text-[var(--ob-fg)] shadow-[inset_0_0_0_1px_var(--ob-line)]",
        interactive && "cursor-pointer hover:text-[var(--ob-fg)] focus-visible:ring-2 focus-visible:ring-[var(--ob-faint)]",
        disabled && "opacity-50",
        className,
      )}
    >
      {lead}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{name}</span>
        {sub && (
          <small className={cn("truncate text-[12.5px]", selected ? "text-[var(--ob-muted)]" : "text-[var(--ob-faint)]")}>
            {sub}
          </small>
        )}
      </span>
      {end}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Glyphs: state is a glyph, not a sentence
// ---------------------------------------------------------------------------

/** `label` makes a glyph speak (role="img"); without one it is decoration
 *  beside text that already says it. */
function glyphA11y(label?: string) {
  return label ? { role: "img" as const, "aria-label": label } : { "aria-hidden": true as const };
}

/** Done: a green circle with a tick. */
export function Tick({ label }: { label?: string }) {
  return (
    <span
      {...glyphA11y(label)}
      className="grid size-5 shrink-0 place-items-center rounded-full bg-[var(--ob-ok)] text-[var(--ob-on-ok)]"
    >
      <Check className="size-3" strokeWidth={3.5} />
    </span>
  );
}

/** To do: an empty ring. */
export function Todo({ label }: { label?: string }) {
  return <span {...glyphA11y(label)} className="block size-5 shrink-0 rounded-full shadow-[inset_0_0_0_2px_var(--ob-faint)]" />;
}

/** Waiting: a ring with a turning lime arc (still under reduced motion).
 *  `sm` sits in a row's lead slot beside Tick/Todo; `md` leads a waiting line. */
export function Spinner({ size = "md", label }: { size?: "sm" | "md"; label?: string }) {
  return <span {...glyphA11y(label)} className={cn("ob-ring", size === "sm" ? "size-5" : "size-7")} />;
}

/** Ready: a small green dot. */
export function ReadyDot({ label }: { label?: string }) {
  return <span {...glyphA11y(label)} className="block size-2.5 shrink-0 rounded-full bg-[var(--ob-ok)]" />;
}

/** A radio mark for a Row's lead slot (the Row carries the semantics). */
export function Radio({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "block size-4 shrink-0 rounded-full transition-shadow",
        on ? "shadow-[inset_0_0_0_5px_var(--accent)]" : "shadow-[inset_0_0_0_2px_var(--ob-faint)]",
      )}
    />
  );
}

/** A checkbox mark for a Row's lead slot (the Row carries the semantics). */
export function Checkbox({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-[18px] shrink-0 place-items-center rounded-[5px]",
        on ? "bg-[var(--accent)] text-[var(--on-accent)]" : "shadow-[inset_0_0_0_2px_var(--ob-faint)]",
      )}
    >
      {on && <Check className="size-3" strokeWidth={3.5} />}
    </span>
  );
}

/** A tiny lime mono label in a row's end slot ("Default"). */
export function Tag({ children }: { children: ReactNode }) {
  return (
    <span className="font-mono text-[10.5px] tracking-[0.06em] text-[var(--accent)] uppercase">{children}</span>
  );
}

/** Spinner + a few words: "Waiting for your browser". */
export function Waiting({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center gap-3.5" role="status">
      <Spinner />
      <span>{children}</span>
    </div>
  );
}

/** A thin lime bar, `value` 0–100. */
export function ProgressBar({ value, label }: { value: number; label?: string }) {
  const v = Math.max(0, Math.min(100, value));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(v)}
      className="h-1.5 overflow-hidden rounded-full bg-[var(--ob-line)]"
    >
      <span className="block h-full rounded-full bg-[var(--accent)] transition-[width] duration-300" style={{ width: `${v}%` }} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Agent marks
// ---------------------------------------------------------------------------

// THE ONE PLACE AGENT LOGOS GO. Today a two-letter mark stands in for each
// agent (the mockup's placeholder); swap the tile's contents below for real
// logos and every step follows.
const AGENT_MARKS: Record<string, string> = {
  claude: "Cl",
  codex: "Cx",
  copilot: "Co",
  gemini: "Ge",
  opencode: "Oc",
  cursor: "Cu",
};

/** A square tile with the agent's mark, for a Row's lead slot. `on` lifts the
 *  mark to full ink (the selected/ready row). */
export function AgentMark({ id, on = false }: { id: string; on?: boolean }) {
  const mark = AGENT_MARKS[id] ?? (id.slice(0, 1).toUpperCase() + id.slice(1, 2));
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-10 shrink-0 place-items-center rounded-[10px] bg-[var(--ob-tile)] text-[12.5px] font-semibold shadow-[inset_0_0_0_1px_var(--ob-line)]",
        on ? "text-[var(--ob-fg)]" : "text-[var(--ob-muted)]",
      )}
    >
      {mark}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

type ButtonProps = Omit<ComponentProps<typeof Button>, "variant" | "size"> & {
  /** `sm`: the small button inside a row's end slot. */
  size?: "default" | "sm";
};

const BIG = "h-10 rounded-xl px-6 text-[15px] font-semibold";
const SMALL = "h-7 rounded-lg px-3 text-[12.5px] font-semibold";

/** THE one lime button on a screen. The full-size one is the screen's primary
 *  (`data-ob-primary`: where focus lands, what `pressPrimary` clicks); the
 *  small one in a row's end slot is that row's own action, not the screen's. */
export function PrimaryButton({ size = "default", className, ...props }: ButtonProps) {
  return (
    <Button
      variant="accent"
      data-ob-primary={size === "sm" ? undefined : ""}
      className={cn(size === "sm" ? SMALL : BIG, className)}
      {...props}
    />
  );
}

/** Click the screen's enabled primary, as a pointer would — for a primary
 *  that is a LINK (an external sign-in page, the relaunch deep link), so Enter
 *  takes exactly the path a click does (the native window's link handling)
 *  rather than a second copy of it. False when there is none. */
export function pressPrimary(): boolean {
  const el = document.querySelector<HTMLElement>(
    '.onboarding [data-ob-primary]:not(:disabled):not([aria-disabled="true"])',
  );
  el?.click();
  return !!el;
}

/** A hairline ghost: Cancel, or Continue while the step's own action is the
 *  primary one. */
export function QuietButton({ size = "default", className, ...props }: ButtonProps) {
  return (
    <Button
      variant="ghost"
      className={cn(
        size === "sm" ? SMALL : BIG,
        "font-medium text-[var(--ob-muted)] shadow-[inset_0_0_0_1px_var(--ob-line)] hover:bg-[var(--ob-surface)] hover:text-[var(--ob-fg)]",
        className,
      )}
      {...props}
    />
  );
}

/** Forward. Lime unless `quiet` (the step's own work holds the lime). */
export function ContinueButton({
  quiet = false,
  disabled,
  children = "Continue",
}: {
  quiet?: boolean;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const { next } = useWizard();
  const B = quiet ? QuietButton : PrimaryButton;
  // The screen's primary even when quiet (Tools: the rows' Install buttons
  // hold the lime, Continue is still what Enter does).
  return (
    <B onClick={next} disabled={disabled} data-ob-primary="">
      {children}
    </B>
  );
}

/** An underlined muted line that acts: "Use a different agent", "Not now".
 *  With `href` it is a link (external ones open in the browser). */
export function TextLink({
  onClick,
  href,
  children,
  className,
}: {
  onClick?: () => void;
  href?: string;
  children: ReactNode;
  className?: string;
}) {
  const cls = cn(
    "cursor-pointer appearance-none self-start border-0 bg-transparent p-0 text-left text-[14px] text-[var(--ob-muted)] underline decoration-[var(--ob-faint)] underline-offset-4 [font-family:inherit] outline-none transition-colors hover:text-[var(--ob-fg)] focus-visible:ring-2 focus-visible:ring-[var(--ob-faint)]",
    className,
  );
  if (href) {
    const external = /^https?:/.test(href);
    return (
      <a href={href} onClick={onClick} className={cls} {...(external ? { target: "_blank", rel: "noreferrer" } : {})}>
        {children}
      </a>
    );
  }
  return (
    <button type="button" onClick={onClick} className={cls}>
      {children}
    </button>
  );
}
