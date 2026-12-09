// THE PEEK'S CONTRACT: where no side peek is hosted, the store refuses to open,
// which is what sends every view back to `navigateUrl` (performOpen). And every
// URL door into a chat names the conversation.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { beforeEach, describe, expect, it } from "bun:test";

const store = await import("./task-peek-store");

beforeEach(() => {
  store.resetPeekStoreForTests();
});

describe("the store, with no host", () => {
  it("refuses to open — which is what sends every view back to navigating", () => {
    // `performOpen` reads exactly this answer: false means "do what you always
    // did", and what it always did is `navigateUrl(intent.href)`.
    expect(store.peekHostReady()).toBe(false);
    expect(store.openPeek("sess-1")).toBe(false);
    expect(store.getPeekState().key).toBeNull();
    expect(store.getPeekState().host).toBe(false);
  });

  it("ignores a `?peek=` in the URL entirely", () => {
    // A link someone shared, or a stale tab: with the feature off the param
    // names nothing and nothing adopts it.
    store.syncPeekFromUrl("?view=list&peek=sess-1");
    expect(store.getPeekState().key).toBeNull();
  });

  it("has nothing to settle, so it cannot rewrite the URL either", () => {
    store.settlePeek([{ key: "sess-1", task_id: "TASK-001" }]);
    expect(store.getPeekState().key).toBeNull();
  });

  it("…and the page turning the host ON is the only thing that changes that", () => {
    store.setPeekHost(true);
    expect(store.getPeekState().host).toBe(true);
    expect(store.openPeek("sess-1")).toBe(true);
  });
});

describe("every door into a chat names the conversation", () => {
  it("(b,c,d,e) every URL door carries session_id", async () => {
    const { chatUrl } = await import("@platform/lib/queue");
    const { explorerUrl, chatPaneUrl } = await import("./schedule-lib");
    const { taskHref } = await import("./tasks-lib");

    expect(chatUrl("/w/p", "sess-1")).toContain("session_id=sess-1");
    expect(explorerUrl("/w/p", "sess-1")).toContain("session_id=sess-1");
    // The peek's Open door is `taskHref`, and it is the SAME string the row's
    // own door builds — one address for one conversation, however it is reached.
    const href = taskHref({ session_id: "sess-1", target: "/w/p", project: "/w" });
    expect(href).toBe(explorerUrl("/w/p", "sess-1"));
    expect(href).toContain("session_id=sess-1");
    // …and the one door that deliberately names NO conversation still says so
    // by omission rather than by an empty value.
    expect(chatPaneUrl("/w/p")).not.toContain("session_id");
  });
});
