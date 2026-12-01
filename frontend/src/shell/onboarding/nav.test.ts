// Where the setup wizard opens and lands (nav.ts), and the Start screen's
// answer read off a stored state (progress.ts startConfirmed / openStage /
// onboardingUrl). All pure: a state in, a step or a URL out.
import { describe, expect, it } from "bun:test";
import type { OnboardingState } from "@platform/lib/api";

import { asStepId, openingStep, resolveStep, TRACK_STEPS } from "./nav";
import { onboardingUrl, openStage, startConfirmed, TRACK_STAGES, type Track } from "./progress";

type Stage = { status: "pending" | "partial" | "complete" | "n/a"; meta?: Record<string, unknown> };

function state(track: Track | null, stages: Record<string, Stage>): OnboardingState {
  const out: Record<string, { status: Stage["status"]; meta: Record<string, unknown>; updated_at: number }> = {};
  for (const [id, s] of Object.entries(stages)) out[id] = { status: s.status, meta: s.meta ?? {}, updated_at: 1 };
  return { completed_at: null, dismissed_at: null, opened_at: 1, track, stages: out, version: 2 } as unknown as OnboardingState;
}

const done = (track: Track): Record<string, Stage> =>
  Object.fromEntries(TRACK_STAGES[track].map((id) => [id, id === "about" ? { status: "complete", meta: { track } } : { status: "complete" }]));

describe("stage ids map to steps of their own track", () => {
  for (const track of ["local", "workbench"] as const) {
    it(track, () => {
      const steps = TRACK_STEPS[track].map((s) => s.id);
      for (const stage of TRACK_STAGES[track]) expect(steps).toContain(asStepId(stage)!);
    });
  }
  it("legacy and unknown ids", () => {
    expect(asStepId("claude")).toBe("agent");
    expect(asStepId("git")).toBe("tools");
    expect(asStepId("chrome")).toBe("tools");
    expect(asStepId("nope")).toBeNull();
    expect(asStepId(null)).toBeNull();
  });
});

describe("openingStep", () => {
  it("no track: Start, whatever the URL says", () => {
    expect(openingStep(state(null, {}), "fda")).toBe("about");
    expect(openingStep(null, null)).toBe("about");
  });
  it("the URL's step wins once a track is stored", () => {
    expect(openingStep(state("workbench", done("workbench")), "agent")).toBe("agent");
  });
  it("first step still to do, as a step id", () => {
    const s = done("local");
    s.git = { status: "pending" };
    expect(openingStep(state("local", s), null)).toBe("tools");
    const w = done("workbench");
    w.signin = { status: "partial" };
    expect(openingStep(state("workbench", w), null)).toBe("signin");
  });
  it("everything done: the track's LAST step, not Start", () => {
    expect(openingStep(state("local", done("local")), null)).toBe("app");
    expect(openingStep(state("workbench", done("workbench")), null)).toBe("canvas");
  });
  it("a pick stored but never confirmed reopens on Start", () => {
    expect(openingStep(state("workbench", {}), null)).toBe("about");
    // Confirmed on local, then Workbench picked and closed: Start again.
    const s = done("workbench");
    s.about = { status: "complete", meta: { track: "local" } };
    expect(openingStep(state("workbench", s), null)).toBe("about");
  });
  it("an unconfirmed pick opens on Start even when the URL names a step", () => {
    expect(openingStep(state("workbench", {}), "signin")).toBe("about");
    const s = done("workbench");
    s.about = { status: "complete", meta: { track: "local" } };
    expect(openingStep(state("workbench", s), "canvas")).toBe("about");
  });
});

describe("startConfirmed / openStage / onboardingUrl", () => {
  it("a note from before the tracks names no track and counts", () => {
    expect(startConfirmed(state("local", { about: { status: "complete" } }))).toBe(true);
  });
  it("no track is never confirmed", () => {
    expect(startConfirmed(state(null, { about: { status: "complete", meta: { track: "local" } } }))).toBe(false);
  });
  it("the meter's link agrees with the wizard", () => {
    const s = done("local");
    s.fda = { status: "pending" };
    expect(openStage(state("local", s))).toBe("fda");
    expect(onboardingUrl(state("local", s))).toBe("/onboarding?step=fda");
    expect(onboardingUrl(state("local", done("local")))).toBe("/onboarding");
    const changed = done("workbench");
    changed.about = { status: "complete", meta: { track: "local" } };
    expect(onboardingUrl(state("workbench", changed))).toBe("/onboarding");
  });
});

describe("resolveStep", () => {
  const local = TRACK_STEPS.local;
  const workbench = TRACK_STEPS.workbench;
  it("a step the track has is itself", () => {
    expect(local[resolveStep(local, "fda", "local")].id).toBe("fda");
  });
  it("tools on Workbench is Agent", () => {
    expect(workbench[resolveStep(workbench, "tools", "workbench")].id).toBe("agent");
  });
  it("a step of the other track moves FORWARD, never to Start", () => {
    expect(workbench[resolveStep(workbench, "fda", "workbench")].id).toBe("canvas");
    expect(local[resolveStep(local, "signin", "local")].id).toBe("agent");
  });
  it("a step leaving mid-visit lands on the next one", () => {
    const noModels = local.filter((s) => s.id !== "models");
    expect(noModels[resolveStep(noModels, "models", "local")].id).toBe("newsletter");
  });
});
