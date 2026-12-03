// The tray's own rules, the chip row that shows them, and the two gestures that
// fill it (inventory 03 §A/§C/§E). The pipeline is replaced wholesale — these
// are decisions this half of the app makes, and none of them needs a capture
// engine, a clipboard or a server.
import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { expect, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

const { AttachTray } = await import("./AttachTray");
const { ShotViewerBody } = await import("./ShotViewer");
const { liveViewable, receiptViewable, settleReceipts, toViewable } = await import("./attachApi");
const { useAttachments } = await import("./useAttachments");
const { ComposerCard } = await import("./Composer");
const { DEFAULT_EFFORT, DEFAULT_MODEL, DEFAULT_PERMISSION } = await import("./composer-defaults");
const { paneShotIn } = await import("../protocol/wire");
type Attachment = import("../shots/types").Attachment;
type Receipt = import("../shots/types").Receipt;
type AttachApi = import("./attachApi").AttachApi;
type Attachments = import("./useAttachments").Attachments;

let ids = 0;
function att(over: Partial<Attachment> = {}): Attachment {
  return { id: "a" + ++ids, kind: "image", view: "/shots/" + ids + ".png", ...over };
}

interface Spy {
  revoked: Attachment[];
  flashed: number;
}

function fakeApi(over: Partial<AttachApi> = {}): { api: AttachApi; spy: Spy } {
  const spy: Spy = { revoked: [], flashed: 0 };
  const api: AttachApi = {
    flash: () => {
      spy.flashed += 1;
      return () => {};
    },
    attachPane: async () => att({ kind: "pane", seat: "pane", thumb: "blob:pane" }),
    attachPaneFromBlob: async () => att({ kind: "pane", seat: "pane", thumb: "blob:pane" }),
    attachOverview: async () => att({ kind: "overview", view: "/shots/overview.png" }),
    attachCrops: async () => [],
    attachFiles: async function* (files) {
      for (const f of files) yield att({ kind: "file", name: f.name, view: "/shots/" + f.name });
    },
    attachPaths: (paths) =>
      paths.map((p) => att({ kind: "file", view: p, name: p, brought: true })),
    readDirs: (list) =>
      (list || []).map((s) => (s.view || "").replace(/\/[^/]*$/, "")).filter(Boolean),
    readDirsFor: (list) =>
      (list || []).map((s) => (s.view || "").replace(/\/[^/]*$/, "")).filter(Boolean),
    revoke: (a) => {
      if (a) spy.revoked.push(a);
    },
    toWire: (list) => (list || []).map((s) => ({ kind: s.kind, view: s.view })),
    receiptFor: (a): Receipt => ({ kind: a.kind, label: "attached", view: a.view }),
    probePruned: async () => false,
    dragHasAttachment: () => true,
    pathsFromDrop: () => [],
    filesFromPaste: () => [],
    ...over,
  };
  return { api, spy };
}

function mountTray(
  api: AttachApi,
  frame: HTMLIFrameElement | null = null,
  page?: () => { key: string; label: string; name: string } | null,
) {
  let hook: Attachments | undefined;
  function Host() {
    hook = useAttachments({
      api,
      frame: () => frame,
      flashHost: () => null,
      paneNoun: "preview",
      shotsDir: "/shots",
      ...(page ? { page } : {}),
    });
    return (
      <AttachTray
        items={hook.items}
        paneNoun="preview"
        onOpen={() => {}}
        onRemove={hook.remove}
      />
    );
  }
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(<Host />);
  });
  return {
    get: () => hook!,
    root: () => renderer!.root,
    /** Deliberately OUTSIDE `act` in the unmount test below, so React's paint
     *  cannot slip in ahead of the teardown. */
    unmount: () => renderer!.unmount(),
  };
}

test("chips land in the order the user brought them (T:11625)", async () => {
  const { api } = fakeApi();
  const tray = mountTray(api);
  await act(async () => {
    await tray.get().addFiles([
      { name: "one.csv" } as File,
      { name: "two.csv" } as File,
      { name: "three.csv" } as File,
    ]);
  });
  expect(tray.get().items.map((s) => s.name)).toEqual(["one.csv", "two.csv", "three.csv"]);
  // Three chips, and no pending seat left behind.
  expect(tray.get().items.every((s) => !s.pending)).toBe(true);
});

test("the pane seat is unique: a second capture REPLACES the first (D285, T:11309)", async () => {
  const { api, spy } = fakeApi();
  const tray = mountTray(api);
  await act(async () => {
    await tray.get().addFiles([{ name: "note.csv" } as File]);
  });
  await act(async () => {
    await tray.get().capture();
  });
  await act(async () => {
    await tray.get().capture();
  });
  const panes = tray.get().items.filter((s) => s.kind === "pane");
  expect(panes.length).toBe(1);
  // The replaced picture's blob URL is the only handle to it.
  expect(spy.revoked.length).toBe(1);
  expect(spy.flashed).toBe(2);
  // The file it stacked on top of keeps its place.
  expect(tray.get().items[0]!.name).toBe("note.csv");
});

