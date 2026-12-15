// The wizard's FRAME and the small parts every step is drawn from ("Quiet +
// Split", 2026-12-01). A step file renders ONE `StepFrame` and fills it with
// the parts below; it never draws its own title, progress, Back or key hints,
// and it never imports OnboardingWizard — `useWizard()` is how it moves.
//
//   ┌──────────── left 41% ────────────┬─────────── right 59% ───────────┐
//   │ ◆  ▬▬▬▬▬ ←            [× Close] │  faint lime radial              │
//   │                                  │      ┌──────────────────────────┼─
//   │ Title                            │      │ the step's product clip  │
//   │ one muted line                   │      │ (StepVideo)              │
//   │ [rows / glyphs / one primary]    │      └──────────────────────────┼─
//   │ ⏎ continue · esc exit setup      │                                 │
//   └──────────────────────────────────┴─────────────────────────────────┘
//
// No `video` = SOLO: one centred column, no right half (Updates).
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
//
// WHAT OUTLIVES A STEP (2026-12-02, "the layout is jarring"). The shell, not
// the step, draws the column's box, the top bar and the right panel: a step
// change swaps only the column's body and its hints, so the progress
// segments can fill rather than pop and the clip's window never blinks (a
// remounted <video> paints empty for a frame). A step names its clip through
// StepFrame `video`, published to the shell before paint; a step with a
// picture of its own instead (the Home step's layout preview) passes `panel`.
//
// MOTION (styles/onboarding.css has the rules): the body's blocks rise in on
// a step change (StepFrame `data-ob-enter`), the panel's clips crossfade
// (StepVideo), the panel fades for a solo step; nothing animates layout, and
// nothing animates under reduced motion.
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactElement,
  type ReactNode,
} from "react";
import { ArrowLeft, Check, X } from "lucide-react";

import { cn } from "@platform/lib/utils";
import { Button } from "@platform/shadcn/ui/button";
import { AgentMark } from "@platform/ui/AgentMark";
import { FusedMark } from "@platform/ui/FusedMark";

import type { Track } from "./progress";
import type { VideoName } from "./media";
import { StepVideo } from "./StepVideo";

// ---------------------------------------------------------------------------
// The wizard, as a step sees it
// ---------------------------------------------------------------------------

/** Every step the wizard has, across both tracks. `about` is the question
 *  ("Do you already use Fused Workbench?"; the stage kept the id it had as
 *  the About step). */
export type StepId =
  | "about"
  | "agent"
  | "tools"
  | "fda"
  | "models"
  | "home"
  | "newsletter"
  | "signin"
  | "indexes";

export interface WizardStep {
  id: StepId;
  /** For the progress segments' tooltips and screen readers only. */
  label: string;
}

