// The legacy-url rewrite runs in two places: module init (full page load) and
// navigateUrl (a stored bookmark/recents url clicked in-app, where no page
// load happens). A miss in the second path is invisible until an upgraded
// user clicks a pre-rename bookmark and lands on an unrecognized route.
import { describe, expect, test } from "bun:test";

import { installDomShim } from "./testDomShim";

// router.ts reads `location` at module scope; bun has no DOM. See
// testDomShim.ts for why this is the one shared stub every suite in the run
// installs, rather than a stub hand-rolled per file.
installDomShim();

const {
  navigate,
  navigateUrl,
  NAV_EVENT,
  navigateToJobPage,
  isJobPageRoute,
  rewriteLegacyUrl,
  withPreviewFlag,
  spaLinkProps,
  confirmLeave,
  registerLeaveGuard,
  installNavSink,
  runHostNav,
  rootedFsPath,
  encodeFsPathSegments,
  urlForFsPath,
  keepQueryEmbed,
} = await import("./router");
const { setResolvedSnapshot } = await import("./snapshot-param");
const setSnapshotAppDir = (appDir: string | null) =>
  setResolvedSnapshot(appDir ? { sha: "abc1234", dir: "/cache/k/abc1234", app_dir: appDir } : null);

// The url navigate() pushed, with the page sitting on `search` when it ran.
// navigate reads location.search live (the framing flag is carried FORWARD, not
// re-read from a boot-time constant), so the shim's search is the whole input.
//
// `fromDir` is the PROVENANCE of the page the hop is made from — the `{ fsDir }`
// hint the navigation that landed here stashed (navHintIsDir). It decides whether
// `_side` is the current page's to hand on, so a test that carries pane state has
// to say which kind of page it is standing on; `undefined` is the honest shape of a
// fresh load or a typed url, where nothing stashed a hint.
function pushedFrom(search: string, run: () => void, fromDir?: boolean): string {
  const loc = globalThis.location as { search: string };
  const hist = globalThis.history as {
    pushState: (state: unknown, title: string, url: string) => void;
    state: unknown;
  };
  const prevSearch = loc.search;
  const prevPush = hist.pushState;
  const prevState = hist.state;
  let pushed = "";
  loc.search = search;
  hist.state = typeof fromDir === "boolean" ? { fsDir: fromDir } : null;
  hist.pushState = (_state, _title, url) => {
    pushed = url;
  };
  try {
    run();
  } finally {
    hist.pushState = prevPush;
    hist.state = prevState;
    loc.search = prevSearch;
  }
  return pushed;
}

