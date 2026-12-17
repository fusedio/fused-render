// Leaving the panel's chat with a round on or notes unsent (SPEC §56 WS-55,
// WS-16): WHEN the leave guard asks, and what the question says.
import { installDomShim } from "@platform/lib/testDomShim";

installDomShim();

import { describe, expect, test } from "bun:test";

const { createLeaveQuestion, leaveHeld } = await import("./leave-ask");
const { leaveChatCopy } = await import("./LeaveChatModal");
const { confirmLeave, registerLeaveGuard } = await import("@platform/lib/router");
import type { LeaveHeld } from "./leave-ask";

describe("leaveHeld — is there anything to ask about", () => {
  test("nothing held: no question", () => {
    expect(leaveHeld(0, false)).toBeNull();
  });
  test("notes, a round, a walkthrough", () => {
    expect(leaveHeld(2, false)).toEqual({ notes: 2, round: false, voice: false });
    expect(leaveHeld(0, true)).toEqual({ notes: 0, round: true, voice: false });
    expect(leaveHeld(0, true, true)).toEqual({ notes: 0, round: true, voice: true });
    // No round, no walkthrough to speak of.
    expect(leaveHeld(1, false, true)?.voice).toBe(false);
  });
});

describe("createLeaveQuestion — the guard's answers", () => {
  function rig() {
    const shown: Array<LeaveHeld | null> = [];
    const q = createLeaveQuestion((h) => shown.push(h));
    return { q, shown };
  }

  test("nothing held: yes at once, no question", () => {
    const { q, shown } = rig();
    expect(q.guard(null)).toBe(true);
    expect(shown).toEqual([]);
  });

  test("something held: the question goes up and the reader's answer is the door's", async () => {
    const { q, shown } = rig();
    const asked = q.guard({ notes: 3, round: true, voice: false });
    expect(shown).toEqual([{ notes: 3, round: true, voice: false }]);
    expect(q.open()).toBe(true);
    q.answer(true);
    expect(await asked).toBe(true);
    expect(shown[shown.length - 1]).toBeNull();
    expect(q.open()).toBe(false);
  });

  test("Stay (and Escape, the scrim, Done) answer no", async () => {
    const { q } = rig();
    const asked = q.guard({ notes: 1, round: false, voice: false });
    q.answer(false);
    expect(await asked).toBe(false);
  });

  test("a second door while the question is up is refused, the first still waits", async () => {
    const { q } = rig();
    const first = q.guard({ notes: 1, round: false, voice: false });
    expect(q.guard({ notes: 1, round: false, voice: false })).toBe(false);
    q.answer(true);
    expect(await first).toBe(true);
  });

  test("through the router: a host door (`confirmLeave`) waits on the reader", async () => {
    const { q } = rig();
    const off = registerLeaveGuard(() => q.guard({ notes: 2, round: false, voice: false }));
    const door = confirmLeave();
    q.answer(false);
    expect(await door).toBe(false);
    off();
    expect(await confirmLeave()).toBe(true);
  });
});

describe("leaveChatCopy — the question's words", () => {
  test("unsent notes", () => {
    expect(leaveChatCopy({ notes: 3, round: true, voice: false })).toEqual({
      title: "This chat has unsent notes",
      body: "This chat has 3 unsent notes. If you leave, they stay with this chat until you come back and send them.",
      leave: "Leave",
      done: "Done — send notes",
      stay: "Stay",
    });
    expect(leaveChatCopy({ notes: 1, round: false, voice: false }).body).toBe(
      "This chat has 1 unsent note. If you leave, it stays with this chat until you come back and send it.",
    );
  });

  test("a round on with nothing made yet: Done only ends the mode", () => {
    const c = leaveChatCopy({ notes: 0, round: true, voice: false });
    expect([c.title, c.done]).toEqual(["Commenting is still on", "Stop commenting"]);
  });

  test("a walkthrough with nothing made yet: its words are its notes", () => {
    const c = leaveChatCopy({ notes: 0, round: true, voice: true });
    expect([c.title, c.done]).toEqual(["Voice annotation is still on", "Done — send notes"]);
    expect(c.body).toContain("nothing is sent");
  });
});

describe("unsent messages — wait or discard (owner, 2026-12-17)", () => {
  test("a line the server does not have is something to ask about", () => {
    expect(leaveHeld(0, false, false, 0)).toBeNull();
    expect(leaveHeld(0, false, false, 2)).toEqual({ notes: 0, round: false, voice: false, unsent: 2 });
  });
  test("the words: Wait stays, Discard leaves, no Done", () => {
    expect(leaveChatCopy({ notes: 0, round: false, voice: false, unsent: 1 })).toEqual({
      title: "Message not sent yet",
      body: "It hasn't reached the server yet. Wait for it to send, or discard it and leave.",
      leave: "Discard",
      done: null,
      stay: "Wait",
    });
    const many = leaveChatCopy({ notes: 2, round: true, voice: false, unsent: 3 });
    expect(many.title).toBe("3 messages not sent yet");
    expect(many.body).toBe(
      "They haven't reached the server yet. Wait for them to send, or discard them and leave. Your 2 unsent notes stay with this chat.",
    );
  });
});
