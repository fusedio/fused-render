---
name: fused-render-bots
description: Use when a page lists the Bots on this Mac, sends one a message or an image, follows that task to its result, or needs to know why a send was refused — fused.bots. Also when an app should have its own expert (expert_create, fused.experts.mine, the fused-app-expert meta line, the packed expert-*.fusedexpert file). Not for fused.tasks (Claude Code sessions) or fused.ai (one model call).
---

# fused.bots

A bot = one browser the local server drives (Chrome over CDP) with its own logins, memory and chat, the rows the Bots page shows. `fused.bots` lets an app page see them and give one a task; the bot's own chat shows the task tagged "from <app>" and every approval card still lands with the human there. Local only.

## Which tool

| Need | Use |
|---|---|
| One model call, no browser, no memory | `fused.ai` → `fused-render-ai` |
| Claude Code on this folder's files | `fused.tasks` → `fused-render-tasks` |
| A bot that browses the web with the user's logins, or Super Bot with Mac access | `fused.bots` (this skill) |

## Signatures

```js
fused.bots.list()                      // -> Bot[]      every bot, Super Bot (kind "super") and the experts (kind "expert") included
fused.bots.get(idOrName)               // -> Bot | null  id, else exact name (case-insensitive)
fused.bots.send(idOrName, text, opts?) // -> BotTurn     opts {files?: [File|Blob|{name, blob}]}
fused.bots.watch(fn)                   // -> unsubscribe fn(bots) every 1.5 s, one shared poll

// Bot
{ id, name, kind: "bot"|"super"|"expert", preset, description, // description: first 240 chars of its instructions (an expert: what it knows)
  status: "idle"|"running"|"waiting"|"paused"|"error", busy,  // busy: a task is running or waiting, any origin
  task, note, step, waitingOn: "question"|"approval"|"login"|null,
  model, effort, face: {shape, color, icon}, hidden, pinned, updated }

// BotTurn — one task this page started on one bot
t.bot, t.addr, t.vision   // vision: the engine can see the images sent (false for a local model)
t.state                   // "working" | "blocked" | "done" | "failed" | "cancelled"
t.blocked                 // {kind: "question"|"approval"|"login", text, seq, options?} while blocked
t.events                  // this turn's events so far (thought, action, note, question, approval, done, error…)
t.watch(fn)               // fn(event, turn) per new event -> unsubscribe
t.send(text, {files?})    // follow-up while live: an instruction, or the answer to the bot's `ask`
t.stop()                  // stop THIS task only
t.done                    // Promise<{state, text, summary, seq, artifacts, events}>, never rejects
```

Every verb returns a Promise; a failure rejects with an Error carrying the server's sentence plus `.status` and `.error`. A refused send is 409 with `.reason`: `busy` (a task the app did not start is running), `headed` (the browser is popped out as a real window), `control` (the user is driving it), `ended` (a `t.send` after the turn settled: an addr is never reused for a new task). Not a queue: show the reason, and `watch` tells you when the bot is idle again.

## Images and files

`files` go to the bot's `files/` folder exactly as a composer attachment does (8 MB each; the message gets the same "Attached (in your FILES folder…)" line). An image (png, jpeg, gif, webp) is also pushed into the model turn beside the text, scaled client-side to the API's 1568 px long edge, so "what does this error say?" with a screenshot just works. A follow-up `t.send(text, {files})` does the same mid-task. `t.vision === false` means the bot runs a text-only engine (a local model): the file is saved and named, but the model cannot look.

## Super Bot

Listed and reachable. An app's task runs under the posture a phone text gets: every write, edit, shell command and build asks on a card in Super Bot's chat, whatever its access setting, and the turn reads `blocked {kind: "approval"}` until the user answers at the Mac. A page is not the user typing.

## Experts