// The frozen-tree framing (`snapshot=1`) names what the PAGE is — a materialised
// snapshot embedded in a view's column — not what the destination looks like, so
// it has to survive every hop the framed listing makes. It is read once at boot
// (IS_SNAPSHOT), so the live session keeps behaving after a drop; a RELOAD or a
// copied url is where a dropped flag shows up, bringing back the breadcrumb into
// the snapshot cache's internals and a preview pane inside the preview pane.
describe("navigate carries the frozen-tree framing", () => {
  test("a folder hop inside a snapshot keeps snapshot=1", () => {
    const url = pushedFrom("?snapshot=1", () => navigate("/w/snap/docs", { isDir: true }));
    expect(url).toBe("/explorer/view/w/snap/docs?snapshot=1");
  });

  test("opening a FILE inside a snapshot keeps it too", () => {
    // The framed listing opens files as well as folders, and the breadcrumb the
    // flag suppresses is the same breadcrumb on a file view.
    const url = pushedFrom("?snapshot=1", () => navigate("/w/snap/a.md", { isDir: false }));
    expect(url).toBe("/explorer/view/w/snap/a.md?snapshot=1");
  });

  test("it rides alongside the sticky pane state and an explicit mode", () => {
    const url = pushedFrom(
      "?snapshot=1&_side=git&sort=size",
      () => navigate("/w/snap/docs", { isDir: true, mode: "claude" }),
      true, // standing on a FOLDER, so the pane state is this page's to hand on
    );
    expect(url).toContain("snapshot=1");
    expect(url).toContain("_side=git");
    expect(url).toContain("_mode=claude");
    // Ordinary view params are still dropped by a hop.
    expect(url).not.toContain("sort=size");
  });

  // `_side` is the PANE's state, and the pane only exists over a folder — so a
  // FOLDER-TO-FOLDER hop carries it and opening a file does not. The file view has a
  // `_side` of its own (Preview's companion sidebar), read the same way since D326
  // but describing a different column; each surface seeds its own from its own URL.
  test("the sticky pane state is folder-only", () => {
    expect(pushedFrom("?_side=git", () => navigate("/w/docs", { isDir: true }), true)).toBe(
      "/explorer/view/w/docs?_side=git",
    );
    expect(pushedFrom("?_side=git", () => navigate("/w/a.md", { isDir: false }), true)).toBe(
      "/explorer/view/w/a.md",
    );
  });

  // A FILE'S `_side` IS NOT THE FOLDER'S (D326). Both surfaces read the param the
  // same way now, and a closed sidebar is a value (`_side=off`) rather than an
  // absent param — so without a provenance check, closing a file's sidebar and then
  // taking the breadcrumb up landed on a folder with its pane SHUT, for a folder
  // that was open when you entered the file. The tell that this is a defect and not
  // just coupling: Back restores the folder's own url and its pane comes back, so
  // the two ways out of a file disagreed about what the folder looks like.
  test("a hop out of a FILE hands the folder nothing", () => {
    expect(pushedFrom("?_side=off", () => navigate("/w/docs", { isDir: true }), false)).toBe(
      "/explorer/view/w/docs",
    );
    // Not just the shut value — a companion named on a file is equally not the
    // pane's business.
    expect(pushedFrom("?_side=claude", () => navigate("/w/docs", { isDir: true }), false)).toBe(
      "/explorer/view/w/docs",
    );
  });

  test("a folder-to-folder hop still keeps the pane as the user left it", () => {
    // The whole point of the carry (FS-13): walking the tree does not silently
    // reopen or shut the pane.
    expect(pushedFrom("?_side=off", () => navigate("/w/docs", { isDir: true }), true)).toBe(
      "/explorer/view/w/docs?_side=off",
    );
  });

  test("unknown provenance hands nothing on", () => {
    // A fresh load, a typed url, or a caller that passed no hint: nothing stashed
    // `{ fsDir }`, so this page cannot claim the param is its own. Guessing wrong
    // in THIS direction reopens a pane at its documented default (an absent `_side`
    // means open); guessing the other way shuts a pane the user never shut, which
    // is the bug above. The cost is narrow and stated: shut the pane, hard-RELOAD,
    // then hop to a sibling folder, and the pane comes back open.
    expect(pushedFrom("?_side=off", () => navigate("/w/docs", { isDir: true }))).toBe(
      "/explorer/view/w/docs",
    );
  });

  test("an ordinary page invents no flag", () => {
    expect(pushedFrom("?sort=size", () => navigate("/w/docs", { isDir: true }))).toBe(
      "/explorer/view/w/docs",
    );
    // Only the exact "1" is the framing flag, same as IS_SNAPSHOT reads it.
    expect(pushedFrom("?snapshot=0", () => navigate("/w/docs", { isDir: true }))).toBe(
      "/explorer/view/w/docs",
    );
  });
});

// `opts.sel` is how a caller seeds the DESTINATION's `?sel=` — the breadcrumb
// and Mod+Up "go to parent" hops both use it (cameFromSelParam) to land the
// parent folder highlighting the child just left. It is never carried FORWARD
// from the current page's own querystring (a name from the folder you left
// names nothing in the folder you arrive in) — only ever set explicitly by a
// caller for the destination.
describe("navigate seeds `?sel=` for the destination", () => {
  test("opts.sel is written onto the destination url", () => {
    const url = pushedFrom("", () => navigate("/w/docs", { isDir: true, sel: "sub" }));
    expect(url).toBe("/explorer/view/w/docs?sel=sub");
  });

  test("a name with special characters round-trips through encodeURIComponent", () => {
    const url = pushedFrom("", () =>
      navigate("/w/docs", { isDir: true, sel: "my notes #1 & 2.md" }),
    );
    const qs = new URLSearchParams(url.split("?")[1]);
    expect(qs.get("sel")).toBe("my notes #1 & 2.md");
  });

  test("no opts.sel means no `sel` param at all", () => {
    const url = pushedFrom("", () => navigate("/w/docs", { isDir: true }));
    expect(url).not.toContain("sel=");
  });

  test("the current page's own `?sel=` is never carried forward to the destination", () => {
    const url = pushedFrom("?sel=old-child", () => navigate("/w/docs", { isDir: true }));
    expect(url).not.toContain("sel=");
  });
});

