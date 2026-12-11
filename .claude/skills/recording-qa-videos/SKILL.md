---
name: recording-qa-videos
description: Use when someone asks to SEE a change working — "can I see it in action", "give me a video", "show me the test" — or when a PR's QA is easier to trust watched than read. Records the app in headless Chrome from a script and cuts an annotated MP4, either a walkthrough of one build (each step captioned, the element boxed and labelled, a drawn pointer, a ✓ or ✗ per check) or main next to the PR (same steps side by side, or timed runs under a stopwatch). Covers the isolated servers, the scenes file, the recorder, the intro and outro cards, the composer, and the traps (shared renderer, clip alignment, a busy machine).
---

# Recording a QA video

A reviewer who watches the change being used believes it faster than one who reads that it was tested. This kit records the app from a script, headless, and cuts the result into one MP4 (1480x860, 20 fps). Every script is in `scripts/` next to this file. It made the Tasks loading video for #2827.

Three shapes, mixed freely in one video:

| shape | what the viewer sees | use it for |
|---|---|---|
| **Walkthrough, one build** | the app full frame; each step captioned across the foot ("3 / 5  Archive it: the row says archived"), the element boxed in yellow with a label, a drawn pointer and click ripple, a green ✓ or red ✗ when the step's check lands | a new feature, a bug fix, a regression pass: "here is the test, done" |
| **Walkthrough, main vs PR** | the same steps on both builds at once, left and right, each with its own ✓ / ✗ | a bug that main has and the PR does not; a behaviour that must NOT change |
| **Timed runs, main vs PR** | both builds under running stopwatches that start on the same frame; a long wait plays at 8x under a badge | a speed fix, a loading change |

Around them: an **intro card** (what is shown, on what data, how it was recorded) and an **outro card** (what was checked and the result, or the measured numbers; and what was NOT covered).

## The rules that keep it honest

| rule | why |
|---|---|
| **A ✓ is a check, not a decoration.** A step gets one only through its `expect`: a selector that exists in the finished state and nowhere else. | An action that merely ran proves nothing. The recorder prints every step's verdict and says when one did not land; fix the script or the bug, never the caption. |
| **Captions say what to notice, in plain words.** | "Archive it: the row says archived", not "step 3" and not a claim the frame does not show. |
| **The outro says what was not covered.** | A video shows the path the script took. Name the cases it did not. |
| **Two builds: record one side at a time**, then cut the clips together. | Two servers and two pages on camera at once compete for the same CPU and each slows the other. |
| **Two builds: each side gets its own hostname** (`main.localhost`, `pr.localhost`), never two ports of `127.0.0.1`. | Two ports of one host are ONE site: Chrome puts both pages in one renderer process. `*.localhost` resolves to loopback and the fused-render server accepts it. |
| **Timed runs: say what the machine was doing, and put the careful numbers in the outro.** | A video is one take. Check `uptime` first: a load of 8 or more doubles every timing. The outro carries the benchmark's numbers. |
| **Mind what is on screen.** | The video shows real task titles, paths and chats. For anything shared outside the team, record on scratch data. |

## 1. The server(s)

One isolated server per build: its own `FUSED_RENDER_HOME`, its own `TMPDIR`, a clean environment (`env -i HOME=… PATH=… PYTHONPATH=<worktree> …`), the shell built in that worktree (`cd frontend && bun run build`). Use the `setting-up-dev-env` skill for the worktree basics. Never record against the owner's live app: a walkthrough clicks, types and archives.

- Two builds: main in a worktree at the PR's merge base, the PR in its own, **both on the same copy of the data**, or the video compares two datasets.
- A cold-start scene needs a command that starts ONE side's server from nothing and returns at once; the scene's `sh` runs it.

## 2. The scenes file

A JSON file: `{ "scenes": [ … ] }`. A scene is either a walkthrough (`steps`) or timed runs (`action`). Examples: `scripts/example/walkthrough.json`, `scripts/example/timing.json`.

### A walkthrough scene

```json
{ "title": "Archive a task from its chat",
  "sub": "one build · every step checked on screen",
  "steps": [
    { "say": "Open the Tasks page",
      "cmd": "open", "url": "/tasks?view=list", "ready": ".tasks-row", "notReady": ".tasks-skel",
      "expect": { "ready": ".tasks-row" }, "pass": "rows on screen" },
    { "say": "This is the task we will archive",
      "cmd": "mark", "selector": ".tasks-row", "index": 3, "label": "a finished task" },
    { "say": "Open it: the chat shows in the right panel",
      "cmd": "click", "selector": ".tasks-row .tasks-rowlink", "index": 3, "label": "click the title",
      "expect": { "ready": "textarea[placeholder=\"Reply to Claude…\"]" }, "pass": "chat open" } ] }
```

