// What the Inference engines tab SAYS, separated from what it draws (D302).
//
// The tab is the Engines tab of /ai-models (shell/AiModelsEngines.tsx); it was
// a Preferences tab when this module was written, and the move is exactly what
// this split made cheap — the page that draws these sentences changed and not
// one of them did. What the move added is `switchOutcome` at the bottom: a
// switch used to be two navigations from anything it affected, and is now a tab
// click from all of it, so the page has to know when a switch changed
// something. Still a plain function over the payload, still driven by
// `engines.test.ts`.
//
// The rendering is four lines of JSX; the sentences are where this feature can
// actually be wrong, and they are wrong in ways a screenshot does not reveal —
// a preference reported as in force when it is not, an option greyed out with
// no reason in it, a capability with no engine that reads as a bug rather
// than as an unsupported machine. So the wording lives here, as plain
// functions over the server's payload, and `engines.test.ts` drives them.
//
// Nothing here invents copy about a MACHINE. Availability reasons ("needs
// Apple Silicon (this is linux/x86_64)") come from the registry and are
// passed through untouched: the page cannot know them, and a second copy
// would drift from the one the AI Models page shows.
import type { CapabilityEngine, EngineChoice, ModelEngine, Prefs } from "@platform/lib/api";
import { capitalise } from "@apps/ai_models/lib/aiModelGroups";

// The capability vocabulary is the Hub's own tags, which are exact and not
// especially readable. Keyed off the server's list rather than replacing it —
// an unknown capability renders as itself, so a capability added server-side
// appears here (ugly but present) instead of vanishing from the page.
//
// Two deliberate exceptions to "standard capability name everywhere":
// `embeddings` (fix round 3, item 11 amendment: the user asked to keep
// "Search & similarity" for it specifically) and `text-classification`
// (the Hub tag undersells what the Laya runner does — see its row). Every
// OTHER entry uses the registered task's own standard name.
const CAPABILITY_LABELS: Record<string, string> = {
  "text-generation": "Text generation",
  "text-to-image": "Image generation",
  "automatic-speech-recognition": "Speech to text",
  "text-to-speech": "Text to speech",
  "embeddings": "Search & similarity",
  "text-to-video": "Video generation",
  // Laya (`laya-mlx`, `laya-onnx`): the Hub tag is
  // `text-classification`, but the model
  // answers typed questions (choice / score / noul) rather than sorting text
  // into one fixed label set, so the standard name would undersell it.
  "text-classification": "Decisions",
  // `vision-torch` (SPEC AI-33): captions, answers and finds things in images.
  "image-to-text": "Vision",
};

export function capabilityLabel(capability: string): string {
  return CAPABILITY_LABELS[capability] ?? capability;
}

/** The line under the control: what is serving this capability right now, or
 *  null when the control's own trigger already says it.
 *
 *  Reports the EFFECTIVE runner, never the selected one — the same discipline
 *  the Call log section follows with `effective_enabled`. The control shows the
 *  choice you made; this line reports reality, and they are allowed to differ.
 *
 *  Null exactly when they CANNOT differ in any way worth a second line: the
 *  stored selection names a concrete engine (not "auto"), it is honoured
 *  (`ignoredReason === null`), and it equals `effective`. `EngineSelect`'s
 *  trigger shows only the current choice's own label in that case — "llama.cpp
 *  (Vulkan)" — and a line reading "Using llama.cpp (Vulkan)." underneath it is
 *  the same word run twice. "Automatic" is the one selection that never
 *  qualifies: the trigger's label does not name a runner, so the line under it
 *  is the only place that does.
 */
export function servingLine(row: CapabilityEngine, auto: string): string | null {
  if (!row.effective) return "Not available on this machine.";
  if (row.selected !== auto && row.ignoredReason === null && row.selected === row.effective) {
    return null;
  }
  // The SHORT name. This line sits directly under the picker, whose options
  // carry "(Apple Silicon)" because that is where the reader is choosing
  // between backends; saying it again one line below is the repetition the
  // qualifier-free name exists to remove. A HARDWARE qualifier is the exception
  // and comes through here — the CPU/CUDA/ROCm torch rows carry "(CUDA)" in the
  // short name too, because it is the engine's identity rather than a fact about
  // this machine, and three rows reading "Using Diffusers." would be one row.
  // The backend decides that; nothing here strips or adds a qualifier.
  // `ignoredWarning` below is the opposite case and stays long — it quotes an
  // option back.
  return `Using ${row.effectiveShortLabel ?? row.effectiveLabel ?? row.effective}.`;
}

/** Why the stored choice is not in force, or null when it is.
 *
 *  Null for "auto", which is honoured by definition — a page that warned on
 *  every fresh machine would teach the user to ignore the warning.
 */
