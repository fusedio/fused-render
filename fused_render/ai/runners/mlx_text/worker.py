"""Text generation on MLX: one resident model, four routes (SPEC §40).

Started by `fused_render.ai.supervisor` on the interpreter built from this
folder's `pyproject.toml`. Nothing in fused-render imports this file — it runs in
a different interpreter, and the only contract between them is HTTP, which
`worker_base` implements once for every runner:

    GET  /health    {state, model, detail, error, resident_bytes, loaded_at}
    POST /generate  {messages|prompt, images, max_tokens, temperature, top_p}
                    -> NDJSON
    POST /cancel    stop the generation in flight
    POST /quit      release the weights and exit

What is left HERE is only what is true of MLX in particular: how a chat prompt
is built, and how tokens come out. Downloading, reporting, the port handshake,
the auth check and the state machine are the base's, because they are the
supervisor's contract rather than this backend's behaviour.

Deliberately mlx-vlm only. No FastAPI, no requests — this process must start
fast and its dependency list is a thing users download.
"""

import os
import sys
import time

# The base sits one directory up, in `runners/`. Added to the path explicitly
# because this file is run as a SCRIPT (`python .../mlx_text/worker.py`), so
# sys.path[0] is this folder and there is no package to import through.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import threading

import formats  # noqa: E402 - the shared download scopes; see formats.py
import worker_base  # noqa: E402 - the path insert above is what makes it importable

#: The loaded (model, tokenizer). One per process — see the module docstring.
_loaded = {}

#: The MLX streams every thread in this process works on, keyed by device name —
#: ONE PER DEVICE, which is the whole point. See `_pin_stream`.
_STREAMS = {}
_STREAMS_LOCK = threading.Lock()


def _pin_stream():
    """Put this thread's MLX work on the process's shared streams — EVERY device.

    **MLX default streams are per-thread from mlx 0.32 on, and this worker is
    threaded.** `load` runs on `worker_base.serve`'s bring-up thread, which then
    exits; `generate` arrives on a `ThreadingTCPServer` request thread. An
    UNEVALUATED array is a graph pinned to the stream it was built on, and
    forcing it from another thread throws
    `std::runtime_error("There is no Stream(gpu, 1) in current thread")` out of
    `metal::get_command_encoder`, which is an UNCAUGHT C++ exception and aborts
    the process — see `mlx_whisper/worker.py::_pin_stream` for the same mechanism
    written out at length, and `mflux_image/worker.py::_pin_stream` for why both
    devices are pinned rather than the GPU alone.

    Every model switch respawns this worker as a fresh process (`supervisor.
    _start_resident`), so the FIRST message after a switch is, by construction,
    the first time any thread besides the bring-up thread touches that model's
    weights — exactly the trigger condition this pins against.

    `new_thread_unsafe_stream` is mlx's own answer: a stream not owned by the
    thread that made it. The sharing is the mechanism — one stream per device
    for the whole process, so a graph built on any thread is forceable on any
    other. "Unsafe" means it must not be driven by two threads AT ONCE, which
    this worker already guarantees: `worker_base.GENERATE_LOCK` serializes
    generations and the load completes before the server accepts a request.

    A no-op on an mlx too old to have the call, which is the right answer:
    streams were process-wide there and there was nothing to pin.
    """
    import mlx.core as mx

    make = getattr(mx, "new_thread_unsafe_stream", None)
    pin = getattr(mx, "set_default_stream", None)
    if make is None or pin is None:
        return None
    # `default_device()` rather than `mx.gpu`, and CPU FIRST: on a build with no
    # Metal the two are the same device and this dedupes to one stream, rather
    # than naming a device this mlx may not have.
    devices = [mx.cpu, mx.default_device()]
    with _STREAMS_LOCK:
        streams = []
        seen = set()
        for device in devices:
            key = str(device)
            # `if key not in`, NOT `setdefault(key, make(device))`: the latter
            # evaluates `make` on every call and would mint a fresh stream per
            # thread while keeping the first — the shared stream is the whole
            # mechanism, so quietly making unshared ones is the bug this guards.
            if key not in _STREAMS:
                _STREAMS[key] = make(device)
            stream = _STREAMS[key]
            # `id(stream)`, never `stream not in streams` (which is what this
            # said until the crash this comment now documents): `in` calls
            # `Stream.__eq__`, and a `new_thread_unsafe_stream` is — per its own
            # name — not safe to touch from a thread other than the one that
            # made it, EQUALITY INCLUDED. A worker with more than one request
            # thread calls this from a NEW thread every time (a fresh
            # `ThreadingTCPServer` thread per request), so the second request
            # onward compared a stream this thread never made and segfaulted
            # inside MLX's C++ equality — reproduced directly by calling this
            # from two different threads in a row, no HTTP layer involved.
            # `id()` is a plain Python pointer comparison, never reaching into
            # MLX at all, so it carries none of that risk.
            if id(stream) not in seen:
                seen.add(id(stream))
                streams.append(stream)
    for stream in streams:
        pin(stream)
    return streams


# --------------------------------------------------------------- model loading


def download(model_id):
    """The repo MINUS the formats MLX cannot open. MLX reads a directory of
    safetensors plus arbitrary config/tokenizer/processor/template/custom-code
    files, so the scope is an IGNORE list (`formats.MLX_IGNORE`: pickles, Flax,
    TF, ONNX, GGUF, `original/`), not an allow list that could drop a file the
    next architecture reads."""
    return worker_base.download_snapshot(
        model_id, ignore_patterns=list(formats.MLX_IGNORE))


