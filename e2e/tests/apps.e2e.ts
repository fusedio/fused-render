// The Apps page (/apps): the grid of the workspace's apps, its search box and
// Folders filter, and opening an app.
//
// The page renders in the shell's tab iframe titled "Apps" (`page` below). An
// app is a workspace folder whose page carries `<meta name="fused-app">`; the
// `apps` fixture writes them into the run's workspace with a zero modified time,
// so a card's accessible name ("Tide Clock demos/Tide Clock Share app") has no
// "3m ago" in it and the grid sorts the seeded apps by name. Each test seeds
// its own app names: an app once opened keeps its open time on the server, and
// its card shows it. The composer at the top ("What do you want to build?")
// is never submitted (that runs the app's `claude`), and its idea chips are
// shuffled on every load, so no test uses them.
import { describe, expect } from 'e2e';
import { test } from './bots-apps-helpers.ts';

const APPS_FRAME = 'iframe[title="Apps"]';

/** A card's accessible name: title, then `<tag>/<folder>`, then its Share button. */
const card = (tag: string, name: string) => `${name} ${tag}/${name} Share app`;

describe('Apps page', () => {
  // Locator only: the listing is the behaviour, and there is no flow to
  // reach the page other than its URL (the New tab menu's Apps row is a
  // submenu of the apps on the desk, not this page).
  test('a workspace app is listed on the Apps page', async ({ app, browser, apps }) => {
    const page = browser.frameLocator(APPS_FRAME);
    await apps.seed([{ tag: 'demos', name: 'Tide Clock' }]);

    await app.open('/apps');

    await expect(page.getByRole('link', card('demos', 'Tide Clock'))).toBeVisible();
  });

  test('search narrows the grid to the matching app', async ({ app, agent, browser, apps }) => {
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

    await agent.act('search the apps for {query}', { params: { query: 'otter' } });

    await expect(page.getByRole('searchbox', 'Search apps…')).toHaveValue('otter');
    await expect(otter).toBeVisible();
    await expect(bean).toBeHidden();
  });

  test('the Folders filter shows only the apps in that folder', async ({ app, agent, browser, apps }) => {
    const page = browser.frameLocator(APPS_FRAME);
    const moon = page.getByRole('link', card('demos', 'Moon Phase'));
    const mixer = page.getByRole('link', card('tools', 'Unit Mixer'));
    // Shown by name: Moon Phase (demos), then Unit Mixer (tools).
    await apps.seed([
      { tag: 'demos', name: 'Moon Phase' },
      { tag: 'tools', name: 'Unit Mixer' },
    ]);
    await app.open('/apps');
    await mixer.waitFor();

    await agent.act('filter the apps by the {folder} folder', { params: { folder: 'tools' } });

    await expect(mixer).toBeVisible();
    await expect(moon).toBeHidden();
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
