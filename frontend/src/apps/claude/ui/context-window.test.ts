// THE ARITHMETIC, AGAINST THE CLI'S OWN NUMBERS.
//
// Every expectation here is a value measured against Claude Code 2.1.300
// (`modelUsage.<id>.contextWindow` and `/context`) — 997,000 and 197,000 above
// all, which are the two compaction points the whole feature hangs off.
// The point of the file is that a refactor cannot quietly move this meter ten
// points away from the meter the same reader has in their terminal.
import { describe, expect, it } from "bun:test";
import type { ContextBreakdown, ContextUsage } from "../protocol/types";
import {
  WINDOW_1M,
  WINDOW_DEFAULT,
  autoCompactWindow,
  contextHint,
  contextInput,
  contextLevel,
  compactPct,
  contextBreakdownReport,
  contextReport,
  contextThresholds,
  contextTone,
  contextTotal,
  formatTokens,
  groupDigits,
  modelWindow,
  usedPct,
  warnLine,
} from "./context-window";

function usage(over: Partial<ContextUsage> = {}): ContextUsage {
  return {
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 0,
    model: "",
    compacted: false,
    ...over,
  };
}

/** A reading of exactly `n` input tokens, however it is spelled on the wire. */
const input = (n: number, model = "claude-sonnet-5"): ContextUsage =>
  usage({ cache_read_input_tokens: n, model });

describe("modelWindow", () => {
  it("reads the CLI's `[1m]` qualifier as a million, on an alias or a full id", () => {
    expect(modelWindow("claude-opus-5[1m]")).toBe(WINDOW_1M);
    expect(modelWindow("opus[1m]")).toBe(WINDOW_1M);
    expect(modelWindow("sonnet[1M]")).toBe(WINDOW_1M);
    // ...and it wins over the not-1M list, which is what the qualifier is FOR.
    expect(modelWindow("claude-haiku-4-5[1m]")).toBe(WINDOW_1M);
  });

  it("gives the natively-1M models their million", () => {
    for (const id of [
      "claude-fable-5-1",
      "claude-sonnet-5",
      "claude-opus-5",
      "claude-opus-4-7",
      "claude-opus-4-8",
      "claude-haiku-5",
    ]) {
      expect(modelWindow(id), id).toBe(WINDOW_1M);
    }
  });

  it("keeps the models the CLI lists as NOT 1M-capable at 200k", () => {
    for (const id of [
      "claude-haiku-4-5",
      "claude-3-5-sonnet-20241022",
      "claude-opus-4-0",
      "claude-opus-4-1",
      "claude-opus-4-5",
      // 2.1.300: Sonnet 4.6 reports a 200k window.
      "claude-sonnet-4-6",
      "claude-opus-4-6",
    ]) {
      expect(modelWindow(id), id).toBe(WINDOW_DEFAULT);
    }
  });

  it("understands the four bare aliases the composer's pill offers", () => {
    expect(modelWindow("fable")).toBe(WINDOW_1M);
    expect(modelWindow("opus")).toBe(WINDOW_1M);
    expect(modelWindow("sonnet")).toBe(WINDOW_1M);
    // Every 5.x model is a million, and the bare alias names the 5.x one.
    expect(modelWindow("haiku")).toBe(WINDOW_1M);
  });

  it("answers the SMALL default for nothing at all, and for an unknown id", () => {
    // Guessing large would draw room that is not there, which is the one
    // direction this number must never be wrong in.
    expect(modelWindow("")).toBe(WINDOW_DEFAULT);
    expect(modelWindow(null)).toBe(WINDOW_DEFAULT);
    expect(modelWindow(undefined)).toBe(WINDOW_DEFAULT);
    expect(modelWindow("some-model-nobody-has-heard-of")).toBe(WINDOW_DEFAULT);
  });
});

