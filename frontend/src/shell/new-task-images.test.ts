// ---- attachments on the New task card ------------------------------------------
// The pure halves (buildSchedulePayload, attachmentKindOf, taskPreviewSrcFor) are
// tested as the functions they are.
import { beforeAll, describe, expect, it } from "bun:test";

// Same stubs as new-task-form.test.ts, and REQUIRED before the dynamic import:
// the modal pulls in the router, which reads `location` at module init — and a
// bare import here poisons the shared module registry for every other file.
const g = globalThis as unknown as Record<string, unknown>;
g.location ??= { pathname: "/tasks", search: "", hash: "", href: "http://x/tasks", origin: "http://x" };
g.history ??= { replaceState() {}, pushState() {}, state: null };
g.window ??= globalThis;
g.document ??= { addEventListener() {}, removeEventListener() {}, querySelector: () => null };

let buildSchedulePayload: typeof import("./NewJobModal").buildSchedulePayload;
let restoredAttachments: typeof import("./NewJobModal").restoredAttachments;
let attachmentKindOf: typeof import("./NewJobModal").attachmentKindOf;
let taskPreviewSrcFor: typeof import("./NewJobModal").taskPreviewSrcFor;

beforeAll(async () => {
  const mod = await import("./NewJobModal");
  buildSchedulePayload = mod.buildSchedulePayload;
  restoredAttachments = mod.restoredAttachments;
  attachmentKindOf = mod.attachmentKindOf;
  taskPreviewSrcFor = mod.taskPreviewSrcFor;
});

const FORM = {
  target: "/tmp/x",
  message: "body",
  title: "Name",
  when: "2026-08-26T10:00",
  rule: null,
  repeat: "none",
  legacyCron: "",
  permission: "auto",
  model: "",
  effort: "",
  sessionId: "",
  newTaskEachRun: false,
};

const STAT = (templates: { mode: string; path: string | null; conditional?: boolean }[],
              extra: Record<string, unknown> = {}) =>
  ({ path: "/s/a.csv", name: "a.csv", is_dir: false, size: 1, mtime: 1,
     templates, ...extra }) as unknown as Parameters<typeof taskPreviewSrcFor>[0];

describe("what goes on the wire", () => {
  it("carries every uploaded path in attach order — MORE than the four the old cap allowed, and any file type", () => {
    // The cap is gone on both sides (schedule._images lost its count check).
    const paths = ["a.png", "b.csv", "c.pdf", "d.log", "e.parquet", "f.zip"]
      .map((n) => "/home/.fused-render/task-shots/" + n);
    expect(buildSchedulePayload({ ...FORM, images: paths }).images).toEqual(paths);
  });

  it("leaves both keys off the wire entirely when nothing is attached", () => {
    const empty = buildSchedulePayload({ ...FORM, images: [], attachments: [] });
    expect("images" in empty).toBe(false);
    expect("attachments" in empty).toBe(false);
    expect("images" in buildSchedulePayload(FORM)).toBe(false);
    expect("attachments" in buildSchedulePayload(FORM)).toBe(false);
  });
});

describe("names and kinds ride along with the paths (D619)", () => {
  const RICH = [
    { path: "/h/task-shots/20260828-a1.pdf", name: "Q3 report.pdf",
      kind: "file" as const },
    { path: "/h/task-shots/20260828-b2.png", name: "chart.png",
      kind: "image" as const },
  ];

  it("sends `attachments` beside `images`, same order", () => {
    // THE BUG D619 closes: the fired run writes the chat's own <pane-shot>
    // block, whose receipt rows show a thumbnail or 📄 plus the file's NAME.
    // A minted path (`20260828-a1.pdf`) cannot fill that row, so the two facts
    // only the browser knows have to travel.
    const body = buildSchedulePayload({
      ...FORM, images: RICH.map((a) => a.path), attachments: RICH,
    });
    expect(body.attachments).toEqual(RICH);
    // …BESIDE, never instead of: every existing reader of an entry knows only
    // `images`, and the server's Read grant is derived from it.
    expect(body.images).toEqual(RICH.map((a) => a.path));
  });
});

describe("an edit reopens on the names the entry stored", () => {
  it("prefers the stored attachments over the bare paths", () => {
    const chips = restoredAttachments({
      images: ["/h/task-shots/20260828-a1.pdf"],
      attachments: [{ path: "/h/task-shots/20260828-a1.pdf",
                      name: "Q3 report.pdf", kind: "file" }],
    });
    expect(chips.map((c) => [c.name, c.kind, c.thumb]))
      .toEqual([["Q3 report.pdf", "file", null]]);
  });

  it("falls back to basename and extension for an entry stored before D619", () => {
    // Every entry on disk before today has only paths. A worse answer than the
    // browser's, and the only one available — the same one the server derives
    // (schedule._derived_attachment).
    const chips = restoredAttachments({
      images: ["/h/task-shots/20260828-a1.png", "/h/task-shots/20260828-b2.csv"],
    });
    expect(chips.map((c) => [c.name, c.kind])).toEqual([
      ["20260828-a1.png", "image"],
      ["20260828-b2.csv", "file"],
    ]);
  });

  it("opens with no chips at all for a new task", () => {
    expect(restoredAttachments(null)).toEqual([]);
    expect(restoredAttachments(undefined)).toEqual([]);
    expect(restoredAttachments({})).toEqual([]);
  });

  it("takes the entry's kind even where the extension disagrees", () => {
    // A `.tif` the upload endpoint transcoded is stored as the PNG beside it,
    // but a stored `kind` is the browser's own answer and outranks the guess.
    const chips = restoredAttachments({
      attachments: [{ path: "/h/task-shots/x.tif", name: "scan.tif",
                      kind: "image" }],
    });
    expect(chips[0]!.kind).toBe("image");
  });
});

