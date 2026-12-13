// The Bots page (/bots): its bot list, the New bot flow, a bot's menu and
// settings, and the Browsers dialog.
//
// Expects that follow a create, rename or delete wait 15 s, not the default
// 5: on the loaded shared Mac the server's create has taken ~5 s.
//
// The page renders in the shell's tab iframe titled "Bots" (`page` below); the
// dialogs it opens render inside that frame too. Bare /bots redirects to a
// bot's chat (/bots/<id>), so each test waits for that before acting. No test
// sends a bot a message: a bot's task needs a real browser and the app's own
// `claude`.
//
// The list's rows are plain elements with no role, and a row's text also
// carries its age ("now", "2 min ago") and the bot's last message (written by
// a model when the app is signed in). So a test opens the bot it acts on by
// URL, the checks read the name inside the list, and a goal reaches a row
// only by its position (the rename goal right-clicks the third row: Super
// Bot, then the newest bot, then the one renamed).
import { describe, expect } from 'e2e';
import { test } from './bots-apps-helpers.ts';

const BOTS_FRAME = 'iframe[title="Bots"]';
const BOT_URL = /\/bots\/[0-9a-f]{8}(\?|$)/;

describe('Bots page', () => {
  test('creating a bot from scratch adds it to the bot list', async ({ app, agent, browser, bots }) => {
    const page = browser.frameLocator(BOTS_FRAME);
    const name = 'Price Watcher';
    await app.open('/bots');
    await browser.waitForURL(BOT_URL);
    await page.getByRole('combobox', 'Message Super Bot').waitFor();

    // The goal stops on the filled form, Create is a plain click: right after
    // Create the bot greets you and counts the call ("1 call today", "1
    // failed" without an app sign-in), so a recording ending there would not
    // replay on another run or machine.
    await agent.act('start a new bot from scratch, name it {name} and pick the Haiku model, without creating it yet', {
      params: { name },
    });
    await page.getByRole('button', 'Create bot').click();

    await expect(page.locator('#botlist').getByText(name)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('combobox', `Message ${name}`)).toBeVisible({ timeout: 15_000 });
    expect((await bots.list()).map((b) => b.name)).toEqual([name]);
  });

  test('deleting a bot from its menu removes it and keeps the other', async ({ app, agent, browser, bots }) => {
    const page = browser.frameLocator(BOTS_FRAME);
    const list = page.locator('#botlist');
    const alpha = await bots.create('Alpha Scout');
    await bots.create('Beta Scout');
    // The list shows the newest first (under the pinned Super Bot): Beta
    // Scout, then Alpha Scout, the second shown.
    await app.open(`/bots/${alpha}`);
    await page.getByRole('combobox', 'Message Alpha Scout').waitFor();
    await list.getByText('Alpha Scout').waitFor();

    // The goal stops on the confirmation, the confirm is a plain click: after
    // a delete the page lands on whichever bot the server lists first (Super
    // Bot or Beta Scout, not always the same), so a recording ending there
    // would not replay.
    await agent.act('ask to delete the bot {name} through its options menu, stopping at the confirmation', {
      params: { name: 'Alpha Scout' },
    });
    await page.getByRole('alertdialog', 'Delete "Alpha Scout"?').getByRole('button', 'Delete').click();

    await expect(list.getByText('Alpha Scout')).toHaveCount(0, { timeout: 15_000 });
    await expect(list.getByText('Beta Scout')).toBeVisible();
    expect((await bots.list()).map((b) => b.name)).toEqual(['Beta Scout']);
  });

  test('renaming a bot in its settings shows the new name in the list', async ({ app, agent, browser, bots }) => {
    const page = browser.frameLocator(BOTS_FRAME);
    const list = page.locator('#botlist');
    const alpha = await bots.create('Alpha Scout');
    await bots.create('Beta Scout');
    await app.open(`/bots/${alpha}`);
    await page.getByRole('combobox', 'Message Alpha Scout').waitFor();
    await list.getByText('Alpha Scout').waitFor();

    await agent.act('open the settings of the bot {old} from its options menu, rename it to {name} and save', {
      params: { old: 'Alpha Scout', name: 'Gamma Scout' },
    });

    await expect(list.getByText('Gamma Scout')).toBeVisible({ timeout: 15_000 });
    await expect(list.getByText('Alpha Scout')).toHaveCount(0);
    await expect(list.getByText('Beta Scout')).toBeVisible();
    expect((await bots.list()).map((b) => b.name).sort()).toEqual(['Beta Scout', 'Gamma Scout']);
  });

  test('searching the bot list narrows it to the matching bot', async ({ app, agent, browser, bots }) => {
    const page = browser.frameLocator(BOTS_FRAME);
    const list = page.locator('#botlist');
    await bots.create('Alpha Scout');
    const beta = await bots.create('Beta Scout');
    // Shown newest first: Beta Scout, then Alpha Scout, the one searched for.
    await app.open(`/bots/${beta}`);
    await page.getByRole('combobox', 'Message Beta Scout').waitFor();
    await list.getByText('Alpha Scout').waitFor();

    await agent.act('search the bot list for {query}', { params: { query: 'Alpha' } });

    await expect(page.getByPlaceholder('Search')).toHaveValue('Alpha');
    await expect(list.getByText('Alpha Scout')).toBeVisible();
    await expect(list.getByText('Beta Scout')).toBeHidden();
    await expect(list.getByText('Super Bot')).toBeHidden();
  });

  // A plain click, not a goal: the dialog lists this machine's Chrome
  // profiles by name, which a recording of its screen would keep.
  test('the Browsers dialog lists a bot with its own browser', async ({ app, browser, bots }) => {
    const page = browser.frameLocator(BOTS_FRAME);
    const dialog = page.getByRole('dialog', 'Browsers');
    const alpha = await bots.create('Alpha Scout');
    await app.open(`/bots/${alpha}`);
    await page.getByRole('combobox', 'Message Alpha Scout').waitFor();

    await page.getByRole('button', 'Browsers · the logins your bots share').click();

    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', 'Rename Alpha Scout')).toBeVisible();
    await expect(dialog.getByText('Used by: Alpha Scout')).toBeVisible();
  });
});
