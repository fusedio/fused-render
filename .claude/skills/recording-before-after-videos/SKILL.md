---
name: recording-before-after-videos
description: Use when someone asks to SEE a change working — "can I see it in action", "give me a video", a before/after or main-vs-PR demo for a speed fix, a loading change or any behaviour the eye can time. Records main and the PR one at a time in headless Chrome with an on-screen stopwatch, then cuts them into one side-by-side MP4 with intro and outro cards. Covers the two isolated servers, the scenes file, the recorder, the cards, the composer, and the traps (shared renderer, clock alignment, a busy machine).
---

# Recording a before/after video

A reviewer who watches main and the PR do the same thing next to each other, each under its own running clock, believes the number. This is the kit that made the Tasks loading video for #2827: every script is in `scripts/` next to this file, and none of it is specific to Tasks.

What comes out: one MP4, 1480x860, 20 fps.

1. **Intro card**: what is compared, on what data, how it was recorded, and the machine's state.
2. **One clip per run**: left half main, right half the PR, both clocks starting on the same frame. A long wait on one side is shown at 8x under an "8× speed" badge, with both finishes in real time.
3. **Outro card**: the table of numbers measured properly (quiet machine, several runs), and what did NOT change.

## The four rules that make it honest

| rule | why |
|---|---|
| **Record one side at a time**, then cut the clips together. | Two servers and two pages on camera at once compete for the same CPU; the slower side slows the faster one and the gap shrinks or grows by luck. |
| **Each side gets its own hostname** (`main.localhost`, `pr.localhost`), never two ports of `127.0.0.1`. | Two ports of one host are ONE site: Chrome puts both pages in one renderer process and each waits on the other's main thread. `*.localhost` resolves to loopback and the fused-render server accepts it. |
| **Same script, fixed round length, clocks aligned by a mark** (not by hand). | `compare.html` runs the same scenes on either side; `--round` makes run N start at the same offset; `runs.py` places every run in its clip through the sync mark, so the cut is to the frame. |
| **Say what the machine was doing, and put the careful numbers in the outro.** | A video is one take. Check `uptime` before recording; a load of 8 or more doubles every timing on both sides. The intro says so; the outro carries the benchmark's numbers. |

## 1. Two servers

