// Browser tabs (behind the `browser_tabs_enabled` flag; docs/BROWSER_TABS.md):
// the Browser profiles settings and the + menu's New browser tab.
//
// The runner is a plain browser, where no native tab can exist, so this covers
// what is real there: the profiles editor (Preferences › Experimental flags ›
// Browser profiles, in the modal's frame titled "Preferences") and the new-tab
// page landing on its honest "needs the desktop app" state. The flag is turned
// on, and every profile made is deleted, by the `browserTabs` fixture.
//
// Profile lines carry their id as `data-browser-profile`, and every line's
// switches share one accessible name ("Any task may use this profile"), so the
// checks scope to a line by that id. Names are made up; the Experimental flags
// group shows nothing of this Mac.
import { describe, expect } from 'e2e';
import { test } from './browser-tabs-helpers.ts';

const PREFS_MODAL_FRAME = '.modal-overlay.deploy-overlay iframe[title="Preferences"]';
const PROFILES_URL = '/preferences?tab=features&s=browser-profiles';
// The server's reason when no engine can host a tab (browser_tabs/host.py NO_ENGINE).
const NO_ENGINE = 'Browser tabs need the Fused Render desktop app on an Apple Silicon Mac';

describe('Browser tabs', () => {
  test('a new browser profile is listed under its new name', async ({ app, agent, browser, browserTabs }) => {
    const page = browser.frameLocator(PREFS_MODAL_FRAME);
    const row = page.locator('[data-setting="browser-profiles"]');
    const name = 'Weekend Reading';
    await app.open(PROFILES_URL);
    await row.getByText('No profiles yet.').waitFor();

    await agent.act('add a browser profile and rename it to {name}', { params: { name } });

    await expect(row.getByRole('textbox', 'Profile name')).toHaveValue(name);
    await expect(row.getByText('No profiles yet.')).toBeHidden();
    expect((await browserTabs.profiles()).map((p) => p.name)).toEqual([name]);
  });

  test('allowing any task on the second profile leaves the first unchanged', async ({ app, agent, browser, browserTabs }) => {
    const page = browser.frameLocator(PREFS_MODAL_FRAME);
    const first = await browserTabs.seedProfile('Alpha Shop');
    const second = await browserTabs.seedProfile('Beta News');
    const anyTask = (id: string) =>
      page.locator(`[data-browser-profile="${id}"]`).getByRole('switch', /^Any task may use this profile/);
    await app.open(PROFILES_URL);
    await anyTask(second).waitFor();

    // The second line shown: the row lists profiles oldest first.
    await agent.act('allow any task to use the browser profile {name}', { params: { name: 'Beta News' } });

    await expect(anyTask(second)).toBeChecked();
    await expect(anyTask(first)).not.toBeChecked();
    const grants = Object.fromEntries((await browserTabs.profiles()).map((p) => [p.id, p.grants]));
    expect(grants[second]).toEqual([{ kind: 'task', id: '*' }]);
    expect(grants[first]).toEqual([]);
  });

  // Plain locators, as the other + menu scenarios (shell.e2e.ts, D1636): the
  // menu's Files submenu lists this machine's folders.
  test('New browser tab in the + menu opens a page that says tabs need the desktop app', async ({ app, browser, screen, browserTabs }) => {
    await browserTabs.seedProfile('Personal');
    await app.open('/home');
    await browser.frameLocator('iframe[title="Home"]').getByRole('textbox', 'What do you want to build?').waitFor();

    await browser.locator('.ws-strip-new').click();
    await screen.getByRole('menuitem', 'New browser tab').click();

    const page = browser.frameLocator('iframe[title="New browser tab"]');
    await expect(page.getByText(NO_ENGINE)).toBeVisible();
    await expect(screen.getByRole('tablist', 'Pages').getByRole('tab', /New browser tab/)).toHaveAttribute('aria-selected', 'true');
    // No tab can be made here: the page asked for none.
    expect((await browserTabs.profiles()).map((p) => p.name)).toEqual(['Personal']);
  });
});
