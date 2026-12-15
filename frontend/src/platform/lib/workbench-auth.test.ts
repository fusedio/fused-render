// An announcement reaches every subscriber but the ones the announcer owns.
import { expect, test } from "bun:test";
import { announceWorkbenchAuth, onWorkbenchAuth } from "@platform/lib/workbench-auth";

test("an announce naming an owner skips that owner's subscribers and runs the rest", () => {
  const page = {};
  let own = 0;
  let other = 0;
  let anon = 0;
  const offs = [
    onWorkbenchAuth(() => (own += 1), page),
    onWorkbenchAuth(() => (other += 1), {}),
    onWorkbenchAuth(() => (anon += 1)),
  ];
  announceWorkbenchAuth(page);
  expect([own, other, anon]).toEqual([0, 1, 1]);
  announceWorkbenchAuth();
  expect([own, other, anon]).toEqual([1, 2, 2]);
  for (const off of offs) off();
});
