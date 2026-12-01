import { expect, test } from "bun:test";
import {
  fitFlags,
  HOME_TITLE_STEPS,
  pickHomeTitleStep,
  pickRowFit,
  readRow,
  rowNeed,
  type RowFit,
  type Seat,
} from "./fit";

const pill = (width: number): Seat => ({
  width,
  marginLeft: 0,
  marginRight: 0,
});
const spacer: Seat = { width: 0, marginLeft: 0, marginRight: 0, spacer: true };
const box = { paddingLeft: 0, paddingRight: 0, columnGap: 6 };

test("rowNeed charges the spacer a SEAT but no width (T:12240)", () => {
  // Three 40px pills + the spacer + send: five seats, four gaps.
  const seats = [pill(40), pill(40), pill(40), spacer, pill(32)];
  expect(rowNeed(box, seats)).toBe(40 * 3 + 32 + 6 * 4);
});

test("rowNeed skips a display:none child entirely — no width and no gap", () => {
  const hidden: Seat = {
    width: 0,
    marginLeft: 0,
    marginRight: 0,
    hidden: true,
  };
  expect(rowNeed(box, [pill(40), hidden, pill(40)])).toBe(80 + 6);
  expect(rowNeed(box, [pill(40), pill(40)])).toBe(80 + 6);
});

test("rowNeed counts padding and margins, sub-pixel", () => {
  const seats = [{ width: 40.5, marginLeft: 1.25, marginRight: 0.25 }];
  expect(
    rowNeed({ paddingLeft: 2.5, paddingRight: 1.5, columnGap: 6 }, seats),
  ).toBeCloseTo(46, 5);
});

test("rowNeed charges no gap for a single seat", () => {
  expect(rowNeed(box, [pill(40)])).toBe(40);
});

test("the ladder is full -> compact -> tight -> slim -> lean -> bare -> noagent -> noeffort and stops at the first fit", () => {
  const needs: Record<RowFit, number> = {
    full: 420,
    compact: 400,
    tight: 370,
    slim: 330,
    lean: 315,
    bare: 300,
    noagent: 280,
    noeffort: 260,
  };
  const asked: RowFit[] = [];
  const probe = (fit: RowFit) => {
    asked.push(fit);
    return needs[fit];
  };
  expect(pickRowFit(440, probe)).toBe("full");
  expect(asked).toEqual(["full"]);

  asked.length = 0;
  expect(pickRowFit(410, probe)).toBe("compact");
  expect(asked).toEqual(["full", "compact"]);

  asked.length = 0;
  expect(pickRowFit(380, probe)).toBe("tight");
  expect(asked).toEqual(["full", "compact", "tight"]);

  asked.length = 0;
  // ONE LINE BEFORE TWO: seats are dropped (the ring and the screenshot group,
  // then the calendar) before anything wraps.
  expect(pickRowFit(340, probe)).toBe("slim");
  expect(asked).toEqual(["full", "compact", "tight", "slim"]);

  asked.length = 0;
  // The mic goes before the calendar and the paperclip do.
  expect(pickRowFit(320, probe)).toBe("lean");
  expect(asked).toEqual(["full", "compact", "tight", "slim", "lean"]);

  asked.length = 0;
  expect(pickRowFit(300, probe)).toBe("bare");
  expect(asked).toEqual(["full", "compact", "tight", "slim", "lean", "bare"]);

  asked.length = 0;
  // The agent pill goes before the Effort pill does.
  expect(pickRowFit(285, probe)).toBe("noagent");
  expect(asked).toEqual(["full", "compact", "tight", "slim", "lean", "bare", "noagent"]);

  asked.length = 0;
  // Below even that the row keeps ONE line: the last rung is the verdict, is
  // not re-measured, and the pills clip (stylesheet).
  expect(pickRowFit(200, probe)).toBe("noeffort");
  expect(asked).toEqual(["full", "compact", "tight", "slim", "lean", "bare", "noagent"]);
});

test("a need exactly equal to the box fits — the browser wraps only past it", () => {
  expect(pickRowFit(400, () => 400)).toBe("full");
  expect(pickRowFit(399, () => 400)).not.toBe("full");
});

test("fitFlags is cumulative: noeffort is a noagent bare lean slim tight compact row", () => {
  const off = { compact: false, tight: false, slim: false, lean: false, bare: false, noagent: false, noeffort: false };
  expect(fitFlags("full")).toEqual(off);
  expect(fitFlags("compact")).toEqual({ ...off, compact: true });
  expect(fitFlags("tight")).toEqual({ ...off, compact: true, tight: true });
  expect(fitFlags("slim")).toEqual({ ...off, compact: true, tight: true, slim: true });
  expect(fitFlags("lean")).toEqual({ ...off, compact: true, tight: true, slim: true, lean: true });
  expect(fitFlags("bare")).toEqual({
    ...off,
    compact: true,
    tight: true,
    slim: true,
    lean: true,
    bare: true,
  });
  expect(fitFlags("noagent")).toEqual({
    ...off,
    compact: true,
    tight: true,
    slim: true,
    lean: true,
    bare: true,
    noagent: true,
  });
  expect(fitFlags("noeffort")).toEqual({
    compact: true,
    tight: true,
    slim: true,
    lean: true,
    bare: true,
    noagent: true,
    noeffort: true,
  });
});

