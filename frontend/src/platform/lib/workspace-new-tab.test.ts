// "In a new tab" in a workspace (SPEC §56 WS-51, WS-52; D1557): the helper
// every Open-in-new-tab door asks first, the host it reaches from any depth,
// and the native side's open event. With no host every answer is "not mine",
// so the caller's own window.open runs (flag off is unchanged).
import { describe, expect, test } from "bun:test";

import { installDomShim } from "./testDomShim";

installDomShim();

const b = await import("./workspace-bridge");
type WorkspaceHostApi = import("./workspace-bridge").WorkspaceHostApi;

/** The shim's `document` has no `documentElement`, which the boot touches. */
function bootStubbedHost(impl: unknown) {
  const d = document as unknown as { documentElement?: unknown };
  if (!d.documentElement) d.documentElement = { classList: { add() {} } };
  b.bootWorkspaceHost(() => {});
  b.registerWorkspaceImpl(impl as never);
}

/** A document under a host's window: `window.top` is the host's. */
function underTop(top: { _fusedWorkspace?: WorkspaceHostApi } | undefined, run: () => void) {
  const w = window as unknown as { top?: unknown };
  const was = w.top;
  w.top = top;
  try {
    run();
  } finally {
    w.top = was;
  }
}

describe("openInNewTab", () => {
  test("no host (flag off, a plain browser): false, nothing asked", () => {
    expect(b.topWorkspaceHost()).toBeNull();
    expect(b.openInNewTab("/tasks")).toBe(false);
  });

  test("in the host: the url, resolved against this document, and the host's answer", () => {
    const asked: string[] = [];
    bootStubbedHost({ openPage() {}, openInNewTab: (u: string) => (asked.push(u), true) });
    try {
      expect(b.openInNewTab("/explorer/view/a b.csv")).toBe(true);
      expect(asked).toEqual([new URL("/explorer/view/a b.csv", location.href).href]);
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });

  test("`copy` (an Explorer menu's Open in New Tab, D1702) reaches the host; without it, none is passed", () => {
    const asked: unknown[] = [];
    bootStubbedHost({ openPage() {}, openInNewTab: (u: string, o?: unknown) => (asked.push(o), true) });
    try {
      expect(b.openInNewTab("/explorer/view/a", { copy: true })).toBe(true);
      expect(b.openInNewTab("/explorer/view/a")).toBe(true);
      expect(asked).toEqual([{ copy: true }, undefined]);
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });

  test("a host that says no (no in-app page) or throws: false, the caller opens it itself", () => {
    bootStubbedHost({ openPage() {}, openInNewTab: () => false });
    try {
      expect(b.openInNewTab("/api/fs/raw?path=x")).toBe(false);
    } finally {
      b.resetWorkspaceHostForTests();
    }
    bootStubbedHost({
      openPage() {},
      openInNewTab: () => {
        throw new Error("gone");
      },
    });
    try {
      expect(b.openInNewTab("/tasks")).toBe(false);
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });

  test("from a document under a host (a frame, a frame in a frame): the TOP's host", () => {
    const asked: string[] = [];
    const host: WorkspaceHostApi = { openPage() {}, openInNewTab: (u) => (asked.push(u), true) };
    underTop({ _fusedWorkspace: host }, () => {
      expect(b.topWorkspaceHost()).toBe(host);
      expect(b.openInNewTab("/tasks")).toBe(true);
    });
    expect(asked.length).toBe(1);
    // A top that is no host: nothing.
    underTop({}, () => expect(b.openInNewTab("/tasks")).toBe(false));
  });
});

/** A cancelable event the way the native script sends it. */
function nativeOpen(url: string | null): { e: Event; prevented: () => boolean } {
  let prevented = false;
  const e = { detail: { url }, preventDefault: () => (prevented = true) } as unknown as Event;
  return { e, prevented: () => prevented };
}

describe("onNativeWorkspaceOpen (the native side's tab, §56 WS-52)", () => {
  test("a page: opened as a new tab by the host's rules, and marked handled", () => {
    const opened: string[] = [];
    bootStubbedHost({ openPage() {}, openInNewTab: (u: string) => (opened.push(u), true) });
    try {
      const ev = nativeOpen("/tasks?peek=k");
      b.onNativeWorkspaceOpen(ev.e);
      expect(ev.prevented()).toBe(true);
      expect(opened).toEqual(["/tasks?peek=k"]);
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });

  test("no url: the new tab menu (File → New Tab)", () => {
    let menus = 0;
    bootStubbedHost({ openPage() {}, newTab: () => (menus++, true) });
    try {
      b.onNativeWorkspaceOpen(nativeOpen(null).e);
      expect(menus).toBe(1);
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });

  test("a url the host will not take as a tab still opens, by the open rules with newTab", () => {
    const calls: Array<[string, unknown]> = [];
    bootStubbedHost({ openPage: (u: string, o?: unknown) => void calls.push([u, o]), openInNewTab: () => false });
    try {
      b.onNativeWorkspaceOpen(nativeOpen("/clone?x=1").e);
      expect(calls).toEqual([["/clone?x=1", { newTab: true }]]);
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });

  test("sent while the layout mounts: kept, run once it registers — never dropped", async () => {
    const opened: string[] = [];
    try {
      const ev = nativeOpen("/bots/b1");
      b.onNativeWorkspaceOpen(ev.e);
      expect(ev.prevented()).toBe(true);
      b.openPageWhenReady("/tasks");
      expect(opened).toEqual([]);
      b.registerWorkspaceImpl({
        openPage: (u: string) => void opened.push("page:" + u),
        openInNewTab: (u: string) => (opened.push("tab:" + u), true),
      } as never);
      await Promise.resolve();
      expect(opened).toEqual(["tab:/bots/b1", "page:/tasks"]);
    } finally {
      b.resetWorkspaceHostForTests();
    }
  });
});

describe("announceWorkspaceRole", () => {
  test("the top document tells the native channel host or page; nothing without one", () => {
    const w = window as unknown as { parent?: unknown; webkit?: unknown };
    const said: string[] = [];
    const wasParent = w.parent;
    w.parent = window;
    try {
      b.announceWorkspaceRole(true); // no bridge: nothing, no throw
      w.webkit = { messageHandlers: { [b.WS_NATIVE_HANDLER]: { postMessage: (m: string) => said.push(m) } } };
      b.announceWorkspaceRole(true);
      b.announceWorkspaceRole(false);
      expect(said).toEqual(["host", "page"]);
      // A frame never speaks for the window.
      w.parent = {};
      b.announceWorkspaceRole(true);
      expect(said).toEqual(["host", "page"]);
    } finally {
      w.parent = wasParent;
      delete w.webkit;
    }
  });
});
