// The tab menu's Duplicate (D1670): a copy of the tab, on the address it
// stands on, added unpinned at the strip's right end and shown. Pages that are
// one tab by rule (Home, Tasks, Bots, a canvas, the settings pages) grey it.
// A copy is a tab of its own: Back / Forward inside it stay in it.
//
// The tab strip and its menu are the top-level `screen`; each page renders in
// an iframe titled after its tab, so a folder and its copy are two frames with
// the same title, told apart by their order (the copy's frame is added last).
// Tab names are matched with a RegExp: a hovered tab's name gains its close
// button's label.
import { describe, expect } from 'e2e';
import { PROJECT, explorerPath, tabFrame, test } from './explorer-helpers.ts';

/** The copy's frame: the second titled after the folder (it is added last). */
const COPY_FRAME = `${tabFrame(PROJECT)} >> nth=1`;

describe('Duplicate tab', () => {
  const folders = {
    'notes/journal.md': '# Journal\n',
    'readme.txt': 'hello\n',
  };

  // Plain locators, not agent.act: the step ends on two tabs of one name, and
  // the address holds the folder's per-run path inside `_tabs`, so a
  // recording has nothing to replay against (e2e/CLAUDE.md).
  test('Duplicate adds a copy of the tab at the end of the strip and shows it', async ({ app, browser, screen, seedFolder }) => {
    const root = seedFolder(folders);
    const tabs = screen.getByRole('tablist', 'Pages');
    // Home, project, Templates: the folder, not the last tab, is selected.
    await app.open(`${explorerPath(root)}?_tabs=%2Fhome,.,%2Ftemplates`);
    await browser.frameLocator(tabFrame(PROJECT)).getByRole('cell', 'readme.txt').waitFor();
    await tabs.getByRole('tab', new RegExp(`^${PROJECT}`)).secondaryTap();

    await screen.getByRole('menu').getByRole('menuitem', 'Duplicate').tap();

    const all = tabs.getByRole('tab');
    await expect(all).toHaveCount(4);
    await expect(all.nth(1)).toHaveAccessibleName(new RegExp(`^${PROJECT}`));
    await expect(all.nth(1)).toHaveAttribute('aria-selected', 'false');
    await expect(all.nth(2)).toHaveAccessibleName(/^Templates/);
    await expect(all.nth(3)).toHaveAccessibleName(new RegExp(`^${PROJECT}`));
    await expect(all.nth(3)).toHaveAttribute('aria-selected', 'true');
    // Never pinned: no tab but Home is (the strip marks pinned tabs only by class).
    await expect(browser.locator('.ws-tab.is-pinned:not(.is-home)')).toHaveCount(0);
    await expect(browser.frameLocator(COPY_FRAME).getByRole('cell', 'notes')).toBeVisible();
    await expect(browser.frameLocator(COPY_FRAME).getByRole('cell', 'readme.txt')).toBeVisible();
  });

  test('Duplicate is greyed in the menu of a page that is one tab only', async ({ app, agent, screen }) => {
    const tabs = screen.getByRole('tablist', 'Pages');
    await app.open('/tasks?_tabs=%2Fhome,.');
    await tabs.getByRole('tab', /^Tasks/).waitFor();

    await agent.act('right-click the Tasks tab to open its menu');

    const duplicate = screen.getByRole('menu').getByRole('menuitem', 'Duplicate');
    await expect(duplicate).toHaveAttribute('aria-disabled', 'true');
    await expect(duplicate).toHaveAttribute('title', 'This page opens in one tab only');
    await expect(screen.getByRole('menu').getByRole('menuitem', 'Close')).toBeVisible();
    await expect(tabs.getByRole('tab')).toHaveCount(2);
  });

  test('Back inside a copy returns the copy to the page it was duplicated on', async ({ app, browser, screen, seedFolder }) => {
    const root = seedFolder(folders);
    const tabs = screen.getByRole('tablist', 'Pages');
    const all = tabs.getByRole('tab');
    await app.open(explorerPath(root));
    await browser.frameLocator(tabFrame(PROJECT)).getByRole('cell', 'readme.txt').waitFor();
    await tabs.getByRole('tab', new RegExp(`^${PROJECT}`)).secondaryTap();
    await screen.getByRole('menu').getByRole('menuitem', 'Duplicate').tap();
    await all.nth(2).waitFor();
    // Into a subfolder in the copy: the copy's tab follows it, the source stays.
    await browser.frameLocator(COPY_FRAME).getByRole('cell', 'notes').tap();
    await tabs.getByRole('tab', /^notes/).waitFor();

    // Plain locators: Back is the browser's own.
    await app.back();

    await expect(all).toHaveCount(3);
    await expect(tabs.getByRole('tab', /^notes/)).toHaveCount(0);
    await expect(all.nth(1)).toHaveAccessibleName(new RegExp(`^${PROJECT}`));
    await expect(all.nth(1)).toHaveAttribute('aria-selected', 'false');
    await expect(all.nth(2)).toHaveAccessibleName(new RegExp(`^${PROJECT}`));
    await expect(all.nth(2)).toHaveAttribute('aria-selected', 'true');
    await expect(browser.frameLocator(COPY_FRAME).getByRole('cell', 'notes')).toBeVisible();
    await expect(browser.frameLocator(COPY_FRAME).getByRole('cell', 'readme.txt')).toBeVisible();
  });

  test('Forward inside a copy takes the copy back into the subfolder', async ({ app, browser, screen, seedFolder }) => {
    const root = seedFolder(folders);
    const tabs = screen.getByRole('tablist', 'Pages');
    const all = tabs.getByRole('tab');
    await app.open(explorerPath(root));
    await browser.frameLocator(tabFrame(PROJECT)).getByRole('cell', 'readme.txt').waitFor();
    await tabs.getByRole('tab', new RegExp(`^${PROJECT}`)).secondaryTap();
    await screen.getByRole('menu').getByRole('menuitem', 'Duplicate').tap();
    await all.nth(2).waitFor();
    await browser.frameLocator(COPY_FRAME).getByRole('cell', 'notes').tap();
    await tabs.getByRole('tab', /^notes/).waitFor();
    await app.back();
    await tabs.getByRole('tab', /^notes/).waitFor({ state: 'detached' });

    // Plain locators: Forward is the browser's own.
    await browser.forward();

    await expect(all).toHaveCount(3);
    await expect(all.nth(1)).toHaveAccessibleName(new RegExp(`^${PROJECT}`));
    await expect(all.nth(1)).toHaveAttribute('aria-selected', 'false');
    await expect(all.nth(2)).toHaveAccessibleName(/^notes/);
    await expect(all.nth(2)).toHaveAttribute('aria-selected', 'true');
    // The source still stands on the folder itself: tab 1 of the address.
    await expect(browser).toHaveURL(new RegExp(`_tabs=%2Fhome,${encodeURIComponent(explorerPath(root))},\\.`));
    await expect(browser.frameLocator(tabFrame('notes')).getByRole('cell', 'journal.md')).toBeVisible();
  });
});