// `_snapshot=<sha>` is the SECOND exception to the fresh-query rule, and unlike
// `snapshot=1` it is bounded: it names a commit, checked against the live app
// folder that commit was resolved against (getSnapshotAppDir(), set by
// whichever code last resolved /api/git/snapshot for this document — task 4).
describe("navigate carries a git snapshot only within its app folder", () => {
  test("an in-app hop keeps _snapshot", () => {
    setSnapshotAppDir("/w/myapp");
    try {
      const url = pushedFrom(
        "?_snapshot=abc1234",
        () => navigate("/w/myapp/sub/reader.py", { isDir: false }),
      );
      expect(url).toBe("/explorer/view/w/myapp/sub/reader.py?_snapshot=abc1234");
    } finally {
      setSnapshotAppDir(null);
    }
  });

  test("a hop out of the app folder drops it", () => {
    setSnapshotAppDir("/w/myapp");
    try {
      const url = pushedFrom(
        "?_snapshot=abc1234",
        () => navigate("/w", { isDir: true }),
      );
      expect(url).toBe("/explorer/view/w");
    } finally {
      setSnapshotAppDir(null);
    }
  });

  test("a hop to a different app folder drops it", () => {
    setSnapshotAppDir("/w/myapp");
    try {
      const url = pushedFrom(
        "?_snapshot=abc1234",
        () => navigate("/w/otherapp", { isDir: true }),
      );
      expect(url).toBe("/explorer/view/w/otherapp");
    } finally {
      setSnapshotAppDir(null);
    }
  });

  test("never invented where nothing has resolved an app folder yet", () => {
    // getSnapshotAppDir() defaults to null (nothing has resolved it in this
    // test run) — the param must not be invented off the URL alone.
    const url = pushedFrom(
      "?_snapshot=abc1234",
      () => navigate("/w/myapp/sub/reader.py", { isDir: false }),
    );
    expect(url).toBe("/explorer/view/w/myapp/sub/reader.py");
  });
});

test("legacy view/embed prefixes gain the /explorer namespace", () => {
  // The bots page's pre-2026-10-14 selection: `?bot=` becomes the path, the rest of the query stays.
  expect(rewriteLegacyUrl("/bots?bot=859e80cc")).toBe("/bots/859e80cc");
  expect(rewriteLegacyUrl("/bots?bot=859e80cc&tab=2#x")).toBe("/bots/859e80cc?tab=2#x");
  expect(rewriteLegacyUrl("/bots?new=1")).toBe("/bots?new=1");
  expect(rewriteLegacyUrl("/bots/859e80cc")).toBe("/bots/859e80cc");
  expect(rewriteLegacyUrl("/view/Users/me/data.csv")).toBe("/explorer/view/Users/me/data.csv");
  expect(rewriteLegacyUrl("/embed/Users/me/map.html")).toBe("/explorer/embed/Users/me/map.html");
  // Saved view params (the whole point of a bookmark url) ride along.
  expect(rewriteLegacyUrl("/view/Users/me/d?sort=size&_mode=grid")).toBe(
    "/explorer/view/Users/me/d?sort=size&_mode=grid",
  );
});

test("the Claude Config panel path and the old /claude-code path land on the Claude Config page", () => {
  expect(rewriteLegacyUrl("/claude-config")).toBe("/claude-config");
  expect(rewriteLegacyUrl("/claude-code?tab=memory&embed=1")).toBe("/claude-config?tab=memory&embed=1");
  expect(rewriteLegacyUrl("/claude-code")).toBe("/claude-config");
  expect(rewriteLegacyUrl("/claude-code?tab=skills&skill=user%2Fdemo")).toBe("/skills?skill=user%2Fdemo");
  expect(rewriteLegacyUrl("/claude-code?tab=skills")).toBe("/skills");
  expect(rewriteLegacyUrl("/claude-md")).toBe("/claude-config");

  const row = (tab: string) => rewriteLegacyUrl(`/claude-config?cctab=${tab}`);
  expect(row("plugins")).toBe("/claude-config?tab=plugins");
  expect(row("marketplaces")).toBe("/claude-config?tab=plugins");
  expect(row("memory")).toBe("/claude-config?tab=memory");
  expect(row("skills")).toBe("/skills");
  expect(rewriteLegacyUrl("/claude-config?tab=skills&skill=user%2Fdemo")).toBe("/skills?skill=user%2Fdemo");
  expect(rewriteLegacyUrl("/claude-md?cctab=skills&embed=1")).toBe("/skills?embed=1");
  expect(rewriteLegacyUrl("/preferences?tab=claude-skills")).toBe("/skills");
  expect(rewriteLegacyUrl("/skills?skill=user%2Fdemo")).toBe("/skills?skill=user%2Fdemo");
  expect(row("statusline")).toBe("/preferences?tab=claude-cli");
  expect(row("mcp")).toBe("/claude-config?tab=mcp");
  expect(row("preferences")).toBe("/preferences?tab=claude-cli");
  expect(row("history")).toBe("/claude-config");
  expect(row("profiles")).toBe("/claude-config");
  expect(row("claudemd")).toBe("/claude-config");
  expect(rewriteLegacyUrl("/claude-config?cctab=profiles&embed=1")).toBe("/claude-config?embed=1");
  expect(rewriteLegacyUrl("/preferences?tab=claude")).toBe("/claude-config");
  expect(rewriteLegacyUrl("/preferences?tab=claude-mcp")).toBe("/claude-config?tab=mcp");
  expect(rewriteLegacyUrl("/preferences?tab=claude-settings")).toBe("/preferences?tab=claude-cli");
  expect(rewriteLegacyUrl("/preferences?s=claude-pref:model")).toBe("/preferences?s=claude-pref%3Amodel&tab=claude-cli");
  expect(rewriteLegacyUrl("/preferences?tab=claude-settings&s=claude-catalog")).toBe("/preferences?tab=claude-cli");
  expect(rewriteLegacyUrl("/preferences?tab=claude-cli")).toBe("/preferences?tab=claude-cli");
  expect(rewriteLegacyUrl("/preferences?tab=ai")).toBe("/preferences?tab=ai");
});

