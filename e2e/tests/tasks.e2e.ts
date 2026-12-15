// The Tasks page (/tasks) and the New task dialog.
//
// In the shell's tabs mode the page itself renders inside an iframe titled
// "Tasks"; the shell around it (sidebar, tab strip, the New task dialog) is the
// top-level page. `page` below scopes locators to the iframe; `screen` is the
// shell. The agent sees both.
import { describe, expect } from 'e2e';
import { appClaudeAuth, test } from './fixtures.ts';

const TASKS_FRAME = 'iframe[title="Tasks"]';

describe('Tasks page', () => {
  test('search narrows the list to the matching task', async ({ app, agent, browser, tasks }) => {
    const page = browser.frameLocator(TASKS_FRAME);
    const beta = page.getByRole('checkbox', 'Select Beta digest');
    const gamma = page.getByRole('checkbox', 'Select Gamma cleanup');
    await tasks.schedule('Beta digest');
    await tasks.schedule('Gamma cleanup');
    await app.open('/tasks?view=list');
    await beta.waitFor();

    await agent.act('search the tasks for {query}', { params: { query: 'Gamma' } });

    await expect(page.getByRole('searchbox', 'Search tasks')).toHaveValue('Gamma');
    await expect(gamma).toBeVisible();
    await expect(beta).toBeHidden();
  });

  test('archiving a task takes it off the list', async ({ app, agent, browser, tasks }) => {
    const page = browser.frameLocator(TASKS_FRAME);
    const row = page.getByRole('checkbox', 'Select Old report');
    await tasks.schedule('Old report');
    await app.open('/tasks?view=list');
    await row.waitFor();

    // Through the selection toolbar: the row's own hover-only Archive button
    // sits on a row whose accessible name carries the task number and the run
    // date, so a recording of it would never replay.
    await agent.act('select the task {title} and archive it from the selection toolbar', {
      params: { title: 'Old report' },
    });

    await expect(row).toBeHidden();
    // Archived rows leave the default listing (GET /api/tasks) too.
    expect(await tasks.list()).toEqual([]);
  });

  test('board view sorts a scheduled task into Upcoming', async ({ app, agent, browser, tasks }) => {
    const page = browser.frameLocator(TASKS_FRAME);
    await tasks.schedule('Quarterly digest');
    await app.open('/tasks?view=list');
    await page.getByRole('checkbox', 'Select Quarterly digest').waitFor();

    await agent.act('switch the tasks page to the board view');

    await expect(page.getByRole('button', 'Board')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('checkbox', 'Select all in Upcoming')).toBeVisible();
  });
});

describe('New task dialog', () => {
  // The run's CLAUDE_CONFIG_DIR sets model haiku / effortLevel low
  // (e2e.config.ts). If this fails, every task the suite runs would use the
  // account default model instead, so it guards the cost of the Claude tests.
  test('defaults to Haiku at Low effort from the Claude settings', async ({ app, browser, screen }) => {
    const page = browser.frameLocator(TASKS_FRAME);
    const dialog = screen.getByRole('dialog', 'New task');
    await app.open('/tasks?view=list');

    await page.getByRole('button', 'New task').click();

    await expect(dialog.getByRole('button', 'Model')).toHaveText('Haiku');
    await expect(dialog.getByRole('button', 'Effort')).toHaveText('Low');
    await expect(dialog.getByRole('button', 'Agent')).toHaveText('Claude');
  });
});

// These start the app's real `claude` CLI, so they need ANTHROPIC_API_KEY or
// CLAUDE_CODE_OAUTH_TOKEN (see e2e.config.ts) and cost one short Haiku turn.
describe('Running a task', { tags: ['claude'] }, () => {
  test.skipIf(!appClaudeAuth)(
    'a task created from the dialog runs on Haiku and lands in Done',
    async ({ app, agent, browser, screen, tasks }) => {
      const page = browser.frameLocator(TASKS_FRAME);
      const title = 'Ping check';
      const row = page.getByRole('checkbox', `Select ${title}`);
      await app.open('/tasks?view=list');
      await page.getByRole('button', 'New task').click();
      const dialog = screen.getByRole('dialog', 'New task');
      await dialog.waitFor();

      // The goal stops before Create: a recording's end screen must not depend
      // on how fast the task runs, and right after Create it soon shows Done.
      await agent.act('name the task {title} and ask Claude to reply with only the word pong', {
        params: { title },
      });
      await dialog.getByRole('button', 'Create').click();

      await expect(screen.getByRole('dialog', 'New task')).toBeHidden();
      await expect(row).toBeVisible();
      await expect(async () => {
        const task = (await tasks.list()).find((r) => r.title === title);
        expect(task?.status).toBe('done');
      }).toPass({ timeout: 120_000 });
      const task = (await tasks.list()).find((r) => r.title === title);
      expect(task).toMatchObject({ model: 'haiku', effort: 'low', failed: false });
    },
  );
});

// A window too narrow for the search field (D1694): the toolbar folds it to a
// magnifier, which opens the field over the toolbar, with a × that folds it
// back. `/` opens it too.
describe('Tasks search in a narrow window', () => {
  const NARROW = { width: 480, height: 800 };

  test('the folded search narrows the list to the matching task', async ({ app, agent, browser, tasks }) => {
    const page = browser.frameLocator(TASKS_FRAME);
    const beta = page.getByRole('checkbox', 'Select Beta digest');
    const gamma = page.getByRole('checkbox', 'Select Gamma cleanup');
    await tasks.schedule('Beta digest');
    await tasks.schedule('Gamma cleanup');
    await browser.setViewport(NARROW);
    await app.open('/tasks?view=list');
    await beta.waitFor();

    await agent.act('search the tasks for {query}', { params: { query: 'Gamma' } });

    await expect(page.getByRole('searchbox', 'Search tasks')).toHaveValue('Gamma');
    await expect(gamma).toBeVisible();
    await expect(beta).toBeHidden();
  });

  test('the slash key opens the folded search', async ({ app, browser, tasks }) => {
    const page = browser.frameLocator(TASKS_FRAME);
    await tasks.schedule('Beta digest');
    await browser.setViewport(NARROW);
    await app.open('/tasks?view=list');
    await page.getByRole('checkbox', 'Select Beta digest').waitFor();
    await page.getByRole('searchbox', 'Search tasks').waitFor({ state: 'hidden' });

    // A plain key press, not agent.act: the shortcut is the behaviour under
    // test. Sent to the List button, so nothing editable has the focus.
    await page.getByRole('button', /^List/).press('/');

    await expect(page.getByRole('searchbox', 'Search tasks')).toBeFocused();
  });

  test('closing the folded search clears it and brings every task back', async ({ app, browser, tasks }) => {
    const page = browser.frameLocator(TASKS_FRAME);
    const beta = page.getByRole('checkbox', 'Select Beta digest');
    const gamma = page.getByRole('checkbox', 'Select Gamma cleanup');
    const field = page.getByRole('searchbox', 'Search tasks');
    await tasks.schedule('Beta digest');
    await tasks.schedule('Gamma cleanup');
    await browser.setViewport(NARROW);
    await app.open('/tasks?view=list');
    await beta.waitFor();
    await page.getByRole('button', 'Search tasks').click();
    await field.fill('Gamma');
    await beta.waitFor({ state: 'hidden' });

    await page.getByRole('button', 'Close search').click();

    await expect(field).toBeHidden();
    await expect(page.getByRole('button', 'Search tasks')).toBeFocused();
    await expect(beta).toBeVisible();
    await expect(gamma).toBeVisible();
  });
});
