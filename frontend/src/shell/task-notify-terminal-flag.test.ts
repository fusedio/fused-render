// The flag's own contract. The DECISION this flag gates (whether a
// terminal session's finished-task notice fires) is tested in
// task-status-notify.test.ts, since `notificationForTransition` is pure and
// takes the flag's value as a plain argument rather than reading this module
// itself.
import { describe, expect, it } from "bun:test";

describe("useTaskNotifyTerminalSessionsFlag / useTaskNotifyTerminalSessions", () => {
  it("starts at null (not asked) and flattens null to false", async () => {
    const {
      resetTaskNotifyTerminalSessionsForTests,
      taskNotifyTerminalSessionsNow,
      publishTaskNotifyTerminalSessions,
    } = await import("./task-notify-terminal-flag");
    resetTaskNotifyTerminalSessionsForTests();
    expect(taskNotifyTerminalSessionsNow()).toBeNull();
    publishTaskNotifyTerminalSessions(true);
    expect(taskNotifyTerminalSessionsNow()).toBe(true);
    publishTaskNotifyTerminalSessions(false);
    expect(taskNotifyTerminalSessionsNow()).toBe(false);
    resetTaskNotifyTerminalSessionsForTests();
  });
});
