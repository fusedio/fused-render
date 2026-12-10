"""Record ONE side of a before/after comparison, headless.

    record.py --side base --scenes scenes.json --out out/base.webm \
        --base http://main.localhost:18801 --fix http://pr.localhost:18802 \
        --base-label main --fix-label "PR #1234"

Run it once per side (the other side's server should be DOWN or idle), then
compose.py cuts the two clips together. See SKILL.md for the scenes file.
"""
import argparse
import json
import os
import subprocess
import time
import urllib.parse

from kit import HEIGHT, HERE, WIDTH, ab, js, static_server

p = argparse.ArgumentParser()
p.add_argument("--side", required=True, choices=["base", "fix"])
p.add_argument("--scenes", required=True)
p.add_argument("--out", required=True)
p.add_argument("--base", required=True, help="origin of the BEFORE server, e.g. http://main.localhost:18801")
p.add_argument("--fix", required=True, help="origin of the AFTER server, e.g. http://pr.localhost:18802")
p.add_argument("--base-label", default="main")
p.add_argument("--fix-label", default="PR")
p.add_argument("--round", type=int, default=8000, help="ms per round; the same for both sides")
p.add_argument("--port", type=int, default=18800, help="static server for compare.html")
p.add_argument("--session", default="", help="agent-browser session name (default: beforeafter-<side>)")
a = p.parse_args()

session = a.session or f"beforeafter-{a.side}"
scenes = json.load(open(a.scenes))["scenes"]
query = urllib.parse.urlencode({
    "only": a.side, "base": a.base, "fix": a.fix, "baseLabel": a.base_label, "fixLabel": a.fix_label,
    "harness": os.path.join(HERE, "side.html"), "round": a.round,
})
page = f"http://127.0.0.1:{a.port}/compare.html?{query}"
out = os.path.abspath(a.out)
os.makedirs(os.path.dirname(out), exist_ok=True)
if os.path.exists(out):
    os.remove(out)
env = dict(os.environ, SIDE=a.side, ORIGIN=a.base if a.side == "base" else a.fix)


def play(scene: dict, timeout: float = 900.0) -> None:
    """Run one scene to its end. `sh` (a shell command, e.g. the one that starts
    this side's server for a cold-start scene) is started first, in the
    background, with SIDE and ORIGIN in its environment."""
    scene = dict(scene)
    command = scene.pop("sh", None)
    scene.pop("warm", None)
    if command:
        subprocess.Popen(command, shell=True, env=env, start_new_session=True,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    js(session, f"window.scene(JSON.parse({json.dumps(json.dumps(scene))})); 'started'")
    t0 = time.time()
    while js(session, "window.__done ? 'done' : 'wait'") != "done":
        if time.time() - t0 > timeout:
            raise SystemExit(f"scene {scene.get('title')!r} did not finish in {timeout:.0f}s")
        time.sleep(1)


with static_server(a.port):
    ab(session, "set", "viewport", str(WIDTH), str(HEIGHT))
    ab(session, "set", "media", "dark")
    # ONE UNRECORDED RUN of every scene marked `warm`, so neither side pays the
    # browser's first-load costs (fonts, chunks, caches) on camera.
    warm = [s for s in scenes if s.get("warm") and not s.get("fromStart")]
    if warm:
        ab(session, "open", page, check=True)
        for scene in warm:
            play(dict(scene, rounds=1))
    print(ab(session, "record", "start", out, page, check=True))
    time.sleep(1.5)
    js(session, "window.sync(); 'ok'")  # the mark runs.py places the log by
    time.sleep(1.5)
    for scene in scenes:
        play(scene)
    log = js(session, "JSON.stringify(window.__log)") or []
    sync = js(session, "String(window.__sync)")
    print(ab(session, "record", "stop"))
    ab(session, "close")

for row in log:
    print(f"{row['side']}  {row['scene'][:50]:50}  run {row['round']}  {row['ms']:>7} ms  {row['event']}  {row.get('count')}")
# What compose.py reads beside the clip: every run in page time, and the page
# time of the sync mark (runs.py).
json.dump({"sync": float(sync), "runs": log}, open(os.path.splitext(out)[0] + ".log.json", "w"), indent=1)
