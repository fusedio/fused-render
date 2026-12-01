# Claude chat: one "Worked for" fold, quiet tool rows, subagent cards, link icons

Build spec. Leave this file UNTRACKED (do not commit it). Paths are relative to
`frontend/src/apps/claude/` unless they start with `frontend/` or `fused_render/`.
CSS = `styles/transcript.css`. Line numbers are from origin/main 68ae16bc6, so they may drift.

Reference implementation: T3 Code, cloned (read-only) at
/private/tmp/claude-501/-Users-iamsdas-Work-fused-render/d4db12a8-345f-448e-ada6-3c19f1151a06/scratchpad/t3code
(`apps/web/src/components/chat/`: `MessagesTimeline.logic.ts` buildTurnFolds ~1100-1300 and the live
tail ~1729-1830, `WorkLog.tsx`, `TimelineWorkEntryRow*.ts(x)`, `V2LifecycleRow.tsx` SubagentTimelineLink
448-602, `MarkdownExternalLink.tsx`, `MarkdownFileLink.tsx`; CSS `apps/web/src/index.css` live-tool-shine 578-605).
Borrow the ideas and values. Do not copy code wholesale and do not add their dependencies.

User goals, in their own words: tool calls and subagents "just get lost after done", they "take a good amount
of space when running", and "2 levels of hiding of responses feels odd". The user picked the four parts below.
The avatar column STAYS.

---

## Part 1: one fold per exchange, replacing both current folds

### Remove
1. **Whole-reply fold.**
   - `ui/Turn.tsx:368-375`, `:407-426` (the avatar `.dot` as a toggle button), `:442-484`, `collapsedLine` `:630-653`, `isOneLiner` `:575-593`, `delink` `:665-670`.
   - `ui/Transcript.tsx:969-1006` (fold seeding on restore), `onToggleCollapse` `:1008`, `onOpenReply` `:1037-1057` (a click on a user bubble toggling the replies under it), fold state types `:1604`.
   - The avatar `.dot` stays as a plain, non-interactive decoration.
   - The "unanswered notices" path (`Turn.tsx:379-381`, `:513-526`) only exists to beat the fold. Keep the notices rendering normally. Remove only the fold-specific plumbing.
2. **Run fold ("show more" / "show less").**
   - `ui/RunTrigger.tsx` usage in the transcript.
   - `seatTriggers`, `protocol/segments.ts:260-315`.
   - `leadSplit` / `LEAD_NOT_PROSE`, `segments.ts:353-403`.
   - The run-trigger half of `groupCollapsibles`, `segments.ts:164-219`.
   - `ui/SegmentView.tsx:176-181`, `:244-247`, `:352-363`, `:394-396`.
   - CSS `:474-498`: `.is-bare`, `.has-trigger`, `.is-lead`, `.is-rest`, and the trigger portal styles.
   - KEEP `RunTrigger` itself if `ui/AgentPeekLog.tsx:33-53` still uses it for the prompt clamp.
3. **The `.turn-worked` footer** (`Turn.tsx:527-531`, CSS `:563-571`). Part 1's fold row replaces it.

### Add: the "Worked for" fold
- An **exchange** is all assistant turns between one user turn and the next.
- Once an exchange is settled (nothing streaming, no active run in it), everything in it is hidden behind ONE fold row, **except**:
  - **the final answer**: the trailing contiguous text segments of the exchange's last assistant turn, i.e. the prose after the last tool, thinking or notice segment;
  - subagent cards (Part 3), which always stay visible;
  - open or unanswered permission, question or plan cards, and unanswered notices;
  - ViewCards, artifact rows and other "resource" cards that are not collapsible today (`viewCardOf`, `segments.ts:126-130`).
- **What the fold hides**, kept in original order: earlier prose ("commentary" before tools), tool rows, thinking, resolved notices, and resolved cards parked under chips.
- **Placement.** The fold row sits immediately ABOVE the final answer. If there is no final answer (the exchange ended on a tool), the fold row is the last thing in the exchange. If nothing would be hidden, there is no fold row.
  - This removes the "avatar + blank line + right-aligned show more" bug class entirely.
- **Label**, with a chevron to the right of the label: `›` when closed, `⌄` when open.
  - "Worked for {duration}" when a duration is known, otherwise "Worked".
  - Duration comes from `workedForPlan`, `Transcript.tsx:1673-1699`. Keep that duration logic, but attach the result to the exchange's fold.
