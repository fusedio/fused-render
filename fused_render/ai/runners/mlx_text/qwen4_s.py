"""Running a trellis-coded Qwen4 checkpoint (`qwen4-s-trellis-v1`) on MLX.

The format and its numpy reference live in `runners/trellis.py`; this module
is the MLX side: three layer types, and a loader that builds mlx-vlm's own
`qwen4_exp` model and swaps those layers in. Everything else (attention, the
gated-delta layers, hyper-connections, routing, caches, sampling) is
mlx-vlm's, unchanged. D1588 has the design and what was and was not verified.

The principles are the ones that make the format small on a GPU, carried over
to Apple silicon, which has no int8 dot-product hardware:

* **Backbone linears and the head are decoded once, at load, to 8-bit levels.**
  Decoding a trellis is ALU work and reading bytes is not, so the matrices
  every token runs through (4% of the weights) are stored as plain
  `level + 54` bytes (8 bits a weight). They run as MLX's own 8-bit affine
  `quantized_matmul` with scale `c * rowscale`, plus a two-sum parity term
  (`trellis.py`, "Two derived facts"). The integer part is exact. Nothing about
  the 8-bit path is approximate except the float32 accumulation.
* **Routed experts stay compressed and are decoded per call**, only the ones
  the router picked, each once per call however many tokens chose it (the
  call's experts are deduplicated, and tokens index into the decoded stack
  through `gather_qmm`). Experts are 96% of the weights at ~2.6 bits each. Their
  tapes are memory-mapped, so the OS page cache holds the hot ones and
  a 16 GB machine does not have to keep all 10 GB resident.
* **The n-gram table is read from disk** (4-bit rows, `trellis.NGramInt4Table`):
  each token touches 128 rows out of 160M.
* `silu(gate) * up` is rounded to bf16 before the 512-wide rotation into the
  down projection, as the checkpoint was calibrated with.

Decoding experts has three backends, chosen per process:
`metal` (a `mx.fast.metal_kernel`, the default on a GPU, self-checked against
`ops` on its first call and dropped if they differ), `ops` (MLX array ops,
any device) and `numpy` (the CPU default, threaded over experts, which beats
MLX's CPU gathers by ~3x). `FUSED_TRELLIS_DECODE` overrides the choice.
"""

import os
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

import numpy as np

# `runners/` holds `trellis.py`. The worker inserts it first, but this module is
# also imported directly by tests, so it makes sure itself.
_RUNNERS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _RUNNERS not in sys.path:
    sys.path.insert(0, _RUNNERS)

import mlx.core as mx  # noqa: E402
import mlx.nn as nn  # noqa: E402

import trellis  # noqa: E402

GROUP_SIZE = 128
_HALF_DIFF = float((trellis.D0 - trellis.D1) / 2)
_MEAN_D = float((trellis.D0 + trellis.D1) / 2)
_C = float(trellis.C)

# ---------------------------------------------------------------- decoding

_PAIR = None
_OFFSETS = {}
_LOCK = threading.Lock()


def _pair_levels():
    global _PAIR
    if _PAIR is None:
        _PAIR = mx.array(trellis.PAIR_LEVELS)
    return _PAIR


def _offsets(cols, bits):
    key = (cols, bits)
    if key not in _OFFSETS:
        start, shift = trellis.state_offsets(cols, bits)
        _OFFSETS[key] = (mx.array(start), mx.array(shift))
    return _OFFSETS[key]


def decode_ops(tapes, cols, bits):
    """`[rows, tape_bytes]` uint8 (mx) -> `[rows, cols]` uint8 levels, with
    MLX array ops: the vectorized numpy decoder, op for op."""
    rows = tapes.shape[0]
    start, shift = _offsets(cols, bits)
    padded = mx.pad(tapes, [(0, 0), (0, 2)]).astype(mx.uint32)
    window = ((mx.take(padded, start, axis=1) << 16)
              | (mx.take(padded, start + 1, axis=1) << 8)
              | mx.take(padded, start + 2, axis=1))
    states = (window >> shift) & 0xFFFF
    return mx.view(mx.take(_pair_levels(), states), mx.uint8).reshape(rows, cols)


