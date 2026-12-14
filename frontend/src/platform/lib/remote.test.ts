import { describe, expect, test } from "bun:test";
import { REMOTE_HOME, remoteParent } from "./remote";

describe("remoteParent", () => {
  test("a prefix goes up one prefix", () => {
    expect(remoteParent("s3://bucket/a/b/")).toBe("s3://bucket/a/");
    expect(remoteParent("s3://bucket/a/b")).toBe("s3://bucket/a/");
    expect(remoteParent("s3://bucket/a/")).toBe("s3://bucket/");
  });

  test("a file's parent is its folder", () => {
    expect(remoteParent("s3://b1/x.png")).toBe("s3://b1/");
    expect(remoteParent("s3://b1/a/x.png")).toBe("s3://b1/a/");
  });

  test("a bucket's root goes up to the S3 home", () => {
    expect(remoteParent("s3://bucket/")).toBe(REMOTE_HOME);
    expect(remoteParent("s3://bucket")).toBe(REMOTE_HOME);
  });

  test("the S3 home and local paths have none", () => {
    expect(remoteParent(REMOTE_HOME)).toBeNull();
    expect(remoteParent("/Users/me")).toBeNull();
    expect(remoteParent("~/data")).toBeNull();
  });
});
