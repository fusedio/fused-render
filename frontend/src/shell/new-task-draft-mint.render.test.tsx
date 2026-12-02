// ONE CARD, ONE DRAFT ID — however fast the reader types (QA, 2026-12-02:
// scheduling from the New task card left a stray draft holding only the first
// letter, "Q", 2 of 2 tries; tabs on or off).
//
// The card mints its task draft's id at the first keystroke (`newTaskDraftId`
// in the autosave's push, a passive effect) and states it with `setDraftId`.
// A keystroke's render is SYNC; the state update made inside the passive
// effect is not — so a second keystroke landing before that update rendered
// rendered with `draftId` still null, and the ref the push reads was
// re-assigned from it during render (`draftIdRef.current = draftId`). The
// next push found no id and minted another: the first id's syncer kept "Q"
// (deferred, "stated, not sent"), the next window blur wrote it, and Schedule
// spent only the last id. This drives exactly that interleaving: two
// keystrokes, each its own sync render, with the mint's update in between.
//
// Same fixtures as `new-task-run-settings.render.test.tsx` (its header says
// why each is there); a CONCURRENT root, because the bug is a lane skipping.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();

import { afterEach, expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement } from "react";

const realFetch = globalThis.fetch;
const doc = globalThis.document as unknown as { body?: unknown };

function node() {
  return {
    focus() {}, blur() {}, select() {}, setSelectionRange() {}, scrollIntoView() {},
    addEventListener() {}, removeEventListener() {},
    contains: () => false, closest: () => null,
    querySelector: () => null, querySelectorAll: () => [] as unknown[],
    children: [] as unknown[], style: {} as Record<string, string>, value: "",
    getBoundingClientRect: () => ({
      top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0,
    }),
  };
}

const inert = class {
  observe() {} unobserve() {} disconnect() {}
  takeRecords() { return [] as unknown[]; }
};
const g = globalThis as Record<string, unknown>;
g.ResizeObserver = inert;
g.MutationObserver = inert;
g.getComputedStyle = () => new Proxy(
  { getPropertyValue: () => "", getPropertyPriority: () => "", item: () => "", length: 0 } as Record<string, unknown>,
  { get: (t, k) => (k in t ? t[k as string] : "") },
);

const timersWas = new Map<string, unknown>();
function installWindowTimers() {
  const w = globalThis.window as unknown as Record<string, unknown>;
  if (!w) return;
  for (const name of ["setTimeout", "clearTimeout"]) {
    if (typeof w[name] === "function") continue;
    timersWas.set(name, name in w ? w[name] : undefined);
    w[name] = (globalThis[name as "setTimeout"] as (...a: never[]) => unknown).bind(globalThis);
  }
}
function removeWindowTimers() {
  const w = globalThis.window as unknown as Record<string, unknown>;
  for (const [name, before] of timersWas) {
    if (before === undefined) delete w[name];
    else w[name] = before;
  }
  timersWas.clear();
}

// Every id the card mints goes through `crypto.randomUUID` (`newTaskDraftId`).
const cryptoObj = globalThis.crypto as unknown as { randomUUID: () => string };
const realUUID = cryptoObj.randomUUID;
let minted: string[] = [];

let box: ReactTestRenderer | null = null;

afterEach(async () => {
  if (box) {
    const b = box;
    box = null;
    await act(async () => b.unmount());
  }
  cryptoObj.randomUUID = realUUID;
  globalThis.fetch = realFetch;
  removeWindowTimers();
  delete doc.body;
  (await import("@platform/lib/drafts")).resetDraftSyncers();
});

function json(body: unknown): Promise<Response> {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as unknown as Response);
}

test("two keystrokes, the second before the mint's update rendered: one draft id", async () => {
  minted = [];
  let n = 0;
  cryptoObj.randomUUID = () => {
    const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
    minted.push(id);
    return id;
  };
  const { default: NewJobModal } = await import("./NewJobModal");
  (await import("@platform/lib/claude-defaults")).resetClaudeDefaultsForTests();
  installWindowTimers();
  doc.body = { nodeType: 1, children: [] as unknown[], createNodeMock: node };
  globalThis.fetch = ((url: string) => {
    const u = String(url);
    if (u.startsWith("/api/config")) return json({ home: "/Users/me" });
    if (u === "/api/claude-sessions/defaults") return json({ model: "opus", effort: "high" });
    return json({ folders: [], entries: [], tasks: [], sessions: [], ok: true, version: 1 });
  }) as unknown as typeof fetch;
  await act(async () => {
    box = create(createElement(NewJobModal as never, {
      initialTime: null, permissionModes: ["auto", "default"], initialTarget: "/p",
      onClose: () => {}, onCreated: () => {},
    } as never), { createNodeMock: node, unstable_isConcurrent: true } as never);
  });
  const b = box!;
  const field = () => b.root
    .findAll((x) => x.type === "textarea")
    .find((x) => /What should Claude do/i.test(String(x.props["aria-label"] ?? x.props.placeholder ?? "")))!;
  expect(field()).toBeTruthy();
  const flushSync = (b as unknown as { unstable_flushSync: (fn: () => void) => void }).unstable_flushSync;
  await act(async () => {
    // A keystroke: a sync render, its passive effects (the autosave's push,
    // which mints) flushed at the end of its commit — and the push's
    // `setDraftId` left pending at a lower priority…
    flushSync(() => field().props.onChange({ target: { value: "Q" } }));
    // …which the next keystroke's sync render skips.
    flushSync(() => field().props.onChange({ target: { value: "Qa" } }));
  });
  // Other modules draw uuids too (request ids): the card's DRAFT ids are the
  // ones a draft syncer was made for — and an abandoned one keeps its
  // syncer, with the first letter waiting in it for the next window blur.
  const { peekDraftSyncer, taskDraftKey } = await import("@platform/lib/drafts");
  const drafts = minted.filter((id) => peekDraftSyncer(taskDraftKey(id)));
  expect(drafts).toHaveLength(1);
});