describe("the CLI's own window", () => {
  it("wins over the table when the reading carries one", () => {
    // agent.py stamps `modelUsage.<model>.contextWindow` off the result row.
    // A 200k-table model the CLI says is 1M reads as 1M everywhere — and the
    // other way round, so the table can be wrong in EITHER direction.
    const big = usage({ cache_read_input_tokens: 10, model: "claude-haiku-4-5", window: 1_000_000 });
    expect(modelWindow("claude-haiku-4-5", big)).toBe(WINDOW_1M);
    expect(contextThresholds("claude-haiku-4-5", big).compactAt).toBe(997_000);
    const small = usage({ cache_read_input_tokens: 10, model: "claude-fable-5-1", window: 200_000 });
    expect(modelWindow("claude-fable-5-1", small)).toBe(WINDOW_DEFAULT);
    expect(usedPct("claude-fable-5-1", usage({ cache_read_input_tokens: 98_500, model: "claude-fable-5-1", window: 200_000 }))).toBe(49);
    expect(contextHint("claude-fable-5-1", usage({ cache_read_input_tokens: 98_500, model: "claude-fable-5-1", window: 200_000 }))).toBe(
      "Context: 98k of 200k tokens (49%)",
    );
  });

  it("falls back to the table when the window is absent, null or junk", () => {
    expect(modelWindow("claude-fable-5-1", usage({ model: "claude-fable-5-1" }))).toBe(WINDOW_1M);
    expect(modelWindow("claude-fable-5-1", usage({ model: "claude-fable-5-1", window: null }))).toBe(WINDOW_1M);
    expect(modelWindow("claude-haiku-4-5", usage({ model: "claude-haiku-4-5", window: 0 }))).toBe(WINDOW_DEFAULT);
    expect(modelWindow("claude-haiku-4-5", usage({ model: "claude-haiku-4-5", window: Number.NaN }))).toBe(WINDOW_DEFAULT);
  });
});

describe("autoCompactWindow", () => {
  it("pins nobody to a 200k auto-compact window any more", () => {
    // 2.1.278 pinned these; 2.1.300 does not (`/context` on Opus 5 and 4.8
    // shows ~977k free of 1m).
    for (const id of ["claude-opus-4-8", "claude-opus-5", "claude-sonnet-4-6"]) {
      const win = autoCompactWindow(id);
      expect(win.window, id).toBe(modelWindow(id));
      expect(win.source, id).toBe("auto");
      expect(win.enforced, id).toBe(false);
    }
  });

  it("leaves every model on its own window, unenforced", () => {
    expect(autoCompactWindow("claude-sonnet-5")).toEqual({
      window: WINDOW_1M,
      source: "auto",
      enforced: false,
    });
    expect(autoCompactWindow("claude-haiku-4-5")).toEqual({
      window: WINDOW_DEFAULT,
      source: "auto",
      enforced: false,
    });
  });
});

