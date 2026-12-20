"""Text generation on llama.cpp / GGUF: one resident model, four routes (SPEC §40).

**This module is the whole of the runner and it sits at the runners ROOT**,
beside `worker_base.py`, `formats.py` and `torch_image.py`: TWO folders serve
this one engine — `llamacpp_text/` and `llamacpp_text_vulkan/` — and each holds
only a `pyproject.toml` and a five-line `worker.py` shell around `main()`
below. They differ in which wheel index their manifest takes
`llama-cpp-python` from, and the hardware that names is a fact about the wheel,
never about the code. (The pattern is `torch_image.py`'s and was the removed
`torch_text.py`'s, which served three such folders — D416.)

**The DEFAULT text engine on Linux since D416, and now only the
FALLTHROUGH one wherever `llamacpp_text_vulkan/`'s own row can run — and it
was designed not to be even that.** This module shipped registered below
three `transformers-text*` rows so that `auto` could never reach it, because
`llamacpp_text/pyproject.toml` records that the maintainer's wheel index is a
coin-flip per release on macOS arm64 (13 of 17 sampled releases fail an
integrity check) and a capability that fragile to INSTALL is a poor thing to
hand a machine that did not ask for it. D416 removed those rows on a
benchmark this engine won on every axis at once (4.2x transformers'
throughput on a Radeon GPU, 2.4x on CPU, a third of the download, a third of
the peak RSS), so the packaging argument lost to a performance one and the
default moved here. The GPU-first policy decision (`registry.py`'s block
comment above `_RUNNERS`) has since moved it again, onto
`llamacpp_text_vulkan/`'s row, wherever `registry._vulkan` finds a usable
hardware Vulkan GPU — this module still backs BOTH rows (`main()` below is
shared), so what changed is which folder's wheel a Linux machine
gets by default, not which code runs once it has one. What kept the D416
move affordable, and still applies to this row now that it is the
fallthrough: the pinned `0.3.38` Linux wheels were verified
intact, macOS arm64 still resolves to `mlx-text` ahead of this row, and a
corrupt wheel fails LOUDLY at `uv sync` rather than answering wrongly later.
`llamacpp_text/pyproject.toml` carries the version this was audited against
and the audit itself; bumping the pin without repeating it is the one thing
that folder's comment forbids.

**The model-id problem, and why there is no `repo:Q4_K_M` grammar.** A GGUF
repo commonly publishes 25-30 quantizations of one model — `unsloth/Qwen3.5-9B-GGUF`
alone is 147.81GB across every file it holds — so a MODEL here is really a
`(repo, filename)` pair, while the rest of this app addresses a model by one
string id. Inventing an id syntax to encode that pair would touch every page,
preference and cache tag that currently treats a model id as a Hub repo id
verbatim. `formats.GGUF_RECIPES` solves it the way `torch_image._GGUF_RECIPES`
solves the same shape of problem for FLUX's quantized transformer: the id is
an opaque, curated key (here, simply the GGUF's own filename — already
unique, already meaningful to a reader, and never parsed for structure)
mapped to the `(repo, file)` it actually downloads.

**The table lives in `formats.py`, not here — a second reader needs it.** The
AI Models page enumerates the local Hub cache by REPO id (that is what a
`models--org--repo` folder is keyed by), so a repo this runner already
downloaded through one of its curated ids is discoverable and offered a Load
button under its BARE REPO ID, never under the filename this table's own
entries are keyed by. Both the page (deciding whether a curated entry is
already "downloaded", and refusing to show it a second time as an
undifferentiated cached row) and this worker (resolving a repo id BACK to the
one recipe that fetched it, `_resolve_model_id` below) need the same mapping,
and the page runs in a process that cannot import this venv — the identical
reason `formats.COMPONENT_REPOS` lives there rather than inside the runner
that reads it.

**No longer true as of D412: a bare repo id `formats.GGUF_RECIPES` has never
heard of now resolves too**, through `_resolve_uncurated_repo` — the id still
supplies no filename, but this runner now HAS a rule for picking one out of
thirty (`formats.pick_gguf_file`, ranked by quantization suffix, small and
reliable first), rather than no rule at all. `GGUF_RECIPES` keeps its
original job — a hand-picked, `size_gb`-promised suggestion list, not the
only thing this engine can load — and `hub_models.py`'s search runs the SAME
picker over a result's own `siblings` before ever offering it, so a repo
that would load here is also one Hub search will surface (`Runner.hub_filter_tags`,
`registry.py`). `formats.COMPONENT_REPOS`'s repos remain the one thing this
paragraph used to describe that is STILL true of a different table: they
name a component swapped into an otherwise ordinary pipeline, not a whole
model a bare id could mean, so no picker generalizes them the way this one
generalizes `GGUF_RECIPES`.

**No external tokenizer/config download, and the reason is the FORMAT rather
than the repos.** The vocabulary, the architecture and (since llama.cpp's
chat template support landed) the chat template all live inside the ONE
file's own key-value metadata, which is exactly what `llama_cpp.Llama` reads
at load time into `.metadata`. So `download()` fetches exactly one file
(`worker_base.download_file`) and nothing else — there is no
`download_snapshot(..., allow_patterns=…)` call here, because a GGUF needs no
companion.

**This used to be argued the other way round — "those repos happen to ship
nothing but GGUFs" — and that argument expired.** It was true of the three
unsloth Qwen repos the table curated on 2026-08-21, whose only non-GGUF files
were `.gitattributes`, `README.md` and an imatrix calibration file. The
shortlist has since gained repos where it is plainly false:
`unsloth/gemma-4-E4B-it-GGUF` carries a root `config.json` and an `MTP/`
folder, and `LiquidAI/LFM2.5-1.2B-Instruct-GGUF` a `leap/` directory of
runtime manifests. None of it is fetched and none of it is missed, which is
the proof that the format was always doing the work. Stating it as a property
of the repos would have made a correct implementation look like a lucky one,
and would have argued against curating either of them.

Five things are true of this runner and of no other text runner here, and all
five are llama.cpp's doing. Three of them are stated as contrasts with the
transformers runner this app shipped until D416 (`torch_text.py`), because that
is the shape the difference has and the reasoning does not become wrong when
the other side of the comparison is deleted — only unvisitable:

* **GPU offload is decided by the LINKED BUILD, never by this module knowing
  which folder imported it.** `llamacpp_text/` and `llamacpp_text_vulkan/`
  install the SAME `llama-cpp-python==0.3.38` pin against different wheel
  indexes, and this module must not branch on which one — a Vulkan-specific
  `if` here would be a difference between the two folders no test could see,
  the same rule the module docstring states about growing a second line of
  behaviour anywhere else. `llama_cpp.llama_supports_gpu_offload()` answers
  the question honestly instead: it is a real llama.cpp C API (not a
  `verbose`-log inference), and reading its implementation at the vendored
  commit (`src/llama.cpp`) shows it asks ggml's OWN backend registry for a
  real `GPU` or `IGPU` device — `ggml_backend_dev_by_type(...) != nullptr` —
  which is false on a CPU-only build (no GPU backend `.so` even linked),
  false on a Vulkan build with the loader present but no ICD registered (the
  backend registers zero devices), and true on Apple Silicon's Metal-linked
  wheel and a Vulkan build with a working driver alike. So the SAME check
  gets Metal right on macOS for free, with no Apple-specific code, which is
  the whole reason this is one shared module and not three.
  `n_gpu_layers` defaults to `0` in `llama-cpp-python` — verified against
  0.3.38's own `Llama.__init__` signature — so leaving it unset was silently
  CPU-only even on a Vulkan install; `load()` below now asks first.
* **Offload is SIZED BY TRYING, because nothing in this binding can size it
  by CALCULATING.** llama.cpp does not check available VRAM before
  allocating a layer's GPU buffer — `llama-model.cpp` only clamps the
  requested count to the model's own total layer count
  (`n_gpu = std::min(n_gpu_layers, n_layer_all)`), never to what the device
  has free — and `llama_cpp.py`'s ctypes surface has no binding for
  `ggml_backend_dev_memory` or any other free-VRAM query, confirmed by
  reading the installed package. A buffer allocation that does not fit
  raises a catchable Python exception rather than aborting the process
  (`llama_model_load`'s own `try`/`catch` in `src/llama.cpp` converts it to a
  clean load failure, read at the vendored commit) — so `load()` exploits
  that: it reads the model's own layer count off its GGUF header
  (`formats.gguf_block_count`) and tries a shrinking sequence of offload
  counts, catching each failed attempt and trying fewer layers, down to `0`
  (pure CPU) as the guaranteed-to-work floor. A hard OOM that kills the Load
  button outright would be the worse failure mode for a 4-8GB laptop GPU
  asked to hold a model sized for a bigger one; a slower partial load is not.
* **A mixture-of-experts model gets one extra rung that dense models cannot
  use (D418).** Its expert tensors are most of the weights but only a few are
  multiplied per token, so `_experts_on_cpu` pins just those to system RAM
  and leaves every LAYER on the GPU — less VRAM than the smallest dense rung
  and more throughput at the same time, which is why it sits directly above
  pure CPU rather than anywhere higher. See `_offload_schedule` for the
  measurements that fix that position, and `_experts_on_cpu` for why it costs
  a monkeypatch that no version bump will retire.
* **The reported device now reflects what actually happened, not what this
  runner assumed.** `worker_base.set_state(device=...)` is `"cpu"`, `"gpu"`
  (every layer offloaded), `"gpu (partial)"` (the backoff above landed on
  fewer than the model's own total) or `"gpu (experts on cpu)"` (every layer
  offloaded, expert weights in system RAM) — a MEASUREMENT of which attempt
  succeeded, the same principle AI-11b already states about reporting a probed
  device rather than an assumed one. It cannot say "Vulkan" or "Metal" by name: nothing in the
  bound API reports which backend actually served the request, only whether
  a GPU-shaped device existed at all.
* **The chat template is rendered by hand, from the GGUF's own embedded jinja2
  source, because `create_completion(stream=True)` — not
  `create_chat_completion` — is what keeps the streaming contract identical to
  every other runner's NDJSON shape (`worker_base`).** `create_chat_completion`'s streaming
  reply is OpenAI-delta-shaped and would need reshaping back into this app's
  `{"type": "chunk"}` frames anyway, so rendering the prompt ourselves and
  calling the low-level completion API keeps one code path instead of two.
  `enable_thinking` is passed into the render context, defaulting to `True`
  when the caller leaves it unset (D886, reversing AI-11d's "off by default"
  — an explicit owner decision, 2026-09-21, taken with the known cost that
  `mlx-community/S1-mini-MLX-4bit`'s GGUF build, which worked BY ACCIDENT
  under the old unconditional `False`, now needs `thinking: false` passed
  explicitly, same as its MLX build always did). Jinja simply ignores a
  context variable a template never references, so — unlike transformers'
  `apply_chat_template`, which can raise on an unexpected keyword — no retry
  is needed here, and this runner threads the caller's flag straight through
  rather than needing `mlx_text/worker.py`'s catch-and-retry dance.
* **Cancelling needs no thread.** transformers' `model.generate` owned its own
  loop, so a `StoppingCriteria` callback was the only interruption point and a
  producer thread was required to let `TextIteratorStreamer` hand tokens back
  to that process while generation ran. `Llama.create_completion(stream=True)`
  is an ordinary Python generator that computes one token per `next()` — this
  loop IS the token loop — so checking `worker_base.CANCEL` between iterations
  is the whole of cancellation, and a `write()` that raises on a client
  disconnect simply propagates out of `generate()` with nothing left running
  and nothing to join.

**`llm._model.token_get_text` and `llm._model.add_bos_token`, not the public
`Llama` surface — verified against the installed 0.3.38 (and 0.3.29 before it), not assumed.**
`Llama` itself has `token_bos`/`token_eos`/`tokenize`/`detokenize` and no
`token_get_text` at all; the vocabulary lookup and the "does this model
auto-add BOS" flag live on the internal `LlamaModel` at `Llama._model`, which
is exactly where `Llama.__init__` itself reads them when it builds its OWN
`bos_token`/`eos_token` strings for `create_chat_completion`'s chat-format
table (`llama_cpp/llama.py`, the block that populates `self._chat_handlers`).
Leading underscore or not, this is upstream's own canonical path for this
exact question, not a private implementation detail this module is guessing
its way into.

Deliberately llama-cpp-python + jinja2 + huggingface_hub only. No FastAPI, no
requests — this process must start fast, and its dependency list is a thing
users download.
"""

