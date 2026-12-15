// The tab menu's bulk closes (D1696; Chrome's): "Close other tabs", "Close
// tabs to the right" and "Close all tabs", after Close. Pinned tabs and Home
// stay through all three, and a row that would close nothing is greyed. The
// menu's Close on a pinned tab asks twice, as ⌘W does.
//
// Plain locators only: every step ends on a tab strip whose state is checked
// exactly, and nothing here is recorded. Pins are the server's (shared by
// every window, /api/prefs/pinned-tabs): each test unpins what it pinned, and
// `closedTabs` pops what it closed off the Recently closed list.
import { describe, expect } from 'e2e';
import { test } from './shell-helpers.ts';

const FUSED = { 'X-Fused': '1', 'Content-Type': 'application/json' };

/** Drops `urls` from the shared pins, whatever a test left there. */
async function unpin(baseUrl: string, urls: string[]): Promise<void> {
  const res = await fetch(new URL('/api/prefs/pinned-tabs', baseUrl), {
    method: 'POST',
    headers: FUSED,
    body: JSON.stringify({ op: 'remove', urls }),
  });
  expect(res.status).toBe(200);
}

describe('Close many tabs', () => {
  test('Close tabs to the right, other tabs and all tabs keep Home and the pinned tab', async ({ app, browser, screen, closedTabs }) => {
    void closedTabs;
    const tabs = screen.getByRole('tablist', 'Pages');
    const all = tabs.getByRole('tab');
    const menu = screen.getByRole('menu');
    const tab = (name: string) => tabs.getByRole('tab', new RegExp(`^${name}`));
    try {
      // Home, Templates, Tasks, Apps, Bots: Tasks is shown.
      await app.open('/tasks?_tabs=%2Fhome,%2Ftemplates,.,%2Fapps,%2Fbots');
      await tab('Bots').waitFor();
      await tab('Templates').secondaryTap();
      await menu.getByRole('menuitem', 'Pin').tap();
      await expect(browser.locator('.ws-tab.is-pinned:not(.is-home)')).toHaveCount(1);

      // To the right of Apps: Bots goes; Tasks, still shown, stays shown.
      await tab('Apps').secondaryTap();
      await menu.getByRole('menuitem', 'Close tabs to the right').tap();
      await expect(all).toHaveCount(4);
      await expect(tab('Bots')).toHaveCount(0);
      await expect(tab('Tasks')).toHaveAttribute('aria-selected', 'true');

      // Apps is the last tab now: nothing to its right, the row is greyed.
      await tab('Apps').secondaryTap();
      await expect(menu.getByRole('menuitem', 'Close tabs to the right')).toHaveAttribute('aria-disabled', 'true');

      // Other tabs than Apps: Tasks goes, the pinned Templates and Home stay,
      // and Apps — the menu's tab — is shown in place of the closed Tasks.
      await menu.getByRole('menuitem', 'Close other tabs').tap();
      await expect(all).toHaveCount(3);
      await expect(all.nth(0)).toHaveAccessibleName('Home');
      await expect(all.nth(1)).toHaveAccessibleName(/^Templates/);
      await expect(all.nth(2)).toHaveAccessibleName(/^Apps/);
      await expect(tab('Apps')).toHaveAttribute('aria-selected', 'true');

      // All tabs: Apps goes too; Templates, its pinned neighbour, is shown.
      await tab('Apps').secondaryTap();
      await menu.getByRole('menuitem', 'Close all tabs').tap();
      await expect(all).toHaveCount(2);
      await expect(all.nth(0)).toHaveAccessibleName('Home');
      await expect(tab('Templates')).toHaveAttribute('aria-selected', 'true');

      // Only Home and a pin left: all three rows are greyed on the pin.
      await tab('Templates').secondaryTap();
      for (const row of ['Close other tabs', 'Close tabs to the right', 'Close all tabs'])
        await expect(menu.getByRole('menuitem', row)).toHaveAttribute('aria-disabled', 'true');
      await expect(menu.getByRole('menuitem', 'Unpin')).toBeVisible();
    } finally {
      await unpin(app.baseUrl, ['/templates']);
    }
  });

  test('the menu\'s Close on a pinned tab asks twice', async ({ app, browser, screen, closedTabs }) => {
    void closedTabs;
    const tabs = screen.getByRole('tablist', 'Pages');
    const menu = screen.getByRole('menu');
    const templates = tabs.getByRole('tab', /^Templates/);
    try {
      await app.open('/templates?_tabs=%2Fhome,.,%2Ftasks');
      await tabs.getByRole('tab', /^Tasks/).waitFor();
      await templates.secondaryTap();
      await menu.getByRole('menuitem', 'Pin').tap();
      await expect(browser.locator('.ws-tab.is-pinned:not(.is-home)')).toHaveCount(1);

      // The first Close only says so; the tab stays.
      await templates.secondaryTap();
      await menu.getByRole('menuitem', 'Close').tap();
      await expect(screen.getByText('Choose Close again to close this pinned tab')).toBeVisible();
      await expect(templates).toHaveCount(1);

      // The second, right after, closes it.
      await templates.secondaryTap();
      await menu.getByRole('menuitem', 'Close').tap();
      await expect(templates).toHaveCount(0);
      await expect(tabs.getByRole('tab')).toHaveCount(2);
    } finally {
      await unpin(app.baseUrl, ['/templates']);
    }
  });
});
