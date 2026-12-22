import { expect, test } from "bun:test";
import { micWhy } from "./browser-chrome-mic";

test("why there is no microphone: refused, none, or it broke", () => {
  expect(micWhy("NotAllowedError")).toBe("denied");
  expect(micWhy("NotFoundError")).toBe("missing");
  expect(micWhy("NotReadableError")).toBe("failed");
  expect(micWhy(undefined)).toBe("failed");
});
