// The one row shape every status-bar panel draws. Six call sites — Models,
// Engines, Jobs, repo updates, waiting tasks, LAN pairings — all render
// through this single `.dl-row` anatomy (a title line with trailing figures
// and actions, an optional secondary line, an optional figures line, an
// optional progress bar, an optional status line, an optional dismiss),
// reusing the existing `.dl-*` classes from
// `frontend/src/styles/notifications.css` — no parallel class family. Every
// caller supplies only the parts its row has; everything here is optional
// except the title.
//
// TWO ACTION FAMILIES, KEPT SEPARATE (see notifications.css's own comments
// on `.dl-row-cancel` and `.q-all`): `liveAction` is a verb that acts on
// something live right now (Unload/Stop/Cancel) and wears the prominent
// `.dl-row-cancel` treatment; `navAction`/`extraAction` navigate
// (Update/Switch/Fix with Claude) and wear the quieter `.q-all` outline.
// Merging them into one button style would erase that distinction on
// purpose — do not.
import type { KeyboardEvent, ReactNode } from "react";

export type TerminalState = "done" | "error" | "cancelled";

/** The tick/cross that rides inline with a terminal row's status text — 11×11,
 *  the exact paths and stroke the mockups draw. Colour comes from the status
 *  tokens (`--success`/`--error`), never a literal hex, so `tests/test_theme.py`
 *  stays green. */