export function ignoredWarning(row: CapabilityEngine, auto: string): string | null {
  if (!row.ignoredReason) return null;
  // A model row whose capability preference was overruled ships its reason with
  // `selected: "auto"` (D1456): there is no chosen engine to name, so the
  // reason is a plain informational note.
  if (row.selected === auto) return `${row.ignoredReason}.`;
  const chosen = row.choices.find((c) => c.code === row.selected);
  // A STRANDED selection (`strandedSelection` fires) has no `chosen` option to
  // find, so `name` falls back to `row.strandedLabel` — the registry's own
  // name for the stored code, computed server-side because only the registry
  // can tell a withdrawn code (no label to give — null) from one that is
  // merely registered for a different capability (a real label). It is null
  // for the withdrawn case too, which is when the raw code IS the honest
  // answer: a withdrawn engine has no label at all.
  const name = chosen?.label ?? row.strandedLabel ?? row.selected;
  // One sentence, and it survives the trim because it is the ONLY signal that
  // a stored preference was dropped: the select still shows the user's choice,
  // so without this the page states something untrue. The reason is the
  // registry's own and is passed through; what went is the second sentence
  // about the choice being kept for another machine, which is reassurance
  // rather than information — the choice being still selected says it.
  //
  // The registry's own reason for a stranded code routinely NAMES the same
  // engine this line is about to name again — a withdrawn code's reason
  // ("onnx-embed is not a runner this build knows") names the CODE, and a
  // wrong-capability one ("MLX Whisper does not do text-generation") names
  // the SHORT LABEL, which is exactly what `strandedLabel` is (see its own
  // comment on `CapabilityEngine`) so this comparison finds it either way.
  // Prefixing "<name> is not used here —" in front of a reason that already
  // says the name repeats it; when it does, the sentence folds into one
  // "Ignored — …" instead of stating the name twice.
  if (row.ignoredReason.includes(name)) {
    return `Ignored — ${row.ignoredReason}.`;
  }
  return `${name} is not used here — ${row.ignoredReason}.`;
}

/** The stored engine code when NO option in the list matches it — else null.
 *
 *  A `<select value={x}>` whose options contain no `x` does not fall back to
 *  the first option: the DOM ignores the assignment, `selectedIndex` becomes -1,
 *  and the control renders EMPTY. So a stored preference naming an engine this
 *  build no longer registers turns the picker blank — the user sees a control
 *  with nothing in it, on a page whose whole job is saying which engine is in
 *  force. `ignoredWarning` already prints the reason underneath, which makes the
 *  blank control worse rather than better: a sentence explaining a choice, above
 *  a control showing no choice.
 *
 *  **TWO different stored values land here, and the caller's copy has to be true
 *  of both.** `describe_engines` builds `choices` filtered by
 *  `runner.capability == capability`, so a stored code goes missing from the list
 *  for either of two reasons `resolve()` tells apart in prose but this function
 *  cannot see:
 *
 *    - the code is not registered at all — a preference written by a newer build,
 *      or naming an engine since withdrawn (D416 removed the three
 *      `transformers-text*` codes, which were offered in this very picker and
 *      stored by people who chose them);
 *    - the code IS registered and serves a DIFFERENT capability — a hand-edited
 *      or stale prefs.json, e.g. `{"text-generation": "mlx-whisper"}`.
 *      `prefs._valid_engine_choice` refuses that on write but says nothing about
 *      a file already on disk, which is the same reachability argument that
 *      justifies handling the withdrawn case at all.
 *
 *  So this returns "the stored code matches no option", and NOT "the engine is
 *  gone" — the caller must not claim a withdrawal it cannot establish. Telling
 *  the two apart needs `registry.by_code`, which lives on the server and is not
 *  on this payload; the DISTINCTION is already carried by `ignoredReason`, which
 *  `ignoredWarning` prints verbatim underneath ("… is not a runner this build
 *  knows" against "MLX Whisper does not do text-generation"). That split is
 *  deliberate: the specific reason is the registry's sentence to write, and this
 *  module does not paraphrase those.
 *
 *  Either way `prefs.json` is a file that travels — synced, copied, restored
 *  from a backup — so an upgrade is not the only way one arrives, and the server
 *  deliberately does NOT rewrite `selected` to match reality (a preference
 *  silently corrected on read is one the user can neither see nor undo, see
 *  `describe_engines`). That is the right call, and it is exactly what leaves
 *  this case for the page to render.
 *
 *  The caller renders the returned code as one extra DISABLED option, so the
 *  picker shows what is stored, cannot be re-picked, and reads consistently
 *  with the warning below it — labelled with `row.strandedLabel` when the
 *  registry has one to give (a wrong-capability code) and the bare code
 *  itself when it does not (a withdrawn one has no runner left to name).
 *  This function returns only the CODE — the value the control keys
 *  `EngineSelect`'s stranded option on — because that is the one fact it can
 *  establish from the payload alone; the display name is `strandedLabel`'s
 *  job precisely because telling "withdrawn" from "wrong capability" needs
 *  `registry.by_code`, which lives on the server.
 *
 *  Null for `auto` — the caller renders that option itself, unconditionally.
 */
