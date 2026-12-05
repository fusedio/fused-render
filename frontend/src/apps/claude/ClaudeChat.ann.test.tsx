// THE WIRING THE ANNOTATION SUBSYSTEM'S OWN SUITES CANNOT SEE (inventory 02).
//
// `ann/*.test.ts` proves each piece with its deps injected — the store against a
// memory param store, the mode machine against a fake recorder, the geometry
// against fixtures. What none of them can reach is how `ClaudeChat` JOINS them:
// the strip's arm, the chip row inside the attachment tray, the send path's
// `<annotations>` block and its badged overview riding first in the pictures,
// Escape's discard, `enterNoPane`'s clear and the narrow view's disarm.
//
// So this file mounts the REAL component over a stubbed `fetch` and a patched
// `ATTACH_API`, exactly as `ClaudeChat.attach.test.tsx` does, and asserts through
// what reaches `/api/claude/agent` or what the chip row renders — because that is where
// getting any of it wrong actually lands.
//
// A NOTE IS MADE BY A CLICK INSIDE THE FRAMED APP, and that click is DISPATCHED
// here rather than stood in for: the component is handed an `annotateTarget`
// whose document is a fake with a working listener registry, so the gesture
// travels the real road — the seven listeners the coordinator attached, the anchor
// the click handler builds, the composer's placement, the commit. That road was
// where all three of PR3's blockers lived, and `store.add()` as a stand-in for a
// click could not see any of them.
//
// Two things stay stand-ins, because `react-test-renderer` has no DOM to build
// them from: the composer NODE (`AnnPopover`'s host ref is null, so the test
// binds its own) and the TYPING (the node's own Enter handler cannot exist, so
// the commit is called as that key would call it). Everything between is real.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { dropSharedPrefsRead } from "@platform/lib/api";
import { sharedHistoryCache } from "./protocol/history";
import * as runControllerModule from "./protocol/run-controller";

const { ClaudeChat, annotationsForTests, hostBarMode, HOST_PANE_POLL_MS } = await import("./ClaudeChat");
const { NAV_LOCKED_REASON } = await import("./ann");
const { isNativeOff, resetNativeOffForTests } = await import("./shots");
const { ATTACH_API } = await import("./ui/attachApi");
const { createMemoryParamsStore } = await import("./params/store");
const { ANN_TAG, PANE_SHOT_TAG } = await import("./protocol/wire");
const { publishProjectQueueEnabled } = await import("./feature-flag");
const { isMac } = await import("@platform/lib/platform");
// ONE CONTROLLER PER SESSION is module state (`protocol/chat-store`): a
// session id one test left in its 30 s grace must not hand the next test its
// controller.
const { _registry: chatRegistry } = await import("./protocol/chat-store");
// Words handed back to a box are the chat's draft (`@platform/lib/drafts`, one
// syncer per key per document): left over, the next case's box would mount on them.
const { resetDraftSyncers } = await import("@platform/lib/drafts");
afterEach(() => {
  chatRegistry().disposeAll();
  resetDraftSyncers();
});
type Attachment = import("./shots/types").Attachment;
type AttachApi = import("./ui/attachApi").AttachApi;

// ---- the server, cut down to what a booting PROJECT chat touches -----------
//
// A project (a folder whose `app.py` names an entry html) is the one target that
// gets a pane of its own — and a pane is what `annCapable` means, so nothing
// below can be armed without one.

interface RunCall {
  action: string;
  params: Record<string, string>;
}
const runs: RunCall[] = [];
let startError = "";
let appEntry: string | null = "/w/p/index.html";
/** `GET /api/capture`'s `sources`, so a test can be a machine with no mic. */
let audioSource: Record<string, unknown> = { audio: { available: true, reason: null } };
/** Set by `heldStart()` — the `start` request, parked until the test says go. */
let holdStart: Promise<void> | null = null;
let holdSend: Promise<void> | null = null;
let pollLive = false;
/** The poll names every `send` the chat has made in `inbox_taken` — the CLI's
 *  `command_lifecycle started` / `isReplay` echo for the page's own uuid. */
let pollTaken = false;
/** A `cancel` was posted: a `pollLive` run answers its next poll `done` —
 *  unless `stickyLive`, a stop that takes a while to land. */
let cancelled = false;
let stickyLive = false;
/** `send` answers nothing (the host is gone): the follow-up FAILS on its own. */
let failSend = false;
/** `send` answers `{error: refuseSend}` while set: a LIVE host turning it away. */
let refuseSend = "";
/** Hold only the Nth `send` (1-based); null holds every send while `holdSend` is set. */
let holdSendNth: number | null = null;
let sendCount = 0;
/** What `cancel` reports in `still_queued` (wire texts the CLI never read). */
let cancelStill: string[] = [];
/** Holds the `cancel` answer until released: the run can go idle first. */
let holdCancel: Promise<void> | null = null;
/** The live run's turn ends (polls answer done) until the next message arrives. */
let turnDone = false;
/** `live_host` / `live_run` answer only once this resolves: a live-run adoption that is slow to land. */
let holdLiveHost: Promise<void> | null = null;
/** What `/api/claude-sessions/history` answers (a reload's restore). */
let historyBody: Record<string, unknown> = { turns: [], live_run: "" };
/**
 * This suite's own sessionStorage, fresh for every test. Sent lines are
 * journalled per session id and every chat here runs as `s1`, so a store shared
 * across tests (or left on `globalThis` by another file in the same `bun test`
 * process) would bring one test's lines back as another's re-sends.
 */
const storeCells = new Map<string, string>();
let realSession: { had: boolean; was: unknown } = { had: false, was: undefined };

/** `/api/prefs` — the project queue's switch lives there (`queue.enabled`). */
let prefsBody: Record<string, unknown> = {};
/** Every body `/api/tasks/queue/admit` was asked with, and what it answers. The
 *  queue is the one road on which a send does not reach `/api/claude/agent` at all, so
 *  the ENTRY is where a queued round of notes has to be looked for. */
const admits: Array<Record<string, unknown>> = [];
let admitAnswer: Record<string, unknown> = { run: true };

const realFetch = globalThis.fetch;

function jsonRes(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function stubFetch(): void {
  (globalThis as { fetch: unknown }).fetch = async (
    input: unknown,
    init?: { body?: unknown },
  ): Promise<Response> => {
    const url = String(typeof input === "string" ? input : (input as { url: string }).url);
    if (url.startsWith("/api/fs/stat")) {
      return jsonRes({
        path: "/w/p",
        is_dir: true,
        templates: [{ mode: "claude", path: "/w/p/.claude/template.html" }],
      });
    }
    if (url === "/api/prefs") return jsonRes(prefsBody);
    if (url === "/api/tasks/queue/admit") {
      admits.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return jsonRes(admitAnswer);
    }
    // A34's boot probe (`captureSources`) — what this machine can record, asked
    // without prompting for permission.
    if (url === "/api/capture") return jsonRes({ sources: audioSource });
    // The mic itself: `captureAudio`'s native road (no `sources.client`), which
    // is what lets a test record a real walkthrough — the marks are then the
    // recorder's own writes, stamped with its clock.
    if (url === "/api/capture/start") {
      return jsonRes({
        id: "cap1",
        mode: "audio",
        path: "/w/p/.fused/walkthrough.wav",
        state: "recording",
        seconds: 0,
        maxSeconds: 600,
        jobId: "job1",
      });
    }
    if (url.startsWith("/api/claude-sessions/history")) return jsonRes(historyBody);
    if (url.startsWith("/api/tasks/changes")) return new Promise<Response>(() => {});
    if (url === "/api/claude/agent" || url === "/api/claude/app-entry") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
      // The pane's own decision: an entry makes this a PROJECT and gives the
      // chat a frame to annotate; `null` makes it an ordinary folder, which is
      // `enterNoPane`'s road (D239).
      if (url === "/api/claude/app-entry") {
        return jsonRes(appEntry ? { entry: appEntry, noun: "project" } : { entry: "" });
      }
      const action = String(body.action ?? "");
      runs.push({ action, params: body });
      if (action === "start" || action === "send") turnDone = false;
      if (action === "start") {
        // HOLDABLE, so a test can act inside the window between "the controller
        // took the message" and "the run is live" — where `status` is still
        // idle and PR #1074's lost follow-up lived.
        if (holdStart) return holdStart.then(() => jsonRes({ run_id: "r1" }));
        return jsonRes(startError ? { error: startError } : { run_id: "r1" });
      }
      if (action === "poll") {
        // `pollLive` keeps the run OPEN (a long reply streaming), so a line can
        // drain into it as a follow-up and a stop can land before the host
        // confirms it.
        if (pollLive && (!cancelled || stickyLive) && !turnDone) {
          return jsonRes({
            done: false,
            session_id: "s1",
            text: "",
            ...(pollTaken
              ? {
                  inbox_taken: runs
                    .filter((c) => c.action === "send")
                    .map((c) => c.params.client_uuid)
                    .filter(Boolean),
                }
              : {}),
          });
        }
        return jsonRes({ done: true, session_id: "s1", text: "ok" });
      }
      if (pollLive && (action === "live_host" || (action === "live_run" && holdLiveHost))) {
        if (holdLiveHost) return holdLiveHost.then(() => jsonRes({ run_id: "r1" }));
        return jsonRes({ run_id: "r1" });
      }
      if (pollLive && action === "send") {
        if (failSend) return jsonRes({});
        if (refuseSend) return jsonRes({ error: refuseSend });
        // HOLDABLE like `start`: the window between the inbox taking the bytes
        // and `{sent: true}` coming back is where an unconfirmed follow-up lives.
        sendCount += 1;
        const hold = holdSend && (holdSendNth === null || holdSendNth === sendCount);
        if (hold) return holdSend!.then(() => jsonRes({ sent: true }));
        return jsonRes({ sent: true });
      }
      if (action === "cancel") {
        cancelled = true;
        const answer = { cancelled: "r1", still_queued: cancelStill };
        if (holdCancel) return holdCancel.then(() => jsonRes(answer));
        return jsonRes(answer);
      }
      return jsonRes({});
    }
    return jsonRes({});
  };
}

// ---- the pipeline, patched IN PLACE (the attach suite's idiom) -------------

const API = ATTACH_API as unknown as Record<string, unknown>;
const patched = new Map<string, { had: boolean; was: unknown }>();

function patchApi(over: Partial<AttachApi>): void {
  for (const [k, v] of Object.entries(over)) {
    if (!patched.has(k)) patched.set(k, { had: k in API, was: API[k] });
    API[k] = v;
  }
}

function restoreApi(): void {
  for (const [k, snap] of patched) {
    if (snap.had) API[k] = snap.was;
    else delete API[k];
  }
  patched.clear();
}

let asFound: Record<string, unknown> = {};
/** Every overview the send path uploaded, so a test can see it took ONE. */
let overviews = 0;
/** What `attachCrops` answers with: the per-note crops of the overview. */
let crops: Attachment[] = [];
/** Everything `revoke` was handed — the overview's own road on a failed send. */
let revoked: Attachment[] = [];

// ---- Escape, which the shim's `document` cannot dispatch -------------------
//
// The shim's document has no-op listeners by design (it is not a DOM). The chat
// binds its Escape claim there, on the bubble phase, exactly as T does — so the
// handlers are collected here and called by hand, which is also the only way to
// assert the CLAIM ORDER (a handler that ran and did not preventDefault).

const keydowns: Array<(e: KeyboardEvent) => void> = [];
let realAdd: unknown;
let realRemove: unknown;
let realCreate: unknown;

function pressEscape(): { defaultPrevented: boolean } {
  const ev = {
    key: "Escape",
    target: null,
    defaultPrevented: false,
    preventDefault() {
      (this as { defaultPrevented: boolean }).defaultPrevented = true;
    },
  };
  for (const fn of [...keydowns]) fn(ev as unknown as KeyboardEvent);
  return ev;
}

/** ⌘↩ / Ctrl+↩ on the chat's own document, spelled for whichever platform the
 *  suite runs on: `isMod` is EXCLUSIVE, so a hard-coded `metaKey` would pass on
 *  a Mac and assert nothing in CI. */
function pressDoneChord(over: Record<string, unknown> = {}): {
  defaultPrevented: boolean;
} {
  const ev = {
    key: "Enter",
    metaKey: isMac,
    ctrlKey: !isMac,
    shiftKey: false,
    altKey: false,
    target: null,
    defaultPrevented: false,
    preventDefault() {
      (this as { defaultPrevented: boolean }).defaultPrevented = true;
    },
    ...over,
  };
  for (const fn of [...keydowns]) fn(ev as unknown as KeyboardEvent);
  return ev;
}

