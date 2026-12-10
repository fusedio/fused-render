"""Cut the two per-side clips into one side-by-side video.

    compose.py --base out/base.webm --fix out/fix.webm --out out/before-after.mp4 \
        [--intro out/intro.png] [--outro out/outro.png] [--badge out/badge.png]

The left half of every frame comes from the BEFORE clip, the right half from the
AFTER clip. Each pair of runs is lined up on the frame its stopwatch starts
(runs.py: the recorder's log, placed in the clip by the sync mark). Where one side takes much longer than the
other, the wait is shown at `--speed`x with the badge over it, and the last
seconds in real time, so the viewer sees both finishes.
"""
import argparse
import os
import subprocess
import sys
import tempfile

from kit import HEIGHT, WIDTH
from runs import find_runs

p = argparse.ArgumentParser()
p.add_argument("--base", required=True)
p.add_argument("--fix", required=True)
p.add_argument("--out", required=True)
p.add_argument("--intro")
p.add_argument("--outro")
p.add_argument("--badge", help="a 220x44 PNG shown while the video runs fast")
p.add_argument("--intro-seconds", type=float, default=5)
p.add_argument("--outro-seconds", type=float, default=7)
p.add_argument("--fast-after", type=float, default=12,
               help="seconds one side must trail the other before the wait is sped up")
p.add_argument("--speed", type=int, default=8)
a = p.parse_args()

HALF = WIDTH // 2
ENC = ["-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-r", "20", "-an"]
LEAD = 1.0  # seconds of stillness before each clock starts


def ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", *args], check=True)


base, fix = find_runs(a.base)["runs"], find_runs(a.fix)["runs"]
if len(base) != len(fix) or not base:
    sys.exit(f"the clips do not hold the same runs: before {len(base)}, after {len(fix)}. "
             "Record both sides from the same scenes file; check each clip's .log.json.")

parts = tempfile.mkdtemp(prefix="before-after-")
names = []


def card(png: str, seconds: float, name: str) -> None:
    ffmpeg("-loop", "1", "-t", str(seconds), "-i", png, "-vf", f"fps=20,scale={WIDTH}:{HEIGHT}", *ENC,
           os.path.join(parts, name))
    names.append(name)


if a.intro:
    card(a.intro, a.intro_seconds, "00-intro.mp4")

for i, ((b0, b1), (f0, f1)) in enumerate(zip(base, fix)):
    slow, fast = max(b1 - b0, f1 - f0), min(b1 - b0, f1 - f0)
    # Both clips start LEAD before their own clock does, so the clocks start together.
    inputs = ["-ss", f"{max(0.0, b0 - LEAD):.2f}", "-i", a.base, "-ss", f"{max(0.0, f0 - LEAD):.2f}", "-i", a.fix]
    halves = (
        f"[0:v]fps=20,tpad=stop_mode=clone:stop_duration=600,crop={HALF}:{HEIGHT}:0:0,setpts=PTS-STARTPTS[l];"
        f"[1:v]fps=20,tpad=stop_mode=clone:stop_duration=600,crop={HALF}:{HEIGHT}:{HALF}:0,setpts=PTS-STARTPTS[r];"
        "[l][r]hstack=inputs=2[full];")
    real_until = LEAD + fast + 4.0          # the quick side is done, then 4 s more in real time
    fast_until = LEAD + slow - 3.0          # then fast, until 3 s before the slow side lands
    name = f"{10 + i:02d}-run.mp4"
    if slow - fast >= a.fast_after and fast_until - real_until >= 2.0:
        end = LEAD + slow + 3.5
        graph = halves + (
            "[full]split=3[a][b][c];"
            f"[a]trim=0:{real_until:.2f},setpts=PTS-STARTPTS[a1];"
            f"[b]trim={real_until:.2f}:{fast_until:.2f},setpts=(PTS-STARTPTS)/{a.speed}[b0];")
        if a.badge:
            inputs += ["-loop", "1", "-i", a.badge]
            graph += f"[2:v]fps=20[badge];[b0][badge]overlay={HALF - 110}:16:shortest=1[b1];"
        else:
            graph += "[b0]null[b1];"
        graph += (f"[c]trim={fast_until:.2f}:{end:.2f},setpts=PTS-STARTPTS[c1];"
                  "[a1][b1][c1]concat=n=3:v=1:a=0[out]")
    else:
        # the slower side lands, then 2 s to read it
        graph = halves + f"[full]trim=0:{LEAD + slow + 2.0:.2f},setpts=PTS-STARTPTS[out]"
    ffmpeg(*inputs, "-filter_complex", graph, "-map", "[out]", *ENC, os.path.join(parts, name))
    names.append(name)
    print(f"run {i}: before {b1 - b0:.1f}s, after {f1 - f0:.1f}s")

if a.outro:
    card(a.outro, a.outro_seconds, "99-outro.mp4")

listing = os.path.join(parts, "list.txt")
with open(listing, "w") as fh:
    fh.writelines(f"file '{n}'\n" for n in names)  # paths are relative to the list file
os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
ffmpeg("-f", "concat", "-safe", "0", "-i", listing, "-c", "copy", a.out)
print(subprocess.run(
    ["ffprobe", "-v", "error", "-show_entries", "format=duration,size:stream=width,height",
     "-of", "default=nw=1", a.out], capture_output=True, text=True).stdout.strip())
