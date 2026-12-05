---
name: writing-tests-that-dont-flake
description: Use when writing, changing or reviewing any test under tests/ or any frontend `bun test` file — especially one that waits on a thread, subprocess, file, server or timer, measures elapsed time, signals a pid, or calls a subprocess's entry point (main/serve) in-process — and when a test passes locally but fails intermittently in CI or an xdist worker crashes ("node down: Not properly terminated"), or a bun test passes alone but fails in the full run (or the reverse). Lists the race patterns that have actually flaked main, the fix for each, and how to prove a fix under load.
---

# Writing Tests That Don't Flake

CI runs every test on a loaded machine, so an assertion that depends on how fast something happens eventually fails. Wait for the exact state you are about to assert, signalled by the code that produces it. `tests/test_test_hygiene.py` stops new fixed sleeps and flaky marks, and `tests/conftest.py` stops a test from changing or signalling the pytest process. The races those cannot catch:

1. **Wait on the thing you assert, not an earlier thing.** A product that writes a reply and then a file has not written the file when you see the reply. Poll for the exact file, row or key, treating missing and half-written (empty, invalid JSON) as "not yet".
2. **A test hook signals the state the code checks.** If the code checks "thread finished", join the thread; an event set in the callee's `finally` fires before the return.
3. **Prove concurrency with a `threading.Barrier(N)`**, not with "faster than serial".
4. **Assert how a wait is bounded** (spy the lock, assert its `timeout`), not how long a request took.
5. **Lift a production give-up deadline in the test** (a hook that answers nothing after 2 s), or assert the fallback on purpose.
6. **Hold a fake process on an explicit gate** (a file, pipe or event the test opens), never on a delay.
7. **Publish a job's terminal status last.** A test that sees `done` before the side effects usually means the product publishes too early: fix the order in the product.
8. **Filter shared loopback traffic by a per-test id**; detached processes from other tests reuse ports.
9. **`bun test`: a file owns nothing it did not set up.** Count only the requests you assert on (match the URL), reset module memos with `reset…ForTests()`, `mock.module` the whole module (`{ ...await import(path), x }`), and match the delay you mean instead of zeroing every `setTimeout`. Check with `bun test --isolate <file>`.

A raised timeout must name the race it hid. A flake fix is done when `scripts/stress-test.sh <test id>` fails before it and passes after it, and the test fails when you temporarily break the behaviour it guards. For an xdist worker crash, run the files under `-n 1` or more, never `-n 0`.
