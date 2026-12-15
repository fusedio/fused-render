// The Apps page (/apps): the grid of the workspace's apps, its search box and
// Favourites view, and opening an app.
//
// The page renders in the shell's tab iframe titled "Apps" (`page` below). An
// app is a workspace folder whose page carries `<meta name="fused-app">`; the
// `apps` fixture writes them into the run's workspace with a zero modified time,
// so a card's accessible name ("Tide Clock demos/Tide Clock Share app") has no
// "3m ago" in it and the grid sorts the seeded apps by name. Each test seeds
// its own app names: an app once opened keeps its open time on the server, and
// its card shows it. The New app dialog ("What do you want to build?")
// is never submitted (that runs the app's `claude`), and its idea chips are
// shuffled on every load, so no test uses them.
import { describe, expect } from 'e2e';
import { test } from './bots-apps-helpers.ts';

const APPS_FRAME = 'iframe[title="Apps"]';

/** A card's accessible name: title, then `<tag>/<folder>`, then its Share button. */
const card = (tag: string, name: string) => `${name} ${tag}/${name} Share app`;

describe('Apps page', () => {
  test('a workspace app is listed on the Apps page', async ({ app, browser, apps }) => {
    const page = browser.frameLocator(APPS_FRAME);
    await apps.seed([{ tag: 'demos', name: 'Tide Clock' }]);

    await app.open('/apps');

    await expect(page.getByRole('link', card('demos', 'Tide Clock'))).toBeVisible();
  });

  test('search narrows the grid to the matching app', async ({ app, browser, apps }) => {
    const page = browser.frameLocator(APPS_FRAME);
    const bean = page.getByRole('link', card('demos', 'Bean Counter'));
    const otter = page.getByRole('link', card('demos', 'Otter Log'));
    // Shown by name: Bean Counter, then Otter Log.
    await apps.seed([
      { tag: 'demos', name: 'Bean Counter' },
      { tag: 'demos', name: 'Otter Log' },
    ]);
    await app.open('/apps');
    await otter.waitFor();

    await page.getByRole('searchbox', 'Search apps').fill('otter');

    await expect(page.getByRole('searchbox', 'Search apps')).toHaveValue('otter');
    await expect(otter).toBeVisible();
    await expect(bean).toBeHidden();
  });

  test('the gallery and Favourites share the same app bookmark', async ({ app, browser, apps }) => {
    const page = browser.frameLocator(APPS_FRAME);
    const url = new URL('/api/bookmarks', app.baseUrl);
    const read = async () => (await (await fetch(url)).json()).bookmarks;
    const before = await read();
    await apps.seed([
      { tag: 'demos', name: 'Moon Phase' },
      { tag: 'tools', name: 'Unit Mixer' },
    ]);
    try {
      await app.open('/apps');
      const mixer = page.getByRole('link', card('tools', 'Unit Mixer'));
      const href = await mixer.getAttribute('href');
      await page.getByRole('button', 'Add to favourites — Unit Mixer').click();
      const remove = page.getByRole('button', 'Remove from favourites — Unit Mixer');
      await expect(remove).toHaveAttribute('aria-pressed', 'true');
      const [saved, ...others] = await read();
      expect(saved.name).toBe('Unit Mixer');
      expect(saved.url).toBe(href);
      expect(others).toEqual(before);

      await app.open('/apps');
      await page.getByRole('button', /^Favourites$/).click();
      await expect(mixer).toBeVisible();
      await expect(page.getByRole('link', card('demos', 'Moon Phase'))).toBeHidden();
      await remove.click();
      await expect(mixer).toBeHidden();
      await expect(page.getByRole('button', /^Favourites$/)).toHaveAttribute('aria-pressed', 'true');
      expect(await read()).toEqual(before);
    } finally {
      await fetch(url, {
        method: 'PUT',
        headers: { 'X-Fused': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify(before),
      });
    }
  });

  // One star per app (D1700): the Explorer's star on the app's folder and the
  // gallery card's star are the same favourite, saved on the entry page. Plain
  // locators only: the explorer URL holds the run's own workspace path.
  test('a star made on the app folder in the Explorer is the gallery card star', async ({ app, browser, apps }) => {
    const url = new URL('/api/bookmarks', app.baseUrl);
    const read = async () => (await (await fetch(url)).json()).bookmarks;
    const before = await read();
    await apps.seed([{ tag: 'tools', name: 'Star Fruit' }]);
    const { fused_dir: workspace } = await (await fetch(new URL('/api/config', app.baseUrl))).json();
    const folder = `${workspace}/tools/Star Fruit`;
    const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');
    try {
      await app.open('/explorer/view' + enc(folder));
      const explorer = browser.frameLocator('iframe[title="Star Fruit"]');
      await explorer.getByRole('button', 'Add to favourites').tap();
      await expect(explorer.getByRole('button', 'Remove from favourites')).toHaveAttribute('aria-pressed', 'true');
      const [saved] = await read();
      expect(saved.url).toBe('/explorer/view' + enc(folder + '/index.html'));

      await app.open('/apps');
      const page = browser.frameLocator(APPS_FRAME);
      const remove = page.getByRole('button', 'Remove from favourites — Star Fruit');
      await expect(remove).toHaveAttribute('aria-pressed', 'true');
      await remove.tap();
      await expect(page.getByRole('button', 'Add to favourites — Star Fruit')).toHaveAttribute('aria-pressed', 'false');
      expect(await read()).toEqual(before);
    } finally {
      await fetch(url, {
        method: 'PUT',
        headers: { 'X-Fused': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify(before),
      });
    }
  });

  // A plain click, not a goal: the app opens on its explorer URL, which holds
  // the run's own workspace path (CLAUDE.md: never end a goal on such a URL).
  test('opening an app shows its page in a new tab', async ({ app, browser, screen, apps }) => {
    const page = browser.frameLocator(APPS_FRAME);
    // Shown by name: Rain Gauge, then Sun Dial.
    await apps.seed([
      { tag: 'demos', name: 'Rain Gauge' },
      { tag: 'demos', name: 'Sun Dial' },
    ]);
    await app.open('/apps');
    // A prefix: the server keeps an app's open time, so on a retry against the
    // same server this card also says "just now".
    const sunDial = page.getByRole('link', /^Sun Dial demos\/Sun Dial /);
    await sunDial.waitFor();

    await sunDial.click();

    // The explorer tab nests the app's own page in a second frame.
    const view = browser.frameLocator('iframe[title="Sun Dial"]').frameLocator('iframe');
    await expect(screen.getByRole('tab', 'Sun Dial')).toHaveAttribute('aria-selected', 'true');
    await expect(view.getByRole('heading', 'Sun Dial')).toBeVisible();
    await expect(view.getByText('Hello from Sun Dial.')).toBeVisible();
  });
});
