import { describe, expect, it } from "bun:test";
import type { CapabilityEngine, ModelEngine, Prefs } from "@platform/lib/api";
import {
  capabilityLabel,
  choiceReason,
  engineOptions,
  ignoredWarning,
  modelsOnOtherEngine,
  parseAiIdleMinutes,
  servingLine,
  strandedSelection,
  switchOutcome,
  unloadCountdown,
  wouldChangeEngine,
} from "@apps/ai_models/lib/engines";

const AUTO = "auto";

// An Apple Silicon machine: both whisper runners available, MLX first.
function mac(over: Partial<CapabilityEngine> = {}): CapabilityEngine {
  return {
    capability: "automatic-speech-recognition",
    selected: AUTO,
    effective: "mlx-whisper",
    effectiveLabel: "MLX Whisper (Apple Silicon)",
    effectiveShortLabel: "MLX Whisper",
    ignoredReason: null,
    // Null on every fixture but the ones that deliberately construct a
    // stranded row (`strandedSelection`'s two describe blocks below): a
    // selection that matches a real choice, or names "auto", is never
    // stranded, and `_stranded_label` (registry.py) returns null for both.
    strandedLabel: null,
    choices: [
      {
        code: "mlx-whisper",
        label: "MLX Whisper (Apple Silicon)",
        note: "Transcribes on the GPU.",
        available: true,
        reason: null,
      },
      {
        code: "faster-whisper",
        label: "Faster Whisper (CTranslate2)",
        note: null,
        available: true,
        reason: null,
      },
    ],
    ...over,
  };
}

// The same preferences file, opened on a Linux box — the case the whole
// ignore-rather-than-honour rule exists for.
function linuxBox(): CapabilityEngine {
  return mac({
    selected: "mlx-whisper",
    effective: "faster-whisper",
    effectiveLabel: "Faster Whisper (CTranslate2)",
    effectiveShortLabel: "Faster Whisper",
    ignoredReason: "needs Apple Silicon (this is linux/x86_64)",
    choices: [
      {
        code: "mlx-whisper",
        label: "MLX Whisper (Apple Silicon)",
        note: "Transcribes on the GPU.",
        available: false,
        reason: "needs Apple Silicon (this is linux/x86_64)",
      },
      {
        code: "faster-whisper",
        label: "Faster Whisper (CTranslate2)",
        note: null,
        available: true,
        reason: null,
      },
    ],
  });
}

// What running on the backend that is actually serving this capability is
// LIKE. It used to sit over the Discover tab's capability sections, where only
// three of six runners had one to show and the page came out blotchy — and
// where the memory ceiling on MLX FLUX was nowhere near the control that
// answers it. Here it is beside the decision it is about.
describe("servingLine", () => {
  it("reports the EFFECTIVE runner, not the selected one", () => {
    // The control shows the choice; this line reports reality. They differ
    // whenever a preference could not be honoured, and the line that matters
    // is the one saying what actually transcribes.
    // The SHORT name: this line sits under the picker, which is the one
    // surface that keeps the platform qualifier. What the test is about is
    // WHICH runner gets named, and that is unchanged.
    expect(servingLine(linuxBox(), AUTO)).toContain("Faster Whisper");
    expect(servingLine(linuxBox(), AUTO)).not.toContain("CTranslate2");
    expect(servingLine(linuxBox(), AUTO)).not.toContain("MLX");
  });

  it("says so plainly when nothing serves the capability here", () => {
    const row = mac({ effective: null, effectiveLabel: null, effectiveShortLabel: null });
    expect(servingLine(row, AUTO)).toContain("Not available");
  });

  it("is null when the concrete selection is honoured and matches what serves — the control already names it", () => {
    // A stored concrete engine, in force, naming exactly what is running: the
    // trigger's own label already says "Faster Whisper", and a line under it
    // reading "Using Faster Whisper." repeats it word for word.
    const row = mac({ selected: "faster-whisper", effective: "faster-whisper" });
    expect(servingLine(row, AUTO)).toBeNull();
  });

  it("still reports when the selection is auto, even though it matches effective", () => {
    // "Automatic" the trigger shows does not name the runner — the line under
    // it is the only place that does.
    expect(servingLine(mac(), AUTO)).toBe("Using MLX Whisper.");
  });

  it("still reports when the concrete selection is IGNORED, even though the picker still shows it", () => {
    // The control shows the (ignored) selected choice, not what is actually
    // running — so the serving line is the only place naming reality, exactly
    // as before.
    expect(servingLine(linuxBox(), AUTO)).toBe("Using Faster Whisper.");
  });
});

