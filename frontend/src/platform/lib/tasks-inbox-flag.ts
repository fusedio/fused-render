// The left bar's list under its + is an INBOX: ALWAYS, since D1686 (Akshil,
// 2026-12-14: "let's remove these two flags they will be on by default for
// normal users"). It was the `tasks_inbox_enabled` preference (D1632), an
// Experimental switch; the switch is gone and the server's key is read by
// nobody. Read by the rail (shell/claude-rail/ClaudeRail, BotCardHost), and
// only acted on with the rail on the left (platform/lib/rail-side).
//
// The hook and the getter stay so every caller keeps its one question to ask.

/** Always on (D1686). */
export function tasksInboxNow(): boolean {
  return true;
}

/** React hook: always on (D1686). */
export function useTasksInbox(): boolean {
  return true;
}
