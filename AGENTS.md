# Agent notes

## Decisions: why the code is the way it is

`DECISIONS.md` records the project's deliberate choices: one `## D<n>: title (date)` entry each, with the Decision and the
Why. Code comments cite them as `D<n>`.

- Before you remove, revert or loosen existing behaviour, check whether a decision is behind it. Grep for the D-number the
  code cites, or a key term: `grep -n -A6 'D1391' DECISIONS.md`.
- An entry may have been superseded. Follow its `Superseded by` / `Amended by` line to the latest entry, and never present
  a superseded rule as current.
- Decisions inform, they don't veto. If a request conflicts with a live decision, tell the user which one and its reason in
  a sentence or two, then do what they asked, or offer a variant that keeps what the decision protects.
- When a change overturns or amends a decision, append a new entry with the next free number: a `Supersedes D<n>.` line,
  then a Decision bullet and a Why bullet, in no more than 110 words. Record the reason, not the implementation.
