"""Shared by record.py and shoot_cards.py: the headless browser and the static
server that serves this folder (compare.html, cards.html)."""
import contextlib
import json
import os
import socket
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
#: The recording's frame. compare.html's layout, runs.py's clock box and
#: compose.py's crops all assume it.
WIDTH, HEIGHT = 1480, 860


def ab(session: str, *args: str, check: bool = False) -> str:
    """One `agent-browser` call in `session`; its last output line."""
    out = subprocess.run(["agent-browser", "--session", session, *args],
                         capture_output=True, text=True)
    if check and out.returncode != 0:
        sys.exit(f"agent-browser {' '.join(args[:2])} failed: {out.stderr.strip() or out.stdout.strip()}")
    lines = out.stdout.strip().splitlines()
    return lines[-1] if lines else ""


def js(session: str, code: str):
    """Evaluate `code` in the page; the value, JSON-decoded (None if it is not JSON)."""
    raw = ab(session, "eval", code)
    try:
        value = json.loads(raw)
    except ValueError:
        return None
    # A string result arrives quoted once; a JSON.stringify result twice.
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return value
    return value


def _listening(port: int) -> bool:
    with socket.socket() as s:
        s.settimeout(0.3)
        return s.connect_ex(("127.0.0.1", port)) == 0


@contextlib.contextmanager
def static_server(port: int):
    """Serve this folder on 127.0.0.1:<port> for the length of the block. A
    server already on the port is used as it is and left running."""
    if _listening(port):
        yield
        return
    proc = subprocess.Popen([sys.executable, "-m", "http.server", str(port), "--bind", "127.0.0.1"],
                            cwd=HERE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(50):
            if _listening(port):
                break
            time.sleep(0.1)
        yield
    finally:
        proc.terminate()