def _mlx_load():
    """`mlx_vlm.load`, or an error that names the ENVIRONMENT rather than a module.

    An ImportError out of mlx-vlm is never about the model being loaded, and by
    the time it reaches the AI Models page it has lost every trace of that: what
    the user read was `Could not import module 'AutoTokenizer'`, printed beside
    the name of a Qwen repo that was downloaded correctly, while the real
    exception — three frames down, wrapped by transformers' lazy-module
    machinery — was `ModuleNotFoundError: No module named 'filecmp'` out of the
    bundled interpreter's incomplete stdlib. That transformers-lazy-module point
    survives the mlx-lm -> mlx-vlm switch unchanged: mlx-vlm resolves a
    checkpoint's processor through the same lazy-import machinery, so the same
    misdirection is possible from the same place.

    So this says what is TRUE at this level and no more: mlx-vlm could not be
    imported, here is the environment, and here is the original error. What that
    error MEANS is `worker_base.describe_failure`'s job, because it is not
    specific to MLX — it walks the chain to the root and, for a stdlib module,
    says that rebuilding the environment cannot help. Chaining with `from e` is
    what makes that possible, so it is load-bearing rather than good manners.

    Deliberately no longer claims an interrupted install. That was a guess, it
    was wrong in the case that motivated this, and a confident wrong cause is
    worse than none: it sent the user to delete an environment that was
    installed perfectly.
    """
    try:
        from mlx_vlm import load as mlx_load
    except ImportError as e:
        raise RuntimeError(
            f"mlx-vlm could not be imported from the runner environment at "
            f"{sys.prefix} ({e.__class__.__name__}: {e}). That is an environment "
            "failure rather than a problem with this model — mlx-vlm imports "
            "transformers for the tokenizer, so the import that fails is rarely "
            "the one named first."
        ) from e
    return mlx_load


def _unsupported_architecture(config):
    """`(model_type, exc)` if mlx-vlm cannot open `config`'s architecture,
    else `None` — the exception is carried out so the caller can chain `from`
    it and keep the original message in the log.

    Asked of mlx-vlm's OWN resolution (`get_model_and_args`) — never a table
    of architectures maintained here, which would go stale the moment the
    installed package's model zoo grew past it. `get_model_and_args` is
    exactly what `mlx_load` below calls internally to pick a model class; the
    only thing asking it again here buys is catching its failure BEFORE it is
    wrapped in mlx-vlm's own words, so `load` can say something clearer than
    what those words say on their own — see `load`'s own comment for why that
    matters.
    """
    model_type = config.get("model_type") if isinstance(config, dict) else None
    if not model_type:
        return None
    try:
        from mlx_vlm.utils import get_model_and_args

        get_model_and_args(config)
    except ValueError as e:
        # mlx-vlm's own "no such architecture" shape — see `load`'s docstring.
        return model_type, e
    except Exception:  # noqa: BLE001 - anything else is not THIS question's to answer
        return None
    return None


def _row_major_vision_grid(model, config):
    """Muse Glimmer 1.5 on an mlx-vlm that only knows 1.0's position grid.

    1.5 sets `vision_config.use_ij_pos_encoding`: its vision tower samples
    the position-embedding grid row-major ("ij"). mlx-vlm 0.8.5 hard-codes
    1.0's "xy" order — `PatchEmbedder._position_embeddings` swaps height and
    width — and reads no flag to undo it, so every NON-SQUARE picture gets
    wrong position embeddings with no error (square ones are unaffected).
    The checkpoint's own repo ships a patch for exactly this.

    Undone here by handing that method each grid with height and width
    pre-swapped, so its own swap lands back on row-major. Applied only when
    the checkpoint asks for "ij" AND the installed code still swaps (read off
    its source), so a release that learns the flag — it would set
    `use_ij_pos_encoding` on the embedder — makes this a no-op on its own,
    and a 1.0 checkpoint is never touched."""
    vision = (config or {}).get("vision_config") or {}
    if not vision.get("use_ij_pos_encoding"):
        return
    embedder = getattr(getattr(model, "vision_tower", None), "patch_embedder", None)
    method = getattr(embedder, "_position_embeddings", None)
    if method is None or hasattr(embedder, "use_ij_pos_encoding"):
        return
    try:
        import inspect

        swaps = "int(width), int(height)" in inspect.getsource(type(embedder)._position_embeddings)
    except (OSError, TypeError):
        swaps = False
    if not swaps:
        return

    def row_major(grid, _method=method):
        return _method([(t, w, h) for t, h, w in grid])

    object.__setattr__(embedder, "_position_embeddings", row_major)


