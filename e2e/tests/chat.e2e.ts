// The chat panel against a scripted `claude` (tests/chat-helpers.ts): each test
// scripts the turn the fake plays in its seeded folder, so no model runs and
// no API key is needed.
import { describe, expect } from 'e2e';
import { taskStatus, test } from './chat-helpers.ts';

const PROMPT = 'Summarise the notes in this folder';

describe('Chat turn endings', () => {
  // #2796: Claude Code marks a turn the model finished `is_error` when auto
  // mode left tool calls unchecked; the chat showed the reply itself as the error.
  test('a finished turn flagged by auto mode reports the skipped actions as its error', async ({
    agent,
    screen,
    seedFolder,
    fakeClaude,
    openChat,
  }) => {
    const notice =
      'Auto mode could not check some actions Claude tried, so they did not run: Bash (2 calls). ' +
      'To run them, try again or use another permission mode.';
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    fakeClaude.script(folder, [
      [
        { text: 'The notes hold one heading.\n\n- first point\n- second point' },
        // The result row of #2796's own test, the shape it checked against real out.jsonl rows.
        {
          result: {
            is_error: true,
            terminal_reason: 'completed',
            errors: [`${notice} [auto_mode_unchecked]`],
          },
        },
      ],
    ]);
    const panel = screen.getByRole('complementary', 'Side panel');
    await openChat(folder);

    // The goal stops before Send: Send puts the new session's id in the URL.
    await agent.act('in the side panel, write {prompt} as the message', { params: { prompt: PROMPT } });
    await panel.getByRole('button', 'Send').click();

    // Before the fix this row held the reply ("The notes hold one heading. …").
    await expect(panel.getByText(notice, { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByText('[auto_mode_unchecked]', { exact: false })).toBeHidden();
  });
});

describe('Question card', () => {
  // #2801: the card sent a multi-select answer in click order; the server
  // accepts only option order, so it was refused as "✗ Not answered".
  test('a multi-select answer ticked out of order is accepted', async ({
    agent,
    screen,
    seedFolder,
    fakeClaude,
    openChat,
  }) => {
    const question = 'Which sections should the summary cover?';
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    fakeClaude.script(folder, [
      [
        { text: 'One question first.' },
        {
          ask: [
            {
              question,
              header: 'Sections',
              multiSelect: true,
              options: [
                { label: 'Goals', description: 'What the notes aim for' },
                { label: 'Risks', description: 'What could go wrong' },
                { label: 'Timeline', description: 'When things happen' },
              ],
            },
          ],
        },
        { text: 'Covering the goals and the timeline.' },
      ],
    ]);
    const panel = screen.getByRole('complementary', 'Side panel');
    await openChat(folder);
    await agent.act('in the side panel, write {prompt} as the message', { params: { prompt: PROMPT } });
    await panel.getByRole('button', 'Send').click();
    await panel.getByText(question, { exact: true }).last().waitFor({ timeout: 15_000 });

    // Plain clicks, in this order on purpose: the bug shows only when a later
    // option is ticked first, and the route now holds the run's id
    // (`run=<date>-<hex>`), which a recorded goal would never replay from.
    // The labels, not the boxes: a decoration over each box takes the click.
    await panel.getByText('Timeline', { exact: true }).click();
    await panel.getByText('Goals', { exact: true }).click();
    await panel.getByRole('button', 'Send answer').click();
    await panel.getByText('Covering the goals and the timeline.').waitFor({ timeout: 15_000 });
    // The finished reply folds its steps, the answered card among them, under
    // a "Worked …" button whose name carries the turn's duration.
    await panel.getByRole('button', /^Worked\b/).click();

    await expect(panel.getByText('✓ Answered')).toBeVisible();
    await expect(panel.getByText('Goals, Timeline', { exact: true })).toBeVisible();
    await expect(panel.getByText('✗ Not answered')).toBeHidden();
    expect(fakeClaude.log(folder).filter((row) => row.answers || row.denied)).toEqual([
      { answers: { [question]: 'Goals, Timeline' } },
    ]);
  });
});

describe('Usage limit', () => {
  const LIMIT_TITLE = 'Your Claude usage limit was reached';

  // #2818: newer CLIs word the limit "You've hit your 5-hour limit"; no matcher
  // knew it, so the chat drew "Something went wrong" with no Retry now. And a
  // turn the CLI resumed by itself (a background job's wake, no user bubble)
  // left the limit card over the streaming reply until that turn ended: only
  // errors above the last user bubble were cleared.
  test('a 5-hour limit shows the limit card, and a turn Claude resumes by itself clears it', async ({
    agent,
    screen,
    seedFolder,
    fakeClaude,
    openChat,
  }) => {
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    fakeClaude.script(folder, [
      [{ background: 'Build the notes index' }, { text: 'Indexing first.' }],
      [
        { limit: "You've hit your 5-hour limit · resets {reset}", resetsIn: 2 * 3600 },
        // The first turn's job finishes and wakes the model, past the limit,
        // once the test has seen the card.
        { hold: 'wake' },
        { wake: 'Build the notes index' },
        { text: 'The index is built; carrying on with the summary.' },
        // Still running while the test looks: the card must go before the turn ends.
        { hold: 'end' },
      ],
    ]);
    const panel = screen.getByRole('complementary', 'Side panel');
    await openChat(folder);
    await agent.act('in the side panel, write {prompt} as the message', { params: { prompt: PROMPT } });
    await panel.getByRole('button', 'Send').click();
    await panel.getByText('Indexing first.').waitFor({ timeout: 15_000 });
    await panel.getByRole('combobox', 'Reply to Claude…').fill('Now the summary');
    await panel.getByRole('button', 'Send').click();

    await expect(panel.getByText(LIMIT_TITLE)).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByRole('button', 'Retry now')).toBeVisible();
    await expect(panel.getByText('Something went wrong')).toBeHidden();
    fakeClaude.release(folder, 'wake');

    await panel.getByText('The index is built; carrying on with the summary.').waitFor({ timeout: 20_000 });
    await expect(panel.getByText(LIMIT_TITLE)).toBeHidden({ timeout: 10_000 });
  });

  // #2684: Retry now runs a turn while the comeback stays booked until a reply
  // retires it, and the chat shut the box as "Paused until your usage limit
  // resets…" over that running turn. And the task then sat on In progress for
  // good: a background agent from before the limit kept writing after the
  // retry's result, and its rows (and its permission_check_status pings) read
  // as the main turn reopening, so the turn was never recorded as done.
  test('Retry now after a usage limit is not drawn as paused and runs to Done', async ({
    agent,
    app,
    screen,
    seedFolder,
    fakeClaude,
    openChat,
  }) => {
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    fakeClaude.script(folder, [
      [
        { subagent: 'Check the runs' },
        { limit: "You've hit your 5-hour limit · resets {reset}", resetsIn: 2 * 3600 },
      ],
      [
        // The retry runs until the test has looked at the composer.
        { hold: 'retry' },
        { text: 'Back on it: the notes hold one heading.' },
        { result: {} },
        { subagentWork: 'Check the runs', jobs: ['Poll runs'], permissionCheck: true },
        // The session stays up with the agent's rows after the result.
        { hold: 'end' },
      ],
    ]);
    const panel = screen.getByRole('complementary', 'Side panel');
    await openChat(folder);
    await agent.act('in the side panel, write {prompt} as the message', { params: { prompt: PROMPT } });
    await panel.getByRole('button', 'Send').click();
    await panel.getByText('Your Claude usage limit was reached').waitFor({ timeout: 15_000 });

    await panel.getByRole('button', 'Retry now').first().click();

    // The retry reached the fake (the opening prompt, then the comeback's
    // message) and is running there. The chat may not adopt it (the
    // scheduler can run it), so the Stop button is not waited on.
    await expect.poll(() => fakeClaude.log(folder).filter((row) => row.user).length, { timeout: 15_000 }).toBe(2);
    await expect.poll(() => taskStatus(app.baseUrl, folder), { timeout: 15_000 }).toBe('in_progress');
    await expect(panel.getByRole('combobox', 'Reply to Claude…')).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByRole('combobox', 'Paused until your usage limit resets…')).toBeHidden();
    fakeClaude.release(folder, 'retry');

    // The server's verdict, which the stuck turn never reached. (The reply's
    // bubble is not waited on: a reply right after a limit-ended turn is
    // dropped from the live chat, a separate bug.)
    await expect.poll(() => taskStatus(app.baseUrl, folder), { timeout: 20_000 }).toBe('done');
  });
});

