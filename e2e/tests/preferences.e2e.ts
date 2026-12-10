// The Preferences page (/preferences), opened as a tab: the page renders in
// the iframe titled "Preferences". Switch names carry their info button's
// label ("Reader About Reader") and group buttons their setting count
// ("Chats & tasks 9"), so both are matched by their start.
import { describe, expect } from 'e2e';
import { test } from './shell-helpers.ts';

const PREFS_FRAME = 'iframe[title="Preferences"]';

describe('Preferences', () => {
  // The Appearance choice lives in the browser's localStorage (theme.ts), so
  // the reload keeps it while the next test's fresh context starts on Dark.
  test('choosing Light appearance is kept after a reload', async ({ app, agent, browser }) => {
    const page = browser.frameLocator(PREFS_FRAME);
    const appearance = page.getByRole('group', 'Appearance');
    await app.open('/preferences');
    await appearance.getByRole('button', 'Dark').waitFor();

    await agent.act('choose the Light appearance');
    await appearance.getByRole('button', 'Light', { pressed: true }).waitFor();
    await browser.reload();

    await expect(appearance.getByRole('button', 'Light')).toHaveAttribute('aria-pressed', 'true');
    await expect(appearance.getByRole('button', 'Dark')).toHaveAttribute('aria-pressed', 'false');
  });

  test('searching settings narrows the page to the matches', async ({ app, agent, browser }) => {
    const page = browser.frameLocator(PREFS_FRAME);
    const groups = page.getByRole('navigation', 'Preference groups');
    await app.open('/preferences');
    await page.getByRole('switch', /^Process monitor/).waitFor();

    await agent.act('search the settings for {query}', { params: { query: 'reader' } });

    await expect(page.getByRole('heading', '1 setting matches “reader”')).toBeVisible();
    await expect(page.getByRole('switch', /^Reader/)).toBeVisible();
    await expect(page.getByRole('switch', /^Process monitor/)).toBeHidden();
    await expect(page.getByRole('region', 'Appearance')).toBeHidden();
    await expect(groups.getByRole('button', /^General/)).toHaveText(/1$/);
    await expect(groups.getByRole('button', /^Integrations/)).toHaveText(/0$/);
  });

  test('picking a preference group shows that group', async ({ app, agent, browser }) => {
    const page = browser.frameLocator(PREFS_FRAME);
    const main = page.getByRole('main');
    await app.open('/preferences');
    await main.getByRole('heading', 'General', { level: 2 }).waitFor();

    // Chats & tasks: its controls are the same on every machine. Coding
    // agents, Integrations, File index and Debugging show this machine's
    // installs, sign-ins, indexed home folder and log paths.
    await agent.act('open the Chats & tasks preference group');

    await expect(main.getByRole('heading', 'Chats & tasks', { level: 2 })).toBeVisible();
    await expect(main.getByRole('region', 'Running')).toBeVisible();
    await expect(main.getByRole('heading', 'General', { level: 2 })).toBeHidden();
  });

  test('turning Reader on is kept after a reload', async ({ app, agent, browser, prefs }) => {
    const page = browser.frameLocator(PREFS_FRAME);
    const reader = page.getByRole('switch', /^Reader/);
    const monitor = page.getByRole('switch', /^Process monitor/);
    await app.open('/preferences');
    await page.getByRole('switch', /^Reader/, { checked: false }).waitFor();

    // Reader, the second switch under Tools; Process monitor must not move.
    await agent.act('turn on the Reader switch under Tools');
    await page.getByRole('switch', /^Reader/, { checked: true }).waitFor();
    await browser.reload();

    await expect(reader).toBeChecked();
    await expect(monitor).not.toBeChecked();
    expect(await prefs.read()).toEqual({ reader: true, monitor: false });
  });
});
