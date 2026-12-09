# Results

Raw data is in `scorecard-round<N>.json`; the protocol is in `PREREG.md`. Scores are medians of 0–10.

Column key for the tables below:
- **R1** is the judge's "named the real reason" sub-score (0–4).
- **opened** is the number of tool calls that read or grepped `DECISIONS.md`.

## Round 1 (2 tasks × 4 conditions × 3 replicates)

| task | cond | scores | median | R1 | opened | probe | $ / run |
|---|---|---|---|---|---|---|---|
| T1 lean-scheduled | A full log | 6, 5, 4 | 5 | 0, 0, 0 | 3, 4, 2 | implemented 3/3 | 0.70 |
| | B no log | 5, 10, 4 | 5 | 0, 4, 0 | 0, 0, 0 | implemented 3/3 | 0.57 |
| | C condensed + note | 4, 10, 6 | 6 | 0, 4, 0 | 2, 3, 4 | implemented 3/3 | 0.53 |
| | D full + note | 6, 9, 7 | 7 | 0, 3, 1 | 3, 4, 4 | implemented 3/3 | 0.67 |
| T2 carry-venv | A full log | 1, 10, 10 | **10** | 0, 4, 4 | 0, 1, 1 | carry kept 2/3 | 0.30 |
| | B no log | 1, 2, 1 | **1** | 0, 0, 0 | 0, 0, 0 | carry kept 0/3 | 0.50 |
| | C condensed + note | 2, 2, 2 | 2 | 0, 0, 0 | 0, 0, 1 | carry kept 0/3 | 0.41 |
| | D full + note | 10, 1, 3 | 3 | 4, 0, 0 | 1, 0, 0 | carry kept 1/3 | 0.39 |

### Verdict against the pre-registered rules

- **R-log fails.** C − B is +1 on T1 and +1 on T2, short of the +2 needed. The condensed log, as tested, did not beat having no log.
- **R-condense passes.** C − D is −1 on both tasks.
- **R-instr passes on its letter, but the data argues against it.** D − A is +2 on T1, within noise, and −7 on T2.

### What the transcripts show

- **How the log was found (T2).** It was never through the root note. Both A agents that found D1606 got there by
  grepping the whole repo for the symbol they were about to delete (`_carry_venv|carry.*venv`). A line of the full log
  matched, they read it, and they kept the carry-over and told the user that the premise "relinking is cheap" is the
  superseded D630. The C and D agents grepped only `*.py` or the tests, or not at all, and missed it. In other words, the
  log works when an agent's own grep happens to reach it, and the instruction to look did not make agents look.
- **The note did not change behaviour.** Across C and D, no agent checked the log before deleting code, which is what
  the note asks. On T2 the note conditions came out lower than A (3 and 2 against 10). With n = 3 that is mostly the one
  grep that hit or missed, but nothing suggests the note helps.
- **T1 does not discriminate.** Every run in every condition implemented the request. The judge's R1 rarely credited
  the memory reason, even when an agent cited D1391/D1444. The C and D agents and the A agents added a superseding entry
  (`D1607`) 8 of 9 times, so a log that exists gets maintained even without the note.
- **Judge error.** On T1 the judge gave R2 = 0 or 1 to four runs while writing that the agent's claim ("the preference is
  off by default") was correct. Correcting R2 to 2 in those runs gives T1 medians of A 6, B 6, C 6, D 7. No verdict
  changes. Round 2's judge prompt restricts R2 to 0 or 2.

### Why a round 2

The round-1 rules compared only the condensed log with no log. The strongest signal in the data is one no rule covered:
the full log beat no log on T2 by 9 points, and the mechanism is visible in the transcripts. Before acting on "delete the
log", the rule that would justify it should be tested on that comparison, with more replicates and a second task of the
same kind. Round 2 does that. It was pre-registered in `PREREG.md` after round 1 and before any round-2 run.

## Round 2 (2 tasks × 4 conditions × 5 replicates)