def load(model_id, path):
    """`path` is what `download` returned — the snapshot directory."""
    mlx_load = _mlx_load()
    # AFTER the import guard above (an environment where `mlx` itself cannot
    # import must fail with `_mlx_load`'s named-environment error, not a raw
    # `ModuleNotFoundError` out of here) and BEFORE the weights exist, because
    # an array remembers the stream it was made on and this thread is not the
    # one that will generate. See `_pin_stream`.
    _pin_stream()

    # Read once, here, and reused below rather than re-read per request (see
    # the comment where it lands in `_loaded`) — and read BEFORE the load
    # call for a second reason: it is what lets `_unsupported_architecture`
    # ask mlx-vlm's own resolver whether this checkpoint's `model_type` opens
    # at all, before `mlx_load` gets a chance to fail on it in mlx-vlm's own
    # words instead of ours.
    from mlx_vlm.utils import load_config

    config = load_config(path)

    # **AI-11j widened `visual-question-answering` to a real TEXT_GENERATION
    # capability, but the vocabulary tag says nothing about whether mlx-vlm's
    # model ZOO actually opens the architecture behind it** — the canonical
    # repo for that tag, `dandelin/vilt-b32-finetuned-vqa`, ships no
    # `mlx_vlm.models.vilt`, and calling `mlx_load` on it raises
    # `ValueError: Model type vilt not supported. Error: …` straight out of
    # mlx-vlm's `get_model_and_args`. That message is not wrong, but it reads
    # as this app's own confusion by the time `describe_failure` reports it —
    # a bare `ValueError` with no cause chain to walk, phrased as an internal
    # import failure inside a third-party utility rather than a fact about
    # the checkpoint. So this is caught here and re-raised in OUR words,
    # naming the architecture plainly, the same discipline `_mlx_load`
    # follows for an unimportable environment: say what is actually true (an
    # architecture this runner cannot open) rather than let a technically
    # correct but confusingly phrased library message reach the page
    # unexplained. `from e` keeps the original message in the log for
    # whoever reads it.
    unsupported = _unsupported_architecture(config)
    if unsupported is not None:
        model_type, cause = unsupported
        raise RuntimeError(
            f"{model_type!r} is not an architecture mlx-vlm can open — "
            f"{model_id} cannot be loaded by this runner, which is a fact "
            "about this checkpoint rather than about the environment."
        ) from cause

    # `lazy=True` is the measurement this switch is built on: eager loading
    # materialises the vision tower too — +0.67GB on Qwen3.5-4B-OptiQ-4bit,
    # resident at 3.937GB against mlx-lm's 3.270GB — even though a text-only
    # chat never touches it. `lazy=True` defers EVERY array, vision and
    # language both, until something actually reads it.
    model, processor = mlx_load(path, lazy=True)

    # …but "defer everything" is one array too many. Left fully lazy, the
    # LANGUAGE tower's own weights are not forced into memory until the first
    # generation, which breaks two things `mlx-lm` never did: `memory()`
    # below reads `mx.get_active_memory()`, so `/health`'s `resident_bytes`
    # would report a freshly loaded, multi-gigabyte model as ~0 bytes right up
    # until the first reply — and a corrupt checkpoint or an OOM, which used
    # to fail the LOAD, now fails the first GENERATION instead, because
    # `worker_base` marks this model "ready" the moment `load()` returns
    # without having touched a single weight.
    #
    # So the language tower is evaluated NOW — exactly what mlx-lm always did
    # for the one tower it ever loaded, and exactly what mlx-vlm's own
    # `lazy=False` does for BOTH towers (`mlx_vlm.utils.load_model`'s
    # `if not lazy: mx.eval(model.parameters())`) — while the vision tower
    # stays lazy, deferred to the image path's first use (commit 3).
    #
    # Verified by hand: evaluating only `model.language_model` on
    # `mlx-community/Qwen3.5-4B-OptiQ-4bit` (this runner's own catalog entry)
    # lands at 3269.96 MB resident — matching mlx-lm's own 3.270GB almost
    # exactly — against 3936.99 MB for evaluating both towers eagerly. The
    # ~0.67GB gap between the two IS the vision tower, and it stays deferred.
    import mlx.core as mx

    language_model = getattr(model, "language_model", None)
    if language_model is not None:
        mx.eval(language_model.parameters())
    else:
        # Defensive, not the expected path: every architecture mlx-vlm ships
        # builds its `Model` around a `self.language_model` attribute —
        # verified across qwen3, qwen3_5, gemma3, gemma4, llama and others,
        # the whole reason `Model.get_input_embeddings` can call
        # `self.language_model.model.embed_tokens` unconditionally in every
        # one of them. A future architecture that broke that convention must
        # not silently keep the honest-reporting bug this fix exists for; it
        # costs the full eager load instead, same as mlx-lm always did.
        mx.eval(model.parameters())

    _row_major_vision_grid(model, config)

    _loaded["model"] = model
    _loaded["processor"] = processor
    # Stashed so `generate`'s image-path refusal can NAME the model rather
    # than say "this checkpoint" about nothing in particular — the same
    # reason `_unreadable_image` names the path instead of just failing.
    _loaded["model_id"] = model_id
    # The SAME `config` read above (and already spent checking architecture
    # support with it) — stashed here rather than re-read per request:
    # `generate`'s image path needs it for `mlx_vlm.prompt_utils.
    # apply_chat_template` (`num_images` is not enough on its own — the
    # helper also reads the model's own `model_type` off this dict to pick
    # its message format), and a request is not the place to be doing
    # filesystem reads this load already paid for.
    _loaded["config"] = config
    # Any KV prompt cache from a PREVIOUS `load()` in this same process belongs
    # to different weights and a different token vocabulary — reusing it here
    # would feed this model hidden states it never produced. `load()` is only
    # ever called once per production process (a model switch respawns this
    # worker fresh — see `_pin_stream`'s docstring), so this is a no-op there;
    # it exists for the case a test, or a future reload path, calls `load()`
    # twice in one process. See `generate`'s own comment, just above the
    # `stream_generate` call, for what this slot holds and why.
    _loaded.pop("prompt_cache_state", None)


def memory():
    """What MLX itself says it is holding, in bytes.

    RSS alone is wrong here, and this is the backend that proves it: MLX
    memory-maps the weight files and its arrays are lazy, so immediately after a
    load the process has touched almost none of them — RSS reported 379 MB for a
    6.1 GB model. The allocator knows what it reserved whether or not the pages
    have faulted in, so it is the honest figure to offer; `worker_base` takes
    the larger of this and RSS (neither is a superset of the other).

    `get_active_memory` moved out of `mlx.core.metal` into `mlx.core` and the
    old spelling is deprecated, so both are tried — a version skew should cost
    the better number, not raise inside `/health`.
    """
    import mlx.core as mx

    for probe in (getattr(mx, "get_active_memory", None),
                  getattr(getattr(mx, "metal", None), "get_active_memory", None)):
        if probe is None:
            continue
        value = probe()
        if isinstance(value, int) and value > 0:
            return value
    return None