- **Look:**
  - text 13px, `var(--c-faint)`, hover to the normal text colour, tabular-nums;
  - a 1px hairline under the row (border colour at about 60% opacity);
  - padding about 4px 0 8px, full column width.
  - When open, the hidden content renders right below the row, and the final answer follows after it.
- **Open state.**
  - Default closed, including on restore and for live turns once they settle.
  - Per exchange, in transcript component state keyed by the exchange's first assistant turn id. No persistence needed.
  - Only one level: nothing inside the opened fold is folded again, except each tool row's own detail (Part 2).
- **Assistant turns with no visible content.** If an assistant turn in the exchange has everything hidden, do not render its avatar row at all. One avatar per exchange, on the first visible assistant content.
  - This is the case where the whole exchange is folded except the final answer. The avatar then sits beside the fold row.

### Add: the live tail while running
- While a turn streams, the trailing contiguous run of tool, thinking and notice segments renders as ONE "live row". Subagent cards are excluded and always render as cards.
- The live row shows only the latest running tool, or the latest one if none is running. It uses the Part 2 row look, with a muted "+N" count after the label when the run has N other entries.
- Clicking the live row toggles the full list for that run. The list:
  - is shown in a box with `max-height: min(18rem, 50vh)` and scrolls inside;
  - stays pinned to the bottom as entries are appended, unless the user scrolled up inside it;
  - has a small top fade.
- Prose that streams between runs renders normally.
- When the exchange settles, the whole thing collapses into the Part 1 fold.
- The working line (`ui/WorkingLine.tsx`, in `.chat-tailpin`) stays as is.

---

## Part 2: quiet tool rows (`ui/ToolChip.tsx`, `protocol/summaries.ts`, CSS ~1740-2047)

- **Row layout.**
  - `display:flex; align-items:center; gap:6px; min-height:24px`, 13px, normal weight (NOT bold), colour `var(--c-faint)`.
  - Single line with ellipsis (`min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap`).
  - Remove the `▶` marker, the `border-left` and the `padding-left:12px` from `.toolchip`.
- **Icon.** A 14px lucide-react icon (already a dependency), `stroke-width:2`, muted:

  | Tools | Icon |
  |---|---|
  | Read | `Eye` |
  | Edit, MultiEdit, Write, NotebookEdit | `SquarePen` |
  | Bash, BashOutput, KillShell | `Terminal` |
  | Grep, Glob, LS, ToolSearch | `Search` |
  | WebFetch, WebSearch | `Globe` |
  | Skill | `BookOpen` |
  | TodoWrite | `ListChecks` |
  | thinking blocks | `Brain` |
  | mcp tools and anything else | `Wrench` |

- **Labels.** Write a new pure function, e.g. `toolRowLabel(seg)` in `protocol/summaries.ts`, unit-tested. It returns past tense when settled and present participle when running:

  | Tool | Label |
  |---|---|
  | Read | `Read <path>` / `Reading <path>` |
  | Edit, MultiEdit | `Edited <path>` plus muted `+a −r` |
  | Write | `Wrote <path>` plus muted `+a` |
  | Bash | `Ran <description>` if a description is set, else `Ran $ <first line of command>` (`Running …` while running) |
  | Grep | `Searched for <pattern>` |
  | Glob | `Found files <pattern>` |
  | WebFetch | `Fetched <host>` |
  | WebSearch | `Searched the web: <query>` |
  | Skill | `Loaded skill <name>` |
  | TodoWrite | `Updated todos` |
  | Thinking | `Thought` / `Thinking` |

  - Paths under the session cwd show relative to it. Others keep the existing middle-ellipsis `PathLabel` behaviour.
- **MCP names.** Keep the precedence `expertToolLabel`, then `canvasToolLabel`, then a fallback.
  - Change the fallback (`prettyToolName`, `summaries.ts:87-92`) to `<server> · <tool>`.
  - Server: strip a leading `plugin_`, split on `_`, drop a segment that repeats the previous one, join with a space.
  - Tool: underscores become spaces.
  - Example: `mcp__plugin_context-mode_context-mode__ctx_execute` becomes `context-mode · ctx execute`. Unit-test this example.
- **States.**
  - **Running:** no spinner. The label gets a shimmer: a CSS background-clip:text gradient sweep, about 2.2s, `prefers-reduced-motion` turns it off. See T3 `live-tool-shine`.
  - **ok:** nothing extra.
  - **error:** the icon is tinted with the error colour and a small trailing `✕` appears.
  - Remove the `.chip-status` spinner and the empty green slot (CSS ~1981-1988, 2037-2047).
