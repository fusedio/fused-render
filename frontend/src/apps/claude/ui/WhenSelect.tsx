// THE WHEN PILL IN THE CHAT COMPOSER (Akshil, 2026-11-29: "Now ⌄" right after
// Mode, in place of the calendar button, in every Claude chat composer).
//
// The MENU is the New task card's own (shell/WhenMenu): Now, the presets, Pick a
// time…, Repeat… — one component, so the two cannot drift. The PILL is this
// row's: a `.c-pill` word with a chevron like Model, Effort and Mode beside it,
// and the same shadcn popover over it (portal, outside press, Escape), plus the
// window blur/resize dismissal every composer popover takes.
//
// "Now" is the default and Send runs as it always did. A picked time (or a
// repeat) turns Send into Schedule — the composer owns that (`ComposerCard`);
// this file only edits the value.
//
// TWO LABELS, ONE SEAT, for the fit ladder: the full reading ("Tomorrow ·
// 9:00am") and a short one ("Tomorrow"), swapped by the row's own `.is-compact`
// class rather than by React state, so the ladder's measuring pass — which
// stamps a candidate's classes and reads the row in the same tick — prices the
// label each rung will actually show (styles/composer.css `.c-when-sel`).
import { useCallback, useEffect, useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@platform/shadcn/ui/popover";
import { WhenMenu, whenLabel, type WhenPane, type WhenValue } from "@shell/WhenMenu";
import { useDismissOnWindow } from "./useDismissOnWindow";

/** The pill's short reading, for a row short of room: the day ("Tomorrow",
 *  "Oct 24") or the pattern ("Daily"), and the clock alone for today. */
export function whenShortLabel(full: string): string {
  const at = full.indexOf(" · ");
  if (at < 0) return full;
  const head = full.slice(0, at);
  return head === "Today" ? full.slice(at + 3) : head;
}

export interface WhenSelectProps {
  value: WhenValue;
  onChange(patch: Partial<WhenValue>): void;
  disabled?: boolean;
  /** Why it is off — rides the title and the spoken name, the way the calendar
   *  button's refusal did (a disabled control is out of tab order, so the name
   *  is all a keyboard reader hears). */
  disabledReason?: string;
}

export function WhenSelect({ value, onChange, disabled, disabledReason }: WhenSelectProps) {
  const [open, setOpen] = useState(false);
  // Always reopens on the quick answers, as the card's does.
  const [pane, setPane] = useState<WhenPane>("presets");
  const close = useCallback(() => setOpen(false), []);
  useDismissOnWindow(open, close);
  // A refusal landing with the menu up takes it down (the calendar's rule).
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);
  const full = whenLabel(value, "", new Date());
  const why = disabled && disabledReason ? disabledReason : "";
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setPane("presets");
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            className={"c-pill c-when-sel" + (value.timePicked || value.repeatOn ? " is-set" : "")}
            aria-label={"When: " + full + (why ? " — " + why : "")}
            title={why || "When to run"}
            disabled={disabled}
          >
            <span className="c-when-full">{full}</span>
            <span className="c-when-short" aria-hidden="true">{whenShortLabel(full)}</span>
          </button>
        }
      />
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        aria-label="When"
        // THE PRESETS HUG THEIR ROWS like Model / Effort / Mode's menus
        // (Akshil, 2026-11-29: "similar to other dropdowns"); only the custom
        // and repeat panes take the card's 250px, which their date and time
        // fields are laid out for.
        {...(pane === "presets" ? {} : { style: { width: 250 } })}
        className="c-overlay c-selpop c-whenpop w-auto min-w-0 flex-col gap-0 rounded-[10px] bg-[var(--c-panel)] p-1 text-[var(--c-fg)] shadow-none ring-0"
      >
        <WhenMenu
          value={value}
          onChange={onChange}
          onDone={close}
          pane={pane}
          onPane={setPane}
        />
      </PopoverContent>
    </Popover>
  );
}
