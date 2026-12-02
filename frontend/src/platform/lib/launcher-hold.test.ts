// The launcher hold's requests go one at a time, in order (SPEC §57): a re-assert in flight when the hold is let
// go must not land after the give-back.
import { expect, test } from "bun:test";
import { holdLauncherShortcuts } from "./launcher-hold";

function harness() {
  const sent: boolean[] = [];
  const pending: (() => void)[] = [];
  const post = (on: boolean) => {
    sent.push(on);
    return new Promise<void>((r) => pending.push(r));
  };
  let tick: () => void = () => undefined;
  let stopped = false;
  const every = (fn: () => void) => {
    tick = fn;
    return () => {
      stopped = true;
    };
  };
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { sent, pending, post, every, tick: () => tick(), stopped: () => stopped, settle };
}

test("a re-assert waits for the request before it; the give-back waits for the last one sent", async () => {
  const h = harness();
  const release = holdLauncherShortcuts("w1", { post: h.post, every: h.every });
  expect(h.sent).toEqual([true]);
  h.tick(); // the first suspend still unanswered: queued behind it
  await h.settle();
  expect(h.sent).toEqual([true]);
  h.pending[0]();
  await h.settle();
  expect(h.sent).toEqual([true, true]); // the re-assert, now in flight
  release();
  expect(h.stopped()).toBe(true);
  await h.settle();
  expect(h.sent).toEqual([true, true]); // the give-back waits for it
  h.pending[1]();
  await h.settle();
  expect(h.sent).toEqual([true, true, false]);
  release(); // once only
  await h.settle();
  expect(h.sent).toEqual([true, true, false]);
});

test("a re-assert queued but not yet sent when the hold goes is never sent", async () => {
  const h = harness();
  const release = holdLauncherShortcuts("w1", { post: h.post, every: h.every });
  h.tick();
  release();
  h.pending[0]();
  await h.settle();
  expect(h.sent).toEqual([true, false]);
});