An expert (the user's keeper of one subject, with its own memory and skills; listed only while Experts is on in Preferences) is a row of kind `"expert"`, and `get`, `send`, `watch` and the `BotTurn` work on it as on a bot: `fused.bots.send("Data", "Which dataset has building footprints?")`. Differences worth knowing:

- The message goes into the expert's own chat, headed as from your app, and runs with that chat's settings. `busy` (and a 409 `busy`) means that chat is mid-turn.
- `t.events` are `user`, `note` (its progress text), `approval`, then `done` / `error` / `system`. Anything it asks the user, a question included, reads `blocked {kind: "approval"}` and is answered at the Mac: `t.send` adds an instruction, it never answers.
- Files are saved where the expert can open them (images too); no image is pushed into the turn and events carry no `thumbUrl`.
- `preset`, `model`, `effort`, `task`, `note`, `waitingOn` are empty on its row; `status` is `idle` or `running`; `owner` is `{app_id}` of the app that owns it, else null.

## The app's own expert

An app can own an expert: a keeper of the app's subject that the user chats with, that learns from use, and that travels with the app. Offer one when the app has knowledge worth keeping and asking about (a domain, a dataset, house rules), not for a one-screen tool. Ask the user first.

From the session building the app (task tools, listed while Experts is on). Write the entry page (with `fused-app`) first: `expert_create` is refused in a folder that is not an app yet.

- `expert_create {name, about, subject?, skills?: [{title, trigger, body}]}`: makes the expert on the user's default agent and makes it this app's own. The user approves a card every time. It writes `<meta name="fused-app-expert" content="<id>">` into the entry page head; never type that line by hand. Called again with the name of this app's expert, it revises about, subject and skills.
- `expert_edit {expert, name?, about?, subject?}`, `expert_skill_save {expert, skill, trigger, body}`, `expert_skill_delete {expert, skill}`: this app's own expert only (any other is refused: send it `expert_note`). A working expert refuses with "X is working; try again when it is free". Memory is not yours to write: `expert_note` it.
- Publishing packs it: export, share and publish (GitHub, Community) write `expert-<id>.fusedexpert` into the app folder (no memory; a secret hit means it is not packed, and the answer says why). Only the Mac where the expert was made packs it; a copy installed from the app never rewrites the file. A GitHub or Community publish commits it itself; after an export or share, commit it with the app. Installing or opening the app on another Mac installs the expert from it; an update replaces the skills it brought and keeps the ones the expert wrote there.

In the page, `fused.experts` reaches only this app's declared experts. `mine(name?)` -> handle for the first declared (or the declared one with that name), or `null` when the app declares none; `list()` -> every declared one. A handle is `{state, declared, ...row, send, watch, stop, restore}`; `send` on a handle that is not `ready` rejects 409 with `.reason` = its state. Handle every state:

```js
// ready   = carries the expert's fused.bots row; send(text, {files}) -> BotTurn, as above
// off     = Experts is switched off in Preferences
// removed = the user deleted it here; restore() brings it back and resolves a fresh handle
// pending = still installing; watch(fn) calls fn(freshHandle) every 1.5 s
// missing = not on this Mac
function draw(ex) {   // on load, after restore(), and from watch: never sends by itself
  form.hidden = !ex || ex.state !== "ready";
  btn.hidden = !ex || ex.state !== "removed";
  if (!ex) out.textContent = "This app has no expert.";
  else if (ex.state === "ready") form.onsubmit = async e => {
    e.preventDefault();
    try { out.textContent = (await (await ex.send(form.q.value)).done).text; }
    catch (err) { out.textContent = err.reason === "busy" ? "It is busy; try again shortly." : err.message; }
  };
  else if (ex.state === "removed") { out.textContent = "You deleted this app's expert."; btn.onclick = () => ex.restore().then(draw); }
  else if (ex.state === "pending") {
    out.textContent = "Installing the app's expert…";
    const off = ex.watch(h => { if (h.state !== "pending") { off(); draw(h); } });
  }
  else out.textContent = ex.state === "off" ? "Turn on Experts in Preferences to ask the app's expert."
                                            : "The app's expert is not on this Mac.";
}
if (fused.env === "local") fused.experts.mine().then(draw);
```

## What a message can and cannot answer

An app message is marked as from outside: it is an instruction to the running task, or the answer to the bot's own `ask` (render `t.blocked.options` and send the pick), and **never** the verdict of an approval card or an app offer. Those are the user's, in the Bots page.

## Hosted gate

Present on exported pages and THROWS (like `fused.tasks`). The exporter does not block it (dotted call), so:

```js
if (fused.env === "local") drawBots(); else hideBots();
```

## Minimal use

```html
<select id="bot"></select>
<form id="f"><input name="p" placeholder="Ask the bot…"><input type="file" name="shot" accept="image/*"><button>Send</button></form>
<pre id="out"></pre>
<script>
if (fused.env === "local") {
  const sel = document.getElementById("bot"), out = document.getElementById("out");
  fused.bots.list().then(bots => sel.replaceChildren(...bots.map(b => new Option(`${b.name}${b.busy ? " (busy)" : ""}`, b.id))));
  document.getElementById("f").onsubmit = async e => {
    e.preventDefault();
    const files = [...e.target.shot.files];
    let t;
    try { t = await fused.bots.send(sel.value, e.target.p.value, { files }); }
    catch (err) { out.textContent = err.reason === "busy" ? `Busy: ${err.task}` : err.message; return; }
    t.watch(ev => { if (ev.role === "note" || ev.role === "action") out.textContent = ev.text; });
    const r = await t.done;
    out.textContent = r.state === "done" ? r.text : `${r.state}: ${r.text}`;
  };
}
</script>
```

## Pitfalls

- **Blocked is not finished.** A `question` or `approval` parks the turn; `t.done` keeps waiting. Show `t.blocked.text` and, for a question, let your user answer with `t.send`.
- **One task at a time per bot.** A second `send` to a bot while your own turn is live is a follow-up to it (same `addr`), not a new task.
- **Only your own turns.** The page reads events of tasks it started, never the user's own conversation with the bot or another app's turns.
- **Thumbnails.** An `action` event's `thumbUrl` is the step screenshot (`/api/bots/<id>/steps/<seq>.jpg`); cache only, may 404 later.
- **No pause, resume, settings, delete, tabs, take-over.** Those stay the Bots page's.