test("legacy settings sentinels map to their plain routes", () => {
  expect(rewriteLegacyUrl("/view/_home")).toBe("/apps");
  expect(rewriteLegacyUrl("/view/_prefs")).toBe("/preferences");
  // The Fused account tab is gone (with the Deploy feature it existed for) —
  // an old bookmark just lands on Preferences' default tab now.
  expect(rewriteLegacyUrl("/view/_account")).toBe("/preferences");
});

// `?tab=engines` used to be redirected to /ai-models — the Inference engines
// tab moved pages, and a sentinel table keyed on pathname alone cannot say so.
// The rule is GONE with the `?tab=` scheme it pointed at: AI Models names its
// tabs in the path now (apps/ai_models/routes.ts), and the migration
// deliberately carries no alias for either the old query or the old
// destination. This test pins that the query is now passed through untouched,
// so a future reader finds the decision rather than a silent absence.
test("a Preferences tab query is carried, not rewritten", () => {
  expect(rewriteLegacyUrl("/preferences?tab=engines")).toBe("/preferences?tab=engines");
  // Through the OLDER shape too: the sentinel maps the path and leaves the
  // query alone.
  expect(rewriteLegacyUrl("/view/_prefs?tab=engines")).toBe("/preferences?tab=engines");
  expect(rewriteLegacyUrl("/preferences?tab=indexing")).toBe("/preferences?tab=indexing");
  expect(rewriteLegacyUrl("/preferences")).toBe("/preferences");
});

test("current urls pass through untouched", () => {
  expect(rewriteLegacyUrl("/explorer/view/Users/me/x")).toBe("/explorer/view/Users/me/x");
  expect(rewriteLegacyUrl("/apps/local/demo?_mode=claude")).toBe(
    "/apps/local/demo?_mode=claude",
  );
  // A file legitimately named view/ deeper in the path must not rewrite.
  expect(rewriteLegacyUrl("/explorer/view/w/view/f")).toBe("/explorer/view/w/view/f");
});

// The `_preview=1` thumbnail stamp (D301: GET /render records an app open by
// default; a card peek must say "I am a picture"). A miss here is invisible
// until the /apps hub's recency order rearranges itself as cards scroll by.
test("withPreviewFlag stamps the thumbnail param", () => {
  expect(withPreviewFlag("/explorer/embed/w/app/index.html")).toBe(
    "/explorer/embed/w/app/index.html?_preview=1",
  );
  // A bookmark's stored query (the saved view params) rides along.
  expect(withPreviewFlag("/explorer/embed/w/d?sort=size")).toBe(
    "/explorer/embed/w/d?sort=size&_preview=1",
  );
  // Idempotent: cards rebuild src every render; accumulating would reload.
  const once = withPreviewFlag("/render?path=x");
  expect(withPreviewFlag(once)).toBe(once);
});

// Job.page carries either a shell route or an absolute fs path —
// syntactically indistinguishable, since both start with "/".
// navigateToJobPage is the one place that turns either shape into an actual
// navigation, checking a small closed table of the routes a job can
// legitimately name before falling back to treating the value as an fs path.
function pushedJobPage(page: string): { url: string; state: unknown } {
  const hist = globalThis.history as {
    pushState: (state: unknown, title: string, url: string) => void;
  };
  const prevPush = hist.pushState;
  let url = "";
  let state: unknown;
  hist.pushState = (s, _t, u) => {
    url = u;
    state = s;
  };
  try {
    navigateToJobPage(page);
  } finally {
    hist.pushState = prevPush;
  }
  return { url, state };
}

