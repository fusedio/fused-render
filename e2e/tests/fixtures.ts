// Shared fixtures for the scenario tests. Setup goes through the server's
// HTTP API (fast, no model); the tests themselves go through the UI.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base } from '@e2e-dev/web';
import { appClaudeAuthEnv } from '../app-env.ts';

/** A task row as GET /api/tasks returns it (only the fields tests read). */
export type TaskRow = {
  key: string;
  title: string;
  status: string;
  model: string;
  effort: string;
  failed: boolean;
  unread: number;
  /** The folder the task runs in. */
  target: string;
};

export type ScheduleOptions = {
  /** When it is due. Default: 30 days out, so it never runs during a test. */
  due?: Date;
  /** The task's folder, by name; the Project view groups by it. Default `inbox`. */
  folder?: string;
};

export type TasksApi = {
  list(): Promise<TaskRow[]>;
  /** A task that waits for its due time; it never runs during the test. */
  schedule(title: string, options?: ScheduleOptions): Promise<void>;
  /**
   * A task that runs NOW on the app's real `claude` (Haiku/Low) and is
   * waited on until it has finished and is unread. Needs app auth: only for
   * tests that skip without it (`appClaudeAuth`).
   */
  runNow(title: string): Promise<TaskRow>;
};

/** A due time in UTC days from now at a fixed hour, for a stable calendar slot. */
export function daysFromNow(days: number, hourUtc: number): Date {
  const due = new Date(Date.now() + days * 24 * 3600 * 1000);
  due.setUTCHours(hourUtc, 0, 0, 0);
  return due;
}

/** True when the app's own `claude` can sign in (see e2e.config.ts). */
export const appClaudeAuth = Object.keys(appClaudeAuthEnv()).length > 0;

async function call(base: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(new URL(path, base), {
    method: body === undefined ? 'GET' : 'POST',
    // The server refuses state-changing requests without this header (CSRF).
    headers: { 'X-Fused': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok && res.status !== 409) {
    throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
  }
  return res.status === 409 ? null : res.json();
}

export const test = base.extend<{ tasks: TasksApi }>({
  /**
   * Every test starts on a server with onboarding done and no tasks.
   * A task that is still running cannot be deleted (409), so it is archived.
   */
  tasks: [
    async ({ app }, use) => {
      const url = app.baseUrl;
      const list = async () => ((await call(url, '/api/tasks')) as { tasks: TaskRow[] }).tasks;
      await call(url, '/api/onboarding/complete', {});
      for (const row of await list()) {
        if ((await call(url, '/api/tasks/delete', { key: row.key })) === null) {
          await call(url, '/api/tasks/archive', { key: row.key });
        }
      }
      const root = mkdtempSync(join(tmpdir(), 'fused-render-e2e-task-')); // pruned by e2e.config.ts
      const folder = (name: string) => {
        const dir = join(root, name);
        mkdirSync(dir, { recursive: true });
        return dir;
      };
      await use({
        list,
        async schedule(title, { due = new Date(Date.now() + 30 * 24 * 3600 * 1000), folder: name = 'inbox' } = {}) {
          await call(url, '/api/tasks/create', {
            title,
            prompt: 'Summarise this folder.',
            target: folder(name),
            due: due.toISOString(),
          });
        },
        async runNow(title) {
          await call(url, '/api/tasks/create', {
            title,
            prompt: 'Reply with only the word pong.',
            target: folder('inbox'),
          });
          const deadline = Date.now() + 120_000;
          for (;;) {
            const row = (await list()).find((r) => r.title === title);
            if (row?.failed) throw new Error(`task ${title} failed: is the app's claude signed in?`);
            if (row?.status === 'done' && row.unread > 0) return row;
            if (Date.now() > deadline) throw new Error(`task ${title} did not finish: ${JSON.stringify(row)}`);
            await new Promise((r) => setTimeout(r, 1000));
          }
        },
      });
    },
    { auto: true },
  ],
});
