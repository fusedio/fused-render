// Old site files (`<site>.fusedsite`, the layout before a site was a folder in
// its profile, D1816; outside a profile they are never migrated, and one that is
// left still opens as a site): in a plain browser there are no in-app browser tabs, so the explorer lists a site file by its site
// name (no extension) and opens it as a site card, never as raw JSON.
//
// Site files exist only while the Browser switch is on (D1803), so each test
// turns it on and puts it back off afterwards.
//
// Plain locator calls only: no model, nothing to record. Each test seeds its
// own `project` folder (the seedFolder fixture in explorer-helpers.ts).
import { join } from 'node:path';
import { describe, expect } from 'e2e';
import { PROJECT, explorerPath, tabFrame, test } from './explorer-helpers.ts';

// A site's title is its FRONT page's title (browser_sites.py): a deep page's
// title would be dropped to the site key on read, so the front page is visited.
const WIKI = JSON.stringify({
  v: 1,
  site: 'en.wikipedia.org',
  title: 'Wikipedia, the free encyclopedia',
  title_root: true,
  first: 1766200000,
  last: 1766230000,
  last_url: 'https://en.wikipedia.org/wiki/Cat',
  visits: [
    { url: 'https://en.wikipedia.org/', title: 'Wikipedia, the free encyclopedia', count: 1, typed: 1, last: 1766200000 },
    { url: 'https://en.wikipedia.org/wiki/Cat', title: 'Cat - Wikipedia', count: 3, typed: 0, last: 1766230000 },
  ],
  chats: {},
});

const files = {
  'en.wikipedia.org.fusedsite': WIKI,
  'broken.example.fusedsite': 'not json',
};

async function setBrowserSwitch(baseUrl: string, on: boolean): Promise<void> {
  const res = await fetch(new URL('/api/prefs', baseUrl), {
    method: 'PUT',
    headers: { 'X-Fused': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ browser_enabled: on }),
  });
  expect(res.status).toBe(200);
}

describe('Site files', () => {
  test.beforeEach(async ({ app }) => {
    await setBrowserSwitch(app.baseUrl, true);
  });
  test.afterEach(async ({ app }) => {
    await setBrowserSwitch(app.baseUrl, false);
  });

  test('the listing shows site names without the extension', async ({ app, browser, seedFolder }) => {
    const root = seedFolder(files);
    const page = browser.frameLocator(tabFrame(PROJECT));

    await app.open(explorerPath(root));
    await page.getByRole('cell', 'en.wikipedia.org').waitFor();

    await expect(page.getByRole('cell', 'en.wikipedia.org')).toBeVisible();
    await expect(page.getByRole('cell', 'broken.example')).toBeVisible();
    await expect(page.getByText('.fusedsite')).toBeHidden();
  });

  test('a site file opens as a site card, not raw JSON', async ({ app, browser, seedFolder }) => {
    const root = seedFolder(files);
    const card = browser.frameLocator(tabFrame('en.wikipedia.org'));

    await app.open(explorerPath(join(root, 'en.wikipedia.org.fusedsite')));
    await card.getByRole('button', 'Open in default browser').waitFor();

    await expect(card.getByText('en.wikipedia.org').first()).toBeVisible();
    await expect(card.getByText('Wikipedia, the free encyclopedia').first()).toBeVisible();
    await expect(card.getByRole('button', 'Open in default browser')).toBeVisible();
    await expect(card.getByText('"visits"')).toBeHidden();
  });

  test('a broken site file still shows an empty card, not an error page', async ({ app, browser, seedFolder }) => {
    const root = seedFolder(files);
    const card = browser.frameLocator(tabFrame('broken.example'));

    await app.open(explorerPath(join(root, 'broken.example.fusedsite')));
    await card.getByText('broken.example').first().waitFor();

    await expect(card.getByText('broken.example').first()).toBeVisible();
    await expect(card.getByText('not json')).toBeHidden();
    await expect(card.getByText('Traceback')).toBeHidden();
  });
});
