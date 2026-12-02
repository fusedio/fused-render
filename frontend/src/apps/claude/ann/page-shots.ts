// A PICTURE KEPT PER PAGE, for the notes of a page that is not on screen when
// the message goes (SPEC §56 WS-56).
//
// A chat beside the tabs marks whichever page the shown tab holds, and one
// message may carry notes made on several. Only the shown page can be
// photographed at send time — a tab that is not shown is `display: none`, with
// no layout and no pixels — so each page's picture is taken WHILE its notes are
// being made, kept here, and lettered when the message goes.
//
// What is kept is the RAW bitmap plus each note's spot in it, never a lettered
// picture: a letter is a note's position in the whole list, and removing an
// earlier note moves it. The spots and the bitmap come from one instant
// (`take`), which is the same rule the send-time overview obeys.
//
// Plain TS, no DOM and no React: `useAnnotations` hands in the camera.
import type { CaptureResult, PaneBitmap } from "../shots/types";
import type { AnnSpot } from "./overview";
import { noteOnPage } from "./pages";
import type { Annotation } from "./types";

/** How long after the last change to a page's notes its picture is retaken.
 *  As good as at once: a note made just before a tab switch has no spot on the
 *  kept picture unless this fired first, and at 250 ms a reader who saved a
 *  note and went straight to another tab sent that page with no picture (a
 *  real run, 2026-12-02). Not zero, so the paint the note's own pin rides lands
 *  first; a run of quick edits is still one capture at a time (`running`). */
export const PAGE_SHOT_DELAY_MS = 40;

/** What the camera hands back: one bitmap and, from the same instant, where
 *  each of the page's notes is in it. */
export interface PageShotTaken {
  pane: PaneBitmap;
  via: CaptureResult["via"];
  /** The picture's own caveats (`shots/dom-capture.caveatsOf`), read while the
   *  page was there to ask. */
  caveats: string[];
  spots: Record<string, AnnSpot>;
  /** Which view of the page the bitmap is of (`shots/view-sig`), read at the
   *  same instant; null when the frame's document could not be read. */
  viewSig?: string | null;
}

export interface PageShot extends PageShotTaken {
  page: string;
  /** The letter each note's PIN wore when the picture was taken: the pins are
   *  on the screen, so a native still shows them, and a letter that has moved
   *  since is something the send has to say. */
  letters: Record<string, string>;
  at: number;
}

export interface PageShotsDeps {
  /** The key of the page on screen, or null when there is none to photograph. */
  page(): string | null;
  /** Every unsent note, all pages. */
  pending(): readonly Annotation[];
  /** Every note a picture is still owed to: the unsent ones, and the ones a
   *  send has taken but may yet hand back (a send that fails un-marks its
   *  notes, and a retry needs the picture they were sent with). Left out, the
   *  unsent ones alone. */
  held?(): readonly Annotation[];
  /** A count the host bumps on EVERY change of the page on screen: a capture
   *  during which it moved is not kept, even when the page is back by the
   *  end. Left out, only the page at the end is compared. */
  epoch?(): number;
  /** The letter a note's pin wears now. */
  letter(note: Annotation): string;
  /** Photograph the page on screen and place these notes in the picture. Null
   *  for every "cannot"; never throws for a reason the reader could act on. */
  take(notes: readonly Annotation[]): Promise<PageShotTaken | null>;
  /** A send's own capture is in flight: this one waits its turn. */
  busy?(): boolean;
  delayMs?: number;
  now?(): number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(id: unknown): void;
}

export interface PageShots {
  /** The notes changed: retake the shown page's picture soon, and let go of
   *  the picture of any page that has no unsent note left. */
  touch(): void;
  get(page: string): PageShot | null;
  /** A SEND IS USING THIS PAGE'S PICTURE (it encodes after an await): until
   *  `done`, a newer picture of the page, a prune or `dispose` only drops the
   *  reference — the bitmap is freed once the last lease is let go (review,
   *  PR #2616: a capture landing mid-encode zeroed the canvas being encoded). */
  lease(page: string): { shot: PageShot; done(): void } | null;
  /** Resolves once nothing is scheduled or running. */
  settled(): Promise<void>;
  dispose(): void;
}

/** Let a kept bitmap's memory go now rather than at the next collection. */
function release(shot: PageShot | undefined): void {
  const c = shot?.pane.canvas as { width?: number; height?: number } | undefined;
  if (!c) return;
  try {
    c.width = 0;
    c.height = 0;
  } catch {
    /* an ImageBitmap or a foreign canvas: the collector's */
  }
}

