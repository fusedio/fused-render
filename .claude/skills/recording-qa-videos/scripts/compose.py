"""Cut the recorded clip(s) into the finished video.

    # one build (a walkthrough recorded with record.py --single)
    compose.py --single out/fix.webm --out out/qa.mp4 [--intro … --outro …]

    # before / after
    compose.py --base out/base.webm --fix out/fix.webm --out out/before-after.mp4 \
        [--intro out/intro.png] [--outro out/outro.png] [--badge out/badge.png]

Before/after: the left half of every frame comes from the BEFORE clip, the right
half from the AFTER clip, and each pair of segments is lined up on the frame it
starts (runs.py: the recorder's log, placed in the clip by the sync mark). A
segment is one timed run or one walkthrough scene. Where one side of a timed
run takes much longer than the other, the wait is shown at `--speed`x with the
badge over it, and the last seconds in real time, so the viewer sees both
finishes. Walkthroughs are never sped up: their captions have to be read.
"""
import argparse
import os
import subprocess
import sys
import tempfile

from kit import HEIGHT, WIDTH
from runs import find_runs

p = argparse.ArgumentParser()
p.add_argument("--single", help="the one clip of a single-build video")
p.add_argument("--base")
p.add_argument("--fix")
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
if bool(a.single) == bool(a.base and a.fix):
    sys.exit("give either --single CLIP, or both --base and --fix")

HALF = WIDTH // 2
ENC = ["-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-r", "20", "-an"]
LEAD = 1.0   # seconds of stillness before each segment starts
TAIL = 2.0   # seconds to read the result


def ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", *args], check=True)


parts = tempfile.mkdtemp(prefix="qa-video-")
names = []


def card(png: str, seconds: float, name: str) -> None:
    ffmpeg("-loop", "1", "-t", str(seconds), "-i", png, "-vf", f"fps=20,scale={WIDTH}:{HEIGHT}", *ENC,
           os.path.join(parts, name))
    names.append(name)


def cut(i: int, inputs: list, graph: str) -> None:
    name = f"{10 + i:02d}-part.mp4"
    ffmpeg(*inputs, "-filter_complex", graph, "-map", "[out]", *ENC, os.path.join(parts, name))
    names.append(name)


def seek(start: float) -> str:
    return f"{max(0.0, start - LEAD):.2f}"


if a.intro:
    card(a.intro, a.intro_seconds, "00-intro.mp4")

if a.single:
    found = find_runs(a.single)
    if not found["runs"]:
        sys.exit("the clip's log holds no runs")
    for i, (s0, s1) in enumerate(found["runs"]):
        cut(i, ["-ss", seek(s0), "-i", a.single],
            f"[0:v]fps=20,tpad=stop_mode=clone:stop_duration=600,trim=0:{LEAD + (s1 - s0) + TAIL:.2f},"
            "setpts=PTS-STARTPTS[out]")
        print(f"{found['kinds'][i]} {i}: {s1 - s0:.1f}s")
else:
    before, after = find_runs(a.base), find_runs(a.fix)
    if len(before["runs"]) != len(after["runs"]) or not before["runs"] or before["kinds"] != after["kinds"]:
        sys.exit(f"the clips do not hold the same segments: before {before['kinds']}, after {after['kinds']}. "
                 "Record both sides from the same scenes file; check each clip's .log.json.")
    for i, ((b0, b1), (f0, f1)) in enumerate(zip(before["runs"], after["runs"])):
        slow, fast = max(b1 - b0, f1 - f0), min(b1 - b0, f1 - f0)
        # Both clips start LEAD before their own segment does, so the two start together.
        inputs = ["-ss", seek(b0), "-i", a.base, "-ss", seek(f0), "-i", a.fix]
        halves = (
            f"[0:v]fps=20,tpad=stop_mode=clone:stop_duration=600,crop={HALF}:{HEIGHT}:0:0,setpts=PTS-STARTPTS[l];"
            f"[1:v]fps=20,tpad=stop_mode=clone:stop_duration=600,crop={HALF}:{HEIGHT}:{HALF}:0,setpts=PTS-STARTPTS[r];"
            "[l][r]hstack=inputs=2[full];")
        real_until = LEAD + fast + 4.0          # the quick side is done, then 4 s more in real time
        fast_until = LEAD + slow - 3.0          # then fast, until 3 s before the slow side lands
        timed = before["kinds"][i] == "run"
        if timed and slow - fast >= a.fast_after and fast_until - real_until >= 2.0:
            graph = halves + (
                "[full]split=3[a][b][c];"
                f"[a]trim=0:{real_until:.2f},setpts=PTS-STARTPTS[a1];"
                f"[b]trim={real_until:.2f}:{fast_until:.2f},setpts=(PTS-STARTPTS)/{a.speed}[b0];")
            if a.badge:
                inputs += ["-loop", "1", "-i", a.badge]
                graph += f"[2:v]fps=20[badge];[b0][badge]overlay={HALF - 110}:16:shortest=1[b1];"
            else:
                graph += "[b0]null[b1];"
            graph += (f"[c]trim={fast_until:.2f}:{LEAD + slow + 3.5:.2f},setpts=PTS-STARTPTS[c1];"
                      "[a1][b1][c1]concat=n=3:v=1:a=0[out]")
        else:
            graph = halves + f"[full]trim=0:{LEAD + slow + TAIL:.2f},setpts=PTS-STARTPTS[out]"
        cut(i, inputs, graph)
        print(f"{before['kinds'][i]} {i}: before {b1 - b0:.1f}s, after {f1 - f0:.1f}s")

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
