// THE WHEN MENU — ONE FOR THE NEW TASK CARD AND THE CHAT COMPOSER (Akshil,
// 2026-11-29: the card's When dropdown moved into the composer row, and every
// Claude chat composer wears the same one in place of the calendar button).
//
// What lives here is the menu itself — Now / In an hour / Tonight / Tomorrow,
// then "Pick a time…" (the date grid and the 15-minute list) and "Repeat…"
// (the repeat tick, its choices, Fresh task each run) — plus the words the pill
// says. The PILL is each host's own: the card draws its PropPill chassis, the
// composer a `.c-pill` like Model and Mode beside it. Two triggers, one menu,
// so the two cannot drift apart.
//
// CONTROLLED. The host keeps the value (`WhenValue`) and the open pane; the
// menu owns only what lives and dies with it (which of the date / time drops
// is open, the time field's draft text). Every write goes through `onChange` as
// a patch, so the card can keep its separate fields and the composer one
// object.
//
// Opened to `apps/claude` by scripts/check-boundaries.mjs (SHELL_OPEN_TO_APPS):
// it imports only platform, `./Dropdown` and `./schedule-lib`.
import { useEffect, useRef, useState } from "react";
import type { RecurrenceRule } from "@platform/lib/api";
import type { TaskDraftForm } from "@platform/lib/drafts";
import { Dropdown, popStyle } from "./Dropdown";
import { describeRepeats, describeRule, repeatChoicesFor } from "./schedule-lib";

export const ICON_CHECK = (
  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor"
       strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <polyline points="20 6 9 17 4 12" />
  </svg>
);

// A quiet checkbox: a real <input> (focusable, space-toggled, announced as a
// checkbox) wrapped in the <label> that names it, with the box itself drawn in
// CSS so it resolves in both themes. Used twice — Repeat, and the flag behind
// it.
export function CheckField({
  checked,
  onChange,
  label,
  className,
  describedBy,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  className?: string;
  // A hint printed under the box that says what ticking it MEANS. Attached to
  // the real input, not merely placed near it, so a screen reader reads the
  // consequence with the control rather than as a stray line below it (the
  // discipline pastHintId already follows).
  describedBy?: string;
}) {
  return (
    <label className={"new-task-check" + (className ? " " + className : "")}>
      <input
        type="checkbox"
        className="new-task-check-input"
        checked={checked}
        aria-describedby={describedBy}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="new-task-check-box" aria-hidden="true">{ICON_CHECK}</span>
      <span className="new-task-check-text">{label}</span>
    </label>
  );
}

export const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

// ---- Google-style date + time dropdowns ----------------------------------
// The native datetime-local control is one opaque box; Google splits it into
// a date field that drops a month grid and a time field that drops a 15-min
// list (Akshil, 2026-08-15, "have custom dropdown like gmail does"). Both are
// dumb views over the modal's single `when` string.

