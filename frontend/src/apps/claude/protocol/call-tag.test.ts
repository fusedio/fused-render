import { describe, expect, test } from "bun:test";
import { CALL_TAG, fromTheCall } from "./call-tag";

describe("fromTheCall (D1791)", () => {
  test("a tagged message loses its tag", () => {
    expect(fromTheCall(`${CALL_TAG} On the call, Sina asked: “When?”`)).toBe("On the call, Sina asked: “When?”");
    expect(fromTheCall(`\n ${CALL_TAG}The call ended`)).toBe("The call ended");
  });
  test("anything else is not the call's", () => {
    expect(fromTheCall("On the call, Sina asked")).toBeNull();
    expect(fromTheCall(`hello ${CALL_TAG}`)).toBeNull();
    expect(fromTheCall(undefined)).toBeNull();
  });
});