describe("navigateToJobPage dispatches a Job.page value", () => {
  test("a known shell route goes through navigateUrl untouched", () => {
    expect(pushedJobPage("/ai-models/local").url).toBe("/ai-models/local");
    expect(pushedJobPage("/ai-models/benchmark").url).toBe("/ai-models/benchmark");
    // The page's own route is a known shell route and stays as is.
    expect(pushedJobPage("/claude-config").url).toBe("/claude-config");
    expect(pushedJobPage("/preferences").url).toBe("/preferences");
    expect(pushedJobPage("/preferences?tab=indexing").url).toBe("/preferences?tab=indexing");
  });

  test("anything else is an fs path — a directory unless it ends in .htm(l)", () => {
    const repoRoot = pushedJobPage("/Users/me/Work/widget");
    expect(repoRoot.url).toBe("/explorer/view/Users/me/Work/widget");
    expect(repoRoot.state).toEqual({ fsDir: true });

    const page = pushedJobPage("/Users/me/Work/widget/index.html");
    expect(page.url).toBe("/explorer/view/Users/me/Work/widget/index.html");
    expect(page.state).toEqual({ fsDir: false });
  });

  test("a rendered output file paints as a file, not a directory — its own extension is the tell, not just .htm(l)", () => {
    const png = pushedJobPage("/Users/me/Desktop/render.png");
    expect(png.state).toEqual({ fsDir: false });
    const video = pushedJobPage("/Users/me/Desktop/render.mp4");
    expect(video.state).toEqual({ fsDir: false });
    // A folder name that happens to contain a dot (a version suffix, say) is
    // still a directory: the test is on the BASENAME's extension, not on
    // whether "." appears anywhere in the path.
    const dotDir = pushedJobPage("/Users/me/Work/widget-v1.2/output");
    expect(dotDir.state).toEqual({ fsDir: true });
  });

  test("a dotted folder NAME itself paints as a directory, not a file — the extension list is closed", () => {
    // "any dot with no further '/' or '.' after it" would call each of these
    // a file; none of them is one — a domain-style repo root
    // (github_setup.py), a dotfile-style project directory (envinstall.py's
    // project_dir), and a versioned folder are all real, legitimate
    // directory names a producer can hand back as `page`.
    expect(pushedJobPage("/Users/me/Work/site.com").state).toEqual({ fsDir: true });
    expect(pushedJobPage("/Users/me/Work/app.v2").state).toEqual({ fsDir: true });
    expect(pushedJobPage("/Users/me/.config").state).toEqual({ fsDir: true });
  });
});

// spaLinkProps is the one place the "real anchor, intercepted on a plain
// left-click" pattern lives — every in-app folder link (BookmarkCards,
// FilesHome, the app page's several "Open the folder" links, AiModelsPage,
// ModelRow) spreads its return value onto an <a> instead of repeating the
// modifier-key guard inline. A fake MouseEvent stands in for React's: only
// defaultPrevented/button/metaKey/ctrlKey/shiftKey/altKey and preventDefault
// are ever read.
function fakeClick(overrides?: Partial<{
  defaultPrevented: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}>) {
  let prevented = false;
  const event = {
    defaultPrevented: false,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
    preventDefault: () => {
      prevented = true;
    },
  };
  return { event, wasPrevented: () => prevented };
}

describe("spaLinkProps", () => {
  test("href is the real destination url, so middle-click / new-tab keeps working", () => {
    const props = spaLinkProps("/Users/me/Work/widget", { isDir: true });
    expect(props.href).toBe("/explorer/view/Users/me/Work/widget");
  });

  test("a search string rides onto the href untouched", () => {
    const props = spaLinkProps("/Users/me/model.gguf", { search: "?_mode=model_card" });
    expect(props.href).toBe("/explorer/view/Users/me/model.gguf?_mode=model_card");
  });

  test("a plain left-click is intercepted and handed to navigate", () => {
    const pushed = pushedFrom("", () => {
      const props = spaLinkProps("/Users/me/Work/widget", { isDir: true });
      const { event, wasPrevented } = fakeClick();
      // biome-ignore lint: test double, not a real MouseEvent
      props.onClick(event as any);
      expect(wasPrevented()).toBe(true);
    });
    expect(pushed).toBe("/explorer/view/Users/me/Work/widget");
  });

  test("middle-click, a modifier, or an already-handled event is left alone", () => {
    const cases: Partial<Parameters<typeof fakeClick>[0]>[] = [
      { button: 1 },
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
      { defaultPrevented: true },
    ];
    for (const overrides of cases) {
      const pushed = pushedFrom("", () => {
        const props = spaLinkProps("/Users/me/Work/widget", { isDir: true });
        const { event, wasPrevented } = fakeClick(overrides);
        // biome-ignore lint: test double, not a real MouseEvent
        props.onClick(event as any);
        expect(wasPrevented()).toBe(false);
      });
      expect(pushed).toBe("");
    }
  });

  test("opts (mode, sel, q) are serialized onto href AND passed through to navigate, so a left-click lands where the href already pointed", () => {
    const props = spaLinkProps("/Users/me/model.gguf", {
      isDir: true,
      mode: "model_card",
      sel: "child.txt",
      q: "term",
    });
    const pushed = pushedFrom("", () => {
      props.onClick(fakeClick().event as any);
    });
    expect(props.href).toBe(
      "/explorer/view/Users/me/model.gguf?_mode=model_card&sel=child.txt&q=term"
    );
    expect(pushed).toBe(props.href);
  });
});

