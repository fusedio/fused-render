---
name: changing-suggested-models
description: Use when adding, removing, or swapping a model in one of the curated suggested-model lists in fused_render/ai/catalog.py — the AI Models page's shortlists. Covers the two id shapes (repo id vs. GGUF filename), publishing the new model to our own mirror, and verifying the mirror actually holds it before shipping.
---

# Changing Suggested Models

Editing `SUGGESTIONS` in `fused_render/ai/catalog.py` is half the change. The other half is publishing the model to our mirror, whose CloudFront logs are the only download telemetry the app has (D421); an unpublished model silently falls back to the Hub. Tests enforce list order, id shapes and the `GGUF_RECIPES` row, and `scripts/release.sh` runs the mirror `--check` when the catalog changed.

- Publish with `python scripts/build_model_mirror.py --fetch-missing --upload s3://<bucket>/<prefix> --model <repo>`. For a `llamacpp-text` entry pass its recipe's repo and `--file <name>.gguf`; without `--file` it uploads the whole repo, 10-100x the bytes.
- Never hand-write a manifest. The script derives commit, etag and sha256 from a real Hugging Face cache, and a transcribed one breaks caching permanently and silently.
- After publishing, `curl -i -H "Range: bytes=0-99"` one blob URL and expect `206`: the segmented download depends on Range support.
- Removing a model: its blobs can stay, its manifest can go later, and a `llamacpp-text` entry and its `GGUF_RECIPES` row go together.
