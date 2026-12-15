// THE RAIL CARD'S OPEN → THE SIDEBAR LANDING (held-draft-handoff; review, PR
// #2516). Only a draft HANDED over by that Open brings its run settings; the
// folder's newest draft the landing picks on its own brings its words alone,
// and a pill the reader has already moved here is never overwritten.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, create } from "react-test-renderer";

const { ClaudeChat } = await import("./ClaudeChat");
const { ComposerCard } = await import("./ui/Composer");
const { createMemoryParamsStore } = await import("./params/store");
const { resetListingFeedForTests } = await import("@shell/tasksPulse");
const { handHeldDraft, spendHeldDraft } = await import("@platform/lib/held-draft-handoff");
const { resetDraftSyncers } = await import("@platform/lib/drafts");

const form = (text: string, permission: string, model = "") => ({
  title: text, description: "", text, target: "/w/p", when: null, repeat: null,
  model, effort: "", permission, attachments: [], new_task_each_run: null,
  session_id: "", custom_rule: null,
});
/** The folder's newest task draft, as `/api/tasks` lists it — saved by the card
 *  with its "auto" Mode. */
const newestRow = {
  key: "draft:d-newest", task_id: "TASK-1", kind: "draft", state: "draft",
  draft_kind: "task", draft_id: "d-newest", project: "/w/p", target: "/w/p", file: "/w/p",
  session_id: "", title: "picked words", title_source: "draft", description: "",
  last_active: 5, draft: null, form: { ...form("picked words", "auto", "haiku"), version: 2, updated_at: 5 },
};

let rows: unknown[] = [newestRow];
const realFetch = globalThis.fetch;
const jsonRes = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
beforeEach(() => {
  resetListingFeedForTests();
  (globalThis as { fetch: unknown }).fetch = async (input: unknown): Promise<Response> => {
    const url = String(typeof input === "string" ? input : (input as { url: string }).url);
    if (url.startsWith("/api/tasks/changes")) return new Promise<Response>(() => {});
    if (url.startsWith("/api/fs/stat")) {
      return jsonRes({ path: "/w/p", is_dir: true, templates: [{ mode: "claude", path: "/w/p/.claude/template.html" }] });
    }
    if (url === "/api/tasks") return jsonRes({ tasks: rows });
    if (url === "/api/schedule") return jsonRes({ entries: [] });
    return jsonRes({});
  };
});
const mounted: Array<ReturnType<typeof create>> = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  (globalThis as { fetch: unknown }).fetch = realFetch;
  resetDraftSyncers();
  rows = [newestRow];
});

async function settle(ms = 30): Promise<void> {
  await act(async () => {
    await new Promise((done) => setTimeout(done, ms));
  });
}
async function mountLanding() {
  const params = createMemoryParamsStore();
  let r!: ReturnType<typeof create>;
  await act(async () => {
    r = create(<ClaudeChat file="/w/p" chatOnly compact={false} peek={false} autoFocus={false} params={params} />);
  });
  mounted.push(r);
  await settle();
  const card = () => r.root.findByType(ComposerCard);
  return { r, params, card, box: () => card().findByType("textarea").props.value as string };
}

test("the landing's own pick of the newest draft brings its words, never its Mode or model", async () => {
  const { params, box, card } = await mountLanding();
  expect(box()).toBe("picked words");
  expect(params.get("permission") ?? "").not.toBe("auto");
  expect(card().props.controls.model).not.toBe("haiku");
});

test("a HANDED draft brings its settings — but not over a pill moved here", async () => {
  const { params, box, card } = await mountLanding();
  // The reader moves Mode in this composer first.
  act(() => card().props.controls.setPermission("default"));
  expect(params.get("permission")).toBe("default");
  act(() => handHeldDraft({ file: "/w/p", key: "draft:d-card", form: form("card words", "plan", "haiku"), version: 1 }));
  await settle();
  expect(box()).toBe("card words");
  // Mode is the reader's; the model they never touched is the card's.
  expect(params.get("permission")).toBe("default");
  expect(card().props.controls.model).toBe("haiku");
  spendHeldDraft("draft:d-card");
});

test("a handed draft's Mode lands when the reader has not picked one", async () => {
  const { params, card } = await mountLanding();
  act(() => handHeldDraft({ file: "/w/p", key: "draft:d-card2", form: form("card words", "plan"), version: 1 }));
  await settle();
  expect(params.get("permission")).toBe("plan");
  expect(card().props.heldHanded).toBeGreaterThan(0);
  spendHeldDraft("draft:d-card2");
});

test("a second handed draft does not keep the first one's settings (Bugbot, PR #2992)", async () => {
  const { params, box, card } = await mountLanding();
  act(() => handHeldDraft({ file: "/w/p", key: "draft:d-a", form: form("a words", "plan", "haiku"), version: 1 }));
  await settle();
  expect(params.get("permission")).toBe("plan");
  expect(card().props.controls.model).toBe("haiku");
  // The reader moves Mode while A is in the box; then the rail hands B, which
  // states neither Mode nor model, and C, which states a Mode.
  act(() => card().props.controls.setPermission("default"));
  act(() => handHeldDraft({ file: "/w/p", key: "draft:d-b", form: form("b words", ""), version: 1 }));
  await settle();
  expect(box()).toBe("b words");
  expect(params.get("permission") ?? null).toBeNull();
  expect(card().props.controls.model).not.toBe("haiku");
  act(() => handHeldDraft({ file: "/w/p", key: "draft:d-c", form: form("c words", "plan"), version: 1 }));
  await settle();
  expect(params.get("permission")).toBe("plan");
  spendHeldDraft("draft:d-c");
});

test("a listing that has not caught up never overwrites the handed form (Bugbot, PR #2516)", async () => {
  // The card's write is v3; the listing still carries v1 of the same draft.
  rows = [newestRow, { ...newestRow, key: "draft:d-card3", draft_id: "d-card3", title: "stale words",
    form: { ...form("stale words", "auto"), version: 1, updated_at: 1 } }];
  const { params, box } = await mountLanding();
  act(() => handHeldDraft({ file: "/w/p", key: "draft:d-card3", form: form("fresh words", "plan"), version: 3 }));
  await settle();
  expect(box()).toBe("fresh words");
  expect(params.get("permission")).toBe("plan");
  spendHeldDraft("draft:d-card3");
});