export interface Wizard {
  /** The track being walked: the question's current selection (the stored
   *  pick, `local` before there is one). */
  track: Track;
  stepId: StepId;
  /** 0-based, over the steps THIS machine has (no Disk Access off macOS). */
  stepIndex: number;
  stepCount: number;
  /** The track's steps on this machine, in order. */
  steps: readonly WizardStep[];
  /** The question ("Do you already use Fused Workbench?", the third step)
   *  has been answered for the track stored. Until then the steps past it
   *  are not reachable, and their segments are not links. Agent reads it to
   *  greet a first run. */
  answered: boolean;
  /** Forward one step; on the last step this is `finish("complete")`. */
  next: () => void;
  /** Back one step (a no-op on the first). */
  back: () => void;
  goTo: (id: StepId) => void;
  /** Leave the wizard for the app. "complete" stops the auto-show as done;
   *  "dismiss" as skipped. Either way it navigates away. `intoHome` is the
   *  Home step's Finish: the preview turns into the Home page (handoff.ts),
   *  once that promise (the layout write) has settled or timed out. */
  finish: (how: "complete" | "dismiss", opts?: { intoHome?: Promise<unknown> }) => void;
  /** Which way the last move went: 1 forward, -1 back. The new step's
   *  blocks rise from below going forward and settle from above going back. */
  enterFrom: 1 | -1;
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

/** What the right panel shows: a clip by name, or a step's own drawing. */
type PanelShow = VideoName | ReactElement;

/** How a step's StepFrame tells the shell what the right panel shows
 *  (`null`: nothing, the solo frame). */
const PanelContext = createContext<((show: PanelShow | null) => void) | null>(null);

/** The wizard's root: the full-window dark surface, the context every step
 *  reads, and what stays put across steps — the column's box, the top bar
 *  and the right panel. OnboardingWizard renders exactly one, around the
 *  current step; the step's StepFrame fills the column below the top bar. */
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
  // The current step's clip, as its StepFrame last said (a layout effect, so
  // before the step's first paint). `undefined` until a step has drawn — a
  // lazy step still loading on a direct load — and kept while the next one
  // loads, so the panel neither blinks nor guesses.
  const [video, setVideo] = useState<PanelShow | null | undefined>(undefined);
  const solo = video === null;
  return (
    <WizardContext.Provider value={wizard}>
      <KeysContext.Provider value={keys}>
        <PanelContext.Provider value={setVideo}>
          <div
            className="onboarding relative flex min-h-0 flex-1 bg-[var(--ob-bg)] text-[15px] leading-[1.4] text-[var(--ob-fg)]"
            style={WIZARD_PALETTE}
            // A landmark, so the label is read (a plain div's is ignored).
            role="region"
            aria-label={label}
          >
            <section
              // `ob-column` makes the section a size container (onboarding.css),
              // so StepFrame's `cqh` is a percentage of the wizard's height.
              // Above the panel (z-1): a solo step's column is full width, and
              // the panel fading out behind it must not cover its right half.
              className={cn(
                "ob-column relative z-[1] flex min-h-0 min-w-0 flex-col",
                solo ? "w-full" : "w-[41%] max-[860px]:w-full",
              )}
            >
              <TopBar />
              {children}
            </section>
            {/* Mounted once a step has said what it shows, so its first style
                is already the right one (a panel mounted visible and then
                told "solo" would fade out on a direct load of a solo step). */}
            {video !== undefined && <RightPanel video={video} />}
          </div>
        </PanelContext.Provider>
      </KeysContext.Provider>
    </WizardContext.Provider>
  );
}

/** The right half: a faint glow and the clip's window, the same element on
 *  every split step (only the clip inside changes, by crossfade: StepVideo).
 *  ABSOLUTE over the right 59%, not a flex item: on a solo step it fades out
 *  (onboarding.css `data-off`) holding the last clip, and its fade must not
 *  move the column. A step's own drawing (`panel`) takes the clip's place. */
