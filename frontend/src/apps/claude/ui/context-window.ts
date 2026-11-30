// HOW FULL THE MODEL'S CONTEXT WINDOW IS — Claude Code's own arithmetic.
//
// Every number and every sentence in this file is a mirror of the CLI's, read
// out of the installed binary (2.1.278) and written down in
// `.claude-design/context-meter/claude-code-parity.md`, then RE-MEASURED
// against 2.1.300 on 2026-10-15 (`claude -p --output-format json` reports
// `modelUsage.<id>.contextWindow`; `/context` prints the compact buffer): every
// 5.x model and Opus 4.7+ now run a million-token window, no MODEL is pinned to
// a 200k auto-compact window any more, and the compact buffer is 3k. What can
// still pin one is the USER: `autoCompactWindow` in settings (or the
// CLAUDE_CODE_AUTO_COMPACT_WINDOW env var), which agent.py stamps on the
// reading as `compact_window` and the CLI applies as `min(model window, it)`.
// The point of mirroring
// rather than inventing is that the reader ALREADY has a meter for this — the
// CLI's statusline and its `/context` — and two meters over one conversation
// that disagree by ten points are worse than one meter.
//
// ONE PERCENTAGE: `usedPct`, input AND output over the MODEL window. The ring,
// its tooltip and the popover's headline all read it. This DELIBERATELY departs
// from CLI `/context` parity (PR #2421 measured it against the auto-compact
// point, so a user `autoCompactWindow: 200000` on a 1M model read 100% at
// ~167k): the reader wants to see how much of the model is in use, so 15% of 1M
// stays 15%. The compaction point is not lost — the ring's COLOUR and the line
// above the box follow `compactPct` (total over `compactAt`), a tick on the
// ring marks `compactAt` when an enforced window sits below the model window,
// and the tooltip spells out both ("... · auto-compacts at 167k").
// The thresholds themselves are still the CLI's, read out of the binary.
//
// Nothing here touches React and nothing here fetches: it is handed the model
// id and the latest reply's `usage`.
import type { ContextBreakdown, ContextDetail, ContextUsage } from "../protocol/types";

/** The default context window (`mxe`). */
export const WINDOW_DEFAULT = 200_000;
/** What a native-1M model, or a `[1m]` qualifier, buys (`ret`). */
export const WINDOW_1M = 1_000_000;
/** The reserved-output subtraction. 2.1.278 held back 20k here; 2.1.300's
 *  `/context` shows a single 3k "Compact buffer" row and nothing else, so the
 *  reserve is folded into COMPACT_HEADROOM and this is 0. */
export const OUTPUT_RESERVE = 0;
/** Auto-compact head-room: the 3k "Compact buffer" `/context` prints on every
 *  model in 2.1.300 (was 13k under a 20k reserve in 2.1.278). */
export const COMPACT_HEADROOM = 3_000;
/** The warning appears this far before the compact threshold. */
export const WARN_MARGIN = 20_000;
/** The model-default auto-compact cap for the models that enforce one (`Mj`). */
export const AUTOCOMPACT_CAP = 200_000;
/** The buffer the CLI's `/context` prints under a USER-configured window (33k
 *  on 2.1.328 with `autoCompactWindow: 200000`: the 13k compact margin plus the
 *  20k reserve), against the 3k it prints when nobody set one. */
export const USER_WINDOW_HEADROOM = 33_000;

/** A trailing `[…]` qualifier, so an id can be read without it. */
const QUALIFIER = /\[[^\]]*\]\s*$/;
/** `EF`'s own test, literally: `/\[1m\]/i` anywhere on the id, which is how it
 *  works on an alias (`opus[1m]`) and a full id (`claude-opus-4-8[1m]`) alike. */
const ONE_M = /\[1m\]/i;

/** Explicitly NOT 1M-capable: every `claude-3-*`, the 4.x Haikus and Sonnets,
 *  and Opus 4.0–4.6 (2.1.300: `claude-sonnet-4-6` reports 200k). Listed first,
 *  so a family rule below cannot promote them. */
