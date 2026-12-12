// The chat panel on transcripts of an exact shape: a turn held open for a
// message sent mid-run, a long conversation, a reply that opens with a list,
// a reply that lands while the reader is away, a run woken after it answered.
// Real Claude cannot produce these on demand, so each test scripts its turns
// on the fake `claude` (tests/chat-helpers.ts). After Send every step is a
// plain locator call: the route holds the session and run ids.
import { describe, expect } from 'e2e';
import type { Browser } from '@e2e-dev/web';
import { createTask, taskStatus, test } from './chat-helpers.ts';
import { expectNoOverlap } from './geometry.ts';

const PROMPT = 'Summarise the notes in this folder';

/** The seen mark the layout store holds for `session` (ui/chatSeen.ts). */
async function chatSeen(baseUrl: string, session: string): Promise<string | undefined> {
  const { layout } = (await (await fetch(new URL('/api/ui-layout', baseUrl))).json()) as {
    layout?: { chatSeen?: Record<string, string> };
  };
  return layout?.chatSeen?.[session];
}

/**
 * Where the panel's chat is scrolled: `scroll`, and `turn`, which of your
 * messages (1-based) a rail jump has landed at the top, or 0 while none sits
 * there. A jump puts the message's top 24 px under the log's top
 * (chat-rail.ts TARGET_OFFSET, give or take its 4 px NAV_SLACK).
 */
function railView(browser: Browser): Promise<{ turn: number; scroll: number }> {
  return browser.evaluate(() => {
    const port = document.querySelector('[aria-label="Side panel"] .chat-logwrap');
    if (!port) return { turn: 0, scroll: -1 };
    const top = port.getBoundingClientRect().top;
    const users = Array.from(port.querySelectorAll('.chat-log > .turn.user'));
    const i = users.findIndex((u) => Math.abs(u.getBoundingClientRect().top - top - 24) <= 4);
    return { turn: i + 1, scroll: port.scrollTop };
  });
}