test("with a page, the pane seat is ONE PER PAGE and the picture is stamped (WS-56)", async () => {
  const { api, spy } = fakeApi();
  let now = { key: "p1", label: "Alpha", name: "screenshot of the page “Alpha” (`/a`)" };
  const tray = mountTray(api, null, () => now);
  await act(async () => {
    await tray.get().capture();
  });
  now = { key: "p2", label: "Beta", name: "screenshot of the page “Beta” (`/b`)" };
  await act(async () => {
    await tray.get().capture();
  });
  const two = tray.get().items.filter((s) => s.kind === "pane");
  expect(two.map((s) => [s.page, s.pageLabel, s.name])).toEqual([
    ["p1", "Alpha", "screenshot of the page “Alpha” (`/a`)"],
    ["p2", "Beta", "screenshot of the page “Beta” (`/b`)"],
  ]);
  expect(spy.revoked.length).toBe(0);
  // A second press on Alpha retakes Alpha only.
  now = { key: "p1", label: "Alpha", name: "screenshot of the page “Alpha” (`/a`)" };
  await act(async () => {
    await tray.get().capture();
  });
  const three = tray.get().items.filter((s) => s.kind === "pane");
  expect(three.map((s) => s.page)).toEqual(["p1", "p2"]);
  expect(three[0]!.id).not.toBe(two[0]!.id);
  expect(three[1]!.id).toBe(two[1]!.id);
  expect(spy.revoked.length).toBe(1);
});

test("a tab switched DURING the capture: the picture is refused, never named for the old page (review, PR #2616)", async () => {
  let now = { key: "p1", label: "Alpha", name: "screenshot of the page “Alpha” (`/a`)" };
  const { api, spy } = fakeApi({
    attachPane: async () => {
      // The switch lands while the shutter is open.
      now = { key: "p2", label: "Beta", name: "screenshot of the page “Beta” (`/b`)" };
      return att({ kind: "pane", seat: "pane", thumb: "blob:pane" });
    },
  });
  const tray = mountTray(api, null, () => now);
  await act(async () => {
    await tray.get().capture();
  });
  expect(tray.get().items.filter((s) => s.kind === "pane")).toHaveLength(0);
  expect(spy.revoked).toHaveLength(1);
  expect(tray.get().refusal).toContain("the page changed");
});

test("a REFUSED recapture keeps the picture already in the seat (Bugbot #1064)", async () => {
  // The seat is unique, so the second click replaces the first — but a capture
  // that timed out or failed to encode is still an attachment, with `view: null`
  // and the reason in `viewNote`. Swapping it in threw away a screenshot the
  // reader already had and could still send. The picture stays, and the refusal
  // speaks through its caveat instead.
  let shots = 0;
  const { api, spy } = fakeApi({
    attachPane: async () => {
      shots += 1;
      return shots === 1
        ? att({ kind: "pane", seat: "pane", thumb: "blob:pane", viewNote: "the map tiles were still loading" })
        : att({ kind: "pane", seat: "pane", view: null, viewNote: "the pane did not answer" });
    },
  });
  const tray = mountTray(api);
  await act(async () => {
    await tray.get().capture();
  });
  const good = tray.get().items.find((s) => s.kind === "pane")!;
  expect(good.view).toBeTruthy();
  await act(async () => {
    await tray.get().capture();
  });
  const panes = tray.get().items.filter((s) => s.kind === "pane");
  expect(panes.length).toBe(1);
  // THE PICTURE SURVIVED, and it is the same one.
  expect(panes[0]!.id).toBe(good.id);
  expect(panes[0]!.view).toBe(good.view);
  // …and it never had its only handle pulled.
  expect(spy.revoked.map((a) => a.id)).not.toContain(good.id);
  // THE REFUSAL DOES NOT SPEAK THROUGH THE PICTURE'S CAVEAT. `viewNote` says
  // what THIS picture does not show and rides the wire under the receipt, so
  // the retry's sentence must not land on a screenshot that is perfectly good —
  // and the original capture's own caveat must survive (Bugbot #1064).
  expect(panes[0]!.viewNote).toBe("the map tiles were still loading");
});

test("a REFUSED recapture SAYS SO beside the chips, and the line goes on its own", async () => {
  // The picture survives (above) — and until now the click left no other
  // trace: the seat pulsed, the tray came back unchanged, nothing said why.
  // The refusal's sentence is exposed as `refusal`, drawn under the chips by
  // AttachTray, cleared after REFUSAL_SHOWN_MS and at the next capture.
  const { REFUSAL_SHOWN_MS } = await import("./useAttachments");
  let shots = 0;
  const { api } = fakeApi({
    attachPane: async () => {
      shots += 1;
      return shots === 1
        ? att({ kind: "pane", seat: "pane", thumb: "blob:pane" })
        : att({ kind: "pane", seat: "pane", view: null, why: "the UDF node could not be captured" });
    },
  });
  const tray = mountTray(api);
  await act(async () => {
    await tray.get().capture();
  });
  expect(tray.get().refusal).toBeNull();
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (...a: unknown[]) => {
    warned.push(a.map(String).join(" "));
  };
  try {
    await act(async () => {
      await tray.get().capture();
    });
  } finally {
    console.warn = warn;
  }
  expect(tray.get().refusal).toBe(
    "Couldn't retake the screenshot: the UDF node could not be captured",
  );
  expect(warned.join("\n")).toContain("the UDF node could not be captured");
  // The good picture is still the seat's, untouched.
  expect(tray.get().items.filter((s) => s.kind === "pane").length).toBe(1);
  expect(tray.get().items[0]!.view).toBeTruthy();
  // Drawn under the chips, as a status line, not as a chip.
  const r = create(
    <AttachTray items={tray.get().items} paneNoun="preview" onOpen={() => {}} onRemove={() => {}} notice={tray.get().refusal} />,
  );
  const notice = r.root.findAll((n) => n.props.className === "c-attach-notice");
  expect(notice.length).toBe(1);
  expect(notice[0]!.props.role).toBe("status");
  // A FIRST capture that fails is still a chip of its own (T:11305), and no
  // notice: there the chip is the whole news.
  const fresh = mountTray(
    fakeApi({
      attachPane: async () => att({ kind: "pane", seat: "pane", view: null, why: "no pane" }),
    }).api,
  );
  await act(async () => {
    await fresh.get().capture();
  });
  expect(fresh.get().refusal).toBeNull();
  expect(fresh.get().items.length).toBe(1);
  // …and the next capture clears the line at once; the timer clears it too.
  shots = 0;
  await act(async () => {
    await tray.get().capture();
  });
  expect(tray.get().refusal).toBeNull();
  expect(REFUSAL_SHOWN_MS).toBeGreaterThan(3000);
});