describe("the user's autoCompactWindow", () => {
  // agent.py stamps `compact_window` (env var / `autoCompactWindow` setting);
  // the CLI runs `min(model window, configured)` and treats it as enforced.
  const opus = (extra: Partial<ContextUsage> = {}) =>
    usage({ cache_read_input_tokens: 75_000, model: "claude-opus-5-5", window: 1_000_000, ...extra });

  it("caps a 1M model at the configured window, enforced, source user", () => {
    expect(autoCompactWindow("claude-opus-5-5", opus({ compact_window: 200_000 }))).toEqual({
      window: 200_000,
      source: "user",
      enforced: true,
    });
  });

  it("never exceeds the model's own window", () => {
    const small = usage({ model: "claude-haiku-4-5", window: 200_000, compact_window: 500_000 });
    expect(autoCompactWindow("claude-haiku-4-5", small).window).toBe(200_000);
    expect(autoCompactWindow("claude-haiku-4-5", small).source).toBe("user");
  });

  it("ignores a missing, null or junk value", () => {
    for (const bad of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(autoCompactWindow("claude-opus-5-5", opus({ compact_window: bad })).source, String(bad)).toBe("auto");
    }
  });

  it("a configured window at or above the model's own is still enforced (CLI: source settings/env, threshold window - 33k)", () => {
    // `vy` returns `{window: min(model, configured), source: "settings"|"env"}`
    // whatever the configured size, and the threshold is `window - 20k - 13k`.
    const t = contextThresholds("claude-opus-5-5", opus({ compact_window: 1_000_000 }));
    expect(t.window).toBe(1_000_000);
    expect(t.compactAt).toBe(967_000);
    expect(t.enforced).toBe(true);
  });

  it("moves the compaction point the CLI's /context draws (33k buffer)", () => {
    const t = contextThresholds("claude-opus-5-5", opus({ compact_window: 200_000 }));
    expect(t.window).toBe(200_000);
    expect(t.model).toBe(1_000_000);
    expect(t.compactAt).toBe(167_000);
    expect(t.warnAt).toBe(147_000);
    expect(t.enforced).toBe(true);
  });

  it("drives the ring, the level and the countdown line off it", () => {
    const u = opus({ compact_window: 200_000, cache_read_input_tokens: 150_000 });
    // The ring's percentage is over the MODEL window; colour and countdown
    // follow the compaction point.
    expect(usedPct("claude-opus-5-5", u)).toBe(15);
    expect(compactPct("claude-opus-5-5", u)).toBe(90);
    expect(contextLevel("claude-opus-5-5", contextTotal(u), u)).toBe("warn");
    expect(warnLine("claude-opus-5-5", u)).toBe("10% until auto-compact");
    expect(contextHint("claude-opus-5-5", u)).toBe(
      "Context: 150k of 1M tokens (15%) · auto-compacts at 167k",
    );
  });

  it("leaves the model-default numbers alone without it", () => {
    expect(contextThresholds("claude-opus-5-5", opus()).compactAt).toBe(997_000);
  });
});

describe("contextThresholds", () => {
  it("lands on 997,000 for a 1M model, warning at 977,000", () => {
    const t = contextThresholds("claude-sonnet-5");
    expect(t.model).toBe(WINDOW_1M);
    expect(t.effective).toBe(1_000_000);
    expect(t.compactAt).toBe(997_000);
    expect(t.warnAt).toBe(977_000);
    expect(t.enforced).toBe(false);
  });

  it("lands on 197,000 for a 200k model, warning at 177,000", () => {
    const t = contextThresholds("claude-haiku-4-5");
    expect(t.effective).toBe(200_000);
    expect(t.compactAt).toBe(197_000);
    expect(t.warnAt).toBe(177_000);
  });

  it("gives Opus 5 the same 1M numbers as any other million-token model", () => {
    // No model is pinned to a 200k compact window in 2.1.300, so the pill's
    // head and the compact window are one number.
    const t = contextThresholds("claude-opus-5");
    expect(t.model).toBe(WINDOW_1M);
    expect(t.window).toBe(WINDOW_1M);
    expect(t.compactAt).toBe(997_000);
    expect(t.enforced).toBe(false);
  });
});

describe("the two sums", () => {
  it("counts input three ways and leaves the output out of it", () => {
    const u = usage({
      input_tokens: 3,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 2000,
      output_tokens: 9,
    });
    // The statusline's definition, verbatim in the docs: input_tokens +
    // cache_creation_input_tokens + cache_read_input_tokens.
    expect(contextInput(u)).toBe(2023);
    // ...and the auto-compact arithmetic, which adds what came back.
    expect(contextTotal(u)).toBe(2032);
    expect(contextInput(null)).toBe(0);
    expect(contextTotal(undefined)).toBe(0);
  });

  it("ignores a field that is not a number, rather than answering NaN", () => {
    const u = usage({ cache_read_input_tokens: 12 });
    (u as unknown as Record<string, unknown>).input_tokens = "lots";
    expect(contextInput(u)).toBe(12);
  });
});

