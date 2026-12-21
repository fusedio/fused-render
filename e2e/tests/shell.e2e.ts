// The shell around every page: the left nav, the tab strip, the status bar's
// terminal drawer and the right rail. All of it is the top-level `screen`;
// each page renders in an iframe titled after its tab.
//
// Tab names are matched with a RegExp: a tab's accessible name gains its close
// button's label ("Templates Close Templates") while the tab is hovered.
import { describe, expect } from 'e2e';
import { test } from './shell-helpers.ts';

describe('Tabs', () => {
  test('Open tasks in the left bar\'s New task menu opens Tasks in a new tab beside Home', async ({
    app,
    browser,
    screen,
  }) => {
    const tabs = screen.getByRole('tablist', 'Pages');
    await app.open('/home');
    await tabs.getByRole('tab', 'Home').waitFor();

    // The left bar has no Tasks icon (D1624): its + ("New task") menu holds
    // the Tasks page's row. Plain locators: the menu also lists the tasks.
    await browser.locator('[data-rail-door="new-tab"]').click();
    await browser.locator('.ws-newmenu [role="menuitem"]:has-text("Open tasks")').click();

    await expect(tabs.getByRole('tab')).toHaveCount(2);
    await expect(tabs.getByRole('tab', /^Tasks/)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.getByRole('tab', 'Home')).toHaveAttribute('aria-selected', 'false');
    await expect(browser.frameLocator('iframe[title="Tasks"]').getByRole('searchbox', 'Search tasks')).toBeVisible();
  });

  test('Search tabs switches to the tab picked from it', async ({ app, browser, screen }) => {
    const tabs = screen.getByRole('tablist', 'Pages');
    // Search tabs shows once the tabs are down to their floor (D1680): six
    // tabs in a narrow window. Home, Templates, Apps, Bots, AI Models, Tasks:
    // Tasks is selected.
    await browser.setViewport({ width: 480, height: 800 });
    await app.open('/tasks?_tabs=%2Fhome,%2Ftemplates,%2Fapps,%2Fbots,%2Fai-models,.');
    await tabs.getByRole('tab', /^Tasks/).waitFor();

    // Plain locators, as in tabs-overflow.e2e.ts: the tabs' names at their
    // floor depend on the window's width.
    await screen.getByRole('button', 'Search tabs').click();
    const field = screen.getByRole('dialog', 'Search tabs').getByRole('combobox', 'Search tabs');
    await field.fill('Templ');
    await field.press('Enter');

    await expect(screen.getByRole('dialog', 'Search tabs')).toBeHidden();
    await expect(tabs.getByRole('tab', /^Templates/)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.getByRole('tab')).toHaveCount(6);
    await expect(browser.frameLocator('iframe[title="Templates"]').getByRole('heading', 'Templates')).toBeVisible();
  });

  test('closing the selected tab selects its right-hand neighbour', async ({ app, agent, screen, closedTabs }) => {
    const tabs = screen.getByRole('tablist', 'Pages');
    void closedTabs;
    // Home, Tasks, Templates: Tasks, the second shown, is selected.
    await app.open('/tasks?_tabs=%2Fhome,.,%2Ftemplates');
    await tabs.getByRole('tab', /^Templates/).waitFor();

    await agent.act('close the Tasks tab with its close button');

    await expect(tabs.getByRole('tab', /^Tasks/)).toHaveCount(0);
    await expect(tabs.getByRole('tab')).toHaveCount(2);
    await expect(tabs.getByRole('tab', /^Templates/)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.getByRole('tab', 'Home')).toHaveAttribute('aria-selected', 'false');
  });

  test('App in the New tab menu opens the Apps page', async ({ app, browser }) => {
    await app.open('/home');
    await browser.frameLocator('iframe[title="Home"]').getByRole('textbox', 'What do you want to build?').waitFor();

    await browser.locator('.ws-strip-new').click();
    // "+ App" heads the menu's Local apps list (its submenu), not the menu itself.
    await browser.locator('.ws-newmenu [role="menuitem"]:has-text("Local apps")').hover();
    const appItem = browser.locator('.ws-newmenu-nest .ws-newmenu-add:has-text("App")');
    await expect(appItem).toHaveText(/^\+\s*App$/);
    await appItem.click();

    const apps = browser.frameLocator('iframe[title="Apps"]');
    await expect(apps.getByRole('heading', 'Local apps')).toBeVisible();
    const dialog = apps.getByRole('dialog', 'New app');
    const prompt = dialog.getByRole('textbox', 'What do you want to build?');
    await expect(dialog).toBeHidden();
    await apps.getByRole('button', 'New app').click();
    await expect(dialog).toBeVisible();
    await expect(prompt).toBeVisible();
    await expect(apps.getByRole('button', 'Build it')).toBeDisabled();
    const name = dialog.getByRole('textbox', 'App name (optional)');
    await name.fill('Reading Log');
    await expect(dialog.getByRole('button', 'Build it')).toBeDisabled();
    await prompt.fill('Track reading time');
    await dialog.getByRole('button', 'Close').click();
    await expect(dialog).toBeHidden();
    await apps.getByRole('button', 'New app').click();
    await expect(name).toHaveValue('Reading Log');
    await expect(prompt).toHaveValue('Track reading time');
    await browser.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(apps.getByRole('button', 'New app')).toBeVisible();
  });

  // Plain locators (D1636): the menu's first row is a Search field; what is
  // typed or pasted there opens the window's search on that text.
  test('text entered in the New tab menu\'s Search field opens the search on it', async ({ app, browser }) => {
    await app.open('/home');
    await browser.frameLocator('iframe[title="Home"]').getByRole('textbox', 'What do you want to build?').waitFor();

    await browser.locator('.ws-strip-new').click();
    const field = browser.locator('.ws-newmenu input[placeholder="Search"]');
    await field.waitFor();
    await field.fill('notes');

    await expect(browser.locator('input.lv-q')).toHaveValue('notes');
    await expect(browser.locator('.ws-newmenu')).toHaveCount(0);
  });

  // Plain locators: the search's task rows are matched on the title
  // (launcher.task_results).
  test('the search finds a task by its title as a Task row', async ({ app, browser, tasks }) => {
    await tasks.schedule('Quarterly zebra census');
    await app.open('/home');
    await browser.frameLocator('iframe[title="Home"]').getByRole('textbox', 'What do you want to build?').waitFor();

    await browser.locator('.ws-strip-new').click();
    const field = browser.locator('.ws-newmenu input[placeholder="Search"]');
    await field.waitFor();
    await field.fill('zebra');

    // The Cmd+K palette ranks one mixed list (no group heads); a row's type is its meta column.
    // A Locator has no `.locator()` (e2e): the meta column is a `has` filter.
    const hit = browser.locator('.lv-row').filter({ hasText: 'Quarterly zebra census' });
    await expect(hit).toBeVisible();
    await expect(hit.filter({ has: browser.locator('.lv-meta').filter({ hasText: 'Task' }) })).toBeVisible();
  });

  // Plain locators throughout: no agent.act (real-HOME data).
  test('the search has no shell row, and the Pages filter opens Preferences', async ({ app, browser }) => {
    await app.open('/home');
    await browser.frameLocator('iframe[title="Home"]').getByRole('textbox', 'What do you want to build?').waitFor();

    await browser.locator('.ws-strip-new').click();
    const field = browser.locator('.ws-newmenu input[placeholder="Search"]');
    await field.waitFor();
    await field.fill('fused');
    await expect(browser.locator('input.lv-q')).toHaveValue('fused');
    // Results have arrived once the Home page row (keyword "fused") is there; only then is the absence meaningful.
    await expect(browser.locator('.lv-row').filter({ hasText: 'Home' }).first()).toBeVisible();
    await expect(browser.locator('.lv-row').filter({ hasText: 'Open the shell' })).toHaveCount(0);

    await browser.locator('input.lv-q').fill('');
    await browser.locator('input.lv-q').fill(':pages ');
    await expect(browser.locator('.lv-token')).toHaveText('Pages');
    await browser.locator('input.lv-q').fill('preferences');
    const hit = browser.locator('.lv-row').filter({ hasText: 'Preferences' });
    await expect(hit).toBeVisible();
    await hit.click();

    await expect(browser.locator('iframe[title="Preferences"]')).toBeVisible();
  });
});