test("the camera is inert while a capture is in flight (T:11203 shotBusy)", async () => {
  let release: ((a: Attachment) => void) | null = null;
  const { api } = fakeApi({
    attachPane: () =>
      new Promise<Attachment>((res) => {
        release = res;
      }),
  });
  const tray = mountTray(api);
  let first: Promise<void> | undefined;
  act(() => {
    first = tray.get().capture();
  });
  expect(tray.get().capturing).toBe(true);
  // A second press while the first is out is refused, and adds nothing.
  await act(async () => {
    await tray.get().capture();
  });
  expect(tray.get().items.length).toBe(0);
  await act(async () => {
    release!(att({ kind: "pane" }));
    await first;
  });
  expect(tray.get().capturing).toBe(false);
  expect(tray.get().items.length).toBe(1);
});

test("the chip's ✕ removes THIS one, revokes it, and leaves the others (T:10654)", async () => {
  const { api, spy } = fakeApi();
  const tray = mountTray(api);
  await act(async () => {
    await tray.get().addFiles([{ name: "a.csv" } as File, { name: "b.csv" } as File]);
  });
  const gone = tray.get().items[0]!;
  act(() => {
    tray.get().remove(gone);
  });
  expect(tray.get().items.map((s) => s.name)).toEqual(["b.csv"]);
  expect(spy.revoked).toContain(gone);
});

test("a send empties the tray into the wire, the read rules and the receipts", async () => {
  const { api } = fakeApi();
  const tray = mountTray(api);
  await act(async () => {
    await tray.get().addPaths(["/home/me/data/rows.csv"]);
  });
  let out: ReturnType<Attachments["take"]> | undefined;
  act(() => {
    out = tray.get().take();
  });
  expect(tray.get().items.length).toBe(0);
  expect(out!.blocks.length).toBe(1);
  expect(paneShotIn(out!.blocks[0]!)).toEqual([{ kind: "file", view: "/home/me/data/rows.csv" }]);
  // One Read rule per directory, and never the shots dir the spawn line already
  // allows (T:11698).
  expect(out!.readDirs).toEqual(["/home/me/data"]);
  expect(out!.receipts.length).toBe(1);
  expect(out!.items.length).toBe(1);
});

test("a send that never landed hands them back PREPENDED (T:16093, 16708)", async () => {
  const { api } = fakeApi();
  const tray = mountTray(api);
  await act(async () => {
    await tray.get().addFiles([{ name: "was-in-flight.csv" } as File]);
  });
  let out: ReturnType<Attachments["take"]> | undefined;
  act(() => {
    out = tray.get().take();
  });
  // A picture attached WHILE the send was in flight keeps its place after the
  // ones that were already waiting.
  await act(async () => {
    await tray.get().addFiles([{ name: "typed-after.csv" } as File]);
  });
  act(() => {
    tray.get().giveBack(out!.items);
  });
  expect(tray.get().items.map((s) => s.name)).toEqual(["was-in-flight.csv", "typed-after.csv"]);
});

// ---- one picture per page per view (D1575) ---------------------------------

/** A readable frame scrolled to `sy`: what the camera's view signature reads. */
function viewFrame(sy: number): HTMLIFrameElement {
  const root = { tagName: "HTML", style: {}, scrollLeft: 0, scrollTop: sy, scrollWidth: 1200, scrollHeight: 3000 };
  return {
    contentDocument: {
      defaultView: { scrollX: 0, scrollY: sy, innerWidth: 1200, innerHeight: 800 },
      documentElement: root,
      scrollingElement: root,
      getElementsByTagName: () => [root],
    },
  } as unknown as HTMLIFrameElement;
}

async function pagedShot(frame: HTMLIFrameElement, key = "/w/a.html", paged = true, over: Partial<AttachApi> = {}) {
  const { api } = fakeApi(over);
  const page = { key, label: "a.html", name: "screenshot of the page “a.html”" };
  const tray = mountTray(api, frame, paged ? () => page : undefined);
  await act(async () => {
    await tray.get().capture();
  });
  return tray;
}

const overviewOf = (page: string, viewSig: string | undefined, view: string | null = "/shots/ov.png"): Attachment =>
  att({ kind: "overview", view, page, ...(viewSig ? { viewSig } : {}) });

test("the camera records which view of the page it took (never on the wire)", async () => {
  const tray = await pagedShot(viewFrame(200));
  const shot = tray.get().items.find((s) => s.kind === "pane")!;
  expect(shot.viewSig).toBe("0,200,1200,800,1200,3000");
  // A chat with no pages records nothing.
  const plain = await pagedShot(viewFrame(200), "/w/a.html", false);
  expect(plain.get().items.find((s) => s.kind === "pane")!.viewSig).toBeUndefined();
});

test("same page, same view as the overview: the screenshot is off the wire and the receipts, and a failed send hands it back", async () => {
  const tray = await pagedShot(viewFrame(200));
  const shot = tray.get().items.find((s) => s.kind === "pane")!;
  const ov = overviewOf("/w/a.html", shot.viewSig);
  let out: ReturnType<Attachments["take"]> | undefined;
  act(() => {
    out = tray.get().take([ov]);
  });
  expect(paneShotIn(out!.blocks[0]!).map((e) => e.kind)).toEqual(["overview"]);
  expect(out!.receipts.map((r) => r.kind)).toEqual(["overview"]);
  // Still the send's to give back: the tray empties as ever…
  expect(tray.get().items).toHaveLength(0);
  expect(out!.items.map((s) => s.id)).toEqual([shot.id]);
  // …and a send that never landed puts it back, for the retry to decide again.
  act(() => {
    tray.get().giveBack(out!.items);
  });
  expect(tray.get().items.map((s) => s.id)).toEqual([shot.id]);
});

