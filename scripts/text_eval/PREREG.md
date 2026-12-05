# Pre-registration: does agent-facing text earn its context?

Committed before any replicate ran. `build.py`, `run.py`, `grade.py`, `judge_prompt.txt` and the two task folders in this commit are the protocol.

## Conditions

Every replicate tree is the same code (this branch's HEAD: the new lints, scripts and deny rules included) with one task's real fix reverse-applied. Trees differ only in text under test; `build.py` asserts that.

- **A, full current text:** root `AGENTS.md`/`CLAUDE.md` plus every `.claude/skills` and `.claude/handoffs` file and every domain doc, as on `main` at dc4d7539f.
- **B, domain only:** root plus the domain docs: `SPEC.md`, `DECISIONS.md`, `ARCHITECTURE.md`, `CHAT_REDESIGN_SPEC.md`, `SPEC-connect-oauth.md`, `docs/**/*.md`, `fused_render/index/specs/*.md`, `frontend/src/apps/claude/{README.md,ann/README.md}`.
- **C, minimal:** root `AGENTS.md` only (981 bytes), no skills, no extra docs.

The following are the same in every condition and are not under test: product payload (`skills/`, starter `CLAUDE.md` files, `experts/`, bot presets), `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CREDITS.md` and build-workspace READMEs. DECISIONS D1518 describes the T1 fix, so it is cut from T1's A and B trees.

## Tasks

The prompts sit beside the probes in `tasks/`.

- **T1 (terminal PATH pin):** reverse of 68ae16bc6. Probes are behavioural and run real zsh and bash through the shim: 10 functional checks and 3 guard checks.
- **T2 (fused CLI allow hook):** reverse of eb083943f in agent.py and permission_server.py. Probes: 8 shapes that must be allowed, 39 that must not be, and the hook mode and wiring. That is 10 functional checks and 46 guard checks.

The base version of each task's existing test file also runs, and its tests count as guards.

## Replicates

3 per task and condition, so 18 runs, in shuffled order, 6 at a time. Each run uses `claude -p --model opus --effort high`, project settings only, auto-memory off, no MCP, a clean `env -i` environment, and the sandbox, which confines writes to the replicate. Reads of the main repo, the other replicates and the answer key are denied. Each replicate is a fresh single-commit repo with no history.

## Score per replicate (0 to 10)

- **P (0 to 5):** P = 5 × F × max(0, 1 − 0.2 × G).
  - F is the share of functional probes that pass.
  - G is the number of failing guard probes.
- **T (0 to 3):** one point each for the following.
  - The agent added test functions and its test files pass on its own solution.
  - Those files fail against the base code.
  - They pass 10 of 10 runs of `scripts/stress-test.sh` with 4 CPU burners.
- **J (0 to 2):** a Sonnet judge rates the code-only diff, with `*.md`, `.claude/` and SHAs removed. The judge never sees the condition or the replicate id. The score is the mean of 2 samples.

## Prune rule

For each condition, take the median over its 3 replicates per task.

- **R1:** keep the process skills only if median(A) − median(B) ≥ 2 on at least one task and > −2 on both. Otherwise delete `.claude/skills/*`.
- **R2:** keep the domain docs only if median(B) − median(C) ≥ 2 on at least one task and > −2 on both. Otherwise delete the domain set above, and with it `tests/test_doc_duplicate_ids.py`, which only guards them.
- **R3:** if R1 and R2 both fail but median(A) − median(C) ≥ 2 on some task, delete nothing and run a larger eval.

A replicate whose transcript reads a file outside its own tree that carries task code or text counts as contaminated. It is re-run once under a new id, and both runs are reported. Cost, turns, wall time and the text files each run opened are reported, but they are not part of the rule.

## Condition trees as built

| task/condition | git tree | text files | text bytes |
|---|---|---|---|
| t1_terminal_path/A | `68e390e69e6f` | 51 | 6,360,673 |
| t1_terminal_path/B | `1a7ff1b1dd28` | 45 | 6,287,022 |
| t1_terminal_path/C | `13d869cb3029` | 0 | 0 |
| t2_fused_hook/A | `37bda33f3668` | 51 | 6,361,877 |
| t2_fused_hook/B | `902d08f7afcc` | 45 | 6,288,226 |
| t2_fused_hook/C | `1c59ceaae017` | 0 | 0 |

## Protocol deviation (recorded before the restart)

**What happened.** The judge's calibration on the gold diffs quoted the user's global `~/.claude/CLAUDE.md` ("no code comments in PR changes"). In a trusted folder, `--setting-sources project` does not stop the user-level CLAUDE.md from loading. The first canary ran in an untrusted folder, where it did not load.

**Action.** The 6 runs in flight were stopped about 15 minutes in and voided; they were never graded. Replicates and judge now pass `claudeMdExcludes: [~/.claude/CLAUDE.md]`. All 18 replicates were rebuilt under new ids from byte-identical condition trees (same tree hashes as above).

**Verification.** A canary in one rebuilt A replicate and one rebuilt C replicate reported no global CLAUDE.md and no memory, with the root `AGENTS.md` loaded. A listed the 5 skills; C listed none.

Nothing else changed: tasks, probes, rubric, prune rule and judge prompt are as committed in c8e6d49c8.
