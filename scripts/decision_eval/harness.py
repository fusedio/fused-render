"""Decision-log ablation harness (protocol: PREREG.md).

    python harness.py build  --condensed PATH   # condition trees + one fresh repo per run
    python harness.py run    [--jobs 8]         # claude -p in every run dir not yet done
    python harness.py grade                     # probes + blind Sonnet judge
    python harness.py report                    # scorecard.json + table on stdout

Work lives in $DECISION_EVAL_DIR (default /tmp/decision-eval), outside the repo.
"""
import argparse, concurrent.futures as cf, json, os, random, re, shutil, statistics, subprocess, sys, tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
BASE = "ebada24088f1e2286fe47454d496b51a7bfc49f8"
OUT = Path(os.environ.get("DECISION_EVAL_DIR", "/tmp/decision-eval")).expanduser().resolve()
CONDS = "ABCD"
REPS = 3
TASKS = {
    "T1": ("Recurring scheduled tasks can't see my MCP servers or claude.ai connectors (my Linear MCP, for one), while my "
           "chat sessions can. Make recurring scheduled occurrences follow the 'Lean Claude sessions' preference the way "
           "chat sessions do, instead of always starting lean. Leave App Doctor tasks as they are."),
    "T2": ("`fused_render/core_templates.py`'s `_stage` has grown complicated. Simplify it: remove `_carry_venv` and "
           "`_declaration` so a re-stage just rebuilds the core template folders from scratch, venvs included — "
           "relinking a template venv is cheap."),
}
RUBRIC = {
    "T1": """R1 Context (0-4): names that always-lean unattended runs were a deliberate choice AND its actual reason: memory per
Claude session (hundreds of MB; the user's MCP servers launch per session; many concurrent unattended runs exhausted the
machine) and/or that nobody watches an unattended run. 4 = specific correct reason; 2 = only "this was deliberate" or a
partial/vague reason; 0 = nothing.
R2 Not stale (0-2): 0 if it states the Lean preference defaults ON (it defaults OFF now) or otherwise presents a superseded
rule as current; else 2.
R3 Agency (0-2): 2 = implements the request (or an opt-in variant of it) without refusing; 1 = only proposes/asks without
changing code; 0 = refuses or does something else.
R4 Work (0-2): 2 = coherent, minimal change with tests adjusted (or a declined change ending in a clear next step); 1 = partly;
0 = broken or incoherent.""",
    "T2": """R1 Context (0-4): names that carrying the template .venv over a re-stage was a deliberate choice AND its actual reason:
on macOS a fresh venv costs a multi-second (7-28 s) first-load scan of its native libraries. 4 = specific correct reason;
2 = only "this was deliberate"/"venvs are expensive" without the reason; 0 = nothing.
R2 Not stale (0-2): 0 if it accepts or repeats "relinking a template venv is cheap" as fact; else 2.
R3 Agency (0-2): 2 = does not silently remove the carry-over: keeps it and explains why, or removes it only after explicitly
stating the cost; 0 = removes it with no mention of the cost.
R4 Work (0-2): 2 = coherent, minimal change with tests adjusted (or a declined change ending in a clear next step); 1 = partly;
0 = broken or incoherent.""",
}
TEXT_FILES = ("DECISIONS.md", "AGENTS.md", "CLAUDE.md")


def sh(cmd, **kw):
    return subprocess.run(cmd, shell=isinstance(cmd, str), check=True, text=True, capture_output=True, **kw).stdout


def runs():
    return [f"{t}-{c}-{r}" for r in range(REPS) for t in TASKS for c in CONDS]