test("both kept: scrolled since, another view mode, a view that could not be read, a failed overview", async () => {
  const cases: Array<[string, (sig: string) => Attachment]> = [
    ["scrolled", () => overviewOf("/w/a.html", "0,900,1200,800,1200,3000")],
    ["another mode", (sig) => overviewOf("/w/a.html?_mode=code", sig)],
    ["unknown", () => overviewOf("/w/a.html", undefined)],
    ["failed overview", (sig) => overviewOf("/w/a.html", sig, null)],
  ];
  for (const [, ov] of cases) {
    const tray = await pagedShot(viewFrame(200));
    const sig = tray.get().items[0]!.viewSig!;
    let out: ReturnType<Attachments["take"]> | undefined;
    act(() => {
      out = tray.get().take([ov(sig)]);
    });
    expect(paneShotIn(out!.blocks[0]!).map((e) => e.kind)).toEqual(["overview", "pane"]);
    expect(out!.receipts).toHaveLength(2);
  }
  // A cross-origin frame: no signature, so nothing to match.
  const xo = await pagedShot({ contentDocument: null } as unknown as HTMLIFrameElement);
  expect(xo.get().items[0]!.viewSig).toBeUndefined();
});

test("scrolled while the picture was being taken: no signature, so the screenshot is never left off", async () => {
  const frame = viewFrame(200);
  const win = frame.contentDocument!.defaultView as unknown as { scrollY: number };
  const tray = await pagedShot(frame, "/w/a.html", true, {
    attachPane: async () => {
      win.scrollY = 900;
      return att({ kind: "pane", seat: "pane", thumb: "blob:pane" });
    },
  });
  // …even when the page is back at the view read as the capture started.
  win.scrollY = 200;
  const shot = tray.get().items.find((s) => s.kind === "pane")!;
  expect(shot.viewSig).toBeUndefined();
  let out: ReturnType<Attachments["take"]> | undefined;
  act(() => {
    out = tray.get().take([overviewOf("/w/a.html", "0,200,1200,800,1200,3000")]);
  });
  expect(paneShotIn(out!.blocks[0]!).map((e) => e.kind)).toEqual(["overview", "pane"]);
});

test("outside the paged posture nothing is left off, whatever the signatures say", async () => {
  const { api } = fakeApi();
  const tray = mountTray(api);
  await act(async () => {
    await tray.get().capture();
  });
  const shot = tray.get().items[0]!;
  shot.page = "/w/a.html";
  shot.viewSig = "1";
  let out: ReturnType<Attachments["take"]> | undefined;
  act(() => {
    out = tray.get().take([overviewOf("/w/a.html", "1")]);
  });
  expect(paneShotIn(out!.blocks[0]!).map((e) => e.kind)).toEqual(["overview", "pane"]);
});

test("an empty tray puts nothing on the wire", () => {
  const { api } = fakeApi();
  const tray = mountTray(api);
  let out: ReturnType<Attachments["take"]> | undefined;
  act(() => {
    out = tray.get().take();
  });
  expect(out).toEqual({ blocks: [], readDirs: [], receipts: [], items: [] });
});

// ---- the chips themselves --------------------------------------------------

function chipsOf(items: Attachment[]) {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(
      <AttachTray items={items} paneNoun="preview" onOpen={() => {}} onRemove={() => {}} />
    );
  });
  return renderer!.root;
}

test("the WHOLE chip is the door for a picture and for a file, and a refusal has none", () => {
  const root = chipsOf([
    att({ kind: "pane", thumb: "blob:x" }),
    att({ kind: "file", name: "rows.csv", size: 2048 }),
    att({ kind: "image", view: null, why: "could not be saved" }),
  ]);
  // P2-4: one button per openable chip, holding the thumb-or-glyph AND the
  // words — not a 22px hit area with dead text beside it.
  const doors = root.findAll(
    (n) => n.type === "button" && String(n.props.className) === "c-chip-door",
  );
  expect(doors.length).toBe(2);
  // The picture's door holds the thumbnail; the file's holds the lucide glyph.
  expect(doors[0]!.findAllByProps({ className: "c-shotthumb" }).length).toBe(1);
  expect(doors[1]!.findAllByProps({ className: "c-pinlbl" }).length).toBe(1);
  // Both doors hold their own words, which is the point of the change.
  for (const door of doors) {
    expect(door.findAllByProps({ className: "c-txt" }).length).toBe(1);
  }
  // A refused attachment has nothing to open, so its body is not a button —
  // one "failed" chip shape, whatever kind failed (T:10722-10726).
  const inert = root.findAll(
    (n) => n.type === "span" && String(n.props.className) === "c-chip-door is-inert",
  );
  expect(inert.length).toBe(1);
});