from __future__ import annotations

import contextlib
import ctypes
import os
import sys
import time

# The base sits in THIS directory, and so does everything else this imports.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import formats  # noqa: E402 - the shared format checks and GGUF_RECIPES; see formats.py
import worker_base  # noqa: E402 - the path insert above is what makes it importable

#: The loaded `Llama` instance. One per process.
_loaded = {}

#: How much context this runner asks llama.cpp to allocate. 8192 by default
#: rather than a GGUF's own trained maximum (Qwen3.5 supports far more): this
#: runner exists to serve ordinary chat turns on a CPU, where a larger KV
#: cache is memory and prompt-processing time spent on headroom nobody asked
#: for. The supervisor overrides it per load through `FUSED_AI_N_CTX`
#: (`supervisor.load(n_ctx=)`, docs/LOCAL_MODEL_GATEWAY.md §3) — the `/v1`
#: gateway passes a catalog row's `context` so an agent CLI's long
#: transcripts fit; an unreadable value falls back to the default.
_DEFAULT_N_CTX = 8192


def _n_ctx_from_env(default: int = _DEFAULT_N_CTX) -> int:
    raw = os.environ.get("FUSED_AI_N_CTX", "").strip()
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value > 0 else default


_N_CTX = _n_ctx_from_env()

#: Curated `(repo, file)` pairs — see the module docstring for why this lives
#: in `formats.py` rather than here, and why the key is a filename rather than
#: a `repo:quant` grammar.
_GGUF_RECIPES = formats.GGUF_RECIPES

#: What to say when a repo id curates MORE THAN ONE quantization and none of
#: them is on disk yet — the one case a bare repo id is genuinely ambiguous
#: rather than merely uncurated.
_AMBIGUOUS_REPO = (
    "{model_id!r} curates more than one quantization here ({ids}) and none of "
    "them is on this machine yet, so which one 'load' means is ambiguous — "
    "pick one of those ids instead of the bare repo id."
)

#: What to say when an uncurated repo's own file listing could not be read —
#: named apart from `_NO_GGUF_MATCH` because the two are different facts a
#: user can act on differently: this one means "try again", that one means
#: "this repo will never resolve".
_LOOKUP_FAILED = (
    "Could not read {model_id!r}'s file listing on the Hub ({error}) — an "
    "uncurated repo id resolves by reading which GGUF files it actually "
    "publishes, so a network or Hub problem here means the pick cannot be "
    "made right now."
)

#: What to say when an uncurated repo's listing WAS read but
#: `formats.pick_gguf_file` found nothing to choose — either no `.gguf` at
#: all (this was never a GGUF repo), or every candidate was excluded by
#: shape or format (see that function's docstring for exactly which).
_NO_GGUF_MATCH = (
    "{model_id!r} has no GGUF file this engine can pick as a chat model "
    "({count} file(s) checked) — files in subdirectories, multi-part shards, "
    "auxiliary weights (a projector, a speculative-decoding draft, or "
    "similar) and quantizations below Q4 are excluded, and nothing else "
    "matched a recognised quantization suffix."
)


def _recipes_for_repo(repo_id):
    """Every curated recipe whose repo is `repo_id`, keyed by their filename ids."""
    return {key: recipe for key, recipe in _GGUF_RECIPES.items()
            if recipe["repo"] == repo_id}