- **No status pills on tool rows.** Remove `ChipTaskInfo` and `.chip-task-status` from plain tool rows (`ToolChip.tsx:443-455`).
  - A backgrounded Bash with a `task_id` shows a muted trailing word `background` instead.
  - Agent and Task are now cards (Part 3).
- **Detail.**
  - Rows that have a body show a 12px chevron at the end of the row. It is visible on hover or focus, rotates 90° when open, and sits at opacity .7.
  - The body is today's `ChipBody` content (`ToolChip.tsx:224-263`), indented to line up under the label (about 20px), with `max-height:16rem; overflow:auto`.
- **Remove the `◆ skill · <name>` note turn.** That is `noteSkills`, `protocol/run-controller.ts:1525-1542`; the Skill row now says it. Leave the backend's `poll.skills` alone unless nothing else reads it.

---

## Part 3: subagent cards that stay (Agent/Task tool calls)

- `isAgentTool`, `protocol/tasks.ts:260-262`: these render as a card, not a tool row.
- **Card layout.**
  - Row: `display:flex; align-items:center; gap:10px; padding:6px 8px; border-radius:6px`, with a hover background (accent at about 20%). Full column width, `margin:4px 0`.
  - **Left:** a 24px round avatar (border, muted background) holding the Claude mark (`ui/ClaudeMark.tsx`) or lucide `Bot`.
    - An 8px status dot sits at top-right with a 2px ring in the page background colour.
    - Dot colours: info blue for running, starting or waiting; success green for done; error red for failed; muted for stopped or unknown.
  - **Middle**, `min-width:0`:
    - line 1 is the title, the Agent `description` (13px, weight 500, ellipsis);
    - line 2 is 12px muted, ellipsis.
    - Line 2 shows the result's first meaningful line when settled (the Agent tool_result text with markdown links reduced to their text, backticks and bullets removed, whitespace collapsed), or the latest progress or update text while running, or else the status word. Failed runs show line 2 in the error colour.
  - **Right**, muted 12px, tabular-nums:
    - the model short name (e.g. "Sonnet") if known;
    - a status word: "Running", "Finished", "Failed" or "Stopped";
    - then either a live elapsed timer while running or the finish time ("5:29 pm") when settled;
    - then a 14px `ChevronRight`.
- **No redundant status (user directive, overrides the "Right" bullet above).** The user pointed at today's Agent chip (spinner, "Build chat redesign", "general-purpose", `running` pill, "Sonnet 83.2k tokens · 112 tool uses") and said "the running chip is also useless since we have a spinner at the start". Exactly ONE status indicator per card, the avatar's status dot:
  - The dot pulses gently while running. Turn the pulse off under `prefers-reduced-motion`.
  - No status pill anywhere, and no status word while running. The right side shows only the live elapsed timer.
  - Once finished it shows the finish time ("5:29 pm") and nothing more.
  - Failed or stopped shows the word "Failed" or "Stopped" before the time, in the error or muted colour, because that is information the dot alone under-sells.
  - Drop the subagent type when it is `general-purpose`, since that is noise. Show other types as a muted word after the model.
  - Token and tool-use counts move to the card's hover `title`. They do not appear in the row.
- **One source of truth for status.** Use the task registry record when one exists (`taskFor`, `tasks.ts:250-257`; `subagentChipModel`, `:294-326`). Otherwise use the tool segment's status. Never show two disagreeing indicators. This fixes the spinner-next-to-"done" bug.
- **Click.**
  - Opens the existing agent peek overlay, the same handler the dock uses (`onPeekAgent`, `ClaudeChat.tsx:6730-6740`; plumb it down).
  - Where peek isn't available (nested inside another subagent, compact mode, no task id), clicking toggles the nested transcript inline. That is today's `.chat-subagent` nested `SegmentView` (`ToolChip.tsx:245-247`), rendered `unfolded`.
- **Visibility.** Cards are never hidden by the Part 1 fold, never pulled into the live row, and stay in place after finishing. This is the "lost after done" fix.
- The bottom dock (`ui/TasksPanel.tsx`) is unchanged.

---

## Part 4: link icons (`protocol/markdown.ts:83-97`, `ui/MarkdownView.tsx`, CSS)

Markdown renders through marked to an HTML string, so icons are inline SVG strings. Convert lucide icon nodes the way `frontend/src/platform/ui/IconPicker.tsx:118` `glyphIconSvg` does, or render lucide to static markup once at module load.