describe("isJobPageRoute", () => {
  test("is true for every known shell route", () => {
    expect(isJobPageRoute("/ai-models/local")).toBe(true);
    expect(isJobPageRoute("/ai-models/benchmark")).toBe(true);
    expect(isJobPageRoute("/claude-config")).toBe(true);
    expect(isJobPageRoute("/preferences")).toBe(true);
    expect(isJobPageRoute("/preferences?tab=indexing")).toBe(true);
    expect(isJobPageRoute("/tasks")).toBe(true);
  });

  test("is false for an fs path, even one that looks route-like", () => {
    expect(isJobPageRoute("/Users/me/Work/widget")).toBe(false);
    expect(isJobPageRoute("/Users/me/Work/widget/index.html")).toBe(false);
  });
});

// ---- the leave guard ------------------------------------------------------

describe("confirmLeave", () => {
  test("nobody registered is a yes, in the same tick's promise", async () => {
    expect(await confirmLeave()).toBe(true);
  });

  test("ONLY THE NEWEST GUARD IS ASKED", async () => {
    // Bugbot review of caef75eb1, LOW. Asking every registered guard put two
    // "unsent message" dialogs on screen for one click, one behind the other,
    // and a reader cannot answer a question they cannot see. The newest
    // registration is the composer they most recently had something in.
    const asked: string[] = [];
    const offOld = registerLeaveGuard(() => {
      asked.push("old");
      return true;
    });
    const offNew = registerLeaveGuard(() => {
      asked.push("new");
      return false;
    });
    expect(await confirmLeave()).toBe(false);
    expect(asked).toEqual(["new"]);
    // …and detaching the newest restores the one under it.
    offNew();
    asked.length = 0;
    expect(await confirmLeave()).toBe(true);
    expect(asked).toEqual(["old"]);
    offOld();
  });

  test("a guard that THROWS is a yes — a broken question is not a locked door", async () => {
    const off = registerLeaveGuard(() => {
      throw new Error("the dialog blew up");
    });
    expect(await confirmLeave()).toBe(true);
    off();
  });
});

// A workspace host hands a tab its hops (NAVIGATE_URL_EVENT) and numbers them:
// what it holds for a hop (a bookmark's arm) follows how THAT hop ended, so
// every numbered hop says so exactly once — it went, or the leave guard
// refused it.
describe("a host's hop run in this document (runHostNav)", () => {
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  // The hop's own push, kept off the shared shim's history.
  async function run(detail: Parameters<typeof runHostNav>[0]): Promise<{ said: [number, boolean][]; pushed: string[] }> {
    const hist = globalThis.history as { pushState: (state: unknown, title: string, url: string) => void };
    const prevPush = hist.pushState;
    const said: [number, boolean][] = [];
    const pushed: string[] = [];
    hist.pushState = (_state, _title, url) => void pushed.push(url);
    try {
      runHostNav(detail, (hop, ok) => void said.push([hop, ok]));
      await settle();
    } finally {
      hist.pushState = prevPush;
    }
    return { said, pushed };
  }
  const URL_A = "/explorer/view/Users/me/a.html?x=1";
  const PATH_A = "/Users/me/a.html";

  test("a numbered hop that goes says so once, after its push: no guard, or a guard that lets it", async () => {
    expect(await run({ fn: "navigateUrl", url: URL_A, hop: 8 })).toEqual({ said: [[8, true]], pushed: [URL_A] });
    const off = registerLeaveGuard(() => true);
    try {
      expect(await run({ fn: "navigateUrl", url: URL_A, hop: 9 })).toEqual({ said: [[9, true]], pushed: [URL_A] });
    } finally {
      off();
    }
  });

  test("a numbered hop the leave guard refuses says so, and does not happen", async () => {
    const off = registerLeaveGuard(() => false);
    try {
      expect(await run({ fn: "navigateUrl", url: URL_A, hop: 7 })).toEqual({ said: [[7, false]], pushed: [] });
    } finally {
      off();
    }
  });

  test("the same for a `navigate` call: its refusal is said too", async () => {
    const went = await run({ fn: "navigate", fsPath: PATH_A, hop: 3 });
    expect(went.said).toEqual([[3, true]]);
    expect(went.pushed).toHaveLength(1);
    const off = registerLeaveGuard(() => false);
    try {
      expect(await run({ fn: "navigate", fsPath: PATH_A, hop: 4 })).toEqual({ said: [[4, false]], pushed: [] });
    } finally {
      off();
    }
  });

  test("a hop the host did not number says nothing, refused or not", async () => {
    expect(await run({ fn: "navigateUrl", url: URL_A })).toEqual({ said: [], pushed: [URL_A] });
    const off = registerLeaveGuard(() => false);
    try {
      expect(await run({ fn: "navigateUrl", url: URL_A })).toEqual({ said: [], pushed: [] });
    } finally {
      off();
    }
  });

  test("anything that is no call is ignored", async () => {
    expect(await run(null)).toEqual({ said: [], pushed: [] });
    expect(await run({ fn: "navigateUrl", hop: 1 } as never)).toEqual({ said: [], pushed: [] });
  });
});