export function strandedSelection(row: CapabilityEngine, auto: string): string | null {
  if (row.selected === auto) return null;
  if (row.choices.some((c) => c.code === row.selected)) return null;
  return row.selected;
}

/** Why one option cannot be picked — null when it can.
 *
 *  A disabled control with no explanation is the thing the greying-out rule
 *  exists to prevent, so an unavailable choice ALWAYS has a reason: the
 *  fallback covers a null from the server, which would otherwise produce a
 *  silently dead menu item.
 *
 *  Returning null for an available choice is what lets the caller append this
 *  unconditionally: the engine picker folds the reason into the option's own
 *  label, because a disabled `<option>` has nowhere else to say anything.
 *
 *  Deliberately says nothing about an AVAILABLE engine. It used to return the
 *  runner's `note` — what using that backend is like — appended to every
 *  option's label, which is a paragraph inside a dropdown. The note is now a
 *  note on the engine's own card, where it can be read without opening the
 *  menu.
 */
export function choiceReason(choice: EngineChoice): string | null {
  if (choice.available) return null;
  return choice.reason ?? "not available on this machine";
}

/** Whether picking `code` for `row` would change which backend actually runs.
 *
 *  The Engines tab uses it to decide whether to WARN before writing: a switch
 *  that changes the effective engine unloads that capability's resident model
 *  and rewrites the recommendations on the Local tab beside it, and neither
 *  should be a surprise. Choosing an unusable runner changes what is stored and
 *  nothing else, so it earns no warning.
 *
 *  **The question is always "does the EFFECTIVE runner move", never "does the
 *  stored value move".** Those come apart in both directions, and getting it
 *  wrong is not harmless in either: a missing warning hides an unload, and a
 *  spurious one claims a model was evicted and a list rewritten when the server
 *  did nothing at all — which teaches the user that the message means nothing.
 */
export function wouldChangeEngine(row: CapabilityEngine, code: string, auto: string): boolean {
  if (code === row.selected) return false;
  if (code === auto) {
    // Back to automatic. `effective` is what auto would resolve to whenever the
    // stored override is NOT in force, so an ignored override moves nothing —
    // and an HONOURED one moves nothing either when it happens to name the
    // runner auto would have picked anyway, which is the common case on the
    // machine the preference was set on (a Mac that chose mlx-whisper, the same
    // runner the registry order puts first). Comparing against the ordering's
    // own answer is the only way to tell those apart, so `auto` is the one
    // option whose consequence cannot be decided from `selected` alone.
    return row.ignoredReason === null && row.selected !== auto
      && !isFirstAvailable(row, row.selected);
  }
  const choice = row.choices.find((c) => c.code === code);
  if (!choice?.available) return false;
  return code !== row.effective;
}

/** What a completed engine PUT actually did — null when it did nothing anyone
 *  can see.
 *
 *  Two questions with two different answerers, and the page needs both. Whether
 *  a model was EVICTED is the server's answer (`unloaded`), because residency is
 *  in no other field of this payload and the usual case is that nothing was
 *  resident at all. Whether the effective engine MOVED is `wouldChangeEngine`
 *  over the row the PUT replaced, and it is the question that decides whether
 *  the switch is worth mentioning at all.
 *
 *  It returns one value because the caller has one decision to make twice over:
 *  which sentence to show, and whether the /ai-models listing the page is
 *  holding has gone stale. Both follow from the same outcome — every card's
 *  `engine` field is the registry's answer under the preference this PUT just
 *  replaced, so a switch that moved the effective engine rewrote every engine
 *  tag and every Load refusal on the Local tab, and an eviction falsified a
 *  Loaded badge. A null outcome changed neither, and must not cost a disk walk.
 *
 *  `row` is the PRE-write row: the comparison only means anything against the
 *  state the PUT replaced, and afterwards the server's answer is the new
 *  reality with nothing left to compare it against.
 */
export function switchOutcome(
  row: CapabilityEngine,
  code: string,
  auto: string,
  next: Prefs,
): "unloaded" | "switched" | null {
  if ((next.engines.unloaded?.length ?? 0) > 0) return "unloaded";
  return wouldChangeEngine(row, code, auto) ? "switched" : null;
}