export function createPageShots(deps: PageShotsDeps): PageShots {
  const delay = deps.delayMs ?? PAGE_SHOT_DELAY_MS;
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  const shots = new Map<string, PageShot>();
  let timer: unknown = null;
  let running: Promise<void> | null = null;
  let again = false;
  let disposed = false;
  let idle: (() => void)[] = [];
  /** Sends using a picture, by picture; and pictures let go while leased. */
  const leases = new Map<PageShot, number>();
  const retired = new Set<PageShot>();
  /** Let a kept picture go: freed now, or when its last lease ends. */
  const drop = (shot: PageShot | undefined) => {
    if (!shot) return;
    if ((leases.get(shot) ?? 0) > 0) retired.add(shot);
    else release(shot);
  };

  const notesOf = (page: string) => deps.pending().filter((n) => noteOnPage(n, page, true));

  function prune(): void {
    const live = new Set<string>();
    for (const n of (deps.held ?? deps.pending)()) if (n.page !== undefined) live.add(n.page);
    for (const [page, shot] of shots) {
      if (live.has(page)) continue;
      drop(shot);
      shots.delete(page);
    }
  }

  function settle(): void {
    if (timer !== null || running) return;
    const waiting = idle;
    idle = [];
    for (const done of waiting) done();
  }

  function schedule(): void {
    if (disposed) return;
    if (timer !== null) clearTimer(timer);
    timer = setTimer(fire, delay);
  }

  function fire(): void {
    timer = null;
    if (disposed) return;
    // One capture at a time: a change that lands during one is taken by the
    // next, which starts when this one ends.
    if (running) {
      again = true;
      return;
    }
    if (deps.busy?.()) {
      schedule();
      return;
    }
    const page = deps.page();
    const epoch = deps.epoch?.() ?? 0;
    const notes = page === null ? [] : notesOf(page).filter((n) => n.page !== undefined);
    if (page === null || !notes.length) {
      settle();
      return;
    }
    const letters: Record<string, string> = {};
    for (const n of notes) letters[n.id] = deps.letter(n);
    running = deps
      .take(notes)
      .catch(() => null)
      .then((taken) => {
        running = null;
        if (disposed) {
          if (taken) release({ ...taken, page, letters, at: 0 });
          // Nothing is left to wait for: a `settled()` asked after the dispose
          // is answered now (review, PR #2616).
          settle();
          return;
        }
        // THE PICTURE IS OF `page` ONLY IF IT STAYED THE ONE ON SCREEN: a
        // capture that straddled a tab switch photographed something else —
        // also when the reader came back before it ended (A → B → A): the
        // native road's instant, or the DOM road's walk, may have been B's or
        // a hidden frame's (review, PR #2616).
        const still = deps.page() === page && (deps.epoch?.() ?? 0) === epoch;
        if (taken && still) {
          drop(shots.get(page));
          shots.set(page, { ...taken, page, letters, at: now() });
        } else if (taken) {
          release({ ...taken, page, letters, at: 0 });
        }
        prune();
        if (again) {
          again = false;
          schedule();
        }
        settle();
      });
  }

  return {
    touch() {
      if (disposed) return;
      prune();
      const page = deps.page();
      if (page !== null && notesOf(page).some((n) => n.page !== undefined)) schedule();
    },
    get: (page) => shots.get(page) ?? null,
    lease(page) {
      const shot = shots.get(page);
      if (!shot) return null;
      leases.set(shot, (leases.get(shot) ?? 0) + 1);
      let spent = false;
      return {
        shot,
        done() {
          if (spent) return;
          spent = true;
          const n = (leases.get(shot) ?? 1) - 1;
          if (n > 0) {
            leases.set(shot, n);
            return;
          }
          leases.delete(shot);
          if (retired.delete(shot)) release(shot);
        },
      };
    },
    settled() {
      if (timer === null && !running) return Promise.resolve();
      return new Promise<void>((res) => idle.push(res));
    },
    dispose() {
      disposed = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
      for (const shot of shots.values()) drop(shot);
      shots.clear();
      const waiting = idle;
      idle = [];
      for (const done of waiting) done();
    },
  };
}

/** The notes of a kept picture whose pin letter has moved since it was taken:
 *  the sentence the picture's `viewNote` carries, or "" when none did. A pin is
 *  on the screen, so a native still shows it wearing its OLD letter beside the
 *  badge burned in with the new one. */
export function staleLettersNote(shot: PageShot, notes: readonly Annotation[]): string {
  const moved = notes.some((n) => {
    const was = shot.letters[n.id];
    return was !== undefined && !!n.label && was !== n.label;
  });
  return moved
    ? "the small round pins visible in this picture wear an earlier lettering — read the red badges, which are the letters the notes use"
    : "";
}