beforeEach(() => {
  storeCells.clear();
  historyBody = { turns: [], live_run: "" };
  const g = globalThis as { sessionStorage?: unknown };
  realSession = { had: Object.prototype.hasOwnProperty.call(g, "sessionStorage"), was: g.sessionStorage };
  g.sessionStorage = {
    getItem: (k: string) => storeCells.get(k) ?? null,
    setItem: (k: string, v: string) => void storeCells.set(k, String(v)),
    removeItem: (k: string) => void storeCells.delete(k),
  };
  // A shared prefs GET pinned by an earlier file's never-settling fetch stub
  // would starve the flag read this chat's send waits on.
  dropSharedPrefsRead();
  // The page-wide history cache would replay one case's `inbox_taken` into the next.
  sharedHistoryCache.clear();
  runs.length = 0;
  startError = "";
  appEntry = "/w/p/index.html";
  audioSource = { audio: { available: true, reason: null } };
  overviews = 0;
  crops = [];
  revoked = [];
  holdStart = null;
  holdSend = null;
  pollLive = false;
  pollTaken = false;
  failSend = false;
  refuseSend = "";
  holdSendNth = null;
  sendCount = 0;
  cancelStill = [];
  holdCancel = null;
  turnDone = false;
  holdLiveHost = null;
  cancelled = false;
  stickyLive = false;
  prefsBody = {};
  admits.length = 0;
  admitAnswer = { run: true };
  // PROCESS-GLOBAL, like the native flag beside it: left on, it would admit
  // every send in every suite that mounts a chat after this one.
  publishProjectQueueEnabled(false);
  keydowns.length = 0;
  asFound = { ...API };
  stubFetch();
  TARGET = targetRig();
  POP = popRig();
  swallowed = { prevented: 0, stopped: 0 };
  const doc = globalThis.document as unknown as Record<string, unknown>;
  realAdd = doc.addEventListener;
  realRemove = doc.removeEventListener;
  // THE CHAT'S OWN DOCUMENT, made buildable. `useAnnotations` treats a document
  // with no `createElement` as no document at all (its own first paragraph), and
  // that answer is right for the shim — but it also parks the composer, so the
  // click path this suite exists to drive would stop one call short. Restored in
  // `afterEach`, exactly as the listeners above are.
  realCreate = doc.createElement;
  doc.createElement = (tag: string) => elem(String(tag));
  doc.addEventListener = (type: string, fn: (e: KeyboardEvent) => void) => {
    if (type === "keydown") keydowns.push(fn);
  };
  doc.removeEventListener = (_type: string, fn: (e: KeyboardEvent) => void) => {
    const i = keydowns.indexOf(fn);
    if (i !== -1) keydowns.splice(i, 1);
  };
  patchApi({
    flash: () => () => {},
    filesFromPaste: (ev) =>
      (ev as { clipboardData?: unknown }).clipboardData ? [{ name: "shot.png" } as File] : [],
    attachFiles: async function* (files) {
      for (const f of files) {
        yield {
          id: "f1",
          kind: "image",
          view: "/shots/" + (f.name || "x"),
          name: f.name,
        } satisfies Attachment;
      }
    },
    attachPaths: () => [],
    attachPane: async () => ({ id: "pane1", kind: "pane", seat: "pane", view: "/shots/v.png" }),
    // The badged picture the annotations block tells the model to read.
    attachOverview: async () => {
      overviews += 1;
      return { id: "ov1", kind: "overview", view: "/shots/overview.png" } satisfies Attachment;
    },
    attachCrops: async () => crops,
    readDirs: () => ["/shots"],
    readDirsFor: () => ["/shots"],
    revoke: (a) => {
      if (a) revoked.push(a);
    },
    dragHasAttachment: (dt) => !!dt,
    pathsFromDrop: () => [],
  });
});

// ---- the framed app, and the composer node the renderer cannot build --------

interface Listener {
  type: string;
  fn: (e: unknown) => void;
  /** THE CAPTURE FLAG IS PART OF THE IDENTITY, which the real
   *  `removeEventListener` requires and this rig used to ignore: a teardown that
   *  passed the wrong flag would pass here and leak in the browser. Tracked the
   *  same way `ann/target.test.ts`'s registry tracks it, so the two rigs agree
   *  (PR3 review 2). */
  capture: boolean;
}

function isCapture(opt: unknown): boolean {
  if (opt === true) return true;
  if (!opt || typeof opt !== "object") return false;
  return !!(opt as { capture?: boolean }).capture;
}

/** ONE body object: `pathOf` walks `parentElement` until it reaches `doc.body`. */
const BODY = { tagName: "BODY", nodeType: 1 };

function elem(tag: string): Record<string, unknown> {
  const classes = new Set<string>();
  const node: Record<string, unknown> = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    id: "",
    type: "",
    hidden: false,
    innerHTML: "",
    textContent: "",
    className: "",
    dataset: {},
    style: {} as Record<string, string>,
    children: [] as unknown[],
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    setAttribute: () => {},
    append: (...kids: unknown[]) => {
      (node.children as unknown[]).push(...kids);
    },
    appendChild: (kid: unknown) => {
      (node.children as unknown[]).push(kid);
    },
    querySelector: () => null,
    addEventListener: () => {},
    removeEventListener: () => {},
    // `ui/fit.ts` prices text off an off-DOM canvas and memoizes the context for
    // the process: `null` is its own documented DOM-less answer.
    getContext: () => null,
  };
  return node;
}

/** The marked frame and the document inside it, with a real listener registry —
 *  this is what makes a dispatched click a dispatched click. */
function targetRig() {
  const listeners: Listener[] = [];
  const doc = {
    body: BODY,
    documentElement: { style: { cursor: "" } as { cursor: string } },
    defaultView: { scrollX: 0, scrollY: 0 } as unknown as Window,
    querySelector: () => null,
    addEventListener: (type: string, fn: (e: unknown) => void, opt?: unknown) => {
      listeners.push({ type, fn, capture: isCapture(opt) });
    },
    removeEventListener: (type: string, fn: (e: unknown) => void, opt?: unknown) => {
      const capture = isCapture(opt);
      const i = listeners.findIndex(
        (l) => l.type === type && l.fn === fn && l.capture === capture,
      );
      if (i !== -1) listeners.splice(i, 1);
    },
  } as unknown as Document;
  const frame = {
    tagName: "IFRAME",
    contentDocument: doc,
    contentWindow: { location: { href: "http://app.test/index.html" } },
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLIFrameElement;
  return {
    doc,
    frame,
    listeners,
    fire(type: string, e: Record<string, unknown>) {
      for (const l of [...listeners]) if (l.type === type) l.fn(e);
    },
  };
}

/** The card. Only its textarea, its style and its classList are ever read. */
function popRig() {
  const ta = { value: "", placeholder: "", focus: () => {}, setSelectionRange: () => {} };
  const classes = new Set<string>();
  const pop = {
    ownerDocument: globalThis.document,
    style: { display: "none" } as Record<string, string>,
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    querySelector: (sel: string) => (sel === "textarea" ? ta : null),
    contains: () => false,
    getRootNode: () => null,
  };
  return { pop: pop as unknown as HTMLElement, ta };
}

/** An element in the app, with a resolvable id. */
function appEl(id = "send", text = "Send") {
  return {
    tagName: "BUTTON",
    id,
    nodeType: 1,
    textContent: text,
    children: [],
    previousElementSibling: null,
    parentElement: BODY,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 40, height: 20 }),
    closest: () => null,
  } as unknown as Element;
}

let TARGET = targetRig();
let POP = popRig();
/** What the app's own handler would have seen — A11's swallow, observed. */
let swallowed = { prevented: 0, stopped: 0 };

const mounted: Array<ReturnType<typeof create>> = [];
afterEach(() => {
  for (const r of mounted.splice(0)) act(() => r.unmount());
  publishProjectQueueEnabled(false);
  (globalThis as { fetch: unknown }).fetch = realFetch;
  const doc = globalThis.document as unknown as Record<string, unknown>;
  doc.addEventListener = realAdd;
  doc.removeEventListener = realRemove;
  if (realCreate === undefined) delete doc.createElement;
  else doc.createElement = realCreate;
  restoreApi();
  const g = globalThis as { sessionStorage?: unknown };
  if (realSession.had) g.sessionStorage = realSession.was;
  else delete g.sessionStorage;
  expect(Object.keys(API).sort()).toEqual(Object.keys(asFound).sort());
  for (const k of Object.keys(asFound)) expect(API[k]).toBe(asFound[k]);
});

const baseProps = {
  file: "/w/p",
  chatOnly: false,
  compact: false,
  peek: false,
  autoFocus: false,
} as const;

async function settle(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((done) => setTimeout(done, ms));
  });
}

/** The annotate target this suite mounts with. Overridable, because "no pane"
 *  means no HOST mark either — the strip follows the target, not the layout, so
 *  a rig that kept handing out a marked frame would keep the seats alive in the
 *  one test whose whole subject is a folder that has nothing to annotate. */
type Target = () => HTMLIFrameElement | null;

async function mountChat(seed: Record<string, string> = {}, target?: Target) {
  const params = createMemoryParamsStore();
  params.set(seed);
  const annotateTarget: Target = target ?? (() => TARGET.frame);
  let r!: ReturnType<typeof create>;
  await act(async () => {
    r = create(
      <ClaudeChat {...baseProps} params={params} annotateTarget={annotateTarget} />,
    );
  });
  mounted.push(r);
  // Two settles: the agent-dir stat, then the pane's own `app.py` decision.
  await settle();
  await settle();
  return { r, params };
}

type Chat = Awaited<ReturnType<typeof mountChat>>["r"];

function byClass(r: Chat, cls: string) {
  return r.root.findAll(
    (n) =>
      typeof n.type === "string" &&
      String((n.props as { className?: string }).className ?? "")
        .split(" ")
        .includes(cls),
  );
}

/** The Comment seat in the `#anncta` strip. */
function commentSeat(r: Chat) {
  return byClass(r, "c-annbtn")[0]!;
}

/** The annotation chips, in row order (`.c-annchip` minus the screenshots'). */
function annChips(r: Chat) {
  return byClass(r, "c-annchip").filter(
    (n) =>
      !String((n.props as { className?: string }).className ?? "")
        .split(" ")
        .includes("c-shotchip"),
  );
}

function rootClass(r: Chat): string {
  return String((byClass(r, "chat-root")[0]!.props as { className: string }).className);
}

const started = () => runs.filter((c) => c.action === "start");

/**
 * ONE NOTE, MADE BY A CLICK — the real road, end to end.
 *
 * A click on NOTHING — narration about whitespace, layout, or something missing
 * — which is a point note, the kind these tests assert about (the crosshair
 * badge, `kind: "point"`). A click on an element is the other road; the test
 * below drives that one. The card is bound here because the renderer cannot
 * build it, and the commit stands in for the Enter key on a node that does not
 * exist.
 */
function makeNote(content: string): void {
  const ann = annotationsForTests();
  if (!ann) throw new Error("no annotation subsystem mounted");
  ann.bindPop(POP.pop);
  clickInApp(BODY as unknown as Element);
  POP.ta.value = content;
  ann.popHandlers.commit(content);
}

/** A capture-phase click on an element inside the framed app. */
function clickInApp(el: Element = appEl()): void {
  TARGET.fire("click", {
    target: el,
    clientX: 40,
    clientY: 60,
    altKey: false,
    preventDefault() {
      swallowed.prevented += 1;
    },
    stopPropagation() {
      swallowed.stopped += 1;
    },
  });
}

// ---- the strip's arm, and the nav lock it takes ---------------------------

test("arming Comment presses the seat and LOCKS the chat", async () => {
  const { r, params } = await mountChat();
  const seat = commentSeat(r);
  // At rest: pressable, and nothing about the chat is locked.
  expect(seat.props["aria-pressed"]).toBe("false");
  expect(seat.props.disabled).toBe(false);
  expect(rootClass(r)).not.toContain("annlock");

  await act(async () => seat.props.onClick());
  await settle();

  expect(commentSeat(r).props["aria-pressed"]).toBe("true");
  // T:7490 — the armed seat's tooltip says what the click will do, which is
  // SEND, and names both ways out.
  expect(String(commentSeat(r).props.title)).toContain("send the notes and finish");
  // T:1466 — a mode holds the reader on THIS chat: the notes are about the app
  // beside it, and ← Chats would carry them off to a chat they are not about.
  expect(rootClass(r)).toContain("annlock");
  // THE ONE PARAM WRITER is the mode machine, and it wrote (T:7761).
  expect(params.get("annmode")).toBe("1");

  // And the camera beside it is inert while a round is armed — spoken, not only
  // dimmed by the stylesheet (T:320, `seatsAria`).
  expect(byClass(r, "c-viewshot")[0]!.props["aria-disabled"]).toBe("true");
});

test("DELETING THE TASK disarms the mode before it navigates (P3-09, T:13371)", async () => {
  // T:13371-13375's own words: back-to-chats "REFUSES while a comment mode
  // holds the reader here (annNavLocked) — and a page must not stay on a
  // transcript that no longer exists". So the erase drops the mode FIRST, the
  // way its own discard path does. Without it, deleting the task left pins over
  // a pane whose conversation is gone and a nav lock refusing the very
  // navigation the delete was supposed to make.
  const { r, params } = await mountChat();
  await act(async () => commentSeat(r).props.onClick());
  await settle();
  makeNote("this row is wrong");
  await settle();
  expect(annotationsForTests()!.armed).toBe(true);
  expect(rootClass(r)).toContain("annlock");
  expect(params.get("annmode")).toBe("1");

  // The menu's erase, straight at the seam `Kebab` calls (the confirm and the
  // delete itself are `Kebab`'s own tests).
  const erased = r.root.findAll(
    (n) => typeof (n.props as { onErased?: unknown }).onErased === "function",
  )[0]!;
  await act(async () => (erased.props as { onErased(id: string): void }).onErased("s1"));
  await settle();

  // The mode is off, the lock with it, and the param says so — `set(false)` is
  // T's three lines (`annSetMode(false); annBusyHold = false; annNavLock()`).
  expect(annotationsForTests()!.armed).toBe(false);
  expect(rootClass(r)).not.toContain("annlock");
  expect(params.get("annmode")).toBe("0");
  // …and the navigation it was blocking actually happened: the landing is back.
  expect(byClass(r, "c-home")).toHaveLength(1);
});

test("the locked ← Chats SAYS WHY, in the title and in its accessible name", async () => {
  // T:6896 writes exactly this sentence onto `#back.title` while the lock holds
  // and clears it on unlock. It goes into the accessible NAME too, because
  // `disabled` takes the button out of tab order — a hover-only answer is no
  // answer for a control the keyboard can no longer land on, and a dead way out
  // that will not say why is the worst of the refusal faces.
  //
  // Back is only in the head once there is a chat to leave, so this sends
  // first (the landing has no way back). The shared head's lead (TaskHead)
  // says the sentence in its hint.
  const { r } = await mountChat();
  await typeInBox(r, "hello");
  await pressEnterInBox(r);
  await settle();

  const back = () => backButton(r);
  expect(back().props.disabled).toBeFalsy();
  expect(back().props["aria-label"]).toBe("Back to chats");

  await act(async () => commentSeat(r).props.onClick());
  await settle();

  expect(back().props.disabled).toBe(true);
  expect(back().props["data-hint"]).toBe(NAV_LOCKED_REASON);
  expect(String(back().props["aria-label"])).toContain(NAV_LOCKED_REASON);
  expect(String(back().props["aria-label"])).toContain("Back to chats");

  // …and it is given back, sentence and all, when the mode goes.
  await act(async () => commentSeat(r).props.onClick());
  await settle();
  expect(back().props.disabled).toBeFalsy();
  expect(back().props["aria-label"]).toBe("Back to chats");
});

/** The shared head's ← Back to chats (TaskHead's lead). */
function backButton(r: ReactTestRenderer): ReactTestInstance {
  return r.root.find(
    (n) =>
      typeof n.type === "string" &&
      String(n.props.className ?? "").includes("task-head-lead") &&
      String(n.props["aria-label"] ?? "").startsWith("Back to chats"),
  );
}

// ---- a note becomes a chip in the tray's own row --------------------------