// The side panel's chat names its folder in a place chip; with two copies of
// that folder's tab, the tab on screen stays when it is one of them (the chip
// a plain label), else the right-most copy is shown (D1671). The chat is the
// tab bar's Ask AI composer on the folder: nothing is sent. Plain locators:
// the chip's name and the address hold the folder's per-run path
// (e2e/CLAUDE.md).
describe('Place chip with two copies of its folder', () => {
  const folders = { 'readme.txt': 'hello\n' };

  test('on a copy the chip is a plain label and its click moves no tab', async ({ app, browser, screen, seedFolder }) => {
    const root = seedFolder(folders);
    const tabs = screen.getByRole('tablist', 'Pages');
    const all = tabs.getByRole('tab');
    const panel = screen.getByRole('complementary', 'Side panel');
    const chip = panel.getByRole('group', 'Where this chat lives');
    await app.open(`${explorerPath(root)}?_tabs=%2Fhome,.,%2Ftemplates`);
    await browser.frameLocator(tabFrame(PROJECT)).getByRole('cell', 'readme.txt').waitFor();
    await screen.getByRole('button', 'Ask AI').click();
    await panel.getByRole('combobox', 'Ask Claude about this folder…').waitFor();
    await tabs.getByRole('tab', new RegExp(`^${PROJECT}`)).secondaryTap();
    await screen.getByRole('menu').getByRole('menuitem', 'Duplicate').tap();
    await all.nth(3).waitFor();
    // Back on the source: a copy, but not the right-most one.
    await all.nth(1).tap();
    await tabs.getByRole('tab', { name: new RegExp(`^${PROJECT}`), selected: true }).waitFor();

    await chip.getByText(PROJECT, { exact: true }).tap();

    await expect(chip.getByRole('link')).toHaveCount(0);
    await expect(all).toHaveCount(4);
    await expect(all.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(all.nth(3)).toHaveAttribute('aria-selected', 'false');
  });

  test('from another tab the chip shows the right-most copy', async ({ app, browser, screen, seedFolder }) => {
    const root = seedFolder(folders);
    const tabs = screen.getByRole('tablist', 'Pages');
    const all = tabs.getByRole('tab');
    const panel = screen.getByRole('complementary', 'Side panel');
    const chip = panel.getByRole('group', 'Where this chat lives');
    await app.open(`${explorerPath(root)}?_tabs=%2Fhome,.,%2Ftemplates`);
    await browser.frameLocator(tabFrame(PROJECT)).getByRole('cell', 'readme.txt').waitFor();
    await screen.getByRole('button', 'Ask AI').click();
    // An empty chat follows the tab on screen to its folder; one holding a
    // draft stays on its own (D1663). Never sent.
    await panel.getByRole('combobox', 'Ask Claude about this folder…').fill('draft');
    await tabs.getByRole('tab', new RegExp(`^${PROJECT}`)).secondaryTap();
    await screen.getByRole('menu').getByRole('menuitem', 'Duplicate').tap();
    await all.nth(3).waitFor();
    await tabs.getByRole('tab', /^Templates/).tap();
    await chip.getByRole('link').waitFor();

    await chip.getByRole('link').tap();

    await expect(all).toHaveCount(4);
    await expect(all.nth(1)).toHaveAttribute('aria-selected', 'false');
    await expect(all.nth(2)).toHaveAttribute('aria-selected', 'false');
    await expect(all.nth(3)).toHaveAccessibleName(new RegExp(`^${PROJECT}`));
    await expect(all.nth(3)).toHaveAttribute('aria-selected', 'true');
  });
});