// pushHistory: a FOREIGN embed (framed by a non-explorer host such as Home's app
// widgets) shares the host's joint session history, so it must replace, not push.
// IS_FOREIGN_EMBED is a module-init const, so the foreign case loads a second
// instance of router.ts under a framed-window shim, restored right after the import.
describe("pushHistory in a foreign embed", () => {
  function calls(mod: { pushHistory: (s: unknown, u: string) => void }) {
    const hist = globalThis.history as {
      pushState: (...a: unknown[]) => void;
      replaceState: (...a: unknown[]) => void;
    };
    const prev = [hist.pushState, hist.replaceState] as const;
    const log: string[] = [];
    hist.pushState = (_s, _t, u) => void log.push(`push ${u}`);
    hist.replaceState = (_s, _t, u) => void log.push(`replace ${u}`);
    try {
      mod.pushHistory(null, "/x");
    } finally {
      [hist.pushState, hist.replaceState] = prev;
    }
    return log;
  }

  test("a normal page pushes", async () => {
    expect(calls(await import("./router"))).toEqual(["push /x"]);
  });

  test("a foreign embed replaces", async () => {
    const g = globalThis as { window?: unknown; location?: unknown };
    const prevWin = g.window;
    const prevLoc = g.location;
    const host = { location: { pathname: "/home" } } as Record<string, unknown>;
    host.parent = host;
    host.top = host;
    const frame: Record<string, unknown> = {
      ...(prevWin as object),
      parent: host,
      top: host,
    };
    frame.parent = host;
    g.window = frame;
    g.location = { ...(prevLoc as object), pathname: "/explorer/embed/w", search: "" };
    let mod: { pushHistory: (s: unknown, u: string) => void };
    try {
      // Variable specifier: a cache-busting query is not a resolvable type path.
      const spec = "./router?foreign-embed";
      mod = await import(spec);
    } finally {
      g.window = prevWin;
      g.location = prevLoc;
    }
    expect(calls(mod)).toEqual(["replace /x"]);
  });

  test("a cross-origin host replaces too, yet is not a foreign embed", async () => {
    const g = globalThis as { window?: unknown; location?: unknown };
    const prevWin = g.window;
    const prevLoc = g.location;
    // A cross-origin parent: reading its location throws, like a real SecurityError.
    const host: Record<string, unknown> = {};
    Object.defineProperty(host, "location", {
      get() {
        throw new Error("SecurityError: cross-origin");
      },
    });
    host.parent = host;
    host.top = host;
    g.window = { ...(prevWin as object), parent: host, top: host };
    g.location = { ...(prevLoc as object), pathname: "/explorer/embed/w", search: "" };
    let mod: { pushHistory: (s: unknown, u: string) => void; IS_FOREIGN_EMBED: boolean };
    try {
      const spec = "./router?cross-origin-embed";
      mod = await import(spec);
    } finally {
      g.window = prevWin;
      g.location = prevLoc;
    }
    expect(mod.IS_FOREIGN_EMBED).toBe(false);
    expect(calls(mod)).toEqual(["replace /x"]);
  });
});

describe("navigateUrl replace keeps entry state", () => {
  test("replace:true without isDir passes the current history.state through", () => {
    const hist = globalThis.history as unknown as {
      state: unknown;
      replaceState: (...a: unknown[]) => void;
    };
    const prevReplace = hist.replaceState;
    const prevState = hist.state;
    const seen: unknown[] = [];
    hist.state = { fusedActiveTab: "x", fsDir: true };
    hist.replaceState = (s) => void seen.push(s);
    const prevDispatch = window.dispatchEvent;
    window.dispatchEvent = (() => true) as typeof window.dispatchEvent;
    try {
      navigateUrl("/preferences?tab=ai", { replace: true });
      expect(seen).toEqual([{ fusedActiveTab: "x", fsDir: true }]);
      navigateUrl("/preferences?tab=ai", { replace: true, isDir: false });
      expect(seen[1]).toEqual({ fsDir: false });
    } finally {
      window.dispatchEvent = prevDispatch;
      hist.replaceState = prevReplace;
      hist.state = prevState;
    }
  });
});