describe('Terminal drawer', () => {
  // A shell tab is the one with an "Ask Claude about <shell>" button. The
  // shell's name (zsh, bash) differs by machine, so it is never matched; the
  // `terminals` fixture hides the drawer's machine-wide "Claude" tabs.
  const ASK = /^Ask Claude about /;

  test('the Terminal button opens the drawer with one shell', async ({ app, agent, screen, terminals }) => {
    const drawer = screen.getByRole('tablist', 'Terminals');
    void terminals;
    await app.open('/home');
    await screen.getByRole('button', 'Terminal').waitFor();

    await agent.act('open the terminal drawer from the Terminal button in the status bar');

    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('button', ASK)).toHaveCount(1);
    await expect(screen.getByRole('textbox', 'Terminal input')).toBeVisible();
  });

  test('New terminal adds a second shell tab', async ({ app, agent, screen, terminals }) => {
    const drawer = screen.getByRole('tablist', 'Terminals');
    const shells = drawer.getByRole('tab').filter({ has: screen.getByRole('button', ASK) });
    void terminals;
    await app.open('/home');
    await screen.getByRole('button', 'Terminal').click();
    await drawer.getByRole('button', ASK).waitFor();

    await agent.act('open a new terminal with the New terminal button');

    await expect(shells).toHaveCount(2);
    await expect(shells.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(shells.nth(0)).toHaveAttribute('aria-selected', 'false');
  });

  test('closing the second shell tab leaves the first', async ({ app, screen, terminals }) => {
    const drawer = screen.getByRole('tablist', 'Terminals');
    const shells = drawer.getByRole('tab').filter({ has: screen.getByRole('button', ASK) });
    void terminals;
    await app.open('/home');
    await screen.getByRole('button', 'Terminal').click();
    await drawer.getByRole('button', ASK).waitFor();
    await drawer.getByRole('button', 'New terminal').click();
    await shells.nth(1).waitFor();

    // A plain click, not agent.act: both close buttons are named after the
    // machine's shell ("Close zsh"), so a recording would not replay elsewhere.
    await shells.nth(1).getByRole('button', /^Close /).click();

    await expect(shells).toHaveCount(1);
    await expect(shells.nth(0)).toHaveAttribute('aria-selected', 'true');
  });
});