test("the home title picks the largest step the name fits on (T:12430)", () => {
  const base = 26;
  // A short name fits at full size.
  expect(pickHomeTitleStep(200, base, 400)).toBe("");
  // 400px of text in a 340px column: 26 -> 21 (400*21/26 = 323).
  expect(pickHomeTitleStep(400, base, 340)).toBe("c-t-mid");
  // Narrower still: only the 17px step prices in.
  expect(pickHomeTitleStep(400, base, 270)).toBe("c-t-min");
  // Nothing fits on one line: the smallest step, wrapping.
  expect(pickHomeTitleStep(1200, base, 200)).toBe("c-t-min");
  expect(HOME_TITLE_STEPS.map(([px]) => px)).toEqual([26, 21, 17]);
});

test("a zoomed title prices each step at the same zoom", () => {
  // At 150 % chat text the base step computes to 39px and the text measured at
  // it is 1.5x as wide; the 21px step renders at 31.5px, so it must be priced
  // there and not at 21px (300*39/26 = 450 base, 450*21/26 = 363).
  expect(pickHomeTitleStep(450, 39, 460)).toBe("");
  expect(pickHomeTitleStep(450, 39, 400)).toBe("c-t-mid");
  expect(pickHomeTitleStep(450, 39, 300)).toBe("c-t-min");
});

test("a zero base font falls back to the first step's size", () => {
  expect(pickHomeTitleStep(26, 0, 26)).toBe("");
});

// ---- readRow: which children hold a seat (T:7570-7576) --------------------

/** A row and its children, as `readRow` reads them: `getComputedStyle` and
 *  `getBoundingClientRect`. Small enough to build by hand, and the alternative
 *  is no coverage of `readRow` at all — this suite has no DOM. */
function fakeRow(
  kids: Array<{ display?: string; width: number; ml?: number; mr?: number; cls?: string }>,
  rowBox: { columnGap?: number; paddingLeft?: number; paddingRight?: number } = {},
) {
  const styles = new Map<unknown, Record<string, string>>();
  const row = {
    children: kids.map((k) => {
      const el = {
        getBoundingClientRect: () => ({ width: k.width }),
        classList: { contains: (c: string) => c === k.cls },
      };
      styles.set(el, {
        display: k.display ?? "flex",
        marginLeft: String(k.ml ?? 0) + "px",
        marginRight: String(k.mr ?? 0) + "px",
      });
      return el;
    }),
  };
  styles.set(row, {
    columnGap: String(rowBox.columnGap ?? 6) + "px",
    paddingLeft: String(rowBox.paddingLeft ?? 0) + "px",
    paddingRight: String(rowBox.paddingRight ?? 0) + "px",
  });

  const G = globalThis as Record<string, unknown>;
  const real = G.getComputedStyle;
  G.getComputedStyle = (el: unknown) => styles.get(el) ?? {};
  try {
    return readRow(row as unknown as HTMLElement);
  } finally {
    if (real === undefined) delete G.getComputedStyle;
    else G.getComputedStyle = real;
  }
}

test("a LAID-OUT zero-width child holds no seat, so it pays no gap (T:7570-7576)", () => {
  // T's own test is `if (!c.offsetWidth) continue; // a hidden child holds no
  // seat`. Native skipped only `display: none`, so a zero-width child that WAS
  // laid out still cost a gap and the fold verdict came out a sub-pixel
  // different right at the boundary.
  const { box: b, seats } = fakeRow([{ width: 40 }, { width: 0 }, { width: 40 }]);
  expect(seats[1]!.hidden).toBe(true);
  expect(seats[1]!.width).toBe(0);
  // Two seats, ONE gap — not three seats and two gaps.
  expect(rowNeed(b, seats)).toBe(80 + 6);
});

test("`display: none` is still its own test, not inferred from the width", () => {
  // It is the honest read of "not laid out" (T:12246), and a `none` child can
  // report a non-zero rect in some engines — so the two together cover both
  // ways a child can be nothing.
  const { box: b, seats } = fakeRow([
    { width: 40 },
    { width: 33, display: "none" },
    { width: 40 },
  ]);
  expect(seats[1]!.hidden).toBe(true);
  expect(seats[1]!.width).toBe(0);
  expect(rowNeed(b, seats)).toBe(80 + 6);
});

test("a real child keeps its fractional width and its margins", () => {
  // The fractional `getBoundingClientRect().width` stays — it is the more
  // correct read, and `fit.ts` documents why.
  const { seats } = fakeRow([{ width: 40.5, ml: 2, mr: 3 }]);
  expect(seats[0]!.width).toBe(40.5);
  expect(seats[0]!.marginLeft).toBe(2);
  expect(seats[0]!.marginRight).toBe(3);
  expect(seats[0]!.hidden).toBeUndefined();
});

test("the spacer is still recognised by its class", () => {
  const { seats } = fakeRow([{ width: 0, cls: "c-spacer" }]);
  // Zero-width AND a spacer: `hidden` wins, which is the same answer either
  // way — a spacer charges a seat but no width, and a hidden child charges
  // neither. The row it is in has other seats to space.
  expect(seats[0]!.hidden).toBe(true);
});

