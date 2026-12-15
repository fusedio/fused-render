import { describe, expect, it } from "bun:test";

import { capabilityMeta } from "./capabilityMeta";

describe("capabilityMeta", () => {
  it("gives every known capability a non-empty blurb and an icon", () => {
    for (const key of [
      "text-generation",
      "text-to-image",
      "automatic-speech-recognition",
      "text-to-speech",
      "embeddings",
      "text-classification",
      "image-to-text",
      "text-to-video",
    ]) {
      const meta = capabilityMeta(key);
      expect(meta.blurb.length).toBeGreaterThan(0);
      // Item 13 (fix round 3): `icon` is now a `ReactNode` (the same
      // component the Playground sidebar draws), not a raw SVG string.
      expect(meta.icon).toBeTruthy();
    }
  });

  it("falls back to the terse Hub label for an unrecognised capability instead of throwing", () => {
    const meta = capabilityMeta("some-future-capability");
    expect(meta.plain).toBe("some-future-capability");
    expect(meta.blurb).toBe("");
    expect(meta.searchNoun).toBe("models");
    expect(meta.icon).toBeTruthy();
  });

});