describe("ignoredWarning", () => {
  it("is silent while the selection is in force", () => {
    // Including "auto", which is honoured by definition — a warning on every
    // fresh machine teaches the user to ignore warnings.
    expect(ignoredWarning(mac(), AUTO)).toBeNull();
    expect(ignoredWarning(mac({ selected: "faster-whisper", effective: "faster-whisper" }), AUTO))
      .toBeNull();
  });

  it("prints just the reason when the selection is auto", () => {
    const warning = ignoredWarning(
      mac({
        selected: AUTO,
        ignoredReason: "MLX FLUX does not read this model; Diffusers does",
      }),
      AUTO,
    );
    expect(warning).toBe("MLX FLUX does not read this model; Diffusers does.");
    expect(warning).not.toContain("is not used here");
  });

  it("names the choice and the reason, in one sentence", () => {
    const warning = ignoredWarning(linuxBox(), AUTO) ?? "";
    expect(warning).toContain("MLX Whisper");
    // The registry's own sentence, passed through rather than reworded — the
    // page cannot know this and must not paraphrase it.
    expect(warning).toContain("needs Apple Silicon");
    expect(warning).toContain("linux/x86_64");
    // The whole line, asserted as content rather than by counting full stops:
    // the warning earns its place by being the only thing that contradicts the
    // still-selected option above it, and what must not come back is the
    // second sentence this used to carry — reassurance that the choice is kept
    // for another machine, which the selection itself already says.
    expect(warning).toBe(
      "MLX Whisper (Apple Silicon) is not used here — needs Apple Silicon"
      + " (this is linux/x86_64).",
    );
  });

  it("does not say the name twice when the registry's own reason already names it", () => {
    // The WITHDRAWN-code shape: `strandedLabel` is null (no runner left to
    // name — see the withdrawn/wrong-capability split in `strandedSelection`'s
    // own describe block below), so `name` falls back to the raw stored code
    // ("onnx-embed") — and `ignoredReason` already reads "onnx-embed is not a
    // runner this build knows". Prefixing "onnx-embed is not used here — " in
    // front of that repeats the code. When the resolved display name already
    // occurs inside the reason, the sentence folds into one "Ignored — …"
    // instead.
    const row = mac({
      capability: "embeddings",
      selected: "onnx-embed",
      effective: "sentence-transformers",
      effectiveLabel: "Sentence Transformers",
      effectiveShortLabel: "Sentence Transformers",
      ignoredReason: "onnx-embed is not a runner this build knows",
      strandedLabel: null,
      choices: [
        {
          code: "sentence-transformers",
          label: "Sentence Transformers",
          note: null,
          available: true,
          reason: null,
        },
      ],
    });
    expect(ignoredWarning(row, AUTO)).toBe("Ignored — onnx-embed is not a runner this build knows.");
  });

  it("does not say the name twice for the WRONG-CAPABILITY shape either, where the reason names a LABEL and the code alone would not match it", () => {
    // The bug this fixture exists to catch: `resolve()` writes
    // `f"{runner.short} does not do {capability}"` — "MLX Whisper does not do
    // text-generation" — which names the runner's SHORT LABEL, not its code
    // ("mlx-whisper"). Before `strandedLabel` existed, `name` fell back to the
    // raw code here, `reason.includes("mlx-whisper")` was false, and the card
    // read "mlx-whisper is not used here — MLX Whisper does not do
    // text-generation." — the same engine, named twice, in two different
    // spellings. `strandedLabel` is the registry's OWN short label for the
    // stranded code precisely so this comparison uses the same spelling
    // `resolve()` already wrote.
    const row = mac({
      capability: "text-generation",
      selected: "mlx-whisper",
      effective: "llamacpp-text",
      effectiveLabel: "llama.cpp (CPU)",
      effectiveShortLabel: "llama.cpp (CPU)",
      ignoredReason: "MLX Whisper does not do text-generation",
      strandedLabel: "MLX Whisper",
      choices: [
        {
          code: "llamacpp-text",
          label: "llama.cpp (CPU)",
          note: null,
          available: true,
          reason: null,
        },
      ],
    });
    expect(ignoredWarning(row, AUTO)).toBe("Ignored — MLX Whisper does not do text-generation.");
  });
});

