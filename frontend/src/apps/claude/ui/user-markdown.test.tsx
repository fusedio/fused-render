// A user message is MARKDOWN now, and the bubble keeps the raw words on
// `data-raw` so what was sent can still be matched to what is on screen.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, describe, expect, test } from "bun:test";
import { act, create, type ReactTestRendererJSON } from "react-test-renderer";

import type { ChatState, Turn as TurnRow } from "../protocol/controller-api";
const { Transcript } = await import("./Transcript");

const mounted: Array<ReturnType<typeof create>> = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
});

type Json = ReactTestRendererJSON;
function find(node: Json | Json[] | null, pred: (n: Json) => boolean, out: Json[] = []): Json[] {
  for (const n of Array.isArray(node) ? node : [node]) {
    if (!n || typeof n === "string") continue;
    if (pred(n)) out.push(n);
    for (const k of n.children ?? []) find(k as Json, pred, out);
  }
  return out;
}
const cls = (n: Json, c: string) => String((n.props as { className?: string }).className ?? "").split(/\s+/).includes(c);

function render(text: string) {
  const state = {
    file: "/proj", sessionId: "s1", runId: null, status: "idle",
    turns: [{ role: "user", key: "u1", text } as TurnRow],
    permissions: [], appState: [], skills: [], working: null, trouble: null,
    permissionMode: "prompt", queued: [], historyLoading: false, adopting: false,
    adoptingRun: false, transcript: null, ownRunEndedAt: 0, repaired: 0, transcriptGen: 0, rev: 1,
  } as unknown as ChatState;
  const actions = {
    decidePermission: async () => {}, answerQuestion: async () => {}, answerSecret: async () => true, decidePlan: async () => {},
    dismissCard: () => {}, stopRun: async () => {}, addNote: () => {},
  };
  let r!: ReturnType<typeof create>;
  act(() => {
    r = create(<Transcript state={state} actions={actions} />);
  });
  mounted.push(r);
  return r;
}

// DOMPurify cannot run under bun, so the sanitised HTML is not observable here:
// assert on what each `MarkdownView` is HANDED (markdown.test.ts owns the rest).
const mdTexts = (r: ReturnType<typeof create>) =>
  r.root
    .findAll((i) => typeof i.type !== "string" && (i.props as { className?: string }).className?.includes("user-md") === true)
    .map((m) => (m.props as { text: string }).text);

describe("user message markdown", () => {
  test("typed words go through MarkdownView, and the bubble keeps the raw text", () => {
    const raw = "**bold** and `code`\nsecond line";
    const r = render(raw);
    const bubble = find(r.toJSON() as Json, (n) => cls(n, "bubble"))[0]!;
    expect((bubble.props as Record<string, unknown>)["data-raw"]).toBe(raw);
    expect(mdTexts(r)).toEqual([raw]);
  });
  test("a slash command keeps its chip; only the args are markdown", () => {
    const r = render("/review **this**");
    expect(find(r.toJSON() as Json, (n) => cls(n, "chat-cmd-chip")).length).toBe(1);
    expect(mdTexts(r)).toEqual([" **this**"]);
  });
});