- **Local path links** (the branch that builds `/render?path=…`): prepend `<span class="c-link-ico c-ft-<token>" aria-hidden="true">svg</span>`. Pick the icon and token by extension:

  | Extensions | Icon | Token, light / dark |
  |---|---|---|
  | json, yaml, yml, toml | `Braces` | amber `#d47628` / `#ffa359` |
  | ts, tsx, js, jsx, mjs | `FileCode` | blue `#1a85d4` / `#69b1ff` |
  | py, ipynb | `FileCode` | `#3572a5` / `#7fb0e0` |
  | md, txt, rst | `FileText` | green `#3f9a4e` / `#6cc97b` |
  | html, css | `FileCode` | orange `#d4562a` / `#ff8a5c` |
  | png, jpg, jpeg, gif, svg, webp, tif, tiff | `Image` | purple `#8a5cd4` / `#b392ff` |
  | csv, tsv, parquet, xlsx, arrow | `Sheet` | teal `#1f9a8a` / `#5fd0c0` |
  | pdf | `FileText` | red `#c8433a` / `#ff7b70` |
  | zip, tar, gz | `FileArchive` | default colour |
  | trailing `/`, or a known directory | `Folder` | default colour |
  | anything else | `File` | default `#84848a` / `#adadb1` |

  - Colours are CSS custom properties with dark-mode overrides, following the theme convention in `chat.css`.
- **External http(s) links:**
  - Prepend `<img class="c-link-ico c-link-fav" src="https://<host>/favicon.ico" alt="" width="14" height="14" loading="lazy" referrerpolicy="no-referrer" data-host="<host>">`.
  - Use the site's own favicon. Do NOT use any third-party favicon service: that would send every viewed host to a third party.
  - Error handling: delegate an `error` listener in capture phase on the `MarkdownView` container. On error, replace the img with the lucide `Globe` svg span and add the host to a module-level `Set`. Links to hosts in the Set render the Globe directly. No inline `onerror` attributes.
- **CSS:** `.c-link-ico { display:inline-block; width:14px; height:14px; vertical-align:-0.15em; margin-inline-end:.25em }`, and the svg inside is `width:100%; height:100%`.
- Do not add icons to `linkifyPaths` inline-code paths, tool-row paths, or the folded line, which no longer exists.

---

## Part 2b: match T3 Code's tool-row and spacing values exactly (user directive, overrides Part 2 where they differ)
The user said: "refer t3 code for spacing and toolcall ui". They sent a T3 screenshot of an opened fold, showing a user bubble, then tool, thinking and tool rows, then prose, then a tool row. What it shows:
- **Row**:
  - 24px icon cell (`size-6`) holding a 16px lucide icon (`size-4 stroke-2`), muted;
  - `gap: 6px` between the icon and the label;
  - label at the SAME font size as prose (14px), muted (secondary-label colour), single-line ellipsis;
  - `min-height: 24px`, no vertical gap between consecutive rows.
