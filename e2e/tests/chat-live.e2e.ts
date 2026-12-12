// Chats that really ran, on the app's own `claude` at Haiku/Low: each test
// costs one short turn ("reply with only the word pong") and skips without
// app auth (see e2e.config.ts). Nothing asserts the model's words beyond that.
import { describe, expect } from 'e2e';
import { appClaudeAuth } from './fixtures.ts';
import { explorerPath, tabFrame } from './explorer-helpers.ts';
import { expectAligned } from './geometry.ts';
import { taskStatus } from './chat-helpers.ts';
import { PONG, PROJECT, test } from './chat-live-helpers.ts';

describe('A live chat beside a folder', { tags: ['claude'] }, () => {
  // #2814: the panel's two-line task head ended 15px above the folder tab's
  // path bar beside it (row 2 was 33px, not the bar's 48px).
  test.skipIf(!appClaudeAuth)(
    "the panel's task head ends on the path bar's line",
    async ({ agent, app, browser, screen, seedFolder, openChat, liveTasks }) => {
      const folder = seedFolder({ 'notes.md': '# Notes\n' });
      liveTasks.track(folder);
      const panel = screen.getByRole('complementary', 'Side panel');
      await openChat(folder);

      // The goal stops before Send: Send puts the new session's id in the URL.
      await agent.act('in the side panel, write {prompt} as the message', { params: { prompt: PONG } });
      await panel.getByRole('button', 'Send').click();
      // The message stands in the chat (this also confirms the goal above for the cache).
      // Last: until the task gets its own title, the task head above shows the prompt too.
      await panel.getByText(PONG, { exact: true }).last().waitFor({ timeout: 15_000 });
      // The reply's wording is the model's ("pong", "Pong."): wait on the task instead.
      await expect.poll(() => taskStatus(app.baseUrl, folder), { timeout: 60_000 }).toBe('done');

      await expectAligned(
        'bottom',
        [panel.getByRole('group', 'Task header'), browser.frameLocator(tabFrame(PROJECT)).locator('#breadcrumb')],
        { timeout: 10_000 },
      );
    },
  );
});

describe('Rail cards', { tags: ['claude'] }, () => {
  // #2714: pressing a rail card's place tag switched to that folder's tab and
  // the place change (and the new tab's frame taking the keyboard) shut the card.
  test.skipIf(!appClaudeAuth)(
    "a rail card stays open when its place tag switches to the folder's tab",
    async ({ app, browser, screen, seedFolder, liveTasks }) => {
      const title = 'Pong check';
      const folder = seedFolder({ 'notes.md': '# Notes\n' });
      const rail = screen.getByRole('complementary', 'Claude');
      const card = screen.getByRole('dialog', `${title} — preview`);
      await liveTasks.runPong(folder, title);
      // Two tabs, Home and the folder; Home in front, so the folder's chat
      // rides the rail among the other tabs' chats.
      await app.open(explorerPath(folder));
      await rail.getByRole('list', `Chats on ${PROJECT}`).waitFor({ timeout: 15_000 });
      await screen.getByRole('tab', 'Home').click();
      await screen.getByRole('tab', 'Home', { selected: true }).waitFor();
      // Home's page loads into its frame and takes the keyboard, which shuts
      // any card open by then.
      await browser.frameLocator('iframe[title="Home"]').getByRole('link', title).waitFor({ timeout: 15_000 });

      // Plain clicks: the ring's card names the run's token count, and its tag
      // the folder's path, which hold a uuid and differ every run.
      await rail.getByRole('link', new RegExp(`^${title} — `)).click();
      await card.waitFor();
      await card.getByRole('group', 'Where this chat lives').getByRole('link', `Open ${folder}`).click();

      // The tab under the pointer is also named for its close button.
      await expect(screen.getByRole('tab', new RegExp(`^${PROJECT}\\b`))).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
      // The rail stands on the folder now, and its page has loaded: both
      // closers the fix holds off have had their turn.
      await expect(rail.getByRole('list', `Chats on ${PROJECT}`)).toBeVisible();
      await browser.frameLocator(tabFrame(PROJECT)).locator('#breadcrumb').waitFor();
      // A shut card fades out over 150ms before it is hidden: its open class
      // goes at once.
      await expect(browser).toHaveClass(card, /\bis-on\b/);
      await expect(card).toBeVisible();
    },
  );
});
