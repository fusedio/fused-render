// Fixtures for the Bots page and the Apps page tests: seed bots and workspace
// apps through the server's API and the run's workspace dir, and clean them up
// after each test (one server serves the whole run).
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test as base } from './fixtures.ts';

/** A bot as GET /api/bots/pulse lists it (only the fields tests read). */
export type BotRow = { id: string; name: string; news_seq: number };

export type BotsApi = {
  /** Every bot but Super Bot, which the server seeds and the tests never touch. */
  list(): Promise<BotRow[]>;
  /** A bot named `name` on Haiku, its greeting written; returns its id. */
  create(name: string): Promise<string>;
};

export type SeededApp = { tag: string; name: string };

export type AppsApi = {
  /**
   * Workspace apps at `<workspace>/<tag>/<name>/index.html`, each a page with
   * the `fused-app` marker, a heading and one line of text naming the app.
   */
  seed(apps: SeededApp[]): Promise<void>;
};

async function call(base: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(new URL(path, base), {
    method,
    // The server refuses state-changing requests without this header (CSRF).
    headers: { 'X-Fused': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`${method} ${path} answered ${res.status}: ${await res.text()}`);
  }
  return res.status === 404 ? null : res.json();
}

async function until(what: string, check: () => Promise<boolean>, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

type PulseRow = BotRow & { status: string };
type FullRow = { id: string; kind?: string };

export const test = base.extend<{ bots: BotsApi; apps: AppsApi }>({
  bots: async ({ app }, use) => {
    const url = app.baseUrl;
    const superId = async () =>
      ((await call(url, 'GET', '/api/bots?fast=1')) as { bots: FullRow[] }).bots.find((b) => b.kind === 'super')?.id;
    const pulse = async (): Promise<PulseRow[]> => {
      const sup = await superId();
      return ((await call(url, 'GET', '/api/bots/pulse')) as { bots: PulseRow[] }).bots.filter((b) => b.id !== sup);
    };
    // A new bot writes its greeting in the background (a model call that is a
    // job in the shell's Notifications). Wait for it, so no row text changes
    // under a test and no job outlives the test that started it.
    const greeted = (id: string) => async () => ((await pulse()).find((b) => b.id === id)?.news_seq ?? 1) > 0;
    const reset = async () => {
      const rows = await pulse();
      for (const row of rows) await until(`${row.name}'s greeting`, greeted(row.id));
      for (const row of rows) await call(url, 'DELETE', `/api/bots/${row.id}`);
      await until('the bot jobs to finish', async () => {
        const { jobs } = (await call(url, 'GET', '/api/jobs')) as { jobs: { state: string }[] };
        return jobs.every((j) => j.state !== 'running');
      });
      // A greeting that failed (no app sign-in) would sit in Notifications as
      // "needs you" and rename the shell's Notifications button for every
      // later test.
      await call(url, 'POST', '/api/jobs/clear', {});
    };
    await reset();
    try {
      await use({
        list: async () => (await pulse()).map(({ id, name, news_seq }) => ({ id, name, news_seq })),
        async create(name) {
          const { id } = (await call(url, 'POST', '/api/bots', { name, model: 'haiku' })) as { id: string };
          await until(`${name}'s greeting`, greeted(id));
          return id;
        },
      });
    } finally {
      await reset();
    }
  },

  apps: async ({ app }, use) => {
    const url = app.baseUrl;
    const { fused_dir: workspace } = (await call(url, 'GET', '/api/config')) as { fused_dir: string };
    const seeded: string[] = [];
    // The listing is a snapshot that lives 20 s; fresh=1 rebuilds it now.
    const refresh = () => call(url, 'GET', '/api/apps?limit=1&fresh=1');
    try {
      await use({
        async seed(apps) {
          for (const { tag, name } of apps) {
            const folder = join(workspace, tag, name);
            const entry = join(folder, 'index.html');
            mkdirSync(folder, { recursive: true });
            seeded.push(folder);
            writeFileSync(
              entry,
              `<!doctype html><html><head><meta name="fused-app"><title>${name}</title></head>` +
                `<body><h1>${name}</h1><p>Hello from ${name}.</p></body></html>`,
            );
            // Modified at the epoch: a card hides its "3m ago" label for a
            // zero time, so its accessible name stays the same on every run,
            // and the grid falls back to sorting by name.
            for (const p of [entry, folder, dirname(folder)]) utimesSync(p, 0, 0);
          }
          await refresh();
        },
      });
    } finally {
      // Opening an app puts it on the desk (the sidebar's apps, the New tab
      // menu's Apps row): take every seeded app off it while its folder still
      // exists, then remove the folders.
      for (const folder of seeded) {
        await call(url, 'DELETE', `/api/current-apps?path=${encodeURIComponent(folder)}`);
      }
      for (const folder of seeded) rmSync(dirname(folder), { recursive: true, force: true });
      if (seeded.length) await refresh();
    }
  },
});
