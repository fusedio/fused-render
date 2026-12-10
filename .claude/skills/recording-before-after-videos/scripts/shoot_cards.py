"""Photograph the video's cards (intro, outro, the speed badge) from cards.html.

    shoot_cards.py --data cards.json --out out

Writes out/intro.png, out/outro.png (1480x860) and out/badge.png (220x44).
"""
import argparse
import os
import shutil
import subprocess
import time

from kit import HEIGHT, HERE, WIDTH, ab, js, static_server

p = argparse.ArgumentParser()
p.add_argument("--data", required=True)
p.add_argument("--out", required=True)
p.add_argument("--port", type=int, default=18800)
a = p.parse_args()

out = os.path.abspath(a.out)
os.makedirs(out, exist_ok=True)
# cards.html fetches its words from the static server: stage the file under it.
staged = os.path.join(HERE, "out", "cards.json")
os.makedirs(os.path.dirname(staged), exist_ok=True)
shutil.copyfile(a.data, staged)
session = "beforeafter-cards"
with static_server(a.port):
    ab(session, "set", "viewport", str(WIDTH), str(HEIGHT))
    ab(session, "set", "media", "dark")
    for card in ("intro", "outro", "badge"):
        ab(session, "open", f"http://127.0.0.1:{a.port}/cards.html?card={card}&data=out/cards.json", check=True)
        for _ in range(50):
            if js(session, "document.body.dataset.ready || ''") == "1":
                break
            time.sleep(0.1)
        ab(session, "screenshot", os.path.join(out, f"{card}.png"), check=True)
    ab(session, "close")
whole = os.path.join(out, "badge.png")
cut = os.path.join(out, "badge-cut.png")
# The screenshot is taken at the device's pixel ratio; scale to the viewport, then cut the badge.
subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", whole,
                "-vf", f"scale={WIDTH}:{HEIGHT},crop=220:44:0:0", cut], check=True)
os.replace(cut, whole)
print("cards in", out)
