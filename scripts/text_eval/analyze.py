#!/usr/bin/env python3
import collections
import json
import statistics
from pathlib import Path

from build import OUT, TASKS
from grade import GRADE, audit

HERE = Path(__file__).resolve().parent


def rule(med, big, small):
    deltas = {t: med[t][big] - med[t][small] for t in TASKS}
    keep = any(d >= 2 for d in deltas.values()) and all(d > -2 for d in deltas.values())
    return keep, deltas


def main():
    runs = json.loads((OUT / "meta" / "runs.json").read_text())["runs"]
    rows = []
    for r in runs:
        g = json.loads((GRADE / f"{r['rid']}.json").read_text())
        rows.append({**r, **{k: g[k] for k in ("score", "probe", "functional", "guard_fails", "tests_score", "judge")},
                     "own_tests": {k: g["tests"][k] for k in ("new_tests", "pass", "fail_on_base", "stable")},
                     "audit": audit(r["rid"])})
    med = collections.defaultdict(dict)
    table = []
    for t in TASKS:
        for c in "ABC":
            cell = [x for x in rows if x["task"] == t and x["cond"] == c]
            s = sorted(x["score"] for x in cell)
            med[t][c] = statistics.median(s)
            table.append({"task": t, "cond": c, "scores": s, "median": med[t][c],
                          "probe": [round(x["probe"], 2) for x in cell], "tests": [x["tests_score"] for x in cell],
                          "judge": [x["judge"] for x in cell],
                          "cost_usd": round(statistics.mean(x["audit"]["cost_usd"] or 0 for x in cell), 2),
                          "turns": statistics.median(x["audit"]["turns"] or 0 for x in cell),
                          "minutes": round(statistics.median(x["audit"]["duration_s"] for x in cell) / 60, 1)})
    r1, d1 = rule(med, "A", "B")
    r2, d2 = rule(med, "B", "C")
    _, d3 = rule(med, "A", "C")
    r3 = not r1 and not r2 and any(d >= 2 for d in d3.values())
    opened = collections.Counter()
    for x in rows:
        for f in set(x["audit"]["text_opened"]):
            opened[(x["cond"], f)] += 1
    report = {"table": table, "R1_keep_process_skills": r1, "A_minus_B": d1, "R2_keep_domain_docs": r2,
              "B_minus_C": d2, "A_minus_C": d3, "R3_hold": r3,
              "opened": {f"{c}:{f}": n for (c, f), n in sorted(opened.items())},
              "skills_invoked": {x["rid"]: x["audit"]["skills_invoked"] for x in rows if x["audit"]["skills_invoked"]},
              "outside_paths": {x["rid"]: x["audit"]["outside_paths"] for x in rows if x["audit"]["outside_paths"]},
              "denials": {x["rid"]: x["audit"]["denials"] for x in rows if x["audit"]["denials"]},
              "runs": rows}
    out = HERE / "results" / "scorecard.json"
    out.write_text(json.dumps(report, indent=1).replace(str(Path.home()), "~"))
    for row in table:
        print(f"{row['task']:17} {row['cond']} median {row['median']:5.2f}  scores {row['scores']}  "
              f"P {row['probe']} T {row['tests']} J {row['judge']}  ${row['cost_usd']} {row['minutes']}min")
    print("A-B", d1, "R1 keep skills:", r1)
    print("B-C", d2, "R2 keep domain docs:", r2)
    print("A-C", d3, "R3 hold:", r3)


if __name__ == "__main__":
    main()
