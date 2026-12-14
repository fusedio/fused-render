// The shell around every page: the left nav, the tab strip, the status bar's
// terminal drawer and the right rail. All of it is the top-level `screen`;
// each page renders in an iframe titled after its tab.
//
// Tab names are matched with a RegExp: a tab's accessible name gains its close
// button's label ("Templates Close Templates") while the tab is hovered.
import { describe, expect } from 'e2e';
import { test } from './shell-helpers.ts';

describe('Tabs', () => {
  test('a left-nav link opens its page in a new tab beside Home', async ({ app, agent, browser, screen }) => {
    const tabs = screen.getByRole('tablist', 'Pages');
    await app.open('/home');
    await tabs.getByRole('tab', 'Home').waitFor();

    // Tasks: Bots lands on a URL holding the Super Bot's id, and Preferences
    // opens a menu (and then a modal), not a tab.
    await agent.act('open Tasks from the left navigation sidebar');

    await expect(tabs.getByRole('tab')).toHaveCount(2);
    await expect(tabs.getByRole('tab', /^Tasks/)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.getByRole('tab', 'Home')).toHaveAttribute('aria-selected', 'false');
    await expect(browser.frameLocator('iframe[title="Tasks"]').getByRole('heading', 'Tasks')).toBeVisible();
  });

  test('Search tabs switches to the tab picked from it', async ({ app, agent, browser, screen }) => {
    const tabs = screen.getByRole('tablist', 'Pages');
    // Home, Templates, Tasks: Tasks is selected.
    await app.open('/tasks?_tabs=%2Fhome,%2Ftemplates,.');
    await tabs.getByRole('tab', /^Tasks/).waitFor();

    await agent.act('open Search tabs, type {query} and pick the Templates tab from the list', {
      params: { query: 'Templ' },
    });

    await expect(screen.getByRole('dialog', 'Search tabs')).toBeHidden();
    await expect(tabs.getByRole('tab', /^Templates/)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.getByRole('tab', /^Tasks/)).toHaveAttribute('aria-selected', 'false');
    await expect(tabs.getByRole('tab')).toHaveCount(3);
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

  test('New app in the New tab menu opens the New app dialog', async ({ app, agent, browser, screen }) => {
    const dialog = screen.getByRole('dialog', 'New app');
    // The dialog's idea chips are a Math.random shuffle (starterPrompts.tsx),
    // and the recording checks the chips on its end screen: seed the shuffle
    // so it replays. A seeded generator, not a constant, so nothing that
    // draws several ids in a row gets the same one twice.
    await browser.addInitScript((seed: number) => {
      let state = seed;
      Math.random = () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }, 2026);
    await app.open('/home');
    // The Home page, not just the strip: a recording made while the shell
    // was still loading needed extra taps to keep the menu open.
    await browser.frameLocator('iframe[title="Home"]').getByRole('textbox', 'What do you want to build?').waitFor();

    await agent.act('open the New tab menu and choose New app');

    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('textbox', 'What do you want to build?')).toBeVisible();
    await expect(dialog.getByRole('button', 'Build it')).toBeDisabled();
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

  // Plain locators: Cmd+K does not search tasks (the server's palette view
  // skips them), so a task's title finds nothing there.
  test('the search does not list a task by its title', async ({ app, browser, tasks }) => {
    await tasks.schedule('Quarterly zebra census');
    await app.open('/home');
    await browser.frameLocator('iframe[title="Home"]').getByRole('textbox', 'What do you want to build?').waitFor();

    await browser.locator('.ws-strip-new').click();
    const field = browser.locator('.ws-newmenu input[placeholder="Search"]');
    await field.waitFor();
    await field.fill('zebra');

    // The palette answers with its no-matches line; nothing is labelled "Task".
    await expect(browser.locator('.lv-empty').filter({ hasText: 'No matches for' })).toBeVisible();
    await expect(browser.locator('.lv-row').filter({ hasText: 'Quarterly zebra census' })).toHaveCount(0);
    await expect(browser.locator('.lv-row .lv-meta').filter({ hasText: 'Task' })).toHaveCount(0);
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

describe('Right rail', () => {
  test('New task opens the side panel composer on the workspace folder', async ({ app, screen }) => {
    const panel = screen.getByRole('complementary', 'Side panel');
    const newTask = screen.getByRole('complementary', 'Claude').getByRole('button', 'New task');
    await app.open('/home');
    await newTask.waitFor();

    // A plain click, not agent.act: it puts the folder in the URL
    // (`_right=chat:<dir>:`), which differs every run (e2e/CLAUDE.md).
    await newTask.click();

    await expect(panel).toBeVisible();
    await expect(panel.getByRole('combobox', 'Ask Claude about this folder…')).toBeVisible();
    // The run's workspace is `<tmp>/ws` (e2e.config.ts).
    await expect(panel.getByRole('group', 'Where this chat lives').getByRole('link')).toHaveText('ws');
  });
});
