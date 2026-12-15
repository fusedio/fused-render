"""Where each timed run and each walkthrough scene sits in a recorded clip.

    runs.py <clip.webm>   ->   {"offset", "runs": [[start_s, end_s], …]}

WHICH runs there are, and how long each took, comes from the recorder's log
(`<clip>.log.json`, written by record.py from compare.html's `window.__log`), in
the page's own time. WHERE that is in the clip comes from the SYNC MARK: a 16px
square in the frame's top left corner that goes white once, at a page time the
log also holds. The frame it turns white on gives the offset between the two
clocks, which is a second or so and differs from take to take.

This is how compose.py lines the two clips up on the frame each clock starts,
whatever either recording's lead-in was, and however short a run is (reading the
clock's digits off the pixels cannot see a 40 ms run).
"""
import json
import os
import subprocess
import sys

FPS = 20
SIZE = 16  # the sync mark's box, at 0,0


def find_runs(clip: str) -> dict:
    log = json.load(open(os.path.splitext(clip)[0] + ".log.json"))
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-t", "30", "-i", clip, "-vf", f"fps={FPS},crop={SIZE}:{SIZE}:0:0",
         "-f", "rawvideo", "-pix_fmt", "gray", "-"],
        capture_output=True, check=True).stdout
    n = len(raw) // (SIZE * SIZE)
    lit = [sum(raw[i * SIZE * SIZE:(i + 1) * SIZE * SIZE]) / (SIZE * SIZE) > 128 for i in range(n)]
    if True not in lit:
        sys.exit(f"{clip}: no sync mark in its first 30 s. Was it recorded with record.py at a 1480x860 viewport?")
    offset = lit.index(True) / FPS - log["sync"] / 1000.0
    return {
        "offset": round(offset, 2),
        "runs": [[round(r["at"] / 1000.0 + offset, 2), round((r["at"] + r["ms"]) / 1000.0 + offset, 2)]
                 for r in log["runs"]],
        # "run": a timed action. "walk": a walkthrough scene, start to end.
        "kinds": [r.get("kind", "run") for r in log["runs"]],
    }


if __name__ == "__main__":
    print(json.dumps(find_runs(sys.argv[1])))