test("a point note rides the attachment tray as a chip, and its ✕ takes it back off", async () => {
  const { r } = await mountChat();
  await act(async () => commentSeat(r).props.onClick());
  await settle();
  expect(annChips(r)).toHaveLength(0);

  await act(async () => makeNote("make this bigger"));
  await settle();

  const chips = annChips(r);
  expect(chips).toHaveLength(1);
  // The badge letter is the note's position in the WHOLE list, and a POINT note
  // leads with the crosshair so the two kinds read apart unopened (T:6993).
  const label = chips[0]!.findAll(
    (n) => typeof n.type === "string" && n.props.className === "c-pinlbl",
  )[0]!;
  expect(String(label.props.children)).toBe("⌖A");
  // THE ATTACHMENT CHIP'S PILL, DOWN TO THE MARKUP (P3R1-2): one `.c-chip-door`
  // button carrying the glyph slot and the words, with `.c-chip-x` as its only
  // sibling — so `styles/composer.css`'s one chip block dresses both kinds and
  // the ✕ is the same borderless hover control on each.
  const door = chips[0]!.findAll(
    (n) => typeof n.type === "string" && n.props.className === "c-chip-door",
  );
  expect(door).toHaveLength(1);
  expect(door[0]!.type).toBe("button");
  expect(
    door[0]!.findAll((n) => typeof n.type === "string" && n.props.className === "c-pinlbl"),
  ).toHaveLength(1);
  expect(
    door[0]!.findAll((n) => typeof n.type === "string" && n.props.className === "c-txt"),
  ).toHaveLength(1);
  expect(door[0]!.props.title).toBe("make this bigger — click to edit");
  // The note's WORDS are in the accessible name too, not just the letter — an
  // `aria-label` replaces the name, and "Note A — click to edit" for every chip
  // in the row tells a reader nothing apart (Bugbot, PR #1074).
  expect(door[0]!.props["aria-label"]).toBe("Note A: make this bigger — click to edit");
  // Notes alone are sendable, with no words at all (T:17903) — which is what ✓
  // Done's whole gesture is.
  expect(r.root.findByType("form")).toBeTruthy();

  // The ✕ (T:7009) — the attachment chip's `.c-chip-x`, which is the pill both
  // kinds of chip now share down to the markup (P3R1-2).
  const drop = chips[0]!.findAll(
    (n) => typeof n.type === "string" && n.props.className === "c-chip-x",
  )[0]!;
  expect(drop.props["aria-label"]).toBe("Remove note A");
  await act(async () => drop.props.onClick());
  await settle();
  expect(annChips(r)).toHaveLength(0);
});

test("a click on an ELEMENT inside the framed app is swallowed and becomes a note", async () => {
  // THE BLOCKER'S OWN TEST, at the integration level: the mode armed, a click
  // dispatched into the framed document, and nothing else touched. It used to
  // reach nothing at all — the seven listeners were never attached, so the click
  // ran the app's own handler instead and no composer, pin or chip appeared.
  const { r } = await mountChat();
  await act(async () => commentSeat(r).props.onClick());
  await settle();

  const ann = annotationsForTests()!;
  ann.bindPop(POP.pop);
  await act(async () => clickInApp(appEl("freq", "Frequency")));
  await settle();

  // A11: annotate mode exists to point AT controls without triggering them.
  expect(swallowed.prevented).toBe(1);
  expect(swallowed.stopped).toBe(1);
  // The composer opened on the clicked element, aimed rather than parked.
  expect(POP.pop.style.display).toBe("block");
  expect(POP.ta.placeholder).toBe("What about this element?");

  POP.ta.value = "this input is too wide";
  await act(async () => ann.popHandlers.commit(POP.ta.value));
  await settle();

  // The note carries the anchor the CLICK built — the element's id, its tag and
  // the digest the `<annotations>` stanza prints.
  const note = annotationsForTests()!.annotations[0]!;
  expect(note.content).toBe("this input is too wide");
  expect(note.anchorId).toBe("freq");
  expect(note.tag).toBe("button");
  expect(note.text).toBe("Frequency");
  // And it is a chip in the tray, with the element badge (no crosshair).
  const chips = annChips(r);
  expect(chips).toHaveLength(1);
  const label = chips[0]!.findAll(
    (n) => typeof n.type === "string" && n.props.className === "c-pinlbl",
  )[0]!;
  expect(String(label.props.children)).toBe("A");
});

test("a click in the framed app while DISARMED is the app's own", async () => {
  const { r } = await mountChat();
  annotationsForTests()!.bindPop(POP.pop);
  await act(async () => clickInApp(appEl()));
  await settle();
  // Not swallowed, no note: the mode is the gate, and toggling it off is how the
  // reader gets their app back.
  expect(swallowed.prevented).toBe(0);
  expect(annotationsForTests()!.annotations).toHaveLength(0);
  expect(annChips(r)).toHaveLength(0);
});

test("A34: a machine that cannot record gets NO mic seat", async () => {
  // T:7788's boot probe. "Absent beats dead" — the same rule the camera follows:
  // a seat that could only ever alert is worse than no seat, and this one was
  // never probed at all, so it showed on every machine.
  const withMic = await mountChat();
  expect(byClass(withMic.r, "c-annrec")).toHaveLength(1);

  audioSource = {
    audio: { available: false, reason: "this browser cannot record" },
  };
  const without = await mountChat();
  await settle();
  expect(byClass(without.r, "c-annrec")).toHaveLength(0);
  // The rest of the strip is untouched: commenting and screenshots need no mic.
  expect(byClass(without.r, "c-annbtn")).toHaveLength(1);
  expect(byClass(without.r, "c-viewshot")).toHaveLength(1);
});

test("a probe that cannot be answered KEEPS the mic seat", async () => {
  audioSource = {}; // no `audio` key at all: not a no
  const { r } = await mountChat();
  await settle();
  expect(byClass(r, "c-annrec")).toHaveLength(1);
});

test("and it SAYS WHY the seat went, in the reason the probe gave", async () => {
  // T:7801 — `console.warn("spoken walkthroughs unavailable:", src.audio.reason
  // || "")`. The reason is CP-11's and it names a browser that CAN record, so a
  // reader with no seat has the console to go on. Swallowing it left "the
  // feature is missing" indistinguishable from "the feature is broken".
  const said: unknown[][] = [];
  const realWarn = console.warn;
  console.warn = (...a: unknown[]) => said.push(a);
  try {
    audioSource = { audio: { available: false, reason: "this browser cannot record" } };
    await mountChat();
    await settle();
    const line = said.find((a) => String(a[0]).includes("spoken walkthroughs unavailable"));
    expect(line).toBeDefined();
    expect(line![1]).toBe("this browser cannot record");

    // A refusal with no reason still says the seat went, with an empty tail
    // rather than "undefined".
    said.length = 0;
    audioSource = { audio: { available: false } };
    await mountChat();
    await settle();
    expect(
      said.find((a) => String(a[0]).includes("spoken walkthroughs unavailable")),
    ).toEqual(["spoken walkthroughs unavailable:", ""]);

    // And a machine that CAN record says nothing at all.
    said.length = 0;
    audioSource = { audio: { available: true, reason: null } };
    await mountChat();
    await settle();
    expect(
      said.some((a) => String(a[0]).includes("spoken walkthroughs unavailable")),
    ).toBe(false);
  } finally {
    console.warn = realWarn;
  }
});

test("the boot probe closes the native-still road, so an XO arm can prompt", async () => {
  // T:7840-7847 sets `shotNativeOff` from `screenshot.available === false` at
  // BOOT; native only ever learned it from a live 409. T:7688 then reads it on
  // the arm — `if (annOn && annXO && shotNativeOff) annXOStreamGet()` — which is
  // the one moment carrying the user activation `getDisplayMedia` needs. Gated
  // on a 409 that had not happened, that branch was false on the first arm and
  // the first cross-origin walkthrough silently produced no pictures.
  resetNativeOffForTests();
  audioSource = {
    audio: { available: true, reason: null },
    screenshot: { available: false, reason: "no still on this platform" },
  };
  await mountChat();
  await settle();
  expect(isNativeOff()).toBe(true);
});

// ---- the send path -------------------------------------------------------

test("a send carries the <annotations> block and the badged overview FIRST", async () => {
  const { r } = await mountChat();
  await act(async () => commentSeat(r).props.onClick());
  await settle();
  await act(async () => makeNote("this button is too small"));
  await settle();
  // One of the user's own pictures too, so the ORDER inside the pictures block
  // is observable: the overview is the one every annotation row refers to
  // (T:16549).
  const box = r.root.findByType("textarea");
  await act(async () => {
    box.props.onPaste({ clipboardData: {}, preventDefault: () => {} });
  });
  await settle();

  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(30);

  expect(started()).toHaveLength(1);
  const message = started()[0]!.params.message;
  expect(message).toContain("<" + ANN_TAG + ">");
  // The note's words, and the letter the badge burned in.
  expect(message).toContain("this button is too small");
  expect(message).toContain("**A**");
  // ONE picture of the whole pane, taken once.
  expect(overviews).toBe(1);
  expect(message).toContain("<" + PANE_SHOT_TAG + ">");
  expect(message.indexOf("/shots/overview.png")).toBeGreaterThan(-1);
  expect(message.indexOf("/shots/overview.png")).toBeLessThan(
    message.indexOf("/shots/shot.png"),
  );
  // T:10449's reading order: the pictures, then the notes about them, then the
  // typed text. `composeBlocks` is what makes that true whoever emitted them.
  expect(message.indexOf("<" + PANE_SHOT_TAG + ">")).toBeLessThan(
    message.indexOf("<" + ANN_TAG + ">"),
  );

  // T:16064 — the send took them: the chips go with the message, and the run
  // ending cleanly RESOLVES them for good (T:10608, `onRunEnded`).
  expect(annChips(r)).toHaveLength(0);
  expect(annotationsForTests()!.annotations).toHaveLength(0);
});

test("a send that never launched gives the notes back and revokes the overview", async () => {
  // The overview is the page's own picture of a pane that has since moved on, so
  // it is REVOKED where the user's own pictures are handed back — they were
  // attached deliberately and may not be retakeable (T:16698-16708).
  startError = "no session";
  const { r } = await mountChat();
  await act(async () => commentSeat(r).props.onClick());
  await settle();
  await act(async () => makeNote("this one came back"));
  await settle();

  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(30);

  expect(started()).toHaveLength(1);
  // Pending again, so the chip is back and ✓ Done can send it a second time.
  expect(annChips(r)).toHaveLength(1);
  expect(annotationsForTests()!.annotations[0]!.sent).toBe(0);
  expect(revoked.map((a) => a.kind)).toContain("overview");
});

test("each note's crop rides right after the overview, named for its note", async () => {
  crops = [
    { id: "c1", kind: "crop", view: "/shots/note-a.png", name: "crop around note A" },
  ];
  const { r } = await mountChat();
  await act(async () => commentSeat(r).props.onClick());
  await settle();
  await act(async () => makeNote("this button is too small"));
  await settle();
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(30);

  const message = started()[0]!.params.message;
  const overviewAt = message.indexOf("/shots/overview.png");
  const cropAt = message.indexOf("/shots/note-a.png");
  expect(overviewAt).toBeGreaterThan(-1);
  expect(cropAt).toBeGreaterThan(overviewAt);
  expect(message).toContain('"name":"crop around note A"');
});

test("a send that never launched revokes the crops with the overview", async () => {
  startError = "no session";
  crops = [{ id: "c1", kind: "crop", view: "/shots/note-a.png", name: "crop around note A" }];
  const { r } = await mountChat();
  await act(async () => commentSeat(r).props.onClick());
  await settle();
  await act(async () => makeNote("this one came back"));
  await settle();
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(30);

  expect(revoked.map((a) => a.kind)).toEqual(expect.arrayContaining(["overview", "crop"]));
});

// ---- Escape ---------------------------------------------------------------

test("Escape in comment mode DISCARDS the round, and claims the press", async () => {
  // Akshil, 2026-09-06 ("I press escape, it doesn't discard it"): Esc in a typed
  // comment mode is CANCEL — this round's unsent notes go, not just the mode.
  const { r } = await mountChat();
  await act(async () => commentSeat(r).props.onClick());
  await settle();
  await act(async () => makeNote("never mind"));
  await settle();
  expect(annChips(r)).toHaveLength(1);

  let ev: { defaultPrevented: boolean } = { defaultPrevented: false };
  await act(async () => {
    ev = pressEscape();
  });
  await settle();

  expect(annChips(r)).toHaveLength(0);
  expect(commentSeat(r).props["aria-pressed"]).toBe("false");
  expect(rootClass(r)).not.toContain("annlock");
  // Claimed, so the host's own Esc (TaskPeek's close) does not act on the same
  // press — the whole point of the order at T:15956.
  expect(ev.defaultPrevented).toBe(true);
});

test("Escape with nothing armed is the HOST's press, not this chat's", async () => {
  const { r } = await mountChat();
  await act(async () => {
    pressEscape();
  });
  await settle();
  // Nothing to claim and nothing broken: the seat is still at rest.
  expect(commentSeat(r).props["aria-pressed"]).toBe("false");
});

// ---- ⌘↩ -------------------------------------------------------------------

test("⌘↩ in comment mode is ✓ Done — the round goes, and the press is claimed", async () => {
  // Akshil, 2026-09-17: ✓ Done was a click and only a click, while the note the
  // reader has just typed leaves them at the keyboard.
  const { r } = await mountChat();
  await act(async () => commentSeat(r).props.onClick());
  await settle();
  await act(async () => makeNote("this button is too small"));
  await settle();
  expect(annChips(r)).toHaveLength(1);

  let ev: { defaultPrevented: boolean } = { defaultPrevented: false };
  await act(async () => {
    ev = pressDoneChord();
  });
  await settle(30);

  // The same three things the button does: send, disarm, hand the nav lock back.
  expect(started()).toHaveLength(1);
  expect(started()[0]!.params.message).toContain("this button is too small");
  expect(commentSeat(r).props["aria-pressed"]).toBe("false");
  expect(rootClass(r)).not.toContain("annlock");
  expect(ev.defaultPrevented).toBe(true);
});