const NOT_1M: readonly RegExp[] = [
  /claude-3-/,
  /haiku-4-/,
  /sonnet-4-/,
  /opus-4-[0-6](?!\d)/,
];
/** Native 1M today (2.1.300, measured): every 5.x model — Fable, Opus, Sonnet
 *  AND Haiku — plus Opus 4.7/4.8, plus the bare ALIASES the composer's pill
 *  offers (`fable`, `opus`, `sonnet`, `haiku`), which name exactly those
 *  models. */
const NATIVE_1M: readonly RegExp[] = [
  /fable/,
  /^sonnet$/,
  /sonnet-5/,
  /^opus$/,
  /opus-5/,
  /opus-4-[78](?!\d)/,
  /^haiku$/,
  /haiku-5/,
];
/** `cIr` — the models pinned to a 200k AUTO-COMPACT window whatever their own
 *  window is. 2.1.278 pinned Sonnet 4.6, Opus 4.6/4.8 and Opus 5 here; 2.1.300
 *  pins nobody (`/context` on Opus 5 and 4.8 shows 977k free of 1m). Kept as a
 *  list, empty, so the next CLI that reinstates one needs a one-line change. */
const ENFORCED: readonly RegExp[] = [];

function ident(model: string | null | undefined): string {
  return (model || "").trim().toLowerCase();
}

/**
 * `uf(model)` — the FULL window the model runs with, in tokens.
 *
 * Unknown, empty, null: the 200k default, exactly as the CLI's last branch
 * does. Guessing LARGE on an unknown id would draw room that is not there,
 * which is the one direction this number must never be wrong in.
 */
export function modelWindow(
  model: string | null | undefined,
  usage?: ContextUsage | null,
): number {
  // THE CLI'S OWN NUMBER FIRST: the `result` row names each model's window and
  // agent.py stamps it on the reading (`usage.window`). The table below is
  // only for a chat no reply has named a model in yet — it is the part that
  // went stale with 2.1.300, and this is why it no longer has to be right.
  const known = usage?.window;
  if (typeof known === "number" && Number.isFinite(known) && known > 0) {
    return known;
  }
  const raw = ident(model);
  if (!raw) return WINDOW_DEFAULT;
  if (ONE_M.test(raw)) return WINDOW_1M;
  const base = raw.replace(QUALIFIER, "");
  if (NOT_1M.some((re) => re.test(base))) return WINDOW_DEFAULT;
  return NATIVE_1M.some((re) => re.test(base)) ? WINDOW_1M : WINDOW_DEFAULT;
}

/** Where the auto-compact window came from. We see three of the CLI's six
 *  sources — the model default, the user's own (env var or setting, which
 *  agent.py resolves and stamps as `compact_window`) and "nobody set one"; the
 *  server-side tables are not ours to read — and the distinction that matters to the copy is the one
 *  `Dv` itself draws: `"auto"` means "nobody set a window, use the model's",
 *  and everything else is an ENFORCED one. */
export type WindowSource = "model-default" | "auto" | "user";

export interface AutoCompactWindow {
  window: number;
  source: WindowSource;
  /** `source !== "auto"` — what the warning line's two spellings turn on. */
  enforced: boolean;
}

/** `Dv(model)` with only the sources this app can observe: the user's
 *  configured window (capped at the model's own, as the CLI does), the model
 *  default for the `cIr` set, the model's own window for everybody else. */
export function autoCompactWindow(
  model: string | null | undefined,
  usage?: ContextUsage | null,
): AutoCompactWindow {
  const base = ident(model).replace(QUALIFIER, "");
  const full = modelWindow(model, usage);
  const user = usage?.compact_window;
  if (typeof user === "number" && Number.isFinite(user) && user > 0) {
    return { window: Math.min(full, user), source: "user", enforced: true };
  }
  if (base && ENFORCED.some((re) => re.test(base))) {
    return {
      window: Math.min(full, AUTOCOMPACT_CAP),
      source: "model-default",
      enforced: true,
    };
  }
  return { window: full, source: "auto", enforced: false };
}

