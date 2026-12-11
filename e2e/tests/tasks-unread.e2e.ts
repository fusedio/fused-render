// Finished tasks: the unread marker and the Status filter. Each test runs one
// real task on the app's `claude` (Haiku/Low), so they need ANTHROPIC_API_KEY
// or CLAUDE_CODE_OAUTH_TOKEN and skip without it (see e2e.config.ts).
//
// The List view shows unread only as a filled dot and a bold title, with
// nothing in the accessibility tree; the Board names it ("Done, 1 unread",
// "…, 1 unread" on the row), so that is where these tests read it.
import { describe, expect } from 'e2e';
import { appClaudeAuth, test } from './fixtures.ts';

const TASKS_FRAME = 'iframe[title="Tasks"]';

describe('Unread tasks', { tags: ['claude'] }, () => {
  test.skipIf(!appClaudeAuth)(
    'a finished task stays unread until it is opened',
    async ({ app, browser, screen, tasks }) => {
      const page = browser.frameLocator(TASKS_FRAME);
      const title = 'Pong check';
      const unreadColumn = page.getByRole('button', /^Done, 1 unread/);
      const ran = await tasks.runNow(title);
      await app.open('/tasks?view=board');
      await unreadColumn.waitFor();
      await app.open('/tasks?view=list');
      await page.getByRole('link', title).waitFor();

      // A plain click, not agent.act: opening a task puts its folder and
      // session id in the URL, so a recording of it could never replay.
      await page.getByRole('link', title).click();

      const panel = screen.getByRole('complementary', 'Side panel');
      await expect(panel.getByText('pong')).toBeVisible();
      await expect(async () => {
        expect((await tasks.list()).find((r) => r.key === ran.key)?.unread).toBe(0);
      }).toPass({ timeout: 10_000 });
      await app.open('/tasks?view=board');
      await expect(page.getByRole('checkbox', `Select ${title}`)).toBeVisible();
      await expect(page.getByRole('button', /unread/)).toHaveCount(0);
    },
  );
});

describe('Status filter', { tags: ['claude'] }, () => {
  test.skipIf(!appClaudeAuth)('filtering to Done hides tasks still to come', async ({ app, agent, browser, tasks }) => {
    const page = browser.frameLocator(TASKS_FRAME);
    const done = page.getByRole('checkbox', 'Select Finished job');
    const upcoming = page.getByRole('checkbox', 'Select Later job');
    await tasks.runNow('Finished job');
    await tasks.schedule('Later job');
    await app.open('/tasks?view=list');
    await upcoming.waitFor();

    await agent.act('filter the task list to show only finished (Done) tasks');

    await expect(done).toBeVisible();
    await expect(upcoming).toBeHidden();
  });
});
