"""Running a JANGHT checkpoint (OsaurusAI's Qwen4-35B-A3B-JANGHT*) on MLX.

The format and its numpy reference live in `runners/jang.py`. This module is
the MLX side: a routed-expert layer, the on-disk n-gram table, and a loader.
The loader builds mlx-vlm's own `qwen4_exp` model, quantizes its backbone as
the checkpoint says, and swaps those two layers in. Everything else
(attention, the gated-delta layers, hyper-connections, routing, caches,
sampling) is mlx-vlm's, unchanged. D1589 has the design and what was and was
not verified.

This is how the checkpoint stays small, and how it runs here:

* **The backbone is ordinary MLX affine** (8/6/4/2-bit per module). MLX's
  own `QuantizedLinear` / `QuantizedEmbedding` run it, as for any MLX
  checkpoint.
* **Routed experts stay compressed and are decoded per call**, only the ones
  the router picked, each once per call however many tokens chose it. Experts
  are most of the weights, at 1 to 3 bits each. Their bytes are memory-mapped,
  so the OS page cache keeps the hot ones resident and a 16 GB machine does
  not have to hold them all.
* **Each expert is applied in its own rotated basis.** The input is rotated
  once per call (Hadamard-128 with the layer's signs for a trellis
  projection, Hadamard-32 for a codebook one), so the decoded rows are used
  as stored and never rotated back.
* **The 160M-row n-gram table is read from disk** (`jang.NGramAffineTable`):
  each token touches 16 rows.

Decoding a trellis projection has three backends, chosen per process:
`metal` (a `mx.fast.metal_kernel`, the default on a GPU, self-checked against
`ops` on its first call and dropped if they differ), `ops` (MLX array ops,
any device) and `numpy` (the CPU default, threaded over experts).
`FUSED_JANG_DECODE` overrides the choice. Codebook projections always decode
with array ops (numpy on the CPU): a table lookup, nothing to fuse.
"""

import os
import sys
import threading
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor

import numpy as np

# `runners/` holds `jang.py`. The worker inserts it first, but this module is
# also imported directly by tests, so it makes sure itself.
_RUNNERS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _RUNNERS not in sys.path:
    sys.path.insert(0, _RUNNERS)

import mlx.core as mx  # noqa: E402
import mlx.nn as nn  # noqa: E402

import jang  # noqa: E402

_LOCK = threading.Lock()

# ---------------------------------------------------------------- decoding


def _fields_ops(words, offsets, width):
    """`jang.read_fields` in MLX ops: `[..., W]` uint32 -> `[..., len(offsets)]`.
    uint32 only: the high word is shifted in by `32 - shift`, and not at all
    where the shift is 0 (a 32-bit shift is undefined)."""
    offsets = np.asarray(offsets, dtype=np.int64)
    index = offsets >> 5
    need = int(index.max()) + 2
    if words.shape[-1] < need:
        words = mx.pad(words, [(0, 0)] * (words.ndim - 1) + [(0, need - words.shape[-1])])
    lo = mx.take(words, mx.array(index.astype(np.int32)), axis=-1)
    hi = mx.take(words, mx.array((index + 1).astype(np.int32)), axis=-1)
    shift = (offsets & 31).astype(np.uint32)
    up = mx.where(mx.array(shift == 0), mx.array(0, dtype=mx.uint32),
                  hi << mx.array((32 - shift) % 32))
    return ((lo >> mx.array(shift)) | up) & ((1 << width) - 1)


