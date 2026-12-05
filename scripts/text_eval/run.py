#!/usr/bin/env python3
import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from build import HERE, OUT

MODEL = os.environ.get("TEXTABL_MODEL", "opus")
EFFORT = os.environ.get("TEXTABL_EFFORT", "high")
PARALLEL = int(os.environ.get("TEXTABL_PARALLEL", "6"))
BUDGET = os.environ.get("TEXTABL_BUDGET_USD", "20")


def run(r):
    meta = OUT / "meta"
    out = meta / "transcripts" / f"{r['rid']}.jsonl"
    if out.exists() and '"type":"result"' in out.read_text():
        return r["rid"], "cached"
    cwd = OUT / "runs" / r["rid"]
    home = os.environ["HOME"]
    env = {"HOME": home, "USER": os.environ["USER"], "LOGNAME": os.environ["USER"],
           "PATH": f"/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:{home}/.local/bin",
           "SHELL": "/bin/zsh", "TERM": "xterm-256color", "LANG": "en_US.UTF-8",
           "TMPDIR": f"{cwd}/.tmp/"}
    empty_mcp = meta / "empty-mcp.json"
    empty_mcp.write_text('{"mcpServers": {}}')
    argv = ["claude", "-p", (HERE / "tasks" / r["task"] / "prompt.txt").read_text(),
            "--model", MODEL, "--effort", EFFORT, "--setting-sources", "project",
            "--settings", str(meta / "settings" / f"{r['rid']}.json"),
            "--strict-mcp-config", "--mcp-config", str(empty_mcp),
            "--permission-mode", "acceptEdits", "--max-budget-usd", BUDGET,
            "--output-format", "stream-json", "--verbose"]
    start = time.time()
    with open(out, "w") as f:
        code = subprocess.run(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                              stdout=f, stderr=subprocess.STDOUT, timeout=5400).returncode
    return r["rid"], f"exit={code} {time.time() - start:.0f}s"


def main():
    runs = json.loads((OUT / "meta" / "runs.json").read_text())["runs"]
    only = set(sys.argv[1:])
    todo = [r for r in runs if not only or r["rid"] in only]
    (OUT / "meta" / "transcripts").mkdir(exist_ok=True)
    with ThreadPoolExecutor(PARALLEL) as pool:
        for rid, status in pool.map(run, todo):
            print(rid, status, flush=True)


if __name__ == "__main__":
    main()