export function MiniCalendar({
  selected,
  onPick,
  minDate,
}: {
  selected: Date;
  onPick: (d: Date) => void;
  // A hard floor, and the ONLY one left: the recurrence section's end date,
  // which cannot precede the anchor it ends. The when-row's grid no longer
  // floors at today — scheduling into the past is now a legitimate way to say
  // "run this as soon as you can" (design §9), so the `minToday` this
  // component used to take is gone with the refusal it enforced.
  minDate?: Date;
}) {
  // The month being LOOKED AT, which is not the month selected — paging
  // through months must not move the selection.
  const [view, setView] = useState(
    () => new Date(selected.getFullYear(), selected.getMonth(), 1),
  );
  const today = new Date();
  const firstDow = view.getDay();
  const daysInMonth = new Date(view.getFullYear(), view.getMonth() + 1, 0).getDate();
  const cells: (number | null)[] = [
    ...Array.from({ length: firstDow }, () => null),
    ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
  ];
  const same = (d: Date, y: number, m: number, day: number) =>
    d.getFullYear() === y && d.getMonth() === m && d.getDate() === day;

  // The earliest day this grid will hand back, as a midnight stamp; -Infinity
  // when nothing constrains it.
  const floor = minDate
    ? new Date(minDate.getFullYear(), minDate.getMonth(), minDate.getDate()).getTime()
    : -Infinity;

  return (
    <div className="schedule-mini-cal">
      <div className="schedule-mini-cal-head">
        <span className="schedule-mini-cal-title">
          {MONTHS[view.getMonth()]} {view.getFullYear()}
        </span>
        <button type="button" className="schedule-mini-cal-nav" tabIndex={-1}
                aria-label="Previous month"
                onClick={() => setView(new Date(view.getFullYear(), view.getMonth() - 1, 1))}>
          ‹
        </button>
        <button type="button" className="schedule-mini-cal-nav" tabIndex={-1}
                aria-label="Next month"
                onClick={() => setView(new Date(view.getFullYear(), view.getMonth() + 1, 1))}>
          ›
        </button>
      </div>
      <div className="schedule-mini-cal-grid">
        {["S", "M", "T", "W", "T", "F", "S"].map((d, i) => (
          <span key={i} className="schedule-mini-cal-dow">{d}</span>
        ))}
        {cells.map((day, i) => {
          if (day === null) return <span key={`b${i}`} />;
          const d = new Date(view.getFullYear(), view.getMonth(), day);
          return (
            <button
              key={day}
              type="button"
              // The grid is one control reached from its chip, not 31 tab
              // stops in the middle of the form.
              tabIndex={-1}
              disabled={d.getTime() < floor}
              className={
                "schedule-mini-cal-day" +
                (same(selected, view.getFullYear(), view.getMonth(), day) ? " is-selected" : "") +
                (same(today, view.getFullYear(), view.getMonth(), day) ? " is-today" : "")
              }
              onClick={() => onPick(d)}
            >
              {day}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// "8:30pm" — Google's compact clock wording, used by the field and its list.
export function fmtTime(h: number, m: number): string {
  const ap = h < 12 ? "am" : "pm";
  const hh = h % 12 === 0 ? 12 : h % 12;
  return `${hh}:${String(m).padStart(2, "0")}${ap}`;
}

// Parse what a person types into a time field: "8", "8:30", "8:30pm", "20:15".
// null = not a time; the field then falls back to what it had.
export function parseTime(text: string): { h: number; m: number } | null {
  const m = text.trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const mins = Number(m[2] ?? 0);
  if (mins > 59) return null;
  if (m[3] === "pm" && h < 12) h += 12;
  if (m[3] === "am" && h === 12) h = 0;
  if (m[3] && Number(m[1]) > 12) return null;
  return h > 23 ? null : { h, m: mins };
}

export function TimeList({
  selected,
  onPick,
}: {
  selected: { h: number; m: number };
  onPick: (h: number, m: number) => void;
}) {
  // The NEAREST slot carries the highlight — a typed 10:19pm is not on the
  // 15-minute grid, and matching exactly left the list unmarked and parked
  // at midnight (QA 2026-08-15). Scrolled by container arithmetic, not
  // scrollIntoView: the latter also scrolls the modal behind the dropdown.
  const ref = useRef<HTMLDivElement>(null);
  const nearest = Math.min(95, Math.round((selected.h * 60 + selected.m) / 15));
  useEffect(() => {
    const list = ref.current;
    const hit = list?.querySelector<HTMLElement>(".is-selected");
    if (list && hit) {
      list.scrollTop = hit.offsetTop - list.clientHeight / 2 + hit.offsetHeight / 2;
    }
  }, []);
  const slots = Array.from({ length: 96 }, (_, i) => ({
    h: Math.floor(i / 4),
    m: (i % 4) * 15,
  }));
  return (
    // A listbox, said out loud: 96 slots that announced themselves as plain
    // buttons left a screen reader no way to know one of them was the current
    // time, and Tab walked all 96 (audit 2026-08-16).
    <div className="schedule-time-list" ref={ref} role="listbox" aria-label="Time">
      {slots.map(({ h, m }, i) => (
        <button
          key={`${h}:${m}`}
          type="button"
          role="option"
          tabIndex={-1}
          aria-selected={i === nearest}
          className={"schedule-time-slot" + (i === nearest ? " is-selected" : "")}
          onClick={() => onPick(h, m)}
        >
          {fmtTime(h, m)}
        </button>
      ))}
    </div>
  );
}

// A Date as the value a <input type="datetime-local"> wants: local wall-clock,
// minute precision, no zone suffix. `toISOString` is exactly wrong here (UTC).
//
// Exported for draft-run.ts, which builds this form's payload for a draft
// nobody has opened (the Board's drag-a-draft-into-In-Progress gesture). `when`
// on the wire is this field's format, so the two have to spell "now"
// identically or the draft's run lands in a different minute than the card's.
export function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// What the Repeat checkbox does to the repeat state. Unticking CLEARS: the key
// goes back to "none" AND the custom rule is dropped, so nothing stays armed
// behind a dropdown that is no longer on screen — a hidden rule would still be
// submitted by `rule` below. Ticking an unset form lands on the commonest
// answer rather than on a blank menu; ticking a form that already carries a
// rule (an Edit) leaves it exactly where it was.
export const DEFAULT_REPEAT_KEY = "daily";

export function applyRepeatToggle(
  on: boolean,
  current: { repeat: string; customRule: RecurrenceRule | null },
): { repeat: string; customRule: RecurrenceRule | null } {
  if (!on) return { repeat: "none", customRule: null };
  if (current.repeat === "none") return { repeat: DEFAULT_REPEAT_KEY, customRule: current.customRule };
  return current;
}

// Midnight-safe start of the minute `d` falls in, as epoch ms. Field arithmetic
// rather than `- (seconds * 1000)`, for the reason schedule-lib's day helpers give:
// a constructed local date cannot be knocked into the wrong hour by a DST edge.
export const startOfMinute = (d: Date) =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes())
    .getTime();

// ---- The WHEN pill ---------------------------------------------------------
// The pill says what the card will DO, in the shortest words that are still
// true: "Now" until somebody picks a time, then "Today · 9:00pm" /
// "Tomorrow · 9:00am" / "Oct 24 · 9:00am", or — once Repeat is on — the pattern
// instead of the day, "Daily · 2:00am". Pure, so the reading is asserted in one
// place rather than inferred from the render.
//
// A day that is neither today nor tomorrow is named by its date, past or
// future alike (a past pick is legitimate, see pastNoteFor); a date outside the
// current year carries its year, since "Jan 5" alone is ambiguous from a
// distance.
export function whenPillLabel(
  when: Date | null,
  repeat: string | null,
  now: Date,
): string {
  if (!when || Number.isNaN(when.getTime())) return "Now";
  const clock = fmtTime(when.getHours(), when.getMinutes());
  if (repeat) return `${repeat} · ${clock}`;
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((day(when) - day(now)) / 86_400_000);
  if (diff === 0) return `Today · ${clock}`;
  if (diff === 1) return `Tomorrow · ${clock}`;
  const date = `${MONTHS[when.getMonth()].slice(0, 3)} ${when.getDate()}`;
  return when.getFullYear() === now.getFullYear()
    ? `${date} · ${clock}`
    : `${date}, ${when.getFullYear()} · ${clock}`;
}

/** The repeat's name as the pill says it: the Repeats menu's own label, with the
 *  two long ones shortened ("Weekly on Monday" → "Weekly"; the pill has no room
 *  for the weekday it would then repeat in the time). */
export function repeatPillName(key: string, label: string): string {
  if (key === "weekday") return "Weekdays";
  if (key === "weekly") return "Weekly";
  if (key === "monthly") return "Monthly";
  return label;
}

/** THE WHEN MENU'S QUICK ANSWERS, as the moment each one means — from `now`,
 *  never a clock read of its own. "tonight" is today at 21:00 whether or not
 *  that has passed (the menu hides the row once it has). */
export function presetWhen(kind: "hour" | "tonight" | "tomorrow", now: Date): Date {
  if (kind === "hour") return new Date(startOfMinute(now) + 3_600_000);
  if (kind === "tonight") {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 21, 0);
  }
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9, 0);
}
// ---- The value both hosts keep ----------------------------------------------

/** Everything the When menu edits. `when` is a datetime-local string (the
 *  card's own field format, `toLocalInput`); `timePicked` false is "Now"
 *  whatever `when` holds — see NewJobModal `timePicked`. */
export interface WhenValue {
  when: string;
  timePicked: boolean;
  repeatOn: boolean;
  /** A key into `repeatChoicesFor`, "custom", "cron" (a legacy template), or
   *  "none". */
  repeat: string;
  customRule: RecurrenceRule | null;
  newTaskEachRun: boolean;
}

/** The default: run now, no repeat. */
export function nowWhen(now: Date = new Date()): WhenValue {
  return {
    when: toLocalInput(now),
    timePicked: false,
    repeatOn: false,
    repeat: "none",
    customRule: null,
    newTaskEachRun: false,
  };
}

/** Does Send mean "schedule" rather than "run now"? A repeat always does. */
export function whenScheduled(v: WhenValue): boolean {
  return v.timePicked || v.repeatOn;
}

/**
 * A stored task draft's time, as the menu's value — or null when the draft
 * says nothing about when (the composer then stays on Now). Read the way the
 * card reads its own draft back: `when` is only stored once somebody picked a
 * time, `repeat` only while Repeat is ticked, and a Custom repeat is only an
 * answer with its rule. A legacy `cron` key carries no line here, so it reads
 * as no repeat.
 */
export function whenOfForm(
  form: Pick<TaskDraftForm, "when" | "repeat" | "custom_rule" | "new_task_each_run"> | null | undefined,
): WhenValue | null {
  if (!form) return null;
  const key = form.repeat ?? "";
  const repeatOn = !!key && key !== "none" && key !== "cron"
    && (key !== "custom" || !!form.custom_rule);
  if (!form.when && !repeatOn) return null;
  return {
    when: form.when || toLocalInput(new Date()),
    timePicked: true,
    repeatOn,
    repeat: repeatOn ? key : "none",
    customRule: repeatOn && key === "custom" ? form.custom_rule ?? null : null,
    newTaskEachRun: repeatOn && !!form.new_task_each_run,
  };
}

const pickedOf = (v: WhenValue): Date | null => {
  const d = new Date(v.when);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** The Repeats menu's own label for the current choice. */
export function whenRepeatLabel(v: WhenValue, legacyCron: string, now: Date = new Date()): string {
  const anchor = pickedOf(v) ?? now;
  if (v.repeat === "custom" && v.customRule) return describeRule(v.customRule, anchor);
  if (v.repeat === "cron") return describeRepeats(legacyCron);
  return repeatChoicesFor(anchor).find((c) => c.key === v.repeat)?.label ?? "Does not repeat";
}

/** What the pill says: "Now", or `whenPillLabel`'s reading of the pick. */
export function whenLabel(v: WhenValue, legacyCron: string, now: Date): string {
  return whenPillLabel(
    v.timePicked ? pickedOf(v) : null,
    v.repeatOn ? repeatPillName(v.repeat, whenRepeatLabel(v, legacyCron, now)) : null,
    now,
  );
}

/** The structured rule the value means; null for a one-off (and for "cron",
 *  whose legacy line is submitted verbatim instead). The tick is the outer
 *  gate: an unticked Repeat submits no rule, whatever the key last said. */
export function whenRule(v: WhenValue, now: Date = new Date()): RecurrenceRule | null {
  if (!v.repeatOn) return null;
  if (v.repeat === "custom") return v.customRule;
  if (v.repeat === "cron" || v.repeat === "none") return null;
  return repeatChoicesFor(pickedOf(v) ?? now).find((c) => c.key === v.repeat)?.rule ?? null;
}

export type WhenPane = "presets" | "custom";

export interface WhenMenuProps {
  value: WhenValue;
  /** Every write, as a patch of the fields it changes. */
  onChange(patch: Partial<WhenValue>): void;
  /** A quick answer was picked (Now, a preset): the host closes its popover. */
  onDone(): void;
  pane: WhenPane;
  onPane(pane: WhenPane): void;
  /** An Edit's legacy cron line, kept under its own key. */
  legacyCron?: string;
  /** "Custom…" in Repeats opens the host's recurrence dialog. Absent: the row
   *  is not offered (a host with no dialog to open). */
  onCustomRepeat?(): void;
  /** The date and time fields' `aria-describedby` (the card's past-time note). */
  describedBy?: string;
  /** Fresh task each run's hint, printed by the host. */
  freshHintId?: string;
}

export function WhenMenu({
  value, onChange, onDone, pane, onPane, legacyCron = "", onCustomRepeat,
  describedBy, freshHintId,
}: WhenMenuProps) {
  const picked = pickedOf(value);
  // The two drops of the custom pane, and the time field's draft text
  // (editable like Google's: type "8:30pm" or pick from the list; an
  // unparseable draft falls back to what the field had).
  const [dateOpen, setDateOpen] = useState(false);
  const [timeOpen, setTimeOpen] = useState(false);
  const dateBtnRef = useRef<HTMLButtonElement>(null);
  const timeRef = useRef<HTMLInputElement>(null);
  const [timeText, setTimeText] = useState(() =>
    fmtTime(picked?.getHours() ?? 0, picked?.getMinutes() ?? 0),
  );
  const now = new Date();
  // "Tonight at 9:00pm" is a promise about the future; once 21:00 has gone the
  // row would mean a past time, so it is not offered.
  const tonightLeft = presetWhen("tonight", now) > now;
  const choices = repeatChoicesFor(picked ?? now);
  const repeatLabel = whenRepeatLabel(value, legacyCron, now);
  const dateLabel = picked
    ? `${DAYS[picked.getDay()]}, ${MONTHS[picked.getMonth()]} ${picked.getDate()}` +
      (picked.getFullYear() === now.getFullYear() ? "" : `, ${picked.getFullYear()}`)
    : "Pick a date";

  // The Repeat tick. Unticking CLEARS (applyRepeatToggle): the key goes back
  // to "none", the custom rule and the per-run flag go with it, so nothing
  // stays armed behind a choice that is no longer on screen. Ticking is an
  // opinion about when — the anchor is now a pattern's starting point — so it
  // marks the time picked; unticking does not take the opinion back.
  const toggleRepeat = (on: boolean) => {
    const next = applyRepeatToggle(on, { repeat: value.repeat, customRule: value.customRule });
    onChange({
      repeat: next.repeat,
      customRule: next.customRule,
      repeatOn: on,
      ...(on ? { timePicked: true } : { newTaskEachRun: false }),
    });
  };
  // Both setters mark the time as PICKED, and so does the Repeat tick: between
  // them they are every way a person can state an opinion about when. Marked
  // even when the new value equals the old one — reopening the grid and
  // clicking today is still an answer to the question.
  const setDatePart = (d: Date) => {
    const t = picked ?? new Date();
    onChange({
      when: toLocalInput(new Date(d.getFullYear(), d.getMonth(), d.getDate(), t.getHours(), t.getMinutes())),
      timePicked: true,
    });
  };
  const setTimePart = (h: number, m: number) => {
    const d = picked ?? new Date();
    onChange({
      when: toLocalInput(new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m)),
      timePicked: true,
    });
    setTimeText(fmtTime(h, m));
  };
  const commitTimeText = () => {
    const parsed = parseTime(timeText);
    if (parsed) setTimePart(parsed.h, parsed.m);
    else if (picked) setTimeText(fmtTime(picked.getHours(), picked.getMinutes()));
  };
  // A preset writes the same two things the date grid and the time list do
  // between them, in one patch — two patches would each read the stale `picked`
  // and the second would undo the first.
  const pickPreset = (kind: "hour" | "tonight" | "tomorrow") => {
    const d = presetWhen(kind, new Date());
    onChange({ when: toLocalInput(d), timePicked: true });
    setTimeText(fmtTime(d.getHours(), d.getMinutes()));
    onDone();
  };
  // NOW: back to the default — run immediately. `timePicked` false is how the
  // submit says so (`immediate`, see buildSchedulePayload); the rule goes with
  // it, since a repeat with no time of its own has nothing to repeat from.
  const runNow = () => {
    onChange({
      when: toLocalInput(new Date()),
      timePicked: false,
      ...(value.repeatOn
        ? { repeat: "none", customRule: null, repeatOn: false, newTaskEachRun: false }
        : {}),
    });
    onDone();
  };
  // `Repeat…` opens the custom pane with the tick already on.
  const repeatPane = () => {
    if (!value.repeatOn) toggleRepeat(true);
    onPane("custom");
  };
  const backToPresets = () => {
    setDateOpen(false);
    setTimeOpen(false);
    onPane("presets");
  };

  if (pane === "presets") {
    return (
      <>
        <div className="nt-pop-h">Run</div>
        <div className="nt-menu" role="menu" aria-label="Run">
          {/* NOW is the default, ticked — the pill reads the same until
              somebody states an opinion about when (`timePicked`). No green
              dot (Akshil, 2026-11-07): the pill is a bare word like its
              neighbours. Picking it clears that opinion. */}
          <button type="button" role="menuitemradio" aria-checked={!value.timePicked}
                  onClick={runNow}>
            Now
            {!value.timePicked && ICON_CHECK}
          </button>
          <button type="button" role="menuitem" onClick={() => pickPreset("hour")}>
            In an hour
          </button>
          {tonightLeft && (
            <button type="button" role="menuitem" onClick={() => pickPreset("tonight")}>
              Tonight at 9:00pm
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => pickPreset("tomorrow")}>
            Tomorrow at 9:00am
          </button>
          <div className="nt-menu-sep" role="separator" />
          <button type="button" role="menuitem" onClick={() => onPane("custom")}>
            Pick a time…
          </button>
          <button type="button" role="menuitem" onClick={repeatPane}>
            Repeat…
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="nt-menu">
        <button type="button" onClick={backToPresets}>‹ Back</button>
      </div>
      <div className="nt-when-custom">
        {/* Google's when-row, its controls included: a date field that drops
            a month grid and a time field that drops a 15-minute list (Akshil,
            2026-08-15). Both write into the single `when` string. */}
        <div className="schedule-when">
          <div
            className="schedule-pop-wrap"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDateOpen(false);
            }}
            // Escape dismisses the GRID, not the popover around it.
            onKeyDown={(e) => {
              if (e.key === "Escape" && dateOpen) {
                e.stopPropagation();
                setDateOpen(false);
              }
            }}
          >
            <button ref={dateBtnRef} type="button"
                    className="schedule-when-field"
                    aria-describedby={describedBy}
                    aria-expanded={dateOpen}
                    onClick={() => { setDateOpen((o) => !o); setTimeOpen(false); }}>
              {dateLabel}
            </button>
            {dateOpen && (
              <div className="schedule-pop" style={popStyle(dateBtnRef.current, 300)}
                   onMouseDown={(e) => e.preventDefault()}>
                {/* No floor: a past day is a one-off saying "run this as soon
                    as you can" (design §9), and for a rule it says "start this
                    pattern, and run the one I missed" (SCH-13b). */}
                <MiniCalendar
                  selected={picked ?? new Date()}
                  onPick={(d) => { setDatePart(d); setDateOpen(false); }}
                />
              </div>
            )}
          </div>
          <div
            className="schedule-pop-wrap"
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setTimeOpen(false);
            }}
          >
            <input
              ref={timeRef}
              type="text"
              className="schedule-when-field schedule-when-time"
              aria-describedby={describedBy}
              aria-expanded={timeOpen}
              aria-label="Time"
              value={timeText}
              onFocus={(e) => { setTimeOpen(true); setDateOpen(false); e.target.select(); }}
              onChange={(e) => setTimeText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") { commitTimeText(); setTimeOpen(false); }
                if (e.key === "Escape" && timeOpen) { e.stopPropagation(); setTimeOpen(false); }
              }}
              onBlur={commitTimeText}
            />
            {timeOpen && (
              <div className="schedule-pop schedule-pop--time"
                   style={popStyle(timeRef.current, 208)}
                   onMouseDown={(e) => e.preventDefault()}>
                <TimeList
                  selected={{ h: picked?.getHours() ?? 9, m: picked?.getMinutes() ?? 0 }}
                  onPick={(h, m) => { setTimePart(h, m); setTimeOpen(false); }}
                />
              </div>
            )}
          </div>
        </div>
        {/* Repeat is a tick on the when-row, not a dropdown that is always
            open (design §6): most tasks run once. Unticking clears the rule
            outright — see toggleRepeat. */}
        <CheckField
          className="new-task-check--repeat"
          label="Repeat"
          checked={value.repeatOn}
          onChange={toggleRepeat}
        />
        {value.repeatOn && (
          <div className="schedule-form-line schedule-form-line--sub">
            <Dropdown
              ariaLabel="Repeats"
              className="schedule-repeat"
              value={repeatLabel}
              options={[
                // "Does not repeat" is gone from the menu: the tick above IS
                // that answer, and a dropdown that can contradict the checkbox
                // it hangs from is two controls for one question. "Custom…"
                // only where the host has the dialog it opens.
                ...choices
                  .filter((c) => c.key !== "none" && (c.key !== "custom" || !!onCustomRepeat))
                  .map((c) =>
                    c.key === "custom" && value.repeat === "custom" && value.customRule
                      ? { key: "custom", label: describeRule(value.customRule, picked ?? new Date()) }
                      : { key: c.key, label: c.label },
                  ),
                // Legacy cron templates keep their line under a key of their
                // own — the form no longer writes cron, but editing one must
                // not silently rewrite the rule.
                ...(legacyCron ? [{ key: "cron", label: describeRepeats(legacyCron) }] : []),
              ]}
              onPick={(v) => {
                // The dialog answers what "Custom…" means; the host commits
                // the choice once its Done says so.
                if (v === "custom") onCustomRepeat?.();
                else onChange({ repeat: v });
              }}
            />
            {/* A task IS a Claude session, so a repeating task sends every run
                into its own thread by construction. This is the opt-OUT: tick
                it and each occurrence mints a fresh task (design §6). "Fresh",
                not "New" (Akshil, 2026-08-18): the card's own button says New
                task. */}
            <CheckField
              label="Fresh task each run"
              checked={value.newTaskEachRun}
              onChange={(on) => onChange({ newTaskEachRun: on })}
              describedBy={freshHintId}
            />
          </div>
        )}
      </div>
    </>
  );
}
