// The tab bar's + menu: its Canvases and Local apps lists when nothing of the
// kind has been opened yet (D1701). The lists used to hold only the desk's
// recent canvases and apps, so a new user with apps on disk read "No apps
// yet"; now they hold the kind's newest, up to eight, then "See all".
//
// Plain locators, as preferences.e2e.ts drives this menu: a list opens on a
// click on its row.
import type { WebFixtures } from '@e2e-dev/web';
import { describe, expect } from 'e2e';
import { test as base } from './bots-apps-helpers.ts';

const STRIP = '.ws-strip-new';
const MENU = '.ws-newmenu:not(.ws-newmenu-sub)';
const FUSED = { 'X-Fused': '1', 'Content-Type': 'application/json' };

type Browser = WebFixtures['browser'];

/** The list behind `name`, and its rows (its head rows and the list's). */
const list = (browser: Browser, name: string) => browser.locator(`.ws-newmenu-nest[aria-label="${name}"]`);
const row = (browser: Browser, name: string, text: string) =>
  browser.locator(`.ws-newmenu-nest[aria-label="${name}"] [role="menuitem"]:has-text("${text}")`);

/** Home, settled: the strip's + answers a click once Home's page is up. */
async function openHome(app: { open(path: string): Promise<unknown> }, browser: Browser) {
  await app.open('/home');
  await browser.frameLocator('iframe[title="Home"]').getByRole('textbox', 'What do you want to build?').waitFor();
}

/** Opens the tab bar's + and, by a click on its row, `name`'s list. */
async function openList(browser: Browser, name: string) {
  await browser.locator(STRIP).click();
  await browser.locator(MENU).waitFor();
  await browser.locator(`${MENU} > [role="menuitem"]:has-text("${name}")`).click();
  await list(browser, name).waitFor();
}

const CANVASES = ['Harbor_tides', 'Orchard_yield'];

const test = base.extend<{ canvases: void }>({
  /**
   * The Canvases feature on, signed in to a workbench that lists two
   * canvases (newest update first: Harbor_tides), none of them opened here.
   * Nothing reaches a real workbench: status and the list are answered here.
   */
  canvases: async ({ app, browser }, use) => {
    const prefs = (body: unknown) =>
      fetch(new URL('/api/prefs', app.baseUrl), { method: 'PUT', headers: FUSED, body: JSON.stringify(body) });
    await prefs({ canvases_enabled: true });
    await browser.route({ method: 'GET', url: /\/api\/canvases\/status(\?.*)?$/ }, async (route) => {
      const real = (await (await route.fetch()).json()) as Record<string, unknown>;
      await route.fulfill({ json: { ...real, cli_found: true, logged_in: true, workbench_env: 'prod' } });
    });
    await browser.route({ method: 'GET', url: /\/api\/canvases\/list(\?.*)?$/ }, async (route) => {
      await route.fulfill({
        json: {
          stale: false,
          canvases: CANVASES.map((name, i) => ({
            name,
            id: 'c' + i,
            cloned: false,
            n_udfs: null,
            mtime: null,
            preview_url: null,
            updated_at: 1_765_000_000 - i * 3600,
            share_token: null,
          })),
        },
      });
    });
    try {
      await use();
    } finally {
      await prefs({ canvases_enabled: false });
    }
  },
});

describe('New tab menu', () => {
  test('Local apps lists the workspace apps when none has been opened', async ({ app, browser, apps }) => {
    await apps.seed([
      { tag: 'demos', name: 'Kite Forecast' },
      { tag: 'demos', name: 'Lantern Log' },
    ]);
    await openHome(app, browser);

    await openList(browser, 'Local apps');

    await expect(row(browser, 'Local apps', 'Kite Forecast')).toBeVisible();
    await expect(row(browser, 'Local apps', 'Lantern Log')).toBeVisible();
    await expect(list(browser, 'Local apps')).not.toContainText('No apps yet');
  });

  test('past eight apps, See all under the Local apps list opens the Apps page', async ({ app, browser, apps }) => {
    await apps.seed(
      ['Alder', 'Birch', 'Cedar', 'Dogwood', 'Elm', 'Fir', 'Ginkgo', 'Hazel', 'Ironwood'].map((name) => ({
        tag: 'trees',
        name,
      })),
    );
    await openHome(app, browser);
    await openList(browser, 'Local apps');

    await row(browser, 'Local apps', 'See all').click();

    await expect(browser.frameLocator('iframe[title="Apps"]').getByRole('heading', 'Local apps')).toBeVisible();
  });

  test('Canvases lists the account canvases, newest first, when none has been opened', async ({ app, browser, canvases }) => {
    void canvases;
    await openHome(app, browser);

    await openList(browser, 'Canvases');

    const names = browser.locator('.ws-newmenu-nest[aria-label="Canvases"] .ws-newmenu-list .ws-newmenu-name');
    await expect(names).toHaveText(CANVASES);
    await expect(list(browser, 'Canvases')).not.toContainText('No canvases yet');
  });
});