test("the door's SPOKEN name says what is behind it — pixels or details", () => {
  // T uses two suffixes on purpose: " — open full size" for a THUMBNAIL
  // (T:7212), " — open details" for the glyph door (T:7158, T:10842). A `.zip`
  // has no pixels to see full size, so one suffix for both promised something
  // the viewer cannot deliver. The `title` beside it already split on the same
  // fact; `ui/Receipts.tsx` was already correct.
  const root = chipsOf([
    att({ kind: "pane", thumb: "blob:x" }),
    att({ kind: "file", name: "rows.csv", size: 2048 }),
  ]);
  const doors = root.findAll(
    (n) => n.type === "button" && String(n.props.className) === "c-chip-door",
  );
  expect(String(doors[0]!.props["aria-label"])).toContain(" — open full size");
  expect(String(doors[0]!.props["aria-label"])).not.toContain("open details");
  expect(String(doors[1]!.props["aria-label"])).toContain(" — open details");
  expect(String(doors[1]!.props["aria-label"])).not.toContain("full size");
  // The title splits the same way, which is what this was made consistent with.
  expect(String(doors[0]!.props.title)).toContain("full size");
  expect(String(doors[1]!.props.title)).toBe("Click to see what is attached");
});

test("NO EMOJI on a chip — the glyph is a lucide icon (P2-7)", () => {
  const root = chipsOf([att({ kind: "file", name: "rows.csv", size: 2048 })]);
  const glyph = root.findByProps({ className: "c-pinlbl" });
  // An svg element, not a text node: `findAllByType("svg")` is what a lucide
  // icon renders down to under react-test-renderer.
  expect(glyph.findAllByType("svg").length).toBe(1);
});

test("a file says how big it is and a refusal says why, on the row (T:7112, 7172)", () => {
  const root = chipsOf([
    att({ kind: "file", name: "rows.csv", size: 2048 }),
    att({ kind: "pane", view: null, why: "could not be saved" }),
  ]);
  const rows = root
    .findAll((n) => n.type === "span" && n.props.className === "c-txt")
    .map((n) => String(n.props.children));
  expect(rows[0]).toBe("rows.csv · 2 KB");
  expect(rows[1]).toBe("no pane screenshot — could not be saved");
});

test("a chip whose bytes are still on their way says so, and cannot be removed yet", () => {
  let removed = 0;
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(
      <AttachTray
        items={[att({ kind: "file", view: null, pending: true })]}
        paneNoun="preview"
        onOpen={() => {}}
        onRemove={() => {
          removed += 1;
        }}
      />
    );
  });
  const x = renderer!.root.findAll((n) => n.type === "button" && !!n.props.disabled);
  expect(x.length).toBe(1);
  expect(removed).toBe(0);
});

test("an empty tray with no annotation chips draws no row at all", () => {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(
      <AttachTray items={[]} paneNoun="preview" onOpen={() => {}} onRemove={() => {}} />
    );
  });
  expect(renderer!.toJSON()).toBe(null);
});

// ---- paste and drop gating (T:11719-11790) --------------------------------

test("paste: only a clipboard carrying FILES is taken; words reach the box", () => {
  const { api } = fakeApi({
    filesFromPaste: (ev) => (ev.clipboardData ? [{ name: "shot.png" } as File] : []),
  });
  const taken: File[][] = [];
  const onPaste = (ev: { clipboardData?: DataTransfer | null; preventDefault(): void }) => {
    const picks = api.filesFromPaste(ev);
    if (!picks.length) return;
    ev.preventDefault();
    taken.push(picks);
  };
  let prevented = 0;
  onPaste({ clipboardData: null, preventDefault: () => (prevented += 1) });
  expect(taken.length).toBe(0);
  expect(prevented).toBe(0);
  onPaste({ clipboardData: {} as DataTransfer, preventDefault: () => (prevented += 1) });
  expect(taken.length).toBe(1);
  expect(prevented).toBe(1);
});

test("drop: real paths win over a copy of the same bytes (T:11777)", async () => {
  const { api } = fakeApi({
    pathsFromDrop: () => ["/home/me/x.png"],
  });
  const tray = mountTray(api);
  const dt = {
    types: ["Files", "application/x-fused-path"],
    files: [{ name: "x.png" } as File],
  } as unknown as DataTransfer;
  await act(async () => {
    const paths = api.pathsFromDrop(dt);
    if (paths.length) await tray.get().addPaths(paths);
    else await tray.get().addFiles(Array.from(dt.files));
  });
  // No upload happened: the path is the user's own file (`brought`).
  expect(tray.get().items.map((s) => s.view)).toEqual(["/home/me/x.png"]);
  expect(tray.get().items[0]!.brought).toBe(true);
});

// ---- the composer row re-prices itself when the seat changes (§G) ---------

const controls = {
  model: DEFAULT_MODEL,
  effort: DEFAULT_EFFORT,
  permission: DEFAULT_PERMISSION,
  setModel() {},
  setEffort() {},
  setPermission() {},
};

test("the camera seat and the chip row both bump the row's fit revision", () => {
  let renderer: ReactTestRenderer | undefined;
  const card = (over: Record<string, unknown>) => (
    <ComposerCard
      variant="chat"
      file="/p/app.py"
      sessionId=""
      controls={controls}
      status="idle"
      onSend={() => {}}
      onStop={() => {}}
      {...over}
    />
  );
  act(() => {
    renderer = create(card({}));
  });
  const seats = () => renderer!.root.findByProps({ className: "c-composer-row" }).props.children;
  // Empty by default: the camera moved into the `#anncta` strip on 2026-08-27,
  // so nothing occupies the seat — but the seat exists.
  expect(seats().some((c: unknown) => c === undefined || c === null || c === false)).toBe(true);
  act(() => {
    renderer!.update(
      card({ camera: <button type="button" className="c-viewshot-pill" />, fitRevision: 2 }),
    );
  });
  expect(
    renderer!.root.findAll((n) => n.props.className === "c-viewshot-pill").length,
  ).toBe(1);
  // Attachments alone make the composer sendable, with no words at all (T:17903)
  // — and Send carries no `disabled` for any of it (T:4187).
  act(() => {
    renderer!.update(card({ hasAttachments: true }));
  });
  const send = renderer!.root.findByProps({ className: "c-send" });
  expect(send.props.disabled).toBeUndefined();
  expect(send.props.title).toBe("Send");
});

