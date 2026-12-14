// A refused bots call says a sentence, never raw JSON (the red banner's "Retry did not go through: …", D1655).
import { describe, expect, test } from "bun:test";
import { apiErrorText } from "./api";

describe("apiErrorText", () => {
  test("the server's {error} sentence first", () => {
    expect(apiErrorText({ error: "no such bot" }, '{"error":"no such bot"}', 404)).toBe("no such bot");
  });
  test("a route's {detail} text, not the JSON it came in", () => {
    expect(apiErrorText({ detail: "busy" }, '{"detail":"busy"}', 409, "Conflict")).toBe("busy");
  });
  test("a JSON body with no sentence in it reads as the status", () => {
    expect(apiErrorText({ detail: [{ msg: "x" }] }, '{"detail":[{"msg":"x"}]}', 422)).toBe("HTTP 422");
    expect(apiErrorText({ reason: "workspace_busy" }, '{"reason":"workspace_busy"}', 409, "Conflict")).toBe("HTTP 409 Conflict");
  });
  test("a plain-text body is said as it is; an empty one is the status", () => {
    expect(apiErrorText(null, "Internal Server Error", 500)).toBe("Internal Server Error");
    expect(apiErrorText(null, "", 502, "Bad Gateway")).toBe("HTTP 502 Bad Gateway");
  });
});
