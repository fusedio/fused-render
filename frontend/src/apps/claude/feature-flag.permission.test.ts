import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { expect, test } from "bun:test";

const { narrowPermission } = await import("./feature-flag");

test("a stored riskyStrict reads as the one Ask-when-risky mode", () => {
  expect(narrowPermission("riskyStrict")).toBe("risky");
  expect(narrowPermission("risky")).toBe("risky");
  expect(narrowPermission("bogus")).toBe("");
});