describe('Chat transcript', () => {
  // #2739: a message sent while Claude was using tools was drawn below
  // everything Claude did after reading it (live only; a reload fixed it).
  test('a message sent while Claude works stays above the replies that came after it', async ({
    agent,
    screen,
    seedFolder,
    fakeClaude,
    openChat,
  }) => {
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    const followUp = 'Also count the files';
    const reply = 'There is one file: notes.md.';
    fakeClaude.script(folder, [
      [
        { text: 'Looking at the folder.' },
        { tool: 'Bash', input: { command: 'ls', description: 'List files' }, output: 'notes.md' },
        // The CLI hands a message sent now to the model with the next tool
        // results: its echo comes straight after this tool_result (#2739).
        { wait: true },
        { tool: 'Bash', input: { command: 'cat notes.md', description: 'Read notes' }, output: '# Notes' },
        { text: reply },
        // Held open until teardown: the bug showed only while the turn ran.
        { wait: true },
      ],
    ]);
    const panel = screen.getByRole('complementary', 'Side panel');
    const box = panel.getByRole('combobox', 'Reply to Claude…');
    await openChat(folder);
    await agent.act('in the side panel, write {prompt} as the message', { params: { prompt: PROMPT } });
    await panel.getByRole('button', 'Send').click();
    await panel.getByRole('button', /^Ran List files/).waitFor({ timeout: 15_000 });

    // While a turn runs the composer has Stop, not Send: Enter sends.
    await box.fill(followUp);
    await box.press('Enter');
    await panel.getByText(reply, { exact: true }).waitFor({ timeout: 15_000 });

    const sent = panel.getByText(followUp, { exact: true });
    await expect(panel.getByRole('button', 'Stop')).toBeVisible();
    await expect(async () => {
      const [msg, tool, text] = await Promise.all([
        sent.boundingBox(),
        panel.getByRole('button', /^Ran Read notes/).boundingBox(),
        panel.getByText(reply, { exact: true }).boundingBox(),
      ]);
      expect(msg!.y + msg!.height).toBeLessThanOrEqual(tool!.y);
      expect(msg!.y + msg!.height).toBeLessThanOrEqual(text!.y);
    }).toPass({ timeout: 10_000 });
  });

  // #2738: Previous/Next took "current" to be the turn below the one a jump
  // had just landed on, so Next skipped a turn and Previous re-targeted the
  // turn already at the top.
  test("the rail's Next and Previous move one turn per press", async ({
    agent,
    browser,
    screen,
    seedFolder,
    fakeClaude,
    openChat,
  }) => {
    const turns = 7;
    const answer = (n: number) =>
      `Answer ${n}.\n\nThe first paragraph of answer ${n}, which runs over a line in the panel.\n\n` +
      `The second paragraph of answer ${n}, which also runs over a line in the panel.`;
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    // Each exchange is shorter than the log, so the next message is in view
    // after a jump: the case the old "current" rule got wrong.
    fakeClaude.script(folder, Array.from({ length: turns }, (_, i) => [{ text: answer(i + 1) }]));
    const panel = screen.getByRole('complementary', 'Side panel');
    const box = panel.getByRole('combobox', 'Reply to Claude…');
    await openChat(folder);
    await agent.act('in the side panel, write {prompt} as the message', { params: { prompt: 'Question 1' } });
    await panel.getByRole('button', 'Send').click();
    await panel.getByText('Answer 1.', { exact: true }).waitFor({ timeout: 15_000 });
    for (let n = 2; n <= turns; n++) {
      await box.fill(`Question ${n}`);
      await panel.getByRole('button', 'Send').click();
      await panel.getByText(`Answer ${n}.`, { exact: true }).waitFor({ timeout: 15_000 });
    }
    // Start from the first message (the rail strip's own jump, by keyboard):
    // the turns near the end all land on the scroll end, and how many do
    // depends on the fonts.
    const strip = panel.getByRole('button', /^Jump to message: /);
    await strip.focus();
    await strip.press('Home');
    await strip.press('Enter');
    await expect.poll(async () => (await railView(browser)).turn, { timeout: 10_000 }).toBe(1);

    const landed: number[] = [];
    for (const press of ['Next turn', 'Next turn', 'Previous turn']) {
      const { turn: before } = await railView(browser);
      await panel.getByRole('button', press).click();
      // Note where the jump comes to rest: on another message, the scroll
      // unchanged since the last read (a smooth scroll passes other
      // messages on its way).
      let scroll = -1;
      let rest = 0;
      await expect
        .poll(async () => {
          const view = await railView(browser);
          rest = view.scroll === scroll && view.turn !== before ? view.turn : 0;
          scroll = view.scroll;
          return rest;
        }, { timeout: 10_000 })
        .toBeGreaterThan(0);
      landed.push(rest);
    }

    expect(landed).toEqual([2, 3, 2]);
  });

  // #2696: the mark is a float, which moves a list's lines but not its
  // bullets, so it sat on the first bullet of a reply that opens with a list.
  test("Claude's mark stands beside a reply that opens with a list", async ({
    agent,
    screen,
    seedFolder,
    fakeClaude,
    openChat,
  }) => {
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    fakeClaude.script(folder, [[{ text: '- The goals come first.\n- The risks come second.' }]]);
    const panel = screen.getByRole('complementary', 'Side panel');
    await openChat(folder);
    await agent.act('in the side panel, write {prompt} as the message', { params: { prompt: PROMPT } });
    await panel.getByRole('button', 'Send').click();
    await panel.getByText('The goals come first.', { exact: true }).waitFor({ timeout: 15_000 });

    // The whole list, not its first item: the bullet stands in the list's
    // left padding, outside the item's box.
    await expectNoOverlap(panel.getByRole('button', 'Collapse reply'), panel.getByRole('list'));
  });

  // #2613: a one-message session opened after its reply landed drew the NEW
  // rule at the very top, above the only message, where it separates nothing.
  test('a reply that landed while you were away draws no NEW rule above the only message', async ({
    agent,
    app,
    browser,
    screen,
    seedFolder,
    fakeClaude,
    openChat,
  }) => {
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    const reply = 'The notes hold one heading.';
    // The reply waits until the reader has left the chat.
    fakeClaude.script(folder, [[{ hold: 'reply' }, { text: reply }]]);
    const panel = screen.getByRole('complementary', 'Side panel');
    await openChat(folder);
    await agent.act('in the side panel, write {prompt} as the message', { params: { prompt: PROMPT } });
    await panel.getByRole('button', 'Send').click();
    // A new chat's route gains its session id once the run has started.
    await browser.waitForURL(/session_id%3D[0-9a-f-]{36}/, { timeout: 15_000 });
    const chat = new URL(await browser.url());
    const session = /session_id=([0-9a-f-]{36})/.exec(decodeURIComponent(chat.search))![1];
    // Seen with the message sent and no reply yet (ui/chatSeen.ts `1:0:0`).
    await expect
      .poll(() => chatSeen(app.baseUrl, session), { timeout: 10_000 })
      .toBe('1:0:0');
    await app.open('/tasks?view=list');
    fakeClaude.release(folder, 'reply');
    await expect.poll(() => taskStatus(app.baseUrl, folder), { timeout: 30_000 }).toBe('done');

    await app.open(chat.pathname + chat.search);
    await panel.getByText(reply, { exact: true }).waitFor({ timeout: 15_000 });

    await expect(panel.getByRole('separator', 'New messages')).toBeHidden();
  });

  // #2608: Claude answered, its run ended, and a background task woke it in
  // the same exchange; the short line it wrote then was taken for the answer
  // and the real one was folded away under "Worked for".
  test('an answer given before a background task woke Claude stays out of the fold', async ({
    agent,
    app,
    browser,
    screen,
    seedFolder,
    fakeClaude,
    openChat,
  }) => {
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    const answer = 'The notes hold one heading.';
    const after = 'The background check finished.';
    fakeClaude.script(folder, [
      [
        { text: answer },
        { result: {} },
        // The run ends above; a background shell finishing wakes it again.
        { wake: { summary: 'Background command "pytest -q" completed (exit code 0)', status: 'completed' } },
        { text: after },
        { result: {} },
      ],
    ]);
    const panel = screen.getByRole('complementary', 'Side panel');
    await openChat(folder);
    await agent.act('in the side panel, write {prompt} as the message', { params: { prompt: PROMPT } });
    await panel.getByRole('button', 'Send').click();
    await panel.getByText(after, { exact: true }).waitFor({ timeout: 15_000 });
    await expect.poll(() => taskStatus(app.baseUrl, folder), { timeout: 30_000 }).toBe('done');

    // Reopened, the chat draws the settled exchange from the transcript.
    const chat = new URL(await browser.url());
    await app.open(chat.pathname + chat.search);
    await panel.getByText(after, { exact: true }).waitFor({ timeout: 15_000 });

    // The fold is closed, and the answer is outside it.
    await expect(panel.getByRole('button', /^Worked\b/)).toHaveAttribute('aria-expanded', 'false');
    await expect(panel.getByText(answer, { exact: true })).toBeVisible();
  });
});