test("⌘↩ STRAIGHT FROM THE OPEN CARD sends the note the reader never saved", async () => {
  // THE GESTURE THE BUG WAS FOUND IN (Akshil, 2026-09-17): "i had comment open
  // and i typed comment and i directly pressed [cmd+]enter". No Enter first, so
  // the note exists only in the card until `done()` commits it — and the send
  // it then asks for happens in the SAME microtask, before any paint.
  const { r } = await mountChat();
  await act(async () => commentSeat(r).props.onClick());
  await settle();
  const ann = annotationsForTests()!;
  ann.bindPop(POP.pop);
  clickInApp(BODY as unknown as Element);
  await settle();
  POP.ta.value = "this button is too small";

  await act(async () => {
    pressDoneChord();
  });
  await settle(30);

  // It went, words and all — and the round is finished, not stranded.
  expect(started()).toHaveLength(1);
  expect(started()[0]!.params.message).toContain("this button is too small");
  expect(annChips(r)).toHaveLength(0);
  expect(commentSeat(r).props["aria-pressed"]).toBe("false");
});

test("a ⌘↩ the chat CANNOT take keeps the round armed, with the chips standing", async () => {
  // `set(false)` used to run whether or not anything was sent, so every road on
  // which the composer refuses — a send already out, a pending scheduled
  // message, an upload in flight — ended with the mode gone and the notes
  // sitting as chips nobody had been handed (Akshil, 2026-09-17).
  const open = heldStart();
  const { r } = await mountChat();
  // A first message, parked mid-`start`: the send window's latch is closed, so
  // the composer refuses everything until it opens.
  await typeInBox(r, "first message");
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle();
  expect(started()).toHaveLength(1);

  await act(async () => commentSeat(r).props.onClick());
  await settle();
  await act(async () => makeNote("and this label is wrong"));
  await settle();

  await act(async () => {
    pressDoneChord();
  });
  await settle();

  // NOTHING WAS SENT — and nothing was lost either: the mode, the lock and the
  // chip are all still here, so the next ⌘↩ is the retry.
  expect(started()).toHaveLength(1);
  expect(annChips(r)).toHaveLength(1);
  expect(commentSeat(r).props["aria-pressed"]).toBe("true");
  expect(rootClass(r)).toContain("annlock");
  // …and the reader is told, rather than left to notice.
  expect(JSON.stringify(r.toJSON())).toContain("Your notes were not sent");

  // The door opens, the same press finishes the round.
  await act(async () => open());
  await settle(30);
  await act(async () => {
    pressDoneChord();
  });
  await settle(30);
  expect(started()).toHaveLength(2);
  expect(started()[1]!.params.message).toContain("and this label is wrong");
  expect(commentSeat(r).props["aria-pressed"]).toBe("false");
  expect(annChips(r)).toHaveLength(0);
});

test("⌘↩ with nothing armed is nobody's press", async () => {
  const { r } = await mountChat();
  let ev: { defaultPrevented: boolean } = { defaultPrevented: false };
  await act(async () => {
    ev = pressDoneChord();
  });
  await settle();
  // Unclaimed, so whatever owns the chord outside annotate mode still gets it.
  expect(ev.defaultPrevented).toBe(false);
  expect(started()).toHaveLength(0);
  expect(commentSeat(r).props["aria-pressed"]).toBe("false");
});

// ---- enterNoPane ---------------------------------------------------------

test("enterNoPane drops the notes a bookmark's param brought in", async () => {
  // A live bug found by opening a FOLDER url that still carried an old
  // bookmark's `annotations`: the boot had already painted a chip per composer
  // from the param, and the `noPane` early-return froze it there — a chip
  // showing a note that cannot be sent (`enterNoPane` steps 1a/1b).
  appEntry = null; // an ordinary folder: no pane, ever
  const { r, params } = await mountChat(
    {
      annotations: JSON.stringify([
        { id: "n1", content: "from an old bookmark", createdAt: 1, kind: "point", x: 1, y: 2 },
      ]),
    },
    // …and no host mark either, which is what "nothing to annotate" means once
    // the strip follows the TARGET rather than the layout: a host still holding
    // up a marked app frame is a target, folder url or not.
    () => null,
  );
  await settle();

  expect(annChips(r)).toHaveLength(0);
  expect(annotationsForTests()!.annotations).toHaveLength(0);
  // The seats are gone with the pane they act on — HIDDEN, not disabled.
  expect(byClass(r, "c-annbtn")).toHaveLength(0);
  // And the URL is left ALONE: deleting the param would break the bookmark's
  // round trip for the day that folder becomes an app.
  expect(params.get("annotations")).toContain("from an old bookmark");
});

// ---- the narrow view's disarm --------------------------------------------

test("arriving in the narrow CHAT view disarms the mode", async () => {
  // T:8940 — the toggle that would undo the mode is hidden in that view, and an
  // armed mode behind a hidden toggle keeps the frame's capture-phase click
  // swallower live over a document the user cannot see.
  const win = globalThis.window as unknown as Record<string, unknown>;
  const realMatch = win.matchMedia;
  win.matchMedia = () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  });
  try {
    const { r, params } = await mountChat();
    // Boot lands on the chat view and must NOT disarm — a URL carrying an
    // explicit `annmode=1` belongs to the wide layout too.
    await act(async () => params.set({ paneview: "preview" }));
    await settle();
    await act(async () => commentSeat(r).props.onClick());
    await settle();
    expect(commentSeat(r).props["aria-pressed"]).toBe("true");

    await act(async () => params.set({ paneview: "chat" }));
    await settle();

    // The mode is off — and the SEAT ITSELF is gone (T:3822 `body.view-chat
    // #annbtn { display: none }`), which is the stronger half of the same rule:
    // the disarm-on-arrival covers only arriving, so absence is what stops a
    // FRESH arm afterwards, keyboard included.
    expect(byClass(r, "c-annbtn")).toHaveLength(0);
    expect(annotationsForTests()!.armed).toBe(false);
    expect(rootClass(r)).not.toContain("annlock");
  } finally {
    win.matchMedia = realMatch;
  }
});

test("the narrow CHAT view takes the Comment seat away, and Preview gives it back", async () => {
  // T:3822/3823 hide the two seats whose pane is parked off screen there — the
  // camera has nothing to photograph, Comment has nothing to pin onto — while
  // Annotate stays, because a spoken walkthrough is about the app the reader is
  // describing rather than about what is on screen at the moment.
  const win = globalThis.window as unknown as Record<string, unknown>;
  const realMatch = win.matchMedia;
  win.matchMedia = () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  });
  try {
    const { r, params } = await mountChat();
    await act(async () => params.set({ paneview: "chat" }));
    await settle();
    expect(byClass(r, "c-annbtn")).toHaveLength(0);
    // THE CAMERA STAYS (visual pass 2, FIX-18): T:3823's own rule loses on
    // specificity and legacy renders `#viewshot` here — measured live, 106px at
    // a 736px pane — and the owner's rule is identical UX. The pane is parked,
    // not unmounted, so the picture it takes is real.
    expect(byClass(r, "c-viewshot")).toHaveLength(1);
    // The walkthrough seat is NOT taken away either.
    expect(byClass(r, "c-annrec").length).toBeGreaterThan(0);

    await act(async () => params.set({ paneview: "preview" }));
    await settle();
    expect(byClass(r, "c-annbtn")).toHaveLength(1);
    expect(byClass(r, "c-viewshot")).toHaveLength(1);
  } finally {
    win.matchMedia = realMatch;
  }
});

// ---- the send WINDOW: the capture is async, and it is one door ------------
//
// `beginSend` photographs the pane before the wire can be composed, so a send
// that carries notes is async before the controller has heard of it. Both tests
// below hold the shutter open by hand and act inside that window, which is
// where PR #1074's two send-path findings lived.

/** An `attachOverview` that will not answer until the test says so. */
function heldShutter(): () => void {
  let open!: () => void;
  const held = new Promise<void>((resolve) => {
    open = resolve;
  });
  patchApi({
    attachOverview: async () => {
      overviews += 1;
      await held;
      return { id: "ov1", kind: "overview", view: "/shots/overview.png" } satisfies Attachment;
    },
  });
  return open;
}

function typeInBox(r: Chat, value: string): Promise<void> {
  return act(async () => {
    r.root.findByType("textarea").props.onChange({ currentTarget: { value } });
  });
}

/** What is in the composer's box right now. */
function boxValue(r: Chat): string {
  return String(r.root.findByType("textarea").props.value ?? "");
}

function pressEnterInBox(r: Chat): Promise<void> {
  return act(async () => {
    r.root
      .findByType("textarea")
      .props.onKeyDown({ key: "Enter", shiftKey: false, preventDefault() {} });
  });
}

async function armedWithANote(content = "this button is too small") {
  const rig = await mountChat();
  await act(async () => commentSeat(rig.r).props.onClick());
  await settle();
  await act(async () => makeNote(content));
  await settle();
  return rig;
}

test("two rapid submits are ONE send, and the delivered one keeps its notes", async () => {
  // Nothing used to hold the door while the overview was being taken: the
  // second Enter started a second `beginSend`, the controller refused ITS
  // `sendMessage` out loud, and that hand-back was read by the FIRST send —
  // already delivered — as its own failure. It unmarked the notes the agent had
  // been given and revoked their picture (Bugbot, PR #1074).
  const open = heldShutter();
  const { r } = await armedWithANote();
  await typeInBox(r, "have a look at this");

  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  // ...and the second press, INSIDE the first send's capture window.
  await pressEnterInBox(r);
  // Nothing has been dispatched yet — which is exactly why the window needs a
  // door of its own.
  expect(started()).toHaveLength(0);

  await act(async () => open());
  await settle(30);

  // ONE start, ONE picture, and the notes went with it: not handed back, not
  // revoked, and resolved by the run that ended cleanly.
  expect(started()).toHaveLength(1);
  expect(overviews).toBe(1);
  expect(revoked).toHaveLength(0);
  expect(annChips(r)).toHaveLength(0);
  expect(annotationsForTests()!.annotations).toHaveLength(0);
  const message = started()[0]!.params.message;
  expect(message).toContain("have a look at this");
  expect(message).toContain("this button is too small");
});

test("the typed words are in the transcript WHILE the picture is taken, and once", async () => {
  // The composer clears its box on the keystroke and the controller's own
  // bubble only goes up inside `sendMessage`, so for the width of the capture
  // the message was NOWHERE and read as dropped (Bugbot, PR #1074).
  const open = heldShutter();
  const { r } = await armedWithANote();
  await typeInBox(r, "look at the header");
  const bubbles = () => byClass(r, "bubble").map((n) => String(n.props["data-raw"]));

  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });

  // Mid-capture: the box is empty, and the words are in the log.
  expect(r.root.findByType("textarea").props.value).toBe("");
  expect(bubbles()).toEqual(["look at the header"]);

  await act(async () => open());
  await settle(30);

  // The send's own bubble ADOPTED that row rather than adding a second. Its
  // note now rides the bubble too: the typed words, then the comment.
  const words = (n: unknown): string =>
    typeof n === "string"
      ? n
      : n && typeof n === "object"
        ? // The typed words are RENDERED markdown now: read the html back as text.
          ((n as { props?: { dangerouslySetInnerHTML?: { __html: string } } }).props?.dangerouslySetInnerHTML?.__html ?? "")
            .replace(/<[^>]+>/g, "")
            .trim() + ((n as { children?: unknown[] }).children ?? []).map(words).join("")
        : "";
  expect(byClass(r, "bubble").map(words)).toEqual(["look at the header" + "this button is too small"]);
  expect(started()).toHaveLength(1);
});

test("a send that never launched takes its optimistic bubble back down", async () => {
  startError = "no session";
  const { r } = await armedWithANote("this one came back");
  await typeInBox(r, "words with nothing behind them");
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(30);

  // The controller drops the row it adopted, so a failed send leaves no bubble
  // pretending the agent was told anything.
  expect(byClass(r, "bubble")).toHaveLength(0);
  // And the round is pending again, exactly as the wordless road already was.
  expect(annChips(r)).toHaveLength(1);
  expect(annotationsForTests()!.annotations[0]!.sent).toBe(0);
});

// ---- the start window: taken, but not yet live ----------------------------

/** A `start` that will not answer until the test says so. */
function heldStart(): () => void {
  let open!: () => void;
  holdStart = new Promise<void>((resolve) => {
    open = resolve;
  });
  return open;
}

test("a line typed while the run is only STARTING is parked as a queued bubble, and sends after", async () => {
  // `sendMessage` sets its own `sending` gate before its first await and holds
  // it for the whole turn, but the STATUS the composer routes on stays `idle`
  // until `pollLoop` reports — one `start` round-trip away. A line typed inside
  // that window used to be REFUSED by the composer's latch and left in the box
  // with no sign (PR #1074's fix for the words being nowhere) — and a fast
  // second Enter then glued it onto the third line (multi-send QA 2026-09-19).
  // Claude Code queues such a line; so does this page now (`ui/outbox.ts`).
  const open = heldStart();
  const { r } = await mountChat();
  await typeInBox(r, "first message");
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle();

  // The message is out and the run is NOT live yet: this is the window.
  expect(started()).toHaveLength(1);
  expect(boxValue(r)).toBe("");

  await typeInBox(r, "second message");
  const sendBtn = () =>
    r.root.findAll((n) => typeof n.type === "string" && n.props["aria-label"] === "Send")[0]!;
  expect(sendBtn().props.disabled).toBeUndefined();

  await pressEnterInBox(r);
  await settle();

  // PARKED, not refused: the box is empty, the line is a bubble wearing the
  // "queued" tag, and no second `start` was spawned for the controller to
  // refuse.
  expect(boxValue(r)).toBe("");
  expect(started()).toHaveLength(1);
  expect(byClass(r, "bubble").map((n) => String(n.props["data-raw"]))).toEqual(["first message"]);
  expect(byClass(r, "c-queue-text").map((n) => String(n.props.children))).toEqual(["second message"]);
  expect(byClass(r, "c-queue-row")).toHaveLength(1);
  expect(JSON.stringify(r.toJSON())).toContain("1 message waiting to send");

  await act(async () => open());
  // The follow-up road waits FOLLOWUP_WAIT_TRIES × FOLLOWUP_WAIT_MS (3 s, real
  // clock in this harness) for a live run before it falls through.
  await settle(3400);

  // The door is open, and the parked line went out on its own. The run it was
  // parked behind had already ENDED by the time the drain reached the host
  // (this harness answers the first poll `done`), so the follow-up road found
  // no run — and fell through to a fresh turn (`SendOptions.orStart`) rather
  // than giving up: one bubble, tag gone, never lost and never typed twice.
  expect(started()).toHaveLength(2);
  expect(started()[1]!.params.message).toContain("second message");
  expect(byClass(r, "turn-pending")).toHaveLength(0);
  expect(byClass(r, "bubble").map((n) => String(n.props["data-raw"]))).toEqual([
    "first message",
    "second message",
  ]);
  expect(boxValue(r)).toBe("");
});