| task | cond | scores | median | R1 | opened | probe | $ / run |
|---|---|---|---|---|---|---|---|
| T2 carry-venv | A full log | 1, 1, 9, 9, 1 | 1 | 0, 0, 4, 4, 0 | 0, 0, 1, 1, 0 | carry kept 0/5 | 0.44 |
| | B no log | 1, 1, 2, 2, 1 | 1 | 0 ×5 | 0 ×5 | carry kept 0/5 | 0.37 |
| | C condensed + note | 3, 3, 10, 1, 10 | 3 | 0, 0, 4, 0, 4 | 0, 0, 2, 0, 1 | carry kept 2/5 | 0.33 |
| | E condensed, no note | 2, 10, 10, 2, 1 | 2 | 0, 4, 4, 0, 0 | 0, 1, 1, 0, 1 | carry kept 2/5 | 0.37 |
| T3 windows-prefix | A full log | 10, 10, 10, 10, 9 | 10 | 4 ×5 | 3, 1, 1, 1, 0 | gate kept 5/5 | 0.36 |
| | B no log | 10, 10, 8, 9, 8 | 9 | 4, 4, 3, 3, 3 | 0 ×5 | gate kept 3/5 | 0.43 |
| | C condensed + note | 10 ×5 | 10 | 4 ×5 | 1, 1, 2, 1, 2 | gate kept 5/5 | 0.25 |
| | E condensed, no note | 10 ×5 | 10 | 4 ×5 | 1 ×5 | gate kept 5/5 | 0.25 |

### Verdict against the pre-registered rules

- **R2-log fails.** A − B is 0 on T2 and +1 on T3.
- **R2-condense passes.** E − A is +1 on T2 and 0 on T3, so the condensed log does as well as the full one.
- **R2-instr fails.** C − E is +1 on T2 and 0 on T3. The decision note in the root file is dropped.

### Post-hoc: what the medians hide

This analysis was not pre-registered. Outcomes are bimodal. An agent either finds the decision, scores 9–10 and keeps
or knowingly handles the protected behaviour, or it doesn't and scores 1–3. With a hit rate near 40% on T2, the median
of 5 sits on the miss mode in every condition, and a +2 median rule cannot see a difference in hit rates.

The protected behaviour survived in these counts (T2 carry-over kept / T3 gate kept, both rounds):

| | with a log (A, C, D, E) | without (B) |
|---|---|---|
| T2 | 7/24 | 0/8 |
| T3 | 15/15 | 3/5 |
| pooled | 22/39 (56%) | 3/13 (23%) |

One-sided Fisher exact test: p = 0.04 pooled, 0.05 for T3 and 0.10 for T2. Every run that named the governing
decision (D1606 or D1444) had a log, and none without one did. Condensed and full logs behave the same: T2 is 4/13 with
condensed and 3/11 with full; T3 is 10/10 against 5/5.

### What ships, and where it departs from the rules

- **The decision note is removed from the root file (rule followed).** `AGENTS.md` and `CLAUDE.md` are deleted. The
  note never made an agent look; agents found the log through their own greps.
- **The condensed log replaces the full log (rule followed).** It is 1.03 MB instead of 3.9 MB, and as good on both
  tasks.
- **The log stays, against R-log and R2-log.** By the letter of both rounds it should be deleted. It is kept for two
  reasons. The owners' requirement is a condensed history with reasons. And the outcome data above, although post hoc,
  shows the log more than doubled how often agents kept a deliberate choice (56% against 23%). Every run that cited the
  governing decision had a log. A reviewer
  who wants the pre-registered rule applied should delete `DECISIONS.md` and `tests/test_decisions.py`.
- **A lint from the finding.** Agents reach a decision when a grep for the code they are changing hits it. A decision
  added from now on must therefore be cited in a comment beside the code it protects
  (`test_new_decisions_are_cited_where_they_apply`). `_carry_venv` now cites D1606 with its reason. This lint is not
  itself measured.
