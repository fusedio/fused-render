// The rail card's Open → the sidebar landing (held-draft-handoff.ts): a
// one-shot request, takeable again only for the remount beat, and spent the
// moment its taker is done with the draft (review, PR #2516).
import { expect, test } from "bun:test";
import { handHeldDraft, spendHeldDraft, takeHeldDraft } from "./held-draft-handoff";

test("the folder's landing takes it, with its version; another folder does not", () => {
  handHeldDraft({ file: "/p/a/", key: "draft:1", form: null, version: 3 });
  expect(takeHeldDraft("/p/b")).toBeNull();
  expect(takeHeldDraft("/p/a")).toEqual({ file: "/p/a/", key: "draft:1", form: null, version: 3 });
  spendHeldDraft("draft:1");
});

test("a remount inside the beat takes it again — until the taker spends it", () => {
  handHeldDraft({ file: "/p/a", key: "draft:2", form: null });
  expect(takeHeldDraft("/p/a")?.key).toBe("draft:2");
  expect(takeHeldDraft("/p/a")?.key).toBe("draft:2");
  // Another key leaves it alone…
  spendHeldDraft("draft:other");
  expect(takeHeldDraft("/p/a")?.key).toBe("draft:2");
  // …its own key (sent, scheduled, swapped away) ends it.
  spendHeldDraft("draft:2");
  expect(takeHeldDraft("/p/a")).toBeNull();
});

test("a request nobody has taken is not spent by a key change", () => {
  handHeldDraft({ file: "/p/a", key: "draft:3", form: null });
  spendHeldDraft("draft:3");
  expect(takeHeldDraft("/p/a")?.key).toBe("draft:3");
  spendHeldDraft("draft:3");
});
