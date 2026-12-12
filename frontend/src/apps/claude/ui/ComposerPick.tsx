// The composer's borderless session pickers (glyph, word, chevron → the New
// task card's menu) and the model / effort lists they offer. Shared by the app
// composer (apps/builder/HomeHero) and the canvas starter
// (apps/canvases/CanvasStarter).
import { useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@platform/shadcn/ui/popover";
import { effortsForModel, modelLabelsOf, modelTagOf, modelsOf } from "@platform/lib/agent-backends";
import { effortLabel, modelDescription } from "@platform/lib/model-vocab";
import type { ComposerPicks } from "./composer-defaults-resolve";

// The composer's session pickers — what the scaffolding turn runs with, and
// what the chat it lands in opens showing. The chosen agent's catalog row
// (docs/COPILOT_BACKEND.md D11) — the same lists the chat's pills read —
// handed straight to the CLI as --model / --effort.
//
// No "Auto" row of the composer's own: it always names a concrete pair. On
// Claude the pair it shows is the ONE global default
// (platform/lib/claude-defaults) — so a pick here also moves it, like the
// settings page. Another agent's pair is its own catalog default; the global
// pair is Claude's and is neither read nor written for it.
//
// The labels are BARE — "Opus", "High" — not "High effort": each pill's glyph
// names its axis, so repeating it in the text is the same word twice. The
// menu says them the way the New task card does (Akshil, 2026-11-07): models
// lightest first with a word on what each is for, levels in the card's words.
export const modelChoices = (agent: string): PickChoice<ComposerPicks["model"]>[] =>
  modelsOf(agent).map((m) => {
    // OpenCode's `fused/…` rows say "local" (docs/OPENCODE_BACKEND.md D20).
    const desc = modelDescription(m) || modelTagOf(agent, m);
    return { value: m, label: modelLabelsOf(agent)[m] ?? m, ...(desc ? { desc } : {}) };
  });

// THE CHOSEN MODEL'S levels (per model where the catalog knows them per
// model — a Copilot model may take none, and then no effort pick is drawn).
export const effortChoices = (agent: string, model: string): PickChoice<ComposerPicks["effort"]>[] =>
  effortsForModel(agent, model).map((e) => ({ value: e as ComposerPicks["effort"], label: effortLabel(e) }));

// A glyph each, because the two pickers sit side by side with no border to tell
// them apart: the icon is what says which control you are looking at before the
// value is read — and it is what lets the labels stay bare words ("Auto",
// "high") instead of spelling their own axis out. Drawn in the composer's own weight (13px,
// 2px stroke) rather than borrowed from MenuIcons, which is tuned 1.5px for menu
// rows — a menu glyph beside these chips reads thin and unrelated.
export const PICK_GLYPHS = {
  // Model — the sparkle MenuIcons uses for "new", the app's existing mark for
  // the AI doing something on your behalf.
  model: (
    <path d="M11 3.5l1.6 4.4 4.4 1.6-4.4 1.6L11 15.5 9.4 11.1 5 9.5l4.4-1.6L11 3.5zM17.5 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2z" />
  ),
  // Effort — a gauge: a needle on a dial is the one figure that reads as "how
  // hard is this being pushed" without a word beside it.
  effort: (
    <>
      <path d="M4.5 17a8 8 0 1 1 15 0" />
      <path d="M12 15l3.5-4" />
    </>
  ),
  // Agent — a plain bot head (a rounded box, an antenna, two eyes): the one
  // figure that says "who does the work" without naming either agent, so it
  // is neither Claude's mark nor a Copilot glyph beside a list that holds
  // both.
  agent: (
    <>
      <rect x="4" y="8" width="16" height="11" rx="3" />
      <path d="M12 4v4M9 13.5h.01M15 13.5h.01" />
    </>
  ),
};

export interface PickChoice<T extends string> {
  value: T;
  label: string;
  /** A word or two printed small beside the label in the open menu. */
  desc?: string;
}

const PICK_CHECK = (
  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor"
       strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <polyline points="20 6 9 17 4 12" />
  </svg>
);

// One borderless picker: glyph, word, chevron — and on press the SAME MENU the
// New task card's pills open (Akshil, 2026-11-07: one look for every model and
// thinking list): the list's name as a heading, one row per choice, a model's
// word on what it is for, a tick on the current one. A button rather than the
// native select it used to be, because the OS popup can print neither the
// heading nor a description.
export function ComposerPick<T extends string>({
  glyph,
  label,
  value,
  choices,
  disabled,
  onPick,
}: {
  glyph: keyof typeof PICK_GLYPHS;
  label: string;
  value: T;
  choices: PickChoice<T>[];
  disabled: boolean;
  onPick: (next: T) => void;
}) {
  const [open, setOpen] = useState(false);
  const said = choices.find((c) => c.value === value)?.label ?? value;
  return (
    <Popover open={open && !disabled} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={"home-composer-pick" + (open ? " is-open" : "")}
            aria-label={`${label}: ${said}`}
            aria-haspopup="menu"
            disabled={disabled}
          />
        }
      >
        <span className="home-composer-pick-glyph" aria-hidden="true">
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            {PICK_GLYPHS[glyph]}
          </svg>
        </span>
        <span className="home-composer-pick-val">{said}</span>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        className="home-pick-pop w-auto min-w-[180px] gap-0 p-1"
      >
        <div className="home-pick-head">{label}</div>
        <div role="menu" aria-label={label}>
          {choices.map((c) => (
            <button
              key={c.value}
              type="button"
              role="menuitemradio"
              aria-checked={c.value === value}
              className="home-pick-opt"
              onClick={() => {
                setOpen(false);
                onPick(c.value);
              }}
            >
              <span>{c.label}</span>
              {c.desc ? <span className="home-pick-desc">{c.desc}</span> : null}
              {c.value === value ? PICK_CHECK : null}
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
