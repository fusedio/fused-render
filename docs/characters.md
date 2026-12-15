# Characters — architecture and wire contract

Written 2026-12-14 from the code as built (`fused_render/characters/`, the character parts of
`fused_render/claude_agent/agent.py` and `permission_server.py`, `frontend/src/apps/bots/components/Character*.tsx`,
`frontend/src/apps/claude/characters/`). Where this page and the code disagree, the code wins; fix the page.
What was left out on purpose is §12.

## 1. What a character is

A **character** is one bot that lives in many places at once. One ships: the **Canvas Bot** (key `canvas`), which
lives in every canvas the user opens.

Three things, each with its own home:

| | What it is | Where it lives |
|---|---|---|
| **Character** | the identity: a name, a face, the knowledge that holds everywhere (memory.md, skills) | `<workspace>/characters/<slug>/` |
| **Resident** | the character in ONE canvas: one ongoing chat with the user and a memory of that canvas | `<character home>/residents/<canvas>-<id>/` |
| **Learning** | a nightly cycle that turns what happened in the canvases into memory and skills | scratch folders under `<workspace>/characters/.state/` |

A resident is an ordinary Claude Code project folder, and its chat is an ordinary agent session in that folder,
run by the task chat engine (`claude_agent/agent.py`). It is **outside the canvas clone** on purpose: nothing of
it syncs to the canvas, a canvas's `CLAUDE.md` does not load into it, and its sessions never queue behind (or
block) the canvas's tasks.

How this differs from its relatives: a **bot** (docs/bots.md) is one conversation; an **expert**
(docs/experts.md) is one subject with one home and one main chat that tasks consult. A character has one chat *per
place*, a memory per place, and a second level of memory that is learned across places. The package borrows the
experts' file helpers and launch-spec seam and nothing else: `experts/` does not know `characters/`.

```
                       ┌──────────────── character: Canvas Bot ────────────────┐
                       │  memory.md (holds everywhere)    skills/ (canvasbot:)  │
                       └───────▲──────────────────────────────────┬────────────┘
        cross-canvas run       │ lessons                          │ injected at session start
        (reads lessons only)   │                                  ▼
   ┌── resident: canvas A ─────┴──┐   ┌── resident: canvas B ──┐   tasks on canvas A / B
   │ chat · memory.md · inbox/    │   │ chat · memory.md · …   │   (skills + canvas notes + note tool)
   └──────▲───────────────────────┘   └────────▲───────────────┘
          │ a canvas's run reads excerpts of:  │
      its chat + the tasks on canvas A     its chat + the tasks on canvas B
```

**The switch.** Characters follow Canvases (`prefs.canvases_enabled()`, `seed.on`): off, nothing is seeded, the
routes answer an empty list and no task is touched. Each character also has its own `enabled`. **Claude Code
only**: a resident runs on Claude Code, and only Claude Code tasks get the injection (§6); a task on another agent
runs as it always did.

## 2. The folders

```
<workspace>/characters/
  canvas-bot/                      a character's home: a git repo (history of what it learned)
    character.json                 id, key, name, about, scope, face, model, effort, enabled
    memory.md                      what holds in every canvas
    skills/<name>/SKILL.md         its skills; skills.json holds each one's origin and off switch
    lessons/                       candidates canvases sent up, waiting for the cross-canvas run
    lessons-archive/               candidates already read (kept 45 days; §5)
    residents/<canvas>-<rid>/      a resident's home
      resident.json                id, character, place {kind, id, env, name, dir}, created
      CLAUDE.md                    its charter: the app's text, rewritten before every session
      memory.md                    what it knows about this canvas
      inbox/                       notes tasks sent (`character_note`)
      .resident/state.json         main session, folded sessions, sources (§5), the run in progress
    .character/state.json          last_cycle, the cycle in progress
  .state/                          never committed
    digest/<rid>/                  a canvas's learning run's folder
    distill/<cid>/                 the cross-canvas run's folder
    plugin/<cid>/                  the built plugin: only the skills that are switched on
```

Nothing stored is named after one kind of place (D1688). `place.kind` is `canvas` today and says what the rest
of the record means; a kind the build does not know keeps its record and gets no folder. The home's history
("<Kind> memory: <name>") and the lesson files ("# Lessons from the <kind> <name>") carry the kind in its own
word and are read back for any kind. Prompts, the HTTP shapes and the pages still say canvas.

Memory lines are the experts': `- [count · date] fact`, one sentence each (`home.MEMORY_RULES`). The whole root
is closed to ordinary tasks: a keyless start inside it is refused (`agent._start`, reason `character_home`; the
New-task door says the same in `schedule.expert_home_refusal`), its sessions never list as tasks
(`tasks._expert_session`), never list as a folder's chats (`claude_sessions`), and have no project queue
(`project_queue`).

## 3. A resident's chat

