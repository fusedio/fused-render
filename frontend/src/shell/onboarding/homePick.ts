// THE HOME STEP'S RULES — which layouts each track offers, which row starts
// selected, what Continue writes, and what answering the question does to an
// untouched Home. The pure half is tested (homePick.test.ts); the bottom of
// the file is the one queue every onboarding read and write of the Home
// layout goes through.
//
// Presets stay frontend-only (shell/home/layout.ts PRESETS); the server only
// stores the document Home itself writes (GET/PUT /api/home/layout).
import { getHomeLayout, putHomeLayout, type HomeLayoutResult } from "@platform/lib/api";
import {
  defaultLayout,
  matchPreset,
  normalizeLayout,
  presetLayout,
  sortByPosition,
  type HomeLayout,
  type PresetId,
} from "@shell/home/layout";

import type { Track } from "./progress";

/** Three layouts per track, quiet to full (owner, 2026-12-02). The step names
 *  the tier; Home's Customize bar keeps each preset's own name. */
export const TRACK_HOMES: Record<Track, readonly { tier: "Quiet" | "Balanced" | "Full"; preset: PresetId }[]> = {
  local: [
    { tier: "Quiet", preset: "focus" },
    { tier: "Balanced", preset: "builder" },
    { tier: "Full", preset: "studio" },
  ],
  workbench: [
    { tier: "Quiet", preset: "canvasfocus" },
    { tier: "Balanced", preset: "canvasmid" },
    { tier: "Full", preset: "canvas" },
  ],
};

/** A row of the step: a preset, or "Keep my current Home" (writes nothing). */
export type HomePick = PresetId | "keep";

/** The saved Home as the step reads it: `exists: false` is the untouched
 *  default (nothing stored; Home draws `defaultLayout()`, Builder). */
export interface SavedHome {
  exists: boolean;
  layout: HomeLayout;
}

export function readSaved(r: HomeLayoutResult): SavedHome {
  return r.exists ? { exists: true, layout: normalizeLayout(r.layout) } : { exists: false, layout: defaultLayout() };
}

export function balancedFor(track: Track): PresetId {
  return TRACK_HOMES[track][1].preset;
}

/** Never stored, or stored as Builder: nobody has chosen a Home yet. */
export function isUntouchedDefault(saved: SavedHome): boolean {
  return !saved.exists || matchPreset(saved.layout) === "builder";
}

/** The row selected on arrival: the saved Home's when it is one of this
 *  track's three; Balanced while Home is the untouched default; else (a Home
 *  customized into none of them) "Keep my current Home". Unknown (the read
 *  failed): Balanced. */
export function preselectHome(track: Track, saved: SavedHome | null): HomePick {
  if (!saved) return balancedFor(track);
  const match = matchPreset(saved.layout);
  if (match && TRACK_HOMES[track].some((h) => h.preset === match)) return match;
  return isUntouchedDefault(saved) ? balancedFor(track) : "keep";
}

/** What Continue writes for `pick`: null for Keep, for the layout Home
 *  already has, and, when the saved Home could not be read, for the row that
 *  was preselected (only a row the user moved to is their word). */
export function homeToWrite(track: Track, pick: HomePick, saved: SavedHome | null): HomeLayout | null {
  if (pick === "keep") return null;
  if (saved ? matchPreset(saved.layout) === pick : pick === preselectHome(track, null)) return null;
  return presetLayout(pick);
}

/** Ids of a Home the question wrote (presetLayout `idPrefix`), so a Home the
 *  user has not touched since can be told from one they picked. */
const ANSWER_IDS = "onboarding";

function answerLayout(): HomeLayout {
  return presetLayout(balancedFor("workbench"), { idPrefix: ANSWER_IDS });
}

/** Every field of every tile, in reading order: equal only for a layout
 *  nobody has edited since it was written. */
function sameLayout(a: HomeLayout, b: HomeLayout): boolean {
  const key = (l: HomeLayout) =>
    JSON.stringify(
      sortByPosition(l.widgets).map((w) => [w.id, w.source, w.size, w.format, w.x, w.y, w.cols, w.rows, w.sort, w.show, w.folderId, w.appPath]),
    );
  return key(a) === key(b);
}

/** What ANSWERING THE QUESTION writes to Home (owner, 2026-12-02), so a
 *  Workbench user who skips the Home step still lands on canvases. Yes: an
 *  untouched default becomes Workbench Balanced. No after a Yes: a Home
 *  still exactly what that Yes wrote goes back to the default. Anything the
 *  user chose or edited is never touched. `prev` is the track the question
 *  was last answered with (null: never). */
export function homeForAnswer(track: Track, prev: Track | null, saved: SavedHome): HomeLayout | null {
  if (track === "workbench") return isUntouchedDefault(saved) ? answerLayout() : null;
  if (prev === "workbench" && saved.exists && sameLayout(saved.layout, answerLayout())) return defaultLayout();
  return null;
}

// ---------------------------------------------------------------------------
// The queue
// ---------------------------------------------------------------------------

// One chain for every read and write here, so the question's write (which
// runs once its track write settles) and the step's own can never land out
// of order, and a read always sees the writes before it. A failed link does
// not stop the next.
let chain: Promise<unknown> = Promise.resolve();
let cached: SavedHome | null = null;

function enqueue<T>(run: () => Promise<T>): Promise<T> {
  const p = chain.then(run);
  chain = p.catch(() => undefined);
  return p;
}

function write(layout: HomeLayout): Promise<void> {
  return putHomeLayout(layout).then(() => {
    cached = { exists: true, layout: normalizeLayout(layout) };
  });
}

/** The last saved Home this page read or wrote, for a step that should not
 *  wait on a read it has already made. */
export function cachedHome(): SavedHome | null {
  return cached;
}

export function readHome(): Promise<SavedHome> {
  return enqueue(() => getHomeLayout().then((r) => (cached = readSaved(r))));
}

export function writeHome(layout: HomeLayout): Promise<void> {
  return enqueue(() => write(layout));
}

/** `homeForAnswer`, read and written as one link of the queue. */
export function settleHomeForAnswer(track: Track, prev: Track | null): Promise<void> {
  return enqueue(() =>
    getHomeLayout().then((r) => {
      const saved = (cached = readSaved(r));
      const next = homeForAnswer(track, prev, saved);
      return next ? write(next) : undefined;
    }),
  );
}
