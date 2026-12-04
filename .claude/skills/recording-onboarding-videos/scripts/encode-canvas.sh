#!/bin/zsh
# encode-canvas.sh: $OUT/cv-frames/*.png (canvas-frames.js) -> $OUT/final/canvas.{mp4,webm,jpg} + sheet.
# At 20 fps: 0.8 s (16 frames) on the first shot, 0.1 s (2 frames) per zoom step,
# 2.5 s (50 frames) on the settled last shot. An explicit numbered sequence, not
# the concat demuxer (its per-file durations drifted: 9 s planned came out 11.6 s).
set -e
cd ${OUT:-$PWD/out}
fr=(cv-frames/*.png); n=${#fr}
rm -rf cv-seq; mkdir cv-seq; k=0
for i in {1..$n}; do r=2; [[ $i == 1 ]] && r=16; [[ $i == $n ]] && r=50
  for j in {1..$r}; do ln -s ../${fr[$i]} cv-seq/$(printf %05d $k).png; k=$((k+1)); done; done
mkdir -p final
ffmpeg -loglevel error -y -framerate 20 -i cv-seq/%05d.png -vf "crop=1280:713:0:0,scale=1120:624:flags=lanczos" -c:v libx264 -preset slow -crf 24 -pix_fmt yuv420p -movflags +faststart -an final/canvas.mp4
ffmpeg -loglevel error -y -i final/canvas.mp4 -c:v libvpx-vp9 -crf 33 -b:v 0 -row-mt 1 -deadline good -cpu-used 2 -pix_fmt yuv420p -an final/canvas.webm
ffmpeg -loglevel error -y -sseof -0.1 -i final/canvas.mp4 -frames:v 1 -q:v 3 final/canvas.jpg
ffmpeg -loglevel error -y -i final/canvas.mp4 -vf "fps=1.5,scale=400:-1,tile=4x3" -frames:v 1 final/canvas-sheet.png
printf 'canvas mp4=%s webm=%s dur=%s\n' $(stat -f %z final/canvas.mp4) $(stat -f %z final/canvas.webm) $(ffprobe -v error -show_entries format=duration -of csv=p=0 final/canvas.mp4)