describe("strandedSelection", () => {
  // A prefs.json naming an engine this build removed — the `transformers-text`
  // case D416 created. The server keeps `selected` as stored and reports the
  // drop, so the row is internally consistent; what the PAGE has to notice is
  // that no option matches, because a <select> in that state renders blank.
  function withdrawn(): CapabilityEngine {
    return mac({
      capability: "text-generation",
      selected: "transformers-text",
      effective: "llamacpp-text",
      effectiveLabel: "llama.cpp (CPU)",
      effectiveShortLabel: "llama.cpp (CPU)",
      ignoredReason: "transformers-text is not a runner this build knows",
      choices: [
        {
          code: "llamacpp-text",
          label: "llama.cpp (CPU)",
          note: null,
          available: true,
          reason: null,
        },
      ],
    });
  }

  // The OTHER value that strands, and the one that caught the copy overclaiming:
  // a code that IS registered and available, serving a different capability.
  // `describe_engines` filters `choices` by capability, so it goes missing from
  // the list exactly like a withdrawn code does — and `prefs._valid_engine_choice`
  // refuses this on write but says nothing about a prefs.json already on disk,
  // which is the same reachability argument that justifies handling the
  // withdrawn case at all. Verified against the real registry: a stored
  // `{"text-generation": "mlx-whisper"}` yields exactly this row.
  function wrongCapability(): CapabilityEngine {
    return mac({
      capability: "text-generation",
      selected: "mlx-whisper",
      effective: "llamacpp-text",
      effectiveLabel: "llama.cpp (CPU)",
      effectiveShortLabel: "llama.cpp (CPU)",
      ignoredReason: "MLX Whisper does not do text-generation",
      // The registry's own short label for the stranded code (D416/`resolve`'s
      // `f"{runner.short} does not do {capability}"` shape) — see the
      // dedicated `ignoredWarning` fixture above for what this fixes.
      strandedLabel: "MLX Whisper",
      choices: [
        {
          code: "llamacpp-text",
          label: "llama.cpp (CPU)",
          note: null,
          available: true,
          reason: null,
        },
      ],
    });
  }

  it("reports a stored engine that no option matches", () => {
    expect(strandedSelection(withdrawn(), AUTO)).toBe("transformers-text");
  });

  it("also reports a registered engine that serves another capability", () => {
    // The predicate must fire here too — otherwise the picker goes blank for
    // this row, which is the whole bug this function exists to prevent.
    expect(strandedSelection(wrongCapability(), AUTO)).toBe("mlx-whisper");
  });

  it("does not let the caller claim a WITHDRAWAL it cannot establish", () => {
    // Both rows return a bare code and nothing else, so the option's copy is
    // identical for both — which is why it may not say "no longer available in
    // this version": `mlx-whisper` is registered, and on a Mac it is available
    // too. What separates them is `ignoredReason`, and that is the registry's
    // own sentence rather than anything this module composes.
    expect(typeof strandedSelection(withdrawn(), AUTO)).toBe("string");
    expect(typeof strandedSelection(wrongCapability(), AUTO)).toBe("string");
    expect(ignoredWarning(withdrawn(), AUTO)).toContain("not a runner this build knows");
    expect(ignoredWarning(wrongCapability(), AUTO)).toContain("does not do text-generation");
  });

  it("is silent for auto and for a choice that IS in the list", () => {
    // The two cases that must not render an extra option: `auto` has one
    // already, and an ordinary selection is one of the real choices. Neither is
    // stranded, however the row's `ignoredReason` reads — an override that is
    // merely unavailable HERE is still a listed option, which is the case
    // `linuxBox()` covers and the one this must not be confused with.
    expect(strandedSelection(mac(), AUTO)).toBeNull();
    expect(strandedSelection(mac({ selected: "faster-whisper" }), AUTO)).toBeNull();
    expect(strandedSelection(linuxBox(), AUTO)).toBeNull();
  });

  it("leaves the warning underneath saying what happened", () => {
    // The pair is the whole answer: the option says WHAT is stored, the warning
    // says why it is not in force. Either alone is a page that misleads — a
    // blank control with a reason under it, or a greyed option with no reason.
    const warning = ignoredWarning(withdrawn(), AUTO) ?? "";
    expect(warning).toContain("transformers-text");
    expect(warning).toContain("not a runner this build knows");
    // The code and the reason both name "transformers-text", so the sentence
    // folds into one "Ignored — …" rather than repeating the code in front of
    // a reason that already contains it (`ignoredWarning`'s de-duplication).
    expect(warning).toBe("Ignored — transformers-text is not a runner this build knows.");
  });
});

