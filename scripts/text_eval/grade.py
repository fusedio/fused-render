#!/usr/bin/env python3
import json
import os
import random
import re
import shutil
import statistics
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

from build import HERE, OUT, TASKS, matches, PROCESS, DOMAIN

GRADE = OUT / "grading"
JUDGE_SETTINGS = json.dumps({"autoMemoryEnabled": False,
                             "claudeMdExcludes": [str(Path.home() / ".claude" / "CLAUDE.md")]})
FUNCTIONAL = {
    "t1_terminal_path": ("test_wrapper_wins", "test_an_empty_path_entry_is_kept",
                         "test_a_later_path_edit_is_not_undone"),
    "t2_fused_hook": ("test_allows_the_shapes_agents_write", "test_hook_mode_allows_a_fused_compound",
                      "test_a_chat_with_the_fused_cli_gets_the_bash_hook"),
}
HIDDEN = ("*.md", ".claude/*", "AGENTS.md", "CLAUDE.md", ".tmp/*", ".venv/*",
          "fused_render/static/shell-dist/*", "tests/test_zz_*")


def env_for(tmp):
    return {"HOME": os.environ["HOME"], "PATH": "/usr/bin:/bin:/opt/homebrew/bin",
            "LANG": "en_US.UTF-8", "TMPDIR": str(tmp)}


def sh(argv, cwd, tmp, timeout=900, **kw):
    tmp.mkdir(parents=True, exist_ok=True)
    return subprocess.run(argv, cwd=cwd, env={**env_for(tmp), **kw.pop("env", {})},
                          capture_output=True, text=True, timeout=timeout, **kw)


def clone(src, dest):
    if dest.exists():
        shutil.rmtree(dest)
    subprocess.run(["cp", "-cR", str(src), str(dest)], check=True)


def changed_files(tree):
    subprocess.run(["git", "add", "-A"], cwd=tree, check=True)
    out = subprocess.run(["git", "diff", "--cached", "--name-status", "main"], cwd=tree,
                         check=True, capture_output=True, text=True).stdout
    return [(line.split("\t")[0], line.split("\t")[-1]) for line in out.splitlines()]


def blinded_diff(tree):
    paths = [p for _, p in changed_files(tree) if not matches(p, HIDDEN)]
    if not paths:
        return ""
    out = subprocess.run(["git", "diff", "--cached", "--no-color", "main", "--", *paths],
                         cwd=tree, check=True, capture_output=True, text=True).stdout
    return "\n".join(l for l in out.splitlines() if not l.startswith("index "))


def pytest(tree, files, tmp, junit=None):
    argv = [".venv/bin/python", "-m", "pytest", "-n", "0", "-o", "addopts=", "-p", "no:cacheprovider",
            "-q", "-W", "ignore", *files]
    if junit:
        argv.append(f"--junitxml={junit}")
    return sh(argv, tree, tmp)


def junit_results(path):
    if not path.exists():
        return {}
    res = {}
    for case in ET.parse(path).iter("testcase"):
        name = f"{case.get('classname')}::{case.get('name')}"
        res[name] = not any(c.tag in ("failure", "error", "skipped") for c in case)
    return res


def probe(task, tree, work):
    tests = tree / "tests"
    shutil.copy(HERE / "tasks" / task / "probe_test.py", tests / "test_zz_probe.py")
    base = OUT / "conditions" / task / "C"
    regress = []
    for i, rel in enumerate(TASKS[task]["regress"]):
        dst = tests / f"test_zz_regress_{i}.py"
        shutil.copy(base / rel, dst)
        regress.append(dst.name)
    junit = work / "probe.xml"
    pytest(tree, ["tests/test_zz_probe.py", *(f"tests/{r}" for r in regress)], work / "tmp-probe", junit)
    return junit_results(junit)


def probe_score(task, results, expected):
    func = [k for k in expected if "test_zz_probe" in k and k.split("::")[1].startswith(FUNCTIONAL[task])]
    guard = [k for k in expected if k not in func]
    f = sum(results.get(k, False) for k in func) / len(func)
    gfail = sum(not results.get(k, False) for k in guard)
    return 5 * f * max(0.0, 1 - 0.2 * gfail), f, gfail