function RightPanel({ video }: { video: PanelShow | null }) {
  const held = useRef(video);
  if (video) held.current = video;
  return (
    <div
      aria-hidden
      data-off={video === null || undefined}
      className="ob-right absolute inset-y-0 right-0 flex w-[59%] min-w-0 items-center overflow-hidden py-12 pl-10 max-[860px]:hidden"
    >
      {typeof held.current === "string" ? <StepVideo name={held.current} /> : held.current}
    </div>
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

/** The top bar: the app's mark (FusedMark, in lime), the progress segments
 *  (one per step of the track, filled up to the current one), a quiet Back
 *  right after them, and Close at the far right. The mark is the old brand
 *  link: leaving by it is a dismiss, like Escape — a complete on the last
 *  step. Close does the same and says so in words (owner: "make sure it is
 *  noticeable"), in every state of every step: it never cancels-and-stays
 *  the way a step's own Escape may (a wait's `esc cancel`); the step's
 *  unmount cleanup runs as on any navigation away.
 *
 *  A FIXED 60px tall (28px above a 32px row), Back or no Back: the column's
 *  title is placed from the section's top past this bar (StepFrame), so a
 *  bar whose height followed its contents moved every title. Back appearing
 *  from step 2 on takes room from the spacer, never from the bar. */
function TopBar() {
  const { steps, stepIndex, answered, goTo, back, finish } = useWizard();
  // On the last step every way out is "complete" (OnboardingWizard's unmount
  // rule, the steps' own Escape), and the mark and Close agree.
  const last = stepIndex >= steps.length - 1;
  const leave = () => finish(last ? "complete" : "dismiss");
  const markLabel = last ? "Finish setup" : "Exit setup";
  return (
    // `data-ob-topbar`: focus left here by a click (Back, a segment) is not
    // the reader's placement, so the next step still focuses its control
    // (StepFrame). The bar outlives the step, so a clicked Back keeps focus.
    <div data-ob-topbar="" className={cn("flex h-[60px] shrink-0 items-center pt-7", COLUMN_X)}>
      <button
        type="button"
        onClick={leave}
        title={markLabel}
        aria-label={markLabel}
        className="mr-6 grid size-8 shrink-0 cursor-pointer appearance-none place-items-center rounded-md border-0 bg-transparent p-0 text-[var(--accent)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--ob-faint)]"
      >
        {/* The app's own mark, in the accent (it draws with currentColor).
            Its artwork fills only ~61% of its viewBox, so a 50px svg shows a
            ~30px mark; the negative margin gives the svg back the button's
            32px box, so the bar's height and centring are untouched. */}
        <FusedMark size={50} className="-m-[9px]" />
      </button>
      {/* The list's label is where the reader is ("Step 2 of 7"); each
          segment says which step it opens. Segments 32px wide, giving way
          (down to 8px) only in a narrow column. */}
      <ol
        className="m-0 flex min-w-0 list-none items-center gap-1.5 p-0"
        aria-label={`Step ${stepIndex + 1} of ${steps.length}`}
      >
        {steps.map((s, i) => (
          <li key={s.id} className="flex w-8 min-w-2 shrink">
            <button
              type="button"
              // Every segment is a link, both ways, once the question is
              // answered: nothing before the last step gates anything after
              // it. Before that, only Agent and the question are — except ON
              // the question, where a later segment is a way to leave it
              // forward, and so answers it with the row selected
              // (OnboardingWizard `goTo`).
              disabled={
                !answered &&
                i > steps.findIndex((x) => x.id === "about") &&
                steps[stepIndex]?.id !== "about"
              }
              onClick={() => goTo(s.id)}
              title={s.label}
              aria-label={`${s.label}, step ${i + 1} of ${steps.length}`}
              aria-current={i === stepIndex ? "step" : undefined}
              className="block h-3 w-full cursor-pointer appearance-none border-0 bg-transparent p-0 outline-none disabled:cursor-default focus-visible:ring-2 focus-visible:ring-[var(--ob-faint)]"
            >
              {/* The fill is an overlay scaled from the left, so a segment
                  reached fills over 300ms (onboarding.css `.ob-seg-fill`). */}
              <span className="relative block h-[3px] w-full overflow-hidden rounded-full bg-[var(--ob-line)]">
                <span
                  data-on={i <= stepIndex || undefined}
                  className="ob-seg-fill absolute inset-0 rounded-full bg-[var(--accent)]"
                />
              </span>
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
          className="ml-3 grid size-6 shrink-0 cursor-pointer appearance-none place-items-center rounded-md border-0 bg-transparent p-0 text-[var(--ob-faint)] outline-none transition-colors hover:text-[var(--ob-fg)] focus-visible:ring-2 focus-visible:ring-[var(--ob-faint)]"
        >
          <ArrowLeft className="size-3.5" />
        </button>
      )}
      <span className="min-w-4 flex-1" />
      <Button
        variant="outline"
        size="sm"
        onClick={leave}
        title="Close setup (Esc)"
        aria-label="Close setup"
        className="h-8 shrink-0 gap-1.5 rounded-lg border-[var(--ob-faint)] bg-[var(--ob-surface)] px-3 text-[13px] font-medium text-[var(--ob-fg)] hover:border-[var(--ob-muted)] hover:bg-[var(--ob-tile)] hover:text-[var(--ob-fg)] dark:border-[var(--ob-faint)] dark:bg-[var(--ob-surface)] dark:hover:bg-[var(--ob-tile)]"
      >
        <X />
        Close
      </Button>
    </div>
  );
}

export function StepFrame({
  title,
  lead,
  video,
  panel,
  keys = KEYS.go,
  onEnter,
  onEscape,
  children,
}: {
  title: ReactNode;
  /** ONE short muted line under the title, at most, 12px under it. A step's
   *  line about itself goes here, never in its own <p> among the children
   *  (those are 20px apart), so every step's title-to-line gap is the same. */
  lead?: ReactNode;
  /** The right half's clip. Omit (and `panel`) for the solo (one centred
   *  column) frame. */
  video?: VideoName | null;
  /** The right half's own drawing instead of a clip (the Home step's
   *  preview). Published whenever it changes, so keep it memoized. */
  panel?: ReactElement;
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
  /** The controls: rows, glyph lines, then ONE `Actions` row (the primary
   *  and its text links). Stacked with a 20px gap; a button keeps its own
   *  width. Nothing sits between the content and the Actions row that the
   *  state does not draw: no held-empty line, no fixed-height list. A line
   *  that comes and goes within one state (an error, a note, "Waiting for …"
   *  after a click) goes AFTER the Actions row, so it moves nothing the
   *  reader is about to press. */
  children?: ReactNode;
}) {
  const keysRef = useContext(KeysContext);
  const setPanel = useContext(PanelContext);
  const { stepId, enterFrom } = useWizard();
  // Every render, so the wizard's listener always holds this render's
  // closures; cleared on unmount so the next step starts from the defaults.
  useEffect(() => {
    if (!keysRef) return;
    keysRef.current = { onEnter, onEscape };
    return () => {
      keysRef.current = {};
    };
  });
  // The panel's clip (or none: solo), before this step's first paint. No
  // cleanup: the next step's frame says its own in the same commit, and a
  // step still loading leaves the panel as it was.
  useLayoutEffect(() => {
    setPanel?.(panel ?? video ?? null);
  }, [setPanel, video, panel]);
  // THE ENTRANCE: the body's blocks rise in once, when this step mounts
  // (onboarding.css `[data-ob-enter]`). The attribute is dropped once the
  // last staggered block has landed, so a block that arrives later in the
  // step (an error line, a list after its skeleton) never replays it. The
  // direction is the move's at mount; a state change within the step keeps
  // this frame (same component, same element) and plays nothing.
  const [enter] = useState<"fwd" | "back">(enterFrom === -1 ? "back" : "fwd");
  const [entering, setEntering] = useState(true);
  useEffect(() => {
    const t = window.setTimeout(() => setEntering(false), ENTER_WINDOW_MS);
    return () => window.clearTimeout(t);
  }, []);
  // FOCUS LANDS ON THE STEP'S CONTROL, once per step: a field marked
  // `data-ob-autofocus`, else the picked radio, else the enabled primary
  // (`data-ob-primary`). Not the primary on a radio screen: a focused button
  // owns Enter and the arrows (OnboardingWizard keyBelongsToFocus), and
  // `↑↓ choose` must keep working. Retried on every render until something
  // takes it — a step's control may arrive late (the Agent list after its
  // probes) or start disabled (Sign in before its first read). Never taken
  // from somewhere the reader put it (a field, a dialog, the composer); the
  // top bar is not such a place (the Back just clicked, a segment).
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const focusedFor = useRef<StepId | null>(null);
  useEffect(() => {
    const root = bodyRef.current;
    if (!root || focusedFor.current === stepId) return;
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest("[data-ob-topbar]")) {
      if (root.contains(active)) focusedFor.current = stepId;
      return;
    }
    const target =
      root.querySelector<HTMLElement>("[data-ob-autofocus]:not(:disabled)") ??
      root.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ??
      root.querySelector<HTMLElement>('[data-ob-primary]:not(:disabled):not([aria-disabled="true"])');
    if (!target) return;
    target.focus({ preventScroll: true });
    focusedFor.current = stepId;
  });
  const solo = !video && !panel;
  return (
    <>
      {/* Below the shell's TopBar, in the shell's column (WizardShell).

          THE TITLE NEVER MOVES (owner, 2026-12-01: "lot of layout shifts").
          It sits at 28% of the wizard's height on every step and in every
          state, solo or split: the padding is that 28% less TopBar's fixed
          60px, with a floor for a short window. 28%, not lower in the
          window, so the tallest step (Agent, six agents in two groups)
          still fits above the hints at 900px. Content grows DOWN from it.
          It used to be the middle of a vertically centred block, so a row
          arriving, a line of text or another step's taller body moved the
          title.

          THE MIDDLE GIVES WAY, NOT THE ENDS. The body is exactly as tall
          as the room between the title's anchor and the hints, less a 32px
          clear; its children keep their height (`ob-body`), except a list
          marked `scroll` (Rows), which shrinks and scrolls on its own. So
          in a short window the title stays put and the Actions row stays
          in view above the hints. A step with nothing marked `scroll`
          overflows into this outer scroller instead, as a last resort.
          `scrollbar-gutter`: a classic scrollbar appearing must not narrow
          (or, solo, re-centre) the column. */}
      <div ref={bodyRef} className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable]", COLUMN_X)}>
        <div
          data-ob-enter={entering ? enter : undefined}
          className={cn(
            "ob-body flex min-h-0 flex-1 flex-col gap-5 pt-[max(40px,calc(28cqh-60px))] pb-8 [&>button]:self-start [&>a]:self-start",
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
      {/* Always drawn, one line tall, never wrapping: hints of any length
          (or none, `KEYS.none`) leave the column above at the same height. */}
      <div
        data-ob-keys=""
        className={cn(
          "flex h-[49px] shrink-0 gap-5 overflow-hidden pb-8 font-mono text-[11.5px] leading-[17px] whitespace-nowrap text-[var(--ob-faint)]",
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
    </>
  );
}

/** How long a step's entrance is held (`data-ob-enter`): the last staggered
 *  block's delay (4 × 35ms) and its 240ms rise, with a margin. */
const ENTER_WINDOW_MS = 450;

/** A class for content that replaces its own placeholder: it fades in
 *  (150ms, `.ob-fade-in`) — but only when this mount actually SHOWED the
 *  placeholder. Content that was there from the step's first frame (cached
 *  data) enters with the step, and nothing replays when the content
 *  re-renders, a row is ticked or a filter narrows the list. */
export function useLoadedFade(loading: boolean): string | undefined {
  const shown = useRef(false);
  if (loading) shown.current = true;
  return !loading && shown.current ? "ob-fade-in" : undefined;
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
 *  row's text lines up with the title (`.ob-rows`, the same box whether it
 *  scrolls or not). As tall as its rows (a `scroll` list also shrinks to
 *  its room, or to a step's own cap), so a short list leaves no blank above
 *  the Actions row. */
export function Rows({
  role,
  label,
  scroll = false,
  className,
  children,
}: {
  role?: "radiogroup" | "group" | "list";
  label?: string;
  /** A list that may outgrow a short window: it, and only it, shrinks and
   *  scrolls, so the title above and the Actions row below stay in view
   *  (StepFrame's `ob-body`, styles/onboarding.css `.ob-scroll`). */
  scroll?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (role !== "radiogroup" || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    if (moveRadio(e.currentTarget, e.key === "ArrowDown" ? 1 : -1)) e.preventDefault();
  };
  return (
    <div role={role} aria-label={label} onKeyDown={onKeyDown} className={cn("ob-rows flex flex-col gap-1", scroll && "ob-scroll", className)}>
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
  autoFocus = false,
  className,
}: {
  /** Left slot: a glyph, a Radio/Checkbox mark, an AgentTile, a thumbnail. */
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
  /** Where the step's focus lands (StepFrame's `data-ob-autofocus`): a
   *  checkbox list whose ↑/↓ should work from the first keypress. */
  autoFocus?: boolean;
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
      data-ob-autofocus={autoFocus && interactive ? "" : undefined}
      onClick={interactive ? onClick : undefined}
      onKeyDown={onKeyDown}
      className={cn(
        // Hover and selection ease (140ms), the hairline (a shadow) with them.
        "flex min-w-0 items-center gap-3.5 rounded-xl px-3.5 py-2.5 text-[var(--ob-muted)] outline-none transition-[color,background-color,box-shadow] duration-[140ms] ease-out",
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

/** A `Row` that is still loading: the same box, a pulse instead of words, so
 *  the real rows land in its place and nothing under them moves. `sub` for a
 *  list whose rows have a second line — or that line's own empty shape when
 *  the real one is set in another face (a mono span grows the line box by a
 *  fraction of a pixel, which a list adds up); `lead` sized like the real
 *  lead (a thumbnail is taller than a checkbox and sets the row's height).
 *
 *  Each line draws a bar and the lead is dimmed: blank rows beside a live
 *  checkbox read as options with no names, not as a list on its way. */
export function RowSkeleton({ sub = false, lead }: { sub?: boolean | ReactNode; lead?: ReactNode }) {
  return (
    <div aria-hidden className="animate-pulse">
      <Row
        className="bg-[var(--ob-surface)]"
        lead={lead && <span className="flex shrink-0 opacity-40">{lead}</span>}
        // A non-breaking space is a real line box: the row's height is the
        // real row's to the pixel.
        name={<SkeletonBar width="40%">{" "}</SkeletonBar>}
        sub={sub ? <SkeletonBar width="18%">{sub === true ? " " : sub}</SkeletonBar> : undefined}
      />
    </div>
  );
}

/** One line of a skeleton row: its own line box (`children`, so the height is
 *  the real line's) with a rounded bar laid over it. */
function SkeletonBar({ width, children }: { width: string; children: ReactNode }) {
  return (
    <span className="relative block">
      {children}
      <span className="absolute top-1/2 left-0 h-2 -translate-y-1/2 rounded-full bg-[var(--ob-line)]" style={{ width }} />
    </span>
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

/** A radio mark for a Row's lead slot (the Row carries the semantics). The
 *  picked mark is a layer over the ring, so it can ease in (`.ob-mark`). */
export function Radio({ on }: { on: boolean }) {
  return (
    <span aria-hidden className="relative block size-4 shrink-0 rounded-full shadow-[inset_0_0_0_2px_var(--ob-faint)]">
      {on && <span className="ob-mark absolute inset-0 rounded-full shadow-[inset_0_0_0_5px_var(--accent)]" />}
    </span>
  );
}

/** A checkbox mark for a Row's lead slot (the Row carries the semantics). The
 *  ticked mark is a layer over the empty box, so it can ease in (`.ob-mark`). */
export function Checkbox({ on }: { on: boolean }) {
  return (
    <span aria-hidden className="relative block size-[18px] shrink-0 rounded-[5px] shadow-[inset_0_0_0_2px_var(--ob-faint)]">
      {on && (
        <span className="ob-mark absolute inset-0 grid place-items-center rounded-[5px] bg-[var(--accent)] text-[var(--on-accent)]">
          <Check className="size-3" strokeWidth={3.5} />
        </span>
      )}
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

// THE ONE PLACE THE WIZARD DRAWS AN AGENT'S MARK: the app's own logo for it
// (platform/ui AgentMark, the composer's and the task cards' mark) centred in
// a square tile. The logos draw in `currentColor`; a row that is not the
// picked/ready one is dimmed with opacity, never recoloured, so a brand
// mark keeps its own ink. An id the platform has no logo for (it knows the
// six: claude, codex, copilot, gemini, opencode, cursor) gets its first two
// letters rather than Claude's mark, which is AgentMark's own fallback.
const KNOWN_AGENTS = new Set(["claude", "codex", "copilot", "gemini", "opencode", "cursor"]);

/** A square tile with the agent's logo, for a Row's lead slot. `on` lifts the
 *  logo to full ink (the selected/ready row). The logo is ~62% of the tile,
 *  whatever size a caller gives the tile (AgentStep shrinks it to 28px). */
export function AgentTile({ id, on = false }: { id: string; on?: boolean }) {
  return (
    <span
      aria-hidden
      className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-[var(--ob-tile)] text-[12.5px] font-semibold text-[var(--ob-fg)] shadow-[inset_0_0_0_1px_var(--ob-line)]"
    >
      {KNOWN_AGENTS.has(id) ? (
        <AgentMark backend={id} className={cn("size-[62%] transition-opacity", !on && "opacity-55")} />
      ) : (
        <span className={cn(!on && "opacity-55")}>{id.slice(0, 1).toUpperCase() + id.slice(1, 2)}</span>
      )}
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

// Both sizes: colours ease over 100ms (hover, disabled), and a press gives a
// little (0.98) — a transform, so nothing beside the button moves.
// The `has-data-[icon=…]` pair restates the padding on the icon's side: the
// shadcn sizes trim it (`pr-2`) for an inline icon, which beside a px-6 left
// put "Sign in ↗" visibly off-centre. Equal padding both sides, always. The
// icon itself is centred on the box, which is the label's CAP height; 0.1em
// down puts it on the x-height, where the lowercase eye reads its middle.
const ICON = "has-data-[icon=inline-end]:pr-6 has-data-[icon=inline-start]:pl-6 [&>svg[data-icon]]:translate-y-[0.1em]";
const BIG = `h-10 rounded-xl px-6 ${ICON} text-[15px] font-semibold duration-100 ease-out enabled:active:scale-[0.98]`;
const SMALL = `h-7 rounded-lg px-3 ${ICON} has-data-[icon=inline-end]:pr-3 has-data-[icon=inline-start]:pl-3 text-[12.5px] font-semibold duration-100 ease-out enabled:active:scale-[0.98]`;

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

/** The screen's SECOND action, when it is a real alternative and not a way
 *  out (Sign in's other deployment): a grey filled button, plainly a button,
 *  never competing with the lime one. */
export function SecondaryButton({ size = "default", className, ...props }: ButtonProps) {
  return (
    <Button
      variant="ghost"
      className={cn(
        size === "sm" ? SMALL : BIG,
        "bg-[color-mix(in_srgb,var(--ob-fg)_13%,transparent)] font-medium text-[var(--ob-fg)] hover:bg-[color-mix(in_srgb,var(--ob-fg)_20%,transparent)] hover:text-[var(--ob-fg)]",
        className,
      )}
      {...props}
    />
  );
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

/** THE ACTIONS ROW, one per step and the same on every step: the primary
 *  button first, then its secondary actions as `TextLink`s, in ONE row,
 *  centred on the button's text line, a fixed 20px apart, wrapping only when
 *  the column is too narrow. Its space above is the column's own 20px gap.
 *  It replaces the per-step arrangements (a link on its own line under the
 *  button with its own spacing, a Skip riding above the button's centre),
 *  so a secondary action reads the same everywhere and its left edge, like
 *  the button's, is the title's. */
export function Actions({ children }: { children: ReactNode }) {
  return (
    <div data-ob-actions="" className="flex flex-wrap items-center gap-x-5 gap-y-3">
      {children}
    </div>
  );
}

/** A label that keeps the width of the widest of `all`: a button whose word
 *  changes in place (Subscribe → Subscribing…) would otherwise change width
 *  and shove the links beside it in the Actions row. The other words sit in
 *  the same grid cell, invisible and unread. */
export function SteadyLabel({ current, all }: { current: string; all: readonly string[] }) {
  return (
    <span className="inline-grid">
      <span className="[grid-area:1/1] text-center">{current}</span>
      {all
        .filter((l) => l !== current)
        .map((l) => (
          <span key={l} aria-hidden className="invisible [grid-area:1/1]">
            {l}
          </span>
        ))}
    </span>
  );
}

/** An underlined muted line that acts: "Use a different agent", "Not now".
 *  With `href` it is a link (external ones open in the browser). As a direct
 *  child of the column it keeps its own width (StepFrame's `self-start`); in
 *  `Actions` it sits centred beside the button. */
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
    "cursor-pointer appearance-none border-0 bg-transparent p-0 text-left text-[14px] text-[var(--ob-muted)] underline decoration-[var(--ob-faint)] underline-offset-4 [font-family:inherit] outline-none transition-colors hover:text-[var(--ob-fg)] focus-visible:ring-2 focus-visible:ring-[var(--ob-faint)]",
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
