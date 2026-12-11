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
    const toggle = browser.frameLocator(PREFS_FRAME).getByRole('switch', /^Tasks on the left/);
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
  // Tasks, New task; AI Models heads the Settings menu as "Models" and
  // Community is a row of the + menu.
  test('with Tasks on the left on, the bar reads +, Bots, Tasks, New task and Models and Community are in the menus', async ({ app, browser, prefs }) => {
    void prefs; // puts the switch back in its finally
    const toggle = browser.frameLocator(PREFS_FRAME).getByRole('switch', /^Tasks on the left/);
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
    await expect(firstRow).toHaveText('Models');
    await expect(browser.locator('nav#sidebar a[aria-label="AI Models"]')).toHaveCount(0);
    await expect(browser.locator('nav#sidebar a[aria-label^="Community"]')).toHaveCount(0);
  });

  // Plain locators (D1621): the bar's + is a door — the pointer resting on it
  // previews the menu, a click holds it — and each of the menu's rows has a
  // list behind it whose head rows open their pages.
  test('with Tasks on the left on, the + previews its menu on hover, holds it on a click, and its rows open lists', async ({ app, browser, prefs }) => {
    void prefs; // puts the switch back in its finally
    const toggle = browser.frameLocator(PREFS_FRAME).getByRole('switch', /^Tasks on the left/);
    const plus = browser.locator('nav#sidebar button[data-rail-door="new-tab"]');
    const menu = browser.locator('.ws-newmenu:not(.ws-newmenu-sub)');
    const row = (name: string) => browser.locator(`.ws-newmenu:not(.ws-newmenu-sub) > [role="menuitem"]:has-text("${name}")`);
    const head = (name: string, item: string) => browser.locator(`.ws-newmenu-nest[aria-label="${name}"] > [role="menuitem"]:has-text("${item}")`);

    await app.open('/preferences?tab=features');
    await toggle.waitFor();
    await toggle.click();
    await plus.waitFor();
    await browser.locator(CLOSE_PREFS).click();
    await expect(browser.locator(PREFS_FRAME)).toHaveCount(0);

    // A preview: up while the pointer rests on the door, gone once it leaves.
    await plus.hover();
    await menu.waitFor();
    await expect(browser).not.toHaveClass(plus, /\bis-pinned\b/);
    // (While the menu is up the page behind takes no hover of its own, so
    // the pointer is moved by its coordinates.)
    await browser.mouse.move(900, 600);
    await expect(menu).toHaveCount(0);

    // Held: a click keeps it while the pointer is elsewhere.
    await plus.click();
    await menu.waitFor();
    await expect(browser).toHaveClass(plus, /\bis-pinned\b/);
    await browser.mouse.move(900, 600);
    await expect(menu).toBeVisible();

    // Each row's list: its head rows, then the list or the line saying it is
    // empty. The pointer resting on a row opens its list (moved by its
    // coordinates: with one list open, the menu's other rows take no
    // locator's click until the pointer is back over them).
    const rest = async (name: string) => {
      const b = (await row(name).boundingBox())!;
      await browser.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    };
    await rest('Tasks');
    await expect(head('Tasks', 'New task')).toBeVisible();
    await rest('Local apps');
    await expect(head('Local apps', 'New app')).toBeVisible();
    await expect(head('Local apps', 'Community')).toBeVisible();
    await rest('Files');
    await expect(head('Files', 'Home')).toBeVisible();
    await expect(browser.locator('.ws-newmenu-nest[aria-label="Files"] > [role="separator"]')).toHaveCount(1);

    // A pick closes the menu and opens the page in a tab: S3, under Home.
    await head('Files', 'S3').click();
    await browser.locator('iframe[title="S3"]').waitFor();
    await expect(menu).toHaveCount(0);
    await expect(browser).not.toHaveClass(plus, /\bis-pinned\b/);
  });
});
