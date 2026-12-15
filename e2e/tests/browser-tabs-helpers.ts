// Fixture for the browser tabs scenarios (fused_render/browser_tabs, docs/BROWSER_TABS.md).
//
// `browserTabs` turns the `browser_tabs_enabled` flag on for the test (it is off
// by default, and the Preferences row that flips it is drawn only where a tab
// can be shown, which a plain browser never is), seeds profiles by name, and in
// `finally` deletes every profile the test made (through the UI or the API) and
// puts the flag back. Profiles live in the run's throwaway home; their names
// are made up.
//
// No test opens a real tab: the test server is `fused-render serve` in a plain
// browser, whose engine host refuses tabs (409), so the + menu's New browser
// tab lands on the page's honest "needs the desktop app" state.
import { expect } from 'e2e';
import { test as base } from './fixtures.ts';

/** A profile row as GET /api/browser-tabs/profiles lists it (only the fields tests read). */
export type ProfileRow = { id: string; name: string; grants: { kind: string; id: string }[] };

export type BrowserTabsApi = {
  /** Every profile, oldest first (the order the Browser profiles row shows them). */
  profiles(): Promise<ProfileRow[]>;
  /** A profile named `name`, no grants; returns its id. */
  seedProfile(name: string): Promise<string>;
};

const FUSED = { 'X-Fused': '1', 'Content-Type': 'application/json' };

async function call(base: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(new URL(path, base), {
    method,
    // The server refuses state-changing requests without this header (CSRF).
    headers: FUSED,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${await res.text()}`);
  return res.json();
}

async function flag(base: string): Promise<boolean> {
  const prefs = (await call(base, 'GET', '/api/prefs')) as { browser_tabs?: { enabled: boolean } };
  return prefs.browser_tabs?.enabled === true;
}

export const test = base.extend<{ browserTabs: BrowserTabsApi }>({
  browserTabs: async ({ app }, use) => {
    const url = app.baseUrl;
    const was = await flag(url);
    await call(url, 'PUT', '/api/prefs', { browser_tabs_enabled: true });
    const profiles = async () =>
      ((await call(url, 'GET', '/api/browser-tabs/profiles')) as { profiles: ProfileRow[] }).profiles;
    const before = new Set((await profiles()).map((p) => p.id));
    try {
      await use({
        profiles,
        async seedProfile(name) {
          return ((await call(url, 'POST', '/api/browser-tabs/profiles', { name })) as ProfileRow).id;
        },
      });
    } finally {
      // Everything under /api/browser-tabs is 404 while the flag is off, so the
      // profiles go first.
      for (const p of await profiles()) {
        if (!before.has(p.id)) await call(url, 'DELETE', `/api/browser-tabs/profiles/${p.id}`);
      }
      await call(url, 'PUT', '/api/prefs', { browser_tabs_enabled: was });
      expect(await flag(url)).toBe(was);
    }
  },
});