describe('Background subagent', () => {
  // #2689: a background subagent's own shells land top-level in out.jsonl, and
  // the live chat drew a notice for each one ("Poll runs", ...) above its card.
  // The reloaded chat never had them, so this looks while the run is live.
  test("a background subagent's shell notices stay out of the main chat", async ({
    agent,
    screen,
    seedFolder,
    fakeClaude,
    openChat,
  }) => {
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    fakeClaude.script(folder, [
      [
        { text: 'Starting a helper to check the runs.' },
        { subagent: 'Check the runs' },
        { subagentWork: 'Check the runs', jobs: ['Poll runs', 'Read the run log'] },
        { background: 'Build the notes index' },
        { text: 'Both are running.' },
        { result: {} },
        // The main thread's own job finishing does draw a notice: the anchor.
        { wake: 'Build the notes index' },
        { text: 'The index is built.' },
        { hold: 'end' },
      ],
    ]);
    const panel = screen.getByRole('complementary', 'Side panel');
    await openChat(folder);
    await agent.act('in the side panel, write {prompt} as the message', { params: { prompt: PROMPT } });
    await panel.getByRole('button', 'Send').click();

    await panel.getByText('The index is built.').waitFor({ timeout: 20_000 });
    await expect(
      panel.getByText('Background command "Build the notes index" completed (exit code 0)').first(),
    ).toBeVisible();
    await expect(panel.getByText('Poll runs', { exact: true })).toBeHidden();
    await expect(panel.getByText('Read the run log', { exact: true })).toBeHidden();
  });
});