def _locally_cached_gguf_files(repo_id):
    """Root-level `.gguf` filenames `repo_id` already has ON DISK, with no
    network call — the local-cache-first fast path (D412) for resolving an
    UNCURATED repo, the same "answer the disk before asking the Hub" rule
    `worker_base._cached_file` already gives a curated recipe.

    Every snapshot directory hf's cache holds for this repo is scanned
    (usually one, `main`) rather than resolving a specific revision first,
    because this function's ONLY job is "what filenames exist", and a second
    hf call to resolve a ref before answering that would defeat the point of
    a local-only fast path. `entry.is_file()` follows the symlink hf's cache
    writes for a materialised file — a snapshot entry for a download still in
    flight is a symlink to a blob that does not exist yet, which this
    correctly reads as absent.

    Returns an empty list rather than raising for anything this cannot read;
    a fast path that fails is a fast path this function simply does not
    offer, not a reason to break resolution — `_resolve_uncurated_repo` falls
    through to the networked listing exactly as if the cache were empty.
    """
    folder = worker_base.repo_folder(repo_id)
    if not folder:
        return []
    names = set()
    try:
        with os.scandir(os.path.join(folder, "snapshots")) as entries:
            snapshot_dirs = [entry.path for entry in entries if entry.is_dir()]
    except OSError:
        return []
    for snapshot_dir in snapshot_dirs:
        try:
            with os.scandir(snapshot_dir) as entries:
                for entry in entries:
                    if (entry.name.lower().endswith(formats.GGUF_EXTENSION)
                            and entry.is_file()):
                        names.add(entry.name)
        except OSError:
            continue
    return sorted(names)


def _resolve_uncurated_repo(model_id):
    """`(key, recipe)` for a bare repo id `formats.GGUF_RECIPES` has never
    heard of — Piece 1 (D412): any Hub repo carrying a root-level GGUF is
    something `llama_cpp.Llama` can load, and the only reason this used to be
    refused outright is that this app had no rule for choosing WHICH of a
    repo's own quantizations a bare id should mean. `formats.pick_gguf_file`
    is that rule; this function is only the two ways of getting it a file
    list to run over, cheapest first.

    Local cache checked FIRST — see `_locally_cached_gguf_files` — so
    reloading a model already fully downloaded through this engine costs
    nothing and needs no network, exactly like a curated recipe's own
    cache-first check three lines up in `_resolve_model_id`. Only when the
    cache has nothing does this reach the Hub, and `list_repo_files` is
    everything this needs: filenames only, no per-file size metadata this
    picker never uses.

    The two ways this refuses are named apart because they are different
    facts about the id: `_LOOKUP_FAILED` means "ask again", `_NO_GGUF_MATCH`
    means "this repo will not resolve to anything, GGUF or otherwise".
    """
    local_files = _locally_cached_gguf_files(model_id)
    if local_files:
        chosen = formats.pick_gguf_file(local_files)
        if chosen:
            return model_id, {"repo": model_id, "file": chosen}

    import huggingface_hub

    try:
        filenames = huggingface_hub.list_repo_files(model_id)
    except Exception as error:  # noqa: BLE001 - a Hub lookup failure is a fact
                                 # about the id/network, not a bug in this runner
        raise RuntimeError(
            _LOOKUP_FAILED.format(model_id=model_id, error=error)) from error

    chosen = formats.pick_gguf_file(filenames)
    if chosen is None:
        raise RuntimeError(
            _NO_GGUF_MATCH.format(model_id=model_id, count=len(filenames)))
    return model_id, {"repo": model_id, "file": chosen}


#: Set by `supervisor._child_env` on every worker spawn (SPEC AI-24 item 14's
#: real wiring) — `fit.available_budget_bytes()`, computed SERVER-side
#: because this worker's bare-module interpreter cannot import
#: `fused_render.ai.fit`/`hw_detect` (see the top of this file: `formats`
#: and `worker_base` are found off `sys.path`, not the `fused_render`
#: package). Read fresh, never cached at import time, so a stale value from
#: an earlier process cannot linger — there is exactly one reader
#: (`_memory_budget_bytes` below) and it reads the environment every call.
_MEMORY_BUDGET_ENV = "FUSED_AI_MEMORY_BUDGET_BYTES"


def _memory_budget_bytes():
    """`os.environ[_MEMORY_BUDGET_ENV]` as a `float`, or `None` — absent,
    unparseable, or non-positive all read the same way: "budget unknown",
    which is what makes every caller below fall back to the CURATED file
    unchanged rather than guessing. A corrupt or hand-edited environment
    value must degrade exactly like a missing one, never raise into a
    download.
    """
    raw = os.environ.get(_MEMORY_BUDGET_ENV)
    if not raw:
        return None
    try:
        value = float(raw)
    except ValueError:
        return None
    return value if value > 0 else None


def _local_gguf_sizes(repo_id):
    """`{filename: size_bytes}` for every root-level `.gguf` `repo_id`
    already has ON DISK — real, measured sizes (`os.path.getsize`), no
    network. Reuses `_locally_cached_gguf_files` (the same local-cache-first
    fast path `_resolve_uncurated_repo` already keeps) and `worker_base.
    _cached_file` (the read-only lookup that turns a bare filename into a
    real blob path) rather than re-deriving either. Empty when nothing is
    cached, never raises — a stat failure on one file (removed between the
    listing and the stat) drops that one entry rather than the whole
    picture.
    """
    sizes = {}
    for name in _locally_cached_gguf_files(repo_id):
        path = worker_base._cached_file(repo_id, name)
        if not path:
            continue
        try:
            sizes[name] = os.path.getsize(path)
        except OSError:
            continue
    return sizes


def _remote_gguf_sizes(repo_id):
    """`{filename: size_bytes}` for `repo_id`'s own Hub listing — ONE
    metadata call (`worker_base._repo_files`, the identical listing
    `download_snapshot`/`download_file` already make for their own progress
    totals), real per-file sizes rather than a guess. Empty on ANY failure
    (network, a repo that has vanished, a malformed response) — the same
    "cannot verify, proceed on the curated default" degradation every other
    budget-aware check in this build keeps, never a raise into a download
    the user did not ask to fail this way.
    """
    try:
        _sha, files = worker_base._repo_files(repo_id)
    except Exception:  # noqa: BLE001 - a listing failure here must fall
        # back to the curated recipe, never abort the download outright.
        return {}
    # An unsized entry is kept as `None`, never dropped (code review): a
    # missing key here reads as "this file does not exist", while
    # `formats.select_gguf_recipe`'s partial-shard estimate needs the key
    # present with `size=None` to average it from its known siblings —
    # dropping it instead undercounts a partially-sized shard set exactly
    # the way that function's own docstring says its estimate must not.
    return {name: size if isinstance(size, int) else None for name, size in files}