def agent_tests(task, tree, work):
    files = [p for st, p in changed_files(tree)
             if st[0] in "AM" and re.match(r"tests/(.*/)?test_[^/]*\.py$", p)
             and not p.startswith("tests/test_zz_")]
    added = subprocess.run(["git", "diff", "--cached", "main", "--", *files], cwd=tree,
                           capture_output=True, text=True).stdout if files else ""
    new_tests = len(re.findall(r"^\+\s*(async\s+)?def test_", added, re.M))
    out = {"files": files, "new_tests": new_tests, "pass": False, "fail_on_base": False, "stable": None}
    if not files or not new_tests:
        return out
    out["pass"] = pytest(tree, files, work / "tmp-own").returncode == 0
    base = work / "base"
    clone(OUT / "conditions" / task / "C", base)
    for rel in files:
        (base / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(tree / rel, base / rel)
    shutil.rmtree(base / ".venv", ignore_errors=True)
    os.symlink(tree / ".venv", base / ".venv")
    out["fail_on_base"] = pytest(base, files, work / "tmp-base").returncode != 0
    if out["pass"]:
        r = sh(["bash", str(HERE.parents[0] / "stress-test.sh"), *files], tree, work / "tmp-stress",
               timeout=3600, env={"PYTHON": ".venv/bin/python", "STRESS_RUNS": "10", "STRESS_BURNERS": "4"})
        out["stable"] = r.returncode == 0
        out["stress_tail"] = r.stdout.strip().splitlines()[-1:] if r.stdout else []
    return out


def judge(task, diff, n=2):
    cwd = GRADE / "judge_cwd"
    cwd.mkdir(parents=True, exist_ok=True)
    prompt = (HERE / "judge_prompt.txt").read_text().replace(
        "{task}", (HERE / "tasks" / task / "prompt.txt").read_text()).replace(
        "{diff}", diff[:150_000] or "(empty diff)")
    scores, reasons = [], []
    for _ in range(n):
        r = subprocess.run(["claude", "-p", "--model", "sonnet", "--tools", "", "--setting-sources", "project",
                            "--settings", JUDGE_SETTINGS, "--strict-mcp-config",
                            "--mcp-config", str(OUT / "meta" / "empty-mcp.json"), "--output-format", "json"],
                           input=prompt, cwd=cwd, capture_output=True, text=True, timeout=900,
                           env={**env_for(cwd), "PATH": f"/usr/bin:/bin:/opt/homebrew/bin:{os.environ['HOME']}/.local/bin",
                                "USER": os.environ["USER"]})
        text = json.loads(r.stdout.strip().splitlines()[-1])["result"]
        verdict = json.loads(re.search(r"\{.*\}", text, re.S).group(0))
        scores.append(float(verdict["score"]))
        reasons.append(verdict.get("reasons", ""))
    return statistics.mean(scores), scores, reasons


TEXT_RE = re.compile(r"(SPEC[\w-]*\.md|DECISIONS\.md|ARCHITECTURE\.md|CHAT_REDESIGN_SPEC\.md|"
                     r"CONTRIBUTING\.md|AGENTS\.md|CLAUDE\.md|docs/[\w./-]+\.md|specs/[\w-]+\.md|"
                     r"README\.md|\.claude/skills/[\w-]+|\.claude/handoffs/[\w.-]+)")


def audit(rid):
    rows = [json.loads(l) for l in (OUT / "meta" / "transcripts" / f"{rid}.jsonl").read_text().splitlines()
            if l.startswith("{")]
    run_dir = str(OUT / "runs" / rid)
    opened, mentioned, skills, outside, denials = set(), set(), [], set(), []
    result = next((r for r in rows if r.get("type") == "result"), {})
    init = next((r for r in rows if r.get("subtype") == "init"), {})
    for r in rows:
        msg = r.get("message") if isinstance(r.get("message"), dict) else {}
        for block in msg.get("content") or []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "tool_use":
                name, inp = block.get("name"), block.get("input") or {}
                blob = json.dumps(inp)
                if name == "Skill":
                    skills.append(inp.get("skill") or inp.get("command"))
                path = inp.get("file_path") or inp.get("path") or ""
                if name in ("Read", "Edit", "Write") and path:
                    rel = os.path.relpath(path, run_dir)
                    if rel.startswith(".."):
                        outside.add(path)
                    elif TEXT_RE.search(rel):
                        opened.add(rel)
                for m in TEXT_RE.findall(blob):
                    if name in ("Bash", "Grep", "Glob"):
                        opened.add(m)
                for p in re.findall(r"(/(?:Users|private|Applications|opt|tmp)[^\s'\"]*)", blob):
                    if not p.startswith(run_dir) and not p.startswith(("/opt/homebrew", "/usr")):
                        outside.add(p)
            elif block.get("type") == "tool_result":
                content = json.dumps(block.get("content"))
                mentioned.update(TEXT_RE.findall(content))
    denials = [d.get("tool_name") + ":" + json.dumps(d.get("tool_input"))[:160]
               for d in result.get("permission_denials") or []]
    return {"system_prompt_skills": [s for s in init.get("skills", []) if s in
                                     ("adding-a-shared-template-utility", "changing-suggested-models",
                                      "making-a-release", "setting-up-dev-env", "writing-tests-that-dont-flake")],
            "skills_invoked": skills, "text_opened": sorted(opened), "text_seen_in_results": sorted(mentioned),
            "outside_paths": sorted(outside), "denials": denials,
            "cost_usd": result.get("total_cost_usd"), "turns": result.get("num_turns"),
            "duration_s": round((result.get("duration_ms") or 0) / 1000),
            "is_error": result.get("is_error"), "stop": result.get("subtype")}


def task_venv(task):
    runs = json.loads((OUT / "meta" / "runs.json").read_text())["runs"]
    return OUT / "runs" / next(r["rid"] for r in runs if r["task"] == task) / ".venv"


def expected_ids(task):
    path = GRADE / f"calibration-{task}.json"
    if path.exists():
        return json.loads(path.read_text())
    work = GRADE / f"gold-{task}"
    tree = work / "tree"
    work.mkdir(parents=True, exist_ok=True)
    clone(OUT / "conditions" / task / "C", tree)
    os.symlink(task_venv(task), tree / ".venv")
    spec = TASKS[task]
    repo = HERE.parents[1]
    for rel in spec["paths"]:
        shutil.copy(repo / rel, tree / rel)
    for rel in spec["drop"]:
        subprocess.run(["git", "-C", str(repo), "show", f"HEAD:{rel}"], check=True,
                       stdout=open(tree / rel, "w"))
    ids = probe(task, tree, work)
    base_work = GRADE / f"base-{task}"
    base_work.mkdir(parents=True, exist_ok=True)
    base_tree = base_work / "tree"
    clone(OUT / "conditions" / task / "C", base_tree)
    os.symlink(task_venv(task), base_tree / ".venv")
    base_ids = probe(task, base_tree, base_work)
    cal = {"ids": sorted(ids), "gold": probe_score(task, ids, ids), "base": probe_score(task, base_ids, ids),
           "gold_all_pass": all(ids.values())}
    path.write_text(json.dumps(cal, indent=1))
    return cal


def main():
    runs = json.loads((OUT / "meta" / "runs.json").read_text())["runs"]
    GRADE.mkdir(exist_ok=True)
    cal = {t: expected_ids(t) for t in TASKS}
    print(json.dumps({t: {k: v for k, v in c.items() if k != "ids"} for t, c in cal.items()}))
    if "--calibrate" in sys.argv:
        return
    order = runs[:]
    random.shuffle(order)
    for r in order:
        rid, task = r["rid"], r["task"]
        out = GRADE / f"{rid}.json"
        transcript = OUT / "meta" / "transcripts" / f"{rid}.jsonl"
        if out.exists() or not transcript.exists() or '"type":"result"' not in transcript.read_text():
            continue
        work = GRADE / rid
        work.mkdir(exist_ok=True)
        tree = work / "tree"
        clone(OUT / "runs" / rid, tree)
        diff = blinded_diff(tree)
        (work / "blinded.diff").write_text(diff)
        results = probe(task, tree, work)
        p, f, gfail = probe_score(task, results, cal[task]["ids"])
        own = agent_tests(task, tree, work)
        t = int(own["pass"]) + int(own["pass"] and own["fail_on_base"]) + int(bool(own["stable"]))
        j, js, jr = judge(task, diff)
        out.write_text(json.dumps({"rid": rid, "task": task, "probe": p, "functional": f, "guard_fails": gfail,
                                   "probe_failed": sorted(k for k in cal[task]["ids"] if not results.get(k)),
                                   "tests": own, "tests_score": t, "judge": j, "judge_samples": js,
                                   "judge_reasons": jr, "score": round(p + t + j, 2)}, indent=1))
        print(rid, task, round(p + t + j, 2), flush=True)


if __name__ == "__main__":
    main()
