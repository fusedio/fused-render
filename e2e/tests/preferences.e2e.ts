// The Preferences page (/preferences), only ever the settings modal: the page
// renders in the modal's iframe titled "Preferences". Switch names carry their info button's
// label ("Reader About Reader") and group buttons their setting count
// ("Chats & tasks 9"), so both are matched by their start.
import { describe, expect } from 'e2e';
import { test } from './shell-helpers.ts';

const PREFS_FRAME = 'iframe[title="Preferences"]';

// Preferences is the settings modal over the window (#2872): its overlay takes
// every press on the left bar, so a scenario that presses the bar closes the
// modal first and opens it again from the Settings door.
const CLOSE_PREFS = '.modal-overlay.deploy-overlay .modal-close';
// The modal's own frame. A `/preferences` link can stand in a tab's frame for
// a moment before the modal takes it, and two frames of one title make a
// bare `PREFS_FRAME` locator ambiguous: the left-bar scenarios, which open
// the page once each, name the modal's.
const PREFS_MODAL_FRAME = `.modal-overlay.deploy-overlay ${PREFS_FRAME}`;
async function reopenFlags(browser: any) {
  await browser.locator('nav#sidebar [aria-label="Preferences"]').click();
  await browser.locator('.sidebar-prefs-menu [role="menuitem"]:has-text("Preferences")').click();
  const page = browser.frameLocator(PREFS_FRAME);
  await page.getByRole('navigation', 'Preference groups').getByRole('button', /^Experimental flags/).click();
}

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
    expect(await prefs.read()).toEqual({ reader: true, monitor: false, tasksLeft: false, placeEnd: false });
  });

  // Plain locators, no agent.act: nothing here needs a recording. The rail is
  // the shell's `aside.claude-rail`; it moves into the left nav live.
  test('turning Tasks on the left on moves the task rail into the left nav', async ({ app, browser, prefs }) => {
    void prefs; // puts the switch back in its finally
    const html = browser.locator('html');
    const toggle = browser.frameLocator(PREFS_MODAL_FRAME).getByRole('switch', /^Tasks on the left/);
    const rowRail = browser.locator('div.shell-main-row.ws-row > aside.claude-rail[aria-label="Claude"]');
    const navRail = browser.locator('nav#sidebar div.sidebar-rail-seat aside.claude-rail[aria-label="Claude"]');
    const door = browser.locator('button[data-rail-door="plus"]');
    const panel = browser.locator('[role="complementary"][aria-label="Side panel"]:not(.is-closed)');
    const wsLeft = browser.locator('div.ws-left');
    const x = async (l: typeof wsLeft) => (await l.boundingBox())!.x;

    await app.open('/preferences?tab=features');
    await toggle.waitFor();
    await expect(rowRail).toBeVisible();
    await expect(browser.locator('nav#sidebar aside.claude-rail')).toHaveCount(0);
    await expect(toggle).not.toBeChecked();
    const width = await browser.evaluate(() => window.innerWidth);
    await expect.poll(async () => { const b = (await rowRail.boundingBox())!; return b.x + b.width; }).toBe(width);

    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(browser).toHaveClass(html, /\btasks-left\b/);
    await expect(navRail).toBeVisible();
    await expect(browser.locator('aside.claude-rail')).toHaveCount(1);
    await expect(rowRail).toHaveCount(0);
    await expect(browser.locator('nav#sidebar button[data-rail-door="plus"]')).toBeVisible();
    await expect.poll(async () => (await navRail.boundingBox())!.x).toBe(0);

    // Popup first (D1615): the door's press holds the New task card beside the
    // rail and opens no panel; its double-click opens the panel, which keeps
    // the window's right edge.
    const card = browser.locator('.modal-popover .modal-dialog');
    await browser.locator(CLOSE_PREFS).click();
    await expect(browser.locator(PREFS_FRAME)).toHaveCount(0);
    await door.click();
    await card.waitFor();
    await expect(panel).toHaveCount(0);
    await door.click();
    await expect(card).toHaveCount(0);

    await door.dblclick();
    await panel.waitFor();
    await expect(card).toHaveCount(0);
    await expect.poll(async () => (await x(panel)) > (await x(wsLeft))).toBe(true);

    await reopenFlags(browser);
    await toggle.waitFor();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(browser).not.toHaveClass(html, /\btasks-left\b/);
    await expect(rowRail).toBeVisible();
    await expect(navRail).toHaveCount(0);
    await expect.poll(async () => { const b = (await rowRail.boundingBox())!; return b.x + b.width; }).toBe(width);
    await expect.poll(async () => (await x(panel)) > (await x(wsLeft))).toBe(true);
  });

  // Plain locators (D1619): with the switch on the left bar reads +, Bots,
  // Tasks, New task; AI Models heads the Settings menu as "AI models" (D1623) and
  // Community is a row of the + menu.
  test('with Tasks on the left on, the bar reads +, Bots, Tasks, New task and Models and Community are in the menus', async ({ app, browser, prefs }) => {
    void prefs; // puts the switch back in its finally
    const toggle = browser.frameLocator(PREFS_MODAL_FRAME).getByRole('switch', /^Tasks on the left/);
    const plus = browser.locator('nav#sidebar button[data-rail-door="new-tab"]');
    const bots = browser.locator('nav#sidebar a[aria-label^="Bots"]');
    const tasks = browser.locator('nav#sidebar a[aria-label^="Tasks"]');
    const newTask = browser.locator('nav#sidebar button[data-rail-door="plus"]');
    const y = async (l: typeof plus) => (await l.boundingBox())!.y;

    await app.open('/preferences?tab=features');
    await toggle.waitFor();
    await toggle.click();
    await plus.waitFor();
    await newTask.waitFor();
    const order = [await y(plus), await y(bots), await y(tasks), await y(newTask)];
    await browser.locator(CLOSE_PREFS).click();
    await expect(browser.locator(PREFS_FRAME)).toHaveCount(0);

    await plus.click();
    // The menu's rows (D1621): each of the four has a list behind it.
    for (const name of ['Search', 'Tasks', 'Local apps', 'Files']) {
      await expect(browser.locator(`.ws-newmenu [role="menuitem"]:has-text("${name}")`)).toBeVisible();
    }
    // Community is the Local apps list's second head row.
    await browser.locator('.ws-newmenu [role="menuitem"]:has-text("Local apps")').click();
    const community = browser.locator('.ws-newmenu-nest [role="menuitem"]:has-text("Community")');
    await community.waitFor();
    await community.click();
    await browser.locator('iframe[title="Community"]').waitFor();

    await browser.locator('nav#sidebar [aria-label="Preferences"]').click();
    const firstRow = browser.locator('.sidebar-prefs-menu > .context-menu-row:first-child [role="menuitem"]');
    await firstRow.waitFor();

    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[3] - order[0]).toBe(96); // three door steps, no hairline between
    await expect(firstRow).toHaveText('AI models');
    await expect(browser.locator('nav#sidebar a[aria-label="AI Models"]')).toHaveCount(0);
    await expect(browser.locator('nav#sidebar a[aria-label^="Community"]')).toHaveCount(0);
  });

  // Plain locators (D1621, D1622): the bar's + is a door — the pointer
  // resting on it previews the menu, a click holds it — and each of the
  // menu's rows has a list behind it whose head rows open their pages. One
  // behaviour a test; each turns the bar on for itself (`leftBarOn`).
  const PLUS = 'nav#sidebar button[data-rail-door="new-tab"]';
  const MENU = '.ws-newmenu:not(.ws-newmenu-sub)';
  const head = (browser: any, name: string, item: string) =>
    browser.locator(`.ws-newmenu-nest[aria-label="${name}"] > [role="menuitem"]:has-text("${item}")`);
  // The pointer resting on a row opens its list. Moved by its coordinates:
  // while the menu is up the page behind takes no locator's hover, and with
  // one list open the menu's other rows take no locator's click.
  async function rest(browser: any, name: string) {
    const b = (await browser.locator(`${MENU} > [role="menuitem"]:has-text("${name}")`).boundingBox())!;
    await browser.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  }
  async function leftBarOn(app: any, browser: any) {
    const toggle = browser.frameLocator(PREFS_MODAL_FRAME).getByRole('switch', /^Tasks on the left/);
    await app.open('/preferences?tab=features');
    await toggle.waitFor();
    await toggle.click();
    await browser.locator(PLUS).waitFor();
    await browser.locator(CLOSE_PREFS).click();
    await browser.locator(PREFS_FRAME).waitFor({ state: 'detached' });
  }

  test('with Tasks on the left on, the pointer resting on the + previews its menu', async ({ app, browser, prefs }) => {
    void prefs; // puts the switch back in its finally
    await leftBarOn(app, browser);

    await browser.locator(PLUS).hover();

    await expect(browser.locator(MENU)).toBeVisible();
    await expect(browser).not.toHaveClass(browser.locator(PLUS), /\bis-pinned\b/);
  });

  test('with Tasks on the left on, the + menu\'s preview goes when the pointer leaves', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    await browser.locator(PLUS).hover();
    await browser.locator(MENU).waitFor();

    await browser.mouse.move(900, 600);

    await expect(browser.locator(MENU)).toHaveCount(0);
  });

  test('with Tasks on the left on, a click on the + holds its menu while the pointer is elsewhere', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);

    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();
    await browser.mouse.move(900, 600);

    await expect(browser.locator(MENU)).toBeVisible();
    await expect(browser).toHaveClass(browser.locator(PLUS), /\bis-pinned\b/);
  });

  test('with Tasks on the left on, the + menu\'s Tasks row opens a list headed by New task', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();

    await rest(browser, 'Tasks');

    await expect(head(browser, 'Tasks', 'New task')).toBeVisible();
  });

  // D1623: the menu's "New task" is the Tasks page's own form, drawn by the
  // host over the whole window — not the rail's card beside the bar.
  test('with Tasks on the left on, New task in the + menu opens the Tasks form over the window', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();
    await rest(browser, 'Tasks');

    await head(browser, 'Tasks', 'New task').click();

    await expect(browser.locator('.modal-overlay .new-task-field')).toBeVisible();
    await expect(browser.locator('.modal-popover')).toHaveCount(0);
    await expect(browser.locator(MENU)).toHaveCount(0);
  });

  test('with Tasks on the left on, the + menu\'s Local apps row opens a list headed by New app and Community', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();

    await rest(browser, 'Local apps');

    await expect(head(browser, 'Local apps', 'New app')).toBeVisible();
    await expect(head(browser, 'Local apps', 'Community')).toBeVisible();
  });

  test('with Tasks on the left on, the + menu\'s Files row opens a list headed by Home and S3', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();

    await rest(browser, 'Files');

    await expect(head(browser, 'Files', 'Home')).toBeVisible();
    await expect(head(browser, 'Files', 'S3')).toBeVisible();
    await expect(browser.locator('.ws-newmenu-nest[aria-label="Files"] > [role="separator"]')).toHaveCount(1);
  });

  test('with Tasks on the left on, Files › S3 in the + menu opens S3 in a tab and closes the menu', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();
    await rest(browser, 'Files');

    await head(browser, 'Files', 'S3').click();

    await expect(browser.locator('iframe[title="S3"]')).toBeVisible();
    await expect(browser.locator(MENU)).toHaveCount(0);
    await expect(browser).not.toHaveClass(browser.locator(PLUS), /\bis-pinned\b/);
  });

  // The bar's + is no door of the rail's windows (D1617): its press is a
  // press on the page, so a New task card opened by a click closes under it.
  test('with Tasks on the left on, a click on the + closes an open New task card', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    const card = browser.locator('.modal-popover .modal-dialog');
    await browser.locator('nav#sidebar button[data-rail-door="plus"]').click();
    await card.waitFor();

    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();

    await expect(card).toHaveCount(0);
    await expect(browser.locator('[role="complementary"][aria-label="Side panel"]:not(.is-closed)')).toHaveCount(0);
  });
});
