// Fixtures for the shell and Preferences scenarios. Both touch state the one
// shared server keeps across tests, so each puts back what it changes:
//
// - `terminals`: the status-bar drawer's shells are server-side pty sessions
//   (`/api/terminal`) that outlive the browser context, so every shell a test
//   opened is killed afterwards. It also hides the drawer's machine-wide
//   "Claude" tabs (see below).
// - `prefs`: Preferences switches write the run's prefs.json (`/api/prefs`),
//   so the switches a test may flip are restored to what they were.
// - `closedTabs`: closing a tab pushes it onto the server's Recently closed
//   list (`/api/workspace/closed`, what Reopen Closed Tab pops), so the
//   entries a test added are popped again.
// - `deskApp`: an app folder put on the desk, which is what the left rail's
//   Recent lists. Seeded with seedFolder() (files.ts), so its URL has the
//   fixed seeded shape. It is taken off the desk, then its folder removed.
//
// The open tabs and the Appearance choice need no fixture: tabs live in the
// URL (`_tabs`) and the theme in the browser's localStorage, and every test
// gets a fresh browser context.
import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect } from 'e2e';
import { seedFolder } from './files.ts';
import { FUSED_HEADERS, test as base } from './fixtures.ts';

/** A drawer entry as GET /api/terminal lists it (only the fields read here). */
type TerminalRow = { id: string; kind?: string };

/** The switches the Preferences tests flip, as GET /api/prefs reports them. */
export type PrefSwitches = { reader: boolean; monitor: boolean; tasksLeft: boolean; placeEnd: boolean };

export type PrefsApi = {
  /** The current values of the switches the tests flip. */
  read(): Promise<PrefSwitches>;
};

/**
 * The real shells the drawer shows. Its "Claude" tabs are read-only views of
 * the commands any Claude Code on this machine runs (claude_cmd_log, in the
 * OS temp dir, not the run's home), so they come and go with the machine:
 * never count them, never close them.
 */
async function shellIds(baseUrl: string): Promise<string[]> {
  const res = await fetch(new URL('/api/terminal', baseUrl));
  expect(res.status).toBe(200);
  const { sessions } = (await res.json()) as { sessions: TerminalRow[] };
  return sessions.filter((s) => s.kind !== 'claude').map((s) => s.id);
}

async function readSwitches(baseUrl: string): Promise<PrefSwitches> {
  const res = await fetch(new URL('/api/prefs', baseUrl));
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    reader: { enabled: boolean };
    monitor: { enabled: boolean };
    tasks_left_enabled?: boolean;
    task_row_place_end?: { enabled: boolean };
  };
  return {
    reader: body.reader.enabled,
    monitor: body.monitor.enabled,
    tasksLeft: body.tasks_left_enabled === true,
    placeEnd: body.task_row_place_end?.enabled === true,
  };
}

async function closedCount(baseUrl: string): Promise<number> {
  const res = await fetch(new URL('/api/workspace/closed', baseUrl));
  expect(res.status).toBe(200);
  return ((await res.json()) as { entries: unknown[] }).entries.length;
}

/** A folder named `name` whose `index.html` is `html`, on the desk; returns its path. */
export type DeskApp = (name: string, html: string) => Promise<string>;

export const test = base.extend<{ terminals: void; prefs: PrefsApi; closedTabs: void; deskApp: DeskApp }>({
  terminals: async ({ app, browser }, use) => {
    const before = new Set(await shellIds(app.baseUrl));
    // The drawer lists this machine's Claude Code commands as extra "Claude"
    // tabs (claude_cmd_log keeps them in the OS temp dir, outside the run's
    // home), so they are there while any Claude on the machine runs a command
    // and gone otherwise. A recording's end screen would carry them and stop
    // replaying elsewhere: the drawer is shown its real shells only.
    await browser.route({ method: 'GET', url: /\/api\/terminal(\?.*)?$/ }, async (route) => {
      const upstream = await route.fetch();
      const body = (await upstream.json()) as { sessions: TerminalRow[] };
      await route.fulfill({ json: { ...body, sessions: body.sessions.filter((s) => s.kind !== 'claude') } });
    });
    try {
      await use();
    } finally {
      for (const id of await shellIds(app.baseUrl)) {
        if (before.has(id)) continue;
        const res = await fetch(new URL(`/api/terminal/${id}`, app.baseUrl), { method: 'DELETE', headers: FUSED_HEADERS });
        expect([200, 404]).toContain(res.status);
      }
    }
  },

  prefs: async ({ app }, use) => {
    const original = await readSwitches(app.baseUrl);
    try {
      await use({ read: () => readSwitches(app.baseUrl) });
    } finally {
      const res = await fetch(new URL('/api/prefs', app.baseUrl), {
        method: 'PUT',
        headers: FUSED_HEADERS,
        body: JSON.stringify({
          reader_enabled: original.reader,
          monitor_enabled: original.monitor,
          tasks_left_enabled: original.tasksLeft,
          task_row_place_end_enabled: original.placeEnd,
        }),
      });
      expect(res.status).toBe(200);
    }
  },

  closedTabs: async ({ app }, use) => {
    const before = await closedCount(app.baseUrl);
    try {
      await use();
    } finally {
      // Newest first: what this test closed sits on top of what it found.
      for (let extra = (await closedCount(app.baseUrl)) - before; extra > 0; extra--) {
        const res = await fetch(new URL('/api/workspace/closed/pop', app.baseUrl), {
          method: 'POST',
          headers: FUSED_HEADERS,
          body: JSON.stringify({}),
        });
        expect(res.status).toBe(200);
      }
    }
  },

  deskApp: async ({ app }, use) => {
    const folders: string[] = [];
    try {
      await use(async (name, html) => {
        const folder = seedFolder({ 'index.html': html }, name);
        folders.push(folder);
        const res = await fetch(new URL('/api/current-apps/add', app.baseUrl), {
          method: 'POST',
          headers: FUSED_HEADERS,
          body: JSON.stringify({ path: folder }),
        });
        expect(res.status).toBe(200);
        return folder;
      });
    } finally {
      for (const folder of folders) {
        try {
          const res = await fetch(new URL(`/api/current-apps?path=${encodeURIComponent(folder)}`, app.baseUrl), {
            method: 'DELETE',
            headers: FUSED_HEADERS,
          });
          expect([200, 404]).toContain(res.status);
        } finally {
          rmSync(dirname(folder), { recursive: true, force: true });
        }
      }
    }
  },
});
