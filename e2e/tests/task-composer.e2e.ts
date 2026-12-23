// The side-panel composer, opened on a seeded folder by the tab bar's New task
// (the shown tab's new chat, D1626). Nothing here runs the app's `claude`: the
// one task it makes is scheduled for tomorrow morning, hours after the test is
// over.
import { describe, expect } from 'e2e';
import { TASKS_FRAME, explorerPath, test } from './home-helpers.ts';

describe('Side-panel composer', () => {
  // The run's CLAUDE_CONFIG_DIR sets model haiku / effortLevel low
  // (e2e.config.ts); the permission mode is the app's own default, Auto.
  test('defaults to Haiku, Low effort and Auto', async ({ app, screen, seedFolder }) => {
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    const panel = screen.getByRole('complementary', 'Side panel');
    await app.open(explorerPath(folder));

    // A plain click: it puts the folder's path in the URL (`_right=chat:<dir>:`).
    await screen.getByRole('button', 'New task for this tab').click();

    await expect(panel.getByRole('combobox', 'Model')).toHaveValue('haiku');
    await expect(panel.getByRole('combobox', 'Effort')).toHaveValue('low');
    await expect(panel.getByRole('combobox', 'How much Claude may do without asking')).toHaveValue('auto');
  });

  // DRAFT, not yet recorded (no model access where it was written): record it
  // with a plain `npx e2e run`, then confirm with `--strict-cache`.
  test('offers Ask when risky between Ask every time and Auto', async ({ app, agent, screen, seedFolder }) => {
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    const panel = screen.getByRole('complementary', 'Side panel');
    await app.open(explorerPath(folder));
    await screen.getByRole('button', 'New task for this tab').click();

    await agent.act(
      'in the side panel, set "How much Claude may do without asking" to Ask when risky',
    );
    await expect(panel.getByRole('combobox', 'How much Claude may do without asking')).toHaveValue('risky');
  });

  test('schedules a task for later instead of running it', async ({
    app,
    agent,
    browser,
    screen,
    seedFolder,
    taskDetails,
  }) => {
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    const prompt = 'Summarise the notes in this folder';
    const panel = screen.getByRole('complementary', 'Side panel');
    const page = browser.frameLocator(TASKS_FRAME);
    await app.open(explorerPath(folder));
    await screen.getByRole('button', 'New task for this tab').click();
    await panel.getByRole('combobox', 'Ask Claude about this folder…').waitFor();

    // "Tomorrow at 9:00am" names no date or clock time that changes per run.
    await agent.act(
      'in the side panel, write {prompt} as the message, set When to Tomorrow at 9:00am, then press Schedule',
      { params: { prompt } },
    );
    await panel.getByRole('link', prompt).waitFor();
    await app.open('/tasks?view=board');

    await expect(page.getByRole('button', 'Upcoming Upcoming 1')).toBeVisible();
    await expect(page.getByRole('checkbox', `Select ${prompt}`)).toBeVisible();
    const task = (await taskDetails()).find((t) => t.title === prompt);
    expect(task).toMatchObject({ status: 'upcoming', model: 'haiku', effort: 'low', target: folder });
    expect(task!.next_run * 1000).toBeGreaterThan(Date.now() + 3600 * 1000);
  });
});
