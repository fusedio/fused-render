// Where the setup wizard opens and lands (nav.ts), and the question's answer
// read off a stored state (progress.ts startConfirmed / openStage /
// onboardingUrl / meterVisible). All pure: a state in, a step or a URL out.
// The order is Agent, Disk Access, the question (`about`), then the track's
// own steps, and Home last on both tracks.
import { describe, expect, it } from "bun:test";
import type { OnboardingState } from "@platform/lib/api";

import { arrowBack, asStepId, openingStep, reachable, resolveStep, TRACK_STEPS, urlWrite, wizardDepth } from "./nav";
import { meterVisible, onboardingUrl, openStage, startConfirmed, TRACK_STAGES, type Track } from "./progress";

type Stage = { status: "pending" | "partial" | "complete" | "n/a"; meta?: Record<string, unknown> };

function state(track: Track | null, stages: Record<string, Stage>): OnboardingState {
  const out: Record<string, { status: Stage["status"]; meta: Record<string, unknown>; updated_at: number }> = {};
  for (const [id, s] of Object.entries(stages)) out[id] = { status: s.status, meta: s.meta ?? {}, updated_at: 1 };
  return { completed_at: null, dismissed_at: null, opened_at: 1, track, stages: out, version: 2 } as unknown as OnboardingState;
}

const done = (track: Track): Record<string, Stage> =>
  Object.fromEntries(TRACK_STAGES[track].map((id) => [id, id === "about" ? { status: "complete", meta: { track } } : { status: "complete" }]));

describe("the Back arrow is the browser's Back", () => {
  it("goes back in history while a step entry of ours is behind", () => {
    expect(arrowBack(1, 3)).toBe("history");
    expect(arrowBack(4, 1)).toBe("history"); // after a segment jump: where the browser's would go
  });
  it("with nothing of ours behind, replaces with the track's previous step (a push would loop)", () => {
    expect(arrowBack(0, 3)).toBe("replace");
    expect(arrowBack(0, 1)).toBe("replace");
  });
  it("does nothing on the first step with nothing behind", () => {
    expect(arrowBack(0, 0)).toBe("none");
  });
});

describe("the URL follows the step", () => {
  it("pushes a move to another step, so browser Back walks the steps", () => {
    expect(urlWrite("about", "tools", true)).toBe("push");
    expect(urlWrite("tools", "about", true)).toBe("push"); // a segment back is a move too
  });

  it("replaces a correction, so Back never lands on a step that bounces", () => {
    expect(urlWrite(null, "agent", false)).toBe("replace"); // first sync on load
    expect(urlWrite("fda", "models", false)).toBe("replace"); // a step this machine lacks
    expect(urlWrite("signin", "about", false)).toBe("replace"); // not reachable yet
    expect(urlWrite("claude", "agent", false)).toBe("replace"); // a stage id in the URL
  });

  it("writes nothing when the URL already names the step", () => {
    expect(urlWrite("tools", "tools", true)).toBeNull(); // Back/Forward landed as named
    expect(urlWrite("tools", "tools", false)).toBeNull();
  });

  it("reads the depth only off an entry the wizard pushed", () => {
    expect(wizardDepth({ obDepth: 3 })).toBe(3);
    expect(wizardDepth(null)).toBe(0);
    expect(wizardDepth({ fsDir: true })).toBe(0);
    expect(wizardDepth({ obDepth: -1 })).toBe(0);
    expect(wizardDepth({ obDepth: "2" })).toBe(0);
  });
});