export interface ContextThresholds {
  /** `uf` — the denominator of the PILL's percentage. */
  model: number;
  /** `Dv(...).window`. */
  window: number;
  /** `rG` = window − 20k. */
  effective: number;
  /** `Zde` = effective − 13k: where auto-compact fires. */
  compactAt: number;
  /** compactAt − 20k: where the line above the box appears. */
  warnAt: number;
  enforced: boolean;
}

/**
 * Every threshold for one model, in one read.
 *
 * Worked, and pinned by the tests: a 1M model gives `compactAt 997_000`
 * (the 3k buffer `/context` prints), warning at `977_000`. A 200k model gives
 * `197_000`, warning at `177_000`.
 */
export function contextThresholds(
  model: string | null | undefined,
  usage?: ContextUsage | null,
): ContextThresholds {
  const { window, enforced, source } = autoCompactWindow(model, usage);
  const effective = window - OUTPUT_RESERVE;
  const compactAt =
    effective - (source === "user" ? USER_WINDOW_HEADROOM : COMPACT_HEADROOM);
  return {
    model: modelWindow(model, usage),
    window,
    effective,
    compactAt,
    warnAt: compactAt - WARN_MARGIN,
    enforced,
  };
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

/**
 * `VFt` — the INPUT side of one reply: fresh input plus the cache it wrote plus
 * the cache it read.
 *
 * This is the whole prompt that went up the wire, and therefore the whole of
 * the window in use: every request re-sends the conversation, so summing the
 * turns would count the same tokens once per turn. The docs say it verbatim of
 * the statusline's percentage — "calculated from input tokens only… it does not
 * include `output_tokens`".
 */
export function contextInput(usage: ContextUsage | null | undefined): number {
  if (!usage) return 0;
  return (
    count(usage.input_tokens) +
    count(usage.cache_creation_input_tokens) +
    count(usage.cache_read_input_tokens)
  );
}

/** `m0` — input plus output, which is what the AUTO-COMPACT arithmetic counts:
 *  what came back this turn goes up as input on the next one. */
export function contextTotal(usage: ContextUsage | null | undefined): number {
  if (!usage) return 0;
  return contextInput(usage) + count(usage.output_tokens);
}

/**
 * THE percentage — the whole conversation (input and output) over the MODEL
 * window, rounded and clamped to 0..100. Colour and the "until auto-compact"
 * countdown are measured against the compaction point instead: `compactPct`.
 */
export function usedPct(
  model: string | null | undefined,
  usage: ContextUsage | null | undefined,
): number {
  const { model: window } = contextThresholds(model, usage);
  if (window <= 0) return 0;
  const pct = Math.round((contextTotal(usage) / window) * 100);
  return Math.min(100, Math.max(0, pct));
}

/** The conversation over the point where the CLI auto-compacts, rounded and
 *  clamped to 0..100: 100 is the compaction. Drives the ring's colour and the
 *  warning line's countdown. */
export function compactPct(
  model: string | null | undefined,
  usage: ContextUsage | null | undefined,
): number {
  const { compactAt } = contextThresholds(model, usage);
  if (compactAt <= 0) return 0;
  const pct = Math.round((contextTotal(usage) / compactAt) * 100);
  return Math.min(100, Math.max(0, pct));
}

/** `fHe` minus the two states we cannot be in: this app never turns
 *  auto-compact off, so there is no `blocked` rung and no red. */
export type ContextLevel = "ok" | "warn" | "compact";

/**
 * Which rung a total (INCLUDING output) sits on for this model.
 *
 * `compact` is not a warning about something that might happen — it is the
 * threshold at which the CLI compacts, so by the time the reader sees it the
 * next turn is the one that gets summarised.
 */
export function contextLevel(
  model: string | null | undefined,
  total: number,
  usage?: ContextUsage | null,
): ContextLevel {
  const { compactAt, warnAt } = contextThresholds(model, usage);
  if (!Number.isFinite(total) || total <= 0) return "ok";
  if (total >= compactAt) return "compact";
  if (total >= warnAt) return "warn";
  return "ok";
}

/**
 * THE ONE DIM LINE ABOVE THE BOX (`mae`), verbatim in both spellings, or "".
 *
 * The CLI has no colour ramp here while auto-compact is on: warn and compact
 * both render dim, and red is reserved for the case where auto-compact is OFF
 * and the conversation is about to hit a wall rather than a summary. This app
 * cannot turn auto-compact off, so this line is always dim — and deliberately
 * so, because a red line that appears on every long conversation is a red line
 * people stop reading.
 */
export function warnLine(
  model: string | null | undefined,
  usage: ContextUsage | null | undefined,
): string {
  const total = contextTotal(usage);
  if (contextLevel(model, total, usage) === "ok") return "";
  // Measured against the compaction point (not the ring's model-window %), in
  // the CLI's two spellings: an enforced window counts down to the compaction,
  // an automatic one counts up to it.
  const pct = compactPct(model, usage);
  return contextThresholds(model, usage).enforced
    ? `${100 - pct}% until auto-compact`
    : `${pct}% context used`;
}

/** A token count in the fewest characters that stay honest: "950", "285k",
 *  "1.2M". Rounded DOWN at every step, so the meter never claims a thousand
 *  tokens that were not spent. */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  const unit = (value: number, suffix: string): string => {
    const scaled = Math.floor(value * 10) / 10;
    return (scaled < 10 ? String(scaled) : String(Math.floor(value))) + suffix;
  };
  if (n >= 1_000_000) return unit(n / 1_000_000, "M");
  if (n >= 1_000) return unit(n / 1_000, "k");
  return String(Math.floor(n));
}