describe("usedPct", () => {
  it("is the whole conversation over the MODEL window, rounded and clamped", () => {
    // Sonnet 5 runs 1M; Haiku 4.5 200k.
    expect(usedPct("claude-sonnet-5", input(285_229))).toBe(29);
    expect(usedPct("claude-haiku-4-5", input(84_000))).toBe(42);
    expect(usedPct("claude-haiku-4-5", input(197_000))).toBe(99);
    expect(usedPct("claude-haiku-4-5", input(400_000))).toBe(100);
    expect(usedPct("claude-sonnet-5", null)).toBe(0);
  });

  it("compactPct is the same conversation over the compaction point", () => {
    expect(compactPct("claude-sonnet-5", input(285_229))).toBe(29);
    expect(compactPct("claude-haiku-4-5", input(84_000))).toBe(43);
    expect(compactPct("claude-haiku-4-5", input(197_000))).toBe(100);
    expect(compactPct("claude-haiku-4-5", input(400_000))).toBe(100);
    expect(compactPct("claude-sonnet-5", null)).toBe(0);
  });

  it("counts the output in, and reads 100% exactly where contextLevel says compact", () => {
    // 180k in a million-token Opus 5 is 18% — nowhere near compaction now that
    // nothing is pinned to a 200k window.
    expect(usedPct("claude-opus-5", input(180_000))).toBe(18);
    expect(contextLevel("claude-opus-5", 180_000)).toBe("ok");
    const m = "claude-haiku-4-5";
    expect(compactPct(m, usage({ cache_read_input_tokens: 190_000, model: m }))).toBe(96);
    expect(
      compactPct(m, usage({ cache_read_input_tokens: 190_000, output_tokens: 7_000, model: m })),
    ).toBe(100);
    expect(contextLevel(m, 197_000)).toBe("compact");
  });
});

describe("contextLevel", () => {
  it("steps exactly at the CLI's thresholds, for a 200k model", () => {
    const m = "claude-haiku-4-5";
    expect(contextLevel(m, 176_999)).toBe("ok");
    expect(contextLevel(m, 177_000)).toBe("warn");
    expect(contextLevel(m, 196_999)).toBe("warn");
    expect(contextLevel(m, 197_000)).toBe("compact");
  });

  it("...and at 977k / 997k for a million-token one", () => {
    const m = "claude-sonnet-5";
    expect(contextLevel(m, 976_999)).toBe("ok");
    expect(contextLevel(m, 977_000)).toBe("warn");
    expect(contextLevel(m, 997_000)).toBe("compact");
  });

  it("is quiet about a conversation that has not started", () => {
    expect(contextLevel("claude-sonnet-5", 0)).toBe("ok");
    expect(contextLevel("claude-sonnet-5", NaN)).toBe("ok");
  });
});

describe("warnLine", () => {
  it("says nothing at all below the warning threshold", () => {
    expect(warnLine("claude-sonnet-5", input(100_000))).toBe("");
    expect(warnLine("claude-sonnet-5", null)).toBe("");
  });

  it("counts UP to the compaction on every model, Opus 5 included", () => {
    // Sonnet 5: compacts at 997k, warning from 977k. round(980/997).
    expect(warnLine("claude-sonnet-5", input(980_000))).toBe("98% context used");
    expect(compactPct("claude-sonnet-5", input(980_000))).toBe(98);
    // Past the threshold it clamps at 100.
    expect(warnLine("claude-sonnet-5", input(1_100_000))).toBe("100% context used");
    // Nothing is enforced, so there is no "until auto-compact" spelling.
    expect(warnLine("claude-opus-5", input(980_000))).toBe("98% context used");
  });

  it("counts the output in, which is what pushes a turn over the line", () => {
    const m = "claude-haiku-4-5";
    expect(warnLine(m, usage({ cache_read_input_tokens: 176_000, model: m }))).toBe(
      "",
    );
    expect(
      warnLine(
        m,
        usage({
          cache_read_input_tokens: 176_000,
          output_tokens: 2_000,
          model: m,
        }),
      ),
    ).not.toBe("");
  });
});

describe("the printed numbers", () => {
  it("shortens a token count without ever rounding it up", () => {
    expect(formatTokens(285_229)).toBe("285k");
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(1_250_000)).toBe("1.2M");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(-5)).toBe("0");
    expect(formatTokens(NaN)).toBe("0");
  });

  it("groups thousands the one way, whatever locale the machine is in", () => {
    expect(groupDigits(285_229)).toBe("285,229");
    expect(groupDigits(1_000_000)).toBe("1,000,000");
    expect(groupDigits(42)).toBe("42");
  });
});