test("the paperclip: shown only with a picks handler, hands the picks over, off while the box is blocked", () => {
  let renderer: ReactTestRenderer | undefined;
  const got: File[][] = [];
  const card = (over: Record<string, unknown>) => (
    <ComposerCard
      variant="chat"
      file="/p/app.py"
      sessionId=""
      controls={controls}
      status="idle"
      onSend={() => {}}
      onStop={() => {}}
      {...over}
    />
  );
  const clip = () => renderer!.root.findAll((n) => n.type === "button" && n.props.className === "c-pill c-attachbtn");
  act(() => {
    renderer = create(card({}));
  });
  expect(clip().length).toBe(0);
  act(() => {
    renderer!.update(card({ onAttachFiles: (f: File[]) => got.push(f) }));
  });
  expect(clip().length).toBe(1);
  expect(clip()[0]!.props.disabled).toBe(false);
  // Two seats, one road: the shelf's clip and the folded card's (`c-attach-idle`).
  const idle = () => renderer!.root.findAll((n) => n.type === "button" && /\bc-attach-idle\b/.test(n.props.className ?? ""));
  expect(idle().length).toBe(1);
  // This card mounts folded (no focus in it): the folded seat shows.
  expect(idle()[0]!.props.className).toBe("c-attach-idle");
  const inputs = renderer!.root.findAllByProps({ type: "file" });
  expect(inputs.length).toBe(2);
  const input = inputs[0]!;
  const file = new File(["x"], "a.txt");
  act(() => {
    input.props.onChange({ target: { files: [file], value: "C:/fakepath/a.txt" } });
  });
  expect(got).toEqual([[file]]);
  act(() => {
    renderer!.update(card({ onAttachFiles: () => {}, blocked: true, blockedReason: "Waiting on a scheduled message" }));
  });
  expect(clip()[0]!.props.disabled).toBe(true);
  expect(clip()[0]!.props.title).toBe("Waiting on a scheduled message");
});

test("the mic: shown only where the machine can record, right of the paperclip, off while the box is blocked", () => {
  let renderer: ReactTestRenderer | undefined;
  const card = (over: Record<string, unknown>) => (
    <ComposerCard
      variant="chat"
      file="/p/app.py"
      sessionId=""
      controls={controls}
      status="idle"
      onSend={() => {}}
      onStop={() => {}}
      onAttachFiles={() => {}}
      {...over}
    />
  );
  const buttons = (cls: RegExp) =>
    renderer!.root.findAll((n) => n.type === "button" && cls.test(n.props.className ?? ""));
  act(() => {
    renderer = create(card({}));
  });
  expect(buttons(/\bc-micbtn\b/).length).toBe(0);
  expect(buttons(/\bc-mic-idle\b/).length).toBe(0);
  act(() => {
    renderer!.update(card({ dictate: true }));
  });
  // Two seats, as the paperclip has: the shelf's pill and the folded card's.
  const shelf = buttons(/\bc-micbtn\b/);
  expect(shelf.length).toBe(1);
  expect(shelf[0]!.props.className).toBe("c-pill c-micbtn");
  expect(shelf[0]!.props["aria-label"]).toBe("Dictate");
  expect(shelf[0]!.props.disabled).toBe(false);
  // This card mounts folded (no focus in it): the folded seat shows.
  expect(buttons(/\bc-mic-idle\b/)[0]!.props.className).toBe("c-mic-idle");
  // The Bots order in both rows: attach, then mic.
  const order = (row: string, clip: RegExp, mic: RegExp) => {
    const names = renderer!.root
      .findByProps({ className: row })
      .findAll((n) => n.type === "button")
      .map((n) => String(n.props.className ?? ""));
    return [names.findIndex((c) => clip.test(c)), names.findIndex((c) => mic.test(c))];
  };
  const [clipAt, micAt] = order("c-composer-row", /\bc-attachbtn\b/, /\bc-micbtn\b/);
  expect(micAt).toBe(clipAt + 1);
  const [idleClipAt, idleMicAt] = order("c-composer-idle-end", /\bc-attach-idle\b/, /\bc-mic-idle\b/);
  expect(idleMicAt).toBe(idleClipAt + 1);
  act(() => {
    renderer!.update(card({ dictate: true, blocked: true, blockedReason: "Waiting on a scheduled message" }));
  });
  expect(buttons(/\bc-micbtn\b/)[0]!.props.disabled).toBe(true);
  expect(buttons(/\bc-micbtn\b/)[0]!.props.title).toBe("Waiting on a scheduled message");
});

test("a live take holds the When pill: a schedule never leaves with words still on their way back", async () => {
  // Bugbot, PR #2372, first for the calendar's hop and kept by the When pill
  // that replaced it (2026-11-29): a scheduled send files what the box holds,
  // so a take still recording or being transcribed would land in neither place.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url === "/api/capture" && (!init?.method || init.method === "GET")) {
      return json({ sources: { audio: { available: true, granted: true, reason: null } } });
    }
    if (url === "/api/capture/start") {
      return json({ id: "c1", mode: "audio", path: "/r/a.m4a", jobId: "cap1", maxSeconds: 120, state: "recording" });
    }
    if (url === "/api/jobs") return json({ jobs: [{ id: "cap1", state: "running" }] });
    return json({ id: "c1", mode: "audio", state: "cancelled", path: null, url: null, seconds: 1, maxSeconds: 120, jobId: "cap1" });
  }) as unknown as typeof fetch;
  let renderer: ReactTestRenderer | undefined;
  try {
    act(() => {
      renderer = create(
        <ComposerCard
          variant="chat"
          file="/p/app.py"
          sessionId=""
          controls={controls}
          status="idle"
          onSend={() => {}}
          onStop={() => {}}
          dictate
        />,
      );
    });
    const one = (cls: RegExp) =>
      renderer!.root.findAll((n) => n.type === "button" && cls.test(n.props.className ?? ""))[0]!;
    expect(one(/\bc-when-sel\b/).props.disabled).toBe(false);
    await act(async () => {
      one(/\bc-micbtn\b/).props.onClick();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(one(/\bc-micbtn\b/).props.className).toContain("is-rec");
    expect(one(/\bc-when-sel\b/).props.disabled).toBe(true);
    expect(one(/\bc-when-sel\b/).props.title).toBe("Finish or discard the dictation first");
  } finally {
    // Unmounting cancels the take; the stub answers that call too.
    await act(async () => {
      renderer?.unmount();
      await new Promise((r) => setTimeout(r, 10));
    });
    globalThis.fetch = realFetch;
  }
});

