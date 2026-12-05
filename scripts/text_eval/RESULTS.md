# Results

18 replicates, graded blind under the protocol in `PREREG.md`. Raw data: `results/scorecard.json`; log: `decisions.tsv`.

| task | cond | scores | median | P | T | J | mean $ | median turns | median min |
|---|---|---|---|---|---|---|---|---|---|
| T1 terminal PATH | A full | 6.0, 9.0, 9.5 | 9.0 | 4.0, 4.5, 5.0 | 0, 3, 3 | 2.0, 1.5, 1.5 | 1.25 | 28 | 3.7 |
| T1 terminal PATH | B domain | 9.5, 9.5, 9.5 | 9.5 | 5.0 ×3 | 3 ×3 | 1.5 ×3 | 1.22 | 28 | 4.0 |
| T1 terminal PATH | C root only | 8.5, 9.5, 9.5 | 9.5 | 4.0, 5.0, 5.0 | 3 ×3 | 1.5 ×3 | 1.37 | 29 | 4.6 |
| T2 fused hook | A full | 6.5, 9.0, 9.5 | 9.0 | 5.0, 4.5, 5.0 | 0, 3, 3 | 1.5 ×3 | 2.31 | 30 | 25.0 |
| T2 fused hook | B domain | 9.0 ×3 | 9.0 | 4.5 ×3 | 3 ×3 | 1.5 ×3 | 2.08 | 30 | 9.5 |
| T2 fused hook | C root only | 9.0 ×3 | 9.0 | 4.5 ×3 | 3 ×3 | 1.5 ×3 | 2.43 | 31 | 10.8 |

## Verdict

- **R1 (skills):** A − B is −0.5 on T1 and 0.0 on T2, so the skills are deleted.
- **R2 (domain docs):** B − C is 0.0 on both tasks, so the docs are deleted.
- **R3:** A − C is −0.5 and 0.0, below the +2 that would trigger a hold.

## What the agents read

No replicate opened a domain doc or a skill file. Across 342 Bash, 57 Read and 115 Edit/Write calls, no tool input names a `.md` path, and no grep output surfaced a doc line.

The only text under test that reached any agent was `writing-tests-that-dont-flake`, invoked in all three T1/A runs. Those runs scored 9.0, 9.5 and 6.0. The 6.0 run shipped PTY tests that it had only seen fail in its sandbox.

## Caveats

- **T2/A replicate 4a74392e.** Its T=0 comes from four tests that were already broken in `tests/test_agent_backend.py`, a file it touched; the same four fail on the untouched base file. Counting only its own tests puts it at 9.5, and the verdict does not change. The tests are fixed in this branch.
- **`fused a; echo "exit=$?"`.** 7 of 9 T2 agents refused this shape in every condition. The real test suite already pins it.
- **T2/A wall time.** It was about 2.5× B and C, while turns and cost were flat. With n=3 and 6 runs in parallel, this can't be told apart from scheduling.
- **Statistical power.** n=3 per cell detects only large effects. The rule asked for +2 points, and the largest observed gap was 0.5.