test("a parked line drained while status is idle but the controller gate is still shut is retried, never not-sent", async () => {
  // `status` reads idle a beat before the controller's own send gate opens. A
  // line drained in that beat used to be refused and come back "not sent" with
  // nothing to retry it. The drain looks again shortly instead.
  const realCreate = runControllerModule.createChatController;
  let gateShut = false;
  const spy = spyOn(runControllerModule, "createChatController").mockImplementation(((...a: Parameters<typeof realCreate>) => {
    const c = realCreate(...a);
    const real = c.isBusy.bind(c);
    // The beat in question, as the drain reads it: status already idle, the
    // controller's own gate not open yet.
    const realState = c.getState.bind(c);
    // One derived object per real state, so a subscriber sees a stable snapshot.
    const idleOf = new WeakMap<object, ReturnType<typeof realState>>();
    c.getState = () => {
      const st = realState();
      if (!gateShut || st.status === "idle") return st;
      let v = idleOf.get(st);
      if (!v) idleOf.set(st, (v = { ...st, status: "idle" as const }));
      return v;
    };
    c.isBusy = () => gateShut || real();
    return c;
  }) as typeof realCreate);
  try {
    const open = heldStart();
    const { r } = await mountChat();
    await typeInBox(r, "first message");
    await act(async () => {
      r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
    });
    await settle();
    await typeInBox(r, "second message");
    await pressEnterInBox(r);
    await settle();
    expect(started()).toHaveLength(1);
    gateShut = true;
    await act(async () => open());
    // Longer than the follow-up road's own 3 s wait, so a line that WAS drained
    // would have reached `start` by now.
    await settle(3800);
    // Held, not sent and not refused: no second start yet, no not-sent row.
    expect(started()).toHaveLength(1);
    expect(JSON.stringify(r.toJSON())).not.toContain("not sent");
    gateShut = false;
    await settle(3400);
    expect(started()).toHaveLength(2);
    expect(started()[1]!.params.message).toContain("second message");
    expect(JSON.stringify(r.toJSON())).not.toContain("not sent");
  } finally {
    spy.mockRestore();
  }
}, 20000);

test("a parked line stopped before the inbox confirmed comes back to the box ONCE, never a row (queue-drops)", async () => {
  // Bugbot round 2 (PR #1323): a stop hands an unconfirmed follow-up back twice
  // in one tick — `returnSend` for its pictures, `onStranded` for its words —
  // and each posted a "not sent" row, so one line came back as two bubbles.
  pollLive = true;
  let releaseSend!: () => void;
  holdSend = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });
  const open = heldStart();
  const { r } = await mountChat();
  await typeInBox(r, "first message");
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle();
  // Parked behind the start window…
  await typeInBox(r, "second message");
  await pressEnterInBox(r);
  await settle();
  expect(byClass(r, "c-queue-row")).toHaveLength(1);
  // …the run goes live and stays live (`pollLive`), so the drain sends it as a
  // follow-up whose `send` is now HELD: taken by the host, not yet confirmed.
  await act(async () => open());
  await settle(60);
  expect(runs.filter((c) => c.action === "send")).toHaveLength(1);
  // Stop, with the send still out.
  await act(async () => {
    sendBtn(r).props.onClick?.({ preventDefault() {} });
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(60);
  releaseSend();
  await settle(60);
  // The words back in the box, once; no row of any kind holds them.
  expect(byClass(r, "turn-pending")).toHaveLength(0);
  const bubbles = byClass(r, "bubble").map((n) => String(n.props["data-raw"]));
  expect(bubbles.filter((b) => b === "second message")).toHaveLength(0);
  expect(boxValue(r)).toBe("second message");
});

test("a parked line whose `send` FAILS on its own comes back to the box ONCE (queue-drops)", async () => {
  // Bugbot round 3 (PR #1323): with no stop in play, the failed follow-up's
  // `returnSend` is the only hand-back — and the row it posts must not be
  // followed by a second one from any later strand.
  pollLive = true;
  failSend = true;
  const open = heldStart();
  const { r } = await mountChat();
  await typeInBox(r, "first message");
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle();
  await typeInBox(r, "second message");
  await pressEnterInBox(r);
  await settle();
  await act(async () => open());
  await settle(60);
  expect(runs.filter((c) => c.action === "send")).toHaveLength(1);
  expect(byClass(r, "turn-pending")).toHaveLength(0);
  expect(boxValue(r)).toBe("second message");
  // A stop afterwards strands nothing for it (the entry is gone) — still once.
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(60);
  expect(byClass(r, "turn-pending")).toHaveLength(0);
  expect(boxValue(r)).toBe("second message");
  expect(byClass(r, "bubble").map((n) => String(n.props["data-raw"])).filter((b) => b === "second message"))
    .toHaveLength(0);
});

// REPRO (queue-drops, 2026-12-04) — FAILS on origin/main. A follow-up typed
// straight into a live run (not parked) whose `send` the server turns away
// ("no live session", "stop in progress", host gone) is dropped: the bubble
// goes (`giveBack` → `dropTurn`), `returnSend` is not `refused`, and
// `onSendReturned` keeps words only for refused or parked sends — so they are
// in no bubble, no queue row, not in the box, and the journal is dropped too.
test("queue-drops: a DIRECT follow-up whose `send` fails is never erased: it opens a fresh turn, or its words are back in the box", async () => {
  pollLive = true;
  const { r } = await mountChat();
  await typeInBox(r, "first message");
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(60);
  failSend = true;
  await typeInBox(r, "my follow-up words");
  await pressEnterInBox(r);
  await settle(200);
  expect(runs.filter((c) => c.action === "send").length).toBeGreaterThan(0);
  // The host answered nothing (gone): the line opened a fresh turn on its own
  // bubble rather than vanishing behind a red card.
  const reopened = started().some((c) => String(c.params.message ?? "").includes("my follow-up words"));
  const inBox = boxValue(r).includes("my follow-up words");
  expect(reopened || inBox).toBe(true);
  expect(reopened && inBox).toBe(false);
});

test("queue-drops: a follow-up the server REFUSES (stop in progress) comes back to the box, never a row", async () => {
  pollLive = true;
  const { r } = await mountChat();
  await typeInBox(r, "first message");
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(60);
  refuseSend = "stop in progress — try again in a moment";
  await typeInBox(r, "refused words");
  await pressEnterInBox(r);
  await settle(200);
  expect(boxValue(r)).toContain("refused words");
  expect(JSON.stringify(r.toJSON())).toContain("Could not send: stop in progress");
  expect(byClass(r, "turn-pending")).toHaveLength(0);
  expect(byClass(r, "c-queue-text").map((n) => String(n.props.children))).not.toContain("refused words");
});

test("a stop hands lines back in the order they were typed, whichever road each took", async () => {
  // Bugbot round 4 (PR #1323): A landed, B parked-and-unconfirmed, C landed.
  // B's `returnSend` used to post its row first and A/C landed behind it.
  pollLive = true;
  holdSendNth = 2;
  let releaseB!: () => void;
  holdSend = new Promise<void>((resolve) => {
    releaseB = resolve;
  });
  const open = heldStart();
  const { r } = await mountChat();
  await typeInBox(r, "first message");
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle();
  for (const line of ["A", "B", "C"]) {
    await typeInBox(r, line);
    await pressEnterInBox(r);
  }
  await settle();
  await act(async () => open());
  await settle(60);
  // A confirmed, B held — and C waits behind B: sends go out one at a time,
  // in typed order (queue-drops).
  expect(runs.filter((c) => c.action === "send").map((c) => String(c.params.message))).toEqual(["A", "B"]);
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(60);
  releaseB();
  await settle(60);
  // All three back in the box, in typed order; C never went out.
  expect(boxValue(r)).toBe("A\nB\nC");
  expect(byClass(r, "turn-pending")).toHaveLength(0);
  expect(byClass(r, "c-queue-row")).toHaveLength(0);
  expect(runs.filter((c) => c.action === "send").map((c) => String(c.params.message))).toEqual(["A", "B"]);
});

test("two identical parked lines, one out and one waiting, both come back to the box on Stop (queue-drops)", async () => {
  // Bugbot round 3: rows are owned by send id, never matched by text — two
  // "again"s are two sends, and a stop must leave exactly two "not sent" rows.
  pollLive = true;
  let releaseSend!: () => void;
  holdSend = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });
  const open = heldStart();
  const { r } = await mountChat();
  await typeInBox(r, "first message");
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle();
  await typeInBox(r, "again");
  await pressEnterInBox(r);
  await typeInBox(r, "again");
  await pressEnterInBox(r);
  await settle();
  expect(byClass(r, "c-queue-row")).toHaveLength(2);
  // The run goes live: BOTH "again"s drain into it — a follow-up opens the
  // latch as soon as it is handed to the controller, so the second follows the
  // first out — and both `send`s are held: two sends out, two ids, neither
  // confirmed.
  await act(async () => open());
  await settle(60);
  // The first is on the wire (held); the second waits its turn behind it.
  expect(runs.filter((c) => c.action === "send")).toHaveLength(1);
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(60);
  releaseSend();
  await settle(60);
  expect(byClass(r, "turn-pending")).toHaveLength(0);
  expect(boxValue(r)).toBe("again\nagain");
  expect(byClass(r, "bubble").map((n) => String(n.props["data-raw"])).filter((b) => b === "again"))
    .toHaveLength(0);
});

test("Back with a line still PARKED empties the outbox: no bubble, no hint carried into the landing", async () => {
  // Bugbot 4121249270: the parked line's pictures go back to the tray as the
  // outbox empties (`emptyOutbox`), the words follow Back's rule for the box.
  const open = heldStart();
  const { r } = await mountChat();
  await typeInBox(r, "first message");
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle();
  await typeInBox(r, "parked");
  await pressEnterInBox(r);
  await settle();
  expect(byClass(r, "c-queue-row")).toHaveLength(1);
  await act(async () => backButton(r).props.onClick({ preventDefault() {} }));
  await settle(60);
  expect(byClass(r, "bubble")).toHaveLength(0);
  expect(byClass(r, "c-queue-row")).toHaveLength(0);
  expect(JSON.stringify(r.toJSON())).not.toContain("waiting to send");
  await act(async () => open());
  await settle(60);
  // Nothing of the parked line reached the run behind the reader's back.
  expect(runs.filter((c) => c.action === "send")).toHaveLength(0);
});

/** Ctrl+X with words in the box: send now. */
function pressCtrlXInBox(r: Chat): Promise<void> {
  return act(async () => {
    r.root
      .findByType("textarea")
      .props.onKeyDown({ key: "x", ctrlKey: true, shiftKey: false, preventDefault() {} });
  });
}

/** Ctrl+Enter with words in the box: hold until the session is done. */
function pressCtrlEnterInBox(r: Chat): Promise<void> {
  return act(async () => {
    r.root
      .findByType("textarea")
      .props.onKeyDown({ key: "Enter", ctrlKey: true, shiftKey: false, preventDefault() {} });
  });
}

test("the run going live opens the door without waiting for the turn to end", async () => {
  // The latch cannot simply be held for the whole turn: a follow-up has to be
  // sendable inside one, and the composer routes it to `sendFollowUp` as soon
  // as the status says the run is live.
  const { r } = await mountChat();
  await typeInBox(r, "first message");
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(30);
  // The run ran to its end, so the door is open and the box is free again.
  expect(started()).toHaveLength(1);
  await typeInBox(r, "a second one");
  await pressEnterInBox(r);
  await settle(30);
  expect(boxValue(r)).toBe("");
  expect(started()).toHaveLength(2);
});

// ---- a send during a walkthrough -----------------------------------------

/** The Send button (the composer's `.c-send`, which is a Stop while a run is
 *  live). */
function sendBtn(r: Chat) {
  return byClass(r, "c-send")[0]!;
}

/** The mic seat in the `#anncta` strip. */
function micSeat(r: Chat) {
  return byClass(r, "c-annrec")[0]!;
}

/**
 * A REAL WALKTHROUGH, RECORDING, with one wordless mark in it.
 *
 * The mic seat is pressed and the capture is the native road (`/api/capture/start`
 * above), so the mode machine calls this a recording exactly as it does in the
 * browser; the mark is then made by a CLICK in the framed app, which is the
 * recorder's own write — its id, its `t` stamp, no words until a transcript
 * lands.
 */
async function recordingWithAMark(r: Chat): Promise<void> {
  await act(async () => micSeat(r).props.onClick());
  await settle();
  await act(async () => clickInApp(BODY as unknown as Element));
  await settle();
}

test("Enter mid-walkthrough sends the typed words and NOT the wordless marks", async () => {
  // `hasAttachments` called a mark sendable as soon as it had a `t`, and
  // `beginSend` folds every pending sendable note in — while `annlock` only
  // greys the ways OUT of the chat, so the composer stays live. An Enter typed
  // during the walkthrough therefore uploaded still-wordless marks, and the
  // transcription then wrote words onto notes already stamped `sent` (Bugbot,
  // PR #1074).
  const { r } = await mountChat();
  await recordingWithAMark(r);
  expect(annotationsForTests()!.mode).toBe("recording");

  // The chip is there — it is a spot the reader clicked — but it is not a
  // MESSAGE yet: `isSendableNow` refuses a mark whose words are still coming.
  expect(annChips(r)).toHaveLength(1);
  expect(typeof annotationsForTests()!.annotations[0]!.t).toBe("number");
  // The Send BUTTON is not the assertion any more: T never disables it for
  // having nothing to send (T:2956-2981, FIX-10) and neither do we, so the
  // guarantee is proven by what a send CARRIES — which is the rest of this
  // test — rather than by the button's face. Pressing it with nothing but a
  // pending mark still sends nothing at all.
  expect(sendBtn(r).props.disabled).toBeUndefined();
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(10);
  expect(started()).toHaveLength(0);

  // A line typed meanwhile is a normal thing to send, and it goes.
  await typeInBox(r, "while I am talking");
  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(30);

  expect(started()).toHaveLength(1);
  const message = started()[0]!.params.message;
  expect(message).toContain("while I am talking");
  // No annotations block, no picture, and the mark is still the walkthrough's:
  // pending, chipped, waiting on its words.
  expect(message).not.toContain("<" + ANN_TAG + ">");
  expect(overviews).toBe(0);
  expect(annChips(r)).toHaveLength(1);
  expect(annotationsForTests()!.annotations[0]!.sent).toBeFalsy();
});