describe("choiceReason", () => {
  it("always explains a disabled option", () => {
    const [mlx] = linuxBox().choices;
    expect(choiceReason(mlx)).toContain("Apple Silicon");
  });

  it("falls back rather than leaving a dead control unexplained", () => {
    // A null reason on an unavailable runner should not be reachable, but a
    // menu item that cannot be picked and says nothing about why is the exact
    // failure the greying-out rule is there to prevent — and in a dropdown the
    // label is the only place it could have said anything.
    const reason = choiceReason({
      code: "x", label: "X", note: null, available: false, reason: null,
    });
    expect(reason).toBeTruthy();
  });

  it("says nothing at all about an option that IS available", () => {
    // The runner's note ("Transcribes on the GPU") is editorial and belongs on
    // the AI Models page, where somebody is deciding what to download. Here it
    // was one more sentence after every label on a settings page.
    const [mlx] = mac().choices;
    expect(mlx.note).toBeTruthy(); // the note exists…
    expect(choiceReason(mlx)).toBeNull(); // …and this control does not use it
  });
});

describe("wouldChangeEngine", () => {
  it("is true for a usable runner that is not the one running", () => {
    // This is what earns the warning before writing: the switch unloads the
    // resident model and changes the AI Models suggestions.
    expect(wouldChangeEngine(mac(), "faster-whisper", AUTO)).toBe(true);
  });

  it("is false for the option already selected", () => {
    expect(wouldChangeEngine(mac(), AUTO, AUTO)).toBe(false);
  });

  it("is false for a runner this machine cannot run", () => {
    // Choosing it changes what is STORED and nothing else — no model is
    // unloaded and no suggestion list moves, so warning would be a lie.
    const row = linuxBox();
    expect(wouldChangeEngine({ ...row, selected: AUTO }, "mlx-whisper", AUTO)).toBe(false);
  });

  it("is false when clearing an override that was already being ignored", () => {
    // The Linux machine resolves to faster-whisper with the MLX preference
    // stored; going back to auto resolves to faster-whisper too. Nothing moves.
    expect(wouldChangeEngine(linuxBox(), AUTO, AUTO)).toBe(false);
  });

  it("is false when clearing an override that names what auto picks anyway", () => {
    // The common case on the machine the preference was SET on: a Mac user
    // explicitly picks mlx-whisper, which is also what registry order resolves
    // to. Going back to Automatic stores a different value and changes nothing
    // — no worker is stale, so nothing is unloaded, and the suggestion list is
    // identical. Claiming otherwise teaches the user the message means nothing.
    const row = mac({ selected: "mlx-whisper" });
    expect(wouldChangeEngine(row, AUTO, AUTO)).toBe(false);
  });

  it("is true when clearing an override that WAS in force", () => {
    const row = mac({
      selected: "faster-whisper",
      effective: "faster-whisper",
      effectiveLabel: "Faster Whisper (CTranslate2)",
      effectiveShortLabel: "Faster Whisper",
    });
    expect(wouldChangeEngine(row, AUTO, AUTO)).toBe(true);
  });
});