function TerminalGlyph({ state }: { state: TerminalState }) {
  if (state === "done") {
    return (
      <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
        <path
          d="M2.2 6.3 4.7 8.8 9.8 3.4"
          fill="none"
          stroke="var(--success)"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
      <path
        d="M3.1 3.1 8.9 8.9M8.9 3.1 3.1 8.9"
        fill="none"
        stroke="var(--error)"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface NotificationCardAction {
  label: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
}

export interface NotificationCardDismiss {
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
}

/** The whole row acting as one click target (the waiting-task row: "open the
 *  conversation" is the row's only job). A `<div>` with `role="button"`
 *  rather than a real `<button>`, because a row with `onDismiss` also carries
 *  a real `<button>` for the ✕, and a button cannot nest inside a button. */
export interface NotificationCardRowClick {
  onClick: () => void;
  title?: string;
  ariaLabel?: string;
}

export interface NotificationCardProps {
  /** Extra class name(s) appended to the row's own `.dl-row` — §3's group
   *  row uses this for `.dl-row-group-attention`, the one caller so far that
   *  needs a class beyond what this component already derives from its own
   *  props (`is-stalled`, `dl-row-open`). */
  className?: string;
  /** `.dl-title`. The only required part. */
  title: ReactNode;
  /** `'wrap'` (default): the head line's one line with an ellipsis (D1316).
   *  `'id'` (`.dl-title-id`): the same, never broken mid-token — a model or
   *  engine id. `'full'` (`.dl-title-full`): the whole text, wrapped over as
   *  many lines as it takes — a message's reason, which is the point of it
   *  (the pop-up of a failed New Folder). */
  titleMode?: "wrap" | "id" | "full";
  titleTooltip?: string;
  /** `.dl-pct`/`.dl-amount` on the head line — a percentage, a size, a count. */
  trailing?: ReactNode;
  /** `.dl-model` — its own line under the head. */
  secondary?: ReactNode;
  secondaryTooltip?: string;
  /** `.dl-origin` — a dimmed one-line caption naming who raised this row
   *  (`Job.origin`, jobs.ts), on its own line under `secondary`/the head.
   *  Undefined/"" draws no element at all, same as `secondary`. */
  caption?: ReactNode;
  /** A compact, right-aligned relative-time stamp (status-popovers R5) —
   *  `compactAge()`'s output ("now"/"4m"/"2h"/"3d"). Shares `caption`'s own
   *  line — origin on the left, age on the right — rather than a second line
   *  nothing asked for; a caller with no `caption` still gets the line, age
   *  alone, right-aligned. Every Notifications row kind passes this; every
   *  Activity row kind omits it, so `.dl-origin` draws exactly as before
   *  wherever this is undefined. */
  age?: ReactNode;
  /** `.dl-row-figures` — the Models row's memory cells. */
  figures?: ReactNode;
  /** `.dl-bar`/`.dl-bar-fill`. `number` (0–1) is the fill; `null` draws the
   *  indeterminate sweep; `undefined` draws no bar at all. */
  progress?: number | null;
  /** Colours the bar's warning tone and dims the whole row (existing
   *  `.dl-row.is-stalled` behaviour) — a reporter that has gone quiet. */
  stalled?: boolean;
  /** The inline glyph on the status line for a row that has finished. */
  terminal?: TerminalState;
  /** `.dl-status`. */
  status?: ReactNode;
  /** `.dl-status-one` — one line, ellipsis, for a status line that is really
   *  a title (the waiting-task row) rather than a wrapping sentence. */
  statusOneLine?: boolean;
  statusTooltip?: string;
  /** `.dl-row-cancel` — Unload / Stop / Cancel. */
  liveAction?: NotificationCardAction;
  /** `.q-all` on the head line — Update / Switch. */
  navAction?: NotificationCardAction;
  /** A second `.q-all`, below the status line — Fix with Claude. */
  extraAction?: NotificationCardAction;
  /** `.dl-x` (`✕`). Notifications rows only. */
  onDismiss?: NotificationCardDismiss;
  /** The whole row as one click target — see `NotificationCardRowClick`. */
  rowClick?: NotificationCardRowClick;
  /** ARIA role for the whole row — `"alert"` for a message that should
   *  interrupt (an error), `"status"` for one that shouldn't (an ordinary
   *  confirmation). Mirrors the deleted `Toast.tsx`'s own
   *  `role={tone === "info" ? "status" : "alert"}`; a caller with nothing to
   *  say here (every long-lived panel row that isn't a popup) simply omits
   *  it. Wins over `rowClick`'s own implicit `role="button"` when both are
   *  given — a caller that sets this explicitly means it. */
  role?: "alert" | "status";
}

export default function NotificationCard({
  className,
  title,
  titleMode = "wrap",
  titleTooltip,
  trailing,
  secondary,
  secondaryTooltip,
  caption,
  age,
  figures,
  progress,
  stalled = false,
  terminal,
  status,
  statusOneLine = false,
  statusTooltip,
  liveAction,
  navAction,
  extraAction,
  onDismiss,
  rowClick,
  role,
}: NotificationCardProps) {
  const rowClassName = [
    "dl-row",
    stalled ? "is-stalled" : "",
    rowClick ? "dl-row-open" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!rowClick) return;
    // A waiting-task row also mounts a real `<button>` for its ✕ — Enter/Space
    // fired on that focused button bubbles up here too. Without this guard,
    // Enter would fire the row's onClick alongside the button's own, and
    // Space's `preventDefault` below would eat the button's native
    // activation outright, so the ✕ would never fire at all. Ignoring any
    // keydown whose `target` isn't the row itself leaves the nested button
    // to handle its own Enter/Space exactly as a `<button>` always does.
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      rowClick.onClick();
    }
  };

  const rowClickProps = rowClick
    ? {
        role: role ?? ("button" as const),
        tabIndex: 0,
        onClick: rowClick.onClick,
        onKeyDown,
        title: rowClick.title,
        "aria-label": rowClick.ariaLabel,
      }
    : role !== undefined
      ? { role }
      : {};

  // `status != null` OR `terminal` — NOT `status != null` alone: a caller
  // with a tone but no status text to go with it (a message popup, a
  // retained message row) still needs the glyph to render, or "error" and
  // "info" draw completely identically (code review finding on PR #1104).
  const showStatusLine = status != null || terminal !== undefined;
  const statusClassName = showStatusLine
    ? ["dl-status", statusOneLine ? "dl-status-one" : "", terminal ? "with-glyph" : ""]
        .filter(Boolean)
        .join(" ")
    : undefined;

  // A caption-less row (most repo rows) has nothing to share the eyebrow
  // line with — the age moves inline onto the title line instead of sitting
  // alone on an otherwise empty line above it. See the age placement below.
  const hasCaption = caption != null && caption !== "";

  return (
    <div className={rowClassName} {...rowClickProps}>
      {/* DEFECT 3(a) (live testing, 2026-09-17): a small dimmed EYEBROW naming
          who raised this row, ABOVE the title — the user's own words, "a top
          row/section for the emitting page context". Fix 17 originally drew
          this caption AFTER `secondary` (`.dl-model`), so a card read title,
          then model, then the page name buried on a third line — exactly
          backwards from "context first". Moved here, before `.dl-row-head`,
          so every surface that already passes `caption` (JobRow, GroupJobRow,
          AttentionRowView, MessageRowView, JobPopupCard, MessagePopupCard —
          all six go through this one component) gets the eyebrow placement
          for free, from this single change. `.dl-model` (the model name)
          stays exactly where it was, unmoved. */}
      {hasCaption && (
        <div
          className={"dl-origin dl-eyebrow" + (age != null ? " dl-meta-line" : "")}
        >
          <span className="dl-origin-text">{caption}</span>
          {age != null && <span className="dl-row-age">{age}</span>}
        </div>
      )}
      <div className="dl-row-head">
        <span
          className={"dl-title" + (titleMode === "id" ? " dl-title-id" : titleMode === "full" ? " dl-title-full" : "")}
          title={titleTooltip}
        >
          {title}
        </span>
        {/* No caption means no eyebrow line above this one at all — drawing
            the age there alone would waste a whole line on nothing else.
            Inline here instead, at the end of the title line and before the
            action buttons, the same age text the eyebrow line uses when
            there IS a caption to share the line with. */}
        {!hasCaption && age != null && <span className="dl-row-age dl-row-age-inline">{age}</span>}
        {trailing}
        {liveAction && (
          <button
            type="button"
            className="dl-row-cancel"
            onClick={(e) => {
              // A row click on `rowClick` would fire underneath a nested
              // control otherwise — no caller today combines `rowClick` with
              // an action button, but this keeps the two composable.
              e?.stopPropagation?.();
              liveAction.onClick();
            }}
            disabled={liveAction.disabled}
            title={liveAction.title}
            aria-label={liveAction.ariaLabel}
          >
            {liveAction.label}
          </button>
        )}
        {navAction && (
          <button
            type="button"
            className="q-all"
            onClick={(e) => {
              e?.stopPropagation?.();
              navAction.onClick();
            }}
            disabled={navAction.disabled}
            title={navAction.title}
            aria-label={navAction.ariaLabel}
          >
            {navAction.label}
          </button>
        )}
        {onDismiss && (
          <button
            type="button"
            className="dl-x"
            onClick={(e) => {
              e?.stopPropagation?.();
              onDismiss.onClick();
            }}
            disabled={onDismiss.disabled}
            title={onDismiss.title ?? "Dismiss"}
            aria-label={onDismiss.ariaLabel ?? "Dismiss"}
          >
            ✕
          </button>
        )}
      </div>
      {secondary != null && (
        <div className="dl-model" title={secondaryTooltip}>
          {secondary}
        </div>
      )}
      {figures != null && <div className="dl-row-figures">{figures}</div>}
      {progress !== undefined && (
        <div className={"dl-bar" + (stalled ? " is-stalled" : "")}>
          <div
            className={"dl-bar-fill" + (progress === null ? " is-indeterminate" : "")}
            data-indeterminate={progress === null ? "1" : undefined}
            style={progress === null ? undefined : { width: `${progress * 100}%` }}
          />
        </div>
      )}
      {showStatusLine && (
        <div className={statusClassName} title={statusTooltip}>
          {terminal ? (
            <>
              <TerminalGlyph state={terminal} />
              {status != null && <span className="dl-status-text">{status}</span>}
            </>
          ) : (
            status
          )}
        </div>
      )}
      {extraAction && (
        <button
          type="button"
          className="q-all"
          onClick={(e) => {
            e?.stopPropagation?.();
            extraAction.onClick();
          }}
          disabled={extraAction.disabled}
          title={extraAction.title}
        >
          {extraAction.label}
        </button>
      )}
    </div>
  );
}
