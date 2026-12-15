// The Community page (/marketplace). Discover's catalog comes from the
// network, so the page is shown a fixed, empty one (`offlineCatalog`), and
// nothing here gets or installs an app.
import { describe, expect } from 'e2e';
import { COMMUNITY_FRAME, test } from './home-helpers.ts';

describe('Community page', () => {
  test('Installed shows its empty state on a fresh server', async ({ app, agent, browser, offlineCatalog }) => {
    void offlineCatalog;
    const page = browser.frameLocator(COMMUNITY_FRAME);
    await app.open('/marketplace');
    await page.getByRole('link', 'Installed').waitFor();

    await agent.act('open the Installed section of Community');

    await expect(page.getByRole('heading', 'Installed', { level: 1 })).toBeVisible();
    await expect(page.getByText('Nothing installed yet', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', 'Browse apps')).toBeVisible();
  });
});