Started like an expert's main chat: `POST /api/claude/agent {action: "start", file: <resident.home>,
expert: "res-<rid>:main", message}`. `agent._launch_module` sends keys that begin `res-` or `char-` to
`characters/launch.py`, whose `spec()` is written into the run's folder as `expert.json` and folded into the
`claude` command by `_claude_argv`:

| In the spec | What it does |
|---|---|
| `model`, `effort` | pinned from the character |
| `append` | which canvas this is, the task tools, and the character's cross-canvas memory (`GLOBAL_CAP` characters) |
| `mcp_servers.character_tasks` | the task tools: `task_start` (always a card: `ask`), `task_list/read/send/stop` |
| `plugin_dirs` | the character's switched-on skills, as the Claude Code plugin `canvasbot` |
| `read_dirs` | the canvas clone: read without asking |
| `deny_dirs` | the canvas clone: `Edit`/`Write`/`NotebookEdit` there are denied |

There is one chat per resident: a start with no `session_id` continues the recorded one
(`routes.main_session`), and "New chat" folds it (`POST …/chat/clear`; the folded sessions stay readable).

**It does not edit the canvas.** The charter says so, the editing tools are denied in the clone, and its way to
change the canvas is `task_start`: a separate session in the clone, which the user approves. A shell command is
not denied by a rule (a rule cannot tell `cat` from `sed -i`), so that last part rests on the charter.

**Its tasks.** `tasks.call` forces every `task_start` into this resident's canvas and limits `task_list/read/
send/stop` to tasks on it (all of them, not only the ones it started). A watcher tells the chat how a task it
started ended (`[Task update …]`).

## 4. What reaches a task on a canvas

A Claude Code task whose folder is a canvas clone gets, at spawn (`agent._record_character` →
`inject.task_context` → the run's `character.on`):

- the plugin of switched-on skills (`canvasbot:<name>` in its skills list);
- a paragraph appended to its system prompt: the canvas's memory (`CANVAS_BRIEF_CAP`), the cross-canvas memory
  (`GLOBAL_CAP`), both framed as reference material that the user's request and the canvas's files outrank;
- one tool on the permission server, `mcp__fused_render__character_note`, which drops a sentence into the
  resident's inbox for the next learning run.

The first task on a canvas makes its resident (`store.ensure_resident`), so a canvas learns from its tasks
before the user ever opens the bot there. Breakouts and non-Claude backends are left alone. A fork of a task is
a task: it gets the same, and learning starts after the lines it shares with its parent
(`transcripts.shared_prefix`).

## 5. Learning

Two hops, never one big session (`learn.py`):

1. **A canvas's run** (kind `digest`), one per canvas with something waiting. The app writes its folder: the
   canvas's memory, the canvas as it is on disk, and an **excerpt** of each new conversation
   (`transcripts.read`: what the user said, what Claude said clipped, each tool call as one line, a tool's answer
   only when it failed). The run rewrites `memory.md` and writes `lessons.md`: candidates that could hold in
   other canvases, each tagged `user` (stated as a general rule), `here` (stated for this canvas), `worked` or
   `failed`.
2. **The cross-canvas run** (kind `distill`). It reads only the lessons (new in `lessons/`, earlier ones in
   `earlier/`), the character's memory and its skills — never a conversation. A `user` lesson may be kept from
   one canvas; the others only when two canvases carry them. Facts go to memory.md, procedures become skills.

Why two hops: no session ever holds two canvases' conversations, so one canvas's data cannot leak into another
through a learned line; each run is small; and a failed run loses one canvas's night, not all of them.

**A run cannot touch the home.** It works in its scratch folder in `acceptEdits` with
`FUSED_EXPERT_UNATTENDED=1` (every card denied) and no MCP servers of the user's; the app then lands what it
accepts (`_land_digest`, `_land_distill`): the memory by a three-way union merge with what was written meanwhile
(refused when it wipes a sizeable memory), skills only with a valid name and frontmatter, shipped skills never,
at most `plugin.SKILLS_MAX`. It commits with the run's final message as the body; that is the **Learned** feed.

**Whose words.** A task the resident started opens with the brief the resident wrote, which carries lines of
its own memory. Read as the user's, the bot would confirm itself, so the run is shown that message as
`YOUR OWN BRIEF (not the user)` (`tasks.call` records how each brief begins; `learn._mine`). A breakout is not a
conversation of its own and is skipped.

**What waits** (`sources.py`): a record per conversation in the resident's state (`sources[session] = {path,
line, kind, …}`) — the transcript's path and the line already learned from, never a copy. A page polling a
finished turn notes it (`history.turn_ended`); `sources.discover` finds the ones nobody polled by listing the
two transcript folders (the resident's and the clone's). A conversation counts as new only when something was
said after the watermark (`transcripts.grew`).

**When** (`scheduler.py`, every ten minutes while the app is open): a cycle is due when something waits and it
is night here (01:00–06:00) with the last one at least 20 hours ago, or the last one is 36 hours old. **Learn
now** starts one at once; "Learn from this canvas" runs one canvas's hop alone.

## 6. agent.py and permission_server.py

Small and named, so the engine does not learn the concept:

- `_launch_module(key)`: `experts.launch`, or `characters.launch` for a `res-`/`char-` key.
- `_record_character(run_dir, file)`: writes `character.on` for a plain Claude task in a canvas.
- `_claude_argv`: the spec's `read_dirs`, `deny_dirs`, `plugin_dirs`; `character.on`'s plugin, note and the env
  `FUSED_RENDER_CHARACTER_ORIGIN` (which makes the permission server list `character_note`).
- `_poll`: a clean turn also goes to `characters.history.turn_ended`.
- `_UNATTENDED_KINDS` adds `digest` and `distill` to the experts' `update`.

## 7. HTTP (`routes.py`, prefix `/api/characters`)

Writes need `X-Fused: 1`. Errors are `{"error": "<sentence>"}`.

```
GET   /api/characters                         {characters: [Character]}
GET   /api/characters/for?path=               {character|null, resident|null, canvas|null}   whose canvas is this folder
                                              (the character's counts here are this canvas's only)