// The fake holds the echo of the task's first message, as the real CLI does
// while it boots (agent.py `_first_turn_pending`), but for long enough to see.
// Real Claude echoes within a second or two, before the chat could attach.
describe('A task opened while its first message is still unechoed', () => {
  // #2628: a chat attaching to a run the scheduler started drew the opener
  // with no inbox id, so the same words also stood in the queued strip.
  test('shows the first message once, not again as queued', async ({ app, browser, screen, seedFolder, fakeClaude }) => {
    const title = 'Opener check';
    const folder = seedFolder({ 'notes.md': '# Notes\n' });
    const panel = screen.getByRole('complementary', 'Side panel');
    const tasksPage = browser.frameLocator('iframe[title="Tasks"]');
    // Cut short by the fixture's teardown; the asserts all land inside it.
    fakeClaude.script(folder, [[{ echoAfter: 60 }, { text: 'Done.' }, { result: {} }]]);
    await createTask(app.baseUrl, { title, prompt: PROMPT, target: folder });
    await app.open('/tasks?view=list');

    // A plain click: opening a task puts its session id in the URL.
    await tasksPage.getByRole('link', title).click();

    await panel.getByText(PROMPT, { exact: true }).first().waitFor({ timeout: 15_000 });
    await expect(panel.getByText(PROMPT, { exact: true })).toHaveCount(1);
    await expect(panel.getByRole('list', 'Queued messages')).toHaveCount(0);
    // Still inside the held echo: the turn has not played.
    await expect(panel.getByText('Done.', { exact: true })).toHaveCount(0);
  });
});