- **Alignment.** The icon's left edge is flush with the prose's left edge, so rows are NOT indented relative to the prose.
- **Chevron.** A trailing `ChevronRight` (12px, opacity .7) is ALWAYS visible on rows that expand, right-aligned at the row end. It is not hover-only.
- **Thinking rows.** `Brain` icon. The label is the first line of the thinking text (a preview, ellipsis), not the word "Thought". It falls back to "Thinking" / "Thought" when there is no text.
- **MCP rows.** The label is just the tool name in Title Case (`ctx_execute` becomes "Ctx Execute"), with the server dropped. `expertToolLabel` and `canvasToolLabel` still take precedence. Replace the `<server> · <tool>` rule in Part 2 with this, and keep the raw name in the row's `title` tooltip.
- **Timestamp.** A short timestamp (e.g. "9:57 am", with a date prefix when it isn't today) sits muted and right-aligned on the FIRST row of each consecutive run of rows, using tabular-nums. Use the segment or turn timestamp if available; skip it if none is available.
- **Spacing:**
  - between a run of rows and adjacent prose: 8px;
  - prose paragraphs: `margin: 0.65rem 0`, 14px / line-height 1.625;
  - lists `padding-inline-start: 1.25rem` and `li + li { margin-top: .25rem }`;
  - headings `margin: 1.25rem 0 .5rem; font-weight: 600; line-height: 1.3`.
- **User bubble:**
  - `padding: 12px; border-radius: 16px`, keeping the current tail corner if there is one;
  - `max-width: 80%`;
  - 16px below the user turn before the assistant content.
- Look at T3's sources for exact values when unsure: `WorkLog.tsx` `useRowClassName` / `WorkLogLine`, `TimelineWorkEntryRow.tsx` ~645, `MessagesTimeline.tsx:1581-1612` (row paddings), `apps/web/src/index.css:1900-2056` (markdown), and `TimelineUserMessageRow.tsx` ~990 (bubble).

## Part 5: spacing touch-ups (CSS)
- `.turn { margin: 0 0 16px }`, was 20px (CSS:54-57).
- `.assistant p` margin `10px 0`, was 12px (CSS:2405-2408).
- Leave the 720px column and the avatar gutter alone.

---

## Part 6: user messages render as markdown (user request added mid-build)
- Today the user bubble prints `turn.text` raw (`ui/Turn.tsx:283-289`, the plain branch, plus the typed words inside `UserBubbleBody` and `UserWords`). Render the reader's typed words through the same `MarkdownView` the assistant uses, so `**bold**`, `code`, lists, fenced code, links and the Part 4 link icons all work.
  - Keep the terminal-ask, marker-only and annotated-notes structures. Only the words become markdown.
  - Slash-command display (`splitCommand` / `UserWords`) keeps its command chip. The args after it render as markdown.
- **Bubble typography.**
  - Paragraph margins inside the bubble are `6px 0` with first and last margins zeroed.
  - Code blocks scroll horizontally inside the bubble (`max-width:100%`).
  - Inline code uses the assistant's inline-code style.
  - Links use the bubble's text colour with an underline, so they stay readable on the bubble surface.
  - Single-newline line breaks must still show as breaks (marked `breaks: true` for user text, or the equivalent). People type line breaks and expect them kept.
- **Re-attach probe constraint.**
  - Comments in `Turn.tsx:229-231` and `:303-307` say a re-attach probe matches on `.user .bubble`'s TEXT. Markdown changes textContent (`**x**` becomes `x`).
  - Find that probe (grep `".user .bubble"` / `.bubble` in `frontend/src` and the tests). Make it match on the raw text, e.g. a `data-raw` attribute holding `turn.text` on the bubble, or the same normalisation applied to both sides.
  - Add a test that a markdown-bearing message still re-attaches.
- No HTML injection: use the same sanitised marked pipeline the assistant uses. Raw HTML typed by the user must show as text, not render.

---

## Working rules
- Fresh worktree: `/Users/iamsdas/Work/fused-render/.claude/worktrees/chat-worked-for-fold`, branch `feat/chat-worked-for-fold`.
  - Use the `setting-up-dev-env` skill for the frontend: `bun install` in `frontend/`; always use bun or bunx, never npm or npx.
  - Do NOT start `scripts/dev.sh` or any server. The orchestrator checks the UI in the browser.
- **Tests pin literal source text.** Pytest greps TS lines, and bun tests pin substrings of frontend files with exact indentation. Run `grep -rn` over `tests/` and `frontend/src/**/*.test.*` for every symbol, class name and string you remove or rename: `collapsedLine`, `RunTrigger`, `seatTriggers`, `leadSplit`, `is-bare`, `turn-worked`, `chip-task-status`, `prettyToolName`, `noteSkills`, `onOpenReply`, `default-closed` and so on. Update or delete those tests on purpose. Log each deleted test, and why, in DECISIONS.md.
- TDD for the new pure logic:
  - exchange folding: what hides, where the fold row goes, the no-final-answer case, the nothing-to-hide case, subagent cards excluded, open cards excluded;
  - the live-tail selection;
  - `toolRowLabel` and the MCP name fallback;
  - the link-icon picker by extension, and the external-link favicon HTML.
- Inner loop: `bun test <file>` for touched files only. Before reporting done, run `bun run build` in `frontend/` once; a `*/` inside a CSS comment breaks it. Also run `bunx tsc --noEmit -p frontend` if that is how the repo type-checks; check `frontend/package.json` scripts. Also run the pytest files you touched or that grep the changed sources, e.g. `pytest tests/<file> -q`. Never run the full suites.
- Commit per part: four or five commits, each with a clear message ending in `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Append a dated section (2026-11-30) to the repo-root `DECISIONS.md`. It is an append-only project log, so never edit earlier entries. Record decisions, deleted tests and any spec point you found wrong.
- Report: what was built, any deviations and why, test files touched, and the build/tsc result. Then stop.
