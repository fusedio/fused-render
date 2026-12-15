// The Tasks page's other views and list behaviours: scrolling, bulk actions,
// Calendar, Detailed, and the grouped lists. See tasks.e2e.ts for the frame
// layout (`page` is the Tasks iframe, `screen` the shell around it).
import { describe, expect } from 'e2e';
import { daysFromNow, test } from './fixtures.ts';

const TASKS_FRAME = 'iframe[title="Tasks"]';

/** `Scheduled 01` … `Scheduled <count>`, created in order. */
async function scheduleMany(schedule: (title: string) => Promise<void>, count: number): Promise<void> {
  for (let i = 1; i <= count; i++) await schedule(`Scheduled ${String(i).padStart(2, '0')}`);
}

describe('Long task list', () => {
  test('scrolling to the bottom keeps the toolbar in view', async ({ app, browser, tasks }) => {
    const page = browser.frameLocator(TASKS_FRAME);
    const first = page.getByRole('checkbox', 'Select Scheduled 01');
    const last = page.getByRole('checkbox', 'Select Scheduled 30');
    await scheduleMany((t) => tasks.schedule(t), 30);
    await app.open('/tasks?view=list');
    await first.waitFor();
    await expect(last).not.toBeInViewport();

    // A locator scroll, not agent.act: e2e records no scroll-only goal, so
    // an agent step here would call the model on every run.
    await first.scrollTo('bottom');

    await expect(last).toBeInViewport();
    await expect(page.getByRole('searchbox', 'Search tasks')).toBeInViewport();
    await expect(page.getByRole('heading', 'Tasks')).toBeInViewport();
  });

  test('selecting a whole board column archives every task in it', async ({ app, agent, browser, tasks }) => {
    const page = browser.frameLocator(TASKS_FRAME);
    const rows = page.getByRole('checkbox', /^Select Scheduled \d+$/);
    await scheduleMany((t) => tasks.schedule(t), 5);
    await app.open('/tasks?view=board');
    await page.getByRole('checkbox', 'Select all in Upcoming').waitFor();

    await agent.act('select every task in the Upcoming column and archive them all');

    await expect(rows).toHaveCount(0);
    expect(await tasks.list()).toEqual([]);
  });
});

describe('Calendar view', () => {
  test('adding the Calendar view shows a task at its scheduled time', async ({ app, agent, browser, tasks }) => {
    const page = browser.frameLocator(TASKS_FRAME);
    // Tomorrow at 15:00 UTC: inside the default 4-day range, and the browser
    // runs in UTC (e2e.config.ts), so the slot label is always 3:00 PM.
    await tasks.schedule('Tomorrow review', { due: daysFromNow(1, 15) });
    await app.open('/tasks?view=list');
    await page.getByRole('checkbox', 'Select Tomorrow review').waitFor();

    await agent.act('add a Calendar view to the tasks page');
    // A plain click, not part of the goal: the calendar shows the current
    // month and weekdays, so a recording that ends on it goes stale.
    const calendarTab = page.getByRole('radiogroup', 'View').getByRole('button', /^Calendar/);
    await calendarTab.click();

    await expect(calendarTab).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByRole('button', 'Tomorrow review — 3:00 PM')).toBeVisible();
  });
});

describe('Detailed view', () => {
  test('a long group shows the rest of its tasks on demand', async ({ app, agent, browser, tasks }) => {
    const page = browser.frameLocator(TASKS_FRAME);
    const rows = page.getByRole('checkbox', /^Select Scheduled \d+$/);
    const showMore = page.getByRole('button', /^Show \d+ more$/);
    await scheduleMany((t) => tasks.schedule(t), 30);
    await app.open('/tasks?view=detailed');
    await showMore.waitFor();

    await agent.act('show all of the upcoming tasks');

    await expect(rows).toHaveCount(30);
    await expect(showMore).toBeHidden();
  });
});

describe('Grouped by project', () => {
  // With more than one folder every group starts collapsed.
  test('expanding a folder group shows only its tasks', async ({ app, agent, browser, tasks }) => {
    const page = browser.frameLocator(TASKS_FRAME);
    const report = page.getByRole('checkbox', 'Select Monthly report');
    const invoice = page.getByRole('checkbox', 'Select Invoice run');
    await tasks.schedule('Monthly report', { folder: 'reports' });
    await tasks.schedule('Invoice run', { folder: 'billing' });
    await app.open('/tasks?view=project');
    await page.getByRole('checkbox', 'Select all in reports').waitFor();

    await agent.act('expand the {folder} group', { params: { folder: 'reports' } });

    await expect(report).toBeVisible();
    await expect(invoice).toBeHidden();
  });
});
