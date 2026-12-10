// File views: a file opened in the explorer (/explorer/view/<file>).
//
// Two iframes deep: the shell's tab iframe (titled with the file's name)
// holds the explorer bar (`View mode: …`, File actions), and inside it the
// view itself renders in a second, untitled iframe (/render?path=…template),
// `view` below. The bar's View mode control is a radio group or a menu
// button depending on its free width, so the tests check the view instead.
import { join } from 'node:path';
import { describe, expect } from 'e2e';
import { explorerPath, tabFrame, test } from './explorer-helpers.ts';

describe('CSV in the DuckDB view', () => {
  test('a contains filter narrows the table to matching rows', async ({ app, agent, browser, seedFolder }) => {
    const root = seedFolder({
      'cities.csv': 'city,country\nParis,France\nBerlin,Germany\nLyon,France\nMunich,Germany\n',
    });
    const view = browser.frameLocator(tabFrame('cities.csv')).frameLocator('iframe');
    const column = view.getByRole('combobox').nth(0); // the filter row: column, then operator
    await app.open(explorerPath(join(root, 'cities.csv')));
    await view.getByRole('cell', 'Paris').waitFor({ timeout: 30_000 });
    // A plain locator: the column and operator selects have no accessible
    // name, and a recording that touches an unnamed control never replays.
    // The operator already defaults to "contains".
    await column.selectOption('country');

    await agent.act('type {value} as the filter value and apply the filters', { params: { value: 'Germ' } });

    await expect(view.getByRole('cell', 'Berlin')).toBeVisible();
    await expect(view.getByRole('cell', 'Munich')).toBeVisible();
    await expect(view.getByRole('cell', 'Paris')).toBeHidden();
    await expect(view.getByRole('cell', 'Lyon')).toBeHidden();
    await expect(column).toHaveValue('country');
  });
});

describe('Markdown view', () => {
  // Long enough that the last section starts off screen: the editor only
  // renders the lines in view, so its text is absent until something scrolls.
  const morning = Array.from({ length: 60 }, (_, i) => `Morning line ${i + 1}.\n`).join('\n');
  const doc = `# Field notes\n\nIntro text.\n\n## Morning survey\n\n${morning}\n## Evening survey\n\nThe evening was calm.\n`;

  test('the outline lists the document headings in order', async ({ app, browser, seedFolder }) => {
    const root = seedFolder({ 'journal.md': doc });
    const view = browser.frameLocator(tabFrame('journal.md')).frameLocator('iframe');

    await app.open(explorerPath(join(root, 'journal.md')));

    await expect(view.getByRole('complementary').getByRole('button', /survey|notes/)).toHaveText([
      'Field notes',
      'Morning survey',
      'Evening survey',
    ]);
  });

  test('picking a heading in the outline scrolls to its section', async ({ app, agent, browser, seedFolder }) => {
    const root = seedFolder({ 'journal.md': doc });
    const view = browser.frameLocator(tabFrame('journal.md')).frameLocator('iframe');
    await app.open(explorerPath(join(root, 'journal.md')));
    await view.getByText('Intro text.').waitFor();

    await agent.act('jump to the {heading} section using the outline', { params: { heading: 'Evening survey' } });

    await expect(view.getByText('The evening was calm.')).toBeInViewport();
  });

  test('switching the view mode to Code shows the file in the code editor', async ({ app, agent, browser, seedFolder }) => {
    const root = seedFolder({ 'journal.md': '# Field notes\n\nIntro text.\n' });
    const bar = browser.frameLocator(tabFrame('journal.md'));
    const view = bar.frameLocator('iframe');
    await app.open(explorerPath(join(root, 'journal.md')));
    await view.getByRole('button', 'Field notes').waitFor();

    await agent.act('switch the view mode to {mode}', { params: { mode: 'Code' } });

    // Checked in the view, not on the bar's View mode control: that is a
    // radio group or a menu button depending on the bar's free width.
    await expect(view.getByRole('combobox', 'Language')).toHaveValue('markdown');
    await expect(view.getByRole('complementary')).toBeHidden();
  });
});

describe('JSON tree view', () => {
  test('collapsing an array hides its items', async ({ app, agent, browser, seedFolder }) => {
    const root = seedFolder({ 'config.json': '{"project":"atlas","owner":"acme","tags":["maps","data"]}\n' });
    const view = browser.frameLocator(tabFrame('config.json')).frameLocator('iframe');
    await app.open(explorerPath(join(root, 'config.json')));
    await view.getByText('"maps"').waitFor();

    await agent.act('collapse the {key} array in the JSON tree', { params: { key: 'tags' } });

    await expect(view.getByText('"maps"')).toBeHidden();
    await expect(view.getByText('"data"')).toBeHidden();
    await expect(view.getByText('"tags"')).toBeVisible();
    await expect(view.getByText('"owner"')).toBeVisible();
  });
});