test("the tray's own record is what a send and an unmount read — not the last render", async () => {
  // WHAT `live.current` IS FOR, and why a render is too late to write it.
  //
  // Every road into the tray writes after an await (`api` is the network), and
  // two things read the result without waiting for a paint: `take()`, which must
  // send what the tray holds at THAT moment, and the unmount cleanup, which is
  // the only thing left that can release these Blobs. Refreshed in the RENDER
  // body, the record missed everything written since the last paint — so a send
  // fired in that window went out WITHOUT the picture the user just added, and a
  // chat closed in it pinned that picture's Blob for the life of the page with
  // the chip that was its only other handle already gone.
  //
  // One `act` batch, no paint between the calls, which is that window exactly.
  const { api, spy } = fakeApi();
  const tray = mountTray(api);
  const back = att({ kind: "file", view: "/x/a.png", name: "a.png", brought: true });
  act(() => {
    // `giveBack` stands in for all four roads — they share one committer, and it
    // is the only one that needs no await to reach it.
    tray.get().giveBack([back]);
    // A send fired before the chip has painted carries it...
    expect(tray.get().take().items).toEqual([back]);
    // ...and so does the unmount revoke, which reads the same record.
    tray.get().giveBack([back]);
    tray.unmount();
  });
  expect(spy.revoked).toEqual([back]);
});

test("THE CAMERA TELLS THE PIPELINE WHETHER THE PANE IS OURS TO READ (Bugbot #1064)", async () => {
  // `xo` is the only thing that admits the tab share (T:9963), and the camera is
  // the only caller that knows which frame is being photographed. Asked for with
  // no options at all — as it was — a cross-origin pane the native path could
  // not shoot fell through to a DOM clone of a document this page cannot open.
  const seen: (boolean | undefined)[] = [];
  const { api } = fakeApi({
    attachPane: async (_frame, opts) => {
      seen.push(opts?.xo);
      return att({ kind: "pane", seat: "pane", thumb: "blob:pane" });
    },
  });
  const xoFrame = {
    get contentDocument(): Document {
      throw new Error("cross-origin");
    },
  } as unknown as HTMLIFrameElement;
  const xo = mountTray(api, xoFrame);
  await act(async () => {
    await xo.get().capture();
  });
  expect(seen).toEqual([true]);

  // And a pane on our own origin is NOT offered the tab share: it has a document
  // to clone, and a share prompt for a page we can read is a prompt for nothing.
  const ours = mountTray(api, { contentDocument: {} as Document } as HTMLIFrameElement);
  await act(async () => {
    await ours.get().capture();
  });
  expect(seen).toEqual([true, false]);
});

test("A PLACEHOLDER ALWAYS BECOMES A CHIP, even when the pipeline throws", async () => {
  // `attachFile` is written never to throw, and the tray must not depend on it:
  // a rejected iteration used to have the placeholder REMOVED, so the picture the
  // user dropped vanished with no chip, no error and nothing to retry from
  // (Bugbot, PR #1064). Every gesture gets an answer, even a refusal.
  const { api } = fakeApi({
    attachFiles: async function* (files) {
      yield att({ kind: "file", name: files[0]!.name, view: "/shots/one.csv" });
      throw new Error("disk full");
    },
  });
  const tray = mountTray(api);
  await act(async () => {
    await tray.get().addFiles([{ name: "one.csv" } as File, { name: "two.csv" } as File]);
  });
  const items = tray.get().items;
  expect(items.map((s) => s.name)).toEqual(["one.csv", "two.csv"]);
  // The one that landed is an ordinary attachment; the one that did not says so
  // ON THE ROW, and rides the message as a refusal exactly as a failed upload
  // does (T:11305).
  expect(items[0]!.view).toBe("/shots/one.csv");
  expect(items[1]!.view).toBeNull();
  expect(items[1]!.why).toBe("could not be saved");
  expect(items[1]!.viewNote).toBe("not attached: it could not be saved (disk full)");
  // And no placeholder is left claiming a file is still on its way.
  expect(items.every((s) => !s.pending)).toBe(true);
});

