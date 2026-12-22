import { beforeEach, expect, test } from "bun:test";
import { PILL_RUN_TTL_MS, resetPillRunForTests, stagePillFollowUp, takePillFollowUp } from "./pill-run";

beforeEach(() => resetPillRunForTests());

test("a staged pill prompt goes to its own session once (D1767)", () => {
  stagePillFollowUp("s1", "Find the Q3 numbers", 1000);
  expect(takePillFollowUp("s2", 1001)).toBeNull();
  expect(takePillFollowUp(null, 1001)).toBeNull();
  expect(takePillFollowUp("s1", 1002)).toBe("Find the Q3 numbers");
  expect(takePillFollowUp("s1", 1003)).toBeNull();
});

test("a staged prompt its chat never took goes stale", () => {
  stagePillFollowUp("s1", "x", 1000);
  expect(takePillFollowUp("s1", 1000 + PILL_RUN_TTL_MS + 1)).toBeNull();
});