describe("the order", () => {
  it("Agent first, Disk Access second, the question third, on both tracks", () => {
    for (const track of ["local", "workbench"] as const) {
      expect(TRACK_STEPS[track].slice(0, 3).map((s) => s.id)).toEqual(["agent", "fda", "about"]);
      expect(TRACK_STAGES[track].slice(0, 3)).toEqual(["agent", "fda", "about"]);
    }
    expect(TRACK_STEPS.local.map((s) => s.id)).toEqual(["agent", "fda", "about", "tools", "models", "newsletter", "home"]);
    expect(TRACK_STEPS.workbench.map((s) => s.id)).toEqual(["agent", "fda", "about", "signin", "indexes", "home"]);
    expect(TRACK_STAGES.local).toEqual(["agent", "fda", "about", "git", "chrome", "models"]);
    expect(TRACK_STAGES.workbench).toEqual(["agent", "fda", "about", "signin", "indexes"]);
  });
  it("Workbench: Sign in → S3 indexes → Home", () => {
    // Continue is the next step of the list shown (OnboardingWizard `next`).
    const steps = TRACK_STEPS.workbench;
    const after = (id: string) => steps[steps.findIndex((s) => s.id === id) + 1]?.id;
    expect(after("signin")).toBe("indexes");
    expect(after("indexes")).toBe("home");
    expect(after("home")).toBeUndefined();
  });
  it("Home is the last step on both tracks; no First app, no First canvas", () => {
    for (const track of ["local", "workbench"] as const) {
      expect(TRACK_STEPS[track][TRACK_STEPS[track].length - 1].id).toBe("home");
      const ids: readonly string[] = [...TRACK_STEPS[track].map((s) => s.id), ...TRACK_STAGES[track]];
      expect(ids.includes("app") || ids.includes("canvas")).toBe(false);
    }
  });
  it("Home is a step on both tracks but never a stage", () => {
    for (const track of ["local", "workbench"] as const) {
      expect(TRACK_STEPS[track].some((s) => s.id === "home")).toBe(true);
      expect((TRACK_STAGES[track] as readonly string[]).includes("home")).toBe(false);
    }
    expect(asStepId("home")).toBe("home");
  });
  it("only Agent, Disk Access and the question are reachable before the answer", () => {
    expect(reachable("agent", false)).toBe(true);
    expect(reachable("fda", false)).toBe(true);
    expect(reachable("about", false)).toBe(true);
    expect(reachable("home", false)).toBe(false);
    expect(reachable("tools", false)).toBe(false);
    expect(reachable("signin", false)).toBe(false);
    expect(reachable("indexes", false)).toBe(false);
    expect(reachable("home", true)).toBe(true);
  });
});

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
    // The old last steps (a meter link or a refresh from an older build).
    expect(asStepId("app")).toBe("home");
    expect(asStepId("canvas")).toBe("home");
    expect(asStepId("nope")).toBeNull();
    expect(asStepId(null)).toBeNull();
  });
});

describe("openingStep", () => {
  it("a true first run opens on Agent", () => {
    expect(openingStep(state(null, {}), null)).toBe("agent");
    expect(openingStep(null, null)).toBe("agent");
  });
  it("nothing answered and Agent done: Disk Access, then the question", () => {
    expect(openingStep(state(null, { agent: { status: "complete" } }), null)).toBe("fda");
    expect(openingStep(state(null, { agent: { status: "complete" }, fda: { status: "partial" } }), null)).toBe("fda");
    expect(openingStep(state(null, { agent: { status: "complete" }, fda: { status: "complete" } }), null)).toBe("about");
    // Off macOS the server says `n/a`: straight to the question.
    expect(openingStep(state(null, { agent: { status: "complete" }, fda: { status: "n/a" } }), null)).toBe("about");
  });
  it("a pick made but not confirmed reopens on the question, Disk Access done or not", () => {
    expect(openingStep(state("local", { agent: { status: "complete" } }), null)).toBe("about");
  });
  it("nothing answered: a later ?step= opens on the question; ?step=agent and ?step=fda are allowed", () => {
    expect(openingStep(state(null, {}), "tools")).toBe("about");
    expect(openingStep(state(null, {}), "fda")).toBe("fda");
    expect(openingStep(state(null, {}), "agent")).toBe("agent");
    expect(openingStep(state(null, { agent: { status: "complete" } }), "agent")).toBe("agent");
  });
  it("the URL's step wins once the question is answered", () => {
    expect(openingStep(state("workbench", done("workbench")), "agent")).toBe("agent");
    expect(openingStep(state("workbench", done("workbench")), "signin")).toBe("signin");
  });
  it("first step still to do, as a step id", () => {
    const s = done("local");
    s.git = { status: "pending" };
    expect(openingStep(state("local", s), null)).toBe("tools");
    const w = done("workbench");
    w.signin = { status: "partial" };
    expect(openingStep(state("workbench", w), null)).toBe("signin");
    const i = done("workbench");
    i.indexes = { status: "pending" };
    expect(openingStep(state("workbench", i), null)).toBe("indexes");
    // Nothing to pick (signed out, no index for the account) is not left to do.
    i.indexes = { status: "n/a" };
    expect(openingStep(state("workbench", i), null)).toBe("home");
    const a = done("workbench");
    a.agent = { status: "partial" };
    expect(openingStep(state("workbench", a), null)).toBe("agent");
  });
  it("everything done: the track's LAST step, not the first", () => {
    expect(openingStep(state("local", done("local")), null)).toBe("home");
    expect(openingStep(state("workbench", done("workbench")), null)).toBe("home");
  });
  it("a state from before Home was last: app/canvas records are ignored, their URLs land on Home", () => {
    for (const track of ["local", "workbench"] as const) {
      const s = done(track);
      s.app = { status: "pending" };
      s.canvas = { status: "pending" };
      expect(openStage(state(track, s))).toBeNull();
      expect(openingStep(state(track, s), null)).toBe("home");
      expect(onboardingUrl(state(track, s))).toBe("/onboarding");
      expect(meterVisible(state(track, s))).toBe(false); // 100%: the old last stage no longer holds it
      expect(openingStep(state(track, s), asStepId("app"))).toBe("home");
      expect(openingStep(state(track, s), asStepId("canvas"))).toBe("home");
    }
    // Not answered yet: the question, as for any later step.
    expect(openingStep(state(null, {}), asStepId("canvas"))).toBe("about");
  });
  it("a pick stored but never confirmed reopens on the question", () => {
    expect(openingStep(state("workbench", {}), null)).toBe("about");
    // Confirmed on local, then Yes clicked and closed: the question again.
    const s = done("workbench");
    s.about = { status: "complete", meta: { track: "local" } };
    expect(openingStep(state("workbench", s), null)).toBe("about");
  });
  it("an unconfirmed pick opens on the question when the URL names a later step", () => {
    expect(openingStep(state("workbench", {}), "signin")).toBe("about");
    const s = done("workbench");
    s.about = { status: "complete", meta: { track: "local" } };
    expect(openingStep(state("workbench", s), "home")).toBe("about");
    expect(openingStep(state("workbench", s), "agent")).toBe("agent");
  });
});

