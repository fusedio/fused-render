"""Reading JANGHT checkpoints (OsaurusAI's Qwen4-35B-A3B-JANGHT*) without a GPU.

stdlib + numpy only, like `trellis.py`, so the format is tested in
fused-render's own interpreter and in CI. The MLX layers that run a model
built from it live in `mlx_text/qwen4_jang.py`. D1589 records why and what
was verified.

Where the format comes from
---------------------------

JANGHT is the format of the `jang` and `vmlx` packages (Apache-2.0, Jinho
Jang; github.com/jjang-ai/jangq and github.com/jjang-ai/vmlx), which Osaurus
runs. This file is our own reader, written from those packages' reference
code (`vmlx_engine/jangt/v2l.py`, `moe_kernels.py`, `jangh/format.py`) and
checked against the shipped checkpoint. The constants marked below are the
format's, not ours.

A JANGHT checkpoint is an ordinary MLX checkpoint plus two expert codings
----------------------------------------------------------------------

Every tensor outside the routed experts is a plain MLX tensor: affine
quantized (``weight`` U32 + ``scales`` / ``biases`` F16, 2..8 bits, groups of
32 or 64) or float. The per-module ``config.json["quantization"]`` entries
say which. Norms are stored *with* the ``+1`` that Qwen4's zero-centred RMSNorm
adds at runtime (``jang_config.norm_convention == "runtime_plus1_applied"``).

The routed experts of layer ``N`` live under
``model.layers.N.mlp.switch_mlp.{gate,up,down}_proj`` in one of two modes,
named by the module's quantization entry. gate and up always share a mode.

**`jangt`, a 12-bit trellis** (``{"mode": "jangt", "kbits": K}``,
``K`` in 1, 1.5, 2, 2.5, 3):

* ``jt_packed`` U32 ``[E, N, W]``: each output row is an LSB-first bit stream.
  Row state ``t`` (``t < cols/2``) is the 12-bit window starting at bit
  ``offset[t]``. ``offset[0] = 0`` and step ``t`` adds ``step_bits[t % 2]``
  (``(2K, 2K)`` for whole ``K``, ``(6, 4)`` at 2.5, ``(4, 2)`` at 1.5).
  ``W = (offset[-1] + 12 + 31) // 32 + 1``, so the last window has a spare
  word to read into.
* State ``s`` emits columns ``2t`` and ``2t+1``. ``p = ((s * MULT_K) mod 2^32
  & 0x8FFF8FFF) | 0x30003000``. Its low and high halves, read as float16, are
  the raw values. Each is normalised by the mean and standard deviation of its
  half over all 4096 states: ``v = (raw - mu) / sd``.
* ``jt_scale`` F32 ``[E, N]``: one scale per row. The decoded row is
  ``scale * v`` in a rotated basis.
* The rotation is a normalised Sylvester Hadamard over 128-wide blocks of
  the input, after a sign flip: ``x_rot = H128(x * su * mask) / sqrt(128)``.
  ``jt_su`` F32 ``[cols]`` holds the ±1 signs, one vector per layer. gate and
  up carry the same one.
* *Outlier columns* bypass the trellis. ``jt_ocol`` I32 ``[E, n]`` lists them
  (-1 is padding) and ``jt_wout`` F16 ``[E, N, n]`` holds their weights. They
  contribute ``wout @ x[ocol]`` with the raw input, and ``mask`` zeroes them in
  the rotated part. gate/up columns are layer-wide.
* down only: ``jt_cs`` F32 ``[E, cols]`` is a per-expert column scale. It
  multiplies the input before the rotation, as ``su`` does.
* ``config.json["jangt"]`` must be ``version 1``, ``code "v2_halfbits"``,
  ``state_bits 12``, ``rotation "hadamard128-signs"``. It also carries the
  per-``K`` multipliers and step widths, which win over the table below.

**`jangtq2`, a codebook** (``{"mode": "jangtq2", "bits": b, "rotation":
"hadamard32"}``):

* ``tq2_packed`` U32 ``[E, N, cols*b/32]``: ``b``-bit codes in MLX's own
  affine bit layout (value ``j`` at bits ``j*b`` of the row stream,
  LSB-first).
* ``tq2_scales`` F16 ``[E, N]``. The weight is ``scale * levels_b[code]`` in a
  basis rotated by a normalised Hadamard over 32-wide blocks, with no signs:
  ``x_rot = H32(x) / sqrt(32)``. The levels are
  ``config.json["jangtq"]["codebooks"][b]["levels"]``.

**The n-gram table** (``language_model.layers.1.ple.ngram_embedding.shards.i``):
128 shards of 4-bit affine rows (``weight`` U32 ``[rows, 16]`` packs 128 codes,
``scales`` / ``biases`` F16 ``[rows, 4]``, groups of 32). A value is
``scale * code + bias``. Shards split the rows as mlx-vlm's
``ShardedEmbedding`` does. They are 12 GB together, so they are read from
disk per lookup.
"""

