// A workspace tab's new tab page (/new-tab; SPEC §56 WS-44): the explorer's
// path bar, empty, over a launcher.
//
// Plain locators only, no `agent.act`: the page lists the server's apps,
// favourites and recent files, which other tests add to and which differ per
// machine, so a recording must never end on it (CLAUDE.md).
import { describe, expect } from 'e2e';
import { PROJECT, tabFrame, test } from './explorer-helpers.ts';

describe('New tab page', () => {
  const NEW_TAB = 'New tab';

  test('the path bar starts empty, over the Start cards', async ({ app, browser }) => {
    const page = browser.frameLocator(tabFrame(NEW_TAB));
    await app.open('/new-tab');
    await page.getByRole('heading', 'Start').waitFor();

    await expect(page.getByRole('searchbox')).toHaveValue('');
    await expect(page.getByRole('heading', 'Start')).toBeVisible();
  });

  test('the + in the tab bar opens the new tab page in a tab of its own', async ({ app, browser }) => {
    const page = browser.frameLocator(tabFrame(NEW_TAB));
    await app.open('/home');
    await browser.locator('.ws-strip-new').click();

    await expect(page.getByRole('heading', 'Start')).toBeVisible();
    await expect(page.getByRole('searchbox')).toHaveValue('');
  });

  test('a folder path put in the bar opens that folder on Enter', async ({ app, browser, seedFolder }) => {
    const root = seedFolder({ 'notes/journal.md': '# Journal\n' });
    const bar = browser.frameLocator(tabFrame(NEW_TAB)).getByRole('searchbox');
    await app.open('/new-tab');
    await bar.waitFor();

    // Filled and entered at once, as a paste followed straight by Enter is.
    await bar.fill(root);
    await bar.press('Enter');

    const folder = browser.frameLocator(tabFrame(PROJECT));
    await expect(folder.getByRole('cell', 'notes')).toBeVisible();
    await expect(folder.getByRole('contentinfo')).toHaveText('1 item');
  });
});