#: One thread per state: three bytes, the mix, two levels, one uint16 store.
#: The level map is arithmetic, not a table, so the kernel reads nothing but
#: the tape. Untested on hardware when written (D1588), hence the self-check in
#: `_Decoder` before it is trusted.
_METAL_SOURCE = """
    uint gid = thread_position_in_grid.x;
    uint total = ROWS * HALF;
    if (gid >= total) return;
    uint row = gid / HALF;
    uint t = gid - row * HALF;
    uint bit = t * BITS;
    uint byte_index = bit >> 3;
    uint base = row * NB;
    uint b0 = tapes[base + byte_index];
    uint b1 = byte_index + 1 < NB ? uint(tapes[base + byte_index + 1]) : 0u;
    uint b2 = byte_index + 2 < NB ? uint(tapes[base + byte_index + 2]) : 0u;
    uint state = (((b0 << 16) | (b1 << 8) | b2) >> (8 - (bit & 7))) & 0xFFFFu;
    uint x = state * 0xCFCCB83Fu + 0x584B4AA3u;
    x ^= x >> 16;
    x *= 0x85EBCA6Bu;
    x ^= x >> 16;
    uint lo = x & 0xFFu, hi = (x >> 8) & 0xFFu;
    uint l0 = 8u * ((lo & 3u) + ((lo >> 2) & 3u) + ((lo >> 4) & 3u) + ((lo >> 6) & 3u))
              + ((3u * (lo & 15u)) & 15u);
    uint l1 = 8u * ((hi & 3u) + ((hi >> 2) & 3u) + ((hi >> 4) & 3u) + ((hi >> 6) & 3u))
              + ((3u * (hi & 15u)) & 15u);
    out[gid] = uint16_t(l0 | (l1 << 8));
"""
_METAL_KERNEL = None


def decode_metal(tapes, cols, bits):
    """The same decode as `decode_ops`, as one Metal kernel."""
    global _METAL_KERNEL
    if _METAL_KERNEL is None:
        _METAL_KERNEL = mx.fast.metal_kernel(
            name="trellis_decode_levels", input_names=["tapes"], output_names=["out"],
            source=_METAL_SOURCE)
    rows, nb = tapes.shape
    half = cols // 2
    (pairs,) = _METAL_KERNEL(
        inputs=[tapes.reshape(-1)],
        template=[("ROWS", rows), ("HALF", half), ("NB", nb), ("BITS", bits)],
        grid=(rows * half, 1, 1), threadgroup=(256, 1, 1),
        output_shapes=[(rows * half,)], output_dtypes=[mx.uint16])
    return mx.view(pairs, mx.uint8).reshape(rows, cols)


def _default_backend():
    chosen = os.environ.get("FUSED_TRELLIS_DECODE", "").strip().lower()
    if chosen in ("metal", "ops", "numpy"):
        return chosen
    if mx.default_device() == mx.gpu and mx.metal.is_available():
        return "metal"
    return "numpy"


class _Decoder:
    """Turns (matrix, expert) pairs into stacked `[n, rows, cols]` levels."""

    def __init__(self, backend=None, threads=None):
        self.backend = backend or _default_backend()
        self._checked = self.backend != "metal"
        self._pool = ThreadPoolExecutor(max_workers=threads or min(8, os.cpu_count() or 4))

    def _check_metal(self, tapes, cols, bits):
        """The kernel's first output, compared to `decode_ops` on the same tape.
        A mismatch logs and falls back for the rest of the process rather than
        generating text from wrongly decoded weights."""
        try:
            ok = mx.array_equal(decode_metal(tapes, cols, bits), decode_ops(tapes, cols, bits)).item()
        except Exception as e:  # noqa: BLE001 - any compile/launch failure means "fall back"
            print(f"trellis: metal decode unavailable ({e}); using MLX ops", file=sys.stderr)
            ok = False
        if not ok:
            print("trellis: metal decode disagreed with the reference; using MLX ops",
                  file=sys.stderr)
            self.backend = "ops"
        self._checked = True

    def experts(self, matrix, experts):
        """`matrix`'s slices `experts` decoded, `[len(experts), rows, cols]` uint8."""
        if self.backend == "numpy":
            parts = list(self._pool.map(matrix.levels, experts))
            return mx.array(np.stack(parts))
        out = []
        for e in experts:
            tapes = mx.array(np.asarray(matrix.tapes(e)))
            if not self._checked:
                self._check_metal(tapes, matrix.cols, matrix.bits[e])
            if self.backend == "metal":
                out.append(decode_metal(tapes, matrix.cols, matrix.bits[e]))
            else:
                out.append(decode_ops(tapes, matrix.cols, matrix.bits[e]))
        return mx.stack(out)


