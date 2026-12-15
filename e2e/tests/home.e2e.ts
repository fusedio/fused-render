// The Home page (/home): its Tasks card and the Customize mode that edits the
// widget grid. Home renders inside the shell's tab iframe titled "Home".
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
});