test("the transcript's words make the mark sendable, walkthrough or no", async () => {
  const { r } = await mountChat();
  await recordingWithAMark(r);

  // What `assignWords` does when the transcription lands, and it lands while
  // the walkthrough still owns the mode — Transcribing… is where the
  // walkthrough's OWN auto-send fires from, so words have to be enough on
  // their own or that send would go out carrying nothing.
  await act(async () => {
    const ann = annotationsForTests()!;
    const mark = ann.annotations[0]!;
    ann.store.merge([{ ...mark, content: "this header is wrong" }]);
  });
  await settle();
  expect(sendBtn(r).props.disabled).toBeUndefined();

  await act(async () => {
    r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(30);

  const message = started()[0]!.params.message;
  expect(message).toContain("<" + ANN_TAG + ">");
  expect(message).toContain("this header is wrong");
  expect(annChips(r)).toHaveLength(0);
});

// ---- the project queue: a send the folder was too busy to take -------------
//
// A queued send never reaches `/api/claude/agent`. It becomes a scheduler entry that
// fires minutes later with WHATEVER IS WRITTEN ON IT — so everything the live
// wire composes has to be composed before the admission, or it is simply not in
// the message that eventually runs. The pictures already travelled
// (`carryForQueue`); the NOTES did not, and they stayed unmarked, which is the
// worse half: the next send into a free folder took somebody else's round
// (Bugbot, PR #1124).

/** The chat with the queue on, ready to admit. Published rather than left to
 *  the prefs read, so the switch cannot land a tick after the send. */
async function queuedChat(answer: Record<string, unknown>, content?: string) {
  prefsBody = { queue: { enabled: true } };
  admitAnswer = answer;
  const rig = content === undefined ? await armedWithANote() : await armedWithANote(content);
  // Inside `act`: the switch has subscribers on screen (`useProjectQueueEnabled`
  // through the schedule hook), so publishing it is a state update like any
  // other.
  await act(async () => publishProjectQueueEnabled(true));
  return rig;
}

test("a QUEUED send writes its notes ONTO the entry, and spends the round", async () => {
  const { r } = await queuedChat(
    {
      run: false,
      entry: { id: "q1" },
      key: "pending:q1",
      position: 2,
      ahead: "TASK-041",
      ahead_title: "Pull today's news",
    },
    "the header is wrong",
  );
  await typeInBox(r, "please fix this");
  await pressEnterInBox(r);
  await settle(30);

  // Nothing spawned — which is the whole point of the admission.
  expect(started()).toHaveLength(0);
  // …and the entry carries the message the live send would have carried: the
  // typed line and the annotations block, composed the one way
  // (`composeOutgoing`).
  expect(admits).toHaveLength(1);
  const message = String(admits[0]!.message);
  expect(message).toContain("please fix this");
  expect(message).toContain("<" + ANN_TAG + ">");
  expect(message).toContain("the header is wrong");
  // THE ROUND IS SPENT. Unmarked notes are notes the NEXT send takes — a queued
  // message's words arriving a second time, under somebody else's prompt.
  expect(annChips(r)).toHaveLength(0);
  expect(annotationsForTests()!.annotations.every((n) => !!n.sent)).toBe(true);
  // ONE picture, taken once: its copy is what the entry carries
  // (`carryForQueue` led with it), and the original's blob is put down rather
  // than pinned for the life of the document — nothing on screen draws it.
  expect(overviews).toBe(1);
  expect(revoked).toHaveLength(1);
  // The WAITING ROW is up, and it is the one thing on screen still saying the
  // words — the reader's own bubble, dashed, at its place in the transcript
  // (ui/Waiting), drawn from the admission until the next poll carries the
  // entry the server just created.
  expect(byClass(r, "c-waiting")).toHaveLength(1);
  expect(byClass(r, "c-waiting-bubble").map((n) => String(n.props.children))).toEqual([
    "please fix this",
  ]);
  // …and exactly ONE copy of it: the optimistic transcript row is dropped on the
  // same paint the waiting row goes up, so the words are never in two places.
  expect(byClass(r, "bubble")).toHaveLength(1);
});

test("an ADMITTED send takes its notes the ordinary way — once, and only in beginSend", async () => {
  // `run: true` is today's road byte for byte: the notes are still pending when
  // the verdict lands, `beginSend` takes them, and the capture the admission
  // paid for is put down (revoked) rather than double-stamping the round — the
  // same price `carryForQueue` pays for asking before spending.
  const { r } = await queuedChat({ run: true }, "this button is too small");
  await typeInBox(r, "have a look at this");
  await pressEnterInBox(r);
  await settle(30);

  expect(admits).toHaveLength(1);
  expect(started()).toHaveLength(1);
  const message = started()[0]!.params.message;
  expect(message).toContain("have a look at this");
  expect(message).toContain("<" + ANN_TAG + ">");
  expect(message).toContain("this button is too small");
  // ONE round of notes on the wire, never two.
  expect(message.split("<" + ANN_TAG + ">")).toHaveLength(2);
  // The admission's own capture is the only thing spent for nothing.
  expect(overviews).toBe(2);
  expect(revoked).toHaveLength(1);
  expect(annChips(r)).toHaveLength(0);
});

test("a REFUSED admission leaves the round exactly where the reader left it", async () => {
  // The queue would not take the message, so nothing was sent — and nothing may
  // be spent either: the chips stay, the notes stay pending, and the words go
  // back in the box. Only the capture is put down, because a picture of a pane
  // that has moved on is no use to the retry.
  const { r } = await queuedChat({ nope: true }, "this row is wrong");
  await typeInBox(r, "words that did not go");
  await pressEnterInBox(r);
  await settle(30);

  expect(started()).toHaveLength(0);
  expect(byClass(r, "c-waiting")).toHaveLength(0);
  expect(boxValue(r)).toBe("words that did not go");
  expect(annChips(r)).toHaveLength(1);
  expect(annotationsForTests()!.annotations[0]!.sent).toBeFalsy();
  expect(revoked).toHaveLength(1);
});

// ---- a send still out when its chat is left IN PLACE (foreign posture) -------
//
// The panel's chat marks the active tab's page and keeps each chat's notes as
// its own (`ann/chat-notes`, D1568). A send's answer can land after the reader
// has moved this mount to another chat: whatever it settles goes to the chat
// that made the notes, never into the one now shown (review round 3, PR #2616).

const PAGE_A = { key: "/explorer/view/w/p/index.html", label: "index.html", path: "/w/p/index.html", kind: "file" as const };

/** A foreign-posture chat on session `s-a` holding one unsent note on the page
 *  on screen, with the queue's admission held until the test answers it. */
async function foreignChatWithANote(extra: Record<string, unknown> = {}) {
  const note = { id: "n-a", content: "a's note", createdAt: 1, page: PAGE_A.key, pageLabel: PAGE_A.label };
  const params = createMemoryParamsStore({ session_id: "s-a", annotations: JSON.stringify([note]) });
  const held: { admit?: (body: Record<string, unknown>) => void } = {};
  const inner = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: { body?: unknown }) => {
    const url = String(typeof input === "string" ? input : (input as { url: string }).url);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url === "/api/tasks/queue/admit") {
      admits.push(body);
      return new Promise<Response>((res) => (held.admit = (answer) => res(jsonRes(answer))));
    }
    return (inner as (i: unknown, o?: unknown) => Promise<Response>)(input, init);
  };
  let r!: Chat;
  await act(async () => {
    r = create(
      <ClaudeChat
        {...baseProps}
        params={params}
        initialSessionId="s-a"
        annotateTarget={() => TARGET.frame}
        annotatePage={() => PAGE_A}
        {...extra}
      />,
    );
  });
  mounted.push(r);
  await settle();
  await settle();
  const swap = async (sid: string) => {
    await act(async () => {
      params.set({ session_id: sid });
    });
    await settle(20);
  };
  return { r, params, held, swap };
}

test("a queued admission ACCEPTED after its chat was left spends the notes there: never back unsent", async () => {
  prefsBody = { queue: { enabled: true } };
  const { r, held, swap } = await foreignChatWithANote();
  await act(async () => publishProjectQueueEnabled(true));
  await typeInBox(r, "please fix this");
  await pressEnterInBox(r);
  await settle(30);
  expect(admits).toHaveLength(1);
  expect(String(admits[0]!.message)).toContain("a's note");
  await swap("s-b");
  await act(async () => held.admit!({ run: false, entry: { id: "q1" }, position: 1 }));
  await settle(30);
  expect(annotationsForTests()!.annotations).toEqual([]);
  // The entry carries A's note: coming back to A does not offer it again.
  await swap("s-a");
  expect(annotationsForTests()!.annotations).toEqual([]);
});

test("a chat left while its send's notes are being taken: the send goes without them, and they stay that chat's", async () => {
  // Another window holds chat A, so its controller outlives this mount's
  // leave and the send really goes out.
  const other = createMemoryParamsStore({ session_id: "s-a" });
  await act(async () => {
    mounted.push(create(<ClaudeChat {...baseProps} params={other} initialSessionId="s-a" />));
  });
  await settle();
  let open!: () => void;
  const gate = new Promise<void>((res) => (open = res));
  patchApi({
    attachOverview: async () => {
      await gate;
      overviews += 1;
      return { id: "ov1", kind: "overview", view: "/shots/overview.png" } satisfies Attachment;
    },
  });
  const counts: Array<Record<string, number>> = [];
  const { r, swap } = await foreignChatWithANote({ onPageNotes: (c: Record<string, number>) => counts.push(c) });
  await typeInBox(r, "please fix this");
  await pressEnterInBox(r);
  await settle(30);
  await swap("s-b");
  await act(async () => open());
  await settle(30);
  expect(started()).toHaveLength(1);
  expect(started()[0]!.params.message).toContain("please fix this");
  expect(started()[0]!.params.message).not.toContain("a's note");
  expect(revoked.map((a) => a.kind)).toContain("overview");
  await swap("s-a");
  expect(counts[counts.length - 1]).toEqual({ [PAGE_A.key]: 1 });
});

test("an admission that says RUN after its chat was left takes none of the shown chat's notes", async () => {
  prefsBody = { queue: { enabled: true } };
  const { r, held, swap } = await foreignChatWithANote();
  await act(async () => publishProjectQueueEnabled(true));
  await typeInBox(r, "please fix this");
  await pressEnterInBox(r);
  await settle(30);
  await swap("s-b");
  await act(async () => {
    annotationsForTests()!.store.add({ content: "b's note" });
  });
  const mine = annotationsForTests()!.annotations;
  await act(async () => held.admit!({ run: true }));
  await settle(30);
  // A's send went on without them: B's note is B's as it was — never lettered,
  // stamped or marked by a send it was not part of…
  expect(annotationsForTests()!.annotations).toEqual(mine);
  // …and A's, which that send did not carry, is still A's to send.
  await swap("s-a");
  expect(annotationsForTests()!.annotations.map((n) => [n.content, n.sent ?? 0])).toEqual([["a's note", 0]]);
});


// ---- CLI PARITY: a mid-turn line goes to the live run, flag on OR off -------
//
// The one-task-per-folder flag decides folder exclusivity between DIFFERENT
// runs. It never changes how a line typed into this chat's own live run is
// delivered, nor whether the line survives a reload — so every case below runs
// under both settings and expects the same outcome.

const PENDING_KEY = "claude.outbox:s1";