_DECODER = None


def decoder():
    global _DECODER
    with _LOCK:
        if _DECODER is None:
            _DECODER = _Decoder()
        return _DECODER


# ---------------------------------------------------------------- layers


def rotate(x, signs):
    """`R x` over the last axis, in float32."""
    n = signs.shape[0]
    return mx.hadamard_transform(x.astype(mx.float32) * signs, scale=float(n) ** -0.5)


def _parity_term(xr):
    """`sum_even(x) - sum_odd(x)` per token, kept as `[..., 1]`."""
    pairs = xr.reshape(*xr.shape[:-1], -1, 2)
    return (pairs[..., 0] - pairs[..., 1]).sum(axis=-1, keepdims=True)


def _affine(rowscale, cols):
    """8-bit affine scales and biases for rows of `level + 54` bytes:
    `scale * L + bias = rowscale * (c L + (d0 + d1)/2)`. The remaining
    `±(d0 - d1)/2` per column parity is `_parity_term`'s job."""
    groups = cols // GROUP_SIZE
    rowscale = rowscale.astype(mx.float32)[..., None]
    scales = mx.broadcast_to(rowscale * _C, (*rowscale.shape[:-1], groups))
    biases = mx.broadcast_to(rowscale * _MEAN_D, (*rowscale.shape[:-1], groups))
    return mx.contiguous(scales), mx.contiguous(biases)


def _as_words(levels):
    """`[..., cols]` uint8 levels as the `[..., cols / 4]` uint32 an 8-bit MLX
    quantized matrix stores (little-endian, the order MLX unpacks in)."""
    return mx.view(levels, mx.uint32)


class TrellisLinear(nn.Module):
    """`y = W x` for one stored matrix, decoded at load to 8-bit levels."""

    def __init__(self, levels, rowscale, signs):
        super().__init__()
        levels = mx.array(levels) if isinstance(levels, np.ndarray) else levels
        rows, cols = levels.shape
        self.weight = _as_words(levels)
        self.scales, self.biases = _affine(mx.array(rowscale), cols)
        self.parity = mx.array(rowscale, dtype=mx.float32) * _HALF_DIFF
        self.signs = mx.array(signs, dtype=mx.float32)
        self.freeze()

    @property
    def shape(self):
        return self.parity.shape[0], self.signs.shape[0]

    def __call__(self, x):
        xr = rotate(x, self.signs)
        y = mx.quantized_matmul(xr, self.weight, self.scales, self.biases, transpose=True,
                                group_size=GROUP_SIZE, bits=8)
        return (y + _parity_term(xr) * self.parity).astype(x.dtype)


class TrellisSwitchGLU(nn.Module):
    """A layer's 256 routed experts, kept as trellis tapes and decoded per call.

    Drop-in for mlx-vlm's `SwitchGLU` through its call signature only:
    `(x [..., D], indices [..., k]) -> [..., k, D]`. It has no `gate_proj` /
    `up_proj` / `down_proj` attributes on purpose. mlx-vlm's batch-invariant
    forward re-implements `SwitchGLU` when those exist and calls the module
    when they do not (`_switch_glu`)."""

    def __init__(self, gate_up, down, signs_in, signs_mid, cache=None):
        super().__init__()
        self._gate_up, self._down = gate_up, down
        self._inter = gate_up.rows // 2
        self.signs_in = mx.array(signs_in, dtype=mx.float32)
        self.signs_mid = mx.array(signs_mid, dtype=mx.float32)
        self.gate_up_scale = mx.array(gate_up.scales)
        self.down_scale = mx.array(down.scales)
        self._cache = cache
        self.freeze()

    def _levels(self, matrix, experts):
        if self._cache is None:
            return decoder().experts(matrix, experts)
        return self._cache.experts(matrix, experts)

    def _project(self, x, matrix, rowscale, experts, local):
        """`x [N, k?, 1, cols]` through the experts' rows: one `gather_qmm`
        over the call's decoded experts, plus the parity term."""
        levels = self._levels(matrix, experts)
        scales, biases = _affine(rowscale, matrix.cols)
        y = mx.gather_qmm(x, _as_words(levels), scales, biases, rhs_indices=local,
                          transpose=True, group_size=GROUP_SIZE, bits=8,
                          sorted_indices=False)
        parity = mx.take(rowscale * _HALF_DIFF, local, axis=0)  # [N, k, rows]
        return y + _parity_term(x) * mx.expand_dims(parity, -2)

    def __call__(self, x, indices):
        lead, k = x.shape[:-1], indices.shape[-1]
        flat = indices.reshape(-1, k)
        host = np.array(flat.astype(mx.int32))
        experts, inverse = np.unique(host, return_inverse=True)
        local = mx.array(inverse.reshape(host.shape).astype(np.uint32))
        chosen = mx.array(experts.astype(np.int32))

        xr = rotate(x.reshape(-1, 1, 1, x.shape[-1]), self.signs_in)
        gate_up = self._project(xr, self._gate_up, self.gate_up_scale[chosen],
                                experts.tolist(), local)
        gate, up = gate_up[..., :self._inter], gate_up[..., self._inter:]
        hidden = (nn.silu(gate) * up).astype(mx.bfloat16)
        hidden = rotate(hidden, self.signs_mid)
        y = self._project(hidden, self._down, self.down_scale[chosen],
                          experts.tolist(), local)
        return y.squeeze(-2).reshape(*lead, k, -1).astype(x.dtype)