| step key | meaning |
|---|---|
| `say` | the caption across the foot of the frame: what the viewer should notice. |
| `cmd` + its fields | what is done in the app (table below). A step with no `cmd` is a caption alone. |
| `label` | boxes the command's element in yellow and tags it with these words. |
| `expect` | `{ready, notReady}`: what must be on screen afterwards. Lands → green ✓ and `pass`; does not → red ✗ and the reason. |
| `pass` | the panel's words beside the ✓ (default: the caption). |
| `hold` | ms the step stays on screen after it lands (default 1800). Longer for a caption that takes reading. |
| `timeout` | ms before the step counts as failed (default 15000). |

Scene keys: `title`, `sub` (the header's two lines), `timed` (show the stopwatch over the whole walkthrough).

### A timed scene

```json
{ "title": "Open the Tasks tab while agents are running",
  "sub": "timer runs from the click to rows on screen",
  "warm": true, "rounds": 3,
  "reset": { "cmd": "close" }, "resetText": "Tasks tab closed",
  "action": { "cmd": "open", "url": "/tasks?view=list", "ready": ".tasks-row", "notReady": ".tasks-skel" },
  "done": "{count} tasks on screen" }
```

| key | meaning |
|---|---|
| `action` | the command that is TIMED: the clock runs from the moment it is sent (for a click: the click itself) to the frame its `ready` is painted. |
| `rounds` | timed runs of the action (default 1). Three reads as a pattern; one reads as luck. |
| `reset`, `resetText` | a command sent before each run, and the panel's words meanwhile. |
| `warm` | run the scene once, unrecorded, before the camera starts, so neither side pays the browser's first load on camera. |
| `fromStart` | the clock starts at once and includes waiting for the server to answer: a cold-start scene. |
| `sh` | a shell command started in the background just before the scene, with `SIDE` and `ORIGIN` in its environment. |
| `done` | the panel's words when a run lands; `{count}` is how many elements matched `ready`. |
| `timeout` | ms before a run gives up (default 180000). |

### Commands

Run by `scripts/side.html`, inside the app's own origin:

| command | does |
|---|---|
| `{"cmd":"open","url","ready","notReady"}` | opens the page; waits until `ready` matches and `notReady` (a skeleton, a spinner) does not. |
| `{"cmd":"click","selector","index","within","ready","notReady","label"}` | the pointer travels to the `index`-th match and clicks it (none at that index is a `none`, never another element). With `ready`: waits for it inside the element's closest `within`, or in the page once the click has replaced that container. `"$round"` as the index is the round's number. |
| `{"cmd":"type","selector","index","text","label"}` | types into an `input` or `textarea` one character at a time, through the element's own value setter (a React field hears it). Not trusted key events: a feature that needs real keystrokes, focus or blur will not fire. |
| `{"cmd":"mark","selector","index","label","keep"}` | the box and its label, no action. A new mark replaces the last unless `keep`. |
| `{"cmd":"unmark"}`, `{"cmd":"scroll","selector"}`, `{"cmd":"wait","ready","notReady"}`, `{"cmd":"close"}` | clear the boxes; bring an element to the middle; wait; drop the page. |

Selectors are looked up in the page and in its own frames one level down (the shell renders pages in a tab frame), and the boxes are drawn in the right place across those frames. `ready` and `expect.ready` must name something only the FINISHED state has: rows, not the list's container. Name the loading state in `notReady`, or the wait ends on the skeleton.

## 3. Record

`agent-browser` and `ffmpeg` must be on `PATH`. Headless: nothing takes focus.

```bash
cd .claude/skills/recording-qa-videos/scripts
O=<scratchpad>/video

# one build
python3 record.py --single --side fix --scenes scenes.json --out $O/fix.webm \
  --base http://pr.localhost:18802 --fix http://pr.localhost:18802 --fix-label "PR #1234"

# two builds: once per side, the other side's server DOWN or idle meanwhile
for side in base fix; do
  python3 record.py --side $side --scenes scenes.json --out $O/$side.webm \
    --base http://main.localhost:18801 --fix http://pr.localhost:18802 \
    --base-label main --fix-label "PR #1234"
done
```

It prints every run's time and every step's verdict, and writes `<side>.log.json` beside the clip:

```
fix  Archive a task from its chat      walkthrough    13198 ms
      ✓ 1. Open the Tasks page
      · 2. This is the task we will archive
      ✗ 3. Open it: the chat shows in the right panel   [timeout]
1 step(s) or run(s) did not land: fix the script or the bug before composing
```

`·` is a step with no check. **Read the output before composing.** A `timeout` or `none` is a wrong selector or a real bug; find out which. Two builds: the same segments on both sides.

## 4. The cards

Words are photographed from HTML (`cards.html`), because many ffmpeg builds have no `drawtext` and a typeset card reads better anyway. Copy `scripts/example/walkthrough-cards.json` or `timing-cards.json`, write the real words, then:

```bash
python3 shoot_cards.py --data cards.json --out $O     # intro.png, outro.png, badge.png
```

- **Intro lines**: what is shown; the data; how it was recorded ("each step is done in the app by the script; a ✓ means the result was found on screen"); for timings, the machine's load.
- **Outro**: `columns` names the table's head. A walkthrough: `["", "result"]` and a row per check. Timings: the two builds (the default) and the measured numbers from the benchmark, not from this take. The last cell of a row is the green one.
- **Foot**: what was not covered, or what stayed the same.
- With `left` and `right` set, the intro shows which side is which; leave them out for one build.

Read both PNGs before composing.

## 5. Compose

```bash
python3 compose.py --single $O/fix.webm --out $O/qa.mp4 --intro $O/intro.png --outro $O/outro.png

python3 compose.py --base $O/base.webm --fix $O/fix.webm --out $O/before-after.mp4 \
  --intro $O/intro.png --outro $O/outro.png --badge $O/badge.png
```

Two builds: each pair of segments starts on the same frame. A timed run where one side trails by `--fast-after` seconds (12) plays the wait at `--speed`x (8) under the badge; walkthroughs are never sped up.

**Watch it before handing it over**: pull frames and Read them.

```bash
for t in 2 8 20 40; do ffmpeg -v error -y -ss $t -i $O/qa.mp4 -frames:v 1 $O/f$t.png; done
```

Captions readable and true, boxes on the right element, every ✓ earned, no private data the audience should not see. Then give the owner the file's path, and close the browser sessions (`agent-browser session list`).

## Traps

| symptom | cause and fix |
|---|---|
| A step shows ✗ `none` | The selector matched nothing at that index (the page has not rendered it, or it lives two frames down). Add a `wait` step before it, or fix the selector. |
| A step shows ✓ on a broken build | Its `expect` matches something that exists before the action too. Check for the result's own element. |
| The box sits where the element WAS | The mark is drawn once. After an action that moves things, `mark` again or `unmark`. |
| Typing happens but the app does not react | `type` is not real keystrokes. Drafts that save on blur, shortcuts and IME need the real thing: do that step through the app's API and show its effect. |
| The PR looks barely faster on video than in the benchmark | Both sides were on camera at once, or both on `127.0.0.1`. One side per recording, `*.localhost` hostnames. |
| A clock stops at once, on an empty page | `ready` matched the skeleton or a container. Use the finished state's element and set `notReady`. |
| `compose.py`: "the clips do not hold the same segments" | One side was recorded from another scenes file. Read both `.log.json`. |
| `runs.py`: "no sync mark" | The clip was not made by `record.py`, or not at 1480x860. The mark is a 16px square at 0,0 the recorder flashes once the recording runs. |
| The two halves drift apart | Never align by hand or by the clip's start: a recording begins about a second after its page does, differently every take. The sync mark places the log in the clip. |
| A run of a few ms shows no ticking clock | Expected: 0.0 → 0.03 in one frame. Prefer scenes where the before side takes long enough to watch. |
| The numbers are twice the benchmark's | The machine was busy (`uptime`). Wait, or say so on the intro card. |
| The harness never says ready | It is served by the app's `/render?path=<side.html>`: the path must be readable by that server, and the server the one named in `--base` / `--fix`. A page opened by `open` is same-origin only: a relative URL, never another host. |

## Files

| file | role |
|---|---|
| `compare.html` | the recorded page: one or two panels, captions, ✓ / ✗, the clocks, `window.scene()`, the sync mark |
| `side.html` | the harness inside each server's origin: runs the commands, draws the boxes and the pointer, says when the result is painted |
| `record.py` | records one side: static server, warm-up, sync mark, scenes, log, verdicts |
| `runs.py` | each segment's place in a clip (log + sync mark) |
| `cards.html`, `shoot_cards.py` | the intro, outro and badge, from a cards JSON |
| `compose.py` | the cut: single or side by side, the fast stretch, the cards, the concat |
| `kit.py` | shared: `agent-browser` wrapper, static server, the 1480x860 frame |
| `example/` | a walkthrough and the Tasks loading timings, with their cards |
