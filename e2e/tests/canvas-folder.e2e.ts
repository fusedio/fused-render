import { dirname } from 'node:path';
import { describe, expect } from 'e2e';
import { explorerPath, PROJECT, tabFrame, test } from './explorer-helpers.ts';

describe('Canvas folder', () => {
  test('offers Workbench when opening a clone directly in Explorer', async ({ app, browser, seedFolder }) => {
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
    await expect(page.getByRole('radio', 'Workbench')).toBeVisible();
  });

  test('switches views at the root and leaves subfolders in Explorer', async ({ app, browser, seedFolder }) => {
    const root = seedFolder({ 'canvas.toml': '', 'notes/example.md': '# Example' });
    // Exercise the real listing without a connected workbench or a live watcher.
    await browser.route({ method: 'GET', url: /\/api\/canvases\/status(\?.*)?$/ }, async route => {
      await route.fulfill({ json: { envs: { unstable: { base_url: 'https://example.invalid', canvases_dir: dirname(root) } } } });
    });
    await browser.route({ method: 'POST', url: /\/api\/canvases\/sync\/start$/ }, async route => {
      await route.fulfill({ json: { dir: root } });
    });
    await browser.route({ method: 'GET', url: /\/api\/canvases\/whoami(\?.*)?$/ }, async route => {
      await route.fulfill({ json: { handle: null } });
    });
    await app.open('/canvases/unstable/' + PROJECT);
    const page = browser.frameLocator('iframe[title*="project"]');
    const favorite = page.getByRole('button', 'Bookmark this canvas');
    await expect(favorite).toBeVisible();
    await page.getByRole('radio', 'Listing').tap();
    await expect(favorite).toBeVisible();
    await expect(page.getByRole('cell', 'canvas.toml')).toBeVisible();
    await page.getByRole('radio', 'Workbench').tap();
    await expect(page.getByRole('cell', 'canvas.toml')).toBeHidden();
    await page.getByRole('radio', 'Listing').tap();
    await page.getByRole('cell', 'notes').tap();

    const notes = browser.frameLocator(tabFrame('notes'));
    await expect(notes.getByRole('cell', 'example.md')).toBeVisible();
    await expect(notes.getByRole('radio', 'Workbench')).toBeHidden();
  });
});
