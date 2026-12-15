import { describe, expect, test } from "bun:test";
import { deploymentKeyError, uniqueDeploymentKey } from "./api";

describe("uniqueDeploymentKey", () => {
  test("takes the host's name when it is free", () => {
    expect(uniqueDeploymentKey("https://fused.acme.example.com", [])).toBe("acme");
  });

  test("a reserved name falls through to two host labels", () => {
    expect(uniqueDeploymentKey("https://9098.dev.example.com/workbench", [])).toBe("dev-9098");
  });

  test("a taken name gets a number", () => {
    expect(uniqueDeploymentKey("fused.acme.example.com", ["acme", "example-acme", "acme-example"])).toBe("acme-2");
  });

  test("always returns a key that passes the check", () => {
    for (const url of ["https://10.0.0.5", "https://dev.example.com", "x", "https://prod.fused.io"]) {
      const key = uniqueDeploymentKey(url, ["onprem"]);
      expect(deploymentKeyError(key, ["onprem"])).toBeNull();
    }
  });
});