class ExpertCache:
    """Decoded expert levels kept across calls, least recently used out first.

    Off by default: a decoded expert is 3x its tapes (8 bits a weight against
    ~2.6), so on a 16 GB machine the page cache holding tapes is the better
    use of the memory. It pays where the same experts repeat over many calls
    and memory is spare. Size it with `FUSED_TRELLIS_EXPERT_CACHE_MB`."""

    def __init__(self, budget_bytes):
        from collections import OrderedDict

        self.budget = budget_bytes
        self.used = 0
        self._entries = OrderedDict()

    def experts(self, matrix, experts):
        missing = [e for e in experts if (matrix.name, e) not in self._entries]
        if missing:
            decoded = decoder().experts(matrix, missing)
            for i, e in enumerate(missing):
                self._entries[(matrix.name, e)] = decoded[i]
                self.used += decoded[i].nbytes
        out = []
        for e in experts:
            self._entries.move_to_end((matrix.name, e))
            out.append(self._entries[(matrix.name, e)])
        # The call's own experts are the newest entries, so evicting from the
        # old end never drops one this call is about to use.
        while self.used > self.budget and len(self._entries) > len(experts):
            _, evicted = self._entries.popitem(last=False)
            self.used -= evicted.nbytes
        return mx.stack(out)


class NGramInt4Embedding(nn.Module):
    """mlx-vlm's `ngram_embedding` (ids `[...]` -> rows `[..., width]`), read
    from the int4 shards on disk instead of a 160M-row table in memory."""

    def __init__(self, table, dtype=mx.bfloat16):
        super().__init__()
        self._table = table
        self._dtype = dtype

    def __call__(self, indices):
        rows = self._table.lookup(np.array(indices.astype(mx.int64)))
        return mx.array(rows).astype(self._dtype)


# ---------------------------------------------------------------- loading


def _module_path(name):
    """A trellis matrix name -> (attribute path under `Model`, kind)."""
    if name == "lm_head.weight":
        return "language_model.lm_head", "linear"
    prefix = "model.language_model."
    if not name.startswith(prefix):
        raise ValueError(f"unexpected trellis matrix {name!r}")
    rest = "language_model.model." + name[len(prefix):]
    if rest.endswith(".mlp.experts.gate_up_proj") or rest.endswith(".mlp.experts.down_proj"):
        return rest.rsplit(".experts.", 1)[0] + ".switch_mlp", "experts"
    if rest.endswith(".weight"):
        return rest[:-len(".weight")], "linear"
    raise ValueError(f"unexpected trellis matrix {name!r}")


def _resolve(root, path):
    parent = root
    parts = path.split(".")
    for part in parts[:-1]:
        parent = parent[int(part)] if part.isdigit() else getattr(parent, part)
    return parent, parts[-1]


def _set(root, path, module):
    parent, last = _resolve(root, path)
    if last.isdigit():
        parent[int(last)] = module
    else:
        setattr(parent, last, module)


