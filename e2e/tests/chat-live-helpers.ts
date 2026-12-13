// Fixtures for the chats that run on the app's real `claude` (Haiku/Low): a
// task that replies "pong" in a seeded folder, and the teardown that takes
// every task on those folders away again (chat-helpers.ts `dropTasks`; on the
// real `claude` a finished chat's task can go only once the session host has
// reaped it, 30 s after its turn, so the teardown allows a minute).
import { createTask, dropTasks, taskStatus, test as base } from './chat-helpers.ts';

export { PROJECT } from './chat-helpers.ts';

/** The one prompt every test here sends: a reply nothing else depends on. */
export const PONG = 'Reply with only the word pong.';

export type LiveTasks = {
  /**
   * A task on `folder` that runs now on the real `claude` and is waited on
   * until it is done. `folder` is kept as given (`/tmp/…`), so the explorer
   * on that path is the task's place.
   */
  runPong(folder: string, title: string): Promise<void>;
  /** Drop the tasks on `folder` after the test (a chat started from the UI). */
  track(folder: string): void;
};

export const test = base.extend<{ liveTasks: LiveTasks }>({
  liveTasks: async ({ app }, use) => {
    const folders = new Set<string>();
    const track = (folder: string) => {
      folders.add(folder);
    };
    try {
      await use({
        track,
        async runPong(folder, title) {
          track(folder);
          await createTask(app.baseUrl, { title, prompt: PONG, target: folder });
          const deadline = Date.now() + 120_000;
          for (;;) {
            const status = await taskStatus(app.baseUrl, folder);
            if (status === 'done') return;
            if (Date.now() > deadline) throw new Error(`task ${title} did not finish: ${status}`);
            await new Promise((r) => setTimeout(r, 1000));
          }
        },
      });
    } finally {
      await dropTasks(app.baseUrl, [...folders], 60_000);
    }
  },
});