def peak_memory():
    """The HIGH-WATER mark MLX's allocator has reached over this process's
    whole life, in bytes — SPEC AI-8c, D497, `ltx_video.worker.peak_memory`'s
    own probe, verbatim. `memory()` above answers "right now"; `fit` (AI-16)
    needs "at its worst" instead, and `mx.get_peak_memory()` already tracks
    that without this process sampling anything — the same defensive getattr
    pair `memory()` uses, in case a wheel still spells it
    `mx.metal.get_peak_memory`.
    """
    import mlx.core as mx

    for probe in (getattr(mx, "get_peak_memory", None),
                  getattr(getattr(mx, "metal", None), "get_peak_memory", None)):
        if probe is None:
            continue
        value = probe()
        if isinstance(value, int) and value > 0:
            return value
    return None


def release():
    """Hand MLX's allocator pool back to the OS — `mflux_image.release`'s own
    probe, verbatim. `worker_base.serve(release=...)` fires this
    `worker_base._RELEASE_IDLE_S` seconds after this worker's LAST generation
    if nothing new started in the meantime, not per call: a chat exchanged in
    a burst of turns, or a page issuing many short completions in a row, keeps
    the allocator at full speed throughout — only a run of `_RELEASE_IDLE_S`
    seconds with no new `/generate` at all actually clears it.

    Matters for the same stacking reason as `mlx_whisper.worker.release` and
    `mlx_embed.worker.release`: the supervisor keeps one resident worker PER
    CAPABILITY, so a text model sits in its own process next to whatever
    image, speech or embed worker is also loaded, each with its own idle
    pool — this is the runner most likely to be resident continuously through
    a whole session, which is exactly the case an idle-only release exists
    for, as against the per-call design this change's first cut used and
    would have thrashed a fast chat loop.

    `getattr` because a real but older mlx wheel, or this repo's stubbed
    `mlx.core` in tests, may not have `clear_cache` at all — absence is a
    no-op, matching every other MLX runner's guard.

    **Also where the retained prompt-KV-cache (`generate`'s own comment, at
    the `stream_generate` call, explains what it is) gets dropped.** That
    cache is live MLX arrays this process holds a Python reference to — real
    unified-memory bytes `clear_cache()` alone cannot reclaim, because nothing
    has told the allocator they are free. So the reference is dropped FIRST,
    here, in the same idle window that already exists for the weights'
    allocator pool; `clear_cache()` right after is what actually hands the
    now-unreferenced bytes back to the OS. A chat that resumes after the idle
    window pays one full prompt reprocess for its next turn — exactly the
    ordinary cold-start cost, and cheap next to leaking a growing KV cache for
    every resident-but-idle chat this process ever sees.
    """
    _loaded.pop("prompt_cache_state", None)

    import mlx.core as mx

    clear = getattr(mx, "clear_cache", None)
    if clear is not None:
        clear()


# ------------------------------------------------------------------ generation


def _cache_trimmable(entries):
    """True when every KV-cache entry can be rewound with `trim`. Duck-typed
    (no mlx_vlm import); composite caches expose children via `.caches`."""
    for c in entries:
        children = getattr(c, "caches", None)
        if children is not None:
            if not _cache_trimmable(children):
                return False
            continue
        if not callable(getattr(c, "trim", None)):
            return False
        is_trimmable = getattr(c, "is_trimmable", None)
        if callable(is_trimmable) and not is_trimmable():
            return False
    return True


#: The context window the supervisor asked for (`FUSED_AI_N_CTX`, set by
#: `supervisor.load(n_ctx=)`, docs/LOCAL_MODEL_GATEWAY.md §3), read for
#: parity with `llama_text._N_CTX`. mlx-vlm sizes its KV cache DYNAMICALLY —
#: there is no fixed context allocation to hand it at load time — so this is
#: a declared ceiling, not a buffer: `generate` caps `max_tokens` to it and
#: the gateway reports it as `fused.context`. A missing/unreadable value is 0,
#: i.e. no cap.
_N_CTX = 0
try:
    _N_CTX = max(0, int(os.environ.get("FUSED_AI_N_CTX", "") or 0))
except ValueError:
    _N_CTX = 0


