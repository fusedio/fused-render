import { expect, test } from "bun:test";
import { pillsOf, samePills, signinOf } from "./pills-lib";

test("a call's answer pill keeps its glance text (D1765)", () => {
  const got = pillsOf({ pills: [{ label: "Launch is in March", prompt: "p", icon: "answer", source: "call", detail: "When is the launch? — March." }] });
  expect(got[0].detail).toBe("When is the launch? — March.");
  const plain = pillsOf({ pills: [{ label: "Launch is in March", prompt: "p", icon: "answer", source: "call" }] });
  expect(plain[0].detail).toBeUndefined();
  expect(samePills(got, plain)).toBe(false);
});

test("the sign-in flag is read (D1767)", () => {
  expect(signinOf({ signin: true })).toBe(true);
  expect(signinOf({ pills: [] })).toBe(false);
  expect(signinOf(null)).toBe(false);
});
