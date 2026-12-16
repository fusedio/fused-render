// The AI Models page's tabs. Nothing here downloads a model or starts an
// engine. The page is shown an empty model cache and a fixed catalog (`offlineModels`), so what it
// lists never depends on the machine; the checks stay on each tab's own
// controls, not on which models it names.
//
// No Engines tab test: it lists the engines of this platform (MLX on Apple
// Silicon) and a row per cached model, from /api/prefs, so its recording would
// never replay on another machine.
import { describe, expect } from 'e2e';
import { AI_MODELS_FRAME, test } from './home-helpers.ts';

type Shows = { role: 'heading' | 'combobox' | 'group'; name: string };

const TABS: { tab: string; shows: Shows }[] = [
  { tab: 'Models', shows: { role: 'heading', name: 'Text generation' } },
  { tab: 'Benchmark', shows: { role: 'combobox', name: 'Capability' } },
  { tab: 'Usage', shows: { role: 'group', name: 'Time range' } },
];

describe('AI Models page', () => {
  test.for(TABS)('the $tab tab shows its own content', async ({ tab, shows }, { app, agent, browser, offlineModels }) => {
    void offlineModels;
    const page = browser.frameLocator(AI_MODELS_FRAME);
    await app.open('/ai-models/playground');
    await page.getByRole('tab', 'Playground', { selected: true }).waitFor();

    await agent.act('open the {tab} tab of the AI Models page', { params: { tab } });

    await expect(page.getByRole('tab', tab)).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('tab', 'Playground')).toHaveAttribute('aria-selected', 'false');
    // The Models tab reads the model catalog first ("Reading the model catalog…").
    await expect(page.getByRole(shows.role, shows.name)).toBeVisible({ timeout: 30_000 });
  });
});
