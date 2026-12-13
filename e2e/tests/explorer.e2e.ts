// The file explorer's folder listing (/explorer/view/<folder>).
//
// The listing renders inside the shell's tab iframe, titled with the folder's
// name (it changes as the user moves between folders). Every test seeds its
// own folder, `project` unless it names one (the seedFolder fixture in
// explorer-helpers.ts), deleted after the test.
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect } from 'e2e';
import { PROJECT, explorerPath, tabFrame, test } from './explorer-helpers.ts';

describe('Explorer listing', () => {
  const twoFolders = {
    'data/cities.csv': 'city,country\nParis,France\n',
    'notes/journal.md': '# Journal\n',
  };

  test('opening a subfolder lists only its files', async ({ app, agent, browser, seedFolder }) => {
    const root = seedFolder(twoFolders);
    await app.open(explorerPath(root));
    await browser.frameLocator(tabFrame(PROJECT)).getByRole('cell', 'notes').waitFor();

    // One click opens a row; a double click's second press would land on
    // whatever row of the new folder sits under the pointer.
    await agent.act('open the {folder} folder with a single click on its name', { params: { folder: 'notes' } });

    const notes = browser.frameLocator(tabFrame('notes'));
    await expect(notes.getByRole('cell', 'journal.md')).toBeVisible();
    await expect(notes.getByRole('cell', 'cities.csv')).toBeHidden();
    await expect(notes.getByRole('contentinfo')).toHaveText('1 item');
  });

  test('the breadcrumb goes back up to the parent folder', async ({ app, browser, seedFolder }) => {
    const root = seedFolder(twoFolders);
    await app.open(explorerPath(join(root, 'notes')));
    await browser.frameLocator(tabFrame('notes')).getByRole('cell', 'journal.md').waitFor();

    // A recent folder with the same name can also appear in the shell.
    await browser.frameLocator(tabFrame('notes')).getByRole('link', PROJECT).tap();

    const project = browser.frameLocator(tabFrame(PROJECT));
    await expect(project.getByRole('cell', 'data')).toBeVisible();
    await expect(project.getByRole('cell', 'notes')).toBeVisible();
    await expect(project.getByRole('cell', 'journal.md')).toBeHidden();
  });

  test('sorting by Size orders files smallest first', async ({ app, agent, browser, seedFolder }) => {
    // Name order is alpha, beta, gamma; size order is gamma, alpha, beta.
    const root = seedFolder({
      'alpha.txt': 'a'.repeat(40),
      'beta.txt': 'b'.repeat(400),
      'gamma.txt': 'g',
    });
    const page = browser.frameLocator(tabFrame(PROJECT));
    const files = page.getByRole('cell', /\.txt$/);
    await app.open(explorerPath(root));
    await files.filter({ hasText: 'gamma.txt' }).waitFor();

    await agent.act('sort the listing by the {column} column', { params: { column: 'Size' } });

    await expect(page.getByRole('columnheader', 'Size ▲')).toBeVisible();
    await expect(files).toHaveText(['gamma.txt', 'alpha.txt', 'beta.txt']);
  });

  test('opening a Markdown file shows it in the Markdown view', async ({ app, agent, browser, seedFolder }) => {
    const root = seedFolder({
      'agenda.txt': 'Standup at nine.\n',
      'journal.md': '# Field notes\n\nIntro text.\n',
    });
    await app.open(explorerPath(root));
    await browser.frameLocator(tabFrame(PROJECT)).getByRole('cell', 'journal.md').waitFor();

    await agent.act('open the file {file}', { params: { file: 'journal.md' } });

    // The Markdown view's outline. The bar's View mode control is not checked:
    // it is a radio group or a menu button depending on the bar's free width.
    const view = browser.frameLocator(tabFrame('journal.md')).frameLocator('iframe');
    await expect(view.getByRole('complementary').getByRole('button', 'Field notes')).toBeVisible();
    await expect(view.getByRole('textbox')).toContainText('Intro text.');
  });

  test('New Folder from the folder actions adds the folder to the listing', async ({ app, agent, browser, seedFolder }) => {
    const root = seedFolder({ 'readme.txt': 'hello\n' });
    const page = browser.frameLocator(tabFrame(PROJECT));
    await app.open(explorerPath(root));
    await page.getByRole('cell', 'readme.txt').waitFor();

    await agent.act('create a new folder named {name} from the folder actions menu', {
      params: { name: 'reports' },
    });

    await expect(page.getByRole('cell', 'reports')).toBeVisible();
    await expect(page.getByRole('cell', 'readme.txt')).toBeVisible();
    expect(statSync(join(root, 'reports')).isDirectory()).toBe(true);
    expect(existsSync(join(root, 'readme.txt'))).toBe(true);
  });

  // #2416: with no navigation hint (a typed URL, a deep link, a reload) the
  // shell went by the name and showed the .fused install page for a FOLDER
  // named x.fused. Clicking into it from its parent carries the hint and never
  // showed the bug, so the act is the deep link itself.
  test('a folder named like a .fused file opens on its listing from a direct link', async ({ app, browser, seedFolder }) => {
    const folder = seedFolder({ 'README.md': '# Acme\n', 'app.py': 'print("hi")\n' }, 'acme.fused');
    const listing = browser.frameLocator(tabFrame('acme.fused'));

    await app.open(explorerPath(folder));

    await expect(listing.getByRole('cell', 'README.md')).toBeVisible({ timeout: 10_000 });
    await expect(listing.getByRole('cell', 'app.py')).toBeVisible();
  });
});