/** "unloads in 4 min" (AI-13) — the resident-model countdown, or null when
 *  there is none to show.
 *
 *  `null` covers both a disabled window (`0`, from either the stored pref or
 *  an env override) and any other reason the server sends no number — the
 *  page has no reason to tell those apart, since neither is counting down.
 *  A no-narration card is safer here than a guess: the caller decides whether
 *  the resident-memory line it is appended to renders at all.
 *
 *  Rounds rather than truncates and never rounds down to zero: a stream that
 *  ends "in 0 min" reads as "already gone", which is not true while seconds
 *  remain on the clock — hence the separate "under a minute" phrasing below
 *  the first whole one.
 */
/** Parse the idle-window input field's raw text into a valid whole-minutes
 *  value (0..1440), or `null` when it isn't one yet.
 *
 *  Lifted out of `AiModelsEngines.tsx`'s commit handler specifically so this
 *  is testable: `Number("")` is `0` and `Number.isInteger(0)` is `true`, so
 *  the ordinary intermediate state of editing a number field — select-all,
 *  delete, click away — would otherwise parse as a valid `0` and silently
 *  PUT "never unload". An empty or whitespace-only string is "not a value
 *  yet", not zero, and reads the same as any other invalid input: the
 *  caller's job is to leave the stored value alone, never to guess.
 */
export function parseAiIdleMinutes(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 1440) return null;
  return parsed;
}

export function unloadCountdown(unloadsInSeconds: number | null): string | null {
  if (unloadsInSeconds === null) return null;
  if (unloadsInSeconds < 60) return "unloads in under a minute";
  return `unloads in ${Math.round(unloadsInSeconds / 60)} min`;
}

/** Is `code` what the registry's ordering would pick on its own?
 *
 *  The server's rows arrive in registry order and carry each runner's
 *  availability, so "what auto resolves to" is derivable here rather than
 *  needing a second field — first-match-wins over the same list the server
 *  filters, which is the rule `registry._first_available` implements.
 */
function isFirstAvailable(row: CapabilityEngine, code: string): boolean {
  return row.choices.find((c) => c.available)?.code === code;
}

/* NO ENGINE HUE ANY MORE (2026-08-25). `ENGINE_HUES`, `engineHue` and
   `engineHueStyle` lived here for one job: giving each engine FAMILY one of the
   eight categorical `--task-c*` hues, so the tag carrying a card's most
   load-bearing fact could be picked out by colour while SWEEPING a grid (D436).

   There is no such tag left to sweep. Which backend reads a model's weights is
   identity, not state, so it moved into the (i) panel on every card that had it
   — and inside a panel a reader has deliberately opened, about one model, a hue
   is decoration: nothing is being told apart from anything. The panel states the
   engine in the same grey as every other fact in it.

   Deleted rather than left unused: the assignments were the point ("the one lime
   hue is spent deliberately, on the rarest family"), and a table nobody reads is
   a decision nobody is making. The `--task-c*` palette itself is untouched and
   still belongs to the calendar. */

/** One selectable engine, flattened so a picker renders every kind alike. */
export interface EngineOption {
  code: string;
  label: string;
  description: string | null;
  disabled: boolean;
}

/** Automatic first, then the stranded stored code (disabled; it is the current
 *  value, not an alternative), then each registry choice. An unavailable choice
 *  is disabled and described by its reason, capitalised because the registry
 *  keeps it lowercase for mid-sentence use. */
export function engineOptions(
  auto: string,
  choices: EngineChoice[],
  stranded: string | null,
  strandedLabel: string | null,
): EngineOption[] {
  const options: EngineOption[] = [
    {
      code: auto,
      label: "Automatic",
      description: "Picks the best engine this machine can run.",
      disabled: false,
    },
  ];
  if (stranded !== null) {
    options.push({
      code: stranded,
      label: strandedLabel ?? stranded,
      description: "Not one of this capability's engines.",
      disabled: true,
    });
  }
  for (const choice of choices) {
    const reason = choiceReason(choice);
    const description = choice.available ? choice.note : reason && capitalise(reason);
    options.push({
      code: choice.code,
      label: choice.label,
      description,
      disabled: !choice.available,
    });
  }
  return options;
}

/** How many of `row`'s capability's models run on a different engine than the
 *  capability itself. `models` may hold other capabilities' rows. */
export function modelsOnOtherEngine(row: CapabilityEngine, models: ModelEngine[]): number {
  return models.filter((m) => m.capability === row.capability && m.effective !== row.effective)
    .length;
}