describe("contextHint", () => {
  it("is the whole sentence the pill says, in both of its voices", () => {
    expect(
      contextHint("claude-fable-5-1", input(285_229, "claude-fable-5-1")),
    ).toBe("Context: 285k of 1M tokens (29%)");
    expect(contextHint("claude-haiku-4-5", input(84_000))).toBe(
      "Context: 84k of 200k tokens (42%)",
    );
  });

  it("labels the post-compaction reading as the estimate it is", () => {
    expect(
      contextHint(
        "claude-sonnet-5",
        usage({ input_tokens: 9_876, model: "claude-sonnet-5", compacted: true }),
      ),
    ).toBe("Context: 9.8k of 1M tokens (1%) · compacted, estimate");
  });
});

describe("contextReport", () => {
  it("draws 100 squares on a 200k window, 200 on a million", () => {
    const small = contextReport("claude-haiku-4-5", input(84_000));
    expect(small.columns).toBe(10);
    expect(small.rows).toBe(10);
    expect(small.squares).toHaveLength(100);
    // 84k of the 200k window is 42% — 42 squares, the rest free.
    expect(small.squares.filter((s) => s.kind === "messages")).toHaveLength(42);
    expect(small.squares.filter((s) => s.kind === "free")).toHaveLength(58);

    const big = contextReport("claude-sonnet-5", input(285_229));
    expect(big.columns).toBe(20);
    expect(big.squares).toHaveLength(200);
    // 285,229 / 1,000,000 = 28.5% of 200 squares.
    expect(big.squares.filter((s) => s.kind === "messages")).toHaveLength(57);
  });

  it("adds up: Messages is the headline's numerator and the rows sum to its denominator", () => {
    // Input AND output, over the model window — the same pair the headline
    // prints, so the three numbers on screen agree with each other.
    const u = usage({
      cache_read_input_tokens: 90_000,
      output_tokens: 10_000,
      model: "claude-opus-5",
    });
    const r = contextReport("claude-opus-5", u);
    expect([r.total, r.window, r.compactAt, r.pct]).toEqual([100_000, 1_000_000, 997_000, 10]);
    expect(r.enforced).toBe(false);
    expect(r.legend.map((row) => row.label)).toEqual(["Messages", "Free space"]);
    expect(r.legend[0]!.tokens).toBe(r.total);
    expect(r.legend[0]!.tokens + r.legend[1]!.tokens).toBe(r.window);
    expect(r.legend[0]!.pct).toBe("10.0");
    expect(r.legend[1]!.pct).toBe("90.0");
    expect(r.squares).toHaveLength(200);
    expect(r.squares.filter((s) => s.kind === "messages")).toHaveLength(20);
  });

  it("names the one category we can honestly claim, and says so", () => {
    const r = contextReport("claude-haiku-4-5", input(84_000));
    expect(r.legend.map((row) => row.label)).toEqual(["Messages", "Free space"]);
    const messages = r.legend[0]!;
    expect(messages.tokens).toBe(84_000);
    expect(messages.pct).toBe("42.0");
    // We have no per-category split, so the row says the whole sum is in play
    // rather than implying the other ten categories measured zero.
    expect(messages.note).toBe("(all context in use)");
    expect(r.legend[1]!.tokens).toBe(116_000);
  });

  it("suggests nothing until 80%, then quotes the CLI's own line", () => {
    // 80% of the 200k model window, which is the ring's own scale.
    expect(contextReport("claude-haiku-4-5", input(150_000)).suggestion).toBe("");
    expect(contextReport("claude-haiku-4-5", input(160_000)).suggestion).toBe(
      "Context is 80% full",
    );
    // …and the headline pair the popover prints is total / window.
    const r = contextReport("claude-haiku-4-5", input(160_000));
    expect([r.total, r.window, r.pct]).toEqual([160_000, 200_000, 80]);
  });

  it("gives a used segment at least one square, and never more than the grid", () => {
    const tiny = contextReport("claude-haiku-4-5", input(200));
    expect(tiny.squares.filter((s) => s.kind === "messages")).toHaveLength(1);
    const over = contextReport("claude-haiku-4-5", input(900_000));
    expect(over.squares).toHaveLength(100);
    expect(over.squares.filter((s) => s.kind === "free")).toHaveLength(0);
  });
});

