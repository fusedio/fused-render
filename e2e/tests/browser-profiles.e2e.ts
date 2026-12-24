// Browser profiles: the default is picked in Manage profiles (D1830). A plain
// browser has no in-app browser tabs, so the profile menus are not drawn here;
// Settings' Browser row opens the same dialog. What only the Mac app answers
// (its engine is ready, it keeps profiles apart) is filled in on the way back;
// the profiles and the pick are the real server's.
//
// Plain locator calls only: no model, nothing to record.
import { rmSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { describe, expect } from 'e2e';
import { test } from './shell-helpers.ts';

const PREFS_FRAME = '.modal-overlay.deploy-overlay iframe[title="Preferences"]';
const HEADERS = { 'X-Fused': '1', 'Content-Type': 'application/json' };

type Profile = { id: string; name: string; path: string };
type Profiles = { default: string; preferred: string; profiles: Profile[] };

async function call<T>(baseUrl: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(new URL(path, baseUrl), { method, headers: HEADERS, body: body === undefined ? undefined : JSON.stringify(body) });
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}

describe('Browser profiles', () => {
  test('Make default moves the Default mark, and is kept', async ({ app, browser }) => {
    await call(app.baseUrl, 'PUT', '/api/prefs', { browser_enabled: true });
    let work: Profile | null = null;
    try {
      const first = (await call<Profiles>(app.baseUrl, 'GET', '/api/browser/profiles')).default;
      work = await call<Profile>(app.baseUrl, 'POST', '/api/browser/profiles', { name: 'E2E Work' });
      await browser.route({ method: 'GET', url: /\/api\/browser\/profiles(\?.*)?$/ }, async (route) => {
        const upstream = await route.fetch();
        await route.fulfill({ json: { ...((await upstream.json()) as Profiles), supported: true } });
      });
      await browser.route({ method: 'GET', url: /\/api\/prefs(\?.*)?$/ }, async (route) => {
        const upstream = await route.fetch();
        const prefs = (await upstream.json()) as { chromium_windows?: object };
        await route.fulfill({ json: { ...prefs, chromium_windows: { ...prefs.chromium_windows, available: true, engine: { state: 'ready' } } } });
      });
      // This Mac's own Chrome profiles have no place in a test.
      await browser.route({ method: 'GET', url: /\/api\/browser\/signin-sources(\?.*)?$/ }, async (route) => {
        await route.fulfill({ json: { sources: [] } });
      });

      const page = browser.frameLocator(PREFS_FRAME);
      await app.open('/preferences?q=browser');
      await page.getByRole('button', 'Profiles').click();
      await page.getByRole('button', 'Make E2E Work the default').click();

      await expect(page.getByRole('button', 'Make Personal the default')).toBeVisible();
      await expect(page.getByRole('button', 'Make E2E Work the default')).toBeHidden();
      const now = await call<Profiles>(app.baseUrl, 'GET', '/api/browser/profiles');
      expect(now.preferred).toBe(work.id);
      // Tabs that name no profile stay with the first one.
      expect(now.default).toBe(first);
    } finally {
      // Not the API's delete, which would fill this Mac's Trash. The pick goes
      // with it: a default that is gone is the first profile again.
      if (work && basename(dirname(work.path)) === 'browser') rmSync(work.path, { recursive: true, force: true });
      await call(app.baseUrl, 'PUT', '/api/prefs', { browser_enabled: false });
    }
  });
});
