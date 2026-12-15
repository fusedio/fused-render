// The rails' right-click menus. Plain locators only, no agent.act: the rail
// ring's menu needs a folder in the URL (`/explorer/view<dir>`), which differs every run, and the
// rest reads positions and API state a recording could not settle.
//
// The rail tests run one real task each on the app's `claude` (Haiku/Low), so
// they need ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN and skip without it.
import { describe, expect } from 'e2e';
import { appClaudeAuth } from './fixtures.ts';
import { test } from './shell-helpers.ts';

describe('Rail menus', { tags: ['claude'] }, () => {
  test.skipIf(!appClaudeAuth)(
    "a ring's right-click opens its menu, not its window; its Mark as read reads the task",
    async ({ app, browser, screen, tasks }) => {
      const ran = await tasks.runNow('Pong check');
      const ring = browser.locator(`aside.claude-rail .claude-rail-chats a.claude-rail-chat[data-task-key="${ran.key}"]`);
      const menu = screen.getByRole('menu');
      const card = browser.locator('.claude-rail-peek.is-on');
      // The left bar's rail lists a folder's chats on that folder's tab (D1686:
      // the rail is always on the left, and it has no Tasks door, D1624).
      await app.open(`/explorer/view${ran.target}`);
      await ring.waitFor();

      await ring.secondaryTap();

      await expect(menu.getByRole('menuitem', 'Mark as read')).toBeVisible();
      await expect(menu.getByRole('menuitem', 'Download transcript')).toBeVisible();
      await expect(card).toHaveCount(0);

      await menu.getByRole('menuitem', 'Mark as read').click();

      await expect(menu).toBeHidden();
      await expect(async () => {
        expect((await tasks.list()).find((r) => r.key === ran.key)?.unread).toBe(0);
      }).toPass({ timeout: 10_000 });
    },
  );

  // D1693: a close never reads. ⋮ → Mark as unread in a favourite's window,
  // then a press on the same ring shuts the window and must post no read; the
  // next press opens it again, and that open reads it.
  test.skipIf(!appClaudeAuth)(
    "Mark as unread survives closing the window by its own ring; the next open reads it",
    async ({ app, browser, screen, tasks }) => {
      const ran = await tasks.runNow('Pong check');
      const star = await fetch(new URL('/api/tasks/favourite', app.baseUrl), {
        method: 'POST',
        headers: { 'X-Fused': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: ran.key, on: true }),
      });
      expect(star.status).toBe(200);
      const unread = async () => (await tasks.list()).find((r) => r.key === ran.key)?.unread;
      const ring = browser.locator(`aside.claude-rail a.claude-rail-chat.is-fav[data-task-key="${ran.key}"], nav#sidebar a.claude-rail-chat.is-fav[data-task-key="${ran.key}"]`).first();
      const card = browser.locator('.claude-rail-peek.is-on');
      const menu = screen.getByRole('menu');
      await app.open('/');
      await ring.waitFor();

      await ring.click();
      await expect(card).toHaveCount(1);
      await expect(async () => expect(await unread()).toBe(0)).toPass({ timeout: 10_000 });

      await card.getByRole('button', 'More options').click();
      await menu.getByRole('menuitem', 'Mark as unread').click();
      await expect(async () => expect(await unread()).toBe(1)).toPass({ timeout: 10_000 });

      // The same ring shuts the window: still unread, poll after poll.
      await ring.click();
      await expect(card).toHaveCount(0);
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        expect(await unread()).toBe(1);
      }

      // Opened again after the mark: read.
      await ring.click();
      await expect(card).toHaveCount(1);
      await expect(async () => expect(await unread()).toBe(0)).toPass({ timeout: 10_000 });
    },
  );
});
