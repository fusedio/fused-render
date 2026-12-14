import { describe, expect, test } from "bun:test";
import {
  allS3Hop,
  folderScopeLabel,
  globalScopeLabel,
  s3HomeOrigin,
  scopeSwitchOffered,
  searchRoot,
} from "@apps/explorer/listing/search-scope";

describe("search scope", () => {
  test("global searches from home, folder from the folder", () => {
    expect(searchRoot("/home/a/proj", "/home/a", "global")).toBe("/home/a");
    expect(searchRoot("/home/a/proj", "/home/a", "folder")).toBe("/home/a/proj");
    expect(searchRoot("/home/a/proj", undefined, "global")).toBe("/home/a/proj");
    // "All S3" leaves the page instead (allS3Hop): the root stays the folder.
    expect(searchRoot("s3://b/x/", "/home/a", "global")).toBe("s3://b/x/");
  });
  test("home itself gets no switch; S3 folders do, the S3 home does not", () => {
    expect(scopeSwitchOffered("/home/a/proj", "/home/a")).toBe(true);
    expect(scopeSwitchOffered("/home/a", "/home/a")).toBe(false);
    expect(scopeSwitchOffered("/home/a/", "/home/a")).toBe(false);
    expect(scopeSwitchOffered("/home/a/proj", undefined)).toBe(false);
    expect(scopeSwitchOffered("s3://bucket/x", "/home/a")).toBe(true);
    expect(scopeSwitchOffered("s3://bucket/", undefined)).toBe(true);
    expect(scopeSwitchOffered("s3://", "/home/a")).toBe(false);
  });
  test("labels: the platform, or All S3; the folder's own name", () => {
    expect(globalScopeLabel(true)).toBe("This Mac");
    expect(globalScopeLabel(false)).toBe("This computer");
    expect(globalScopeLabel(true, true)).toBe("All S3");
    expect(folderScopeLabel("/home/a/proj")).toBe("proj");
    expect(folderScopeLabel("s3://fused-users/")).toBe("fused-users");
    expect(folderScopeLabel("s3://fused-users/a/b/")).toBe("b");
  });
  test("All S3 goes home with the query and the folder it left", () => {
    expect(allS3Hop("s3://fused-users/", "tif")).toEqual({ to: "s3://", isDir: true, q: "tif", sel: "fused-users" });
    expect(allS3Hop("s3://fused-users/a/b/", "tif")).toEqual({
      to: "s3://",
      isDir: true,
      q: "tif",
      sel: "fused-users/a/b",
    });
  });
  test("the S3 home's way back", () => {
    expect(s3HomeOrigin(null)).toBeNull();
    expect(s3HomeOrigin("")).toBeNull();
    expect(s3HomeOrigin("fused-users")).toEqual({ url: "s3://fused-users/", label: "fused-users" });
    expect(s3HomeOrigin("fused-users/a/b")).toEqual({ url: "s3://fused-users/a/b/", label: "b" });
    // Round trip: the hop's sel leads back to the folder.
    expect(s3HomeOrigin(allS3Hop("s3://fused-users/a/", "x").sel)?.url).toBe("s3://fused-users/a/");
  });
});