import json
import os

import numpy as np

try:  # the server and tests reach this as a package, a runner by sys.path
    from fused_render.ai.runners import formats, trellis
except ImportError:  # a runner's venv: `runners/` is on sys.path
    import formats
    import trellis

FORMAT = formats.JANG_FORMAT

STATE_BITS = 12
HASH_MASK = 0x8FFF  # the format's (vmlx_engine.jangt.v2core.MASK)
HASH_OR = 0x3000  # the format's (v2core.ORB)
TRELLIS_BLOCK = 128
CODEBOOK_BLOCK = 32

#: Per-K hash multipliers and step widths, as `vmlx_engine.jangt.v2l` ships
#: them. A checkpoint's own `jangt.code_multipliers` / `step_bits` win.
MULTIPLIERS = {1.0: 590428815, 1.5: 2124823417, 2.0: 636231159, 2.5: 636231159, 3.0: 668265263}
STEP_BITS = {1.0: (2, 2), 1.5: (4, 2), 2.0: (4, 4), 2.5: (6, 4), 3.0: (6, 6)}


def kbits_key(kbits):
    """1 / 1.0 / "1" -> 1.0: one spelling for a trellis bit rate."""
    return float(kbits)


# ---------------------------------------------------------------- bit streams


def read_fields(words, offsets, width):
    """Fields of ``width`` bits (<= 32) starting at bit ``offsets`` of an
    LSB-first stream of uint32 words, over the last axis.
    ``words [..., W]`` -> ``uint32 [..., len(offsets)]``."""
    words = np.asarray(words, dtype=np.uint32)
    offsets = np.asarray(offsets, dtype=np.int64)
    index = offsets >> 5
    need = int(index.max()) + 2 if offsets.size else 0
    if words.shape[-1] < need:
        pad = np.zeros(words.shape[:-1] + (need - words.shape[-1],), dtype=np.uint32)
        words = np.concatenate([words, pad], axis=-1)
    lo = words[..., index].astype(np.uint64)
    hi = words[..., index + 1].astype(np.uint64)
    shift = (offsets & 31).astype(np.uint64)
    mask = np.uint64((1 << width) - 1)
    return (((lo | (hi << np.uint64(32))) >> shift) & mask).astype(np.uint32)


