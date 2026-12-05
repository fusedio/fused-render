#!/usr/bin/env python3
import json
import os
import re
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from build import REPO

HERE = Path(__file__).resolve().parent
PROMPT = """You are auditing agent-facing documentation in this repository (the working directory).
For each numbered claim below, taken from a markdown doc, decide which class it belongs to, checking the code with Grep/Read where needed (spend at most a few searches per claim):

- restates: the code, a docstring, a type, a config file or an existing test already says this; deleting the sentence loses nothing an agent could not read from the code.
- enforceable: a lint, type, test or script could check this mechanically, and none does yet.
- judgment: a rationale, constraint or trade-off no automated check could capture and the code does not state.

Also flag obsolete=true when the claim describes code, files or behaviour that no longer exist.

Reply with a JSON array only, one object per claim, in order:
[{"id": <id>, "class": "restates"|"enforceable"|"judgment", "obsolete": true|false, "evidence": "<path:line or 'none', at most 20 words>"}]

Claims:
"""


def classify(batch):
    text = "\n".join(f"[{c['id']}] ({c['path']}) {c['claim']}" for c in batch)
    home = os.environ["HOME"]
    r = subprocess.run(
        ["claude", "-p", "--model", "sonnet", "--tools", "Read,Grep,Glob", "--setting-sources", "project",
         "--settings", '{"autoMemoryEnabled": false}', "--strict-mcp-config", "--mcp-config",
         str(HERE / "results" / "empty-mcp.json"), "--output-format", "json", "--max-budget-usd", "3"],
        input=PROMPT + text, cwd=REPO, capture_output=True, text=True, timeout=1800,
        env={"HOME": home, "USER": os.environ["USER"], "PATH": f"/usr/bin:/bin:/opt/homebrew/bin:{home}/.local/bin",
             "LANG": "en_US.UTF-8"})
    result = json.loads(r.stdout.strip().splitlines()[-1])
    return json.loads(re.search(r"\[.*\]", result["result"], re.S).group(0)), result.get("total_cost_usd")


def main():
    out = HERE / "results"
    (out / "empty-mcp.json").write_text('{"mcpServers": {}}')
    sample = json.loads((out / "domain_sample.json").read_text())
    batches = [sample[i:i + 16] for i in range(0, len(sample), 16)]
    labels, cost = {}, 0.0
    with ThreadPoolExecutor(5) as pool:
        for rows, c in pool.map(classify, batches):
            cost += c or 0
            labels.update({r["id"]: r for r in rows})
    merged = [{**c, **labels.get(c["id"], {"class": "unlabelled"})} for c in sample]
    (out / "domain_sample_labels.json").write_text(json.dumps(merged, indent=1))
    print(json.dumps({"labelled": len(labels), "cost_usd": round(cost, 2)}))


if __name__ == "__main__":
    main()
