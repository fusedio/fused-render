import { describe, expect, test } from "bun:test";
import { fileDeletedRemovals, keptEditNotice, namedNotice, noticeOpensIn, removalNotice } from "./sync-notices";

describe("fileDeletedRemovals", () => {
  test("only deletes sync made for a deleted file", () => {
    expect(
      fileDeletedRemovals([
        { op: "delete", name: "a", reason: "file_deleted", file: "a.py" },
        { op: "delete", name: "b" }, // a node deleted with its row: not ours to announce
        { op: "upsert", name: "c", reason: "file_deleted" },
        { op: "delete", name: "d", reason: "file_deleted" },
        { op: "delete", name: "", reason: "file_deleted" },
      ]),
    ).toEqual([
      { name: "a", file: "a.py" },
      { name: "d", file: null },
    ]);
  });
});

describe("removalNotice", () => {
  test("none", () => {
    expect(removalNotice([])).toBeNull();
  });

  test("one: the node's name leads the title", () => {
    expect(removalNotice([{ name: "chunks_parquet_6", file: "chunks_parquet_6.py" }])).toEqual({
      title: "Removed chunks_parquet_6",
      detail: "Its file was deleted on disk.",
    });
  });

  test("several", () => {
    expect(
      removalNotice([
        { name: "a", file: "a.py" },
        { name: "b", file: null },
      ]),
    ).toEqual({ title: "Removed 2 nodes from the canvas", detail: "Their files were deleted on disk." });
  });
});

describe("keptEditNotice", () => {
  test("names the file, stays in the panel, and opens the kept text", () => {
    let opened = 0;
    const n = keptEditNotice("a.py", () => opened++);
    expect(n.title).toBe("Kept your unsaved edits");
    expect(n.detail).toBe("a.py was deleted on disk.");
    expect(n.tier).toBe("attention");
    expect(n.action?.label).toBe("Open");
    n.action?.onClick();
    expect(opened).toBe(1);
  });
});

describe("a background tab's notices (WS-47)", () => {
  const sales = { name: "sales", page: "/canvases/prod/sales" };

  test("the canvas's name leads the title and its page is where the row goes; on screen the notice is as it was", () => {
    const n = removalNotice([{ name: "udf_3", file: "udf_3.py" }])!;
    expect(namedNotice(n, sales)).toEqual({
      title: "sales: Removed udf_3",
      detail: "Its file was deleted on disk.",
      // What keeps it for the Notifications panel: a hidden tab's popup is unseen.
      page: "/canvases/prod/sales",
    });
    expect(namedNotice(n, null)).toBe(n);
    // The action rides along untouched.
    const kept = keptEditNotice("a.py", () => {});
    expect(namedNotice(kept, sales).action).toBe(kept.action);
    expect(namedNotice(kept, sales).title).toBe("sales: Kept your unsaved edits");
    expect(namedNotice({ ...n, page: "/elsewhere" }, sales).page).toBe("/elsewhere");
  });

  test("Open goes through the host only from a hidden tab that has one", () => {
    expect(noticeOpensIn(true, true)).toBe("host");
    expect(noticeOpensIn(false, true)).toBe("here"); // the shown tab: its own hop, as on its own page
    expect(noticeOpensIn(false, false)).toBe("here"); // no workspace
    expect(noticeOpensIn(true, false)).toBe("here");
  });
});