/** Thousands separators, written out rather than left to `toLocaleString`:
 *  `/context` prints one grouping and this must print the same one whatever
 *  locale the machine is set to. */
export function groupDigits(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const whole = String(Math.max(0, Math.round(n)));
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** The pill's whole sentence — its tooltip and its accessible name, the same
 *  words in both so the caption and the screen reader cannot drift. */
export function contextHint(
  model: string | null | undefined,
  usage: ContextUsage | null | undefined,
): string {
  // Total over the MODEL window (the ring's own fraction), then, when a
  // compact window below it is enforced, where the conversation gets cut.
  const { model: window, compactAt, enforced } = contextThresholds(model, usage);
  const used = contextTotal(usage);
  const cut = enforced ? ` · auto-compacts at ${formatTokens(compactAt)}` : "";
  const line = `Context: ${formatTokens(used)} of ${formatTokens(window)} tokens (${usedPct(model, usage)}%)${cut}`;
  // AN ESTIMATE IS LABELLED AS ONE. Straight after a compaction the CLI has no
  // usage to report at all until the next API call, so this reading is the
  // boundary row's own `postTokens` — a number the compactor predicted rather
  // than one the API charged.
  return usage?.compacted ? `${line} · compacted, estimate` : line;
}

// ---- `/context`, as much of it as this side of the wire can know ----------

/** One square of the grid. `used` is a `/context` category's, coloured by its
 *  `tone`; `messages` is the one-row fallback's. */
export interface ContextSquare {
  kind: "messages" | "used" | "buffer" | "free";
  glyph: string;
  tone?: ContextTone;
}

/** One legend row under the grid. */
export interface ContextLegendRow {
  /** The CLI category id, or the fallback's `messages` / `free`. */
  id: string;
  kind: "messages" | "used" | "buffer" | "free" | "deferred";
  tone?: ContextTone;
  label: string;
  glyph: string;
  tokens: number;
  /** To one decimal place, as `/context` prints it. */
  pct: string;
  /** An honesty note the CLI does not need and we do — see `contextReport`. */
  note?: string;
  /** The row's drill-down list, when the CLI sent one. */
  detail?: ContextDetail;
}

export interface ContextReport {
  model: string;
  window: number;
  /** The grid's used tokens — `total`, clipped to the model window. */
  used: number;
  /** The headline's pair: the whole conversation and the model window it is
   *  measured against — `pct` is `total / window`, the ring's own number,
   *  and every row of the legend is a share of that same window. */
  total: number;
  /** Where auto-compact fires; shown as its own line when `enforced`. */
  compactAt: number;
  /** A compact window below the model window is in force. */
  enforced: boolean;
  pct: number;
  columns: number;
  rows: number;
  squares: ContextSquare[];
  legend: ContextLegendRow[];
  /** `/context`'s deferred rows: listed dim under the legend, not in the grid. */
  deferred: ContextLegendRow[];
  /** `Context is N% full`, or "" below 80%. */
  suggestion: string;
}

const GLYPH_FULL = "⛁"; // a filled square, fullness >= 0.7
const GLYPH_PART = "⛀"; // ...and its lighter twin below that
const GLYPH_FREE = "⛶";
const GLYPH_BUFFER = "⛝";

/** `round`, min 1 for a segment that has any tokens at all: a category worth
 *  200 tokens still gets a square, because a row in the legend with nothing in
 *  the grid reads as a bug. Free space is NOT min-1 — it is the remainder. */
function squaresFor(tokens: number, window: number, total: number): number {
  if (tokens <= 0) return 0;
  return Math.max(1, Math.round((tokens / window) * total));
}

/**
 * Everything the meter's popover draws — the same facts `/context` prints, for
 * the one category this side of the wire can actually see.
 *
 * WHAT WE CANNOT SPLIT, we do not pretend to: the CLI knows what its system
 * prompt, its tools, its skills and its memory files each cost because it built
 * them; all we have is the total the API charged. So the whole input sum is the
 * `Messages` row, and it says `(all context in use)` rather than implying the
 * other nine categories were measured and came out at zero.
 */
export function contextReport(
  model: string | null | undefined,
  usage: ContextUsage | null | undefined,
): ContextReport {
  const id = (model || "").trim();
  const { model: modelWindow, compactAt, enforced } = contextThresholds(model, usage);
  const columns = modelWindow >= WINDOW_1M ? 20 : 10;
  const rows = 10;
  const cells = columns * rows;
  // ONE NUMERATOR AND ONE DENOMINATOR for the whole popover: the headline is
  // `total / modelWindow`, so the grid, Messages and Free space are drawn on the
  // same pair. The first cut drew them on input-only over the model's full
  // window, and the three numbers on screen did not add up (Akshil,
  // 2026-10-16: Messages ≠ the headline, Messages + Free ≠ its denominator).
  const total = contextTotal(usage);
  const used = Math.max(0, Math.min(total, modelWindow));

  const messageCells = Math.min(cells, squaresFor(used, modelWindow, cells));
  const freeCells = Math.max(0, cells - messageCells);

  const exact = (used / modelWindow) * cells;
  const squares: ContextSquare[] = [];
  for (let i = 0; i < messageCells; i++) {
    // How full THIS square is: the one at the frontier is a part-square, and
    // the CLI draws it lighter below 0.7.
    const fullness = Math.min(1, Math.max(0, exact - i));
    squares.push({
      kind: "messages",
      glyph: fullness >= 0.7 ? GLYPH_FULL : GLYPH_PART,
    });
  }
  for (let i = 0; i < freeCells; i++) {
    squares.push({ kind: "free", glyph: GLYPH_FREE });
  }

  const pctOf = (n: number): string => ((n / modelWindow) * 100).toFixed(1);
  const legend: ContextLegendRow[] = [];
  if (used > 0) {
    legend.push({
      id: "messages",
      kind: "messages",
      label: "Messages",
      glyph: GLYPH_FULL,
      tokens: used,
      pct: pctOf(used),
      note: "(all context in use)",
    });
  }
  const free = Math.max(0, modelWindow - used);
  legend.push({
    id: "free",
    kind: "free",
    label: "Free space",
    glyph: GLYPH_FREE,
    tokens: free,
    pct: pctOf(free),
  });

  const pct = usedPct(model, usage);
  return {
    model: id,
    window: modelWindow,
    used,
    total: contextTotal(usage),
    compactAt,
    enforced,
    pct,
    columns,
    rows,
    squares,
    legend,
    deferred: [],
    suggestion: pct >= 80 ? `Context is ${pct}% full` : "",
  };
}

// ---- `/context` itself, when the live CLI answers `context_usage` ----------

/** The CLI theme colours `/context` paints its categories in, as the CSS
 *  `is-tone-*` suffix (styles/composer.css). Anything new is `other`. */
export type ContextTone =
  | "prompt"
  | "inactive"
  | "permission"
  | "claude"
  | "warning"
  | "success"
  | "cyan"
  | "green"
  | "purple"
  | "red"
  | "blue"
  | "orange"
  | "pink"
  | "yellow"
  | "other";

const TONES: Record<string, ContextTone> = {
  promptBorder: "prompt",
  inactive: "inactive",
  permission: "permission",
  claude: "claude",
  warning: "warning",
  success: "success",
  cyan: "cyan",
  green: "green",
  purple: "purple",
  red: "red",
  blue: "blue",
  orange: "orange",
  pink: "pink",
  yellow: "yellow",
};

/** A CLI colour key (`cyan_FOR_SUBAGENTS_ONLY`, `promptBorder`) as a tone. */
export function contextTone(color: string): ContextTone {
  return TONES[color.replace(/_FOR_SUBAGENTS_ONLY$/, "")] ?? "other";
}

/**
 * A saved answer from a host that has since gone: everything but Messages is
 * the session's fixed overhead and still holds, so Messages becomes whatever
 * the latest reply's total leaves over, and Free space follows.
 */
function refreshStale(
  breakdown: ContextBreakdown,
  usage: ContextUsage | null | undefined,
): ContextBreakdown["categories"] {
  const total = contextTotal(usage);
  if (total <= 0) return breakdown.categories;
  const fixed = breakdown.categories
    .filter((c) => c.kind === "used" && c.id !== "messages")
    .reduce((sum, c) => sum + c.tokens, 0);
  const messages = Math.max(0, total - fixed);
  const used = fixed + messages;
  const buffer = breakdown.categories
    .filter((c) => c.kind === "buffer")
    .reduce((sum, c) => sum + c.tokens, 0);
  const free = Math.max(0, (breakdown.max_tokens || 0) - used - buffer);
  return breakdown.categories.map((c) =>
    c.id === "messages" ? { ...c, tokens: messages }
    : c.kind === "free" && breakdown.max_tokens ? { ...c, tokens: free }
    : c,
  );
}

/**
 * With a LIVE breakdown the CLI has already said what its window and compact
 * buffer are (`max_tokens`, the `buffer` rows), so the header's compaction
 * point is `max_tokens` minus that buffer — the very pair the grid below is
 * drawn on, and the same answer the CLI's own `/context` gives however the
 * window was configured. A stale breakdown, or one that names no buffer, says
 * nothing current and leaves the report as the page computed it.
 */
function liveCompactAt(
  base: ContextReport,
  usage: ContextUsage | null | undefined,
  breakdown: ContextBreakdown,
): ContextReport {
  if (breakdown.stale || !(breakdown.max_tokens > 0)) return base;
  const buffer = breakdown.categories
    .filter((c) => c.kind === "buffer")
    .reduce((sum, c) => sum + c.tokens, 0);
  const compactAt = breakdown.max_tokens - buffer;
  if (buffer <= 0 || compactAt <= 0) return base;
  // pct/used stay over the model window; only the compaction point (and
  // whether it sits below that window) comes from the live breakdown.
  return {
    ...base,
    compactAt,
    enforced: base.enforced || breakdown.max_tokens < base.window,
  };
}

/**
 * `/context` as the CLI splits it: the headline is still `contextReport`'s
 * (the ring's number), but the grid and legend are the live CLI's categories
 * in its own order — used rows, then free space, the compact buffer last —
 * each a share of the window the CLI measured (`max_tokens`). Deferred rows
 * sit outside the window, so they are listed but never drawn.
 *
 * A breakdown with no window to draw on falls back to `contextReport`.
 */
export function contextBreakdownReport(
  model: string | null | undefined,
  usage: ContextUsage | null | undefined,
  breakdown: ContextBreakdown,
): ContextReport {
  const base = liveCompactAt(contextReport(model, usage), usage, breakdown);
  const cats = (breakdown.stale ? refreshStale(breakdown, usage) : breakdown.categories)
    .filter((c) => c.tokens > 0);
  const inWindow = cats.filter((c) => c.kind !== "deferred");
  const window = Math.max(
    base.window,
    breakdown.max_tokens || 0,
    inWindow.reduce((sum, c) => sum + c.tokens, 0),
  );
  if (window <= 0 || !inWindow.length) return base;

  const columns = window >= WINDOW_1M ? 20 : 10;
  const rows = 10;
  const cells = columns * rows;
  const used = cats.filter((c) => c.kind === "used");
  const buffer = cats.filter((c) => c.kind === "buffer");
  const free = cats
    .filter((c) => c.kind === "free")
    .map((c) =>
      window > breakdown.max_tokens
        ? {
            ...c,
            tokens: Math.max(
              0,
              window -
                used.reduce((sum, u) => sum + u.tokens, 0) -
                buffer.reduce((sum, b) => sum + b.tokens, 0),
            ),
          }
        : c,
    );
  const deferred = cats.filter((c) => c.kind === "deferred");

  const squares: ContextSquare[] = [];
  for (const c of used) {
    const tone = contextTone(c.color);
    const exact = (c.tokens / window) * cells;
    const n = Math.min(cells - squares.length, squaresFor(c.tokens, window, cells));
    for (let i = 0; i < n; i++) {
      const fullness = Math.min(1, exact - i);
      squares.push({ kind: "used", tone, glyph: fullness >= 0.7 ? GLYPH_FULL : GLYPH_PART });
    }
  }
  const bufferTokens = buffer.reduce((sum, c) => sum + c.tokens, 0);
  const bufferCells = Math.min(
    cells - squares.length,
    squaresFor(bufferTokens, window, cells),
  );
  const freeCells = cells - squares.length - bufferCells;
  for (let i = 0; i < freeCells; i++) squares.push({ kind: "free", glyph: GLYPH_FREE });
  for (let i = 0; i < bufferCells; i++) squares.push({ kind: "buffer", glyph: GLYPH_BUFFER });

  const pctOf = (n: number): string => ((n / window) * 100).toFixed(1);
  const row = (
    c: ContextBreakdown["categories"][number],
    kind: ContextLegendRow["kind"],
    glyph: string,
  ): ContextLegendRow => {
    const detail = breakdown.details?.[c.id];
    return {
      id: c.id,
      kind,
      ...(kind === "used" ? { tone: contextTone(c.color) } : {}),
      label: c.name,
      glyph,
      tokens: c.tokens,
      pct: kind === "deferred" ? "" : pctOf(c.tokens),
      ...(kind === "deferred" ? { note: "(loaded on-demand)" } : {}),
      ...(detail && detail.items.length ? { detail } : {}),
    };
  };
  return {
    ...base,
    window,
    columns,
    rows,
    squares,
    legend: [
      ...used.map((c) => row(c, "used", GLYPH_FULL)),
      ...buffer.map((c) => row(c, "buffer", GLYPH_BUFFER)),
      ...free.map((c) => row(c, "free", GLYPH_FREE)),
    ],
    deferred: deferred.map((c) => row(c, "deferred", GLYPH_FULL)),
  };
}
