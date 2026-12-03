// The progress store's ORDERING rules (progress.ts): replies arrive in any
// order, so the newest PICK decides the track, not the latest reply; and
// track writes go out one at a time, each holding the queue for a bounded
// time. The wire is swapped for promises the test settles by hand.
import { afterEach, describe, expect, it } from "bun:test";
import type { OnboardingState, OnboardingTrack } from "@platform/lib/api";

import { chooseTrack, getProgress, refreshProgress, resetProgressForTest, setProgress } from "./progress";

const state = (track: OnboardingTrack | null): OnboardingState =>
  ({ completed_at: null, dismissed_at: null, opened_at: 1, track, stages: {}, version: 2 }) as unknown as OnboardingState;

/** A promise and its settle functions. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => resetProgressForTest());

describe("the newest pick wins", () => {
  it("a read sent before a pick, answered after it, does not put the old track back", async () => {
    const read = deferred<OnboardingState>();
    resetProgressForTest({
      read: () => read.promise,
      writeTrack: (track) => Promise.resolve(state(track)),
    });
    setProgress(state("local"));
    const reading = refreshProgress(); // leaves while the store says local
    await chooseTrack("workbench");
    expect(getProgress()?.track).toBe("workbench");
    read.resolve(state("local")); // the server's answer from BEFORE the pick
    await reading;
    expect(getProgress()?.track).toBe("workbench");
  });

  it("a read sent after the pick landed is believed (another window picked since)", async () => {
    resetProgressForTest({
      read: () => Promise.resolve(state("local")),
      writeTrack: (track) => Promise.resolve(state(track)),
    });
    setProgress(state("local"));
    await chooseTrack("workbench");
    await refreshProgress();
    expect(getProgress()?.track).toBe("local");
  });

  it("a reply with no token never replaces a track the store holds", () => {
    resetProgressForTest();
    setProgress(state("workbench"));
    setProgress(state("local"));
    expect(getProgress()?.track).toBe("workbench");
  });
});

describe("track writes, one at a time", () => {
  it("two quick picks go out in order and end stored as the second", async () => {
    const sent: OnboardingTrack[] = [];
    const replies: ReturnType<typeof deferred<OnboardingState>>[] = [];
    resetProgressForTest({
      writeTrack: (track) => {
        sent.push(track);
        const d = deferred<OnboardingState>();
        replies.push(d);
        return d.promise;
      },
    });
    setProgress(state("local"));
    const a = chooseTrack("workbench");
    const b = chooseTrack("local");
    await tick();
    expect(sent).toEqual(["workbench"]); // the second waits for the first
    expect(getProgress()?.track).toBe("local"); // the store shows the newest pick
    replies[0].resolve(state("workbench"));
    await a;
    await tick();
    expect(sent).toEqual(["workbench", "local"]);
    expect(getProgress()?.track).toBe("local"); // the first reply did not win
    replies[1].resolve(state("local"));
    await b;
    expect(getProgress()?.track).toBe("local");
  });

  it("a failed write does not block the next", async () => {
    const sent: OnboardingTrack[] = [];
    resetProgressForTest({
      writeTrack: (track) => {
        sent.push(track);
        return track === "workbench" ? Promise.reject(new Error("500")) : Promise.resolve(state(track));
      },
    });
    setProgress(state("local"));
    const a = chooseTrack("workbench").catch(() => "failed");
    const b = chooseTrack("local");
    expect(await a).toBe("failed");
    await b;
    expect(sent).toEqual(["workbench", "local"]);
    expect(getProgress()?.track).toBe("local");
  });

  it("a write that never answers times out, and the newest pick still goes out and stays", async () => {
    const sent: OnboardingTrack[] = [];
    let late: ((s: OnboardingState) => void) | null = null;
    resetProgressForTest(
      {
        // Ignores the abort signal on purpose: the deadline must not rely on it.
        writeTrack: (track) => {
          sent.push(track);
          if (track === "workbench") return new Promise<OnboardingState>((res) => (late = res));
          return Promise.resolve(state(track));
        },
      },
      20,
    );
    setProgress(state("local"));
    const a = chooseTrack("workbench").catch(() => "timed out");
    const b = chooseTrack("local");
    expect(await a).toBe("timed out");
    await b;
    expect(sent).toEqual(["workbench", "local"]);
    expect(getProgress()?.track).toBe("local");
    late!(state("workbench")); // the hung request answers after all: ignored
    await tick();
    expect(getProgress()?.track).toBe("local");
  });
});