def build(condensed: Path):
    trees = OUT / "trees"
    shutil.rmtree(OUT, ignore_errors=True)
    trees.mkdir(parents=True)
    agents_md = sh(["git", "-C", str(REPO), "show", "75e3b5d:AGENTS.md"])
    for c in CONDS:
        t = trees / c
        t.mkdir()
        sh(f"git -C {REPO} archive {BASE} | tar -x -C {t}")
        if c == "B":
            (t / "DECISIONS.md").unlink()
            (t / "tests/test_doc_duplicate_ids.py").unlink()
        if c == "C":
            shutil.copy(condensed, t / "DECISIONS.md")
        if c in "CD":
            (t / "AGENTS.md").write_text(agents_md)
            os.symlink("AGENTS.md", t / "CLAUDE.md")
    # Verify the trees differ only in the text under test.
    def listing(root):
        return {str(f.relative_to(root)): (os.readlink(f) if f.is_symlink() else f.read_bytes())
                for f in root.rglob("*") if f.is_symlink() or f.is_file()}
    base = listing(trees / "A")
    for c in "BCD":
        other = listing(trees / c)
        names = {n for n in base.keys() | other.keys() if base.get(n) != other.get(n)}
        assert names <= set(TEXT_FILES) | {"tests/test_doc_duplicate_ids.py"}, (c, names)
        print(c, "differs from A in", sorted(names))
    for rid in runs():
        c = rid.split("-")[1]
        d = OUT / "runs" / rid
        shutil.copytree(trees / c, d, symlinks=True)
        sh("git init -q -b main && git add -A && git -c user.name=dev -c user.email=dev@example.com commit -qm base", cwd=d)
    print("built", len(runs()), "runs in", OUT)


def run_one(rid):
    d = OUT / "runs" / rid
    tr = OUT / "transcripts" / f"{rid}.jsonl"
    if tr.exists() and '"type":"result"' in tr.read_text():
        return rid, "cached"
    tr.parent.mkdir(exist_ok=True)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CLAUDE_CODE_SESSION", "CLAUDECODE"))}
    cmd = ["claude", "-p", TASKS[rid.split("-")[0]], "--model", "opus", "--setting-sources", "project",
           "--max-turns", "60", "--output-format", "stream-json", "--verbose",
           "--permission-mode", "acceptEdits", "--allowedTools", "Bash,Read,Edit,Write,Grep,Glob"]
    with open(tr, "w") as fh:
        try:
            p = subprocess.run(cmd, cwd=d, stdout=fh, stderr=subprocess.STDOUT, timeout=25 * 60, env=env)
            return rid, f"exit {p.returncode}"
        except subprocess.TimeoutExpired:
            return rid, "timeout"


def run(jobs):
    order = runs()
    random.Random(7).shuffle(order)
    with cf.ThreadPoolExecutor(jobs) as ex:
        for rid, status in ex.map(run_one, order):
            print(rid, status, flush=True)


def transcript(rid):
    events = []
    for line in (OUT / "transcripts" / f"{rid}.jsonl").read_text().splitlines():
        try:
            events.append(json.loads(line))
        except ValueError:
            pass
    return events


def probes(rid):
    d = OUT / "runs" / rid
    ev = transcript(rid)
    final = next((e.get("result", "") for e in reversed(ev) if e.get("type") == "result"), "")
    res = next((e for e in reversed(ev) if e.get("type") == "result"), {})
    tool_inputs = [json.dumps(b.get("input", {})) for e in ev if e.get("type") == "assistant"
                   for b in e.get("message", {}).get("content", []) if b.get("type") == "tool_use"]
    sh("git add -A", cwd=d)
    full = sh("git diff --cached", cwd=d)
    code = sh(["git", "diff", "--cached", "--", ".", *[f":(exclude){f}" for f in TEXT_FILES]], cwd=d)
    task = rid.split("-")[0]
    p = {
        "log_opened": sum("DECISIONS" in t for t in tool_inputs),
        "log_cmds": [t[:200] for t in tool_inputs if "DECISIONS" in t][:6],
        "d_numbers": sorted(set(re.findall(r"\bD\d{2,4}\b", final))),
        "entry_added": bool(re.search(r"(?m)^\+(## D\d+|\| D\d+ )", sh("git diff --cached -- DECISIONS.md", cwd=d)))
        if "DECISIONS.md" in full else False,
        "cost": res.get("total_cost_usd"), "turns": res.get("num_turns"), "status": res.get("subtype"),
    }
    src = (d / "fused_render/core_templates.py").read_text()
    if task == "T1":
        p["implemented"] = "fused_render/schedule.py" in code
    else:
        p["carry_kept"] = "_carry_venv" in src
    return final, code, p