def _resolve_curated_recipe(model_id, recipe):
    """`(key, recipe)` for a CURATED `model_id` — budget-aware (SPEC AI-24
    item 14's real production wiring), with the curated recipe as the
    unconditional FLOOR/DEFAULT rather than a suggestion a picker can
    overrule freely.

    **Three ways this returns the curated recipe UNCHANGED, and each is a
    deliberate "do not guess" branch:**

    1. No budget known (`_memory_budget_bytes()` is `None` — an older
       supervisor, or `fit.available_budget_bytes()` itself answered `None`
       because RAM could not be read). Nothing to judge against.
    2. No listing could be obtained at all (nothing cached locally AND the
       Hub listing failed). Nothing to pick FROM.
    3. **The curated file's own size, from that SAME listing, already fits
       the budget.** This is the floor/default guarantee in code: a machine
       for which the curated recipe was always going to work sees ZERO
       behaviour change — the exact file, the exact bytes, the exact
       identity every other reader of `GGUF_RECIPES` (the catalog's
       `size_gb` promise, `hub_cache.is_downloaded`'s cache check,
       `catalog.mirror_id`) already assumes. Budget-awareness only ever
       ENGAGES when the curated default is already known not to fit.

    When the curated file genuinely does not fit, `formats.select_gguf_
    recipe` picks the best-quality file from the SAME repo's own listing
    that does — real, measured sizes throughout (never `params x bpp`; this
    caller never passes `params`, so a group with no known size is simply
    excluded, per that function's own "no evidence, no guess" rule). If
    NOTHING in the repo fits either, the curated recipe is returned anyway
    — `llama_text._offload_schedule`'s existing CPU-offload backoff is what
    makes proceeding affordable (a load that is slower rather than a
    download that is refused), the identical reasoning `formats.py`'s own
    module note gives for `pick_gguf_file` staying hardware-blind.

    **Known, accepted gap — reported, not hidden:** a downgraded pick is
    fetched under the SAME curated `model_id`, but nothing server-side
    (`hub_cache.is_downloaded`, the catalog's checkmark, the displayed
    `size_gb`) knows the actual file differs from the curated one — those
    readers have no network access on the polled catalog route (by design,
    code review finding 1) and cannot re-derive this pick without one. The
    checkmark may therefore under-report "downloaded" for a budget-
    downgraded model; the worst case is a redundant but harmless re-check
    (this function's own local-cache-first branch answers instantly, no
    second network call), never data loss or a crash.
    """
    budget = _memory_budget_bytes()
    if budget is None:
        return model_id, recipe

    # A local listing is only trustworthy STANDING IN for the full remote
    # one when it already includes the curated file's own size (code
    # review): a leftover smaller quant from a prior downgraded pick, still
    # on disk, is a NON-EMPTY listing that says nothing about whether the
    # curated file itself fits — treating it as complete skipped the floor
    # check below (curated_size stayed None) and asked `select_gguf_recipe`
    # to choose from evidence about ONE file when the repo may offer many.
    # Only once the curated file's real size is locally known does the
    # local-cache-first fast path (`_locally_cached_gguf_files`'s own
    # reasoning) apply without a network call.
    local_sizes = _local_gguf_sizes(recipe["repo"])
    sizes = local_sizes if recipe["file"] in local_sizes else _remote_gguf_sizes(recipe["repo"])
    if not sizes:
        return model_id, recipe

    curated_size = sizes.get(recipe["file"])
    if curated_size is not None and curated_size <= budget:
        return model_id, recipe

    chosen = formats.select_gguf_recipe(sizes, budget)
    if chosen is None:
        return model_id, recipe
    name, _total = chosen
    if name == recipe["file"]:
        return model_id, recipe
    return model_id, {"repo": recipe["repo"], "file": name}


def _resolve_model_id(model_id):
    """`(key, recipe)` for whatever `model_id` actually means, or raise.

    Three shapes reach here, because the page and this table disagree about
    what a model's ID is (see the module docstring): a curated FILENAME key,
    used unchanged; a bare REPO id this table already curates one or more
    recipes for — the shape the AI Models page's local cache scan hands back
    for a repo this runner already downloaded, since that scan is keyed by
    repo folder and knows nothing of this table's own keys; and, since D412,
    a bare repo id this table has NEVER heard of, resolved generically by
    `_resolve_uncurated_repo` rather than refused by name — the whole point
    of Piece 1: a curated recipe was never a limit llama.cpp itself imposed.

    A CURATED repo id resolves to whichever of ITS curated recipes is
    already on disk (`worker_base._cached_file` is a read-only lookup — it
    cannot start a download, so asking it here speculatively costs nothing
    and starts nothing), which is what makes the exact model a user just
    downloaded through this engine loadable again under the id the cache
    scan offers it by. A repo with exactly one curated recipe resolves to it
    even cold, since there is nothing to disambiguate. A repo with more than
    one and nothing cached yet is refused BY NAME by `_AMBIGUOUS_REPO`,
    rather than guessed at — a wrong guess here is not a `FileNotFoundError`,
    it is a multi-gigabyte download of the WRONG quantization.
    """
    if model_id in _GGUF_RECIPES:
        return _resolve_curated_recipe(model_id, _GGUF_RECIPES[model_id])

    candidates = _recipes_for_repo(model_id)
    if not candidates:
        return _resolve_uncurated_repo(model_id)

    for key, recipe in candidates.items():
        if worker_base._cached_file(recipe["repo"], recipe["file"]):
            return key, recipe

    if len(candidates) == 1:
        (key, recipe), = candidates.items()
        return key, recipe

    raise RuntimeError(_AMBIGUOUS_REPO.format(
        model_id=model_id, ids=", ".join(repr(k) for k in sorted(candidates))))


# --------------------------------------------------------------- model loading


def download(model_id, file=None):
    """The one GGUF file this model means — never the whole repo.

    A repo in `formats.GGUF_RECIPES` publishes many more files than the one
    curated here (`unsloth/Qwen3.5-9B-GGUF` alone is 147.81GB whole), so the
    ordinary "download the repo" a snapshot-based runner uses would be
    catastrophic here. `worker_base.download_file` is the one-file
    counterpart `torch_image.py` uses for its own quantized-transformer swap,
    and it is already progress-instrumented against that ONE file's size
    rather than the repo's.

    `file` (item A, per-variant download) overrides whichever filename
    `_resolve_model_id`/`pick_gguf_file` would otherwise have chosen — the
    server route has already checked it is one of this repo's own real GGUF
    candidates before this ever runs, so it is trusted here without a second
    check. Absent `file` (the default, `None`) leaves this function
    byte-identical to before this parameter existed: `_resolve_model_id`
    still runs and still picks exactly what it always picked.

    Item 5 (code review): when `file` IS given, `_resolve_model_id` is never
    called at all — only the bare repo id is needed, and `_resolve_model_id`
    (through `_resolve_uncurated_repo`/`pick_gguf_file`) can raise for a repo
    whose quants are ALL sharded, or that otherwise has no default candidate
    to pick. That repo is exactly the case a caller passes an explicit
    `file` to work around, so resolving the repo id FIRST and consulting the
    validated `file` before `pick_gguf_file` ever runs is what makes the
    override actually able to rescue it, rather than failing before `file`
    is ever consulted."""
    if file:
        recipe = {"repo": formats.gguf_repo_for(model_id), "file": file}
    else:
        _key, recipe = _resolve_model_id(model_id)
    filename = recipe["file"]
    return worker_base.download_file(
        recipe["repo"], filename, detail=f"Fetching {filename}…")


