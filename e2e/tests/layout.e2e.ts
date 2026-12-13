// Layout regressions in the shell: where things sit, which a visibility check
// cannot see (geometry.ts). Every test opens the side panel's new chat with a
// plain click on the rail's New task: it puts the run's workspace folder in
// the URL (`_right=chat:<dir>:`), which differs every run (e2e/CLAUDE.md).
import { describe, expect } from 'e2e';
import { expectAligned, expectInside, expectNoOverlap } from './geometry.ts';
import { test } from './fixtures.ts';

/** The side panel's floor and default width (shell/workspace/panel-width.ts). */
const PANEL_MIN_W = 380;
const PANEL_DEFAULT_W = 480;

describe('Side panel layout', () => {
  // #2848: dragged to its minimum width, the panel's composer row overflowed
  // the card, the mic past its edge and Send out of view.
  test('dragged to its narrowest, the panel composer keeps Send in the card', async ({ app, browser, screen }) => {
    const panel = screen.getByRole('complementary', 'Side panel');
    const seam = screen.getByRole('separator', 'Drag to resize the panel');
    const card = browser.locator('.ws-panel form.c-composer');
    // Model and Send are never dropped by the fit ladder; the mic, the
    // paperclip and the Effort pill may be, depending on the fonts.
    const model = panel.getByRole('combobox', 'Model');
    const send = panel.getByRole('button', 'Send');
    // The panel's width is the layout document's `workspace.rightWidth`: served
    // at the default here, whatever the shared server holds, and the drag's
    // write of it is kept off the server.
    await browser.route({ method: 'GET', url: /\/api\/ui-layout$/ }, async (route) => {
      const { layout } = (await (await route.fetch()).json()) as { layout: Record<string, unknown> | null };
      await route.fulfill({ json: { exists: true, layout: { ...layout, workspace: { rightWidth: PANEL_DEFAULT_W } } } });
    });
    await browser.route({ method: 'PUT', url: /\/api\/ui-layout$/ }, (route) => route.fulfill({ json: { ok: true } }));
    await app.open('/home');
    await screen.getByRole('complementary', 'Claude').getByRole('button', 'New task').click();
    await send.waitFor();

    // A pointer drag, as the bug was met: the row shrinks from the full rung
    // it had at the default width. It ends 30px past the floor, well short of
    // the floor less CLOSE_UNDER (60px), where a drag shuts the panel.
    const from = (await seam.boundingBox())!;
    const { x, width } = (await panel.boundingBox())!;
    const right = x + width;
    const y = from.y + from.height / 2;
    await browser.mouse.move(from.x + from.width / 2, y);
    await browser.mouse.down();
    for (let step = 1; step <= 5; step++) await browser.mouse.move(from.x + ((right - PANEL_MIN_W + 30 - from.x) * step) / 5, y);
    await browser.mouse.up();

    await expect.poll(async () => (await panel.boundingBox())?.width, { timeout: 10_000 }).toBe(PANEL_MIN_W);
    await expectInside(send, card, { timeout: 10_000 });
    await expectInside(model, card);
  });

  // #2816: on a row too narrow for the tabs and the panel side by side, the
  // panel became a 380px drawer over the tabs' right part, half a page showing
  // beside a chat that could not be resized.
  test('in a narrow window the panel covers the whole page up to the rail', async ({ app, browser, screen }) => {
    const panel = screen.getByRole('complementary', 'Side panel');
    const rail = screen.getByRole('complementary', 'Claude');
    // Less the two rails, 720px leaves less than the tabs' 320px plus the
    // panel's 380px, whatever the left sidebar's state.
    await browser.setViewport({ width: 720, height: 900 });
    await app.open('/home');

    await rail.getByRole('button', 'New task').click();

    await panel.getByRole('button', 'Send').waitFor();
    await expectInside(browser.locator('iframe[title="Home"]'), panel, { timeout: 10_000 });
    await expectNoOverlap(panel, rail);
  });

  // #2677: the right rail's panel toggle sat lower than the panel head beside
  // it, and every column's head ended on its own line.
  test("the panel head shares one header line with both rails and the tab strip", async ({ app, screen }) => {
    const panel = screen.getByRole('complementary', 'Side panel');
    const rail = screen.getByRole('complementary', 'Claude');
    const toggle = rail.getByRole('button', 'New task');
    await app.open('/home');

    await toggle.click();

    // Fixed-size controls only (no text boxes), so no font moves a centre.
    await expectAligned(
      'center',
      [
        screen.getByRole('navigation').getByRole('link', 'Home'),
        panel.getByRole('button', 'Hide the Claude panel'),
        panel.getByRole('button', 'More options'),
        toggle,
      ],
      { timeout: 10_000 },
    );
    await expectAligned('bottom', [screen.getByRole('tablist', 'Pages'), panel.getByRole('group', 'Task header')]);
  });
});
