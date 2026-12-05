// The embedded-frame focus contract, as arithmetic: the signal the shell puts
// on an embedded page's URL, and the seal on a thumbnail.
import { describe, expect, test } from "bun:test";
import {
  NO_FOCUS_PARAM,
  THUMB_SEAL,
  noFocusRequested,
  withNoFocus,
} from "./frame-focus";

describe("the `_nofocus` signal", () => {
  test("is added to a src that already has a query", () => {
    expect(withNoFocus("/render?path=%2Fw%2Fa.html")).toBe(
      "/render?path=%2Fw%2Fa.html&_nofocus=1",
    );
  });

  test("is added to a src that has none", () => {
    expect(withNoFocus("/render")).toBe("/render?_nofocus=1");
  });

  test("is never added twice", () => {
    // The pane rebuilds the src on every render; a param that accumulated
    // would grow the URL (and, worse, make the frame reload on a re-render).
    const once = withNoFocus("/render?path=x");
    expect(withNoFocus(once)).toBe(once);
  });

  test("round-trips through the reader the template side mirrors", () => {
    // runtime.js reads the same param out of its own URL. The two spellings
    // must agree, which is why the name is a constant and not a literal.
    expect(noFocusRequested(withNoFocus("/render?path=x").split("?")[1])).toBe(true);
    expect(NO_FOCUS_PARAM).toBe("_nofocus");
  });

  test("an ordinary preview URL asks for nothing", () => {
    expect(noFocusRequested("path=%2Fw%2Fa.html&_file=%2Fw%2Fb")).toBe(false);
    expect(noFocusRequested("")).toBe(false);
    // Only the affirmative value counts: `_nofocus=0` is not a request.
    expect(noFocusRequested("_nofocus=0")).toBe(false);
  });

  test("reads a full search string with its leading ?", () => {
    expect(noFocusRequested("?path=x&_nofocus=1")).toBe(true);
  });
});

describe("THUMB_SEAL", () => {
  // The seal is markup rather than behaviour, so what a test can hold is the two
  // decisions inside it: which restrictions are lifted back, and that the
  // permissions policy is empty rather than absent.
  test("lifts scripts and same-origin, and nothing else", () => {
    // Scripts, because a thumbnail of an app that cannot run is a blank box.
    // Same-origin, because `/api` and the theme in localStorage are both
    // origin-bound and an opaque origin turns every data-driven card into its
    // own empty state. This is the line the owner drew (sealed but functional).
    expect(THUMB_SEAL.sandbox.split(" ").sort()).toEqual([
      "allow-same-origin",
      "allow-scripts",
    ]);
  });

  test("does not lift the ones that reach the page around it", () => {
    // Each of these is something a thumbnail could otherwise do TO the shell —
    // and the ones that matter most are not in this list at all, because there
    // is no token for them: `autofocus` and autoplay are off for as long as the
    // attribute is present at all (the sandboxed automatic features flag).
    for (const token of [
      "allow-top-navigation",
      "allow-top-navigation-by-user-activation",
      "allow-popups",
      "allow-downloads",
      "allow-forms",
      "allow-modals",
      "allow-pointer-lock",
      "allow-presentation",
      "allow-orientation-lock",
    ]) {
      expect(THUMB_SEAL.sandbox).not.toContain(token);
    }
  });

  test("delegates no permissions at all", () => {
    // An empty `allow` is not the same as an absent one: absent means the
    // defaults, which for a same-origin frame include inheriting the embedder's
    // own camera/microphone/geolocation grants.
    expect(THUMB_SEAL.allow).toBe("");
  });
});