// What a PUT did, which the page turns into two things: the sentence under the
// control, and whether the Local tab one click away is now showing an answer
// the switch invalidated — stale engine tags, stale Load refusals, and a Loaded
// badge on a model the server has just evicted.
describe("switchOutcome", () => {
  // Only the field this reads. A whole Prefs here would be forty unrelated
  // settings, each one a thing to edit when some other preference is added.
  function reply(unloaded?: string[]): Prefs {
    return { engines: { capabilities: [], auto: AUTO, unloaded } } as unknown as Prefs;
  }

  it("reports the eviction the SERVER reported, not one guessed from here", () => {
    const row = mac();
    expect(switchOutcome(row, "faster-whisper", AUTO, reply(["mlx-community/whisper"]))).toBe(
      "unloaded",
    );
  });

  it("is a plain switch when the engine moved and nothing was resident", () => {
    // The usual case on a fresh app: no transcription has run, so there is no
    // worker to evict — and the page must not claim there was one.
    const row = mac();
    expect(switchOutcome(row, "faster-whisper", AUTO, reply([]))).toBe("switched");
    expect(switchOutcome(row, "faster-whisper", AUTO, reply())).toBe("switched");
  });

  // The null is the whole reason the page can afford to re-read on the other
  // two: the listing is a walk over every blob in the cache, and a switch that
  // moved nothing must not pay for one.
  it("is null when the stored value moved and the effective engine did not", () => {
    const row = mac({ selected: "mlx-whisper" });
    expect(switchOutcome(row, AUTO, AUTO, reply())).toBeNull();
  });

  it("still reports an eviction the page had no way to predict", () => {
    // Residency is in no other field of the payload, so `unloaded` outranks
    // this side's reading of the switch rather than being checked against it.
    const row = mac({ selected: "mlx-whisper" });
    expect(switchOutcome(row, AUTO, AUTO, reply(["mlx-community/whisper"]))).toBe("unloaded");
  });
});

describe("capabilityLabel", () => {
  it("reads the Hub's tags as English", () => {
    expect(capabilityLabel("automatic-speech-recognition")).toBe("Speech to text");
  });

  it("names the seventh capability too", () => {
    expect(capabilityLabel("text-to-video")).toBe("Video generation");
    expect(capabilityLabel("text-classification")).toBe("Decisions");
    expect(capabilityLabel("text-to-speech")).toBe("Text to speech");
    expect(capabilityLabel("image-to-text")).toBe("Vision");
  });

  it("renders an unknown capability as ITSELF rather than hiding it", () => {
    // A capability added server-side should appear here — ugly but present —
    // instead of vanishing from the only page that can configure it.
    expect(capabilityLabel("video-generation")).toBe("video-generation");
  });
});

describe("parseAiIdleMinutes", () => {
  it("accepts an in-range integer", () => {
    expect(parseAiIdleMinutes("45")).toBe(45);
    expect(parseAiIdleMinutes("0")).toBe(0);
    expect(parseAiIdleMinutes("1440")).toBe(1440);
  });

  it("rejects empty and whitespace-only input rather than reading it as zero", () => {
    // The bug: `Number("")` is `0` and `Number.isInteger(0)` is `true`, so
    // without this guard, clearing the field and blurring — the ordinary
    // intermediate state of editing a number input — silently PUT
    // `ai_idle_unload_minutes: 0` and turned the whole feature off.
    expect(parseAiIdleMinutes("")).toBeNull();
    expect(parseAiIdleMinutes("   ")).toBeNull();
  });

  it("rejects out-of-range and non-integer input", () => {
    expect(parseAiIdleMinutes("-1")).toBeNull();
    expect(parseAiIdleMinutes("1441")).toBeNull();
    expect(parseAiIdleMinutes("4.5")).toBeNull();
    expect(parseAiIdleMinutes("abc")).toBeNull();
  });
});