describe('New task for this tab', () => {
  // The tab bar's New task is the panel's new chat on the shown tab's folder
  // (D1624, D1626); the task rail on the left has no New task button of its own.
  // Shown on the workspace folder's own page: Home, Tasks and Bots draw no
  // "New task" (D1711).
  test('New task opens the side panel composer on the workspace folder', async ({ app, screen }) => {
    const panel = screen.getByRole('complementary', 'Side panel');
    const newTask = screen.getByRole('button', 'New task for this tab');
    const config = await fetch(new URL('/api/config', app.baseUrl));
    const { fused_dir: workspace } = (await config.json()) as { fused_dir: string };
    await app.open(`/explorer/view${workspace}`);
    await newTask.waitFor();

    // A plain click, not agent.act: it puts the folder in the URL
    // (`_right=chat:<dir>:`), which differs every run (e2e/CLAUDE.md).
    await newTask.click();

    await expect(panel).toBeVisible();
    await expect(panel.getByRole('combobox', 'Ask Claude about this folder…')).toBeVisible();
    // The run's workspace is `<tmp>/ws` (e2e.config.ts). Its tag is a plain
    // label here, not a link: the chat is on the shown tab's own place.
    await expect(panel.getByRole('group', 'Where this chat lives')).toHaveText('ws');
  });
});
