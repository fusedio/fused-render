// Shared fixtures for the scenario tests. Setup goes through the server's
// HTTP API (fast, no model); the tests themselves go through the UI.
import { mkdtempSync } from 'node:fs';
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
};

export type TasksApi = {
  list(): Promise<TaskRow[]>;
  /** A task scheduled a month out, so it never runs during the test. */
  schedule(title: string): Promise<void>;
};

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
      const target = mkdtempSync(join(tmpdir(), 'fused-render-e2e-task-')); // pruned by e2e.config.ts
      await use({
        list,
        async schedule(title) {
          const due = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
          await call(url, '/api/tasks/create', { title, prompt: 'Summarise this folder.', target, due });
        },
      });
    },
    { auto: true },
  ],
});
