# Contributing to fused-render

For installing and running the released app, see the [README](README.md). This
page covers building from source and the local development loop. The full
design lives in `SPEC.md` / `ARCHITECTURE.md` / `DECISIONS.md`.

## Building from source

A source checkout builds the React shell once before the server starts:

```
cd frontend && npm install && npm run build   # Node 22
```

Or run `scripts/dev.sh` for a watch + server dev loop. Wheels and the DMG build
the shell automatically at package time, so installed users never need Node.

## Tests that don't flake

CI runs the suite on a loaded 4-vCPU runner (4 xdist workers + coverage), so a
test that depends on how fast something happens will eventually fail there.
Before writing a test that waits on a thread, subprocess, file, server or
timer, measures time, or signals a pid, read
[`.claude/skills/writing-tests-that-dont-flake/SKILL.md`](.claude/skills/writing-tests-that-dont-flake/SKILL.md):
the race patterns that have actually broken `main`, the fix for each, and how
to prove a fix under load. `tests/conftest.py` also stops a test from moving
the pytest worker into a new session or signalling it.

## Code that works on Windows

fused-render runs on macOS, Linux and Windows, and you do not need a Windows
machine to keep it that way. OS-specific code goes through the platform seam
(`fused_render/_platform.py`) or into a per-OS module; a feature that is not on
every OS adds a row to `fused_render/capabilities.py`. Two guards in the Linux
test run (`tests/test_platform_seams.py`, `tests/test_text_encoding.py`) fail
when a change adds a POSIX-only call, an inline OS check, a shell, or a text
open with no encoding, and say what to use instead. The `test-python-windows`
job runs the whole suite on Windows; `tests/windows_known_failures.txt` lists
what does not pass there yet. The rules, and what to do when one of these
fails, are in
[`.claude/skills/writing-code-that-works-on-windows/SKILL.md`](.claude/skills/writing-code-that-works-on-windows/SKILL.md).

## E2E scenario tests

[`e2e/`](e2e/README.md) holds end-to-end scenarios that drive the real app in a
browser. If your change touches a flow a scenario covers, run
`npx e2e run --strict-cache` in `e2e/`; when it fails because the UI changed on
purpose, re-record with `npx e2e run` and commit the changed `e2e/.e2e/cache/`
files. CI runs them only on release and never records.

## Real-weights reproducers

One test file loads real model weights and is **skipped by default** — the
packages it needs (`onnxruntime`, `tokenizers`, `torch`, `transformers`) live in
the AI runner venvs, built lazily on first Download, or in no venv here at all,
and are never dependencies of the venv the rest of the suite runs under. A green
`pytest` says nothing about whether it executed, which is why it takes an
explicit opt-in: `FUSED_RENDER_REAL_WEIGHTS=1` turns every skip condition in it
into a hard failure naming what is missing, so a typo'd interpreter path or an
evicted cache entry cannot report "N skipped" and be mistaken for a pass.

It never downloads anything. It is keyed on the snapshots already being in the
ordinary Hub cache; fetch them from the app's AI Models page first.

`tests/test_ai_onnx_embed_real_weights.py` — the **parity gate**, and the
evidence that licensed replacing the torch embedding runner with the ONNX one:
it asserts ≥0.999 cosine between the ONNX runner's vectors and transformers'
own on both towers, plus that the fetched byte total still matches what
`catalog.py` prices the download at (those exports publish eight quantizations
side by side, so a widened `allow_patterns` would quietly turn a 1.5 GB pull into
an 11.42 GB one).

The ONNX-only half — dimensions, semantics, the fetched-bytes gate — runs on an
onnx-embed runner venv. The two parity assertions need **both** engines in one
interpreter, which no runner folder declares and none should, so build that one
by hand:

```
uv venv /tmp/parity
uv pip install --python /tmp/parity/bin/python \
  onnxruntime tokenizers torch transformers pillow
FUSED_RENDER_REAL_WEIGHTS=1 /tmp/parity/bin/python \
  -m pytest tests/test_ai_onnx_embed_real_weights.py
```

## Building the macOS app

Build the macOS app with:

```
bash scripts/build_dmg.sh   # py2app → dist/FusedRender-<version>.dmg
bash scripts/build_pkg.sh dist/FusedRender-<version>.dmg <its-cdn-url>   # → the .pkg network installer (docs/signing.md)
```

Signing and notarization are credential-driven — see
[docs/signing.md](docs/signing.md).
