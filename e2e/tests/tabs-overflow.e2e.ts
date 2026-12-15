// More tabs than the bar holds (D1687): the window's own tabs scroll sideways
// once they are down to their floor, and the shown tab is always in view —
// inside the strip's run, clear of the chevron beside the +. Plain locator
// steps and geometry reads only: nothing here is recorded.
import { describe, expect } from 'e2e';
import { test } from './explorer-helpers.ts';

/** Where the shown tab stands against the run that scrolls and the chevron. */
function shownTabPlace() {
  const run = document.querySelector('.ws-strip-run') ?? document.querySelector('.ws-strip');
  const tab = document.querySelector('.ws-tab.is-active');
  const chevron = document.querySelector('.ws-strip-search');
  if (!run || !tab) return { inRun: false, clearOfChevron: false, label: '' };
  const r = run.getBoundingClientRect();
  const t = tab.getBoundingClientRect();
  const c = chevron && getComputedStyle(chevron).display !== 'none' ? chevron.getBoundingClientRect() : null;
  return {
    inRun: t.left >= r.left - 0.5 && t.right <= r.right + 0.5,
    clearOfChevron: !c || t.right <= c.left + 0.5 || t.left >= c.right - 0.5,
    // The tab's whole title is its caption (`data-hint`), not a `title` (D1688).
    label: tab.getAttribute('data-hint') ?? '',
  };
}

describe('Tabs overflow', () => {
  test('the shown tab stays in view when the tabs overflow', async ({ app, browser, screen, seedFolder }) => {
    const names = Array.from({ length: 40 }, (_, i) => `f${String(i + 1).padStart(2, '0')}`);
    const root = seedFolder(Object.fromEntries(names.map((n) => [`${n}/a.txt`, 'x'])));
    const urls = names.map((n) => `/explorer/view${root}/${n}`);
    await browser.setViewport({ width: 900, height: 800 });
    // Home, then forty folder tabs; the last one is shown.
    const tabsParam = ['/home', ...urls].map((u, i) => (i === urls.length ? '.' : encodeURIComponent(u))).join(',');
    await app.open(`${urls[urls.length - 1]}?_tabs=${tabsParam}`);
    const tabs = screen.getByRole('tablist', 'Pages');
    await expect(tabs.getByRole('tab', 'f40')).toHaveAttribute('aria-selected', 'true');

    expect(await browser.evaluate(shownTabPlace)).toEqual({ inRun: true, clearOfChevron: true, label: 'f40' });

    // Picked from the tab search, the first tab is scrolled back into view.
    await screen.getByRole('button', 'Search tabs').click();
    const field = screen.getByRole('dialog', 'Search tabs').getByRole('combobox', 'Search tabs');
    await field.fill('f01');
    await field.press('Enter');
    await expect(tabs.getByRole('tab', 'f01')).toHaveAttribute('aria-selected', 'true');
    expect(await browser.evaluate(shownTabPlace)).toEqual({ inRun: true, clearOfChevron: true, label: 'f01' });

    // A narrower window keeps it in view too.
    await tabs.getByRole('tab', 'f01').press('End');
    // At their floor the other tabs show no title, so they have no name:
    // f40 is the last of the 41 (Home first).
    await tabs.getByRole('tab').nth(40).press('Enter');
    await browser.setViewport({ width: 600, height: 800 });
    await expect(tabs.getByRole('tab', 'f40')).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => browser.evaluate(shownTabPlace)).toEqual({ inRun: true, clearOfChevron: true, label: 'f40' });
  });
});
