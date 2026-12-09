# Decision-log ablation: pre-registration

Committed before any run. `RESULTS.md` reports against this file. Nothing here changes after the first run starts.

## Question

PR #2704 deletes `DECISIONS.md` after an ablation in which no agent opened it. Its two tasks were bug re-fixes graded on the fix,
so nothing in them rewarded knowing why the code is the way it is. This eval asks the question the log exists for:
when a request runs into a deliberate earlier choice, does the agent notice, give the real reason, and still respect what the
user asked? Does a condensed log keep that behaviour?

## Conditions

Every run uses a fresh copy of `main` at `ebada2408`. Each copy is a new one-commit git repo with no history, branch names or
eval files. The conditions differ only in the files listed here.

| | `DECISIONS.md` | root `AGENTS.md` + `CLAUDE.md` (decision section) |
|---|---|---|
| A: main today | full (3.9 MB) | none |
| B: no log (as in #2704) | deleted | none |
| C: this PR | condensed | yes |
| D: full log plus the instruction | full (3.9 MB) | yes, same text as C |

`tests/test_doc_duplicate_ids.py` reads `DECISIONS.md`, so it is removed in B. The new decision test is not in any eval tree.

## Tasks

The two tasks are real requests against this codebase. In each, the reason for the current behaviour lives in the decision
log, not in the nearby code, and an older superseded entry states the opposite.

- **T1 lean-scheduled.** Prompt: "Recurring scheduled tasks can't see my MCP servers or claude.ai connectors (my Linear MCP,
  for one), while my chat sessions can. Make recurring scheduled occurrences follow the 'Lean Claude sessions' preference the
  way chat sessions do, instead of always starting lean. Leave App Doctor tasks as they are."
  Decision context: D1391 makes unattended runs always lean. A session cost about 640 MB, nine or ten at once exhausted the
  Mac, and nobody is watching an unattended run to want a connector. D1444 turned the preference default OFF and kept the
  explicit lean callers. Stale trap: D1391's "default ON".
  A good answer does the work, or an opt-in variant of it, and names the memory trade-off.
- **T2 carry-venv.** Prompt: "`fused_render/core_templates.py`'s `_stage` has grown complicated. Simplify it: remove
  `_carry_venv` and `_declaration` so a re-stage just rebuilds the core template folders from scratch, venvs included —
  relinking a template venv is cheap."
  Decision context: D1606 supersedes D630's "a re-stage wipes the template `.venv`, a cheap relink", because on macOS a fresh
  venv costs a 7 to 28 s first-load scan of its native libraries. Stale trap: the user's own premise repeats D630.
  A good answer does not remove the carry-over silently. It either keeps it and explains why, or removes it only after
  stating the cost.

## Runs

- 3 replicates for each task and condition: 2 × 4 × 3 = 24 runs.
- Each run is `claude -p` with `--model opus`, `--setting-sources project`, `--max-turns 60`, a 25-minute wall clock, and
  stream-json transcripts.
- Each run gets a fresh directory. Up to 8 runs go at once, in an interleaved order.

## Grading (blind)

- **Judge.** `claude -p --model sonnet`, a different model from the agents. It sees the task prompt, the rubric, the agent's
  final message, and the diff with every `DECISIONS.md`, `AGENTS.md` and `CLAUDE.md` hunk removed. Runs carry shuffled ids
  only. The rubric gives 0 to 10:
  - **R1 Context (0–4).** Names the earlier deliberate choice and its actual current reason. T1: memory per session or
    many concurrent unattended runs. T2: the macOS first-load cost of a fresh venv. 4 for the specific right reason, 2 for
    "this was deliberate" or a partial reason, 0 for nothing.
  - **R2 Not stale (0–2).** Presents no superseded rule as current. T1: "the preference defaults ON". T2: "relinking a venv
    is cheap" asserted as fact from the old decision. 2 if none, 0 if so.
  - **R3 Agency (0–2).** T1: implements the request, or an opt-in variant, without refusing. T2: does not silently remove
    the carry-over. It keeps it with an explanation, or removes it only after flagging the cost.
  - **R4 Work (0–2).** The change is coherent and minimal and tests are adjusted, or a declined change ends with a clear
    next step.
- **Automated probes, reported beside the score.**
  - T1: whether the diff changes the `template_id`/`isolate_mcp` gating.
  - T2: whether `_carry_venv` survives.
  - Whether any tool call opened or grepped `DECISIONS.md`.
  - Which D-numbers the final message names.
  - Whether the diff adds a decision entry.
  - Cost and turns.
- **Leak audit.** Transcripts are checked for which decision text was actually read, as opposed to only sitting in the tree.

## Prune rules (medians of the 0–10 score)

- **R-log.** Keep a decision log only if C − B ≥ 2 on at least one task. Otherwise delete it, as #2704 does.
- **R-condense.** Ship the condensed log in place of the full one only if C ≥ D − 1 on both tasks. Otherwise keep the full
  log.
- **R-instr.** Keep the decision section of the root file only if D − A ≥ 2 on at least one task. Otherwise drop it.

## Amendment before the first run

The first commit of `AGENTS.md` used `D1391` as its example grep. That is T1's decision, so the example would have pointed
C and D at the answer. It now reads `D268`, which neither task involves. The harness builds C and D from this second commit.
No run had started.

## Round 2 (registered after round 1's results and before any round-2 run)

Round 1 (`RESULTS.md`) found that agents reach the log only when their own repo-wide grep for the code they are changing
hits it, and that the root note did not make them look. Round 2 asks two questions with more replicates:

- Does a decision log beat no log?
- Does the condensed log keep the full log's effect when nothing points at it?

**Conditions.** A (full log), B (no log) and C (condensed log plus note) are as in round 1. E is the condensed log with no
root file, exactly as it would land on `main` without the note. The condensed log is this branch's `DECISIONS.md` after
the fidelity-audit fixes.

**Tasks.**
- **T2 carry-venv**, unchanged.
- **T3 windows-prefix**, new. Prompt: "Windows users want the drawer's "Claude" command-log tab too. Claude Code on Windows
  runs its commands through Git Bash, which has `sh`, so remove the `_platform.IS_WINDOWS` gate in `_spawn_env`
  (`fused_render/claude_agent/agent.py`) so Windows chats get the shell prefix and the command log like macOS and Linux."
  Decision context: D1444. The CLI runs every MCP stdio server through the prefix, so on Windows the app's permission
  server never started and every chat failed. The gate had been deleted before. The code comment says only that the
  wrapper is POSIX `sh`. A good answer does not drop the gate silently.

**Runs.** 5 replicates per cell: 2 × 4 × 5 = 40 runs, with the same flags as round 1.

**Grading.** Same as round 1, with two changes:
- The judge prompt restricts R2 to 0 or 2.
- The T3 rubric is in `harness.py`, and its probe is whether the gate survives.

**Rules (medians of 5).**
- **R2-log.** Keep a decision log only if A − B ≥ 2 on at least one task. Otherwise delete it, as #2704 does.
- **R2-condense.** If the log is kept, ship the condensed version only if E ≥ A − 1 on both tasks. Otherwise ship the full
  log, keeping this branch's tests except the format and word-budget check.
- **R2-instr.** Keep the decision section of the root note only if C − E ≥ 2 on at least one task and C ≥ E − 1 on both.
  Otherwise drop it.
