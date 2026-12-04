#!/bin/zsh
# encode.sh <clip> <name>: $OUT/raw-<clip> (record.js) -> $OUT/final/<name>.{mp4,webm,jpg} + <name>-sheet.png
# Trims to the acted span from <clip>-meta.json, crops the 1280x801 capture to
# 1280x713 (the parked pointer at y=760 falls outside), 1120x624 at 20 fps.
# mp4: H.264 crf 24 (WKWebView). webm: VP9 crf 33 (the bundled CEF has no H.264).
# Poster = the last frame (StepVideo holds the last frame; no loop).
set -e
cd ${OUT:-$PWD/out}
n=$1; o=$2; m=$n-meta.json
s=$(python3 -I -c "import json;print(json.load(open('$m'))['start'])"); e=$(python3 -I -c "import json;print(json.load(open('$m'))['end'])"); f=$(python3 -I -c "import json;print(json.load(open('$m'))['file'])")
mkdir -p final
ffmpeg -loglevel error -y -ss $s -to $e -i raw-$n/$f -vf "fps=20,crop=1280:713:0:0,scale=1120:624:flags=lanczos" -c:v libx264 -preset slow -crf 24 -pix_fmt yuv420p -movflags +faststart -an final/$o.mp4
ffmpeg -loglevel error -y -i final/$o.mp4 -c:v libvpx-vp9 -crf 33 -b:v 0 -row-mt 1 -deadline good -cpu-used 2 -pix_fmt yuv420p -an final/$o.webm
ffmpeg -loglevel error -y -sseof -0.1 -i final/$o.mp4 -frames:v 1 -q:v 3 final/$o.jpg
ffmpeg -loglevel error -y -i final/$o.mp4 -vf "fps=1.5,scale=400:-1,tile=4x3" -frames:v 1 final/$o-sheet.png
printf '%s mp4=%s webm=%s dur=%s\n' $o $(stat -f %z final/$o.mp4) $(stat -f %z final/$o.webm) $(ffprobe -v error -show_entries format=duration -of csv=p=0 final/$o.mp4)
