// The rails' right-click menus. Plain locators only, no agent.act: the rail
// ring's menu needs a folder in the URL (`/explorer/view<dir>`), which differs every run, and the
// rest reads positions and API state a recording could not settle.
//
// The rail test runs one real task on the app's `claude` (Haiku/Low), so it
// needs ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN and skips without it.
import { describe, expect } from 'e2e';
import { appClaudeAuth } from './fixtures.ts';
import { test } from './shell-helpers.ts';

describe('Rail menus', { tags: ['claude'] }, () => {
  test.skipIf(!appClaudeAuth)(
    "a ring's right-click opens its menu, not its window; the Tasks door marks every task read",
    async ({ app, browser, screen, tasks }) => {
      const ran = await tasks.runNow('Pong check');
      const ring = browser.locator(`aside.claude-rail .claude-rail-chats a.claude-rail-chat[data-task-key="${ran.key}"]`);
      const menu = screen.getByRole('menu');
      const card = browser.locator('.claude-rail-peek.is-on');
      // The right rail lists a folder's chats on that folder's tab.
      await app.open(`/explorer/view${ran.target}`);
      await ring.waitFor();

      await ring.secondaryTap();

      await expect(menu.getByRole('menuitem', 'Mark as read')).toBeVisible();
      await expect(menu.getByRole('menuitem', 'Download transcript')).toBeVisible();
      await expect(card).toHaveCount(0);

      // The press outside shuts the ring's menu; the door's opens.
      await browser.locator('nav#sidebar a[aria-label^="Tasks"]').secondaryTap();
      await expect(menu.getByRole('menuitem', 'Open')).toBeVisible();
      await menu.getByRole('menuitem', 'Mark all as read').click();

      await expect(menu).toBeHidden();
      await expect(async () => {
        expect((await tasks.list()).find((r) => r.key === ran.key)?.unread).toBe(0);
      }).toPass({ timeout: 10_000 });
    },
  );
});