describe("startConfirmed / openStage / onboardingUrl / meterVisible", () => {
  it("a note from before the tracks names no track and counts", () => {
    expect(startConfirmed(state("local", { about: { status: "complete" } }))).toBe(true);
  });
  it("no track is never confirmed", () => {
    expect(startConfirmed(state(null, { about: { status: "complete", meta: { track: "local" } } }))).toBe(false);
  });
  it("the meter's link agrees with the wizard", () => {
    expect(onboardingUrl(state(null, {}))).toBe("/onboarding?step=agent");
    expect(onboardingUrl(state(null, { agent: { status: "complete" } }))).toBe("/onboarding?step=fda");
    expect(onboardingUrl(state(null, { agent: { status: "complete" }, fda: { status: "complete" } }))).toBe("/onboarding?step=about");
    const s = done("local");
    s.fda = { status: "pending" };
    expect(openStage(state("local", s))).toBe("fda");
    expect(onboardingUrl(state("local", s))).toBe("/onboarding?step=fda");
    expect(onboardingUrl(state("local", done("local")))).toBe("/onboarding");
    const changed = done("workbench");
    changed.about = { status: "complete", meta: { track: "local" } };
    expect(onboardingUrl(state("workbench", changed))).toBe("/onboarding?step=about");
  });
  it("the meter stays hidden until the question is answered, Agent done or not", () => {
    expect(meterVisible(state(null, { agent: { status: "complete" } }))).toBe(false);
    expect(meterVisible(state("workbench", { agent: { status: "complete" } }))).toBe(false);
    expect(meterVisible(state("workbench", { agent: { status: "complete" }, about: { status: "complete", meta: { track: "workbench" } } }))).toBe(true);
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
  it("Disk Access is on both tracks; a machine without it lands on the question", () => {
    expect(workbench[resolveStep(workbench, "fda", "workbench")].id).toBe("fda");
    const noFda = local.filter((s) => s.id !== "fda");
    expect(noFda[resolveStep(noFda, "fda", "local")].id).toBe("about");
  });
  it("a step of the other track moves FORWARD, never to the first step", () => {
    expect(workbench[resolveStep(workbench, "models", "workbench")].id).toBe("home");
    expect(workbench[resolveStep(workbench, "newsletter", "workbench")].id).toBe("home");
    expect(local[resolveStep(local, "signin", "local")].id).toBe("tools");
    expect(local[resolveStep(local, "indexes", "local")].id).toBe("tools");
  });
  it("a step leaving mid-visit lands on the next one", () => {
    const noModels = local.filter((s) => s.id !== "models");
    expect(noModels[resolveStep(noModels, "models", "local")].id).toBe("newsletter");
  });
});