/** The real `get_context_usage` probe (CLI 2.1.319), as agent.py trims it. */
const PROBE: ContextBreakdown = {
  categories: [
    { id: "system_prompt", name: "System prompt", tokens: 2484, color: "promptBorder", kind: "used" },
    { id: "system_tools", name: "System tools", tokens: 23263, color: "inactive", kind: "used" },
    { id: "system_tools_deferred", name: "System tools (deferred)", tokens: 35890, color: "inactive", kind: "deferred" },
    { id: "custom_agents", name: "Custom agents", tokens: 3750, color: "permission", kind: "used" },
    { id: "memory_files", name: "Memory files", tokens: 1332, color: "claude", kind: "used" },
    { id: "skills", name: "Skills", tokens: 9949, color: "warning", kind: "used" },
    { id: "messages", name: "Messages", tokens: 428, color: "purple_FOR_SUBAGENTS_ONLY", kind: "used" },
    { id: "compact_buffer", name: "Compact buffer", tokens: 3000, color: "inactive", kind: "buffer" },
    { id: "free_space", name: "Free space", tokens: 955794, color: "promptBorder", kind: "free" },
  ],
  details: {
    memory_files: { items: [{ name: "/u/.claude/CLAUDE.md", tokens: 1332 }], more: 0, more_tokens: 0 },
  },
  total_tokens: 41206,
  max_tokens: 1_000_000,
  model: "claude-opus-5",
};

describe("contextTone", () => {
  it("maps CLI colour keys, subagent suffix and all, and anything new to other", () => {
    expect(contextTone("promptBorder")).toBe("prompt");
    expect(contextTone("cyan_FOR_SUBAGENTS_ONLY")).toBe("cyan");
    expect(contextTone("purple_FOR_SUBAGENTS_ONLY")).toBe("purple");
    expect(contextTone("success")).toBe("success");
    expect(contextTone("chartreuse")).toBe("other");
    expect(contextTone("")).toBe("other");
  });
});