def _messages_to_prompt(processor, messages, prompt, enable_thinking=None,
                        tools=None):
    """The model's own chat template, never a hand-rolled one.

    `tools` (a list of OpenAI function schemas, or None) goes to
    `apply_chat_template(tools=…)` — transformers' own keyword, which the
    template reads as `tools` (docs/LOCAL_MODEL_GATEWAY.md §2). Only passed
    when given, so a request without tools is byte-identical to before.

    Every instruct model has its own turn markers, and getting them wrong
    produces output that looks almost right — which is worse than an error.
    `apply_chat_template` is the tokenizer's own answer; a model without one
    falls back to the raw prompt.

    **Deliberately still the tokenizer's/processor's OWN `apply_chat_template`,
    never `mlx_vlm.prompt_utils.apply_chat_template`** — this is the one place
    the mlx-lm -> mlx-vlm switch must NOT reach for the new library's helper.
    Verified by hand: `mlx_vlm.prompt_utils.apply_chat_template` emits
    `<think>\\n\\n</think>\\n\\n` on a reasoning model — a CLOSED, empty think
    block, which is thinking turned OFF — where the tokenizer's own template
    leaves `<think>\\n` open. Calling mlx-vlm's helper here would silently flip
    every reasoning model in the catalog into non-thinking mode: no error, and
    `playground/think.ts` would simply stop finding a think block to render.
    mlx-vlm's own helper is reached for only on the path that actually carries
    an image (`generate`, commit 3), where the image placeholder tokens it
    inserts are the point of using it at all.

    `processor` rather than `tokenizer` in the parameter name only — the
    getattr dance below is unchanged, and it keeps working because a
    transformers `ProcessorMixin` exposes `apply_chat_template` and
    `chat_template` itself (forwarding to the tokenizer it wraps), the same
    shape mlx-lm's plain tokenizer had.

    `enable_thinking` (D886, reversing AI-11d) is tri-state at THIS layer:
    `None` passes no such kwarg at all, and an explicit `True`/`False` passes
    `enable_thinking=<bool>` to the template call. **The caller-facing
    default is no longer decided here.** `generate()` (mirroring
    `llama_text.py`'s `_render_chat` caller) resolves an unset wire-level
    `thinking` to `True` before it ever reaches this function, so in
    practice a real request always arrives with an explicit bool and this
    function's own `None` branch is exercised only by a caller that
    deliberately wants the template's raw, un-overridden default (tests, and
    any future direct caller). This function no longer argues for
    byte-identical-when-unset output — that was this build's original
    design and D886 replaced it: `mlx_text` and `llama_text` must resolve
    "unset" the same way (thinking ON) instead of disagreeing, which is what
    let the same model behave oppositely on its GGUF and MLX builds.

    **Retry hazard.** Not every tokenizer's `apply_chat_template` accepts an
    `enable_thinking` kwarg — a template that never references it can still
    raise `TypeError` if the underlying `apply_chat_template` implementation
    doesn't forward unknown kwargs. (This is transformers' behaviour, not
    Jinja's own: `llama_text.py`'s module docstring explains why `_render_chat`
    there needs no equivalent retry — Jinja's `template.render()` silently
    ignores an unreferenced context variable, but transformers' wrapper can
    reject an unexpected keyword outright.) So a kwarg is only ever added when
    one was actually requested, and if the templated call then raises
    `TypeError`, this retries once without it rather than failing the whole
    generation over a flag the template cannot honour — noisily: since
    `generate()` now defaults to `True`, this retry is the ROUTINE path for
    any tokenizer that rejects the kwarg, and a caller's explicit `thinking`
    would otherwise be silently discarded with nothing to diagnose it by (the
    exact S1-mini degenerate-output failure mode this flag exists to
    prevent) — so it prints a note to stderr naming the dropped flag, the
    same discipline `llama_text._prompt_text` already follows for a failed
    template render.
    """
    if prompt:
        return prompt
    template = getattr(processor, "apply_chat_template", None)
    if template and getattr(processor, "chat_template", None):
        kwargs = {}
        if enable_thinking is not None:
            kwargs["enable_thinking"] = enable_thinking
        if enable_thinking is False:
            # A template that cannot turn reasoning off reads an effort level
            # instead (Muse Glimmer: low/medium/high/xhigh, default xhigh;
            # gpt-oss: low/medium/high) — "off" is its lowest. Templates that
            # never reference it ignore the extra variable.
            kwargs["reasoning_effort"] = "low"
        if tools:
            kwargs["tools"] = tools
        try:
            return template(messages, tokenize=False, add_generation_prompt=True,
                            **kwargs)
        except TypeError:
            if not kwargs:
                raise
            dropped = ", ".join(f"{k}={v!r}" for k, v in kwargs.items()
                                if k != "tools") or "tools"
            print(f"mlx-text: chat template rejected {dropped}"
                  f"{' (and tools)' if 'tools' in kwargs and dropped != 'tools' else ''}"
                  f", retrying without it", file=sys.stderr)
            return template(messages, tokenize=False, add_generation_prompt=True)
    return "\n\n".join(m.get("content", "") for m in messages if isinstance(m, dict))


def _prompt_tokens(processor, text):
    """How long the prompt is, in the model's OWN tokens — or None.

    The number the API reports as `input_tokens` (SPEC AI-3). Counted here
    rather than estimated upstream because this process is the only one holding
    the tokenizer that decides the answer: characters/4 would be a plausible
    number that disagrees with the model.

    Fail-soft by design. This is a METRIC, and a tokenizer that spells `encode`
    differently, or refuses this string, must cost the count and not the
    completion — `None` means "not reported", which every reader already
    handles (a worker that predates this said nothing at all).

    **`processor` may not have `.encode` itself.** mlx-vlm's `load()` returns a
    transformers `ProcessorMixin`, which usually wraps the actual tokenizer at
    `.tokenizer` rather than exposing `encode` directly — so this reaches for
    the wrapped tokenizer only when the processor itself has nothing to offer,
    preferring the processor's own `encode` where one exists.
    """
    encode = getattr(processor, "encode", None)
    if encode is None:
        encode = getattr(getattr(processor, "tokenizer", None), "encode", None)
    if encode is None:
        return None
    try:
        return len(encode(text))
    except Exception:  # noqa: BLE001 - a count may not break a generation
        return None


def _unreadable_image(path):
    """Why `path` cannot be sent to the model, or None.

    Checked BEFORE anything below touches the model: mlx-vlm's own answer to a
    missing file is a tensor-shape error raised deep inside the vision tower,
    which names no path at all — exactly the kind of failure a caller cannot
    act on. This names the path instead, the same discipline `/api/fs/pick-file`
    and every route that reads a caller-supplied path already follows.
    """
    if not os.path.isfile(path):
        return f"image not found: {path}"
    if not os.access(path, os.R_OK):
        return f"image not readable: {path}"
    return None


def _text_writer(write, prompt):
    """`worker_base.TextWriter` where the base has it; the plain `write` for
    a base that predates it (a test's stub module)."""
    writer = getattr(worker_base, "TextWriter", None)
    return writer(write, prompt) if writer is not None else write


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


def _finish_reason(count, max_tokens):
    reader = getattr(worker_base, "finish_reason", None)
    if reader is not None:
        return reader(count=count, max_tokens=max_tokens)
    return "length" if max_tokens is not None and count >= max_tokens else "stop"