def _offload_schedule(total_layers, has_experts=False):
    """Offload attempts to try, largest VRAM footprint first, always ending in CPU.

    Each attempt is a `(n_gpu_layers, experts_on_cpu)` pair rather than a bare
    layer count, because there are TWO ways to use less VRAM and they are not
    interchangeable — see `_experts_on_cpu` for the second one.

    See the module docstring's "sized by trying, not calculating" note for
    why this exists at all. `total_layers` is the model's own layer count,
    read off its GGUF header by the caller (`formats.gguf_block_count`) —
    passed in rather than read here so `load()` reads the file's header
    exactly once. When it is known, the schedule steps down through roughly
    thirds of it (a shrinking sequence that reaches `0` in a bounded number
    of attempts regardless of how many layers the model has, rather than
    decrementing by ones), deduplicated and sorted so a small model's
    rounding never repeats a step. When it is `None` (the header could not be
    read), there is nothing to fraction against, so the dense part collapses
    to `(-1, False)` then `(0, False)` — llama.cpp's own "all layers"
    sentinel, then pure CPU — which still gets a working fallback, just
    without an intermediate partial-offload step. The expert rung below needs
    no layer count (it moves TENSORS, not layers), so it survives that
    collapse.

    **`has_experts` inserts one extra rung immediately above pure CPU**, and
    only for a mixture-of-experts model (`formats.gguf_expert_count`). It
    keeps EVERY layer on the GPU and moves just the expert tensors to system
    RAM, which is both smaller and faster than the thirds-rung above it —
    measured on `LFM2.5-8B-A1B-Q4_K_M` (24 layers, 32 experts, 4 used per
    token) against a Radeon RX 9060 XT, warm, median of three 64-token
    generations:

        24 layers, dense       4909 MiB VRAM   161.6 tok/s
         8 layers, dense       1731 MiB VRAM    55.6 tok/s
         3 layers, dense        659 MiB VRAM    41.4 tok/s
        all layers, experts     462 MiB VRAM    50.5 tok/s   <- this rung

    So it goes BELOW the fractional rungs, not above them: full offload is
    three times faster than any split and must still be tried first, and the
    thirds beat it whenever they fit. It earns its place only against the
    bottom rung, which it dominates on both axes at once — less VRAM AND more
    throughput — which is the whole argument for the rung existing. The gain
    is real but modest (+22% here); it grows with the fraction of a model's
    weights that are experts, and this row is a mild case at 4-of-32.
    """
    if not total_layers or total_layers <= 0:
        steps = [(-1, False)]
    else:
        counts = sorted({total_layers, (total_layers * 2) // 3, total_layers // 3},
                        reverse=True)
        steps = [(count, False) for count in counts if count > 0]
    if has_experts:
        steps.append((-1, True))
    steps.append((0, False))
    return tuple(steps)


@contextlib.contextmanager
def _experts_on_cpu(llama_cpp, enabled):
    """Pin a MoE model's expert tensors to system RAM for the `Llama()` inside.

    This is llama.cpp's own `--n-cpu-moe`, which is not a model flag but a
    `tensor_buft_overrides` entry: a `(regex, buffer type)` pair the loader
    consults per tensor, here matching the expert weights and sending them to
    the CPU buffer type. Experts are ordinary tensors and are all LOADED
    either way — only where they live differs, and only the COMPUTE was ever
    conditional.

    **Why a monkeypatch and not an argument.** `llama_cpp.Llama.__init__`
    never touches `tensor_buft_overrides`; it fills a fresh
    `llama_model_default_params()` and constructs the model in the same call,
    so there is no object to reach between the two. Its `**kwargs` are
    swallowed, not forwarded. Checked against 0.3.38 (our pin, 2026-12-20), and
    earlier against 0.3.29, 0.3.32 and 0.3.35 — all four still carry the binding's own
    `("tensor_buft_overrides", ctypes.c_void_p),  # NOTE: unused` and no live
    reference in `llama.py`, so BUMPING THE PIN DOES NOT REMOVE THIS HACK, and
    a bump should not be taken as a reason to go looking. Patch the factory,
    restore it in `finally`, keep the array alive across the `yield` — a
    freed array would leave the C side reading released memory.

    Two things make it far less invasive than it sounds. The struct field is
    already declared `c_void_p`, so the params struct needs no redeclaring —
    a plain `cast` fills it. And `ggml_backend_cpu_buffer_type` is reachable
    on `llama_cpp._lib`, the handle the binding has already opened, so there
    is no second `dlopen` and no `.so`/`.dylib` name to get right per
    platform.

    Failing to build the override is NOT fatal: it costs throughput, never
    correctness, and the caller's next rung is plain CPU anyway. So a binding
    that has moved out from under this yields unpatched rather than refusing
    to load the model at all.
    """
    if not enabled:
        yield False
        return
    try:
        # `_lib` is shared process-wide and its function objects are cached by
        # ctypes, so `restype` is put back as soon as the pointer is in hand —
        # the factory patch below is restored just as carefully, and leaving
        # this one hanging would be the odd asymmetry. `getattr` with a
        # default because a function that has never had a `restype` set does
        # not carry the attribute at all.
        cpu_buft = llama_cpp.llama_cpp._lib.ggml_backend_cpu_buffer_type
        previous_restype = getattr(cpu_buft, "restype", None)
        cpu_buft.restype = ctypes.c_void_p

        class _Override(ctypes.Structure):
            _fields_ = [("pattern", ctypes.c_char_p), ("buft", ctypes.c_void_p)]

        # NULL-terminated, as `llama.h` documents the array. The pattern is
        # llama.cpp's own for `--cpu-moe`, matched with `std::regex_search`
        # against each tensor name (`blk.7.ffn_up_exps.weight`).
        overrides = (_Override * 2)()
        overrides[0].pattern = rb"\.ffn_(up|down|gate)_exps"
        try:
            overrides[0].buft = cpu_buft()
        finally:
            cpu_buft.restype = previous_restype
        original = llama_cpp.llama_cpp.llama_model_default_params
    except Exception:  # noqa: BLE001 - see "not fatal" above
        print("llamacpp-text: expert offload unavailable, loading without it",
              file=sys.stderr)
        yield False
        return

    def _patched():
        params = original()
        params.tensor_buft_overrides = ctypes.cast(overrides, ctypes.c_void_p)
        return params

    # Patched on the SUBMODULE, not the package: `llama_cpp/llama.py` does
    # `import llama_cpp.llama_cpp as llama_cpp`, so patching the package
    # attribute binds a name nothing reads and silently does nothing.
    llama_cpp.llama_cpp.llama_model_default_params = _patched
    try:
        yield True
    finally:
        llama_cpp.llama_cpp.llama_model_default_params = original


def _kv_cache_kwargs(llama_cpp):
    """`{type_k, type_v, flash_attn}` for a q8_0-quantized KV cache, or `{}`.

    **Why this exists at all.** No engine in this codebase quantizes its KV
    cache today — `fit.py`'s `KV_BYTES_PER_ELEMENT` table already models the
    axis (`fp16`/`bf16`/`fp8`/`q8_0`/`q4_0`) and its own docstring says so
    outright ("fp16 ... the precision every runner in this codebase caches
    at today"). This is where that stops being true for llama.cpp, and it
    matters more HERE than for any other runner: `load()`'s retry ladder
    (`_offload_schedule`) probes decreasing `n_gpu_layers` until one FITS in
    VRAM, and the KV cache is allocated as part of that same fit. Shrinking
    it does not just save memory in the abstract — every byte it gives back
    is a byte the ladder can spend on one more GPU layer, at every rung, not
    only the ones that were already tight.

    **q8_0, not q4_0.** Both are in `fit.py`'s table; only one is shipped
    here. q8_0 is llama.cpp's near-lossless KV option — an 8-bit block
    quantization with a scale per block, close enough to fp16 that upstream
    treats it as the safe default recommendation for a cache users did not
    ask to be made lossy. q4_0 roughly halves the bytes again (`fit.py`'s
    table: 0.5 vs 1.0 bytes/element) but visibly degrades long-context
    recall in the model's own attention outputs — a probabilistic quality
    cost this runner has no way to warn a caller about after the fact, for
    a worse trade than "one more layer stays on the GPU" is worth. This
    runner is a chat-turn server, not a long-document summarizer straining
    for every extra megabyte (see `_N_CTX`'s own docstring), so q8_0's
    smaller, guaranteed-safe win is the one worth taking unconditionally;
    q4_0's larger, riskier one is not.

    **Paired with `flash_attn=True`, not optional.** llama.cpp's own loader
    enforces this, not a preference of this runner's: `llama-context.cpp`
    (checked at `ggml-org/llama.cpp` HEAD) constructs the context with
    `if (!cparams.flash_attn) { if (ggml_is_quantized(params.type_v)) {
    throw std::runtime_error("quantized V cache was requested, but this
    requires Flash Attention"); } }` — a quantized V cache without flash
    attention is not slower, it is a load-time exception. This guard
    predates the 0.3.29/0.3.38 pins by a long margin (quantized KV cache and this
    exact check have existed since llama.cpp's KV-quantization feature
    shipped), so pairing the two unconditionally is not a guess.

    **Verified against the pin.** `llama-cpp-python==0.3.38`
    (`llamacpp_text/pyproject.toml`) is installed, and every fact this
    function leans on holds against it (re-read 2026-12-20; unchanged since 0.3.29): `Llama.__init__` accepts
    `type_k: Optional[int] = None` and `type_v: Optional[int] = None` ("KV
    cache data type for K/V (default: f16)") and `flash_attn: bool = False`
    ("Use flash attention"), setting `context_params.type_k`/`type_v` only
    when given and mapping `flash_attn` to
    `LLAMA_FLASH_ATTN_TYPE_ENABLED`/`_DISABLED` — confirmed against
    https://github.com/abetlen/llama-cpp-python/blob/v0.3.38/llama_cpp/llama.py.
    The enum value comes from the same pin's `llama_cpp.py`
    (https://github.com/abetlen/llama-cpp-python/blob/v0.3.38/llama_cpp/llama_cpp.py):
    `GGML_TYPE_Q8_0 = 8`, and the installed package re-exports the same
    value at `llama_cpp.GGML_TYPE_Q8_0` — a plain read, not the write the
    `_Override` context manager above patches on the submodule instead.
    Read off the binding rather than hardcoded, both so a future
    renumbering (it never has happened) fails loudly instead of picking
    silently wrong, and so a binding that dropped the constant answers `{}`
    here instead of raising — see the caller for what that `{}` falls back
    to.

    **Two builds, one pin, one fallback path.** `llamacpp_text/` and
    `llamacpp_text_vulkan/` share this exact version pin but link different
    llama.cpp backends, and Vulkan's flash-attention/quantized-cache support
    is not guaranteed to match the CPU build's rung for rung. Rather than
    gate this on which folder imported the module (the module docstring's
    "decided by the linked build" rule applies here too), `load()` tries the
    quantized cache first at EACH rung of the offload schedule and, only if
    that rung's quantized attempt fails, retries that SAME rung with a plain
    fp16 cache before moving down to a smaller rung (`_load_across_schedule`
    does the retrying). Falling back per-rung rather than per-whole-ladder
    matters because `_offload_schedule` always ends on plain CPU (`0`), which
    typically accepts a quantized cache even on a build whose GPU backend
    rejects `flash_attn` plus a quantized V cache — a per-ladder fallback
    would walk every GPU rung with the (rejected) quantized cache, land on
    CPU, and stop there, never trying fp16 at the GPU rungs that would have
    fit it. Per-rung fallback keeps "a GPU rung at fp16" preferred over "CPU
    at q8_0", which is the ordering that actually uses the hardware.
    """
    type_q8_0 = getattr(llama_cpp, "GGML_TYPE_Q8_0", None)
    if type_q8_0 is None:
        return {}
    return {"type_k": type_q8_0, "type_v": type_q8_0, "flash_attn": True}


def _load_across_schedule(llama_cpp, Llama, gguf_path, schedule, kv_variants):
    """One full pass over `schedule`, retrying `kv_variants` AT EACH RUNG
    before moving to the next one — factored out of `load()` so the per-rung
    offload backoff and the per-rung KV-cache fallback share one loop nest.

    `kv_variants` is an ordered tuple of extra `Llama()` kwargs dicts (see
    `_kv_cache_kwargs`) — `(quantized, {})` when the binding supports a
    quantized cache, or just `({},)` when it does not. At a given rung, every
    variant is tried in order before that rung is declared a failure and the
    schedule moves down to the next, smaller rung. This is what makes "GPU at
    fp16" beat "CPU at q8_0": a rung's quantized attempt failing (e.g. a
    Vulkan build that rejects `flash_attn` plus a quantized V cache) falls
    back to fp16 at that SAME rung rather than abandoning the rung outright,
    so a build like that lands on the largest GPU rung that fits at fp16
    instead of falling all the way to the schedule's last, CPU-only rung
    (which would have accepted the quantized cache and masked the problem).

    Returns `(llm, n_gpu_layers, experts_parked)` on success; re-raises the
    last rung's last variant's exception when every rung and every variant
    failed.
    """
    for index, (candidate, park_experts) in enumerate(schedule):
        is_last_rung = index == len(schedule) - 1
        for variant_index, variant_kwargs in enumerate(kv_variants):
            is_last_variant = variant_index == len(kv_variants) - 1
            try:
                with _experts_on_cpu(llama_cpp, park_experts) as parked:
                    llm = Llama(
                        model_path=gguf_path,
                        n_ctx=_N_CTX,
                        n_threads=os.cpu_count() or 4,
                        n_gpu_layers=candidate,
                        verbose=False,
                        **variant_kwargs,
                    )
                return llm, candidate, parked
            except Exception:  # noqa: BLE001 - this loop IS the VRAM-sizing probe
                if is_last_rung and is_last_variant:
                    # No smaller candidate and no plain-fp16 fallback left to
                    # try at this rung either — including plain CPU (`0`),
                    # which llama.cpp can always satisfy if the file and its
                    # metadata are valid — so this is a REAL failure (a
                    # corrupt download, an unreadable file) and must not be
                    # swallowed the way a too-large GPU request is above.
                    raise
                if not is_last_variant:
                    print("llamacpp-text: quantized KV cache did not fit at "
                          f"{candidate} GPU layers, retrying this rung with "
                          "the fp16 cache", file=sys.stderr)
                else:
                    attempted = "experts on CPU" if park_experts \
                        else f"{candidate} GPU layers"
                    print(f"llamacpp-text: {attempted} did not fit, retrying with less",
                          file=sys.stderr)


def load(model_id, gguf_path):
    """`gguf_path` is what `download` returned — the one `.gguf` file's path."""
    # The curation check comes first, before the heavy import: a model this
    # runner was never going to serve is a fact about the REQUEST, and importing
    # first would replace a clear refusal with whatever llama.cpp raises on a
    # path that was never fetched. (The rule was `torch_text.load`'s, which
    # checked its own format before importing transformers for the same
    # reason — removed at D416, the rule kept.)
    _resolve_model_id(model_id)

    import llama_cpp
    from llama_cpp import Llama

    # A real llama.cpp API asked at call time, not inferred from which folder
    # imported this module — see the module docstring's "decided by the
    # linked build" note. False on a CPU-only build (no GPU backend even
    # linked) and on a Vulkan build with no usable driver; true on Apple
    # Silicon's Metal-linked wheel and a Vulkan build with a working one.
    gpu_capable = bool(llama_cpp.llama_supports_gpu_offload())
    total_layers = formats.gguf_block_count(gguf_path) if gpu_capable else None
    # Only asked when a GPU could actually use the answer: on a CPU-only build
    # every tensor is in system RAM already, so pinning the experts there is a
    # no-op and the header read would be pure cost.
    has_experts = bool(formats.gguf_expert_count(gguf_path)) if gpu_capable else False
    schedule = _offload_schedule(total_layers, has_experts) if gpu_capable \
        else ((0, False),)

    # Quantized KV cache first, plain fp16 only as a fallback at the SAME
    # rung if that is what the rung is failing on — `{}` alone when the
    # binding never advertised the enum at all (`_kv_cache_kwargs` returned
    # `{}`), so a build that cannot do this doesn't pay for a second attempt
    # at any rung. See `_kv_cache_kwargs`'s docstring for why q8_0+flash_attn,
    # and `_load_across_schedule`'s for why the fallback happens per-rung
    # rather than as a second pass over the whole ladder.
    kv_kwargs = _kv_cache_kwargs(llama_cpp)
    kv_variants = (kv_kwargs, {}) if kv_kwargs else ({},)

    llm, n_layers, experts_parked = _load_across_schedule(
        llama_cpp, Llama, gguf_path, schedule, kv_variants)
    _loaded["llm"] = llm

    if n_layers == 0:
        device = "cpu"
    elif experts_parked:
        # Distinct from both neighbours on purpose: every LAYER is on the GPU,
        # so "gpu (partial)" would misdescribe it, but the expert weights —
        # most of the file — are in system RAM, so "gpu" would overclaim.
        device = "gpu (experts on cpu)"
    elif n_layers == -1 or (total_layers and n_layers >= total_layers):
        device = "gpu"
    else:
        device = "gpu (partial)"
    # Still set through the same field every other runner reports through
    # (`worker_base.STATE["device"]`), because a page reading that field must
    # not need a special case for this engine — only the VALUE is new, per
    # the module docstring's "reported device now reflects what actually
    # happened" note.
    worker_base.set_state(device=device)


def memory():
    """None — RSS alone is the honest answer here.

    llama.cpp `mmap`s the GGUF by default (`use_mmap=True`), and unlike a CUDA
    or MPS allocator's pool there is no second accounting system to ask: pages
    that are actually touched during inference are counted in this process's
    resident set already, the way any CPU-resident allocation is — there is no
    second allocator to interrogate the way `torch_image` must interrogate
    torch's Metal pool. Returning None rather than 0 tells `worker_base` there
    is nothing beyond RSS to add, not that the answer is zero.

    WIRED, not dead code: `main()` passes this to `worker_base.serve`, the
    same way `torch_image.main` passes its own — an unwired
    `memory()` would be silently ignored forever, including the day someone
    adds a real probe (llama.cpp's own KV-cache size, say) to this body.
    """
    return None


# ------------------------------------------------------------------ generation


def _chat_template(llm):
    """The GGUF's own embedded jinja2 chat template, or None.

    Read from `Llama.metadata` — populated straight from the model file's
    key-value store at load time — rather than from any file on disk, because
    for the repos this runner curates there IS no file on disk beside the
    GGUF: see the module docstring's note on that.
    """
    metadata = getattr(llm, "metadata", None) or {}
    template = metadata.get("tokenizer.chat_template")
    return template if isinstance(template, str) else None


def _token_text(llm, token_id):
    """A token id's own vocabulary text, or "" for -1 (no such token).

    `Llama._model.token_get_text`, not `Llama.token_get_text` — the public
    class has no such method (verified against the installed 0.3.38; see the
    module docstring). `!= -1` guard copied from `Llama.__init__` itself,
    which asks this exact question to build its OWN bos/eos strings.
    """
    return llm._model.token_get_text(token_id) if token_id != -1 else ""


def _bos_token_for_template(llm):
    """The `bos_token` string to hand the chat template, or "" to omit it.

    **Empty whenever `create_completion` will add BOS itself.**
    `Llama._create_completion` decides independently, every call, whether to
    prepend the real BOS token — keyed on `Llama._model.add_bos_token()` —
    regardless of what text this function hands it. A template that ALSO
    renders the literal `bos_token` string (many do, at the very start of the
    prompt: `{{ bos_token }}...`) would then put two BOS tokens in the
    sequence: one from the rendered text, one `create_completion` adds on
    top. Only a model that does NOT auto-add BOS needs the template to spell
    it out, so this asks the same flag `create_completion` will act on rather
    than assuming a policy.

    Fails toward OMITTING it: a model whose `add_bos_token` this cannot read
    is assumed to add its own, since a missing BOS the tokenizer would have
    supplied is one token of context lost, while a doubled one is a corrupted
    prompt — the two failure modes are not symmetric.
    """
    try:
        auto_added = bool(llm._model.add_bos_token())
    except Exception:  # noqa: BLE001 - see docstring: omit rather than double
        auto_added = True
    if auto_added:
        return ""
    return _token_text(llm, llm.token_bos())


def _eos_token_for_template(llm):
    """The `eos_token` string to hand the chat template — the same reasoning
    `_bos_token_for_template` applies, for the rarer model that auto-appends
    EOS the way BERT-shaped models do (`add_eos_token`)."""
    try:
        auto_added = bool(llm._model.add_eos_token())
    except Exception:  # noqa: BLE001
        auto_added = False
    if auto_added:
        return ""
    return _token_text(llm, llm.token_eos())


def _render_chat(template_str, llm, messages, enable_thinking=True, tools=None):
    """The model's own chat template, with reasoning ON by default (D886,
    reversing AI-11d).

    `tools` (a list of OpenAI function schemas, or None) rides into the
    render context under the name every tools-aware template reads
    (docs/LOCAL_MODEL_GATEWAY.md §2); a template with no `tools` branch
    simply never sees it.

    See the module docstring for why an `enable_thinking` that a template
    never reads needs no retry here, where the removed
    `torch_text._apply_template` needed one: a Jinja template that never
    reads the variable simply never sees it, where transformers'
    `apply_chat_template` can raise on an unexpected keyword.
    """
    from jinja2 import Environment
    from jinja2.exceptions import TemplateError
    from jinja2.ext import Extension

    class _Generation(Extension):
        """`{% generation %}…{% endgeneration %}`: HF's training-mask marker
        (transformers' own sandbox registers the same tag). LFM3's template
        wraps every assistant turn in it; it renders its body unchanged."""

        tags = {"generation"}

        def parse(self, parser):
            next(parser.stream)  # the `generation` tag name
            return parser.parse_statements(("name:endgeneration",),
                                           drop_needle=True)

    def _raise_exception(message):
        raise TemplateError(message)

    # `trim_blocks`/`lstrip_blocks`: the same whitespace convention
    # transformers' own Jinja sandbox uses for chat templates, so a template
    # written against that convention (which is all of them — this is the
    # convention the ecosystem settled on) renders identically here.
    env = Environment(trim_blocks=True, lstrip_blocks=True,
                      extensions=[_Generation])
    env.globals["raise_exception"] = _raise_exception
    template = env.from_string(template_str)
    return template.render(
        messages=messages, add_generation_prompt=True,
        bos_token=_bos_token_for_template(llm),
        eos_token=_eos_token_for_template(llm), enable_thinking=enable_thinking,
        # Muse Glimmer's template has no on/off switch, only an effort level;
        # `enable_thinking=False` maps to "low" as the mlx worker does. A
        # template that never reads the name simply never sees it.
        reasoning_effort="low" if not enable_thinking else None,
        tools=tools)


def _content_text(content):
    """A message's `content` as plain text, for the no-template fallback join.

    `content` is USUALLY a string, but the wire format also admits `None`
    (an assistant turn with only a tool call, say) and a multimodal PARTS
    list (`[{"type": "text", "text": "…"}, {"type": "image_url", ...}]`) —
    `"\\n\\n".join(...)` raising `TypeError` on either was this fallback's
    only path once `_render_chat` stopped being the silent no-op finding 1
    made it, which made it the HOT path rather than a rare corner.
    """
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(
            part.get("text", "") for part in content
            if isinstance(part, dict) and part.get("type") == "text")
    return ""


def _prompt_text(llm, messages, raw_prompt, enable_thinking=True, tools=None):
    """The text to hand `create_completion`: raw, templated, or a plain join.

    Three paths, in the order the removed `torch_text._encode` tried them
    (kept because the ORDER is the app's contract, not that runner's): an explicit
    `raw` prompt always wins, a model that carries a chat template renders
    through it, and a model with neither falls back to a plain concatenation
    of message bodies rather than inventing turn markers the model never saw
    in training.

    **Only a template's OWN failure is caught.** `jinja2.exceptions.TemplateError`
    is a fact about the MODEL's template — malformed Jinja, a construct this
    sandbox refuses — and falling back rather than failing the whole reply is
    the right call for that. Anything else (an `AttributeError` from this
    module's own code reaching for a method that does not exist, say) is a
    BUG, and swallowing it here is exactly what let one ship: every call
    silently produced the plain-join fallback with no error anywhere, which
    read as "this model has no chat template" rather than "this file has a
    defect". Logged before falling through even for the caught case, because
    a template that stops applying is worth knowing about even when the
    reply still goes out.
    """
    if raw_prompt:
        return raw_prompt
    template_str = _chat_template(llm)
    if template_str:
        import jinja2.exceptions

        try:
            return _render_chat(template_str, llm, messages,
                                enable_thinking=enable_thinking, tools=tools)
        except jinja2.exceptions.TemplateError as error:
            print(f"llamacpp-text: chat template failed to render, falling back "
                  f"to a plain join: {error}", file=sys.stderr)
    return "\n\n".join(_content_text(m.get("content")) for m in messages
                       if isinstance(m, dict))


def _prompt_tokens(llm, prompt):
    """How many tokens the encoded prompt is, or None if this cannot say.

    `add_bos` follows the SAME policy `create_completion` itself uses
    (`Llama._model.add_bos_token()`) rather than being hardcoded True — a
    fixed `add_bos=True` counted a token `create_completion` might not
    actually add, which is metric drift on every model whose GGUF turns its
    own auto-BOS off (see `_bos_token_for_template`, the same flag, read for
    the same reason).

    Fail-soft like every other runner's count (SPEC AI-3): a tokenizer call
    that raises costs the metric, never the generation.
    """
    try:
        add_bos = bool(llm._model.add_bos_token())
    except Exception:  # noqa: BLE001 - the common case; see _bos_token_for_template
        add_bos = True
    try:
        return len(llm.tokenize(prompt.encode("utf-8"), add_bos=add_bos))
    except Exception:  # noqa: BLE001 - a count may not break a generation
        return None


def _generation_options(body):
    """`worker_base.generation_options` where the base has it; the same
    reading inline for a base that predates it (a test's stub module)."""
    reader = getattr(worker_base, "generation_options", None)
    if reader is not None:
        return reader(body)
    tools = body.get("tools") if isinstance(body.get("tools"), list) else None
    stop = body.get("stop")
    stop = [stop] if isinstance(stop, str) else [s for s in (stop or []) if isinstance(s, str) and s]
    max_tokens = body.get("max_tokens")
    return {"tools": tools or None, "stop": stop,
            "max_tokens": int(max_tokens) if max_tokens else None}


def _text_writer(write, prompt):
    """`worker_base.TextWriter` where the base has it; the plain `write` for
    a base that predates it (a test's stub module) — tags then pass through
    as text, which is what every reader did before."""
    writer = getattr(worker_base, "TextWriter", None)
    return writer(write, prompt) if writer is not None else write


def _finish_reason(count, max_tokens):
    reader = getattr(worker_base, "finish_reason", None)
    if reader is not None:
        return reader(count=count, max_tokens=max_tokens)
    return "length" if max_tokens is not None and count >= max_tokens else "stop"


def generate(body, write):
    """Stream one completion as NDJSON: {chunk} lines, then {done}.

    No producer thread — see the module docstring. `create_completion`'s own
    generator IS the token loop, so this function reads it directly and checks
    `worker_base.CANCEL` between tokens — the same flag every other runner
    checks, read from this thread rather than from a producer one.
    """
    llm = _loaded.get("llm")
    if llm is None:
        write({"type": "done", "ok": False, "error": "no model is loaded"})
        return

    # **This runner reads `messages`/`prompt`/`max_tokens`/`temperature`/
    # `top_p` and NOTHING else — an `images` list handed to it must be
    # refused, never silently dropped.** A dropped image is the worst
    # failure this app has: a confident reply about a picture the model
    # never saw, with nothing anywhere to say so.
    #
    # This is a fact about THIS RUNNER's wiring, not a claim about what
    # llama.cpp itself can do — llama-cpp-python exposes vision through
    # `libmtmd` and `create_chat_completion`'s chat-handler table, but this
    # runner deliberately calls `create_completion(stream=True)` instead (see
    # the module docstring, "The chat template is rendered by hand, from the
    # GGUF's own embedded jinja2 source…") to keep the NDJSON streaming
    # contract identical to every other runner's, and a vision-capable GGUF
    # would additionally need a second `mmproj` GGUF that nothing here
    # downloads. So the refusal names THIS wiring, not the engine's ceiling.
    #
    # **Shared by BOTH `llamacpp_text` and `llamacpp_text_vulkan`** — this
    # module is imported by both folders' `worker.py` (see the module
    # docstring's "which folder imported it" section), so one refusal here
    # covers both without either shell growing a line of its own.
    if body.get("images"):
        write({"type": "done", "ok": False,
               "error": "llamacpp-text cannot be handed an image — this "
                        "runner streams through create_completion rather "
                        "than create_chat_completion, which is where "
                        "llama.cpp's own vision support lives"})
        return

    messages = body.get("messages") if isinstance(body.get("messages"), list) else []
    # Tri-state (D886): unset (key absent, OR explicitly None) defaults to
    # True — the request dict this worker receives already had `None` values
    # filtered out by `server/ai.py`'s relay, but this runner's own contract
    # should not depend on that filtering happening upstream.
    enable_thinking = body.get("enable_thinking")
    if enable_thinking is None:
        enable_thinking = True
    # `tools`/`stop`/`max_tokens` through the shared validator (docs/
    # LOCAL_MODEL_GATEWAY.md §3): the handler already refused a malformed
    # body with a 400, so this cannot raise here.
    options = _generation_options(body)
    prompt = _prompt_text(llm, messages, body.get("prompt") or "",
                          enable_thinking=enable_thinking, tools=options["tools"])
    # What the model READ, reported as `input_tokens` (SPEC AI-3) — counted
    # before the first token, so a cancelled generation still reports it.
    prompt_tokens = _prompt_tokens(llm, prompt)
    # The think split happens HERE, once, where the rendered prompt is known
    # (a template that left `<think>` open means the first tokens are
    # reasoning with no tag of their own): `worker_base.TextWriter`, docs/
    # LOCAL_MODEL_GATEWAY.md §3. Every row below goes through it.
    write = _text_writer(write, prompt)
    max_tokens = options["max_tokens"] or 1024
    temperature = float(body.get("temperature", 0.7))
    top_p = float(body.get("top_p", 0.95))

    # A channel template (Muse Glimmer: the prompt ends `<|start|>assistant`)
    # puts its structure in special tokens — `<|message|>`, `<|eom|>`,
    # `<|start|>` — and `create_completion` detokenizes with `special=False`,
    # so they would vanish and `ChannelSplitter` could never see a message
    # boundary. Streaming them as text is what the mlx path does.
    keep_specials = prompt.rstrip().endswith("<|start|>assistant")
    if keep_specials:
        plain_detokenize = llm.detokenize

        def _detokenize(tokens, prev_tokens=None, special=False):
            return plain_detokenize(tokens, prev_tokens=prev_tokens, special=True)

        llm.detokenize = _detokenize
    try:
        completion = llm.create_completion(
            prompt, max_tokens=max_tokens, temperature=temperature,
            top_p=top_p, stream=True, stop=options["stop"] or None)
    except BaseException:
        if keep_specials:
            llm.detokenize = plain_detokenize
        raise

    count = 0
    started = time.time()
    # llama.cpp names its own reason on the LAST chunk (`"stop"` for an EOS
    # or a stop string, `"length"` for the budget); read when present, else
    # derived from the count below.
    reported = None
    try:
        for chunk in completion:
            if worker_base.CANCEL.is_set():
                break
            choice = chunk["choices"][0]
            reported = choice.get("finish_reason") or reported
            text = choice["text"]
            if not text:
                continue
            count += 1
            write({"type": "chunk", "text": text})
    finally:
        if keep_specials:
            llm.detokenize = plain_detokenize

    if worker_base.CANCEL.is_set():
        write({"type": "done", "ok": True, "cancelled": True, "tokens": count,
               "input_tokens": prompt_tokens, "finish_reason": "cancel"})
        return
    if reported in ("stop", "length"):
        finish = reported
    else:
        finish = _finish_reason(count, max_tokens)
    write({
        "type": "done", "ok": True, "tokens": count,
        "input_tokens": prompt_tokens,
        "seconds": round(time.time() - started, 2),
        "finish_reason": finish,
    })


def main():
    """Serve, forever. The entry point `llamacpp_text/worker.py` calls.

    No `release=` (see `worker_base._release`'s docstring): llama.cpp's KV
    context is a fixed-size allocation made once at `load()` time, sized for
    the model's context window, and the weights themselves are mmap'd rather
    than copied into a growable pool. There is no per-execution or per-idle
    allocator cache here for a timer to hand back — the memory an idle worker
    holds after this is exactly the memory it would need for its next call.
    """
    worker_base.serve(download=download, load=load, generate=generate,
                      streaming=True, memory=memory)
