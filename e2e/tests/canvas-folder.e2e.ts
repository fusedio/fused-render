import { dirname } from 'node:path';
import { describe, expect } from 'e2e';
import { explorerPath, PROJECT, tabFrame, test } from './explorer-helpers.ts';

describe('Canvas folder', () => {
  test.beforeEach(async ({ browser }) => {
    // A temporary clone must not end up on the shared server's desk.
    await browser.route({ method: 'POST', url: /\/api\/current-apps\/add$/ }, async route => {
      await route.fulfill({ json: { ok: true, added: false, path: JSON.parse(route.request.postData!).path } });
    });
  });

  test('offers the Canvas mode when opening a clone directly in Explorer', async ({ app, browser, seedFolder }) => {
    const root = seedFolder({ 'canvas/unstable/user/example/canvas.toml': '' });
    await browser.route({ method: 'GET', url: /\/api\/config$/ }, async route => {
      const config = await (await route.fetch()).json() as Record<string, unknown>;
      await route.fulfill({ json: { ...config, fused_dir: root } });
    });
    await browser.route({ method: 'GET', url: /\/api\/canvases\/clone-of\?/ }, async route => {
      await route.fulfill({ json: { canvas: { env: 'unstable', name: 'example' } } });
    });
    await app.open(explorerPath(root + '/canvas/unstable/user/example'));

    const page = browser.frameLocator(tabFrame('example'));
    await expect(page.getByRole('cell', 'canvas.toml')).toBeVisible();
    await expect(page.getByRole('radio', 'Canvas')).toBeVisible();
    await page.getByRole('button', 'Folder actions').tap();
    // The Canvas | Listing switch is the folder's "Open as Canvas" (owner,
    // 2026-12-14): its kebab leads with Open in Workbench.
    await expect(page.getByText('Download canvas')).toBeVisible();
    await expect(page.getByText('Open as Canvas')).toHaveCount(0);
    await expect(page.getByText('Open in Workbench')).toBeVisible();
  });

  const canvasTest = test.extend<{ canvas: string }>({
    canvas: async ({ browser, seedFolder }, use) => {
      await browser.route({ method: 'GET', url: /^https:\/\/example\.invalid\/workbench\// }, async route => {
        await route.fulfill({
          contentType: 'text/html',
          body: `<button onclick="parent.postMessage({type:'fused-embed-canvas-home'}, '*')">Back to home</button>`,
        });
      });
      const root = seedFolder({ 'canvas.toml': '', 'notes/example.md': '# Example' });
      // Exercise the real listing without a connected workbench or a live watcher.
      await browser.route({ method: 'GET', url: /\/api\/canvases\/status(\?.*)?$/ }, async route => {
        await route.fulfill({ json: { envs: { unstable: { base_url: 'https://example.invalid', canvases_dir: dirname(root) } } } });
      });
      await browser.route({ method: 'POST', url: /\/api\/canvases\/sync\/start$/ }, async route => {
        await route.fulfill({ json: { dir: root } });
      });
      await browser.route({ method: 'GET', url: /\/api\/canvases\/whoami(\?.*)?$/ }, async route => {
        await route.fulfill({ json: { handle: 'tester' } });
      });
      await use('/canvases/unstable/' + PROJECT);
    },
  });

  for (const mode of ['Canvas', 'Listing']) {
    test(`keeps ${mode} when browsing through the parent to a sibling canvas`, async ({ app, browser, seedFolder }) => {
      const root = seedFolder({
        'canvas/unstable/user/canvas_229/canvas.toml': '',
        'canvas/unstable/user/canvas_230/canvas.toml': '',
      });
      const parent = root + '/canvas/unstable/user';
      await browser.route({ method: 'GET', url: /\/api\/config$/ }, async route => {
        const config = await (await route.fetch()).json() as Record<string, unknown>;
        await route.fulfill({ json: { ...config, fused_dir: root } });
      });
      await browser.route({ method: 'GET', url: /\/api\/canvases\/clone-of\?/ }, async route => {
        await route.fulfill({ json: { canvas: { env: 'unstable', name: 'canvas_230' } } });
      });
      await browser.route({ method: 'GET', url: /\/api\/canvases\/status(\?.*)?$/ }, async route => {
        await route.fulfill({ json: { envs: { unstable: { base_url: 'https://example.invalid', canvases_dir: parent } } } });
      });
      await browser.route({ method: 'POST', url: /\/api\/canvases\/sync\/start$/ }, async route => {
        const { name } = JSON.parse(route.request.postData!);
        await route.fulfill({ json: { dir: parent + '/' + name } });
      });
      await browser.route({ method: 'GET', url: /\/api\/canvases\/whoami(\?.*)?$/ }, async route => {
        await route.fulfill({ json: { handle: null } });
      });
      await app.open('/canvases/unstable/canvas_229');
      const first = browser.frameLocator('iframe[title*="canvas_229"]');
      if (mode === 'Listing') await first.getByRole('radio', 'Listing').tap();
      await first.getByRole('link', 'user').tap();
      await browser.frameLocator(tabFrame('user')).getByRole('cell', 'canvas_230').tap();

      const next = browser.frameLocator('iframe[title*="canvas_230"]');
      await expect(next.getByRole('radio', mode)).toHaveAttribute('aria-checked', 'true');
    });
  }

  canvasTest('search and sort stay inside the canvas without changing its URL', async ({ app, browser, canvas }) => {
    await app.open(canvas);
    const page = browser.frameLocator('iframe[title*="project"]');
    const input = page.locator('.listing-search-input');
    await page.getByRole('button', 'Search this folder').tap();
    await input.fill('example');

    await expect(page.getByRole('radio', 'Listing')).toHaveAttribute('aria-checked', 'true');
    await expect(input).toHaveValue('example');
    await input.fill('');
    await page.getByRole('columnheader', 'Size').tap();
    await expect(page.getByRole('columnheader', 'Size ▲')).toBeVisible();
    const url = new URL(await browser.url());
    expect(url.pathname).toBe(canvas);
    for (const key of ['q', 'sort', 'order']) expect(url.searchParams.has(key)).toBe(false);
    await page.getByRole('radio', 'Canvas').tap();
    await expect(page.getByRole('radio', 'Canvas')).toHaveAttribute('aria-checked', 'true');
  });

  for (const existing of [true, false]) {
    canvasTest(`Back to home closes the canvas and ${existing ? 'focuses the open' : 'shows a new'} catalog`, async ({ app, browser, canvas }) => {
      const catalog = encodeURIComponent('/canvases?env=unstable&tab=team');
      const tabs = existing ? `?_tabs=%2Fhome,${catalog},.` : '';
      await app.open(canvas + tabs);
      const editor = browser.frameLocator('iframe[title*="project"]');
      const workbench = editor.frameLocator('iframe[title="Workbench: project"]');
      await workbench.getByRole('button', 'Back to home').tap();

      await browser.waitForURL(/\/canvases\?/);
      const url = new URL(await browser.url());
      expect(url.searchParams.get('env')).toBe('unstable');
      expect(url.searchParams.get('tab')).toBe(existing ? 'team' : null);
      expect(url.searchParams.get('_tabs')).not.toContain('/canvases/');
      await expect(browser.locator('iframe[title*="project"]')).toHaveCount(0);
    });
  }

  canvasTest('switches views at the root and leaves subfolders in Explorer', async ({ app, browser, canvas }) => {
    await app.open(canvas);
    const page = browser.frameLocator('iframe[title*="project"]');
    const status = page.locator('.listing-search-crumbs').getByRole('button', /Show sync log/);
    await expect(status).toBeVisible();
    const favorite = page.getByRole('button', 'Bookmark this canvas');
    await expect(favorite).toBeVisible();
    await page.getByRole('radio', 'Listing').tap();
    await expect(favorite).toBeVisible();
    await expect(page.getByRole('cell', 'canvas.toml')).toBeVisible();
    await expect(status).toBeVisible();
    await page.getByRole('radio', 'Canvas').tap();
    await expect(page.getByRole('cell', 'canvas.toml')).toBeHidden();
    await page.getByRole('radio', 'Listing').tap();
    await page.getByRole('cell', 'notes').tap();

    const notes = browser.frameLocator(tabFrame('notes'));
    await expect(notes.getByRole('cell', 'example.md')).toBeVisible();
    await expect(notes.getByRole('radio', 'Canvas')).toBeHidden();
  });
});
