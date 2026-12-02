// The switch question (SPEC §56 WS-53): WHEN it is asked, and what it says.
import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();

import { describe, expect, test } from "bun:test";
import type { AnnPage } from "../ann/types";

const { createSwitchWatch, placeOf } = await import("./switch-ask");
const { switchRoundCopy } = await import("./SwitchRoundModal");

const A: AnnPage = { key: "/a", label: "a.html", path: "/w/a.html", kind: "file" };
const B: AnnPage = { key: "/b", label: "b.html", path: "/w/b.html", kind: "file" };
const HOME: AnnPage = { key: "/home", label: "Home", path: null, kind: "page" };
const ON = { on: true, voice: false };
const OFF = { on: false, voice: false };

describe("createSwitchWatch — once per round", () => {
  test("a switch with no round asks nothing", () => {
    const w = createSwitchWatch();
    expect(w.look(A, OFF)).toBeNull();
    expect(w.look(B, OFF)).toBeNull();
  });

  test("the first switch of a round asks; later switches do not", () => {
    const w = createSwitchWatch();
    expect(w.look(A, ON)).toBeNull(); // the first look only learns the page
    expect(w.look(A, ON)).toBeNull(); // the same page is no switch
    expect(w.look(B, ON)).toEqual({ label: "b.html", system: false, voice: false });
    expect(w.look(A, ON)).toBeNull();
    expect(w.look(HOME, ON)).toBeNull();
  });

  test("another VIEW of the same file is not a switch (Preview to Code, in one tab)", () => {
    const w = createSwitchWatch();
    const code: AnnPage = { ...A, key: "/a?_mode=code" };
    expect(w.look(A, ON)).toBeNull();
    expect(w.look(code, ON)).toBeNull();
    expect(w.look(A, ON)).toBeNull();
    // …and the round is still unasked: a real switch asks.
    expect(w.look(B, ON)).toEqual({ label: "b.html", system: false, voice: false });
  });

  test("with the host's tab ids: a view switch in one tab asks nothing, another tab does", () => {
    const w = createSwitchWatch();
    const prev: AnnPage = { ...A, tab: "t1", key: "/a" };
    const code: AnnPage = { ...A, tab: "t1", key: "/a?_mode=code" };
    expect(w.look(prev, ON)).toBeNull();
    expect(w.look(code, ON)).toBeNull();
    // The same file in ANOTHER tab is a tab switch: it asks.
    expect(w.look({ ...A, tab: "t2", key: "/a?_mode=code" }, ON)).toEqual({ label: "a.html", system: false, voice: false });
  });

  test("the same tab showing another page (a new file, Home) asks", () => {
    const w = createSwitchWatch();
    w.look({ ...A, tab: "t1" }, ON);
    expect(w.look({ ...HOME, tab: "t1" }, ON)).toEqual({ label: "Home", system: true, voice: false });
  });

  test("another snapshot of a file is another page; the view is not", () => {
    expect(placeOf("/w/a.html?_mode=code&_snapshot=abc")).toBe("/w/a.html?_snapshot=abc");
    expect(placeOf("/w/a.html?_mode=code")).toBe("/w/a.html");
    expect(placeOf("/w/a.html")).toBe("/w/a.html");
    expect(placeOf("/render?path=%2Fa&_mode=x")).toBe("/render?path=%2Fa");
    const w = createSwitchWatch();
    w.look({ ...A, tab: "t1", key: "/a?_mode=code" }, ON);
    expect(w.look({ ...A, tab: "t1", key: "/a?_mode=code&_snapshot=abc" }, ON)).not.toBeNull();
  });

  test("a page with nothing to mark is a system page; a walkthrough says so", () => {
    const w = createSwitchWatch();
    w.look(A, { on: true, voice: true });
    expect(w.look(HOME, { on: true, voice: true })).toEqual({ label: "Home", system: true, voice: true });
  });

  test("the round ending, then a new one, asks again on its first switch", () => {
    const w = createSwitchWatch();
    w.look(A, ON);
    expect(w.look(B, ON)).not.toBeNull();
    w.look(B, OFF); // Done
    w.look(B, ON); // re-armed on B
    expect(w.look(A, ON)).not.toBeNull();
  });

  test("a round started from the tools is fresh at once (no look in between)", () => {
    const w = createSwitchWatch();
    w.look(A, ON);
    expect(w.look(B, ON)).not.toBeNull();
    w.fresh(B);
    expect(w.look(A, ON)).not.toBeNull();
  });

  test("a beat with no page keeps the last one: the next real page is still a switch", () => {
    const w = createSwitchWatch();
    w.look(A, ON);
    expect(w.look(null, ON)).toBeNull();
    expect(w.look(B, ON)).not.toBeNull();
  });

  test("a restored round (after a reload) learns its page first: the first SWITCH asks", () => {
    const w = createSwitchWatch();
    expect(w.look(HOME, ON)).toBeNull();
    expect(w.look(A, ON)).toEqual({ label: "a.html", system: false, voice: false });
  });
});

describe("switchRoundCopy — the question's words", () => {
  test("landing on a page that can be commented on", () => {
    expect(switchRoundCopy({ label: "b.html", system: false, voice: false }, true)).toEqual({
      title: "Commenting is still on",
      body: "You switched to b.html. Comment on this tab too, or finish and send your notes?",
      done: "Done — send notes",
      keep: "Comment on this tab too",
    });
  });

  test("landing on a system page", () => {
    expect(switchRoundCopy({ label: "Settings", system: true, voice: false }, true)).toEqual({
      title: "Commenting is still on",
      body: "You switched to Settings, which can't be commented on. Keep commenting on your other tabs, or finish and send your notes?",
      done: "Done — send notes",
      keep: "Keep commenting",
    });
  });

  test("no notes yet: Done only ends the mode", () => {
    expect(switchRoundCopy({ label: "b.html", system: false, voice: false }, false).done).toBe("Stop commenting");
  });

  test("a walkthrough: its own title and words, and it always sends", () => {
    const c = switchRoundCopy({ label: "b.html", system: false, voice: true }, false);
    expect([c.title, c.keep, c.done]).toEqual(["Voice annotation is still on", "Annotate this tab too", "Done — send notes"]);
    const sys = switchRoundCopy({ label: "Home", system: true, voice: true }, false);
    expect(sys.keep).toBe("Keep annotating");
    expect(sys.body).toContain("The recording keeps running");
  });
});