def generate(body, write):
    """Stream one completion as NDJSON: {chunk} lines, then {done}."""
    _pin_stream()
    from mlx_vlm import stream_generate
    from mlx_vlm.sample_utils import make_sampler

    model = _loaded.get("model")
    processor = _loaded.get("processor")
    if model is None or processor is None:
        write({"type": "done", "ok": False, "error": "no model is loaded"})
        return

    # D886: the wire's `thinking` (here `enable_thinking`, server/ai.py's
    # camelCase/snake_case seam) defaults to `True` when the caller leaves it
    # unset — resolved ONCE, here, mirroring where `llama_text.py`'s
    # `generate()` resolves the identical default for `_render_chat`/
    # `_prompt_text`, so the two runners read the same way side by side
    # instead of disagreeing on what "unset" means (that disagreement was
    # this build's original bug: a model whose template itself defaults
    # thinking OFF behaved oppositely on its GGUF and MLX builds for the
    # same unset request).
    enable_thinking = body.get("enable_thinking")
    if enable_thinking is None:
        enable_thinking = True
    # `tools`/`stop`/`max_tokens` through the shared validator (docs/
    # LOCAL_MODEL_GATEWAY.md §3); the handler already refused a malformed
    # body with a 400. `tools` reaches the TEXT template path only — mlx-vlm's
    # own image-aware `apply_chat_template` below takes no such keyword.
    options = _generation_options(body)

    messages = body.get("messages") if isinstance(body.get("messages"), list) else []
    # A list of absolute paths (`server/ai.py`'s `_images_problem` validates the
    # shape before this ever runs) — a LIST rather than the single `image` the
    # `/api/ai/image` route takes, because a VLM's chat template is told
    # `num_images` and asking about two pictures at once is the ordinary case
    # for this capability (unlike an edit, which has exactly one base image).
    #
    # **Images ride the CURRENT turn only.** `history` (server/ai.py) stays
    # text-only by design — this worker never re-attaches an image to a prior
    # turn — so a follow-up question about a picture already sent will not
    # re-see it. That is a deliberate v1 boundary: multi-turn image memory would
    # mean re-sending the placeholder tokens (and the pixels) on every turn of
    # a growing history, which is a real design question this build does not
    # answer, not an oversight in this one.
    #
    # `isinstance(raw_images, list)`, not a bare `or []`: the server validates
    # this shape today (`_images_problem`), but this worker's OWN contract
    # should not depend on that — a caller that sent a single string instead
    # of a list would otherwise have this comprehension iterate its
    # CHARACTERS, and report a mystifying "image not found: /" for whichever
    # character `_unreadable_image` reached first.
    raw_images = body.get("images")
    images = ([p for p in raw_images if isinstance(p, str) and p]
             if isinstance(raw_images, list) else [])
    if images:
        # `config` is the dict `load()` stashed at load time — needed both
        # for the MODEL-axis check right below and later to build the
        # image-aware prompt via `apply_chat_template`. Checked for real
        # content up front, not lazily: an empty dict would otherwise reach
        # either use as a confusing failure with no path, no model, nothing
        # a caller could act on. `load()` always stashes a real config for
        # anything that got far enough to generate, so this is defensive
        # rather than an expected failure.
        config = _loaded.get("config")
        if not config:
            write({"type": "done", "ok": False,
                   "error": "no model configuration was found to build an "
                            "image-aware prompt from"})
            return

        # **The MODEL axis, checked BEFORE a single path is even looked
        # at.** `server/ai.py`'s `_images_problem`/`_accepts_image` already
        # try to stop this at the door, but that gate reads a CACHED
        # `config.json` — a prediction that can disagree with what is
        # actually resident: the model on disk could have been swapped
        # after the server last read it, an older server may carry no such
        # gate at all, and nothing stops a caller reaching this worker
        # directly. This process is the one place that KNOWS what it
        # loaded, so it asks its OWN copy of the config again here.
        #
        # **Answered from CONFIG EVIDENCE, never from a `getattr` on the
        # loaded model object.** A first cut of this check read
        # `model.vision_tower`, which is wrong: that attribute's name is NOT
        # standardised across mlx-vlm's model zoo — verified against every
        # `class Model(...)` in the installed 0.6.15 package — `vision_tower`
        # is only the most common spelling. At least 18 real architectures
        # name the SAME thing `vision_model` (idefics2, idefics3,
        # internvl_chat, llama4, deepseekocr, molmo_point, and others),
        # `vision` (deepseek_vl_v2, moondream2, moondream3, rt_detr_v2), or
        # `visual` (paddleocr_vl). A getattr keyed on one name refuses every
        # architecture spelled another way — genuine vision-language models,
        # rejected as "no vision tower" — which is the exact opposite of the
        # intended behaviour, and invisible to a test that only fakes the
        # common attribute name.
        #
        # So this asks the same question `hub_cache.has_vision_tower` and
        # `_architecture_task` already ask of a checkpoint's OWN config: a
        # `vision_config` block and/or an `image_token_id` is the
        # architecture-NAME-INDEPENDENT evidence that this checkpoint has a
        # tower — one definition of "has a tower" for the whole codebase,
        # not a second one invented here from whichever attribute this file
        # happens to recognise.
        #
        # **The rule is refuse-on-POSITIVE-evidence, not refuse-on-absence:**
        # only a config with NEITHER key is text-only. An architecture this
        # file has never heard of, but whose config declares a tower, must
        # be let through to mlx-vlm — the config already answered the
        # question, and mlx-vlm is the authority on whether IT can build
        # that tower, not this worker guessing from an attribute name it
        # happens to know. Silently answering about a picture the model
        # cannot even see is still the worst failure this app has — this
        # check exists for the genuinely text-only case, not to second-guess
        # every architecture mlx-vlm ships.
        if "vision_config" not in config and "image_token_id" not in config:
            write({"type": "done", "ok": False,
                   "error": f"{_loaded.get('model_id') or 'this model'} has no "
                            "vision tower to read an image with"})
            return

        for path in images:
            problem = _unreadable_image(path)
            if problem:
                write({"type": "done", "ok": False, "error": problem})
                return
        # The ONE place mlx-vlm's own `apply_chat_template` is correct rather
        # than a hazard (see `_messages_to_prompt`'s docstring): the image
        # placeholder tokens it inserts into the prompt are what the model
        # needs to know a picture is coming, and the tokenizer's own template
        # has no notion of that at all. `model_type` out of `config` is how
        # the helper picks this checkpoint's own message format
        # (`prompt_utils.MODEL_CONFIG`).
        #
        # **`enable_thinking` defaults `True`** — mlx-vlm's helper (verified
        # against the installed 0.6.15 source) defaults this to `False` on
        # any template that accepts the kwarg, which closes the think block
        # the same way `_messages_to_prompt`'s docstring says the OTHER
        # helper must never be reached for: a reasoning model (Qwen3.5 and
        # friends) would silently drop visible thinking the moment an image
        # is attached, with no error and nothing for `playground/think.ts`
        # to render. `enable_thinking` here is the same resolved value
        # (defaulted above, D886) the text path below uses — an explicit
        # caller flag is honoured identically on both paths.
        from mlx_vlm.prompt_utils import apply_chat_template

        text = apply_chat_template(
            processor, config, messages, num_images=len(images),
            enable_thinking=enable_thinking)
    else:
        text = _messages_to_prompt(processor, messages, body.get("prompt") or "",
                                   enable_thinking=enable_thinking,
                                   tools=options["tools"])
    # The think split happens HERE, once, where the rendered prompt is known
    # (`worker_base.TextWriter`, docs/LOCAL_MODEL_GATEWAY.md §3): every row
    # below goes through it, the stop-string hold-back's included.
    write = _text_writer(write, text)
    max_tokens = options["max_tokens"] or 1024
    if _N_CTX:
        max_tokens = min(max_tokens, _N_CTX)
    stop_strings = options["stop"]
    sampler = make_sampler(
        temp=float(body.get("temperature", 0.7)),
        top_p=float(body.get("top_p", 0.95)),
    )

    # Counted BEFORE the first token, so a cancelled generation reports it too:
    # the prompt was read whether or not the answer was wanted by the end.
    #
    # **`None` on the image path, deliberately, rather than a wrong number.**
    # `_prompt_tokens` counts the TEMPLATED TEXT — the string `apply_chat_
    # template` returned, with one placeholder TOKEN standing in for a
    # picture — but that placeholder later expands, deep inside the vision
    # tower, into anywhere from dozens to thousands of real vision tokens the
    # text encoder never sees as characters. Counting the templated string
    # would report a number smaller than what the model actually read by
    # roughly the whole cost of every attached image, under a label
    # (`input_tokens`, SPEC AI-3) that promises the model's own count. This is
    # a METRIC (fail-soft is the rule, per `_prompt_tokens`'s own docstring),
    # and an under-report presented as a count is a worse metric than an
    # honest `None` — so the image path reports nothing rather than reports
    # wrong.
    prompt_tokens = None if images else _prompt_tokens(processor, text)

    # **Prompt-cache reuse: the whole reason this exists.** Without it, every
    # turn of a chat hands `stream_generate` the FULL templated conversation —
    # `text`, built above from the WHOLE `messages` history — and it reprocesses
    # every earlier turn's tokens from scratch before producing a single new
    # one. On a long conversation that reprocessing, not the new turn's actual
    # content, is what time-to-first-token is mostly paying for.
    #
    # mlx-vlm 0.6.15 (the floor of this folder's `mlx-vlm>=0.6.15,<0.7` pin —
    # verified present at both that floor and the 0.6.17 ceiling-adjacent tag)
    # ships exactly the mechanism this needs, built INTO `stream_generate`
    # itself, not bolted on here:
    # https://raw.githubusercontent.com/Blaizzy/mlx-vlm/v0.6.15/mlx_vlm/generate/dispatch.py
    # https://raw.githubusercontent.com/Blaizzy/mlx-vlm/v0.6.15/mlx_vlm/generate/common.py
    # A `PromptCacheState` (`mlx_vlm.PromptCacheState`, re-exported at the
    # package root per `mlx_vlm/__init__.py`) is a tiny object holding the
    # FULL TOKEN-ID LIST of the last processed prompt plus its live KV cache.
    # Handed to `stream_generate` as `prompt_cache_state=`, `dispatch.py`'s own
    # `find_prefix_length` walks the new turn's tokens against the stored ones
    # and returns how many agree from position 0 — the EXACT prefix identity
    # this needs, never a message count or a hash of a summary: any edit,
    # regeneration, branch, or system-prompt change changes a token somewhere
    # in that walk and the match stops exactly there, at worst returning 0.
    # `stream_generate` then trims its retained KV cache back to that many
    # tokens and prefills ONLY the new suffix — the old prefix's KV states are
    # reused rather than recomputed. **The safe path is the automatic
    # fallback, not a mode this file has to remember to choose** (one
    # exception, handled below: a cache with an untrimmable entry, as on
    # hybrid models, is not caught by mlx-vlm's guard and is reset here): a
    # zero-length (or otherwise unusable — a wrapped rotating-window cache,
    # e.g.) match falls straight through to `dispatch.py`'s own "ensure we have a
    # prompt_cache" branch, which builds a fresh one and cold-prefills the
    # whole prompt. Getting the match wrong in the OTHER direction — reusing a
    # prefix that is not actually a match — is the failure this cannot have
    # (text conditioned on the wrong conversation, silently), and it cannot
    # happen here because the comparison is a literal token-by-token walk, not
    # an approximation.
    #
    # **One `PromptCacheState`, kept across turns in `_loaded` for exactly as
    # long as this process keeps its model** — same lifetime as `model` and
    # `processor`, dropped in `release()` (this process's only mechanism for
    # giving retained memory back between chat bursts) and cleared again at
    # the top of `load()` in case a process ever loads a second model. Created
    # lazily, the first time a text-only turn asks for it, rather than in
    # `load()`: a model that only ever answers image turns should not pay for
    # a `PromptCacheState` it will never populate.
    #
    # **TEXT-ONLY TURNS ONLY — never on the branch that built `text` with an
    # attached image, above.** `dispatch.py` DOES carry its own image-turn
    # guard for this (`_apc_suffix_is_text_only`, sourced from
    # `mlx_vlm.apc.media_safe_prefix_min`: it refuses to reuse a cache whose
    # trimmed suffix would cut through a media-placeholder token), but reading
    # that guard's own source (`mlx_vlm/apc.py`) shows it only recognises
    # placeholder ids named `image_token_id`/`image_token_index`/
    # `video_token_id`/`video_token_index` in the checkpoint's config — and
    # this file's own vision-tower gate, just above, already had to learn the
    # hard way (its docstring: at least 18 real architectures) that mlx-vlm's
    # naming is NOT standardised across its model zoo. A checkpoint that
    # passes this file's OWN gate on `vision_config` alone, with none of those
    # four id keys, would make `dispatch.py`'s guard a silent no-op — the
    # exact "reusing a cache across turns with different attached images"
    # correctness bug that must not happen, on an architecture this file
    # cannot enumerate in advance. Excluding the whole image branch is
    # the same discipline `prompt_tokens = None if images` already applies a
    # few lines up: refuse to guess about the image path rather than trust a
    # check whose coverage this file cannot fully verify, and report/behave
    # honestly (a full reprocess) instead. This costs nothing on an ordinary
    # text turn threaded between image turns, either — the stored state is
    # simply left untouched by an image turn (never handed to
    # `stream_generate` there, so `dispatch.py` never calls `.update()` on
    # it), and the NEXT text-only turn still finds its own last text-only
    # prefix waiting, since conversation history is text-only to begin with
    # (this worker never re-attaches an image to a prior turn — see the
    # `images` comment above).
    cache_kwargs = {}
    if not images:
        from mlx_vlm import PromptCacheState

        cache_state = _loaded.get("prompt_cache_state")
        # mlx-vlm's `_cache_fully_retained` guard treats every non-rotating
        # cache as safe to trim, but a hybrid model (Qwen3.5: recurrent layers
        # holding an `ArraysCache`) has entries with no `trim` at all — two
        # prompts sharing only the chat-template prefix then crash in
        # `dispatch.py` with "'ArraysCache' object has no attribute 'trim'".
        # Recurrent state cannot be rewound to an earlier token, so the only
        # correct behaviour is a cold prefill: hand over a fresh state.
        if (cache_state is not None and cache_state.cache is not None
                and not _cache_trimmable(cache_state.cache)):
            cache_state = None
        if cache_state is None:
            cache_state = PromptCacheState()
            _loaded["prompt_cache_state"] = cache_state
        cache_kwargs["prompt_cache_state"] = cache_state

    # One frame BEFORE the first token, naming the phase that is otherwise
    # silent: `stream_generate` below does not yield at all until prefill has
    # finished, which for a long context is itself seconds of real work with
    # nothing to show for it. How much work varies — a text turn that reuses
    # the prompt cache above prefills only the new suffix, while an image turn
    # or a diverged prefix pays a forward pass over the whole prompt — which
    # is the other reason to announce the phase rather than leave the caller
    # guessing from silence.
    # `input_tokens` rides along so the caller can say how much it is
    # chewing on; `None` on the image path (see the comment above) is
    # forwarded as-is rather than guessed at. A type no existing NDJSON
    # reader recognises (`server/ai.py`'s `_local_relay`, `fused_ai.py`'s
    # `_parse_ndjson` loop, `benchmark.py`'s own `event.get("type")` switch)
    # so every one of them falls through it harmlessly — this is additive to
    # the wire format, not a new branch every reader has to grow.
    write({"type": "prefill", "input_tokens": prompt_tokens})

    count = 0
    started = time.time()
    # `stop` strings are matched HERE, on the decoded text, because
    # `stream_generate` has no stop-string argument of its own: `held` is
    # the tail not yet written because it could be the start of a stop
    # string, flushed once it provably is not (or at the end).
    held = ""
    hit_stop = False
    reported = None
    for response in stream_generate(model, processor, text, image=images or None,
                                    max_tokens=max_tokens, sampler=sampler,
                                    **cache_kwargs):
        if worker_base.CANCEL.is_set():
            write({"type": "done", "ok": True, "cancelled": True, "tokens": count,
                   "input_tokens": prompt_tokens, "finish_reason": "cancel"})
            return
        count += 1
        reported = getattr(response, "finish_reason", None) or reported
        if not stop_strings:
            write({"type": "chunk", "text": response.text})
            continue
        held += response.text
        cut = min((held.find(s) for s in stop_strings if s in held), default=-1)
        if cut >= 0:
            if held[:cut]:
                write({"type": "chunk", "text": held[:cut]})
            held = ""
            hit_stop = True
            break
        keep = _stop_prefix_len(held, stop_strings)
        if len(held) > keep:
            write({"type": "chunk", "text": held[:len(held) - keep]})
            held = held[len(held) - keep:]
    if held:
        write({"type": "chunk", "text": held})
    if hit_stop:
        finish = "stop"
    elif reported in ("stop", "length"):
        finish = reported
    else:
        finish = _finish_reason(count, max_tokens)
    write({
        "type": "done", "ok": True, "tokens": count,
        "input_tokens": prompt_tokens,
        "seconds": round(time.time() - started, 2),
        "finish_reason": finish,
    })


def _stop_prefix_len(text, stop_strings):
    """How many trailing characters of `text` could still turn into one of
    `stop_strings` once more text arrives — the part to hold back."""
    longest = 0
    for stop in stop_strings:
        for n in range(min(len(stop) - 1, len(text)), 0, -1):
            if text.endswith(stop[:n]):
                longest = max(longest, n)
                break
    return longest


if __name__ == "__main__":
    worker_base.serve(download=download, load=load, generate=generate,
                      streaming=True, memory=memory, peak_memory=peak_memory,
                      release=release)