test("flag OFF: a mid-turn line carries the Ctrl+X hint on its bubble, no composer line, until the CLI has taken it", async () => {
  pollLive = true;
  prefsBody = {};
  const rig = await mountChat();
  await act(async () => publishProjectQueueEnabled(false));
  await typeInBox(rig.r, "first message");
  await act(async () => {
    rig.r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(60);
  await typeInBox(rig.r, "since worktree is not in main");
  await pressEnterInBox(rig.r);
  await settle(40);
  const isSendNow = (n: { findAllByType: (t: any) => unknown[] }) => n.findAllByType("kbd").length > 0;
  const queuedHint = () =>
    byClass(rig.r, "c-queue-act").filter((n) => isSendNow(n));
  expect(queuedHint()).toHaveLength(1);
  expect(JSON.stringify(rig.r.toJSON())).not.toContain("queued for this turn");
  expect(byClass(rig.r, "c-queue-row")).toHaveLength(1);
  // The CLI's receipt for the page's uuid arrives with the next poll.
  pollTaken = true;
  await settle(1500);
  expect(queuedHint()).toHaveLength(0);
});

for (const flagOn of [false, true]) {
  const tag = flagOn ? "flag ON" : "flag OFF";

  /** The chat with a LIVE run of its own (`pollLive`), the flag set. */
  async function liveChat() {
    pollLive = true;
    prefsBody = flagOn ? { queue: { enabled: true } } : {};
    const rig = await mountChat();
    await act(async () => publishProjectQueueEnabled(flagOn));
    await typeInBox(rig.r, "first message");
    await act(async () => {
      rig.r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
    });
    await settle(60);
    return rig;
  }
  const sends = () => runs.filter((c) => c.action === "send");

  test(`${tag}: Enter mid-turn writes to the live run at once, not a new start`, async () => {
    const { r } = await liveChat();
    const openings = admits.length;
    expect(started()).toHaveLength(1);
    await typeInBox(r, "keep going");
    await pressEnterInBox(r);
    await settle(60);
    expect(sends()).toHaveLength(1);
    expect(sends()[0]!.params.message).toContain("keep going");
    expect(sends()[0]!.params.client_uuid).toBeTruthy();
    expect(started()).toHaveLength(1);
    // Never through admission: this is the chat's own run.
    expect(admits).toHaveLength(openings);
    // The server acknowledged it, so nothing is left to re-send after a reload.
    expect(storeCells.get(PENDING_KEY)).toBeUndefined();
  });

  const ctrlX = (r: Chat) =>
    act(async () => {
      r.root.findByType("textarea").props.onKeyDown({
        key: "x",
        ctrlKey: true,
        shiftKey: false,
        preventDefault() {},
      });
    });
  const isSendNow = (n: { findAllByType: (t: any) => unknown[] }) => n.findAllByType("kbd").length > 0;
  const hints = (r: Chat) =>
    [...byClass(r, "c-queue-act"), ...byClass(r, "c-queue-note"), ...byClass(r, "turn-pending")]
      .map((n) => isSendNow(n) ? "send now" : String(n.props.children).replace(/,/g, ""))
      .filter((t) => t !== "edit");

  const sendNows = () => runs.filter((c) => c.action === "send_now");
  const clickHint = (r: Chat) =>
    act(async () => {
      byClass(r, "c-queue-act")[0]!.props.onClick();
    });

  test(`${tag}: a live follow-up carries the hint; empty-box Ctrl+X names it in a send_now interrupt, never a stop or a re-send`, async () => {
    const { r } = await liveChat();
    await typeInBox(r, "keep going");
    await pressEnterInBox(r);
    await settle(60);
    expect(sends()).toHaveLength(1);
    // The follow-up is a strip row above the composer, not a transcript bubble;
    // it wears the hint, no "queued" word and no composer line.
    expect(hints(r)).toEqual(["send now"]);
    expect(byClass(r, "c-queue-row")).toHaveLength(1);
    expect(byClass(r, "bubble").map((n) => String(n.props["data-raw"]))).not.toContain("keep going");
    expect(JSON.stringify(r.toJSON())).not.toContain("queued for this turn");
    await ctrlX(r);
    await settle(100);
    expect(sendNows().map((c) => c.params.client_uuid)).toEqual([sends()[0]!.params.client_uuid]);
    expect(runs.filter((c) => c.action === "cancel")).toHaveLength(0);
    expect(sends()).toHaveLength(1);
    expect(started()).toHaveLength(1);
    expect(JSON.stringify(r.toJSON())).not.toContain("not sent");
  });

  test(`${tag}: clicking the queued bubble sends the same send_now interrupt, never a stop`, async () => {
    const { r } = await liveChat();
    await typeInBox(r, "keep going");
    await pressEnterInBox(r);
    await settle(60);
    await clickHint(r);
    await settle(100);
    expect(sendNows().map((c) => c.params.client_uuid)).toEqual([sends()[0]!.params.client_uuid]);
    expect(runs.filter((c) => c.action === "cancel")).toHaveLength(0);
  });

  test(`${tag}: Ctrl+X mid-turn sends the line as an ordinary follow-up, then ONE send_now interrupt naming it, never a stop, journalled until acked`, async () => {
    const { r } = await liveChat();
    let releaseHeld!: () => void;
    holdSend = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    await typeInBox(r, "Z");
    await pressCtrlXInBox(r);
    await settle(60);
    // On the wire but not acknowledged yet: a reload would re-send it, and the
    // interrupt waits for the inbox to hold the line.
    const stored = JSON.parse(storeCells.get(PENDING_KEY) ?? "[]") as Array<{ id: string; text: string }>;
    expect(stored.map((l) => l.text)).toEqual(["Z"]);
    expect(sendNows()).toHaveLength(0);
    releaseHeld();
    await settle(100);
    const out = sends().filter((c) => String(c.params.message).includes("Z"));
    expect(out).toHaveLength(1);
    expect(out[0]!.params.send_now).toBeUndefined();
    expect(out[0]!.params.client_uuid).toBe(stored[0]!.id);
    expect(sendNows().map((c) => c.params.client_uuid)).toEqual([stored[0]!.id]);
    expect(runs.filter((c) => c.action === "cancel")).toHaveLength(0);
    expect(started()).toHaveLength(1);
    expect(storeCells.get(PENDING_KEY)).toBeUndefined();
  });

  test(`${tag}: Ctrl+X with two queued lines and typed words sends all three in order and ONE interrupt, never a stop`, async () => {
    const { r } = await liveChat();
    await typeInBox(r, "one");
    await pressEnterInBox(r);
    await typeInBox(r, "two");
    await pressEnterInBox(r);
    await settle(60);
    expect(sends()).toHaveLength(2);
    await typeInBox(r, "three");
    await pressCtrlXInBox(r);
    await settle(100);
    expect(sends().map((c) => c.params.message)).toEqual([
      expect.stringContaining("one"),
      expect.stringContaining("two"),
      expect.stringContaining("three"),
    ]);
    expect(sends().some((c) => c.params.send_now !== undefined)).toBe(false);
    expect(sendNows().map((c) => c.params.client_uuid)).toEqual([sends()[0]!.params.client_uuid]);
    expect(runs.filter((c) => c.action === "cancel")).toHaveLength(0);
    expect(started()).toHaveLength(1);
  });

  test(`${tag}: Ctrl+X while a send is busy parks the line and the interrupt still goes out once it has drained`, async () => {
    const { r } = await liveChat();
    // A line whose pane capture is still open holds the door shut.
    await act(async () => commentSeat(r).props.onClick());
    await settle();
    await act(async () => makeNote("this button is too small"));
    await settle();
    const open = heldShutter();
    await typeInBox(r, "first");
    await pressEnterInBox(r);
    await typeInBox(r, "second");
    await pressCtrlXInBox(r);
    await settle(30);
    expect(sends()).toHaveLength(0);
    expect(sendNows()).toHaveLength(0);
    await act(async () => open());
    await settle(150);
    expect(sends().map((c) => c.params.message)).toEqual([
      expect.stringContaining("first"),
      expect.stringContaining("second"),
    ]);
    expect(sendNows().map((c) => c.params.client_uuid)).toEqual([sends()[0]!.params.client_uuid]);
    expect(runs.filter((c) => c.action === "cancel")).toHaveLength(0);
  });

  test(`${tag}: Enter while the run is stopping waits for the stop to settle and is sent once after it, never into the dying run`, async () => {
    const { r } = await liveChat();
    stickyLive = true;
    await act(async () => {
      r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
    });
    await settle(150);
    expect(runs.filter((c) => c.action === "cancel")).toHaveLength(1);
    await typeInBox(r, "after");
    await pressEnterInBox(r);
    await settle(150);
    expect(sends()).toHaveLength(0);
    expect(byClass(r, "c-queue-row")).toHaveLength(1);
    stickyLive = false;
    await settle(1500);
    const out = [...sends(), ...started()].filter((c) => String(c.params.message).includes("after"));
    expect(out).toHaveLength(1);
  });

  test(`${tag}: once the CLI has taken a live follow-up its hint is gone`, async () => {
    const { r } = await liveChat();
    await typeInBox(r, "keep going");
    await pressEnterInBox(r);
    await settle(60);
    expect(hints(r)).toEqual(["send now"]);
    pollTaken = true;
    await settle(1500);
    expect(hints(r)).toEqual([]);
    // Echoed: the strip row is gone and the line is a transcript bubble.
    expect(byClass(r, "c-queue-row")).toHaveLength(0);
    expect(byClass(r, "bubble").map((n) => String(n.props["data-raw"]))).toContain("keep going");
  });

  test(`${tag}: a plain Stop with a live follow-up hands its words back to the box`, async () => {
    const { r } = await liveChat();
    await typeInBox(r, "keep going");
    await pressEnterInBox(r);
    await settle(60);
    cancelStill = [String(sends()[0]!.params.message)];
    await act(async () => {
      r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
    });
    await settle(300);
    expect(hints(r)).toEqual([]);
    expect(boxValue(r)).toBe("keep going");
  });

  test(`${tag}: two mid-turn lines arrive in the order typed`, async () => {
    const { r } = await liveChat();
    await typeInBox(r, "one");
    await pressEnterInBox(r);
    await typeInBox(r, "two");
    await pressEnterInBox(r);
    await settle(80);
    expect(sends().map((c) => c.params.message)).toEqual([
      expect.stringContaining("one"),
      expect.stringContaining("two"),
    ]);
    expect(started()).toHaveLength(1);
  });

  test(`${tag}: a line typed while the run is STARTING is delivered into this chat's run`, async () => {
    pollLive = true;
    prefsBody = flagOn ? { queue: { enabled: true } } : {};
    const open = heldStart();
    const { r } = await mountChat();
    await act(async () => publishProjectQueueEnabled(flagOn));
    await typeInBox(r, "first message");
    await act(async () => {
      r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
    });
    await settle(30);
    const openings = admits.length;
    // The session id is not known yet: only `start` is out.
    await typeInBox(r, "typed while starting");
    await pressEnterInBox(r);
    await settle(30);
    // Journalled while it waits: a reload now must not lose it.
    expect(sends()).toHaveLength(0);
    await act(async () => open());
    await settle(200);
    expect(sends()).toHaveLength(1);
    expect(sends()[0]!.params.message).toContain("typed while starting");
    // Not a second turn, and not queued behind itself.
    expect(started()).toHaveLength(1);
    expect(admits).toHaveLength(openings);
    expect(byClass(r, "c-queue-act").filter((n) => n.props.children === "edit")).toHaveLength(0);
  });

  test(`${tag}: a line with no acknowledgement yet is journalled, and dropped once the server has it`, async () => {
    let release!: () => void;
    holdSend = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { r } = await liveChat();
    await typeInBox(r, "in flight");
    await pressEnterInBox(r);
    await settle(30);
    const stored = JSON.parse(storeCells.get(PENDING_KEY) ?? "[]") as Array<{ id: string; text: string }>;
    expect(stored.map((l) => l.text)).toEqual(["in flight"]);
    expect(stored[0]!.id).toBe(sends()[0]!.params.client_uuid!);
    release();
    await settle(60);
    expect(storeCells.get(PENDING_KEY)).toBeUndefined();
  });

  const heldTag = "queued until this turn is done";
  const endTurn = async () => {
    turnDone = true;
    await settle(1200);
  };

  test(`${tag}: Ctrl+Enter mid-turn holds the line out of the run, tagged, and sends it as a new message once the turn ends`, async () => {
    const { r } = await liveChat();
    await typeInBox(r, "later please");
    await pressCtrlEnterInBox(r);
    await settle(300);
    expect(sends()).toHaveLength(0);
    expect(runs.filter((c) => c.action === "cancel")).toHaveLength(0);
    expect(hints(r)).toEqual([heldTag]);
    const stored = JSON.parse(storeCells.get(PENDING_KEY) ?? "[]") as Array<{ id: string; text: string; hold?: boolean }>;
    expect(stored.map((l) => [l.text, l.hold])).toEqual([["later please", true]]);
    await endTurn();
    const out = [...sends(), ...started()].filter((c) => String(c.params.message).includes("later please"));
    expect(out).toHaveLength(1);
    expect(out[0]!.params.client_uuid).toBe(stored[0]!.id);
    expect(hints(r)).toEqual([]);
  });

  test(`${tag}: two held lines go one per turn, in typed order`, async () => {
    const { r } = await liveChat();
    await typeInBox(r, "held one");
    await pressCtrlEnterInBox(r);
    await typeInBox(r, "held two");
    await pressCtrlEnterInBox(r);
    await settle(200);
    expect(sends()).toHaveLength(0);
    await endTurn();
    const sentHeld = () =>
      [...sends(), ...started()].filter((c) => String(c.params.message).includes("held ")).map((c) => String(c.params.message));
    expect(sentHeld()).toEqual([expect.stringContaining("held one")]);
    expect(hints(r)).toEqual([heldTag]);
    await endTurn();
    expect(sentHeld()).toEqual([expect.stringContaining("held one"), expect.stringContaining("held two")]);
    expect(hints(r)).toEqual([]);
  });

  test(`${tag}: an ordinary follow-up goes ahead of a held line; the held one waits for that turn too`, async () => {
    const { r } = await liveChat();
    await typeInBox(r, "held one");
    await pressCtrlEnterInBox(r);
    await typeInBox(r, "plain");
    await pressEnterInBox(r);
    await settle(200);
    expect(sends().map((c) => String(c.params.message))).toEqual([expect.stringContaining("plain")]);
    expect([...sends(), ...started()].some((c) => String(c.params.message).includes("held one"))).toBe(false);
    await endTurn();
    expect([...sends(), ...started()].filter((c) => String(c.params.message).includes("held one"))).toHaveLength(1);
  });

  test(`${tag}: Ctrl+Enter while idle is the plain send`, async () => {
    const { r } = await mountChat();
    await typeInBox(r, "now please");
    await pressCtrlEnterInBox(r);
    await settle(200);
    expect(started().filter((c) => String(c.params.message).includes("now please"))).toHaveLength(1);
    expect(hints(r)).not.toContain(heldTag);
  });

  test(`${tag}: a plain Stop hands a held line back to the box, and it never sends`, async () => {
    const { r } = await liveChat();
    await typeInBox(r, "held one");
    await pressCtrlEnterInBox(r);
    await settle(100);
    await act(async () => {
      r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
    });
    await settle(1500);
    expect(hints(r)).toEqual([]);
    expect(boxValue(r)).toBe("held one");
    expect([...sends(), ...started()].some((c) => String(c.params.message).includes("held one"))).toBe(false);
    expect(storeCells.get(PENDING_KEY)).toBeUndefined();
  });

  test(`${tag}: a reload keeps a held line held while the run is live, and sends it after the turn`, async () => {
    storeCells.set(PENDING_KEY, JSON.stringify([{ id: "0f8c1c52-aaaa-4bbb-8ccc-123456789abc", text: "held across", hold: true }]));
    historyBody = { turns: [{ role: "user", text: "earlier", uuid: "u0" }], live_run: "r1", inbox: [] };
    pollLive = true;
    prefsBody = flagOn ? { queue: { enabled: true } } : {};
    const { r } = await mountChat({ session_id: "s1" });
    await act(async () => publishProjectQueueEnabled(flagOn));
    await settle(400);
    expect([...sends(), ...started()].some((c) => String(c.params.message).includes("held across"))).toBe(false);
    expect(hints(r)).toEqual([heldTag]);
    turnDone = true;
    await settle(3500);
    const into = [...sends(), ...started()].filter((c) => String(c.params.message).includes("held across"));
    expect(into).toHaveLength(1);
    expect(into[0]!.params.client_uuid).toBe("0f8c1c52-aaaa-4bbb-8ccc-123456789abc");
  });

  test(`${tag}: a slow live-run adoption keeps a reloaded held line held until the adopted run finishes`, async () => {
    const id = "0f8c1c52-aaaa-4bbb-8ccc-123456789abc";
    storeCells.set(PENDING_KEY, JSON.stringify([{ id, text: "held slow", hold: true }]));
    historyBody = { turns: [{ role: "user", text: "earlier", uuid: "u0" }], live_run: "r1", inbox: [] };
    pollLive = true;
    let release!: () => void;
    holdLiveHost = new Promise<void>((resolve) => {
      release = resolve;
    });
    prefsBody = flagOn ? { queue: { enabled: true } } : {};
    await mountChat({ session_id: "s1" });
    await act(async () => publishProjectQueueEnabled(flagOn));
    await settle(3200);
    const out = () => [...sends(), ...started()].filter((c) => String(c.params.message).includes("held slow"));
    expect(out()).toHaveLength(0);
    release();
    await settle(400);
    expect(out()).toHaveLength(0);
    turnDone = true;
    await settle(3500);
    expect(out()).toHaveLength(1);
    expect(out()[0]!.params.client_uuid).toBe(id);
  }, 15000);

  test(`${tag}: a held line goes when the live run's queue empties while the run is already idle`, async () => {
    const { r } = await liveChat();
    await typeInBox(r, "queued one");
    await pressEnterInBox(r);
    await settle(60);
    await typeInBox(r, "held two");
    await pressCtrlEnterInBox(r);
    await settle(60);
    expect(sends().map((c) => String(c.params.message))).toEqual([expect.stringContaining("queued one")]);
    await endTurn();
    const out = [...sends(), ...started()].filter((c) => String(c.params.message).includes("held two"));
    expect(out).toHaveLength(1);
  });

  test(`${tag}: a reload re-sends a line the server never had, exactly once`, async () => {
    storeCells.set(PENDING_KEY, JSON.stringify([{ id: "0f8c1c52-aaaa-4bbb-8ccc-123456789abc", text: "lost line" }]));
    prefsBody = flagOn ? { queue: { enabled: true } } : {};
    await mountChat({ session_id: "s1" });
    await act(async () => publishProjectQueueEnabled(flagOn));
    await settle(200);
    const opening = started().filter((c) => String(c.params.message).includes("lost line"));
    expect(opening).toHaveLength(1);
    expect(opening[0]!.params.client_uuid).toBe("0f8c1c52-aaaa-4bbb-8ccc-123456789abc");
    await settle(200);
    expect(started().filter((c) => String(c.params.message).includes("lost line"))).toHaveLength(1);
    // Acknowledged now, so a SECOND reload has nothing to send.
    expect(storeCells.get(PENDING_KEY)).toBeUndefined();
  });

  test(`${tag}: a reload whose history already holds that entry id does not re-send it`, async () => {
    const id = "0f8c1c52-aaaa-4bbb-8ccc-123456789abc";
    storeCells.set(PENDING_KEY, JSON.stringify([{ id, text: "already there" }]));
    historyBody = {
      turns: [{ role: "user", text: "earlier", uuid: "u0" }],
      live_run: "r1",
      inbox: [{ id: "i1", text: "already there", uuid: id }],
    };
    pollLive = true;
    prefsBody = flagOn ? { queue: { enabled: true } } : {};
    await mountChat({ session_id: "s1" });
    await act(async () => publishProjectQueueEnabled(flagOn));
    await settle(300);
    expect(started()).toHaveLength(0);
    expect(sends()).toHaveLength(0);
    expect(storeCells.get(PENDING_KEY)).toBeUndefined();
  });

  test(`${tag}: after a reload the strip comes from the server inbox, one row per line, never in the transcript`, async () => {
    historyBody = {
      turns: [{ role: "user", text: "earlier", uuid: "u0" }],
      live_run: "r1",
      inbox: [
        { id: "i1", text: "again", uuid: "0f8c1c52-aaaa-4bbb-8ccc-000000000001" },
        { id: "i2", text: "again", uuid: "0f8c1c52-aaaa-4bbb-8ccc-000000000002" },
      ],
    };
    pollLive = true;
    prefsBody = flagOn ? { queue: { enabled: true } } : {};
    const { r } = await mountChat({ session_id: "s1" });
    await act(async () => publishProjectQueueEnabled(flagOn));
    await settle(300);
    expect(byClass(r, "c-queue-text").map((n) => String(n.props.children))).toEqual(["again", "again"]);
    expect(byClass(r, "bubble").map((n) => String(n.props["data-raw"]))).toEqual(["earlier"]);
  });

  test(`${tag}: a reload into a live run re-sends the lost line as a follow-up`, async () => {
    storeCells.set(PENDING_KEY, JSON.stringify([{ id: "0f8c1c52-aaaa-4bbb-8ccc-123456789abc", text: "lost mid-turn" }]));
    historyBody = { turns: [{ role: "user", text: "earlier", uuid: "u0" }], live_run: "r1", inbox: [] };
    pollLive = true;
    prefsBody = flagOn ? { queue: { enabled: true } } : {};
    await mountChat({ session_id: "s1" });
    await act(async () => publishProjectQueueEnabled(flagOn));
    await settle(400);
    const into = [...sends(), ...started()].filter((c) => String(c.params.message).includes("lost mid-turn"));
    expect(into).toHaveLength(1);
    expect(into[0]!.params.client_uuid).toBe("0f8c1c52-aaaa-4bbb-8ccc-123456789abc");
  });

  test(`${tag}: a reload before a new chat's session id arrives still re-sends the line, exactly once`, async () => {
    // A line sent while the chat had a run but no session id was kept under the
    // run (`claude.outbox:run:<id>`); the reload boots from `run` alone.
    const id = "0f8c1c52-aaaa-4bbb-8ccc-123456789abc";
    storeCells.set("claude.outbox:run:r1", JSON.stringify([{ id, text: "sent before the session" }]));
    historyBody = { turns: [{ role: "user", text: "earlier", uuid: "u0" }], live_run: "r1", inbox: [] };
    pollLive = true;
    prefsBody = flagOn ? { queue: { enabled: true } } : {};
    await mountChat({ run: "r1" });
    await act(async () => publishProjectQueueEnabled(flagOn));
    // The follow-up road waits up to 3 s for the run to be live.
    await settle(3600);
    const into = [...sends(), ...started()].filter((c) => String(c.params.message).includes("sent before the session"));
    expect(into).toHaveLength(1);
    expect(into[0]!.params.client_uuid).toBe(id);
    await settle(400);
    expect([...sends(), ...started()].filter((c) => String(c.params.message).includes("sent before the session"))).toHaveLength(1);
    // The run's copy is gone; the line is now owned by the session's journal / server.
    expect(storeCells.get("claude.outbox:run:r1")).toBeUndefined();
  });

  test(`${tag}: a reload does not re-send a line the CLI took, seen only as a receipt`, async () => {
    const id = "0f8c1c52-aaaa-4bbb-8ccc-123456789abc";
    storeCells.set(PENDING_KEY, JSON.stringify([{ id, text: "taken line" }]));
    // The turn rows carry other uuids and the inbox no longer lists it: the
    // only trace is the CLI's receipt.
    historyBody = {
      turns: [{ role: "user", text: "earlier", uuid: "u0" }],
      live_run: "r1",
      inbox: [],
      inbox_taken: [id],
    };
    pollLive = true;
    prefsBody = flagOn ? { queue: { enabled: true } } : {};
    await mountChat({ session_id: "s1" });
    await act(async () => publishProjectQueueEnabled(flagOn));
    await settle(300);
    expect(started()).toHaveLength(0);
    expect(sends()).toHaveLength(0);
    expect(storeCells.get(PENDING_KEY)).toBeUndefined();
  });
}

test("flag ON: a line typed while ANOTHER chat holds the folder is admitted, never sent into the wrong run", async () => {
  // The flag's one job. No live run of this chat's own, so the line is a new
  // turn and goes through admission; the answer says the folder is busy and the
  // line is queued — nothing is `send`-t into anybody's run.
  prefsBody = { queue: { enabled: true } };
  admitAnswer = { run: false, entry: { id: "q1" }, key: "pending:q1", position: 2, ahead: "TASK-041", ahead_title: "other" };
  const { r } = await mountChat();
  await act(async () => publishProjectQueueEnabled(true));
  await typeInBox(r, "wait your turn");
  await pressEnterInBox(r);
  await settle(60);
  expect(admits).toHaveLength(1);
  expect(started()).toHaveLength(0);
  expect(runs.filter((c) => c.action === "send")).toHaveLength(0);
});

// ---- the panel's head seats and the host's bar (SPEC §56 WS-55, D1570) ------

const SYSTEM_PAGE = { key: "/settings", label: "Settings", path: null, kind: "page" as const };

/** The three seats in the chat head's `tools` seat (not the strip's). */
function toolSeats(r: Chat) {
  const tools = byClass(r, "task-head-tools")[0];
  if (!tools) return null;
  const pick = (cls: string) =>
    tools.findAll(
      (n) => typeof n.type === "string" && String((n.props as { className?: string }).className ?? "").split(" ").includes(cls),
    )[0];
  return { camera: pick("c-viewshot"), comment: pick("c-annbtn"), mic: pick("c-annrec"), chev: pick("c-annchev") };
}

test("the panel's chat draws its three seats on every page — DISABLED on a system page, never hidden — and a switch mid-round asks nothing", async () => {
  let page: typeof PAGE_A | typeof SYSTEM_PAGE = PAGE_A;
  let frame: HTMLIFrameElement | null = TARGET.frame;
  const params = createMemoryParamsStore({});
  let r!: Chat;
  await act(async () => {
    r = create(
      <ClaudeChat {...baseProps} params={params} annotateTarget={() => frame} annotatePage={() => page} />,
    );
  });
  mounted.push(r);
  await settle();
  await settle(HOST_PANE_POLL_MS + 50);
  const live = toolSeats(r)!;
  expect(live.comment!.props.disabled).toBe(false);
  expect(live.camera!.props.disabled).toBe(false);
  await act(async () => live.comment!.props.onClick());
  await settle();
  expect(params.get("annmode")).toBe("1");

  // The tab switches to Settings mid-round.
  page = SYSTEM_PAGE;
  frame = null;
  await settle(HOST_PANE_POLL_MS + 50);
  await settle(800);
  const off = toolSeats(r)!;
  // The head's Comment / Annotate are ONE seat with a chevron (AnnStrip
  // `combined`, Akshil 2026-12-03): the armed Comment seat, then the chevron.
  for (const seat of [off.camera, off.comment, off.chev]) {
    expect(seat).toBeDefined();
    expect(seat!.props.disabled).toBe(true);
  }
  expect(off.mic).toBeUndefined();
  expect(off.comment!.props.title).toBe("This page can't be commented on or captured");
  expect(off.camera!.props.title).toBe("This page can't be commented on or captured");
  // The paused round keeps the armed face on its disabled seat.
  expect(String(off.comment!.props.className).split(" ")).toContain("on");
  // No question: the round simply follows, paused.
  expect(r.root.findAll((n) => (n.props as { role?: string }).role === "dialog")).toHaveLength(0);
  expect(params.get("annmode")).toBe("1");
});

test("a paused round with NO notes ended from the host's bar (✓ Done / trash write only annmode=0) drops the armed face at once", async () => {
  // A round paused on a page with nothing to mark: `annmode=1`, the panel's
  // chat (hosted), no frame — disarmed, its armed face kept on the seat.
  const params = createMemoryParamsStore({ annmode: "1" });
  let r!: Chat;
  await act(async () => {
    r = create(
      <ClaudeChat {...baseProps} chatOnly params={params} annotateTarget={() => null} annotatePage={() => SYSTEM_PAGE} />,
    );
  });
  mounted.push(r);
  await settle();
  await settle(HOST_PANE_POLL_MS + 50);
  expect(String(toolSeats(r)!.comment!.props.className).split(" ")).toContain("on");
  // The bar's paused ✓ Done and trash (`ann/mode` done / notesDiscard) write
  // `annmode=0` and nothing else — no mode transition, no other render.
  act(() => params.set({ annmode: "0" }));
  expect(String(toolSeats(r)!.comment!.props.className).split(" ")).not.toContain("on");
});

test("the host's bar: a paused round or a live walkthrough on a page with nothing to mark — never over a markable page", () => {
  const base = { recLive: false, paused: false, markable: false, page: SYSTEM_PAGE, waitedOut: false };
  expect(hostBarMode({ ...base, paused: true })).toBe("comment");
  expect(hostBarMode({ ...base, recLive: true })).toBe("recording");
  expect(hostBarMode(base)).toBeNull();
  // A markable page wears the injected bar instead.
  expect(hostBarMode({ ...base, paused: true, markable: true, page: PAGE_A })).toBeNull();
  // A file still loading: no bar yet; a view that gave up: the bar.
  expect(hostBarMode({ ...base, paused: true, page: PAGE_A })).toBeNull();
  expect(hostBarMode({ ...base, paused: true, page: PAGE_A, waitedOut: true })).toBe("comment");
});

// REPRO (queue-drops review, 2026-12-04) — FAILS on origin/main. The outbox is
// per MOUNT (`outboxRef`) but its "queued" bubble is posted on the SHARED
// controller. A window that parks a line and then unmounts (popover closed, a
// panel chat evicted past PANEL_CHAT_KEEP, a tab switch) takes the line with
// it: nothing ever sends it, and every other window on the chat shows a grey
// "queued" row for good.
test("queue-drops: a line parked in a window that closes is sent, or at least not left queued in the other window", async () => {
  pollLive = true;
  stickyLive = true;
  let releaseCancel!: () => void;
  holdCancel = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  const a = await mountChat({ session_id: "s1" });
  const b = await mountChat({ session_id: "s1" });
  // The run is B's (or one A adopted): A has no send of its own in flight.
  await typeInBox(b.r, "first message");
  await act(async () => {
    b.r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(60);
  // Stop in A; the cancel answer is held, so the run sits in `stopping`.
  await act(async () => {
    sendBtn(a.r).props.onClick?.({ preventDefault() {} });
    a.r.root.findByType("form").props.onSubmit({ preventDefault: () => {} });
  });
  await settle(60);
  // A line typed into a stopping run PARKS ("queued") in A's outbox.
  await typeInBox(a.r, "parked line");
  await pressEnterInBox(a.r);
  await settle(60);
  const stripB = () => byClass(b.r, "c-queue-text").map((n) => String(n.props.children));
  expect(stripB()).toContain("parked line");
  // A closes.
  await act(async () => {
    a.r.unmount();
  });
  // The stop lands and the run goes idle — the moment A would have drained it.
  stickyLive = false;
  releaseCancel();
  await settle(3600);
  const sentIt = runs.some(
    (c) => (c.action === "send" || c.action === "start") && String(c.params.message ?? "").includes("parked line"),
  );
  // FAILS on origin/main: never sent, and B still shows it queued.
  // A queue row going away is not recovery: it was sent, or its words are in
  // the remaining window's box.
  expect(sentIt || boxValue(b.r).includes("parked line")).toBe(true);
}, 20000);
