// An expert that lives in folders (docs/experts.md §20): its "Lives in" patterns decide which folders it shows
// on; in each it has a card on the New task landing, one chat, and a memory of that folder.
//
// No test sends the expert a message: its chat is a real `claude` session. Every step is a plain locator (no
// `agent.act`), so nothing here is recorded: the URLs carry the expert's and the folder's ids.
import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { describe, expect } from 'e2e';
import { seedFolder } from './files.ts';
import { test as base } from './fixtures.ts';

const BOTS_FRAME = 'iframe[title="Bots"]';
const NAME = 'Ledger';
const FOLDER = 'e2e-ledger-books';
const FACT = 'Amounts are in US dollars with two decimals.';

type Seeded = { id: string; pid: string; dir: string; elsewhere: string };

async function call(url: string, method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(new URL(path, url), {
    method,
    headers: { 'X-Fused': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${await res.text()}`);
  return res.json();
}

const test = base.extend<{ lives: Seeded }>({
  /**
   * One expert whose pattern matches one seeded folder (by a file it holds), moved into it, knowing one fact
   * about it; and a second folder nobody lives in. The expert is deleted in the `finally`, so no other test sees
   * its row or its card.
   */
  lives: async ({ app }, use) => {
    const url = app.baseUrl;
    const dir = seedFolder({ 'ledger.toml': 'name = "books"\n', 'README.md': '# Books\n' }, FOLDER);
    const elsewhere = seedFolder({ 'README.md': '# Nothing here\n' }, 'e2e-nobody-home');
    await call(url, 'POST', '/api/onboarding/complete', {});
    let id = '';
    try {
      const expert = await call(url, 'POST', '/api/experts', {
        name: NAME,
        about: 'Bookkeeping folders and their ledgers',
        places: ['has:ledger.toml'],
      });
      id = expert.id;
      const { place } = await call(url, 'POST', `/api/experts/${id}/places`, { path: dir });
      await call(url, 'PUT', `/api/experts/${id}/places/${place.id}/memory`, { text: `- [1 · 2026-01-15] ${FACT}\n` });
      await use({ id, pid: place.id, dir, elsewhere });
    } finally {
      if (id) await call(url, 'DELETE', `/api/experts/${id}`);
      rmSync(dirname(dir), { recursive: true, force: true });
      rmSync(dirname(elsewhere), { recursive: true, force: true });
    }
  },
});

describe('An expert that lives in folders', () => {
  test("a matching folder's New task landing carries its card, which opens that folder's chat in place", async ({ app, browser, screen, lives }) => {
    await app.open(`/home?_right=chat:${encodeURIComponent(lives.dir)}:`);

    const card = browser.locator(`.c-xcard[data-expert-card="${lives.id}"]`);
    await expect(card.getByText(NAME)).toBeVisible();
    await expect(card.getByText('Knows 1 thing about this folder')).toBeVisible();
    await card.click();
    await expect(browser.locator('.c-xchat-head').getByText(`in ${FOLDER}`)).toBeVisible();
    await expect(screen.getByRole('combobox', 'Reply to Claude…')).toBeVisible();

    await screen.getByRole('button', 'Back to New task').click();
    await expect(card).toBeVisible();
  });

  test('a folder its patterns do not match has no card', async ({ app, browser, screen, lives }) => {
    await app.open(`/home?_right=chat:${encodeURIComponent(lives.elsewhere)}:`);

    await expect(screen.getByRole('combobox', 'Ask Claude about this folder…')).toBeVisible();
    await expect(browser.locator('.c-xcard')).toHaveCount(0);
    const { experts } = await call(app.baseUrl, 'GET', `/api/experts/here?path=${encodeURIComponent(lives.elsewhere)}`);
    expect(experts).toEqual([]);
  });

  test('its Folders tab lists the folder, which opens with what it knows there', async ({ app, browser, lives }) => {
    const page = browser.frameLocator(BOTS_FRAME);
    await app.open(`/bots/${lives.id}`);

    await page.getByRole('tab', /Folders/).click();
    const row = page.locator(`li.xp-row[data-folder="${lives.pid}"] a.xp-head`);
    await expect(row.getByText(FOLDER)).toBeVisible();
    await row.click();
    await browser.waitForURL(new RegExp(`/bots/${lives.id}/${lives.pid}(\\?|$)`));

    // The folder shows in the Folders tab itself, under a way back to the list.
    await expect(page.getByRole('tab', /Folders/)).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('button', 'All folders')).toBeVisible();
    await expect(page.getByText(FACT)).toBeVisible();
    await expect(page.getByRole('button', 'Learn from this folder now')).toBeVisible();
    await expect(page.getByRole('link', 'Open folder')).toBeVisible();

    await page.getByRole('button', `Back to ${NAME}'s chat`).click();
    await browser.waitForURL(new RegExp(`/bots/${lives.id}(\\?|$)`));
  });

  test('a pattern that cannot be read is refused in plain words and nothing is saved', async ({ app, lives }) => {
    const res = await fetch(new URL(`/api/experts/${lives.id}`, app.baseUrl), {
      method: 'PATCH',
      headers: { 'X-Fused': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ places: ['re:('] }),
    });
    expect(res.status).toBe(400);
    const rows = (await call(app.baseUrl, 'GET', '/api/experts')) as { id: string; places: string[] }[];
    expect(rows.find((r) => r.id === lives.id)?.places).toEqual(['has:ledger.toml']);
  });
});