describe("navigateUrl replace option", () => {
  test("replace:true calls replaceState, never pushState, and still fires the nav event", () => {
    const hist = globalThis.history as unknown as {
      pushState: (...a: unknown[]) => void;
      replaceState: (...a: unknown[]) => void;
    };
    const prevPush = hist.pushState;
    const prevReplace = hist.replaceState;
    const calls: string[] = [];
    hist.pushState = (_s, _t, u) => void calls.push("push:" + u);
    hist.replaceState = (_s, _t, u) => void calls.push("replace:" + u);
    // The shim's addEventListener is a no-op, so observe dispatchEvent itself.
    let navEvents = 0;
    const prevDispatch = window.dispatchEvent;
    window.dispatchEvent = ((e: Event) => {
      if (e.type === NAV_EVENT) navEvents++;
      return true;
    }) as typeof window.dispatchEvent;
    try {
      navigateUrl("/preferences?tab=ai", { replace: true });
      expect(calls).toEqual(["replace:/preferences?tab=ai"]);
      expect(navEvents).toBe(1);
      navigateUrl("/preferences?tab=lan");
      expect(calls).toEqual(["replace:/preferences?tab=ai", "push:/preferences?tab=lan"]);
    } finally {
      window.dispatchEvent = prevDispatch;
      hist.pushState = prevPush;
      hist.replaceState = prevReplace;
    }
  });
});

describe("fs path <-> url codec", () => {
  test("a drive path folds backslashes and decodes back without a leading slash", () => {
    const url = urlForFsPath("C:\\Users\\x\\Fused\\app\\foo");
    expect(url.endsWith("/C%3A/Users/x/Fused/app/foo")).toBe(true);
    const joined = url
      .split("/")
      .filter((s) => s)
      .slice(-6)
      .map(decodeURIComponent)
      .join("/");
    expect(rootedFsPath(joined)).toBe("C:/Users/x/Fused/app/foo");
  });

  test("a bare drive re-roots to C:/", () => {
    expect(rootedFsPath("C:")).toBe("C:/");
    expect(encodeFsPathSegments("C:\\")).toBe("C%3A");
  });

  test("a POSIX path keeps its leading slash and a literal backslash", () => {
    expect(rootedFsPath("Users/me/a")).toBe("/Users/me/a");
    expect(encodeFsPathSegments("/home/u/we\\ird")).toBe("home/u/we%5Cird");
  });

  test("a UNC path stays one segment", () => {
    expect(encodeFsPathSegments("\\\\server\\share\\f")).toBe("%5C%5Cserver%5Cshare%5Cf");
  });
});

describe("keepQueryEmbed: a framed shell route keeps saying it is embedded", () => {
  test("embedded: ?embed=1 rides along, once, the query and hash kept", () => {
    expect(keepQueryEmbed("/marketplace", true)).toBe("/marketplace?embed=1");
    expect(keepQueryEmbed("/marketplace?category=ai#top", true)).toBe("/marketplace?category=ai&embed=1#top");
    expect(keepQueryEmbed("/ai-models/local?embed=1", true)).toBe("/ai-models/local?embed=1");
  });
  test("not embedded, or not a path on this server: unchanged", () => {
    expect(keepQueryEmbed("/marketplace", false)).toBe("/marketplace");
    expect(keepQueryEmbed("https://x.test/a", true)).toBe("https://x.test/a");
    expect(keepQueryEmbed("//x.test/a", true)).toBe("//x.test/a");
  });
});

// A WORKSPACE TAB'S HOP TO ANOTHER PAGE (§56 WS-5, D1585) is the host's: the
// frame's sink takes it and the host opens it as a new tab (or shows the tab
// on that address) — this page is not left, so its leave guard is never
// asked. Only a hop the sink leaves here (on this page) asks it.
describe("a hop the nav sink takes never asks the leave guard", () => {
  test("taken: no question, no push; left: asked, then pushed", async () => {
    const hist = globalThis.history as { pushState: (state: unknown, title: string, url: string) => void };
    const prevPush = hist.pushState;
    const pushed: string[] = [];
    hist.pushState = (_state, _title, url) => void pushed.push(url);
    let asked = 0;
    const off = registerLeaveGuard(() => {
      asked += 1;
      return true;
    });
    const sunk: string[] = [];
    installNavSink((href) => {
      sunk.push(href);
      return href.startsWith("/skills");
    });
    try {
      expect(await navigateUrl("/skills")).toBe(true);
      expect(asked).toBe(0);
      expect(pushed).toEqual([]);
      expect(await navigateUrl("/preferences?tab=ai")).toBe(true);
      expect(asked).toBe(1);
      expect(pushed).toEqual(["/preferences?tab=ai"]);
      expect(sunk).toEqual(["/skills", "/preferences?tab=ai"]);
    } finally {
      installNavSink(null);
      off();
      hist.pushState = prevPush;
    }
  });
});
