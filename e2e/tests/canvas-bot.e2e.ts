// The Canvas Bot (docs/characters.md): one bot that lives in every canvas.
//
// Two surfaces: its page on /bots (a row, its sessions across canvases, the
// pane's tabs), and the card on a canvas folder's New task landing that opens
// that canvas's chat in place.
//
// No test sends the bot a message: its chat is a real `claude` session. Every
// step is a plain locator (no `agent.act`), so nothing here is recorded: the
// sessions list names a canvas and a row's text carries its age.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect } from 'e2e';
import { test as base } from './fixtures.ts';

const BOTS_FRAME = 'iframe[title="Bots"]';
const CANVAS = 'e2e_bot_canvas';

type Seeded = { cid: string; rid: string; dir: string };

async function call(url: string, method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(new URL(path, url), {
    method,
    headers: { 'X-Fused': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${await res.text()}`);
  return res.json();
}

const test = base.extend<{ canvasBot: Seeded }>({
  /**
   * Canvases on (the Canvas Bot follows that switch), one canvas folder in the
   * run's canvases dir, and the bot moved into it. Put back in the `finally`:
   * the bot leaves the canvas and the switch goes off again, so no other test sees its row.
   */
  canvasBot: async ({ app }, use) => {
    const url = app.baseUrl;
    const { fused_dir: workspace } = await call(url, 'GET', '/api/config');
    const dir = join(workspace, 'canvas', 'prod', 'user', CANVAS);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'canvas.toml'), `type = "canvas"\nversion = 2\nname = "${CANVAS}"\n\n[canvas]\nedges = []\n`);
    await call(url, 'POST', '/api/onboarding/complete', {});
    await call(url, 'PUT', '/api/prefs', { canvases_enabled: true });
    let rid = '';
    try {
      // Turning Canvases on seeds the shipped characters off the request (prefs.py), so the bot arrives a moment later.
      let cid = '';
      for (let i = 0; i < 100 && !cid; i++) {
        const { characters } = await call(url, 'GET', '/api/characters');
        cid = (characters[0]?.id as string) || '';
        if (!cid) await new Promise((r) => setTimeout(r, 200));
      }
      if (!cid) throw new Error('the Canvas Bot was not seeded within 20 s of Canvases turning on');
      const { resident } = await call(url, 'POST', `/api/characters/${cid}/residents`, { path: dir });
      rid = resident.id;
      await use({ cid, rid, dir });
    } finally {
      if (rid) await call(url, 'DELETE', `/api/characters/residents/${rid}`);
      await call(url, 'PUT', '/api/prefs', { canvases_enabled: false });
      rmSync(dir, { recursive: true, force: true });
    }
  },
});

describe('Canvas Bot', () => {
  test('its page lists the canvases it lives in, and a session opens with that canvas in the pane', async ({ app, browser, canvasBot }) => {
    const page = browser.frameLocator(BOTS_FRAME);
    await app.open(`/bots/${canvasBot.cid}`);

    await expect(page.locator('#botlist').getByText('Canvas Bot')).toBeVisible();
    const sessions = page.locator('.sessions');
    await expect(sessions.getByText(CANVAS)).toBeVisible();
    for (const tab of ['Overview', 'Skills', 'Memory', 'Learned']) {
      await expect(page.getByRole('tab', tab)).toBeVisible();
    }
    await expect(page.getByRole('button', 'Learn now')).toBeVisible();

    await sessions.getByText(CANVAS).click();
    await browser.waitForURL(new RegExp(`/bots/${canvasBot.cid}/${canvasBot.rid}(\\?|$)`));
    await expect(page.getByRole('tab', /This canvas/)).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('link', 'Open canvas')).toBeVisible();

    await page.getByRole('button', 'All sessions').click();
    await expect(sessions.getByText(CANVAS)).toBeVisible();
  });

  test('a shipped skill can be switched off and on from the Skills tab', async ({ app, browser, canvasBot }) => {
    const page = browser.frameLocator(BOTS_FRAME);
    const skills = async () =>
      (await call(app.baseUrl, 'GET', `/api/characters/${canvasBot.cid}/skills`)).skills as { name: string; off: boolean }[];
    const name = (await skills())[0].name;
    await app.open(`/bots/${canvasBot.cid}`);
    await page.getByRole('tab', 'Skills').click();

    const toggle = page.getByRole('switch', `Use ${name}`);
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await toggle.click();
    await expect.poll(async () => (await skills()).find((s) => s.name === name)?.off).toBe(true);
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await toggle.click();
    await expect.poll(async () => (await skills()).find((s) => s.name === name)?.off).toBe(false);
  });

  test("a canvas folder's New task landing carries the bot's card, which opens that canvas's chat in place", async ({ app, browser, screen, canvasBot }) => {
    const chat = `chat:${encodeURIComponent(canvasBot.dir)}:`;
    await app.open(`/home?_right=${chat}`);

    const card = browser.locator('.c-botcard');
    await expect(card.getByText('Canvas Bot')).toBeVisible();
    await card.click();
    await expect(browser.locator('.c-botchat-head').getByText(`in ${CANVAS}`)).toBeVisible();
    await expect(screen.getByRole('combobox', 'Reply to Claude…')).toBeVisible();

    await screen.getByRole('button', 'Back to New task').click();
    await expect(browser.locator('.c-botcard')).toBeVisible();
  });
});