def install(model, directory, log=None):
    """Swap every trellis-coded layer of an mlx-vlm `qwen4_exp` `Model` for
    its trellis module. Returns the parameter paths those modules supply, so
    the caller can check nothing else is missing."""
    log = log or (lambda *_: None)
    package = trellis.Package(directory)
    for n in {s[2] for s in package.shapes.values()}:
        package.rotation_signs(n)  # checks every rotation's order up front
    budget = int(os.environ.get("FUSED_TRELLIS_EXPERT_CACHE_MB", "0") or 0) << 20
    cache = ExpertCache(budget) if budget else None
    supplied = set()

    linears = [n for n in package.shapes if _module_path(n)[1] == "linear"]
    for i, name in enumerate(sorted(linears)):
        path, _ = _module_path(name)
        matrix = package.matrix(name)
        _set(model, path, TrellisLinear(matrix.levels(0), matrix.scales[0],
                                        package.rotation_signs(matrix.cols)))
        supplied.add(path + ".weight")
        if i % 40 == 0:
            log(f"trellis: decoded {i + 1}/{len(linears)} backbone matrices")

    for name in sorted(n for n in package.shapes if n.endswith(".experts.gate_up_proj")):
        path, _ = _module_path(name)
        gate_up = package.matrix(name)
        down = package.matrix(name.replace("gate_up_proj", "down_proj"))
        _set(model, path, TrellisSwitchGLU(
            gate_up, down, package.rotation_signs(gate_up.cols),
            package.rotation_signs(down.cols), cache=cache))
        supplied.update(path + f".{p}.weight" for p in ("gate_proj", "up_proj", "down_proj"))

    table_dir = os.path.join(directory, "ngram-int4")
    if os.path.isdir(table_dir):
        layers = model.language_model.model.layers
        for index, layer in enumerate(layers):
            if "ple" not in layer:
                continue
            embedding = layer.ple.ple_embedding
            total = sum(getattr(embedding.ngram_embedding, "shard_sizes", ())) or None
            embedding.ngram_embedding = NGramInt4Embedding(
                trellis.NGramInt4Table(table_dir, total))
            supplied.add(f"language_model.model.layers.{index}.ple.ple_embedding."
                         "ngram_embedding.shards.*")
    return supplied


def load(path, log=None):
    """`(model, processor)` for a trellis checkpoint directory, the pair
    `mlx_vlm.load` would return for an ordinary one. The language tower is
    left lazy, as `mlx_vlm.load(lazy=True)` leaves it. The vision tower is
    built but has no weights (the checkpoint ships none), and the worker
    refuses images for it."""
    import json
    import re
    from pathlib import Path

    from mlx.utils import tree_flatten
    from mlx_vlm.utils import (get_model_and_args, load_image_processor, load_processor,
                               sanitize_weights, update_module_configs)

    path = Path(path)
    with open(path / "config.json") as f:
        config = json.load(f)
    config.pop("quantization_config", None)
    (config.get("text_config") or {}).pop("quantization_config", None)
    config.setdefault("vision_config", {})
    config.setdefault("audio_config", {})

    model_class, _ = get_model_and_args(config=config)
    model_config = model_class.ModelConfig.from_dict(config)
    model_config = update_module_configs(model_config, model_class, config,
                                         ["text", "vision", "perceiver", "projector", "audio"])
    model = model_class.Model(model_config)

    with open(path / "model.safetensors.index.json") as f:
        files = sorted(set(json.load(f)["weight_map"].values()))
    weights = {}
    for file in files:
        weights.update(mx.load(str(path / file)))
    weights = sanitize_weights(model, weights)
    if hasattr(model_class, "LanguageModel"):
        weights = sanitize_weights(model_class.LanguageModel, weights, model_config.text_config)

    # Named BEFORE the swap: what mlx-vlm's model expects to be loaded. Every
    # one must come from the dense file or be a layer the trellis replaced.
    # strict=False below is only because the trellis layers bring their own
    # weights; a name the checkpoint should have carried and did not still
    # fails the load rather than leave a randomly initialised layer behind.
    expected = {"language_model." + k
                for k, _ in tree_flatten(model.language_model.parameters())}
    supplied = install(model, str(path), log=log)
    pattern = re.compile("|".join(re.escape(s).replace(r"\*", ".*") for s in supplied))
    missing = sorted(k for k in expected - set(weights) if not pattern.fullmatch(k))
    if missing:
        raise ValueError(f"{len(missing)} language weights are in neither the dense nor the "
                         f"trellis files, e.g. {missing[:5]}")
    model.load_weights(list(weights.items()), strict=False)

    model.eval()
    processor = load_processor(path, True, eos_token_ids=getattr(model.config, "eos_token_id", None))
    image_processor = load_image_processor(path)
    if image_processor is not None:
        processor.image_processor = image_processor
    return model, processor