def decode_trellis_ops(packed, scale, proj):
    """`[n, rows, W]` uint32, `[n, rows]` float32 -> `[n, rows, cols]` float32."""
    states = _fields_ops(packed, jang.step_offsets(proj.step_bits, proj.cols // 2), jang.STATE_BITS)
    values = mx.take(mx.array(proj.values), states.astype(mx.int32), axis=0)
    return values.reshape(*packed.shape[:-1], proj.cols) * scale[..., None]


def decode_codebook_ops(packed, scale, proj):
    codes = _fields_ops(packed, np.arange(proj.cols, dtype=np.int64) * proj.bits, proj.bits)
    return mx.take(mx.array(proj.levels), codes.astype(mx.int32)) * scale[..., None]


#: One thread per trellis state: one 12-bit window, the format's hash, two
#: float16 halves normalised and scaled. Untested on hardware when written
#: (D1589), hence the self-check in `_Decoder` before it is trusted.
_METAL_SOURCE = """
    uint gid = thread_position_in_grid.x;
    if (gid >= ROWS * HALF) return;
    uint row = gid / HALF;
    uint t = gid - row * HALF;
    uint off = offsets[t];
    uint wi = off >> 5, sh = off & 31u;
    uint lo = words[row * W + wi];
    uint hi = words[row * W + wi + 1];
    uint s = ((lo >> sh) | (sh ? (hi << (32u - sh)) : 0u)) & 0xFFFu;
    uint p = ((s * MULT) & 0x8FFF8FFFu) | 0x30003000u;
    half2 v = as_type<half2>(p);
    float sc = scale[row];
    out[2 * gid] = (float(v.x) - stats[0]) * stats[1] * sc;
    out[2 * gid + 1] = (float(v.y) - stats[2]) * stats[3] * sc;
"""
_METAL_KERNEL = None
_STATS = {}


def _stats(multiplier):
    """`[mu0, 1/sd0, mu1, 1/sd1]` for a code, from the same float32 table the
    numpy reference normalises with."""
    if multiplier not in _STATS:
        s = np.arange(1 << jang.STATE_BITS, dtype=np.uint64)
        h = (s * np.uint64(multiplier)) & np.uint64(0xFFFFFFFF)
        p = (h & np.uint64(0x8FFF8FFF)) | np.uint64(0x30003000)
        lo = (p & np.uint64(0xFFFF)).astype(np.uint16).view(np.float16).astype(np.float32)
        hi = (p >> np.uint64(16)).astype(np.uint16).view(np.float16).astype(np.float32)
        raw = np.stack([lo, hi], 1)
        mu = raw.mean(0).astype(np.float32)
        isd = (1.0 / raw.std(0)).astype(np.float32)
        _STATS[multiplier] = mx.array(np.array([mu[0], isd[0], mu[1], isd[1]], dtype=np.float32))
    return _STATS[multiplier]


def decode_trellis_metal(packed, scale, proj):
    """The same decode as `decode_trellis_ops`, as one Metal kernel."""
    global _METAL_KERNEL
    if _METAL_KERNEL is None:
        _METAL_KERNEL = mx.fast.metal_kernel(
            name="jang_trellis_decode", input_names=["words", "offsets", "scale", "stats"],
            output_names=["out"], source=_METAL_SOURCE)
    lead = packed.shape[:-1]
    rows = int(np.prod(lead))
    words = packed.shape[-1]
    half = proj.cols // 2
    offsets = mx.array(jang.step_offsets(proj.step_bits, half).astype(np.uint32))
    (out,) = _METAL_KERNEL(
        inputs=[packed.reshape(-1), offsets, scale.reshape(-1).astype(mx.float32),
                _stats(proj.multiplier)],
        template=[("ROWS", rows), ("HALF", half), ("W", words), ("MULT", proj.multiplier)],
        grid=(rows * half, 1, 1), threadgroup=(256, 1, 1),
        output_shapes=[(rows * proj.cols,)], output_dtypes=[mx.float32])
    return out.reshape(*lead, proj.cols)


def _default_backend():
    chosen = os.environ.get("FUSED_JANG_DECODE", "").strip().lower()
    if chosen in ("metal", "ops", "numpy"):
        return chosen
    if mx.default_device() == mx.gpu and mx.metal.is_available():
        return "metal"
    return "numpy"


class _Decoder:
    """Turns (projection, experts) into stacked `[n, rows, cols]` weights in
    the projection's rotated basis, row scales on, in `dtype`."""

    def __init__(self, backend=None, threads=None):
        self.backend = backend or _default_backend()
        self._checked = self.backend != "metal"
        self._pool = ThreadPoolExecutor(max_workers=threads or min(8, os.cpu_count() or 4))

    def _check_metal(self, packed, scale, proj):
        """The kernel's first output, compared to `decode_trellis_ops` on the
        same rows. A mismatch logs and falls back for the rest of the process
        rather than generating text from wrongly decoded weights."""
        try:
            a = decode_trellis_metal(packed, scale, proj)
            b = decode_trellis_ops(packed, scale, proj)
            ok = mx.allclose(a, b, rtol=1e-6, atol=1e-7).item()
        except Exception as e:  # noqa: BLE001 - any compile/launch failure means "fall back"
            print(f"jang: metal decode unavailable ({e}); using MLX ops", file=sys.stderr)
            ok = False
        if not ok:
            print("jang: metal decode disagreed with the reference; using MLX ops",
                  file=sys.stderr)
            self.backend = "ops"
        self._checked = True

    def experts(self, proj, experts, dtype):
        experts = list(experts)
        if self.backend == "numpy":
            parts = list(self._pool.map(lambda e: proj.weights([e])[0], experts))
            return mx.array(np.stack(parts)).astype(dtype)
        packed = mx.array(np.asarray(proj.packed[experts]))
        scale = mx.array(proj.scale[experts])
        if proj.kind == "jangtq2":
            return decode_codebook_ops(packed, scale, proj).astype(dtype)
        if not self._checked:
            self._check_metal(packed, scale, proj)
        if self.backend == "metal":
            return decode_trellis_metal(packed, scale, proj).astype(dtype)
        return decode_trellis_ops(packed, scale, proj).astype(dtype)


_DECODER = None


def decoder():
    global _DECODER
    with _LOCK:
        if _DECODER is None:
            _DECODER = _Decoder()
        return _DECODER


class ExpertCache:
    """Decoded experts kept across calls, least recently used out first.

    Off by default: a decoded expert is 8 to 16x its packed bytes, so on a
    16 GB machine the page cache holding packed experts is the better use of
    the memory. It pays where the same experts repeat over many calls and
    memory is spare. Size it with `FUSED_JANG_EXPERT_CACHE_MB`."""

    def __init__(self, budget_bytes):
        self.budget = budget_bytes
        self.used = 0
        self._entries = OrderedDict()

    def experts(self, proj, experts, dtype):
        missing = [e for e in experts if (proj.name, e) not in self._entries]
        if missing:
            decoded = decoder().experts(proj, missing, dtype)
            for i, e in enumerate(missing):
                self._entries[(proj.name, e)] = decoded[i]
                self.used += decoded[i].nbytes
        out = []
        for e in experts:
            self._entries.move_to_end((proj.name, e))
            out.append(self._entries[(proj.name, e)])
        # The call's own experts are the newest entries, so evicting from the
        # old end never drops one this call is about to use.
        while self.used > self.budget and len(self._entries) > len(experts):
            _, evicted = self._entries.popitem(last=False)
            self.used -= evicted.nbytes
        return mx.stack(out)


# ---------------------------------------------------------------- layers


def rotate_blocks(x, block, signs=None):
    """`H_block(x * signs) / sqrt(block)` over `block`-wide pieces of the last
    axis, in float32."""
    x = x.astype(mx.float32)
    if signs is not None:
        x = x * signs
    shape = x.shape
    y = mx.hadamard_transform(x.reshape(*shape[:-1], shape[-1] // block, block),
                              scale=float(block) ** -0.5)
    return y.reshape(shape)


def _compute_dtype():
    """float16 on a GPU (the reference kernels read activations as half),
    float32 on the CPU, where MLX has no fast half matmul."""
    return mx.float16 if mx.default_device() == mx.gpu else mx.float32


class JangSwitchGLU(nn.Module):
    """A layer's routed experts, kept packed and decoded per call.

    Drop-in for mlx-vlm's `SwitchGLU` through its call signature only:
    `(x [..., D], indices [..., k]) -> [..., k, D]`. It has no `gate_proj` /
    `up_proj` / `down_proj` attributes on purpose. mlx-vlm's batch-invariant
    forward re-implements `SwitchGLU` when those exist and calls the module
    when they do not."""

    def __init__(self, gate, up, down, cache=None):
        super().__init__()
        if gate.kind != up.kind:
            raise ValueError(f"{gate.name} and {up.name} are coded differently")
        self._gate, self._up, self._down = gate, up, down
        self._cache = cache
        if gate.kind == "jangt":
            if not np.array_equal(gate.su, up.su):
                raise ValueError(f"{gate.name}: gate and up carry different signs")
            # Outlier columns of gate/up are layer-wide; the reference reads
            # them off expert 0, and so does this, after checking they are.
            if gate.n_out or up.n_out:
                cols = gate.ocol[0]
                if not ((gate.ocol == cols).all() and (up.ocol == cols).all()):
                    raise ValueError(f"{gate.name}: outlier columns differ across experts")
                keep = np.nonzero(cols >= 0)[0]
                self._in_cols = cols[keep]
            else:
                keep = self._in_cols = np.zeros((0,), dtype=np.int32)
            mask = np.ones(gate.cols, dtype=np.float32)
            mask[self._in_cols] = 0.0
            self._in_signs = mx.array(gate.su * mask)
            if len(self._in_cols):
                self._in_take = mx.array(self._in_cols.astype(np.int32))
                self._gate_out = mx.array(gate.wout[:, :, keep].astype(np.float32))
                self._up_out = mx.array(up.wout[:, :, keep].astype(np.float32))
        if down.kind == "jangt":
            # Per expert: column scales, the signs, and 0 at its outlier columns.
            cs = down.cs if down.cs is not None else np.ones((down.experts, down.cols), np.float32)
            self._down_signs = mx.array(cs * down.su[None, :] * down.column_mask())
            if down.n_out:
                self._down_cols = mx.array(np.maximum(down.ocol, 0).astype(np.int32))
                self._down_live = mx.array((down.ocol >= 0).astype(np.float32))
                self._down_out = mx.array(down.wout.astype(np.float32))
        self.freeze()

    def _weights(self, proj, experts, dtype):
        if self._cache is None:
            return decoder().experts(proj, experts, dtype)
        return self._cache.experts(proj, experts, dtype)

    def _rotate_in(self, x):
        if self._gate.kind == "jangt":
            return rotate_blocks(x, jang.TRELLIS_BLOCK, self._in_signs)
        return rotate_blocks(x, jang.CODEBOOK_BLOCK)

    @staticmethod
    def _apply(x, weights, local):
        """`x [B, k?, 1, cols]` through each slot's decoded expert ->
        `[B, k, 1, rows]`."""
        return mx.gather_mm(x, mx.swapaxes(weights, -1, -2), rhs_indices=local,
                            sorted_indices=False)

    def __call__(self, x, indices):
        lead, k, width = x.shape[:-1], indices.shape[-1], x.shape[-1]
        flat = indices.reshape(-1, k)
        host = np.array(flat.astype(mx.int32))
        experts, inverse = np.unique(host, return_inverse=True)
        local = mx.array(inverse.reshape(host.shape).astype(np.uint32))
        chosen = mx.array(experts.astype(np.int32))
        experts = experts.tolist()
        dtype = _compute_dtype()

        xf = x.reshape(-1, width).astype(mx.float32)
        xr = self._rotate_in(xf).astype(dtype).reshape(-1, 1, 1, width)
        g = self._apply(xr, self._weights(self._gate, experts, dtype), local).astype(mx.float32)
        u = self._apply(xr, self._weights(self._up, experts, dtype), local).astype(mx.float32)
        if self._gate.kind == "jangt" and len(self._in_cols):
            xo = mx.take(xf, self._in_take, axis=-1)[:, None, :, None]  # raw inputs [B, 1, n, 1]
            slots = mx.take(chosen, local)  # [B, k] expert ids
            g = g + (mx.take(self._gate_out, slots, axis=0) @ xo)[..., 0][:, :, None, :]
            u = u + (mx.take(self._up_out, slots, axis=0) @ xo)[..., 0][:, :, None, :]
        h = nn.silu(g) * u  # [B, k, 1, inter]

        if self._down.kind == "jangt":
            slots = mx.take(chosen, local)
            hr = rotate_blocks(h, jang.TRELLIS_BLOCK,
                               mx.take(self._down_signs, slots, axis=0)[:, :, None, :])
        else:
            hr = rotate_blocks(h, jang.CODEBOOK_BLOCK)
        y = self._apply(hr.astype(dtype), self._weights(self._down, experts, dtype),
                        local).astype(mx.float32)
        if self._down.kind == "jangt" and self._down.n_out:
            slots = mx.take(chosen, local)
            cols = mx.take(self._down_cols, slots, axis=0)  # [B, k, n]
            ho = mx.take_along_axis(h[:, :, 0, :], cols, axis=-1) * mx.take(self._down_live, slots, axis=0)
            y = y + (mx.take(self._down_out, slots, axis=0) @ ho[..., None])[..., 0][:, :, None, :]
        return y.squeeze(-2).reshape(*lead, k, -1).astype(x.dtype)


# ---------------------------------------------------------------- loading

_PLE_BUFFERS = ("layer_multipliers", "ngram_heads_offsets", "ngram_heads_vocab_sizes")


def _model_path(name):
    """A checkpoint tensor name -> the mlx-vlm `Model` parameter path, or None
    for one this loader does not load as a plain parameter."""
    if name.startswith("lm_head."):
        return "language_model." + name
    if name.startswith("visual."):
        return "vision_tower." + name[len("visual."):]
    if not name.startswith("language_model."):
        return None  # routed experts (model.layers.*), mtp.*
    rest = name[len("language_model."):]
    if ".ple.ngram_embedding." in rest:
        return None  # the n-gram table, read from disk
    if rest.endswith(".ple.conv1d_weight"):
        rest = rest[:-len("conv1d_weight")] + "conv1d.weight"
    for buf in _PLE_BUFFERS:
        if rest.endswith(".ple." + buf):
            rest = rest[:-len(buf)] + "ple_embedding." + buf
    return "language_model.model." + rest


def _checkpoint_module(path):
    """An mlx-vlm module path -> its checkpoint name (no suffix)."""
    if path == "language_model.lm_head":
        return "lm_head"
    if path.startswith("vision_tower."):
        return "visual." + path[len("vision_tower."):]
    prefix = "language_model.model."
    return "language_model." + path[len(prefix):] if path.startswith(prefix) else None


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


def install(model, bundle, log=None):
    """Swap every layer's routed experts and the n-gram table of an mlx-vlm
    `qwen4_exp` `Model` for this module's. Returns the parameter paths those
    modules supply, so the caller can check nothing else is missing."""
    from qwen4_s import NGramInt4Embedding  # the same lookup contract

    log = log or (lambda *_: None)
    budget = int(os.environ.get("FUSED_JANG_EXPERT_CACHE_MB", "0") or 0) << 20
    cache = ExpertCache(budget) if budget else None
    supplied = set()
    kinds = set()
    layers = model.language_model.model.layers
    for index, layer in enumerate(layers):
        projections = [bundle.projection(index, p) for p in ("gate_proj", "up_proj", "down_proj")]
        kinds.update(f"{p.kind} {getattr(p, 'kbits', None) or getattr(p, 'bits', None):g}"
                     for p in projections)
        layer.mlp.switch_mlp = JangSwitchGLU(*projections, cache=cache)
        supplied.update(f"language_model.model.layers.{index}.mlp.switch_mlp.{p}.*"
                        for p in ("gate_proj", "up_proj", "down_proj"))
        if "ple" in layer:
            embedding = layer.ple.ple_embedding
            sizes = getattr(embedding.ngram_embedding, "shard_sizes", ())
            prefix = f"language_model.layers.{index}.ple.ngram_embedding"
            table = jang.NGramAffineTable(bundle.files, prefix, len(sizes),
                                          total_rows=sum(sizes) or None)
            embedding.ngram_embedding = NGramInt4Embedding(table)
            supplied.add(f"language_model.model.layers.{index}.ple.ple_embedding."
                         "ngram_embedding.shards.*")
    log(f"jang: {len(layers)} expert layers ({', '.join(sorted(kinds))}), "
        "n-gram table on disk")
    return supplied


def quantize_backbone(model, bundle):
    """`nn.quantize` exactly the modules the checkpoint stores affine, at its
    bits and group size; everything else stays float."""
    def predicate(path, module):
        if not hasattr(module, "to_quantized"):
            return False
        name = _checkpoint_module(path)
        found = bundle.affine(name) if name else None
        if found is None:
            return False
        bits, group = found
        return {"group_size": group, "bits": bits, "mode": "affine"}

    nn.quantize(model, class_predicate=predicate)


def shift_norms(model, weights):
    """Qwen4's RMSNorms add 1 at runtime in mlx-vlm and the checkpoint stores
    that 1 already (`runtime_plus1_applied`): take it back off, for those
    norms only. The gated-delta norm has no +1 on either side."""
    from mlx_vlm.models.qwen4_exp.language import Qwen4ExpRMSNorm

    shifted = 0
    for path, module in model.named_modules():
        if isinstance(module, Qwen4ExpRMSNorm):
            key = path + ".weight"
            if key in weights:
                weights[key] = weights[key].astype(mx.float32) - 1.0
                shifted += 1
    return shifted


def load(path, log=None):
    """`(model, processor)` for a JANGHT checkpoint directory, the pair
    `mlx_vlm.load` would return for an ordinary one. The language tower is
    left lazy, as `mlx_vlm.load(lazy=True)` leaves it, and so is the vision
    tower when the bundle ships one (JANGHT's is bf16 plus 8-bit affine
    linears). `model.jang_has_vision` says whether it did."""
    import json
    import re
    from pathlib import Path

    from mlx.utils import tree_flatten
    from mlx_vlm.utils import (get_model_and_args, load_image_processor, load_processor,
                               update_module_configs)

    log = log or (lambda *_: None)
    path = Path(path)
    bundle = jang.Bundle(str(path))
    with open(path / "config.json") as f:
        config = json.load(f)
    for section in (config, config.get("text_config") or {}):
        for key in ("quantization", "quantization_config"):
            section.pop(key, None)
    config.setdefault("vision_config", {})
    config.setdefault("audio_config", {})

    model_class, _ = get_model_and_args(config=config)
    model_config = model_class.ModelConfig.from_dict(config)
    model_config = update_module_configs(model_config, model_class, config,
                                         ["text", "vision", "perceiver", "projector", "audio"])
    model = model_class.Model(model_config)
    quantize_backbone(model, bundle)

    weights = {}
    for file in sorted(set(bundle.weight_map.values())):
        for name, value in mx.load(str(path / file)).items():
            target = _model_path(name)
            if target is not None:
                weights[target] = value
    conv = [k for k in weights if k.endswith(".ple.conv1d.weight")]
    for key in conv:  # [C, K] -> mlx Conv1d's [C, K, 1]
        if weights[key].ndim == 2:
            weights[key] = weights[key][..., None]
    patch = weights.get("vision_tower.patch_embed.proj.weight")
    channels = model.config.vision_config.in_channels
    if patch is not None and patch.ndim == 5 and patch.shape[1] == channels \
            and patch.shape[-1] != channels:  # torch's channels-first Conv3d, as mlx-vlm turns it
        weights["vision_tower.patch_embed.proj.weight"] = patch.transpose(0, 2, 3, 4, 1)
    shift_norms(model, weights)

    # Named BEFORE the swap: what mlx-vlm's model expects to be loaded. Every
    # one must come from the checkpoint or be a layer the swap replaced.
    # strict=False below is only because the swapped layers bring their own
    # weights; a name the checkpoint should have carried and did not still
    # fails the load rather than leave a randomly initialised layer behind.
    expected = {"language_model." + k
                for k, _ in tree_flatten(model.language_model.parameters())}
    vision = {"vision_tower." + k for k, _ in tree_flatten(model.vision_tower.parameters())}
    if any(k.startswith("vision_tower.") for k in weights):
        expected |= vision  # a bundle with a tower must bring all of it
    has_vision = bool(vision) and vision <= set(weights)
    supplied = install(model, bundle, log=log)
    pattern = re.compile("|".join(re.escape(s).replace(r"\*", ".*") for s in supplied))
    missing = sorted(k for k in expected - set(weights) if not pattern.fullmatch(k))
    if missing:
        raise ValueError(f"{len(missing)} language weights are not in the checkpoint, "
                         f"e.g. {missing[:5]}")
    unused = sorted(k for k in weights if k not in expected)
    if unused:
        raise ValueError(f"{len(unused)} checkpoint tensors have no place in the model, "
                         f"e.g. {unused[:5]}")
    model.load_weights(list(weights.items()), strict=False)

    model.eval()
    model.jang_has_vision = has_vision
    log(f"jang: vision tower {'loaded' if has_vision else 'absent'}")
    processor = load_processor(path, True, eos_token_ids=getattr(model.config, "eos_token_id", None))
    image_processor = load_image_processor(path)
    if image_processor is not None:
        processor.image_processor = image_processor
    return model, processor