GET   /api/characters/{cid}                   {character, residents: [Resident]}
PATCH /api/characters/{cid}                   {model?, effort?, enabled?}
POST  /api/characters/{cid}/residents         {path} -> {resident}      idempotent
GET|PUT /api/characters/{cid}/memory          {text}   PUT {text, base?}: `base` is the text the editor began
                                              from; when the file moved on since, both sides' lines are kept
GET   /api/characters/{cid}/skills            {skills: [Skill]}
PUT|DELETE /api/characters/{cid}/skills/{name}
GET   /api/characters/{cid}/lessons           {lessons}
GET   /api/characters/{cid}/changes[/{sha}]   the Learned feed; one change with its diff
POST  /api/characters/{cid}/learn[/stop]
GET   /api/characters/residents/{rid}         {resident}        DELETE: the bot leaves this canvas (409 while working)
GET   /api/characters/residents/{rid}/chat    {session_id, folded}      POST …/chat/clear
GET|PUT /api/characters/residents/{rid}/memory
GET   /api/characters/residents/{rid}/waiting {items: [{kind, title, at}]}
POST  /api/characters/residents/{rid}/learn
```

Two doors are for sessions, not pages: `/residents/{rid}/character_tasks/tools|tool` (the resident's task tools,
behind a per-resident token; `launch.check_token`) and `/tools/note` (a task's `character_note`, which names
its run; the run's own record says which folder it works in, and that folder's canvas gets the note).

## 8. The pages

- **A canvas's panel** (the right rail's new-task landing, `apps/claude/characters/`): a Canvas Bot card above
  the composer; opening it shows the resident's chat for that canvas in place.
- **The Bots page** (`apps/bots/components/CharacterMain.tsx`, `CharacterPane.tsx`): one row, CANVAS BOT; its
  page lists the bot in every canvas, opens any of those chats, and has the tabs Overview, Skills, Memory and
  Learned.

## 9. What is safe by construction

- A resident cannot change the canvas with its editing tools, and every task it starts is a card.
- A resident's manifest and state sit in a folder its own session can write, so they are checked on every read:
  an id is eight hex digits or it is not an id (`paths._read_id`); the canvas folder must be the clone folder of
  the canvas the manifest names (`store._checked_dir`), since it decides what the session reads, may not edit and
  where its tasks start; a conversation's transcript must be in one of the resident's two transcript folders
  (`sources.conversations`). `.resident/` is denied to its editing tools.
- A learning run changes only a scratch folder, sees no user MCP server, answers no card, reads excerpts that
  leave tool output out, and never sees two canvases.
- Everything a session reads from another session is framed as data (`home.CHARTER`, the prompts, the task
  note), and a learned line reaches a task as reference material, below the user's request.
- Every change to memory or skills is a commit the user can read (Learned), and every learned skill has an off
  switch (`skills.json`), read at build time so an off skill reaches no session.

## 10. Defaults chosen

- Memory is **local to this machine**: it lives in the workspace, not in the canvas, so it does not sync with
  the canvas and a teammate does not see it.
- Learned skills **land without an approval step**; the Learned feed shows each, and a skill can be switched off
  or deleted.
- No pref of its own: it follows Canvases.

## 11. Tests

`tests/test_characters_*.py`.

## 12. Left out on purpose

- Other scopes than `canvas` (a character per repo, per app): `Character.scope` and `store.for_scope` are the
  seam; nothing else is built.
- Copilot and Cursor residents and task injection.
- Sharing a canvas's memory with the canvas (a synced file in the clone).
- An approval queue for learned skills.
- Replacing the shipped Canvas expert: both exist; the expert teaches how canvases work, the character
  remembers this user's canvases.