describe("contextBreakdownReport", () => {
  const r = contextBreakdownReport("claude-opus-5", input(41_206), PROBE);

  it("keeps the ring's headline and draws the grid on the CLI's window", () => {
    const base = contextReport("claude-opus-5", input(41_206));
    expect([r.total, r.compactAt, r.pct]).toEqual([base.total, base.compactAt, base.pct]);
    expect([r.window, r.columns, r.squares.length]).toEqual([1_000_000, 20, 200]);
  });

  it("colours the squares per category in CLI order, free then buffer last", () => {
    const tones = r.squares.filter((s) => s.kind === "used").map((s) => s.tone);
    // min one square each; 23k of 1M is 4.65 squares -> 5; 9.9k -> 2.
    expect(tones).toEqual([
      "prompt", "inactive", "inactive", "inactive", "inactive", "inactive",
      "permission", "claude", "warning", "warning", "purple",
    ]);
    expect(r.squares.filter((s) => s.kind === "free")).toHaveLength(188);
    expect(r.squares[r.squares.length - 1]!.kind).toBe("buffer");
    expect(r.squares.filter((s) => s.kind === "buffer")).toHaveLength(1);
    // The frontier square of a category under 0.7 full is the lighter glyph.
    expect(r.squares[0]!.glyph).toBe("⛀");
    expect(r.squares[6]!.glyph).toBe("⛁");
  });

  it("lists used rows, then Compact buffer, then Free space; deferred apart", () => {
    expect(r.legend.map((row) => row.label)).toEqual([
      "System prompt", "System tools", "Custom agents", "Memory files", "Skills",
      "Messages", "Compact buffer", "Free space",
    ]);
    expect(r.legend[0]).toMatchObject({ id: "system_prompt", kind: "used", tone: "prompt", pct: "0.2" });
    expect(r.legend[7]).toMatchObject({ kind: "free", tokens: 955_794, pct: "95.6" });
    expect(r.legend.some((row) => row.note)).toBe(false);
    expect(r.legend.find((row) => row.id === "memory_files")!.detail!.items).toHaveLength(1);
    expect(r.deferred).toEqual([
      expect.objectContaining({ label: "System tools (deferred)", pct: "", note: "(loaded on-demand)" }),
    ]);
  });

  it("re-derives Messages and Free space from the latest usage when stale", () => {
    // Fixed rows in PROBE sum to 41,206 - 428 (Messages) = 40,778.
    const stale = contextBreakdownReport("claude-opus-5", input(50_778), { ...PROBE, stale: true });
    expect(stale.legend.find((row) => row.label === "Messages")!.tokens).toBe(10_000);
    expect(stale.legend.find((row) => row.label === "Free space")!.tokens)
      .toBe(1_000_000 - 50_778 - 3_000);
    expect(stale.legend.find((row) => row.label === "Skills")!.tokens).toBe(9_949);
  });

  describe("with the user's autoCompactWindow", () => {
    // The user's setting caps Opus 5.5 at 200k; the CLI's own /context says
    // maxTokens 200,000 with a 33,000 compact buffer, and the header must
    // read the same window the grid is drawn on.
    const CAPPED: ContextBreakdown = {
      ...PROBE,
      categories: PROBE.categories.map((c) =>
        c.id === "compact_buffer" ? { ...c, tokens: 33_000 }
        : c.id === "free_space" ? { ...c, tokens: 200_000 - 33_000 - 41_206 }
        : c,
      ),
      max_tokens: 200_000,
    };
    const u = input(41_206, "claude-opus-5-5");

    it("takes compactAt from the live window minus its buffer", () => {
      const out = contextBreakdownReport("claude-opus-5-5", u, CAPPED);
      expect(out.compactAt).toBe(167_000);
      // pct stays over the MODEL window; the grid is drawn on it too.
      expect(out.pct).toBe(4);
      expect(out.enforced).toBe(true);
      expect(out.window).toBe(1_000_000);
      expect(out.used).toBe(41_206);
      // Legend rows sum to the window: free space is topped up past max_tokens.
      expect(out.legend.reduce((sum, row) => sum + row.tokens, 0)).toBe(1_000_000);
    });

    it("agrees with the ring when the page also knows the setting", () => {
      const withSetting = { ...u, window: 1_000_000, compact_window: 200_000 };
      const out = contextBreakdownReport("claude-opus-5-5", withSetting, CAPPED);
      expect(out.compactAt).toBe(contextThresholds("claude-opus-5-5", withSetting).compactAt);
      expect(out.pct).toBe(usedPct("claude-opus-5-5", withSetting));
    });

    it("keeps the base numbers for a stale breakdown", () => {
      const out = contextBreakdownReport("claude-opus-5-5", u, { ...CAPPED, stale: true });
      expect(out.compactAt).toBe(contextReport("claude-opus-5-5", u).compactAt);
    });

    it("keeps the base numbers when the breakdown names no buffer", () => {
      const noBuffer = { ...CAPPED, categories: CAPPED.categories.filter((c) => c.kind !== "buffer") };
      const out = contextBreakdownReport("claude-opus-5-5", u, noBuffer);
      expect(out.compactAt).toBe(contextReport("claude-opus-5-5", u).compactAt);
    });
  });

  it("falls back to the one-row view when there is no window to draw", () => {
    const empty = { ...PROBE, categories: [], max_tokens: 0 };
    expect(contextBreakdownReport("claude-opus-5", input(41_206), empty).legend.map((x) => x.label))
      .toEqual(["Messages", "Free space"]);
  });
});
