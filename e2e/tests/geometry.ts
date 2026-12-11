// Layout assertions: where elements sit relative to each other, for bugs a
// visibility check cannot see (a button pushed out of its card, a row that
// wrapped, a list drawn over a card). Boxes come from `locator.boundingBox()`,
// which reports elements inside the tab iframes in the top viewport's CSS
// pixels, so shell and page elements compare directly.
//
// Every check judges only a settled layout (two reads of every box, a poll
// apart, agreeing within half a pixel), again on each settled read until one
// passes or the timeout ends: a layout right only mid-transition never
// passes, and one that paused before catching up gets another look. A
// failure prints the boxes.

type Box = { x: number; y: number; width: number; height: number };
/** Any locator: `screen.getByRole(…)`, `browser.frameLocator(…).locator(…)`. */
type Boxed = { boundingBox(): Promise<Box | null> };
type Options = { tolerance?: number; timeout?: number };

const TOL = 1; // subpixel layout rounds boxes by up to a pixel
const SAME = 0.5; // two reads this close are the same layout
const POLL = 100; // ms between reads: long enough that a running transition moves
const show = (b: Box) => `{x:${b.x.toFixed(1)} y:${b.y.toFixed(1)} w:${b.width.toFixed(1)} h:${b.height.toFixed(1)}}`;

/** The test line that called the check (stack: Error, caller, the check, the test). */
function caller(): string {
  const frame = new Error().stack?.split('\n')[3] ?? '';
  return (/([^\s(]+:\d+:\d+)\)?$/.exec(frame)?.[1] ?? frame).replace(`${process.cwd()}/`, '');
}

/**
 * Every box, or null while one lays out none (display:none). A locator with no
 * match throws once the read's timeout ends, and one with several at once.
 */
async function read(els: (Boxed | Box)[]): Promise<Box[] | null> {
  const boxes = await Promise.all(els.map((el) => ('boundingBox' in el ? el.boundingBox() : el)));
  return boxes.every((b): b is Box => b !== null) ? boxes : null;
}

const same = (a: Box[], b: Box[]) =>
  a.every((p, i) => {
    const q = b[i]!;
    return [p.x - q.x, p.y - q.y, p.width - q.width, p.height - q.height].every((d) => Math.abs(d) <= SAME);
  });

/** Judges every pair of reads that agree until one passes; at the timeout, reports the last failure. */
async function settled(at: string, els: (Boxed | Box)[], judge: (boxes: Box[]) => string | null, timeout = 5_000): Promise<void> {
  const deadline = Date.now() + timeout;
  let last = await read(els);
  let problem: string | null = null;
  for (;;) {
    await new Promise((r) => setTimeout(r, POLL));
    const next = await read(els);
    if (last && next && same(last, next)) {
      problem = judge(next);
      if (!problem) return;
    }
    if (Date.now() > deadline) {
      if (problem) throw new Error(`layout check at ${at}: ${problem}`);
      const why = next ? `still moving:\n${last ? last.map(show).join('\n') : '(display:none)'}\nthen\n${next.map(show).join('\n')}` : 'an element is display:none';
      throw new Error(`layout check at ${at}: the layout did not settle in ${timeout}ms, ${why}`);
    }
    last = next;
  }
}

/** `inner`'s box lies fully inside `outer`'s. */
export function expectInside(inner: Boxed, outer: Boxed | Box, { tolerance = TOL, timeout }: Options = {}) {
  return settled(caller(), [inner, outer], ([a, b]) => {
    const inside =
      a!.x >= b!.x - tolerance &&
      a!.y >= b!.y - tolerance &&
      a!.x + a!.width <= b!.x + b!.width + tolerance &&
      a!.y + a!.height <= b!.y + b!.height + tolerance;
    return inside ? null : `expected ${show(a!)} to lie inside ${show(b!)}`;
  }, timeout);
}

/** The two boxes share no area (touching edges is fine). */
export function expectNoOverlap(a: Boxed, b: Boxed, { tolerance = TOL, timeout }: Options = {}) {
  return settled(caller(), [a, b], ([p, q]) => {
    const w = Math.min(p!.x + p!.width, q!.x + q!.width) - Math.max(p!.x, q!.x);
    const h = Math.min(p!.y + p!.height, q!.y + q!.height) - Math.max(p!.y, q!.y);
    return w > tolerance && h > tolerance ? `expected ${show(p!)} and ${show(q!)} not to overlap (${w.toFixed(1)}x${h.toFixed(1)} shared)` : null;
  }, timeout);
}

const LINES = {
  top: (b: Box) => b.y,
  bottom: (b: Box) => b.y + b.height,
  center: (b: Box) => b.y + b.height / 2,
  left: (b: Box) => b.x,
  right: (b: Box) => b.x + b.width,
};

/**
 * All elements share one line: a top, bottom or centre (`'top'` also means
 * "one row, nothing wrapped"), or a left or right edge.
 */
export function expectAligned(line: keyof typeof LINES, els: Boxed[], { tolerance = TOL, timeout }: Options = {}) {
  return settled(caller(), els, (boxes) => {
    const at = boxes.map(LINES[line]);
    if (Math.max(...at) - Math.min(...at) <= tolerance) return null;
    return `expected one ${line} line (±${tolerance}px), got ${at.map((v) => v.toFixed(1)).join(', ')}:\n${boxes.map(show).join('\n')}`;
  }, timeout);
}