def read_field_reference(words, offset, width):
    """One field, bit by bit: what `read_fields` is tested against."""
    value = 0
    for b in range(width):
        bit = offset + b
        word = int(words[bit // 32]) if bit // 32 < len(words) else 0
        value |= ((word >> (bit % 32)) & 1) << b
    return value


# ---------------------------------------------------------------- jangt (trellis)


def code_values(multiplier, state_bits=STATE_BITS):
    """``float32 [2**state_bits, 2]``: the two normalised values each state
    emits (columns ``2t``, ``2t+1``). Computed as the format's reference does:
    float32 means and float32 ``1/std`` over all states."""
    s = np.arange(1 << state_bits, dtype=np.uint64)
    h = (s * np.uint64(multiplier)) & np.uint64(0xFFFFFFFF)
    p = (h & np.uint64(HASH_MASK | (HASH_MASK << 16))) | np.uint64(HASH_OR | (HASH_OR << 16))
    lo = (p & np.uint64(0xFFFF)).astype(np.uint16).view(np.float16).astype(np.float32)
    hi = (p >> np.uint64(16)).astype(np.uint16).view(np.float16).astype(np.float32)
    raw = np.stack([lo, hi], 1)
    mu = raw.mean(0).astype(np.float32)
    inv_sd = (1.0 / raw.std(0)).astype(np.float32)
    return ((raw - mu) * inv_sd).astype(np.float32)


def step_offsets(step_bits, steps):
    """Bit offset of each of a row's ``steps`` states."""
    p0, p1 = step_bits
    widths = np.array([0] + [p1 if t & 1 else p0 for t in range(1, steps)], dtype=np.int64)
    return np.cumsum(widths)


def words_per_row(cols, step_bits, state_bits=STATE_BITS):
    bits = int(step_offsets(step_bits, cols // 2)[-1]) + state_bits
    return (bits + 31) // 32 + 1


def decode_trellis(packed, cols, values, step_bits, state_bits=STATE_BITS):
    """Packed rows ``uint32 [..., W]`` -> normalised values ``float32 [..., cols]``
    (no row scale, rotated basis)."""
    packed = np.asarray(packed, dtype=np.uint32)
    if cols % 2:
        raise ValueError(f"a trellis row has an even number of columns, not {cols}")
    want = words_per_row(cols, step_bits, state_bits)
    if packed.shape[-1] != want:
        raise ValueError(f"trellis rows of {cols} columns at steps {step_bits} take {want} "
                         f"words, not {packed.shape[-1]}")
    states = read_fields(packed, step_offsets(step_bits, cols // 2), state_bits)
    return values[states].reshape(*packed.shape[:-1], cols)


# ---------------------------------------------------------------- jangtq2 (codebook)


def decode_codebook(packed, cols, bits, levels):
    """``uint32 [..., cols*bits/32]`` -> ``float32 [..., cols]`` levels (no scale)."""
    packed = np.asarray(packed, dtype=np.uint32)
    if cols * bits % 32 or packed.shape[-1] != cols * bits // 32:
        raise ValueError(f"{cols} codes of {bits} bits do not fill {packed.shape[-1]} words")
    codes = read_fields(packed, np.arange(cols, dtype=np.int64) * bits, bits)
    return np.asarray(levels, dtype=np.float32)[codes]


# ---------------------------------------------------------------- rotations


def hadamard_blocks(x, block, signs=None):
    """``H_block(x * signs) / sqrt(block)`` over consecutive ``block``-wide
    pieces of the last axis. A reference (float64 butterfly), not a fast path."""
    x = np.asarray(x, dtype=np.float64)
    if signs is not None:
        x = x * np.asarray(signs, dtype=np.float64)
    n = x.shape[-1]
    if n % block:
        raise ValueError(f"{n} columns do not split into blocks of {block}")
    y = trellis.hadamard(x.reshape(*x.shape[:-1], n // block, block)) / np.sqrt(block)
    return y.reshape(x.shape)


# ---------------------------------------------------------------- affine (MLX layout)


def unpack_affine(weight, bits):
    """MLX affine codes: ``uint32 [..., cols*bits/32]`` -> ``uint32 [..., cols]``."""
    weight = np.asarray(weight, dtype=np.uint32)
    cols = weight.shape[-1] * 32 // bits
    return read_fields(weight, np.arange(cols, dtype=np.int64) * bits, bits)


def dequantize_affine(weight, scales, biases, bits):
    codes = unpack_affine(weight, bits).astype(np.float32)
    groups = scales.shape[-1]
    shaped = codes.reshape(*codes.shape[:-1], groups, -1)
    scales = np.asarray(scales, dtype=np.float32)[..., None]
    biases = np.asarray(biases, dtype=np.float32)[..., None]
    return (shaped * scales + biases).reshape(codes.shape)


# ---------------------------------------------------------------- the checkpoint


class TrellisProjection:
    """One `jangt` routed projection of one layer, memory-mapped."""

    kind = "jangt"

    def __init__(self, name, files, kbits, multiplier, step_bits, values):
        self.name = name
        self.kbits = kbits
        self.multiplier = multiplier
        self.step_bits = tuple(step_bits)
        self.values = values
        self.packed = files.get(name + ".jt_packed")
        self.scale = np.asarray(files.get(name + ".jt_scale"), dtype=np.float32)
        self.su = np.asarray(files.get(name + ".jt_su"), dtype=np.float32)
        self.ocol = np.asarray(files.get(name + ".jt_ocol"), dtype=np.int32)
        self.wout = np.asarray(files.get(name + ".jt_wout"), dtype=np.float16)
        cs = name + ".jt_cs"
        self.cs = np.asarray(files.get(cs), dtype=np.float32) if cs in files else None
        self.experts, self.rows, _ = self.packed.shape
        self.cols = self.su.shape[0]
        if self.packed.shape[-1] != words_per_row(self.cols, self.step_bits):
            raise ValueError(f"{name}: {self.packed.shape[-1]} words a row, not "
                             f"{words_per_row(self.cols, self.step_bits)} for K={kbits}")
        self.n_out = self.ocol.shape[-1] if (self.ocol >= 0).any() else 0

    def column_mask(self):
        """``float32 [E, cols]``: 0 at each expert's outlier columns."""
        mask = np.ones((self.experts, self.cols), dtype=np.float32)
        e, j = np.nonzero(self.ocol >= 0)
        mask[e, self.ocol[e, j]] = 0.0
        return mask

    def weights(self, experts):
        """``float32 [len(experts), rows, cols]``: rotated basis, row scales on."""
        experts = list(experts)
        values = decode_trellis(np.asarray(self.packed[experts]), self.cols, self.values,
                                self.step_bits)
        return values * self.scale[experts][..., None]


class CodebookProjection:
    """One `jangtq2` routed projection of one layer, memory-mapped."""

    kind = "jangtq2"

    def __init__(self, name, files, bits, levels):
        self.name = name
        self.bits = bits
        self.levels = np.asarray(levels, dtype=np.float32)
        self.packed = files.get(name + ".tq2_packed")
        self.scale = np.asarray(files.get(name + ".tq2_scales"), dtype=np.float32)
        self.experts, self.rows, words = self.packed.shape
        self.cols = words * 32 // bits
        self.n_out = 0
        if self.levels.shape != (1 << bits,):
            raise ValueError(f"{name}: {self.levels.shape[0]} codebook levels for {bits} bits")

    def weights(self, experts):
        experts = list(experts)
        values = decode_codebook(np.asarray(self.packed[experts]), self.cols, self.bits,
                                 self.levels)
        return values * self.scale[experts][..., None]


class Files:
    """Every tensor of a checkpoint's safetensors files, memory-mapped, by name."""

    def __init__(self, directory, weight_map):
        self._maps = {}
        self._where = {}
        for name, file in weight_map.items():
            if file not in self._maps:
                self._maps[file] = trellis.SafetensorsMap(os.path.join(directory, file))
            self._where[name] = self._maps[file]

    def __contains__(self, name):
        return name in self._where

    def get(self, name):
        return self._where[name].get(name)

    def entry(self, name):
        return self._where[name].entries[name]


class Bundle:
    """A JANGHT checkpoint directory: its config, its quantization entries and
    its routed experts. Opening reads headers only."""

    def __init__(self, directory):
        self.directory = directory
        with open(os.path.join(directory, "config.json")) as f:
            self.config = json.load(f)
        if not formats.is_jang_checkpoint(self.config):
            raise ValueError(f"{directory} is not a {FORMAT} checkpoint")
        with open(os.path.join(directory, "model.safetensors.index.json")) as f:
            self.weight_map = json.load(f)["weight_map"]
        self.files = Files(directory, self.weight_map)
        self.quantization = self.config.get("quantization") or {}
        jang = self.config.get("jang_config") or {}
        self.norm_convention = jang.get("norm_convention", "runtime_plus1_applied")
        if self.norm_convention != "runtime_plus1_applied":
            raise ValueError(f"unknown JANG norm convention {self.norm_convention!r}")
        self._trellis = self._check_trellis(self.config.get("jangt"))
        self._codebooks = self._check_codebooks(self.config.get("jangtq"))
        self._values = {}

    @staticmethod
    def _check_trellis(block):
        if block is None:
            return None
        want = {"version": 1, "code": "v2_halfbits", "state_bits": STATE_BITS,
                "rotation": "hadamard128-signs"}
        got = {k: block.get(k) for k in want}
        if got != want:
            raise ValueError(f"unsupported jangt block {got}, this reader knows {want}")
        multipliers = dict(MULTIPLIERS)
        multipliers.update({kbits_key(k): int(v)
                            for k, v in (block.get("code_multipliers") or {}).items()})
        steps = dict(STEP_BITS)
        steps.update({kbits_key(k): tuple(int(b) for b in v)
                      for k, v in (block.get("step_bits") or {}).items()})
        return multipliers, steps

    @staticmethod
    def _check_codebooks(block):
        if block is None:
            return None
        want = {"version": 2, "packing": "lsb-bitstream", "rotation": "hadamard32"}
        got = {k: block.get(k) for k in want}
        if got != want:
            raise ValueError(f"unsupported jangtq block {got}, this reader knows {want}")
        return {int(b): np.asarray(c["levels"], dtype=np.float32)
                for b, c in (block.get("codebooks") or {}).items()}

    def projection(self, layer, name):
        """Layer ``layer``'s routed ``name`` (gate_proj / up_proj / down_proj)."""
        module = f"model.layers.{layer}.mlp.switch_mlp.{name}"
        entry = self.quantization.get(module)
        mode = entry.get("mode") if isinstance(entry, dict) else None
        if mode == "jangt":
            if self._trellis is None:
                raise ValueError(f"{module} is jangt and config.json has no jangt block")
            multipliers, steps = self._trellis
            k = kbits_key(entry["kbits"])
            if k not in multipliers or k not in steps:
                raise ValueError(f"{module}: no trellis code for {k} bits")
            if k not in self._values:
                self._values[k] = code_values(multipliers[k])
            return TrellisProjection(module, self.files, k, multipliers[k], steps[k],
                                     self._values[k])
        if mode == "jangtq2":
            if entry.get("rotation", "hadamard32") != "hadamard32":
                raise ValueError(f"{module}: rotation {entry.get('rotation')!r}")
            bits = int(entry["bits"])
            if self._codebooks is None or bits not in self._codebooks:
                raise ValueError(f"{module}: no {bits}-bit codebook in config.json")
            return CodebookProjection(module, self.files, bits, self._codebooks[bits])
        raise ValueError(f"{module}: unsupported routed expert entry {entry!r}")

    def affine(self, name):
        """``(bits, group_size)`` of an affine-quantized tensor ``name`` (no
        ``.weight``), read from its shapes and checked against its config
        entry; None for a float tensor."""
        if name + ".scales" not in self.files:
            return None
        weight = self.files.entry(name + ".weight")["shape"]
        scales = self.files.entry(name + ".scales")["shape"]
        entry = self.quantization.get(name)
        if not isinstance(entry, dict) or entry.get("mode") not in (None, "affine"):
            entry = {k: self.quantization.get(k) for k in ("bits", "group_size")}
        bits, group = int(entry["bits"]), int(entry["group_size"])
        cols = scales[-1] * group
        if weight[-1] * 32 != cols * bits:
            raise ValueError(f"{name}: {weight} words do not hold {cols} columns at "
                             f"{bits} bits (config entry {entry})")
        return bits, group


class NGramAffineTable:
    """The 4-bit n-gram rows of a JANG checkpoint, read from disk on lookup.

    Duck-types `trellis.NGramInt4Table` (``rows``, ``width``, ``lookup``), so
    the same MLX embedding module serves both."""

    def __init__(self, files, prefix, shards, total_rows=None, bits=4):
        self.bits = bits
        self._weight, self._scales, self._biases = [], [], []
        for i in range(shards):
            base = f"{prefix}.shards.{i}"
            self._weight.append(files.get(base + ".weight"))
            self._scales.append(files.get(base + ".scales"))
            self._biases.append(files.get(base + ".biases"))
        sizes = [w.shape[0] for w in self._weight]
        self.width = self._weight[0].shape[1] * 32 // bits
        self.group = self.width // self._scales[0].shape[1]
        self.offsets = np.concatenate([[0], np.cumsum(sizes)]).astype(np.int64)
        self.rows = int(self.offsets[-1])
        if total_rows is not None:
            base, rem = divmod(total_rows, shards)
            want = [base + (1 if i < rem else 0) for i in range(shards)]
            if sizes != want:
                raise ValueError(f"the n-gram shards hold {self.rows} rows split "
                                 f"{sizes[:3]}..., not the {total_rows} the model asks for")

    def lookup(self, ids):
        """int ids of any shape -> float32 ``[*shape, width]``."""
        ids = np.asarray(ids, dtype=np.int64)
        flat = ids.reshape(-1)
        if flat.size and (flat.min() < 0 or flat.max() >= self.rows):
            raise IndexError("n-gram id outside the table")
        out = np.empty((flat.size, self.width), dtype=np.float32)
        shard = np.searchsorted(self.offsets, flat, side="right") - 1
        for s in np.unique(shard):
            where = np.nonzero(shard == s)[0]
            local = flat[where] - self.offsets[s]
            order = np.argsort(local)  # sequential-ish reads off the memmap
            rows = local[order]
            out[where[order]] = dequantize_affine(
                np.asarray(self._weight[s][rows]), np.asarray(self._scales[s][rows]),
                np.asarray(self._biases[s][rows]), self.bits)
        return out.reshape(*ids.shape, self.width)