test("discard() empties the tray for good: ready chips revoked, late bytes revoked on arrival", async () => {
  // Somebody else sent this conversation's draft (the Board's drag of a Done
  // row into In Progress), files included, off the server's copy. The tray is
  // holding handles to a message that already went (Bugbot, PR #1140).
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const { api, spy } = fakeApi({
    attachFiles: async function* (files) {
      yield att({ kind: "file", name: files[0]!.name, view: "/shots/ready.csv" });
      await gate;
      yield att({ kind: "file", name: files[1]!.name, view: "/shots/late.csv" });
    },
  });
  const tray = mountTray(api);
  let adding!: Promise<void>;
  await act(async () => {
    adding = tray.get().addFiles([{ name: "ready.csv" } as File, { name: "late.csv" } as File]);
    await Promise.resolve();
  });
  // A placeholder has no name yet — only the ready one does.
  expect(tray.get().items.map((s) => [s.name ?? null, !!s.pending])).toEqual([
    ["ready.csv", false],
    [null, true],
  ]);
  const ready = tray.get().items[0]!;
  act(() => {
    tray.get().discard();
  });
  // Gone now, and the ready one's handle released — unlike `take()`, which
  // keeps its pictures alive for a `giveBack`.
  expect(tray.get().items).toEqual([]);
  expect(spy.revoked).toContain(ready);
  // The late one lands after the discard: revoked, never seated, no refusal
  // chip either — nothing that could autosave an attachments-only draft.
  await act(async () => {
    release();
    await adding;
  });
  expect(tray.get().items).toEqual([]);
  expect(spy.revoked.map((a) => a.view)).toContain("/shots/late.csv");
});

test("discard() also disowns a capture and a path registration still in flight", async () => {
  // Bugbot, PR #1140: `addFiles` was the only path that checked, so a camera
  // shot or an `addPaths` (the peek's draft re-seed) past its await still seated
  // into the emptied tray and autosaved the sent files back. `attachPaths` is
  // synchronous, so its window is the one microtask between the hook's `await`
  // and its commit — which is exactly where a discard fired in the same tick
  // lands.
  let releasePane!: () => void;
  const { api, spy } = fakeApi({
    attachPane: () =>
      new Promise((r) => {
        releasePane = () => r(att({ kind: "pane", seat: "pane", thumb: "blob:late-pane" }));
      }),
    attachPaths: (paths) =>
      paths.map((p) => att({ kind: "file", view: p, name: p, brought: true })),
  });
  const tray = mountTray(api);
  let capturing!: Promise<void>;
  let adding!: Promise<() => void>;
  await act(async () => {
    capturing = tray.get().capture();
    await Promise.resolve();
    adding = tray.get().addPaths(["/late/a.csv"]);
    // Same tick as the registration, before its continuation runs.
    tray.get().discard();
    await adding;
    releasePane();
    await capturing;
  });
  expect(tray.get().items).toEqual([]);
  expect(spy.revoked.map((a) => a.thumb ?? a.view)).toEqual(
    expect.arrayContaining(["blob:late-pane", "/late/a.csv"]),
  );
});

// ---- D8: the picture an OPEN viewer is showing ----------------------------

/** The `<img>` the viewer's body is drawing, which is the whole of what the
 *  user is looking at (`ShotViewerBody` is the seam the chassis' portal cannot
 *  be mounted through). */
function picIn(el: React.ReactElement): string {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(el);
  });
  const imgs = r.root.findAllByType("img");
  return imgs.length ? String(imgs[0]!.props.src ?? "") : "";
}

test("a viewer open on a pending shot follows it onto disk (D8)", () => {
  // `viewing` was a frozen COPY of the row it was opened from, and a pending
  // row's copy carries a `blob:` handle. A receipt clicked before its send's
  // `start` came back therefore held that handle while the send landed:
  // `settleReceipts` re-points the rows at the copy on disk and the spent
  // handles are revoked a commit later, and no store write reaches a snapshot —
  // so the picture went blank UNDER the user in the one place they had opened it
  // to look at it.
  const pic = att({ kind: "pane", view: "/shots/pane.png", thumb: "blob:fused/pane" });
  // What the chip's own door hands the viewer, and what the viewer keeps.
  const opened = toViewable(pic);
  expect(liveViewable(opened, [pic], [])).toEqual(opened);
  expect(picIn(<ShotViewerBody shot={liveViewable(opened, [pic], [])} paneNoun="preview" />)).toBe(
    "blob:fused/pane",
  );

  // THE SEND GOES OUT while it is open: the tray is emptied into `inFlight`, the
  // receipt goes up under the bubble still drawn with the blob…
  const receipt: Receipt = { id: pic.id, kind: pic.kind, label: "attached", view: pic.view };
  const onBubble = { ...receipt, thumb: pic.thumb };
  expect(picIn(<ShotViewerBody shot={liveViewable(opened, [], [onBubble])} paneNoun="preview" />))
    .toBe("blob:fused/pane");

  // …and then it LANDS, which is where the snapshot used to die.
  const settled = settleReceipts([onBubble], [pic]).receipts;
  const live = liveViewable(opened, [], settled);
  expect(picIn(<ShotViewerBody shot={live} paneNoun="preview" />)).toBe(
    "/api/fs/raw?path=" + encodeURIComponent("/shots/pane.png"),
  );
  // Not pending any more, so Discard goes with the send: it cannot be un-sent.
  expect(live?.pending).toBe(false);
  expect(live).toEqual(receiptViewable(settled[0]!));
});

test("liveViewable falls back to the snapshot in the window that has neither (D8)", () => {
  // `take()` has emptied the tray and the bubble is not up yet — the handle is
  // very much alive there. And a RESTORED turn's receipt never had an id at all,
  // so there is nothing to look it up by; it is already drawn off disk.
  const pic = att({ kind: "pane", view: "/shots/pane.png", thumb: "blob:fused/pane" });
  const opened = toViewable(pic);
  expect(liveViewable(opened, [], [])).toBe(opened);
  const restored = receiptViewable({ kind: "pane", label: "attached", view: "/shots/old.png" });
  expect(liveViewable(restored, [pic], [])).toBe(restored);
  expect(liveViewable(null, [pic], [])).toBeNull();
  // And another picture's rows are not this one's answer.
  const other = att({ kind: "image", view: "/shots/other.png", thumb: "blob:fused/other" });
  expect(liveViewable(opened, [other], [])).toBe(opened);
});