describe("kind, decided by extension for a path with no File behind it", () => {
  it("draws a picture only for a format this engine can actually draw", () => {
    for (const p of ["/s/a.png", "/s/a.JPG", "/s/a.jpeg", "/s/a.gif",
                     "/s/a.webp", "/s/a.svg"]) {
      expect(attachmentKindOf(p)).toBe("image");
    }
  });

  it("a TIFF or a HEIC is a FILE here — the browser shows one as an empty box", () => {
    // The upload endpoint converts those to a `-view.png` beside the original,
    // and that path matches the drawable list on its own.
    for (const p of ["/s/a.tif", "/s/a.tiff", "/s/a.heic", "/s/a.HEIF"]) {
      expect(attachmentKindOf(p)).toBe("file");
    }
    expect(attachmentKindOf("/s/20260828-1-view.png")).toBe("image");
  });

  it("anything else, and anything without an extension, is a file", () => {
    for (const p of ["/s/a.csv", "/s/a.parquet", "/s/a.pdf", "/s/notes",
                     "/s/some.dir/notes"]) {
      expect(attachmentKindOf(p)).toBe("file");
    }
  });
});

describe("the file preview's URL — the chat's rule, ported (D616)", () => {
  it("frames the first offerable template, with both display-only stamps", () => {
    const src = taskPreviewSrcFor(STAT([{ mode: "duckdb", path: "/t/duckdb/index.html" }]),
                                  "/s/a.csv");
    expect(src).toBe("/render?path=%2Ft%2Fduckdb%2Findex.html&_file=%2Fs%2Fa.csv"
      + "&_preview=1&_nofocus=1");
  });

  it("skips a `conditional` entry and the chat mode itself", () => {
    const src = taskPreviewSrcFor(STAT([
      { mode: "claude", path: "/t/claude/index.html" },
      { mode: "gated", path: "/t/gated/index.html", conditional: true },
      { mode: "code", path: "/t/code/index.html" },
    ]), "/s/a.csv");
    expect(src).toContain("path=%2Ft%2Fcode%2Findex.html");
  });

  it("the `_render` sentinel is a bare /render on the file itself", () => {
    expect(taskPreviewSrcFor(STAT([{ mode: "_render", path: null }]), "/s/a.html"))
      .toBe("/render?path=%2Fs%2Fa.html&_preview=1&_nofocus=1");
  });

  it("null — not an error — for every no-preview answer", () => {
    expect(taskPreviewSrcFor(null, "/s/a.csv")).toBe(null);
    expect(taskPreviewSrcFor(STAT([]), "/s/a.csv")).toBe(null);
    expect(taskPreviewSrcFor(STAT([{ mode: "claude", path: "/t/c/i.html" }]),
                             "/s/a.csv")).toBe(null);
    expect(taskPreviewSrcFor(STAT([{ mode: "x", path: null }]), "/s/a.csv")).toBe(null);
    expect(taskPreviewSrcFor(STAT([{ mode: "duckdb", path: "/t/d/i.html" }],
                                  { is_dir: true }), "/s/a.csv")).toBe(null);
    expect(taskPreviewSrcFor(STAT([{ mode: "duckdb", path: "/t/d/i.html" }]), ""))
      .toBe(null);
  });
});

// ---- the chat's tray arrives as this card's chips --------------------------
// owner E2E R1, F4 (2026-09-10): a draft carrying three screenshots is one thing
// the user assembled, and the handoff used to bring the words without them.
describe("the chat handoff's attachments", () => {
  it("seed IDENTICAL chips to an edit's — one restore function, not two", () => {
    const carried = [
      { path: "/h/task-shots/20260910-a.png", name: "screenshot.png", kind: "image" as const },
      { path: "/h/task-shots/20260910-b.csv", name: "rows.csv", kind: "file" as const },
    ];
    expect(restoredAttachments({ images: [], attachments: carried })).toEqual(
      restoredAttachments({ attachments: carried }),
    );
    expect(restoredAttachments({ images: [], attachments: carried })
      .map((c) => [c.name, c.kind, c.thumb]))
      .toEqual([["screenshot.png", "image", null], ["rows.csv", "file", null]]);
  });
});