One server on main (a worktree at the PR's merge base), one on the PR's worktree, each **isolated** (own `FUSED_RENDER_HOME`, own `TMPDIR`, a clean environment) and on the **same data**. Use the `setting-up-dev-env` skill for the worktree basics. Give both the same copy of whatever the scene reads, or the video compares two datasets.

- A server that must not see the chat's `FUSED_RENDER_*` variables: start it with `env -i HOME=… PATH=… FUSED_RENDER_HOME=… TMPDIR=… PYTHONPATH=<worktree> …`.
- Build the shell in each worktree first (`cd frontend && bun run build`): the page is what gets filmed.
- A cold-start scene needs a command that starts ONE side's server from nothing. Put it in a script that takes `$SIDE` (`base` or `fix`) and returns at once; the scene's `sh` runs it (below).
- A "busy server" scene needs the load to be the same on both sides: the same number of writers and polling clients, started by the same script.

## 2. The scenes file

A JSON file both sides are recorded from (`scripts/example/scenes.json` is the Tasks one):

```json
{ "scenes": [
  { "title": "Open the Tasks tab while agents are running",
    "sub": "timer runs from the click to rows on screen",
    "warm": true, "rounds": 3,
    "reset": { "cmd": "close" }, "resetText": "Tasks tab closed",
    "action": { "cmd": "open", "url": "/tasks?view=list", "ready": ".tasks-row", "notReady": ".tasks-skel" },
    "done": "{count} tasks on screen" } ] }
```

| key | meaning |
|---|---|
| `title`, `sub` | the header's two lines. `sub` says exactly what the timer measures. |
| `action` | the command that is TIMED: the clock runs from the moment it is sent to the frame its result is painted. |
| `rounds` | timed runs of the action (default 1). Three reads as a pattern; one reads as luck. |
| `reset`, `resetText` | a command sent before each run, and the words on the panel meanwhile. |
| `warm` | run the scene once, unrecorded, before the camera starts, so neither side pays the browser's first load (fonts, chunks) on camera. |
| `fromStart` | the clock starts at once and includes waiting for the server to answer: a cold-start scene. |
| `sh` | a shell command started in the background just before the scene, with `SIDE` and `ORIGIN` in its environment: the one that starts this side's server for a `fromStart` scene. |
| `done` | the panel's words when a run lands; `{count}` is how many elements matched `ready`. |
| `timeout` | ms before a run gives up (default 180000). |

Commands (`scripts/side.html` runs them inside the app's own origin):

| command | does |
|---|---|
| `{"cmd":"open","url","ready","notReady"}` | opens the page, waits until `ready` matches and `notReady` (a skeleton, a spinner) does not. |
| `{"cmd":"click","selector","index","within","ready","notReady"}` | clicks the `index`-th match (`"$round"` = the round's number; none at that index is a `none`, never another element), then waits for `ready` inside the clicked element's closest `within`, or in the whole page once the click has replaced that container. |
| `{"cmd":"close"}` | drops the page. |

Selectors are looked up in the page and in its own frames one level down (the shell renders pages in a tab frame). `ready` must be something only the FINISHED state has: rows, not the list's container. Name the loading state in `notReady`, or the clock stops on the skeleton.

## 3. Record each side

`agent-browser` and `ffmpeg` must be on `PATH`. Headless: nothing takes focus.

```bash
cd .claude/skills/recording-before-after-videos/scripts
O=<scratchpad>/video
for side in base fix; do
  # the other side's server DOWN or idle while this one is filmed
  python3 record.py --side $side --scenes scenes.json --out $O/$side.webm \
    --base http://main.localhost:18801 --fix http://pr.localhost:18802 \
    --base-label main --fix-label "PR #1234"
done
```

It prints every run's time and writes `<side>.log.json` beside the clip. **Read the two logs before composing**: the same number of runs on both sides, every `event` is `shown`, and the times are the ones the benchmark led you to expect. A `timeout` or `none` is a wrong selector, not a slow server.

## 4. The cards

Words are photographed from HTML (`cards.html`), because many ffmpeg builds have no `drawtext` and a typeset card reads better anyway. Copy `scripts/example/cards.json`, write the real words, then:

```bash
python3 shoot_cards.py --data cards.json --out $O     # intro.png, outro.png, badge.png
```

- **Intro lines**: what is on each side; the data ("a copy of a real task history: 1,756 tasks"); "each side recorded alone, same script"; the machine's load if it was busy.
- **Outro rows**: the measured numbers, before and after, from the benchmark and not from this take. The foot line says what stayed the same (rows identical, the quiet case unchanged).
- Read both PNGs before composing. Plain words, no claim the recording does not show.

## 5. Compose

```bash
python3 compose.py --base $O/base.webm --fix $O/fix.webm --out $O/before-after.mp4 \
  --intro $O/intro.png --outro $O/outro.png --badge $O/badge.png
```

It prints each run's two times, then the file's size and length. `--fast-after` (default 12 s) is how far one side must trail before the wait is sped up; `--speed` is the factor (8).

**Watch it before handing it over**: pull a frame from each part and Read them.

```bash
for t in 2 8 20 40; do ffmpeg -v error -y -ss $t -i $O/before-after.mp4 -frames:v 1 $O/f$t.png; done
```

Both clocks at 0.0 on the first frame of a run, both green on its last, the badge only over the fast stretch, no private data on screen that the audience should not see.

## Traps

| symptom | cause and fix |
|---|---|
| The PR looks barely faster on video than in the benchmark | Both sides were on camera at once, or both on `127.0.0.1`. One side per recording, `*.localhost` hostnames. |
| A clock stops at once, on an empty page | `ready` matched the skeleton or a container. Use the finished state's own element and set `notReady`. |
| `compose.py`: "the clips do not hold the same runs" | One side timed out or was recorded from another scenes file. Read both `.log.json`. |
| `runs.py`: "no sync mark" | The clip was not made by `record.py`, or not at 1480x860. The mark is a 16px square at 0,0 that the recorder flashes once the recording runs. |
| The two halves drift apart inside a run | Never align by hand or by the clip's start: recordings begin about a second after the page does, differently every take. The sync mark is what places the log in the clip. |
| A run of a few ms shows no ticking clock | Expected: the clock goes 0.0 → 0.03 in one frame. The log still places it. Prefer scenes where the before side takes long enough to watch. |
| Text overlays fail in ffmpeg | No `drawtext` in the build. Everything written is a PNG from `cards.html`. |
| `ffmpeg` eats the loop's input | Any `ffmpeg` inside a `while read` needs `-nostdin` (the scripts pass it). |
| The numbers are twice the benchmark's | The machine was busy (`uptime`). Wait, or say so on the intro card. |
| A server answers the page but the harness never says ready | The harness is served by the app's `/render?path=<side.html>`: the path must be readable by that server, and the server must be the one named in `--base` / `--fix`. |

## Files

| file | role |
|---|---|
| `compare.html` | the recorded page: two panels, the clocks, `window.scene()`, the sync mark |
| `side.html` | the harness inside each server's origin: opens, clicks, says when the result is painted |
| `record.py` | records one side: static server, warm-up, sync mark, scenes, log |
| `runs.py` | each run's place in a clip (log + sync mark) |
| `cards.html`, `shoot_cards.py` | the intro, outro and badge, from `cards.json` |
| `compose.py` | the side-by-side cut, the fast stretch, the cards, the concat |
| `kit.py` | shared: `agent-browser` wrapper, static server, the 1480x860 frame |
| `example/` | the Tasks loading video's scenes and cards |