describe("unloadCountdown", () => {
  it("names the minutes when there is more than one", () => {
    expect(unloadCountdown(240)).toBe("unloads in 4 min");
  });

  it("rounds to the nearest minute rather than truncating", () => {
    // 269s is 4:29 — closer to 4 than to 5, and truncating would say 4 anyway,
    // so this pins ROUNDING specifically against the boundary just past it.
    expect(unloadCountdown(271)).toBe("unloads in 5 min");
  });

  it("says 'under a minute' rather than '0 min'", () => {
    // "0 min" reads as "already unloaded" or as a typo, neither of which is
    // true with seconds still on the clock.
    expect(unloadCountdown(45)).toBe("unloads in under a minute");
  });

  it("says nothing when the window is disabled or forced off", () => {
    // `null` is what `describe()` sends for both cases (AI-13) — a page has
    // no reason to distinguish "the user set 0" from "an env var did" here,
    // since neither one is counting down.
    expect(unloadCountdown(null)).toBeNull();
  });
});


describe("engineOptions", () => {
  it("puts Automatic first, then the choices in order", () => {
    const row = mac();
    const opts = engineOptions(AUTO, row.choices, null, null);
    expect(opts.map((o) => o.code)).toEqual([AUTO, "mlx-whisper", "faster-whisper"]);
    expect(opts[0]).toMatchObject({ label: "Automatic", disabled: false });
    expect(opts[1].description).toBe("Transcribes on the GPU.");
    expect(opts[2].description).toBeNull();
  });

  it("puts the stranded code second, disabled, labelled by the registry name", () => {
    const opts = engineOptions(AUTO, mac().choices, "kokoro", "Kokoro");
    expect(opts[1]).toMatchObject({ code: "kokoro", label: "Kokoro", disabled: true });
    expect(opts.slice(2).map((o) => o.code)).toEqual(["mlx-whisper", "faster-whisper"]);
  });

  it("labels a stranded code with no registry name by the code itself", () => {
    expect(engineOptions(AUTO, [], "gone", null)[1].label).toBe("gone");
  });

  it("disables an unavailable choice and describes it with a capitalised reason", () => {
    const opts = engineOptions(AUTO, linuxBox().choices, null, null);
    expect(opts[1]).toMatchObject({
      code: "mlx-whisper",
      disabled: true,
      description: "Needs Apple Silicon (this is linux/x86_64)",
    });
    expect(opts[2].disabled).toBe(false);
  });

  it("falls back to a generic reason when the server gave none", () => {
    const choices = [{ ...mac().choices[0], available: false, reason: null }];
    expect(engineOptions(AUTO, choices, null, null)[1].description).toBe(
      "Not available on this machine",
    );
  });
});

describe("modelsOnOtherEngine", () => {
  const model = (id: string, capability: string, effective: string | null): ModelEngine => ({
    ...mac({ capability, effective }),
    id,
  });

  it("counts only this capability's models whose engine differs", () => {
    const row = mac({ effective: "mlx-whisper" });
    const models = [
      model("a", row.capability, "mlx-whisper"),
      model("b", row.capability, "faster-whisper"),
      model("c", row.capability, null),
      model("d", "text-generation", "llama-cpp"),
    ];
    expect(modelsOnOtherEngine(row, models)).toBe(2);
  });

  it("is zero with no models", () => {
    expect(modelsOnOtherEngine(mac(), [])).toBe(0);
  });
});
