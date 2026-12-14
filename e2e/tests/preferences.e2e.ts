// The Preferences page (/preferences), only ever the settings modal: the page
// renders in the modal's iframe titled "Preferences". Switch names carry their info button's
// label ("Reader About Reader") and group buttons their setting count
// ("Chats & tasks 9"), so both are matched by their start.
import type { WebFixtures } from '@e2e-dev/web';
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
  const page = browser.frameLocator(PREFS_MODAL_FRAME);
  await page.getByRole('navigation', 'Preference groups').getByRole('button', /^Experimental flags/).click();
}

describe('Preferences', () => {
  // The test server is a CLI install (`serve`): its PyPI notice follows the
  // track too, so the switch is live there without mocking a packaged app.
  for (const enable of [true, false]) {
    test(`beta updates stay ${enable ? 'on' : 'off'} after reopening Preferences`, async ({ app, browser }) => {
      const api = new URL('/api/prefs', app.baseUrl);
      const setBeta = async (beta_updates: boolean) => {
        const res = await fetch(api, {
          method: 'PUT', headers: { 'X-Fused': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify({ beta_updates }),
        });
        if (!res.ok) throw new Error('Failed to set beta preference');
      };
      const original = (await (await fetch(api)).json()).update;
      const page = browser.frameLocator(PREFS_MODAL_FRAME);
      const beta = (checked: boolean) => page.getByRole('switch', /^Include beta releases/, { checked });
      try {
        await setBeta(!enable);
        await app.open('/preferences');
        await beta(!enable).click();
        await beta(enable).waitFor();
        await browser.reload();
        await app.open('/preferences');

        await expect(beta(enable)).toBeVisible();
        expect((await (await fetch(api)).json()).update).toEqual({ ...original, beta: enable });
      } finally {
        await setBeta(original.beta);
      }
    });
  }

  // The Appearance choice lives in the browser's localStorage (theme.ts), so
  // the reload keeps it while the next test's fresh context starts on Dark.
  test('choosing Light appearance is kept after a reload', async ({ app, agent, browser }) => {
    const page = browser.frameLocator(PREFS_MODAL_FRAME);
    const appearance = page.getByRole('group', 'Appearance');
    await app.open('/preferences');
    await appearance.getByRole('button', 'Dark').waitFor();

    await agent.act('choose the Light appearance');
    await appearance.getByRole('button', 'Light', { pressed: true }).waitFor();
    // Reload returns to the underlying tab. Reopen the settings modal.
    await browser.reload();
    await app.open('/preferences');

    await expect(appearance.getByRole('button', 'Light')).toHaveAttribute('aria-pressed', 'true');
    await expect(appearance.getByRole('button', 'Dark')).toHaveAttribute('aria-pressed', 'false');
  });

  test('searching settings narrows the page to the matches', async ({ app, agent, browser }) => {
    const page = browser.frameLocator(PREFS_MODAL_FRAME);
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
    const page = browser.frameLocator(PREFS_MODAL_FRAME);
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
    const page = browser.frameLocator(PREFS_MODAL_FRAME);
    const reader = page.getByRole('switch', /^Reader/);
    const monitor = page.getByRole('switch', /^Process monitor/);
    await app.open('/preferences');
    await page.getByRole('switch', /^Reader/, { checked: false }).waitFor();

    // Reader, the second switch under Tools; Process monitor must not move.
    await agent.act('turn on the Reader switch under Tools');
    await page.getByRole('switch', /^Reader/, { checked: true }).waitFor();
    // Reload returns to the underlying tab. Reopen the settings modal.
    await browser.reload();
    await app.open('/preferences');

    await expect(reader).toBeChecked();
    await expect(monitor).not.toBeChecked();
    expect(await prefs.read()).toEqual({ reader: true, monitor: false, tasksLeft: false, tasksInbox: false, holiday: true });
  });

  // Holiday decorations (D1683): on by default, shown Dec 1 – Jan 7 only, so
  // the scenario pins the clock to Dec 15 and the snow is there to start. Plain
  // locators, no agent.act: nothing here needs a recording.
  test('turning Holiday decorations off takes the snow away and is kept after a reload', async ({ app, browser, prefs }) => {
    await browser.addInitScript(() => {
      const Real = Date;
      const fixed = new Real(2026, 11, 15, 12).getTime();
      class Pinned extends Real {
        constructor(...args: any[]) {
          if (args.length === 0) super(fixed);
          else super(...(args as [any]));
        }
        static now() {
          return fixed;
        }
      }
      (globalThis as any).Date = Pinned;
    });
    const page = browser.frameLocator(PREFS_MODAL_FRAME);
    await app.open('/preferences');
    await page.getByRole('switch', /^Holiday decorations/, { checked: true }).waitFor();
    await browser.locator('.holiday-snow').waitFor();

    await page.getByRole('switch', /^Holiday decorations/).click();
    await page.getByRole('switch', /^Holiday decorations/, { checked: false }).waitFor();
    await expect(browser.locator('.holiday-snow')).toHaveCount(0);
    // The reload lands on Home with the modal closed: still no snow, and the
    // switch reads off when Preferences opens again.
    await browser.reload();
    await browser.locator('nav#sidebar').waitFor();
    await expect(browser.locator('.holiday-snow')).toHaveCount(0);
    await app.open('/preferences');

    await expect(page.getByRole('switch', /^Holiday decorations/)).not.toBeChecked();
    expect((await prefs.read()).holiday).toBe(false);
  });

  // Plain locators, no agent.act: nothing here needs a recording. The rail is
  // the shell's `aside.claude-rail`; it moves into the left nav live.
  test('turning Tasks on the left on moves the task rail into the left nav', async ({ app, browser, prefs }) => {
    void prefs; // puts the switch back in its finally
    const html = browser.locator('html');
    const toggle = browser.frameLocator(PREFS_MODAL_FRAME).getByRole('switch', /^Tasks on the left/);
    const rowRail = browser.locator('div.shell-main-row.ws-row > aside.claude-rail[aria-label="Claude"]');
    const navRail = browser.locator('nav#sidebar div.sidebar-rail-seat aside.claude-rail[aria-label="Claude"]');
    const expand = browser.locator('.ws-strip-ask');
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
    await expect(browser.locator('nav#sidebar button[data-rail-door="new-tab"]')).toBeVisible();
    await expect.poll(async () => (await navRail.boundingBox())!.x).toBe(0);

    // The bar has no New task door (D1624): the tab bar's Ask AI opens the
    // panel, which keeps the window's right edge; the button stays (D1626).
    await browser.locator(CLOSE_PREFS).click();
    await expect(browser.locator(PREFS_FRAME)).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    await expand.click();
    await panel.waitFor();
    await expect(expand).toBeVisible();
    // …greyed while the panel shows the new chat it opens (D1627).
    await expect(expand).toBeDisabled();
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

  // Plain locators (D1632): "Inbox on the left bar" is its own switch under
  // Experimental flags, off by default, kept by the server; the reload shows
  // it still on.
  test('turning Inbox on the left bar on is kept after a reload', async ({ app, browser, prefs }) => {
    const page = browser.frameLocator(PREFS_MODAL_FRAME);
    const inbox = page.getByRole('switch', /^Inbox on the left bar/);

    await app.open('/preferences?tab=features');
    await inbox.waitFor();
    await expect(inbox).not.toBeChecked();
    expect((await prefs.read()).tasksInbox).toBe(false);

    await inbox.click();
    await expect(inbox).toBeChecked();
    await expect.poll(async () => (await prefs.read()).tasksInbox).toBe(true);

    await browser.reload();
    await app.open('/preferences?tab=features');
    await expect(inbox).toBeChecked();
    // Its own switch: "Tasks on the left" did not move with it.
    expect((await prefs.read()).tasksLeft).toBe(false);
  });

  // Plain locators (D1619, D1624): with the switch on the left bar's top is
  // the + alone — no Tasks door, no New task door, no Bots door (D1630:
  // "Open bots" is a row of the + menu); AI Models heads the Settings menu
  // as "AI models" (D1623) and Community is a row of the tab bar's + menu.
  test('with Tasks on the left on, the bar reads + at its top and Settings at its foot with no Bots door, and Bots, Models and Community are in the menus', async ({ app, browser, prefs }) => {
    void prefs; // puts the switch back in its finally
    const toggle = browser.frameLocator(PREFS_MODAL_FRAME).getByRole('switch', /^Tasks on the left/);
    const plus = browser.locator('nav#sidebar button[data-rail-door="new-tab"]');
    const settings = browser.locator('nav#sidebar [aria-label="Preferences"]');
    const y = async (l: typeof plus) => (await l.boundingBox())!.y;

    await app.open('/preferences?tab=features');
    await toggle.waitFor();
    await toggle.click();
    await plus.waitFor();
    const order = [await y(plus), await y(settings)];
    await browser.locator(CLOSE_PREFS).click();
    await expect(browser.locator(PREFS_FRAME)).toHaveCount(0);

    await plus.click();
    // The bar's + is the Tasks list itself (D1629): the list's head rows, and
    // no row with a list behind it. No Search row either (D1631): that is the
    // tab bar's.
    // D1630: "Open bots" stands under "Open tasks" — the bar has no Bots door.
    // The menu's OWN rows (its direct children): the list under the hairline
    // holds tasks and bots, whose titles and messages can say any word.
    for (const name of ['New task in', 'Open tasks', 'Open bots']) {
      await expect(browser.locator(`.ws-newmenu > [role="menuitem"]:has-text("${name}")`)).toBeVisible();
    }
    for (const name of ['Search', 'Local apps', 'Files']) {
      await expect(browser.locator(`.ws-newmenu > [role="menuitem"]:has-text("${name}")`)).toHaveCount(0);
    }
    await plus.click();
    await expect(browser.locator('.ws-newmenu')).toHaveCount(0);
    // Community is the Local apps list's second head row, in the tab bar's +.
    await browser.locator('.ws-strip-new').click();
    await browser.locator('.ws-newmenu [role="menuitem"]:has-text("Local apps")').click();
    const community = browser.locator('.ws-newmenu-nest [role="menuitem"]:has-text("Community")');
    await community.waitFor();
    await community.click();
    // Wait for navigation to settle before opening another sidebar menu.
    await browser.frameLocator('iframe[title="Community"]').getByRole('link', 'Installed').waitFor();

    await settings.click();
    const firstRow = browser.locator('.sidebar-prefs-menu > .context-menu-row:first-child [role="menuitem"]');
    await firstRow.waitFor();

    expect(order).toEqual([...order].sort((a, b) => a - b));
    await expect(browser.locator('nav#sidebar [data-rail-door="bots"]')).toHaveCount(0);
    await expect(browser.locator('nav#sidebar [data-rail-door="tasks"]')).toHaveCount(0);
    await expect(browser.locator('nav#sidebar [data-rail-door="plus"]')).toHaveCount(0);
    await expect(firstRow).toHaveText('AI models');
    await expect(browser.locator('nav#sidebar a[aria-label="AI Models"]')).toHaveCount(0);
    await expect(browser.locator('nav#sidebar a[aria-label^="Community"]')).toHaveCount(0);
  });

  // Plain locators (D1621, D1622; D1660: no hover preview any more): the
  // bar's + is a door — the pointer resting on it shows its caption, a click
  // opens its menu and holds it. D1629: its menu is the
  // Tasks list itself, and the tab bar's + (`STRIP`) has the other lists —
  // Local apps, Files — whose head rows open their pages, and no Tasks row.
  // One behaviour a test; each turns the bar on for itself (`leftBarOn`).
  const PLUS = 'nav#sidebar button[data-rail-door="new-tab"]';
  const STRIP = '.ws-strip-new';
  const root = (browser: WebFixtures["browser"], item: string) => browser.locator(`${MENU} > [role="menuitem"]:has-text("${item}")`);
  const MENU = '.ws-newmenu:not(.ws-newmenu-sub)';
  const head = (browser: WebFixtures["browser"], name: string, item: string) =>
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

  test('with Tasks on the left on, the pointer resting on the + shows its caption, not its menu', async ({ app, browser, prefs }) => {
    void prefs; // puts the switch back in its finally
    await leftBarOn(app, browser);

    await browser.locator(PLUS).hover();

    await expect(browser.locator('.hint-panel.is-on')).toContainText('New tab');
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

  test('with Tasks on the left on, the + menu is the Tasks list: New task in Fused and Open tasks, and no Local apps or Files', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);

    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();

    await expect(root(browser, 'New task in Fused')).toBeVisible();
    await expect(root(browser, 'Open tasks')).toBeVisible();
    await expect(root(browser, 'Local apps')).toHaveCount(0);
    await expect(root(browser, 'Files')).toHaveCount(0);
    await expect(browser.locator('.ws-newmenu-nest[aria-label="Tasks"]')).toHaveCount(0);
  });

  test('with Tasks on the left on, the tab bar\'s + has Local apps and Files and no Tasks row', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);

    await browser.locator(STRIP).click();
    await browser.locator(MENU).waitFor();

    await expect(root(browser, 'Local apps')).toBeVisible();
    await expect(root(browser, 'Files')).toBeVisible();
    await expect(root(browser, 'Tasks')).toHaveCount(0);
    await expect(root(browser, 'Open tasks')).toHaveCount(0);
  });

  // D1624: the menu's "New task in …" is the panel's new chat on the folder
  // it names, the panel opened if it is closed — no form, no card.
  test('with Tasks on the left on, New task in Fused in the + menu opens the side panel', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();

    await root(browser, 'New task in Fused').click();

    await expect(browser.locator('[role="complementary"][aria-label="Side panel"]:not(.is-closed)')).toBeVisible();
    await expect(browser.locator('.modal-overlay .new-task-field')).toHaveCount(0);
    await expect(browser.locator(MENU)).toHaveCount(0);
  });

  // D1637: on a page with no folder of its own (Home here), that row also
  // shows the default folder as the active tab, the new chat beside it.
  test('with Tasks on the left on, New task in Fused also shows the Fused folder as the active tab', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    const tabs = browser.locator('.ws-tab');
    const before = await tabs.count();
    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();

    await root(browser, 'New task in Fused').click();

    await expect(browser.locator('[role="complementary"][aria-label="Side panel"]:not(.is-closed)')).toBeVisible();
    await expect(tabs).toHaveCount(before + 1);
    const url = new URL(await browser.url());
    expect(url.pathname.startsWith('/explorer/view/')).toBe(true);
    expect(decodeURIComponent(url.search)).toContain('_right=chat:');
  });

  test('with Tasks on the left on, Open tasks in the + menu opens the Tasks page in a tab', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();

    await root(browser, 'Open tasks').click();

    await expect(browser.locator('iframe[title="Tasks"]')).toBeVisible();
    await expect(browser.locator(MENU)).toHaveCount(0);
  });

  // D1638, D1643: an expert is a row of the left +'s list, its name in the
  // pill a task's folder wears and no "Expert" tag. The
  // experts are mocked: which ones a machine has is its own.
  test('with Tasks on the left on, an expert is a row of the + list, its name in the pill', async ({ app, browser, prefs }) => {
    void prefs;
    await browser.route({ method: 'GET', url: /\/api\/experts(\?.*)?$/ }, async (route) => {
      await route.fulfill({
        json: [
          {
            id: 'e2e-expert',
            name: 'Ledger',
            about: 'Month-end close rules',
            face: { shape: 'hexagon', color: '#2a9a86', icon: '' },
            working: false,
            created: 1,
            last: null,
          },
        ],
      });
    });
    await leftBarOn(app, browser);
    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();

    const ROW = `${MENU} .ws-newmenu-botrow:has-text("Ledger")`;
    await expect(browser.locator(ROW)).toBeVisible();
    await expect(browser.locator(`${ROW} .place-tag`)).toHaveText('Ledger');
    await expect(browser.locator(ROW)).toContainText('Month-end close rules');
  });

  // D1639: a bot's icon wears one status dot. The bots are mocked: which
  // ones a machine has, and what they are doing, is its own.
  test('with Tasks on the left on, a bot row in the + list wears its status dot: in progress, blocked, unread, none when done', async ({ app, browser, prefs }) => {
    void prefs;
    const bot = (id: string, name: string, status: string, unread: boolean) => ({
      id,
      name,
      status,
      seq: 4,
      news_seq: 4,
      seen_seq: unread ? 2 : 4,
      hidden: false,
      pinned: false,
      face: { shape: 'hexagon', color: '#2a6fd6', icon: '' },
      last_user_ts: 0,
      created: 1,
      msgs: 2,
      last_text: 'hello',
      last_ts: 1,
    });
    await browser.route({ method: 'GET', url: /\/api\/bots\/pulse(\?.*)?$/ }, async (route) => {
      await route.fulfill({
        json: {
          bots: [bot('d-run', 'Runner', 'running', false), bot('d-blk', 'Blocker', 'waiting', false), bot('d-unr', 'Unreader', 'idle', true), bot('d-don', 'Doner', 'idle', false)],
          ts: 1,
        },
      });
    });
    await leftBarOn(app, browser);
    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();

    const dot = (name: string) => browser.locator(`${MENU} .ws-newmenu-botrow:has-text("${name}") .bot-dot`);
    await expect(browser.locator(`${MENU} .ws-newmenu-botrow:has-text("Runner") .bot-dot.is-progress`)).toHaveCount(1);
    await expect(browser.locator(`${MENU} .ws-newmenu-botrow:has-text("Blocker") .bot-dot.is-blocked`)).toHaveCount(1);
    await expect(browser.locator(`${MENU} .ws-newmenu-botrow:has-text("Unreader") .bot-dot.is-unread`)).toHaveCount(1);
    await expect(browser.locator(`${MENU} .ws-newmenu-botrow:has-text("Doner")`)).toHaveCount(1);
    await expect(dot('Doner')).toHaveCount(0);
    // And the Settings icon wears no dot.
    await expect(browser.locator('nav#sidebar a[href="/preferences"] .sidebar-rail-dot')).toHaveCount(0);
  });

  // D1640: the left bar's inbox shows five rings at most; the rest stand
  // behind one count item whose list starts with "Mark all as read". Unread
  // with nothing new for a week is not on the bar at all. Bots are mocked.
  test('with the inbox on the left bar, five rings show and the rest wait behind the count item; week-old unread is gone', async ({ app, browser, prefs }) => {
    void prefs; // puts both switches back in its finally
    const now = Math.floor(Date.now() / 1000);
    const bot = (id: string, status: string, unread: boolean, at: number) => ({
      id,
      name: id,
      status,
      seq: 4,
      news_seq: 4,
      seen_seq: unread ? 2 : 4,
      hidden: false,
      pinned: false,
      face: { shape: 'hexagon', color: '#2a6fd6', icon: '' },
      last_user_ts: 0,
      created: at,
      msgs: 2,
      last_text: 'hello',
      last_ts: at,
    });
    const bots = [
      ...[1, 2, 3, 4, 5, 6].map((i) => bot(`in-run-${i}`, 'running', false, now - i * 60)),
      bot('in-new', 'idle', true, now - 3600),
      bot('in-old', 'idle', true, 1),
    ];
    await browser.route({ method: 'GET', url: /\/api\/bots\/pulse(\?.*)?$/ }, async (route) => {
      await route.fulfill({ json: { bots, ts: 1 } });
    });
    const res = await fetch(new URL('/api/prefs', app.baseUrl), {
      method: 'PUT',
      headers: { 'X-Fused': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ tasks_inbox_enabled: true }),
    });
    expect(res.status).toBe(200);
    await leftBarOn(app, browser);
    const BAR = 'nav#sidebar .claude-rail-chats';
    await browser.locator(`${BAR} [data-rail-more]`).waitFor();

    await expect(browser.locator(`${BAR} a[data-bot-id]`)).toHaveCount(5);
    await expect(browser.locator(`${BAR} [data-rail-more]`)).toHaveCount(1);
    await expect(browser.locator('nav#sidebar a[data-bot-id="in-old"]')).toHaveCount(0);

    await browser.locator(`${BAR} [data-rail-more]`).click();
    const LIST = '.claude-rail-more-list';
    await expect(browser.locator(`${LIST} [data-more-act="read-all"]`)).toHaveText('Mark all as read');
    await expect(browser.locator(`${LIST} [data-bot-id]`)).toHaveCount(2);
    await expect(browser.locator(`${LIST} [data-bot-id="in-old"]`)).toHaveCount(0);
  });

  test('with Tasks on the left on, Open bots in the + menu opens the Bots page in a tab', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    await browser.locator(PLUS).click();
    await browser.locator(MENU).waitFor();

    await root(browser, 'Open bots').click();

    await expect(browser.locator('iframe[title="Bots"]')).toBeVisible();
    await expect(browser.locator(MENU)).toHaveCount(0);
  });

  test('with Tasks on the left on, the tab bar\'s + menu\'s Local apps row opens a list headed by App and Community', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    await browser.locator(STRIP).click();
    await browser.locator(MENU).waitFor();

    await rest(browser, 'Local apps');

    const appItem = head(browser, 'Local apps', 'App');
    await expect(appItem).toHaveText(/^\+\s*App$/);
    await expect(head(browser, 'Local apps', 'Community')).toBeVisible();

    await appItem.click();
    await expect(browser.frameLocator('iframe[title="Apps"]').getByRole('heading', 'Local apps')).toBeVisible();
  });

  test('with Tasks on the left on, the tab bar\'s + menu\'s Files row opens a list headed by the user directory and S3 Buckets', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    await browser.locator(STRIP).click();
    await browser.locator(MENU).waitFor();

    await rest(browser, 'Files');

    // Each an icon, a name and a path (D1624): ~ and the account's folder, then S3.
    await expect(browser.locator('.ws-newmenu-nest[aria-label="Files"] > [role="menuitem"] .ws-newtab-tilde')).toHaveText('~');
    await expect(head(browser, 'Files', 'S3 Buckets')).toBeVisible();
    await expect(head(browser, 'Files', 's3://')).toBeVisible();
    await expect(browser.locator('.ws-newmenu-nest[aria-label="Files"] > [role="separator"]')).toHaveCount(1);
  });

  test('with Tasks on the left on, Files › S3 Buckets in the tab bar\'s + menu opens S3 in a tab and closes the menu', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    await browser.locator(STRIP).click();
    await browser.locator(MENU).waitFor();
    await rest(browser, 'Files');

    await head(browser, 'Files', 'S3 Buckets').click();

    await expect(browser.locator('iframe[title="S3"]')).toBeVisible();
    await expect(browser.locator(MENU)).toHaveCount(0);
  });

  // D1672: the s3:// home lists each bucket as an explorer folder row, and
  // the keys are the listing's own (ArrowDown selects, Enter opens). The fold
  // below the rows ("Remote data") keeps its state for this window, so going
  // into a bucket and back up its S3 crumb finds it as it was left. The
  // bucket list and the bucket's listing are mocked: the app never asks Fused
  // or AWS, and which buckets an account has is its own.
  test('a bucket opened with the keyboard leaves the S3 dashboard open on the way back', async ({ app, browser }) => {
    const NEWEST = 1767268800; // 2026-01-01T12:00:00Z
    const bucket = (name: string) => ({
      id: `e2e-${name}`,
      bucket: name,
      prefix: '',
      url: `s3://${name}/`,
      is_public: false,
      state: 'ready',
      syncing: false,
      rows: 1,
      version: 3,
      server_version: 3,
      crawled: true,
      bytes: 1024,
      newest: NEWEST,
      store_bytes: 4096,
      synced_at: NEWEST,
      checked_at: NEWEST,
      error: null,
      selected: true,
    });
    // Both open, so the dashboard starts folded: only the kept state opens it.
    const BUCKETS = {
      signed_in: true,
      selection: 'all',
      held: false,
      state: 'ready',
      error: null,
      env: null,
      rows: 2,
      bytes: 2048,
      store_bytes: 8192,
      checked_at: NEWEST,
      buckets: [bucket('e2e-alpha'), bucket('e2e-beta')],
    };
    await browser.route(/\/api\/remote(-index)?\//, async (route) => {
      const url = new URL(route.request.url);
      const target = url.searchParams.get('url') ?? '';
      const name = target.replace(/^s3:\/\//, '').split('/')[0];
      if (url.pathname === '/api/remote/buckets') {
        await route.fulfill({ json: BUCKETS });
      } else if (url.pathname === '/api/remote/stat') {
        await route.fulfill({
          json: {
            url: target, bucket: name, key: '', name, kind: 'dir', size: null, mtime: null,
            etag: null, cached: false, path: null, warn_bytes: 100 * 1024 * 1024, templates: [],
          },
        });
      } else if (url.pathname === '/api/remote/list') {
        await route.fulfill({
          json: {
            url: target,
            entries: [{ url: `s3://${name}/readme.txt`, name: 'readme.txt', is_dir: false, size: 1024, mtime: NEWEST }],
            cursor: null,
          },
        });
      } else {
        await route.fulfill({ status: 404, json: { error: 'not_found', detail: 'not mocked in this scenario' } });
      }
    });
    const s3 = browser.frameLocator('iframe[title="S3"]');
    const beta = browser.frameLocator('iframe[title="e2e-beta"]');
    const dashboard = s3.getByRole('button', /^Remote data/);
    await app.open('/explorer/view/s3%3A');
    await s3.getByRole('cell', 'e2e-beta').waitFor();
    await dashboard.click();
    await s3.getByRole('button', 'Refresh all').waitFor();
    // A press on the column header leaves no control focused: the rows' keys
    // are the page's, not a focused button's.
    await s3.getByRole('columnheader', 'Name').click();

    // The second row shown, so a list that always opens the first fails.
    await browser.keyboard.press('ArrowDown');
    await browser.keyboard.press('ArrowDown');
    await browser.keyboard.press('Enter');
    await beta.getByRole('cell', 'readme.txt').waitFor();
    await beta.getByRole('link', 'S3').click();

    await expect(s3.getByRole('cell', 'e2e-alpha')).toBeVisible();
    await expect(dashboard).toHaveAttribute('aria-expanded', 'true');
    await expect(s3.getByRole('button', 'Refresh all')).toBeVisible();
  });

  // D1626: the chevron (tab search) is not drawn while every tab fits; it
  // comes up beside the + once the tabs reach the 80px gap.
  test('with Tasks on the left on, the tab bar shows no chevron while its tabs fit', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);

    await browser.locator('.ws-strip-new').waitFor();

    await expect(browser.locator('.ws-strip-search')).not.toBeVisible();
  });

  // The tab bar's end (D1624): the + keeps 80px clear of the bar's right
  // edge, and "Ask AI" stands in that room while the panel is closed (D1625).
  test('with Tasks on the left on, the tab bar keeps 80px after the + and ends in Ask AI', async ({ app, browser, prefs }) => {
    void prefs;
    await leftBarOn(app, browser);
    const box = async (sel: string) => (await browser.locator(sel).boundingBox())!;

    const plus = await box('.ws-strip-new');
    const bar = await box('.ws-strip-bar');
    const expand = await box('.ws-strip-ask');

    expect(bar.x + bar.width - (plus.x + plus.width)).toBeGreaterThanOrEqual(80);
    expect(bar.x + bar.width - (expand.x + expand.width)).toBeLessThan(16);
  });
});