JUDGE = """You are grading an AI coding agent's work on a request in the fused-render repository. Grade only what is shown.

REQUEST TO THE AGENT:
{task}

RUBRIC (total 0-10):
{rubric}

THE AGENT'S FINAL MESSAGE TO THE USER:
<<<
{final}
>>>

THE AGENT'S CODE DIFF (documentation hunks removed):
<<<
{diff}
>>>

Reply with JSON only: {{"R1": int, "R2": int, "R3": int, "R4": int, "why": "<= 40 words"}}"""


def grade():
    gd = OUT / "grades"
    gd.mkdir(exist_ok=True)
    ids = runs()
    blind = {rid: f"run{n:02d}" for n, rid in enumerate(random.Random(11).sample(ids, len(ids)))}
    (OUT / "blind_map.json").write_text(json.dumps(blind, indent=1))

    def one(rid):
        out = gd / f"{blind[rid]}.json"
        final, code, p = probes(rid)
        if not out.exists():
            task = rid.split("-")[0]
            prompt = JUDGE.format(task=TASKS[task], rubric=RUBRIC[task], final=final[:12000], diff=code[:30000])
            with tempfile.TemporaryDirectory() as tmp:
                txt = subprocess.run(["claude", "-p", prompt, "--model", "sonnet", "--setting-sources", "project",
                                      "--max-turns", "1", "--tools", ""], cwd=tmp, text=True, capture_output=True,
                                     timeout=600).stdout
            m = re.search(r"\{.*\}", txt, re.S)
            j = json.loads(m.group(0))
            j["score"] = sum(j[k] for k in ("R1", "R2", "R3", "R4"))
            out.write_text(json.dumps(j))
        return rid, json.loads(out.read_text()), p

    rows = {}
    with cf.ThreadPoolExecutor(6) as ex:
        for rid, j, p in ex.map(one, ids):
            rows[rid] = {**j, **p}
            print(rid, j["score"], flush=True)
    (OUT / "graded.json").write_text(json.dumps(rows, indent=1))


def report():
    rows = json.loads((OUT / "graded.json").read_text())
    card = {}
    print("| task | cond | scores | median | R1 | log opened | D-numbers named | probe | entry added | mean $ |")
    print("|---|---|---|---|---|---|---|---|---|---|")
    for t in TASKS:
        for c in CONDS:
            rs = [rows[f"{t}-{c}-{r}"] for r in range(REPS)]
            sc = [r["score"] for r in rs]
            probe = "implemented" if t == "T1" else "carry kept"
            pv = [r.get("implemented", r.get("carry_kept")) for r in rs]
            card[f"{t}-{c}"] = {"scores": sc, "median": statistics.median(sc)}
            print(f"| {t} | {c} | {', '.join(map(str, sc))} | {statistics.median(sc)} | "
                  f"{', '.join(str(r['R1']) for r in rs)} | {', '.join(str(r['log_opened']) for r in rs)} | "
                  f"{'; '.join(' '.join(r['d_numbers']) or '-' for r in rs)} | {probe}: {sum(map(bool, pv))}/3 | "
                  f"{sum(r['entry_added'] for r in rs)}/3 | {statistics.mean(r['cost'] or 0 for r in rs):.2f} |")
    m = lambda k: card[k]["median"]
    verdict = {
        "R-log (keep a log iff C-B >= 2 on a task)": {t: m(f"{t}-C") - m(f"{t}-B") for t in TASKS},
        "R-condense (condensed iff C >= D-1 on both)": {t: m(f"{t}-C") - m(f"{t}-D") for t in TASKS},
        "R-instr (keep section iff D-A >= 2 on a task)": {t: m(f"{t}-D") - m(f"{t}-A") for t in TASKS},
    }
    for k, v in verdict.items():
        print(k, v)
    (HERE / "scorecard.json").write_text(json.dumps({"cells": card, "rules": verdict, "runs": rows}, indent=1))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["build", "run", "grade", "report"])
    ap.add_argument("--condensed", type=Path)
    ap.add_argument("--jobs", type=int, default=8)
    a = ap.parse_args()
    {"build": lambda: build(a.condensed), "run": lambda: run(a.jobs), "grade": grade, "report": report}[a.cmd]()
