// The Home page (/home): its Tasks card, the Customize mode that edits the
// widget grid, and the Community widget's icon grid. Home renders inside the
// shell's tab iframe titled "Home".
import { describe, expect } from 'e2e';
import { HOME_FRAME, TASKS_FRAME, test } from './home-helpers.ts';

describe('Home page', () => {
  test('the Tasks card lists the scheduled tasks', async ({ app, browser, tasks }) => {
    const home = browser.frameLocator(HOME_FRAME);
    await tasks.schedule('Beta digest');
    await tasks.schedule('Gamma cleanup');

    await app.open('/home');

    await expect(home.getByRole('link', 'Beta digest')).toBeVisible();
    await expect(home.getByRole('link', 'Gamma cleanup')).toBeVisible();
  });

  test('See all on the Tasks card opens the Tasks page', async ({ app, agent, browser, screen, tasks }) => {
    const home = browser.frameLocator(HOME_FRAME);
    const page = browser.frameLocator(TASKS_FRAME);
    await tasks.schedule('Quarterly digest');
    await app.open('/home');
    await home.getByRole('link', 'Quarterly digest').waitFor();

    await agent.act('open See all on the Tasks card of the Home page');

    await expect(screen.getByRole('tab', 'Tasks')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('checkbox', 'Select Quarterly digest')).toBeVisible();
  });

  test('a card removed in Customize stays removed after a reload', async ({ app, agent, browser, homeLayout }) => {
    const home = browser.frameLocator(HOME_FRAME);
    const customize = home.getByRole('button', 'Customize');
    await app.open('/home');
    await home.getByRole('heading', 'Bots').waitFor();

    await agent.act('customize the Home page: remove the Bots widget, then press Done');
    await customize.waitFor();
    await app.open('/home');
    await customize.waitFor();

    await expect(home.getByRole('heading', 'Bots')).toBeHidden();
    await expect(home.getByRole('heading', 'Tasks')).toBeVisible();
    await expect(home.getByRole('heading', 'Fused Apps')).toBeVisible();
    const saved = await homeLayout.read();
    expect(saved?.widgets.map((w) => w.source)).toEqual(['search', 'build', 'apps', 'tasks']);
  });

  // #2521: the icon grid counted rows one way and drew them another, so with
  // an app count that is not a multiple of its columns the fit never settled
  // and Home crashed (React #185, maximum update depth). At 1150px a 2x2
  // Community widget draws 5 columns and two rows: 4 or 5 columns with room
  // for 2 rows but not 3 loops pre-fix. The column count is the fragile part
  // (at 6 all 11 apps fit and nothing loops), so it is pinned before the
  // "+N more" link. N is not pinned: it follows the tile height, which follows
  // the font. No interaction: loading Home is the trigger.
  test('Home settles the Community widget when its apps do not fill the last row', async ({
    app,
    browser,
    communityHome,
  }) => {
    const home = browser.frameLocator(HOME_FRAME);
    await communityHome(11);
    await browser.setViewport({ width: 1150, height: 900 });

    await app.open('/home');

    await expect
      .poll(
        () =>
          browser.evaluate((frame: string) => {
            const grid = document.querySelector<HTMLIFrameElement>(frame)?.contentDocument?.querySelector('.hw-icons');
            return grid ? `${getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length} columns` : 'no grid';
          }, HOME_FRAME),
        { timeout: 10_000 },
      )
      .toMatch(/^[45] columns$/);
    await expect(home.getByRole('link', /^\+\d+ more$/)).toBeVisible({ timeout: 10_000 });
    await expect(home.getByRole('link', 'Acme App 1')).toBeVisible();
    await expect(home.getByRole('link', 'Acme App 11')).toHaveCount(0);
  });
});
