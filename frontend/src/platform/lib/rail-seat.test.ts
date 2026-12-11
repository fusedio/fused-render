// The seat the task rail's column is drawn in while it rides the left bar
// (platform/lib/rail-seat): the left bar hands its element over, the
// workspace hears of it.
import { afterEach, expect, test } from "bun:test";
import { RAIL_SEAT_ATTR, railSeat, railSeatCount, setRailSeat } from "./rail-seat";

afterEach(() => setRailSeat(null));

const el = (name: string) => ({ name }) as unknown as HTMLElement;

test("no seat until the left bar draws one; the element it hands over is the seat", () => {
  expect(railSeat()).toBeNull();
  const a = el("a");
  setRailSeat(a);
  expect(railSeat()).toBe(a);
  setRailSeat(null);
  expect(railSeat()).toBeNull();
});

test("the attribute that marks the seat's element", () => {
  expect(RAIL_SEAT_ATTR).toBe("data-rail-seat");
});

test("another seat element is another seat; the same one put back is not", () => {
  const a = el("a");
  const b = el("b");
  const from = railSeatCount();
  setRailSeat(a);
  expect(railSeatCount()).toBe(from + 1);
  // Taken away and put back (a ref called again with the same element).
  setRailSeat(null);
  setRailSeat(a);
  expect(railSeatCount()).toBe(from + 1);
  setRailSeat(b);
  expect(railSeatCount()).toBe(from + 2);
});
